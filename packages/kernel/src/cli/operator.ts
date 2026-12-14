/**
 * Operator commands (docs/design/04-init-and-packaging.md §5). Commands that loosen anything
 * (approve, resume, promote, rollback, unblock) refuse to run without an interactive terminal
 * (D29): an agent's shell has none, and the sandbox already denies it the state database.
 */
import { Database } from "bun:sqlite"
import { claim, supervisorPid } from "../store/ownership.ts"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as NodePath from "node:path"
import { Exit, Schema } from "effect"
import { assignmentFor, authMode, CompanyConfig, durationMs, EXECUTOR_STOP_GRACE_DEFAULT, type EngineId, ENGINE_IDS, ROLE_KINDS, type RoleKind, budgetMode } from "../config/company.ts"
import { agyModels, CODEX_MIN_CLIENT, codexClientGap, codexModels, defaultRoles, discoverAgyModels, EXAMPLE_PRICES, formatAssignment, MODEL_DEFAULTS, MODEL_MODES, type ModelMode, parseAssignment, PRICES_CHECKED_ON, readCodexCachedModels, withTablePrice } from "../config/models.ts"
import { checkLatest, ClientError, clientState, CLIENT_PACKAGE, readLatest, revertClient, updateClient, updateFor } from "../engine/client.ts"
import type { Engine } from "../engine/types.ts"
import { isDeepStrictEqual } from "node:util"
import { assertSettled, commitOperatorFile, revision, SaveError } from "../config/commit.ts"
import { renderCompanyYaml } from "../scaffold/scaffold.ts"
import { END_KINDS, END_STATES, type Hold, LinkError, statementHash, Store, type Ticket } from "../store/store.ts"
import { clear, raise, activeControl } from "../supervisor/control.ts"
import { renderDigest } from "../supervisor/digest.ts"
import { decideInbox, reconcilePayments, rollback } from "../supervisor/decisions.ts"
import { deliveredDocument, documentIndex } from "../supervisor/documents.ts"
import { receiptSummary } from "../supervisor/receipts.ts"
import { liveNotifier } from "../supervisor/notify.ts"
import { nextFocus, pendingRound, swarmEnabled, swarmLines, swarmReport } from "../supervisor/swarm.ts"
import { Org, latestReleaseTag } from "../supervisor/org.ts"
import { Supervisor } from "../supervisor/supervisor.ts"
import { monthStart } from "../policy/envelopes.ts"
import { openSmoke } from "../supervisor/smoke.ts"
import { baseline, pilotNote, pilotReport, startPilot } from "../supervisor/pilot.ts"
import { auditRound, finishAudit, grade, handoffEvent, promote } from "../supervisor/audit.ts"
import { activeDecisions, ingestObservation, recordDecision, revokeDecision } from "../supervisor/feedback.ts"
import { dashboardToken, startDashboard } from "../dashboard/server.ts"
import { discoverChatId, TelegramBridge, telegramConfig } from "../supervisor/telegram.ts"
import { envFilePath } from "./env.ts"
import { quotaPolicy, quotaVerdict, readQuota, renderQuota, writeQuota } from "../supervisor/quota.ts"
import { clearBreaker, readBreaker, renderBreaker, tripped } from "../supervisor/breaker.ts"
import { progressLines } from "../supervisor/roadmap.ts"
import { addProject, openTicketsFor, parseVerify, PROJECT_CLASSES, type ProjectClass, ProjectError, removeProject, renderVerify, setProject } from "../config/projects.ts"
import type { Level } from "../schema/interrupts.ts"

export class OperatorError extends Error {}

export interface Args {
  readonly positional: ReadonlyArray<string>
  readonly flag: (name: string) => string | undefined
  readonly has: (name: string) => boolean
}

const loadConfig = (dir: string): CompanyConfig => {
  const file = NodePath.join(dir, "company.yaml")
  if (!existsSync(file)) throw new OperatorError(`${file} not found; run this inside a company created by create-holdco`)
  assertSettled(dir)
  const config = parseConfig(readFileSync(file, "utf8"))
  assertSettled(dir)
  return config
}

const parseConfig = (source: string): CompanyConfig => {
  const exit = Schema.decodeUnknownExit(CompanyConfig, { errors: "all", onExcessProperty: "error" })(Bun.YAML.parse(source))
  if (Exit.isFailure(exit)) throw new OperatorError(`company.yaml is invalid:\n${String(exit.cause)}`)
  return exit.value
}

const claimSupervisor = (dir: string) => {
  if (!existsSync(NodePath.join(dir, "company.yaml"))) throw new OperatorError("run this inside a company created by create-holdco")
  return claim(dir, "supervisor")
}

const preflight = async (dir: string) => {
  const file = NodePath.join(dir, "company.yaml")
  assertSettled(dir)
  const before = readFileSync(file, "utf8")
  const doctor = spawnSync(process.execPath, [NodePath.join(import.meta.dir, "..", "cli.ts"), "doctor", "--dir", dir], { stdio: "inherit" })
  if (doctor.status !== 0) throw new OperatorError("doctor failed; fix it before starting")
  const config = parseConfig(before)
  const engines = await loadEngines(config, dir)
  // Adapter imports can take long enough for a project pause to land during startup.
  if (readFileSync(file, "utf8") !== before) throw new OperatorError("company.yaml changed during startup. Start again with the new configuration.")
  assertSettled(dir)
  return { config, engines }
}

const saveConfig = (dir: string, next: CompanyConfig, message: string, base: CompanyConfig, tx?: string) => {
  const source = readFileSync(NodePath.join(dir, "company.yaml"), "utf8")
  if (!isDeepStrictEqual(parseConfig(source), base)) throw new SaveError("company.yaml changed. Reload before saving.")
  const preset = /preset: ([a-z-]+)/.exec(source)?.[1] ?? "custom"
  return commitOperatorFile(dir, "company.yaml", revision(source), renderCompanyYaml(next, preset), message, tx)
}

const requireTty = (what: string) => {
  if (!process.stdin.isTTY) throw new OperatorError(`${what} needs an interactive terminal (the Operator's); refusing to run unattended`)
}

const loadEngines = async (config: CompanyConfig, dir: string): Promise<Map<EngineId, Engine>> => {
  const out = new Map<EngineId, Engine>()
  for (const id of ENGINE_IDS) {
    if (!config.engines[id]) continue
    const mod = await import(Bun.resolveSync(`@holdco/engine-${id}`, dir))
    const engine = mod.engine as Engine
    engine.useCompany?.(dir) // a client the company installed is used instead of the adapter's own
    out.set(id, engine)
  }
  return out
}

const fmtTicket = (t: Ticket, hold?: Hold) => `${t.id.padEnd(9)} ${t.state.padEnd(22)} ${(t.approval_stage ?? "").padEnd(14)} p${t.priority} ${t.department.padEnd(12)} ${t.title}${t.interrupt_flag ? `  [${t.interrupt_flag}]` : ""}${t.end_kind ? `  [${t.state === "declined" ? "" : "claims "}${t.end_kind}${t.end_into ? ` → ${t.end_into}` : ""}]` : ""}${hold ? `  [waits on ${hold.on === "parts" ? "its parts " : ""}${hold.tickets.join(", ")}]` : ""}`
/** `--needs 'ENG-1, ENG-2'` → ids; `none` clears. */
const idList = (text: string): Array<string> => (text.trim() === "none" ? [] : text.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean))
const ago = (ms: number) => (ms < 3_600_000 ? `${Math.round(ms / 60_000)}m` : ms < 86_400_000 ? `${Math.round(ms / 3_600_000)}h` : `${Math.round(ms / 86_400_000)}d`)

/**
 * The company's package.json must carry an adapter per configured engine. Adds any missing
 * `@holdco/engine-<id>` the way the kernel itself is depended on (`link:` from a checkout, or the
 * same version from npm) and installs it when the company already has node_modules.
 */
const ensureEngineDeps = (dir: string, config: CompanyConfig) => {
  const path = NodePath.join(dir, "package.json")
  if (!existsSync(path)) return
  const pkg = JSON.parse(readFileSync(path, "utf8")) as { dependencies?: Record<string, string> }
  const deps = pkg.dependencies ?? {}
  const kernel = deps["@holdco/kernel"] ?? "*"
  const missing = (Object.keys(config.engines) as Array<EngineId>).map((id) => `@holdco/engine-${id}`).filter((name) => deps[name] === undefined)
  if (missing.length === 0) return
  for (const name of missing) deps[name] = kernel.startsWith("link:") ? `link:${name}` : kernel
  writeFileSync(path, `${JSON.stringify({ ...pkg, dependencies: deps }, null, 2)}\n`)
  if (!existsSync(NodePath.join(dir, "node_modules"))) return
  console.log(`installing ${missing.join(", ")}…`)
  const r = spawnSync("bun", ["install"], { cwd: dir, stdio: "inherit" })
  if (r.status !== 0) throw new OperatorError(`bun install failed; run it in ${dir} and retry`)
}

export const runOperator = async (cmd: string, args: Args, dir: string): Promise<boolean> => {
  const now = Date.now()
  const sub = args.positional[1]
  switch (cmd) {
    case "observe":
    case "decision": {
      const config = loadConfig(dir)
      const file = cmd === "observe" ? sub : args.positional[2]
      // Decision memory is Operator-authored. Observations are lower-trust input for triage.
      if (cmd === "decision" && sub !== "list") requireTty("writing decision memory")
      if (cmd === "observe" && !file) throw new OperatorError("usage: holdco observe <observation.json>")
      if (cmd === "decision" && !["add", "revoke", "list"].includes(sub ?? "")) throw new OperatorError("usage: holdco decision add <file.json> | revoke <id> | list [--project id]")
      const store = Store.open(dir)
      try {
        if (cmd === "observe") console.log(JSON.stringify(ingestObservation(store, config, JSON.parse(readFileSync(file!, "utf8")), now), null, 2))
        else if (sub === "list") console.log(JSON.stringify(activeDecisions(store, now, args.flag("project")), null, 2))
        else if (sub === "revoke") {
          if (!file) throw new Error("decision id is required")
          revokeDecision(store, file, now)
          console.log(`revoked ${file}`)
        } else {
          if (!file) throw new Error("decision JSON file is required")
          console.log(JSON.stringify(recordDecision(store, config, JSON.parse(readFileSync(file, "utf8")), now), null, 2))
        }
      } catch (e) { throw new OperatorError(e instanceof Error ? e.message : String(e)) }
      finally { store.close() }
      return true
    }
    case "supervise": {
      using _owner = claimSupervisor(dir)
      const { config, engines } = await preflight(dir)
      const pidFile = NodePath.join(dir, ".holdco", "supervisor.pid")
      const sup = new Supervisor({ companyRoot: dir, config, engines, notifier: liveNotifier(config), port: Number(process.env["HOLDCO_TOOLS_PORT"] ?? 0) })
      // Under launchd (HOLDCO_CAFFEINATE=1) the Mac is kept awake for as long as this process lives: caffeinate -w exits with us,
      // and we stay the job's main process so SIGTERM reaches stop() below.
      if (process.env["HOLDCO_CAFFEINATE"] === "1" && process.platform === "darwin") Bun.spawn(["caffeinate", "-s", "-w", String(process.pid)], { stdio: ["ignore", "ignore", "ignore"] })
      await sup.boot()
      sup.start()
      const dash = startDashboard({ root: dir, config: () => loadConfig(dir), store: sup.store, now: () => Date.now(), supervisor: sup, saveConfig: saveConfig.bind(null, dir) }, Number(process.env["HOLDCO_DASHBOARD_PORT"] ?? args.flag("dashboard-port") ?? config.runtime.dashboard_port ?? 7117), (l) => console.log(l))
      const tg = telegramConfig(config, process.env)
      const bridge = tg ? new TelegramBridge({ ctx: { root: dir, config: () => loadConfig(dir), store: sup.store, now: () => Date.now(), supervisor: sup, saveConfig: saveConfig.bind(null, dir) }, token: tg.token, chatId: tg.chatId, log: (l) => console.error(l) }) : undefined
      if (bridge) {
        void bridge.start()
        setInterval(() => void bridge.announce(), 15_000)
      }
      writeFileSync(pidFile, String(process.pid), { mode: 0o600 })
      console.log(`supervising ${config.company.name}; tick ${config.runtime.tick}; tools on 127.0.0.1:${sup.tools.port}\ndashboard: ${dash.url}${bridge ? "\ntelegram: listening for the Operator's commands" : ""}`)
      const stop = async () => {
        console.log("stopping…")
        bridge?.stop()
        dash.close()
        await sup.stop()
        try {
          unlinkSync(pidFile)
        } catch {}
        process.exit(0)
      }
      process.on("SIGTERM", () => void stop())
      process.on("SIGINT", () => void stop())
      await new Promise(() => {})
      return true
    }
    case "smoke": {
      const requested = Number(args.has("cap") ? args.flag("cap") : 1)
      const minutes = Number(args.has("minutes") ? args.flag("minutes") : 20)
      if (!Number.isFinite(requested) || requested <= 0) throw new OperatorError("--cap must be a positive finite dollar amount")
      if (!Number.isFinite(minutes * 60_000) || minutes <= 0) throw new OperatorError("--minutes must be a positive finite duration")
      using _owner = claimSupervisor(dir)
      const { config, engines } = await preflight(dir)
      const cap = Math.min(config.budget.session_max_usd, requested)
      const project = config.projects[0]
      if (!project) throw new OperatorError("register a project first: holdco project add <path>")
      const smokeConfig: CompanyConfig = { ...config, budget: { ...config.budget, session_max_usd: cap } }
      const store = Store.open(dir)
      const sup = new Supervisor({ companyRoot: dir, config: smokeConfig, engines, store, notifier: { send: async (sev, text) => console.log(`  [${sev}] ${text}`), heartbeat: async () => {} } })
      const t = openSmoke(store, project.id, now)
      const kernelDir = NodePath.resolve(import.meta.dir, "..", "..")
      const commit = spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: kernelDir, encoding: "utf8" }).stdout.trim()
      const kernelVersion = (JSON.parse(readFileSync(NodePath.join(kernelDir, "package.json"), "utf8")) as { version: string }).version
      console.log(`\nsmoke: kernel ${kernelVersion}${commit ? ` @ ${commit}` : ""} from ${kernelDir}`)
      console.log(`       ticket ${t.id} on project '${project.id}' (code.branch, T0 → done without a merge)`)
      console.log(`       senior + Verification, one session each. Requested budget $${cap.toFixed(2)} per session, deadline ${minutes} min.`)
      try {
        await sup.runSmoke(t, minutes * 60_000)
      } finally {
        await sup.stop()
      }
      const final = store.ticket(t.id)
      console.log(`\n── ${t.id}: ${final?.state ?? "?"} ──`)
      if (final?.branch) console.log(`branch: ${final.branch}`)
      for (const e of store.events(t.id)) console.log(`  ${new Date(e.at).toISOString().slice(11, 19)}  ${e.from_state ?? "·"} → ${e.to_state}  (${e.actor}) ${e.note ?? ""}`)
      console.log("\nsessions:")
      const sessions = store.sessionsForTicket(t.id)
      for (const s of sessions) {
        const rep = s.report ? (JSON.parse(s.report) as Record<string, unknown>) : undefined
        const note = rep?.["error"] ? `\n      error: ${String(rep["error"]).trim().split("\n").join("\n             ").slice(0, 1200)}` : rep ? "" : "  no structured report"
        console.log(`  ${s.role.padEnd(22)} ${s.engine}:${s.model.padEnd(14)} ${String(s.status ?? "running").padEnd(9)} turns ${String(s.turns).padStart(3)}  $${s.cost_usd.toFixed(3)} (${s.cost_source ?? "?"})${note}`)
      }
      console.log(`\nspend: $${sessions.reduce((sum, s) => sum + s.cost_usd, 0).toFixed(3)}`)
      const ok = final?.state === "done"
      console.log(ok ? "\nsmoke: ok — the company works on this machine. Next: holdco service install, then open real tickets." : "\nsmoke: not done — read the events above; session reports are in .holdco/sessions/<id>/")
      store.close()
      if (!ok) throw new OperatorError("smoke test did not reach done")
      return true
    }
    case "dashboard": {
      // Standalone: works while the supervisor runs in another process (shared SQLite) or not at all.
      const store = Store.open(dir)
      const dash = startDashboard({ root: dir, config: () => loadConfig(dir), store, now: () => Date.now(), saveConfig: saveConfig.bind(null, dir) }, Number(args.flag("port") ?? 7118), (l) => console.log(l))
      console.log(`dashboard: ${dash.url}\n(the link carries your Operator token; on a server, forward the port over SSH: ssh -L ${dash.port}:127.0.0.1:${dash.port} <host>)`)
      if (args.has("open")) spawnSync(process.platform === "darwin" ? "open" : "xdg-open", [dash.url], { stdio: "ignore" })
      await new Promise(() => {})
      return true
    }
    case "telegram": {
      // `holdco telegram setup` pairs the bot with your chat; `holdco telegram` runs the bridge without the supervisor.
      const config = loadConfig(dir)
      const tokenEnv = (config.alerts.channels.find((c) => c.type === "telegram") as { bot_token_env?: string } | undefined)?.bot_token_env ?? "TELEGRAM_BOT_TOKEN"
      const token = process.env[tokenEnv]
      if (!token) throw new OperatorError(`${tokenEnv} is not set. Create a bot with @BotFather, put its token in the env file as ${tokenEnv}, then run holdco telegram setup`)
      if (sub === "setup") {
        console.log(`Open Telegram, find your bot, and send it any message (waiting up to 2 minutes)…`)
        const found = await discoverChatId(token)
        if (!found) throw new OperatorError("no message arrived; send the bot a message and run setup again")
        const channels = config.alerts.channels.some((c) => c.type === "telegram")
          ? config.alerts.channels.map((c) => (c.type === "telegram" ? { ...c, chat_id: found.chatId } : c))
          : [{ type: "telegram" as const, bot_token_env: tokenEnv, chat_id: found.chatId }, ...config.alerts.channels]
        saveConfig(dir, { ...config, alerts: { ...config.alerts, channels } }, `telegram: paired with chat ${found.chatId}`, config)
        const bridge = new TelegramBridge({ ctx: { root: dir, config: () => loadConfig(dir), store: Store.open(dir), now: () => Date.now(), saveConfig: saveConfig.bind(null, dir) }, token, chatId: found.chatId })
        await bridge.send(config.company.language === "ko" ? `${config.company.name}와 짝을 맺었습니다. 명령은 /help; 결정은 버튼과 함께 여기로 옵니다.` : `Paired with ${config.company.name}. Send /help for commands; decisions arrive here with buttons.`)
        console.log(`paired with ${found.name} (chat ${found.chatId}); company.yaml committed. The supervisor serves Telegram from now on.`)
        return true
      }
      const tg = telegramConfig(config, process.env)
      if (!tg) throw new OperatorError("no Telegram channel with a chat_id; run holdco telegram setup")
      const store = Store.open(dir)
      const bridge = new TelegramBridge({ ctx: { root: dir, config: () => loadConfig(dir), store, now: () => Date.now(), saveConfig: saveConfig.bind(null, dir) }, token: tg.token, chatId: tg.chatId, log: (l) => console.error(l) })
      setInterval(() => void bridge.announce(), 15_000)
      console.log("telegram bridge running (no supervisor in this process); Ctrl-C to stop")
      await bridge.start()
      return true
    }
    case "improve": {
      // D78: holdco improve --now — start the Improvement cycle in the running supervisor (through the dashboard API) instead of waiting a week
      const config = loadConfig(dir)
      if (!config.modules.improvement.enabled) throw new OperatorError("Improvement is off in company.yaml (modules.improvement.enabled)")
      const port = Number(process.env["HOLDCO_DASHBOARD_PORT"] ?? config.runtime.dashboard_port ?? 7117)
      const r = await fetch(`http://127.0.0.1:${port}/api/act`, { method: "POST", headers: { authorization: `Bearer ${dashboardToken(dir)}`, "content-type": "application/json" }, body: JSON.stringify({ kind: "improve_now" }) }).catch(() => undefined)
      if (!r) throw new OperatorError(`the supervisor is not reachable on :${port}; start it (holdco service start) and retry`)
      if (!r.ok) throw new OperatorError(`refused: ${(await r.text()).slice(0, 300)}`)
      console.log("Improvement cycle started; it reads the last two weeks of signals and proposes changes on a branch. Watch it on the dashboard (Tickets → IMPROVEMENT-CYCLE session) or with holdco status.")
      return true
    }
    case "quota": {
      // D72: read the plans' rate-limit windows now (the supervisor polls them every 5 minutes) and print them.
      const config = loadConfig(dir)
      const store = Store.open(dir)
      const engines = await loadEngines(config, dir)
      const policy = quotaPolicy(config)
      let any = false
      for (const [id, engine] of engines) {
        if (!engine.quota) continue
        if (authMode(config.engines[id], id) === "api_key") { console.log(`${id}: API key — no plan windows (rate limits are the provider's)`); continue }
        try {
          const q = await engine.quota(process.env)
          if (!q) { console.log(`${id}: no subscription login found on this host`); continue }
          const quota = { engine: id, plan: q.plan, windows: q.windows.map((w) => ({ id: w.id, label: w.label, used_pct: w.usedPct, resets_at: w.resetsAt, length_ms: w.lengthMs })), fetched_at: now, source: "endpoint" as const }
          writeQuota(store, quota)
          const v = quotaVerdict(quota, policy, now)
          console.log(`${renderQuota(quota, now)}${v.kind === "ok" ? "" : `\n  → ${v.reason}`}`)
          any = true
        } catch (e) {
          const cached = readQuota(store, id)
          console.log(`${id}: could not read the usage endpoint (${String(e).slice(0, 120)})${cached ? `; last known: ${renderQuota(cached, now)}` : ""}`)
        }
      }
      if (any) console.log(`policy: pause an engine at ${policy.pause_at}% of any window${policy.pace ? `; when the 7-day window is ${policy.pace_margin}+ points ahead of the clock, only core projects run` : ""} (budget.quota in company.yaml)`)
      store.close()
      return true
    }
    case "progress":
    case "roadmap": {
      // D83: each project's roadmap and how far along it is
      const config = loadConfig(dir)
      const store = Store.open(dir)
      const lines = progressLines(store, config, { detail: true })
      console.log(lines.length ? lines.join("\n") : "no projects registered: holdco project add <path>")
      store.close()
      return true
    }
    case "status": {
      const config = loadConfig(dir)
      const store = Store.open(dir)
      const pid = supervisorPid(dir)
      console.log(`${config.company.name} · release ${latestReleaseTag(dir)} · supervisor ${pid ? `running (pid ${pid})` : "not running"}`)
      const inter = activeControl(dir)
      console.log(`interrupts: ${inter.length ? inter.map((i) => `${i.level}:${i.target} (${i.reason ?? ""})`).join(", ") : "none"}`)
      const month = monthStart(config, now)
      console.log(`spend (month): $${store.spentAll(month).toFixed(2)}${budgetMode(config) === "advisory" ? " (API-rate equivalent; the plan limits are the cap)" : ` of $${config.budget.monthly_usd}`} — ${store.spentByDepartment(month).map((d) => `${d.department} $${d.usd.toFixed(2)}`).join(", ") || "nothing"}`)
      console.log(budgetMode(config) === "metered"
        ? "Sessions, chat and translation reserve funds before starting. Reported charges can exceed reservations."
        : "Monthly model costs are for comparison. Subscription quotas control new calls.")
      console.log(`Translation used $${store.translationSpend(now - 86_400_000).toFixed(2)} of the $1 threshold in the last 24h.`)
      if (config.engines.claude) console.log("Claude receives a per-call SDK budget. Set hard spending limits with the provider.")
      if (config.engines.codex) console.log("Codex costs are estimated from reported usage after a turn. Set hard spending limits with the provider.")
      if (config.engines.agy) console.log("Antigravity (agy) runs on your subscription quota (`holdco quota` / `agy usage`).")
      for (const id of Object.keys(config.engines) as Array<EngineId>) { const q = readQuota(store, id); if (q) { const v = quotaVerdict(q, quotaPolicy(config), now); console.log(`limits: ${renderQuota(q, now)}${v.kind === "ok" ? "" : ` — ${v.reason}`}`) } }
      for (const id of Object.keys(config.engines) as Array<EngineId>) { const b = readBreaker(store, id); if (tripped(b)) console.log(`waiting: ${renderBreaker(b, now)} (holdco engines resume ${id} tries at once)`) } // D98
      const open = store.openSessions()
      console.log(`sessions running: ${open.length}${open.length ? ` (${open.map((s) => `${s.role}@${s.ticket_id}`).join(", ")})` : ""}`)
      const tickets = store.allTickets().filter((t) => !["done", "declined", "rolled_back"].includes(t.state))
      console.log(`\nopen tickets (${tickets.length}):`)
      for (const t of tickets) console.log(`  ${fmtTicket(t)}`)
      const inbox = store.inboxOpen()
      console.log(`\ninbox (${inbox.length}):`)
      for (const i of inbox) console.log(`  #${i.id} [${i.kind}]${i.urgency === "urgent" ? " URGENT" : ""} ${String(i.payload["title"] ?? "")} (${ago(now - i.created_at)} ago)`)
      store.close()
      return true
    }
    case "ticket": {
      const config = loadConfig(dir)
      const store = Store.open(dir)
      try {
        if (sub === "new") {
          const department = args.flag("dept") ?? config.modules.departments[0] ?? "engineering"
          const title = args.flag("title") ?? (() => { throw new OperatorError("--title is required") })()
          const goal = args.flag("goal") ?? title
          const why = args.flag("why") ?? "Operator request"
          const criteria = (args.flag("criteria") ?? goal).split(";").map((s) => s.trim()).filter(Boolean)
          const project = args.flag("project") ?? config.projects[0]?.id ?? null
          if (project !== null && !config.projects.some((p) => p.id === project)) throw new OperatorError(`unknown project '${project}'; registered: ${config.projects.map((p) => p.id).join(", ")}`)
          if (!config.modules.departments.includes(department) && department !== "improvement") throw new OperatorError(`department '${department}' is not enabled`)
          const action = args.flag("action") ?? null
          if (action && !config.actions.some((a) => a.id === action)) throw new OperatorError(`unknown action '${action}'`)
          const needs = idList(args.flag("needs") ?? "")
          const parent = args.flag("parent") && args.flag("parent") !== "none" ? String(args.flag("parent")) : null
          const refused = store.linkRefusal(null, parent, needs)
          if (refused) throw new OperatorError(refused)
          // D90: checks the result must pass, by the names registered for the project
          const checks = idList(args.flag("checks") ?? "")
          const have = Object.keys(config.projects.find((p) => p.id === project)?.checks ?? {})
          for (const c of checks) if (!have.includes(c)) throw new OperatorError(`check '${c}' is not registered for ${project ?? "this project"} (registered: ${have.join(", ") || "none"}; holdco project check <id> <name> <command>)`)
          // D94: --key makes the command safe to run twice (a script, a retry): the second run answers the first ticket
          const key = args.flag("key") ? `operator/${String(args.flag("key")).trim()}` : null
          const prior = key ? store.ticketByKey(key) : undefined
          if (prior) { console.log(`${prior.id} already exists for key '${args.flag("key")}' (${prior.state}); nothing opened`); return true }
          const t = store.createTicket({ department, title, goal, why, done_criteria: criteria, opened_by: "operator", project, action, priority: Number(args.flag("priority") ?? 3), state: "triaged", parent, needs, checks, key, now })
          const hold = store.holdOf(t)
          console.log(`${t.id} opened (triaged) for ${department}${project ? ` on ${project}` : ""}${parent ? `, part of ${parent}` : ""}${hold ? `; starts when ${hold.tickets.join(", ")} ${hold.tickets.length === 1 ? "is" : "are"} done` : ""}`)
        } else if (sub === "list") {
          for (const t of store.allTickets()) console.log(fmtTicket(t, END_STATES.has(t.state) ? undefined : store.holdOf(t)))
        } else if (sub === "link") {
          // D88: the Operator re-orders the tree
          const id = args.positional[2] ?? ""
          if (!store.ticket(id)) throw new OperatorError("ticket not found")
          if (args.flag("needs") === undefined && args.flag("parent") === undefined) throw new OperatorError("usage: holdco ticket link <id> [--needs 'a, b'|none] [--parent id|none]")
          try {
            store.setLinks(id, { ...(args.flag("needs") !== undefined ? { needs: idList(String(args.flag("needs"))) } : {}), ...(args.flag("parent") !== undefined ? { parent: args.flag("parent") === "none" ? null : String(args.flag("parent")) } : {}) }, now)
          } catch (e) {
            if (e instanceof LinkError) throw new OperatorError(e.message)
            throw e
          }
          const t = store.ticket(id) as Ticket
          const hold = store.holdOf(t)
          console.log(`${id}: ${t.parent ? `part of ${t.parent}` : "no parent"}; ${t.needs.length ? `needs ${t.needs.join(", ")}` : "needs nothing"}${hold ? `; waits on ${hold.tickets.join(", ")}` : "; ready to be worked"}`)
        } else if (sub === "show") {
          const t = store.ticket(args.positional[2] ?? "")
          if (!t) throw new OperatorError("ticket not found")
          console.log(JSON.stringify({ ...t, statement: statementHash(t), check_runs: store.checkRuns(t.id).map((r) => ({ name: r.name, command: r.command, passed: r.passed, exit_code: r.exit_code, commit: r.commit_sha.slice(0, 12), statement: r.statement, overlaid: r.overlaid, at: r.at })), parts: store.children(t.id).map((c) => `${c.id} ${c.state}`), waits_on: END_STATES.has(t.state) ? null : store.holdOf(t) ?? null, events: store.events(t.id), verdict: store.verdictFor(t.id), sessions: store.sessionsForTicket(t.id).map((s) => ({ id: s.id, role: s.role, status: s.status, cost_usd: s.cost_usd, report: s.report ? JSON.parse(s.report) : null })) }, null, 2))
        } else if (sub === "unblock") {
          requireTty("ticket unblock")
          const id = args.positional[2] ?? ""
          store.transition(id, "triaged", "operator", args.flag("note") ?? "unblocked by the Operator", now)
          console.log(`${id} → triaged`)
        } else if (sub === "decline") {
          const id = args.positional[2] ?? ""
          // D89: a declined ticket is a dead end that is kept, with its kind
          const kind = args.flag("kind")
          if (kind !== undefined && !(END_KINDS as ReadonlyArray<string>).includes(kind)) throw new OperatorError(`--kind is one of: ${END_KINDS.join(", ")}`)
          try {
            store.transition(id, "declined", "operator", args.flag("note") ?? "declined by the Operator", now, kind === undefined ? {} : { end_kind: kind, end_into: args.flag("into") ?? null })
          } catch (e) {
            if (e instanceof LinkError) throw new OperatorError(e.message)
            throw e
          }
          console.log(`${id} → declined (${store.ticket(id)?.end_kind}${store.ticket(id)?.end_into ? ` into ${store.ticket(id)?.end_into}` : ""})`)
        } else throw new OperatorError("usage: holdco ticket new --title t [--dept d] [--project p] [--goal g] [--why w] [--criteria 'a; b'] [--action a] [--priority n] [--needs 'a, b'] [--parent id] [--checks 'a, b'] [--key name] | list | show <id> | link <id> [--needs 'a, b'|none] [--parent id|none] | unblock <id> --note n | decline <id> [--note n] [--kind refuted|barrier|exhausted|merged|withdrawn|rejected] [--into id]")
      } finally {
        store.close()
      }
      return true
    }
    case "inbox": {
      const store = Store.open(dir)
      try {
        if (sub === undefined || sub === "list") {
          const items = store.inboxOpen()
          if (items.length === 0) console.log("inbox is empty")
          for (const i of items) {
            console.log(`#${i.id} [${i.kind}]${i.urgency === "urgent" ? " URGENT" : ""} ${String(i.payload["title"] ?? "")}  (${ago(now - i.created_at)} ago${i.ticket_id ? `, ticket ${i.ticket_id}` : ""})`)
            for (const [k, v] of Object.entries(i.payload)) if (k !== "title") console.log(`    ${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
          }
        } else if (sub === "approve" || sub === "reject") {
          if (sub === "approve") requireTty("inbox approve")
          const id = Number(args.positional[2])
          const item = store.inboxItem(id)
          if (!item || item.status !== "open") throw new OperatorError(`inbox #${id} is not open`)
          const note = args.flag("note") ?? `${sub} by the Operator`
          // Rejecting a failed postcheck can run the recorded undo, just like holdco rollback.
          if (sub === "reject" && item.kind === "recovery" && !store.isUnknownOutcomeItem(item)) requireTty("recovery rollback")
          const ctx = { root: dir, store, config: () => loadConfig(dir), saveConfig: saveConfig.bind(null, dir) }
          const decision = sub === "approve" ? "approved" : "rejected"
          try {
            const receiptId = args.flag("receipt")
            const usd = args.flag("usd")
            if ((args.has("receipt") || args.has("usd")) && (!receiptId || !usd?.trim())) throw new OperatorError("a manual USD payment needs --receipt <id> --usd <amount>")
            const result = await decideInbox(ctx, id, decision, note, now, receiptId ? { id: receiptId, amount_usd: Number(usd) } : undefined)
            const details = result ? `. ${String(item.payload["action"])}: ${result.from} → ${result.to}`
              : item.ticket_id ? `; ${item.ticket_id} is now ${store.ticket(item.ticket_id)?.state}` : ""
            console.log(`#${id} ${decision}${details}${["t3", "t2_objection", "manual_action", "canary_sample"].includes(item.kind) ? " (the supervisor acts on the next tick)" : ""}`)
          } catch (e) { throw new OperatorError(e instanceof Error ? e.message : String(e)) }
        } else throw new OperatorError("usage: holdco inbox [list] | approve <id> [--note n] [--receipt id --usd amount] | reject <id> [--note n]")
      } finally {
        store.close()
      }
      return true
    }
    case "interrupt": {
      const level = sub as Level
      const target = args.positional[2]
      if (!["L1", "L2", "L3", "L4", "L5"].includes(level) || !target) throw new OperatorError("usage: holdco interrupt <L1|L2|L3|L4|L5> <agent|department|*> --reason r")
      raise(dir, level, target, args.flag("reason") ?? "no reason given", now)
      console.log(`${level} on ${target} raised; the supervisor aborts matching sessions on its next tick${level === "L4" ? " and restores the previous release" : ""}`)
      return true
    }
    case "resume": {
      requireTty("resume")
      const level = sub as Level
      const target = args.positional[2]
      if (!level || !target) throw new OperatorError("usage: holdco resume <level> <target>")
      clear(dir, level, target)
      console.log(`${level} on ${target} cleared`)
      return true
    }
    case "pilot": {
      if (sub === "baseline") {
        const config = loadConfig(dir)
        if (!Store.exists(dir)) throw new OperatorError("no company database to measure")
        // macOS needs to attach the WAL even after a clean shutdown removed the companion files.
        // Do not initialize or upgrade the store while reading historical observations.
        using db = new Database(NodePath.join(dir, ".holdco", "state.db"), { readwrite: true, create: false })
        db.exec("PRAGMA query_only=ON")
        console.log(JSON.stringify(baseline(db, config, now), null, 2))
        return true
      }
      const project = args.positional[2]
      if (!project || !["start", "report", "incident", "recovery", "review"].includes(sub ?? "")) {
        throw new OperatorError("usage: holdco pilot baseline | start|report <project> [--json] | incident|recovery|review <project> --note <text>")
      }
      const config = loadConfig(dir)
      const store = Store.open(dir)
      try {
        if (sub === "start") startPilot(store, config, project, now)
        if (sub === "incident" || sub === "recovery" || sub === "review") pilotNote(store, project, sub, args.flag("note") ?? "", now)
        const r = pilotReport(store, project, now)
        if (args.has("json")) console.log(JSON.stringify(r, null, 2))
        else {
          console.log(`${r.project} · ${r.started} – ${r.ends} · ${r.complete ? "measured" : "incomplete"} · ${r.recommendation}`)
          for (const w of r.weeks) {
            const agreement = w.agreement === null ? "—" : `${(w.agreement * 100).toFixed(1)}%`
            const median = w.median_ms === null ? "—" : `${Math.round(w.median_ms / 1000)}s`
            console.log(`Week ${w.week} · ${w.days}/7 active days · ${w.audits} audits · ${w.graded}/${r.weekly_target} graded · ${agreement} agreement`)
            console.log(`  ${w.session_tickets} tickets with successful sessions · ${w.completed} completed · ${w.declined} declined`)
            console.log(`  completed without intervention ${w.autonomous} · approval only ${w.approval_only} · assisted ${w.assisted}`)
            console.log(`  inbox ${w.inbox} · approval ${w.approvals} · manual ${w.manual} · other ${w.other} · per completion ${w.requests_per_completion?.toFixed(2) ?? "—"} (${w.extra_per_completion?.toFixed(2) ?? "—"} excluding approvals)`)
            console.log(`  ${median} median wait · ${w.decided} decided · ${w.open_at_close} open at close · ${w.expired} expired`)
            console.log(`  model ledger USD ${w.model_usd.toFixed(2)} · USD ${w.usd_per_completion?.toFixed(2) ?? "—"}/completion · ${w.outcomes.length} tickets with follow-up measurements`)
            console.log(`  recoveries ${w.recoveries.length} · rollbacks ${w.rollbacks.length} · incidents ${w.incidents.length} · unresolved actions ${w.unresolved.length}`)
          }
          for (const n of r.notes) console.log(`${new Date(n.at).toISOString()} ${n.kind} · ${n.note}`)
          for (const reason of r.reasons) console.log(`- ${reason}`)
        }
      } catch (e) { throw new OperatorError(e instanceof Error ? e.message : String(e)) }
      finally { store.close() }
      return true
    }
    case "audit": {
      const config = loadConfig(dir)
      const store = Store.open(dir)
      try {
        if (sub === undefined || sub === "sample") {
          const { due, graded, remaining } = auditRound(store, config, now)
          if (!due) console.log("This week's audit is complete.")
          else console.log(`Blind sample · ${graded} of ${graded + remaining.length} graded. Use holdco audit grade <id> approve|reject [--note n], then holdco audit done.`)
          for (const t of remaining) {
            const note = handoffEvent(store, t.id)?.note
            const subject = store.subject(t.id)
            const compare = subject?.commit_sha ? `git diff ${subject.base_sha}...${subject.commit_sha}` : `branch ${t.branch ?? "-"}`
            console.log(`  ${t.id} [${t.department}] ${t.title} — ${compare}\n    ${t.goal}\n    ${t.done_criteria.join("\n    ")}${note ? `\n    ${note}` : ""}`)
          }
        } else if (sub === "grade") {
          const id = args.positional[2] ?? ""
          const mine = args.positional[3]
          if (mine !== "approve" && mine !== "reject") throw new OperatorError("grade is approve or reject")
          const result = grade(store, config, now, id, mine, args.flag("note"))
          console.log(`${id}: you ${mine}, Verification ${result.judge} → ${result.agreement ? "agree" : "DISAGREE"}`)
        } else if (sub === "done") {
          const n = finishAudit(store, config, now)
          const l = store.labels()
          console.log(`audit recorded (${n} graded this week) · ${l.length} labels total, agreement ${l.length ? (l.filter((x) => x.agreement === 1).length / l.length).toFixed(2) : "n/a"}`)
        } else throw new OperatorError("usage: holdco audit [sample] | grade <id> approve|reject [--note n] | done")
      } finally {
        store.close()
      }
      return true
    }
    case "digest": {
      const config = loadConfig(dir)
      const store = Store.open(dir)
      console.log(renderDigest(config, store, now, latestReleaseTag(dir), activeControl(dir)))
      store.close()
      return true
    }
    case "release": {
      const config = loadConfig(dir)
      const store = Store.open(dir)
      const sup = new Supervisor({ companyRoot: dir, config, engines: new Map(), store, notifier: { send: async (_s, t) => console.log(t), heartbeat: async () => {} }, log: () => {} })
      try {
        const rc = store.candidate()
        if (sub === "withdraw") {
          if (!rc) throw new OperatorError("no candidate release to withdraw")
          if (!sup.withdraw(args.flag("note") ?? "withdrawn by the Operator", now)) throw new OperatorError("withdrawal pending. Check the organization working tree.")
          console.log(`${rc.tag} withdrawn. The organization is back on the current release.`)
          return true
        }
        const tag = sup.release(args.flag("note") ?? (rc ? `promoted ${rc.tag} by the Operator` : "manual release by the Operator"), now)
        if (!tag) throw new OperatorError("release refused. Check interrupts, pending replay or withdrawal, and Git.")
        return true
      } finally { await sup.stop(); store.close() }
    }
    case "promote": {
      requireTty("promote")
      const config = loadConfig(dir)
      const action = sub ?? (() => { throw new OperatorError("usage: holdco promote <action>") })()
      const store = Store.open(dir)
      try {
        const { from, to, restored } = promote(dir, store, config, now, action, saveConfig.bind(null, dir))
        console.log(`${action}: ${from} → ${to} (${restored ? "demotion lifted" : "company.yaml committed, the supervisor reloads it on the next tick"})`)
      } finally { store.close() }
      return true
    }
    case "swarm": {
      const id = sub === undefined ? undefined : Number(sub)
      if (id !== undefined && (!Number.isSafeInteger(id) || id <= 0)) throw new OperatorError("expected a positive swarm ID")
      const config = loadConfig(dir)
      const store = Store.open(dir)
      const safe = (s: string) => s.replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
      try {
        const rounds = swarmReport(store, now, id)
        if (id !== undefined) {
          const r = rounds[0]
          if (!r) throw new OperatorError(`unknown swarm #${id}`)
          if (args.has("json")) console.log(JSON.stringify(r, null, 2))
          else {
            console.log(`#${id} ${r.baselineOnly ? "baseline study" : r.kind} · ${r.scope} · USD ${r.cost.toFixed(3)} / ${r.budget.toFixed(3)}`)
            for (const l of r.lanes) console.log(`  ${l.lane}  ${l.status} · ${l.attempts} attempts`)
            for (const p of r.proposals) console.log(`  ${p.lane}  ${safe(p.title)} (${p.evidence.join(", ")})\n     ${safe(p.hypothesis)}\n     ${safe(p.intervention)}\n     Test  ${safe(p.test)}\n     Measure  ${safe(p.measure)}\n     Stop  ${safe(p.stop)}`)
            console.log(`${r.decision ?? "investigating"}  ${safe(r.reason ?? "")} · ${r.ticket_id ?? "—"} ${r.ticket_state ?? ""}`)
            if (r.follow_up && r.outcome.status !== "stopped") {
              const f = r.follow_up
              console.log(`  Check  ${f.after_hours}h after delivery${f.due_at === null ? "" : " · due " + new Date(f.due_at).toISOString()}${f.checked_at === null ? "" : " · checked " + new Date(f.checked_at).toISOString() + " (" + f.result + ")"}`)
            }
            console.log(JSON.stringify(r.outcome))
          }
          return true
        }
        const enabled = swarmEnabled(config)
        const holds = activeControl(dir).map((i) => `${i.level}/${i.target}`)
        if (store.candidate()) holds.push("canary")
        const active = pendingRound(store)?.id ?? null
        const org = Org.load(dir)
        const signals = (["improvement", "growth"] as const).flatMap((kind) => {
          const f = nextFocus(store, config, org, kind, now)
          return f ? [{ kind, baselineOnly: f.kind === "growth" && f.baselineOnly, scope: f.scope, evidence: f.evidence.map((e) => e.id) }] : []
        })
        if (args.has("json")) console.log(JSON.stringify({ enabled, active, holds, signals, rounds }, null, 2))
        else {
          console.log(`Swarm · ${!enabled ? "disabled" : active ? "active #" + active : "idle"}${holds.length ? " · held by " + holds.join(", ") : ""}`)
          for (const f of signals) console.log(`  signal · ${f.baselineOnly ? "baseline study" : f.kind} · ${f.scope} · ${f.evidence.length} sources`)
          for (const line of swarmLines(store, now)) console.log(safe(line))
          if (!rounds.length) console.log("No investigations yet. Analysis requires repeated defects or an unserved strategic milestone and spare capacity.")
        }
      } finally { store.close() }
      return true
    }
    case "documents": {
      const store = Store.open(dir)
      try {
        const result = sub ? deliveredDocument(store, sub) : documentIndex(store)
        if (!result) throw new OperatorError(`no active internal document for ${sub}`)
        if (args.has("json")) console.log(JSON.stringify(result, null, 2))
        else if (Array.isArray(result)) {
          for (const row of result) console.log(`${row.ticket_id}  ${row.path}`)
          if (!result.length) console.log("no internal documents")
        } else console.log(result.body.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ""))
      } finally { store.close() }
      return true
    }
    case "receipts":
    case "reconcile": {
      const id = sub === undefined ? undefined : Number(sub)
      if (id !== undefined && (!Number.isSafeInteger(id) || id <= 0)) throw new OperatorError("expected a positive action-log ID")
      const store = Store.open(dir)
      try {
        const warnings = cmd === "reconcile" ? await reconcilePayments(dir, store, process.env, Date.now, id) : []
        const rows = receiptSummary(store).filter((r) => id === undefined || r.log_id === id)
        if (!rows.length) console.log("no payment records")
        for (const row of rows) console.log(`#${row.log_id} ${row.kind}  ${row.provider_id ?? "unconfirmed"}  USD ${row.actual_usd ?? "?"} / ${row.max_usd ?? "?"}${row.issue ? "  " + row.issue : ""}`)
        if (warnings.length) throw new OperatorError(warnings.join("\n"))
      } finally { store.close() }
      return true
    }
    case "rollback": {
      requireTty("rollback")
      const id = Number(sub)
      const store = Store.open(dir)
      try {
        const action = await rollback({ root: dir, store }, id, args.flag("note") ?? "rolled back by the Operator", now)
        console.log(`rolled back action ${id} (${action})`)
      } catch (e) {
        throw new OperatorError(e instanceof Error ? e.message : String(e))
      } finally {
        store.close()
      }
      return true
    }
    case "project": {
      // D70: list | add <path> [--id --class --share --verify "cmd"] | set <id> [--share --class --verify "cmd"|none --kill …] | remove <id> [--force] | verify <id> [cmd…]
      const config = loadConfig(dir)
      const usage = "usage: holdco project list | add <path> [--create] [--id x] [--class core|experiment|maintenance|brand] [--share 0.3] [--verify \"bun test\"] | set <id> [--share 0.3] [--class …] [--verify \"cmd\"|none] [--kill \"…\"] [--min-tier T0..T3|none] [--merge local|github] | remove <id> [--force] | verify <id> [command…] | check <id> <name> [command…] | checker <id> [glob…]"
      const pct = (x: number) => `${Math.round(x * 100)}%`
      const shareArg = (v: string | undefined): number | undefined => {
        if (v === undefined) return undefined
        const n = Number(v.replace(/%$/, ""))
        if (!Number.isFinite(n) || n < 0) throw new OperatorError(`--share: a number between 0 and 1 (or a percent), not '${v}'`)
        return v.endsWith("%") || n > 1 ? n / 100 : n
      }
      const classArg = (v: string | undefined): ProjectClass | undefined => {
        if (v === undefined) return undefined
        if (!PROJECT_CLASSES.includes(v as ProjectClass)) throw new OperatorError(`--class: one of ${PROJECT_CLASSES.join(", ")}`)
        return v as ProjectClass
      }
      try {
        if (sub === "pause" || sub === "resume") {
          const id = args.positional[2] ?? ""
          const cur = config.projects.find((x) => x.id === id)
          if (!cur) throw new OperatorError(`usage: holdco project ${sub} <id> (${config.projects.map((x) => x.id).join(", ")})`)
          const { paused: _p, ...rest } = cur
          saveConfig(dir, { ...config, projects: config.projects.map((x) => (x.id === id ? (sub === "pause" ? { ...rest, paused: true } : rest) : x)) }, `project ${sub} ${id}`, config)
          console.log(sub === "pause" ? `${id} is paused: what is running finishes, nothing new starts there` : `${id} resumed`)
          return true
        }
        if (sub === undefined || sub === "list") {
          if (!config.projects.length) { console.log("no projects registered: holdco project add <path>"); return true }
          const store = Store.open(dir)
          const spent = Object.fromEntries(store.spentByProject(monthStart(config, now)).map((r) => [r.project ?? "", r.usd]))
          const advisory = budgetMode(config) === "advisory"
          const spentTotal = Object.values(spent).reduce((a, b) => a + b, 0)
          console.log(`id               class        share   ${advisory ? "spent · actual share " : "spent / cap (month) "}  open  path  ·  verify  ·  min tier`)
          for (const pr of config.projects) console.log(`${pr.id.padEnd(16)} ${pr.class.padEnd(12)} ${pct(pr.share).padStart(5)}   ${(advisory ? `$${(spent[pr.id] ?? 0).toFixed(2)} · ${spentTotal > 0 ? pct((spent[pr.id] ?? 0) / spentTotal) : "—"}` : `$${(spent[pr.id] ?? 0).toFixed(2)} / $${(pr.share * config.budget.monthly_usd).toFixed(2)}`).padStart(19)}  ${String(openTicketsFor(store, pr.id).length).padStart(4)}  ${pr.path}${pr.verify ? `  ·  ${renderVerify(pr.verify)}` : ""}${pr.min_tier ? `  ·  ≥${pr.min_tier}` : ""}`)
          // D90: what each project can be checked with beyond verify
          for (const pr of config.projects) {
            const checks = Object.entries(pr.checks ?? {})
            if (checks.length) console.log(`${pr.id} checks: ${checks.map(([n, argv]) => `${n} = ${renderVerify(argv)}`).join("; ")}`)
            if (pr.checker?.length) console.log(`${pr.id} checker paths (checked with the default branch's version; a change needs you): ${pr.checker.join(", ")}`)
          }
          const total = config.projects.reduce((a, pr) => a + pr.share, 0)
          if (total < 0.999) console.log(`${pct(1 - total)} of effort is unallocated (the CEO treats it as free)`)
          store.close()
          return true
        }
        if (sub === "verify") {
          const id = args.positional[2] ?? (() => { throw new OperatorError("usage: holdco project verify <id> [command…]   (no command clears it)") })()
          const argv = parseVerify(args.positional.slice(3).join(" ")) ?? []
          saveConfig(dir, setProject(config, id, { verify: argv }), `project ${id}: verify ${argv.length ? renderVerify(argv) : "cleared"}`, config)
          console.log(argv.length ? `${id}: Verification runs \`${renderVerify(argv)}\` before every judge; a failure rejects the ticket` : `${id}: verify command cleared`)
          return true
        }
        if (sub === "check") {
          // D90: a named command a ticket can be required to pass; the Operator defines it, agents only name it
          const id = args.positional[2] ?? (() => { throw new OperatorError("usage: holdco project check <id> <name> [command…]   (no command removes it)") })()
          const name = args.positional[3] ?? (() => { throw new OperatorError("usage: holdco project check <id> <name> [command…]   (no command removes it)") })()
          const argv = parseVerify(args.positional.slice(4).join(" ")) ?? []
          saveConfig(dir, setProject(config, id, { check: { name, argv } }), `project ${id}: check ${name} ${argv.length ? renderVerify(argv) : "removed"}`, config)
          console.log(argv.length ? `${id}: check '${name}' runs \`${renderVerify(argv)}\` for every ticket that requires it; a failure rejects the ticket` : `${id}: check '${name}' removed`)
          return true
        }
        if (sub === "checker") {
          // D90: the paths that define how the project is checked
          const id = args.positional[2] ?? (() => { throw new OperatorError("usage: holdco project checker <id> [glob…]   (no glob clears it)") })()
          const globs = args.positional.slice(3).flatMap((g) => g.split(",")).map((g) => g.trim()).filter(Boolean)
          saveConfig(dir, setProject(config, id, { checker: globs }), `project ${id}: checker ${globs.join(", ") || "cleared"}`, config)
          console.log(globs.length ? `${id}: a branch that changes ${globs.join(", ")} is checked with the default branch's version of them, and its merge needs your approval` : `${id}: checker paths cleared`)
          return true
        }
        if (sub === "add") {
          const path = args.positional[2] ?? (() => { throw new OperatorError("path is required") })()
          const verify = args.flag("verify")
          const r = addProject(dir, config, { path, ...(args.flag("id") ? { id: args.flag("id") as string } : {}), ...(classArg(args.flag("class")) ? { class: classArg(args.flag("class")) as ProjectClass } : {}), ...(shareArg(args.flag("share")) !== undefined ? { share: shareArg(args.flag("share")) as number } : {}), ...(parseVerify(verify ?? "") ? { verify: parseVerify(verify ?? "") as Array<string> } : {}), ...(args.flag("kill") ? { kill_criteria: args.flag("kill") as string } : {}), ...(args.has("create") ? { create: true } : {}) })
          saveConfig(dir, r.config, `project add ${r.project.id}`, config)
          if (r.created) console.log(r.created)
          console.log(`project ${r.project.id} registered at ${r.project.path} (${r.project.class}, ${pct(r.project.share)} of effort${r.project.verify ? `, verify: ${renderVerify(r.project.verify)}` : ""})`)
          return true
        }
        if (sub === "set") {
          const id = args.positional[2] ?? (() => { throw new OperatorError(usage) })()
          const verify = args.flag("verify")
          const kill = args.flag("kill")
          const mergeMode = args.flag("merge")
          if (mergeMode !== undefined && mergeMode !== "local" && mergeMode !== "github") throw new OperatorError("--merge: local or github")
          const minTier = args.flag("min-tier")
          if (minTier !== undefined && !["T0", "T1", "T2", "T3", "none"].includes(minTier)) throw new OperatorError("--min-tier: T0, T1, T2, T3 or none")
          const patch = { ...(mergeMode !== undefined ? { merge: mergeMode as "local" | "github" } : {}), ...(minTier !== undefined ? { min_tier: minTier === "none" ? null : (minTier as "T0" | "T1" | "T2" | "T3") } : {}), ...(shareArg(args.flag("share")) !== undefined ? { share: shareArg(args.flag("share")) as number } : {}), ...(classArg(args.flag("class")) ? { class: classArg(args.flag("class")) as ProjectClass } : {}), ...(verify !== undefined ? { verify: verify === "none" ? [] : (parseVerify(verify) ?? []) } : {}), ...(kill !== undefined ? { kill_criteria: kill === "none" ? null : kill } : {}) }
          if (!Object.keys(patch).length) throw new OperatorError(usage)
          const next = setProject(config, id, patch)
          saveConfig(dir, next, `project set ${id}`, config)
          const pr = next.projects.find((x) => x.id === id) as CompanyConfig["projects"][number]
          console.log(`${pr.id}: ${pr.class}, ${pct(pr.share)} of effort${pr.verify ? `, verify: ${renderVerify(pr.verify)}` : ""}${pr.min_tier ? `, every action at least ${pr.min_tier}` : ""}`)
          return true
        }
        if (sub === "remove") {
          const id = args.positional[2] ?? (() => { throw new OperatorError(usage) })()
          const store = Store.open(dir)
          try {
            const declined = removeProject(config, store, id, { force: args.has("force"), saveConfig: saveConfig.bind(null, dir) })
            console.log(`project ${id} removed${declined.length ? `; declined ${declined.join(", ")}` : ""} (its repository is untouched)`)
          } finally { store.close() }
          return true
        }
        throw new OperatorError(usage)
      } catch (e) {
        if (e instanceof ProjectError) throw new OperatorError(e.message)
        throw e
      }
    }
    case "roles":
    case "models": {
      const config = loadConfig(dir)
      if (sub === undefined || sub === "show") {
        console.log("role            engine:model[:effort]        (company.yaml:roles)")
        for (const kind of ROLE_KINDS) {
          const a = config.roles[kind]
          if (a) console.log(`${kind.padEnd(15)} ${formatAssignment(a)}`)
        }
        for (const [dept, a] of Object.entries(config.roles.by_department ?? {})) console.log(`${`senior@${dept}`.padEnd(15)} ${formatAssignment(a)}`)
        console.log("\ndefaults per engine (slot → model):")
        for (const id of ENGINE_IDS) console.log(`  ${id.padEnd(7)} ${Object.entries(MODEL_DEFAULTS[id]).map(([slot, a]) => `${slot}=${a.model}${a.effort ? `/${a.effort}` : ""}`).join("  ")}`)
        if (config.engines.codex) {
          const liveCodex = codexModels(config.engines.codex.prices, readCodexCachedModels(process.env))
          console.log(`\ncodex models available: ${liveCodex.join(", ")}`)
        }
        if (config.engines.agy) {
          const liveAgy = agyModels(discoverAgyModels(process.env), Object.keys(config.engines.agy.prices ?? {}))
          console.log(`\nagy models available (subscription): ${liveAgy.join(", ")}`)
        }
        console.log(`\nchange: holdco models set <role|senior@dept> <engine:model[:effort]>   ·   holdco models preset ${MODEL_MODES.join("|")}   ·   holdco engines enable <claude|codex|agy>`)
      } else if (sub === "prices") {
        console.log(`Codex list prices known to this kernel (USD per million tokens, checked ${PRICES_CHECKED_ON}):`)
        const client = clientState(dir, "codex").version
        for (const [m, p] of Object.entries(EXAMPLE_PRICES)) console.log(`  ${m.padEnd(13)} input ${p.input_per_mtok}  cached ${p.cached_input_per_mtok}  output ${p.output_per_mtok}${CODEX_MIN_CLIENT[m] ? `   needs Codex client ${CODEX_MIN_CLIENT[m]}+` : ""}`)
        console.log(`Codex client in this company: ${client ?? "not installed (holdco models preset codex|dual installs the adapter)"}`)
        if (config.engines.codex) {
          console.log("\ncompany.yaml:engines.codex.prices:")
          for (const [m, p] of Object.entries(config.engines.codex.prices)) console.log(`  ${m.padEnd(13)} input ${p.input_per_mtok}  cached ${p.cached_input_per_mtok}  output ${p.output_per_mtok}`)
        }
      } else if (sub === "set") {
        const target = args.positional[2] ?? ""
        const value = args.positional[3] ?? (() => { throw new OperatorError("usage: holdco roles set <role|senior@dept> <engine:model[:effort]>") })()
        const a = parseAssignment(value)
        let roles: CompanyConfig["roles"]
        if (target.startsWith("senior@")) {
          const dept = target.slice(7)
          roles = { ...config.roles, by_department: { ...(config.roles.by_department ?? {}), [dept]: a } }
        } else {
          if (!(ROLE_KINDS as ReadonlyArray<string>).includes(target)) throw new OperatorError(`unknown role '${target}'; one of ${ROLE_KINDS.join(", ")} or senior@<dept>`)
          roles = { ...config.roles, [target as RoleKind]: a }
        }
        // a model the installed Codex client is too old for is refused; --force is for a client the kernel could not read
        const gap = a.engine === "codex" && !args.has("force") ? codexClientGap(a.model, clientState(dir, "codex").version) : undefined
        if (gap !== undefined) throw new OperatorError(`${gap}\n(--force assigns it anyway)`)
        const discoveredCodex = a.engine === "codex" ? readCodexCachedModels(process.env) : []
        const exit = Schema.decodeUnknownExit(CompanyConfig, { errors: "all" })({ ...config, roles, engines: withTablePrice(config.engines, a, discoveredCodex) })
        if (Exit.isFailure(exit)) throw new OperatorError(`refused:\n${String(exit.cause)}`)
        saveConfig(dir, exit.value, `roles: ${target} → ${value}`, config)
        console.log(`${target} → ${value} (company.yaml committed; applies to sessions started from the next tick)`)
      } else if (sub === "preset") {
        const mode = args.positional[2] as ModelMode
        if (!MODEL_MODES.includes(mode)) throw new OperatorError(`usage: holdco roles preset ${MODEL_MODES.join("|")}`)
        const roles = { ...defaultRoles(mode, { coo: config.modules.executive === "ceo+coo", improvement: config.modules.improvement.enabled, juniors: config.modules.juniors.enabled }), ...(config.roles.by_department ? { by_department: config.roles.by_department } : {}) }
        const needsClaude = mode === "claude" || mode === "dual" || mode === "all"
        const needsCodex = mode === "codex" || mode === "dual" || mode === "all"
        const needsAgy = mode === "agy" || mode === "all"
        const claude = config.engines.claude ?? (needsClaude ? { auth: "subscription" as const, auth_env: "ANTHROPIC_API_KEY" } : undefined)
        const codexHome = process.env["CODEX_HOME"] ?? NodePath.join(process.env["HOME"] ?? "", ".codex")
        const codexLoggedIn = existsSync(NodePath.join(codexHome, "auth.json"))
        // An existing codex entry on api_key with no key in the environment but a ChatGPT login present
        // switches to the login: the preset's default was written before anyone knew which exists.
        const codex = config.engines.codex
          ? { ...config.engines.codex, prices: { ...config.engines.codex.prices }, ...(config.engines.codex.auth !== "subscription" && codexLoggedIn && !process.env["OPENAI_API_KEY"] ? { auth: "subscription" as const } : {}) }
          : needsCodex
            ? { auth: (codexLoggedIn || !process.env["OPENAI_API_KEY"] ? "subscription" : "api_key") as "subscription" | "api_key", auth_env: "OPENAI_API_KEY", prices: {} as Record<string, { input_per_mtok: number; cached_input_per_mtok: number; output_per_mtok: number }> }
            : undefined
        const agy = config.engines.agy ?? (needsAgy ? { auth: "subscription" as const } : undefined)
        if (claude && !config.engines.claude) console.log("engines.claude added: Claude subscription (`claude login`)")
        if (codex && !config.engines.codex) console.log(`engines.codex added: ${codex.auth === "subscription" ? "ChatGPT login (codex login; auth.json is copied into each session)" : "API key from OPENAI_API_KEY"}`)
        else if (codex && config.engines.codex && codex.auth !== config.engines.codex.auth) console.log("engines.codex: auth → subscription (ChatGPT login found, no OPENAI_API_KEY)")
        if (agy && !config.engines.agy) console.log("engines.agy added: Antigravity CLI subscription (`agy login`; models read from `agy models`)")
        if (codex) {
          const used = Object.entries(roles).filter(([k]) => k !== "by_department").map(([, a]) => a as { engine: string; model: string })
          for (const a of used) {
            if (a.engine === "codex" && codex.prices[a.model] === undefined && a.model in EXAMPLE_PRICES) codex.prices[a.model] = EXAMPLE_PRICES[a.model as keyof typeof EXAMPLE_PRICES]
          }
        }
        // An engine no role uses is dropped (except in `all` mode, which intentionally keeps all three available).
        const engines: Record<string, unknown> = { ...config.engines, ...(claude ? { claude } : {}), ...(codex ? { codex } : {}), ...(agy ? { agy } : {}) }
        if (mode !== "all") {
          const usedEngines = new Set(Object.entries(roles).flatMap(([k, a]) => (k === "by_department" ? Object.values(a as Record<string, { engine: string }>) : [a as { engine: string }])).map((a) => a.engine))
          for (const id of Object.keys(engines)) if (!usedEngines.has(id)) { delete engines[id]; console.log(`engines.${id} removed: no role uses it`) }
        }
        const exit = Schema.decodeUnknownExit(CompanyConfig, { errors: "all" })({ ...config, roles, engines })
        if (Exit.isFailure(exit)) throw new OperatorError(`the ${mode} defaults do not fit this company (is the engine configured under engines?):\n${String(exit.cause)}`)
        saveConfig(dir, exit.value, `roles: ${mode} defaults`, config)
        ensureEngineDeps(dir, exit.value)
        for (const kind of ROLE_KINDS) if (exit.value.roles[kind]) console.log(`${kind.padEnd(15)} ${formatAssignment(assignmentFor(exit.value, kind))}`)
        if (needsCodex && !codexLoggedIn && codex?.auth === "subscription") console.log("note: no ~/.codex/auth.json yet — run `codex login`, then holdco doctor")
      } else throw new OperatorError(`usage: holdco models [show] | set <role|senior@dept> <engine:model[:effort]> | preset ${MODEL_MODES.join("|")} | prices   (holdco roles is the same command)`)
      return true
    }
    case "engines": {
      // [show] | check | update [claude|codex|all] [--to <version>] | revert <id> | verify <id> | resume <id>
      // The client (SDK and the CLI it bundles) each engine's sessions run on: engine/client.ts.
      const config = loadConfig(dir)
      const ids = Object.keys(config.engines) as Array<EngineId>
      const pick = (arg: string | undefined): Array<EngineId> => {
        if (arg === undefined || arg === "all") return ids
        if (!(ids as Array<string>).includes(arg)) throw new OperatorError(`engine '${arg}' is not configured here; one of ${ids.join(", ")}`)
        return [arg as EngineId]
      }
      const show = (latest = readLatest(dir)) => {
        for (const id of ids) {
          const c = clientState(dir, id)
          const newer = updateFor(c, latest)
          const where = c.from === "company" ? `installed by this company; the adapter ships ${c.shipped ?? "?"}` : c.from === "adapter" ? "the one the adapter ships with" : "adapter not installed"
          if (c.unverified) console.log(`${id.padEnd(7)} ${c.package} ${c.unverified} is installed here but its checks have not passed, so it is not used: holdco engines update ${id} --to ${c.unverified}, or holdco engines revert ${id}`)
          console.log(`${id.padEnd(7)} ${c.package} ${c.version ?? "—"}  (${where})${newer ? `   → ${newer} available: holdco engines update ${id}` : latest?.latest[id] ? "   up to date" : ""}${latest?.errors[id] ? `   (check failed: ${latest.errors[id]})` : ""}`)
        }
        console.log(latest ? `checked ${new Date(latest.checked_at).toISOString().slice(0, 16).replace("T", " ")} UTC` : "not checked yet: holdco engines check")
        // D98: an engine that is failing sessions for a reason that is not the work
        const store = Store.open(dir)
        try { for (const id of ids) { const b = readBreaker(store, id); if (tripped(b)) console.log(`waiting: ${renderBreaker(b, now)} — holdco engines resume ${id} tries at once`) } } finally { store.close() }
      }
      if (sub === undefined || sub === "show") show()
      else if (sub === "enable") {
        const raw = args.positional[2]
        if (!raw || !(ENGINE_IDS as ReadonlyArray<string>).includes(raw)) throw new OperatorError(`usage: holdco engines enable <${ENGINE_IDS.join("|")}>`)
        const id = raw as EngineId
        if (config.engines[id]) { console.log(`engines.${id} is already configured`); return true }
        const codexHome = process.env["CODEX_HOME"] ?? NodePath.join(process.env["HOME"] ?? "", ".codex")
        const codexLoggedIn = existsSync(NodePath.join(codexHome, "auth.json"))
        const entry = id === "agy"
          ? { auth: "subscription" as const }
          : id === "claude"
            ? { auth: "subscription" as const, auth_env: "ANTHROPIC_API_KEY" }
            : { auth: (codexLoggedIn || !process.env["OPENAI_API_KEY"] ? "subscription" : "api_key") as "subscription" | "api_key", auth_env: "OPENAI_API_KEY", prices: { ...EXAMPLE_PRICES } }
        const exit = Schema.decodeUnknownExit(CompanyConfig, { errors: "all" })({ ...config, engines: { ...config.engines, [id]: entry } })
        if (Exit.isFailure(exit)) throw new OperatorError(`refused:\n${String(exit.cause)}`)
        saveConfig(dir, exit.value, `engines: enable ${id}`, config)
        ensureEngineDeps(dir, exit.value)
        console.log(`engines.${id} enabled (${entry.auth}); assign roles with \`holdco models set <role> ${id}:<model>\``)
      } else if (sub === "check") show(await checkLatest(dir, ids, now))
      else if (sub === "update") {
        const to = args.flag("to")
        const targets = pick(args.positional[2])
        if (to !== undefined && targets.length !== 1) throw new OperatorError("--to needs one engine: holdco engines update codex --to 0.174.0")
        let failed = false
        for (const id of targets) {
          try {
            console.log(`${id}: installing ${to ?? "the latest"} ${CLIENT_PACKAGE[id]} and running the kernel's checks on it…`)
            console.log((await updateClient(dir, id, to)).note)
          } catch (e) {
            if (!(e instanceof ClientError)) throw e
            failed = true
            console.error(e.message)
          }
        }
        if (failed) throw new OperatorError("not every engine was updated (see above)")
      } else if (sub === "revert") {
        const id = args.positional[2]
        if (id === undefined) throw new OperatorError(`usage: holdco engines revert <${ENGINE_IDS.join("|")}>`)
        try { console.log(revertClient(dir, pick(id)[0] as EngineId).note) } catch (e) { throw e instanceof ClientError ? new OperatorError(e.message) : e }
      } else if (sub === "resume") {
        // D98: what stopped the engine is fixed (logged in again, credit added): do not wait out the rest
        const id = args.positional[2]
        if (id === undefined) throw new OperatorError(`usage: holdco engines resume <${ENGINE_IDS.join("|")}>`)
        const engine = pick(id)[0] as EngineId
        const store = Store.open(dir)
        try {
          const b = readBreaker(store, engine)
          clearBreaker(store, engine)
          console.log(tripped(b) ? `${engine}: was waiting (${renderBreaker(b, now)}); sessions on it start again at the next tick` : `${engine} was not waiting`)
        } finally { store.close() }
      } else if (sub === "verify") {
        // the adapter's probe on the client this company runs; one line per check, exit 1 when any fails
        const id = pick(args.positional[2])[0] as EngineId
        if (args.positional[2] === undefined) throw new OperatorError(`usage: holdco engines verify <${ENGINE_IDS.join("|")}>`)
        const engine = (await loadEngines(config, dir)).get(id) as Engine
        const c = engine.client?.()
        console.log(`${id}: ${c ? `${c.package} ${c.version ?? "?"} (${c.from})` : "client unknown"}`)
        const scratch = mkdtempSync(NodePath.join(tmpdir(), `holdco-verify-${id}-`))
        let bad = 0
        try {
          for (const r of await engine.probe?.({ scratchDir: scratch, hookCommand: NodePath.join(dir, ".claude", "hooks", "pre-tool-use") }) ?? []) {
            if (!r.ok) bad++
            console.log(`${r.ok ? "ok  " : "FAIL"} ${r.name}${r.detail ? ` — ${r.detail}` : ""}`)
          }
        } catch (e) {
          bad++
          console.log(`FAIL the probe ran — ${String(e).split("\n")[0]}`)
        } finally {
          rmSync(scratch, { recursive: true, force: true })
        }
        if (bad > 0) throw new OperatorError(`${bad} check${bad === 1 ? "" : "s"} failed on this client`)
      } else throw new OperatorError("usage: holdco engines [show] | check | update [claude|codex|all] [--to <version>] | revert <claude|codex> | verify <claude|codex> | resume <claude|codex>")
      return true
    }
    case "service": {
      // install | start | stop | restart | status | logs | uninstall | show — the company as a background
      // service (launchd on macOS, a systemd user unit on Linux), so no terminal has to stay open.
      const config = loadConfig(dir)
      const bin = NodePath.join(dir, "node_modules", ".bin", "holdco")
      const q = (s: string) => (/[\s"'$]/.test(s) ? `"${s.replace(/"/g, "\\\"")}"` : s) // systemd quoting
      const x = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;") // plist strings are XML
      const envFile = envFilePath(config.company.name)
      const logFile = NodePath.join(dir, ".holdco", "supervisor.log")
      const home = process.env["HOME"] ?? dir
      const path = process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin" // the Operator's PATH: bun, claude, codex, gh live there
      const dashboardUrl = `http://127.0.0.1:${process.env["HOLDCO_DASHBOARD_PORT"] ?? config.runtime.dashboard_port ?? 7117}/?t=${dashboardToken(dir)}`
      const status = () => { const pid = supervisorPid(dir); console.log(`${config.company.name}: supervisor ${pid ? `running (pid ${pid})` : "not running"}\ndashboard: ${dashboardUrl}\nlog: ${logFile}`); return pid }
      const waitUp = async () => { for (let i = 0; i < 120; i++) { if (supervisorPid(dir)) return true; await Bun.sleep(500) } return false } // doctor (sandbox probes, logins, usage endpoints) runs before the pid is written
      const run = (cmd: string, args: Array<string>) => spawnSync(cmd, args, { stdio: "pipe", encoding: "utf8" })
      // D85: the service manager must give a stopping supervisor the executor grace period (plus a minute) before it kills anything
      const stopSeconds = Math.ceil(durationMs(config.runtime.executor_stop_grace ?? EXECUTOR_STOP_GRACE_DEFAULT) / 1000) + 60
      const action = sub ?? "show"
      if (action === "logs") { spawnSync("tail", ["-n", "100", "-f", logFile], { stdio: "inherit" }); return true }
      if (action === "status") { status(); return true }
      if (config.runtime.host === "linux-systemd") {
        const name = `holdco-${config.company.name}`
        const unit = [
          "[Unit]", `Description=Holdco company: ${config.company.name}`, "After=network-online.target", "",
          "[Service]", `WorkingDirectory=${dir}`, `Environment="PATH=${path}"`, `EnvironmentFile=-${envFile}`, `ExecStartPre=${q(bin)} doctor`, `ExecStart=${q(bin)} supervise`, "Restart=always", "RestartSec=10", "KillMode=mixed", `TimeoutStopSec=${stopSeconds}`, "",
          "[Install]", "WantedBy=default.target", "",
        ].join("\n")
        const out = NodePath.join(home, ".config", "systemd", "user", `${name}.service`)
        if (action === "show") { console.log(unit); return true }
        if (action === "install" || action === "start" || action === "restart") {
          mkdirSync(NodePath.dirname(out), { recursive: true })
          writeFileSync(out, unit)
          run("systemctl", ["--user", "daemon-reload"])
          const r = run("systemctl", ["--user", action === "restart" ? "restart" : "enable", ...(action === "restart" ? [name] : ["--now", name])])
          if (r.status !== 0) throw new OperatorError(`systemctl failed: ${r.stderr.trim()}`)
          run("loginctl", ["enable-linger"]) // keeps the user's services alive after logout
          console.log(`${action === "restart" ? "restarted" : "installed and started"} ${name} (${out})`)
          if (!(await waitUp())) console.log("the supervisor has not written its pid yet; check holdco service logs")
          status()
          return true
        }
        if (action === "stop") { run("systemctl", ["--user", "stop", name]); console.log(`stopped ${name}`); return true }
        if (action === "uninstall") { run("systemctl", ["--user", "disable", "--now", name]); rmSync(out, { force: true }); run("systemctl", ["--user", "daemon-reload"]); console.log(`removed ${out}`); return true }
      } else if (config.runtime.host === "macos-launchd") {
        const label = `dev.holdco.${config.company.name}`
        const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key><array><string>${x(bin)}</string><string>supervise</string></array>
  <key>WorkingDirectory</key><string>${x(dir)}</string>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${x(path)}</string><key>HOME</key><string>${x(home)}</string><key>HOLDCO_CAFFEINATE</key><string>1</string></dict>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ExitTimeOut</key><integer>${stopSeconds}</integer>
  <key>StandardOutPath</key><string>${x(logFile)}</string>
  <key>StandardErrorPath</key><string>${x(logFile)}</string>
</dict></plist>
`
        const out = NodePath.join(home, "Library", "LaunchAgents", `${label}.plist`)
        const domain = `gui/${process.getuid?.() ?? 501}`
        if (action === "show") { console.log(plist); return true }
        if (action === "install" || action === "start" || action === "restart") {
          mkdirSync(NodePath.dirname(out), { recursive: true })
          writeFileSync(out, plist)
          // bootout is asynchronous: wait until the old copy is gone, or bootstrap answers "Input/output error".
          run("launchctl", ["bootout", `${domain}/${label}`])
          for (let i = 0; i < 20 && run("launchctl", ["print", `${domain}/${label}`]).status === 0; i++) await Bun.sleep(250)
          run("launchctl", ["enable", `${domain}/${label}`]) // a disabled label (after an earlier bootout -w) refuses to load
          let r = run("launchctl", ["bootstrap", domain, out])
          for (let i = 0; r.status !== 0 && i < 3; i++) { await Bun.sleep(1000); r = run("launchctl", ["bootstrap", domain, out]) }
          if (r.status !== 0) throw new OperatorError(`launchctl bootstrap failed: ${(r.stderr || r.stdout).trim()}\nIf it keeps failing: launchctl bootout ${domain}/${label}; then run this again.`)
          console.log(`${action === "restart" ? "restarted" : "installed and started"} ${label} (${out}); it starts again at login and after crashes`)
          if (!(await waitUp())) console.log("the supervisor has not written its pid yet; check holdco service logs")
          status()
          console.log("note: a closed laptop sleeps; caffeinate keeps it awake only while open and on power")
          return true
        }
        if (action === "stop") { run("launchctl", ["bootout", `${domain}/${label}`]); for (let i = 0; i < 20 && run("launchctl", ["print", `${domain}/${label}`]).status === 0; i++) await Bun.sleep(250); console.log(`stopped ${label}`); return true }
        if (action === "uninstall") { run("launchctl", ["bootout", `${domain}/${label}`]); rmSync(out, { force: true }); console.log(`removed ${out}`); return true }
      } else throw new OperatorError("runtime.host is manual: run `holdco supervise` yourself (doctor warns that this is not 24/7)")
      throw new OperatorError("usage: holdco service install|start|stop|restart|status|logs|uninstall|show")
    }
    default:
      return false
  }
}

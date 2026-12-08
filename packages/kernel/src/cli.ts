#!/usr/bin/env bun
/**
 * holdco — the Holdco kernel CLI.
 *
 *   holdco init                            Interactive: a company that passes doctor
 *   holdco init <dir> [--preset p] [--github h] [--project repo] [--name n] [--no-git]
 *                                        Create a company repository (see also: bunx create-holdco)
 *   holdco doctor [--dir d]                Preflight; launchers must refuse to start agents unless it passes
 *   holdco smoke [--cap usd] [--minutes n] One real ticket end to end with a hard per-session cap
 *   holdco dashboard [--port n] [--open]  The Operator's console (inbox, tickets, audit, quality, releases, spend, controls)
 *   holdco telegram [setup]               Pair the Telegram bot with your chat; run the bridge without the supervisor
 *   holdco build-hook [--dir d]            Compile the enforcement hook into <dir>/.claude/hooks/
 *   holdco config check <company.yaml>     Validate a configuration, including composition rules
 *   holdco engines [show|check|update|revert|verify|resume] [--dir d]  What each engine guarantees; the client it runs on; an engine that is waiting out a fault
 *   holdco validate brief|return <file> [--brief f]
 *   holdco presets                          List presets
 *   holdco schemas emit|check               Generated JSON Schemas (kernel development)
 *   holdco examples emit|check              Generated example configs (kernel development)
 *
 * The hook (hook.ts) is compiled separately and never loads this file.
 */
import { spawnSync } from "node:child_process"
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as NodePath from "node:path"
import { Cause, Effect, Exit, Schema } from "effect"
import { assignments, authMode, CompanyConfig, ENGINE_IDS, type EngineId, Preset, ROLE_KINDS } from "./config/company.ts"
import { loadOperatorEnv } from "./cli/env.ts"
import { createFromAnswers, runWizard, WizardFailed } from "./cli/wizard.ts"
import { compensations } from "./engine/compensation.ts"
import { decideSandbox } from "./supervisor/sandbox.ts"
import type { Engine } from "./engine/types.ts"
import { Brief } from "./protocol/brief.ts"
import { Return } from "./protocol/return.ts"
import { assemble } from "./scaffold/assemble.ts"
import { renderCompanyYaml, scaffold } from "./scaffold/scaffold.ts"
import { loadPreset, presetNames, TemplateError } from "./scaffold/templates.ts"
import { InterruptsFileJson } from "./schema/interrupts.ts"
import { crossCheck, validateBrief, validateReturn } from "./validate.ts"

const KERNEL_ROOT = NodePath.resolve(import.meta.dir, "..")
const MONOREPO_ROOT = NodePath.resolve(KERNEL_ROOT, "..", "..")
const KERNEL_VERSION: string = JSON.parse(readFileSync(NodePath.join(KERNEL_ROOT, "package.json"), "utf8")).version

// ── args ───────────────────────────────────────────────────────────────────

const argv = process.argv.slice(2)
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 ? argv[i + 1] : undefined
}
const has = (name: string): boolean => argv.includes(`--${name}`)
const VALUE_FLAGS: ReadonlySet<string> = new Set(["dir", "preset", "github", "name", "brief", "title", "goal", "why", "criteria", "dept", "project", "action", "priority", "note", "reason", "id", "class", "share", "kill", "mission", "timezone", "autonomy", "cap", "minutes", "port", "dashboard-port", "verify", "min-tier", "project-id", "merge", "needs", "parent", "kind", "into", "checks", "key"])
const positional: Array<string> = []
// `holdco project verify <id> <command…>`: everything after the id is the command, flags included (`cargo test --release`).
// D90: the same for `holdco project check <id> <name> <command…>`, after the name.
const rawFrom = argv[0] === "project" && argv[1] === "verify" ? 3 : argv[0] === "project" && argv[1] === "check" ? 4 : undefined
const rawCommand = rawFrom === undefined ? undefined : argv.slice(rawFrom)
for (let i = 0; i < (rawFrom ?? argv.length); i++) {
  const a = argv[i] as string
  if (a.startsWith("--")) {
    if (VALUE_FLAGS.has(a.slice(2))) i++
    continue
  }
  positional.push(a)
}
if (rawCommand) positional.push(...rawCommand)
const instanceDir = (): string => NodePath.resolve(flag("dir") ?? process.cwd())

const fail = (msg: string): never => {
  process.stderr.write(`${msg}\n`)
  process.exit(1)
}

// ── schemas and examples (kernel development) ──────────────────────────────

const SCHEMAS = [
  { name: "brief", schema: Brief, source: "src/protocol/brief.ts" },
  { name: "return", schema: Return, source: "src/protocol/return.ts" },
  { name: "company", schema: CompanyConfig, source: "src/config/company.ts" },
  { name: "preset", schema: Preset, source: "src/config/company.ts" },
] as const

const renderSchema = (s: (typeof SCHEMAS)[number]): string => {
  const doc = Schema.toJsonSchemaDocument(s.schema, { onExcessProperty: "error" })
  const out: Record<string, unknown> = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: `https://holdco.dev/schema/${s.name}.schema.json`,
    $comment: `GENERATED from @holdco/kernel ${s.source}. Do not edit. Cross-field rules are enforced only by the kernel.`,
    ...doc.schema,
  }
  if (Object.keys(doc.definitions).length > 0) out["$defs"] = doc.definitions
  return `${JSON.stringify(out, null, 2)}\n`
}
const schemaPath = (name: string) => NodePath.join(KERNEL_ROOT, "schema", `${name}.schema.json`)
const staleSchemas = () =>
  SCHEMAS.filter((s) => !existsSync(schemaPath(s.name)) || readFileSync(schemaPath(s.name), "utf8") !== renderSchema(s)).map((s) => s.name)

const examplePath = (preset: string) => NodePath.join(MONOREPO_ROOT, "examples", `company.${preset}.yaml`)
const renderExample = (preset: string): string => {
  const r = assemble(loadPreset(preset))
  if (!r.ok) throw new Error(`${preset}: ${r.errors.join("; ")}`)
  return renderCompanyYaml(r.config, preset)
}
const staleExamples = () =>
  presetNames().filter((p) => !existsSync(examplePath(p)) || readFileSync(examplePath(p), "utf8") !== renderExample(p))

// ── config ─────────────────────────────────────────────────────────────────

const decodeConfig = (file: string): { config?: CompanyConfig; errors: Array<string> } => {
  let input: unknown
  try {
    input = Bun.YAML.parse(readFileSync(file, "utf8"))
  } catch (e) {
    return { errors: [`cannot read or parse ${file}: ${String(e)}`] }
  }
  const exit = Schema.decodeUnknownExit(CompanyConfig, { errors: "all", onExcessProperty: "error" })(input)
  if (Exit.isSuccess(exit)) return { config: exit.value, errors: [] }
  const err = Cause.squash(exit.cause)
  return { errors: [err instanceof Error ? err.message : String(err)] }
}

// ── engines ────────────────────────────────────────────────────────────────

/** Load an engine adapter as the company resolves it (its own node_modules), not as the kernel does. */
const loadEngine = async (id: EngineId, dir: string): Promise<Pick<Engine, "capabilities" | "probe" | "loginStatus" | "quota" | "client" | "models"> | string> => {
  try {
    const path = Bun.resolveSync(`@holdco/engine-${id}`, dir)
    const mod = await import(path)
    mod.engine?.useCompany?.(dir) // a client the company installed is used instead of the adapter's own
    return mod.engine ?? `@holdco/engine-${id} does not export 'engine'`
  } catch (e) {
    return `@holdco/engine-${id} is not installed in ${dir} (${String(e).split("\n")[0]})`
  }
}

// ── doctor ─────────────────────────────────────────────────────────────────

type Check = { readonly name: string; readonly ok: boolean; readonly warn?: boolean; readonly note?: string }

/** Newest mtime under a file or directory. */
const newestMtime = (p: string): number => {
  try {
    const st = statSync(p)
    if (!st.isDirectory()) return st.mtimeMs
    return Math.max(st.mtimeMs, ...readdirSync(p).map((e) => newestMtime(NodePath.join(p, e))))
  } catch { return 0 }
}

/** The compiled guard is rebuilt when the kernel's hook sources are newer than it, so `git pull` is enough. */
const buildHook = (dir: string): { ok: boolean; out: string; error?: string } => {
  const out = NodePath.join(dir, ".claude", "hooks", "pre-tool-use")
  mkdirSync(NodePath.dirname(out), { recursive: true })
  const r = spawnSync("bun", ["build", NodePath.join(KERNEL_ROOT, "src", "hook.ts"), "--compile", "--minify", "--bytecode", "--outfile", out], { encoding: "utf8" })
  return r.status === 0 ? { ok: true, out } : { ok: false, out, error: r.stderr }
}
const ensureHookFresh = (dir: string): string | undefined => {
  const bin = NodePath.join(dir, ".claude", "hooks", "pre-tool-use")
  if (!existsSync(bin)) return undefined
  const src = Math.max(...["hook.ts", "hooks", "policy", "config", "schema"].map((d) => newestMtime(NodePath.join(KERNEL_ROOT, "src", d))))
  if (src <= statSync(bin).mtimeMs) return undefined
  const r = buildHook(dir)
  return r.ok ? "guard rebuilt: the kernel's hook sources were newer than the binary" : `guard rebuild failed: ${r.error}`
}

const doctor = async (dir: string): Promise<Array<Check>> => {
  const checks: Array<Check> = []
  const rebuilt = ensureHookFresh(dir)
  if (rebuilt) console.log(rebuilt)
  const add = (name: string, ok: boolean, note?: string, warn = false) =>
    checks.push({ name, ok, ...(warn ? { warn } : {}), ...(note === undefined ? {} : { note }) })

  const { config, errors } = decodeConfig(NodePath.join(dir, "company.yaml"))
  add("company.yaml is valid", config !== undefined, errors.join("; ") || undefined)

  const hookBin = NodePath.join(dir, ".claude", "hooks", "pre-tool-use")
  let executable = false
  try {
    accessSync(hookBin, constants.X_OK)
    executable = true
  } catch {}
  add("hook binary exists and is executable", executable, executable ? undefined : "run: holdco build-hook")

  for (const [file, label] of [[".claude/settings.json", "Claude Code"], [".codex/hooks.json", "Codex"]] as const) {
    const p = NodePath.join(dir, file)
    add(`${label} hook registration (${file})`, existsSync(p) && readFileSync(p, "utf8").includes(".claude/hooks/pre-tool-use"))
  }

  const control = NodePath.join(dir, "control", "interrupts.json")
  add("control/interrupts.json is valid", existsSync(control) && Exit.isSuccess(Schema.decodeUnknownExit(InterruptsFileJson)(readFileSync(control, "utf8"))))

  if (executable) {
    const scratch = mkdtempSync(NodePath.join(tmpdir(), "holdco-doctor-"))
    try {
      const run = (input: string) =>
        spawnSync(hookBin, [], {
          input,
          env: { PATH: process.env["PATH"] ?? "", HOLDCO_COMPANY_ROOT: scratch, AGENT_ID: "engineering-senior", AGENT_DEPT: "engineering" },
          encoding: "utf8",
        }).status
      const write = (p: string) => JSON.stringify({ tool_name: "Write", tool_input: { file_path: p } })
      // Codex puts the patch text in tool_input.command (developers.openai.com/codex/hooks).
      const patch = (p: string) => JSON.stringify({ tool_name: "apply_patch", tool_input: { command: `*** Begin Patch\n*** Update File: ${p}\n*** End Patch` } })
      add("hook blocks a Claude-style write to governance/", run(write("governance/policy.md")) === 2)
      add("hook blocks a Codex-style patch to governance/", run(patch("governance/policy.md")) === 2)
      add("hook allows a write to src/", run(write("src/a.ts")) === 0)
      add("hook fails closed on malformed input", run("not json") === 2)
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  }

  const tags = spawnSync("git", ["tag", "--list", "r*"], { cwd: dir, encoding: "utf8" })
  add("a release tag exists (r0 or later)", tags.status === 0 && tags.stdout.trim().length > 0, "sessions are built from the latest release tag")

  if (config) {
    for (const id of Object.keys(config.engines) as Array<EngineId>) {
      const engine = await loadEngine(id, dir)
      {
        // which client sessions run on; one the company installed without its checks passing is not used
        const { clientState } = await import("./engine/client.ts")
        const c = clientState(dir, id)
        if (c.from !== "missing") add(`engine '${id}' client: ${c.package} ${c.version ?? "?"} (${c.from === "company" ? `installed by this company; the adapter ships ${c.shipped ?? "?"}` : "the one the adapter ships with"})`, true)
        if (c.unverified) add(`engine '${id}': ${c.package} ${c.unverified} is installed here but not in use`, false, `its checks have not passed; holdco engines update ${id} --to ${c.unverified} runs them, holdco engines revert ${id} removes it`, true)
      }
      add(`engine '${id}' adapter installed`, typeof engine !== "string", typeof engine === "string" ? `${engine.split("\n")[0]}; run holdco models preset <mode> again or add @holdco/engine-${id} to package.json and bun install` : undefined)
      if (typeof engine !== "string" && engine.probe !== undefined && executable) {
        const scratch = mkdtempSync(NodePath.join(tmpdir(), `holdco-probe-${id}-`))
        try {
          for (const r of await engine.probe({ scratchDir: scratch, hookCommand: hookBin })) add(r.name, r.ok, r.detail)
        } catch (e) {
          add(`engine '${id}' sandbox probe ran`, false, String(e).split("\n")[0])
        } finally {
          rmSync(scratch, { recursive: true, force: true })
        }
      }
      const e = config.engines[id]
      if (authMode(e) === "api_key") {
        const auth = e?.auth_env
        add(`engine '${id}' API key (${auth})`, auth !== undefined && (process.env[auth] ?? "") !== "", "set it in the env file the service loads")
      } else if (typeof engine !== "string" && engine.loginStatus !== undefined) {
        const { sessionEnv } = await import("./supervisor/supervisor.ts")
        const r = await engine.loginStatus(sessionEnv(config, id, process.env))
        add(`engine '${id}' subscription, as a session sees it: ${r.name}`, r.ok, r.ok ? undefined : `${r.detail ?? ""}; for headless use run \`claude setup-token\` and put CLAUDE_CODE_OAUTH_TOKEN in the env file`.replace(/^; /, ""))
        // D72: the plan's rate-limit windows are the company's real budget; the supervisor polls them and pauses an engine past budget.quota.pause_at
        if (r.ok && engine.quota) {
          try {
            const q = await engine.quota(process.env)
            add(`engine '${id}' plan limits readable${q ? `: ${q.windows.map((w) => `${w.label} ${Math.round(w.usedPct)}%`).join(", ") || "no windows reported"}` : ""}`, q !== undefined, "no subscription token found on this host; the kernel then relies on what sessions report", true)
          } catch (e) {
            add(`engine '${id}' plan limits readable`, false, `${String(e).slice(0, 120)}; the kernel then relies on what sessions report`, true)
          }
        }
      } else {
        add(`engine '${id}' subscription login`, false, "adapter cannot check login status")
      }
    }
    // D96: is the kernel's own check sandbox what company.yaml asks for, on this host?
    {
      const mode = config.runtime.check_sandbox ?? "off"
      const decision = decideSandbox(mode)
      if (mode === "off") add(`kernel checks confined (${decision.detail})`, false, "verify and checks run a branch's code with the kernel's own access; set runtime.check_sandbox: auto", true)
      else add(`kernel checks confined (${decision.detail})`, decision.kind !== undefined, mode === "required" ? "runtime.check_sandbox is required: no ticket can be verified on this host until a sandbox works" : "checks run unconfined here; install bubblewrap (Linux), or keep auto and accept it", mode !== "required")
    }
    add("operator.github is set", config.operator.github !== "OPERATOR", "create-holdco --github <handle>, or edit company.yaml and CODEOWNERS")
    for (const ch of config.alerts.channels) {
      if (ch.type !== "telegram" || !process.env[ch.bot_token_env]) continue
      // a token with the preset's placeholder chat id would post every alert into the void and ignore the Operator's messages
      add(`telegram chat is paired (${ch.chat_id})`, /^-?\d{5,}$/.test(ch.chat_id) && ch.chat_id !== "123456789", "run holdco telegram setup (send the bot a message while it waits)")
    }
    for (const p of config.projects) {
      const abs = NodePath.resolve(dir, p.path)
      add(`project '${p.id}' is a git repository (${p.path})`, existsSync(NodePath.join(abs, ".git")), "holdco project add <path>, or fix projects[].path")
      if (existsSync(NodePath.join(abs, ".git"))) {
        const { hasCommits, defaultBranch } = await import("./supervisor/worktrees.ts")
        add(`project '${p.id}' has a commit to branch from (${hasCommits(abs) ? defaultBranch(abs) : "empty"})`, hasCommits(abs), "the kernel makes an empty first commit when the first ticket starts; or commit something yourself", true)
      }
    }
    if (config.projects.length === 0) add("a project is registered", false, "holdco project add ../your-repo; departments cannot work without one", true)
    if (config.projects.some((p) => p.merge === "github")) {
      const gh = spawnSync("gh", ["auth", "status"], { encoding: "utf8", env: process.env })
      add("gh is installed and logged in (projects with merge: github)", gh.status === 0, (gh.stderr || gh.stdout || "install the GitHub CLI and run gh auth login, or set GH_TOKEN in the env file").split("\n").find((l) => l.trim()) ?? undefined)
      for (const p of config.projects.filter((p) => p.merge === "github")) {
        const remote = spawnSync("git", ["remote", "get-url", "origin"], { cwd: NodePath.resolve(dir, p.path), encoding: "utf8" })
        add(`project '${p.id}' has an origin remote (merge: github)`, remote.status === 0, "git remote add origin <url>")
      }
    }
    {
      const { executorCommandExists } = await import("./supervisor/executors.ts")
      for (const [id, ex] of Object.entries(config.executors ?? {})) {
        const cwd = ex.cwd === "company" ? dir : NodePath.resolve(dir, config.projects[0]?.path ?? ".")
        add(`executor '${id}' command is runnable (${ex.command[0]})`, executorCommandExists(ex.command, cwd, process.env), "the first argv element must be an executable path or on PATH")
        if (ex.postcheck) add(`executor '${id}' postcheck is runnable (${ex.postcheck[0]})`, executorCommandExists(ex.postcheck, cwd, process.env), "postcheck must be a read-only health/recovery probe")
        for (const name of ex.env ?? []) add(`executor '${id}' env ${name} is set`, (process.env[name] ?? "") !== "", "set it in the env file the service loads", true)
        const action = config.actions.find((a) => a.id === id)
        if (action?.gates.includes("rollback-tested")) add(`executor '${id}' has an undo (gate rollback-tested)`, ex.undo !== undefined, "add executors.<id>.undo or drop the gate")
      }
    }
    const strategy = NodePath.join(dir, "governance", "strategy.md")
    const strategyText = existsSync(strategy) ? readFileSync(strategy, "utf8") : ""
    add("governance/strategy.md names a real objective", strategyText.length > 0 && !/\| 1 \| \(example\)/.test(strategyText), "replace the example objective; the CEO allocates against this file", true)
    if (config.modules.departments.includes("gtm")) {
      const voice = NodePath.join(dir, "evals", "rubrics", "gtm-voice.md")
      add("gtm voice guide has no placeholders", existsSync(voice) && !/<[a-z -]+>/.test(readFileSync(voice, "utf8")), "fill evals/rubrics/gtm-voice.md or GTM output is cannot-score")
    }
    if (config.modules.executive === "ceo+coo") {
      const canaries = NodePath.join(dir, "evals", "canaries")
      const n = existsSync(canaries) ? readdirSync(canaries).filter((f) => f.endsWith(".json")).length : 0
      add(`canary proposals present (${n})`, n > 0, "add Proposal JSON files under evals/canaries/ or the COO is never tested", true)
    }
    if (config.engines.codex) {
      const { codexClientGap, EXAMPLE_PRICES, PRICES_CHECKED_ON } = await import("./config/models.ts")
      const { clientState } = await import("./engine/client.ts")
      const client = clientState(dir, "codex").version
      const assigned = [...ROLE_KINDS.map((k) => config.roles[k]), ...Object.values(config.roles.by_department ?? {})].filter((a) => a?.engine === "codex").map((a) => (a as { model: string }).model)
      const gaps = [...new Set(assigned)].map((m) => codexClientGap(m, client)).filter((g) => g !== undefined)
      if (client !== undefined) add(`codex client ${client} runs every Codex model the roles use`, gaps.length === 0, gaps.join("; ") || undefined, true)
      const stale = Object.entries(config.engines.codex.prices).filter(([m, p]) => {
        const k = EXAMPLE_PRICES[m as keyof typeof EXAMPLE_PRICES]
        return k !== undefined && (k.input_per_mtok !== p.input_per_mtok || k.output_per_mtok !== p.output_per_mtok)
      })
      add(`codex prices match the list prices known to this kernel (checked ${PRICES_CHECKED_ON})`, stale.length === 0, `differs for ${stale.map(([m]) => m).join(", ")}; fine if OpenAI changed prices, otherwise run holdco models prices`, true)
    }
    try {
      const { Store } = await import("./store/store.ts")
      const store = Store.open(dir)
      store.close()
      add("state database opens (.holdco/state.db)", true)
    } catch (e) {
      add("state database opens (.holdco/state.db)", false, String(e))
    }
    if (config.modules.executive === "ceo+coo" && config.roles.ceo?.engine === config.roles.coo?.engine) {
      add("CEO and COO on different engines", false, "allowed, but a second provider makes their errors less correlated", true)
    }
    if (!config.budget.provider_cap_set) add("provider-side spend cap", false, "set one at your model provider, then provider_cap_set: true", true)
    if (config.runtime.host === "manual") add("host runs 24/7", false, "manual host: the company stops when you stop it", true)
  }
  return checks
}

// ── dispatch ───────────────────────────────────────────────────────────────

const runEffect = async <A, E>(eff: Effect.Effect<A, E>, okMsg: string) => {
  const exit = await Effect.runPromiseExit(eff)
  if (Exit.isFailure(exit)) {
    const err = Cause.squash(exit.cause)
    fail(err instanceof Error ? err.message : String(err))
  }
  console.log(okMsg)
}

const [cmd, sub] = positional

// Every command sees the Operator's env file (~/.config/holdco/<company>.env), like the service does.
loadOperatorEnv(instanceDir())

switch (cmd) {
  case "init": {
    const checkoutDir = existsSync(NodePath.join(import.meta.dir, "..", "..", "create-holdco", "package.json")) ? NodePath.resolve(import.meta.dir, "..", "..") : undefined
    if (sub === undefined) {
      // No directory: the wizard (a terminal is needed; scripts pass the flags).
      if (!process.stdin.isTTY) fail("usage: holdco init            (interactive)\n       holdco init <dir> [--preset p] [--github handle] [--project repo] [--name n] [--mission m] [--timezone tz] [--no-git]")
      const answers = await runWizard(checkoutDir)
      try {
        await createFromAnswers(answers, checkoutDir)
      } catch (e) {
        if (!(e instanceof WizardFailed)) throw e
        console.error(`\n✖ ${e.message}\n${e.removed.length ? `Removed ${e.removed.join(", ")}; nothing is left behind.` : "Nothing was created."} Run holdco init again.`)
        process.exit(1)
      }
      break
    }
    const dir = sub
    const preset = flag("preset") ?? "solo-dev"
    const github = flag("github")
    const name = flag("name")
    const project = flag("project")
    const checkout = checkoutDir
    if (checkout) for (const pkg of ["kernel", "engine-claude", "engine-codex"]) spawnSync("bun", ["link"], { cwd: NodePath.join(checkout, pkg), stdio: "pipe" })
    const slug = (s: string) => { const r = s.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, ""); return (/^[a-z]/.test(r) ? r : `co-${r}`).slice(0, 32).replace(/-+$/, "") || "my-co" }
    let result: ReturnType<typeof scaffold>
    try { result = scaffold({
      dir: NodePath.resolve(dir),
      preset,
      kernelVersion: KERNEL_VERSION,
      ...(checkout ? { packagesDir: checkout } : {}),
      git: !has("no-git"),
      ...(github ? { github } : {}),
      ...(name ? { companyName: slug(name) } : { companyName: slug(NodePath.basename(NodePath.resolve(dir))) }),
      ...(flag("mission") ? { mission: flag("mission") as string } : {}),
      ...(flag("autonomy") === "autonomous" || flag("autonomy") === "supervised" ? { autonomy: flag("autonomy") as "autonomous" | "supervised" } : {}),
      ...(flag("timezone") ? { timezone: flag("timezone") as string } : {}),
      ...(project ? { projectPath: NodePath.resolve(project) } : {}),
    }) } catch (e) { fail(e instanceof TemplateError ? e.message : String(e)); break }
    console.log(`created ${result.config.company.name} in ${result.dir}`)
    console.log(`modules: ${result.modules.join(", ")}`)
    console.log(`engines: ${Object.keys(result.config.engines).join(", ")}${result.tagged ? "; tagged r0" : ""}`)
    console.log(`\nnext:\n  cd ${dir}\n  bun install\n  bunx holdco build-hook\n  bunx holdco doctor`)
    break
  }
  case "doctor": {
    const checks = await doctor(instanceDir())
    for (const c of checks) console.log(`${c.ok ? "PASS" : c.warn ? "WARN" : "FAIL"}  ${c.name}${c.note && !c.ok ? `  (${c.note})` : ""}`)
    if (checks.some((c) => !c.ok && !c.warn)) fail("\ndoctor: not safe to start agents.")
    console.log("\ndoctor: ok")
    break
  }
  case "build-hook": {
    const r = buildHook(instanceDir())
    if (!r.ok) fail(r.error ?? "build failed")
    console.log(`built ${r.out}`)
    break
  }
  case "config": {
    const file = positional[2]
    if (sub !== "check" || !file) fail("usage: holdco config check <company.yaml>")
    const { errors } = decodeConfig(file as string)
    if (errors.length) fail(errors.join("\n"))
    console.log(`ok: ${file}`)
    break
  }
  case "engines": {
    const dir = instanceDir()
    const { config, errors } = decodeConfig(NodePath.join(dir, "company.yaml"))
    if (!config) fail(errors.join("\n"))
    // check | update | revert | verify: the client each engine runs (cli/operator.ts, engine/client.ts)
    const clients = async (sub: string) => {
      const { runOperator, OperatorError } = await import("./cli/operator.ts")
      try {
        await runOperator("engines", { positional: ["engines", sub, ...positional.slice(2)], flag, has }, dir)
      } catch (e) {
        if (e instanceof OperatorError) fail(e.message)
        throw e
      }
    }
    if (positional[1] !== undefined) {
      await clients(positional[1])
      break
    }
    const assigned = assignments(config!)
    for (const id of ENGINE_IDS) {
      if (!config!.engines[id]) continue
      const roles = assigned.filter(([, a]) => a.engine === id).map(([where, a]) => `${where.replace(/^roles\./, "")}=${a.model}${a.effort ? `/${a.effort}` : ""}`)
      console.log(`${id}  ${roles.length > 0 ? roles.join("  ") : "(configured, no role uses it)"}`)
      const engine = await loadEngine(id, dir)
      if (typeof engine === "string") {
        console.log(`  ! ${engine}`)
        continue
      }
      const comps = compensations(engine.capabilities)
      if (comps.length === 0) console.log("  every guarantee is native; no kernel compensation")
      for (const c of comps) console.log(`  [${c.strength}] ${c.gap} → ${c.kernelDoes}`)
    }
    console.log("\nclients (the SDK and CLI sessions run on):")
    await clients("show")
    break
  }
  case "validate": {
    const file = positional[2]
    if (!file) fail("usage: holdco validate brief|return <file> [--brief <file>]")
    const f = file as string
    if (sub === "brief") await runEffect(validateBrief(f), `ok: ${f}`)
    else if (sub === "return") {
      const briefFile = flag("brief")
      await runEffect(
        Effect.gen(function* () {
          const ret = yield* validateReturn(f)
          if (briefFile) yield* crossCheck(yield* validateBrief(briefFile), ret, f)
        }),
        `ok: ${f}${briefFile ? ` (matches ${briefFile})` : ""}`,
      )
    } else fail("usage: holdco validate brief|return <file> [--brief <file>]")
    break
  }
  case "presets": {
    for (const p of presetNames()) {
      const preset = loadPreset(p)
      console.log(`${p.padEnd(12)} engines: ${Object.keys(preset.engines).join("+").padEnd(13)} executive: ${preset.modules.executive.padEnd(8)} departments: ${preset.modules.departments.join(", ")}`)
    }
    break
  }
  case "schemas": {
    if (sub === "emit") {
      mkdirSync(NodePath.join(KERNEL_ROOT, "schema"), { recursive: true })
      for (const s of SCHEMAS) writeFileSync(schemaPath(s.name), renderSchema(s))
      console.log(`wrote ${SCHEMAS.map((s) => `schema/${s.name}.schema.json`).join(", ")}`)
    } else if (sub === "check") {
      const stale = staleSchemas()
      if (stale.length) fail(`stale schemas: ${stale.join(", ")}; run: bun run schemas`)
      console.log("schemas: current")
    } else fail("usage: holdco schemas emit|check")
    break
  }
  case "examples": {
    if (sub === "emit") {
      mkdirSync(NodePath.join(MONOREPO_ROOT, "examples"), { recursive: true })
      for (const p of presetNames()) writeFileSync(examplePath(p), renderExample(p))
      console.log(`wrote ${presetNames().map((p) => `examples/company.${p}.yaml`).join(", ")}`)
    } else if (sub === "check") {
      const stale = staleExamples()
      if (stale.length) fail(`stale examples: ${stale.join(", ")}; run: bun run examples`)
      console.log("examples: current")
    } else fail("usage: holdco examples emit|check")
    break
  }
  default: {
    const { runOperator, OperatorError } = await import("./cli/operator.ts")
    try {
      const handled = cmd === undefined ? false : await runOperator(cmd, { positional, flag, has }, instanceDir())
      if (!handled) fail("usage: holdco init | doctor | build-hook | smoke | supervise | dashboard | telegram [setup] | service [install] | observe <file.json> | decision add|revoke|list | improve --now | quota | status | progress | models (= roles) | ticket | inbox | interrupt | resume | audit | digest | release | promote | rollback | project | engines | config check | validate | presets | schemas | examples")
    } catch (e) {
      if (e instanceof OperatorError) fail(e.message)
      throw e
    }
  }
}

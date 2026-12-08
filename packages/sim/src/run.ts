/**
 * One simulation run: a scratch company, the stand-in provider, the supervisor in its own process, and a loop that
 * ticks it, plays the Operator, applies the plan's faults and restarts, and checks the invariants after every tick.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { homedir } from "node:os"
import * as NodePath from "node:path"
import { Store } from "@holdco/kernel/store"
import { brain, couldNotStart, GAVE_UP, roleOf } from "./brain.ts"
import { HOOK_BINARY, makeCompany, simEnv, type SimCompany } from "./company.ts"
import { always, atRest, breakerHeld, breakerOf, type BreakerRecord, stuck, unknownOutcome, waiting, type World } from "./invariants.ts"
import { describePlan, enginesOf, Faults, type Plan } from "./plan.ts"
import { type Move, startProvider } from "./provider.ts"
import type { Command, Reply } from "./worker.ts"

export interface RunOptions {
  /** Where scratch companies go. Not under /tmp: the Codex sandbox treats /tmp specially and refuses to mount there. */
  readonly root?: string
  /** Leave the Claude client its own ten retries: an outage then takes minutes per session, as in production. */
  readonly patient?: boolean
  /** Keep the scratch company even when the run passes. */
  readonly keep?: boolean
  readonly log?: (line: string) => void
}

export interface RunResult {
  readonly seed: number
  readonly ok: boolean
  readonly violations: ReadonlyArray<string>
  /** Things worth a look that are not violations: a scripted step that failed, a client request after its supervisor died. */
  readonly notes: ReadonlyArray<string>
  readonly trace: ReadonlyArray<string>
  readonly ticks: number
  readonly realMs: number
  readonly requests: number
  readonly tickets: ReadonlyArray<{ readonly id: string; readonly state: string; readonly attempts: number }>
  /** The scratch company, when it was kept (always after a violation). */
  readonly dir?: string
}

export const DEFAULT_ROOT = NodePath.join(homedir(), ".cache", "holdco-sim")
const WORKER = NodePath.join(import.meta.dir, "worker.ts")
/** Longer than any session may take (runtime.session_timeout is 10m in a scratch company) plus its checks. */
const DRAIN_MS = 12 * 60_000
const STEP_MS = 60_000
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Why this host cannot run a simulation, or undefined when it can. */
export const missingPrerequisite = (): string | undefined => {
  if (!existsSync(HOOK_BINARY)) return "the guard hook is not built: run `bun run build:hook` first"
  if (process.platform === "linux") {
    for (const tool of ["bwrap", "socat"]) if (spawnSync("sh", ["-c", `command -v ${tool}`]).status !== 0) return `${tool} is not installed: the Claude Code sandbox needs bubblewrap and socat on Linux`
  }
  if (spawnSync("git", ["--version"]).status !== 0) return "git is not installed"
  return undefined
}

class Worker {
  private readonly proc: ChildProcess
  private readonly waiters = new Map<Command["op"], Array<{ resolve: () => void; reject: (e: Error) => void }>>()
  private buffered = ""
  private stderr = ""
  private exited = false
  readonly ready: Promise<void>
  readonly gone: Promise<void>
  constructor(dir: string, env: Record<string, string>, skew: number, private readonly onEvent: (r: Reply) => void) {
    // its own process group: what it leaves behind when it is killed can be found and removed at the end of the run
    this.proc = spawn(process.execPath, [WORKER, dir, String(skew)], { env, detached: true, stdio: ["pipe", "pipe", "pipe"] })
    let ready: () => void = () => {}
    let failed: (e: Error) => void = () => {}
    this.ready = new Promise<void>((res, rej) => { ready = res; failed = rej })
    this.gone = new Promise<void>((res) => this.proc.once("exit", () => {
      this.exited = true
      const e = new Error(`the supervisor process ended${this.stderr ? `: ${this.stderr.slice(-600)}` : ""}`)
      failed(e)
      for (const list of this.waiters.values()) for (const w of list) w.reject(e)
      this.waiters.clear()
      res()
    }))
    this.proc.stderr?.on("data", (c: Buffer) => { this.stderr = (this.stderr + c.toString("utf8")).slice(-4000) })
    this.proc.stdout?.on("data", (c: Buffer) => {
      this.buffered += c.toString("utf8")
      for (let nl = this.buffered.indexOf("\n"); nl >= 0; nl = this.buffered.indexOf("\n")) {
        const line = this.buffered.slice(0, nl)
        this.buffered = this.buffered.slice(nl + 1)
        if (!line.startsWith("@@")) continue
        const r = JSON.parse(line.slice(2)) as Reply
        if (r.ev === "ready") ready()
        else if (r.ev === "done") {
          const w = this.waiters.get(r.op)?.shift()
          if (r.error) w?.reject(new Error(`${r.op} failed in the supervisor: ${r.error}`))
          else w?.resolve()
        } else this.onEvent(r)
      }
    })
  }
  get pid(): number { return this.proc.pid ?? 0 }
  send(c: Command): Promise<void> {
    if (this.exited) return Promise.reject(new Error("the supervisor process is gone"))
    return new Promise<void>((resolve, reject) => {
      const list = this.waiters.get(c.op) ?? []
      list.push({ resolve, reject })
      this.waiters.set(c.op, list)
      this.proc.stdin?.write(`${JSON.stringify(c)}\n`)
    })
  }
  /** SIGKILL to the supervisor alone: its engine clients are left as a crash leaves them. */
  async kill(): Promise<void> {
    if (!this.exited) this.proc.kill("SIGKILL")
    await this.gone
  }
  /** Whatever is left of the supervisor's process group. */
  sweep(): void {
    try { process.kill(-this.pid, "SIGKILL") } catch { /* nothing left */ }
  }
}

const within = async <T>(p: Promise<T>, ms: number, what: string): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([p, new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(`${what} did not finish in ${Math.round(ms / 1000)}s`)), ms) })])
  } finally {
    clearTimeout(timer)
  }
}

const moveText = (m: Move | undefined): string =>
  m === undefined ? "" : m.kind === "sh" ? `sh: ${m.command.slice(0, 48)}` : m.kind === "tool" ? `tool: ${m.name}` : m.report !== undefined ? "report" : `text: ${(m.text ?? "").slice(0, 80)}`

export const runPlan = async (plan: Plan, opts: RunOptions = {}): Promise<RunResult> => {
  const root = opts.root ?? DEFAULT_ROOT
  mkdirSync(root, { recursive: true })
  const base = mkdtempSync(NodePath.join(root, `seed-${plan.seed}-`))
  const company: SimCompany = makeCompany(base, plan.layout)
  const started = Date.now()
  const trace: Array<string> = []
  const violations: Array<string> = []
  const notes: Array<string> = []
  const say = (line: string) => { const l = `${((Date.now() - started) / 1000).toFixed(1).padStart(6)}s ${line}`; trace.push(l); opts.log?.(l) }
  const violate = (v: string) => { if (!violations.includes(v)) { violations.push(v); say(`VIOLATION ${v}`) } }
  const note = (n: string) => { if (!notes.includes(n)) { notes.push(n); say(`note: ${n}`) } }
  for (const line of describePlan(plan).split("\n")) say(line)

  const faults = new Faults(plan.faults)
  const giveUps = new Map<string, number>()
  let restarts = 0
  let workerAlive = true
  const provider = startProvider({
    brain,
    fault: (a) => { const r = roleOf(a.turn.prompt); return faults.decide(a.engine, r.kind, a.turn.steps.length) },
    onServed: (s) => {
      const r = roleOf(s.turn.prompt)
      const who = `${s.engine}#${s.n} ${r.kind}${r.ticket ? `(${r.ticket})` : ""} step ${s.turn.steps.length}`
      if (s.fault) say(`  provider: ${who} → ${s.fault}`)
      else if (process.env["HOLDCO_SIM_VERBOSE"]) say(`  provider: ${who} → ${moveText(s.move)}`)
      if (!workerAlive) note(`a client kept working after its supervisor was killed: ${who}`)
      const lastStep = s.turn.steps[s.turn.steps.length - 1]
      if (lastStep && couldNotStart(lastStep) && s.move?.kind === "sh") note(`the client's sandbox could not start a command in ${r.kind}${r.ticket ? `(${r.ticket})` : ""} and it was run again: ${lastStep.text.replace(/\s+/g, " ").replace(/[A-Za-z0-9_-]{6,}\.(json|lock)/g, "….$1").slice(0, 160)}`)
      const bad = s.turn.steps.find((x) => x.failed)
      if (bad && s.move?.kind === "final" && s.move.text?.startsWith(GAVE_UP) && r.ticket) {
        // counted once per session: the same failed conversation may be sent again (the structured-output reminder)
        const key = `${r.ticket}:${s.turn.steps.length}:${bad.text.slice(0, 80)}`
        if (!giveUps.has(key)) { giveUps.set(key, 1); note(`a scripted step failed in ${who}: ${bad.text.replace(/\s+/g, " ").slice(0, 240)}`) }
      }
    },
  })

  const store = new Store(NodePath.join(company.dir, ".holdco", "state.db"))
  let skew = 0
  const now = () => Date.now() + skew
  const env = simEnv(company, provider.url, opts.patient === true)
  const files = new Map<string, string>()
  const world = (quiescent: boolean): World => ({
    store, app: company.app, files, quiescent,
    allowance: (ticket) => restarts + [...giveUps.keys()].filter((k) => k.startsWith(`${ticket}:`)).length,
  })
  const workers: Array<Worker> = []
  const boot = async () => {
    const w = new Worker(company.dir, env, skew, (r) => { if (r.ev === "notify") say(`  [${r.severity}] ${r.text.slice(0, 220)}`); else if (r.ev === "log" && /error|fail|refus|wait/i.test(r.line)) say(`  log: ${r.line.slice(0, 260)}`) })
    workers.push(w)
    await within(w.ready, 60_000, "the supervisor's boot")
    workerAlive = true
    return w
  }
  let ticks = 0
  let crashed: Error | undefined
  try {
    let worker = await boot()
    for (const [i, t] of plan.tickets.entries()) {
      const id = store.createTicket({ department: "engineering", title: `Add ${t.file}`, goal: `${t.file} exists`, why: `simulation seed ${plan.seed}, item ${i + 1}`, done_criteria: [`${t.file} exists`], opened_by: "operator", project: "app", state: t.state, ...(t.state === "triaged" ? { action: "code.merge.app" } : {}), now: now() }).id
      files.set(id, t.file)
    }
    /** Ticks since the last disturbance (a fault window open, a restart): the provider answers and the supervisor is up. */
    let calm = 0
    const CALM_LIMIT = 14
    for (ticks = 1; ticks <= plan.maxTicks; ticks++) {
      const restart = plan.restarts.find((r) => r.tick === ticks)
      const before = new Map<string, BreakerRecord | undefined>(enginesOf(plan.layout).map((e) => [e, breakerOf(store, e)]))
      const tickAt = now()
      let quiescent = false
      await within(worker.send({ op: "tick" }), DRAIN_MS, `tick ${ticks}`)
      if (restart?.how === "kill") {
        await sleep(restart.afterMs)
        const running = store.openSessions().map((s) => `${s.kind}${s.ticket_id ? `(${s.ticket_id})` : ""}`)
        say(`tick ${ticks}: SIGKILL to the supervisor ${restart.afterMs}ms in, with ${running.length ? running.join(", ") : "nothing"} running`)
        workerAlive = false
        await worker.kill()
        restarts++
        worker = await boot()
      } else if (restart?.how === "stop") {
        await sleep(restart.afterMs)
        say(`tick ${ticks}: the supervisor is stopped and started again`)
        await within(worker.send({ op: "stop" }).catch(() => {}), DRAIN_MS, "the supervisor's stop")
        await worker.gone
        restarts++
        worker = await boot()
      } else if (plan.busy.includes(ticks)) {
        await sleep(400) // the next tick finds these sessions still running
      } else {
        await within(worker.send({ op: "drain" }), DRAIN_MS, `the sessions of tick ${ticks}`)
        quiescent = true
      }

      // the Operator: approves what reaches the inbox; for a merge with an unknown outcome, looks at the branch first
      for (const item of store.inboxOpen()) {
        if (item.kind === "recovery" && item.ticket_id) {
          const file = files.get(item.ticket_id)
          const there = file !== undefined && spawnSync("git", ["cat-file", "-e", `main:${file}`], { cwd: company.app }).status === 0
          say(`  operator: inbox #${item.id} (outcome unknown for ${item.ticket_id}) → ${there ? "it took effect: approved" : "it did not: rejected"}`)
          store.decideUnknownOutcome(item.id, there ? "approved" : "rejected", "simulation operator checked the branch", now())
        } else if (store.inboxDecide(item.id, "approved", "simulation operator", now())) say(`  operator: inbox #${item.id} (${item.kind}${item.ticket_id ? ` ${item.ticket_id}` : ""}) approved`)
      }

      const startedNow = store.allSessionsSince(tickAt)
      for (const v of [...always(world(quiescent)), ...(quiescent ? atRest(world(true)) : []), ...breakerHeld(before, tickAt, startedNow)]) violate(v)
      const tickets = store.allTickets()
      const waits = enginesOf(plan.layout).map((e) => breakerOf(store, e)).filter(waiting)
      say(`tick ${ticks}: ${tickets.map((t) => `${t.id} ${t.state}${t.approval_stage ? `/${t.approval_stage}` : ""}${t.attempts ? ` a${t.attempts}` : ""}`).join(" · ")}${startedNow.length ? ` | started ${startedNow.map((s) => `${s.kind}:${s.engine}`).join(",")}` : ""}${waits.length ? ` | waiting on ${waits.map((b) => `${b.engine} (${b.kind}, ${Math.max(0, Math.round((b.until - now()) / 1000))}s)`).join(", ")}` : ""}`)

      for (const ended of faults.passed(ticks)) say(`  provider: ${ended.engine} answers again (${ended.kind} is over)`)
      const disturbed = faults.active || restart !== undefined || plan.restarts.some((r) => r.tick > ticks && r.tick <= plan.maxTicks) || waits.length > 0
      calm = disturbed ? 0 : calm + 1
      if (tickets.length > 0 && tickets.every((t) => t.state === "done" || t.state === "declined") && !faults.active) {
        if (!quiescent) { await within(worker.send({ op: "drain" }), DRAIN_MS, "the last sessions"); for (const v of [...always(world(true)), ...atRest(world(true))]) violate(v) }
        break
      }
      if (calm >= CALM_LIMIT) { for (const v of stuck(store)) violate(v); break }
      if (violations.length > 0) break

      // the clock: a minute per tick; an idle company waiting for an engine skips to the end of the wait
      skew += STEP_MS
      if (quiescent && waits.length > 0) {
        const next = Math.min(...waits.map((b) => b.until))
        if (next > now()) skew += next - now() + 1_000
      }
      await worker.send({ op: "skew", ms: skew })
    }
    if (ticks > plan.maxTicks) for (const v of stuck(store)) violate(`${v} after ${plan.maxTicks} ticks`)
    await within(worker.send({ op: "stop" }).catch(() => {}), DRAIN_MS, "the supervisor's stop").catch(() => {})
  } catch (e) {
    crashed = e instanceof Error ? e : new Error(String(e))
    violate(`run-failed: ${crashed.message.slice(0, 600)}`)
  } finally {
    for (const w of workers) { await w.kill().catch(() => {}); w.sweep() }
    await provider.stop()
  }
  const tickets = store.allTickets().map((t) => ({ id: t.id, state: t.state, attempts: t.attempts }))
  for (const t of store.allTickets()) if (t.state === "declined" && !unknownOutcome(store, t)) note(`${t.id} ended declined: ${(t.note ?? "").slice(0, 200)}`)
  store.close()
  const ok = violations.length === 0
  const keep = !ok || opts.keep === true
  if (!keep) rmSync(base, { recursive: true, force: true })
  return { seed: plan.seed, ok, violations, notes, trace, ticks: Math.min(ticks, plan.maxTicks), realMs: Date.now() - started, requests: provider.served.length, tickets, ...(keep ? { dir: base } : {}) }
}

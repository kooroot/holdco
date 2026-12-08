/**
 * A seed becomes a plan: which clients the company runs on, how many tickets it gets, where the provider fails and
 * for how long, and when the supervisor is stopped or killed. The plan is the reproducible part of a run; the exact
 * interleaving of real processes is not, so an invariant has to hold for every interleaving of a plan.
 */
import type { RoleKind } from "./brain.ts"
import { LAYOUTS, type Layout } from "./company.ts"
import type { EngineName, FaultKind } from "./provider.ts"
import { rng } from "./rng.ts"

export interface FaultWindow {
  readonly engine: EngineName
  readonly kind: FaultKind
  /** It starts at the first request of this role that has this many steps behind it ("the senior, right after its commit"). */
  readonly at: { readonly role: RoleKind; readonly step: number }
  /** A blip is a number of failing requests; an outage lasts until this many supervisor ticks have passed. */
  readonly span: { readonly requests: number } | { readonly ticks: number }
}

export interface Restart {
  readonly tick: number
  /** `stop` is a clean restart (SIGTERM's path); `kill` is SIGKILL this long after the tick began, sessions and all. */
  readonly how: "stop" | "kill"
  readonly afterMs: number
}

export interface PlannedTicket {
  readonly file: string
  /** `new` goes through the CEO's triage first; `triaged` is the Operator's own ticket. */
  readonly state: "new" | "triaged"
}

export interface Plan {
  readonly seed: number
  readonly layout: Layout
  readonly tickets: ReadonlyArray<PlannedTicket>
  readonly faults: ReadonlyArray<FaultWindow>
  readonly restarts: ReadonlyArray<Restart>
  /** Ticks after which the next tick comes while sessions are still running, as on a real clock. */
  readonly busy: ReadonlyArray<number>
  readonly maxTicks: number
}

export const enginesOf = (layout: Layout): ReadonlyArray<EngineName> => (layout === "mixed" ? ["claude", "codex"] : [layout])

/** Which client a role's requests go to in a layout (company.ts sets the same). */
export const engineOf = (layout: Layout, role: RoleKind): EngineName =>
  layout === "mixed" ? (role === "senior" || role === "junior" ? "codex" : "claude") : layout

const ROLES: ReadonlyArray<{ readonly role: RoleKind; readonly steps: number }> = [
  { role: "senior", steps: 3 },
  { role: "verification", steps: 2 },
  { role: "ceo", steps: 2 },
]

/** Kinds a client retries by itself for a while (a blip is absorbed) and kinds that end the session at once. */
const KINDS: ReadonlyArray<FaultKind> = ["rate_limit", "overloaded", "outage", "cut", "reset", "auth", "billing"]

export interface PlanOptions {
  readonly layout?: Layout
  readonly maxTicks?: number
}

export const planOf = (seed: number, opts: PlanOptions = {}): Plan => {
  const r = rng(seed)
  const layout = opts.layout ?? r.pick(LAYOUTS)
  const count = r.int(1, 3)
  const tickets: Array<PlannedTicket> = []
  for (let i = 1; i <= count; i++) tickets.push({ file: `work/item-${i}.txt`, state: r.chance(0.25) ? "new" : "triaged" })
  const faults: Array<FaultWindow> = []
  for (let i = r.int(0, 3); i > 0; i--) {
    const where = r.pick(ROLES)
    const kind = r.pick(KINDS)
    faults.push({
      engine: engineOf(layout, where.role),
      kind,
      at: { role: where.role, step: r.int(0, where.steps) },
      span: r.chance(0.4) ? { requests: r.int(1, 3) } : { ticks: r.int(1, 4) },
    })
  }
  const restarts: Array<Restart> = []
  for (let i = r.int(0, 2); i > 0; i--) restarts.push({ tick: r.int(1, 8), how: r.chance(0.5) ? "kill" : "stop", afterMs: r.int(200, 2500) })
  restarts.sort((a, b) => a.tick - b.tick)
  const busy: Array<number> = []
  for (let t = 1; t <= 10; t++) if (r.chance(0.2)) busy.push(t)
  return { seed, layout, tickets, faults, restarts: restarts.filter((x, i) => restarts.findIndex((y) => y.tick === x.tick) === i), busy, maxTicks: opts.maxTicks ?? 60 }
}

export const describePlan = (p: Plan): string =>
  [
    `seed ${p.seed}: ${p.layout}, ${p.tickets.length} ticket(s) (${p.tickets.map((t) => t.state).join(", ")})`,
    ...p.faults.map((f) => `  fault: ${f.engine} ${f.kind} from ${f.at.role} step ${f.at.step}, ${"requests" in f.span ? `${f.span.requests} request(s)` : `for ${f.span.ticks} tick(s)`}`),
    ...p.restarts.map((x) => `  restart: ${x.how} at tick ${x.tick}${x.how === "kill" ? ` after ${x.afterMs}ms` : ""}`),
    ...(p.busy.length ? [`  ticks that do not wait for sessions: ${p.busy.join(", ")}`] : []),
  ].join("\n")

/**
 * The live state of a plan's fault windows: the stand-in provider asks it about every request, the run tells it when
 * a tick has passed.
 */
export class Faults {
  private readonly state: Array<{ readonly w: FaultWindow; phase: "waiting" | "on" | "over"; left: number; until: number }>
  private tick = 0
  constructor(windows: ReadonlyArray<FaultWindow>) {
    this.state = windows.map((w) => ({ w, phase: "waiting", left: "requests" in w.span ? w.span.requests : 0, until: 0 }))
  }
  decide(engine: EngineName, role: RoleKind, steps: number): FaultKind | undefined {
    for (const s of this.state) {
      if (s.phase === "waiting" && s.w.engine === engine && s.w.at.role === role && steps >= s.w.at.step) {
        s.phase = "on"
        if ("ticks" in s.w.span) s.until = this.tick + s.w.span.ticks
      }
    }
    // an outage outranks a blip on the same engine: the provider is down for everyone
    const on = this.state.filter((s) => s.phase === "on" && s.w.engine === engine)
    const hit = on.find((s) => "ticks" in s.w.span) ?? on[0]
    if (hit === undefined) return undefined
    if ("requests" in hit.w.span && --hit.left <= 0) hit.phase = "over"
    return hit.w.kind
  }
  /** A tick has passed; returns the outages that ended with it. */
  passed(tick: number): Array<FaultWindow> {
    this.tick = tick
    const ended: Array<FaultWindow> = []
    for (const s of this.state) {
      if (s.phase === "on" && "ticks" in s.w.span && tick >= s.until) { s.phase = "over"; ended.push(s.w) }
    }
    return ended
  }
  /** Is any window failing requests right now? */
  get active(): boolean { return this.state.some((s) => s.phase === "on") }
  /** Has every window that started also ended? Windows whose moment never came do not count. */
  get quiet(): boolean { return !this.active }
  get started(): number { return this.state.filter((s) => s.phase !== "waiting").length }
}

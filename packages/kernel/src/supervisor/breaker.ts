/**
 * D98: an engine that cannot serve sessions is waited on, not retried into.
 *
 * When a session ends with a fault (engine/fault.ts: limit, billing, login, outage), every other session on that engine
 * would end the same way, each one spending a start and — before this — an attempt of its ticket. So the kernel keeps
 * one record per engine: no session starts on it until `until`, then exactly one does (the probe). A probe that ends
 * with a fault again doubles the wait (1 min → 30 min); a probe that ends any other way closes the record and work
 * resumes. Nothing here needs the Operator, but a login or a credit problem does not end by itself, so those are
 * announced at once (supervisor.ts) and `holdco engines resume <engine>` tries again without waiting.
 *
 * The record lives in meta: it survives a restart, and the dashboard and the CLI read it.
 */
import type { EngineId } from "../config/company.ts"
import type { EngineFault } from "../engine/types.ts"
import { FAULT_LABEL, needsOperator } from "../engine/fault.ts"
import type { Store } from "../store/store.ts"
import { fmtReset, HOUR } from "./quota.ts"

export interface Breaker {
  readonly engine: EngineId
  readonly kind: EngineFault["kind"]
  readonly detail: string
  /** When this run of failures began. */
  readonly since: number
  /** The last failure that counted: one from a session that started after the failure before it. */
  readonly struck_at: number
  /** No session starts on the engine before this; the first one after it is the probe. */
  readonly until: number
  /** Failures in a row, from 0: the wait doubles with each. */
  readonly strikes: number
  /** A session started after the last strike ended without a fault: the engine answers. Kept so a relapse soon after continues the count. */
  readonly cleared_at?: number
}

export const BREAKER = {
  /** The wait after the first failure. */
  base: 60_000,
  /** The longest wait between two probes. */
  cap: 30 * 60_000,
  /** A reset time the engine named is believed for this long at most (the login may have changed hands, as with quota). */
  reset_cap: 6 * HOUR,
  /** A failure this long after the last one starts a new count. */
  forget: 2 * HOUR,
} as const

const key = (engine: EngineId) => `breaker:${engine}`

export const readBreaker = (store: Store, engine: EngineId): Breaker | undefined => {
  const raw = store.getMeta(key(engine))
  if (!raw) return undefined
  try { return JSON.parse(raw) as Breaker } catch { return undefined }
}
export const writeBreaker = (store: Store, b: Breaker) => store.setMeta(key(b.engine), JSON.stringify(b))
export const clearBreaker = (store: Store, engine: EngineId) => store.setMeta(key(engine), "")

/** Is the record holding sessions back (as opposed to remembered after the engine recovered)? */
export const tripped = (b: Breaker | undefined): b is Breaker => b !== undefined && b.cleared_at === undefined

/**
 * A session that started at `startedAt` ended with `fault` at `now`. Returns the record to write, or undefined when
 * this failure is already counted: sessions that were running when the engine failed all fail together, and they
 * are one failure, not several.
 */
export const strike = (prev: Breaker | undefined, engine: EngineId, fault: EngineFault, startedAt: number, now: number): Breaker | undefined => {
  if (tripped(prev) && startedAt <= prev.struck_at) return undefined
  const continues = prev !== undefined && now - Math.max(prev.struck_at, prev.until, prev.cleared_at ?? 0) <= BREAKER.forget
  const strikes = continues ? prev.strikes + 1 : 0
  const backoff = Math.min(BREAKER.base * 2 ** strikes, BREAKER.cap)
  const until = fault.resetsAt !== undefined && fault.resetsAt > now ? Math.min(fault.resetsAt, now + BREAKER.reset_cap) : now + backoff
  return { engine, kind: fault.kind, detail: fault.detail, since: continues ? prev.since : now, struck_at: now, until, strikes }
}

/** A session that started at `startedAt` ended without a fault: if it started after the last strike, the engine answers again. */
export const settle = (prev: Breaker | undefined, startedAt: number, now: number): Breaker | undefined =>
  tripped(prev) && startedAt > prev.struck_at ? { ...prev, cleared_at: now } : undefined

/**
 * Why no session may start on this engine now, or undefined when one may. `probing`: a session that started after the
 * last strike is running on the engine — its outcome decides, so nothing else starts beside it.
 */
export const breakerVerdict = (b: Breaker | undefined, now: number, probing: boolean): { readonly reason: string; readonly until: number | null } | undefined => {
  if (!tripped(b)) return undefined
  const label = FAULT_LABEL[b.kind].en
  if (now < b.until) return { until: b.until, reason: `${b.engine}: ${label} — ${b.detail}. Sessions on it wait; it is tried again in ${fmtReset(b.until, now)} (no ticket is charged an attempt)${needsOperator(b.kind) ? `. Once it is fixed, holdco engines resume ${b.engine} tries at once` : ""}` }
  if (probing) return { until: null, reason: `${b.engine}: trying again with one session after ${label}; the rest wait for how it ends` }
  return undefined
}

/** One line for status output and alerts. */
export const renderBreaker = (b: Breaker, now: number): string =>
  `${b.engine}: ${FAULT_LABEL[b.kind].en} since ${new Date(b.since).toISOString().slice(0, 16).replace("T", " ")}Z — ${b.detail}; ${now < b.until ? `next try in ${fmtReset(b.until, now)}` : "trying again with the next session"}`

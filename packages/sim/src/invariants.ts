/**
 * What must be true of a company whatever the provider and the host did to it. Each check reads the company's own
 * records (the SQLite state the supervisor writes, the project's git history) from outside the supervisor process,
 * the way the Operator's CLI does.
 */
import { spawnSync } from "node:child_process"
import type { Store, Ticket } from "@holdco/kernel/store"

export interface BreakerRecord {
  readonly engine: string
  readonly kind: string
  readonly struck_at: number
  readonly until: number
  readonly strikes: number
  readonly cleared_at?: number
}

export const breakerOf = (store: Store, engine: string): BreakerRecord | undefined => {
  const raw = store.getMeta(`breaker:${engine}`)
  if (!raw) return undefined
  try { return JSON.parse(raw) as BreakerRecord } catch { return undefined }
}
export const waiting = (b: BreakerRecord | undefined): b is BreakerRecord => b !== undefined && b.cleared_at === undefined

export interface World {
  readonly store: Store
  /** The project repository and its default branch. */
  readonly app: string
  /** The file each ticket was asked to add. */
  readonly files: ReadonlyMap<string, string>
  /** How many attempts each ticket may have been charged for reasons the run itself caused (a killed supervisor, a scripted step that failed). */
  readonly allowance: (ticket: string) => number
  /** Nothing is running: the supervisor answered `drain`. */
  readonly quiescent: boolean
}

const TOP_LEVEL = new Set(["senior", "verification", "improvement"])

const onMain = (app: string, file: string): boolean => spawnSync("git", ["cat-file", "-e", `main:${file}`], { cwd: app }).status === 0

/** Checks that hold at every moment, sessions running or not. */
export const always = (w: World): Array<string> => {
  const out: Array<string> = []
  const tickets = w.store.allTickets()
  const open = w.store.openSessions()
  for (const t of tickets) {
    // 1. never two sessions working one ticket (a senior's juniors are its own)
    const mine = open.filter((s) => s.ticket_id === t.id && s.parent_session === null && TOP_LEVEL.has(s.kind))
    if (mine.length > 1) out.push(`two-sessions: ${t.id} has ${mine.length} sessions running at once (${mine.map((s) => `${s.id}/${s.kind}`).join(", ")})`)
    // 2. an engine's or a host's failure is not the ticket's: attempts rise only for what the run itself explains
    if (t.attempts > w.allowance(t.id)) out.push(`attempt-charged: ${t.id} has ${t.attempts} attempt(s), ${w.allowance(t.id)} explained (state ${t.state}${t.note ? `, note: ${t.note.slice(0, 160)}` : ""})`)
    // 3. the ticket's state is what its history says
    const events = w.store.events(t.id)
    const last = events[events.length - 1]
    if (last && last.to_state !== t.state) out.push(`history: ${t.id} is ${t.state} but its last event says ${last.to_state}`)
    // 4. the merge of one ticket runs at most once
    const merges = w.store.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM action_log WHERE ticket_id = ? AND action LIKE 'code.merge%' AND rolled_back = 0").get(t.id)?.n ?? 0
    if (merges > 1) out.push(`merged-twice: ${t.id} has ${merges} merge actions on record`)
  }
  return out
}

/** Checks that hold whenever nothing is running. */
export const atRest = (w: World): Array<string> => {
  const out: Array<string> = []
  for (const s of w.store.openSessions()) out.push(`open-session: ${s.id} (${s.kind}, ${s.engine}) has no end although nothing is running`)
  for (const t of w.store.allTickets()) {
    if (t.lease_holder) out.push(`lease: ${t.id} is still leased to ${t.lease_holder} although nothing is running`)
    if (t.state === "in_progress") out.push(`orphan: ${t.id} is in_progress although nothing is running`)
    const file = w.files.get(t.id)
    if (file === undefined) continue
    // 5. the default branch has a ticket's work exactly when the ticket is done
    const there = onMain(w.app, file)
    if (t.state === "done" && !there) out.push(`done-not-merged: ${t.id} is done but ${file} is not on main`)
    if (t.state !== "done" && there && !unknownOutcome(w.store, t)) out.push(`merged-not-done: ${file} is on main but ${t.id} is ${t.state}`)
  }
  return out
}

/** A merge whose process was killed is on record as "outcome unknown": the kernel will not guess, the Operator decides. */
export const unknownOutcome = (store: Store, t: Ticket): boolean =>
  store.inboxOpen().some((i) => i.ticket_id === t.id && i.kind === "recovery") || (t.note ?? "").includes("may or may not have run")

/**
 * 6. An engine that is being waited for gets no session before the wait is over, and one at a time after it.
 * `started` are the sessions that began in the tick that was just run.
 */
export const breakerHeld = (before: ReadonlyMap<string, BreakerRecord | undefined>, nowAtTick: number, started: ReadonlyArray<{ id: string; engine: string; parent_session: string | null; kind: string }>): Array<string> => {
  const out: Array<string> = []
  for (const [engine, b] of before) {
    if (!waiting(b)) continue
    const top = started.filter((s) => s.engine === engine && s.parent_session === null)
    // a wait that ends within the tick's own running time is not judged: the tick may straddle it
    if (nowAtTick < b.until - 5_000 && top.length > 0) out.push(`breaker: ${top.length} session(s) started on ${engine} ${Math.round((b.until - nowAtTick) / 1000)}s before its wait was over (${top.map((s) => s.id).join(", ")})`)
    if (nowAtTick >= b.until && top.length > 1) out.push(`breaker: ${top.length} sessions started on ${engine} to try it again; one decides (${top.map((s) => s.id).join(", ")})`)
  }
  return out
}

const TERMINAL = new Set(["done", "declined"])

/** 7. Once the provider answers again and the supervisor stays up, every ticket gets to the end. */
export const stuck = (store: Store): Array<string> =>
  store.allTickets().filter((t) => !TERMINAL.has(t.state)).map((t) => `stuck: ${t.id} is still ${t.state}${t.approval_stage ? `/${t.approval_stage}` : ""} (attempts ${t.attempts}${t.note ? `, note: ${t.note.slice(0, 200)}` : ""})`)

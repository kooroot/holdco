/** Evidence after an experiment. The kernel reports samples and timing, never causal credit. */
import { spawnSync } from "node:child_process"
import type { Store } from "../store/store.ts"
import { DAY_MS, exposure, type Focus } from "./frontier.ts"
import type { Observation } from "./feedback.ts"
import type { Round } from "./swarm.ts"

/** A canary may contain several merges. Bind each one by reviewed commit and
 * unchanged target, never by parsing a release note or guessing from timestamps. */
export const bindSwarmRelease = (store: Store, root: string, tag: string) => {
  const pending = store.db.query<{ id: number; ticket_id: string; target: string }, []>(`
    SELECT r.id,r.ticket_id,r.target FROM swarm_rounds r JOIN tickets t ON t.id=r.ticket_id
    WHERE r.kind='improvement' AND r.candidate IS NULL AND t.state='done'
  `).all()
  for (const r of pending) {
    const head = store.subject(r.ticket_id)?.commit_sha
    if (!head || spawnSync("git", ["merge-base", "--is-ancestor", head, tag], { cwd: root }).status !== 0) continue
    if (spawnSync("git", ["diff", "--quiet", head, tag, "--", r.target], { cwd: root }).status !== 0) continue
    store.db.run("UPDATE swarm_rounds SET candidate=? WHERE id=? AND candidate IS NULL", [tag, r.id])
  }
}

interface Result {
  status: "investigating" | "closed" | "working" | "stopped" | "unreleased" | "canary" | "withdrawn" | "awaiting" | "baseline" | "observed" | "no_sample"
  release: string | null
  name: string | null
  unit: string | null
  goal: number | null
  before: number | null
  after: number | null
  before_n: number | null
  after_n: number | null
  source: string | null
  observed_at: number | null
}

export const roundOutcome = (store: Store, now: number, r: Round, citations: readonly string[]): Result => {
  const f = JSON.parse(r.focus) as Focus
  const t = r.ticket_id ? store.ticket(r.ticket_id) : undefined
  const result: Result = {
    status: r.closed_at === null ? "investigating" : !t ? "closed" : t.state === "declined" || t.state === "rolled_back" ? "stopped" : "working",
    name: null, release: null, unit: null, goal: null, before: null, after: null, before_n: null, after_n: null, source: null, observed_at: null,
  }
  if (f.kind === "improvement") {
    result.before = f.baseline
    result.before_n = f.comparable
    if (t?.state !== "done") return result
    const rc = r.candidate && store.db.query<{ status: string; promoted_to: string | null }, [string]>(
      "SELECT status,promoted_to FROM releases WHERE tag=?").get(r.candidate)
    if (!rc) return { ...result, status: "unreleased" }
    if (rc.status === "withdrawn") return { ...result, status: "withdrawn", release: r.candidate }
    if (rc.status === "candidate") return { ...result, status: "canary", release: r.candidate }
    const release = rc.promoted_to ?? r.candidate!
    const live = store.db.query<{ at: number }, [string]>("SELECT at FROM releases WHERE tag=? AND status='released'").get(release)
    if (!live) return { ...result, status: "unreleased" }
    const end = live.at + 14 * DAY_MS
    const { affected, total } = exposure(store, f.cohort, r.scope, live.at, Math.min(now, end), release)
    return {
      ...result, release, after: total ? affected : null, after_n: total,
      status: total ? "observed" : now >= end ? "no_sample" : "awaiting",
    }
  }

  // Compare only the stream named by the winning hypothesis. With no starting
  // value, an explicit follow-up can establish a baseline but cannot show a gain.
  const ref = f.baselineOnly ? undefined : f.metrics.find((_, i) => citations.includes(`metric/${i + 1}`))
  if (ref) Object.assign(result, { before: ref.metric.value, name: ref.metric.name, unit: ref.metric.unit, goal: ref.metric.target, source: ref.source })
  if (t?.state !== "done" || !t.project) return result
  const finished = store.completedAt(t.id)
  if (finished === undefined) return { ...result, status: "awaiting" }
  const rows = store.db.query<{ payload: string }, [string, number, number, string]>(`
    SELECT payload FROM product_observations WHERE project=? AND observed_at>? AND observed_at<=?
      AND json_type(payload,'$.metric')='object' AND (ticket_id=? OR json_type(payload,'$.outcome_of') IS NULL)
    ORDER BY observed_at DESC,received_at DESC,event_id DESC
  `).all(t.project, finished, now, t.id)
  // A first baseline stays fixed. Subsequent measurements inform later decisions
  // but cannot turn a test that started without a control into a before/after test.
  for (const row of ref ? rows : rows.reverse()) {
    const o = JSON.parse(row.payload) as typeof Observation.Type
    const m = o.metric
    if (!m) continue
    if (!ref) {
      if (!("outcome_of" in o) || o.outcome_of !== t.id) continue
      return { ...result, status: "baseline", name: m.name, unit: m.unit, goal: m.target, before: m.value, source: o.source, observed_at: o.observed_at }
    }
    if (ref.source !== o.source || ref.fingerprint !== o.fingerprint || ref.metric.name !== m.name ||
        ref.metric.unit !== m.unit || ref.metric.target !== m.target) continue
    return { ...result, status: "observed", after: m.value, observed_at: o.observed_at }
  }
  return { ...result, status: "awaiting" }
}

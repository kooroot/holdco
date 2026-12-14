/** M5 observes one project without changing its tiers, starting a service or creating work. */
import type { Database } from "bun:sqlite"
import { DateTime } from "effect"
import type { CompanyConfig } from "../config/company.ts"
import type { Interrupt } from "../schema/interrupts.ts"
import type { Store } from "../store/store.ts"
import { inboxLoad, rates, workload } from "./workload.ts"

const DAY = 86_400_000
const WEEK = 7 * DAY
interface Pilot {
  id: number
  project: string
  path: string
  started_at: number
  ends_at: number
  sample: number
  changed_at: number | null
}

const latest = (store: Store, project: string) => {
  const p = store.db.query<Pilot, [string]>("SELECT * FROM pilots WHERE project = ? ORDER BY id DESC LIMIT 1").get(project)
  if (!p) throw new Error(`no pilot for ${project}. Use holdco pilot start ${project}.`)
  return p
}

export const startPilot = (store: Store, config: CompanyConfig, project: string, now: number) =>
  store.db.transaction(() => {
    const p = config.projects.find((x) => x.id === project)
    if (!p) throw new Error(`no project '${project}'`)
    if (p.paused || p.share <= 0 || p.min_tier !== "T3") throw new Error(`${project} needs an active share and an Operator approval floor (holdco project set ${project} --min-tier T3)`)
    const current = store.db.query<Pilot, [number]>("SELECT * FROM pilots WHERE ends_at > ?").get(now)
    if (current) throw new Error(`pilot already running for ${current.project} until ${new Date(current.ends_at).toISOString()}`)
    store.db.run("INSERT INTO pilots(project, path, started_at, ends_at, sample) VALUES (?, ?, ?, ?, ?)", [project, p.path, now, now + 2 * WEEK, config.policy.audit.weekly_sample])
    return latest(store, project)
  }).immediate()

/** One observation per elapsed day, only from a normal supervisor tick. A changed project
 * or looser approval policy invalidates the window even if restored before the next audit. */
export const observePilot = (store: Store, config: CompanyConfig, now: number, interrupts: ReadonlyArray<Interrupt> = []) => {
  const p = store.db.query<Pilot, [number, number]>("SELECT * FROM pilots WHERE started_at <= ? AND ends_at > ? AND changed_at IS NULL").get(now, now)
  if (!p) return
  // An interrupt can close before an Operator writes their review. Keep just its identity, once.
  for (const i of interrupts) {
    if (i.level === "L1") continue
    const note = `${i.level} ${i.target}${i.issued_at ? ` @ ${i.issued_at}` : ""}`
    store.db.run(`INSERT INTO pilot_notes(pilot, at, kind, note)
      SELECT ?, ?, 'interrupt', ? WHERE NOT EXISTS (SELECT 1 FROM pilot_notes WHERE pilot=? AND kind='interrupt' AND note=?)`,
      [p.id, now, note, p.id, note])
  }
  if (interrupts.some((i) => i.level === "L4" || i.level === "L5")) return
  const project = config.projects.find((x) => x.id === p.project)
  if (!project || project.path !== p.path || project.min_tier !== "T3" || config.policy.audit.weekly_sample < p.sample) {
    store.db.run("UPDATE pilots SET changed_at = ? WHERE id = ?", [now, p.id])
    return
  }
  if (project.paused || project.share <= 0) return
  const day = Math.floor((now - p.started_at) / DAY)
  if (!store.db.query("SELECT 1 FROM pilot_days WHERE pilot = ? AND day = ?").get(p.id, day)) {
    store.db.run("INSERT OR IGNORE INTO pilot_days(pilot, day, at) VALUES (?, ?, ?)", [p.id, day, now])
  }
}

export const pilotNote = (store: Store, project: string, kind: "incident" | "recovery" | "review", note: string, now: number) => {
  const p = latest(store, project)
  if (!note.trim() || note.length > 2000) throw new Error("write a note of 1–2000 characters")
  if (kind === "review" && now < p.ends_at) throw new Error("the two-week pilot is still in progress")
  store.db.run("INSERT INTO pilot_notes(pilot, at, kind, note) VALUES (?, ?, ?, ?)", [p.id, now, kind, note.trim()])
}

const activity = (db: Database, project: string, from: number, until: number) => {
  const actions = db.query<{ id: number; effective_tier: string; status: string; finished_at: number | null }, [string, number, number]>(`
    SELECT a.id,a.effective_tier,a.status,a.finished_at FROM action_log a JOIN tickets t ON t.id=a.ticket_id
    WHERE t.project=? AND t.opened_by <> 'smoke' AND a.at>=? AND a.at<?
  `).all(project, from, until)
  const rollbacks = db.query<{ ticket_id: string; at: number }, [string, number, number]>(`
    SELECT e.ticket_id,e.at FROM ticket_events e JOIN tickets t ON t.id=e.ticket_id
    WHERE t.project=? AND t.opened_by <> 'smoke' AND e.to_state='rolled_back' AND e.at>=? AND e.at<?
  `).all(project, from, until)
  const observations = db.query<{ ticket_id: string; outcome: number }, [string, number, number]>(`
    SELECT DISTINCT o.ticket_id, json_extract(o.payload,'$.outcome_of') IS o.ticket_id AS outcome
    FROM product_observations o JOIN tickets t ON t.id=o.ticket_id
    WHERE o.project=? AND t.opened_by<>'smoke' AND o.received_at>=? AND o.received_at<? ORDER BY o.ticket_id
  `).all(project, from, until)
  return {
    ...workload(db, project, from, until), rollbacks,
    outcomes: observations.filter((o) => o.outcome).map((o) => o.ticket_id),
    incidents: observations.filter((o) => !o.outcome).map((o) => o.ticket_id),
    actions: actions.length, below_floor: actions.filter((a) => a.effective_tier !== "T3").map((a) => a.id),
    unresolved: actions.filter((a) => a.status !== "done" || (a.finished_at !== null && a.finished_at >= until)).map((a) => a.id),
  }
}

const week = (store: Store, pilot: Pilot, n: number, now: number) => {
  const from = pilot.started_at + n * WEEK
  const until = Math.min(from + WEEK, now)
  const { project } = pilot
  const { db } = store
  // Each half-open work week closes with its audit. A grade on the boundary belongs to the week it closed.
  const labels = db.query<{ audit: number; agreement: number }, [string, number, number, number, number]>(`
    SELECT a.id AS audit, l.agreement FROM audits a JOIN audit_members m ON m.audit_id=a.id
    JOIN labels l ON l.ticket_id=m.ticket_id JOIN audit_work w ON w.ticket_id=m.ticket_id
    JOIN verdicts v ON v.id=w.verdict_id JOIN sessions s ON s.id=v.session_id AND s.ticket_id=m.ticket_id
    WHERE json_extract(w.ticket,'$.project')=? AND json_extract(w.ticket,'$.opened_by') <> 'smoke'
      AND a.at > ? AND a.at <= ? AND l.at >= ? AND l.at <= a.at
      AND v.at >= ? AND v.at <= l.at AND v.ticket_id = m.ticket_id
      AND s.kind='verification' AND s.status='success' AND s.engine_session_id IS NOT NULL
  `).all(project, from, until, from, pilot.started_at)
  const days = db.query<{ n: number }, [number, number, number]>("SELECT COUNT(*) AS n FROM pilot_days WHERE pilot=? AND at>=? AND at<?").get(pilot.id, from, until)!.n
  return {
    week: n + 1, start: new Date(from).toISOString(), until: new Date(from + WEEK).toISOString(), days,
    audits: new Set(labels.map((r) => r.audit)).size, graded: labels.length,
    agreement: labels.length ? labels.filter((r) => r.agreement === 1).length / labels.length : null,
    ...activity(db, project, from, until),
  }
}

export const pilotReport = (store: Store, project: string, now: number) => store.transaction(() => {
  const p = latest(store, project)
  const first = week(store, p, 0, now)
  const second = week(store, p, 1, now)
  const weeks = [first, second]
  const notes = store.db.query<{ at: number; kind: string; note: string }, [number]>("SELECT at,kind,note FROM pilot_notes WHERE pilot=? ORDER BY id").all(p.id)
  const reasons: string[] = []
  if (now < p.ends_at) reasons.push("14 days have not elapsed")
  if (p.changed_at !== null || weeks.some((w) => w.below_floor.length)) reasons.push("project or approval floor changed")
  for (const w of weeks) {
    if (w.days < 7) reasons.push(`week ${w.week}: ${w.days}/7 active days observed`)
    if (!w.sessions) reasons.push(`week ${w.week}: no successful sessions`)
    if (!w.completed) reasons.push(`week ${w.week}: no completed tickets`)
    if (!w.audits) reasons.push(`week ${w.week}: no completed project audit with graded work`)
  }
  const complete = !reasons.length
  const lower = first.requests_per_completion !== null && second.requests_per_completion !== null &&
    first.extra_per_completion !== null && second.extra_per_completion !== null &&
    second.requests_per_completion < first.requests_per_completion && second.extra_per_completion < first.extra_per_completion
  const faster = first.median_ms !== null && second.median_ms !== null && second.median_ms <= first.median_ms
  if (!lower || !faster) reasons.push("fewer total and extra requests per completion with no slower decisions has not been demonstrated")
  if (weeks.some((w) => w.expired || w.open_at_close)) reasons.push("expired or unanswered items at week close")
  if (weeks.some((w) => w.unresolved.length || w.recoveries.length || w.rollbacks.length || w.incidents.length) || notes.some((n) => n.kind !== "review")) reasons.push("review incidents, product observations and recovery")
  if (weeks.some((w) => w.agreement !== 1 || w.graded < p.sample)) reasons.push("partial sample or disagreement")
  return {
    project, started: new Date(p.started_at).toISOString(), ends: new Date(p.ends_at).toISOString(), weekly_target: p.sample,
    complete, recommendation: reasons.length ? "hold" : "operator_review", reasons, weeks, notes,
  }
})

/** A read-only baseline over complete local days. Grading activity and completed company
 * audits are separate counts; neither proves membership of an individual project sample. */
export const baseline = (db: Database, config: CompanyConfig, now: number) => db.transaction(() => {
  const timezone = config.company.timezone
  const today = DateTime.startOf(DateTime.makeZonedUnsafe(now, { timeZone: timezone }), "day")
  const midnight = (days: number) => DateTime.toEpochMillis(DateTime.subtract(today, { days }))
  const weeks = [14, 7].map((offset) => {
    const from = midnight(offset)
    const until = midnight(offset - 7)
    const labels = db.query<{ ticket_id: string; project: string | null; agreement: number }, [number, number]>(`
      SELECT l.ticket_id,t.project,l.agreement FROM labels l JOIN tickets t ON t.id=l.ticket_id
      WHERE t.opened_by <> 'smoke' AND l.at>=? AND l.at<? ORDER BY l.at,l.id
    `).all(from, until)
    const audit = db.query<{ at: number; sample: number }, [number, number]>("SELECT at,sample FROM audits WHERE at>=? AND at<? ORDER BY at").all(from, until)
    const grades = (rows: typeof labels) => ({
      labels: rows.length, agreements: rows.filter((r) => r.agreement === 1).length,
      disagreements: rows.filter((r) => r.agreement === 0).map((r) => r.ticket_id),
    })
    const projects = config.projects.map(({ id }) => ({ project: id, ...grades(labels.filter((l) => l.project === id)), ...activity(db, id, from, until) }))
    const totals = {
      completed: 0, session_tickets: 0, declined: 0, autonomous: 0, approval_only: 0, assisted: 0,
      inbox: 0, approvals: 0, manual: 0, other: 0, model_usd: 0, labels: 0, agreements: 0,
    }
    for (const key of Object.keys(totals) as Array<keyof typeof totals>) {
      totals[key] = projects.reduce((n, p) => n + p[key], 0)
    }
    return {
      from: new Date(from).toISOString(), until: new Date(until).toISOString(), audits: audit,
      company: { ...inboxLoad(db, from, until), ...grades(labels) },
      project_totals: { ...totals, ...rates(totals), outcomes: projects.flatMap((p) => p.outcomes), disagreements: projects.flatMap((p) => p.disagreements) },
      projects,
    }
  })
  return { timezone, weeks }
})()

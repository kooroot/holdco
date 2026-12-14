/** Evidence a company can investigate without asking the Operator for another brief. */
import type { CompanyConfig } from "../config/company.ts"
import { revision } from "../config/commit.ts"
import { APPROVAL_REQUIRED, LOCKED, matches } from "../policy/paths.ts"
import { END_STATES, type Store } from "../store/store.ts"
import { deliveredDocument } from "./documents.ts"
import { activeDecisions } from "./feedback.ts"
import { measures, objectives, portfolio, projectHeld, type Sample } from "./portfolio.ts"
import type { Org } from "./org.ts"

export const DAY_MS = 86_400_000
type Growth = { kind: "growth"; project: string; milestone: number; baselineOnly: boolean; metrics: Sample[] }
type Improvement = { kind: "improvement"; project: null; milestone: null; cohort: string[]; comparable: number }
export type Focus = (Improvement | Growth) & {
  scope: string
  brief: string
  evidence: { id: string; text: string }[]
  targets: string[]
  baseline: number
  /** New work requires new evidence. A policy or release change can invalidate an old
   * review, but is never by itself a reason to fund the same investigation again. */
  fingerprint: string
  revision: string
}

interface Incident { id: number; ticket: string; at: number; department: string; action: string; failure: string; detail: string }

/** Read the actual failing event, even when a later verdict passed. Two failures on
 * one ticket do not prove a recurring organization problem across tickets. */
export const incidents = (store: Store, config: CompanyConfig, since: number) =>
  store.db.query<Incident & { project: string | null }, [number]>(`
    SELECT e.id, e.ticket_id ticket, e.at, t.department, t.project, t.action,
      CASE WHEN e.to_state='blocked' THEN 'blocked'
           WHEN e.actor='kernel' THEN 'check' ELSE 'verification' END failure, e.note detail
    FROM ticket_events e JOIN tickets t ON t.id=e.ticket_id
    WHERE e.at>=? AND t.opened_by!='smoke' AND t.department!='improvement' AND t.action IS NOT NULL
      AND ((e.to_state='rejected' AND e.from_state='ready_for_verification')
        OR (e.to_state='blocked' AND e.from_state='in_progress'))
      AND e.note IS NOT NULL ORDER BY e.id DESC
  `).all(since).filter((e) => !projectHeld(config, e) && config.modules.departments.includes(e.department))

export const incidentScope = (i: Incident) => `${i.department}/${i.action}/${i.failure}`

/** Denominators use distinct tickets reaching the same handoff. The after period
 * follows the actual production lease of that handoff, even after later retries.
 * Keep the projects in the original comparison when an Operator edits allocation. */
export const exposure = (store: Store, cohort: readonly string[], scope: string, since: number, until: number, release?: string) => {
  const [dept, action, failure] = scope.split("/")
  const work = store.db.query<{ id: string; project: string | null; blocked: number; rejected: number; check_failed: number }, [string, string, number, number, string | null, string, number, string]>(`
    SELECT t.id, t.project, MAX(e.to_state='blocked') AS blocked,
      MAX(e.to_state='rejected' AND e.actor!='kernel') AS rejected,
      MAX(e.to_state='rejected' AND e.actor='kernel') AS check_failed
    FROM ticket_events e JOIN tickets t ON t.id=e.ticket_id
    WHERE t.department=? AND t.action=? AND t.opened_by!='smoke' AND e.at>=? AND e.at<=?
      AND (? IS NULL OR EXISTS (SELECT 1 FROM sessions s WHERE s.ticket_id=t.id AND s.kind='senior'
        AND s.release=? AND s.started_at>=? AND s.started_at<=e.at
        AND s.id=(SELECT h.actor FROM ticket_events h WHERE h.ticket_id=t.id AND h.id<e.id
          AND h.to_state='in_progress' ORDER BY h.id DESC LIMIT 1)))
      AND CASE WHEN ?='blocked' THEN e.from_state='in_progress' AND e.to_state IN ('ready_for_verification','blocked')
        ELSE e.from_state='ready_for_verification' AND e.to_state IN ('verified','rejected') END
    GROUP BY t.id
  `).all(dept!, action!, since, until, release ?? null, release ?? "", since, failure!)
    .filter((t) => !t.project || cohort.includes(t.project))
  const failed = work.filter((t) => failure === "blocked" ? t.blocked : failure === "check" ? t.check_failed : t.rejected)
  return { affected: failed.length, total: work.length }
}

/** Never commission work if the current release cannot provide its producer or evaluator. */
export const canEvaluate = (org: Org, action: CompanyConfig["actions"][number]) =>
  !!action.evaluator && !!org.rubric(action.evaluator).trim() && org.roles().some((r) =>
    action.department === "improvement" ? r.kind === "improvement" : r.kind === "senior" && r.department === action.department)

export const improvementFrontier = (store: Store, config: CompanyConfig, org: Org, now: number): Focus[] => {
  if (config.executors?.["improvement.merge"] || !config.actions.some((a) => a.id === "improvement.merge" &&
      a.department === "improvement" && !a.envelope && a.max_cost_usd === undefined && canEvaluate(org, a)) ||
      store.allTickets().some((t) => t.department === "improvement" && !END_STATES.has(t.state))) return []
  const groups = new Map<string, Incident[]>()
  for (const e of incidents(store, config, now - 14 * DAY_MS)) {
    const key = incidentScope(e)
    const list = groups.get(key) ?? []
    if (!list.some((item) => item.ticket === e.ticket)) list.push(e)
    groups.set(key, list)
  }
  const result: Focus[] = []
  const cohort = config.projects.filter((p) => !p.paused && p.share > 0).map((p) => p.id)
  for (const [scope, group] of groups) {
    if (group.length < 2) continue
    const department = group[0]!.department
    if (!/^[a-z][a-z0-9-]*$/.test(department) || ["executive", "verification", "ceo", "coo"].includes(department)) continue
    const targets = [`org/roles/${department}-senior.md`, `org/departments/${department}.md`]
      .filter((path) => !matches(path, LOCKED) && !matches(path, APPROVAL_REQUIRED) && org.file(path) !== undefined)
    if (!targets.length) continue
    const evidence = group.slice(0, 6).map((e) => ({ id: `event/${e.id}`, text: `${e.ticket}: ${e.detail.slice(0, 500)}` }))
    const { affected, total } = exposure(store, cohort, scope, now - 14 * DAY_MS, now)
    result.push({
      kind: "improvement", scope, cohort, project: null, milestone: null, targets, evidence, baseline: affected, comparable: total,
      brief: `${affected} of ${total} distinct tickets with ${scope} in 14 days. Find a shared cause or abstain. Compare the same failure on later work.`,
      fingerprint: `event/${group[0]!.id}`,
      revision: revision(JSON.stringify([org.tag, targets, config, evidence, activeDecisions(store, now, null)])),
    })
  }
  return result.sort((a, b) => b.baseline - a.baseline)
}

const growthActions = new Map([
  ["research.report", "research"], ["content.draft", "gtm"], ["ops.observe", "operations"], ["code.merge.app", "engineering"],
])

/** A missing target can justify investigating how to measure a goal. It never
 * authorizes changing the product or producing a campaign. */
export const growthFrontier = (store: Store, config: CompanyConfig, org: Org, strategy: string, now: number): Focus[] => {
  const { ready, unmeasured } = objectives(strategy)
  const baselineOnly = !ready.length
  const goals = baselineOnly ? unmeasured : ready
  if (!goals.length || config.modules.executive === "none") return []
  const available = config.actions.filter((a) => growthActions.get(a.id) === a.department &&
    (!baselineOnly || a.id === "research.report" || a.id === "ops.observe") &&
    config.modules.departments.includes(a.department) && !a.envelope && a.max_cost_usd === undefined && !config.executors?.[a.id] && canEvaluate(org, a)).map((a) => a.id)
  if (!available.length) return []
  const result: (Focus & Growth)[] = []
  for (const p of portfolio(store, config, now)) {
    if (!p.next || p.open.length || p.class === "maintenance") continue
    const targets = p.class === "brand" ? available.filter((a) => a !== "code.merge.app") : available
    if (!targets.length) continue
    const m = p.next
    const evidence = [
      { id: `milestone/${m.id}`, text: `${m.title}: ${m.detail}`.slice(0, 800) },
      ...goals.map((text, i) => ({ id: `objective/${i + 1}`, text })),
      ...p.measures.map((measure, i) => ({ id: `metric/${i + 1}`, text: JSON.stringify(measure).slice(0, 650) })),
      ...p.recent.map((work) => {
        const doc = work.status === "done" ? deliveredDocument(store, work.id) : null
        return { id: `ticket/${work.id}`, text: JSON.stringify({ ...work,
          ...(doc && { commit: doc.commit, excerpt: doc.body.slice(0, 900) }) }) }
      }),
    ]
    const decisions = activeDecisions(store, now, p.project)
    // Completing an automatically generated experiment does not fund another one.
    // Expiration of old context must not look like a new measurement.
    // A new reading cannot fund another request to design the same measurement.
    const series = baselineOnly ? [] : measures(store, p.project).map((s) => JSON.stringify([s.source, s.fingerprint, s.metric])).sort()
    const fingerprint = revision(JSON.stringify([m.id, m.title, m.detail, goals, series]))
    const question = baselineOnly
      ? "The Operator supplied no measurable target. Establish the baseline or how to collect it from existing evidence. Propose a metric, source, time window and a target for consideration. Leave unavailable values unknown. Do not change the product, publish or set strategy."
      : "Find one small test of a user or business outcome."
    result.push({
      kind: "growth", baselineOnly, scope: `project/${p.project}/${m.id}`, project: p.project, milestone: m.id,
      brief: `Project ${p.project}, ${p.share * 100}% allocation. ${question} Stop condition: ${p.stop ?? "respect the strategy"}.`,
      targets, evidence, baseline: p.measures.length, metrics: p.measures, fingerprint,
      revision: revision(JSON.stringify([org.tag, strategy, config, decisions, m.updated_at, evidence])),
    })
  }
  // One growth slot a day. Repeated readings on a busy project must not starve
  // the next ready project. Use the Operator's allocation to break ties.
  if (result.length < 2) return result
  const seen = new Map(store.db.query<{ project: string; last: number }, []>(`
    SELECT json_extract(focus,'$.project') project,MAX(started_at) last FROM swarm_rounds
    WHERE kind='growth' GROUP BY project
  `).all().map((r) => [r.project, r.last]))
  const shares = new Map(config.projects.map((p) => [p.id, p.share]))
  return result.sort((a, b) => (seen.get(a.project) ?? -1) - (seen.get(b.project) ?? -1) ||
    shares.get(b.project)! - shares.get(a.project)!)
}

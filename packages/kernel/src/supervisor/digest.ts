/** The weekly digest, rendered by the kernel from the database (D30). The CEO only adds narrative. */
import { budgetMode, type CompanyConfig, type EngineId } from "../config/company.ts"
import type { Store } from "../store/store.ts"
import { swarmLines } from "./swarm.ts"
import { auditRound } from "./audit.ts"
import { baseline } from "./pilot.ts"
import type { Interrupt } from "../schema/interrupts.ts"
import { quotaPolicy, quotaVerdict, readQuota, renderQuota } from "./quota.ts"

const WEEK = 7 * 86_400_000
const usd = (n: number) => `$${n.toFixed(2)}`

export const renderDigest = (config: CompanyConfig, store: Store, now: number, release: string, interrupts: ReadonlyArray<Interrupt>): string => {
  const since = now - WEEK
  const week = new Date(now).toISOString().slice(0, 10)
  const tickets = store.allTickets()
  const touched = tickets.filter((t) => t.updated_at >= since)
  const byState = new Map<string, number>()
  for (const t of tickets) byState.set(t.state, (byState.get(t.state) ?? 0) + 1)
  const verdicts = store.verdictsSince(since)
  const labels = store.labels()
  const agreement = labels.length === 0 ? "n/a" : `${((labels.filter((l) => l.agreement === 1).length / labels.length) * 100).toFixed(0)}% (${labels.length} labels)`
  const spend = store.spentByDepartment(since)
  const reviews = store.reviewStats(since)
  const history = baseline(store.db, config, now)
  const recent = history.weeks.at(-1)!
  const inbox = recent.company
  const open = store.inboxOpen()
  const actions = store.actionsSince(since)
  const lines: Array<string> = [
    `# Weekly digest — ${config.company.name} — week of ${week}`,
    "",
    `Release: ${release}. Interrupts active: ${interrupts.length === 0 ? "none" : interrupts.map((i) => `${i.level}:${i.target}`).join(", ")}.`,
    "",
    "## Goals (data)",
    `- Tickets touched this week: ${touched.length}; done ${touched.filter((t) => t.state === "done").length}; declined ${touched.filter((t) => t.state === "declined").length}; rolled back ${touched.filter((t) => t.state === "rolled_back").length}`,
    `- Open by state: ${[...byState.entries()].filter(([s]) => !["done", "declined", "rolled_back"].includes(s)).map(([s, n]) => `${s} ${n}`).join(", ") || "none"}`,
    `- Actions executed: ${actions.length}${actions.length ? ` (${[...new Set(actions.map((a) => a.action))].join(", ")})` : ""}`,
    "",
    "## Spend",
    `- Week: ${usd(spend.reduce((a, d) => a + d.usd, 0))} — ${spend.map((d) => `${d.department} ${usd(d.usd)}`).join(", ") || "nothing"}`,
    `- Month to date: ${usd(store.spentAll(now - 30 * 86_400_000))}${budgetMode(config) === "advisory" ? " (API-rate equivalent; the plan limits are the cap)" : ` of ${usd(config.budget.monthly_usd)}`}`,
    ...(Object.keys(config.engines) as Array<EngineId>).flatMap((id) => { const q = readQuota(store, id); if (!q) return []; const v = quotaVerdict(q, quotaPolicy(config), now); return [`- Plan limits: ${renderQuota(q, now)}${v.kind === "ok" ? "" : ` — ${v.reason}`}`] }),
    "",
    "## Verification and calibration",
    `- Verdicts: ${verdicts.length} (approve ${verdicts.filter((v) => v.verdict === "approve").length}, reject ${verdicts.filter((v) => v.verdict === "reject").length}, cannot-score ${verdicts.filter((v) => v.verdict === "cannot-score").length}); low confidence: ${verdicts.filter((v) => v.confidence === "low").length}`,
    `- Evaluator–Operator agreement: ${agreement}`,
    `- Demotions active: ${store.allDemotions().map((d) => d.action).join(", ") || "none"}`,
    ...(() => {
      // D86: how often the canary sample floor bit over the last 30 days (tune policy.release.min_sessions / min_verdicts / on_sample_timeout)
      const c = store.canarySampleStats(now - 30 * 86_400_000)
      return c.extended + c.asked === 0 ? [] : [`- Canary sample floor (30 days): watch extended ${c.extended}×; asked the Operator ${c.asked}× (approved ${c.approved}, rejected ${c.rejected}, expired unanswered ${c.expired}, open ${c.open}). Frequent: lower min_sessions/min_verdicts or set on_sample_timeout.`]
    })(),
    "",
    "## Executive health",
    `- COO reviews: ${reviews.reviews}, objections ${reviews.objections} (${reviews.reviews ? ((reviews.objections / reviews.reviews) * 100).toFixed(0) : "0"}%)${reviews.reviews > 0 && reviews.objections === 0 ? " — watch for rubber-stamping" : ""}`,
    `- Open inbox now · ${open.length}`,
    "",
    `## Operator workload · complete weeks ending yesterday (${history.timezone})`,
    ...history.weeks.map(({ from, project_totals: p }) => {
      const start = new Date(from).toLocaleDateString("en-CA", { timeZone: history.timezone })
      const cost = p.usd_per_completion === null ? "—" : usd(p.usd_per_completion)
      return `- Registered projects · week from ${start} · ${p.completed} completed (${p.autonomous} without intervention, ${p.approval_only} approval only, ${p.assisted} assisted) · ${p.declined} declined · ${p.extra_per_completion?.toFixed(2) ?? "—"} extra requests per completion · ${cost} model ledger per completion · ${p.outcomes.length} with follow-up data`
    }),
    `- Company inbox in the latest week · ${inbox.inbox} requests (${inbox.approvals} approval, ${inbox.manual} manual, ${inbox.other} other) · ${inbox.decided} decided · median wait ${inbox.median_ms === null ? "—" : `${(inbox.median_ms / 3_600_000).toFixed(1)}h`}`,
    "",
    "## Independent experiments · observed samples only",
    ...swarmLines(store, now),
    "",
    "## Pending for the Operator",
    ...(open.length ? open.map((i) => `- #${i.id} [${i.kind}] ${String(i.payload["title"] ?? "")}`) : ["- nothing"]),
    "",
    "## Audit sample (grade blind with `holdco audit`)",
    ...auditRound(store, config, now).remaining.map((t) => `- ${t.id} [${t.department}] ${t.title}`),
    "",
    "## Unresolved assumptions",
    ...assumptions(store, since),
  ]
  return lines.join("\n")
}

const assumptions = (store: Store, since: number): Array<string> => {
  const out: Array<string> = []
  for (const t of store.allTickets().filter((t) => t.updated_at >= since)) {
    for (const s of store.sessionsForTicket(t.id)) {
      if (!s.report) continue
      try {
        const r = JSON.parse(s.report) as { assumptions?: Array<string> }
        for (const a of r.assumptions ?? []) out.push(`- ${t.id}: ${a}`)
      } catch {}
    }
  }
  return out.length ? out.slice(0, 30) : ["- none reported"]
}

/** The same handoff rules apply to company tools and structured session output. */
import { type CompanyConfig, RESERVED_T3_NAMESPACES } from "../config/company.ts"
import type { Verdict } from "../protocol/verdict.ts"
import type { Store } from "../store/store.ts"

export const actionRefusal = (config: CompanyConfig, action: string | null): string | undefined => {
  if (!action) return "ready_for_verification needs the registry action the result requires (e.g. code.merge.app)"
  if (RESERVED_T3_NAMESPACES.some((ns) => action.startsWith(ns))) return `'${action}' is a reserved namespace: Operator only`
  if (!config.actions.some((a) => a.id === action)) return `action '${action}' is not in the registry`
  return undefined
}

/** The decision, evidence, ticket transition, attempt and escalation form one write. */
export const submitVerdict = (store: Store, sessionId: string, role: string, v: Verdict, maxAttempts: number, now: number) =>
  store.transaction(() => {
    const t = store.ticket(v.ticket)
    if (t?.state !== "ready_for_verification" || t.lease_holder !== sessionId) throw new Error(`no verification lease on ${v.ticket}`)
    store.addVerdict({ ticket_id: t.id, session_id: sessionId, at: now, verdict: v.verdict, overall: v.overall, confidence: v.confidence, payload: v })
    if (v.verdict === "approve") store.transition(t.id, "verified", role, v.summary, now)
    else if (v.verdict === "reject") {
      store.transition(t.id, "rejected", role, `${v.summary}\n${v.failures.map((f) => `- ${f.criterion}: ${f.evidence}`).join("\n")}`, now)
      store.bumpAttempts(t.id, maxAttempts, "kernel", "rejected by Verification", now)
    } else {
      store.transition(t.id, "blocked", role, `cannot-score: ${v.summary}`, now)
      store.inboxAdd("cannot_score", t.id, { transition: store.lastTransition(t.id)!.id, title: `Verification cannot score ${t.id}`, rubric: v.rubric, summary: v.summary, why_now: "scoring needs evidence or a rubric", approve: "return for revision and independent verification", reject: "decline the ticket" }, now)
    }
  })

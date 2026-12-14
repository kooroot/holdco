/** One blind, bounded weekly audit across the CLI, dashboard, digest and Telegram. */
import { changeSettings, type SaveConfig } from "../config/commit.ts"
import { createHash } from "node:crypto"
import type { CompanyConfig } from "../config/company.ts"
import { graduationCheck } from "../policy/graduation.ts"
import { effectiveTier } from "../policy/tiers.ts"
import type { Interrupt } from "../schema/interrupts.ts"
import type { InboxItem, Store, Ticket } from "../store/store.ts"
import { activeControl } from "./control.ts"

const DAY = 86_400_000
const WEEK = 7 * DAY
const ROUND = "audit:round"
type Entry = { id: string; verdictId: number }
export class AuditError extends Error {}

/** Weighted sampling without replacement. A stable draw lets different clients show the same cards.
 * The first grade fixes the whole list, so a refresh or a new verdict cannot refill it. */
const draw = (store: Store, config: CompanyConfig, now: number, seed: number): Array<Entry> =>
  store.auditCandidates(now - 2 * WEEK).map(({ id, verdictId, department, confidence }) => {
    const weight = (confidence === "low" ? 2 : 1) * (department === "gtm" ? config.policy.audit.gtm_multiplier : 1)
    const bits = createHash("sha256").update(`${seed}:${id}:${verdictId}`).digest().readUInt32BE()
    const order = -Math.log((bits + 1) / (2 ** 32 + 1)) / weight
    return { id, verdictId, order }
  }).sort((a, b) => a.order - b.order).map(({ id, verdictId }) => ({ id, verdictId }))

export const auditRound = (store: Store, config: CompanyConfig, now: number) => {
  const previous = store.lastAudit()
  const last = previous?.at
  const due = !previous || now - previous.at >= WEEK
  const saved = store.getMeta(ROUND)
  const pool: Array<Entry> = !due ? [] : saved ? JSON.parse(saved) : draw(store, config, now, last ?? 0)
  const labeled = store.labeledTicketIds()
  const entries: Entry[] = []
  const remaining: Ticket[] = []
  let graded = due ? 0 : previous.sample
  for (const e of pool) {
    if (!saved && entries.length >= config.policy.audit.weekly_sample) break
    if (labeled.has(e.id)) {
      graded++
    } else {
      const t = store.ticket(e.id)
      const v = store.verdictFor(e.id)
      if (!t || !v || v.id !== e.verdictId || store.judgmentMismatch(t, v)) continue
      if (!["verified", "awaiting_approval", "rejected", "done", "declined", "rolled_back"].includes(t.state)) continue
      remaining.push(t)
    }
    entries.push(e)
  }
  return { due, entries, remaining, graded, last }
}

/** Only the producer's actual handoff. A later ticket note can be the judge's answer. */
export const handoffEvent = (store: Store, id: string) =>
  store.events(id).reverse().find((e) => e.from_state === "in_progress" && e.to_state === "ready_for_verification")

export const grade = (store: Store, config: CompanyConfig, now: number, id: string, mine: "approve" | "reject", note?: string) =>
  store.transaction(() => {
    const round = auditRound(store, config, now)
    const t = round.remaining.find((item) => item.id === id)
    const v = store.verdictFor(id)
    if (!t || !v) throw new AuditError(`${id} is not awaiting a grade in this week's sample`)
    const agreement = store.addLabel(t, v, mine, now, note)
    store.setMeta(ROUND, JSON.stringify(round.entries))
    return { judge: v.verdict, agreement, summary: (JSON.parse(v.payload) as { summary?: string }).summary ?? "" }
  })

export const finishAudit = (store: Store, config: CompanyConfig, now: number) =>
  store.transaction(() => {
    const { due, remaining, graded, entries } = auditRound(store, config, now)
    if (!due) throw new AuditError("this week's audit is already complete")
    if (remaining.length) throw new AuditError(`${remaining.length} audit grade(s) still needed`)
    store.recordAudit(now, entries.map((e) => e.id))
    store.setMeta(ROUND, "")
    return graded
  })

/** Display, proposals and final approval all evaluate the same current evidence. */
export const graduation = (store: Store, config: CompanyConfig, action: string, now: number, active: ReadonlyArray<Interrupt>) => {
  const demotedAt = store.demotedAt(action)
  const since = Math.max(demotedAt ?? -1, Number(store.getMeta(`graduated:${action}`) ?? -1))
  const labels = store.labels(action).filter((l) => l.at > since).map((l) => ({ agreement: l.agreement === 1, at: l.at }))
  const frozen = active.some((i) => i.level === "L3" || i.level === "L4" || i.level === "L5")
  const window = now - 90 * DAY
  const demoted = demotedAt !== undefined
  const result = graduationCheck(config, action, {
    labels, frozen, demoted, rollbacks: store.rollbacksSince(action, window), canaryMisses: store.canaryMissesSince(action, window),
  })
  return { ...result, labels, demotions: Number(demoted) }
}

export const promote = (root: string, store: Store, config: CompanyConfig, now: number, action: string,
  save: SaveConfig, proposal?: InboxItem, note?: string) =>
  changeSettings(store, config, save, (publish) => {
    const current = config.actions.find((a) => a.id === action)
    const { proposedTier: to, reasons, demotions } = graduation(store, config, action, now, activeControl(root))
    if (!current || !to) throw new AuditError(`${action}: ${reasons.join(", ")}`)
    if (proposal && (proposal.payload["action"] !== action || proposal.payload["to"] !== to)) throw new AuditError("this graduation proposal is stale")
    const from = demotions ? effectiveTier(config, action, demotions) : current.tier
    const message = `${demotions ? "restore" : "promote"} ${action} ${from} → ${to}`
    if (proposal && !store.inboxDecide(proposal.id, "approved", note ?? message, now)) throw new AuditError("this proposal was already decided")
    // Restoring an action removes its override. A second promotion needs evidence at the new tier.
    if (demotions) store.undemote(action)
    else publish({ ...config, actions: config.actions.map((a) => a.id === action ? { ...a, tier: to } : a) }, message)
    store.setMeta(`graduated:${action}`, String(now))
    for (const i of store.inboxOpen()) {
      if (i.kind === "graduation" && i.payload["action"] === action) store.inboxDecide(i.id, i.payload["to"] === to ? "approved" : "rejected", message, now)
    }
    return { from, to, restored: !!demotions }
  })

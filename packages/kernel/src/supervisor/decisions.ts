/** Operator decisions shared by the CLI, dashboard, chat and Telegram. */
import type { SaveConfig } from "../config/commit.ts"
import { durationMs, type CompanyConfig } from "../config/company.ts"
import { claim } from "../store/ownership.ts"
import type { ActionLog, InboxItem, Store } from "../store/store.ts"
import { promote } from "./audit.ts"
import { prepareUndo } from "./executors.ts"
import { receipt, reconcileReceipt, recordManual, requestRefund, type ManualReceipt } from "./receipts.ts"

interface Context {
  readonly root: string
  readonly store: Store
  readonly config: () => CompanyConfig
  readonly saveConfig: SaveConfig
}

type Decision = "approved" | "rejected"

/** A second scoring failure may arrive in the same millisecond as the first. */
export const currentScoringRequest = (store: Store, item: InboxItem) =>
  item.kind !== "cannot_score" || (!!item.ticket_id && typeof item.payload["transition"] === "number" &&
    item.payload["transition"] === store.lastTransition(item.ticket_id)?.id)

export const expiresAt = (item: InboxItem, config: CompanyConfig): number | null =>
  ["issue", "graduation", "manual_action", "recovery"].includes(item.kind) ? null : item.created_at + durationMs(config.policy.inbox.timeout)

/** null means a USD purchase of unknown price. Only undefined means no receipt is due. */
export const manualMaximum = (item: InboxItem) =>
  item.kind === "manual_action" ? (item.payload["charge"] as { amount_usd?: number | null } | undefined)?.amount_usd : undefined

export const undoOnReject = (log: ActionLog | undefined) =>
  log?.status === "done" && !log.rolled_back && JSON.parse(log.undo).kind === "executor-undo"

const close = (store: Store, id: number, decision: Decision, note: string, now: number) => {
  if (!store.inboxDecide(id, decision, note, now)) throw new Error(`inbox #${id} was decided by someone else`)
}

/** The caller holds the rollback lock. Leave any recovery open while the command runs so the
 * ticket cannot move, and commit the decision and its consequences together on success. */
const undo = async (store: Store, log: ActionLog, note: string, now: number, recovery?: InboxItem) => {
  if (log.rolled_back) throw new Error("already rolled back")
  if (log.status !== "done") throw new Error(`action-log ${log.id} is ${log.status}, inspect the recovery item first`)
  const paid = receipt(store, log.id, "charge")
  if (!paid && JSON.parse(log.undo).kind === "withdraw-document") return finishUndo(store, log, note, now)
  if (!paid || !receipt(store, log.id, "refund")) {
    const run = prepareUndo(JSON.parse(log.undo), process.env)
    const refund = paid && requestRefund(store, paid, now)
    const result = await run(refund?.key ?? `undo:${log.id}`, refund?.chargeId)
    if (!result.ok && !refund) throw new Error(`rollback failed: ${result.error}`)
  }
  if (paid) await reconcileReceipt(store, log.id, "refund", process.env, () => now)
  return finishUndo(store, log, note, now, recovery)
}

const finishUndo = (store: Store, log: ActionLog, note: string, now: number, recovery?: InboxItem) => {
  store.db.transaction(() => {
    if (recovery) close(store, recovery.id, "rejected", note, now)
    store.markRolledBack(log.id)
    if (!log.ticket_id) return
    const t = store.ticket(log.ticket_id)
    if (t?.state === "done" || (recovery && t?.state === "blocked")) store.transition(t.id, "rolled_back", "operator", note, now)
    store.demote(log.action, "Operator rollback", now)
    store.createTicket({ department: t?.department ?? "engineering", title: `Follow up rollback of ${log.ticket_id}`, goal: `Understand why ${log.ticket_id} had to be rolled back and fix it`, why: note, done_criteria: ["root cause written in the ticket", "fix verified"], opened_by: "operator", project: t?.project ?? null, state: "triaged", now })
  }).immediate()
  return log.action
}

/** A restart can lose the reply to a charge or refund. Only run its sealed read-only lookup.
 * A matched charge remains an Operator recovery decision. A confirmed refund finishes the
 * already authorized reversal, even if the host died after writing the provider receipt. */
export const reconcilePayments = async (root: string, store: Store, env: Record<string, string | undefined>, now: () => number, id?: number) => {
  const pending = store.db.query<{ log_id: number; kind: "charge" | "refund" }, [number | null, number | null]>(`
    SELECT r.log_id, r.kind FROM receipts r JOIN action_log a ON r.log_id=a.id
    WHERE (? IS NULL OR r.log_id=?) AND r.lookup IS NOT NULL AND a.status <> 'started'
    AND (r.provider_id IS NULL OR (r.kind='refund' AND a.rolled_back=0)) ORDER BY r.log_id`).all(id ?? null, id ?? null)
  const warnings: string[] = []
  if (!pending.length) return warnings
  using _owner = claim(root, "rollback")
  for (const row of pending) {
    try {
      const proof = await reconcileReceipt(store, row.log_id, row.kind, env, now)
      if (proof.issue) warnings.push(`${row.log_id}: ${proof.issue}`)
      if (row.kind !== "refund") continue
      const log = store.actionLog(row.log_id)!
      if (log.rolled_back) continue
      const item = store.inboxOpen().find((i) => store.recoveryLog(i)?.id === log.id)
      finishUndo(store, log, "provider confirmed the requested refund", now(), item)
    } catch (e) { warnings.push(String(e)) }
  }
  return warnings
}

export const rollback = async ({ store, root }: Pick<Context, "store" | "root">, id: number, note: string, now: number) => {
  using _owner = claim(root, "rollback")
  const log = store.actionLog(id)
  if (!log) throw new Error(`action-log ${id} not found`)
  const item = store.inboxOpen().find((i) => i.kind === "recovery" && i.payload["action_log"] === id)
  if (item) throw new Error(`decide recovery inbox #${item.id} first`)
  return await undo(store, log, note, now)
}

/** D68: never infer the affected run from a ticket's latest action. A competing approval
 * cannot close the recovery while another Operator surface is running its undo. */
const recover = async ({ store, root }: Context, id: number, decision: Decision, note: string, now: number) => {
  using _owner = claim(root, "rollback")
  const item = store.inboxItem(id)
  if (!item || item.kind !== "recovery" || item.status !== "open") throw new Error(`recovery #${id} is not open`)
  const log = store.recoveryLog(item)
  if (!log) throw new Error(`recovery #${id} has no matching action-log row`)
  const charge = receipt(store, log.id, "charge")
  if (charge && !charge.provider_id) throw new Error(`unconfirmed charge. Run holdco reconcile ${log.id}`)
  if (decision === "approved" && receipt(store, log.id, "refund")) throw new Error(`refund pending. Run holdco reconcile ${log.id}`)
  if (log.status === "unknown") {
    store.transaction(() => {
      store.decideUnknownOutcome(id, decision, note, now)
      // The payment is proven even if delivery was rejected. Only an explicit rollback can refund it.
      if (charge) store.db.run("UPDATE action_log SET status='done' WHERE id = ? AND status='unknown'", [log.id])
    })
    return
  }
  const ticket = item.ticket_id && store.ticket(item.ticket_id)
  if (!ticket || ticket.state !== "blocked") throw new Error(`recovery #${id} requires a blocked ticket`)
  if (log.status !== "done" || log.rolled_back) throw new Error(`action-log ${log.id} cannot be settled`)
  if (decision === "rejected" && undoOnReject(log)) {
    await undo(store, log, note, now, item)
    return
  }
  store.transaction(() => {
    close(store, id, decision, note, now)
    if (decision === "approved") store.transition(ticket.id, "done", "operator", note, now)
    else store.transition(ticket.id, "declined", "operator", `${note}. No runnable undo. Inspect the effect manually.`, now)
  })
}

/** A failed decision (including a failed undo) leaves the same item open. */
export const decideInbox = async (ctx: Context, id: number, decision: Decision, note: string, now: number, proof?: ManualReceipt) => {
  const { store } = ctx
  const item = store.inboxItem(id)
  if (!item || item.status !== "open") throw new Error(`inbox #${id} is not open`)
  const max = manualMaximum(item)
  if (proof && (max === undefined || decision !== "approved")) throw new Error("receipts can only confirm a manual USD purchase")
  if (item.kind === "recovery") {
    await recover(ctx, id, decision, note, now)
    return undefined
  }
  if (item.kind === "graduation" && decision === "approved") {
    return promote(ctx.root, store, ctx.config(), now, String(item.payload["action"]), ctx.saveConfig, item, note)
  }
  store.transaction(() => {
    close(store, id, decision, note, now)
    // Replace the open reservation with a recorded charge in the very same transaction.
    if (item.kind === "manual_action" && decision === "approved") {
      const { action, tier, charge } = item.payload
      const t = item.ticket_id && store.ticket(item.ticket_id)
      if (!t || t.state !== "awaiting_approval" || !t.action || action !== t.action || typeof tier !== "string") throw new Error(`manual action #${id} no longer matches its ticket`)
      const logId = store.logAction({ at: now, actor: "operator", ticket_id: t.id, action: t.action, effective_tier: tier, forced_by: [], inputs: charge, outputs: { manual: true }, undo: {} })
      if (max !== undefined) recordManual(store, logId, max, proof, now)
    }
    if (item.kind === "blocked" || item.kind === "triage" || item.kind === "cannot_score") {
      const t = item.ticket_id && store.ticket(item.ticket_id)
      if (!t || t.state !== (item.kind === "triage" ? "new" : "blocked")) throw new Error(`inbox #${id} no longer matches its ticket`)
      if (!currentScoringRequest(store, item)) throw new Error(`inbox #${id} is for an earlier verification`)
      store.transition(t.id, decision === "approved" ? "triaged" : "declined", "operator", note, now, decision === "approved" ? {} : { end_kind: t.end_kind ?? "rejected" })
    }
  })
  return undefined
}

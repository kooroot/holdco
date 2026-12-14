/** USD actions use a provider-owned, read-only lookup. Executor stdout is never a bill. */
import { Schema } from "effect"
import type { Store } from "../store/store.ts"
import { commandAssets, commandVersion } from "./artifacts.ts"
import { executorEnv, recordedUndo, renderArgv, runAsync, runExecutor, type ExecResult, type RunExecutorOptions } from "./executors.ts"

const Ref = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9._:/-]{1,256}$/))
const Amount = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))
export const ManualReceipt = Schema.Struct({ id: Ref, amount_usd: Amount })
export type ManualReceipt = typeof ManualReceipt.Type
const Proof = Schema.Struct({
  id: Ref, amount_usd: Amount, key: Ref, kind: Schema.Literals(["charge", "refund"]),
  charge_id: Schema.optionalKey(Ref), previous: Schema.optionalKey(Schema.String),
})
type Kind = "charge" | "refund"
type Env = Record<string, string | undefined>
type Lookup = Pick<RunExecutorOptions, "action" | "executor" | "cwd" | "placeholders"> & { argv: string[]; version: string; undoAssets?: string }

interface Receipt {
  log_id: number
  kind: Kind
  idem_key: string
  lookup: string | null
  max_usd: number | null
  provider_id: string | null
  actual_usd: number | null
  issue: string | null
}

export const receipt = (store: Store, id: number, kind: Kind) =>
  store.db.query<Receipt, [number, string]>("SELECT * FROM receipts WHERE log_id = ? AND kind = ?").get(id, kind)

export const receiptSummary = (store: Store) => store.db.query<
  Pick<Receipt, "log_id" | "kind" | "max_usd" | "provider_id" | "actual_usd" | "issue">, []
>("SELECT log_id, kind, max_usd, provider_id, actual_usd, issue FROM receipts ORDER BY log_id, kind").all()

export const recordManual = (store: Store, id: number, max: number | null, input: ManualReceipt | undefined, at: number) => {
  if (!input) throw new Error("confirm the payment in the dashboard or with --receipt <id> --usd <actual amount>")
  const proof = Schema.decodeUnknownSync(ManualReceipt)(input)
  store.db.run(`INSERT INTO receipts(log_id,kind,idem_key,max_usd,requested_at,provider_id,actual_usd,confirmed_at,issue)
    VALUES (?,'charge',?,?,?,?,?,?,?)`, [id, `manual:${id}`, max, at, proof.id, proof.amount_usd, at,
    max !== null && proof.amount_usd > max ? "manual charge exceeded the reserved maximum" : null])
}

/** The claim, amount, locked lookup and key are durable together before spawning the payer. */
export const claimEffect = (store: Store, input: Parameters<Store["beginAction"]>[0], options: RunExecutorOptions) => {
  const { executor, action, cwd, placeholders, env, maxCostUsd } = options
  if (!executor.receipt) return store.beginAction(input)
  if (maxCostUsd === undefined) throw new Error("a USD charge needs a maximum")
  const argv = renderArgv(executor.receipt, placeholders)
  if (typeof argv === "string") throw new Error(argv)
  for (const [name, args] of Object.entries({ command: executor.command, undo: executor.undo, postcheck: executor.postcheck })) {
    if (!args) continue
    const rendered = renderArgv(args, name === "undo" ? { ...placeholders, previous: "{previous}" } : placeholders)
    if (typeof rendered === "string") throw new Error(rendered)
    if (name !== "postcheck" && JSON.stringify(rendered) === JSON.stringify(argv)) throw new Error("receipt lookup must be separate from the payment and refund commands")
  }
  const lookup: Lookup = { action, executor, cwd, placeholders, argv, version: commandVersion(argv, cwd, env),
    ...(executor.undo && { undoAssets: commandAssets(executor.undo, cwd, env) }) }
  return store.db.transaction(() => {
    const claim = store.beginAction({ ...input, billing: true })
    if ("id" in claim) store.db.run(`INSERT INTO receipts(log_id,kind,idem_key,max_usd,lookup,requested_at)
      VALUES (?,'charge',?,?,?,?)`, [claim.id, claim.idem_key, maxCostUsd, JSON.stringify(lookup), input.at])
    return claim
  }).immediate()
}

/** Under the rollback lock. A unique receipt row fences the command even after a crash. */
export const requestRefund = (store: Store, paid: Receipt, at: number) => {
  if (!paid.provider_id || !paid.lookup) throw new Error(`action-log ${paid.log_id} needs a confirmed provider charge before undo`)
  const key = `undo:${paid.idem_key}`
  store.db.run(`INSERT INTO receipts(log_id,kind,idem_key,max_usd,lookup,requested_at)
    VALUES (?,'refund',?,?,?,?)`, [paid.log_id, key, paid.actual_usd, paid.lookup, at])
  return { key, chargeId: paid.provider_id }
}

export const reconcileReceipt = async (store: Store, id: number, kind: Kind, env: Env, now: () => number, signal?: AbortSignal) => {
  const row = receipt(store, id, kind)
  if (!row?.lookup) throw new Error(`no provider lookup for ${kind} ${id}`)
  if (row.provider_id) return row
  const lookup: Lookup = JSON.parse(row.lookup)
  const original = kind === "refund" ? receipt(store, id, "charge")?.provider_id : undefined
  try {
    const allowed = executorEnv(lookup.executor.env ?? [], env)
    if (lookup.version !== commandVersion(lookup.argv, lookup.cwd, allowed)) throw new Error("receipt lookup artifact changed")
    const result = await runAsync(lookup.argv, lookup.cwd, {
      ...allowed, HOLDCO_IDEMPOTENCY_KEY: row.idem_key, HOLDCO_RECEIPT_KIND: kind,
      HOLDCO_MAX_COST_USD: String(row.max_usd), ...(original && { HOLDCO_CHARGE_ID: original }),
    }, 10_000, signal)
    if (result.status !== 0) throw new Error(`provider lookup unavailable (exit ${result.status ?? "unknown"})`)
    const decoded = Schema.decodeUnknownOption(Proof)(parseProof(result.stdout))
    if (decoded._tag === "None") throw new Error("invalid provider receipt")
    const proof = decoded.value
    if (proof.key !== row.idem_key || proof.kind !== kind) throw new Error("receipt key or operation mismatch")
    if (kind === "refund" && (!original || proof.charge_id !== original || proof.amount_usd !== row.max_usd)) {
      throw new Error("refund must name the original charge and match its full amount")
    }
    const issue = kind === "charge" && proof.amount_usd > row.max_usd! ? "receipt exceeds the reserved maximum" : null
    store.db.transaction(() => {
      const updated = store.db.run(`UPDATE receipts SET provider_id = ?, actual_usd = ?, confirmed_at = ?, issue = ?
        WHERE log_id = ? AND kind = ? AND provider_id IS NULL`, [proof.id, proof.amount_usd, now(), issue, id, kind]).changes
      if (updated && kind === "charge") {
        // A crash can lose stdout, including the previous version required by the undo.
        const undo = recordedUndo({ ...lookup, env }, lookup.undoAssets, proof.previous ?? null)
        if (undo["kind"] === "executor-undo") store.db.run("UPDATE action_log SET undo = ? WHERE id = ?", [JSON.stringify(undo), id])
      }
    }).immediate()
    return receipt(store, id, kind)!
  } catch (error) {
    const detail = String(error).includes("UNIQUE constraint") ? "provider receipt already recorded on another operation" :
      error instanceof Error ? error.message.slice(0, 240) : "provider proof unavailable"
    store.db.run("UPDATE receipts SET issue = ? WHERE log_id = ? AND kind = ? AND provider_id IS NULL", [detail, id, kind])
    throw new Error(`${kind} ${id} is unconfirmed: ${detail}. Check the provider, then run holdco reconcile ${id}`)
  }
}

const parseProof = (text: string): unknown => {
  try { return JSON.parse(text) } catch { return null }
}

export const runClaimedEffect = async (store: Store, id: number, options: RunExecutorOptions, now: () => number): Promise<ExecResult> => {
  const result = await runExecutor(options)
  if (!options.executor.receipt) return result
  if (options.signal?.aborted) return { ...result, ok: false, unknown: true, error: "shutdown before charge reconciliation" }
  try {
    const proof = await reconcileReceipt(store, id, "charge", options.env, now, options.signal)
    const saved = JSON.parse(store.actionLog(id)!.undo)
    const undo = saved.kind === "executor-undo" ? saved : result.undo
    const outputs = { ...result.outputs, receipt_id: proof.provider_id, actual_usd: proof.actual_usd }
    if (result.unknown) return { ...result, undo, outputs, error: proof.issue ?? result.error ?? "charge confirmed but action outcome unknown" }
    if (proof.issue || !result.ok) {
      return { ok: false, applied: true, undo, outputs, error: proof.issue ?? result.error ?? "charge confirmed, execution outcome uncertain" }
    }
    return { ...result, undo, outputs }
  } catch (e) {
    return { ...result, ok: false, unknown: true, error: String(e) }
  }
}

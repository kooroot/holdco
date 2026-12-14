/** Action envelopes are separate from the cost of running the models. */
import { BigDecimal as Decimal, DateTime } from "effect"
import type { CompanyConfig } from "../config/company.ts"

export const monthStart = (config: CompanyConfig, now: number) =>
  DateTime.toEpochMillis(DateTime.startOf(DateTime.makeZonedUnsafe(now, { timeZone: config.company.timezone }), "month"))

type Action = CompanyConfig["actions"][number]
type Envelope = CompanyConfig["envelopes"][number]
/** A missing field means no USD contract. An explicit null means a USD charge of unknown size. */
export interface Usage {
  readonly at: number
  readonly action: string
  readonly envelope: string | null
  readonly amount_usd?: number | null
}

export const envelopeFor = (config: Pick<CompanyConfig, "envelopes">, action: Action) =>
  config.envelopes.find((e) => e.id === action.envelope)

/** Only the Operator declares the maximum charge. Never take a price from a model or from command output. */
export const reservation = (config: CompanyConfig, actionId: string) => {
  const action = config.actions.find((a) => a.id === actionId)
  const e = action && envelopeFor(config, action)
  if (!e) return {}
  return e.unit === "usd" ? { envelope: e.id, amount_usd: action?.max_cost_usd ?? null } : { envelope: e.id }
}

export const costNotice = (config: CompanyConfig, actionId: string | null) => {
  const charge = actionId ? reservation(config, actionId) : undefined
  if (charge?.amount_usd === undefined) return undefined
  return charge.amount_usd === null ? "USD amount unknown. Check the charge before approving." : `Up to USD ${charge.amount_usd} per execution (${charge.envelope})`
}

/** Static board floor, also used by the dashboard. Running totals are checked at dispatch. */
export const priceApproval = (config: Pick<CompanyConfig, "policy">, action: Action, e: Envelope) => {
  if (e.unit !== "usd") return undefined
  if (action.max_cost_usd === undefined) return `${e.id}: unknown USD amount`
  if (action.max_cost_usd > config.policy.t3.spend_per_action_usd) return "per-action USD limit"
  return undefined
}

const DAY = 86_400_000
export const envelopeStart = (e: Envelope, now: number, month: number) =>
  e.period === "monthly" ? month : now - (e.period === "weekly" ? 7 : 1) * DAY

/** All starts count, including work in flight and unknown outcomes. A rollback does not prove a refund. */
export const checkEnvelope = (config: CompanyConfig, action: Action, e: Envelope, rows: ReadonlyArray<Usage>, now: number, month: number) => {
  const start = envelopeStart(e, now, month)
  const members = new Set(config.actions.filter((a) => a.envelope === e.id).map((a) => a.id))
  const inScope = rows.filter((r) => r.at >= start && (r.envelope === e.id || (r.envelope === null && members.has(r.action))))
  if (e.unit === "count") return { exceeded: inScope.length + 1 > e.limit }

  const board = priceApproval(config, action, e)
  const price = action.max_cost_usd
  if (price === undefined) return { board }
  const paid = new Set(config.actions.filter((a) => envelopeFor(config, a)?.unit === "usd").map((a) => a.id))
  const monthly = rows.filter((r) => r.at >= month && (r.amount_usd !== undefined || paid.has(r.action)))
  if ([...monthly, ...inScope].some((r) => r.amount_usd == null)) return { board: "previous charge has no USD amount" }

  const over = (entries: ReadonlyArray<Usage>, limit: number) =>
    Decimal.isGreaterThan(Decimal.sumAll([price, ...entries.map((r) => r.amount_usd as number)].map(Decimal.fromNumberUnsafe)), Decimal.fromNumberUnsafe(limit))
  return {
    exceeded: over(inScope, e.limit),
    board: board ?? (over(monthly, config.policy.t3.spend_monthly_usd) ? "monthly USD limit" : undefined),
  }
}

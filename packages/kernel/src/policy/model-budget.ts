/** One admission policy for model calls. A reservation limits new starts, never the cost we book. */
import { budgetMode, type CompanyConfig } from "../config/company.ts"
import type { Store } from "../store/store.ts"
import { monthStart } from "./envelopes.ts"

export const MIN_SESSION_USD = 0.05
export const TRANSLATION_DAILY_USD = 1
export type SupportRole = "assistant" | "translator"
export interface ModelHold { readonly spender: string; readonly cap: number }

// Compare to the cent threshold without losing a final $0.05 to floating-point subtraction.
const remaining = (n: number) => Math.round(n * 1e9) / 1e9

export const modelAllowance = (config: CompanyConfig, store: Pick<Store, "spent" | "spentAll" | "translationSpend">,
  active: ReadonlyArray<ModelHold>, now: number, spender: string, role?: SupportRole): number | string => {
  const { monthly_usd, session_max_usd, shares } = config.budget
  let cap = session_max_usd
  if (budgetMode(config) === "metered") {
    const since = monthStart(config, now)
    let company = monthly_usd - store.spentAll(since)
    let department = (shares[spender] ?? 0) * monthly_usd - store.spent(spender, since)
    for (const hold of active) {
      company -= hold.cap
      if (hold.spender === spender) department -= hold.cap
    }
    if (remaining(department) < MIN_SESSION_USD) return `${spender} has no budget left this month`
    if (remaining(company) < MIN_SESSION_USD) return "company has no budget left this month"
    cap = Math.min(cap, remaining(company), remaining(department))
  }
  if (role === "assistant") return Math.min(cap, 5)
  if (role === "translator") {
    const daily = remaining(TRANSLATION_DAILY_USD - store.translationSpend(now - 86_400_000))
    if (daily < MIN_SESSION_USD) return "translation budget exhausted for the last 24 hours"
    return Math.min(cap, daily, 0.5)
  }
  return cap
}

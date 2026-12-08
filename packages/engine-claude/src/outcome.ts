/** Claude Agent SDK result message → engine-neutral Outcome. */
import type { SDKAssistantMessageError, SDKResultMessage } from "@anthropic-ai/claude-agent-sdk"
import type { EngineFault, Outcome } from "@holdco/kernel/engine"

const STATUS = {
  success: "success",
  error_max_turns: "max_turns",
  error_max_budget_usd: "max_budget",
  error_during_execution: "error",
  error_max_structured_output_retries: "error",
} as const satisfies Record<SDKResultMessage["subtype"], Outcome["status"]>

/**
 * D98: the SDK names why an API call failed (on the assistant message that stands in for the reply, and as the HTTP
 * status on the result). The ones that are the account's or the provider's are a fault; the rest (a bad request, an
 * unknown model, an answer cut at the output limit) are the session's own failure.
 */
const FAULT_KIND: Partial<Record<SDKAssistantMessageError, EngineFault["kind"]>> = {
  rate_limit: "limit",
  billing_error: "billing",
  account_on_hold: "billing",
  authentication_failed: "auth",
  oauth_org_not_allowed: "auth",
  verification_required: "auth",
  cloud_credential_error: "auth",
  overloaded: "outage",
  server_error: "outage",
}
const kindOfStatus = (status: number | null | undefined): EngineFault["kind"] | undefined =>
  typeof status !== "number" ? undefined : status === 429 ? "limit" : status === 402 ? "billing" : status === 401 ? "auth" : status >= 500 ? "outage" : undefined

/** What the run saw besides the result: the API error on the last top-level assistant message, and the reset time of a refused rate-limit window. */
export interface Seen {
  readonly apiError?: SDKAssistantMessageError | undefined
  readonly resetsAt?: number | undefined
}

export const fromResult = (msg: SDKResultMessage, engineSessionId?: string, seen: Seen = {}): Outcome => {
  const usage = {
    inputTokens: msg.usage.input_tokens,
    cachedInputTokens: msg.usage.cache_read_input_tokens,
    outputTokens: msg.usage.output_tokens,
  }
  const base = {
    costUsd: msg.total_cost_usd,
    costSource: "engine" as const,
    turns: msg.num_turns,
    usage,
    ...(engineSessionId === undefined ? {} : { engineSessionId }),
  }
  // a turn whose last reply was an API error still ends as subtype "success": `is_error` is what says it failed, and `result` holds the error text
  if (msg.subtype === "success" && !msg.is_error) {
    return { ...base, status: "success", finalText: msg.result, ...(msg.structured_output === undefined ? {} : { report: msg.structured_output }) }
  }
  const error = msg.subtype === "success" ? msg.result || "the API refused the request" : [msg.subtype, ...(msg.errors ?? [])].join(": ")
  const status = msg.subtype === "success" ? "error" : STATUS[msg.subtype]
  const kind = status !== "error" ? undefined : (seen.apiError ? FAULT_KIND[seen.apiError] : undefined) ?? kindOfStatus(msg.subtype === "success" ? msg.api_error_status : undefined)
  const detail = (msg.subtype === "success" ? msg.result : msg.errors?.[0]) || seen.apiError || error
  return {
    ...base, status, finalText: "", error,
    ...(kind ? { fault: { kind, detail: detail.split("\n")[0]?.slice(0, 240) ?? "", ...(kind === "limit" && seen.resetsAt !== undefined ? { resetsAt: seen.resetsAt } : {}) } } : {}),
  }
}

export const aborted = (engineSessionId?: string): Outcome => ({
  status: "aborted",
  finalText: "",
  costUsd: 0,
  costSource: "engine",
  turns: 0,
  ...(engineSessionId === undefined ? {} : { engineSessionId }),
})

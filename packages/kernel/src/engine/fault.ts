/**
 * D98: which failed sessions are not the work's fault.
 *
 * A session can end in an error because of what the agent did, or because the engine could not serve it: the plan's
 * limit was reached, the account has no credit, the login expired, the provider is down. The second kind says nothing
 * about the ticket, so the kernel does not count it as an attempt; it waits on that engine and tries again (breaker.ts).
 *
 * An adapter that is told the cause sets `Outcome.fault` itself (Claude's SDK names it). Where the engine gives only a
 * message (Codex), the kernel reads the cause from that message here. The patterns are the engines' own wordings and
 * HTTP statuses; a message that matches none of them is the session's own failure, and is charged as before.
 */
import type { EngineFault, Outcome } from "./types.ts"

/** First match wins: a credit problem is often worded as a quota, and a refused login as a 4xx. */
const RULES: ReadonlyArray<readonly [EngineFault["kind"], RegExp]> = [
  ["billing", /out of credits|credit (?:limit|balance)|insufficient_quota|exceeded your current quota|quota exceeded|billing|payment required|\b402\b|account (?:is )?on hold/i],
  ["auth", /\b401\b|unauthori[sz]ed|authentication|invalid (?:api[ _]key|bearer token|x-api-key)|not logged in|not signed in|\/login|sign in again|log in again|could not be refreshed|token (?:has |is )?expired|oauth/i],
  ["limit", /rate.?limit|\b429\b|too many requests|usage limit|limit reached/i],
  ["outage", /overloaded|at capacity|high demand|service unavailable|internal server error|bad gateway|gateway time-?out|server_error|api_error|\bstatus:? 5\d\d\b|\b5(?:00|02|03|04|29) (?:internal|bad|service|gateway|\{)|stream disconnected|empty or malformed response|connection (?:error|reset|refused|closed|dropped)|econnreset|econnrefused|enotfound|etimedout|eai_again|fetch failed|network error|error sending request|socket hang up|request timed out/i],
]

const clip = (text: string): string => {
  const line = text.split("\n").map((l) => l.trim()).find((l) => l.length > 0) ?? ""
  return line.length > 240 ? `${line.slice(0, 239)}…` : line
}

/** The cause an engine's error message names, or undefined when it names none of them. */
export const classifyFault = (text: string | undefined): EngineFault | undefined => {
  if (!text) return undefined
  const hit = RULES.find(([, re]) => re.test(text))
  return hit ? { kind: hit[0], detail: clip(text) } : undefined
}

/** The cause of a session that ended in an error, when it is not the work: the adapter's word first, else the message's. */
export const faultOf = (o: Outcome): EngineFault | undefined => (o.status !== "error" ? undefined : o.fault ?? classifyFault(o.error))

/** The four causes in the Operator's words. */
export const FAULT_LABEL: Record<EngineFault["kind"], { readonly en: string; readonly ko: string }> = {
  limit: { en: "rate limited", ko: "사용 한도 도달" },
  billing: { en: "out of credit, or the account is on hold", ko: "크레딧 소진 또는 계정 보류" },
  auth: { en: "the login was refused", ko: "로그인 거부" },
  outage: { en: "the provider is not answering", ko: "제공자 응답 없음" },
}

/** `auth` and `billing` do not end by themselves: someone has to log in or pay. */
export const needsOperator = (kind: EngineFault["kind"]): boolean => kind === "auth" || kind === "billing"

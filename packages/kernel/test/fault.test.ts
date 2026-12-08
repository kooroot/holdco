/**
 * D98: which failures are not the work's (engine/fault.ts), how an engine that cannot serve sessions is waited on
 * (supervisor/breaker.ts), and when a kernel check did not run at all (executors.ts `checkResult`).
 */
import { describe, expect, test } from "bun:test"
import { classifyFault, faultOf } from "../src/engine/fault.ts"
import type { Outcome } from "../src/engine/types.ts"
import { BREAKER, breakerVerdict, type Breaker, clearBreaker, readBreaker, settle, strike, tripped, writeBreaker } from "../src/supervisor/breaker.ts"
import { checkResult } from "../src/supervisor/executors.ts"
import { Store } from "../src/store/store.ts"

describe("the cause an engine's error names", () => {
  // The Codex lines are what `codex exec --json` 0.174.0 printed against a stand-in provider that answered this way.
  const cases: ReadonlyArray<readonly [string | undefined, string | undefined]> = [
    ["exceeded retry limit, last status: 429 Too Many Requests", "limit"],
    ["You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again later.", "limit"],
    ["You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 3:45 PM.", "limit"],
    ["Claude AI usage limit reached|1766000000", "limit"],
    ["API Error: 429 {\"type\":\"error\",\"error\":{\"type\":\"rate_limit_error\",\"message\":\"This request would exceed your organization's rate limit\"}}", "limit"],
    ["Quota exceeded. Check your plan and billing details.", "billing"],
    ["You're out of credits. Your workspace is out of credits. Add credits to continue using Codex.", "billing"],
    ["Credit balance is too low", "billing"],
    ["unexpected status 401 Unauthorized: Incorrect API key provided, url: http://127.0.0.1:37671/v1/responses", "auth"],
    ["Your access token could not be refreshed because you have since logged out or signed in to another account. Please sign in again.", "auth"],
    ["Invalid API key · Please run /login", "auth"],
    ["API Error: 401 {\"type\":\"error\",\"error\":{\"type\":\"authentication_error\",\"message\":\"OAuth token has expired\"}}", "auth"],
    ["Not logged in", "auth"],
    ["unexpected status 503 Service Unavailable: The server is overloaded, url: http://127.0.0.1:34577/v1/responses", "outage"],
    ["exceeded retry limit, last status: 502 Bad Gateway", "outage"],
    ["stream disconnected before completion: stream closed before response.completed", "outage"],
    ["API Error: 529 {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"Overloaded\"}}", "outage"],
    ["API Error: Connection error.", "outage"],
    ["Selected model is at capacity. Please try a different model.", "outage"],
    // D99: what Claude Code 2.1.337 and Codex 0.174.0 said to the stand-in provider's failures (packages/sim)
    ["Error: Claude Code returned an error result: API Error: API returned an empty or malformed response (HTTP 200) — check for a proxy or gateway intercepting the request. Response: content-type json, body is not valid JSON, 166 bytes, request-id absent.", "outage"],
    ["Error: Claude Code returned an error result: API Error: Connection dropped (ECONNRESET). Check the gateway set in ANTHROPIC_BASE_URL, then try again.", "outage"],
    ["Error: Claude Code returned an error result: API Error: Repeated 529 Overloaded errors. The API is at capacity — this is usually temporary. Try again in a moment.", "outage"],
    ["Error: Claude Code returned an error result: API Error: 503 Service temporarily unavailable. This is a server-side issue, usually temporary — try again in a moment.", "outage"],
    ["Error: Claude Code returned an error result: API Error: Request rejected (429) · This request would exceed your organization's rate limit of 50 requests per minute.", "limit"],
    ["Error: Claude Code returned an error result: Invalid API key · Fix external API key", "auth"],
    ["Error: Claude Code returned an error result: Credit balance is too low", "billing"],
    ["stream disconnected before completion: error sending request", "outage"],
    ["You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again later.", "limit"],
    // the session's own failures: charged as before
    ["boom", undefined],
    ["Error: junior failed: {\"status\":\"failed\"}", undefined],
    ["error_max_structured_output_retries", undefined],
    ["Claude Code process exited with code 1", undefined],
    ["no result message", undefined],
    ["Your input exceeds the context window of this model. Please adjust your input and try again.", undefined],
    ["the test printed 500 lines and exceeded the retry limit of 3", undefined],
    [undefined, undefined],
  ]
  for (const [text, kind] of cases) test(`${kind ?? "the work"}: ${String(text).slice(0, 70)}`, () => expect(classifyFault(text)?.kind).toBe(kind as never))

  test("the detail is the first line, cut to a length an alert can carry", () => {
    expect(classifyFault("\nexceeded retry limit, last status: 429 Too Many Requests\n(rerun by hand: …)")?.detail).toBe("exceeded retry limit, last status: 429 Too Many Requests")
    expect(classifyFault(`rate limit ${"x".repeat(400)}`)?.detail.length).toBe(240)
  })

  const outcome = (over: Partial<Outcome>): Outcome => ({ status: "error", finalText: "", costUsd: 0, costSource: "engine", turns: 0, ...over })
  test("only a session that ended in an error has a fault; the adapter's word goes before the message's", () => {
    expect(faultOf(outcome({ error: "429 Too Many Requests" }))?.kind).toBe("limit")
    expect(faultOf(outcome({ error: "429 Too Many Requests", fault: { kind: "billing", detail: "named by the SDK" } }))).toEqual({ kind: "billing", detail: "named by the SDK" })
    expect(faultOf(outcome({ error: "boom" }))).toBeUndefined()
    for (const status of ["success", "max_turns", "max_budget", "timeout", "aborted"] as const) expect(faultOf(outcome({ status, error: "429 Too Many Requests" }))).toBeUndefined()
  })
})

describe("waiting on an engine", () => {
  const t0 = Date.UTC(2026, 11, 8, 9)
  const limit = { kind: "limit", detail: "429" } as const
  const first = strike(undefined, "codex", limit, t0 - 5_000, t0) as Breaker

  test("the first failure waits a minute; each failed try after it waits twice as long, up to the cap", () => {
    expect(first).toMatchObject({ engine: "codex", kind: "limit", since: t0, struck_at: t0, until: t0 + BREAKER.base, strikes: 0 })
    let b = first
    const waits = [b.until - b.struck_at]
    for (let i = 0; i < 7; i++) { b = strike(b, "codex", limit, b.until, b.until + 1_000) as Breaker; waits.push(b.until - b.struck_at) }
    expect(waits.map((w) => w / 60_000)).toEqual([1, 2, 4, 8, 16, 30, 30, 30])
    expect(b.since).toBe(t0) // one run of failures, however long
  })

  test("sessions that were already running when the engine failed are the same failure, not more of them", () => {
    expect(strike(first, "codex", limit, t0 - 60_000, t0 + 2_000)).toBeUndefined()
    expect(strike(first, "codex", limit, t0, t0 + 2_000)).toBeUndefined() // started in the very millisecond it failed
    expect(strike(first, "codex", limit, t0 + BREAKER.base, t0 + BREAKER.base + 500)?.strikes).toBe(1) // the try after the wait
  })

  test("a reset time the engine names is the wait, for six hours at most", () => {
    expect(strike(undefined, "claude", { ...limit, resetsAt: t0 + 3 * 3_600_000 }, t0 - 1, t0)?.until).toBe(t0 + 3 * 3_600_000)
    expect(strike(undefined, "claude", { ...limit, resetsAt: t0 + 5 * 24 * 3_600_000 }, t0 - 1, t0)?.until).toBe(t0 + BREAKER.reset_cap)
    expect(strike(undefined, "claude", { ...limit, resetsAt: t0 - 1 }, t0 - 1, t0)?.until).toBe(t0 + BREAKER.base) // a reset in the past says nothing
  })

  test("a session that started after the last failure and ended without one reopens the engine; an older one proves nothing", () => {
    expect(settle(first, t0 - 1, t0 + 30_000)).toBeUndefined()
    const open = settle(first, t0 + BREAKER.base, t0 + BREAKER.base + 9_000) as Breaker
    expect(open.cleared_at).toBe(t0 + BREAKER.base + 9_000)
    expect(tripped(open)).toBe(false)
    expect(settle(open, t0 + BREAKER.base * 2, t0 + BREAKER.base * 3)).toBeUndefined() // nothing to reopen
    expect(settle(undefined, t0, t0 + 1)).toBeUndefined()
  })

  test("a relapse soon after continues the count; one long after starts over", () => {
    const open = settle(first, t0 + BREAKER.base, t0 + BREAKER.base + 9_000) as Breaker
    expect(strike(open, "codex", limit, open.cleared_at! + 1, open.cleared_at! + 60_000)).toMatchObject({ strikes: 1, since: t0 })
    const later = open.cleared_at! + BREAKER.forget + 60_000
    expect(strike(open, "codex", limit, later - 1, later)).toMatchObject({ strikes: 0, since: later })
  })

  test("the verdict: wait until the time, then one session at a time until one of them ends well", () => {
    expect(breakerVerdict(undefined, t0, false)).toBeUndefined()
    const waiting = breakerVerdict(first, t0 + 10_000, false)
    expect(waiting?.until).toBe(first.until)
    expect(waiting?.reason).toContain("codex: rate limited — 429")
    expect(waiting?.reason).toContain("no ticket is charged an attempt")
    expect(waiting?.reason).not.toContain("engines resume") // a limit ends by itself
    expect(breakerVerdict({ ...first, kind: "auth" }, t0 + 10_000, false)?.reason).toContain("holdco engines resume codex")
    expect(breakerVerdict(first, first.until, false)).toBeUndefined() // the wait is over: the next session is the try
    expect(breakerVerdict(first, first.until, true)?.reason).toContain("trying again with one session")
    expect(breakerVerdict({ ...first, cleared_at: t0 + 1 }, t0 + 10_000, true)).toBeUndefined()
  })

  test("the record is kept in the store, per engine, and can be dropped", () => {
    const store = new Store(":memory:")
    expect(readBreaker(store, "codex")).toBeUndefined()
    writeBreaker(store, first)
    expect(readBreaker(store, "codex")).toEqual(first)
    expect(readBreaker(store, "claude")).toBeUndefined()
    clearBreaker(store, "codex")
    expect(readBreaker(store, "codex")).toBeUndefined()
  })
})

describe("did a check's command run to an exit of its own?", () => {
  const ran = (over: { status: number | null; stdout?: string; stderr?: string; error?: string }) => checkResult({ stdout: "", stderr: "", ...over })
  test("exit 0 passed; any other exit of its own failed", () => {
    expect(ran({ status: 0 })).toBe("passed")
    expect(ran({ status: 1, stdout: "1 test failed" })).toBe("failed")
    expect(ran({ status: 2, stderr: "bwrap: not what failed here", stdout: "ran the tests" })).toBe("failed")
  })
  test("not started, killed, not executable, or stopped by the sandbox wrapper: it did not run", () => {
    expect(ran({ status: null, error: "Error: spawn bun ENOENT" })).toBe("not_run")
    expect(ran({ status: null, stderr: "\nkilled after 600000 ms" })).toBe("not_run")
    expect(ran({ status: 127, stderr: "sh: 1: pytest: not found" })).toBe("not_run")
    expect(ran({ status: 126, stderr: "sh: 1: ./check.sh: Permission denied" })).toBe("not_run")
    expect(ran({ status: 1, stderr: "bwrap: execvp bun: No such file or directory\n" })).toBe("not_run")
    expect(ran({ status: 71, stderr: "sandbox-exec: sandbox_apply: Operation not permitted\n" })).toBe("not_run")
  })
})

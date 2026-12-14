/**
 * @holdco/engine-claude — runs Holdco sessions on Claude Code through the Claude Agent SDK.
 * Live runs need ANTHROPIC_API_KEY (or the engine's configured auth_env) and are exercised by the
 * M3 smoke test; the option mapping and result mapping are unit-tested here.
 */
import type { Options, SDKAssistantMessageError, SDKMessage, SDKResultMessage } from "@anthropic-ai/claude-agent-sdk"
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import type { Engine, EngineCapabilities, EngineQuota, EngineQuotaWindow, Outcome, ProbeContext, ProbeResult, SessionEvent, SessionSpec, TranslateRequest, TranslateResult, AskRequest, AskResult } from "@holdco/kernel/engine"
import { packageVersion } from "@holdco/kernel/engine"
import { resolveClaudeBinary, SDK_PACKAGE, sdkEntry, useCompany } from "./binary.ts"
import { toClaudeOptions } from "./options.ts"
import { aborted, fromResult } from "./outcome.ts"

/**
 * The SDK's `query` from the client in use (the company's install when there is one). The adapter
 * is typechecked against the version it ships with.
 */
const loadQuery = async (): Promise<typeof import("@anthropic-ai/claude-agent-sdk").query> => ((await import(sdkEntry().path)) as typeof import("@anthropic-ai/claude-agent-sdk")).query

export const capabilities: EngineCapabilities = {
  abort: true,
  structuredOutput: true,
  systemInstructions: true,
  reportsCost: true,
  midSessionBudgetCap: true,
  midSessionInput: true,
  preToolHook: "in-process",
  subagentIdentityInHooks: true,
  osSandboxWrites: true,
  osSandboxDenyRead: "native",
  projectConfigIsolation: "native",
  companyTools: "in-process-or-mcp",
}

const run = async (spec: SessionSpec, onEvent: (e: SessionEvent) => void, signal: AbortSignal): Promise<Outcome> => {
  const controller = new AbortController()
  if (signal.aborted) controller.abort()
  else signal.addEventListener("abort", () => controller.abort(), { once: true })

  let sessionId: string | undefined
  let result: SDKResultMessage | undefined
  // D98: why the API refused, as the SDK names it — the last top-level assistant message decides (a later good reply clears it)
  let apiError: SDKAssistantMessageError | undefined
  let resetsAt: number | undefined
  try {
    const pending = new Map<string, { name: string; input: unknown }>() // tool_use id → call, until its result arrives
    for await (const msg of (await loadQuery())({ prompt: spec.prompt, options: toClaudeOptions(spec, controller, onEvent) })) {
      onEvent({ kind: "activity" })
      if (sessionId === undefined && "session_id" in msg && typeof msg.session_id === "string") {
        sessionId = msg.session_id
        onEvent({ kind: "started", engineSessionId: sessionId })
      }
      if (msg.type === "assistant" || msg.type === "user") for (const e of translate(msg, pending)) onEvent(e)
      if (msg.type === "assistant" && msg.parent_tool_use_id === null) apiError = msg.error
      if (msg.type === "result") result = msg
      if (msg.type === "rate_limit_event") {
        const q = quotaEvent(msg.rate_limit_info)
        if (q) onEvent(q)
        if (q?.kind === "quota" && q.status === "rejected" && q.resetsAt !== null) resetsAt = q.resetsAt
      }
    }
  } catch (e) {
    if (signal.aborted) return aborted(sessionId)
    onEvent({ kind: "error", message: String(e) })
    return { status: "error", finalText: "", costUsd: 0, costSource: "engine", turns: 0, error: String(e), ...(sessionId ? { engineSessionId: sessionId } : {}) }
  }
  if (result === undefined) return signal.aborted ? aborted(sessionId) : { status: "error", finalText: "", costUsd: 0, costSource: "engine", turns: 0, error: "no result message" }
  return fromResult(result, sessionId, { apiError, resetsAt })
}

/** D72: a rate_limit_event → one quota window; the CLI reports utilization as a fraction, the endpoint as percent. */
const WINDOWS: Record<string, { id: string; label: string; lengthMs: number }> = {
  five_hour: { id: "5h", label: "5-hour", lengthMs: 5 * 3_600_000 },
  seven_day: { id: "7d", label: "7-day", lengthMs: 7 * 24 * 3_600_000 },
  seven_day_opus: { id: "7d_opus", label: "7-day Opus", lengthMs: 7 * 24 * 3_600_000 },
  seven_day_sonnet: { id: "7d_sonnet", label: "7-day Sonnet", lengthMs: 7 * 24 * 3_600_000 },
}
const quotaEvent = (info: { status: "allowed" | "allowed_warning" | "rejected"; rateLimitType?: string; utilization?: number; resetsAt?: number }): SessionEvent | undefined => {
  const w = info.rateLimitType ? WINDOWS[info.rateLimitType] : undefined
  if (!w || typeof info.utilization !== "number") return undefined
  const usedPct = info.utilization <= 1 ? info.utilization * 100 : info.utilization
  return { kind: "quota", window: w.id, label: w.label, usedPct: Math.max(0, Math.min(100, usedPct)), resetsAt: typeof info.resetsAt === "number" ? (info.resetsAt < 1e12 ? info.resetsAt * 1000 : info.resetsAt) : null, status: info.status }
}

/**
 * D72: the plan's usage windows from claude.ai's OAuth usage endpoint (what `/usage` shows), with the
 * Operator's login: CLAUDE_CODE_OAUTH_TOKEN, else the macOS keychain item Claude Code keeps, else
 * ~/.claude/.credentials.json. Undefined without a subscription login; throws when the endpoint fails.
 */
export const quota = async (env: Record<string, string | undefined>): Promise<EngineQuota | undefined> => {
  const token = oauthToken(env)
  if (!token) return undefined
  const r = await fetch("https://api.anthropic.com/api/oauth/usage", { headers: { authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20" }, signal: AbortSignal.timeout(10_000) })
  if (!r.ok) throw new Error(`usage endpoint: HTTP ${r.status}`)
  const body = (await r.json()) as Record<string, { utilization?: number | null; resets_at?: string | null } | null | undefined>
  const windows: Array<EngineQuotaWindow> = []
  for (const [k, w] of Object.entries(WINDOWS)) {
    const u = body[k]
    if (u && typeof u.utilization === "number") windows.push({ id: w.id, label: w.label, usedPct: Math.max(0, Math.min(100, u.utilization)), resetsAt: u.resets_at ? Date.parse(u.resets_at) || null : null, lengthMs: w.lengthMs })
  }
  return { plan: null, windows }
}

/** D75: one haiku-class call that returns the texts translated, as structured output; no tools, nothing written. */
export const translateTexts = async (req: TranslateRequest): Promise<TranslateResult> => {
  const controller = new AbortController()
  const schema = { type: "object", properties: { texts: { type: "array", items: { type: "string" } } }, required: ["texts"], additionalProperties: false }
  const options: Options = {
    cwd: req.cwd,
    model: req.model,
    systemPrompt: `You translate an AI company's internal operations text for its human owner. Translate each string into ${req.to}. Keep ticket ids (ENG-1), file paths, commands, code, URLs, product and model names, and numbers exactly as they are. Keep the register plain and terse; keep list structure and line breaks. Return the translations in the same order, one per input, nothing else.`,
    allowedTools: [],
    disallowedTools: ["Bash", "Edit", "Write", "Read", "WebFetch", "WebSearch", "Task", "Agent"],
    maxTurns: 1,
    maxBudgetUsd: req.maxBudgetUsd,
    abortController: controller,
    outputFormat: { type: "json_schema", schema },
    env: { ...req.env } as Record<string, string>,
  }
  const timer = setTimeout(() => controller.abort(), req.timeoutMs)
  try {
    let result: SDKResultMessage | undefined
    for await (const msg of (await loadQuery())({ prompt: JSON.stringify(req.texts), options })) if (msg.type === "result") result = msg
    const costUsd = result?.total_cost_usd ?? 0
    if (!result || result.subtype !== "success") return { texts: [], costUsd, error: `translate: ${result?.subtype ?? "no result"}` }
    const out = (result.structured_output as { texts?: unknown } | undefined)?.texts
    return { texts: Array.isArray(out) ? out : [], costUsd }
  } finally {
    clearTimeout(timer)
  }
}

/** D82: one call, no tools, structured answer — the Operator's question answered from the context the kernel assembled. */
export const ask = async (req: AskRequest): Promise<AskResult> => {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), req.timeoutMs)
  const options: Options = {
    cwd: req.cwd,
    model: req.model,
    systemPrompt: req.system,
    allowedTools: [],
    disallowedTools: ["Bash", "Edit", "Write", "Read", "Glob", "Grep", "WebFetch", "WebSearch", "Task", "Agent", "NotebookEdit"],
    settingSources: [],
    maxTurns: 4, // the structured answer is itself a tool call; one retry if the first does not validate
    maxBudgetUsd: req.maxBudgetUsd,
    outputFormat: { type: "json_schema", schema: req.schema },
    abortController: controller,
    env: { ...req.env } as Record<string, string>,
  }
  try {
    let result: SDKResultMessage | undefined
    for await (const msg of (await loadQuery())({ prompt: req.prompt, options })) if (msg.type === "result") result = msg
    const costUsd = result?.total_cost_usd ?? 0
    if (!result || result.subtype !== "success") return { output: null, costUsd, error: `ask: ${result?.subtype ?? "no result"}` }
    return { output: result.structured_output, costUsd }
  } catch (e) {
    throw controller.signal.aborted ? new Error(`ask: no answer within ${Math.round(req.timeoutMs / 1000)}s`) : e
  } finally {
    clearTimeout(timer)
  }
}

const oauthToken = (env: Record<string, string | undefined>): string | undefined => {
  if (env["CLAUDE_CODE_OAUTH_TOKEN"]) return env["CLAUDE_CODE_OAUTH_TOKEN"]
  const parse = (text: string) => { try { return (JSON.parse(text) as { claudeAiOauth?: { accessToken?: string } }).claudeAiOauth?.accessToken } catch { return undefined } }
  if (process.platform === "darwin") {
    const r = spawnSync("security", ["find-generic-password", "-s", "Claude Code-credentials", "-w"], { encoding: "utf8", timeout: 5000 })
    if (r.status === 0 && r.stdout.trim()) { const t = parse(r.stdout.trim()); if (t) return t }
  }
  const file = `${env["HOME"] ?? process.env["HOME"] ?? ""}/.claude/.credentials.json`
  return existsSync(file) ? parse(readFileSync(file, "utf8")) : undefined
}

const clip = (v: unknown, n = 400): string => { const t = typeof v === "string" ? v : JSON.stringify(v) ?? ""; return t.length > n ? `${t.slice(0, n)}…` : t }
const FILE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"])

/**
 * SDK messages → SessionEvents for the live feed and the tripwires: a `tool_use` block is remembered
 * until its `tool_result` says whether it worked; Bash becomes `command`, file tools `file_change`,
 * everything else `tool` (MCP tools keep their `mcp__server__name` id). Text blocks become `message`.
 */
const translate = (msg: SDKMessage, pending: Map<string, { name: string; input: unknown }>): Array<SessionEvent> => {
  const out: Array<SessionEvent> = []
  const content = msg.type === "assistant" || msg.type === "user" ? msg.message.content : undefined
  if (!Array.isArray(content)) return out
  for (const block of content as unknown as Array<Record<string, unknown>>) {
    if (msg.type === "assistant" && block["type"] === "text" && typeof block["text"] === "string" && block["text"].trim()) out.push({ kind: "message", text: clip(block["text"], 1200) })
    if (msg.type === "assistant" && block["type"] === "tool_use" && typeof block["id"] === "string" && typeof block["name"] === "string") {
      pending.set(block["id"], { name: block["name"], input: block["input"] })
      const input = (block["input"] ?? {}) as Record<string, unknown>
      if (FILE_TOOLS.has(block["name"]) && typeof input["file_path"] === "string") out.push({ kind: "file_change", paths: [input["file_path"]] })
    }
    if (msg.type === "user" && block["type"] === "tool_result" && typeof block["tool_use_id"] === "string") {
      const call = pending.get(block["tool_use_id"])
      pending.delete(block["tool_use_id"])
      if (!call) continue
      const ok = block["is_error"] !== true
      const input = (call.input ?? {}) as Record<string, unknown>
      if (call.name === "Bash") out.push({ kind: "command", command: clip(input["command"] ?? "", 300), exitCode: ok ? 0 : 1 })
      else out.push({ kind: "tool", name: call.name, ok, detail: clip(typeof input["file_path"] === "string" ? input["file_path"] : typeof input["pattern"] === "string" ? input["pattern"] : typeof input["query"] === "string" ? input["query"] : input, 160) })
    }
  }
  return out
}

/** `claude auth status` with the environment a session would get: subscription login (OAuth) or key. */
export const loginStatus = async (env: Record<string, string | undefined>): Promise<ProbeResult> => {
  let bin: string
  try {
    bin = resolveClaudeBinary()
  } catch (e) {
    return { name: "Claude Code login", ok: false, detail: String(e) }
  }
  const r = spawnSync(bin, ["auth", "status"], { encoding: "utf8", env: env as NodeJS.ProcessEnv, timeout: 20_000 })
  try {
    const s = JSON.parse(r.stdout) as { loggedIn?: boolean; authMethod?: string }
    return { name: `Claude Code login (${s.authMethod ?? "unknown"})`, ok: s.loggedIn === true, detail: s.loggedIn ? undefined : "run `claude login` as the Operator, or set CLAUDE_CODE_OAUTH_TOKEN" }
  } catch {
    return { name: "Claude Code login", ok: false, detail: (r.stderr || r.stdout).trim().slice(0, 200) || "claude auth status gave no answer" }
  }
}

/**
 * Host checks without a model call: the OS sandbox dependencies Claude Code needs, and whether an
 * admin-managed settings tier exists on this machine. With such a tier present, the kernel's
 * `managedSettings` deny rules are dropped unless that tier sets `parentSettingsBehavior: "merge"`
 * (Agent SDK 0.3.310 docs, R1); the in-process guard and the sandbox still cover the same paths.
 */
export const probe = async (_ctx: ProbeContext): Promise<ReadonlyArray<ProbeResult>> => {
  const out: Array<ProbeResult> = []
  if (process.platform === "linux") {
    for (const tool of ["bwrap", "socat"]) {
      const found = spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).status === 0
      out.push({ name: `Claude Code sandbox dependency: ${tool}`, ok: found, detail: found ? undefined : `install ${tool} (bubblewrap/socat); sessions refuse to start without the sandbox` })
    }
  }
  const adminFiles = process.platform === "darwin" ? ["/Library/Application Support/ClaudeCode/managed-settings.json"] : ["/etc/claude-code/managed-settings.json"]
  const admin = adminFiles.find((f) => existsSync(f))
  if (admin === undefined) {
    out.push({ name: "Claude Code: no admin-managed settings tier (kernel deny rules apply)", ok: true })
  } else {
    let merge = false
    try {
      merge = (JSON.parse(readFileSync(admin, "utf8")) as { parentSettingsBehavior?: string }).parentSettingsBehavior === "merge"
    } catch {}
    out.push({ name: `Claude Code: admin-managed settings at ${admin} let the kernel's deny rules through`, ok: merge, detail: merge ? undefined : 'set parentSettingsBehavior: "merge" there, or rely on the sandbox and in-process guard alone (they cover the same paths)' })
  }
  return out
}

export const engine: Engine = {
  id: "claude", capabilities, run, loginStatus, probe, quota, translate: translateTexts, ask,
  useCompany,
  client: () => { const e = sdkEntry(); return { package: SDK_PACKAGE, version: packageVersion(e.path, SDK_PACKAGE), from: e.from } },
}
export { resolveClaudeBinary } from "./binary.ts"
export { CLAUDE_TOOLS, toClaudeOptions, toolLists } from "./options.ts"
export { fromResult } from "./outcome.ts"

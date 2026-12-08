/**
 * A stand-in for the model providers. The engine clients are the real ones (the Claude Code CLI, the Codex CLI); only
 * the far end of their HTTPS connection is replaced by this local server. It speaks the Anthropic Messages API and the
 * OpenAI Responses API as those clients use them, asks a scripted `Brain` what a model would do next, and can answer
 * the way a provider does when it is failing: 429, 529, 503, 401, a billing refusal, a stream that ends half-way.
 *
 * The brain sees one neutral shape for both clients: the session's prompt and what its earlier steps returned. This
 * file turns the brain's answer into what each client expects on the wire (measured on Claude Code 2.1.337 and Codex
 * 0.174.0): company tools are deferred on both and are loaded first; a Claude session returns its report through the
 * `StructuredOutput` tool, a Codex session as its last message.
 */
export type EngineName = "claude" | "codex"

/** What the scripted model does next. */
export type Move =
  | { readonly kind: "sh"; readonly command: string }
  | { readonly kind: "tool"; readonly name: string; readonly args: Record<string, unknown> }
  | { readonly kind: "final"; readonly report?: unknown; readonly text?: string }

/** One earlier step of the session and what came back. */
export interface Step {
  readonly kind: "sh" | "tool"
  readonly name: string
  readonly text: string
  readonly failed: boolean
}

export interface Turn {
  readonly engine: EngineName
  readonly model: string
  /** Every user text of the conversation, joined: the kernel's prompt is in it. */
  readonly prompt: string
  readonly steps: ReadonlyArray<Step>
}

export type Brain = (turn: Turn) => Move

/**
 * `cut`: the stream ends cleanly after its first events (a proxy that gave up). `reset`: the connection is dropped
 * in the middle of the body. The others are the provider's own refusals.
 */
export type FaultKind = "rate_limit" | "overloaded" | "outage" | "auth" | "billing" | "cut" | "reset"
export const FAULT_KINDS: ReadonlyArray<FaultKind> = ["rate_limit", "overloaded", "outage", "auth", "billing", "cut", "reset"]
type Refusal = Exclude<FaultKind, "cut" | "reset">
const refusal = (f: FaultKind | undefined): f is Refusal => f !== undefined && f !== "cut" && f !== "reset"

export interface Asked {
  readonly engine: EngineName
  /** 1-based count of model requests this engine's clients have made. */
  readonly n: number
  readonly turn: Turn
}

export interface Served extends Asked {
  readonly at: number
  readonly fault?: FaultKind
  readonly move?: Move
}

export interface ProviderOptions {
  readonly brain: Brain
  /** Asked once per model request; a kind makes this request fail that way. */
  readonly fault?: (asked: Asked) => FaultKind | undefined
  readonly onServed?: (s: Served) => void
}

export interface Provider {
  readonly port: number
  readonly url: string
  readonly served: ReadonlyArray<Served>
  readonly stop: () => Promise<void>
}

// ── Anthropic Messages (Claude Code) ────────────────────────────────────────

const COMPANY = "mcp__company__"
type Block = Record<string, unknown>
const blocksOf = (content: unknown): Array<Block> => (typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? (content as Array<Block>) : [])
const textOf = (content: unknown): string => blocksOf(content).map((b) => (typeof b["text"] === "string" ? b["text"] : "")).join("\n")

interface ClaudeView {
  readonly turn: Turn
  readonly offered: ReadonlySet<string>
  /** Names already asked for through ToolSearch. */
  readonly searched: ReadonlySet<string>
  readonly reported: boolean
}

export const readClaude = (body: Record<string, unknown>): ClaudeView => {
  const calls = new Map<string, { name: string; input: Record<string, unknown> }>()
  const prompt: Array<string> = []
  const steps: Array<Step> = []
  const searched = new Set<string>()
  let reported = false
  for (const m of (body["messages"] ?? []) as Array<{ role: string; content: unknown }>) {
    for (const b of blocksOf(m.content)) {
      if (m.role === "assistant" && b["type"] === "tool_use") {
        const name = String(b["name"])
        const input = (b["input"] ?? {}) as Record<string, unknown>
        calls.set(String(b["id"]), { name, input })
        if (name === "ToolSearch") for (const n of String(input["query"] ?? "").replace(/^select:/, "").split(",")) searched.add(n.trim())
        if (name === "StructuredOutput") reported = true
      } else if (m.role === "user" && b["type"] === "tool_result") {
        const call = calls.get(String(b["tool_use_id"]))
        if (call === undefined || call.name === "ToolSearch" || call.name === "StructuredOutput") continue
        const text = textOf(b["content"])
        const failed = b["is_error"] === true
        if (call.name.startsWith(COMPANY)) steps.push({ kind: "tool", name: call.name.slice(COMPANY.length), text, failed })
        else steps.push({ kind: "sh", name: call.name, text, failed })
      } else if (m.role === "user" && b["type"] === "text") prompt.push(String(b["text"]))
    }
  }
  const offered = new Set(((body["tools"] ?? []) as Array<{ name?: string }>).map((t) => String(t.name)))
  return { turn: { engine: "claude", model: String(body["model"] ?? ""), prompt: prompt.join("\n"), steps }, offered, searched, reported }
}

type ClaudeReply = { readonly text: string } | { readonly tool: string; readonly input: Record<string, unknown> }

export const claudeReply = (view: ClaudeView, move: Move): ClaudeReply => {
  if (move.kind === "sh") return view.offered.has("Bash") ? { tool: "Bash", input: { command: move.command, description: "scripted step" } } : { text: `no shell in this session: ${move.command}` }
  if (move.kind === "tool") {
    const name = `${COMPANY}${move.name}`
    // a deferred tool is loaded before it is called, the way the client tells a model to
    if (!view.offered.has(name) && !view.searched.has(name) && view.offered.has("ToolSearch")) return { tool: "ToolSearch", input: { query: `select:${name}` } }
    return { tool: name, input: move.args }
  }
  if (move.report !== undefined && view.offered.has("StructuredOutput") && !view.reported) return { tool: "StructuredOutput", input: move.report as Record<string, unknown> }
  return { text: move.text ?? (move.report !== undefined ? JSON.stringify(move.report) : "done") }
}

const claudeEvents = (id: string, model: string, reply: ClaudeReply): Array<Record<string, unknown>> => {
  const start = { type: "message_start", message: { id, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 120, output_tokens: 1 } } }
  const end = (reason: string) => [{ type: "content_block_stop", index: 0 }, { type: "message_delta", delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: 40 } }, { type: "message_stop" }]
  if ("text" in reply) return [start, { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: reply.text } }, ...end("end_turn")]
  return [
    start,
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `toolu_${id}`, name: reply.tool, input: {} } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(reply.input) } },
    ...end("tool_use"),
  ]
}

const sse = (events: ReadonlyArray<Record<string, unknown>>) => events.map((e) => `event: ${String(e["type"])}\ndata: ${JSON.stringify(e)}\n\n`).join("")
const SSE = { "content-type": "text/event-stream", "cache-control": "no-cache" }
const stream = (text: string) => new Response(text, { headers: SSE })
/** The first part of a stream, then the connection is dropped without ending the body. */
const dropped = (text: string) => {
  let sent = false
  return new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sent) { sent = true; controller.enqueue(new TextEncoder().encode(text)); return }
      controller.error(undefined) // no reason given: Bun drops the socket and prints nothing; the client sees ECONNRESET
    },
  }), { headers: SSE })
}
const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } })

/** What Anthropic's API answers for each kind (status and error type as documented; the client decides what to do with it). */
export const claudeFault = (kind: Refusal): Response => {
  const err = (status: number, type: string, message: string, headers: Record<string, string> = {}) => json(status, { type: "error", error: { type, message }, request_id: "req_sim" }, headers)
  switch (kind) {
    case "rate_limit": return err(429, "rate_limit_error", "This request would exceed your organization's rate limit of 50 requests per minute.", { "retry-after": "1" })
    case "overloaded": return err(529, "overloaded_error", "Overloaded")
    case "outage": return err(503, "api_error", "Service temporarily unavailable")
    case "auth": return err(401, "authentication_error", "invalid x-api-key")
    case "billing": return err(400, "invalid_request_error", "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.")
  }
}

// ── OpenAI Responses (Codex) ────────────────────────────────────────────────

const MARK = "@@sim@@"
const head = (kind: "sh" | "tool", name: string) => `// sim ${kind} ${name}\n`
const say = (expr: string) => `text(${JSON.stringify(MARK)} + JSON.stringify(${expr}) + ${JSON.stringify(MARK)})`

/** The JavaScript a Codex session runs for one step (its only model-facing tool is `exec`; tools are methods of `tools`). */
export const codexScript = (move: Exclude<Move, { kind: "final" }>): string =>
  move.kind === "sh"
    ? `${head("sh", "exec_command")}try {\n  const r = await tools.exec_command({ cmd: ${JSON.stringify(move.command)} })\n  ${say("{ ok: (r.exit_code ?? 0) === 0, text: String(r.output ?? '') }")}\n} catch (e) {\n  ${say("{ ok: false, text: String(e) }")}\n}`
    : `${head("tool", move.name)}try {\n  const r = await tools.${COMPANY}${move.name}(${JSON.stringify(move.args)})\n  ${say("{ ok: !r.isError, text: (r.content ?? []).map((c) => c.text ?? '').join('\\n') }")}\n} catch (e) {\n  ${say("{ ok: false, text: String(e) }")}\n}`

export const readCodex = (body: Record<string, unknown>): Turn => {
  const calls = new Map<string, { kind: "sh" | "tool"; name: string }>()
  const prompt: Array<string> = []
  const steps: Array<Step> = []
  for (const item of (body["input"] ?? []) as Array<Record<string, unknown>>) {
    if (item["type"] === "message" && item["role"] === "user") prompt.push(textOf(item["content"]))
    else if (item["type"] === "custom_tool_call") {
      const m = /^\/\/ sim (sh|tool) (\S+)/.exec(String(item["input"] ?? ""))
      if (m) calls.set(String(item["call_id"]), { kind: m[1] as "sh" | "tool", name: m[2] as string })
    } else if (item["type"] === "custom_tool_call_output") {
      const call = calls.get(String(item["call_id"]))
      if (call === undefined) continue
      const raw = typeof item["output"] === "string" ? item["output"] : JSON.stringify(item["output"])
      const at = raw.indexOf(MARK)
      const to = raw.lastIndexOf(MARK)
      let parsed: { ok?: boolean; text?: string } | undefined
      if (at >= 0 && to > at) {
        const inner = raw.slice(at + MARK.length, to)
        // the output may itself be a JSON string (escaped once) or plain text
        for (const candidate of [inner, (() => { try { return JSON.parse(`"${inner}"`) as string } catch { return "" } })()]) {
          try { parsed = JSON.parse(candidate) as { ok?: boolean; text?: string }; break } catch { /* next */ }
        }
      }
      steps.push({ kind: call.kind, name: call.name, text: parsed?.text ?? raw, failed: parsed?.ok !== true })
    }
  }
  return { engine: "codex", model: String(body["model"] ?? ""), prompt: prompt.join("\n"), steps }
}

const codexEvents = (id: string, move: Move): Array<Record<string, unknown>> => {
  const item = move.kind === "final"
    ? { type: "message", role: "assistant", id: `msg_${id}`, content: [{ type: "output_text", text: move.report !== undefined ? JSON.stringify(move.report) : (move.text ?? "done") }] }
    : { type: "custom_tool_call", id: `ctc_${id}`, call_id: `call_${id}`, namespace: "functions", name: "exec", input: codexScript(move) }
  return [
    { type: "response.created", response: { id: `resp_${id}` } },
    { type: "response.output_item.done", item },
    { type: "response.completed", response: { id: `resp_${id}`, usage: { input_tokens: 120, input_tokens_details: null, output_tokens: 40, output_tokens_details: null, total_tokens: 160 } } },
  ]
}

/** What OpenAI's API answers for each kind (the shapes the 0.174.0 client was measured against, docs/engines/codex.md). */
export const codexFault = (kind: Refusal): Response => {
  switch (kind) {
    case "rate_limit": return json(429, { error: { message: "Rate limit reached for requests", type: "rate_limit_exceeded", code: "rate_limit_exceeded" } })
    case "overloaded": return json(429, { error: { type: "usage_limit_reached", message: "The usage limit has been reached", plan_type: "pro", resets_in_seconds: 7200 } })
    case "outage": return json(503, { error: { message: "The server is overloaded or not ready yet.", type: "server_error" } })
    case "auth": return json(401, { error: { message: "Incorrect API key provided", type: "invalid_request_error", code: "invalid_api_key" } })
    case "billing": return json(429, { error: { message: "You exceeded your current quota, please check your plan and billing details.", type: "insufficient_quota", code: "insufficient_quota" } })
  }
}

// ── the server ──────────────────────────────────────────────────────────────

export const startProvider = (opts: ProviderOptions): Provider => {
  const served: Array<Served> = []
  const count: Record<EngineName, number> = { claude: 0, codex: 0 }
  const record = (s: Served) => { served.push(s); opts.onServed?.(s) }
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 120,
    async fetch(req) {
      const path = new URL(req.url).pathname
      if (req.method !== "POST") {
        // Codex first tries a WebSocket to /responses; a plain refusal sends it to HTTP, which is what this server speaks
        return path.endsWith("/responses") ? new Response("websockets are not served here", { status: 426 }) : json(200, {})
      }
      let body: Record<string, unknown>
      try { body = (await req.json()) as Record<string, unknown> } catch { return json(400, { error: { message: "not JSON" } }) }
      if (path.endsWith("/messages/count_tokens")) return json(200, { input_tokens: 1000 })
      if (path.endsWith("/messages")) {
        const view = readClaude(body)
        const n = ++count.claude
        const asked: Asked = { engine: "claude", n, turn: view.turn }
        const fault = opts.fault?.(asked)
        const id = `sim_c${n}`
        if (refusal(fault)) { record({ ...asked, at: Date.now(), fault }); return claudeFault(fault) }
        const move = opts.brain(view.turn)
        record({ ...asked, at: Date.now(), move, ...(fault ? { fault } : {}) })
        const reply = claudeReply(view, move)
        const events = claudeEvents(id, view.turn.model, reply)
        if (body["stream"] !== true) {
          // the client falls back to a request without streaming when a stream fails; a failing provider fails that one too
          const content = "text" in reply ? [{ type: "text", text: reply.text }] : [{ type: "tool_use", id: `toolu_${id}`, name: reply.tool, input: reply.input }]
          const whole = JSON.stringify({ id, type: "message", role: "assistant", model: view.turn.model, content, stop_reason: "text" in reply ? "end_turn" : "tool_use", stop_sequence: null, usage: { input_tokens: 120, output_tokens: 40 } })
          const half = whole.slice(0, Math.floor(whole.length / 2))
          if (fault === "cut") return new Response(half, { headers: { "content-type": "application/json" } })
          if (fault === "reset") return dropped(half)
          return new Response(whole, { headers: { "content-type": "application/json" } })
        }
        if (fault === "cut") return stream(sse(events.slice(0, 2)))
        if (fault === "reset") return dropped(sse(events.slice(0, 2)))
        return stream(sse(events))
      }
      if (path.endsWith("/responses")) {
        const turn = readCodex(body)
        const n = ++count.codex
        const asked: Asked = { engine: "codex", n, turn }
        const fault = opts.fault?.(asked)
        if (refusal(fault)) { record({ ...asked, at: Date.now(), fault }); return codexFault(fault) }
        const move = opts.brain(turn)
        record({ ...asked, at: Date.now(), move, ...(fault ? { fault } : {}) })
        const events = codexEvents(`sim_x${n}`, move)
        if (fault === "reset") return dropped(sse(events.slice(0, 1)))
        return stream(sse(fault === "cut" ? events.slice(0, 1) : events))
      }
      return json(404, { error: { message: `the stand-in provider does not serve ${path}` } })
    },
  })
  const port = server.port ?? 0
  return { port, url: `http://127.0.0.1:${port}`, served, stop: async () => { await server.stop(true) } }
}

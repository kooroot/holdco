/** Antigravity CLI (`agy --output-format stream-json`) events → SessionEvents and one Outcome. */
import type { Outcome, SessionEvent, TokenUsage } from "@holdco/kernel/engine"
import { classifyFault } from "@holdco/kernel/engine"
import { AGY_WRITE_TOOLS } from "./options.ts"

export interface Price {
  readonly input_per_mtok: number
  readonly cached_input_per_mtok: number
  readonly output_per_mtok: number
}

export interface AgyUsage {
  readonly input_tokens?: number
  readonly output_tokens?: number
  readonly thinking_tokens?: number
  readonly cache_read_tokens?: number
  readonly total_tokens?: number
}

export interface AgyStreamEvent {
  readonly event?: string
  readonly conversation_id?: string
  readonly init?: {
    readonly model?: string
    readonly cwd?: string
    readonly tools?: ReadonlyArray<string>
    readonly permission_mode?: string
  }
  readonly step_update?: {
    readonly conversation_id?: string
    readonly step_index?: number
    readonly state?: string
    readonly step_type?: string
    readonly tool_name?: string
    readonly text_delta?: string
    readonly usage?: AgyUsage
    readonly tool_info?: {
      readonly name?: string
      readonly parameters?: Record<string, unknown>
      readonly output?: string
      readonly error?: { readonly type?: string; readonly message?: string }
    }
  }
  readonly result?: {
    readonly conversation_id?: string
    readonly status?: string
    readonly response?: string
    readonly error?: string
    readonly duration_seconds?: number
    readonly num_turns?: number
    readonly structured_output?: unknown
    readonly usage?: AgyUsage
  }
}

const WRITE_SET = new Set<string>(AGY_WRITE_TOOLS)

const clip = (v: unknown, n = 400): string => {
  const t = typeof v === "string" ? v : JSON.stringify(v) ?? ""
  return t.length > n ? `${t.slice(0, n)}…` : t
}

export const costUsd = (usage: AgyUsage, price: Price): number => {
  const input = usage.input_tokens ?? 0
  const cached = Math.min(usage.cache_read_tokens ?? 0, input)
  const uncached = input - cached
  const output = (usage.output_tokens ?? 0) + (usage.thinking_tokens ?? 0)
  return (uncached * price.input_per_mtok + cached * price.cached_input_per_mtok + output * price.output_per_mtok) / 1_000_000
}

export const extractJson = (text: string): unknown => {
  const candidates = [text.trim()]
  const fence = /```(?:json)?\s*([\s\S]*?)```/g
  for (let m = fence.exec(text); m; m = fence.exec(text)) candidates.push((m[1] as string).trim())
  const first = text.indexOf("{")
  const last = text.lastIndexOf("}")
  if (first >= 0 && last > first) candidates.push(text.slice(first, last + 1))
  for (const c of candidates) {
    try {
      const v = JSON.parse(c) as unknown
      if (v !== null && typeof v === "object") return v
    } catch {}
  }
  return undefined
}

export class AgyRunState {
  conversationId: string | undefined
  actions = 0
  private turns = 0
  private finalText = ""
  private structuredOutput: unknown = undefined
  private status: string | undefined
  private error: string | undefined
  private usage: AgyUsage | undefined
  private readonly textByStep = new Map<number, string>()

  apply(ev: AgyStreamEvent): Array<SessionEvent> {
    const out: Array<SessionEvent> = [{ kind: "activity" }]
    if (ev.event === "init") {
      const id = ev.conversation_id
      if (id) {
        this.conversationId = id
        out.push({ kind: "started", engineSessionId: id })
      }
      return out
    }

    if (ev.event === "step_update" && ev.step_update) {
      const s = ev.step_update
      if (this.conversationId === undefined && s.conversation_id) {
        this.conversationId = s.conversation_id
        out.push({ kind: "started", engineSessionId: s.conversation_id })
      }
      if (s.step_type === "agent_response") {
        const idx = s.step_index ?? 0
        if (typeof s.text_delta === "string") {
          this.textByStep.set(idx, (this.textByStep.get(idx) ?? "") + s.text_delta)
        }
        if (s.state === "DONE") {
          const full = (this.textByStep.get(idx) ?? "").trim()
          if (full) {
            this.finalText = full
            out.push({ kind: "message", text: clip(full, 1200) })
          }
        }
      } else if (s.step_type === "tool" && (s.state === "DONE" || s.state === "ERROR")) {
        this.actions++
        const info = s.tool_info
        const name = info?.name ?? s.tool_name ?? "tool"
        const params = info?.parameters ?? {}
        const errMsg = info?.error?.message
        const ok = s.state !== "ERROR" && errMsg === undefined
        if (errMsg && /denied by pre-tool hook/i.test(errMsg)) {
          out.push({ kind: "blocked", reason: errMsg.replace(/^.*denied by pre-tool hook:\s*/i, "").trim() })
        }
        if (name === "run_command") {
          out.push({ kind: "command", command: clip(params["CommandLine"] ?? params["command"] ?? "", 300), exitCode: ok ? 0 : 1 })
        } else if (WRITE_SET.has(name)) {
          const path = params["Path"] ?? params["TargetFile"] ?? params["file_path"] ?? params["path"]
          if (typeof path === "string" && path) out.push({ kind: "file_change", paths: [path] })
          out.push({ kind: "tool", name, ok, detail: clip(path ?? params, 160) })
        } else if (name === "call_mcp_tool") {
          const server = String(params["ServerName"] ?? "")
          const tool = String(params["ToolName"] ?? "")
          out.push({ kind: "tool", name: server ? `${server}.${tool}` : tool || name, ok, detail: clip(params["Arguments"] ?? "", 160) })
        } else {
          const target = params["Path"] ?? params["AbsolutePath"] ?? params["DirectoryPath"] ?? params["Query"] ?? params["query"] ?? params
          out.push({ kind: "tool", name, ok, detail: clip(target, 160) })
        }
      }
      return out
    }

    if (ev.event === "result" && ev.result) {
      const r = ev.result
      if (this.conversationId === undefined && r.conversation_id) {
        this.conversationId = r.conversation_id
        out.push({ kind: "started", engineSessionId: r.conversation_id })
      }
      this.status = r.status
      this.turns = r.num_turns ?? Math.max(this.turns, 1)
      if (typeof r.response === "string" && r.response.length > 0) this.finalText = r.response
      if (r.structured_output !== undefined) this.structuredOutput = r.structured_output
      if (r.usage) this.usage = r.usage
      if (r.error) {
        this.error = r.error
        out.push({ kind: "error", message: r.error })
      }
    }
    return out
  }

  outcome(price: Price | undefined, aborted: boolean, wantsReport: boolean): Outcome {
    const usage: TokenUsage | undefined = this.usage
      ? {
          inputTokens: this.usage.input_tokens ?? 0,
          cachedInputTokens: this.usage.cache_read_tokens ?? 0,
          outputTokens: (this.usage.output_tokens ?? 0) + (this.usage.thinking_tokens ?? 0),
        }
      : undefined
    const cost = this.usage && price ? costUsd(this.usage, price) : 0
    const base = {
      finalText: this.finalText,
      costUsd: cost,
      costSource: "price_table" as const,
      turns: this.turns,
      ...(usage ? { usage } : {}),
      ...(this.conversationId ? { engineSessionId: this.conversationId } : {}),
    }
    if (aborted) return { ...base, status: "aborted" }
    if (this.status === "CANCELED" || this.status === "INTERRUPTED") return { ...base, status: "aborted" }
    if (this.error !== undefined || (this.status !== undefined && this.status !== "SUCCESS")) {
      const error = this.error ?? `agy ended with status ${this.status ?? "unknown"}`
      const fault = classifyFault(error)
      return { ...base, status: "error", error, ...(fault ? { fault } : {}) }
    }
    if (!wantsReport) return { ...base, status: "success" }
    const report = this.structuredOutput !== undefined ? this.structuredOutput : extractJson(this.finalText)
    return report === undefined ? { ...base, status: "success" } : { ...base, status: "success", report }
  }
}

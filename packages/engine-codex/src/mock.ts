/**
 * One real Codex turn against a stand-in for the model, for `probe` (no model call, no network).
 *
 * The sandbox probe (`codex sandbox`) shows that the permission profile holds. It does not show what
 * the client offers the model, or that the kernel's hook is asked before a tool runs — and both have
 * changed between client versions without a config error. So the probe runs the client itself, through
 * the same generated home and wrapper a session uses, pointed at a local server that speaks the
 * Responses API: the first request is what the client would send a model (its tool list), the
 * server answers with one shell command, and the second request carries what became of it.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { CodexPlan } from "./options.ts"

const PROVIDER = "holdco_probe"
export const PROBE_KEY_ENV = "HOLDCO_PROBE_API_KEY"

/** The generated config with the stand-in as its model provider. Top-level keys go before the first table. */
export const withMockProvider = (config: string, port: number, model: string): string => {
  const firstTable = config.indexOf("\n[")
  const head = firstTable < 0 ? config : config.slice(0, firstTable)
  const rest = firstTable < 0 ? "" : config.slice(firstTable)
  const provider = [`[model_providers.${PROVIDER}]`, `name = "holdco probe"`, `base_url = "http://127.0.0.1:${port}/v1"`, `wire_api = "responses"`, `env_key = "${PROBE_KEY_ENV}"`, "request_max_retries = 0", "stream_max_retries = 0"].join("\n")
  return `${head}\nmodel_provider = "${PROVIDER}"\nmodel = "${model}"\n${rest}\n${provider}\n`
}

export interface MockTurn {
  /** The request bodies the client sent, in order. Empty when it never reached the server. */
  readonly requests: ReadonlyArray<unknown>
  readonly exit: number | null
  readonly stderr: string
}

const sse = (events: ReadonlyArray<Record<string, unknown>>): Response =>
  new Response(events.map((e) => `event: ${String(e["type"])}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } })
const completed = (id: string) => ({ type: "response.completed", response: { id, usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } })

/**
 * Run `codex exec` from the plan's home. The stand-in answers the first request with `command` run
 * through the client's shell tool and every later one with a closing message.
 */
export const mockTurn = async (plan: CodexPlan, opts: { cwd: string; home: string; model: string; command: string; timeoutMs?: number }): Promise<MockTurn> => {
  const requests: Array<unknown> = []
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const path = new URL(req.url).pathname
      if (req.method !== "POST" || !path.endsWith("/responses")) return new Response("{}", { headers: { "content-type": "application/json" } })
      requests.push(await req.json())
      const n = requests.length
      const item = n === 1
        ? { type: "custom_tool_call", id: "ctc_1", call_id: "call_1", namespace: "functions", name: "exec", input: `const r = await tools.exec_command({cmd: ${JSON.stringify(opts.command)}}); text(r)` }
        : { type: "message", role: "assistant", id: `msg_${n}`, content: [{ type: "output_text", text: "done" }] }
      return sse([{ type: "response.created", response: { id: `resp_${n}` } }, { type: "response.output_item.done", item }, completed(`resp_${n}`)])
    },
  })
  try {
    const file = join(plan.home, "config.toml")
    writeFileSync(file, withMockProvider(readFileSync(file, "utf8"), server.port ?? 0, opts.model))
    const wrapper = join(plan.home, "bin", "codex")
    const child = Bun.spawn([wrapper, "exec", "--json", "--skip-git-repo-check", "holdco probe"], {
      cwd: opts.cwd,
      env: { ...(plan.codex.env ?? {}), HOME: opts.home, [PROBE_KEY_ENV]: "probe" },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
    })
    const timer = setTimeout(() => child.kill("SIGKILL"), opts.timeoutMs ?? 60_000)
    const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
    clearTimeout(timer)
    return { requests, exit, stderr }
  } finally {
    await server.stop(true)
  }
}

/** Every tool name the client put in a request: top-level tools, and the ones it adds as input items. */
export const offeredTools = (request: unknown): ReadonlyArray<string> => {
  const r = (request ?? {}) as { tools?: ReadonlyArray<Record<string, unknown>>; input?: ReadonlyArray<Record<string, unknown>> }
  const groups = [...(r.tools ?? []), ...(r.input ?? []).filter((i) => i["type"] === "additional_tools").flatMap((i) => (i["tools"] as ReadonlyArray<Record<string, unknown>> | undefined) ?? [])]
  const names = (t: Record<string, unknown>): ReadonlyArray<string> => {
    const own = typeof t["name"] === "string" ? [t["name"]] : []
    const nested = Array.isArray(t["tools"]) ? (t["tools"] as ReadonlyArray<Record<string, unknown>>).flatMap(names).map((n) => `${String(t["name"] ?? "")}.${n}`) : []
    return nested.length > 0 ? nested : own
  }
  return groups.flatMap(names)
}

/** A hook for the probe: records what it is asked, and refuses a command that carries `marker`. */
export const probeHook = (log: string, marker: string): string =>
  ["#!/bin/sh", "input=$(cat)", `printf '%s\\n' "$input" >> '${log}'`, `case "$input" in *${marker}*) echo 'holdco probe: refused' >&2; exit 2;; esac`, "exit 0", ""].join("\n")

export const hookWasAsked = (log: string, command: string): boolean => {
  if (!existsSync(log)) return false
  return readFileSync(log, "utf8").split("\n").some((line) => {
    try {
      const p = JSON.parse(line) as { hook_event_name?: string; tool_name?: string; tool_input?: { command?: string } }
      return p.hook_event_name === "PreToolUse" && p.tool_name === "Bash" && p.tool_input?.command === command
    } catch {
      return false
    }
  })
}

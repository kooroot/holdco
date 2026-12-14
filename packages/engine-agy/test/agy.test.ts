/**
 * @holdco/engine-agy: option mapping, settings/MCP/hook generation, stream-json event folding,
 * live hook-bridge enforcement, subscription model parsing, and quota usage parsing.
 */
import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as NodePath from "node:path"
import { compensations, type SessionSpec } from "@holdco/kernel/engine"
import {
  AgyRunState,
  agyMcpConfig,
  agySettings,
  capabilities,
  costUsd,
  parseAgyModels,
  parseAgyUsage,
  toAgyOptions,
  writeHome,
} from "../src/index.ts"

const makeSpec = (over: Partial<SessionSpec> = {}): SessionSpec => ({
  sessionId: "s-agy-1",
  ticketId: "ENG-42",
  role: {
    role: "engineering-senior",
    kind: "senior",
    department: "engineering",
    description: "senior engineer",
    capabilities: ["read", "write", "shell"],
    prompt: "ship",
  },
  assignment: { engine: "agy", model: "gemini-4-neon-high" },
  cwd: "/tmp/wt/eng-42",
  companyRoot: "/tmp/co",
  instructions: "CONSTITUTION",
  prompt: "Fix ENG-42",
  limits: { maxTurns: 30, maxBudgetUsd: 5, timeoutMs: 60_000 },
  sandbox: {
    writableRoots: ["/tmp/wt/eng-42"],
    denyWrite: ["/tmp/co"],
    denyRead: ["/tmp/co/.holdco", "/tmp/co/evals/canaries"],
    allowedDomains: [],
  },
  tools: { kind: "http", url: "http://127.0.0.1:9999/mcp/s-agy-1", token: "tok-123" },
  guard: () => undefined,
  hookCommand: "/tmp/co/.claude/hooks/pre-tool-use",
  env: { PATH: "/usr/bin:/bin", HOME: "/tmp/home" },
  stateDir: "/tmp/co/.holdco/sessions/s-agy-1",
  auth: { mode: "subscription" },
  ...over,
})

describe("options and settings", () => {
  test("passes stream-json I/O, sandbox, per-session settings, add-dir config, and model", () => {
    const plan = toAgyOptions(makeSpec({ outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] } }))
    expect(plan.args).toContain("--input-format")
    expect(plan.args).toContain("--output-format")
    expect(plan.args).toContain("--sandbox")
    expect(plan.args).toContain("--disable-slash-commands")
    expect(plan.args).toContain("--settings")
    expect(plan.args).toContain(plan.settingsFile)
    expect(plan.args).toContain("--add-dir")
    expect(plan.args).toContain(plan.configDir)
    expect(plan.args).toContain("--model")
    expect(plan.args).toContain("gemini-4-neon-high")
    expect(plan.args).toContain("--json-schema")
    expect(plan.schemaFile).toBeDefined()
    expect(JSON.parse(plan.input)).toEqual({ event: "user", message: { content: "CONSTITUTION\n\n---\n\nFix ENG-42" } })
  })

  test("settings enforce terminal sandbox, deny reads/writes, protect stateDir, and allow company MCP", () => {
    const s = agySettings(makeSpec()) as { enableTerminalSandbox: boolean; allowNonWorkspaceAccess: boolean; permissions: { allow: string[]; deny: string[] } }
    expect(s.enableTerminalSandbox).toBe(true)
    expect(s.allowNonWorkspaceAccess).toBe(false)
    expect(s.permissions.allow).toContain("mcp(company/*)")
    expect(s.permissions.allow).toContain("write_file(/tmp/wt/eng-42)")
    expect(s.permissions.deny).toContain("read_file(/tmp/co/.holdco)")
    expect(s.permissions.deny).toContain("write_file(/tmp/co)")
    expect(s.permissions.deny).toContain("read_file(/tmp/co/.holdco/sessions/s-agy-1)")
    expect(s.permissions.deny).toContain("write_file(/tmp/co/.holdco/sessions/s-agy-1)")
    expect(s.permissions.deny).toContain("read_url(*)")
  })

  test("read-only role denies write_file(*) and command(*)", () => {
    const spec = makeSpec({ role: { ...makeSpec().role, kind: "junior_reader", capabilities: ["read"] } })
    const s = agySettings(spec) as { toolPermission: string; permissions: { deny: string[] } }
    expect(s.toolPermission).toBe("request-review")
    expect(s.permissions.deny).toContain("write_file(*)")
    expect(s.permissions.deny).toContain("command(*)")
  })

  test("MCP config wires Streamable HTTP with bearer token or stdio", () => {
    const httpCfg = agyMcpConfig(makeSpec()) as { mcpServers: { company: { serverUrl: string; headers: Record<string, string> } } }
    expect(httpCfg.mcpServers.company.serverUrl).toBe("http://127.0.0.1:9999/mcp/s-agy-1")
    expect(httpCfg.mcpServers.company.headers["Authorization"]).toBe("Bearer tok-123")

    const stdioCfg = agyMcpConfig(makeSpec({ tools: { kind: "stdio", command: "bun", args: ["run", "mcp.ts"], token: "tok-s" } })) as {
      mcpServers: { company: { command: string; args: string[]; env: Record<string, string> } }
    }
    expect(stdioCfg.mcpServers.company.command).toBe("bun")
    expect(stdioCfg.mcpServers.company.env["HOLDCO_SESSION_TOKEN"]).toBe("tok-s")
  })
})

describe("hook bridge", () => {
  test("fails closed, blocks disallowed tools/BypassSandbox, and forwards translated events to kernel guard", () => {
    const dir = mkdtempSync(NodePath.join(tmpdir(), "holdco-agy-hook-"))
    try {
      const guardPath = NodePath.join(dir, "fake-guard.sh")
      writeFileSync(
        guardPath,
        `#!/bin/sh
body=$(cat)
echo "$body" > "${NodePath.join(dir, "last.json")}"
case "$body" in
  *governance/policy.md*)
    echo "Operator-only path" >&2
    exit 2
    ;;
esac
exit 0
`,
        { mode: 0o700 },
      )
      const plan = toAgyOptions(makeSpec({ stateDir: NodePath.join(dir, "state"), hookCommand: guardPath }))
      writeHome(plan)
      const hook = NodePath.join(plan.home, "bin", "agy-hook")
      const invoke = (input: string) => {
        const r = spawnSync(hook, [], { input, encoding: "utf8", env: { PATH: process.env["PATH"] ?? "" } })
        return { status: r.status, json: JSON.parse(r.stdout) as { decision: string; reason?: string } }
      }

      // Disallowed native subagent
      const sub = invoke(JSON.stringify({ cwd: "/tmp/wt/eng-42", toolCall: { id: "1", name: "invoke_subagent", args: {} } }))
      expect(sub.status).toBe(0)
      expect(sub.json.decision).toBe("deny")

      // BypassSandbox forbidden
      const bypass = invoke(JSON.stringify({ cwd: "/tmp/wt/eng-42", toolCall: { id: "2", name: "run_command", args: { CommandLine: "echo hi", BypassSandbox: true } } }))
      expect(bypass.status).toBe(0)
      expect(bypass.json.decision).toBe("deny")

      // Guard blocks governance/policy.md
      const locked = invoke(JSON.stringify({ cwd: "/tmp/co", toolCall: { id: "3", name: "write_file", args: { Path: "/tmp/co/governance/policy.md" } } }))
      expect(locked.status).toBe(0)
      expect(locked.json.decision).toBe("deny")
      expect(locked.json.reason).toContain("Operator-only path")

      // Guard allows normal write
      const ok = invoke(JSON.stringify({ cwd: "/tmp/wt/eng-42", toolCall: { id: "4", name: "write_file", args: { Path: "/tmp/wt/eng-42/src/a.ts" } } }))
      expect(ok.status).toBe(0)
      expect(ok.json.decision).toBe("allow")

      // Company MCP tool gets auto_approve after guard passes
      const mcp = invoke(JSON.stringify({ cwd: "/tmp/wt/eng-42", toolCall: { id: "5", name: "call_mcp_tool", args: { ServerName: "company", ToolName: "ticket_get", Arguments: {} } } }))
      expect(mcp.status).toBe(0)
      expect(mcp.json.decision).toBe("auto_approve")

      // Malformed stdin fails closed with exit 0 + deny
      const bad = invoke("not valid json")
      expect(bad.status).toBe(0)
      expect(bad.json.decision).toBe("deny")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("subscription models and quota parsing", () => {
  test("parses agy models output with spinner frames, tabs, and display names", () => {
    const raw = `\r⠋ Fetching available models...\r⠙ Fetching available models...\rgemini-4-neon-high             Gemini 4 Neon (High)\ngemini-4-carbon-low\tGemini 4 Carbon (Low)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\n`
    const list = parseAgyModels(raw)
    expect(list.map((m) => m.id)).toEqual(["gemini-4-neon-high", "gemini-4-carbon-low", "claude-opus-5-5-high"])
    expect(list.every((m) => !m.hidden)).toBe(true)
  })

  test("parses agy usage --json into Holdco quota windows", () => {
    const raw = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.85, reset_time: "2026-12-21T10:54:13Z" },
                { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.7, reset_time: "2026-12-14T15:54:13Z" },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                { id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 1 },
                { id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.9 },
              ],
            },
          ],
        },
      },
    })
    const q = parseAgyUsage(raw)
    expect(q?.plan).toBe("Antigravity")
    expect(q?.windows.map((w) => [w.id, Math.round(w.usedPct)])).toEqual([
      ["7d", 15],
      ["5h", 30],
      ["7d_3p", 0],
      ["5h_3p", 10],
    ])
    expect(q?.windows[0]?.resetsAt).toBe(Date.parse("2026-12-21T10:54:13Z"))
  })
})

describe("stream-json events and outcome", () => {
  test("folds init, tool calls, blocked hook, agent response, structured output, and usage", () => {
    const state = new AgyRunState()
    const events = [
      ...state.apply({ event: "init", conversation_id: "conv-1", init: { model: "gemini-4-neon-high" } }),
      ...state.apply({
        event: "step_update",
        step_update: {
          conversation_id: "conv-1",
          step_index: 1,
          state: "DONE",
          step_type: "tool",
          tool_name: "run_command",
          tool_info: { name: "run_command", parameters: { CommandLine: "bun test" }, output: "ok" },
        },
      }),
      ...state.apply({
        event: "step_update",
        step_update: {
          conversation_id: "conv-1",
          step_index: 2,
          state: "ERROR",
          step_type: "tool",
          tool_name: "write_file",
          tool_info: { name: "write_file", parameters: { Path: "/tmp/co/company.yaml" }, error: { type: "TOOL_ERROR", message: "tool call denied by pre-tool hook: Operator-only" } },
        },
      }),
      ...state.apply({
        event: "step_update",
        step_update: { conversation_id: "conv-1", step_index: 3, state: "ACTIVE", step_type: "agent_response", text_delta: "Done." },
      }),
      ...state.apply({
        event: "step_update",
        step_update: { conversation_id: "conv-1", step_index: 3, state: "DONE", step_type: "agent_response", text_delta: "" },
      }),
      ...state.apply({
        event: "result",
        result: {
          conversation_id: "conv-1",
          status: "SUCCESS",
          response: "{\"ok\":true}",
          structured_output: { ok: true },
          num_turns: 2,
          usage: { input_tokens: 10_000, cache_read_tokens: 4_000, output_tokens: 500, thinking_tokens: 500 },
        },
      }),
    ]
    expect(events.some((e) => e.kind === "started" && e.engineSessionId === "conv-1")).toBe(true)
    expect(events.some((e) => e.kind === "command" && e.command === "bun test" && e.exitCode === 0)).toBe(true)
    expect(events.some((e) => e.kind === "blocked" && e.reason === "Operator-only")).toBe(true)
    expect(events.some((e) => e.kind === "message" && e.text === "Done.")).toBe(true)
    expect(state.actions).toBe(2)

    const out = state.outcome({ input_per_mtok: 2, cached_input_per_mtok: 0.2, output_per_mtok: 10 }, false, true)
    expect(out.status).toBe("success")
    expect(out.report).toEqual({ ok: true })
    expect(out.turns).toBe(2)
    expect(out.usage).toEqual({ inputTokens: 10_000, cachedInputTokens: 4_000, outputTokens: 1_000 })
    expect(out.costUsd).toBeCloseTo(costUsd({ input_tokens: 10_000, cache_read_tokens: 4_000, output_tokens: 500, thinking_tokens: 500 }, { input_per_mtok: 2, cached_input_per_mtok: 0.2, output_per_mtok: 10 }))
  })

  test("error result classifies rate-limit fault; abort wins", () => {
    const s = new AgyRunState()
    s.apply({ event: "result", result: { conversation_id: "c2", status: "ERROR", error: "429 rate limit exceeded" } })
    const out = s.outcome(undefined, false, false)
    expect(out.status).toBe("error")
    expect(out.fault?.kind).toBe("limit")
    expect(s.outcome(undefined, true, false).status).toBe("aborted")
  })

  test("every agy capability gap has a named kernel compensation", () => {
    const comps = compensations(capabilities)
    expect(comps.length).toBeGreaterThan(0)
  })
})

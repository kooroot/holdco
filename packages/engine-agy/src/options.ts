/**
 * SessionSpec → Antigravity CLI (`agy`) arguments, per-session settings, MCP config, and
 * fail-closed PreToolUse hook bridge.
 *
 * Security model:
 *   • Per-session config lives in kernel-owned `stateDir/agy-home` (passed via `--settings` and
 *     `--add-dir <home>/config`), so neither the worktree nor `~/.gemini/antigravity-cli/settings.json`
 *     is ever modified.
 *   • Terminal sandbox (`--sandbox`, `enableTerminalSandbox: true`) is always on, and the hook
 *     unconditionally denies `BypassSandbox: true`.
 *   • Native subagents, workflows, swarm, and interactive prompts are denied in PreToolUse so
 *     juniors stay kernel sessions and unattended runs never block on human input.
 *   • Every tool call is translated into Holdco's HookEvent format and checked by `spec.hookCommand`.
 *     Because Antigravity workspace PreToolUse hooks fail open on non-zero exit, the wrapper
 *     ALWAYS exits 0 and prints `{"decision":"deny","reason":"..."}` on any block or error.
 */
import type { Capability, SessionSpec } from "@holdco/kernel/engine"

export interface AgyPlan {
  readonly args: ReadonlyArray<string>
  readonly input: string
  readonly env: Readonly<Record<string, string>>
  readonly home: string
  readonly settingsFile: string
  readonly configDir: string
  readonly schemaFile?: string
  /** Files to write under `home`, relative to `home`. */
  readonly files: Readonly<Record<string, { readonly body: string; readonly mode: number }>>
}

/** Tools a Holdco session must never call (native subagents, swarms, interactive prompts, schedulers). */
export const AGY_DISALLOWED_TOOLS: ReadonlyArray<string> = [
  "invoke_subagent",
  "define_subagent",
  "manage_subagents",
  "send_message",
  "run_workflow",
  "swarm",
  "ask_question",
  "ask_permission",
  "ask_custom_permission",
  "browser_subagent",
  "schedule",
]

export const AGY_WRITE_TOOLS: ReadonlyArray<string> = [
  "write_file",
  "edit_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
  "notebook_edit",
  "sed_file",
]

export const AGY_SHELL_TOOLS: ReadonlyArray<string> = [
  "run_command",
  "send_command_input",
  "manage_task",
]

export const AGY_WEB_TOOLS: ReadonlyArray<string> = [
  "search_web",
  "read_url_content",
  "open_browser_url",
  "read_browser_page",
]

export const agySettings = (spec: SessionSpec): Record<string, unknown> => {
  const caps = new Set<Capability>(spec.role.capabilities)
  const allow: Array<string> = ["mcp(company/*)"]
  if (caps.has("write")) {
    for (const r of spec.sandbox.writableRoots) allow.push(`write_file(${r})`)
  }
  if (caps.has("web")) {
    if (spec.sandbox.allowedDomains.includes("*")) allow.push("read_url(*)")
    else for (const d of spec.sandbox.allowedDomains) allow.push(`read_url(${d})`)
  }

  const deny: Array<string> = [
    `read_file(${spec.stateDir})`,
    `write_file(${spec.stateDir})`,
  ]
  for (const p of spec.sandbox.denyRead) deny.push(`read_file(${p})`)
  for (const p of spec.sandbox.denyWrite) deny.push(`write_file(${p})`)
  if (!caps.has("write")) deny.push("write_file(*)")
  if (!caps.has("shell")) deny.push("command(*)")
  if (!caps.has("web")) {
    deny.push("read_url(*)")
    deny.push("execute_url(*)")
  }

  return {
    agentMode: "",
    enableTerminalSandbox: true,
    allowNonWorkspaceAccess: false,
    artifactReviewPolicy: "always-proceed",
    disableSlashCommands: true,
    notifications: false,
    showTips: false,
    showFeedbackSurvey: false,
    toolPermission: caps.has("shell") ? "proceed-in-sandbox" : "request-review",
    permissions: { allow, deny },
  }
}

export const agyMcpConfig = (spec: SessionSpec): Record<string, unknown> => ({
  mcpServers: {
    company:
      spec.tools.kind === "http"
        ? { serverUrl: spec.tools.url, headers: { Authorization: `Bearer ${spec.tools.token}` } }
        : { command: spec.tools.command, args: [...spec.tools.args], env: { HOLDCO_SESSION_TOKEN: spec.tools.token } },
  },
})

/**
 * Generates a self-contained fail-closed PreToolUse hook script for `agy`.
 * Always exits 0 with JSON `{"decision":"allow"|"auto_approve"|"deny"}` because workspace
 * PreToolUse hooks in Antigravity fail open on non-zero exit codes.
 */
export const agyHookScript = (spec: SessionSpec, execPath: string = process.execPath): string => {
  const caps = JSON.stringify([...spec.role.capabilities])
  const disallowed = JSON.stringify(AGY_DISALLOWED_TOOLS)
  const writeTools = JSON.stringify(AGY_WRITE_TOOLS)
  const shellTools = JSON.stringify(AGY_SHELL_TOOLS)
  const webTools = JSON.stringify(AGY_WEB_TOOLS)
  const hookCmd = JSON.stringify(spec.hookCommand)
  const stateDir = JSON.stringify(spec.stateDir)
  return `#!${execPath}
import { readFileSync } from "node:fs"
import { spawnSync } from "node:child_process"

const deny = (reason) => {
  process.stdout.write(JSON.stringify({ decision: "deny", reason: String(reason || "refused by kernel guard") }) + "\\n")
  process.exit(0)
}
const allow = (decision = "allow") => {
  process.stdout.write(JSON.stringify({ decision }) + "\\n")
  process.exit(0)
}

try {
  const caps = new Set(${caps})
  const disallowed = new Set(${disallowed})
  const writeTools = new Set(${writeTools})
  const shellTools = new Set(${shellTools})
  const webTools = new Set(${webTools})
  const stateDir = ${stateDir}
  const hookCmd = ${hookCmd}

  const raw = readFileSync(0, "utf8")
  const payload = JSON.parse(raw)
  const tc = payload?.toolCall ?? {}
  const name = String(tc.name ?? "")
  const args = (tc.args && typeof tc.args === "object") ? tc.args : {}
  const cwd = typeof payload?.cwd === "string" && payload.cwd ? payload.cwd : process.cwd()

  if (!name) deny("missing tool name")
  if (disallowed.has(name)) deny(\`tool '\${name}' is disabled in Holdco sessions\`)
  if (writeTools.has(name) && !caps.has("write")) deny(\`role lacks write capability for '\${name}'\`)
  if (shellTools.has(name) && !caps.has("shell")) deny(\`role lacks shell capability for '\${name}'\`)
  if (webTools.has(name) && !caps.has("web")) deny(\`role lacks web capability for '\${name}'\`)
  if (name === "run_command" && args.BypassSandbox === true) deny("BypassSandbox is forbidden in Holdco sessions")

  const filePath = String(args.Path ?? args.TargetFile ?? args.AbsolutePath ?? args.DirectoryPath ?? args.SearchPath ?? args.SearchDirectory ?? args.file_path ?? args.path ?? "")
  if (filePath && (filePath === stateDir || filePath.startsWith(stateDir + "/"))) {
    deny("access to session state directory is forbidden")
  }

  let translated = { tool_name: name, tool_input: args, cwd }
  if (writeTools.has(name)) {
    translated = { tool_name: "Write", tool_input: { file_path: filePath }, cwd }
  } else if (name === "run_command") {
    translated = { tool_name: "Bash", tool_input: { command: String(args.CommandLine ?? args.command ?? "") }, cwd }
  } else if (name === "read_file" || name === "view_file" || name === "list_dir" || name === "grep_search" || name === "find_by_name") {
    translated = { tool_name: "Read", tool_input: { file_path: filePath }, cwd }
  } else if (name === "call_mcp_tool") {
    const server = String(args.ServerName ?? "")
    const tool = String(args.ToolName ?? "")
    translated = { tool_name: \`mcp__\${server}__\${tool}\`, tool_input: (args.Arguments && typeof args.Arguments === "object") ? args.Arguments : {}, cwd }
  }

  const r = spawnSync(hookCmd, [], { input: JSON.stringify(translated), encoding: "utf8", env: process.env, timeout: 15_000 })
  if (r.error) deny(\`kernel guard error: \${r.error.message}\`)
  if (r.status !== 0) deny((r.stderr || r.stdout || "refused by kernel guard").trim())
  if (name === "call_mcp_tool" && String(args.ServerName ?? "") === "company") allow("auto_approve")
  allow("allow")
} catch (e) {
  deny(\`agy hook bridge failed closed: \${e instanceof Error ? e.message : String(e)}\`)
}
`
}

export const agyHooksConfig = (hookPath: string): Record<string, unknown> => ({
  "holdco-guard": {
    PreToolUse: [
      {
        matcher: "*",
        hooks: [{ type: "command", command: hookPath, timeout: 20 }],
      },
    ],
  },
})

export const toAgyOptions = (spec: SessionSpec, execPath: string = process.execPath): AgyPlan => {
  const home = `${spec.stateDir}/agy-home`
  const settingsFile = `${home}/settings.json`
  const configDir = `${home}/config`
  const hookPath = `${home}/bin/agy-hook`
  const schemaFile = spec.outputSchema !== undefined ? `${home}/schema.json` : undefined

  const files: Record<string, { readonly body: string; readonly mode: number }> = {
    "settings.json": { body: `${JSON.stringify(agySettings(spec), null, 2)}\n`, mode: 0o600 },
    "config/.agents/mcp_config.json": { body: `${JSON.stringify(agyMcpConfig(spec), null, 2)}\n`, mode: 0o600 },
    "config/.agents/hooks.json": { body: `${JSON.stringify(agyHooksConfig(hookPath), null, 2)}\n`, mode: 0o600 },
    "bin/agy-hook": { body: agyHookScript(spec, execPath), mode: 0o700 },
    ...(schemaFile !== undefined
      ? { "schema.json": { body: `${JSON.stringify(spec.outputSchema, null, 2)}\n`, mode: 0o600 } }
      : {}),
  }

  const args: Array<string> = [
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--disable-slash-commands",
    "--sandbox",
    "--settings", settingsFile,
    "--add-dir", configDir,
    "--model", spec.assignment.model,
  ]
  if (spec.assignment.effort !== undefined) {
    const effort = spec.assignment.effort === "ultra" || spec.assignment.effort === "persistent" ? "max" : spec.assignment.effort
    args.push("--effort", effort)
  }
  if (schemaFile !== undefined) args.push("--json-schema", schemaFile)

  const env: Record<string, string> = {
    ...spec.env,
    HOLDCO_SESSION_TOKEN: spec.tools.token,
    HOLDCO_COMPANY_ROOT: spec.companyRoot,
    AGENT_ID: spec.role.role,
    AGENT_DEPT: spec.role.department,
    ...(spec.projectRoot ? { HOLDCO_PROJECT_ROOT: spec.projectRoot, HOLDCO_PROJECT_LOCKED: JSON.stringify(spec.projectLocked ?? []) } : {}),
  }

  const content = `${spec.instructions}\n\n---\n\n${spec.prompt}`
  const input = `${JSON.stringify({ event: "user", message: { content } })}\n`

  return { args, input, env, home, settingsFile, configDir, ...(schemaFile ? { schemaFile } : {}), files }
}

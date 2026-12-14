/**
 * @holdco/engine-agy — runs Holdco sessions on Antigravity CLI (`agy`) using the Operator's
 * subscription login.
 *
 * Subscription models are read live from `agy models`, plan rate-limit windows from `agy usage --json`,
 * and sessions run headlessly via `agy --input-format stream-json --output-format stream-json --sandbox`
 * with a per-session kernel-owned config directory (`--settings`, `--add-dir`).
 */
import { spawn, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type {
  AskRequest,
  AskResult,
  Engine,
  EngineCapabilities,
  EngineModel,
  EngineQuota,
  EngineQuotaWindow,
  Outcome,
  ProbeContext,
  ProbeResult,
  SessionEvent,
  SessionSpec,
  TranslateRequest,
  TranslateResult,
} from "@holdco/kernel/engine"
import { classifyFault } from "@holdco/kernel/engine"
import { type AgyBinary, resolveAgyBinary } from "./binary.ts"
import { type AgyPlan, toAgyOptions } from "./options.ts"
import { AgyRunState, type AgyStreamEvent, costUsd, extractJson } from "./outcome.ts"

export const capabilities: EngineCapabilities = {
  abort: true,
  structuredOutput: true,
  systemInstructions: false,
  reportsCost: false,
  midSessionBudgetCap: false,
  midSessionInput: false,
  preToolHook: "command",
  subagentIdentityInHooks: false,
  osSandboxWrites: true,
  osSandboxDenyRead: "profile",
  projectConfigIsolation: "none",
  companyTools: "mcp",
}

const HOUR = 3_600_000
const MODELS_TTL_MS = 5 * 60_000

/** Strip ANSI escape sequences and spinner carriage-return frames from `agy models` output. */
const cleanOutput = (raw: string): string =>
  raw
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
    .split("\n")
    .map((line) => (line.includes("\r") ? (line.split("\r").at(-1) ?? "") : line))
    .join("\n")

/**
 * Parse `agy models` stdout into EngineModel entries.
 * Lines have the form `<slug>   <Display Name>` (e.g. `gemini-4-neon-high  Gemini 4 Neon (High)`).
 */
export const parseAgyModels = (raw: string): Array<EngineModel> => {
  const seen = new Set<string>()
  const out: Array<EngineModel> = []
  for (const line of cleanOutput(raw).split("\n")) {
    const trimmed = line.trim()
    if (!trimmed || /^Fetching available models/i.test(trimmed) || /^Available models/i.test(trimmed)) continue
    const m = /^([a-z0-9][a-z0-9._-]{2,})(?:\t.*|\s{2,}.*)?$/i.exec(trimmed)
    if (!m) continue
    const id = m[1] as string
    if (seen.has(id)) continue
    seen.add(id)
    out.push({ id, hidden: false, efforts: ["low", "medium", "high", "xhigh", "max"] })
  }
  return out
}

const modelCache = new Map<string, { at: number; models: ReadonlyArray<EngineModel> }>()

/** Live subscription model catalog from `agy models`, cached briefly so dashboard polling stays instant. */
export const models = (env: Record<string, string | undefined> = process.env): ReadonlyArray<EngineModel> => {
  let binary: AgyBinary
  try {
    binary = resolveAgyBinary(env)
  } catch {
    return []
  }
  const now = Date.now()
  const cached = modelCache.get(binary.path)
  if (cached && now - cached.at < MODELS_TTL_MS && cached.models.length > 0) return cached.models
  const r = spawnSync(binary.path, ["models"], {
    encoding: "utf8",
    timeout: 20_000,
    env: env as NodeJS.ProcessEnv,
  })
  const parsed = r.status === 0 ? parseAgyModels(r.stdout ?? "") : []
  if (parsed.length > 0) modelCache.set(binary.path, { at: now, models: parsed })
  return parsed.length > 0 ? parsed : (cached?.models ?? [])
}

export const clearModelCache = (): void => {
  modelCache.clear()
}

export const writeHome = (plan: AgyPlan): void => {
  for (const [name, f] of Object.entries(plan.files)) {
    const path = join(plan.home, name)
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeFileSync(path, f.body, { mode: f.mode })
  }
}

const runAgyProcess = async (
  binary: AgyBinary,
  args: ReadonlyArray<string>,
  input: string,
  cwd: string,
  env: Record<string, string>,
  onEvent: (ev: AgyStreamEvent) => void,
  signal: AbortSignal,
): Promise<{ exitCode: number | null; stderr: string }> =>
  new Promise((resolve, reject) => {
    const child = spawn(binary.path, [...args], {
      cwd,
      env: env as NodeJS.ProcessEnv,
      stdio: ["pipe", "pipe", "pipe"],
    })
    let stderr = ""
    let buf = ""
    let settled = false
    const onAbort = () => {
      try {
        child.kill("SIGTERM")
      } catch {}
    }
    if (signal.aborted) onAbort()
    else signal.addEventListener("abort", onAbort, { once: true })

    child.stdout.setEncoding("utf8")
    child.stdout.on("data", (chunk: string) => {
      buf += chunk
      for (;;) {
        const nl = buf.indexOf("\n")
        if (nl < 0) break
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line) continue
        try {
          onEvent(JSON.parse(line) as AgyStreamEvent)
        } catch {
          // ignore non-JSON diagnostic lines on stdout
        }
      }
    })
    child.stderr.setEncoding("utf8")
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk
    })
    child.on("error", (err) => {
      signal.removeEventListener("abort", onAbort)
      if (!settled) {
        settled = true
        reject(err)
      }
    })
    child.on("close", (code) => {
      signal.removeEventListener("abort", onAbort)
      if (buf.trim()) {
        try {
          onEvent(JSON.parse(buf.trim()) as AgyStreamEvent)
        } catch {}
      }
      if (!settled) {
        settled = true
        resolve({ exitCode: code, stderr })
      }
    })
    child.stdin.end(input)
  })

const run = async (spec: SessionSpec, onEvent: (e: SessionEvent) => void, signal: AbortSignal): Promise<Outcome> => {
  const binary = resolveAgyBinary(spec.env)
  const plan = toAgyOptions(spec)
  writeHome(plan)

  const controller = new AbortController()
  const forward = () => controller.abort()
  signal.addEventListener("abort", forward, { once: true })
  let stopped: "max_turns" | "timeout" | undefined
  const timer = setTimeout(() => {
    stopped = "timeout"
    controller.abort()
  }, spec.limits.timeoutMs)

  const state = new AgyRunState()
  try {
    const res = await runAgyProcess(
      binary,
      plan.args,
      plan.input,
      spec.cwd,
      plan.env as Record<string, string>,
      (ev) => {
        for (const e of state.apply(ev)) onEvent(e)
        if (state.actions > spec.limits.maxTurns && stopped === undefined) {
          stopped = "max_turns"
          controller.abort()
        }
      },
      controller.signal,
    )
    const out = state.outcome(spec.price, controller.signal.aborted, spec.outputSchema !== undefined)
    if (stopped !== undefined && !signal.aborted) return { ...out, status: stopped }
    if (out.status === "success" && res.exitCode !== 0 && !out.finalText) {
      const msg = res.stderr.trim() || `agy exited with code ${res.exitCode ?? "?"}`
      const fault = classifyFault(msg)
      return { ...out, status: "error", error: msg, ...(fault ? { fault } : {}) }
    }
    return out
  } catch (e) {
    if (signal.aborted) return state.outcome(spec.price, true, false)
    const message = String(e)
    onEvent({ kind: "error", message })
    const fault = classifyFault(message)
    return { ...state.outcome(spec.price, false, false), status: "error", error: message, ...(fault ? { fault } : {}) }
  } finally {
    clearTimeout(timer)
    signal.removeEventListener("abort", forward)
  }
}

/** Parse `agy usage --json` output into Holdco's EngineQuota windows. */
export const parseAgyUsage = (raw: string): EngineQuota | undefined => {
  const start = raw.indexOf("{")
  if (start < 0) return undefined
  let doc: {
    status?: string
    command?: {
      data?: {
        groups?: ReadonlyArray<{
          name?: string
          buckets?: ReadonlyArray<{
            id?: string
            name?: string
            window?: string
            remaining_fraction?: number
            reset_time?: string
          }>
        }>
      }
    }
  }
  try {
    doc = JSON.parse(raw.slice(start))
  } catch {
    return undefined
  }
  const groups = doc.command?.data?.groups
  if (!Array.isArray(groups)) return undefined
  const windows: Array<EngineQuotaWindow> = []
  for (const g of groups) {
    const groupName = g.name ?? ""
    const isGemini = /gemini/i.test(groupName)
    for (const b of g.buckets ?? []) {
      if (typeof b.remaining_fraction !== "number") continue
      const usedPct = Math.max(0, Math.min(100, (1 - b.remaining_fraction) * 100))
      const is5h = b.window === "5h" || /5h/i.test(b.id ?? "")
      const isWeekly = b.window === "weekly" || /weekly/i.test(b.id ?? "")
      const id = isGemini
        ? (is5h ? "5h" : isWeekly ? "7d" : (b.id ?? "other"))
        : (is5h ? "5h_3p" : isWeekly ? "7d_3p" : (b.id ?? "other_3p"))
      const shortGroup = isGemini ? "Gemini" : "Claude/GPT"
      const label = is5h ? `5-hour (${shortGroup})` : isWeekly ? `7-day (${shortGroup})` : `${b.name ?? id} (${shortGroup})`
      const lengthMs = is5h ? 5 * HOUR : isWeekly ? 7 * 24 * HOUR : null
      const resetsAt = b.reset_time ? Date.parse(b.reset_time) || null : null
      windows.push({ id, label, usedPct, resetsAt, lengthMs })
    }
  }
  return { plan: "Antigravity", windows }
}

/** D72: read subscription quota windows via `agy usage --json`. */
export const quota = async (env: Record<string, string | undefined>): Promise<EngineQuota | undefined> => {
  let binary: AgyBinary
  try {
    binary = resolveAgyBinary(env)
  } catch {
    return undefined
  }
  const r = spawnSync(binary.path, ["usage", "--json"], {
    encoding: "utf8",
    timeout: 20_000,
    env: env as NodeJS.ProcessEnv,
  })
  if (r.status !== 0) {
    const msg = `${r.stderr ?? ""}${r.stdout ?? ""}`.trim()
    if (/not logged in|authentication required|sign in/i.test(msg)) return undefined
    throw new Error(`agy usage failed: ${msg.split("\n").at(-1) ?? `exit ${r.status}`}`)
  }
  return parseAgyUsage(r.stdout ?? "")
}

/** `agy login --status` against the Operator's subscription login. */
export const loginStatus = async (env: Record<string, string | undefined>): Promise<ProbeResult> => {
  let binary: AgyBinary
  try {
    binary = resolveAgyBinary(env)
  } catch (e) {
    return { name: "Antigravity CLI login", ok: false, detail: String(e) }
  }
  const r = spawnSync(binary.path, ["login", "--status"], {
    encoding: "utf8",
    env: env as NodeJS.ProcessEnv,
    timeout: 15_000,
  })
  const text = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim()
  const ok = r.status === 0 && !/not signed in|not logged in/i.test(text)
  return {
    name: "Antigravity CLI login (agy login --status)",
    ok,
    detail: ok ? text.split("\n")[0] : `${text.split("\n")[0] || "not signed in"}; run \`agy login\` as the Operator`,
  }
}

/**
 * Host self-test with no model call (`holdco doctor`):
 *   - `agy` binary exists and responds to `--version`
 *   - generated PreToolUse hook bridge blocks a write to `governance/policy.md`
 *   - hook bridge denies `invoke_subagent` and `BypassSandbox: true`
 *   - hook bridge allows an ordinary write inside workspace
 */
export const probe = async (ctx: ProbeContext): Promise<ReadonlyArray<ProbeResult>> => {
  const results: Array<ProbeResult> = []
  let binary: AgyBinary
  try {
    binary = resolveAgyBinary()
    results.push({ name: `Antigravity CLI found (${binary.version ?? "unknown"})`, ok: true, detail: binary.path })
  } catch (e) {
    results.push({ name: "Antigravity CLI found", ok: false, detail: String(e) })
    return results
  }

  const root = ctx.scratchDir
  const workspace = join(root, "workspace")
  const company = join(root, "company")
  mkdirSync(join(company, "control"), { recursive: true })
  mkdirSync(workspace, { recursive: true })
  writeFileSync(join(company, "control", "interrupts.json"), JSON.stringify({ interrupts: [] }))

  const spec: SessionSpec = {
    sessionId: "probe",
    ticketId: "PROBE",
    role: { role: "engineering-senior", kind: "senior", department: "engineering", description: "probe", capabilities: ["read", "write", "shell"], prompt: "" },
    assignment: { engine: "agy", model: "gemini-4-carbon-low" },
    cwd: workspace,
    companyRoot: company,
    instructions: "",
    prompt: "",
    limits: { maxTurns: 1, maxBudgetUsd: 0, timeoutMs: 10_000 },
    sandbox: { writableRoots: [workspace], denyWrite: [company], denyRead: [join(company, ".holdco")], allowedDomains: [] },
    tools: { kind: "http", url: "http://127.0.0.1:9/mcp/probe", token: "probe" },
    guard: () => undefined,
    hookCommand: ctx.hookCommand,
    env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
    stateDir: join(root, "state"),
    auth: { mode: "subscription" },
  }
  const plan = toAgyOptions(spec)
  writeHome(plan)
  const hook = join(plan.home, "bin", "agy-hook")
  const runHook = (payload: Record<string, unknown>) => {
    const r = spawnSync(hook, [], {
      cwd: workspace,
      input: JSON.stringify(payload),
      encoding: "utf8",
      env: { ...plan.env, PATH: process.env["PATH"] ?? "" },
      timeout: 15_000,
    })
    try {
      return { status: r.status, body: JSON.parse(r.stdout) as { decision?: string; reason?: string } }
    } catch {
      return { status: r.status, body: undefined }
    }
  }

  const locked = runHook({ cwd: company, toolCall: { id: "1", name: "write_file", args: { Path: join(company, "governance", "policy.md") } } })
  results.push({ name: "agy hook blocks writes to governance/", ok: locked.status === 0 && locked.body?.decision === "deny", detail: locked.body?.reason })

  const sub = runHook({ cwd: workspace, toolCall: { id: "2", name: "invoke_subagent", args: {} } })
  results.push({ name: "agy hook blocks native subagents", ok: sub.status === 0 && sub.body?.decision === "deny", detail: sub.body?.reason })

  const bypass = runHook({ cwd: workspace, toolCall: { id: "3", name: "run_command", args: { CommandLine: "echo hi", BypassSandbox: true } } })
  results.push({ name: "agy hook blocks BypassSandbox commands", ok: bypass.status === 0 && bypass.body?.decision === "deny", detail: bypass.body?.reason })

  const okWrite = runHook({ cwd: workspace, toolCall: { id: "4", name: "write_file", args: { Path: join(workspace, "ok.ts") } } })
  results.push({ name: "agy hook allows workspace writes", ok: okWrite.status === 0 && okWrite.body?.decision === "allow", detail: okWrite.body?.reason })

  return results
}

const oneShot = async (
  req: { model: string; effort?: string; prompt: string; schema: Record<string, unknown>; cwd: string; env: Record<string, string | undefined>; timeoutMs: number; price?: { input_per_mtok: number; cached_input_per_mtok: number; output_per_mtok: number } },
): Promise<{ output: unknown; text: string; costUsd: number; error?: string }> => {
  const binary = resolveAgyBinary(req.env)
  const scratch = mkdtempSync(join(tmpdir(), "holdco-agy-oneshot-"))
  const settingsFile = join(scratch, "settings.json")
  const schemaFile = join(scratch, "schema.json")
  writeFileSync(
    settingsFile,
    JSON.stringify({
      agentMode: "",
      enableTerminalSandbox: true,
      allowNonWorkspaceAccess: false,
      disableSlashCommands: true,
      toolPermission: "strict",
      permissions: { deny: ["write_file(*)", "command(*)", "read_url(*)", "execute_url(*)"] },
    }),
    { mode: 0o600 },
  )
  writeFileSync(schemaFile, JSON.stringify(req.schema), { mode: 0o600 })

  const args = [
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--disable-slash-commands",
    "--sandbox",
    "--settings", settingsFile,
    "--model", req.model,
    "--json-schema", schemaFile,
  ]
  if (req.effort && req.effort !== "ultra" && req.effort !== "persistent") args.push("--effort", req.effort)

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), req.timeoutMs)
  const state = new AgyRunState()
  let lastUsage: { input_tokens?: number; output_tokens?: number; thinking_tokens?: number; cache_read_tokens?: number } | undefined
  try {
    const cleanEnv: Record<string, string> = {}
    for (const [k, v] of Object.entries(req.env)) if (v !== undefined) cleanEnv[k] = v
    await runAgyProcess(
      binary,
      args,
      `${JSON.stringify({ event: "user", message: { content: req.prompt } })}\n`,
      req.cwd,
      cleanEnv,
      (ev) => {
        state.apply(ev)
        if (ev.event === "result" && ev.result?.usage) lastUsage = ev.result.usage
      },
      controller.signal,
    )
    const out = state.outcome(req.price, controller.signal.aborted, true)
    const cost = lastUsage && req.price ? costUsd(lastUsage, req.price) : out.costUsd
    if (out.status !== "success") return { output: null, text: out.finalText, costUsd: cost, error: out.error ?? out.status }
    return { output: out.report ?? extractJson(out.finalText) ?? null, text: out.finalText, costUsd: cost }
  } catch (e) {
    if (controller.signal.aborted) throw new Error(`no answer within ${Math.round(req.timeoutMs / 1000)}s`)
    throw e
  } finally {
    clearTimeout(timer)
    rmSync(scratch, { recursive: true, force: true })
  }
}

/** D75: one read-only Antigravity call returning translated strings as structured JSON. */
export const translate = async (req: TranslateRequest): Promise<TranslateResult> => {
  const schema = {
    type: "object",
    properties: { texts: { type: "array", items: { type: "string" } } },
    required: ["texts"],
    additionalProperties: false,
  }
  const prompt = `You translate an AI company's internal operations text for its human owner. Translate each string into ${req.to}. Keep ticket ids (ENG-1), file paths, commands, code, URLs, product and model names, and numbers exactly as they are. Keep the register plain and terse; keep list structure and line breaks. Return the translations in the same order, one per input, nothing else. Do not call any tools.\n\n${JSON.stringify(req.texts)}`
  const r = await oneShot({
    model: req.model,
    prompt,
    schema,
    cwd: req.cwd,
    env: req.env,
    timeoutMs: req.timeoutMs,
    ...(req.price ? { price: req.price } : {}),
  })
  if (r.error) return { texts: [], costUsd: r.costUsd, error: `translate: ${r.error}` }
  const out = (r.output as { texts?: unknown } | null)?.texts
  return { texts: Array.isArray(out) ? out : [], costUsd: r.costUsd }
}

/** D82: one read-only Antigravity call answering an Operator question as structured JSON. */
export const ask = async (req: AskRequest): Promise<AskResult> => {
  const prompt = `${req.system}\n\nAnswer from the text below only; run no commands, call no tools, and read no files.\n\n${req.prompt}`
  try {
    const r = await oneShot({
      model: req.model,
      ...(req.effort ? { effort: req.effort } : {}),
      prompt,
      schema: req.schema,
      cwd: req.cwd,
      env: req.env,
      timeoutMs: req.timeoutMs,
      ...(req.price ? { price: req.price } : {}),
    })
    if (r.error) return { output: null, costUsd: r.costUsd, error: `ask: ${r.error}` }
    return { output: r.output, costUsd: r.costUsd }
  } catch (e) {
    throw new Error(`ask: ${e instanceof Error ? e.message : String(e)}`)
  }
}

export const engine: Engine = {
  id: "agy",
  capabilities,
  run,
  probe,
  loginStatus,
  quota,
  translate,
  ask,
  client: () => {
    try {
      const b = resolveAgyBinary()
      return { package: "agy", version: b.version, from: "adapter" }
    } catch {
      return { package: "agy", version: undefined, from: "adapter" }
    }
  },
  models: () => models(),
}

export { type AgyBinary, agyVersion, resolveAgyBinary } from "./binary.ts"
export { AGY_DISALLOWED_TOOLS, AGY_SHELL_TOOLS, AGY_WEB_TOOLS, AGY_WRITE_TOOLS, agyHooksConfig, agyHookScript, agyMcpConfig, agySettings, toAgyOptions } from "./options.ts"
export { AgyRunState, costUsd, extractJson } from "./outcome.ts"

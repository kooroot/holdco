/**
 * Model defaults, one table (docs/design/02-config.md "Model defaults"). Presets are generated from
 * it, `holdco roles preset <mode>` applies it, and the Operator overrides any cell in `company.yaml`.
 *
 * Five slots cover every role kind:
 *   executive  CEO (and COO when on the same engine)      strategy, allocation, proposals
 *   producer   department seniors, Improvement             planning, integration, review
 *   judge      Verification                               must differ from every producer (Constitution 3.4)
 *   worker     junior_worker                              cheap, isolated execution
 *   reader     junior_reader                              cheapest; parallel reading
 *
 * Model names:
 *   • Claude aliases are resolved by Claude Code (`opus`, `sonnet`, `haiku`, `fable`).
 *   • Codex ids come from the client's catalog (`codex debug models` + `~/.codex/models_cache.json`)
 *     plus `EXAMPLE_PRICES` (including `gpt-6.3-astra`).
 *   • Antigravity (`agy`) ids come from the Operator's subscription (`agy models`), falling back to
 *     `AGY_FALLBACK_MODELS` when the CLI cannot be queried.
 *
 * The defaults are models the client the adapter ships with can run (a test holds this). A company
 * on an older client is told which model needs a newer one (CODEX_MIN_CLIENT) instead of being
 * handed it.
 */
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import * as NodePath from "node:path"
import { versionAtLeast } from "../engine/client.ts"
import { type CompanyConfig, ENGINE_IDS, type EngineId, type Price, type RoleAssignment } from "./company.ts"

export { versionAtLeast }

export type Slot = "executive" | "producer" | "judge" | "worker" | "reader"

export const MODEL_DEFAULTS: Readonly<Record<EngineId, Readonly<Record<Slot, RoleAssignment>>>> = {
  claude: {
    executive: { engine: "claude", model: "opus" },
    producer: { engine: "claude", model: "opus" },
    judge: { engine: "claude", model: "fable" },
    worker: { engine: "claude", model: "sonnet" },
    reader: { engine: "claude", model: "haiku" },
  },
  codex: {
    executive: { engine: "codex", model: "gpt-6.2-sol", effort: "high" },
    producer: { engine: "codex", model: "gpt-6.2-sol", effort: "high" },
    judge: { engine: "codex", model: "gpt-6.2-astra", effort: "high" },
    worker: { engine: "codex", model: "gpt-6.2-sol", effort: "medium" },
    reader: { engine: "codex", model: "gpt-6-luna", effort: "low" },
  },
  agy: {
    executive: { engine: "agy", model: "gemini-4-neon-high" },
    producer: { engine: "agy", model: "gemini-4-neon-high" },
    judge: { engine: "agy", model: "claude-opus-5-5-high" },
    worker: { engine: "agy", model: "gemini-4-carbon-high" },
    reader: { engine: "agy", model: "gemini-4-carbon-low" },
  },
}

/**
 * Codex list prices, USD per million tokens, standard tier (≤272K input), read from OpenAI's pricing
 * page (developers.openai.com/api/docs/pricing) on 2026-12-14. Re-check when OpenAI announces a change;
 * `holdco models prices` prints these. This table is also the baseline list of Codex models the kernel
 * offers alongside models dynamically discovered from Codex's catalog (`~/.codex/models_cache.json`).
 */
export const EXAMPLE_PRICES = {
  "gpt-6.3-astra": { input_per_mtok: 8, cached_input_per_mtok: 0.4, output_per_mtok: 40 },
  "gpt-6.2-astra": { input_per_mtok: 8, cached_input_per_mtok: 0.4, output_per_mtok: 40 },
  "gpt-6.2-sol": { input_per_mtok: 2, cached_input_per_mtok: 0.1, output_per_mtok: 10 },
  "gpt-6-astra": { input_per_mtok: 10, cached_input_per_mtok: 1, output_per_mtok: 50 },
  "gpt-6.1-sol": { input_per_mtok: 2, cached_input_per_mtok: 0.1, output_per_mtok: 10 },
  "gpt-6.1-terra": { input_per_mtok: 1, cached_input_per_mtok: 0.05, output_per_mtok: 5 },
  "gpt-6-sol": { input_per_mtok: 2, cached_input_per_mtok: 0.2, output_per_mtok: 10 },
  "gpt-6-luna": { input_per_mtok: 0.1, cached_input_per_mtok: 0.01, output_per_mtok: 0.5 },
} as const
export const PRICES_CHECKED_ON = "2026-12-14"

/** Fallback Antigravity subscription models when `agy models` cannot be queried on this host. */
export const AGY_FALLBACK_MODELS: ReadonlyArray<string> = [
  "gemini-4-neon-high",
  "gemini-4-neon-xhigh",
  "gemini-4-neon-medium",
  "gemini-4-neon-low",
  "gemini-4-carbon-high",
  "gemini-4-carbon-medium",
  "gemini-4-carbon-low",
  "gemini-4-hydrogen-high",
  "gemini-4-hydrogen-xhigh",
  "gemini-4-hydrogen-medium",
  "gemini-4-hydrogen-low",
  "gemini-pro-orchestrator-neon",
  "gemini-pro-orchestrator",
  "gemini-pro-orchestrator-argon",
  "claude-opus-5-5-high",
  "claude-opus-5-5-medium",
  "claude-opus-5-5-low",
  "claude-sonnet-5-5-high",
  "claude-sonnet-5-5-medium",
  "claude-sonnet-5-5-low",
]

/**
 * The oldest Codex client that runs a model: `minimal_client_version` in the Codex model catalog.
 * Only models that need more than the client this kernel was verified against are listed.
 */
export const CODEX_MIN_CLIENT: Readonly<Record<string, string>> = {
  "gpt-6.2-astra": "0.166.0",
  "gpt-6.2-sol": "0.166.0",
}

/**
 * Why the installed Codex client cannot run a model, or undefined when it can. An unknown client
 * version (the adapter is not installed where the kernel looked) refuses nothing.
 */
export const codexClientGap = (model: string, client: string | undefined): string | undefined => {
  const need = CODEX_MIN_CLIENT[model]
  if (need === undefined || client === undefined || versionAtLeast(client, need)) return undefined
  return `${model} needs Codex client ${need} or later; this company has ${client} (holdco engines update codex, or Settings → Engines in the dashboard)`
}

/**
 * Read visible Codex model slugs from `~/.codex/models_cache.json` (which Codex refreshes from the
 * server when new models like `gpt-6.3-astra` launch). Returns empty when absent or unreadable.
 */
export const readCodexCachedModels = (env: Record<string, string | undefined> = process.env): Array<string> => {
  const home = env["CODEX_HOME"] ?? NodePath.join(env["HOME"] ?? homedir(), ".codex")
  const file = NodePath.join(home, "models_cache.json")
  if (!existsSync(file)) return []
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as {
      models?: ReadonlyArray<{ slug?: string; visibility?: string }>
    }
    return [...new Set((parsed.models ?? []).filter((m) => typeof m.slug === "string" && m.visibility === "list").map((m) => m.slug as string))]
  } catch {
    return []
  }
}

const agyDiscoveryCache = new Map<string, { at: number; models: ReadonlyArray<string> }>()
const AGY_DISCOVERY_TTL_MS = 5 * 60_000

const findAgyBin = (env: Record<string, string | undefined>): string | undefined => {
  const isFile = (p: string) => {
    try { return existsSync(p) && statSync(p).isFile() } catch { return false }
  }
  const override = env["AGY_BIN"]
  if (override && isFile(override)) return override
  const home = env["HOME"] ?? homedir()
  const exe = process.platform === "win32" ? "agy.exe" : "agy"
  const dirs = (env["PATH"] ?? "").split(":").filter(Boolean)
  for (const p of [...dirs.map((d) => NodePath.join(d, exe)), NodePath.join(home, ".local", "bin", exe), `/opt/homebrew/bin/${exe}`, `/usr/local/bin/${exe}`]) {
    if (isFile(p)) return p
  }
  return undefined
}

/**
 * Query live subscription models from `agy models`, cached briefly so dashboard polling stays instant.
 * Returns empty when `agy` is unavailable or not signed in.
 */
export const discoverAgyModels = (env: Record<string, string | undefined> = process.env): ReadonlyArray<string> => {
  const bin = findAgyBin(env)
  if (!bin) return []
  const now = Date.now()
  const cached = agyDiscoveryCache.get(bin)
  if (cached && now - cached.at < AGY_DISCOVERY_TTL_MS) return cached.models
  const r = spawnSync(bin, ["models"], { encoding: "utf8", timeout: 15_000, env: env as NodeJS.ProcessEnv })
  if (r.status !== 0) return cached?.models ?? []
  const cleaned = (r.stdout ?? "")
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
    .split("\n")
    .map((l) => (l.includes("\r") ? (l.split("\r").at(-1) ?? "") : l))
  const seen = new Set<string>()
  const out: Array<string> = []
  for (const line of cleaned) {
    const trimmed = line.trim()
    if (!trimmed || /^Fetching available models/i.test(trimmed) || /^Available models/i.test(trimmed)) continue
    const m = /^([a-z0-9][a-z0-9._-]{2,})(?:\t.*|\s{2,}.*)?$/i.exec(trimmed)
    if (!m) continue
    const id = m[1] as string
    if (seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  if (out.length > 0) agyDiscoveryCache.set(bin, { at: now, models: out })
  return out.length > 0 ? out : (cached?.models ?? [])
}

/** The Codex models to offer: the ones `company.yaml` prices, then any dynamically discovered catalog models, then the kernel's table. */
export const codexModels = (prices: Readonly<Record<string, unknown>>, discovered: ReadonlyArray<string> = []): Array<string> =>
  [...new Set([...Object.keys(prices), ...discovered, ...Object.keys(EXAMPLE_PRICES)])]

/** The Antigravity (`agy`) models to offer: live subscription models when discovered, then configured/fallback entries. */
export const agyModels = (discovered: ReadonlyArray<string> = [], configured: ReadonlyArray<string> = []): Array<string> =>
  discovered.length > 0
    ? [...new Set([...discovered, ...configured])]
    : [...new Set([...configured, ...AGY_FALLBACK_MODELS])]

/** Estimate a fallback list price for a dynamically discovered Codex model not yet in EXAMPLE_PRICES. */
export const inferCodexPrice = (model: string): Price => {
  if (/astra/i.test(model)) return EXAMPLE_PRICES["gpt-6.3-astra"]
  if (/luna/i.test(model)) return EXAMPLE_PRICES["gpt-6-luna"]
  if (/terra/i.test(model)) return EXAMPLE_PRICES["gpt-6.1-terra"]
  return EXAMPLE_PRICES["gpt-6.2-sol"]
}

/**
 * `engines` with a price added for a Codex model the company has no price for yet, so a model the
 * kernel knows (from `EXAMPLE_PRICES`, or dynamically discovered from Codex's catalog) can be
 * assigned without editing `company.yaml` by hand. An unrecognized model is left alone: the config
 * rule then refuses the assignment (its spend could not be metered).
 */
export const withTablePrice = (
  engines: CompanyConfig["engines"],
  a: RoleAssignment,
  discovered: ReadonlyArray<string> = [],
): CompanyConfig["engines"] => {
  const codex = engines.codex
  if (a.engine !== "codex" || codex === undefined || codex.prices[a.model] !== undefined) return engines
  const known: Price | undefined = EXAMPLE_PRICES[a.model as keyof typeof EXAMPLE_PRICES] ?? (discovered.includes(a.model) ? inferCodexPrice(a.model) : undefined)
  if (known === undefined) return engines
  return { ...engines, codex: { ...codex, prices: { ...codex.prices, [a.model]: known } } }
}

/** How the roles are split across engines. */
export type ModelMode = "claude" | "codex" | "agy" | "dual" | "all"
export const MODEL_MODES: ReadonlyArray<ModelMode> = ["claude", "codex", "agy", "dual", "all"]

export interface RolesBlock {
  [key: string]: RoleAssignment | undefined
  ceo?: RoleAssignment
  coo?: RoleAssignment
  senior: RoleAssignment
  verification: RoleAssignment
  improvement?: RoleAssignment
  junior_worker?: RoleAssignment
  junior_reader?: RoleAssignment
}

/**
 * The default `roles` block for a mode.
 *   claude  everything on Claude; the judge is a different Claude model (fable)
 *   codex   everything on Codex; the judge is a different Codex model
 *   agy     everything on Antigravity CLI subscription; Gemini produces, Claude Opus judges
 *   dual    producers and CEO on Claude; COO and judge on Codex (independence across providers)
 *   all     Claude, Codex, and Antigravity configured together (Claude CEO/seniors, Codex judge, Antigravity COO/workers)
 */
export const defaultRoles = (mode: ModelMode, opts: { coo: boolean; improvement: boolean; juniors: boolean }): RolesBlock => {
  const c = MODEL_DEFAULTS.claude
  const x = MODEL_DEFAULTS.codex
  const g = MODEL_DEFAULTS.agy
  const base: RolesBlock =
    mode === "claude"
      ? { ceo: c.executive, ...(opts.coo ? { coo: { engine: "claude", model: "sonnet" } } : {}), senior: c.producer, verification: c.judge, improvement: c.producer, junior_worker: c.worker, junior_reader: c.reader }
      : mode === "codex"
        ? { ceo: x.executive, ...(opts.coo ? { coo: x.judge } : {}), senior: x.producer, verification: x.judge, improvement: x.producer, junior_worker: x.worker, junior_reader: x.reader }
        : mode === "agy"
          ? { ceo: g.executive, ...(opts.coo ? { coo: g.judge } : {}), senior: g.producer, verification: g.judge, improvement: g.producer, junior_worker: g.worker, junior_reader: g.reader }
          : mode === "all"
            ? { ceo: c.executive, ...(opts.coo ? { coo: g.executive } : {}), senior: c.producer, verification: x.judge, improvement: c.producer, junior_worker: g.worker, junior_reader: g.reader }
            : { ceo: c.executive, ...(opts.coo ? { coo: x.executive } : {}), senior: c.producer, verification: x.judge, improvement: c.producer, junior_worker: c.worker, junior_reader: c.reader }
  if (!opts.improvement) delete base.improvement
  if (!opts.juniors) {
    delete base.junior_worker
    delete base.junior_reader
  }
  return base
}

/** Parse `engine:model[:effort]`. */
export const parseAssignment = (s: string): RoleAssignment => {
  const [engine, model, effort] = s.split(":")
  if (!(ENGINE_IDS as ReadonlyArray<string>).includes(engine ?? "") || !model) throw new Error(`expected engine:model[:effort], got '${s}'`)
  if (effort !== undefined && !["low", "medium", "high", "xhigh", "max", "ultra", "persistent"].includes(effort)) throw new Error(`unknown effort '${effort}'`)
  const e = effort as RoleAssignment["effort"]
  return e === undefined ? { engine: engine as EngineId, model } : { engine: engine as EngineId, model, effort: e }
}

export const formatAssignment = (a: RoleAssignment): string => `${a.engine}:${a.model}${a.effort ? `:${a.effort}` : ""}`

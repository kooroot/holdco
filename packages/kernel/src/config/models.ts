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
 * Model names: Claude aliases are resolved by Claude Code (`opus`, `sonnet`, `haiku`, `fable`).
 * Codex ids are the ones the client's own catalog lists (`codex debug models`): CLI 0.164.0 listed
 * gpt-6-astra, gpt-6.1-sol, gpt-6-sol, gpt-6-luna; CLI 0.174.0 (2026-12-08) adds gpt-6.2-sol,
 * gpt-6.2-astra and gpt-6.1-terra. No session has run on the 6.2 models from this kernel.
 *
 * The defaults are models the client the adapter ships with can run (a test holds this). A company
 * on an older client is told which model needs a newer one (CODEX_MIN_CLIENT) instead of being
 * handed it.
 */
import { versionAtLeast } from "../engine/client.ts"
import type { CompanyConfig, EngineId, RoleAssignment } from "./company.ts"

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
}

/**
 * Codex list prices, USD per million tokens, standard tier (≤272K input), read from OpenAI's pricing
 * page (developers.openai.com/api/docs/pricing) on 2026-12-08. Re-check when OpenAI announces a change;
 * `holdco models prices` prints these. This table is also the list of Codex models the kernel offers:
 * a model in it can be chosen without a price in `company.yaml` (the price is copied in on choosing it).
 */
export const EXAMPLE_PRICES = {
  "gpt-6.2-astra": { input_per_mtok: 8, cached_input_per_mtok: 0.4, output_per_mtok: 40 },
  "gpt-6.2-sol": { input_per_mtok: 2, cached_input_per_mtok: 0.1, output_per_mtok: 10 },
  "gpt-6-astra": { input_per_mtok: 10, cached_input_per_mtok: 1, output_per_mtok: 50 },
  "gpt-6.1-sol": { input_per_mtok: 2, cached_input_per_mtok: 0.1, output_per_mtok: 10 },
  "gpt-6.1-terra": { input_per_mtok: 1, cached_input_per_mtok: 0.05, output_per_mtok: 5 },
  "gpt-6-sol": { input_per_mtok: 2, cached_input_per_mtok: 0.2, output_per_mtok: 10 },
  "gpt-6-luna": { input_per_mtok: 0.1, cached_input_per_mtok: 0.01, output_per_mtok: 0.5 },
} as const
export const PRICES_CHECKED_ON = "2026-12-08"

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

/** The Codex models to offer: the ones `company.yaml` prices, then the kernel's table. */
export const codexModels = (prices: Readonly<Record<string, unknown>>): Array<string> => [...new Set([...Object.keys(prices), ...Object.keys(EXAMPLE_PRICES)])]

/**
 * `engines` with the table's price added for a Codex model the company has no price for yet, so a
 * model the kernel knows can be assigned without editing `company.yaml` by hand. A model in neither
 * place is left alone: the config rule then refuses the assignment (its spend could not be metered).
 */
export const withTablePrice = (engines: CompanyConfig["engines"], a: RoleAssignment): CompanyConfig["engines"] => {
  const codex = engines.codex
  const known = EXAMPLE_PRICES[a.model as keyof typeof EXAMPLE_PRICES]
  if (a.engine !== "codex" || codex === undefined || known === undefined || codex.prices[a.model] !== undefined) return engines
  return { ...engines, codex: { ...codex, prices: { ...codex.prices, [a.model]: known } } }
}

/** How the roles are split across engines. */
export type ModelMode = "claude" | "codex" | "dual"
export const MODEL_MODES: ReadonlyArray<ModelMode> = ["claude", "codex", "dual"]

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
 *   dual    producers and CEO on Claude; COO and judge on Codex, so the second key and the
 *           judge fail differently from what they check (independence across providers)
 */
export const defaultRoles = (mode: ModelMode, opts: { coo: boolean; improvement: boolean; juniors: boolean }): RolesBlock => {
  const c = MODEL_DEFAULTS.claude
  const x = MODEL_DEFAULTS.codex
  const base: RolesBlock =
    mode === "claude"
      ? { ceo: c.executive, ...(opts.coo ? { coo: { engine: "claude", model: "sonnet" } } : {}), senior: c.producer, verification: c.judge, improvement: c.producer, junior_worker: c.worker, junior_reader: c.reader }
      : mode === "codex"
        ? { ceo: x.executive, ...(opts.coo ? { coo: x.judge } : {}), senior: x.producer, verification: x.judge, improvement: x.producer, junior_worker: x.worker, junior_reader: x.reader }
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
  if ((engine !== "claude" && engine !== "codex") || !model) throw new Error(`expected engine:model[:effort], got '${s}'`)
  if (effort !== undefined && !["low", "medium", "high", "xhigh", "max", "ultra"].includes(effort)) throw new Error(`unknown effort '${effort}'`)
  const e = effort as RoleAssignment["effort"]
  return e === undefined ? { engine, model } : { engine, model, effort: e }
}

export const formatAssignment = (a: RoleAssignment): string => `${a.engine}:${a.model}${a.effort ? `:${a.effort}` : ""}`

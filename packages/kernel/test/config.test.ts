/** company.yaml: every preset assembles; every composition rule and kernel floor rejects what it should. */
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import * as NodePath from "node:path"
import { Exit, Schema } from "effect"
import { assignmentFor, CompanyConfig, durationMs, MAX_TIMER_MS, timerMs } from "../src/config/company.ts"
import { effectiveTier, UnknownAction } from "../src/policy/tiers.ts"
import { assemble } from "../src/scaffold/assemble.ts"
import { loadPreset, presetNames } from "../src/scaffold/templates.ts"
import { agyModels, CODEX_MIN_CLIENT, codexClientGap, codexModels, defaultRoles, EXAMPLE_PRICES, formatAssignment, MODEL_DEFAULTS, parseAssignment, versionAtLeast, withTablePrice } from "../src/config/models.ts"

const STRICT = { errors: "all", onExcessProperty: "error" } as const
const build = (preset: string): any => {
  const r = assemble(loadPreset(preset))
  if (!r.ok) throw new Error(r.errors.join("\n"))
  return structuredClone(r.config)
}
const message = (u: unknown): string => {
  const exit = Schema.decodeUnknownExit(CompanyConfig, STRICT)(u)
  return Exit.isFailure(exit) ? String(exit.cause) : ""
}
const action = (c: any, id: string) => c.actions.find((a: any) => a.id === id)

describe("presets", () => {
  for (const p of presetNames()) test(`${p} assembles and validates`, () => expect(message(build(p))).toBe(""))
})

describe("role assignments", () => {
  const full = Schema.decodeUnknownSync(CompanyConfig)(build("full"))
  test("seniors honor by_department", () => expect(assignmentFor(full, "senior", "gtm")).toEqual({ engine: "claude", model: "sonnet" }))
  test("seniors fall back to the default", () => expect(assignmentFor(full, "senior", "engineering").model).toBe("opus"))
  test("the COO runs on Codex in the full preset", () => expect(assignmentFor(full, "coo").engine).toBe("codex"))
})

describe("effective tier", () => {
  const f = Schema.decodeUnknownSync(CompanyConfig)(build("full"))
  const s = Schema.decodeUnknownSync(CompanyConfig)(build("solo-dev"))
  test("T1 stays T1", () => expect(effectiveTier(f, "content.publish.company")).toBe("T1"))
  test("T2 stays T2 with a COO", () => expect(effectiveTier(f, "code.merge.app")).toBe("T2"))
  test("T2 becomes T3 without a COO", () => expect(effectiveTier(s, "code.merge.app")).toBe("T3"))
  test("a demotion tightens one step", () => expect(effectiveTier(f, "code.branch", 1)).toBe("T1"))
  test("demotion into T2 without a COO lands on T3", () => expect(effectiveTier(s, "code.branch", 2)).toBe("T3"))
  test("demotions saturate at T3", () => expect(effectiveTier(f, "code.branch", 9)).toBe("T3"))
  test("unknown action throws", () => expect(() => effectiveTier(f, "nope.nope")).toThrow(UnknownAction))
})

type Mutation = readonly [name: string, mutate: (c: any) => void, expected: string]

const rejections: ReadonlyArray<Mutation> = [
  ["no producing department", (c) => { c.modules.departments = [] }, "at least 1"],
  ["reserved department name", (c) => { c.modules.departments.push("verification") }, "reserved"],
  ["COO identical to the CEO", (c) => { c.roles.coo = { ...c.roles.ceo } }, "roles.coo must differ"],
  ["judge identical to the seniors", (c) => { c.roles.verification = { ...c.roles.senior } }, "roles.senior"],
  ["judge identical to the junior workers", (c) => { c.roles.verification = { ...c.roles.junior_worker } }, "roles.junior_worker"],
  ["judge identical to a department override", (c) => { c.roles.verification = { ...c.roles.by_department.gtm } }, "roles.by_department.gtm"],
  ["same model on different engines is independent", (c) => { c.roles.verification = { engine: "claude", model: "gpt-6.2-sol" }; c.roles.senior = { engine: "codex", model: "gpt-6.2-sol", effort: "high" } }, ""],
  ["role on an unconfigured engine", (c) => { delete c.engines.codex }, "engine 'codex' is not configured"],
  ["api_key auth without auth_env", (c) => { c.engines.codex = { auth: "api_key", prices: c.engines.codex.prices } }, "auth_env is required"],
  ["subscription auth needs no auth_env", (c) => { c.engines.claude = { auth: "subscription" } }, ""],
  ["codex model without a price", (c) => { c.roles.coo = { engine: "codex", model: "gpt-unknown" } }, "no price for codex model 'gpt-unknown'"],
  ["COO enabled without a role", (c) => { delete c.roles.coo }, "roles.coo is required"],
  ["Improvement enabled without a role", (c) => { delete c.roles.improvement }, "roles.improvement is required"],
  ["juniors enabled without roles", (c) => { delete c.roles.junior_reader }, "junior_reader are required"],
  ["override for a disabled department", (c) => { c.roles.by_department.legal = { engine: "claude", model: "haiku" } }, "roles.by_department.legal"],
  ["unknown effort level", (c) => { c.roles.ceo.effort = "turbo" }, "Expected"],
  ["ultra effort on a Claude role", (c) => { c.roles.ceo.effort = "ultra" }, "exists only on codex"],
  ["ultra effort on a Codex role", (c) => { c.roles.coo.effort = "ultra" }, ""],
  ["persistent effort on a Claude role", (c) => { c.roles.ceo.effort = "persistent" }, "exists only on codex"],
  ["persistent effort on a Codex role", (c) => { c.roles.coo.effort = "persistent" }, ""],
  ["agy engine defaults to subscription without auth_env or prices", (c) => { c.engines.agy = {}; c.roles.coo = { engine: "agy", model: "gemini-4-neon-high" } }, ""],
  ["COO without canaries", (c) => { c.policy.executive.canary_rate = 0 }, "canary_rate"],
  ["session cap above monthly", (c) => { c.budget.session_max_usd = 1000 }, "session_max_usd"],
  ["share for a disabled department", (c) => { c.budget.shares.legal = 0.01; c.budget.shares.engineering -= 0.01 }, "not an enabled spender"],
  ["enabled department without a share", (c) => { delete c.budget.shares.research }, "budget.shares.research"],
  ["shares over 100%", (c) => { c.budget.shares.engineering = 0.9 }, "sum to at most 1"],
  ["duplicate project id", (c) => { c.projects.push({ ...c.projects[0], share: 0 }) }, "duplicate id"],
  ["experiment without kill criteria", (c) => { delete c.projects[1].kill_criteria }, "kill_criteria"],
  ["demotion threshold above graduation", (c) => { c.policy.graduation.demotion_agreement = 0.97 }, "demotion_agreement"],
  ["action owned by a disabled department", (c) => { c.actions.push({ id: "legal.review", department: "legal", tier: "T3", gates: [], graduation: "never" }) }, "is not enabled"],
  ["T0 without an evaluator", (c) => { delete action(c, "research.report").evaluator }, "cannot be below T2"],
  ["T1 without envelope or gates", (c) => { const a = action(c, "research.paid-source"); delete a.envelope; a.gates = [] }, "envelope or at least one gate"],
  ["unknown envelope", (c) => { action(c, "research.paid-source").envelope = "missing" }, "unknown envelope"],
  ["reserved namespace below T3", (c) => { c.actions.push({ id: "operator.tweet", department: "gtm", tier: "T1", evaluator: "gtm.md#post", gates: ["x"], graduation: "auto" }) }, "reserved namespace"],
  ["audit sample below kernel floor", (c) => { c.policy.audit.weekly_sample = 2 }, "greater than or equal to 3"],
  ["graduation agreement below kernel floor", (c) => { c.policy.graduation.agreement = 0.7; c.policy.graduation.demotion_agreement = 0.5 }, "between 0.8 and 1"],
  ["graduation samples below kernel floor", (c) => { c.policy.graduation.samples = 4 }, "greater than or equal to 5"],
  ["no alert channel", (c) => { c.alerts.channels = [] }, "at least 1"],
  ["secret value instead of env var name", (c) => { c.alerts.channels[0].bot_token_env = "123:abc-secret" }, "environment variable name"],
  ["unknown time zone", (c) => { c.company.timezone = "Mars/Olympus" }, "unknown IANA time zone"],
  ["malformed duration", (c) => { c.runtime.tick = "10x" }, "a duration like"],
  ["unknown key", (c) => { c.runtime.sandbox = "off" }, "excess property"],
]

describe("rejections", () => {
  for (const [name, mutate, expected] of rejections) {
    test(name, () => {
      const c = build("full")
      mutate(c)
      if (expected === "") expect(message(c)).toBe("")
      else expect(message(c)).toContain(expected)
    })
  }
})

describe("durationMs", () => {
  test("parses each unit", () => {
    expect(durationMs("30s")).toBe(30_000)
    expect(durationMs("15m")).toBe(900_000)
    expect(durationMs("24h")).toBe(86_400_000)
    expect(durationMs("3d")).toBe(259_200_000)
    expect(durationMs("25d")).toBeGreaterThan(MAX_TIMER_MS) // would overflow setTimeout
    expect(timerMs("25d")).toBe(MAX_TIMER_MS)
    expect(timerMs("30s")).toBe(30_000)
  })
})

describe("model defaults are the single source of truth", () => {
  const strip = (r: Record<string, unknown>) => Object.fromEntries(Object.entries(r).filter(([k]) => k !== "by_department"))
  test("solo-dev = claude defaults", () => expect(strip(loadPreset("solo-dev").roles as Record<string, unknown>)).toEqual(defaultRoles("claude", { coo: false, improvement: false, juniors: true })))
  test("solo-codex = codex defaults", () => expect(strip(loadPreset("solo-codex").roles as Record<string, unknown>)).toEqual(defaultRoles("codex", { coo: false, improvement: false, juniors: true })))
  test("full = dual defaults", () => expect(strip(loadPreset("full").roles as Record<string, unknown>)).toEqual(defaultRoles("dual", { coo: true, improvement: true, juniors: true })))
  test("every mode's defaults validate with a COO and juniors", () => {
    for (const mode of ["claude", "codex", "agy", "dual", "all"] as const) {
      const c = build("full")
      c.engines.agy = { auth: "subscription" }
      c.roles = { ...defaultRoles(mode, { coo: true, improvement: true, juniors: true }) } as Record<string, unknown>
      expect(message(c)).toBe("")
    }
  })
  test("engine:model:effort round-trips", () => {
    expect(formatAssignment(parseAssignment("codex:gpt-6.1-sol:high"))).toBe("codex:gpt-6.1-sol:high")
    expect(formatAssignment(parseAssignment("codex:gpt-6.3-astra:persistent"))).toBe("codex:gpt-6.3-astra:persistent")
    expect(formatAssignment(parseAssignment("agy:gemini-4-neon-high"))).toBe("agy:gemini-4-neon-high")
  })
})

describe("the Codex model table is what the kernel offers", () => {
  const engines = { claude: {}, codex: { auth: "subscription" as const, prices: { "gpt-6-astra": { input_per_mtok: 9, cached_input_per_mtok: 1, output_per_mtok: 45 }, "my-own": { input_per_mtok: 1, cached_input_per_mtok: 1, output_per_mtok: 1 } } } } as unknown as CompanyConfig["engines"]
  test("a model in the table is offered without a price in company.yaml, after the ones the company prices", () => {
    expect(codexModels(engines.codex!.prices)).toEqual(["gpt-6-astra", "my-own", "gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-sol", "gpt-6-luna"])
    expect(codexModels(engines.codex!.prices, ["gpt-6.4-astra", "gpt-6.3-astra"])).toEqual(["gpt-6-astra", "my-own", "gpt-6.4-astra", "gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-sol", "gpt-6-luna"])
  })
  test("choosing a table or discovered model copies its price in; a price the company set is kept; an unknown model gets none", () => {
    expect(withTablePrice(engines, { engine: "codex", model: "gpt-6.3-astra" }).codex!.prices["gpt-6.3-astra"]).toEqual(EXAMPLE_PRICES["gpt-6.3-astra"])
    expect(withTablePrice(engines, { engine: "codex", model: "gpt-6.2-sol" }).codex!.prices["gpt-6.2-sol"]).toEqual(EXAMPLE_PRICES["gpt-6.2-sol"])
    expect(withTablePrice(engines, { engine: "codex", model: "gpt-6.4-astra" }, ["gpt-6.4-astra"]).codex!.prices["gpt-6.4-astra"]).toEqual(EXAMPLE_PRICES["gpt-6.3-astra"])
    expect(withTablePrice(engines, { engine: "codex", model: "gpt-6-astra" })).toBe(engines)
    expect(withTablePrice(engines, { engine: "codex", model: "gpt-9" })).toBe(engines)
    expect(withTablePrice(engines, { engine: "claude", model: "gpt-6.2-sol" })).toBe(engines)
  })
  test("agy models prefer live subscription models when discovered and fall back otherwise", () => {
    expect(agyModels(["gemini-4-neon-high", "claude-opus-5-5-high"])).toEqual(["gemini-4-neon-high", "claude-opus-5-5-high"])
    expect(agyModels([])).toContain("gemini-4-neon-high")
    expect(agyModels([])).toContain("claude-opus-5-5-high")
  })
  test("a model is refused only when the installed client is known and older than the model needs", () => {
    expect(codexClientGap("gpt-6.2-sol", "0.164.0")).toContain("needs Codex client 0.166.0 or later; this company has 0.164.0")
    expect(codexClientGap("gpt-6.2-astra", "0.165.9")).toBeDefined()
    expect(codexClientGap("gpt-6.2-sol", "0.166.0")).toBeUndefined()
    expect(codexClientGap("gpt-6.2-sol", "0.174.0")).toBeUndefined()
    expect(codexClientGap("gpt-6.2-sol", undefined)).toBeUndefined()
    expect(codexClientGap("gpt-6.1-sol", "0.164.0")).toBeUndefined()
  })
  test("versions compare by number, not by text", () => {
    expect(versionAtLeast("0.1000.0", "0.166.0")).toBe(true)
    expect(versionAtLeast("0.99.0", "0.166.0")).toBe(false)
    expect(versionAtLeast("0.166.0-alpha.3", "0.166.0")).toBe(true)
    expect(versionAtLeast("1.0", "0.166.0")).toBe(true)
  })
  test("every default runs on the client the kernel is built against, and every model with a client floor has a price", () => {
    const built = (JSON.parse(readFileSync(NodePath.join(import.meta.dir, "..", "..", "engine-codex", "package.json"), "utf8")) as { dependencies: Record<string, string> }).dependencies["@openai/codex-sdk"] as string
    for (const a of Object.values(MODEL_DEFAULTS.codex)) {
      expect(codexClientGap(a.model, built)).toBeUndefined()
      expect(EXAMPLE_PRICES[a.model as keyof typeof EXAMPLE_PRICES]).toBeDefined()
    }
    for (const m of Object.keys(CODEX_MIN_CLIENT)) expect(EXAMPLE_PRICES[m as keyof typeof EXAMPLE_PRICES]).toBeDefined()
  })
})

/** Diff-based tiers, graduation proposals, and demotion triggers. */
import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { CompanyConfig } from "../src/config/company.ts"
import { assemble } from "../src/scaffold/assemble.ts"
import { loadPreset } from "../src/scaffold/templates.ts"
import { demotionDue, type Evidence, graduationCheck, type Label } from "../src/policy/graduation.ts"
import { checkEnvelope, costNotice, monthStart, reservation, type Usage } from "../src/policy/envelopes.ts"
import { effectiveTier, tierForChange } from "../src/policy/tiers.ts"

const load = (preset: string) => {
  const r = assemble(loadPreset(preset))
  if (!r.ok) throw new Error(r.errors.join("\n"))
  return Schema.decodeUnknownSync(CompanyConfig)(r.config)
}
const full = load("full")
const minimal = load("solo-dev")

describe("action envelopes (D105)", () => {
  const action = full.actions.find((a) => a.id === "research.paid-source")!
  const e = full.envelopes.find((e) => e.id === action.envelope)!
  const now = Date.UTC(2026, 9, 19)
  const month = monthStart(full, now)
  const row = (amount_usd: number | null, at = now): Usage => ({ at, action: action.id, envelope: e.id, amount_usd })

  test("USD envelopes add charges across actions and use exact decimal boundaries", () => {
    const price = { ...action, max_cost_usd: 10 }
    expect(checkEnvelope(full, price, e, [row(20)], now, month).exceeded).toBe(false)
    expect(checkEnvelope(full, price, e, [row(20), { ...row(20), action: "research.other" }], now, month).exceeded).toBe(true)
    expect(checkEnvelope(full, { ...action, max_cost_usd: 0.2 }, { ...e, limit: 0.3 }, [row(0.1)], now, month).exceeded).toBe(false)
    expect(checkEnvelope(full, price, e, [row(20), row(20, month - 1)], now, month).exceeded).toBe(false)
    expect(checkEnvelope(full, price, { ...e, unit: "count", limit: 1 }, [{ ...row(null), action: "research.other" }], now, month).exceeded).toBe(true)
  })

  test("unknown charges and company-wide spend limits require the Operator", () => {
    const price = { ...action, max_cost_usd: 11 }
    const other = { ...row(190), action: "other.buy", envelope: "other" }
    expect(checkEnvelope(full, action, e, [], now, month).board).toContain("unknown")
    expect(effectiveTier(full, action.id)).toBe("T3")
    expect(costNotice(full, action.id)).toContain("unknown")
    expect(reservation(full, action.id)).toEqual({ envelope: e.id, amount_usd: null })
    expect(checkEnvelope(full, price, e, [{ ...row(null), action: "retired", envelope: "other" }], now, month).board).toContain("previous")
    expect(checkEnvelope(full, price, e, [row(null)], now, month).board).toContain("previous")
    expect(checkEnvelope(full, price, e, [other], now, month).board).toContain("monthly")
    expect(checkEnvelope(full, price, e, [{ ...other, at: month - 1 }], now, month).board).toBeUndefined()
    expect(checkEnvelope(full, { ...action, max_cost_usd: 50.01 }, e, [], now, month).board).toContain("per-action")
    expect(checkEnvelope(full, { ...action, max_cost_usd: 50 }, e, [], now, month).board).toBeUndefined()
    const { envelope: _e, ...withoutEnvelope } = action
    expect(() => Schema.decodeUnknownSync(CompanyConfig)({ ...full, actions: [...full.actions, { ...withoutEnvelope, id: "new.buy", gates: ["verification-approved"], max_cost_usd: 1 }] })).toThrow("max_cost_usd requires a USD envelope")
  })

  test("company month starts at local midnight with the offset in force on the first", () => {
    const cfg = { ...full, company: { ...full.company, timezone: "Australia/Sydney" } }
    expect(monthStart(cfg, now)).toBe(Date.UTC(2026, 8, 30, 14))
    expect(monthStart(cfg, Date.UTC(2026, 9, 31, 13))).toBe(Date.UTC(2026, 9, 31, 13))
    expect(monthStart(full, now)).toBe(Date.UTC(2026, 9, 1))
  })
})

describe("tier for a change", () => {
  test("a project change that touches the paths defining its check is the Operator's to approve (D90)", () => {
    const cfg = { ...full, projects: full.projects.map((p, i) => (i === 0 ? { ...p, checker: ["scripts/check.sh", "acceptance/**"] } : p)) }
    const target = { repo: "project" as const, projectId: cfg.projects[0]!.id }
    expect(tierForChange(cfg, "code.merge.app", target, ["src/a.ts"]).forcedBy).toEqual([])
    expect(tierForChange(cfg, "code.merge.app", target, ["src/a.ts", "acceptance/login.spec.ts"])).toEqual({ tier: "T3", forcedBy: ["acceptance/login.spec.ts"] })
    expect(tierForChange(full, "code.merge.app", target, ["acceptance/login.spec.ts"]).forcedBy).toEqual([]) // no checker declared: as before
  })
  test("ordinary skill change keeps the action tier", () =>
    expect(tierForChange(full, "improvement.merge", { repo: "company" }, [".claude/skills/write-brief/SKILL.md"]).tier).toBe("T1"))
  test("a change touching the judge's charter is T3", () => {
    const r = tierForChange(full, "improvement.merge", { repo: "company" }, ["org/departments/verification.md", "protocols/delegation.md"])
    expect(r.tier).toBe("T3")
    expect(r.forcedBy).toEqual(["org/departments/verification.md"])
  })
  test("a change touching the CEO agent file is T3", () =>
    expect(tierForChange(full, "improvement.merge", { repo: "company" }, [".claude/agents/ceo.md"]).tier).toBe("T3"))
  test("a change touching a locked file is T3", () =>
    expect(tierForChange(full, "improvement.merge", { repo: "company" }, ["evals/rubrics/gtm.md"]).tier).toBe("T3"))
  test("a project merge touching a locked glob is T3", () =>
    expect(tierForChange(full, "code.merge.app", { repo: "project", projectId: "main-product" }, ["contracts/Vault.sol"]).tier).toBe("T3"))
  test("a project merge touching project hooks is T3", () =>
    expect(tierForChange(full, "code.merge.app", { repo: "project", projectId: "side-bet" }, [".claude/settings.json"]).tier).toBe("T3"))
  test("an ordinary project merge keeps its tier", () =>
    expect(tierForChange(full, "code.merge.app", { repo: "project", projectId: "main-product" }, ["src/a.ts"]).tier).toBe("T2"))
  test("D71: a project's min_tier floors every action there; locked paths still force T3", () => {
    const strict = { ...full, projects: full.projects.map((p) => (p.id === "side-bet" ? { ...p, min_tier: "T3" as const } : p)) }
    const r = tierForChange(strict, "code.merge.app", { repo: "project", projectId: "side-bet" }, ["src/a.ts"])
    expect(r.tier).toBe("T3")
    expect(r.forcedBy).toEqual(["project min_tier T3"])
    expect(tierForChange(strict, "code.merge.app", { repo: "project", projectId: "main-product" }, ["src/a.ts"]).tier).toBe("T2")
    const loose = { ...full, projects: full.projects.map((p) => (p.id === "side-bet" ? { ...p, min_tier: "T1" as const } : p)) }
    expect(tierForChange(loose, "code.merge.app", { repo: "project", projectId: "side-bet" }, ["src/a.ts"]).tier).toBe("T2") // a floor never lowers
  })
  test("a change touching a CEO role file is T3", () =>
    expect(tierForChange(full, "improvement.merge", { repo: "company" }, ["org/roles/ceo.md"]).tier).toBe("T3"))
})

const labels = (n: number, agreeing: (i: number) => boolean): Array<Label> =>
  Array.from({ length: n }, (_, i) => ({ agreement: agreeing(i), at: i }))
const clean = (ls: Array<Label>): Evidence => ({ labels: ls, rollbacks: 0, demoted: false, canaryMisses: 0, frozen: false })

describe("graduation", () => {
  test("eligible after enough agreeing labels; proposes one step down", () => {
    const r = graduationCheck(full, "code.merge.app", clean(labels(30, () => true)))
    expect(r).toEqual({ eligible: true, proposedTier: "T1", reasons: [] })
  })
  test("not eligible with too few samples", () =>
    expect(graduationCheck(full, "code.merge.app", clean(labels(25, () => true))).eligible).toBe(false))
  test("a disagreement in the last ten blocks it, even at high overall agreement", () => {
    const r = graduationCheck(full, "code.merge.app", clean(labels(40, (i) => i !== 35)))
    expect(r.eligible).toBe(false)
    expect(r.reasons.join()).toContain("most recent 10")
  })
  test("a rollback blocks it", () =>
    expect(graduationCheck(full, "code.merge.app", { ...clean(labels(30, () => true)), rollbacks: 1 }).eligible).toBe(false))
  test("a missed canary blocks it", () =>
    expect(graduationCheck(full, "code.merge.app", { ...clean(labels(30, () => true)), canaryMisses: 1 }).eligible).toBe(false))
  test("frozen graduation blocks it", () =>
    expect(graduationCheck(full, "code.merge.app", { ...clean(labels(30, () => true)), frozen: true }).eligible).toBe(false))
  test("graduation: never blocks it", () =>
    expect(graduationCheck(full, "code.merge.critical", clean(labels(50, () => true))).eligible).toBe(false))
  test("auto_graduation off blocks it", () =>
    expect(graduationCheck(minimal, "code.merge.app", clean(labels(50, () => true))).reasons).toContain("auto_graduation is off"))
})

describe("demotion", () => {
  test("due when the window falls below the threshold", () =>
    expect(demotionDue(full, labels(20, (i) => i % 4 !== 0))).toBe(true))
  test("not due when agreement holds", () => expect(demotionDue(full, labels(20, (i) => i !== 3))).toBe(false))
  test("not due before the window fills", () => expect(demotionDue(full, labels(10, () => false))).toBe(false))
})

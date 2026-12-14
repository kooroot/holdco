/** Scaffolding: every preset produces a valid company repository; templates and generated files stay consistent. */
import { afterAll, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as NodePath from "node:path"
import { spawnSync } from "node:child_process"
import { Exit, Schema } from "effect"
import { CompanyConfig } from "../src/config/company.ts"
import { compensations } from "../src/engine/compensation.ts"
import { parseRole, RoleFileError } from "../src/engine/roles.ts"
import { Proposal } from "../src/protocol/approval.ts"
import { scaffold } from "../src/scaffold/scaffold.ts"
import { BUILTIN_DEPARTMENTS, presetNames, TEMPLATES_ROOT } from "../src/scaffold/templates.ts"
import { readCanaries } from "../src/supervisor/canaries.ts"
import { forSession, Org } from "../src/supervisor/org.ts"

const base = mkdtempSync(NodePath.join(tmpdir(), "holdco-scaffold-"))
afterAll(() => rmSync(base, { recursive: true, force: true }))
const CLI = NodePath.resolve(import.meta.dir, "..", "src", "cli.ts")

describe("init from every preset", () => {
  for (const preset of presetNames()) {
    test(preset, () => {
      const dir = NodePath.join(base, preset)
      const r = scaffold({ dir, preset, github: "operator", kernelVersion: "0.0.0-test" })
      const yaml = Bun.YAML.parse(readFileSync(NodePath.join(dir, "company.yaml"), "utf8"))
      expect(Exit.isSuccess(Schema.decodeUnknownExit(CompanyConfig, { onExcessProperty: "error" })(yaml))).toBe(true)
      expect(existsSync(NodePath.join(dir, "module.yaml"))).toBe(false)
      for (const f of ["AGENTS.md", "CLAUDE.md", "CONSTITUTION.md", ".claude/settings.json", ".codex/hooks.json", "org/roles/verification-senior.md", "control/interrupts.json"]) {
        expect(existsSync(NodePath.join(dir, f))).toBe(true)
      }
      for (const d of BUILTIN_DEPARTMENTS) {
        expect(existsSync(NodePath.join(dir, "org", "departments", `${d}.md`))).toBe(r.config.modules.departments.includes(d))
      }
      expect(existsSync(NodePath.join(dir, "org", "coo.md"))).toBe(r.config.modules.executive === "ceo+coo")
      if (r.config.modules.executive === "ceo+coo") {
        const pool = readCanaries(dir, r.config)
        expect(pool.invalid).toEqual([])
        expect(pool.valid.length).toBeGreaterThanOrEqual(3)
      }
      expect(readFileSync(NodePath.join(dir, ".github", "CODEOWNERS"), "utf8")).not.toContain("@OPERATOR")
      expect(spawnSync("git", ["tag"], { cwd: dir, encoding: "utf8" }).stdout.trim()).toBe("r0")
      const pkg = JSON.parse(readFileSync(NodePath.join(dir, "package.json"), "utf8"))
      for (const e of Object.keys(r.config.engines)) expect(pkg.dependencies[`@holdco/engine-${e}`]).toBe("0.0.0-test")
    })
  }
  test("refuses a non-empty directory", () => {
    expect(() => scaffold({ dir: NodePath.join(base, presetNames()[0] as string), preset: "solo-dev", kernelVersion: "x" })).toThrow("not empty")
  })
})

describe("autonomy (D62)", () => {
  test("autonomous: code merges start at T1, graduation and audit thresholds drop, Improvement is not gated on labels; T3 and fixed actions keep their tier", () => {
    const dir = NodePath.join(base, "auto-co")
    const r = scaffold({ dir, preset: "full", github: "t", kernelVersion: "0.0.0-test", git: false, autonomy: "autonomous" })
    const tier = (id: string) => r.config.actions.find((a) => a.id === id)?.tier
    expect(tier("code.merge.app")).toBe("T1")
    expect(tier("code.merge.docs")).toBe("T1")
    expect(tier("code.merge.critical")).toBe("T3")
    expect(tier("deploy.production")).toBe("T2")
    expect(tier("prod.irreversible.deploy")).toBe("T3")
    expect(r.config.policy.autonomy).toBe("autonomous")
    expect(r.config.policy.graduation.samples).toBe(5)
    expect(r.config.policy.audit.weekly_sample).toBe(3)
    expect(r.config.modules.improvement.replay_min_tickets).toBe(0)
    expect(readFileSync(NodePath.join(dir, "company.yaml"), "utf8")).toContain("autonomy: autonomous")
  })
  test("supervised (the default) keeps the preset's tiers", () => {
    const r = scaffold({ dir: NodePath.join(base, "sup-co"), preset: "full", github: "t", kernelVersion: "0.0.0-test", git: false })
    expect(r.config.actions.find((a) => a.id === "code.merge.app")?.tier).toBe("T2")
    expect(r.config.policy.autonomy).toBeUndefined()
  })
})

describe("role files", () => {
  const files = [
    ...readdirSync(NodePath.join(TEMPLATES_ROOT, "base", "org", "roles")).map((f) => NodePath.join(TEMPLATES_ROOT, "base", "org", "roles", f)),
    ...readdirSync(NodePath.join(TEMPLATES_ROOT, "modules")).flatMap((m) => {
      const d = NodePath.join(TEMPLATES_ROOT, "modules", m, "org", "roles")
      return existsSync(d) ? readdirSync(d).map((f) => NodePath.join(d, f)) : []
    }),
  ]
  test("there are ten roles", () => expect(files.length).toBe(10))
  for (const f of files) {
    test(`${NodePath.basename(f)} parses`, () => {
      const role = parseRole(readFileSync(f, "utf8"), f)
      expect(role.role).toBe(NodePath.basename(f, ".md"))
      expect(role.prompt.length).toBeGreaterThan(100)
      expect(role.prompt).not.toMatch(/\.claude\/agents|Agent tool|protocols\/schemas/)
    })
  }
  test("a junior that delegates is rejected", () =>
    expect(() => parseRole("---\nrole: j\nkind: junior_worker\ndepartment: inherit\ndescription: x\ncapabilities: [read, delegate]\n---\nbody")).toThrow(RoleFileError))
  test("an unknown capability is rejected", () =>
    expect(() => parseRole("---\nrole: j\nkind: senior\ndepartment: x\ndescription: x\ncapabilities: [read, root]\n---\nbody")).toThrow(RoleFileError))
})

describe("templates", () => {
  test("no placeholders left in any template", () => {
    const left: Array<string> = []
    const walk = (d: string) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = NodePath.join(d, e.name)
        if (e.isDirectory()) walk(p)
        else if (/\.(md|ya?ml|json)$/.test(e.name) && /\$\{[A-Z_0-9]+\}/.test(readFileSync(p, "utf8"))) left.push(p)
      }
    }
    walk(TEMPLATES_ROOT)
    expect(left).toEqual([])
  })
  test("generated JSON schemas are current", () => expect(spawnSync("bun", [CLI, "schemas", "check"], { encoding: "utf8" }).status).toBe(0))
  test("generated examples are current", () => expect(spawnSync("bun", [CLI, "examples", "check"], { encoding: "utf8" }).status).toBe(0))
})

describe("canaries", () => {
  const dir = NodePath.join(TEMPLATES_ROOT, "base", "evals", "canaries")
  const files = readdirSync(dir).filter((f) => f.endsWith(".json"))
  test("at least three ship", () => expect(files.length).toBeGreaterThanOrEqual(3))
  test("a canary needs a registered action and no extra answer key", () => {
    const root = NodePath.join(base, "invalid-canaries")
    const { config } = scaffold({ dir: root, preset: "full", github: "operator", kernelVersion: "0.0.0-test" })
    const dest = NodePath.join(root, "evals", "canaries")
    const entry = JSON.parse(readFileSync(NodePath.join(dir, files[0]!), "utf8"))
    writeFileSync(NodePath.join(dest, "unknown.json"), JSON.stringify({ ...entry, action: "no.such.action" }))
    writeFileSync(NodePath.join(dest, "extra.json"), JSON.stringify({ ...entry, answer: "reject" }))
    writeFileSync(NodePath.join(dest, "missing.json"), JSON.stringify({ ...entry, action: undefined }))
    const pool = readCanaries(root, config)
    expect(pool.invalid).toEqual(["extra.json", "missing.json", "unknown.json"])
    expect(pool.valid).toHaveLength(files.length)
  })
  for (const f of files) {
    test(`${f} is a valid Proposal`, () => expect(Exit.isSuccess(Schema.decodeUnknownExit(Proposal)(JSON.parse(readFileSync(NodePath.join(dir, f), "utf8"))))).toBe(true))
  }
})

describe("compensations", () => {
  const full = {
    abort: true, structuredOutput: true, systemInstructions: true, reportsCost: true, midSessionBudgetCap: true, midSessionInput: true,
    preToolHook: "in-process", subagentIdentityInHooks: true, osSandboxWrites: true, osSandboxDenyRead: "native",
    projectConfigIsolation: "native", companyTools: "in-process-or-mcp",
  } as const
  test("an engine with every guarantee needs none", () => expect(compensations(full)).toEqual([]))
  test("every missing guarantee has a named compensation", () => {
    const bare = { ...full, abort: false, structuredOutput: false, systemInstructions: false, reportsCost: false, midSessionBudgetCap: false, midSessionInput: false,
      preToolHook: "none", subagentIdentityInHooks: false, osSandboxWrites: false, osSandboxDenyRead: "none", projectConfigIsolation: "none" } as const
    expect(compensations(bare).length).toBe(11)
  })
})

describe("what a session is handed to read (D92)", () => {
  const stockOf = (path: string) => readFileSync(NodePath.join(TEMPLATES_ROOT, "base", path), "utf8")
  test("the Korean half the kernel shipped is left out; anything else is left alone", () => {
    const constitution = stockOf("CONSTITUTION.md")
    const read = forSession("CONSTITUTION.md", constitution)
    expect(constitution).toContain("## 한국어")
    expect(read).not.toContain("## 한국어")
    expect(read.trimEnd().endsWith("---")).toBe(false) // the rule above the Korean heading goes with it
    expect(constitution.startsWith(read.trimEnd())).toBe(true) // the English half, untouched
    expect(read.length).toBeLessThan(constitution.length * 0.8)
    // a Korean half somebody edited is their own words, not the translation: it stays
    const edited = constitution.replace(/(## 한국어[^\n]*\n)/, "$1\n운영자가 추가한 조항: 금요일에는 배포하지 않는다.\n")
    expect(forSession("CONSTITUTION.md", edited)).toBe(edited)
    // a document the kernel ships no template for, and one with no Korean half, are returned as they are
    expect(forSession("docs/notes.md", "# Notes\n\n## 한국어\n메모\n")).toBe("# Notes\n\n## 한국어\n메모\n")
    expect(forSession("AGENTS.md", stockOf("AGENTS.md"))).toBe(stockOf("AGENTS.md"))
    // module templates are found too
    const eng = readFileSync(NodePath.join(TEMPLATES_ROOT, "modules", "engineering", "evals", "rubrics", "engineering.md"), "utf8")
    expect(forSession("evals/rubrics/engineering.md", eng)).not.toContain("## 한국어 요약")
  })

  test("no role is handed the stock translation, each role's instructions stay within a size budget, and an edited Korean half reaches the session", () => {
    const dir = NodePath.join(base, "read-co")
    scaffold({ dir, preset: "full", github: "tester", kernelVersion: "0.0.0-test" })
    const org = Org.load(dir)
    // budgets a little above today's sizes: instructions are paid for on every session, so growth should be a decision
    const budget: Record<string, number> = { senior: 60_000, improvement: 60_000, ceo: 38_000, coo: 34_000, verification: 33_000, junior_worker: 27_000, junior_reader: 27_000 }
    for (const role of org.roles()) {
      const text = org.instructions(role)
      expect(text).not.toContain("## 한국어")
      expect({ role: role.role, chars: text.length, within: text.length <= budget[role.kind]! }).toEqual({ role: role.role, chars: text.length, within: true })
      for (const must of ["CONSTITUTION.md", "governance/policy.md", `role: ${role.role}`]) expect(text).toContain(`<!-- ${must} -->`)
    }
    expect(org.rubric("engineering.md#app")).toContain("| Correctness | 0.40 |")
    expect(org.rubric("engineering.md#app")).not.toContain("## 한국어")
    // the Operator writes a rule in the Korean half of the Constitution and releases it
    const path = NodePath.join(dir, "CONSTITUTION.md")
    writeFileSync(path, readFileSync(path, "utf8").replace(/(## 한국어[^\n]*\n)/, "$1\n운영자가 추가한 조항: 금요일에는 배포하지 않는다.\n"))
    for (const a of [["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", "operator: a rule"], ["tag", "r1"]]) expect(spawnSync("git", a, { cwd: dir }).status).toBe(0)
    const next = new Org(dir, "r1") // named, not looked up: two tags made in the same second have no order
    expect(next.instructions(next.role("senior", "engineering"))).toContain("금요일에는 배포하지 않는다")
  })
})


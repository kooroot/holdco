/** The Operator's path through the CLI, on a company created the way create-holdco creates it. */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as NodePath from "node:path"

// Every test here spawns the CLI several times (about a third of a second each); beside the other suites that passes the default 5s.
setDefaultTimeout(30_000)

const base = mkdtempSync(NodePath.join(tmpdir(), "holdco-cli-"))
afterAll(() => rmSync(base, { recursive: true, force: true }))
const CLI = NodePath.resolve(import.meta.dir, "..", "src", "cli.ts")
const CREATE = NodePath.resolve(import.meta.dir, "..", "..", "create-holdco", "src", "index.ts")
const app = NodePath.join(base, "app")
const co = NodePath.join(base, "co")

const sh = (cmd: string, args: Array<string>, cwd = co) => spawnSync(cmd, args, { cwd, encoding: "utf8", env: { ...process.env, HOME: base } })
const holdco = (...args: Array<string>) => sh("bun", [CLI, ...args])

beforeAll(() => {
  mkdirSync(app)
  for (const a of [["init", "-q", "-b", "main"], ["config", "user.email", "t@t"], ["config", "user.name", "t"]]) sh("git", a, app)
  writeFileSync(NodePath.join(app, "README.md"), "# app\n")
  sh("git", ["add", "-A"], app)
  sh("git", ["commit", "-qm", "init"], app)
})

describe("create-holdco", () => {
  test("refuses without --github", () => {
    const r = sh("bun", [CREATE, NodePath.join(base, "nope"), "--no-install"], base)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain("--github")
  })
  test("creates a company with the project registered and strategy rendered", () => {
    const r = sh("bun", [CREATE, co, "--github", "tester", "--project", app, "--name", "my-co", "--mission", "Ship the thing", "--no-install"], base)
    expect(r.status).toBe(0)
    expect(r.stdout).toContain("my-co created")
    expect(r.stdout).toContain("app →")
    const yaml = readFileSync(NodePath.join(co, "company.yaml"), "utf8")
    expect(yaml).toContain("github: tester")
    expect(yaml).toContain("id: app")
    expect(yaml).toContain("mission: Ship the thing")
    const strategy = readFileSync(NodePath.join(co, "governance", "strategy.md"), "utf8")
    expect(strategy).toContain("Ship the thing")
    expect(strategy).toContain("| app | core | 100% |")
    expect(readFileSync(NodePath.join(co, ".github", "CODEOWNERS"), "utf8")).not.toContain("@OPERATOR")
    // run from a checkout: the company links to these packages instead of the registry
    const pkg = JSON.parse(readFileSync(NodePath.join(co, "package.json"), "utf8")) as { dependencies: Record<string, string> }
    expect(pkg.dependencies["@holdco/kernel"]).toBe("link:@holdco/kernel")
    expect(pkg.dependencies["@holdco/engine-claude"]).toBe("link:@holdco/engine-claude")
    expect(r.stdout).toContain("linked from")
    sh("git", ["config", "user.email", "t@t"])
    sh("git", ["config", "user.name", "t"])
  })
})

describe("operator commands", () => {
  test("build-hook and doctor", () => {
    expect(holdco("build-hook").status).toBe(0)
    const r = sh("bun", [CLI, "doctor"], co)
    expect(r.stdout).toContain("PASS  operator.github is set")
    expect(r.stdout).toContain("PASS  project 'app' is a git repository")
    expect(r.stdout).toContain("WARN  governance/strategy.md names a real objective")
  })
  test("ticket new / list / show", () => {
    const r = holdco("ticket", "new", "--title", "Add a feature", "--goal", "feature.md on main", "--criteria", "feature.md exists; README mentions it", "--action", "code.merge.app")
    expect(r.status).toBe(0)
    expect(r.stdout).toMatch(/ENG-1 opened \(triaged\)/)
    expect(holdco("ticket", "list").stdout).toContain("ENG-1")
    const show = JSON.parse(holdco("ticket", "show", "ENG-1").stdout)
    expect(show.done_criteria).toEqual(["feature.md exists", "README mentions it"])
    expect(show.project).toBe("app")
    expect(holdco("ticket", "new", "--title", "x", "--action", "nope").stderr).toContain("unknown action")
  })
  test("the Operator orders tickets: --needs, --parent, ticket link (D88)", () => {
    const r = holdco("ticket", "new", "--title", "Announce the feature", "--needs", "ENG-1")
    expect(r.status).toBe(0)
    expect(r.stdout).toContain("ENG-2 opened (triaged) for engineering on app; starts when ENG-1 is done")
    expect(holdco("ticket", "list").stdout).toMatch(/ENG-2 .*\[waits on ENG-1\]/)
    expect(JSON.parse(holdco("ticket", "show", "ENG-2").stdout)).toMatchObject({ needs: ["ENG-1"], parent: null, waits_on: { on: "needs", tickets: ["ENG-1"] } })
    // a link that could never be met is refused and changes nothing
    const loop = holdco("ticket", "link", "ENG-1", "--needs", "ENG-2")
    expect(loop.status).toBe(1)
    expect(loop.stderr).toContain("wait on itself")
    expect(holdco("ticket", "new", "--title", "x", "--needs", "ENG-99").stderr).toContain("needs ENG-99: not found")
    expect(JSON.parse(holdco("ticket", "show", "ENG-1").stdout).needs).toEqual([])
    // a part of ENG-1: ENG-1 now waits for it
    expect(holdco("ticket", "link", "ENG-2", "--needs", "none", "--parent", "ENG-1").stdout).toContain("ENG-2: part of ENG-1; needs nothing; ready to be worked")
    expect(JSON.parse(holdco("ticket", "show", "ENG-1").stdout)).toMatchObject({ parts: ["ENG-2 triaged"], waits_on: { on: "parts", tickets: ["ENG-2"] } })
    expect(holdco("ticket", "link", "ENG-2", "--parent", "none").stdout).toContain("ENG-2: no parent; needs nothing; ready to be worked")
    expect(holdco("ticket", "link", "ENG-2").stderr).toContain("usage: holdco ticket link")
    // D89: declining records how it ended
    expect(holdco("ticket", "decline", "ENG-2", "--kind", "nonsense").stderr).toContain("--kind is one of: refuted, barrier, exhausted, merged, withdrawn, rejected")
    expect(holdco("ticket", "decline", "ENG-2", "--kind", "merged").stderr).toContain("merged needs the ticket")
    expect(holdco("ticket", "decline", "ENG-2", "--note", "same work as ENG-1", "--kind", "merged", "--into", "ENG-1").stdout).toContain("ENG-2 → declined (merged into ENG-1)")
    expect(holdco("ticket", "list").stdout).toMatch(/ENG-2 .*\[merged → ENG-1\]/)
    expect(JSON.parse(holdco("ticket", "show", "ENG-2").stdout)).toMatchObject({ state: "declined", end_kind: "merged", end_into: "ENG-1" })
  })
  test("status, digest, interrupt and resume (resume needs a terminal)", () => {
    expect(holdco("status").stdout).toContain("supervisor not running")
    expect(holdco("status").stdout).toContain("ENG-1")
    expect(holdco("digest").stdout).toContain("# Weekly digest")
    expect(holdco("interrupt", "L2", "engineering", "--reason", "pause").status).toBe(0)
    expect(JSON.parse(readFileSync(NodePath.join(co, "control", "interrupts.json"), "utf8")).active[0]).toMatchObject({ level: "L2", target: "engineering" })
    const r = holdco("resume", "L2", "engineering")
    expect(r.status).toBe(1)
    expect(r.stderr).toContain("interactive terminal")
    expect(holdco("status").stdout).toContain("L2:engineering")
  })
  test("inbox approve and promote refuse to run unattended; reject works", () => {
    expect(holdco("inbox", "approve", "1").stderr).toContain("interactive terminal")
    expect(holdco("promote", "code.merge.app").stderr).toContain("interactive terminal")
    expect(holdco("inbox").stdout).toContain("inbox is empty")
  })
  test("project add registers a second repository", () => {
    const other = NodePath.join(base, "other")
    mkdirSync(other)
    sh("git", ["init", "-q"], other)
    const r = holdco("project", "add", other, "--class", "experiment", "--share", "0")
    expect(r.status).toBe(0)
    expect(readFileSync(NodePath.join(co, "company.yaml"), "utf8")).toContain("id: other")
    expect(holdco("config", "check", "company.yaml").status).toBe(0)
    // a project that does not exist yet: refused with the way to make it, then made with --create
    const fresh = NodePath.join(base, "fresh-idea")
    const refused = holdco("project", "add", fresh, "--share", "0")
    expect(refused.status).not.toBe(0); expect(refused.stderr).toContain("--create"); expect(existsSync(fresh)).toBe(false)
    const made = holdco("project", "add", fresh, "--create", "--share", "0")
    expect(made.status).toBe(0); expect(made.stdout).toContain(`created ${fresh} as a new git repository`)
    expect(existsSync(NodePath.join(fresh, ".git"))).toBe(true)
    expect(holdco("project", "remove", "fresh-idea").status).toBe(0)
    // D70: list, re-weight, remove — percent or ratio, refusals in plain words
    expect(holdco("project", "list").stdout).toMatch(/other\s+experiment\s+0%/)
    expect(holdco("project", "set", "other", "--share", "30%").stderr).toContain("sum") // 100% + 30%
    expect(holdco("project", "set", "app", "--share", "0.7").status).toBe(0)
    expect(holdco("project", "set", "other", "--share", "30%", "--verify", "bun test").stdout).toContain("30% of effort, verify: bun test")
    expect(holdco("project", "list").stdout).toMatch(/app\s+core\s+70%/)
    expect(holdco("project", "remove", "app").stderr).toContain("open ticket") // ENG-1 is open
    // the command after the id is taken whole, flags included (review D76)
    expect(holdco("project", "verify", "app", "cargo", "test", "--release", "--features", "a,b").stdout).toContain("`cargo test --release --features a,b`")
    expect(holdco("project", "set", "--min-tier", "T3", "app").stdout).toContain("every action at least T3") // a value flag before the positional
    expect(holdco("project", "remove", "other").stdout).toContain("other removed")
    expect(readFileSync(NodePath.join(co, "company.yaml"), "utf8")).not.toContain("id: other")
  })
  test("the Operator registers checks and checker paths; tickets name the checks (D90)", () => {
    // D90: named checks and the checker paths
    expect(holdco("project", "check", "app", "e2e", "bun", "run", "e2e", "--headed").stdout).toContain("app: check 'e2e' runs `bun run e2e --headed` for every ticket that requires it")
    expect(holdco("project", "checker", "app", "scripts/check.sh,", "acceptance/**").stdout).toContain("a branch that changes scripts/check.sh, acceptance/** is checked with the default branch's version")
    const listed = holdco("project", "list").stdout
    expect(listed).toContain("app checks: e2e = bun run e2e --headed")
    expect(listed).toContain("app checker paths (checked with the default branch's version; a change needs you): scripts/check.sh, acceptance/**")
    expect(holdco("ticket", "new", "--title", "Checked", "--checks", "e2e, load").stderr).toContain("check 'load' is not registered for app (registered: e2e")
    const checked = holdco("ticket", "new", "--title", "Checked", "--checks", "e2e")
    expect(checked.status).toBe(0)
    const cid = /^(\S+) opened/.exec(checked.stdout)![1]!
    expect(JSON.parse(holdco("ticket", "show", cid).stdout)).toMatchObject({ checks: ["e2e"], statement: expect.stringMatching(/^[0-9a-f]{16}$/), check_runs: [] })
    expect(holdco("ticket", "decline", cid).status).toBe(0)
    // D94: --key makes `ticket new` safe to run twice
    const keyed = holdco("ticket", "new", "--title", "Nightly report", "--key", "nightly-report")
    const kid = /^(\S+) opened/.exec(keyed.stdout)![1]!
    expect(holdco("ticket", "new", "--title", "Nightly report again", "--key", "nightly-report").stdout).toContain(`${kid} already exists for key 'nightly-report' (triaged); nothing opened`)
    expect(JSON.parse(holdco("ticket", "show", kid).stdout)).toMatchObject({ key: "operator/nightly-report", title: "Nightly report" })
    expect(holdco("ticket", "decline", kid).status).toBe(0)
    expect(holdco("project", "check", "app", "e2e").stdout).toContain("app: check 'e2e' removed")
    expect(holdco("project", "check", "app", "e2e").stderr).toContain("has no check 'e2e'")
    expect(holdco("project", "checker", "app").stdout).toContain("app: checker paths cleared")
  })
  test("service prints a unit for the configured host; status names the dashboard link and log", () => {
    const r = holdco("service")
    expect(r.status).toBe(0)
    expect(r.stdout).toMatch(/launchd|systemd|Label|ExecStart/)
    expect(r.stdout).toContain("PATH") // the Operator's PATH travels into the service: bun, claude, codex live there
    const st = holdco("service", "status")
    expect(st.stdout).toContain("supervisor not running")
    expect(st.stdout).toMatch(/dashboard: http:\/\/127\.0\.0\.1:7117\/\?t=/)
    expect(st.stdout).toContain("supervisor.log")
  })
  test("roles: show, set with validation, preset", () => {
    expect(holdco("roles").stdout).toContain("verification    claude:fable")
    expect(holdco("roles", "set", "senior", "claude:sonnet").status).toBe(0)
    const refused = holdco("roles", "set", "verification", "claude:sonnet")
    expect(refused.status).toBe(1)
    expect(refused.stderr).toContain("may not share a producer")
    expect(holdco("roles", "set", "senior@engineering", "claude:opus:high").stdout).toContain("senior@engineering → claude:opus:high")
    const dual = holdco("models", "preset", "dual")
    expect(dual.stdout).toContain("engines.codex added")
    expect(dual.stdout).toContain("verification    codex:gpt-6.2-astra:high")
    // a Codex model the kernel's table knows is assigned without a price in company.yaml: the price is written with it
    expect(holdco("models", "set", "verification", "codex:gpt-6.1-terra:high").status).toBe(0)
    expect(readFileSync(NodePath.join(co, "company.yaml"), "utf8")).toMatch(/gpt-6\.1-terra:\n\s+input_per_mtok: 1\n/)
    expect(holdco("models", "prices").stdout).toMatch(/gpt-6\.2-sol\s+input 2  cached 0\.1  output 10   needs Codex client 0\.166\.0\+/)
    expect(holdco("models", "set", "verification", "codex:gpt-9").stderr).toContain("no price for codex model 'gpt-9'")
    expect(readFileSync(NodePath.join(co, "company.yaml"), "utf8")).toMatch(/codex:\n\s+auth: (subscription|api_key)/)
    expect((JSON.parse(readFileSync(NodePath.join(co, "package.json"), "utf8")) as { dependencies: Record<string, string> }).dependencies["@holdco/engine-codex"]).toBe("link:@holdco/engine-codex")
    const back = holdco("models", "preset", "claude")
    expect(back.stdout).toContain("senior          claude:opus")
    expect(back.stdout).toContain("engines.codex removed: no role uses it")
    expect(readFileSync(NodePath.join(co, "company.yaml"), "utf8")).not.toMatch(/^\s+codex:\n\s+auth:/m)
    expect(holdco("models").stdout).toEqual(holdco("roles").stdout)
    expect(holdco("config", "check", "company.yaml").status).toBe(0)
  })
  test("release tags r1; withdraw needs a candidate", () => {
    expect(holdco("release", "--note", "test").status).toBe(0)
    expect(sh("git", ["tag"]).stdout).toContain("r1")
    expect(existsSync(NodePath.join(co, ".holdco", "state.db"))).toBe(true)
    const w = holdco("release", "withdraw")
    expect(w.status).toBe(1)
    expect(w.stderr).toContain("no candidate")
  })
  test("smoke refuses to spend when doctor fails", () => {
    // Doctor is made to fail. Left to the host it passes wherever a sandbox and a login exist, and smoke then
    // starts real sessions on the Operator's account from inside the test suite (seen on Linux with socat, D99).
    const hook = NodePath.join(co, ".claude", "hooks", "pre-tool-use")
    renameSync(hook, `${hook}.aside`)
    try {
      const r = holdco("smoke", "--cap", "0.5")
      expect(r.status).toBe(1)
      expect(r.stderr).toContain("doctor failed")
      expect(holdco("ticket", "list").stdout).not.toContain("Smoke test")
    } finally {
      renameSync(`${hook}.aside`, hook)
    }
  })
  test("doctor checks declared executors and github merges", () => {
    const path = NodePath.join(co, "company.yaml")
    const raw = Bun.YAML.parse(readFileSync(path, "utf8")) as Record<string, unknown>
    ;(raw["actions"] as Array<Record<string, unknown>>).push({ id: "deploy.staging", department: "engineering", tier: "T1", evaluator: "engineering.md#app", gates: ["verification-approved", "rollback-tested"], graduation: "auto" })
    raw["executors"] = { "deploy.staging": { command: ["./scripts/deploy.sh", "{branch}"], cwd: "project", env: ["DEPLOY_TOKEN"] } }
    ;(raw["projects"] as Array<Record<string, unknown>>)[0]!["merge"] = "github"
    writeFileSync(path, Bun.YAML.stringify(raw))
    const r = holdco("doctor")
    expect(r.stdout).toContain("FAIL  executor 'deploy.staging' command is runnable (./scripts/deploy.sh)")
    expect(r.stdout).toContain("WARN  executor 'deploy.staging' env DEPLOY_TOKEN is set")
    expect(r.stdout).toContain("FAIL  executor 'deploy.staging' has an undo (gate rollback-tested)")
    expect(r.stdout).toContain("project 'app' has an origin remote (merge: github)")
    expect(r.status).toBe(1)
  })
})

describe("product observations and decision memory CLI", () => {
  test("observe imports evidence idempotently and decision writes require the Operator terminal", () => {
    const path = NodePath.join(base, "observation.json")
    writeFileSync(path, JSON.stringify({ id: "first", project: "app", source: "collector", fingerprint: "freshness", observed_at: Date.now(), summary: "Stale collection", evidence: ["probe: 120m behind"], done_criteria: ["freshness < 5m"], department: "engineering" }))
    const first = holdco("observe", path)
    expect(first.status).toBe(0)
    const second = holdco("observe", path)
    expect(second.status).toBe(0)
    expect(JSON.parse(second.stdout)).toEqual({ ...JSON.parse(first.stdout), duplicate: true })
    expect(holdco("decision", "list").status).toBe(0)
    const refused = holdco("decision", "add", path)
    expect(refused.status).toBe(1)
    expect(refused.stderr).toContain("interactive terminal")
  })
})

/** The Operator's path through the CLI, on a company created the way create-holdco creates it. */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as NodePath from "node:path"
import { Schema } from "effect"
import { CompanyConfig } from "../src/config/company.ts"
import { statementHash, Store } from "../src/store/store.ts"
import { scaffold } from "../src/scaffold/scaffold.ts"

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

// Only the model provider is replaced. Use the real launcher, compiled hook and company on disk.
const freshCompany = (name: string) => {
  const dir = NodePath.join(base, name)
  scaffold({ dir, preset: "solo-dev", projectPath: app, github: "tester", kernelVersion: "0.0.0-test" })
  const adapter = NodePath.join(dir, "node_modules", "@holdco", "engine-claude")
  mkdirSync(adapter, { recursive: true })
  writeFileSync(NodePath.join(adapter, "package.json"), JSON.stringify({ name: "@holdco/engine-claude", main: "index.ts" }))
  writeFileSync(NodePath.join(adapter, "index.ts"), `
    import { FakeEngine, smokeSenior } from ${JSON.stringify(NodePath.join(import.meta.dir, "fake-engine.ts"))}
    export const engine = new FakeEngine({ senior: smokeSenior })
    engine.loginStatus = async () => ({ ok: true, name: "test engine" })
  `)
  const cli = (...args: Array<string>) => sh("bun", [CLI, ...args], dir)
  expect(cli("build-hook").status).toBe(0)
  return { dir, cli, adapter }
}

test("a fresh company passes doctor with the compiled hook and still needs its own control file", () => {
  const { dir, cli } = freshCompany("startup")
  writeFileSync(NodePath.join(dir, "governance", "strategy.md"), "## Objectives\n| 1 | Grow | 20 users |\n")
  const healthy = cli("doctor")
  expect(healthy.stdout).toContain("WARN  governance/strategy.md names a real objective")
  expect(healthy.stdout).toContain("PASS  hook allows a write to src/")
  expect(healthy.stdout).toContain("PASS  hook blocks a Claude-style write to governance/")
  expect(healthy.stdout).toContain("PASS  hook blocks a Codex-style patch to governance/")
  expect(healthy.status).toBe(0)
  const control = NodePath.join(dir, "control", "interrupts.json")
  rmSync(control)
  const broken = cli("doctor")
  expect(broken.stdout).toContain("FAIL  control/interrupts.json is valid")
  expect(broken.status).toBe(1)
  expect(existsSync(control)).toBe(false)
})

test("pilot CLI records no synthetic days or grades and never changes the project's approval policy", () => {
  const { dir, cli } = freshCompany("pilot")
  expect(cli("pilot", "start", "app").stderr).toContain("T3")
  expect(cli("project", "set", "app", "--min-tier", "T3").status).toBe(0)
  const yaml = readFileSync(NodePath.join(dir, "company.yaml"), "utf8")
  expect(cli("pilot", "start", "app").status).toBe(0)
  const baseline = JSON.parse(cli("pilot", "baseline").stdout)
  expect(baseline.weeks.map((w: { company: { inbox: number } }) => w.company.inbox)).toEqual([0, 0])
  expect(baseline.weeks[0].projects[0]).toMatchObject({ project: "app", completed: 0, requests_per_completion: null, median_ms: null })
  const week = cli("pilot", "report", "app")
  expect(week.status).toBe(0)
  expect(week.stdout).toContain("0 completed · 0 declined")
  expect(week.stdout).toContain("per completion — (— excluding approvals)")
  expect(cli("pilot", "incident", "app", "--note", "mock issue").status).toBe(0)
  expect(cli("pilot", "review", "app", "--note", "already done").status).toBe(1)
  const report = JSON.parse(cli("pilot", "report", "app", "--json").stdout)
  expect(report).toMatchObject({ complete: false, recommendation: "hold" })
  expect(report.weeks[0]).toMatchObject({ days: 0, audits: 0, agreement: null, median_ms: null })
  expect(report.notes[0].note).toBe("mock issue")
  expect(readFileSync(NodePath.join(dir, "company.yaml"), "utf8")).toBe(yaml)
})

test("SIGKILL after Git commit exposes a missing DB decision and recovers only the interrupted edit (D111)", () => {
  const { dir, cli } = freshCompany("torn-settings")
  const added = cli("project", "add", "../second", "--create", "--share", "0")
  expect(added.status, added.stderr).toBe(0)
  const db = Store.open(dir)
  const ticket = db.createTicket({ department: "engineering", title: "keep this work", goal: "g", why: "w", done_criteria: ["d"], opened_by: "operator", project: "app", state: "awaiting_approval", now: Date.now() })
  const pending = db.inboxAdd("t3", ticket.id, {}, Date.now())
  const file = NodePath.join(dir, "company.yaml")
  const before = readFileSync(file, "utf8")
  const hook = NodePath.join(dir, ".git", "hooks", "post-commit")
  mkdirSync(NodePath.dirname(hook), { recursive: true })
  sh("git", ["config", "core.hooksPath", NodePath.dirname(hook)], dir)
  writeFileSync(hook, '#!/bin/sh\nif [ -n "$HC_TEST_WRITER" ]; then kill -9 "$HC_TEST_WRITER"; fi\n', { mode: 0o755 })
  try {
    // Only the new CLI process exports its PID, then exec replaces that process in place.
    const child = sh("sh", ["-c", 'export HC_TEST_WRITER=$$; exec "$@"', "writer", process.execPath, CLI, "project", "remove", "app", "--force"], dir)
    expect(child.signal, JSON.stringify([child.stdout, child.stderr, child.status])).toBe("SIGKILL")
    const after = readFileSync(file, "utf8")
    expect(after).not.toBe(before)
    expect(db.ticket(ticket.id)?.state).toBe("awaiting_approval")
    expect(db.inboxItem(pending)?.status).toBe("open")
    expect(cli("config", "status").stdout).toContain("Git after · file after · DB missing")
    expect(cli("doctor").stdout).toContain("FAIL  settings are settled")
    expect(cli("supervise").stderr).toContain("settings edit pending")
    expect(cli("project", "pause", "app").stderr).toContain("settings edit pending")
    writeFileSync(file, after + "# separate work\n")
    expect(cli("config", "recover").stderr).toContain("Concurrent edits")
    expect(readFileSync(file, "utf8")).toContain("separate work")
    writeFileSync(file, after)
    expect(cli("config", "recover").stdout).toContain("recovered before")
    expect(readFileSync(file, "utf8")).toBe(before)
    expect(cli("config", "recover").stdout).toContain("no pending")
    expect(cli("project", "remove", "app", "--force").status).toBe(0)
    expect(db.ticket(ticket.id)?.state).toBe("declined")
    expect(db.inboxItem(pending)?.status).toBe("expired")
    expect(cli("config", "status").stdout).toContain("no pending")
  } finally { db.close() }
})

test("concurrent CLI edits refuse a second writer instead of overwriting a project change (D111)", () => {
  const { dir, cli } = freshCompany("racing-settings")
  const hooks = NodePath.join(dir, ".git", "hooks")
  mkdirSync(hooks, { recursive: true })
  sh("git", ["config", "core.hooksPath", hooks], dir)
  writeFileSync(NodePath.join(hooks, "pre-commit"), `#!/bin/sh
if [ -z "$HC_TEST_NESTED" ]; then
  HC_TEST_NESTED=1 "${process.execPath}" "${CLI}" project resume app 2> .holdco/second-writer && exit 1
fi
exit 0
`, { mode: 0o755 })
  expect(cli("project", "pause", "app").status).toBe(0)
  expect(readFileSync(NodePath.join(dir, ".holdco", "second-writer"), "utf8")).toContain("settings edit pending")
  expect(readFileSync(NodePath.join(dir, "company.yaml"), "utf8")).toContain("paused: true")
  expect(cli("config", "status").stdout).toContain("no pending")
})

test("pausing a project commits only company.yaml and a refused commit restores the file", () => {
  const { dir, cli } = freshCompany("safe-pause")
  const git = (...args: Array<string>) => sh("git", args, dir).stdout.trim()
  const yaml = NodePath.join(dir, "company.yaml")
  writeFileSync(NodePath.join(dir, "unrelated.txt"), "operator draft")
  git("add", "--", "unrelated.txt")
  expect(cli("project", "pause", "app").status).toBe(0)
  expect(git("show", "--name-only", "--format=", "HEAD")).toBe("company.yaml")
  expect(git("diff", "--cached", "--name-only")).toBe("unrelated.txt")
  const paused = readFileSync(yaml, "utf8")
  expect(paused).toContain("paused: true")
  const hooks = NodePath.join(dir, ".git", "hooks")
  mkdirSync(hooks, { recursive: true })
  git("config", "core.hooksPath", hooks)
  writeFileSync(NodePath.join(hooks, "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
  const failed = cli("project", "resume", "app")
  expect(failed.status).toBe(1)
  expect(failed.stderr).toContain("could not commit company.yaml")
  expect(readFileSync(yaml, "utf8")).toBe(paused)
  expect(git("diff", "--cached", "--name-only")).toBe("unrelated.txt")
  writeFileSync(yaml, paused + "\n# staged note\n")
  git("add", "--", "company.yaml")
  expect(cli("project", "resume", "app").stderr).toContain("staged edits")
  expect(readFileSync(yaml, "utf8")).toContain("staged note")
})

test("a live supervisor PID prevents another launcher even if its lock file is gone (D103)", async () => {
  const dir = NodePath.join(base, "missing-supervisor-lock")
  mkdirSync(NodePath.join(dir, ".holdco"), { recursive: true })
  // An invalid file makes it observable if a second launcher even reaches preflight.
  writeFileSync(NodePath.join(dir, "company.yaml"), "{}")
  const ready = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"])
  const cli = (op: string) => sh("bun", [CLI, op], dir)
  try {
    writeFileSync(NodePath.join(dir, ".holdco", "supervisor.pid"), String(ready.pid))
    for (const op of ["smoke", "supervise"]) {
      const denied = cli(op)
      expect(denied.status).toBe(1)
      expect(denied.stderr).toContain("already running")
      expect(denied.stdout).not.toContain("doctor:")
    }
  } finally {
    ready.kill()
    await ready.exited
  }
  const stale = cli("smoke")
  expect(stale.stderr).not.toContain("already running")
  expect(stale.stdout).toContain("FAIL  company.yaml is valid")
})

test("supervise and smoke exclude each other during preflight and release ownership on a crash", async () => {
  const { dir, cli, adapter } = freshCompany("singleton")
  const busy = NodePath.join(dir, "checking")
  const wait = NodePath.join(dir, "wait")
  writeFileSync(wait, "")
  writeFileSync(NodePath.join(adapter, "index.ts"), `
    import { existsSync, writeFileSync } from "node:fs"
    export const engine = {
      loginStatus: async () => {
        writeFileSync(${JSON.stringify(busy)}, "")
        for (let i = 0; i < 400 && existsSync(${JSON.stringify(wait)}); i++) await Bun.sleep(25)
        return { ok: false, reason: "test login refused" }
      },
    }
  `)
  const process1 = Bun.spawn([process.execPath, CLI, "supervise"], { cwd: dir, env: { ...process.env, HOME: base }, stdout: "ignore", stderr: "ignore" })
  try {
    for (let i = 0; i < 400 && !existsSync(busy) && process1.exitCode === null; i++) await Bun.sleep(25)
    expect(existsSync(busy)).toBe(true)
    const competing = cli("smoke")
    expect(competing.status).toBe(1)
    expect(competing.stderr).toContain("already running")
    expect(competing.stdout).not.toContain("doctor:")
  } finally {
    process1.kill("SIGKILL")
    await process1.exited
    rmSync(wait)
  }
  const after = cli("smoke")
  expect(after.status).toBe(1)
  expect(after.stderr).toContain("doctor failed")
  expect(cli("ticket", "list").stdout).not.toContain("Smoke test")
})

test("a project pause while loading the engine stops startup before opening a ticket", () => {
  const { dir, cli, adapter } = freshCompany("pause-during-load")
  const entry = NodePath.join(adapter, "index.ts")
  // Emulate an Operator edit after doctor has returned, before the adapter is ready.
  writeFileSync(entry, readFileSync(entry, "utf8") + `
    if (process.argv.includes("smoke")) {
      const yaml = Bun.YAML.parse(await Bun.file("company.yaml").text())
      yaml.projects[0].paused = true
      await Bun.write("company.yaml", Bun.YAML.stringify(yaml))
    }
  `)
  const result = cli("smoke")
  expect(result.status).toBe(1)
  expect(result.stderr).toContain("company.yaml changed during startup")
  expect(Bun.YAML.parse(readFileSync(NodePath.join(dir, "company.yaml"), "utf8"))).toMatchObject({ projects: [{ paused: true }] })
  const store = Store.open(dir)
  try { expect(store.allTickets()).toHaveLength(0) } finally { store.close() }
})

test("smoke runs only its own branch and never wakes the queue or a scheduled job", () => {
  const { dir, cli } = freshCompany("probe")
  const store = Store.open(dir)
  try {
    const queued = store.createTicket({ department: "engineering", title: "Existing work", goal: "g", why: "w", done_criteria: ["d"], project: "app", opened_by: "operator", state: "triaged", action: "code.branch", now: Date.now() })
    for (const args of [["--cap", "NaN"], ["--cap", "-1"], ["--minutes", "Infinity"], ["--minutes"]]) {
      const r = cli("smoke", ...args)
      expect(r.stderr).toContain("positive finite")
      expect(r.status).toBe(1)
    }
    expect(store.allTickets()).toHaveLength(1)
    // Another company may already use the same ticket number in this repository.
    const otherBranch = "t/ENG-2"
    const otherReview = NodePath.join(app, ".claude", "worktrees", "v-ENG-2")
    expect(sh("git", ["branch", otherBranch], app).status).toBe(0)
    const before = sh("git", ["rev-parse", otherBranch], app).stdout
    mkdirSync(otherReview, { recursive: true })
    writeFileSync(NodePath.join(otherReview, "notes"), "keep")
    const r = cli("smoke", "--cap", "0.25", "--minutes", "0.2")
    expect(r.stdout).toContain("smoke: ok")
    expect(r.status).toBe(0)
    expect(store.ticket(queued.id)).toEqual(queued)
    expect(store.sessionsForTicket(queued.id)).toHaveLength(0)
    expect(store.allSessionsSince(0).map((s) => s.kind).sort()).toEqual(["senior", "verification"])
    const diagnostic = store.ticket("ENG-2")
    expect(diagnostic).toMatchObject({ state: "done", action: "code.branch" })
    expect(diagnostic?.branch).toMatch(/^t\/smoke-ENG-2-/)
    expect(r.stdout).toContain(`branch: ${diagnostic?.branch}`)
    expect(sh("git", ["show", `${diagnostic?.branch}:docs/holdco/engineering/smoke.md`], app).stdout.trim()).toBe("holdco smoke ok")
    expect(sh("git", ["rev-parse", otherBranch], app).stdout).toBe(before)
    expect(readFileSync(NodePath.join(otherReview, "notes"), "utf8")).toBe("keep")
    expect(sh("git", ["worktree", "list"], app).stdout).not.toContain("smoke-")
    expect(store.spentAll(0)).toBeCloseTo(0.2)
    expect(store.getMeta("job:ceo")).toBeUndefined()
    expect(store.getMeta("boot_at")).toBeUndefined()
    expect(store.auditCandidates(0)).toHaveLength(0)
    expect(existsSync(NodePath.join(app, "docs/holdco/engineering/smoke.md"))).toBe(false)
    expect(existsSync(NodePath.join(dir, ".holdco/supervisor.pid"))).toBe(false)
  } finally { store.close() }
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
    const config = () => Schema.decodeUnknownSync(CompanyConfig)(Bun.YAML.parse(readFileSync(NodePath.join(co, "company.yaml"), "utf8")))
    expect(config().engines.codex?.prices["gpt-6.1-terra"]?.input_per_mtok).toBe(1)
    expect(holdco("models", "prices").stdout).toMatch(/gpt-6\.2-sol\s+input 2  cached 0\.1  output 10   needs Codex client 0\.166\.0\+/)
    expect(holdco("models", "set", "verification", "codex:gpt-9").stderr).toContain("no price for codex model 'gpt-9'")
    expect(config().engines.codex?.auth).toMatch(/^(subscription|api_key)$/)
    expect((JSON.parse(readFileSync(NodePath.join(co, "package.json"), "utf8")) as { dependencies: Record<string, string> }).dependencies["@holdco/engine-codex"]).toBe("link:@holdco/engine-codex")
    const back = holdco("models", "preset", "claude")
    expect(back.stdout).toContain("senior          claude:opus")
    expect(back.stdout).toContain("engines.codex removed: no role uses it")
    expect(config().engines.codex).toBeUndefined()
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
  test("doctor checks declared executors and github merges", () => {
    const { dir, cli } = freshCompany("executor-preflight")
    const path = NodePath.join(dir, "company.yaml")
    const raw = Bun.YAML.parse(readFileSync(path, "utf8")) as Record<string, unknown>
    ;(raw["actions"] as Array<Record<string, unknown>>).push({ id: "deploy.staging", department: "engineering", tier: "T1", evaluator: "engineering.md#app", gates: ["verification-approved", "rollback-tested"], graduation: "auto" })
    writeFileSync(path, Bun.YAML.stringify(raw))
    const manual = cli("doctor")
    expect(manual.stdout).toContain("WARN  app has a rollback-tested exercise")
    expect(manual.status).toBe(0) // unrelated work may still run
    raw["executors"] = { "deploy.staging": { command: ["./scripts/deploy.sh", "{branch}"], cwd: "project", env: ["DEPLOY_TOKEN"], postcheck: ["sh", "./scripts/not-there.sh"] } }
    ;(raw["projects"] as Array<Record<string, unknown>>)[0]!["merge"] = "github"
    writeFileSync(path, Bun.YAML.stringify(raw))
    const r = cli("doctor")
    expect(r.stdout).toContain("FAIL  executor 'deploy.staging' command is runnable (./scripts/deploy.sh)")
    expect(r.stdout).toContain("FAIL  executor 'deploy.staging' postcheck is runnable (sh)")
    expect(r.stdout).toContain("not-there.sh")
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

test("audit and digest keep the judge blind, then a CLI grade reveals it exactly once", () => {
  const dir = NodePath.join(base, "audit")
  scaffold({ dir, preset: "solo-dev", github: "tester", kernelVersion: "test" })
  const store = Store.open(dir)
  const now = Date.now()
  const t = store.createTicket({ department: "engineering", title: "Blind item", goal: "feature on main", why: "asked", done_criteria: ["feature exists"], opened_by: "operator", state: "done", action: "code.merge.app", now })
  store.setSubject(t.id, { base_sha: "base", commit_sha: "", action: t.action, project: t.project, statement: statementHash(t) })
  store.addVerdict({ ticket_id: t.id, session_id: "v", at: now, verdict: "reject", overall: 1, confidence: "low", payload: { verdict: "reject", summary: "judge-only evidence" } })
  store.close()
  const run = (...args: string[]) => sh("bun", [CLI, ...args], dir)
  for (const r of [run("audit", "sample"), run("digest")]) {
    expect(r.status).toBe(0)
    const item = r.stdout.split("\n").find((line) => line.includes("Blind item"))
    expect(item).toContain(t.id)
    expect(item).not.toMatch(/reject|low|judge-only|Verification said/i)
  }
  expect(run("audit", "done").status).toBe(1)
  expect(run("audit", "grade", t.id, "approve").stdout).toContain("Verification reject")
  expect(run("audit", "grade", t.id, "reject").status).toBe(1)
  expect(run("audit", "done").stdout).toContain("1 graded this week")
  expect(run("audit").stdout).toContain("complete")
})

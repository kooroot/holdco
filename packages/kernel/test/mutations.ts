/**
 * Mutation table (D95): for each mechanism the kernel relies on, one change that removes it and the test that must
 * then fail. `bun run mutations` applies each change in turn, runs its test, and puts the file back.
 *
 *   CAUGHT   the test failed with the mechanism removed: the test really guards it
 *   ESCAPED  the test still passed: it does not guard what it claims to
 *   STALE    the change no longer applies (the code moved) or the test name matches nothing: fix the table
 *   SKIPPED  the row's test cannot run on this host (it says why): neither a pass nor a failure of the table
 *
 * A new invariant comes with a row here. The table is not part of `bun run check`: it rewrites source files while
 * it runs (and restores them), so it is run on purpose, on a clean tree, before a change to any of these paths lands.
 *
 *   bun run mutations                 every row
 *   bun run mutations frontier        rows whose name contains "frontier"
 */
import { spawnSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import * as NodePath from "node:path"
import { decideSandbox } from "../src/supervisor/sandbox.ts"

interface Mutation {
  /** What is removed, in a few words. */
  readonly name: string
  /** The decision that introduced the mechanism. */
  readonly decision: string
  /** Source file, relative to the repository root. */
  readonly file: string
  /** Text that occurs exactly once in `file`… */
  readonly find: string
  /** …and what replaces it to remove the mechanism. */
  readonly replace: string
  /** Test file, relative to the repository root, and a pattern for `bun test -t`. */
  readonly test: string
  readonly match: string
  /** For a row whose test only runs on some hosts: why it cannot run here, or undefined when it can. */
  readonly unless?: () => string | undefined
}

const SUPERVISOR = "packages/kernel/src/supervisor/supervisor.ts"
const TOOLS = "packages/kernel/src/supervisor/tools.ts"
const WORKTREES = "packages/kernel/src/supervisor/worktrees.ts"
const ORG = "packages/kernel/src/supervisor/org.ts"
const PROJECTS = "packages/kernel/src/config/projects.ts"
const PROJECTS_TEST = "packages/kernel/test/projects.test.ts"
const API = "packages/kernel/src/dashboard/api.ts"
const DASHBOARD_TEST = "packages/kernel/test/dashboard.test.ts"
const SUPERVISOR_TEST = "packages/kernel/test/supervisor.test.ts"
const SCAFFOLD_TEST = "packages/kernel/test/scaffold.test.ts"

export const MUTATIONS: ReadonlyArray<Mutation> = [
  {
    name: "frontier gate: a held ticket is started anyway", decision: "D88", file: SUPERVISOR,
    find: "if (hold === undefined) this.tryStart(", replace: "if (hold === undefined || true) this.tryStart(",
    test: SUPERVISOR_TEST, match: "the CEO opens an outcome as a tree",
  },
  {
    name: "dead need: the dependent is left waiting forever", decision: "D88", file: SUPERVISOR,
    find: "else if (hold.dead.length && t.lease_holder === null) {", replace: "else if (false) {",
    test: SUPERVISOR_TEST, match: "a need that can never be met blocks the dependent",
  },
  {
    name: "split: the returning ticket's branch is not brought up to date", decision: "D89", file: SUPERVISOR,
    find: "if (had && this.store.children(t.id).length) synced = syncWithBase", replace: "if (false) synced = syncWithBase",
    test: SUPERVISOR_TEST, match: "a senior hands its ticket back in parts",
  },
  {
    name: "checker: the branch's own checker files are used", decision: "D90", file: SUPERVISOR,
    find: "if (overlaid.length) takeFrom(cwd, base, overlaid)", replace: "if (false) takeFrom(cwd, base, overlaid)",
    test: SUPERVISOR_TEST, match: "a branch cannot loosen its own check",
  },
  {
    name: "checker: a moved file is seen only at its new path", decision: "D90", file: WORKTREES,
    find: '["diff", "--name-only", "--no-renames", ', replace: '["diff", "--name-only", ',
    test: SUPERVISOR_TEST, match: "moving a checker file out of its glob",
  },
  {
    name: "verdict: a stale verdict still executes", decision: "D90", file: SUPERVISOR,
    find: "const stale = this.executing.has(t.id) ? undefined : this.staleVerdict(t, repo)", replace: "const stale = undefined as string | undefined",
    test: SUPERVISOR_TEST, match: "a verdict counts for the commit and the criteria it judged",
  },
  {
    name: "stop: a running check is left alive", decision: "D90", file: SUPERVISOR,
    find: "    this.checkAbort.abort()\n", replace: "",
    test: SUPERVISOR_TEST, match: "stop\\(\\) kills a kernel check",
  },
  {
    name: "steer: nothing rides on a company tool result", decision: "D91", file: TOOLS,
    find: "rides on the result, whatever the engine\n        const steer = this.host.takeSteers?.(binding)", replace: "rides on the result, whatever the engine\n        const steer = undefined as string | undefined",
    test: SUPERVISOR_TEST, match: "an engine that cannot take input between tool calls",
  },
  {
    name: "empty merge: a ticket with nothing to merge still asks for approval", decision: "D92", file: SUPERVISOR,
    find: '    if (executorKind(t.action) === "merge" && t.branch !== null && paths.length === 0) {', replace: "    if (false) {",
    test: SUPERVISOR_TEST, match: "a verified ticket whose branch holds no change",
  },
  {
    name: "instructions: the stock translation is handed to sessions", decision: "D92", file: ORG,
    find: "if (ko === undefined || !stockKorean(path).includes(ko)) return text", replace: "if (true) return text",
    test: SCAFFOLD_TEST, match: "no role is handed the stock translation",
  },
  {
    name: "finish: a closing call goes through past an unread note", decision: "D93", file: TOOLS,
    find: "if (FINISHING.has(tool.name)) {", replace: "if (false) {",
    test: SUPERVISOR_TEST, match: "a session does not finish past an unread note",
  },
  {
    name: "diff: a failed diff answers []", decision: "D93", file: WORKTREES,
    find: "if (r.status !== 0) throw new WorktreeError(`git diff", replace: "if (r.status !== 0) return []\n  if (false) throw new WorktreeError(`git diff",
    test: SUPERVISOR_TEST, match: "a verified ticket whose diff cannot be read is blocked",
  },
  {
    name: "key: the same key opens a second ticket", decision: "D94", file: TOOLS,
    find: "if (prior) return { ...view(prior), existing: true }", replace: "if (false) return { ...view(prior as Ticket), existing: true }",
    test: SUPERVISOR_TEST, match: "a second ticket_create with a key answers the first ticket",
  },
  {
    name: "backoff: a crashed session is retried on the next tick", decision: "D94", file: SUPERVISOR,
    find: "    if (t.not_before !== null && t.not_before > now) return // D94: backing off after a session that crashed\n", replace: "",
    test: SUPERVISOR_TEST, match: "the retries wait 5m, then 10m",
  },
  {
    name: "sandbox: a check runs unwrapped although the host has a sandbox", decision: "D96", file: SUPERVISOR,
    find: "await runAsync(confine(argv), cwd, env, timeout, this.checkAbort.signal)", replace: "await runAsync(argv, cwd, env, timeout, this.checkAbort.signal)",
    test: SUPERVISOR_TEST, match: "auto, on a host whose sandbox passes the probe",
    unless: () => { const d = decideSandbox("auto"); return d.kind === undefined ? d.detail : undefined },
  },
  {
    name: "sandbox: required, with no sandbox, runs the check anyway", decision: "D96", file: SUPERVISOR,
    find: 'if (mode === "required" && decision.kind === undefined) throw new Error(', replace: "if (false) throw new Error(",
    test: SUPERVISOR_TEST, match: "required, on a host with no working sandbox",
  },
  {
    name: "sandbox: a worktree a check wrote to is kept, and git runs in it again", decision: "D96", file: WORKTREES,
    find: "  rmSync(dir, { recursive: true, force: true })\n  if (common) rmSync(", replace: "  if (common && false) rmSync(",
    test: "packages/kernel/test/sandbox.test.ts", match: "a hook planted through the two paths a confined check may write",
  },
  {
    name: "sandbox: the command shares the host's process namespace", decision: "D96", file: "packages/kernel/src/supervisor/sandbox.ts",
    find: '"bwrap", "--unshare-pid", "--ro-bind"', replace: '"bwrap", "--ro-bind"',
    test: "packages/kernel/test/sandbox.test.ts", match: "bubblewrap: read-only root and a private /tmp first",
  },
  {
    name: "engines: a client whose checks fail is kept", decision: "D97", file: "packages/kernel/src/engine/client.ts",
    find: "  if (failures.length > 0) {\n    restore()\n", replace: "  if (false) {\n    restore()\n", test: "packages/kernel/test/client.test.ts", match: "a client whose checks fail is not kept",
  },
  {
    name: "engines: a client installed without its checks passing is used", decision: "D97", file: "packages/kernel/src/engine/client.ts",
    find: '(process.env["HOLDCO_CLIENT_UNVERIFIED"] === "1" || (mine.version !== undefined && verifiedVersion(company, pkg) === mine.version))', replace: "true",
    test: "packages/kernel/test/client.test.ts", match: "a client installed by hand is not used",
  },
  {
    name: "codex: subagent tools are left on", decision: "D97", file: "packages/engine-codex/src/options.ts",
    find: "    agents: { enabled: false },\n", replace: "", test: "packages/engine-codex/test/codex.live.test.ts", match: "every probe passes",
    unless: () => process.platform !== "linux" ? "the live Codex probe runs on Linux only" : undefined,
  },
  {
    name: "models: a Codex model the installed client is too old for is assigned from the dashboard", decision: "D97", file: API,
    find: "      if (gap !== undefined) throw new ActionError(gap)\n", replace: "", test: DASHBOARD_TEST, match: "one the installed client cannot run is listed and refused",
  },
  {
    name: "models: a model from the kernel's table is assigned without its price", decision: "D97", file: API,
    find: "engines: withTablePrice(config.engines, asg) })", replace: "engines: config.engines })", test: DASHBOARD_TEST, match: "one the installed client cannot run is listed and refused",
  },
  {
    name: "project create: a repository is made inside another repository", decision: "D70", file: PROJECTS,
    find: "if (outer !== undefined) throw new ProjectError(", replace: "if (false) throw new ProjectError(",
    test: PROJECTS_TEST, match: "refused where it would surprise",
  },
  {
    name: "project create: a missing path is registered without being made", decision: "D70", file: PROJECTS,
    find: "  const created = isRepo ? undefined : createRepository(abs)\n", replace: "",
    test: PROJECTS_TEST, match: "a missing path: the directory, a README, git init",
  },
  {
    name: "fault: a session the provider refused is charged to the ticket", decision: "D98", file: SUPERVISOR,
    find: "      } else if (o.fault) {\n        // D98: the engine could not serve the session;", replace: "      } else if (false) {\n        // D98: the engine could not serve the session;",
    test: SUPERVISOR_TEST, match: "a rate-limited session is not an attempt",
  },
  {
    name: "fault: sessions keep starting on an engine that is waiting", decision: "D98", file: SUPERVISOR,
    find: "    if (wait) return wait.reason\n", replace: "",
    test: SUPERVISOR_TEST, match: "a rate-limited session is not an attempt",
  },
  {
    name: "fault: sessions that failed together count as one failure each", decision: "D98", file: "packages/kernel/src/supervisor/breaker.ts",
    find: "  if (tripped(prev) && startedAt <= prev.struck_at) return undefined\n", replace: "",
    test: SUPERVISOR_TEST, match: "a rate-limited session is not an attempt",
  },
  {
    name: "fault: a judge the provider refused is an attempt", decision: "D98", file: SUPERVISOR,
    find: "        } else if (o.fault) {\n          // D98: the judge's engine", replace: "        } else if (false) {\n          // D98: the judge's engine",
    test: SUPERVISOR_TEST, match: "a judge the provider did not serve",
  },
  {
    name: "fault: a cycle the provider refused waits a whole cycle", decision: "D98", file: SUPERVISOR,
    find: "if (fault && p.job) {", replace: "if (false && p.job) {",
    test: SUPERVISOR_TEST, match: "a CEO cycle the provider did not serve",
  },
  {
    name: "fault: a cycle is started into an engine that is waiting", decision: "D98", file: SUPERVISOR,
    find: '!held("ceo") && ', replace: "",
    test: SUPERVISOR_TEST, match: "a CEO cycle the provider did not serve",
  },
  {
    name: "fault: the session's own error is read as the engine's", decision: "D98", file: "packages/kernel/src/engine/fault.ts",
    find: "  const hit = RULES.find(([, re]) => re.test(text))", replace: "  const hit = RULES.find(([, re]) => re.test(text)) ?? RULES[3]",
    test: SUPERVISOR_TEST, match: "the session's own failure is still an attempt",
  },
  {
    name: "check: a command killed at its deadline is a failed check", decision: "D98", file: "packages/kernel/src/supervisor/executors.ts",
    find: '  if (r.error !== undefined || r.status === null) return "not_run"', replace: '  if (r.error !== undefined || r.status === null) return "failed"',
    test: SUPERVISOR_TEST, match: "a verify command killed at its deadline",
  },
  {
    name: "check: a check that cannot run is run again without end", decision: "D98", file: SUPERVISOR,
    find: "            if (times >= CHECK_NOT_RUN_LIMIT) {", replace: "            if (false) {",
    test: SUPERVISOR_TEST, match: "a verify command killed at its deadline",
  },
  {
    name: "claude: a turn that ended in an API error is a finished session", decision: "D98", file: "packages/engine-claude/src/outcome.ts",
    find: 'if (msg.subtype === "success" && !msg.is_error) {', replace: 'if (msg.subtype === "success") {',
    test: "packages/engine-claude/test/claude.test.ts", match: "a success result that carries an API error",
  },
  {
    name: "codex: a reconnect notice fails the turn that completed after it", decision: "D98", file: "packages/engine-codex/src/outcome.ts",
    find: "        this.error = undefined\n", replace: "",
    test: "packages/engine-codex/test/codex.test.ts", match: "a reconnect notice is not a failure",
  },
  // D99: found by running the real clients against a stand-in provider (packages/sim)
  {
    name: "git: a session that commits cannot write its worktree's git directory", decision: "D99", file: SUPERVISOR,
    find: "    const writable = readOnly ? [] : [p.cwd, ...git.write]", replace: "    const writable = readOnly ? [] : [p.cwd]",
    test: SUPERVISOR_TEST, match: "may write what git writes for its worktree",
  },
  {
    name: "git: a session may rewrite where its worktree's shared git directory is", decision: "D99", file: SUPERVISOR,
    find: ", ...git.keep].filter(", replace: "].filter(",
    test: SUPERVISOR_TEST, match: "may write what git writes for its worktree",
  },
  {
    name: "git: the whole ref store is opened, the default branch with it", decision: "D99", file: "packages/kernel/src/supervisor/worktrees.ts",
    find: 'NodePath.join(common, "refs", "heads", head[1] as string), NodePath.join(common, "logs", "refs", "heads", head[1] as string)', replace: 'NodePath.join(common, "refs"), NodePath.join(common, "logs")',
    test: SUPERVISOR_TEST, match: "may write what git writes for its worktree",
  },
  {
    name: "codex: the client is not told the provider's address", decision: "D99", file: "packages/engine-codex/src/options.ts",
    find: "  return url ? { baseUrl: url } : {}", replace: "  return {}",
    test: "packages/engine-codex/test/codex.test.ts", match: "OPENAI_BASE_URL reaches the client",
  },
  {
    name: "codex: the kernel's git settings are filtered out of the session's shell", decision: "D99", file: "packages/engine-codex/src/options.ts",
    find: ", ...(Object.keys(gitConfig).length > 0 ? { set: gitConfig } : {}) }", replace: " }",
    test: "packages/engine-codex/test/codex.test.ts", match: "the kernel's git settings survive",
  },
  {
    name: "fault: a response cut short is charged to the ticket", decision: "D99", file: "packages/kernel/src/engine/fault.ts",
    find: "|empty or malformed response", replace: "",
    test: "packages/kernel/test/fault.test.ts", match: "API Error: API returned a",
  },
]

type Outcome = "CAUGHT" | "ESCAPED" | "STALE" | "SKIPPED"

const occurrences = (text: string, part: string): number => text.split(part).length - 1

/** Apply one mutation, run its test, put the file back. Never leaves the file changed, whatever happens. */
export const runMutation = (root: string, m: Mutation): { outcome: Outcome; detail: string } => {
  const path = NodePath.join(root, m.file)
  const original = readFileSync(path, "utf8")
  const n = occurrences(original, m.find)
  if (n !== 1) return { outcome: "STALE", detail: `the text to change occurs ${n} times in ${m.file}, not once` }
  const cannot = m.unless?.()
  if (cannot !== undefined) return { outcome: "SKIPPED", detail: `its test does not run on this host: ${cannot}` }
  const restore = () => writeFileSync(path, original)
  process.once("SIGINT", restore)
  process.once("SIGTERM", restore)
  try {
    writeFileSync(path, original.replace(m.find, m.replace))
    const r = spawnSync("bun", ["test", m.test, "-t", m.match], { cwd: root, encoding: "utf8" })
    const out = `${r.stdout}\n${r.stderr}`
    const ran = Number(/(\d+) pass/.exec(out)?.[1] ?? 0) + Number(/(\d+) fail/.exec(out)?.[1] ?? 0)
    if (ran === 0) return { outcome: "STALE", detail: `no test in ${m.test} matches "${m.match}"${/error/i.test(out) ? ` (${out.trim().split("\n").find((l) => /error/i.test(l))?.slice(0, 160)})` : ""}` }
    return r.status === 0 ? { outcome: "ESCAPED", detail: `${ran} test(s) still pass` } : { outcome: "CAUGHT", detail: (out.split("\n").find((l) => l.startsWith("(fail)")) ?? "the test run failed").slice(0, 160) }
  } finally {
    restore()
    process.off("SIGINT", restore)
    process.off("SIGTERM", restore)
  }
}

if (import.meta.main) {
  const root = NodePath.resolve(import.meta.dir, "..", "..", "..")
  const only = process.argv[2]?.toLowerCase()
  const rows = MUTATIONS.filter((m) => only === undefined || m.name.toLowerCase().includes(only) || m.decision.toLowerCase() === only)
  if (rows.length === 0) { process.stderr.write(`no mutation matches '${only}'\n`); process.exit(2) }
  const counts: Record<Outcome, number> = { CAUGHT: 0, ESCAPED: 0, STALE: 0, SKIPPED: 0 }
  for (const m of rows) {
    const started = Date.now()
    const { outcome, detail } = runMutation(root, m)
    counts[outcome]++
    process.stdout.write(`${outcome.padEnd(7)} ${m.decision.padEnd(4)} ${m.name}  [${((Date.now() - started) / 1000).toFixed(1)}s]${outcome === "CAUGHT" ? "" : `\n        ${detail}`}\n`)
  }
  process.stdout.write(`MUTATIONS caught=${counts.CAUGHT} escaped=${counts.ESCAPED} stale=${counts.STALE}${counts.SKIPPED ? ` skipped=${counts.SKIPPED}` : ""}\n`)
  process.exit(counts.ESCAPED + counts.STALE > 0 ? 1 : 0)
}

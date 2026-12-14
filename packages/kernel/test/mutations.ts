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

const CONTROL = "packages/kernel/src/supervisor/control.ts"
const AUDIT = "packages/kernel/src/supervisor/audit.ts"
const STORE = "packages/kernel/src/store/store.ts"
const AUDIT_TEST = "packages/kernel/test/audit.test.ts"
const CLI_TEST = "packages/kernel/test/cli.test.ts"
const ENVELOPES = "packages/kernel/src/policy/envelopes.ts"
const POLICY_TEST = "packages/kernel/test/policy.test.ts"
const AUTHORIZATION = "packages/kernel/src/supervisor/authorization.ts"
const RECEIPTS = "packages/kernel/src/supervisor/receipts.ts"
const REHEARSAL = "packages/kernel/src/supervisor/rehearsal.ts"
const REHEARSAL_TEST = "packages/kernel/test/rehearsal.test.ts"
const DECISIONS = "packages/kernel/src/supervisor/decisions.ts"
const AUTONOMY_TEST = "packages/kernel/test/autonomy.test.ts"
const RELEASE_TEST = "packages/kernel/test/release.test.ts"
const NOTIFY_TEST = "packages/kernel/test/notify.test.ts"
const SWARM = "packages/kernel/src/supervisor/swarm.ts"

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
    name: "verdict: a stale verdict still executes", decision: "D90", file: AUTHORIZATION,
    find: "row.commit_sha !== head || (t.branch && !head)", replace: "false",
    test: SUPERVISOR_TEST, match: "a verdict counts for the commit and the criteria it judged",
  },
  {
    name: "stop: a running check is left alive", decision: "D90", file: SUPERVISOR,
    find: "    for (const r of this.running.values()) r.abort.abort()\n", replace: "",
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
    find: "await runAsync(confine(argv), cwd, env, timeout, abort.signal)", replace: "await runAsync(argv, cwd, env, timeout, abort.signal)",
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
    find: '"bwrap", "--unshare-pid",', replace: '"bwrap",',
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
    find: "const wait = this.engineWait(engineId, now, parent)\n    if (wait) return wait.reason", replace: "",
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
    find: 'const gate = this.admit(this.org.role("ceo"), now)', replace: "const gate = { cap: 1 }",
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
  {
    name: "control: a broken interrupt file allows execution", decision: "D99", file: CONTROL,
    find: "return [{ level: \"L5\", target: \"*\", reason }]", replace: "return []",
    test: SUPERVISOR_TEST, match: "unreadable controls stop verified actions",
  },
  {
    name: "gate: role pauses are ignored at admission", decision: "D99", file: SUPERVISOR,
    find: "const blocked = this.interrupt(role, ticket, activeControl(this.root), spender)", replace: "const blocked = this.interrupt({ ...role, role: \"\" }, ticket, activeControl(this.root), spender)",
    test: SUPERVISOR_TEST, match: "L1 stops both automatic and manual starts",
  },
  {
    name: "gate: a company tool ignores a new halt", decision: "D99", file: TOOLS,
    find: "const refusal = this.host.refusal(binding)", replace: "const refusal = undefined",
    test: SUPERVISOR_TEST, match: "a halted session cannot move its ticket",
  },
  {
    name: "gate: a late structured report bypasses a new halt", decision: "D99", file: SUPERVISOR,
    find: "abort.signal.aborted || this.stopping || this.interrupt(running, this.store.ticket(p.ticketId), activeControl(this.root), spender)", replace: "abort.signal.aborted || this.stopping",
    test: SUPERVISOR_TEST, match: "a halted session cannot move its ticket",
  },
  {
    name: "gate: an in-flight check reserves no slot", decision: "D99", file: SUPERVISOR,
    find: "this.config.runtime.max_concurrent_sessions - this.running.size", replace: "this.config.runtime.max_concurrent_sessions - [...this.running.values()].filter((r) => this.store.session(r.sessionId)).length",
    test: SUPERVISOR_TEST, match: "a check holds the last slot",
  },
  {
    name: "lease: a helper clears another supervisor’s lease", decision: "D99", file: SUPERVISOR,
    find: "    await this.tools.close()", replace: "    for (const t of this.store.allTickets()) if (t.lease_holder) this.store.releaseLease(t.id, t.lease_holder)\n    await this.tools.close()",
    test: SUPERVISOR_TEST, match: "the lease, check, notes and verdict name the actual session",
  },
  {
    name: "lease: the judge has another session id", decision: "D99", file: SUPERVISOR,
    find: "sessionId, ticketId: t.id, role, cwd, prompt, outputSchema: jsonSchema(Verdict), cap,", replace: "ticketId: t.id, role, cwd, prompt, outputSchema: jsonSchema(Verdict), cap,",
    test: SUPERVISOR_TEST, match: "the lease, check, notes and verdict name the actual session",
  },
  {
    name: "handoff: an old producer can change the action", decision: "D99", file: TOOLS,
    find: "if (t.lease_holder !== b.sessionId) throw new ToolError", replace: "if (false) throw new ToolError",
    test: SUPERVISOR_TEST, match: "a producer that lost its lease",
  },
  {
    name: "handoff: a report overrides an unread note", decision: "D99", file: SUPERVISOR,
    find: "if (this.store.unseenComments(ticketId).length > 0) {", replace: "if (false) {",
    test: SUPERVISOR_TEST, match: "a report alone cannot finish past an unread note",
  },
  {
    name: "sandbox: project checks inherit model credentials", decision: "D99", file: SUPERVISOR,
    find: "executorEnv([\"LANG\", \"LC_ALL\", \"TZ\", \"CI\"], this.env)", replace: "executorEnv([\"LANG\", \"ANTHROPIC_API_KEY\"], this.env)",
    test: SUPERVISOR_TEST, match: "auto, on a host whose sandbox passes the probe",
    unless: () => { const d = decideSandbox("auto"); return d.kind === undefined ? d.detail : undefined },
  },
  {
    name: "audit: a refresh replaces graded tickets", decision: "D100", file: AUDIT,
    find: "saved ? JSON.parse(saved) : draw", replace: "false ? JSON.parse(saved) : draw",
    test: AUDIT_TEST, match: "one fixed weekly sample",
  },
  {
    name: "audit: a verdict is disclosed inside a blind ticket", decision: "D100", file: API,
    find: "ticket, events: handoff ? [handoff] : [], sessions: []", replace: "ticket, events: handoff ? [handoff] : [], sessions: ctx.store.sessionsForTicket(id)",
    test: DASHBOARD_TEST, match: "ticket detail has the diff",
  },
  {
    name: "audit: a changed verdict still accepts the old grade", decision: "D100", file: AUDIT,
    find: " || v.id !== e.verdictId", replace: "",
    test: AUDIT_TEST, match: "changed judgments cannot be graded",
  },
  {
    name: "audit: an unfinished sample counts as a full audit", decision: "D100", file: AUDIT,
    find: "if (remaining.length) throw new AuditError", replace: "if (false) throw new AuditError",
    test: AUDIT_TEST, match: "one fixed weekly sample",
  },
  {
    name: "graduation: approval ignores the freeze", decision: "D100", file: AUDIT,
    find: "graduation(store, config, action, now, activeControl(root))", replace: "graduation(store, config, action, now, [])",
    test: AUDIT_TEST, match: "promotion rechecks evidence",
  },
  {
    name: "release: promotion includes later untested work", decision: "D101", file: SUPERVISOR,
    find: "const source = rc ? `${rc.tag}^{commit}` : \"HEAD\"", replace: "const source = \"HEAD\"",
    test: RELEASE_TEST, match: "promotion tags only the tested candidate",
  },
  {
    name: "release: a frozen company can tag a release", decision: "D101", file: SUPERVISOR,
    find: "if (this.stopping || activeControl(this.root).some((i) => i.level === \"L3\" || i.level === \"L4\" || i.level === \"L5\")) return undefined", replace: "if (this.stopping) return undefined",
    test: RELEASE_TEST, match: "a freeze keeps the current release live",
  },
  {
    name: "rollback: the organization overwrites local edits", decision: "D101", file: ORG,
    find: "if (dirty) throw new OrgError", replace: "if (false) throw new OrgError",
    test: RELEASE_TEST, match: "L5 takes precedence over rollback",
  },
  {
    name: "replay: the replay batch ignores the session gate", decision: "D101", file: SUPERVISOR,
    find: "const gate = this.admit(role, now, t, undefined, \"improvement\")", replace: "const gate = { cap: 1 }",
    test: RELEASE_TEST, match: "a judge-side candidate is re-judged",
  },
  {
    name: "audit: restarts reset the first audit deadline", decision: "D100", file: SUPERVISOR,
    find: "this.store.getMeta(\"audit:origin\") ?? now", replace: "this.store.getMeta(\"boot_at\") ?? now",
    test: SUPERVISOR_TEST, match: "restarting the supervisor cannot postpone",
  },
  {
    name: "audit: reworked tickets can still be graded", decision: "D100", file: AUDIT,
    find: " || store.judgmentMismatch(t, v)", replace: "",
    test: AUDIT_TEST, match: "a grade cannot attach",
  },
  {
    name: "graduation: pre-demotion grades count toward recovery", decision: "D100", file: AUDIT,
    find: ".filter((l) => l.at > since)", replace: "",
    test: AUDIT_TEST, match: "a demotion needs fresh evidence",
  },
  {
    name: "graduation: restoring autonomy also lowers the registry tier", decision: "D100", file: AUDIT,
    find: "if (demotions) store.undemote(action)", replace: "if (false) store.undemote(action)",
    test: AUDIT_TEST, match: "a demotion needs fresh evidence",
  },
  {
    name: "graduation: a canary miss cannot delay a promotion", decision: "D100", file: AUDIT,
    find: "canaryMisses: store.canaryMissesSince(action, window)", replace: "canaryMisses: 0",
    test: AUDIT_TEST, match: "a demotion needs fresh evidence",
  },
  {
    name: "replay: a later retry replaces the originally graded ticket", decision: "D101", file: STORE,
    find: "SELECT w.ticket, v.commit_sha AS head", replace: "SELECT json_set(w.ticket, '$.goal', t.goal) AS ticket, v.commit_sha AS head",
    test: RELEASE_TEST, match: "a judge-side candidate is re-judged",
  },
  {
    name: "replay: the judge can read the live ticket", decision: "D101", file: TOOLS,
    find: "const tools = binding.noTools ? [] : toolsFor(binding.kind)", replace: "const tools = toolsFor(binding.kind)",
    test: RELEASE_TEST, match: "a judge-side candidate is re-judged",
  },
  {
    name: "rollback: the rollback includes the Operator’s canaries", decision: "D101", file: ORG,
    find: "\"improvement\", \"evals/rubrics\"", replace: "\"improvement\", \"evals\"",
    test: RELEASE_TEST, match: "L5 takes precedence over rollback",
  },
  {
    name: "canary: a missed violation leaves improvement unfrozen", decision: "D102", file: TOOLS,
    find: "if (r.decision === \"concur\") host.missedCanary(t)", replace: "",
    test: SUPERVISOR_TEST, match: "a missed COO canary is retired",
  },
  {
    name: "canary: the related action stays at its old tier", decision: "D102", file: TOOLS,
    find: "if (t.action) host.store.demote(t.action, \"canary approved by the COO\", now)", replace: "",
    test: SUPERVISOR_TEST, match: "a missed COO canary is retired",
  },
  {
    name: "canary: ticket history reveals the source of a proposal", decision: "D102", file: TOOLS,
    find: "if (b.kind === \"coo\") {\n        if (!pendingReview(t))", replace: "if (false) {\n        if (!pendingReview(t))",
    test: SUPERVISOR_TEST, match: "a missed COO canary is retired",
  },
  {
    name: "approval: COO concurrence overrides a later demotion", decision: "D102", file: AUTHORIZATION,
    find: ' && changeRisk(config, store, t, root, tag, now).tier !== "T3"', replace: "",
    test: SUPERVISOR_TEST, match: "a demotion after COO concurrence",
  },
  {
    name: "verdict: changing the action reuses the old approval", decision: "D102", file: STORE,
    find: "if (subject.action !== t.action || subject.project !== t.project) return", replace: "if (false) return",
    test: SUPERVISOR_TEST, match: "a change of action after judgment",
  },
  {
    name: "audit: a later merge erases the diff", decision: "D102", file: API,
    find: "if (subject?.base_sha && subject.commit_sha", replace: "if (false && subject?.base_sha && subject.commit_sha",
    test: SUPERVISOR_TEST, match: "a ticket end to end",
  },
  {
    name: "control: a missing control file permits hook execution", decision: "D99", file: "packages/kernel/src/hooks/interrupts.ts",
    find: "try: () => readFile(path, \"utf8\"),", replace: "try: () => readFile(path, \"utf8\").catch(() => '{\"active\":[]}'),",
    test: "packages/kernel/test/hook.test.ts", match: "a missing control file stops the session",
  },
  {
    name: "doctor: the probe has no control file", decision: "D99", file: "packages/kernel/src/cli.ts",
    find: "writeControl(scratch, [])", replace: "",
    test: CLI_TEST, match: "a fresh company passes doctor",
  },
  {
    name: "replay: missing evidence stops the rest of the company", decision: "D101", file: SUPERVISOR,
    find: "if (this.replayError !== reason) void this.notifier.send", replace: "throw e; void this.notifier.send",
    test: RELEASE_TEST, match: "an unavailable replay commit holds the candidate",
  },
  {
    name: "canary: the kernel accepts an unregistered target", decision: "D102", file: "packages/kernel/src/supervisor/canaries.ts",
    find: "if (config.actions.some((a) => a.id === entry.action))", replace: "if (true)",
    test: SCAFFOLD_TEST, match: "a canary needs a registered action",
  },
  {
    name: "approval: an outdated judgment still reaches the inbox", decision: "D102", file: SUPERVISOR,
    find: "\n    if (!this.judgmentCurrent(t, repo, now, version)) return", replace: "",
    test: SUPERVISOR_TEST, match: "a change of action after judgment",
  },
  {
    name: "pause: an edit during engine import is ignored", decision: "D104", file: "packages/kernel/src/cli/operator.ts",
    find: 'if (readFileSync(file, "utf8") !== before) throw', replace: "if (false) throw",
    test: CLI_TEST, match: "a project pause while loading the engine",
  },
  {
    name: "smoke: a ready company without a lock gets a second launcher", decision: "D103", file: "packages/kernel/src/store/ownership.ts",
    find: 'operation === "supervisor" && supervisorPid(root)', replace: "false",
    test: CLI_TEST, match: "live supervisor PID",
  },
  {
    name: "smoke: another launcher passes preflight", decision: "D103", file: "packages/kernel/src/store/ownership.ts",
    find: "PRAGMA busy_timeout=0; BEGIN EXCLUSIVE", replace: "PRAGMA busy_timeout=0",
    test: CLI_TEST, match: "supervise and smoke exclude each other",
  },
  {
    name: "smoke: dispatches ordinary work", decision: "D103", file: SUPERVISOR,
    find: "const denied = this.tryStart(t, kind, this.now())", replace: "await this.tick(); const denied = this.tryStart(t, kind, this.now())",
    test: CLI_TEST, match: "smoke runs only its own branch",
  },
  {
    name: "smoke: the agent gets the normal tool list", decision: "D103", file: TOOLS,
    find: "if (binding.smoke) return", replace: "if (false) return",
    test: CLI_TEST, match: "smoke runs only its own branch",
  },
  {
    name: "smoke: diagnostic verdicts enter the blind audit", decision: "D103", file: STORE,
    find: " AND t.opened_by <> 'smoke'", replace: "",
    test: CLI_TEST, match: "smoke runs only its own branch",
  },
  {
    name: "smoke: commits existing work on an unborn branch", decision: "D103", file: SUPERVISOR,
    find: "if (!hasCommits(repo)) throw", replace: "if (false) throw",
    test: SUPERVISOR_TEST, match: "smoke never makes the first commit",
  },
  {
    name: "smoke: takes over another company's checkout", decision: "D103", file: SUPERVISOR,
    find: "`smoke-${t.id}-${this.bootId}`", replace: "t.id",
    test: CLI_TEST, match: "smoke runs only its own branch",
  },
  {
    name: "smoke: a different file reaches Verification", decision: "D103", file: SUPERVISOR,
    find: "if (kind === \"verification\") checkSmokeBranch(t, repo, branch)", replace: "",
    test: SUPERVISOR_TEST, match: "a different file is refused before starting",
  },
  {
    name: "smoke: a crashed probe can be picked up as work", decision: "D103", file: SUPERVISOR,
    find: "if (t.opened_by === \"smoke\") closeSmoke", replace: "if (false) closeSmoke",
    test: SUPERVISOR_TEST, match: "an interrupted diagnostic never becomes work",
  },
  {
    name: "pause: an approved or verified action still runs", decision: "D104", file: SUPERVISOR,
    find: "const held = (t: Ticket) => projectPaused(this.config, t) ||", replace: "const held = (t: Ticket) =>",
    test: RELEASE_TEST, match: "a project pause holds verified",
  },
  {
    name: "pause: edits before the first tick go unnoticed", decision: "D104", file: SUPERVISOR,
    find: "if (stamp === this.configStamp) return", replace: "if (this.firstTick || stamp === this.configStamp) return",
    test: RELEASE_TEST, match: "a project pause holds verified",
  },
  {
    name: "recovery: an ordinary transition releases the ticket", decision: "D104", file: STORE,
    find: "if (held) throw new HeldForRecovery", replace: "if (false) throw new HeldForRecovery",
    test: RELEASE_TEST, match: "postcheck recovery belongs to its named action",
  },
  {
    name: "recovery: a rejection closes without an undo", decision: "D104", file: DECISIONS,
    find: "if (decision === \"rejected\" && undoOnReject(log))", replace: "if (false)",
    test: RELEASE_TEST, match: "postcheck recovery belongs to its named action",
  },
  {
    name: "USD: counts actions instead of dollars", decision: "D105", file: ENVELOPES,
    find: "exceeded: over(inScope, e.limit)", replace: "exceeded: inScope.length + 1 > e.limit",
    test: POLICY_TEST, match: "USD envelopes add charges",
  },
  {
    name: "USD: the monthly ceiling ignores other envelopes", decision: "D105", file: ENVELOPES,
    find: "over(monthly, config.policy.t3.spend_monthly_usd)", replace: "over(inScope, config.policy.t3.spend_monthly_usd)",
    test: POLICY_TEST, match: "unknown charges and company-wide",
  },
  {
    name: "USD: an unpriced action can run autonomously", decision: "D105", file: ENVELOPES,
    find: "if (action.max_cost_usd === undefined) return", replace: "if (false) return",
    test: POLICY_TEST, match: "unknown charges and company-wide",
  },
  {
    name: "USD: the current command is omitted from reservations", decision: "D105", file: SUPERVISOR,
    find: "inputs: { branch: t.branch, deliverable, ...charge }", replace: "inputs: { branch: t.branch, deliverable }",
    test: RELEASE_TEST, match: "USD starts reserve their maximum",
  },
  {
    name: "approval: the approved target loses its executor version", decision: "D102", file: AUTHORIZATION,
    find: "project?.merge, version,", replace: "project?.merge,",
    test: RELEASE_TEST, match: "approval binds the bytes",
  },
  {
    name: "USD: an old approval covers a new charge", decision: "D105", file: AUTHORIZATION,
    find: "if (!t.action || store.getMeta(`approval:${t.id}`) !== approvalKey(config, t, version))", replace: "if (!t.action)",
    test: RELEASE_TEST, match: "USD starts reserve their maximum",
  },
  {
    name: "USD: manual work reserves nothing", decision: "D105", file: STORE,
    find: "FROM inbox WHERE kind = 'manual_action' AND status = 'open'", replace: "FROM inbox WHERE 0",
    test: RELEASE_TEST, match: "manual USD actions reserve funds",
  },
  {
    name: "USD: the agent names the cost of the proposal", decision: "D105", file: TOOLS,
    find: "expected_cost: costNotice(host.config, t.action) ?? submitted.expected_cost", replace: "expected_cost: submitted.expected_cost",
    test: RELEASE_TEST, match: "USD starts reserve their maximum",
  },
  {
    name: "budget: the local month starts at UTC midnight", decision: "D105", file: ENVELOPES,
    find: "timeZone: config.company.timezone", replace: "timeZone: \"UTC\"",
    test: POLICY_TEST, match: "company month starts at local midnight",
  },
  {
    name: "config: an unrelated staged edit gets committed", decision: "D106", file: "packages/kernel/src/config/commit.ts",
    find: "\"commit\", \"--only\", \"-qm\", message, \"--\", file", replace: "\"commit\", \"-a\", \"-qm\", message",
    test: CLI_TEST, match: "pausing a project commits only",
  },
  {
    name: "projects: a refused save silently cancels open tickets", decision: "D106", file: PROJECTS,
    find: 'publish(next, `project remove ${id}`)', replace: 'try { publish(next, `project remove ${id}`) } catch {}',
    test: PROJECTS_TEST, match: "a failed forced removal restores every ticket",
  },
  {
    name: "projects: force removes a running command", decision: "D106", file: PROJECTS,
    find: " || store.ticketRunning(t.id)", replace: "",
    test: PROJECTS_TEST, match: "a failed forced removal restores every ticket",
  },
  {
    name: "recovery gate: declaring undo is enough evidence", decision: "D107", file: AUTHORIZATION,
    find: 'const KERNEL_GATES = new Set(["verification-approved",', replace: 'const KERNEL_GATES = new Set(["rollback-tested", "verification-approved",',
    test: RELEASE_TEST, match: "a declared undo alone never passes",
  },
  {
    name: "recovery gate: a declared executor can lack an undo", decision: "D107", file: AUTHORIZATION,
    find: '(g === "rollback-tested" && executor && !executor.undo) ||', replace: "",
    test: RELEASE_TEST, match: "rollback-tested requires an undo",
  },
  {
    name: "receipt: accept another idempotency key", decision: "D108", file: RECEIPTS,
    find: "proof.key !== row.idem_key || ", replace: "",
    test: RELEASE_TEST, match: "an unconfirmed payment holds",
  },
  {
    name: "receipt: a partial refund returns the full amount", decision: "D108", file: RECEIPTS,
    find: " || proof.amount_usd !== row.max_usd", replace: "",
    test: RELEASE_TEST, match: "a partial, unrelated or reused refund",
  },
  {
    name: "receipt: issue a second refund when the first result is uncertain", decision: "D108", file: DECISIONS,
    find: 'if (!paid || !receipt(store, log.id, "refund")) {', replace: "if (true) {",
    test: RELEASE_TEST, match: "a partial, unrelated or reused refund",
  },
  {
    name: "receipt: declining a delivery makes a proven charge impossible to refund", decision: "D108", file: DECISIONS,
    find: 'if (charge) store.db.run("UPDATE action_log SET status=', replace: 'if (charge && decision === "approved") store.db.run("UPDATE action_log SET status=',
    test: RELEASE_TEST, match: "a confirmed charge remains refundable",
  },
  {
    name: "receipt: an overcharge is silently accepted", decision: "D108", file: RECEIPTS,
    find: 'kind === "charge" && proof.amount_usd > row.max_usd!', replace: "false",
    test: RELEASE_TEST, match: "an actual overcharge is booked",
  },
  {
    name: "artifact: approval survives an overwrite at the same path", decision: "D109", file: "packages/kernel/src/supervisor/artifacts.ts",
    find: "realpathSync(cwd), executor, files", replace: "realpathSync(cwd), executor",
    test: RELEASE_TEST, match: "approval binds the bytes",
  },
  {
    name: "recovery: another verification session supplies the proof", decision: "D109", file: REHEARSAL,
    find: " && c.session_id === verdict.session_id", replace: "",
    test: REHEARSAL_TEST, match: "an exit code or printed claim",
  },
  {
    name: "recovery: undo leaves the test state changed", decision: "D109", file: REHEARSAL,
    find: "if (restored !== before) return failed", replace: "if (false) return failed",
    test: REHEARSAL_TEST, match: "an exit code or printed claim",
  },
  {
    name: "model budget: a session ignores pending chat and translation", decision: "D110", file: SUPERVISOR,
    find: "return [...this.running.values(), ...this.support.values()]", replace: "return [...this.running.values()]",
    test: SUPERVISOR_TEST, match: "translation and ask can exhaust",
  },
  {
    name: "model budget: a subscription comparison pauses a department", decision: "D110", file: SUPERVISOR,
    find: "        if (advisory) {\n          // A subscription burst", replace: "        if (false) {\n          // A subscription burst",
    test: SUPERVISOR_TEST, match: "burst after an idle week",
  },
  {
    name: "settings: Git alone is mistaken for a finished transaction", decision: "D111", file: "packages/kernel/src/config/commit.ts",
    find: "e.sql && store.getMeta(RECEIPT) === e.id", replace: "e.sql",
    test: CLI_TEST, match: "SIGKILL after Git commit",
  },
  {
    name: "settings: stale recovery reverts a later edit", decision: "D111", file: "packages/kernel/src/config/commit.ts",
    find: "if (e.id !== expectedId)", replace: "if (false)",
    test: "packages/kernel/test/projects.test.ts", match: "late cleanup cannot erase",
  },
  {
    name: "settings: a delayed cleanup clears a different writer's journal", decision: "D111", file: "packages/kernel/src/config/commit.ts",
    find: "if (describeEdit(root)?.id === edit.id) finish()", replace: "finish()",
    test: "packages/kernel/test/projects.test.ts", match: "late cleanup cannot erase",
  },
  {
    name: "pilot: other projects supply missing grades", decision: "D112", file: "packages/kernel/src/supervisor/pilot.ts",
    find: "json_extract(w.ticket,'$.project')=?", replace: "? IS NOT NULL",
    test: AUDIT_TEST, match: "empty or unrelated audits",
  },
  {
    name: "workload: every successful session counts as a delivery", decision: "D119", file: "packages/kernel/src/supervisor/workload.ts",
    find: 'ends.filter((e) => e.state === "done")', replace: "ends",
    test: AUDIT_TEST, match: "a successful session is not a completion",
  },
  {
    name: "workload: an operator note does not count as help", decision: "D119", file: "packages/kernel/src/supervisor/workload.ts",
    find: "AND c.author='operator'", replace: "AND 0",
    test: AUDIT_TEST, match: "a completion keeps earlier requests",
  },
  {
    name: "workload: a later rollback erases an earlier week", decision: "D119", file: "packages/kernel/src/supervisor/workload.ts",
    find: "AND h.at<? ORDER BY h.id", replace: "AND ? IS NOT NULL ORDER BY h.id",
    test: AUDIT_TEST, match: "a completion keeps earlier requests",
  },
  {
    name: "workload: outcome receipts hold the pilot", decision: "D119", file: "packages/kernel/src/supervisor/pilot.ts",
    find: "w.incidents.length", replace: "w.incidents.length || w.outcomes.length",
    test: AUDIT_TEST, match: "a follow-up measurement is not an incident",
  },
  {
    name: "workload: cutting only approvals looks like less assistance", decision: "D119", file: "packages/kernel/src/supervisor/pilot.ts",
    find: "second.extra_per_completion < first.extra_per_completion", replace: "true",
    test: AUDIT_TEST, match: "two linked weekly samples",
  },
  {
    name: "autonomy: an empty report counts as a delivery", decision: "D114", file: "packages/kernel/src/supervisor/documents.ts",
    find: "if (!body.trim()) return", replace: "if (false) return",
    test: AUTONOMY_TEST, match: "a positive verdict cannot deliver a file of type empty",
  },
  {
    name: "autonomy: a symlink stands in for a reviewed report", decision: "D114", file: "packages/kernel/src/supervisor/documents.ts",
    find: "/^100644 blob", replace: "/^(?:100644|120000) blob",
    test: AUTONOMY_TEST, match: "a positive verdict cannot deliver a file of type link",
  },
  {
    name: "autonomy: a withdrawn draft still reads as active", decision: "D114", file: "packages/kernel/src/supervisor/documents.ts",
    find: "AND status='done' AND rolled_back=0\n      AND", replace: "AND status='done'\n      AND",
    test: AUTONOMY_TEST, match: "report, draft and observation",
  },
  {
    name: "autonomy: a valid plan keeps waking on an empty backlog", decision: "D115", file: SUPERVISOR,
    find: "const idleWake = !reviewed && backlogEmpty", replace: "const idleWake = backlogEmpty",
    test: AUTONOMY_TEST, match: "a completed plan suppresses idle reruns",
  },
  {
    name: "autonomy: an old cannot-score answer releases a new block", decision: "D115", file: DECISIONS,
    find: "if (!currentScoringRequest(store, item))", replace: "if (false)",
    test: AUTONOMY_TEST, match: "a stale cannot-score item never",
  },
  {
    name: "autonomy: a numbered non-goal authorizes a growth experiment", decision: "D115", file: "packages/kernel/src/supervisor/portfolio.ts",
    find: "if (!enabled || !/", replace: "if (!/",
    test: AUTONOMY_TEST, match: "only concrete numbered objectives",
  },
  {
    name: "autonomy: two failures of one ticket count twice", decision: "D116", file: "packages/kernel/src/supervisor/frontier.ts",
    find: "if (!list.some((item) => item.ticket === e.ticket)) list.push(e)", replace: "list.push(e)",
    test: AUTONOMY_TEST, match: "two failures on one ticket",
  },
  {
    name: "autonomy: an invented evidence id funds a proposal", decision: "D116", file: "packages/kernel/src/supervisor/swarm.ts",
    find: "idea.evidence.some((id) => !f.evidence.some((e) => e.id === id))", replace: "false",
    test: AUTONOMY_TEST, match: "two failures on one ticket",
  },
  {
    name: "autonomy: a vote is accepted after the scope changes", decision: "D116", file: "packages/kernel/src/supervisor/swarm.ts",
    find: "    if (fresh?.fingerprint !== f.fingerprint || fresh.revision !== f.revision) return close(store, r, now, \"stale\", \"Scope or evidence changed before selection\")", replace: "",
    test: AUTONOMY_TEST, match: "a stale CEO choice",
  },
  {
    name: "autonomy: the two analysts review themselves", decision: "D116", file: "packages/kernel/src/supervisor/swarm.ts",
    find: "return analyst.engine !== reviewer.engine || analyst.model !== reviewer.model", replace: "return true",
    test: AUTONOMY_TEST, match: "only concrete numbered objectives",
  },
  {
    name: "autonomy: more than one organization file can ride the winning ticket", decision: "D116", file: "packages/kernel/src/supervisor/swarm.ts",
    find: "paths.length !== 1 || paths[0] !== r.target", replace: "paths[0] !== r.target",
    test: AUTONOMY_TEST, match: "a restart after analysis",
  },
  {
    name: "autonomy: a read-only reviewer can file a change", decision: "D116", file: SUPERVISOR,
    find: "noTools: !!p.replay || !!p.study", replace: "noTools: !!p.replay",
    test: AUTONOMY_TEST, match: "two independent hypotheses",
  },
  {
    name: "autonomy: the selected experiment opens unrelated tickets", decision: "D116", file: TOOLS,
    find: "if (experiment && [", replace: "if (false && [",
    test: AUTONOMY_TEST, match: "two independent hypotheses",
  },
  {
    name: "autonomy: the second lane forgets previous charges", decision: "D116", file: "packages/kernel/src/supervisor/swarm.ts",
    find: "let remaining = r.budget - spent - jobs.filter", replace: "let remaining = r.budget - jobs.filter",
    test: AUTONOMY_TEST, match: "one slot serializes",
  },
  {
    name: "autonomy: an unfunded question consumes a daily opportunity", decision: "D116", file: "packages/kernel/src/supervisor/swarm.ts",
    find: "if (budget + 1e-9 >= 3 * MIN_SESSION_USD)", replace: "if (true)",
    test: AUTONOMY_TEST, match: "only concrete numbered objectives",
  },
  {
    name: "autonomy: a dropped milestone still starts production", decision: "D116", file: SUPERVISOR,
    find: "const outside = scopeRefusal(this.store, this.config, this.root, t)\n", replace: "const outside = undefined\n",
    test: AUTONOMY_TEST, match: "a stopped experiment cannot outlive",
  },
  {
    name: "autonomy: a discarded intervention gets another review", decision: "D116", file: "packages/kernel/src/supervisor/swarm.ts",
    find: "if (pastIdeas.some(", replace: "if (false && pastIdeas.some(",
    test: AUTONOMY_TEST, match: "a repeated idea and expired evidence",
  },
  {
    name: "autonomy: a placeholder target buys an app change", decision: "D116", file: "packages/kernel/src/supervisor/frontier.ts",
    find: "(!baselineOnly || a.id === \"research.report\" || a.id === \"ops.observe\")", replace: "true",
    test: AUTONOMY_TEST, match: "an unmeasured objective can commission",
  },
  {
    name: "autonomy: only the first project can get a fresh investigation", decision: "D116", file: "packages/kernel/src/supervisor/frontier.ts",
    find: "if (result.length < 2) return result", replace: "if (true) return result",
    test: AUTONOMY_TEST, match: "a new measurement on the first project",
  },
  {
    name: "autonomy: a retracted objective can still authorize growth work", decision: "D116", file: "packages/kernel/src/supervisor/swarm.ts",
    find: "cited.some((e) => !goals.includes(e.text))", replace: "false",
    test: AUTONOMY_TEST, match: "a stopped experiment cannot outlive",
  },
  {
    name: "autonomy: a later attempt owns all verdicts on the ticket", decision: "D118", file: STORE,
    find: "AND e.at<=v.at ORDER BY e.id", replace: "ORDER BY e.id",
    test: "packages/kernel/test/store.test.ts", match: "canary scores follow the production lease",
  },
  {
    name: "autonomy: a candidate is judged against its own rejection rate", decision: "D118", file: SUPERVISOR,
    find: "const baselineSample = this.store.canarySample(this.org.tag, rc.at)", replace: "const baselineSample = candidateSample",
    test: RELEASE_TEST, match: "an incumbent judge cannot make",
  },
  {
    name: "autonomy: missing scores meet the canary floor", decision: "D118", file: STORE,
    find: "WHERE v.at>=? AND v.verdict IN ('approve','reject')", replace: "WHERE v.at>=?",
    test: RELEASE_TEST, match: "a cannot-score verdict provides no evidence",
  },
  {
    name: "autonomy: a later reading rewrites the first baseline", decision: "D117", file: "packages/kernel/src/supervisor/outcomes.ts",
    find: "ref ? rows : rows.reverse()", replace: "rows",
    test: AUTONOMY_TEST, match: "a first measurement without a baseline",
  },
  {
    name: "autonomy: the wrong producer lease counts as exposure", decision: "D117", file: "packages/kernel/src/supervisor/frontier.ts",
    find: "AND s.id=(SELECT h.actor", replace: "AND s.id!=(SELECT h.actor",
    test: AUTONOMY_TEST, match: "two independent hypotheses",
  },
  {
    name: "autonomy: a measurement taken at completion counts as later", decision: "D117", file: "packages/kernel/src/supervisor/feedback.ts",
    find: "o.observed_at <= finished", replace: "o.observed_at < finished",
    test: AUTONOMY_TEST, match: "a measured experiment binds",
  },
  {
    name: "autonomy: another analytics stream changes the result", decision: "D117", file: "packages/kernel/src/supervisor/outcomes.ts",
    find: "ref.source !== o.source || ", replace: "",
    test: AUTONOMY_TEST, match: "a measured experiment binds",
  },
  {
    name: "autonomy: production on an earlier release counts as evidence", decision: "D117", file: "packages/kernel/src/supervisor/outcomes.ts",
    find: "Math.min(now, end), release)", replace: "Math.min(now, end))",
    test: AUTONOMY_TEST, match: "two independent hypotheses",
  },
  {
    name: "alerts: jitter splits a single quota window", decision: "D120", file: "packages/kernel/src/supervisor/quota.ts",
    find: "Math.abs(w.resets_at - prior.reset) < QUOTA_POLL_MS", replace: "w.resets_at === prior.reset",
    test: SUPERVISOR_TEST, match: "a quota warning survives restart",
  },
  {
    name: "alerts: a failed quota warning is dropped", decision: "D120", file: "packages/kernel/src/supervisor/quota.ts",
    find: "if (same && !prior.accepted)", replace: "if (same)",
    test: "packages/kernel/test/quota.test.ts", match: "an unconfirmed quota warning",
  },
  {
    name: "alerts: an HTTP error counts as delivery", decision: "D120", file: "packages/kernel/src/supervisor/notify.ts",
    find: "if (!res.ok) return", replace: "if (false) return",
    test: NOTIFY_TEST, match: "open decisions retry only failed destinations",
  },
  {
    name: "alerts: confirmed destinations get a second copy", decision: "D120", file: "packages/kernel/src/supervisor/notify.ts",
    find: "if (delivered.has(id)) continue", replace: "",
    test: NOTIFY_TEST, match: "open decisions retry only failed destinations",
  },
  {
    name: "alerts: two ticks race to send the same request", decision: "D120", file: SUPERVISOR,
    find: "this.notifications.has(kind) || ", replace: "",
    test: NOTIFY_TEST, match: "overlapping ticks share",
  },
  {
    name: "alerts: an unavailable channel is contacted on every tick", decision: "D120", file: "packages/kernel/src/supervisor/inbox-alerts.ts",
    find: "if (retry && retry.at > now) continue", replace: "",
    test: NOTIFY_TEST, match: "an unavailable destination backs off",
  },
  {
    name: "follow-up: a growth proposal can set an unbounded deadline", decision: "D121", file: SWARM,
    find: "maximum: 14 * 24", replace: "maximum: 9999",
    test: AUTONOMY_TEST, match: "a young project gets a measured experiment",
  },
  {
    name: "follow-up: the losing proposal sets the timer", decision: "D121", file: SWARM,
    find: "[ticket.id, idea.follow_up_hours]", replace: "[ticket.id, a.follow_up_hours!]",
    test: AUTONOMY_TEST, match: "a missed growth check survives restart",
  },
  {
    name: "follow-up: the check starts at selection instead of delivery", decision: "D121", file: STORE,
    find: "SET due_at=? + after_hours * 3600000", replace: "SET due_at=? + 0",
    test: AUTONOMY_TEST, match: "a missed growth check survives restart",
  },
  {
    name: "follow-up: a restart forgets due experiments", decision: "D121", file: SUPERVISOR,
    find: "checkFollowUps(this.store, now)", replace: "",
    test: AUTONOMY_TEST, match: "a missed growth check survives restart",
  },
  {
    name: "follow-up: a late measurement stays hidden by the first miss", decision: "D121", file: SWARM,
    find: "follow_up?.result === \"missing\" && outcome.status === \"awaiting\"", replace: "follow_up?.result === \"missing\"",
    test: AUTONOMY_TEST, match: "a missed growth check survives restart",
  },
  {
    name: "follow-up: rollback leaves a pending check", decision: "D121", file: STORE,
    find: "if (to === \"rolled_back\") this.db.run(\"UPDATE swarm_followups", replace: "if (false) this.db.run(\"UPDATE swarm_followups",
    test: AUTONOMY_TEST, match: "a first measurement without a baseline",
  },
  {
    name: "follow-up: a valid baseline gets reported as a gain", decision: "D121", file: SWARM,
    find: "status === \"awaiting\" ? \"missing\" : status, r.ticket_id", replace: "status === \"awaiting\" ? \"missing\" : \"observed\", r.ticket_id",
    test: AUTONOMY_TEST, match: "an unmeasured objective can commission",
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
    if (r.signal || r.error || /this test timed out after \d+ms/i.test(out)) {
      return { outcome: "STALE", detail: "the test was interrupted or timed out, so the change was not verified" }
    }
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

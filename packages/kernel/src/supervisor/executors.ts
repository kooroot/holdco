/**
 * Executors (D14, D50, D51): the kernel performs external actions after the tier check; agents never do.
 *   merge   local merge commit on the default branch (push when a remote exists), or a GitHub pull
 *           request merged with `gh` when the project says `merge: github`
 *   branch  nothing to do: the branch itself is the deliverable
 *   custom  an Operator-declared argv (`company.yaml:executors`) run with an env allowlist
 * Anything else ends in the Operator's inbox as `manual_action`.
 */
import { spawn, spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import * as NodePath from "node:path"
import type { Executor } from "../config/company.ts"
import { durationMs } from "../config/company.ts"
import { branchHead, defaultBranch } from "./worktrees.ts"

export interface ExecResult {
  readonly ok: boolean
  readonly outputs: Record<string, unknown>
  /** How to undo it (`holdco rollback <action-log-id>`). `{}` when the action cannot be undone. */
  readonly undo: Record<string, unknown>
  readonly error?: string
  /** Not finished yet (checks still running); the kernel retries on a later tick. */
  readonly pending?: boolean
  /** External command succeeded but its postcondition failed; preserve undo and do not auto-retry. */
  readonly applied?: boolean
  /**
   * D85: the command was killed (timeout or signal) before it reported, so it may or may not have taken effect.
   * The kernel never re-runs it; the Operator decides.
   */
  readonly unknown?: boolean
}

/** D85: how a ticket's note starts when the kernel does not know whether its external action took effect. */
export const OUTCOME_UNKNOWN = "outcome unknown:"

/** Kernel git: its own identity and no signing, whatever ~/.gitconfig says (a signing key would hang on pinentry). */
const GIT_ID = ["-c", "user.name=holdco", "-c", "user.email=holdco@localhost", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false"]
const git = (cwd: string, args: ReadonlyArray<string>) => spawnSync("git", [...GIT_ID, ...args], { cwd, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } })
const fail = (error: string): ExecResult => ({ ok: false, outputs: {}, undo: {}, error })

/**
 * Run `fn` in a kernel-owned detached worktree of `base`, so the Operator's own checkout is never touched: no
 * `git checkout` under their feet, no refusal because they have uncommitted edits or `base` checked out elsewhere.
 * A remote's `base` is fetched first so the merge lands on what origin has, not on a stale local branch.
 */
const onBase = (repo: string, base: string, fn: (wt: string) => ExecResult): ExecResult => {
  const hasRemote = git(repo, ["remote", "get-url", "origin"]).status === 0
  if (hasRemote) {
    const f = git(repo, ["fetch", "--quiet", "origin", base])
    if (f.status === 0) {
      // fast-forward the local base to origin when it is behind (never rewrite local commits the Operator made)
      const ahead = git(repo, ["rev-list", "--count", `origin/${base}..${base}`]).stdout.trim()
      if (ahead === "0") git(repo, ["update-ref", `refs/heads/${base}`, `origin/${base}`])
    }
  }
  const wt = NodePath.join(repo, ".claude", "worktrees", `kernel-${process.pid}-${Date.now()}`)
  const add = git(repo, ["worktree", "add", "--detach", wt, base])
  if (add.status !== 0) return fail(`cannot prepare a worktree of ${base}: ${add.stderr.trim()}`)
  try {
    return fn(wt)
  } finally {
    spawnSync("git", ["worktree", "remove", "--force", wt], { cwd: repo })
    spawnSync("git", ["worktree", "prune"], { cwd: repo })
  }
}

/** Merge `branch` into the repository's default branch with a merge commit; push when a remote exists. */
export const mergeBranch = (repo: string, branch: string, message: string): ExecResult => {
  const base = defaultBranch(repo)
  const head = branchHead(repo, branch)
  if (head === undefined) return fail(`branch ${branch} does not exist`)
  return onBase(repo, base, (wt) => {
    const before = git(wt, ["rev-parse", "HEAD"]).stdout.trim()
    const m = git(wt, ["merge", "--no-ff", "--no-edit", "-m", message, branch])
    if (m.status !== 0) {
      git(wt, ["merge", "--abort"])
      return fail(`merge conflict: ${m.stdout}${m.stderr}`.trim())
    }
    const after = git(wt, ["rev-parse", "HEAD"]).stdout.trim()
    // land it on the branch: a fast-forward of refs/heads/<base> (the Operator's checkout, if on base, sees it on their next status)
    const land = git(repo, ["update-ref", `refs/heads/${base}`, after, before])
    if (land.status !== 0) return fail(`could not update ${base}: ${land.stderr.trim()}`)
    if (git(repo, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout.trim() === base) spawnSync("git", ["-C", repo, "reset", "--quiet", "--merge", after], { encoding: "utf8" }) // keep the Operator's working tree in step
    let pushed = false
    let pushError = ""
    if (git(repo, ["remote", "get-url", "origin"]).status === 0) {
      const p = git(repo, ["push", "origin", `${base}:${base}`])
      pushed = p.status === 0
      if (!pushed) pushError = p.stderr.trim().split("\n").at(-1) ?? ""
    }
    return { ok: true, outputs: { repo, base, branch, before, after, pushed, ...(pushError ? { push_error: pushError } : {}) }, undo: { kind: "revert-merge", repo, base, merge: after } }
  })
}

/** Undo a merge by reverting the merge commit (safe even if later commits exist). */
export const revertMerge = (undo: Record<string, unknown>): ExecResult => {
  const repo = String(undo["repo"])
  const base = String(undo["base"])
  const merge = String(undo["merge"])
  return onBase(repo, base, (wt) => {
    const before = git(wt, ["rev-parse", "HEAD"]).stdout.trim()
    const r = git(wt, ["revert", "-m", "1", "--no-edit", merge])
    if (r.status !== 0) {
      git(wt, ["revert", "--abort"])
      return fail(r.stderr.trim())
    }
    const after = git(wt, ["rev-parse", "HEAD"]).stdout.trim()
    const land = git(repo, ["update-ref", `refs/heads/${base}`, after, before])
    if (land.status !== 0) return fail(`could not update ${base}: ${land.stderr.trim()}`)
    if (git(repo, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout.trim() === base) spawnSync("git", ["-C", repo, "reset", "--quiet", "--merge", after], { encoding: "utf8" })
    if (git(repo, ["remote", "get-url", "origin"]).status === 0) git(repo, ["push", "origin", `${base}:${base}`])
    return { ok: true, outputs: { reverted: merge, commit: after }, undo: {} }
  })
}

// ── GitHub merges (D51) ──────────────────────────────────────────────────────

export interface GhRunner {
  /** Run `gh <args>` in `cwd`; the default spawns the Operator's `gh`. */
  (cwd: string, args: ReadonlyArray<string>, env: Record<string, string>): { status: number | null; stdout: string; stderr: string }
}
const defaultGh: GhRunner = (cwd, args, env) => {
  const r = spawnSync("gh", [...args], { cwd, encoding: "utf8", env })
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? (r.error ? String(r.error) : "") }
}

export interface GithubMergeOptions {
  readonly repo: string
  readonly branch: string
  readonly title: string
  readonly body: string
  /** How long to wait for checks (ms); the default is 20 minutes. */
  readonly waitMs?: number
  /** Poll once and return `pending` instead of sleeping: the supervisor calls again next tick. */
  readonly poll?: boolean
  readonly env: Record<string, string>
  readonly gh?: GhRunner
  readonly sleep?: (ms: number) => void
  readonly now?: () => number
}

/**
 * Push the branch, open (or reuse) a pull request, wait for checks, merge with a merge commit.
 * Branch protection and CODEOWNERS apply at the merge; a refusal is returned as the error.
 */
export const mergeViaGithub = (o: GithubMergeOptions): ExecResult => {
  const gh = o.gh ?? defaultGh
  const base = defaultBranch(o.repo)
  if (branchHead(o.repo, o.branch) === undefined) return fail(`branch ${o.branch} does not exist`)
  if (git(o.repo, ["remote", "get-url", "origin"]).status !== 0) return fail(`${o.repo} has no origin remote; merge: github needs one`)
  const push = spawnSync("git", ["push", "-u", "origin", `${o.branch}:${o.branch}`], { cwd: o.repo, encoding: "utf8", env: o.env })
  if (push.status !== 0) return fail(`push failed: ${push.stderr.trim()}`)
  // reuse an existing PR for the branch, else create one
  let pr = gh(o.repo, ["pr", "view", o.branch, "--json", "number,url", "-q", ".number"], o.env)
  if (pr.status !== 0 || pr.stdout.trim() === "") {
    pr = gh(o.repo, ["pr", "create", "--base", base, "--head", o.branch, "--title", o.title, "--body", o.body], o.env)
    if (pr.status !== 0) return fail(`gh pr create failed: ${pr.stderr.trim()}`)
    pr = gh(o.repo, ["pr", "view", o.branch, "--json", "number", "-q", ".number"], o.env)
  }
  const number = Number(pr.stdout.trim())
  if (!Number.isInteger(number)) return fail(`cannot resolve the pull request number for ${o.branch}: ${pr.stderr.trim()}`)
  // ci-green: wait for checks; a repository without checks passes at once
  const now = o.now ?? (() => Date.now())
  const sleep = o.sleep ?? ((ms: number) => Bun.sleepSync(ms))
  const deadline = now() + (o.waitMs ?? 20 * 60_000)
  for (;;) {
    const c = gh(o.repo, ["pr", "checks", String(number), "--json", "state", "-q", "[.[].state] | unique | join(\",\")"], o.env)
    const states = c.stdout.trim()
    if (c.status !== 0 && !/no checks/i.test(c.stderr + c.stdout)) return fail(`gh pr checks failed: ${c.stderr.trim()}`)
    if (states === "" || states === "SUCCESS" || states === "SKIPPED" || states === "NEUTRAL" || /^(SUCCESS|SKIPPED|NEUTRAL)(,(SUCCESS|SKIPPED|NEUTRAL))*$/.test(states)) break
    if (/FAILURE|ERROR|CANCELLED|TIMED_OUT|ACTION_REQUIRED/.test(states)) return fail(`checks not green on #${number}: ${states}`)
    if (now() >= deadline) return fail(`checks on #${number} still ${states} after the merge wait`)
    if (o.poll) return { ok: false, pending: true, outputs: { pr: number, states }, undo: {} }
    sleep(30_000)
  }
  const m = gh(o.repo, ["pr", "merge", String(number), "--merge", "--delete-branch=false"], o.env)
  if (m.status !== 0) return fail(`GitHub refused the merge of #${number}: ${(m.stderr + m.stdout).trim()}`)
  // bring the local default branch up to date and record the merge commit for undo
  git(o.repo, ["fetch", "origin", base])
  const sha = gh(o.repo, ["pr", "view", String(number), "--json", "mergeCommit", "-q", ".mergeCommit.oid"], o.env).stdout.trim()
  const current = git(o.repo, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout.trim()
  if (current === base && git(o.repo, ["status", "--porcelain", "--untracked-files=no"]).stdout.trim() === "") git(o.repo, ["merge", "--ff-only", `origin/${base}`])
  return { ok: true, outputs: { repo: o.repo, base, branch: o.branch, pr: number, merge: sha, pushed: true }, undo: sha ? { kind: "revert-merge", repo: o.repo, base, merge: sha } : {} }
}

// ── Operator-declared executors (D50) ────────────────────────────────────────

export interface Placeholders {
  readonly branch?: string | null
  readonly ticket: string
  readonly deliverable?: string | null
  readonly previous?: string | null
}

const PLACEHOLDER = /\{(branch|ticket|deliverable|previous)\}/g

/** Substitute placeholders; an unknown or missing value is an error, never an empty string. */
export const renderArgv = (argv: ReadonlyArray<string>, p: Placeholders): Array<string> | string => {
  let missing: string | undefined
  const out = argv.map((a) =>
    a.replace(PLACEHOLDER, (_, k: keyof Placeholders) => {
      const v = p[k]
      if (v === undefined || v === null) missing = k
      return String(v ?? "")
    }),
  )
  return missing ? `placeholder {${missing}} has no value for this ticket` : out
}

/** The environment an executor sees: PATH and HOME plus the names it declared, nothing else (D14). */
export const executorEnv = (declared: ReadonlyArray<string>, env: Record<string, string | undefined>): Record<string, string> => {
  const out: Record<string, string> = { PATH: env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin", HOME: env["HOME"] ?? "/tmp" }
  for (const k of declared) if (env[k] !== undefined) out[k] = env[k] as string
  return out
}

export interface RunExecutorOptions {
  readonly executor: Executor
  readonly action: string
  readonly cwd: string
  readonly placeholders: Placeholders
  readonly env: Record<string, string | undefined>
  /** D85: stable per (ticket, action), passed to the command and the postcheck as HOLDCO_IDEMPOTENCY_KEY. */
  readonly idempotencyKey?: string
  /** D85: which run of that action on the ticket this is (1, 2, …), passed as HOLDCO_ATTEMPT. */
  readonly attempt?: number
  /** Aborted when the supervisor stops and its grace period for running executors has passed: the command's process group is killed. */
  readonly signal?: AbortSignal
  /** Called with what the killed command printed, before the postcheck runs, so it can be persisted while the probe is still going. */
  readonly onUnknown?: (outputs: Record<string, unknown>) => void
}

export interface Ran { readonly status: number | null; readonly stdout: string; readonly stderr: string; readonly error?: string }

/**
 * D98: did a check's command run to an exit of its own? `not_run`: it could not be started, it was killed (the
 * deadline, the host), the shell could not execute it (126, 127), or the sandbox wrapper failed before it. None of
 * those says the branch is wrong, so none of them is a rejection.
 */
export const checkResult = (r: Ran): "passed" | "failed" | "not_run" => {
  if (r.error !== undefined || r.status === null) return "not_run"
  if (r.status === 0) return "passed"
  if (r.status === 126 || r.status === 127) return "not_run"
  if (r.stdout === "" && /^(?:bwrap|sandbox-exec): /m.test(r.stderr)) return "not_run"
  return "failed"
}

/** The one postcheck run after an unknown outcome may take at most this long. */
const POSTCHECK_AFTER_UNKNOWN_MS = 2 * 60_000

/** After a timeout kill, how long to wait for the pipes to close before giving up on them. */
const KILL_GRACE_MS = 5_000

/**
 * Run argv without blocking the supervisor's event loop. A timeout kills the command's whole process group (the
 * command runs as its own group leader), and the result is settled within a grace period even if a descendant that
 * escaped the group still holds the output pipes open.
 */
export const runAsync = (argv: ReadonlyArray<string>, cwd: string, env: Record<string, string>, timeoutMs: number, signal?: AbortSignal): Promise<Ran> =>
  new Promise((resolve) => {
    const [cmd, ...args] = argv as [string, ...Array<string>]
    let stdout = ""
    let stderr = ""
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" })
    } catch (e) {
      resolve({ status: null, stdout, stderr, error: String(e) })
      return
    }
    let grace: ReturnType<typeof setTimeout> | undefined
    let offAbort: (() => void) | undefined
    // once the deadline passed, the run timed out whatever exit code arrives later (the group leader may have exited
    // 0 before the kill while a descendant was still working): no exit code, so the caller sees an unknown outcome
    let timedOut = false
    const done = (r: Ran) => { offAbort?.(); clearTimeout(timer); if (grace) clearTimeout(grace); resolve(timedOut && r.error === undefined ? { ...r, status: null } : r) }
    const kill = (why: string) => {
      if (timedOut) return
      timedOut = true
      stderr += `\n${why}`
      try { if (child.pid !== undefined && process.platform !== "win32") process.kill(-child.pid, "SIGKILL"); else child.kill("SIGKILL") } catch { child.kill("SIGKILL") }
      grace = setTimeout(() => done({ status: null, stdout, stderr: `${stderr}\noutput pipes still open ${KILL_GRACE_MS} ms after the kill` }), KILL_GRACE_MS)
    }
    const timer = setTimeout(() => kill(`killed after ${timeoutMs} ms`), timeoutMs)
    if (signal) {
      if (signal.aborted) kill("killed: the supervisor stopped")
      else {
        // removed once the run settles: a late abort must never signal the process group of a run that already ended
        const onAbort = () => kill("killed: the supervisor stopped")
        signal.addEventListener("abort", onAbort, { once: true })
        offAbort = () => signal.removeEventListener("abort", onAbort)
      }
    }
    child.stdout?.on("data", (d: Buffer) => { stdout += d.toString() })
    child.stderr?.on("data", (d: Buffer) => { stderr += d.toString() })
    child.on("error", (e) => done({ status: null, stdout, stderr, error: String(e) }))
    child.on("close", (code) => done({ status: code, stdout, stderr }))
  })

/**
 * Run the declared command. The last line of stdout that parses as a JSON object is recorded as
 * the executor's output (`{"previous": …}` feeds the undo's `{previous}`).
 */
export const runExecutor = async (o: RunExecutorOptions): Promise<ExecResult> => {
  const argv = renderArgv(o.executor.command, o.placeholders)
  if (typeof argv === "string") return fail(argv)
  // Validate probe placeholders before performing an external effect.
  const check = o.executor.postcheck ? renderArgv(o.executor.postcheck, o.placeholders) : undefined
  if (typeof check === "string") return fail(check)
  const env = { ...executorEnv(o.executor.env ?? [], o.env), ...(o.idempotencyKey ? { HOLDCO_IDEMPOTENCY_KEY: o.idempotencyKey } : {}), ...(o.attempt !== undefined ? { HOLDCO_ATTEMPT: String(o.attempt) } : {}) }
  const r = await runAsync(argv, o.cwd, env, durationMs(o.executor.timeout ?? "15m"), o.signal)
  const stdout = r.stdout
  const stderr = r.stderr + (r.error ? `\n${r.error}` : "")
  const json = stdout.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("{")).map((l) => { try { return JSON.parse(l) as Record<string, unknown> } catch { return undefined } }).filter((x) => x !== undefined).at(-1)
  const outputs: Record<string, unknown> = { command: argv, exit: r.status, stdout: stdout.slice(-4000), stderr: stderr.slice(-4000), ...(json ? { result: json } : {}) }
  // killed by the timeout or a signal (no exit code, no spawn error): it may have done part or all of its work
  if (r.status === null && r.error === undefined) {
    // D85: the Operator has to decide whether it took effect, so give them the probe's answer too (the status stays
    // unknown: a probe is evidence, not proof). Not after a kill at supervisor stop: shutdown must not wait on it.
    if (check && !o.signal?.aborted) {
      try { o.onUnknown?.({ ...outputs, unknown: "the command was killed; its postcheck is running" }) } catch { /* the checkpoint is best effort */ }
      const probe = await runAsync(check, o.cwd, env, Math.min(durationMs(o.executor.timeout ?? "15m"), POSTCHECK_AFTER_UNKNOWN_MS), o.signal)
      outputs["postcheck"] = { command: check, exit: probe.status, stdout: probe.stdout.slice(-4000), stderr: (probe.stderr + (probe.error ?? "")).slice(-4000), after: "unknown outcome" }
    }
    return { ok: false, unknown: true, outputs, undo: {}, error: `${o.action} was killed before it reported (${stderr.trim().split("\n").at(-1) ?? "signal"})` }
  }
  if (r.status !== 0) return { ok: false, outputs, undo: {}, error: `${o.action} exited ${r.status ?? "by signal"}: ${stderr.trim().split("\n").at(-1) ?? ""}`.trim() }
  let undo: Record<string, unknown> = {}
  if (o.executor.undo) {
    const previous = json && typeof json["previous"] === "string" ? (json["previous"] as string) : null
    const u = renderArgv(o.executor.undo, { ...o.placeholders, previous })
    undo = typeof u === "string" ? { kind: "executor-undo-unavailable", reason: u } : { kind: "executor-undo", action: o.action, argv: u, cwd: o.cwd, env: o.executor.env ?? [] }
  }
  if (check) {
    const probe = await runAsync(check, o.cwd, env, durationMs(o.executor.timeout ?? "15m"), o.signal)
    outputs["postcheck"] = { command: check, exit: probe.status, stdout: probe.stdout.slice(-4000), stderr: (probe.stderr + (probe.error ?? "")).slice(-4000) }
    // the shutdown deadline killed the probe: nobody learned whether the effect is right, so it is an unknown outcome
    if (probe.status === null && probe.error === undefined && o.signal?.aborted) return { ok: false, unknown: true, outputs, undo, error: `${o.action} ran, but its postcheck was killed because the supervisor stopped` }
    if (probe.status !== 0) return { ok: false, applied: true, outputs, undo, error: `postcheck exited ${probe.status ?? "by signal"}` }
  }
  return { ok: true, outputs, undo }
}

/** Run a recorded `executor-undo`. */
export const runUndo = (undo: Record<string, unknown>, env: Record<string, string | undefined>, spawn: typeof spawnSync = spawnSync): ExecResult => {
  const argv = undo["argv"] as Array<string> | undefined
  if (undo["kind"] !== "executor-undo" || !argv || argv.length === 0) return fail("this action has no runnable undo")
  const [cmd, ...args] = argv as [string, ...Array<string>]
  const r = spawn(cmd, args, { cwd: String(undo["cwd"]), encoding: "utf8", env: executorEnv((undo["env"] as Array<string>) ?? [], env), timeout: 15 * 60_000 })
  if (r.status !== 0) return fail(`undo exited ${r.status ?? "by signal"}: ${String(r.stderr ?? "").trim()}`)
  return { ok: true, outputs: { stdout: String(r.stdout ?? "").slice(-4000) }, undo: {} }
}

/** Undo any recorded action by its undo kind. */
export const undoAction = (undo: Record<string, unknown>, env: Record<string, string | undefined>): ExecResult => {
  switch (undo["kind"]) {
    case "revert-merge":
      return revertMerge(undo)
    case "executor-undo":
      return runUndo(undo, env)
    default:
      return fail("this action has no recorded undo; open a ticket instead")
  }
}

/** Is the first element of an executor's argv runnable from `cwd`? (doctor) */
export const executorCommandExists = (argv: ReadonlyArray<string>, cwd: string, env: Record<string, string | undefined>): boolean => {
  const cmd = argv[0]
  if (cmd === undefined) return false
  if (cmd.includes("/")) return existsSync(NodePath.resolve(cwd, cmd))
  return (env["PATH"] ?? "").split(NodePath.delimiter).some((d) => d !== "" && existsSync(NodePath.join(d, cmd)))
}

/** Which executor an action id maps to. Unknown kinds need an Operator-declared executor or the inbox. */
export const executorKind = (actionId: string): "merge" | "branch" | "verdict" | "manual" => {
  if (/^(code|improvement|docs)\.merge(\.|$)/.test(actionId) || actionId === "improvement.merge") return "merge"
  if (actionId === "code.branch") return "branch"
  if (actionId === "verdict.issue") return "verdict"
  return "manual"
}

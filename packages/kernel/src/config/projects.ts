/**
 * Projects (D70): the company works on several repositories at once; the Operator registers, re-weights
 * and removes them at any time — from `holdco project …` or the dashboard's Settings — and both go
 * through these functions so the rules are the same: ids are unique slugs, every path is a git
 * repository (made on request when it is not one yet), shares sum to at most 1, and a project with open tickets is not removed by accident.
 */
import { changeSettings, type SaveConfig } from "./commit.ts"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import * as NodePath from "node:path"
import { Exit, Schema } from "effect"
import { CompanyConfig } from "./company.ts"
import { DEFAULT_LOCKED, projectIdFor } from "../scaffold/scaffold.ts"
import { ensureFirstCommit } from "../supervisor/worktrees.ts"
import { TRANSITIONS, type Store, type Ticket } from "../store/store.ts"

export type Project = CompanyConfig["projects"][number]
export type ProjectClass = Project["class"]
export const PROJECT_CLASSES: ReadonlyArray<ProjectClass> = ["core", "experiment", "maintenance", "brand"]

/** States in which a ticket still needs its project. */
export const OPEN_TICKET_STATES: ReadonlyArray<Ticket["state"]> = ["new", "triaged", "in_progress", "ready_for_verification", "verified", "awaiting_approval", "rejected", "blocked"]

/** A pause holds new sessions and effects. In-flight work can still settle. */
export const projectPaused = (config: CompanyConfig, t: Ticket) =>
  t.project !== null && config.projects.some((p) => p.id === t.project && p.paused)

export class ProjectError extends Error {}

/**
 * The verify command as the Operator types it → argv the kernel runs without a shell (D65). One command
 * splits on whitespace; anything with shell syntax (`&&`, `||`, `;`, `|`, redirects, `$`, quotes, globs) runs
 * through `sh -c`; a comma between commands — the first live run's mistake — means `&&`. Empty → undefined.
 */
export const parseVerify = (text: string): Array<string> | undefined => {
  const raw = text.trim()
  if (!raw) return undefined
  if (raw.startsWith("sh -c ") || raw.startsWith("bash -c ")) { const [sh, , ...rest] = raw.split(/\s+/) as [string, string, ...Array<string>]; return [sh, "-c", rest.join(" ").replace(/^(['"])(.*)\1$/s, "$2")] }
  // A comma followed by a space between two words is "and then" (the first live run's `bun run check, bun scripts/ops/check.ts`);
  // a comma inside an argument (`--features a,b`, `--reporter=dot,json`) is left alone.
  const joined = raw.replace(/(?<=\S),\s+(?=[A-Za-z])/g, " && ").replace(/\s*\n+\s*/g, " && ")
  return /[&|;<>$'"`*?()]/.test(joined) ? ["sh", "-c", joined] : joined.split(/\s+/)
}

/** What a stored verify argv looks like to the Operator. */
export const renderVerify = (argv: ReadonlyArray<string> | undefined): string => (!argv ? "" : argv.length === 3 && (argv[0] === "sh" || argv[0] === "bash") && argv[1] === "-c" ? String(argv[2]) : argv.join(" "))

const validated = (config: CompanyConfig, projects: ReadonlyArray<Project>): CompanyConfig => {
  const exit = Schema.decodeUnknownExit(CompanyConfig, { errors: "all" })({ ...config, projects })
  if (Exit.isFailure(exit)) throw new ProjectError(String(exit.cause).replace(/^.*Error: /s, "").slice(0, 400))
  return exit.value
}

export interface AddProject {
  /** Absolute, or relative to the company root. */
  readonly path: string
  readonly id?: string
  readonly class?: ProjectClass
  /** 0–1; default: whatever share is still unallocated (0 when none). */
  readonly share?: number
  readonly verify?: ReadonlyArray<string>
  readonly kill_criteria?: string
  /** When the path is not a git repository yet, make it one (creating the directory if it is missing) instead of refusing. */
  readonly create?: boolean
}

/** `~` and `~/…` as the Operator types them; a path is otherwise absolute or relative to the company root. */
const resolvePath = (root: string, path: string): string => {
  const home = process.env["HOME"]
  return NodePath.resolve(root, home && (path === "~" || path.startsWith("~/")) ? NodePath.join(home, path.slice(1)) : path)
}

/** The repository a path lies inside, if any: asked of the nearest directory that exists. */
const enclosingRepo = (abs: string): string | undefined => {
  let dir = abs
  while (!existsSync(dir) && NodePath.dirname(dir) !== dir) dir = NodePath.dirname(dir)
  const r = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: dir, encoding: "utf8" })
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : undefined
}

/**
 * Make `abs` a git repository for a new project: the directory is created when it is missing (with a README, so
 * the first commit has something in it, and that commit is made here), and `git init` is run where there is none.
 * Files already in the directory stay as they are; `ensureFirstCommit` commits them. Refused where it would surprise: a path that is a file, the
 * home directory or the filesystem root, and a path inside another repository (a nested repository is never what
 * was meant — the company directory is one). Returns what was done, in the Operator's words.
 */
const createRepository = (abs: string): string => {
  if (existsSync(abs) && !statSync(abs).isDirectory()) throw new ProjectError(`${abs} is a file, not a directory`)
  if (abs === NodePath.parse(abs).root || abs === process.env["HOME"]) throw new ProjectError(`${abs} cannot be turned into a project repository`)
  const outer = enclosingRepo(abs)
  if (outer !== undefined) throw new ProjectError(`${abs} is inside the repository ${outer}; a project is its own repository, outside any other`)
  const made = !existsSync(abs)
  if (made) mkdirSync(abs, { recursive: true })
  try {
    const empty = readdirSync(abs).length === 0
    if (empty) writeFileSync(NodePath.join(abs, "README.md"), `# ${NodePath.basename(abs)}\n\nStarted by Holdco.\n`)
    const git = (args: ReadonlyArray<string>) => spawnSync("git", ["-c", "user.name=holdco", "-c", "user.email=holdco@localhost", "-c", "commit.gpgsign=false", ...args], { cwd: abs, encoding: "utf8" })
    const r = git(["init", "-q"])
    if (r.status !== 0) throw new ProjectError(`git init failed in ${abs}: ${(r.stderr || r.stdout || "is git installed?").trim()}`)
    // a new project's first commit says what it is; a folder that already held work is committed by ensureFirstCommit, which says that instead
    if (empty && (git(["add", "README.md"]).status !== 0 || git(["commit", "-q", "-m", "holdco: new project"]).status !== 0)) throw new ProjectError(`${abs} was initialised but its first commit could not be made`)
  } catch (e) {
    if (made) rmSync(abs, { recursive: true, force: true }) // nothing is left behind by a creation that did not finish
    throw e
  }
  return made ? `created ${abs} as a new git repository` : `made ${abs} a git repository (git init; the files in it are in the first commit)`
}

export const addProject = (root: string, config: CompanyConfig, a: AddProject): { config: CompanyConfig; project: Project; created?: string } => {
  const abs = resolvePath(root, a.path)
  const isRepo = existsSync(NodePath.join(abs, ".git"))
  if (!isRepo && !a.create) throw new ProjectError(`${abs} is not a git repository (to make it one: holdco project add <path> --create, or "create it" in the dashboard)`)
  // every rule is checked before anything is written to disk: a registration that is refused leaves no new directory behind
  const id = a.id ?? projectIdFor(abs)
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(id)) throw new ProjectError(`project id '${id}': a lowercase letter, then letters, digits and dashes, at most 32 (pass --id)`)
  if (config.projects.some((p) => p.id === id)) throw new ProjectError(`project '${id}' is already registered (holdco project set ${id} … to change it)`)
  const rel = NodePath.relative(root, abs)
  if (config.projects.some((p) => NodePath.resolve(root, p.path) === abs)) throw new ProjectError(`${abs} is already registered as '${config.projects.find((p) => NodePath.resolve(root, p.path) === abs)?.id}'`)
  const allocated = config.projects.reduce((s, p) => s + p.share, 0)
  const cls = a.class ?? "core"
  const project: Project = {
    id, path: rel, class: cls, share: a.share ?? Math.max(0, Math.round((1 - allocated) * 100) / 100), locked: [...DEFAULT_LOCKED],
    ...(a.verify && a.verify.length ? { verify: [...a.verify] } : {}),
    ...(cls === "experiment" ? { kill_criteria: a.kill_criteria ?? "no progress in 4 weeks" } : a.kill_criteria ? { kill_criteria: a.kill_criteria } : {}),
  }
  const next = validated(config, [...config.projects, project])
  const created = isRepo ? undefined : createRepository(abs)
  ensureFirstCommit(abs) // an empty repository is a fine project; it just needs a commit to branch from
  return { config: next, project, ...(created ? { created } : {}) }
}

export interface ProjectPatch {
  readonly share?: number
  readonly class?: ProjectClass
  /** Empty array clears the verify command. */
  readonly verify?: ReadonlyArray<string>
  readonly kill_criteria?: string | null
  readonly merge?: "local" | "github"
  /** D71: a tier floor for every action in the project; null clears it. */
  readonly min_tier?: "T0" | "T1" | "T2" | "T3" | null
  /** D83: pause (true) or resume (false) the project. */
  readonly paused?: boolean
  /** D90: register a named check (argv), or remove it (empty argv). */
  readonly check?: { readonly name: string; readonly argv: ReadonlyArray<string> }
  /** D90: the paths that define how the project is checked; an empty array clears them. */
  readonly checker?: ReadonlyArray<string>
}

export const setProject = (config: CompanyConfig, id: string, patch: ProjectPatch): CompanyConfig => {
  const cur = config.projects.find((p) => p.id === id)
  if (!cur) throw new ProjectError(`no project '${id}' (${config.projects.map((p) => p.id).join(", ") || "none registered"})`)
  const { verify: _v, verify_timeout: _t, kill_criteria: _k, min_tier: _m, paused: _p, checks: _c, checker: _r, ...rest } = cur
  const checks = { ...(cur.checks ?? {}) }
  if (patch.check) {
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(patch.check.name)) throw new ProjectError(`check name '${patch.check.name}': a lowercase letter, then letters, digits and dashes, at most 32`)
    if (patch.check.name === "verify") throw new ProjectError("'verify' is the project's verify command (holdco project verify); pick another name")
    if (patch.check.argv.length) checks[patch.check.name] = [...patch.check.argv]
    else if (patch.check.name in checks) delete checks[patch.check.name]
    else throw new ProjectError(`project '${id}' has no check '${patch.check.name}' (${Object.keys(checks).join(", ") || "none registered"})`)
  }
  const checker = patch.checker === undefined ? cur.checker ?? [] : patch.checker.map((g) => g.trim()).filter(Boolean)
  const next: Project = {
    ...rest,
    ...(patch.share !== undefined ? { share: patch.share } : {}),
    ...(patch.class !== undefined ? { class: patch.class } : {}),
    ...(patch.merge !== undefined ? { merge: patch.merge } : {}),
    ...(patch.verify === undefined ? (cur.verify ? { verify: cur.verify, ...(cur.verify_timeout ? { verify_timeout: cur.verify_timeout } : {}) } : {}) : patch.verify.length ? { verify: [...patch.verify], ...(cur.verify_timeout ? { verify_timeout: cur.verify_timeout } : {}) } : {}),
    ...(patch.kill_criteria === undefined ? (cur.kill_criteria ? { kill_criteria: cur.kill_criteria } : {}) : patch.kill_criteria === null ? {} : { kill_criteria: patch.kill_criteria }),
    ...(patch.min_tier === undefined ? (cur.min_tier ? { min_tier: cur.min_tier } : {}) : patch.min_tier === null ? {} : { min_tier: patch.min_tier }),
    ...((patch.paused ?? cur.paused) ? { paused: true } : {}),
    ...(Object.keys(checks).length ? { checks } : {}),
    ...(checker.length ? { checker: [...checker] } : {}),
  }
  return validated(config, config.projects.map((p) => (p.id === id ? next : p)))
}

/** Set every project's share at once (ids → 0–1). Projects not named keep theirs. */
export const setShares = (config: CompanyConfig, shares: Readonly<Record<string, number>>): CompanyConfig => {
  for (const id of Object.keys(shares)) if (!config.projects.some((p) => p.id === id)) throw new ProjectError(`no project '${id}'`)
  return validated(config, config.projects.map((p) => (shares[p.id] !== undefined ? { ...p, share: shares[p.id] as number } : p)))
}

/** Tickets that still need the project; removal is refused while any exist unless forced. */
export const openTicketsFor = (store: Store, id: string): Array<Ticket> => store.ticketsIn(OPEN_TICKET_STATES).filter((t) => t.project === id)

/** Decline the whole batch and save its configuration together. A refusal or a failed save
 * must leave earlier tickets, their history and their inbox items untouched. */
export const removeProject = (config: CompanyConfig, store: Store, id: string, opts: {
  force: boolean
  saveConfig: SaveConfig
}): Array<string> => {
  if (!config.projects.some((p) => p.id === id)) throw new ProjectError(`no project '${id}'`)
  const next = validated(config, config.projects.filter((p) => p.id !== id))
  return changeSettings(store, config, opts.saveConfig, (publish) => {
    const open = openTicketsFor(store, id)
    if (open.length && !opts.force) throw new ProjectError(`${id} has ${open.length} open ticket${open.length === 1 ? "" : "s"} (${open.map((t) => t.id).join(", ")}). Decline them first or use --force.`)
    const running = new Set(store.openSessions().map((s) => s.ticket_id))
    const inbox = store.inboxOpen()
    const now = Date.now()
    for (const t of open) {
      if (t.lease_holder || running.has(t.id) || store.ticketRunning(t.id)) throw new ProjectError(`${t.id} has a running session or command. Wait for it to settle before removing ${id}.`)
      const recovery = inbox.find((i) => i.ticket_id === t.id && i.kind === "recovery")
      if (recovery) throw new ProjectError(`decide recovery inbox #${recovery.id} for ${t.id} before removing ${id}`)
      if (!TRANSITIONS[t.state].includes("declined")) store.transition(t.id, "blocked", "operator", `project ${id} removed`, now)
      store.transition(t.id, "declined", "operator", `project ${id} removed`, now)
    }
    publish(next, `project remove ${id}`)
    return open.map((t) => t.id)
  })
}

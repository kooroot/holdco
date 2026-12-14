/**
 * Engine clients: the SDK package (and the CLI it bundles) an adapter runs sessions through.
 *
 * Each adapter ships with one version, the one it is typechecked against. A company may install a
 * newer one in its own node_modules (`holdco engines update`, or the dashboard); the adapter then
 * loads that one instead. Nothing about the checkout changes, so a `git pull` of the kernel never
 * meets a file an update touched, and going back is removing the company's install.
 *
 * Why this is not simply "always the latest": the kernel's containment was measured against a
 * client's real binary, and clients change what a config key means without rejecting it. So a
 * newer client is kept only if the adapter's `probe` passes on it (run in a fresh process, on the
 * client just installed); when a line fails, the previous client is put back.
 *
 * A company's install is used only once it is recorded as verified (`.holdco/engine-clients.json`,
 * which no agent can write). Adapters resolve their client at every session start, so without the
 * record a session dispatched between the install and the end of its checks would run on a client
 * nothing had checked — and so would one after a `bun add` by hand. The process that runs the checks
 * is the one place the record is not required (HOLDCO_CLIENT_UNVERIFIED).
 */
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { EngineId } from "../config/company.ts"

export const CLIENT_PACKAGE: Readonly<Record<EngineId, string>> = { claude: "@anthropic-ai/claude-agent-sdk", codex: "@openai/codex-sdk", agy: "agy" }

/** Engines whose client is a standalone host CLI (not an npm SDK package). */
const isHostCliEngine = (engine: EngineId): boolean => engine === "agy"

const findHostCli = (cmd: string): string | undefined => {
  const candidates = [cmd, `${process.env["HOME"] ?? ""}/.local/bin/${cmd}`, `/opt/homebrew/bin/${cmd}`, `/usr/local/bin/${cmd}`]
  for (const bin of candidates) {
    if (existsSync(bin)) return bin
  }
  const which = spawnSync("which", [cmd], { encoding: "utf8", timeout: 5_000 })
  return which.status === 0 && which.stdout.trim() ? which.stdout.trim() : undefined
}

const hostCliVersion = (cmd: string): string | undefined => {
  const bin = findHostCli(cmd) ?? cmd
  const r = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 5_000 })
  if (r.status === 0) {
    const m = /\b(\d+\.\d+\.\d+(?:-[\w.]+)?)\b/.exec(`${r.stdout ?? ""}${r.stderr ?? ""}`)
    if (m) return m[1]
  }
  return undefined
}

/** The version in the nearest package.json above `file` that carries `name`. */
export const packageVersion = (file: string, name: string): string | undefined => {
  for (let dir = dirname(file); dir !== dirname(dir); dir = dirname(dir)) {
    const p = join(dir, "package.json")
    if (!existsSync(p)) continue
    try {
      const pkg = JSON.parse(readFileSync(p, "utf8")) as { name?: string; version?: string }
      if (pkg.name === name) return pkg.version
    } catch {
      // not this one
    }
  }
  return undefined
}

const companyDeps = (company: string): Record<string, string> => {
  try {
    return (JSON.parse(readFileSync(join(company, "package.json"), "utf8")) as { dependencies?: Record<string, string> }).dependencies ?? {}
  } catch {
    return {}
  }
}

const verifiedPath = (company: string) => join(company, ".holdco", "engine-clients.json")
const readVerified = (company: string): Record<string, string> => {
  try {
    return JSON.parse(readFileSync(verifiedPath(company), "utf8")) as Record<string, string>
  } catch {
    return {}
  }
}
/** The version of `pkg` whose checks passed for this company, if any. */
export const verifiedVersion = (company: string, pkg: string): string | undefined => readVerified(company)[pkg]
const markVerified = (company: string, pkg: string, version: string | undefined): void => {
  const all = readVerified(company)
  if (version === undefined) delete all[pkg]
  else all[pkg] = version
  mkdirSync(dirname(verifiedPath(company)), { recursive: true })
  writeFileSync(verifiedPath(company), `${JSON.stringify(all, null, 2)}\n`)
}

/** The company's own install of `pkg`: its entry file and version, when its package.json names it and it resolves. */
const companyInstall = (pkg: string, company: string): { path: string; version: string | undefined } | undefined => {
  if (companyDeps(company)[pkg] === undefined) return undefined // a package that merely sits in a directory above is not the company's
  try {
    const path = Bun.resolveSync(pkg, company)
    return { path, version: packageVersion(path, pkg) }
  } catch {
    return undefined
  }
}

/**
 * Where a client package loads from for a company: its own install when that version's checks have
 * passed (see the note at the top), else `own` (the adapter's).
 */
export const resolveClient = (pkg: string, company: string | undefined, own: () => string): { readonly path: string; readonly from: "company" | "adapter" } => {
  const mine = company === undefined ? undefined : companyInstall(pkg, company)
  if (mine !== undefined && company !== undefined && (process.env["HOLDCO_CLIENT_UNVERIFIED"] === "1" || (mine.version !== undefined && verifiedVersion(company, pkg) === mine.version))) return { path: mine.path, from: "company" }
  return { path: own(), from: "adapter" }
}

export interface ClientState {
  readonly engine: EngineId
  readonly package: string
  /** The version sessions run on; undefined when the adapter is not installed. */
  readonly version: string | undefined
  readonly from: "company" | "adapter" | "missing"
  /** The version the adapter ships with (what a revert goes back to). */
  readonly shipped: string | undefined
  /** A version installed in the company whose checks have not passed: it is not used. */
  readonly unverified?: string
}

/** Which client a company runs for an engine, read from disk without loading the adapter. */
export const clientState = (company: string, engine: EngineId): ClientState => {
  const pkg = CLIENT_PACKAGE[engine]
  let shipped: string | undefined
  let adapter: string | undefined
  try {
    adapter = Bun.resolveSync(`@holdco/engine-${engine}`, company)
    shipped = isHostCliEngine(engine) ? hostCliVersion(pkg) : packageVersion(Bun.resolveSync(pkg, dirname(adapter)), pkg)
  } catch {
    // adapter (or its client) not installed
  }
  if (adapter === undefined) return { engine, package: pkg, version: undefined, from: "missing", shipped }
  if (isHostCliEngine(engine)) return { engine, package: pkg, version: shipped, from: "adapter", shipped }
  const mine = companyInstall(pkg, company)
  if (mine?.version !== undefined && verifiedVersion(company, pkg) === mine.version) return { engine, package: pkg, version: mine.version, from: "company", shipped }
  return { engine, package: pkg, version: shipped, from: "adapter", shipped, ...(mine?.version !== undefined ? { unverified: mine.version } : {}) }
}

/** `a` ≥ `b`, comparing the numeric parts (a pre-release counts as its release). */
export const versionAtLeast = (a: string, b: string): boolean => {
  const parts = (v: string) => (v.split("-")[0] ?? "").split(".").map((n) => Number(n) || 0)
  const [x, y] = [parts(a), parts(b)]
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0)
    if (d !== 0) return d > 0
  }
  return true
}

// ── what is the newest release ─────────────────────────────────────────────

export type Lookup = (pkg: string) => Promise<string>
/** The `latest` tag on the npm registry. */
export const registryLatest: Lookup = async (pkg) => {
  const r = await fetch(`https://registry.npmjs.org/${pkg.replace("/", "%2F")}/latest`, { signal: AbortSignal.timeout(8000), headers: { accept: "application/json" } })
  if (!r.ok) throw new Error(`registry answered ${r.status} for ${pkg}`)
  const version = ((await r.json()) as { version?: unknown }).version
  if (typeof version !== "string") throw new Error(`registry gave no version for ${pkg}`)
  return version
}

export interface Latest { readonly checked_at: number; readonly latest: Partial<Record<EngineId, string>>; readonly errors: Partial<Record<EngineId, string>> }
const cachePath = (company: string) => join(company, ".holdco", "engine-updates.json")
export const readLatest = (company: string): Latest | undefined => {
  try {
    return JSON.parse(readFileSync(cachePath(company), "utf8")) as Latest
  } catch {
    return undefined
  }
}
/** Ask the registry for each engine's newest client and remember the answer (`.holdco/engine-updates.json`). */
export const checkLatest = async (company: string, engines: ReadonlyArray<EngineId>, now: number, lookup: Lookup = registryLatest): Promise<Latest> => {
  const latest: Partial<Record<EngineId, string>> = {}
  const errors: Partial<Record<EngineId, string>> = {}
  await Promise.all(engines.map(async (id) => {
    if (isHostCliEngine(id)) return
    try {
      latest[id] = await lookup(CLIENT_PACKAGE[id])
    } catch (e) {
      errors[id] = String(e instanceof Error ? e.message : e).split("\n")[0] ?? "lookup failed"
    }
  }))
  const out: Latest = { checked_at: now, latest, errors }
  mkdirSync(dirname(cachePath(company)), { recursive: true })
  writeFileSync(cachePath(company), `${JSON.stringify(out, null, 2)}\n`)
  return out
}
/** The newer version to offer, when the registry's latest is ahead of what the company runs. */
export const updateFor = (state: ClientState, latest: Latest | undefined): string | undefined => {
  const v = latest?.latest[state.engine]
  return v !== undefined && state.version !== undefined && v !== state.version && versionAtLeast(v, state.version) ? v : undefined
}

// ── switching clients ──────────────────────────────────────────────────────

export interface ClientDeps {
  /** Install `pkg@version` in the company (exact), or remove the company's install. */
  readonly install: (company: string, pkg: string, version: string | undefined) => { ok: boolean; output: string }
  /** The adapter's probe on the client now installed, in a fresh process. Failing lines, empty when all pass. */
  readonly verify: (company: string, engine: EngineId) => ReadonlyArray<string>
  /** Commit the company's package.json and lockfile. */
  readonly commit: (company: string, message: string) => void
  readonly lookup: Lookup
}

export class ClientError extends Error {}

const bunInstall: ClientDeps["install"] = (company, pkg, version) => {
  const r = spawnSync("bun", version === undefined ? ["remove", pkg] : ["add", "--exact", `${pkg}@${version}`], { cwd: company, encoding: "utf8", timeout: 10 * 60_000 })
  return { ok: r.status === 0, output: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() }
}
const gitCommit: ClientDeps["commit"] = (company, message) => {
  const files = ["package.json", "bun.lock", "bun.lockb"].filter((f) => existsSync(join(company, f)))
  // a lockfile the company ignores is simply not committed
  const tracked = files.filter((f) => spawnSync("git", ["check-ignore", "-q", f], { cwd: company }).status !== 0)
  if (tracked.length === 0) return
  spawnSync("git", ["add", "--", ...tracked], { cwd: company })
  spawnSync("git", ["commit", "-q", "-m", message, "--", ...tracked], { cwd: company })
}
/** `holdco engines verify <id>` in a new process: the running one has the old client loaded. */
const probeInFreshProcess: ClientDeps["verify"] = (company, engine) => {
  const cli = join(import.meta.dir, "..", "cli.ts")
  const r = spawnSync(process.execPath, [cli, "engines", "verify", engine], { cwd: company, encoding: "utf8", timeout: 5 * 60_000, env: { ...process.env, HOLDCO_CLIENT_UNVERIFIED: "1" } })
  if (r.status === 0) return []
  const lines = `${r.stdout ?? ""}${r.stderr ?? ""}`.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("FAIL"))
  return lines.length > 0 ? lines : [`FAIL the probe did not finish (exit ${r.status ?? "?"}): ${`${r.stderr ?? ""}`.trim().split("\n").at(-1) ?? ""}`]
}
export const liveClientDeps: ClientDeps = { install: bunInstall, verify: probeInFreshProcess, commit: gitCommit, lookup: registryLatest }

export interface ClientChange { readonly engine: EngineId; readonly from: string | undefined; readonly to: string | undefined; readonly note: string }

/**
 * Install a client for a company and keep it only if the adapter's probe passes on it.
 * `version` undefined = the registry's latest. A failed probe (or a failed install) puts back what
 * was there and throws with the failing lines.
 */
export const updateClient = async (company: string, engine: EngineId, version: string | undefined, deps: ClientDeps = liveClientDeps): Promise<ClientChange> => {
  const before = clientState(company, engine)
  if (before.from === "missing") throw new ClientError(`engine '${engine}' is not installed in this company (holdco models preset installs it)`)
  if (isHostCliEngine(engine)) {
    const bin = findHostCli(before.package)
    if (!bin) throw new ClientError(`${before.package} CLI not found on this host`)
    const r = spawnSync(bin, ["update"], { encoding: "utf8", timeout: 5 * 60_000, env: process.env })
    const output = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim()
    if (r.status !== 0) throw new ClientError(`${before.package} update failed: ${output.split("\n").at(-1) ?? `exit ${r.status ?? "?"}`}`)
    const after = hostCliVersion(before.package)
    const failures = deps.verify(company, engine)
    if (failures.length > 0) throw new ClientError(`${before.package} ${after ?? ""} failed kernel checks after update:\n${failures.join("\n")}`)
    const note = after && before.version && after !== before.version
      ? `${engine} CLI updated ${before.version} → ${after}; sessions started from now on run on it`
      : `${engine} CLI ${after ?? before.version ?? "?"} is already up to date`
    return { engine, from: before.version, to: after ?? before.version, note }
  }
  const target = version ?? (await deps.lookup(before.package))
  if (!/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(target)) throw new ClientError(`'${target}' is not a version`)
  if (target === before.version) return { engine, from: before.version, to: target, note: `already on ${target}` }
  // the adapter's own version needs no install of the company's: going to it is a revert
  if (target === before.shipped) return revertClient(company, engine, deps)
  const restore = () => deps.install(company, before.package, before.from === "company" ? before.version : undefined)
  const added = deps.install(company, before.package, target)
  if (!added.ok) {
    restore()
    throw new ClientError(`could not install ${before.package}@${target}: ${added.output.split("\n").at(-1) ?? ""}`)
  }
  const failures = deps.verify(company, engine)
  if (failures.length > 0) {
    restore()
    throw new ClientError(`${before.package} ${target} was not kept: the kernel's checks do not pass on it, so ${before.version ?? "the previous client"} is back.\n${failures.join("\n")}`)
  }
  markVerified(company, before.package, target)
  deps.commit(company, `engines: ${engine} client ${before.version ?? "?"} → ${target}`)
  return { engine, from: before.version, to: target, note: `${engine} client ${before.version ?? "?"} → ${target}; sessions started from now on run on it` }
}

/** Remove the company's own client: sessions go back to the one the adapter ships with. */
export const revertClient = (company: string, engine: EngineId, deps: ClientDeps = liveClientDeps): ClientChange => {
  if (isHostCliEngine(engine)) throw new ClientError(`${engine} is managed by the host CLI itself; no company-local install to revert`)
  const before = clientState(company, engine)
  if (before.from !== "company" && before.unverified === undefined) return { engine, from: before.version, to: before.version, note: `already on the client the adapter ships with (${before.version ?? "?"})` }
  const removed = deps.install(company, before.package, undefined)
  if (!removed.ok) throw new ClientError(`could not remove ${before.package}: ${removed.output.split("\n").at(-1) ?? ""}`)
  markVerified(company, before.package, undefined)
  deps.commit(company, `engines: ${engine} client ${before.version ?? "?"} → ${before.shipped ?? "the adapter's"}`)
  return { engine, from: before.version, to: before.shipped, note: `${engine} client back to ${before.shipped ?? "the adapter's"}, the one the adapter ships with; sessions started from now on run on it` }
}

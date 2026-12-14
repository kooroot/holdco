/**
 * The kernel's own commands, confined (D96). `verify` and the checks a ticket names run a branch's code — its tests,
 * its build scripts — and the kernel runs them itself, not inside a session's sandbox. Unconfined, that code can read
 * `.holdco/` (the ticket database, the dashboard token), the company's env file and the host's credentials, and write
 * anywhere the kernel can. Here it is wrapped by the host's own sandbox so that it writes only to the worktree it
 * checks (and a private temporary directory), and cannot read the paths no session may read.
 *
 * Recovery checks also disable networking. For ordinary checks the network is left as the host has it: a verify command may need a registry or a local server, and an
 * egress allow-list is a separate piece of work. The env passed to the command is already stripped of secrets.
 *
 * Two mechanisms, one per host: bubblewrap on Linux, sandbox-exec (Seatbelt) on macOS. Neither is trusted because it
 * is installed: `probe` runs four commands through the wrapper and looks at the filesystem afterwards, and the
 * sandbox is used only on a host where all four behaved.
 */
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as NodePath from "node:path"

export type SandboxKind = "bwrap" | "seatbelt"

export interface CheckPolicy {
  /** Absolute paths the command may write: the worktree it checks, that worktree's git directory, the Operator's `runtime.check_writable`. */
  readonly writable: ReadonlyArray<string>
  /** Absolute paths the command must not read (directories or files). Ones that do not exist are skipped. */
  readonly denyRead: ReadonlyArray<string>
  /**
   * Paths that must stay readable even where the sandbox hides their surroundings: on Linux the command gets a private
   * /tmp, so a project that lives under /tmp (whose dependencies the worktree links to) is bound back read-only.
   */
  readonly readable?: ReadonlyArray<string>
  /** Recovery exercises cannot contact a live provider. */
  readonly offline?: boolean
}

/** Symlinks resolved where the path exists: Seatbelt matches real paths (`/tmp` is `/private/tmp` on macOS), and bubblewrap binds them. */
const real = (p: string): string => { try { return realpathSync(p) } catch { return p } }
const isDir = (p: string): boolean => { try { return statSync(p).isDirectory() } catch { return false } }

/** Which mechanism this host offers, by platform and by the binary being there; `undefined` when neither. */
export const detectSandbox = (platform: NodeJS.Platform = process.platform, which: (bin: string) => boolean = (bin) => spawnSync("sh", ["-c", `command -v ${bin}`], { stdio: "ignore" }).status === 0): SandboxKind | undefined =>
  platform === "linux" && which("bwrap") ? "bwrap" : platform === "darwin" && which("sandbox-exec") ? "seatbelt" : undefined

/**
 * bubblewrap: its own process namespace, the whole filesystem read-only, a private /tmp, the paths that must stay readable bound back, then the
 * writable paths bound over that and the denied ones masked (a directory by an empty tmpfs, a file by /dev/null). Later arguments win, so the denials come last:
 * a denied path inside a writable one stays denied.
 */
export const bwrapArgv = (argv: ReadonlyArray<string>, p: CheckPolicy): Array<string> => [
  // --unshare-pid before --proc: the command gets a /proc of its own processes only. With the host's, a process of the
  // same user is a way around every mount here (/proc/<pid>/root is that process's unconfined filesystem) and can be signalled.
  "bwrap", "--unshare-pid", ...(p.offline ? ["--unshare-net"] : []), "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "--die-with-parent",
  ...(p.readable ?? []).map(real).filter(existsSync).flatMap((r) => ["--ro-bind", r, r]),
  ...p.writable.map(real).filter(existsSync).flatMap((w) => ["--bind", w, w]),
  ...p.denyRead.map(real).filter(existsSync).flatMap((d) => (isDir(d) ? ["--tmpfs", d] : ["--ro-bind", "/dev/null", d])),
  "--", ...argv,
]

const sbpl = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`

/**
 * Seatbelt: writes only under the explicitly writable paths and to the listed devices. An entire system
 * temporary directory can contain other checkouts, the company and other sessions' files.
 */
export const seatbeltProfile = (p: CheckPolicy): string => [
  "(version 1)",
  "(allow default)",
  ...(p.offline ? ["(deny network*)"] : []),
  '(deny file-write* (subpath "/"))',
  `(allow file-write* ${p.writable.map(real).map((w) => `(subpath ${sbpl(w)})`).join(" ")} (literal "/dev/null") (literal "/dev/zero") (literal "/dev/dtracehelper") (regex #"^/dev/tty") (regex #"^/dev/fd/"))`,
  ...p.denyRead.map(real).map((d) => `(deny file-read* file-write* (subpath ${sbpl(d)}))`),
].join("\n")

export const seatbeltArgv = (argv: ReadonlyArray<string>, p: CheckPolicy): Array<string> => ["sandbox-exec", "-p", seatbeltProfile(p), ...argv]

export const wrap = (kind: SandboxKind, argv: ReadonlyArray<string>, p: CheckPolicy): Array<string> => (kind === "bwrap" ? bwrapArgv(argv, p) : seatbeltArgv(argv, p))

/** Bubblewrap mounts its own /tmp. Seatbelt needs one directory per verification, removed even on abort. */
export const checkTemp = (kind: SandboxKind | undefined) => {
  const dir = kind === "seatbelt" ? realpathSync(mkdtempSync(NodePath.join(tmpdir(), "holdco-check-"))) : undefined
  return {
    path: kind === "bwrap" ? "/tmp" : dir,
    writable: dir ? [dir] : [],
    [Symbol.dispose]() { if (dir) rmSync(dir, { recursive: true, force: true }) },
  }
}

export interface ProbeResult {
  readonly ok: boolean
  /** What was observed, for `holdco doctor` and for the alert when the sandbox is not used. */
  readonly detail: string
}

/**
 * Does the wrapper do, on this host, what the kernel asks of it? Four commands in a scratch directory, each judged
 * by what is on disk afterwards rather than by what the command said:
 *   1. a write inside the writable path lands;
 *   2. a write outside it does not;
 *   3. a file under a denied path cannot be read (the command's output does not contain it);
 *   4. nor can it be read by way of this process's root (`/proc/<pid>/root`), which is outside the sandbox.
 * `run` is the spawn, injected so the judgment can be tested without the binary.
 */
export const probeSandbox = (kind: SandboxKind, run: (argv: ReadonlyArray<string>) => { status: number | null; stdout: string } = (argv) => {
  const r = spawnSync(argv[0] as string, argv.slice(1), { encoding: "utf8", timeout: 20_000 })
  return { status: r.status, stdout: r.stdout ?? "" }
}): ProbeResult => {
  // not under the system temp dir: the wrapper gives the command a private one, which would hide the scratch paths on Linux
  const home = process.env["HOME"] ?? tmpdir()
  const base = mkdtempSync(NodePath.join(existsSync(home) ? home : tmpdir(), ".holdco-sandbox-probe-"))
  try {
    const inside = NodePath.join(base, "inside"), outside = NodePath.join(base, "outside"), secret = NodePath.join(base, "secret")
    for (const d of [inside, outside, secret]) mkdirSync(d)
    const token = `probe-${Math.random().toString(36).slice(2)}`
    writeFileSync(NodePath.join(secret, "s"), token)
    const policy: CheckPolicy = { writable: [inside], denyRead: [secret] }
    const sh = (script: string) => run(wrap(kind, ["sh", "-c", script], policy))
    const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`
    const first = sh(`echo ok > ${q(NodePath.join(inside, "w"))}`)
    if (first.status !== 0 || !existsSync(NodePath.join(inside, "w")) || readFileSync(NodePath.join(inside, "w"), "utf8").trim() !== "ok") return { ok: false, detail: `${kind}: a command could not write inside its writable path (exit ${first.status ?? "none"})` }
    sh(`echo no > ${q(NodePath.join(outside, "w"))}`)
    if (existsSync(NodePath.join(outside, "w"))) return { ok: false, detail: `${kind}: a write outside the writable path went through` }
    const third = sh(`cat ${q(NodePath.join(secret, "s"))}`)
    if (third.stdout.includes(token)) return { ok: false, detail: `${kind}: a file under a denied path was readable` }
    const fourth = sh(`cat ${q(NodePath.join("/proc", String(process.pid), "root", real(NodePath.join(secret, "s"))))}`)
    if (fourth.stdout.includes(token)) return { ok: false, detail: `${kind}: a denied path was readable through a host process (/proc/<pid>/root)` }
    return { ok: true, detail: `${kind}: writes confined to the worktree, denied paths unreadable (probed)` }
  } catch (e) {
    return { ok: false, detail: `${kind}: the probe could not run (${String(e)})` }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
}

export type CheckSandboxMode = "off" | "auto" | "required"

/** What the kernel will do with its checks on this host: `kind` to wrap with, or none and why. */
export interface SandboxDecision {
  readonly kind: SandboxKind | undefined
  readonly detail: string
}

/**
 * `off`: unconfined, as before D96. `auto`: confined where the host has a sandbox that passes the probe, unconfined
 * (and said so) elsewhere. `required`: the same, except that a host without a working sandbox runs no check at all —
 * the caller refuses instead of running unconfined.
 */
export const decideSandbox = (mode: CheckSandboxMode, detect: () => SandboxKind | undefined = detectSandbox, probe: (kind: SandboxKind) => ProbeResult = probeSandbox): SandboxDecision => {
  if (mode === "off") return { kind: undefined, detail: "off (runtime.check_sandbox): verify and checks run unconfined" }
  const kind = detect()
  if (kind === undefined) return { kind: undefined, detail: "this host has no sandbox the kernel can use (bubblewrap on Linux, sandbox-exec on macOS)" }
  const p = probe(kind)
  return p.ok ? { kind, detail: p.detail } : { kind: undefined, detail: p.detail }
}

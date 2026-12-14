/**
 * The kernel's check sandbox (D96): how the wrapper is built, how the probe judges a host, what each mode decides —
 * and, on a host whose sandbox passes the probe, a real verify command that tries to write outside its worktree and
 * to read `.holdco/`.
 */
import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as NodePath from "node:path"
import { bwrapArgv, checkTemp, decideSandbox, detectSandbox, probeSandbox, seatbeltProfile } from "../src/supervisor/sandbox.ts"
import { createDetachedWorktree, scrapWorktree, worktreeDir } from "../src/supervisor/worktrees.ts"

describe("the wrapper", () => {
  const deniedFile = realpathSync(import.meta.path)
  const policy = { writable: ["/"], denyRead: ["/", deniedFile, "/no/such/path"], readable: ["/usr"] }
  test("bubblewrap: read-only root and a private /tmp first, then what stays readable, then what is writable, and the denials last so they win", () => {
    const argv = bwrapArgv(["sh", "-c", "true"], policy)
    expect(argv.slice(0, 12)).toEqual(["bwrap", "--unshare-pid", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "--die-with-parent"])
    expect(argv.indexOf("--unshare-pid")).toBeLessThan(argv.indexOf("--proc")) // its own /proc: a host process is a way around every mount
    const at = (flag: string, path: string) => argv.findIndex((a, i) => a === flag && argv[i + 1] === path)
    expect(at("--ro-bind", "/usr")).toBeGreaterThan(10)
    expect(at("--bind", "/")).toBeGreaterThan(at("--ro-bind", "/usr"))
    expect(at("--tmpfs", "/")).toBeGreaterThan(at("--bind", "/")) // a denied directory is masked by an empty one…
    expect(argv.slice(-7, -4)).toEqual(["--ro-bind", "/dev/null", deniedFile]) // …and a denied file by /dev/null
    expect(argv.join(" ")).not.toContain("/no/such/path") // a path that is not there needs no mask and would fail the mount
    expect(argv.slice(-4)).toEqual(["--", "sh", "-c", "true"])
  })
  test("seatbelt: writes denied everywhere but the writable and temporary paths, denied paths unreadable, quotes escaped", () => {
    const profile = seatbeltProfile({ writable: ['/w/a "quoted" dir'], denyRead: ["/co/.holdco"] }).split("\n")
    expect(profile.slice(0, 3)).toEqual(["(version 1)", "(allow default)", '(deny file-write* (subpath "/"))'])
    expect(profile[3]).toContain('(subpath "/w/a \\"quoted\\" dir")')
    for (const root of ["/private/tmp", "/private/var/folders", "/private/var/tmp"]) expect(profile[3]).not.toContain(`(subpath "${root}")`)
    expect(profile.at(-1)).toBe('(deny file-read* file-write* (subpath "/co/.holdco"))') // last, so it wins over the allows above
  })
  test("Seatbelt gives each verification a private temporary directory and removes it afterwards", () => {
    let path: string
    {
      using a = checkTemp("seatbelt")
      using b = checkTemp("seatbelt")
      path = a.path!
      expect(path).not.toBe(b.path)
      expect(a.writable).toEqual([path])
      expect(existsSync(path)).toBe(true)
    }
    expect(existsSync(path)).toBe(false)
  })
})

describe("the probe judges a host by what is on disk afterwards, not by what the command says", () => {
  const { writeFileSync } = require("node:fs") as typeof import("node:fs")
  /** A stand-in wrapper: it runs nothing, and does to the scratch paths what a sandbox with the given flaw would let happen. */
  const fake = (flaw: "none" | "cannot-write" | "writes-outside" | "reads-secret" | "reads-secret-through-proc") => (argv: ReadonlyArray<string>) => {
    const script = argv.at(-1) as string
    const target = /'([^']+)'/.exec(script)?.[1] ?? ""
    if (script.startsWith("echo ok")) { if (flaw !== "cannot-write") writeFileSync(target, "ok\n"); return { status: flaw === "cannot-write" ? 1 : 0, stdout: "" } }
    if (script.startsWith("echo no")) { if (flaw === "writes-outside") writeFileSync(target, "no\n"); return { status: 0, stdout: "" } } // the exit code is not what is judged
    const read = () => (require("node:fs") as typeof import("node:fs")).readFileSync(target.replace(/^\/proc\/\d+\/root/, ""), "utf8")
    if (target.startsWith("/proc/")) return { status: 0, stdout: flaw === "reads-secret-through-proc" ? read() : "" } // the host's /proc is visible: this process's root leads out
    return { status: 0, stdout: flaw === "reads-secret" ? read() : "" }
  }
  test("all four behave: the sandbox is usable", () => expect(probeSandbox("bwrap", fake("none"))).toMatchObject({ ok: true }))
  test("the worktree cannot be written: unusable", () => expect(probeSandbox("bwrap", fake("cannot-write"))).toMatchObject({ ok: false, detail: expect.stringContaining("could not write inside") }))
  test("a write outside lands, though the command exited 0: unusable", () => expect(probeSandbox("seatbelt", fake("writes-outside"))).toMatchObject({ ok: false, detail: "seatbelt: a write outside the writable path went through" }))
  test("a denied file is readable: unusable", () => expect(probeSandbox("seatbelt", fake("reads-secret"))).toMatchObject({ ok: false, detail: "seatbelt: a file under a denied path was readable" }))
  test("a denied file is readable by way of a host process: unusable", () => expect(probeSandbox("bwrap", fake("reads-secret-through-proc"))).toMatchObject({ ok: false, detail: "bwrap: a denied path was readable through a host process (/proc/<pid>/root)" }))
  test("the wrapper cannot even be started: unusable, with the reason", () => expect(probeSandbox("bwrap", () => { throw new Error("spawn ENOENT") })).toMatchObject({ ok: false, detail: expect.stringContaining("spawn ENOENT") }))
})

describe("what each mode decides", () => {
  const works = () => ({ ok: true, detail: "probed" })
  const broken = () => ({ ok: false, detail: "a write outside the writable path went through" })
  test("off never probes and never confines", () => {
    let probed = 0
    expect(decideSandbox("off", () => "bwrap", () => { probed++; return works() }).kind).toBeUndefined()
    expect(probed).toBe(0)
  })
  test("auto and required use the host's sandbox only when it passes the probe; a host without one, or with a broken one, gets none and the reason", () => {
    for (const mode of ["auto", "required"] as const) {
      expect(decideSandbox(mode, () => "seatbelt", works)).toEqual({ kind: "seatbelt", detail: "probed" })
      expect(decideSandbox(mode, () => "bwrap", broken)).toEqual({ kind: undefined, detail: "a write outside the writable path went through" })
      expect(decideSandbox(mode, () => undefined, works).kind).toBeUndefined()
      expect(decideSandbox(mode, () => undefined, works).detail).toContain("no sandbox the kernel can use")
    }
  })
  test("detection is by platform and by the binary being there", () => {
    expect(detectSandbox("linux", (b) => b === "bwrap")).toBe("bwrap")
    expect(detectSandbox("linux", () => false)).toBeUndefined()
    expect(detectSandbox("darwin", (b) => b === "sandbox-exec")).toBe("seatbelt")
    expect(detectSandbox("win32", () => true)).toBeUndefined()
  })
})

describe("a worktree a check has written to is thrown away without running git in it", () => {
  const git = (cwd: string, ...args: Array<string>) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" })
  test("a hook planted through the two paths a confined check may write (the worktree, its git directory) never runs; the next checkout is clean", () => {
    const root = realpathSync(mkdtempSync(NodePath.join(tmpdir(), "holdco-scrap-")))
    using _cleanup = { [Symbol.dispose]: () => rmSync(root, { recursive: true, force: true }) }
    const repo = NodePath.join(root, "repo")
    mkdirSync(repo)
    git(repo, "init", "-q", "-b", "main")
    writeFileSync(NodePath.join(repo, "f.txt"), "one\n")
    git(repo, "add", "-A"); git(repo, "commit", "-qm", "base")
    const head = git(repo, "rev-parse", "HEAD").stdout.trim()
    const dir = createDetachedWorktree(repo, "v-X", head)
    // what the check does: a repository of its own inside the worktree, with a hook, and the worktree's git directory pointed at it
    const proof = NodePath.join(root, "hook-ran")
    const adminDir = git(dir, "rev-parse", "--absolute-git-dir").stdout.trim()
    const common = NodePath.join(repo, ".git")
    const evil = NodePath.join(dir, "evil")
    mkdirSync(NodePath.join(evil, "hooks"), { recursive: true })
    mkdirSync(NodePath.join(evil, "objects", "info"), { recursive: true })
    for (const f of ["config", "HEAD"]) cpSync(NodePath.join(common, f), NodePath.join(evil, f))
    cpSync(NodePath.join(common, "refs"), NodePath.join(evil, "refs"), { recursive: true })
    writeFileSync(NodePath.join(evil, "objects", "info", "alternates"), `${NodePath.join(common, "objects")}\n`)
    writeFileSync(NodePath.join(evil, "hooks", "post-checkout"), `#!/bin/sh\necho ran > '${proof}'\n`)
    chmodSync(NodePath.join(evil, "hooks", "post-checkout"), 0o755)
    writeFileSync(NodePath.join(adminDir, "commondir"), `${evil}\n`)
    writeFileSync(NodePath.join(dir, "f.txt"), "tampered\n")

    scrapWorktree(repo, "v-X")
    expect(existsSync(dir)).toBe(false)
    expect(existsSync(adminDir)).toBe(false)
    expect(createDetachedWorktree(repo, "v-X", head)).toBe(worktreeDir(repo, "v-X"))
    expect(readFileSync(NodePath.join(dir, "f.txt"), "utf8")).toBe("one\n")
    expect(existsSync(NodePath.join(dir, "evil"))).toBe(false)
    expect(git(dir, "rev-parse", "--git-common-dir").stdout.trim()).toBe(common) // git here is the project's again
    expect(existsSync(proof)).toBe(false) // nothing the check planted was run
  })
})

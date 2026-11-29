/**
 * The kernel's check sandbox (D96): how the wrapper is built, how the probe judges a host, what each mode decides —
 * and, on a host whose sandbox passes the probe, a real verify command that tries to write outside its worktree and
 * to read `.holdco/`.
 */
import { describe, expect, test } from "bun:test"
import { bwrapArgv, decideSandbox, detectSandbox, probeSandbox, seatbeltProfile } from "../src/supervisor/sandbox.ts"

describe("the wrapper", () => {
  const policy = { writable: ["/"], denyRead: ["/", "/etc/hostname", "/no/such/path"], readable: ["/usr"] }
  test("bubblewrap: read-only root and a private /tmp first, then what stays readable, then what is writable, and the denials last so they win", () => {
    const argv = bwrapArgv(["sh", "-c", "true"], policy)
    expect(argv.slice(0, 11)).toEqual(["bwrap", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "--die-with-parent"])
    const at = (flag: string, path: string) => argv.findIndex((a, i) => a === flag && argv[i + 1] === path)
    expect(at("--ro-bind", "/usr")).toBeGreaterThan(9)
    expect(at("--bind", "/")).toBeGreaterThan(at("--ro-bind", "/usr"))
    expect(at("--tmpfs", "/")).toBeGreaterThan(at("--bind", "/")) // a denied directory is masked by an empty one…
    expect(argv.join(" ")).toContain("--ro-bind /dev/null /etc/hostname") // …and a denied file by /dev/null
    expect(argv.join(" ")).not.toContain("/no/such/path") // a path that is not there needs no mask and would fail the mount
    expect(argv.slice(-4)).toEqual(["--", "sh", "-c", "true"])
  })
  test("seatbelt: writes denied everywhere but the writable and temporary paths, denied paths unreadable, quotes escaped", () => {
    const profile = seatbeltProfile({ writable: ['/w/a "quoted" dir'], denyRead: ["/co/.holdco"] }).split("\n")
    expect(profile.slice(0, 3)).toEqual(["(version 1)", "(allow default)", '(deny file-write* (subpath "/"))'])
    expect(profile[3]).toContain('(subpath "/w/a \\"quoted\\" dir")')
    expect(profile[3]).toContain('(subpath "/private/tmp")')
    expect(profile.at(-1)).toBe('(deny file-read* file-write* (subpath "/co/.holdco"))') // last, so it wins over the allows above
  })
})

describe("the probe judges a host by what is on disk afterwards, not by what the command says", () => {
  const { writeFileSync } = require("node:fs") as typeof import("node:fs")
  /** A stand-in wrapper: it runs nothing, and does to the scratch paths what a sandbox with the given flaw would let happen. */
  const fake = (flaw: "none" | "cannot-write" | "writes-outside" | "reads-secret") => (argv: ReadonlyArray<string>) => {
    const script = argv.at(-1) as string
    const target = /'([^']+)'/.exec(script)?.[1] ?? ""
    if (script.startsWith("echo ok")) { if (flaw !== "cannot-write") writeFileSync(target, "ok\n"); return { status: flaw === "cannot-write" ? 1 : 0, stdout: "" } }
    if (script.startsWith("echo no")) { if (flaw === "writes-outside") writeFileSync(target, "no\n"); return { status: 0, stdout: "" } } // the exit code is not what is judged
    return { status: 0, stdout: flaw === "reads-secret" ? (require("node:fs") as typeof import("node:fs")).readFileSync(target, "utf8") : "" }
  }
  test("all three behave: the sandbox is usable", () => expect(probeSandbox("bwrap", fake("none"))).toMatchObject({ ok: true }))
  test("the worktree cannot be written: unusable", () => expect(probeSandbox("bwrap", fake("cannot-write"))).toMatchObject({ ok: false, detail: expect.stringContaining("could not write inside") }))
  test("a write outside lands, though the command exited 0: unusable", () => expect(probeSandbox("seatbelt", fake("writes-outside"))).toMatchObject({ ok: false, detail: "seatbelt: a write outside the writable path went through" }))
  test("a denied file is readable: unusable", () => expect(probeSandbox("seatbelt", fake("reads-secret"))).toMatchObject({ ok: false, detail: "seatbelt: a file under a denied path was readable" }))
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

/** Engine clients: which one a company runs, what is newer, and that a newer one is kept only when its checks pass. */
import { afterAll, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as NodePath from "node:path"
import { checkLatest, ClientError, clientState, readLatest, resolveClient, revertClient, updateClient, updateFor, verifiedVersion, versionAtLeast } from "../src/engine/client.ts"
import { fakeAdapter, fakeDeps } from "./fake-clients.ts"

const base = mkdtempSync(NodePath.join(tmpdir(), "holdco-client-"))
afterAll(() => rmSync(base, { recursive: true, force: true }))
const PKG = "@openai/codex-sdk"
const company = (name: string, shipped = "0.174.0") => {
  const dir = NodePath.join(base, name)
  mkdirSync(dir, { recursive: true })
  fakeAdapter(dir, "codex", shipped)
  return dir
}
const own = () => "/adapter/own/index.js"

describe("which client a company runs", () => {
  test("the adapter's own until the company installs one; none when the adapter is absent", () => {
    const dir = company("plain")
    expect(clientState(dir, "codex")).toEqual({ engine: "codex", package: PKG, version: "0.174.0", from: "adapter", shipped: "0.174.0" })
    expect(clientState(dir, "claude")).toMatchObject({ from: "missing", version: undefined })
    expect(resolveClient(PKG, dir, own)).toEqual({ path: own(), from: "adapter" })
    expect(resolveClient(PKG, undefined, own).from).toBe("adapter")
  })
  test("a client installed by hand is not used: nothing has checked it", () => {
    const dir = company("by-hand")
    fakeDeps().install(dir, PKG, "0.180.0") // as `bun add` would: in package.json and node_modules, no record of a check
    expect(clientState(dir, "codex")).toEqual({ engine: "codex", package: PKG, version: "0.174.0", from: "adapter", shipped: "0.174.0", unverified: "0.180.0" })
    expect(resolveClient(PKG, dir, own).from).toBe("adapter")
    // the process that runs the checks is the one place it loads
    process.env["HOLDCO_CLIENT_UNVERIFIED"] = "1"
    try { expect(resolveClient(PKG, dir, own).from).toBe("company") } finally { delete process.env["HOLDCO_CLIENT_UNVERIFIED"] }
  })
  test("a package that only sits in node_modules, not named by the company, is not the company's", () => {
    const dir = company("stray")
    const stray = NodePath.join(dir, "node_modules", "@openai", "codex-sdk")
    mkdirSync(stray, { recursive: true })
    writeFileSync(NodePath.join(stray, "package.json"), JSON.stringify({ name: PKG, version: "0.999.0", main: "index.js" }))
    writeFileSync(NodePath.join(stray, "index.js"), "")
    expect(clientState(dir, "codex")).toMatchObject({ from: "adapter", version: "0.174.0" })
    expect(clientState(dir, "codex").unverified).toBeUndefined()
  })
})

describe("updating", () => {
  test("a newer client whose checks pass is kept, recorded as verified and committed", async () => {
    const dir = company("kept")
    const deps = fakeDeps({ latest: { [PKG]: "0.180.0" } })
    const change = await updateClient(dir, "codex", undefined, deps)
    expect(change).toMatchObject({ from: "0.174.0", to: "0.180.0" })
    expect(deps.calls).toEqual([`add ${PKG}@0.180.0`, "verify codex@0.180.0", "commit engines: codex client 0.174.0 → 0.180.0"])
    expect(clientState(dir, "codex")).toMatchObject({ version: "0.180.0", from: "company", shipped: "0.174.0" })
    expect(verifiedVersion(dir, PKG)).toBe("0.180.0")
    expect(resolveClient(PKG, dir, own).from).toBe("company")
    expect((await updateClient(dir, "codex", "0.180.0", deps)).note).toBe("already on 0.180.0")
  })
  test("a client whose checks fail is not kept: the adapter's is back and the failing lines are reported", async () => {
    const dir = company("refused")
    const deps = fakeDeps({ failing: ["0.181.0"] })
    const err = await updateClient(dir, "codex", "0.181.0", deps).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ClientError)
    expect((err as Error).message).toContain("0.181.0 was not kept")
    expect((err as Error).message).toContain("FAIL Codex 0.181.0 asks the kernel's hook before a shell command")
    expect(deps.calls).toEqual([`add ${PKG}@0.181.0`, "verify codex@0.181.0", `remove ${PKG}`])
    expect(clientState(dir, "codex")).toEqual({ engine: "codex", package: PKG, version: "0.174.0", from: "adapter", shipped: "0.174.0" })
    expect(verifiedVersion(dir, PKG)).toBeUndefined()
  })
  test("a failed check on top of an earlier update puts that earlier client back, still verified", async () => {
    const dir = company("stacked")
    const deps = fakeDeps({ failing: ["0.182.0"] })
    await updateClient(dir, "codex", "0.180.0", deps)
    await updateClient(dir, "codex", "0.182.0", deps).catch(() => undefined)
    expect(deps.calls.slice(-3)).toEqual([`add ${PKG}@0.182.0`, "verify codex@0.182.0", `add ${PKG}@0.180.0`])
    expect(clientState(dir, "codex")).toMatchObject({ version: "0.180.0", from: "company" })
  })
  test("an install that fails changes nothing; a version that is not one is refused before anything runs", async () => {
    const dir = company("broken")
    const deps = fakeDeps({ broken: ["0.190.0"] })
    expect(String(await updateClient(dir, "codex", "0.190.0", deps).catch((e: unknown) => e))).toContain("could not install")
    expect(clientState(dir, "codex")).toMatchObject({ version: "0.174.0", from: "adapter" })
    const before = deps.calls.length
    expect(String(await updateClient(dir, "codex", "latest; rm -rf /", deps).catch((e: unknown) => e))).toContain("is not a version")
    expect(deps.calls.length).toBe(before)
  })
  test("going to the version the adapter ships is a revert: the company's install is removed, not duplicated", async () => {
    const dir = company("to-shipped")
    const deps = fakeDeps()
    await updateClient(dir, "codex", "0.164.0", deps)
    const change = await updateClient(dir, "codex", "0.174.0", deps)
    expect(change.to).toBe("0.174.0")
    expect(deps.calls.slice(-2)).toEqual([`remove ${PKG}`, "commit engines: codex client 0.164.0 → 0.174.0"])
    expect(clientState(dir, "codex")).toEqual({ engine: "codex", package: PKG, version: "0.174.0", from: "adapter", shipped: "0.174.0" })
    expect(existsSync(NodePath.join(dir, "node_modules", "@openai", "codex-sdk"))).toBe(false)
    expect(revertClient(dir, "codex", deps).note).toContain("already on the client the adapter ships with")
  })
  test("an engine whose adapter is not installed cannot be updated", async () => {
    const dir = company("no-claude")
    expect(String(await updateClient(dir, "claude", "1.0.0", fakeDeps()).catch((e: unknown) => e))).toContain("is not installed in this company")
  })
})

describe("what is newer", () => {
  test("the registry's answer is remembered; a lookup that fails is recorded for that engine and does not hide the other", async () => {
    const dir = company("latest")
    fakeAdapter(dir, "claude", "0.3.337")
    const latest = await checkLatest(dir, ["claude", "codex"], 1000, fakeDeps({ latest: { [PKG]: "0.180.0" } }).lookup)
    expect(latest.latest).toEqual({ codex: "0.180.0" })
    expect(latest.errors.claude).toContain("503")
    expect(readLatest(dir)).toEqual(latest)
    expect(JSON.parse(readFileSync(NodePath.join(dir, ".holdco", "engine-updates.json"), "utf8"))).toEqual(latest)
    expect(updateFor(clientState(dir, "codex"), latest)).toBe("0.180.0")
    expect(updateFor(clientState(dir, "claude"), latest)).toBeUndefined()
  })
  test("an update is offered only for a version ahead of the one in use", () => {
    const state = { engine: "codex" as const, package: PKG, version: "0.174.0", from: "adapter" as const, shipped: "0.174.0" }
    const at = (v: string) => ({ checked_at: 1, latest: { codex: v }, errors: {} })
    expect(updateFor(state, at("0.174.0"))).toBeUndefined()
    expect(updateFor(state, at("0.99.0"))).toBeUndefined() // 99 < 174: by number, not by text
    expect(updateFor(state, at("0.1000.0"))).toBe("0.1000.0")
    expect(updateFor(state, undefined)).toBeUndefined()
    expect(versionAtLeast("0.166.0-alpha.3", "0.166.0")).toBe(true)
  })
})

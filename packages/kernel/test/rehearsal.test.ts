import { expect, test } from "bun:test"
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { renderVerify } from "../src/config/projects.ts"
import type { CheckRun } from "../src/store/store.ts"
import { hasRestoredFixture, rehearse } from "../src/supervisor/rehearsal.ts"
import { bwrapArgv, decideSandbox, seatbeltProfile } from "../src/supervisor/sandbox.ts"

test("rollback rehearsals deny the network on both hosts", () => {
  const policy = { writable: [], denyRead: [], offline: true }
  expect(bwrapArgv(["true"], policy)).toContain("--unshare-net")
  expect(seatbeltProfile(policy)).toContain("(deny network*)")
})

test("an exit code or printed claim never substitutes for changed and restored bytes (D109)", async () => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "holdco-exercise-")))
  const kind = decideSandbox("required").kind
  if (!kind) throw new Error("requires a working verification sandbox")
  const exercise = (script: string) => rehearse({ kind, argv: ["sh", "-c", script], cwd: repo, repo, timeout: 5000,
    signal: new AbortController().signal, denyRead: [], env: { PATH: "/usr/bin:/bin" } })
  try {
    const noop = await exercise("echo '{\"restored\":true}'")
    expect(noop.status).toBe(1)
    expect(noop.stderr).toContain("did not change")
    const liar = await exercise('echo changed > "$HOLDCO_ROLLBACK_FIXTURE"; echo "restored"')
    expect(liar.status).toBe(1)
    expect(liar.stderr).toContain("did not restore")
    const write = await exercise("echo no > forbidden")
    expect(write.status).not.toBe(0)
    expect(existsSync(join(repo, "forbidden"))).toBe(false)
    const script = 'if test "$HOLDCO_ROLLBACK_PHASE" = apply; then cp "$HOLDCO_ROLLBACK_FIXTURE" "$HOME/bak" && echo changed > "$HOLDCO_ROLLBACK_FIXTURE"; else mv "$HOME/bak" "$HOLDCO_ROLLBACK_FIXTURE"; fi'
    const result = await exercise(script)
    expect(result.status).toBe(0)
    const command = ["sh", "-c", script]
    const verdict = { session_id: "judge", statement: "criteria", commit_sha: "checked" }
    const check: CheckRun = { id: 1, ticket_id: "ENG-1", ...verdict, at: 1, name: "rollback-tested", command: renderVerify(command), passed: true, ran: true, exit_code: 0, duration_ms: 1, sandbox: kind, tail: result.stdout, overlaid: [] }
    const valid = (patch: Partial<CheckRun>) => hasRestoredFixture([{ ...check, ...patch }], command, verdict)
    expect(valid({})).toBe(true)
    for (const altered of [
      { session_id: "another" }, { commit_sha: "different" }, { statement: "changed" }, { name: "verify" },
      { ran: false }, { passed: false }, { exit_code: 1 }, { sandbox: "none" }, { tail: "restored" },
      { tail: JSON.stringify({ ...JSON.parse(check.tail), restored: "wrong" }) },
    ]) expect(valid(altered)).toBe(false)
    expect(hasRestoredFixture([check], undefined, verdict)).toBe(false)
    // Same human-readable command, different argument vector.
    expect(renderVerify([script])).toBe(check.command)
    expect(hasRestoredFixture([check], [script], verdict)).toBe(false)
    expect(hasRestoredFixture([check, { ...check, id: 2, passed: false }], command, verdict)).toBe(false)
  } finally { rmSync(repo, { recursive: true, force: true }) }
})

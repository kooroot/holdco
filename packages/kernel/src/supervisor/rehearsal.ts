/** A recovery gate is a local apply/undo exercise. Only the kernel observes the fixture. */
import { createHash, randomUUID } from "node:crypto"
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { renderVerify } from "../config/projects.ts"
import type { CheckRun } from "../store/store.ts"
import { runAsync, type Ran } from "./executors.ts"
import { wrap, type SandboxKind } from "./sandbox.ts"

export const RECOVERY_CHECK = "rollback-tested"

const commandHash = (argv: ReadonlyArray<string>) => createHash("sha256").update(JSON.stringify(argv)).digest("hex")

const digest = (path: string): string => {
  const info = lstatSync(path)
  if (!info.isFile() || info.size > 1_048_576) throw new Error("expected a regular fixture of at most 1 MiB")
  return createHash("sha256").update(readFileSync(path)).digest("hex")
}

export const rehearse = async (options: {
  kind: SandboxKind
  argv: ReadonlyArray<string>
  repo: string
  cwd: string
  env: Record<string, string>
  denyRead: ReadonlyArray<string>
  timeout: number
  signal: AbortSignal
}): Promise<Ran> => {
  const { kind, argv, repo, cwd, env, denyRead, timeout, signal } = options
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "holdco-rollback-")))
  const fixture = join(workspace, "state")
  const deadline = Date.now() + timeout
  const exercise = (phase: "apply" | "undo") => runAsync(
    wrap(kind, argv, { writable: [workspace], readable: [repo], denyRead, offline: true }),
    cwd, { ...env, HOME: workspace, TMPDIR: workspace, TMP: workspace, TEMP: workspace,
      HOLDCO_ROLLBACK_PHASE: phase, HOLDCO_ROLLBACK_FIXTURE: fixture },
    Math.max(1, deadline - Date.now()), signal,
  )
  const failed = (stderr: string): Ran => ({ status: 1, stdout: "", stderr })
  try {
    writeFileSync(fixture, randomUUID(), { mode: 0o600 })
    const before = digest(fixture)
    const applied = await exercise("apply")
    if (applied.status !== 0) return applied
    const changed = digest(fixture)
    if (before === changed) return failed("rollback-tested: apply did not change the fixture")
    if (signal.aborted || Date.now() >= deadline) return { status: null, stderr: "rollback-tested: deadline", stdout: "" }
    const undone = await exercise("undo")
    if (undone.status !== 0) return undone
    const restored = digest(fixture)
    if (restored !== before) return failed("rollback-tested: undo did not restore the original fixture")
    return { status: 0, stdout: JSON.stringify({ before, changed, restored, argv_sha256: commandHash(argv) }), stderr: "" }
  } catch (e) {
    return failed(`rollback-tested: ${String(e)}`)
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
}

export const hasRestoredFixture = (checks: ReadonlyArray<CheckRun>, command: ReadonlyArray<string> | undefined,
  verdict: { session_id: string; commit_sha: string | null; statement: string | null }) => {
  const check = checks.filter((c) => c.name === RECOVERY_CHECK && c.session_id === verdict.session_id).at(-1)
  if (!command || !check?.ran || !check.passed || check.exit_code !== 0 || !["bwrap", "seatbelt"].includes(check.sandbox)) return false
  if (!verdict.commit_sha || !verdict.statement || check.commit_sha !== verdict.commit_sha || check.statement !== verdict.statement || check.command !== renderVerify(command)) return false
  try {
    const { before, changed, restored, argv_sha256 } = JSON.parse(check.tail)
    if (argv_sha256 !== commandHash(command)) return false
    return /^[a-f0-9]{64}$/.test(before) && /^[a-f0-9]{64}$/.test(changed) && changed !== before && restored === before
  } catch { return false }
}

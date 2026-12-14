/** Separate SQLite locks keep long operations out of the company database. The OS releases
 * the lock even on SIGKILL. A live readiness PID also prevents launch if the lock file was removed. */
import { Database } from "bun:sqlite"
import { mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

export class CompanyBusy extends Error {}

/** CLI, service manager and dashboard must agree on whether this company is running.
 * The PID is written only after startup. The exclusive lock also covers preflight and smoke. */
export const supervisorPid = (root: string) => {
  let pid: number
  try { pid = Number(readFileSync(join(root, ".holdco", "supervisor.pid"), "utf8")) }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return 0
    throw e
  }
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return 0
  try { process.kill(pid, 0) }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ESRCH") return 0
    if ((e as NodeJS.ErrnoException).code !== "EPERM") throw e
  }
  return pid
}

export const claim = (root: string, operation: "supervisor" | "rollback" | "settings") => {
  const state = join(root, ".holdco")
  mkdirSync(state, { recursive: true })
  const lock = new Database(join(state, `${operation}.lock`))
  try {
    lock.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE")
    if (operation === "supervisor" && supervisorPid(root)) throw new CompanyBusy("a supervisor is already running for this company")
    return lock
  } catch (error) {
    lock.close()
    if (error instanceof Error && "code" in error && error.code === "SQLITE_BUSY") {
      throw new CompanyBusy(operation === "supervisor" ? "a supervisor or smoke test is already running for this company" : operation === "settings" ? "another settings edit is in progress. Reload before saving." : "a rollback is already running for this company")
    }
    throw error
  }
}

/** A tracked edit has one writer and a recoverable boundary between Git and SQLite. */
import { spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Schema } from "effect"
import { claim } from "../store/ownership.ts"
import type { Store } from "../store/store.ts"
import type { CompanyConfig } from "./company.ts"

export class SaveError extends Error {}

const Edit = Schema.Struct({
  file: Schema.Literals(["company.yaml", "governance/strategy.md"]), id: Schema.String, head: Schema.String,
  before: Schema.String, after: Schema.String, message: Schema.String, sql: Schema.Boolean,
})
type Edit = typeof Edit.Type
const RECEIPT = "settings:last"
const marker = (root: string) => join(root, ".holdco", "settings.pending")
export const editing = (root: string) => existsSync(marker(root))
export const revision = (text: string) => createHash("sha256").update(text).digest("hex")
export const assertSettled = (root: string) => {
  if (editing(root)) throw new SaveError("settings edit pending. If interrupted, run holdco config status and holdco config recover.")
}

const git = (root: string, ...args: string[]) => {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8" })
  if (r.status !== 0) throw new SaveError(r.error?.message ?? (r.stderr || r.stdout).trim())
  return r.stdout
}
const cleanIndex = (root: string, file: Edit["file"]) => {
  if (git(root, "diff", "--cached", "--name-only", "--", file)) throw new SaveError(`${file} has staged edits. Commit or unstage them before saving.`)
}
const commit = (root: string, file: Edit["file"], message: string) => {
  try { git(root, "-c", "user.name=holdco", "-c", "user.email=holdco@localhost", "commit", "--only", "-qm", message, "--", file) }
  catch (e) { throw new SaveError(`could not commit ${file}: ${String(e)}`) }
}
const replace = (path: string, text: string, mode: number) => {
  const tmp = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, text, { flag: "wx", mode, flush: true })
    renameSync(tmp, path)
  } finally { rmSync(tmp, { force: true }) }
}

export type SaveConfig = (next: CompanyConfig, message: string, base: CompanyConfig, tx?: string) => void | (() => void)

/** A SQL receipt becomes visible only after the entire ticket or graduation transaction commits. */
export const changeSettings = <T>(store: Store, base: CompanyConfig, save: SaveConfig, change: (publish: (next: CompanyConfig, message: string) => void) => T): T => {
  const edit: { finish?: () => void } = {}
  const result = store.db.transaction(() => change((next, message) => {
    const tx = randomUUID()
    store.setMeta(RECEIPT, tx)
    const finish = save(next, message, base, tx)
    if (finish) edit.finish = finish
  })).immediate()
  edit.finish?.()
  return result
}

export const commitOperatorFile = (root: string, file: Edit["file"], expected: string, content: string, message: string, tx?: string) => {
  using _lock = claim(root, "settings")
  assertSettled(root)
  const path = join(root, file)
  const previous = readFileSync(path, "utf8")
  if (revision(previous) !== expected) throw new SaveError(`${file} changed. Reload before saving.`)
  if (previous === content) return
  cleanIndex(root, file)
  const head = git(root, "rev-parse", "HEAD").trim()
  if (git(root, "show", `${head}:${file}`) !== previous) throw new SaveError(`${file} has uncommitted edits. Commit them before saving.`)
  const edit: Edit = { file, head, before: expected, after: revision(content), id: tx ?? randomUUID(), message, sql: !!tx }
  const mode = statSync(path).mode
  const finish = () => rmSync(marker(root), { force: true })
  replace(marker(root), JSON.stringify(edit), 0o600)
  try {
    if (readFileSync(path, "utf8") !== previous) throw new SaveError(`${file} changed. Reload before saving.`)
    replace(path, content, mode)
    commit(root, file, message)
    if (git(root, "show", `HEAD:${file}`) !== content || readFileSync(path, "utf8") !== content) throw new SaveError(`${file} changed during commit`)
  } catch (e) {
    if (git(root, "rev-parse", "HEAD").trim() === head) {
      if (readFileSync(path, "utf8") === content) replace(path, previous, mode)
      finish()
    }
    throw e
  }
  if (tx) return () => {
    // SQLite can commit before this writer resumes. Recovery may already have closed
    // this change and a later writer may own the journal now.
    using _cleanup = claim(root, "settings")
    if (describeEdit(root)?.id === edit.id) finish()
  }
  finish()
}

export const describeEdit = (root: string) => {
  if (!editing(root)) return undefined
  const e = Schema.decodeUnknownSync(Edit)(JSON.parse(readFileSync(marker(root), "utf8")))
  if (!/^[a-f0-9]{40,64}$/.test(e.head)) throw new SaveError("invalid settings journal")
  return e
}

/** Never undo an intervening edit or re-run a ticket decision. A missing SQL receipt rolls
 * back only our own file, by a new commit so both the failed change and recovery remain visible. */
export const inspectEdit = (root: string, store: Store, recover: boolean, expectedId: string): string => {
  using _lock = claim(root, "settings")
  const e = describeEdit(root)
  if (!e) return "no pending settings edit"
  // The caller chose its database before waiting for the locks. It can only act on that edit.
  if (e.id !== expectedId) throw new SaveError("settings edit changed. Run holdco config status again.")
  const { file } = e
  const path = join(root, file)
  const working = revision(readFileSync(path, "utf8"))
  const committed = revision(git(root, "show", `HEAD:${file}`))
  const applied = e.sql && store.getMeta(RECEIPT) === e.id
  const state = (v: string) => v === e.before ? "before" : v === e.after ? "after" : "conflict"
  const status = `${e.message} · ${file} · Git ${state(committed)} · file ${state(working)} · DB ${!e.sql ? "n/a" : applied ? "committed" : "missing"}`
  if (!recover) return status
  cleanIndex(root, file)
  const wanted = applied || (!e.sql && committed === e.after) ? e.after : e.before
  if (working !== wanted || committed !== wanted) {
    const changed = () => new SaveError(`${status}. Concurrent edits detected. Inspect and restore the ${state(wanted)} version before retrying.`)
    if (wanted !== e.before || ![e.before, e.after].includes(working) || ![e.before, e.after].includes(committed)) throw changed()
    const original = git(root, "show", `${e.head}:${file}`)
    if (revision(original) !== e.before || git(root, "rev-parse", committed === e.after ? "HEAD^" : "HEAD").trim() !== e.head) throw changed()
    if (working !== e.before) replace(path, original, statSync(path).mode)
    if (committed !== e.before) commit(root, file, `recover interrupted edit: ${e.message}`)
  }
  if (revision(git(root, "show", `HEAD:${file}`)) !== wanted || revision(readFileSync(path, "utf8")) !== wanted) throw new SaveError("settings recovery incomplete")
  rmSync(marker(root))
  return `${status} · recovered ${state(wanted)} version`
}

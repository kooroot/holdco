/** Bind approval to the executable and its script, then run the bytes we inspected.
 * Executor scripts are self-contained entry points. The project remains the working directory.
 */
import { createHash } from "node:crypto"
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs"
import { basename, join, resolve } from "node:path"
import type { Executor } from "../config/company.ts"

const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex")
const interpreter = /^(?:sh|bash|zsh|dash|ksh|python(?:[0-9.]+)?|node(?:js)?|bun|ruby|perl|php)$/
type Env = Record<string, string | undefined>

const entry = (raw: string, cwd: string, env: Env) => {
  const path = raw.includes("/") ? resolve(cwd, raw) : Bun.which(raw, { cwd, PATH: env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin" })
  if (!path || !existsSync(path) || !statSync(path).isFile()) throw new Error(`executor entry point not found: ${raw}`)
  accessSync(path, constants.X_OK)
  return path
}

const inspect = (argv: ReadonlyArray<string>, cwd: string, env: Env, archive?: string) => {
  if (/[{}]/.test(argv[0]!)) throw new Error("executor command must name a fixed entry point")
  const command = entry(argv[0]!, cwd, env)
  if (basename(command) === "env") throw new Error("name the executor entry point directly, without env")
  const original = [...argv]
  const files: string[] = []
  const capture = (position: number, path: string, keep: boolean) => {
    const actual = realpathSync(path)
    if (!statSync(actual).isFile()) throw new Error(`executor entry point must be a regular file: ${path}`)
    const data = readFileSync(actual)
    const digest = hash(data)
    files.push(actual, digest)
    original[position] = path
    if (!archive || !keep) return
    const dir = join(archive, digest)
    const dest = join(dir, basename(path))
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (!existsSync(dest)) writeFileSync(dest, data, { mode: 0o500, flag: "wx" })
    if (!lstatSync(dest).isFile() || hash(readFileSync(dest)) !== digest) throw new Error("executor archive failed its content check")
    original[position] = dest
  }
  // A system tool stays at its installed path. A script or a local program is copied by content.
  capture(0, command, !/^\/(?:usr\/)?(?:s?bin)\//.test(command))
  if (interpreter.test(basename(command))) {
    const script = argv[1]
    if (!script || script.startsWith("-") || /[{}]/.test(script)) throw new Error("use a fixed, standalone executor script as the interpreter's first argument")
    capture(1, resolve(cwd, script), true)
  }
  return { argv: original, files }
}

/** Used for a later undo or receipt query, when the original project may already have changed. */
export const commandAssets = (argv: ReadonlyArray<string>, cwd: string, env: Env) =>
  hash(JSON.stringify([realpathSync(cwd), inspect(argv, cwd, env).files]))

export const bindCommand = (args: ReadonlyArray<string>, assets: string) => hash(JSON.stringify([args, assets]))

export const commandVersion = (argv: ReadonlyArray<string>, cwd: string, env: Env) =>
  bindCommand(argv, commandAssets(argv, cwd, env))

export const executablePlan = (executor: Executor, cwd: string, env: Env, archive?: string) => {
  const files: string[] = []
  const command = (args: ReadonlyArray<string>) => {
    const inspected = inspect(args, cwd, env, archive)
    files.push(...inspected.files)
    return inspected.argv
  }
  const sealed: Executor = {
    ...executor, command: command(executor.command),
    ...(executor.undo && { undo: command(executor.undo) }),
    ...(executor.postcheck && { postcheck: command(executor.postcheck) }),
    ...(executor.receipt && { receipt: command(executor.receipt) }),
  }
  return { version: hash(JSON.stringify([realpathSync(cwd), executor, files])), executor: sealed }
}

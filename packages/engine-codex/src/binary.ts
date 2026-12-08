/**
 * Locate the Codex CLI the SDK would run, so the kernel can put a wrapper in front of it.
 *
 * Why a wrapper: Codex skips non-managed hooks until a person has reviewed and trusted them
 * (`/hooks`), and the SDK has no option for the global `--dangerously-bypass-hook-trust` flag.
 * The hook Holdco registers lives in a kernel-generated, agent-unreadable CODEX_HOME, so the kernel
 * has already vetted it; the wrapper passes the flag before `exec`. Plugins are disabled and no
 * project is trusted in that home, so no other hook source is loaded.
 *
 * Resolution mirrors `findCodexPath` in @openai/codex-sdk (not exported; unchanged from 0.164.0 to 0.174.0).
 *
 * Which client: the one the company installed (`holdco engines update` puts `@openai/codex-sdk` in the
 * company's own node_modules) when there is one, else the one this adapter ships with. The adapter is
 * told the company once, when the kernel loads it (`useCompany`).
 */
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { resolveClient } from "@holdco/kernel/engine"

const TRIPLES: Record<string, string> = {
  "linux-x64": "x86_64-unknown-linux-musl",
  "linux-arm64": "aarch64-unknown-linux-musl",
  "android-x64": "x86_64-unknown-linux-musl",
  "android-arm64": "aarch64-unknown-linux-musl",
  "darwin-x64": "x86_64-apple-darwin",
  "darwin-arm64": "aarch64-apple-darwin",
  "win32-x64": "x86_64-pc-windows-msvc",
  "win32-arm64": "aarch64-pc-windows-msvc",
}
const PLATFORM_PACKAGES: Record<string, string> = {
  "x86_64-unknown-linux-musl": "@openai/codex-linux-x64",
  "aarch64-unknown-linux-musl": "@openai/codex-linux-arm64",
  "x86_64-apple-darwin": "@openai/codex-darwin-x64",
  "aarch64-apple-darwin": "@openai/codex-darwin-arm64",
  "x86_64-pc-windows-msvc": "@openai/codex-win32-x64",
  "aarch64-pc-windows-msvc": "@openai/codex-win32-arm64",
}

export interface CodexBinary {
  readonly path: string
  /** Directories the SDK prepends to PATH (bundled ripgrep and helpers). */
  readonly pathDirs: ReadonlyArray<string>
  /** The client's version, when its package could be read. */
  readonly version?: string
}

export const SDK_PACKAGE = "@openai/codex-sdk"
let company: string | undefined
/** The company this adapter serves: a client installed there is used instead of the adapter's own. */
export const useCompany = (root: string | undefined): void => { company = root }

/** The SDK's entry file, and whether it is the company's install or the one the adapter ships with. */
export const sdkEntry = () => resolveClient(SDK_PACKAGE, company, () => fileURLToPath(import.meta.resolve(SDK_PACKAGE)))

const isFile = (p: string) => existsSync(p) && statSync(p).isFile()
const isDir = (p: string) => existsSync(p) && statSync(p).isDirectory()

export const resolveCodexBinary = (): CodexBinary => {
  const triple = TRIPLES[`${process.platform}-${process.arch}`]
  const platformPackage = triple === undefined ? undefined : PLATFORM_PACKAGES[triple]
  if (triple === undefined || platformPackage === undefined) throw new Error(`Codex: unsupported platform ${process.platform}-${process.arch}`)
  // The SDK is ESM-only, so resolve it with import semantics, then follow its own dependency.
  const sdk = createRequire(sdkEntry().path)
  const cliPackage = sdk.resolve("@openai/codex/package.json")
  const cli = createRequire(cliPackage)
  const version = (() => { try { return (JSON.parse(readFileSync(cliPackage, "utf8")) as { version?: string }).version } catch { return undefined } })()
  const found = (path: string, pathDirs: ReadonlyArray<string>): CodexBinary => ({ path, pathDirs, ...(version === undefined ? {} : { version }) })
  const root = join(dirname(cli.resolve(`${platformPackage}/package.json`)), "vendor", triple)
  const exe = process.platform === "win32" ? "codex.exe" : "codex"
  const current = join(root, "bin", exe)
  if (isFile(current) && isFile(join(root, "codex-package.json"))) return found(current, [join(root, "codex-path")].filter(isDir))
  const legacy = join(root, "codex", exe)
  if (isFile(legacy)) return found(legacy, [join(root, "path")].filter(isDir))
  throw new Error(`Codex: CLI binary not found under ${root}; install @openai/codex with optional dependencies`)
}

/**
 * The feature flags a client knows, by name, with their stage (`stable`, `deprecated`, `removed`, …):
 * `codex features list`. A flag the client does not know is not written into its config (it would
 * be reported as an unrecognized key), and a removed one is left out. Undefined when the list
 * could not be read; the caller then writes every flag, as it did before clients were compared.
 */
const featureCache = new Map<string, ReadonlyMap<string, string> | undefined>()
export const clientFeatures = (binary: CodexBinary): ReadonlyMap<string, string> | undefined => {
  if (featureCache.has(binary.path)) return featureCache.get(binary.path)
  // an empty home of its own: the listing must show the client's defaults, not the Operator's config
  const home = mkdtempSync(join(tmpdir(), "holdco-codex-features-"))
  const r = spawnSync(binary.path, ["features", "list"], { encoding: "utf8", timeout: 20_000, env: { PATH: process.env["PATH"] ?? "", HOME: home, CODEX_HOME: home } })
  rmSync(home, { recursive: true, force: true })
  const rows = r.status === 0 ? r.stdout.split("\n").map((l) => l.trim().split(/\s{2,}/)).filter((c) => c.length >= 3) : []
  const out = rows.length > 0 ? new Map(rows.map((c) => [c[0] as string, c[1] as string])) : undefined
  featureCache.set(binary.path, out)
  return out
}

const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

/** POSIX wrapper that adds the hook-trust bypass as a global flag, before the SDK's `exec`. */
export const wrapperScript = (binary: string): string =>
  `#!/bin/sh\n# Generated by holdco. The only hook this CODEX_HOME registers is the kernel's guard.\nexec ${shQuote(binary)} --dangerously-bypass-hook-trust "$@"\n`

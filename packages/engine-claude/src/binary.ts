/**
 * Locate the Claude Code executable the Agent SDK bundles (platform package), for `holdco doctor`.
 *
 * Which SDK: the one the company installed (`holdco engines update` puts it in the company's own
 * node_modules) when there is one, else the one this adapter ships with. The adapter is told the
 * company once, when the kernel loads it (`useCompany`).
 */
import { existsSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { resolveClient } from "@holdco/kernel/engine"

export const SDK_PACKAGE = "@anthropic-ai/claude-agent-sdk"
let company: string | undefined
/** The company this adapter serves: an SDK installed there is used instead of the adapter's own. */
export const useCompany = (root: string | undefined): void => { company = root }
/** The SDK's entry file, and whether it is the company's install or the one the adapter ships with. */
export const sdkEntry = () => resolveClient(SDK_PACKAGE, company, () => fileURLToPath(import.meta.resolve(SDK_PACKAGE)))

export const resolveClaudeBinary = (): string => {
  const musl = process.platform === "linux" && (process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined)?.header?.glibcVersionRuntime === undefined
  const name = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}${musl ? "-musl" : ""}`
  const sdk = createRequire(sdkEntry().path)
  const pkg = sdk.resolve(`${name}/package.json`)
  const exe = join(dirname(pkg), process.platform === "win32" ? "claude.exe" : "claude")
  if (!existsSync(exe)) throw new Error(`Claude Code binary not found at ${exe}`)
  return exe
}

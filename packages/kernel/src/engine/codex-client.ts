/**
 * The version of the Codex client a company runs: the `@openai/codex` package its Codex adapter
 * resolves (the adapter's SDK bundles the CLI at the same version). Read from the company's own
 * node_modules, the way the adapter itself is loaded. Undefined when the adapter is not installed.
 */
import { readFileSync } from "node:fs"
import { dirname } from "node:path"

export const codexClientVersion = (companyDir: string): string | undefined => {
  try {
    const adapter = Bun.resolveSync("@holdco/engine-codex", companyDir)
    const sdk = Bun.resolveSync("@openai/codex-sdk", dirname(adapter))
    const cli = Bun.resolveSync("@openai/codex/package.json", dirname(sdk))
    const version = (JSON.parse(readFileSync(cli, "utf8")) as { version?: unknown }).version
    return typeof version === "string" ? version : undefined
  } catch {
    return undefined
  }
}

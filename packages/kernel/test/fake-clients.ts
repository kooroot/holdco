/** Test doubles for engine/client.ts: an adapter and its client as packages on disk, and an installer that writes them. */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import * as NodePath from "node:path"
import type { EngineId } from "../src/config/company.ts"
import { CLIENT_PACKAGE, type ClientDeps } from "../src/engine/client.ts"

const writePackage = (dir: string, name: string, version: string) => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(NodePath.join(dir, "package.json"), JSON.stringify({ name, version, main: "index.js" }))
  writeFileSync(NodePath.join(dir, "index.js"), "module.exports = {}\n")
}

/** `@holdco/engine-<id>` in the company's node_modules, shipping `shipped` of its client inside itself. */
export const fakeAdapter = (company: string, engine: EngineId, shipped: string) => {
  const adapter = NodePath.join(company, "node_modules", "@holdco", `engine-${engine}`)
  writePackage(adapter, `@holdco/engine-${engine}`, "0.0.0")
  writePackage(NodePath.join(adapter, "node_modules", ...CLIENT_PACKAGE[engine].split("/")), CLIENT_PACKAGE[engine], shipped)
  const pkgPath = NodePath.join(company, "package.json")
  let pkg: { dependencies?: Record<string, string> } = {}
  try { pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as typeof pkg } catch { /* none yet */ }
  writeFileSync(pkgPath, JSON.stringify({ ...pkg, dependencies: { ...(pkg.dependencies ?? {}), [`@holdco/engine-${engine}`]: "0.0.0" } }, null, 2))
}

export interface FakeDeps extends ClientDeps { readonly calls: Array<string> }
/** `failing`: versions the checks refuse. `broken`: versions that cannot be installed. */
export const fakeDeps = (opts: { latest?: Partial<Record<string, string>>; failing?: ReadonlyArray<string>; broken?: ReadonlyArray<string> } = {}): FakeDeps => {
  const calls: Array<string> = []
  const installed = (company: string, pkg: string): string | undefined => {
    try { return (JSON.parse(readFileSync(NodePath.join(company, "node_modules", ...pkg.split("/"), "package.json"), "utf8")) as { version?: string }).version } catch { return undefined }
  }
  return {
    calls,
    install: (company, pkg, version) => {
      calls.push(version === undefined ? `remove ${pkg}` : `add ${pkg}@${version}`)
      if (version !== undefined && (opts.broken ?? []).includes(version)) return { ok: false, output: `no such version ${version}` }
      const pkgPath = NodePath.join(company, "package.json")
      const json = JSON.parse(readFileSync(pkgPath, "utf8")) as { dependencies?: Record<string, string> }
      const deps = { ...(json.dependencies ?? {}) }
      const dir = NodePath.join(company, "node_modules", ...pkg.split("/"))
      if (version === undefined) { delete deps[pkg]; rmSync(dir, { recursive: true, force: true }) }
      else { deps[pkg] = version; writePackage(dir, pkg, version) }
      writeFileSync(pkgPath, JSON.stringify({ ...json, dependencies: deps }, null, 2))
      return { ok: true, output: "" }
    },
    verify: (company, engine) => {
      const v = installed(company, CLIENT_PACKAGE[engine]) ?? "?"
      calls.push(`verify ${engine}@${v}`)
      return (opts.failing ?? []).includes(v) ? [`FAIL Codex ${v} asks the kernel's hook before a shell command`] : []
    },
    commit: (_company, message) => { calls.push(`commit ${message}`) },
    lookup: async (pkg) => {
      const v = opts.latest?.[pkg]
      if (v === undefined) throw new Error(`registry answered 503 for ${pkg}`)
      return v
    },
  }
}

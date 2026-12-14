/**
 * Locate the Antigravity CLI (`agy`) binary on this host and read its version.
 *
 * Unlike Claude Code and Codex, `agy` is installed and updated by the Operator as a standalone
 * CLI (`~/.local/bin/agy`, `agy update`) authenticated with the Operator's Google subscription.
 */
import { spawnSync } from "node:child_process"
import { existsSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export interface AgyBinary {
  readonly path: string
  readonly version?: string
}

const isFile = (p: string): boolean => {
  try {
    return existsSync(p) && statSync(p).isFile()
  } catch {
    return false
  }
}

const versionCache = new Map<string, string | undefined>()

export const agyVersion = (binaryPath: string): string | undefined => {
  if (versionCache.has(binaryPath)) return versionCache.get(binaryPath)
  const r = spawnSync(binaryPath, ["--version"], { encoding: "utf8", timeout: 10_000 })
  const raw = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim()
  const m = /\b(\d+\.\d+\.\d+(?:-[\w.]+)?)\b/.exec(raw)
  const version = r.status === 0 && m ? m[1] : undefined
  versionCache.set(binaryPath, version)
  return version
}

export const resolveAgyBinary = (env: Record<string, string | undefined> = process.env): AgyBinary => {
  const override = env["AGY_BIN"]
  if (override && isFile(override)) {
    const version = agyVersion(override)
    return { path: override, ...(version === undefined ? {} : { version }) }
  }

  const home = env["HOME"] ?? homedir()
  const pathDirs = (env["PATH"] ?? process.env["PATH"] ?? "").split(":").filter(Boolean)
  const exe = process.platform === "win32" ? "agy.exe" : "agy"
  const candidates = [
    ...pathDirs.map((d) => join(d, exe)),
    join(home, ".local", "bin", exe),
    `/opt/homebrew/bin/${exe}`,
    `/usr/local/bin/${exe}`,
  ]
  for (const c of candidates) {
    if (isFile(c)) {
      const version = agyVersion(c)
      return { path: c, ...(version === undefined ? {} : { version }) }
    }
  }
  throw new Error("Antigravity CLI (agy) binary not found; install agy or set AGY_BIN")
}

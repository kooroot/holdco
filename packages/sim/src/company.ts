/**
 * A scratch company for one simulation run: a company repository from a preset, one project repository beside it,
 * the real compiled guard hook, and API-key logins that point at the stand-in provider.
 */
import { spawnSync } from "node:child_process"
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import * as NodePath from "node:path"
import { Schema } from "effect"
import { CompanyConfig, renderCompanyYaml, scaffold } from "@holdco/kernel"

/** Which client every role runs on. `mixed` puts the producers on Codex and the judge and the CEO on Claude Code. */
export type Layout = "claude" | "codex" | "mixed"
export const LAYOUTS: ReadonlyArray<Layout> = ["claude", "codex", "mixed"]

export interface SimCompany {
  readonly base: string
  readonly dir: string
  readonly app: string
  readonly home: string
  readonly config: CompanyConfig
}

const KERNEL = NodePath.join(import.meta.dir, "..", "..", "kernel")
export const HOOK_BINARY = NodePath.join(KERNEL, "dist", "pre-tool-use")

const git = (cwd: string, ...args: Array<string>) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" })
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`)
  return r.stdout.trim()
}

const CODEX_ROLE = { engine: "codex", model: "gpt-6.2-sol", effort: "medium" }

export const makeCompany = (base: string, layout: Layout): SimCompany => {
  if (!existsSync(HOOK_BINARY)) throw new Error(`the guard hook is not built: run \`bun run build:hook\` first (${HOOK_BINARY})`)
  const dir = NodePath.join(base, "co")
  const app = NodePath.join(base, "co-app")
  const home = NodePath.join(base, "home")
  mkdirSync(app, { recursive: true })
  mkdirSync(home, { recursive: true })
  git(app, "init", "-q", "-b", "main")
  git(app, "config", "user.email", "sim@localhost")
  git(app, "config", "user.name", "sim")
  writeFileSync(NodePath.join(app, "README.md"), "# app\n")
  git(app, "add", "-A")
  git(app, "commit", "-qm", "init")
  const preset = layout === "codex" ? "solo-codex" : "solo-dev"
  scaffold({ dir, preset, github: "sim", kernelVersion: "0.0.0-sim" })
  const raw = Bun.YAML.parse(readFileSync(NodePath.join(dir, "company.yaml"), "utf8")) as Record<string, Record<string, unknown>>
  ;(raw["projects"] as unknown as Array<unknown>)[0] = { id: "app", path: "../co-app", class: "core", share: 1, locked: ["AGENTS.md", ".github/**"] }
  const engines = raw["engines"] as Record<string, Record<string, unknown>>
  if (layout !== "codex") engines["claude"] = { ...engines["claude"], auth: "api_key", auth_env: "ANTHROPIC_API_KEY" }
  if (layout === "mixed") {
    const codexPreset = Bun.YAML.parse(readFileSync(NodePath.join(KERNEL, "templates", "presets", "solo-codex.yaml"), "utf8")) as { engines: Record<string, Record<string, unknown>> }
    engines["codex"] = { ...codexPreset.engines["codex"] }
    const roles = raw["roles"] as Record<string, unknown>
    roles["senior"] = CODEX_ROLE
    roles["junior_worker"] = CODEX_ROLE
  }
  if (engines["codex"]) engines["codex"] = { ...engines["codex"], auth: "api_key", auth_env: "OPENAI_API_KEY" }
  const runtime = raw["runtime"] as Record<string, unknown>
  runtime["session_timeout"] = "10m"
  runtime["max_attempts"] = 3
  ;(raw["policy"] as Record<string, Record<string, unknown>>)["executive"] = { ...(raw["policy"] as Record<string, Record<string, unknown>>)["executive"], ceo_cycle: "10m" }
  const config = Schema.decodeUnknownSync(CompanyConfig)(raw)
  writeFileSync(NodePath.join(dir, "company.yaml"), renderCompanyYaml(config, preset))
  git(dir, "config", "user.email", "sim@localhost")
  git(dir, "config", "user.name", "sim")
  git(dir, "commit", "-qam", "sim: register the project and the stand-in logins")
  mkdirSync(NodePath.join(dir, ".claude", "hooks"), { recursive: true })
  const hook = NodePath.join(dir, ".claude", "hooks", "pre-tool-use")
  copyFileSync(HOOK_BINARY, hook)
  chmodSync(hook, 0o755)
  return { base, dir, app, home, config }
}

/**
 * The environment the supervisor runs in: nothing of the caller's except PATH. The dead HTTPS proxy is a second lock
 * on the door: a client that ignored the stand-in's address would fail here instead of reaching a real provider.
 */
export const simEnv = (company: SimCompany, providerUrl: string, patient = false): Record<string, string> => ({
  // Claude Code retries a failing provider ten times with a doubling pause before it gives up: several minutes per
  // session (measured on 2.1.337: 0.5s, 1s, 2s, 5s, 8s, 19s, 37s, …). Asked for three, it gives up in seconds and the
  // rest of the path is the same. `patient` leaves the client's own number in place.
  ...(patient ? {} : { CLAUDE_CODE_MAX_RETRIES: "3" }),
  PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
  HOME: company.home,
  LANG: "C.UTF-8",
  ANTHROPIC_API_KEY: "sim-anthropic-key",
  ANTHROPIC_BASE_URL: providerUrl,
  OPENAI_API_KEY: "sim-openai-key",
  OPENAI_BASE_URL: `${providerUrl}/v1`,
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  DISABLE_AUTOUPDATER: "1",
  HTTPS_PROXY: "http://127.0.0.1:1",
  NO_PROXY: "127.0.0.1,localhost",
})

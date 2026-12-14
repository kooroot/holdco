/** Real company and project repositories with a controllable clock and scripted engines. */
import { spawnSync } from "node:child_process"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import * as NodePath from "node:path"
import { Schema } from "effect"
import { CompanyConfig } from "../src/config/company.ts"
import { scaffold } from "../src/scaffold/scaffold.ts"
import { renderCompanyYaml } from "../src/scaffold/scaffold.ts"
import { Store } from "../src/store/store.ts"
import { Supervisor } from "../src/supervisor/supervisor.ts"
import type { FakeEngine } from "./fake-engine.ts"

const git = (cwd: string, ...args: Array<string>) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" })
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`)
  return r.stdout.trim()
}

export const fixture = (base: string) => {
  /** A company (solo-dev preset, project `app`) and a project repo with one commit on main. */
  const company = (name: string, patch: (c: Record<string, unknown>) => void = () => {}, preset = "solo-dev") => {
    const dir = NodePath.join(base, name)
    const app = NodePath.join(dir, "..", `${name}-app`)
    mkdirSync(app, { recursive: true })
    git(app, "init", "-q", "-b", "main")
    git(app, "config", "user.email", "t@t")
    git(app, "config", "user.name", "t")
    writeFileSync(NodePath.join(app, "README.md"), "# app\n")
    git(app, "add", "-A")
    git(app, "commit", "-qm", "init")
    const r = scaffold({ dir, preset, github: "tester", kernelVersion: "0.0.0-test" })
    const raw = Bun.YAML.parse(readFileSync(NodePath.join(dir, "company.yaml"), "utf8")) as Record<string, unknown>
    ;(raw["projects"] as Array<Record<string, unknown>>)[0] = { id: "app", path: `../${name}-app`, class: "core", share: 1, locked: ["AGENTS.md", ".github/**"] }
    ;(raw["runtime"] as Record<string, unknown>)["max_attempts"] = 2
    ;(raw["runtime"] as Record<string, unknown>)["session_timeout"] = "10m"
    ;(raw["policy"] as Record<string, Record<string, unknown>>)["inbox"] = { batch_at: "09:00", timeout: "48h" }
    ;((raw["policy"] as Record<string, Record<string, unknown>>)["executive"] as Record<string, unknown>)["ceo_cycle"] = "2m"
    patch(raw)
    const config = Schema.decodeUnknownSync(CompanyConfig)(raw)
    writeFileSync(NodePath.join(dir, "company.yaml"), renderCompanyYaml(config, preset))
    git(dir, "config", "user.email", "t@t")
    git(dir, "config", "user.name", "t")
    git(dir, "commit", "-qam", "register project")
    mkdirSync(NodePath.join(dir, ".claude", "hooks"), { recursive: true })
    writeFileSync(NodePath.join(dir, ".claude", "hooks", "pre-tool-use"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    return { dir, app, config, modules: r.modules }
  }

  const makeSupervisor = (c: ReturnType<typeof company>, engine: FakeEngine, clock: { now: number }, second?: FakeEngine, store = new Store(":memory:")) => {
    const sent: Array<string> = []
    const engines = new Map<"claude" | "codex", FakeEngine>([["claude", engine]])
    if (second) engines.set("codex", second)
    const sup = new Supervisor({ companyRoot: c.dir, config: c.config, engines, store, now: () => clock.now, random: () => 0.5, notifier: { send: async (s, t) => void sent.push(`${s}: ${t}`), heartbeat: async () => {} }, env: { PATH: process.env["PATH"], HOME: base, ANTHROPIC_API_KEY: "x", OPENAI_API_KEY: "y", SECRET_THING_TOKEN: "z", LANG: "C.UTF-8" }, log: () => {} })
    return { sup, store, sent }
  }

  const cycle = async (sup: Supervisor, clock: { now: number }, ticks = 8, stepMs = 60_000) => {
    for (let i = 0; i < ticks; i++) {
      clock.now += stepMs
      await sup.tick()
      await sup.drain()
    }
  }
  return { company, git, makeSupervisor, cycle }
}

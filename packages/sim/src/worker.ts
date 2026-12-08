/**
 * The supervisor of one simulation run, in a process of its own so that the run can kill it the way a crash or a
 * power cut would (SIGKILL: no stop(), no cleanup) and start another on the same company directory.
 *
 * It is the real Supervisor with the real engine adapters. The only things the run controls are when a tick happens
 * and how far the clock has been pushed forward: `now` is the wall clock plus a skew, so sessions run in real time
 * and only idle waits (a breaker's minute, a retry's back-off) are skipped.
 *
 * Protocol: one JSON object per line on stdin, one reply per line on stdout prefixed with `@@`.
 */
import * as NodePath from "node:path"
import { CompanyConfig, type EngineId } from "@holdco/kernel"
import type { Engine } from "@holdco/kernel/engine"
import { Store } from "@holdco/kernel/store"
import { Supervisor } from "@holdco/kernel/supervisor"
import { Schema } from "effect"
import { readFileSync } from "node:fs"

export type Command =
  | { readonly op: "tick" }
  | { readonly op: "drain" }
  | { readonly op: "skew"; readonly ms: number }
  | { readonly op: "stop" }

export type Reply =
  | { readonly ev: "ready"; readonly pid: number }
  | { readonly ev: "done"; readonly op: Command["op"]; readonly error?: string }
  | { readonly ev: "notify"; readonly severity: string; readonly text: string }
  | { readonly ev: "log"; readonly line: string }

const say = (r: Reply) => process.stdout.write(`@@${JSON.stringify(r)}\n`)

const main = async () => {
  const [dir, skew0] = process.argv.slice(2)
  if (!dir) throw new Error("usage: worker.ts <company dir> [skew ms]")
  let skew = Number(skew0 ?? 0)
  const config = Schema.decodeUnknownSync(CompanyConfig)(Bun.YAML.parse(readFileSync(NodePath.join(dir, "company.yaml"), "utf8")))
  const engines = new Map<EngineId, Engine>()
  for (const id of ["claude", "codex"] as const) {
    if (!config.engines[id]) continue
    const mod = (await import(`@holdco/engine-${id}`)) as { engine: Engine & { useCompany?: (root: string) => void } }
    mod.engine.useCompany?.(dir)
    engines.set(id, mod.engine)
  }
  const store = new Store(NodePath.join(dir, ".holdco", "state.db"))
  const sup = new Supervisor({
    companyRoot: dir,
    config,
    engines,
    store,
    now: () => Date.now() + skew,
    notifier: { send: async (severity, text) => { say({ ev: "notify", severity, text }) }, heartbeat: async () => {} },
    env: process.env,
    log: (line) => say({ ev: "log", line }),
  })
  await sup.boot()
  say({ ev: "ready", pid: process.pid })

  let buffered = ""
  // one command at a time, in the order they arrive
  let queue: Promise<void> = Promise.resolve()
  const run = async (c: Command) => {
    try {
      if (c.op === "tick") await sup.tick()
      else if (c.op === "drain") await sup.drain()
      else if (c.op === "skew") skew = c.ms
      else if (c.op === "stop") { await sup.stop(); store.close() }
      say({ ev: "done", op: c.op })
      if (c.op === "stop") process.exit(0)
    } catch (e) {
      say({ ev: "done", op: c.op, error: e instanceof Error ? (e.stack ?? e.message) : String(e) })
    }
  }
  process.stdin.on("data", (chunk: Buffer) => {
    buffered += chunk.toString("utf8")
    for (let nl = buffered.indexOf("\n"); nl >= 0; nl = buffered.indexOf("\n")) {
      const line = buffered.slice(0, nl).trim()
      buffered = buffered.slice(nl + 1)
      if (line === "") continue
      const command = JSON.parse(line) as Command
      // drain is answered when the sessions end; a tick sent meanwhile must not wait behind it
      if (command.op === "drain") void run(command)
      else queue = queue.then(() => run(command))
    }
  })
  // the run is gone (it was killed, or it crashed): nothing is left to drive this supervisor
  process.stdin.on("end", () => process.exit(0))
}

if (import.meta.main) void main().catch((e) => { process.stderr.write(`${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`); process.exit(1) })

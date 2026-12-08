#!/usr/bin/env bun
/**
 * bun run sim [--seed N | --seeds A..B | --pinned [name]] [--layout claude|codex|mixed] [--plan] [--keep] [--patient] [--verbose] [--root DIR] [--max-ticks N]
 *
 * Runs the real supervisor and the real engine clients against the stand-in provider, one seed after another, and
 * prints what broke. Exit code 1 when any seed found a violation.
 */
import { LAYOUTS, type Layout } from "./company.ts"
import { PINNED } from "./pinned.ts"
import { describePlan, planOf } from "./plan.ts"
import { DEFAULT_ROOT, missingPrerequisite, runPlan } from "./run.ts"

const args = process.argv.slice(2)
const flag = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : undefined
}
const has = (name: string) => args.includes(`--${name}`)

if (has("help") || has("h")) {
  console.log("usage: bun run sim [--seed N | --seeds A..B | --pinned [name]] [--layout claude|codex|mixed] [--plan] [--keep] [--patient] [--verbose] [--root DIR] [--max-ticks N]")
  process.exit(0)
}
const layout = flag("layout") as Layout | undefined
if (layout !== undefined && !LAYOUTS.includes(layout)) { console.error(`--layout is one of ${LAYOUTS.join(", ")}`); process.exit(2) }
const range = flag("seeds")
const seeds: Array<number> = []
if (range) {
  const [a, b] = range.split("..").map(Number)
  if (a === undefined || b === undefined || !Number.isInteger(a) || !Number.isInteger(b) || b < a) { console.error("--seeds takes A..B, e.g. 1..20"); process.exit(2) }
  for (let s = a; s <= b; s++) seeds.push(s)
} else seeds.push(Number(flag("seed") ?? Math.floor(Math.random() * 1_000_000)))
const maxTicks = flag("max-ticks") ? Number(flag("max-ticks")) : undefined
const plans = seeds.map((s) => planOf(s, { ...(layout ? { layout } : {}), ...(maxTicks ? { maxTicks } : {}) }))

const pinned = has("pinned")
if (pinned) {
  const name = flag("pinned")
  const chosen = PINNED.filter((p) => name === undefined || name.startsWith("--") || p.name === name)
  if (chosen.length === 0) { console.error(`no pinned scenario is called ${name}: ${PINNED.map((p) => p.name).join(", ")}`); process.exit(2) }
  plans.length = 0
  plans.push(...chosen.map((p) => p.plan))
  for (const p of chosen) console.log(`${p.name}: ${p.found}`)
}

if (has("plan")) {
  for (const p of plans) console.log(describePlan(p))
  process.exit(0)
}
const missing = missingPrerequisite()
if (missing) { console.error(missing); process.exit(2) }
if (has("verbose")) process.env["HOLDCO_SIM_VERBOSE"] = "1"

let failed = 0
for (const plan of plans) {
  const single = plans.length === 1
  const r = await runPlan(plan, { root: flag("root") ?? DEFAULT_ROOT, keep: has("keep"), patient: has("patient"), ...(single || has("verbose") ? { log: (l: string) => console.log(l) } : {}) })
  const line = `seed ${r.seed} (${plan.layout}): ${r.ok ? "ok" : "FAILED"} — ${r.ticks} tick(s), ${r.requests} model request(s), ${(r.realMs / 1000).toFixed(1)}s; ${r.tickets.map((t) => `${t.id} ${t.state}`).join(", ")}`
  console.log(line)
  if (!r.ok) {
    failed++
    if (!single && !has("verbose")) for (const l of r.trace) console.log(`  ${l}`)
    for (const v of r.violations) console.log(`  violation: ${v}`)
    console.log(`  kept: ${r.dir}\n  again: ${pinned ? "bun run sim --pinned" : `bun run sim --seed ${r.seed}${layout ? ` --layout ${layout}` : ""}`}\n  plan: ${JSON.stringify(plan)}`)
  }
  for (const n of r.notes) console.log(`  note: ${n}`)
}
if (plans.length > 1) console.log(`${plans.length - failed} of ${plans.length} seed(s) passed`)
process.exit(failed > 0 ? 1 : 0)

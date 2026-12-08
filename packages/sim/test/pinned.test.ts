/**
 * The pinned scenarios, with the real engine clients against the stand-in provider. Not part of `bun run check`:
 * each takes ten seconds to a minute and needs the clients' binaries, the compiled guard hook and the host's sandbox
 * tools. `bun run sim:pinned` sets HOLDCO_SIM=1 and runs them.
 */
import { describe, expect, test } from "bun:test"
import { PINNED } from "../src/pinned.ts"
import { missingPrerequisite, runPlan } from "../src/run.ts"

const asked = process.env["HOLDCO_SIM"] === "1"

describe.skipIf(!asked)("pinned scenarios on the real clients", () => {
  test("this host can run them", () => expect(missingPrerequisite()).toBeUndefined())
  for (const p of PINNED) {
    test(p.name, async () => {
      const r = await runPlan(p.plan)
      if (!r.ok) console.log([`${p.name}: kept in ${r.dir}`, ...r.trace].join("\n"))
      expect(r.violations).toEqual([])
      expect(r.tickets.map((t) => t.state)).toEqual(p.plan.tickets.map(() => "done"))
    }, 15 * 60_000)
  }
})

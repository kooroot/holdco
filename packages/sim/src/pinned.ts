/**
 * Scenarios kept because a run of them once found a defect, or because they walk a path no seed is sure to take.
 * Each is a whole plan, not a seed: the seed-to-plan
 * mapping may change when the generator learns a new kind of fault, and a regression scenario must not change with it.
 *
 * `bun run sim:pinned` runs them all with the real clients; `bun run sim --pinned <name>` runs one with its trace.
 * A seed that finds a new defect goes here, as the plan `bun run sim --seed N` printed when it failed.
 */
import type { Plan } from "./plan.ts"

export interface Pinned {
  readonly name: string
  /** What this scenario found the first time and which decision fixed it, or what it holds in place. */
  readonly found: string
  readonly plan: Plan
}

const base = { seed: 0, restarts: [], busy: [], maxTicks: 60 } as const

export const PINNED: ReadonlyArray<Pinned> = [
  {
    name: "claude-response-cut-short",
    found: "D99, seed 12: a response that ended half-way (stream, then the client's fallback without streaming) was charged to the ticket as an attempt — Claude Code words it \"empty or malformed response (HTTP 200)\", which the classifier did not know",
    plan: { ...base, layout: "claude", tickets: [{ file: "work/item-1.txt", state: "triaged" }], faults: [{ engine: "claude", kind: "cut", at: { role: "senior", step: 0 }, span: { ticks: 2 } }] },
  },
  {
    name: "codex-commits-and-merges",
    found: "D99, first run on the real Codex client: it ignored OPENAI_BASE_URL, every git command in its shell failed (GIT_CONFIG_KEY_0 was filtered as a secret), and no commit was possible (the worktree's git directory was read-only)",
    plan: { ...base, layout: "codex", tickets: [{ file: "work/item-1.txt", state: "triaged" }, { file: "work/item-2.txt", state: "new" }], faults: [] },
  },
  {
    name: "mixed-killed-mid-session",
    found: "D99: the supervisor killed while a Codex senior works, then the judge's provider down for two ticks; the ticket must still be merged once, with one attempt for the crash and none for the outage",
    plan: {
      ...base, layout: "mixed", tickets: [{ file: "work/item-1.txt", state: "triaged" }],
      faults: [{ engine: "claude", kind: "outage", at: { role: "verification", step: 1 }, span: { ticks: 2 } }],
      restarts: [{ tick: 2, how: "kill", afterMs: 500 }], busy: [4],
    },
  },
  {
    name: "claude-login-refused-then-reset",
    found: "D99: a refused login while the judge works, a clean restart in the middle, then two dropped connections for the CEO; nothing is charged and the engine is tried one session at a time",
    plan: {
      ...base, layout: "claude", tickets: [{ file: "work/item-1.txt", state: "triaged" }, { file: "work/item-2.txt", state: "triaged" }],
      faults: [
        { engine: "claude", kind: "auth", at: { role: "verification", step: 0 }, span: { ticks: 2 } },
        { engine: "claude", kind: "reset", at: { role: "ceo", step: 1 }, span: { requests: 2 } },
      ],
      restarts: [{ tick: 3, how: "stop", afterMs: 300 }],
    },
  },
]

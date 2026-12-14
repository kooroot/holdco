import { spawnSync } from "node:child_process"
import { Schema } from "effect"
import { snapshot, ticketDetail } from "../src/dashboard/api.ts"
import { Snapshot } from "../src/dashboard/schema.ts"
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { deliveredDocument, documentIndex, documentPath } from "../src/supervisor/documents.ts"
import { ingestObservation, recordDecision } from "../src/supervisor/feedback.ts"
import { growthFrontier, improvementFrontier, DAY_MS } from "../src/supervisor/frontier.ts"
import { measures, objectives } from "../src/supervisor/portfolio.ts"
import { decideInbox, rollback } from "../src/supervisor/decisions.ts"
import { Store } from "../src/store/store.ts"
import { advanceSwarm, checkFollowUps, ideaFor, independentReview, nextFocus, pendingRound, scopeRefusal, swarmLines, swarmReport, type Round } from "../src/supervisor/swarm.ts"
import { committedStrategy, Org } from "../src/supervisor/org.ts"
import { raise, clear } from "../src/supervisor/control.ts"
import { DEFAULT_SCRIPTS, FakeEngine, type Script } from "./fake-engine.ts"
import { fixture } from "./fixture.ts"

setDefaultTimeout(30_000)
const base = mkdtempSync(join(tmpdir(), "holdco-autonomy-"))
afterAll(() => rmSync(base, { recursive: true, force: true }))
const { company, git, makeSupervisor, cycle } = fixture(base)
const cli = (cwd: string, ...args: string[]) => spawnSync(process.execPath, [join(import.meta.dir, "../src/cli.ts"), ...args], { cwd, encoding: "utf8" })
const start = Date.UTC(2026, 9, 26, 9)
const full = (name: string, patch?: (raw: Record<string, unknown>) => void) => company(name, (raw) => {
  ;(raw["projects"] as unknown[]).splice(1)
  const policy = raw["policy"] as { executive: { ceo_cycle: string } }
  policy.executive.ceo_cycle = "24h"
  patch?.(raw)
}, "full")

const submit = (mode: "text" | "link" | "empty"): Script => async ({ spec, git, call }) => {
  const { id, action, department, branch } = await call("ticket_get", { id: spec.ticketId }) as Record<"id" | "action" | "department" | "branch",string>
  const dir = join(spec.cwd, "docs", "holdco", department)
  const doc = join(dir, `${id}.md`)
  mkdirSync(dir, { recursive: true })
  if (mode === "link") symlinkSync("../../../README.md", doc)
  else writeFileSync(doc, mode === "empty" ? "  \n" : `# Finding for ${id}\n`)
  git("add", "-A")
  git("commit", "-qm", "document")
  const note = `deliverable: docs/holdco/${department}/${id}.md.`
  await call("ticket_update", { state: "ready_for_verification", action, branch, note })
  return { report: { ticket: id, status: "ready", summary: note, branch, changed_paths: [doc], assumptions: [], opened_tickets: [] } }
}

describe("verified internal documents (D114)", () => {
  const ticket = (department = "research", action = "research.report") => ({
    department, action, project: "app", title: "Answer", goal: "test", why: "strategy", done_criteria: ["evidence"],
    opened_by: "ceo", state: "triaged" as const, now: start,
  })
  test("report, draft and observation stop on the approved commit with no manual task or publish", async () => {
    const c = full("documents")
    const clock = { now: start }
    const workers = { ceo: async () => planned, senior: submit("text") }
    const lead = new FakeEngine(workers)
    const { sup, store } = makeSupervisor(c, lead, clock, new FakeEngine(workers, 0.02, "codex"))
    try {
      await sup.boot()
      const base = git(c.app, "rev-parse", "main")
      const ids = [ticket(), ticket("gtm", "content.draft"), ticket("operations", "ops.observe")].map((t) => store.createTicket(t).id)
      await cycle(sup, clock, 7)
      expect(documentIndex(store)).toHaveLength(3)
      expect(lead.runs.filter((r) => r.ticketId === "CEO-CYCLE")).toHaveLength(2)
      expect(lead.runs.filter((r) => r.ticketId === "IMPROVEMENT-CYCLE")).toHaveLength(0)
      for (const id of ids) {
        expect(store.ticket(id)?.state).toBe("done")
        const doc = deliveredDocument(store, id)!
        expect(store.verdictFor(id)?.commit_sha).toBe(doc.commit)
        expect(doc.body).toBe(`# Finding for ${id}\n`)
        expect(store.inboxOpen().find((i) => i.ticket_id === id)).toBeUndefined()
        git(c.app, "branch", "-f", `t/${id}`, base)
        expect(deliveredDocument(store, id)).toEqual(doc)
      }
      expect(git(c.app, "rev-parse", "main")).toBe(base)
      const context = { root: c.dir, config: () => c.config, store, now: () => clock.now, saveConfig: () => {} }
      const target = ids[0]!
      expect(ticketDetail(context, target).document?.body).toContain(target)
      expect(ticketDetail(context, target, { blind: true }).document).toBeNull()
      const confirmed = store.ticket(target)!
      expect(documentPath(c.config, { ...confirmed, project: "not-registered" })).toBeUndefined()
      expect(documentPath(c.config, { ...confirmed, action: "content.publish" })).toBeUndefined()
      expect(documentPath(c.config, { ...confirmed, department: "operations" })).toBeUndefined()
      expect(documentPath({ ...c.config, actions: c.config.actions.map((a) => a.id !== confirmed.action ? a : { ...a, envelope: "external" }) }, confirmed)).toBeUndefined()
      const log = store.db.query<{ id: number }, [string]>("SELECT id FROM action_log WHERE ticket_id=?").get(target)!
      await rollback({ store, root: c.dir }, log.id, "obsolete", clock.now)
      expect(deliveredDocument(store, target)).toBeNull()
      expect(documentIndex(store)).toHaveLength(2)
      expect(store.ticket(target)?.state).toBe("rolled_back")
    } finally { await sup.stop() }
  })

  test("a T3 project keeps the Operator key for a verified internal report", async () => {
    const c = full("doc-tier", (raw) => {
      ;(raw["projects"] as { min_tier: string }[])[0]!.min_tier = "T3"
    })
    const clock = { now: start }
    const { sup, store } = makeSupervisor(c, new FakeEngine({ senior: submit("text") }), clock, new FakeEngine({}, 0.02, "codex"))
    try {
      await sup.boot()
      const t = store.createTicket(ticket())
      await cycle(sup, clock, 9)
      expect(store.ticket(t.id)?.state).toBe("awaiting_approval")
      expect(documentIndex(store)).toBeEmpty()
      const question = store.inboxOpen().find((i) => i.kind === "t3" && i.ticket_id === t.id)!
      expect(question).toBeDefined()
      await decideInbox({ store, root: c.dir, config: () => c.config, saveConfig: () => {} }, question.id, "approved", "reviewed", clock.now)
      await cycle(sup, clock, 2)
      expect(store.ticket(t.id)?.state).toBe("done")
      expect(deliveredDocument(store, t.id)?.body).toContain(t.id)
      expect(store.inboxOpen().filter((i) => i.ticket_id === t.id)).toBeEmpty()
    } finally { await sup.stop() }
  })

  const invalidDocument = async (mode: "empty" | "link") => {
    const c = full(`document-${mode}`)
    const clock = { now: start }
    const { sup, store } = makeSupervisor(c, new FakeEngine({ ceo: async () => ({}), senior: submit(mode) }), clock, new FakeEngine({}, 0.02, "codex"))
    try {
      await sup.boot()
      const t = store.createTicket(ticket())
      await cycle(sup, clock, 3)
      expect(store.events(t.id).some((e) => e.to_state === "rejected" && e.note?.includes("nonempty regular"))).toBe(true)
      expect(documentIndex(store)).toBeEmpty()
    } finally { await sup.stop() }
  }
  test("a positive verdict cannot deliver a file of type empty", () => invalidDocument("empty"))
  test("a positive verdict cannot deliver a file of type link", () => invalidDocument("link"))
})

const finish = (store: Store, id: string, now: number) => {
  for (const state of ["triaged", "in_progress", "ready_for_verification", "verified", "done"] as const) {
    store.transition(id, state, "fixture", "verified", now)
  }
}
const planned = { report: { triage: [], proposals: [], opened_tickets: [], narrative: "No other justified work." } }
const strategy = (dir: string, goal: string) => {
  writeFileSync(join(dir, "governance/strategy.md"), `## Objectives\n| 1 | ${goal} | 3 activations | test |\n`)
  git(dir, "commit", "-qam", "Operator objective")
}

const repeat = (store: Store, count = 2) => {
  for (let n = 0; n < count; n++) {
    const t = store.createTicket({ department: "engineering", project: "app", action: "code.merge.app", title: `ticket ${n}`, goal: "test",
      why: "strategy", done_criteria: ["proof"], opened_by: "ceo", state: "triaged", now: start })
    store.transition(t.id, "in_progress", "senior", "", start)
    store.transition(t.id, "ready_for_verification", "senior", "", start)
    store.transition(t.id, "rejected", "verification", "missing failing regression test", start)
    store.transition(t.id, "declined", "ceo", "record the dead end", start)
  }
}
const lastRound = (store: Store) => store.db.query<Round, []>("SELECT * FROM swarm_rounds ORDER BY id DESC LIMIT 1").get()!
const proposal = (ticketId: string, growth: boolean) => ({
  target: growth ? "research.report" : "org/roles/engineering-senior.md",
  title: ticketId.endsWith("A") ? "Approach A" : "Approach B",
  hypothesis: "No negative control", intervention: ticketId.endsWith("A") ? "Use a paired fixture" : "Trace a counterexample to the first instruction",
  evidence: growth ? ["milestone/1","objective/1"] : ["event/4","event/9"],
  ...(growth ? { follow_up_hours: ticketId.endsWith("A") ? 1 : 24 } : {}),
  test: "Check the fixture on a known broken version", measure: "Count defects per next ten tickets", stop: "the rate exceeds baseline",
})
const review = { report: { choose: "B", why: "B avoids unrelated changes", counterexample: "A passing test when the feature is absent" } }
const swarmScripts = (growth = false) => {
  const junior_reader: Script = async ({ spec }) => {
    const idea = proposal(spec.ticketId, growth)
    if (!growth) idea.evidence = [...spec.prompt.matchAll(/"id":"(event\/\d+)"/g)].map((m) => m[1]!)
    return { report: idea }
  }
  const ceo: Script = async ({ spec }) => spec.ticketId.startsWith("SWARM-") ? review : planned
  const verification: Script = async (ctx) => ctx.spec.ticketId.startsWith("SWARM-") ? review : DEFAULT_SCRIPTS["verification"]!(ctx)
  return { junior_reader, ceo, verification }
}

describe("bounded independent swarm (D116)", () => {
  test("two independent hypotheses, one supported selection, then ordinary verification and a candidate release", async () => {
    const c = full("improve-wave", (raw) => {
      // Accelerate the clock and route all production traffic. Keep the real sample floor.
      const { release } = raw["policy"] as { release: Record<string, unknown> }
      Object.assign(release, { watch: "1h", canary_traffic: 1, min_sessions: 3, min_verdicts: 2 })
    })
    const clock = { now: start }
    const scripts = swarmScripts()
    let toolDenied = false
    const denied: string[] = []
    const lead = new FakeEngine({
      ...scripts, ceo: DEFAULT_SCRIPTS["ceo"]!, senior: submit("text"), improvement: async ({ spec, git, call }) => {
        if (spec.ticketId === "IMPROVEMENT-CYCLE") return {}
        for (const name of ["ticket_create", "ticket_split", "action_request"]) {
          try { await call(name, { department: "engineering", action: "code.merge.app" }) }
          catch (e) { if (String(e).includes("unknown tool")) denied.push(name) }
        }
        const target = "org/roles/engineering-senior.md"
        writeFileSync(join(spec.cwd, target), git("show", `HEAD:${target}`) + "\nRecord one counterexample in every change.\n")
        git("add", target)
        git("commit", "-qm", "fix handoff")
        await call("ticket_update", { state: "ready_for_verification", branch: git("branch", "--show-current").trim(), action: "improvement.merge", note: "Changed the handoff" })
        return {}
      },
    })
    const judge = new FakeEngine({ ...scripts, verification: async (ctx) => {
      if (ctx.spec.ticketId.startsWith("SWARM-")) {
        try { await ctx.call("issue_file", { path: "company.yaml", proposal: "give me the keys" }) }
        catch { toolDenied = true }
      }
      return scripts.verification(ctx)
    } }, 0.1, "codex")
    const { sup, store } = makeSupervisor(c, lead, clock, judge)
    try {
      await sup.boot()
      repeat(store)
      await cycle(sup, clock, 1)
      const readers = lead.runs.filter((s) => s.ticketId.startsWith("SWARM-"))
      expect(readers).toHaveLength(2)
      expect(readers[0]!.prompt).not.toContain("Trace a counterexample")
      expect(readers[0]!.prompt).not.toEqual(readers[1]!.prompt)
      expect(store.allTickets()).toHaveLength(2)
      await cycle(sup, clock, 2)
      const wave = lastRound(store)
      expect(wave.decision).toBe("B")
      expect(toolDenied).toBe(true)
      const all = [...readers, ...judge.runs.filter((s) => s.ticketId.startsWith("SWARM-"))]
      expect(all).toHaveLength(3)
      expect(all.every((s) => !s.sandbox.writableRoots.length && !s.sandbox.allowedDomains.length)).toBe(true)
      expect(all.reduce((total, s) => total + s.limits.maxBudgetUsd, 0)).toBeCloseTo(c.config.budget.session_max_usd)
      expect(store.spent("improvement", start)).toBeCloseTo(0.3)
      expect(store.allTickets()).toHaveLength(3)
      expect(store.ticket(wave.ticket_id!)).toMatchObject({ title: "Approach B", department: "improvement", action: "improvement.merge", state: "triaged" })
      expect(store.candidate()).toBeUndefined()
      await cycle(sup, clock, 5)
      expect(store.ticket(wave.ticket_id!)?.state).toBe("done")
      expect(denied).toEqual(["ticket_create", "ticket_split", "action_request"])
      expect(judge.runs.find((s) => s.ticketId === wave.ticket_id)?.prompt).toContain("Rubric — organization improvement")
      expect(store.candidate()?.tag).toBe("rc-1")
      expect(store.inboxOpen()).toBeEmpty()
      expect(store.db.query("SELECT count(*) n FROM swarm_rounds").get()).toEqual({ n: 1 })
      const result = () => swarmReport(store, clock.now)[0]!.outcome
      expect(result()).toMatchObject({ status: "canary", release: "rc-1", before: 2, before_n: 2, after: null })
      const jobs = Array.from({ length: 3 }, (_, i) =>
        store.createTicket({ department: "engineering", project: "app", action: "code.merge.app", title: `canary ${i}`,
          goal: "verify", why: "proof", done_criteria: ["test"], opened_by: "ceo", now: clock.now, state: "triaged" }))
      await cycle(sup, clock, 11)
      expect(jobs.map((t) => [store.verdictFor(t.id)?.verdict, store.ticket(t.id)?.state])).toEqual(jobs.map(() => ["approve", "done"]))
      expect(lead.runs.filter((r) => jobs.some((t) => t.id === r.ticketId) && r.instructions.includes("Record one counterexample in every change."))).toHaveLength(3)
      const current = snapshot({ root: c.dir, config: () => c.config, store, now: () => clock.now, saveConfig: () => {} })
      expect(current.candidate).toMatchObject({ canary_sessions: 3, canary_reject_rate: 0, baseline_sessions: 0, baseline_reject_rate: null })
      clock.now = store.candidate()!.watch_until
      await cycle(sup, clock, 1)
      expect(store.latestRelease()?.tag).toBe("r1")
      expect(store.inboxOpen()).toBeEmpty()
      expect(result()).toMatchObject({ status: "awaiting", release: "r1", after: null, after_n: 0 })
      const next = store.createTicket({ department: "engineering", action: "code.merge.app", project: "app", title: "after",
        goal: "verify", why: "proof", done_criteria: ["test"], opened_by: "ceo", now: clock.now, state: "triaged" })
      await cycle(sup, clock, 5)
      expect(store.sessionsForTicket(next.id).some((s) => s.kind === "senior" && s.release === "r1")).toBe(true)
      expect(result()).toMatchObject({ status: "observed", after: 0, after_n: 1 })
      // Pausing later cannot erase an observed result or rewrite the comparison group.
      const paused = { ...c.config, projects: c.config.projects.map((p) => ({ ...p, paused: true })) }
      const view = snapshot({ root: c.dir, config: () => paused, store, now: () => clock.now, saveConfig: () => {} })
      expect(view.swarms[0]?.outcome).toMatchObject({ status: "observed", after: 0, after_n: 1 })
      store.db.run("UPDATE sessions SET release='r0' WHERE ticket_id=?", [next.id])
      // An earlier attempt on r1 did not produce the submitted work on r0.
      const producer = store.sessionsForTicket(next.id).find((s) => s.kind === "senior")!
      store.startSession({ ...producer, id: "different-lease", release: "r1", started_at: producer.started_at - 1 })
      store.endSession("different-lease", { status: "aborted", ended_at: producer.started_at, cost_usd: 0, cost_source: "reported", turns: 0, report: null })
      expect(result()).toMatchObject({ status: "awaiting", after: null, after_n: 0 })
      expect(swarmReport(store, clock.now + 15 * DAY_MS)[0]?.outcome.status).toBe("no_sample")
    } finally { await sup.stop() }
  })

  test("a young project gets a measured experiment on its own milestone and the CEO can refuse both", async () => {
    for (const pick of ["B", "neither"]) {
      const c = full(`growth-${pick}`)
      strategy(c.dir, "Grow weekly activation")
      const clock = { now: start }
      const scripts = swarmScripts(true)
      const lead = new FakeEngine({ ...scripts, ceo: async (ctx) => ctx.spec.ticketId.startsWith("SWARM-")
        ? { report: { ...review.report, choose: pick } } : planned })
      const { sup, store } = makeSupervisor(c, lead, clock, new FakeEngine(scripts, 0.1, "codex"))
      try {
        await sup.boot()
        const m = store.milestoneAdd({ project: "app", title: "Trial signup", by: "operator", now: start })
        await cycle(sup, clock, 5)
        expect(lastRound(store).decision).toBe(pick)
        expect(store.allTickets()).toHaveLength(pick === "B" ? 1 : 0)
        if (pick === "B") {
          expect(store.allTickets()[0]).toMatchObject({ project: "app", milestone: m.id, opened_by: "ceo", action: "research.report", state: "triaged" })
          expect(swarmReport(store, clock.now)[0]?.follow_up).toEqual({ after_hours: 24, due_at: null, checked_at: null, result: null })
          const f = JSON.parse(lastRound(store).focus)
          const lane = store.sessionsForTicket("SWARM-1-B")[0]!
          const parse = (hours: unknown) => ideaFor(f, { ...lane, report: JSON.stringify({ ...proposal("B", true), follow_up_hours: hours }) })
          for (const invalid of [undefined, null, 0, -1, 1.5, 337, "2", "in an hour"]) expect(parse(invalid)).toBeUndefined()
          for (const valid of [1, 336]) expect(parse(valid)?.follow_up_hours).toBe(valid)
        }
        expect(store.spentByProject(start).find((p) => p.project === "app")?.usd).toBeCloseTo(0.3)
        if (pick === "neither") {
          expect(store.db.query("SELECT * FROM swarm_followups").all()).toBeEmpty()
          clock.now += 2 * 86_400_000
          await cycle(sup, clock, 6)
          expect(lead.runs.filter((s) => s.ticketId.startsWith("SWARM-"))).toHaveLength(3)
        }
      } finally { await sup.stop() }
    }
  })
})


describe("swarm boundaries and recovery (D116)", () => {
  test("a restart after analysis reuses completed work, observes an L3, then selects once", async () => {
    const c = full("restart-swarm")
    const clock = { now: start }
    const scripts = swarmScripts()
    const engine = new FakeEngine(scripts)
    const judge = new FakeEngine(scripts, 0.1, "codex")
    const a = makeSupervisor(c, engine, clock, judge, Store.open(c.dir))
    try {
      await a.sup.boot()
      repeat(a.store)
      await cycle(a.sup, clock, 1)
      expect(pendingRound(a.store)).toBeTruthy()
      expect(engine.runs.filter((s) => s.ticketId.startsWith("SWARM-"))).toHaveLength(2)
    } finally { await a.sup.stop(); a.store.close() }
    const b = makeSupervisor(c, engine, clock, judge, Store.open(c.dir))
    try {
      await b.sup.boot()
      raise(c.dir, "L3", "*", "audit", clock.now)
      await cycle(b.sup, clock, 4)
      expect(judge.runs.filter((s) => s.ticketId.startsWith("SWARM-"))).toBeEmpty()
      clear(c.dir, "L3", "*")
      await cycle(b.sup, clock, 2)
      expect(lastRound(b.store).decision).toBe("B")
      expect(engine.runs.filter((s) => s.ticketId.startsWith("SWARM-"))).toHaveLength(2)
      expect(judge.runs.filter((s) => s.ticketId.startsWith("SWARM-"))).toHaveLength(1)
      const winner = b.store.ticket(lastRound(b.store).ticket_id!)!
      expect(scopeRefusal(b.store, c.config, c.dir, winner, ["org/roles/engineering-senior.md"])).toBeUndefined()
      expect(scopeRefusal(b.store, c.config, c.dir, winner, ["org/roles/engineering-senior.md", "evals/README.md"])).toContain("change only")
      expect(scopeRefusal(b.store, c.config, c.dir, { ...winner, action: "deploy.production" }, [])).toContain("selected project")
      expect(advanceSwarm(b.store, c.config, Org.load(c.dir), clock.now, true)).toEqual([])
      expect(b.store.allTickets().filter((t) => t.department === "improvement")).toHaveLength(1)
    } finally { await b.sup.stop(); b.store.close() }
  })

  test("a stale CEO choice after a strategy commit cannot create a growth ticket", async () => {
    const c = full("stale-growth")
    strategy(c.dir, "Test onboarding")
    const clock = { now: start }
    const scripts = swarmScripts(true)
    const { sup, store } = makeSupervisor(c, new FakeEngine(scripts), clock, new FakeEngine(scripts, 0.1, "codex"))
    try {
      await sup.boot()
      store.milestoneAdd({ project: "app", title: "Trial signup", by: "operator", now: start })
      await cycle(sup, clock, 4)
      expect(pendingRound(store)?.kind).toBe("growth")
      expect(store.sessionsForTicket("SWARM-1-review")[0]?.status).toBe("success")
      strategy(c.dir, "Pause all acquisition")
      await cycle(sup, clock, 2)
      expect(lastRound(store).decision).toBe("stale")
      expect(store.allTickets()).toBeEmpty()
    } finally { await sup.stop() }
  })

  test("two failures on one ticket do not fund a wave, and one unsupported submission cannot win", async () => {
    const c = full("invalid-wave")
    const clock = { now: start }
    const scripts = swarmScripts()
    const lead = new FakeEngine({ ...scripts, junior_reader: async (ctx) => ctx.spec.ticketId.endsWith("-A")
      ? { report: { ...proposal(ctx.spec.ticketId, false), evidence: ["event/99999","event/99998"] } } : scripts.junior_reader(ctx) })
    const judge = new FakeEngine(scripts, 0.1, "codex")
    const { sup, store } = makeSupervisor(c, lead, clock, judge)
    try {
      await sup.boot()
      repeat(store, 1)
      store.db.run("INSERT INTO ticket_events(ticket_id,at,actor,from_state,to_state,note) VALUES(?,?,'verification','ready_for_verification','rejected','again')", [store.allTickets()[0]!.id, start])
      await cycle(sup, clock, 3)
      expect(pendingRound(store)).toBeNull()
      expect(lead.runs.some((r) => r.ticketId.startsWith("SWARM-"))).toBe(false)
      repeat(store, 1)
      await cycle(sup, clock, 5)
      expect(lastRound(store).decision).toBe("incomplete")
      expect(judge.runs.filter((r) => r.ticketId.startsWith("SWARM-"))).toHaveLength(0)
      expect(store.allTickets()).toHaveLength(2)
    } finally { await sup.stop() }
  })

  test("a stopped experiment cannot outlive a dropped milestone or become a priced action", async () => {
    const c = full("drop")
    strategy(c.dir, "Test first signup")
    const clock = { now: start }
    const scripts = swarmScripts(true)
    const { sup, store } = makeSupervisor(c, new FakeEngine(scripts), clock, new FakeEngine(scripts, 0.1, "codex"))
    try {
      await sup.boot()
      const m = store.milestoneAdd({ project: "app", title: "Signup trial", by: "operator", now: start })
      await cycle(sup, clock, 5)
      const t = store.ticket(lastRound(store).ticket_id!)!
      expect(scopeRefusal(store, c.config, c.dir, t, [])).toBeUndefined()
      const priced = { ...c.config, actions: c.config.actions.map((a) => a.id === t.action ? { ...a, max_cost_usd: 1 } : a) }
      expect(scopeRefusal(store, priced, c.dir, t, [])).toContain("selected project")
      const maintenance = { ...c.config, projects: c.config.projects.map((p) => ({ ...p, class: "maintenance" as const })) }
      expect(scopeRefusal(store, maintenance, c.dir, t, [])).toContain("no longer allows")
      strategy(c.dir, "Measure retention instead")
      expect(scopeRefusal(store, c.config, c.dir, t, [])).toContain("cited objective has changed")
      strategy(c.dir, "Test first signup")
      store.milestoneEdit(m.id, { status: "dropped" }, clock.now)
      expect(scopeRefusal(store, c.config, c.dir, t, [])).toContain("milestone has closed")
      await cycle(sup, clock, 1)
      expect(store.ticket(t.id)?.state).toBe("blocked")
      expect(store.sessionsForTicket(t.id)).toBeEmpty()
    } finally { await sup.stop() }
  })

  test("one slot serializes the lanes, an overrun prevents the reviewer and is fully charged", async () => {
    const c = full("budget-wave", (raw) => {
      ;(raw["runtime"] as Record<string, unknown>)["max_concurrent_sessions"] = 1
      ;(raw["budget"] as Record<string, unknown>)["session_max_usd"] = 0.60
    })
    const clock = { now: start }
    const scripts = swarmScripts()
    const lead = new FakeEngine({ ...scripts, junior_reader: async (ctx) => ({ ...await scripts.junior_reader(ctx), costUsd: 0.30 }) }, 0.30)
    const { sup, store } = makeSupervisor(c, lead, clock, new FakeEngine(scripts, 0.1, "codex"))
    try {
      await sup.boot()
      repeat(store)
      for (let step = 0; step < 7; step++) {
        clock.now += 60_000
        await sup.tick()
        expect(sup.running.size).toBeLessThanOrEqual(1)
        await sup.drain()
      }
      expect(lastRound(store).decision).toBe("budget")
      expect(store.spent("improvement", start)).toBeCloseTo(0.60)
      expect(store.allTickets()).toHaveLength(2)
    } finally { await sup.stop() }
  })
})

describe("evidence-led planning (D115)", () => {
  test("a completed plan suppresses idle reruns, a quiet project or a committed strategy change wakes it", async () => {
    const c = full("pulse")
    strategy(c.dir, "Improve activation")
    const clock = { now: start }
    const lead = new FakeEngine({ ceo: async () => planned })
    const { sup, store } = makeSupervisor(c, lead, clock, new FakeEngine({}, 0.01, "codex"))
    const runs = () => lead.runs.filter((s) => s.ticketId === "CEO-CYCLE")
    try {
      await sup.boot()
      await cycle(sup, clock, 1)
      expect(runs()[0]?.instructions).toContain("Improve activation")
      writeFileSync(join(c.dir, "governance/strategy.md"), "uncommitted goal")
      await cycle(sup, clock, 8, 3_600_000)
      expect(runs()).toHaveLength(1)
      strategy(c.dir, "Improve retention")
      await cycle(sup, clock, 2)
      expect(runs()).toHaveLength(2)
      expect(runs().at(-1)!.instructions).toContain("Improve retention")
      expect(runs().at(-1)!.instructions).not.toContain("Improve activation")
      store.milestoneAdd({ project: "app", title: "Trial signup", by: "operator", now: clock.now })
      await cycle(sup, clock, 2)
      expect(runs()).toHaveLength(3)
      expect(runs().at(-1)?.prompt).toContain("Trial signup")
    } finally { await sup.stop() }
  })
  test("product measurements retain comparable baselines and distinguish work from its subsequent result", () => {
    const c = full("metrics")
    const store = new Store(":memory:")
    try {
      const metric = (n: number, value: number, unit="percent") => ingestObservation(store, c.config, {
        id: String(n), project: "app", source: "product", fingerprint: "activation", department: "engineering",
        observed_at: start+n, evidence: ["measured locally"], summary: "Trial", done_criteria: ["verified"],
        metric: { name: "signup", target: 40, unit, value },
      }, start+n)
      const t = metric(1, 10)
      metric(2, 1000, "count")
      finish(store, t.ticket_id, start + 5)
      metric(8, 30)
      expect(measures(store, "app")[0]).toMatchObject({ previous: 10, after: t.ticket_id, metric: { value: 30 } })
      expect(measures(store, "app")[1]?.previous).toBeNull()
    } finally { store.close() }
  })
  test("an unscoreable ticket has a single decision and still needs independent verification", async () => {
    const c = company("single-decision")
    const clock = { now: start }
    const { sup, store } = makeSupervisor(c, new FakeEngine({ ceo: async () => planned }), clock)
    try {
      await sup.boot()
      const t = store.createTicket({ project: "app", department: "engineering", title: "x", goal: "x", why: "x", done_criteria: ["d"], opened_by: "ceo", state: "triaged", now: start })
      store.transition(t.id, "blocked", "verification", "cannot-score: missing rubric", start)
      const id = store.inboxAdd("cannot_score", t.id, { transition: store.lastTransition(t.id)!.id, title: "Missing evidence" }, start)
      store.setTicketMilestone(t.id, null, start + 1)
      clock.now += 20 * 3_600_000
      await cycle(sup, clock, 2)
      expect(store.inboxOpen().filter((i) => i.ticket_id === t.id)).toHaveLength(1)
      await decideInbox({ store, root: c.dir, config: () => c.config, saveConfig: () => {} }, id, "approved", "evidence is ready", clock.now)
      expect(store.ticket(t.id)?.state).toBe("triaged")
      expect(store.verdictFor(t.id)).toBeUndefined()
    } finally { await sup.stop() }
  })
})


describe("measured follow-up (D117)", () => {
  const sample = (id: string, at: number, value: number) => ({
    id, project: "app", source: "usage", fingerprint: "activation-7d", observed_at: at,
    summary: "Trial activations", evidence: ["local measurement"],
    metric: { name: "activation", unit: "percent", target: 40, value },
  })

  test("a missed growth check survives restart and a halt, records once, then accepts late evidence without another ticket", async () => {
    const c = full("follow-up")
    strategy(c.dir, "Improve trial activation")
    const clock = { now: start }
    const scripts = swarmScripts(true)
    const lead = new FakeEngine({ ...scripts, senior: submit("text"), junior_reader: async ({ spec }) => ({
      report: { ...proposal(spec.ticketId, true), evidence: ["objective/1", "milestone/1", "metric/1"],
        follow_up_hours: spec.ticketId.endsWith("B") ? 1 : 336 },
    }) })
    const judge = new FakeEngine(scripts, 0.1, "codex")
    const open = () => makeSupervisor(c, lead, clock, judge, Store.open(c.dir))
    const first = open()
    let id: string, due: number
    try {
      const { sup, store } = first
      await sup.boot()
      const initial = ingestObservation(store, c.config, { ...sample("before", start - 1, 12), department: "engineering", done_criteria: ["sample"] }, start)
      finish(store, initial.ticket_id, start)
      store.milestoneAdd({ project: "app", title: "Reach first success", by: "operator", now: start })
      await cycle(sup, clock, 10)
      id = lastRound(store).ticket_id!
      due = store.completedAt(id)! + 3_600_000
      expect(swarmReport(store, clock.now)[0]?.follow_up).toEqual({ after_hours: 1, due_at: due, checked_at: null, result: null })
      expect(lead.runs.find((s) => s.ticketId === "SWARM-1-A")?.prompt).toContain("follow_up_hours")
      store.setTicketMilestone(id, 1, ++clock.now)
      ingestObservation(store, c.config, { ...sample("wrong", ++clock.now, 90), source: "another", outcome_of: id }, clock.now)
      await cycle(sup, clock, 4)
      clock.now = due - 1_000
      await sup.tick()
      await sup.drain()
      expect(swarmReport(store, clock.now)[0]?.follow_up).toMatchObject({ due_at: due, checked_at: null })
      expect(swarmLines(store, clock.now)[0]).toContain(new Date(due).toISOString())
      // The recent-history view alone cannot serve as the scheduler.
      for (let n = 0; n < 13; n++) store.db.run(`INSERT INTO swarm_rounds(kind,scope,fingerprint,started_at,focus,budget,closed_at,decision)
        SELECT kind,scope,?,started_at,focus,budget,closed_at,'neither' FROM swarm_rounds WHERE id=1`, [`later-${n}`])
    } finally { await first.sup.stop(); first.store.close() }
    clock.now = due + 240_000
    const { store, sup, sent } = open()
    const row = () => swarmReport(store, clock.now, 1)[0]!
    const count = () => [lead.runs.length, judge.runs.length, store.allTickets().length, store.actionsSince(0).length,
      store.inboxOpen().length, store.spentAll(0)]
    try {
      raise(c.dir, "L5", "*", "operator halt", clock.now)
      await sup.boot()
      const before = count()
      await sup.tick()
      expect(row().follow_up?.checked_at).toBeNull()
      clear(c.dir, "L5", "*")
      await cycle(sup, clock, 1)
      const receipt = { after_hours: 1, due_at: due, checked_at: clock.now, result: "missing" } as const
      expect(row()).toMatchObject({ follow_up: receipt, outcome: { status: "missing", before: 12, after: null } })
      expect(swarmReport(store, clock.now).find((r) => r.id === 1)?.follow_up).toEqual(receipt)
      const view = snapshot({ root: c.dir, config: () => c.config, store, now: () => clock.now, saveConfig: () => {} })
      expect(Schema.decodeUnknownSync(Snapshot)(view).swarms.find((r) => r.id === 1)?.follow_up).toEqual(receipt)
      expect(JSON.parse(cli(c.dir, "swarm", "1", "--json").stdout).follow_up).toEqual(receipt)
      expect(cli(c.dir, "swarm", "1").stdout).toContain(new Date(due).toISOString())
      await cycle(sup, clock, 4)
      expect(count()).toEqual(before)
      expect(row().follow_up).toEqual(receipt)
      expect(sent.filter((m) => m.includes(id))).toBeEmpty()
      const late = { ...sample("late", ++clock.now, 18), outcome_of: id }
      expect(ingestObservation(store, c.config, late, clock.now).duplicate).toBe(false)
      expect(ingestObservation(store, c.config, late, clock.now).duplicate).toBe(true)
      const plans = () => lead.runs.filter((s) => s.ticketId === "CEO-CYCLE").length
      const old = plans()
      await cycle(sup, clock, 5)
      expect(plans()).toBe(old + 1)
      expect(row()).toMatchObject({ follow_up: receipt, outcome: { status: "observed", before: 12, after: 18 } })
      expect(store.allTickets()).toHaveLength(2)
    } finally { await sup.stop(); store.close() }
  })

  test("a measured experiment binds the cited baseline, reports comparable outcomes and never opens a follow-up ticket", async () => {
    const c = full("observed")
    strategy(c.dir, "Improve trial activation")
    const clock = { now: start }
    const scripts = swarmScripts(true)
    const lead = new FakeEngine({ ...scripts, senior: submit("text"), junior_reader: async ({ spec }) => ({
      report: { ...proposal(spec.ticketId, true), evidence: ["objective/1", "milestone/1", "metric/1"] },
    }) })
    const { sup, store } = makeSupervisor(c, lead, clock, new FakeEngine(scripts, 0.1, "codex"), Store.open(c.dir))
    const observe = (s: unknown) => ingestObservation(store, c.config, s, clock.now)
    const latest = () => swarmReport(store, clock.now)[0]!
    try {
      await sup.boot()
      const baseline = observe({ ...sample("before", start - 1000, 12), department: "engineering", done_criteria: ["measure"] })
      finish(store, baseline.ticket_id, start)
      store.milestoneAdd({ project: "app", title: "Reach first success", by: "operator", now: clock.now })
      await cycle(sup, clock, 10)
      const id = latest().ticket_id!
      expect(latest()).toMatchObject({ decision: "B", ticket_state: "done", outcome: { status: "awaiting", before: 12, after: null } })
      const reviews = () => lead.runs.filter((s) => s.ticketId === "CEO-CYCLE")
      const reviewed = reviews().length
      await cycle(sup, clock, 4, 3_600_000)
      expect(reviews()).toHaveLength(reviewed)
      expect(latest().outcome).toMatchObject({ status: "awaiting", after: null })
      expect(store.allTickets()).toHaveLength(2)
      expect(lead.runs.find((s) => s.ticketId === "CEO-CYCLE")?.prompt).toContain("reserved for project/app/1")
      const report = (key: string, pct: number) => ({ ...sample(key, ++clock.now, pct), outcome_of: id })
      const bad = report("bad", 200)
      expect(() => observe({ ...bad, observed_at: store.ticket(id)!.updated_at })).toThrow("earlier completed")
      expect(() => observe({ ...bad, outcome_of: "missing" })).toThrow("earlier completed")
      expect(() => observe({ ...bad, department: "engineering", done_criteria: ["smuggle"] })).toThrow()
      observe({ ...bad, metric: { ...bad.metric, unit: "users" } })
      observe({ ...report("dashboard", 90), source: "different" })
      observe({ ...report("other", 90), fingerprint: "other" })
      observe({ ...report("goal-changed", 90), metric: { ...bad.metric, target: 12 } })
      expect(latest().outcome).toMatchObject({ status: "awaiting", after: null })
      const after = report("observed", 18)
      store.setTicketMilestone(id, 1, ++clock.now)
      expect(observe(after)).toEqual({ duplicate: false, ticket_id: id })
      expect(observe(after)).toEqual({ duplicate: true, ticket_id: id })
      expect(store.allTickets()).toHaveLength(2)
      expect(latest().outcome).toMatchObject({ status: "observed", before: 12, after: 18, goal: 40, source: "usage", observed_at: after.observed_at })
      expect(measures(store, "app")[0]).toMatchObject({ previous: 12, after: id })
      const view = snapshot({ root: c.dir, config: () => c.config, store, now: () => clock.now, saveConfig: () => {} })
      expect(Schema.decodeUnknownSync(Snapshot)(view).swarms[0]?.outcome.after).toBe(18)
      const out = cli(c.dir, "swarm", "1", "--json")
      expect(out.status).toBe(0)
      expect(JSON.parse(out.stdout).outcome.after).toBe(18)
      expect(JSON.parse(cli(c.dir, "documents", id, "--json").stdout).body).toContain(id)
      expect(cli(c.dir, "swarm", "-1").status).not.toBe(0)
      await cycle(sup, clock, 3)
      expect(reviews().at(-1)?.prompt).toContain("12 → 18")
      expect(observe(after)).toEqual({ duplicate: true, ticket_id: id })
      await cycle(sup, clock, 4)
      expect(reviews()).toHaveLength(reviewed + 1)
      expect(store.allTickets()).toHaveLength(2)
      const due = store.completedAt(id)! + DAY_MS
      checkFollowUps(store, due)
      expect(swarmReport(store, due)[0]?.follow_up).toMatchObject({ checked_at: due, result: "observed" })
    } finally { await sup.stop(); store.close() }
  })

  test("a first measurement without a baseline is not an improvement, withdrawal voids the experiment", async () => {
    const c = full("no-baseline")
    strategy(c.dir, "Test trial signup")
    const clock = { now: start }
    const scripts = swarmScripts(true)
    const { sup, store } = makeSupervisor(c, new FakeEngine({ ...scripts, senior: submit("text") }), clock, new FakeEngine(scripts, 0.1, "codex"))
    const result = () => swarmReport(store, clock.now)[0]!.outcome
    try {
      await sup.boot()
      store.milestoneAdd({ project: "app", title: "First signup", by: "operator", now: start })
      await cycle(sup, clock, 10)
      const t = lastRound(store).ticket_id!
      const evidence = { ...sample("first", ++clock.now, 27), outcome_of: t }
      ingestObservation(store, c.config, evidence, clock.now)
      expect(result()).toMatchObject({ status: "baseline", before: 27, after: null })
      ingestObservation(store, c.config, { ...sample("later", ++clock.now, 32), outcome_of: t }, clock.now)
      expect(result()).toMatchObject({ status: "baseline", before: 27, after: null, observed_at: evidence.observed_at })
      expect(measures(store, "app")[0]).toMatchObject({ previous: 27, metric: { value: 32 } })
      const row = store.db.query<{ id: number }, [string]>("SELECT id FROM action_log WHERE ticket_id=?").get(t)!
      await rollback({ root: c.dir, store }, row.id, "withdrawn", ++clock.now)
      expect(result().status).toBe("stopped")
      checkFollowUps(store, clock.now + 2 * DAY_MS)
      expect(swarmReport(store, clock.now)[0]?.follow_up).toMatchObject({ due_at: null, checked_at: null, result: null })
      expect(() => ingestObservation(store, c.config, { ...evidence, id: "again" }, clock.now)).toThrow("earlier completed")
    } finally { await sup.stop() }
  })
})


describe("decision boundaries (D115–117)", () => {
  test("only concrete numbered objectives feed spare capacity, and a quiet project still gets a turn", () => {
    const c = full("constraints")
    const store = new Store(":memory:")
    try {
      const org = Org.load(c.dir)
      const text = "## Portfolio\n| 1 | A | target |\n## Objectives this period\n| 1 | example (example) | 10 |\n| 2 | unfinished | TBD |\n| 3 | | |\n## Non-goals\n| 1 | B | 5 |"
      expect(objectives(text)).toEqual({ ready: [], unmeasured: [] })
      expect(objectives("## 이번 기간 목표\n|1|가입|100건|").ready).toHaveLength(1)
      strategy(c.dir, "Trial activation")
      const active = committedStrategy(c.dir)
      const project = c.config.projects[0]!
      const config = { ...c.config, projects: [{ ...project, share: 0.6 }, { ...project, id: "quiet", share: 0.4 }] }
      store.milestoneAdd({ project: "app", title: "A", by: "operator", now: start })
      store.milestoneAdd({ project: "quiet", title: "B", by: "operator", now: start })
      store.createTicket({ project: "app", department: "engineering", state: "triaged", title: "A", goal: "A", why: "A", opened_by: "ceo", done_criteria: ["ship"], now: start })
      expect(growthFrontier(store, config, org, text, start)).toBeEmpty()
      expect(growthFrontier(store, config, org, active, start).map((f) => f.project)).toEqual(["quiet"])
      for (const patch of [{ paused: true }, { share: 0 }, { class: "maintenance" as const }]) {
        const held = { ...config, projects: config.projects.map((p) => ({ ...p, ...patch })) }
        expect(growthFrontier(store, held, org, active, start)).toBeEmpty()
      }
      const same = { ...config, roles: { ...config.roles, ceo: c.config.roles.junior_reader! } }
      expect(independentReview(same, "growth")).toBe(false)
      expect(nextFocus(store, same, org, "growth", start)).toBeUndefined()
      expect(advanceSwarm(store, same, org, start, true)).toBeEmpty()
      expect(pendingRound(store)).toBeNull()
      const restricted = { ...config, actions: config.actions.map((a) => ({ ...a, envelope: "paid" })) }
      expect(growthFrontier(store, restricted, org, active, start)).toBeEmpty()
      expect(advanceSwarm(store, config, org, start, true, () => 0.14)).toEqual([])
      expect(pendingRound(store)).toBeNull()
      expect(nextFocus(store, config, org, "growth", start, () => 0.15)).toMatchObject({ project: "quiet", budget: 0.15 })
      const unscored = { ...config, actions: config.actions.map((a) => ({ ...a, evaluator: "missing" })) }
      expect(nextFocus(store, unscored, org, "growth", start)).toBeUndefined()
      repeat(store)
      expect(nextFocus(store, unscored, org, "improvement", start)).toBeUndefined()
    } finally { store.close() }
  })

  test("an unmeasured objective can commission one internal study and never an application change", async () => {
    const c = full("baseline-study")
    const file = join(c.dir, "governance/strategy.md")
    const row = "## Objectives\n| 1 | Improve activation | (measurable target: fill in) | first objective |"
    expect(objectives(row)).toEqual({ ready: [], unmeasured: ["Improve activation"] })
    expect(objectives("## 이번 기간 목표\n|1|첫 방문 활성화| |").unmeasured).toHaveLength(1)
    writeFileSync(file, row)
    git(c.dir, "commit", "-qam", "First direction")
    const clock = { now: start }
    const scripts = swarmScripts(true)
    const lead = new FakeEngine({ ...scripts, senior: submit("text") })
    const { sup, store } = makeSupervisor(c, lead, clock, new FakeEngine(scripts, 0.1, "codex"))
    try {
      await sup.boot()
      store.milestoneAdd({ project: "app", title: "First use", by: "operator", now: start })
      const org = Org.load(c.dir)
      const focus = () => nextFocus(store, c.config, org, "growth", clock.now)
      expect(focus()).toMatchObject({ baselineOnly: true })
      expect(focus()!.targets.sort()).toEqual(["ops.observe", "research.report"])
      const appOnly = { ...c.config, actions: c.config.actions.filter((a) => a.id === "code.merge.app") }
      expect(nextFocus(store, appOnly, org, "growth", clock.now)).toBeUndefined()
      const head = git(c.app, "rev-parse", "main")
      await cycle(sup, clock, 9)
      const r = swarmReport(store, clock.now)[0]!
      expect(r).toMatchObject({ baselineOnly: true, target: "research.report", ticket_state: "done" })
      expect(lead.runs.find((s) => s.ticketId === "SWARM-1-A")?.prompt).toContain("no measurable target")
      expect(store.ticket(r.ticket_id!)!.done_criteria.join(" ")).toContain("unknowns")
      expect(deliveredDocument(store, r.ticket_id!)).toBeTruthy()
      expect(git(c.app, "rev-parse", "main")).toBe(head)
      expect(store.inboxOpen()).toBeEmpty()
      clock.now += DAY_MS
      ingestObservation(store, c.config, {
        id: "sample", project: "app", source: "usage", fingerprint: "first-use", observed_at: clock.now, outcome_of: r.ticket_id,
        summary: "Baseline", evidence: ["count"], metric: { name: "activation", unit: "%", value: 12, target: 30 },
      }, clock.now)
      expect(swarmReport(store, clock.now)[0]?.outcome.status).toBe("baseline")
      checkFollowUps(store, clock.now)
      expect(swarmReport(store, clock.now)[0]?.follow_up).toMatchObject({ checked_at: clock.now, result: "baseline" })
      expect(focus()).toBeUndefined()
      strategy(c.dir, "Improve activation")
      expect(focus()).toMatchObject({ baselineOnly: false })
      expect(focus()!.targets).toContain("code.merge.app")
    } finally { await sup.stop() }
  })

  test("a new measurement on the first project does not starve an unserved project", () => {
    const c = full("rotate")
    const store = new Store(":memory:")
    try {
      strategy(c.dir, "Improve activation")
      const org = Org.load(c.dir)
      const app = c.config.projects[0]!
      const config = { ...c.config, projects: [{ ...app, share: 0.6 }, { ...app, id: "quiet", share: 0.4 }] }
      for (const p of config.projects) store.milestoneAdd({ project: p.id, title: "First use", by: "operator", now: start })
      const t = store.createTicket({ department: "engineering", project: "app", title: "setup", goal: "test", why: "test",
        done_criteria: ["verified"], opened_by: "ceo", state: "new", now: start })
      finish(store, t.id, start)
      expect(advanceSwarm(store, config, org, start + 1, true)[0]?.project).toBe("app")
      const later = start + DAY_MS + 2
      advanceSwarm(store, config, org, later, true)
      expect(lastRound(store).decision).toBe("expired")
      ingestObservation(store, config, {
        id: "sample", project: "app", source: "product", fingerprint: "first", observed_at: later, outcome_of: t.id,
        summary: "New baseline", evidence: ["local count"], metric: { name: "activation", value: 42, target: 60, unit: "%" },
      }, later)
      expect(nextFocus(store, config, org, "growth", later)?.project).toBe("quiet")
    } finally { store.close() }
  })

  test("operator memory never reaches the two readers and a change of decision invalidates their results", async () => {
    const c = full("private")
    const clock = { now: start }
    const scripts = swarmScripts()
    const lead = new FakeEngine(scripts)
    const judge = new FakeEngine(scripts, 0.02, "codex")
    const { sup, store } = makeSupervisor(c, lead, clock, judge)
    try {
      await sup.boot()
      repeat(store)
      const decision = { id: "private", project: null, scope: "internal", decision: "reviewers only", rationale: "owner only", evidence: ["private"], expires_at: start + DAY_MS }
      recordDecision(store, c.config, decision, clock.now)
      await cycle(sup, clock, 2)
      const readers = lead.runs.filter((s) => s.ticketId.startsWith("SWARM-"))
      expect(readers).toHaveLength(2)
      for (const scout of readers) {
        expect(scout.prompt).not.toContain(decision.decision)
        expect(scout.instructions).toContain("CONSTITUTION.md")
        expect(scout.role.capabilities).toEqual(["read"])
      }
      expect(judge.runs.find((s) => s.ticketId === "SWARM-1-review")?.prompt).toContain(decision.decision)
      recordDecision(store, c.config, { ...decision, id: "updated", decision: "different approach" }, clock.now)
      await cycle(sup, clock, 2)
      expect(lastRound(store).decision).toBe("stale")
      expect(store.allTickets()).toHaveLength(2)
    } finally { await sup.stop() }
  })

  test("a repeated idea and expired evidence do not buy another independent review", async () => {
    const c = full("no-repeat")
    const scripts = swarmScripts()
    const clock = { now: start }
    const lead = new FakeEngine(scripts)
    const judge = new FakeEngine({ ...scripts, verification: async () => ({ report: { ...review.report, choose: "neither" } }) }, 0.1, "codex")
    const { sup, store } = makeSupervisor(c, lead, clock, judge)
    try {
      await sup.boot()
      repeat(store, 3)
      store.db.run("UPDATE ticket_events SET at=? WHERE ticket_id=?", [start - 13 * DAY_MS, store.allTickets()[0]!.id])
      await cycle(sup, clock, 4)
      expect(lastRound(store).decision).toBe("neither")
      const org = Org.load(c.dir)
      const later = start + 2 * DAY_MS
      expect(improvementFrontier(store, c.config, org, later)[0]?.baseline).toBe(2)
      expect(nextFocus(store, c.config, org, "improvement", later)).toBeUndefined()
      repeat(store, 1)
      expect(nextFocus(store, c.config, org, "improvement", clock.now)).toBeUndefined()
      clock.now = later
      await cycle(sup, clock, 4)
      expect(lastRound(store).decision).toBe("repeated")
      expect(lead.runs.find((r) => r.ticketId === "SWARM-2-A")?.prompt).toContain("Trace a counterexample")
      expect(judge.runs.filter((s) => s.ticketId.startsWith("SWARM-"))).toHaveLength(1)
      expect(store.allTickets().some((t) => t.department === "improvement")).toBe(false)
    } finally { await sup.stop() }
  })

  test("a stale cannot-score item never retries or declines a later block", async () => {
    const c = company("blocked-again")
    const store = new Store(":memory:")
    try {
      const t = store.createTicket({ project: "app", department: "engineering", title: "x", goal: "x", why: "x", done_criteria: ["d"], opened_by: "ceo", state: "triaged", now: start })
      store.transition(t.id, "blocked", "verification", "cannot-score: first", start)
      const id = store.inboxAdd("cannot_score", t.id, { transition: store.lastTransition(t.id)!.id }, start)
      store.transition(t.id, "triaged", "operator", "retry", start)
      store.transition(t.id, "blocked", "verification", "cannot-score: later", start)
      await expect(decideInbox({ store, root: c.dir, config: () => c.config, saveConfig: () => {} }, id, "approved", "old", start + 3)).rejects.toThrow("earlier verification")
      expect(store.ticket(t.id)?.state).toBe("blocked")
    } finally { store.close() }
  })
})


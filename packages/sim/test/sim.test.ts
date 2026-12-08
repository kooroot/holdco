/**
 * The simulator's own parts, without any engine client: the seeded plan, the fault windows, the stand-in provider's
 * two wire formats, the scripted model and the invariants. The runs with the real clients are in pinned.test.ts.
 */
import { afterAll, describe, expect, test } from "bun:test"
import { Store } from "@holdco/kernel/store"
import { brain, couldNotStart, roleOf, wantedFile } from "../src/brain.ts"
import { always, atRest, breakerHeld, stuck, type World } from "../src/invariants.ts"
import { engineOf, Faults, planOf } from "../src/plan.ts"
import { claudeReply, codexScript, type Move, readClaude, readCodex, startProvider, type Step, type Turn } from "../src/provider.ts"
import { rng } from "../src/rng.ts"

const turn = (prompt: string, steps: ReadonlyArray<Step> = [], engine: "claude" | "codex" = "claude"): Turn => ({ engine, model: "m", prompt, steps })
const ok = (text: string, kind: "sh" | "tool" = "sh", name = "Bash"): Step => ({ kind, name, text, failed: false })

describe("a seed is a plan", () => {
  test("the same seed gives the same numbers and the same plan", () => {
    const a = rng(7), b = rng(7)
    expect([a.next(), a.int(1, 9), a.chance(0.5)]).toEqual([b.next(), b.int(1, 9), b.chance(0.5)])
    expect(planOf(41)).toEqual(planOf(41))
    expect(planOf(41)).not.toEqual(planOf(42))
  })
  test("a plan's faults name an engine its layout runs, and a layout can be asked for", () => {
    for (let seed = 1; seed <= 60; seed++) {
      const p = planOf(seed)
      for (const f of p.faults) expect(f.engine).toBe(engineOf(p.layout, f.at.role))
      expect(p.tickets.length).toBeGreaterThan(0)
      expect(planOf(seed, { layout: "codex" }).layout).toBe("codex")
    }
  })
})

describe("fault windows", () => {
  test("a blip fails that many requests from the moment its role gets there, and no others", () => {
    const f = new Faults([{ engine: "claude", kind: "outage", at: { role: "senior", step: 2 }, span: { requests: 2 } }])
    expect(f.decide("claude", "ceo", 5)).toBeUndefined()
    expect(f.decide("claude", "senior", 1)).toBeUndefined()
    expect(f.decide("codex", "senior", 2)).toBeUndefined()
    expect(f.decide("claude", "senior", 2)).toBe("outage")
    expect(f.decide("claude", "verification", 0)).toBe("outage") // the provider is down for everyone on it
    expect(f.decide("claude", "senior", 2)).toBeUndefined()
    expect(f.active).toBe(false)
  })
  test("an outage lasts until its ticks have passed", () => {
    const f = new Faults([{ engine: "codex", kind: "auth", at: { role: "verification", step: 0 }, span: { ticks: 2 } }])
    f.passed(3)
    expect(f.decide("codex", "verification", 0)).toBe("auth")
    expect(f.passed(4)).toEqual([])
    expect(f.decide("codex", "ceo", 0)).toBe("auth")
    expect(f.passed(5).map((w) => w.kind)).toEqual(["auth"])
    expect(f.decide("codex", "ceo", 0)).toBeUndefined()
  })
  test("an outage outranks a blip on the same engine and does not use the blip up", () => {
    const f = new Faults([
      { engine: "claude", kind: "rate_limit", at: { role: "ceo", step: 0 }, span: { requests: 1 } },
      { engine: "claude", kind: "outage", at: { role: "ceo", step: 0 }, span: { ticks: 1 } },
    ])
    expect(f.decide("claude", "ceo", 0)).toBe("outage")
    f.passed(1)
    expect(f.decide("claude", "ceo", 0)).toBe("rate_limit")
    expect(f.decide("claude", "ceo", 0)).toBeUndefined()
  })
})

describe("the scripted model", () => {
  const senior = "# Company Instructions\n…\n# Ticket ENG-7: Add work/item-1.txt\nDone criteria:\n- work/item-1.txt exists\nRegistry action the result needs: code.merge.app\nAttempt 1 of 3. Your worktree is /w/app/.claude/worktrees/t-ENG-7 on branch t/ENG-7; commit there."
  const judge = "# Verify ticket ENG-7: Add work/item-1.txt\nDepartment: engineering. Action: code.merge.app. Rubric: engineering.md#app. Mechanical gates required by this action: ci-green, verification-approved.\nDone criteria:\n- work/item-1.txt exists"

  test("the session is recognised from the first line of the kernel's prompt", () => {
    expect(roleOf(senior)).toEqual({ kind: "senior", ticket: "ENG-7" })
    expect(roleOf(judge)).toEqual({ kind: "verification", ticket: "ENG-7" })
    expect(roleOf("# Brief ENG-7-b1 for ticket ENG-7\n```json")).toEqual({ kind: "junior", ticket: "ENG-7" })
    expect(roleOf("# CEO cycle at 2026-12-08T12:00:00.000Z").kind).toBe("ceo")
    expect(roleOf("Generate a title for this conversation").kind).toBe("other")
    expect(wantedFile(senior, "ENG-7")).toBe("work/item-1.txt")
  })
  test("a senior inspects, commits the one file, reports through the company tool, then returns its report", () => {
    const moves: Array<Move> = []
    const steps: Array<Step> = []
    for (let i = 0; i < 4; i++) { moves.push(brain(turn(senior, steps))); steps.push(ok("fine")) }
    expect(moves.map((m) => m.kind)).toEqual(["sh", "sh", "tool", "final"])
    expect((moves[1] as { command: string }).command).toContain("git add -- work/item-1.txt")
    expect(moves[2]).toMatchObject({ name: "ticket_update", args: { state: "ready_for_verification", branch: "t/ENG-7", action: "code.merge.app" } })
    expect(moves[3]).toMatchObject({ report: { ticket: "ENG-7", status: "ready", changed_paths: ["work/item-1.txt"] } })
  })
  test("a judge reads the file and approves with every gate the action names", () => {
    const v = brain(turn(judge, [ok("made for ENG-7")]))
    expect(v).toMatchObject({ kind: "tool", name: "verdict_submit" })
    const verdict = (v as unknown as { args: { verdict: { gates: Array<{ gate: string; passed: boolean }>; rubric: string } } }).args.verdict
    expect(verdict.gates.map((g) => g.gate)).toEqual(["ci-green", "verification-approved"])
    expect(verdict.rubric).toBe("engineering.md#app")
  })
  test("the CEO triages what is new and proposes what waits for a proposal", () => {
    const ceo = "# CEO cycle at 2026-12-08T12:00:00.000Z"
    expect(brain(turn(ceo))).toMatchObject({ name: "ticket_list", args: { states: ["new"] } })
    const fresh = ok(JSON.stringify([{ id: "ENG-1" }]), "tool", "ticket_list")
    expect(brain(turn(ceo, [fresh]))).toMatchObject({ name: "ticket_triage", args: { triage: { ticket: "ENG-1", decision: "triage" } } })
    const triaged = ok("{}", "tool", "ticket_triage")
    expect(brain(turn(ceo, [fresh, triaged]))).toMatchObject({ name: "ticket_list", args: { states: ["awaiting_approval"] } })
    const waiting = ok(JSON.stringify([{ id: "ENG-2", goal: "g", why: "w", approval_stage: "needs_proposal" }, { id: "ENG-3", goal: "g", why: "w", approval_stage: "inbox" }]), "tool", "ticket_list")
    expect(brain(turn(ceo, [fresh, triaged, waiting]))).toMatchObject({ name: "proposal_submit", args: { proposal: { ticket: "ENG-2" } } })
    expect(brain(turn(ceo, [fresh, triaged, waiting, ok("{}", "tool", "proposal_submit")]))).toMatchObject({ kind: "final", report: { narrative: "steady" } })
  })
  test("a step that failed ends the session without a report; a command the sandbox could not start is run again", () => {
    const failed: Step = { kind: "sh", name: "Bash", text: "fatal: not a git repository", failed: true }
    expect(brain(turn(senior, [failed]))).toMatchObject({ kind: "final", text: expect.stringContaining("scripted step failed") })
    const flake: Step = { kind: "sh", name: "Bash", text: "Exit code 1\nbwrap: Can't find source path /tmp/claude-0/claude-settings-0a.json: No such file or directory", failed: true }
    expect(couldNotStart(flake)).toBe(true)
    expect(couldNotStart(failed)).toBe(false)
    expect(brain(turn(senior, [flake]))).toEqual(brain(turn(senior, [])))
    expect(brain(turn(senior, [flake, flake, flake, flake]))).toMatchObject({ kind: "final", text: expect.stringContaining("scripted step failed") })
  })
})

describe("the stand-in speaks both clients' formats", () => {
  const claudeBody = (tools: Array<string>, messages: Array<unknown>) => ({ model: "claude-opus-5-5", stream: true, tools: tools.map((name) => ({ name })), messages })
  test("Claude: a deferred company tool is loaded first, then called; the report goes through StructuredOutput once", () => {
    const first = readClaude(claudeBody(["Bash", "ToolSearch", "StructuredOutput"], [{ role: "user", content: [{ type: "text", text: "# Ticket ENG-1: x" }] }]))
    expect(first.turn.prompt).toContain("# Ticket ENG-1")
    const call: Move = { kind: "tool", name: "ticket_update", args: { state: "ready_for_verification" } }
    expect(claudeReply(first, call)).toEqual({ tool: "ToolSearch", input: { query: "select:mcp__company__ticket_update" } })
    const loaded = readClaude(claudeBody(["Bash", "ToolSearch", "StructuredOutput", "mcp__company__ticket_update"], [
      { role: "user", content: "# Ticket ENG-1: x" },
      { role: "assistant", content: [{ type: "tool_use", id: "a", name: "Bash", input: { command: "ls" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: [{ type: "text", text: "README.md" }] }] },
      { role: "assistant", content: [{ type: "tool_use", id: "b", name: "ToolSearch", input: { query: "select:mcp__company__ticket_update" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "b", content: "<functions>…</functions>" }] },
    ]))
    expect(loaded.turn.steps).toEqual([{ kind: "sh", name: "Bash", text: "README.md", failed: false }]) // the search is not a step of the script
    expect(claudeReply(loaded, call)).toEqual({ tool: "mcp__company__ticket_update", input: { state: "ready_for_verification" } })
    expect(claudeReply(loaded, { kind: "final", report: { a: 1 } })).toEqual({ tool: "StructuredOutput", input: { a: 1 } })
    const reported = readClaude(claudeBody(["StructuredOutput"], [{ role: "assistant", content: [{ type: "tool_use", id: "c", name: "StructuredOutput", input: { a: 1 } }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "c", content: "ok" }] }]))
    expect(claudeReply(reported, { kind: "final", report: { a: 1 } })).toEqual({ text: '{"a":1}' })
    expect(claudeReply(first, { kind: "sh", command: "ls" })).toMatchObject({ tool: "Bash", input: { command: "ls" } })
  })
  test("Codex: a step is JavaScript for its exec tool, and its marked result comes back as the step", () => {
    const sh = codexScript({ kind: "sh", command: "git status" })
    expect(sh).toContain('tools.exec_command({ cmd: "git status" })')
    expect(codexScript({ kind: "tool", name: "ticket_get", args: { id: "ENG-1" } })).toContain('tools.mcp__company__ticket_get({"id":"ENG-1"})')
    const t = readCodex({ model: "gpt-6.2-sol", input: [
      { type: "message", role: "developer", content: [{ type: "input_text", text: "You are Codex" }] },
      { type: "message", role: "user", content: [{ type: "input_text", text: "COMPANY RULES\n\n---\n\n# Verify ticket ENG-1: x" }] },
      { type: "custom_tool_call", call_id: "c1", name: "exec", input: sh },
      { type: "custom_tool_call_output", call_id: "c1", output: 'Script completed\nOutput:\n@@sim@@{"ok":true,"text":"M README.md"}@@sim@@' },
      { type: "custom_tool_call", call_id: "c2", name: "exec", input: codexScript({ kind: "tool", name: "verdict_submit", args: {} }) },
      { type: "custom_tool_call_output", call_id: "c2", output: [{ type: "input_text", text: '@@sim@@{"ok":false,"text":"no such ticket"}@@sim@@' }] },
    ] })
    expect(roleOf(t.prompt)).toEqual({ kind: "verification", ticket: "ENG-1" })
    expect(t.steps).toEqual([{ kind: "sh", name: "exec_command", text: "M README.md", failed: false }, { kind: "tool", name: "verdict_submit", text: "no such ticket", failed: true }])
  })

  const served: Array<string> = []
  let failing: "outage" | "cut" | "auth" | undefined
  const provider = startProvider({ brain: () => ({ kind: "sh", command: "ls" }), fault: () => failing, onServed: (s) => served.push(`${s.engine}#${s.n}${s.fault ? `:${s.fault}` : ""}`) })
  afterAll(() => provider.stop())
  const messages = (stream = true) => fetch(`${provider.url}/v1/messages?beta=true`, { method: "POST", body: JSON.stringify({ model: "m", stream, tools: [{ name: "Bash" }], messages: [{ role: "user", content: "# Ticket ENG-1: x" }] }) })
  const responses = () => fetch(`${provider.url}/v1/responses`, { method: "POST", body: JSON.stringify({ model: "m", stream: true, input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "# Ticket ENG-1: x" }] }] }) })

  test("over HTTP: a Messages stream that ends in a tool call, a Responses stream that ends completed", async () => {
    const a = await (await messages()).text()
    expect(a).toContain('"type":"tool_use"')
    expect(a).toContain('"stop_reason":"tool_use"')
    expect(a.trimEnd().endsWith('data: {"type":"message_stop"}')).toBe(true)
    const b = await (await responses()).text()
    expect(b).toContain('"type":"custom_tool_call"')
    expect(b).toContain("event: response.completed")
    expect(((await (await messages(false)).json()) as { stop_reason: string }).stop_reason).toBe("tool_use")
    // Codex tries a WebSocket first; a refusal sends it to HTTP at once
    expect((await fetch(`${provider.url}/v1/responses`)).status).toBe(426)
  })
  test("over HTTP: a provider that is failing answers the way the real ones do", async () => {
    failing = "outage"
    expect((await messages()).status).toBe(503)
    expect((await responses()).status).toBe(503)
    failing = "auth"
    expect(((await (await messages()).json()) as { error: { type: string } }).error.type).toBe("authentication_error")
    failing = "cut"
    const cut = await (await messages()).text()
    expect(cut).toContain("message_start")
    expect(cut).not.toContain("message_stop")
    expect(await (await responses()).text()).not.toContain("response.completed")
    // the client's fallback without streaming is cut too: half a JSON body
    expect(() => JSON.parse('{"x":1')).toThrow()
    await expect((await messages(false)).json()).rejects.toThrow()
    failing = undefined
    expect(served.filter((s) => s.includes(":")).length).toBe(6)
  })
})

describe("invariants", () => {
  const make = () => {
    const store = new Store(":memory:")
    const id = store.createTicket({ department: "engineering", title: "t", goal: "g", why: "w", done_criteria: ["work/a.txt exists"], opened_by: "operator", project: "app", state: "triaged", action: "code.merge.app", now: 1 }).id
    const world = (allow = 0): World => ({ store, app: "/nonexistent", files: new Map(), allowance: () => allow, quiescent: true })
    return { store, id, world }
  }
  const session = (store: Store, id: string, ticket: string, kind = "senior", parent: string | null = null) =>
    store.startSession({ id, ticket_id: ticket, parent_session: parent, role: "engineering-senior", kind, department: "engineering", engine: "claude", model: "opus", worktree: null, started_at: 5, boot_id: "b", release: "r0" })

  test("a quiet company with one triaged ticket breaks nothing; left alone for good it is stuck", () => {
    const { store, world } = make()
    expect([...always(world()), ...atRest(world())]).toEqual([])
    expect(stuck(store)).toHaveLength(1)
  })
  test("an attempt nobody can explain is a violation; one the run caused is not", () => {
    const { store, id, world } = make()
    store.bumpAttempts(id, 3, "kernel", "session error", 2)
    expect(always(world(0)).join()).toContain(`attempt-charged: ${id} has 1 attempt(s), 0 explained`)
    expect(always(world(1))).toEqual([])
  })
  test("two top-level sessions on one ticket are a violation; a senior and its junior are not", () => {
    const { store, id, world } = make()
    session(store, "s1", id)
    session(store, "s1-j1", id, "junior_worker", "s1")
    expect(always(world())).toEqual([])
    session(store, "s2", id)
    expect(always(world()).join()).toContain("two-sessions")
    expect(atRest(world()).filter((v) => v.startsWith("open-session"))).toHaveLength(3)
  })
  test("a ticket left in progress, or leased, with nothing running is a violation", () => {
    const { store, id, world } = make()
    store.acquireLease(id, "triaged", "s9", 60_000, 10) // the lease takes the ticket into in_progress
    const found = atRest(world()).join("\n")
    expect(found).toContain("still leased to s9")
    expect(found).toContain("in_progress although nothing is running")
  })
  test("an engine that is waited for gets nothing before its wait is over and one session after", () => {
    const b = { engine: "claude", kind: "outage", struck_at: 1_000, until: 61_000, strikes: 0 }
    const s = (id: string, engine = "claude", parent: string | null = null) => ({ id, engine, parent_session: parent, kind: "senior" })
    const before = new Map([["claude", b]])
    expect(breakerHeld(before, 30_000, [s("a")]).join()).toContain("before its wait was over")
    expect(breakerHeld(before, 30_000, [s("x", "codex")])).toEqual([])
    expect(breakerHeld(before, 61_000, [s("a"), s("a-j1", "claude", "a")])).toEqual([]) // the one that tries, and its own junior
    expect(breakerHeld(before, 61_000, [s("a"), s("b")]).join()).toContain("one decides")
    expect(breakerHeld(new Map([["claude", { ...b, cleared_at: 70_000 }]]), 80_000, [s("a"), s("b")])).toEqual([])
  })
})

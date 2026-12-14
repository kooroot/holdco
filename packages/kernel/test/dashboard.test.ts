/** The Operator's dashboard: snapshot, ticket detail with diff, blind audit, and actions over HTTP. */
import { commandVersion } from "../src/supervisor/artifacts.ts"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as NodePath from "node:path"
import { Schema } from "effect"
import { CompanyConfig } from "../src/config/company.ts"
import { renderCompanyYaml, scaffold } from "../src/scaffold/scaffold.ts"
import { statementHash, Store } from "../src/store/store.ts"
import { appendSessionEvent } from "../src/supervisor/journal.ts"
import { dashboardToken, startDashboard, type DashboardServer } from "../src/dashboard/server.ts"
import { readControl } from "../src/supervisor/control.ts"
import { fakeAdapter, fakeDeps } from "./fake-clients.ts"

const base = mkdtempSync(NodePath.join(tmpdir(), "holdco-dash-"))
afterAll(() => rmSync(base, { recursive: true, force: true }))
const git = (cwd: string, ...args: Array<string>) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" })
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`)
  return r.stdout.trim()
}

const dir = NodePath.join(base, "co")
const app = NodePath.join(base, "app")
let store: Store
let dash: DashboardServer
let token: string
const now = Date.UTC(2026, 9, 28, 9)
const call = async (path: string, init: RequestInit = {}) => {
  const r = await fetch(`http://127.0.0.1:${dash.port}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(init.headers ?? {}) } })
  return { status: r.status, body: (await r.json()) as Record<string, any> }
}
const act = (a: Record<string, unknown>) => call("/api/act", { method: "POST", body: JSON.stringify(a) })

beforeAll(() => {
  mkdirSync(app)
  git(app, "init", "-q", "-b", "main")
  git(app, "config", "user.email", "t@t")
  git(app, "config", "user.name", "t")
  writeFileSync(NodePath.join(app, "README.md"), "# app\n")
  git(app, "add", "-A")
  git(app, "commit", "-qm", "init")
  git(app, "checkout", "-q", "-b", "t/ENG-1")
  writeFileSync(NodePath.join(app, "feature.md"), "the feature\nline two\n")
  git(app, "add", "-A")
  git(app, "commit", "-qm", "feature")
  git(app, "checkout", "-q", "main")
  scaffold({ dir, preset: "solo-dev", github: "tester", kernelVersion: "0.0.0-test" })
  const raw = Bun.YAML.parse(readFileSync(NodePath.join(dir, "company.yaml"), "utf8")) as Record<string, unknown>
  ;(raw["projects"] as Array<Record<string, unknown>>)[0] = { id: "app", path: "../app", class: "core", share: 1, locked: [] }
  const config = Schema.decodeUnknownSync(CompanyConfig)(raw)
  writeFileSync(NodePath.join(dir, "company.yaml"), renderCompanyYaml(config, "solo-dev"))
  git(dir, "config", "user.email", "t@t")
  git(dir, "config", "user.name", "t")
  git(dir, "commit", "-qam", "register project")
  store = Store.open(dir)
  const t = store.createTicket({ department: "engineering", title: "Add the feature", goal: "feature.md on main", why: "asked", done_criteria: ["feature.md exists"], opened_by: "operator", project: "app", state: "awaiting_approval", action: "code.merge.app", now })
  store.db.run("UPDATE tickets SET branch = 't/ENG-1', approval_stage = 'inbox' WHERE id = ?", [t.id])
  store.setSubject(t.id, { base_sha: git(app, "rev-parse", "main"), commit_sha: git(app, "rev-parse", "t/ENG-1"), action: t.action, project: t.project, statement: statementHash(t) })
  store.addVerdict({ ticket_id: t.id, session_id: "s1", at: now, verdict: "approve", overall: 3.5, confidence: "low", payload: { ticket: t.id, verdict: "approve", summary: "looks right", failures: [], gates: [] } })
  store.inboxAdd("t3", t.id, { title: "Merge ENG-1", tier: "T3" }, now)
  const b = store.createTicket({ department: "engineering", title: "Stuck one", goal: "g", why: "w", done_criteria: ["d"], opened_by: "operator", project: "app", state: "blocked", action: "code.merge.app", now })
  store.inboxAdd("blocked", b.id, { title: `${b.id} is blocked` }, now, "urgent")
  store.startSession({ id: "s1", ticket_id: t.id, parent_session: null, role: "engineering-senior", kind: "senior", department: "engineering", engine: "claude", model: "opus", worktree: null, started_at: now - 1000, boot_id: "b", release: "r0" })
  store.endSession("s1", { ended_at: now, status: "success", turns: 4, cost_usd: 0.42, cost_source: "engine", report: { summary: "ok" } })
  store.charge({ at: now, role: "engineering-senior", department: "engineering", project: "app", session_id: "s1", usd: 0.42, source: "engine" })
  token = dashboardToken(dir)
  dash = startDashboard({ root: dir, config: () => Schema.decodeUnknownSync(CompanyConfig)(Bun.YAML.parse(readFileSync(NodePath.join(dir, "company.yaml"), "utf8"))), store, now: () => now, saveConfig: (c) => writeFileSync(NodePath.join(dir, "company.yaml"), renderCompanyYaml(c, "solo-dev")) }, 0)
})
afterAll(() => { dash.close(); store.close() })

describe("dashboard", () => {
  test("serves the page without a token and refuses the API without one", async () => {
    const page = await fetch(`http://127.0.0.1:${dash.port}/`)
    expect([200, 503]).toContain(page.status) // 503 until the client is built
    const openapi = await fetch(`http://127.0.0.1:${dash.port}/api/openapi.json?t=${token}`)
    expect(openapi.status).toBe(200)
    expect(((await openapi.json()) as any).paths["/api/act"]).toBeDefined()
    const r = await fetch(`http://127.0.0.1:${dash.port}/api/state`)
    expect(r.status).toBe(401)
    expect(dash.url).toContain(`?t=${token}`)
    expect(readFileSync(NodePath.join(dir, ".holdco", "dashboard.token"), "utf8").trim()).toBe(token)
  })
  test("snapshot carries the inbox with urgency and deadlines, tickets, spend, audit sample and quality", async () => {
    const { status, body } = await call("/api/state")
    expect(status).toBe(200)
    expect(body.supervisor.release).toBe("r0")
    expect(body.inbox.map((i: any) => i.urgency).sort()).toEqual(["routine", "urgent"])
    const t3 = body.inbox.find((i: any) => i.kind === "t3")
    expect(t3.expires_at).toBe(now + 72 * 3_600_000)
    expect(t3.ticket.title).toBe("Add the feature")
    expect(t3.verdict.summary).toBe("looks right")
    expect(body.tickets.length).toBe(2)
    expect(body.budget.spent_month).toBeCloseTo(0.42)
    expect(body.budget.mode).toBe("advisory") // subscription logins: the dollars are a comparison, so no project is ever "capped" (D81)
    expect(body.projects.every((p: any) => p.capped === false)).toBe(true)
    expect(body.audit.sample.map((t: any) => t.id)).toEqual(["ENG-1"])
    expect(body.audit.due).toBe(true)
    expect(body.audit.sample[0]).not.toHaveProperty("confidence")
    expect(body.quality.find((q: any) => q.id === "code.merge.app").tier).toBe("T2")
  })
  test("workload history is authenticated and excludes today's activity and ungraded verdicts", async () => {
    expect((await fetch(`http://127.0.0.1:${dash.port}/api/baseline`)).status).toBe(401)
    const { status, body } = await call("/api/baseline")
    expect(status).toBe(200)
    expect(body.weeks).toHaveLength(2)
    expect(body.weeks[1].company).toMatchObject({ inbox: 0, manual: 0, disagreements: [] })
    expect(body.weeks[1].projects[0]).toMatchObject({ project: "app", completed: 0, autonomous_rate: null, usd_per_completion: null })
    expect(JSON.stringify(body)).not.toContain("looks right")
  })
  test("ticket detail has the diff; blind mode hides the verdict until graded", async () => {
    store.db.run("UPDATE tickets SET note = 'judge-only decision' WHERE id = 'ENG-1'")
    store.startSession({ id: "judge", ticket_id: "ENG-1", parent_session: null, role: "verification-senior", kind: "verification", department: "verification", engine: "claude", model: "opus", worktree: null, started_at: now, boot_id: "b", release: "r0" })
    store.endSession("judge", { ended_at: now, status: "success", turns: 1, cost_usd: 0, cost_source: "engine", report: { summary: "judge-only decision" } })
    const blind = await call("/api/ticket/ENG-1?blind=1")
    expect(JSON.stringify(blind.body)).not.toContain("judge-only decision")
    expect(blind.body.ticket.approval_stage).toBeNull()
    expect(blind.body.sessions).toEqual([])
    expect((await act({ kind: "audit_done" })).status).toBe(400)
    expect(store.lastAudit()).toBeUndefined()
    expect(blind.body.verdict).toBeNull()
    expect(blind.body.verdict_hidden).toBe(true)
    expect(blind.body.diff.patch).toContain("+the feature")
    expect(blind.body.diff.stat).toContain("feature.md")
    const grade = await act({ kind: "grade", id: "ENG-1", verdict: "reject", note: "line two is wrong" })
    expect(grade.body).toMatchObject({ ok: true, judge: "approve", agreement: false })
    const after = await call("/api/ticket/ENG-1?blind=1")
    expect(after.body.verdict.verdict).toBe("approve")
    expect(after.body.label.operator_verdict).toBe("reject")
    expect((await act({ kind: "grade", id: "ENG-1", verdict: "approve" })).status).toBe(400) // once
    expect((await act({ kind: "audit_done" })).body).toMatchObject({ ok: true, graded: 1 })
    expect((await act({ kind: "audit_done" })).status).toBe(400)
    expect((await call("/api/state")).body.audit).toMatchObject({ due: false, graded: 1, sample: [] })
  })
  test("inbox decisions apply like the CLI: a blocked ticket is released or declined", async () => {
    const state = (await call("/api/state")).body
    const blocked = state.inbox.find((i: any) => i.kind === "blocked")
    expect((await act({ kind: "inbox", id: blocked.id, decision: "approved", note: "go with option A" })).body.ok).toBe(true)
    expect(store.ticket(blocked.ticket_id)?.state).toBe("triaged")
    expect(store.inboxItem(blocked.id)?.status).toBe("approved")
    const t3 = state.inbox.find((i: any) => i.kind === "t3")
    expect((await act({ kind: "inbox", id: t3.id, decision: "rejected" })).body.ok).toBe(true)
    expect((await act({ kind: "inbox", id: t3.id, decision: "rejected" })).status).toBe(400)
  })
  test("interrupts are raised and cleared through the control file", async () => {
    expect((await act({ kind: "interrupt", level: "L2", target: "engineering", reason: "pause" })).body.ok).toBe(true)
    expect(readControl(dir)).toMatchObject([{ level: "L2", target: "engineering", reason: "pause" }])
    expect((await call("/api/state")).body.interrupts.length).toBe(1)
    expect((await act({ kind: "resume", level: "L2", target: "engineering" })).body.ok).toBe(true)
    expect(readControl(dir)).toEqual([])
  })
  test("release tags r1 and promotion without the required evidence leaves the tier intact", async () => {
    const r = await act({ kind: "release", note: "from the dashboard" })
    expect(r.body.tag).toBe("r1")
    expect(git(dir, "tag", "--list", "r1")).toBe("r1")
    const p = await act({ kind: "promote", action: "code.merge.app" })
    expect(p.status).toBe(400)
    expect(p.body.message).toContain("labeled samples")
    expect(Schema.decodeUnknownSync(CompanyConfig)(Bun.YAML.parse(readFileSync(NodePath.join(dir, "company.yaml"), "utf8"))).actions.find((a) => a.id === "code.merge.app")?.tier).toBe("T2")
    expect((await act({ kind: "promote", action: "code.merge.critical" })).status).toBe(400)
  })
  test("tickets are opened, edited and annotated from the dashboard; notes reach the API detail", async () => {
    const c = await act({ kind: "ticket_create", department: "engineering", title: "Payout history page", goal: "paginated list", why: "seller objective", criteria: ["list renders", "tests pass"], project: "app", action: "code.merge.app", priority: 2 })
    expect(c.body.ok).toBe(true)
    const t = store.ticket(c.body.id)!
    expect(t.state).toBe("triaged")
    expect(t.done_criteria).toEqual(["list renders", "tests pass"])
    expect(t.priority).toBe(2)
    expect((await act({ kind: "ticket_create", department: "legal", title: "x" })).status).toBe(400)
    expect((await act({ kind: "ticket_create", department: "engineering", title: "x", action: "nope" })).status).toBe(400)
    expect((await act({ kind: "ticket_edit", id: t.id, title: "Payout history (paginated)", criteria: ["list renders", "tests pass", "docs"] })).body.ok).toBe(true)
    expect(store.ticket(t.id)?.title).toBe("Payout history (paginated)")
    const n = await act({ kind: "comment", id: t.id, body: "Use cursor pagination, not offsets." })
    expect(n.body.ok).toBe(true)
    const d = await call(`/api/ticket/${t.id}`)
    expect(d.body.comments.map((x: any) => x.body)).toEqual(["Use cursor pagination, not offsets."])
    expect((await act({ kind: "comment", id: t.id, body: "  " })).status).toBe(400)
    const state = (await call("/api/state")).body
    expect(state.activity[0].ticket_id).toBe(t.id)
    expect(state.org.departments.map((x: any) => x.id)).toEqual(["engineering"])
  })
  test("a session's journal is served as the live feed, incrementally, with the session's status", async () => {
    appendSessionEvent(dir, "s1", { kind: "started", engineSessionId: "abc" }, now)
    appendSessionEvent(dir, "s1", { kind: "command", command: "bun test", exitCode: 0 }, now + 1000)
    appendSessionEvent(dir, "s1", { kind: "message", text: "Tests pass; writing the doc." }, now + 2000)
    appendSessionEvent(dir, "s1", { kind: "tool", name: "Read", ok: true, detail: "src/fee.ts" }, now + 3000)
    appendSessionEvent(dir, "s1", { kind: "blocked", reason: "governance/x.md" }, now + 4000)
    const all = await call("/api/session/s1/events")
    expect(all.status).toBe(200)
    expect(all.body.running).toBe(false) // s1 ended in the fixture; the feed stays readable afterwards
    expect(all.body.status).toBe("success")
    expect(all.body.events.map((e: any) => [e.i, e.kind, e.text, e.ok])).toEqual([[0, "started", "session abc", undefined], [1, "command", "bun test", true], [2, "message", "Tests pass; writing the doc.", undefined], [3, "tool", "Read src/fee.ts", true], [4, "blocked", "governance/x.md", false]])
    const tail = await call("/api/session/s1/events?after=2")
    expect(tail.body.events.map((e: any) => e.i)).toEqual([3, 4])
    expect((await call("/api/session/nope/events")).status).toBe(400)
    expect((await call("/api/session/..%2Fx/events")).status).toBe(400)
  })
  test("a proposal the COO has not reviewed yet is served (review: null), not dropped from the JSON", async () => {
    store.setProposal("ENG-1", { decision: "merge", why_now: "w", expected_cost: "c", rollback_plan: "r", risk: "low", alternatives_rejected: [] }, false, now)
    const d = await call("/api/ticket/ENG-1")
    expect(d.status).toBe(200)
    expect(d.body.proposal.review).toBeNull()
    expect(d.body.proposal.canary).toBe(false)
  })
  test("a recovery item (D68): approve marks the blocked ticket done; reject rolls back with the preserved undo", async () => {
    const mkBlocked = (title: string) => {
      const t = store.createTicket({ department: "engineering", title, goal: "g", why: "w", done_criteria: ["d"], opened_by: "ceo", project: "app", state: "triaged", action: "deploy.staging", now })
      store.db.run("UPDATE tickets SET state = 'blocked', note = 'postcheck failed after action applied: health exited 1' WHERE id = ?", [t.id])
      const marker = NodePath.join(dir, `applied-${t.id}`)
      writeFileSync(marker, "")
      const log = store.logAction({ at: now, actor: "kernel", ticket_id: t.id, action: "deploy.staging", effective_tier: "T1", forced_by: [], inputs: {}, outputs: {}, undo: { kind: "executor-undo", action: "deploy.staging", argv: ["rm", marker], version: commandVersion(["rm", marker], dir, process.env), cwd: dir, env: [] } })
      return { id: t.id, inbox: store.inboxAdd("recovery", t.id, { title: `Verify recovery for ${t.id}`, action: "deploy.staging", action_log: log }, now, "urgent"), marker }
    }
    const ok = mkBlocked("Deploy A")
    expect((await act({ kind: "inbox", id: ok.inbox, decision: "approved", note: "health is fine on inspection" })).status).toBe(200)
    expect(store.ticket(ok.id)?.state).toBe("done")
    const bad = mkBlocked("Deploy B")
    expect((await act({ kind: "inbox", id: bad.inbox, decision: "rejected" })).status).toBe(200)
    expect(store.ticket(bad.id)?.state).toBe("rolled_back")
    expect(existsSync(bad.marker)).toBe(false) // the undo ran
  })
  test("CLI and HTTP agree on manual purchase proof, duplicate receipts and the recorded amount", async () => {
    const pending = (amount: number | null) => {
      const action = "data.manual"
      const ticket = store.createTicket({ department: "engineering", title: "Buy data", goal: "obtain data", why: "needed", done_criteria: ["received"], opened_by: "operator", project: "app", state: "awaiting_approval", action, now })
      return store.inboxAdd("manual_action", ticket.id, { action, title: "Buy", tier: "T3", charge: { envelope: "data", amount_usd: amount } }, now)
    }
    const cli = async (id: number, ref?: string) => {
      const cmd = [process.execPath, NodePath.resolve(import.meta.dir, "../src/cli.ts"), "inbox", "approve", String(id)]
      if (ref) cmd.push("--receipt", ref, "--usd", "8.25")
      const p = Bun.spawn({ cmd, cwd: dir, env: { HOME: base, PATH: process.env["PATH"] }, terminal: { data: () => {} } })
      try { return await p.exited } finally { p.terminal?.close() }
    }
    const http = (id: number, ref?: string) => act({ kind: "inbox", id, decision: "approved", ...(ref && { receipt: { id: ref, amount_usd: 8.25 } }) })
    const a = pending(10)
    const b = pending(10)
    const c = pending(null)
    const state = (await call("/api/state")).body
    for (const id of [a, b, c]) expect(state.inbox.find((i: { id: number }) => i.id === id)?.needs_receipt).toBe(true)
    expect(await cli(a)).toBe(1)
    expect((await http(b)).status).toBe(400)
    expect(store.inboxItem(a)?.status).toBe("open")
    expect(store.inboxItem(b)?.status).toBe("open")
    expect(await cli(a, "cli-receipt")).toBe(0)
    expect((await http(b, "cli-receipt")).status).toBe(400)
    expect((await http(b, "web-receipt")).status).toBe(200)
    expect(await cli(c, "web-receipt")).toBe(1)
    expect(store.inboxItem(c)?.status).toBe("open")
    expect((await act({ kind: "inbox", id: c, decision: "rejected" })).status).toBe(200)
    const ledger = store.db.query("SELECT provider_id,max_usd,actual_usd FROM receipts WHERE kind='charge' ORDER BY log_id").all()
    expect(ledger).toEqual(["cli-receipt", "web-receipt"].map((provider_id) => ({ provider_id, max_usd: 10, actual_usd: 8.25 })))
    expect(store.envelopeUsage(0, Date.now()).filter((r) => r.envelope === "data").map((r) => r.amount_usd)).toEqual([8.25, 8.25])
  }, 30_000)

  test("files of a branch are listed and read; markdown is served as text", async () => {
    const f = await call("/api/ticket/ENG-1/files")
    expect(f.body.files).toEqual([{ status: "A", path: "feature.md" }])
    const c = await call("/api/ticket/ENG-1/file?path=feature.md")
    expect(c.body.content).toBe("the feature\nline two\n")
    expect((await call("/api/ticket/ENG-1/file?path=../secret")).status).toBe(400)
  })
  test("projects (D70): add, re-weight, class/verify, remove — each through the shared rules and committed", async () => {
    const second = NodePath.join(base, "second")
    mkdirSync(second); git(second, "init", "-q")
    const added = await act({ kind: "project_add", revision: (await call("/api/state")).body.settings.revision, path: "../second", class: "experiment", verify: "bun test" })
    expect(added.body.id).toBe("second")
    // a project that does not exist yet: made, initialised and registered in one action; without `create` it is refused and nothing is made
    expect((await act({ kind: "project_add", revision: (await call("/api/state")).body.settings.revision, path: "../brand-new" })).status).toBe(400)
    expect(existsSync(NodePath.join(base, "brand-new"))).toBe(false)
    const made = await act({ kind: "project_add", revision: (await call("/api/state")).body.settings.revision, path: "../brand-new", create: true, share: 0 })
    expect(made.body).toMatchObject({ ok: true, id: "brand-new" }); expect(String(made.body.created)).toContain("as a new git repository")
    expect(spawnSync("git", ["rev-list", "--count", "HEAD"], { cwd: NodePath.join(base, "brand-new"), encoding: "utf8" }).stdout.trim()).toBe("1")
    expect((await act({ kind: "project_remove", revision: (await call("/api/state")).body.settings.revision, id: "brand-new" })).body.ok).toBe(true)
    let rows = (await call("/api/state")).body.projects as Array<Record<string, unknown>>
    expect(rows.map((p) => [p["id"], p["class"], p["share"], p["verify"]])).toEqual([["app", "core", 1, null], ["second", "experiment", 0, ["bun", "test"]]])
    expect(rows[0]).toMatchObject({ exists: true, spent_month: 0.42 }); expect(Number(rows[0]?.["open"])).toBeGreaterThan(0)
    expect((await act({ kind: "project_shares", revision: (await call("/api/state")).body.settings.revision, shares: { app: 0.8, second: 0.3 } })).status).toBe(400) // 1.1
    expect((await act({ kind: "project_shares", revision: (await call("/api/state")).body.settings.revision, shares: { app: 0.7, second: 0.3 } })).body.ok).toBe(true)
    expect((await act({ kind: "project_set", revision: (await call("/api/state")).body.settings.revision, id: "second", class: "maintenance", verify: "" })).body.ok).toBe(true)
    rows = (await call("/api/state")).body.projects as Array<Record<string, unknown>>
    expect(rows[1]).toMatchObject({ share: 0.3, class: "maintenance", verify: null })
    expect(readFileSync(NodePath.join(dir, "company.yaml"), "utf8")).toMatch(/id: second/)
    expect((await act({ kind: "project_remove", revision: (await call("/api/state")).body.settings.revision, id: "app" })).status).toBe(400) // open tickets
    expect((await act({ kind: "project_remove", revision: (await call("/api/state")).body.settings.revision, id: "second" })).body.ok).toBe(true)
    expect(((await call("/api/state")).body.projects as Array<unknown>).length).toBe(1)
  })
  test("roles and settings are edited through the same validation as the CLI", async () => {
    expect((await act({ kind: "role_set", revision: (await call("/api/state")).body.settings.revision, role: "senior", assignment: "claude:sonnet" })).body.ok).toBe(true)
    const config = Schema.decodeUnknownSync(CompanyConfig)(Bun.YAML.parse(readFileSync(NodePath.join(dir, "company.yaml"), "utf8")))
    expect(config.roles.senior).toMatchObject({ engine: "claude", model: "sonnet" })
    const refused = await act({ kind: "role_set", revision: (await call("/api/state")).body.settings.revision, role: "verification", assignment: "claude:sonnet" })
    expect(refused.status).toBe(400)
    expect(refused.body.message).toContain("may not share")
    expect((await act({ kind: "role_set", revision: (await call("/api/state")).body.settings.revision, role: "senior", assignment: "codex:gpt-6.1-sol" })).status).toBe(400) // engine not configured
    const before = (await call("/api/state")).body.settings
    expect((await act({ kind: "settings", revision: before.revision, budget: { monthly_usd: 250 }, inbox: { timeout: "24h" } })).body.ok).toBe(true)
    expect((await act({ kind: "settings", revision: before.revision, budget: { monthly_usd: 300 } })).status).toBe(400)
    expect((await act({ kind: "strategy", revision: before.strategy_revision, strategy: "# Strategy\n\n| 1 | Ship payouts |\n" })).body.ok).toBe(true)
    expect((await act({ kind: "strategy", revision: before.strategy_revision, strategy: "old form" })).status).toBe(400)
    expect(readFileSync(NodePath.join(dir, "governance", "strategy.md"), "utf8")).toContain("Ship payouts")
    expect(git(dir, "log", "--oneline", "-1")).toContain("strategy")
    const st = (await call("/api/state")).body.settings
    expect(st.budget.monthly_usd).toBe(250)
    expect(st.inbox.timeout).toBe("24h")
    expect((await act({ kind: "settings", revision: (await call("/api/state")).body.settings.revision, budget: { monthly_usd: -5 } })).status).toBe(400)
  })
  test("engine clients: the newer one is offered, an update is kept only when its checks pass, and a revert goes back", async () => {
    const root = NodePath.join(base, "engines-co")
    mkdirSync(NodePath.join(root, ".holdco"), { recursive: true })
    fakeAdapter(root, "claude", "0.3.337")
    const deps = fakeDeps({ latest: { "@anthropic-ai/claude-agent-sdk": "0.3.340" }, failing: ["0.3.341"] })
    const config = Schema.decodeUnknownSync(CompanyConfig)(Bun.YAML.parse(readFileSync(NodePath.join(dir, "company.yaml"), "utf8")))
    const second = startDashboard({ root, config: () => config, store, now: () => now, saveConfig: () => {}, clientDeps: deps }, 0)
    const auth = { authorization: `Bearer ${dashboardToken(root)}`, "content-type": "application/json" }
    const on = async (path: string, body?: Record<string, unknown>) => {
      const r = await fetch(`http://127.0.0.1:${second.port}${path}`, { ...(body ? { method: "POST", body: JSON.stringify(body) } : {}), headers: auth })
      return { status: r.status, body: (await r.json()) as Record<string, any> }
    }
    const row = async () => ((await on("/api/state")).body.engine_clients.rows as Array<Record<string, unknown>>)[0]
    try {
      expect(await row()).toMatchObject({ engine: "claude", version: "0.3.337", from: "adapter", latest: null, update: null })
      expect((await on("/api/act", { kind: "engine_check" })).body.latest).toEqual({ claude: "0.3.340" })
      expect(await row()).toMatchObject({ latest: "0.3.340", update: "0.3.340" })
      const kept = await on("/api/act", { kind: "engine_update", engine: "claude", version: "0.3.340" })
      expect(kept.body).toMatchObject({ ok: true, from: "0.3.337", to: "0.3.340" })
      expect(await row()).toMatchObject({ version: "0.3.340", from: "company", shipped: "0.3.337", update: null })
      // a client the checks refuse: the answer carries the failing line, and the earlier one is still in use
      const refused = await on("/api/act", { kind: "engine_update", engine: "claude", version: "0.3.341" })
      expect(refused.status).toBe(400)
      expect(refused.body.message).toContain("0.3.341 was not kept")
      expect(refused.body.message).toContain("FAIL")
      expect(await row()).toMatchObject({ version: "0.3.340", from: "company" })
      expect((await on("/api/act", { kind: "engine_revert", engine: "claude" })).body).toMatchObject({ ok: true, to: "0.3.337" })
      expect(await row()).toMatchObject({ version: "0.3.337", from: "adapter", update: "0.3.340" })
      expect((await on("/api/act", { kind: "engine_update", engine: "codex" })).status).toBe(400) // not configured here
    } finally {
      second.close()
    }
  })
  test("Codex models come from the kernel's table as well as company.yaml; one the installed client cannot run is listed and refused", async () => {
    const base = Schema.decodeUnknownSync(CompanyConfig)(Bun.YAML.parse(readFileSync(NodePath.join(dir, "company.yaml"), "utf8")))
    let config = Schema.decodeUnknownSync(CompanyConfig)({ ...base, engines: { ...base.engines, codex: { auth: "subscription", prices: { "gpt-6-astra": { input_per_mtok: 10, cached_input_per_mtok: 1, output_per_mtok: 50 } } } } })
    let client: string | undefined = "0.164.0"
    const second = startDashboard({ root: dir, config: () => config, store, now: () => now, saveConfig: (c) => { config = c }, codexClient: () => client, discoverModels: () => [] }, 0)
    const on = async (path: string, body?: Record<string, unknown>) => {
      const r = await fetch(`http://127.0.0.1:${second.port}${path}`, { ...(body ? { method: "POST", body: JSON.stringify(body) } : {}), headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } })
      return { status: r.status, body: (await r.json()) as Record<string, any> }
    }
    try {
      const org = (await on("/api/state")).body.org
      expect(org.models.codex).toEqual(["gpt-6-astra", "gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-sol", "gpt-6-luna"])
      expect(Object.keys(org.unavailable)).toEqual(["codex:gpt-6.2-astra", "codex:gpt-6.2-sol"])
      // a table model with no price in company.yaml: assigned, and its price is written with it
      expect((await on("/api/act", { kind: "role_set", revision: (await on("/api/state")).body.settings.revision, role: "verification", assignment: "codex:gpt-6.1-terra:high" })).body.ok).toBe(true)
      expect(config.roles.verification).toEqual({ engine: "codex", model: "gpt-6.1-terra", effort: "high" })
      expect(config.engines.codex?.prices["gpt-6.1-terra"]).toEqual({ input_per_mtok: 1, cached_input_per_mtok: 0.05, output_per_mtok: 5 })
      // the client is too old for 6.2: refused with the reason, nothing written
      const refused = await on("/api/act", { kind: "role_set", revision: (await on("/api/state")).body.settings.revision, role: "verification", assignment: "codex:gpt-6.2-sol:high" })
      expect(refused.status).toBe(400)
      expect(refused.body.message).toContain("needs Codex client 0.166.0 or later; this company has 0.164.0")
      expect(config.engines.codex?.prices["gpt-6.2-sol"]).toBeUndefined()
      // a model in neither place is still refused: its spend could not be metered
      const unknown = await on("/api/act", { kind: "role_set", revision: (await on("/api/state")).body.settings.revision, role: "verification", assignment: "codex:gpt-9" })
      expect(unknown.status).toBe(400)
      expect(unknown.body.message).toContain("no price for codex model 'gpt-9'")
      // with a client new enough, the same choice goes through
      client = "0.174.0"
      expect((await on("/api/state")).body.org.unavailable).toEqual({})
      expect((await on("/api/act", { kind: "role_set", revision: (await on("/api/state")).body.settings.revision, role: "verification", assignment: "codex:gpt-6.2-sol:high" })).body.ok).toBe(true)
      expect(config.engines.codex?.prices["gpt-6.2-sol"]).toEqual({ input_per_mtok: 2, cached_input_per_mtok: 0.1, output_per_mtok: 10 })
      // gpt-6.3-astra is offered and assignable immediately
      expect((await on("/api/act", { kind: "role_set", revision: (await on("/api/state")).body.settings.revision, role: "verification", assignment: "codex:gpt-6.3-astra:high" })).body.ok).toBe(true)
      expect(config.roles.verification).toEqual({ engine: "codex", model: "gpt-6.3-astra", effort: "high" })
    } finally {
      second.close()
    }
  })
  test("agy and dynamically discovered Codex models can be enabled and assigned from the dashboard", async () => {
    const base = Schema.decodeUnknownSync(CompanyConfig)(Bun.YAML.parse(readFileSync(NodePath.join(dir, "company.yaml"), "utf8")))
    let config = Schema.decodeUnknownSync(CompanyConfig)({ ...base, engines: { ...base.engines, codex: { auth: "subscription", prices: { "gpt-6.2-sol": { input_per_mtok: 2, cached_input_per_mtok: 0.1, output_per_mtok: 10 } } } } })
    const second = startDashboard({
      root: dir,
      config: () => config,
      store,
      now: () => now,
      saveConfig: (c) => { config = c },
      codexClient: () => "0.174.0",
      discoverModels: (id) => (id === "agy" ? ["gemini-4-neon-high", "claude-opus-5-5-high"] : id === "codex" ? ["gpt-6.4-astra", "gpt-6.3-astra"] : []),
    }, 0)
    const on = async (path: string, body?: Record<string, unknown>) => {
      const r = await fetch(`http://127.0.0.1:${second.port}${path}`, { ...(body ? { method: "POST", body: JSON.stringify(body) } : {}), headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } })
      return { status: r.status, body: (await r.json()) as Record<string, any> }
    }
    try {
      const before = (await on("/api/state")).body
      expect(before.engine_clients.available).toContain("agy")
      expect(before.org.models.codex).toContain("gpt-6.4-astra")
      // Enable agy (subscription) from Settings → Engines
      expect((await on("/api/act", { kind: "engine_enable", engine: "agy" })).body.ok).toBe(true)
      expect(config.engines.agy).toEqual({ auth: "subscription" })
      const after = (await on("/api/state")).body
      expect(after.org.models.agy).toEqual(["gemini-4-neon-high", "claude-opus-5-5-high"])
      // Assign an agy model and a newly discovered Codex model
      expect((await on("/api/act", { kind: "role_set", revision: after.settings.revision, role: "senior", assignment: "agy:gemini-4-neon-high" })).body.ok).toBe(true)
      expect(config.roles.senior).toEqual({ engine: "agy", model: "gemini-4-neon-high" })
      expect((await on("/api/act", { kind: "role_set", revision: (await on("/api/state")).body.settings.revision, role: "verification", assignment: "codex:gpt-6.4-astra:high" })).body.ok).toBe(true)
      expect(config.roles.verification).toEqual({ engine: "codex", model: "gpt-6.4-astra", effort: "high" })
      expect(config.engines.codex?.prices["gpt-6.4-astra"]).toBeDefined()
    } finally {
      second.close()
    }
  })
})

import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Schema } from "effect"
import { CompanyConfig } from "../src/config/company.ts"
import { act } from "../src/dashboard/api.ts"
import { assemble } from "../src/scaffold/assemble.ts"
import { loadPreset } from "../src/scaffold/templates.ts"
import { statementHash, Store } from "../src/store/store.ts"
import { baseline, observePilot, pilotNote, pilotReport, startPilot } from "../src/supervisor/pilot.ts"
import { ingestObservation } from "../src/supervisor/feedback.ts"
import { renderDigest } from "../src/supervisor/digest.ts"
import { auditRound, finishAudit, grade } from "../src/supervisor/audit.ts"
import { clear, raise, writeControl } from "../src/supervisor/control.ts"

const full = assemble(loadPreset("full"))
if (!full.ok) throw new Error(full.errors.join("\n"))
const config = Schema.decodeUnknownSync(CompanyConfig)(full.config)
const now = Date.UTC(2026, 10, 16)
const week = 7 * 86_400_000
const action = "code.merge.app"
const roots: string[] = []
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }) })

const add = (store: Store, at = now, verdict = "approve") => {
  const t = store.createTicket({ department: "engineering", title: "ticket", goal: "ship", why: "requested", done_criteria: ["done"], opened_by: "operator", state: "done", action, now: at })
  store.setSubject(t.id, { base_sha: "base", commit_sha: "", action: t.action, project: t.project, statement: statementHash(t) })
  store.addVerdict({ ticket_id: t.id, session_id: "judge", at, verdict, overall: 4, confidence: "high", payload: { summary: "judge only" } })
  return t.id
}

describe("two-week supervised pilot (D112)", () => {
  const day = week / 7
  const supervised: CompanyConfig = { ...config, projects: [{ ...config.projects[0]!, id: "shop", min_tier: "T3", share: 1 }] }
  const judged = (store: Store, at: number, project = "shop", opened_by = "operator", state: "done" | "awaiting_approval" = "done") => {
    const t = store.createTicket({ project, department: "engineering", title: "ticket", goal: "ship", why: "requested", done_criteria: ["done"], opened_by, state, action, now: at })
    const session_id = `judge-${t.id}`
    store.startSession({ id: session_id, ticket_id: t.id, parent_session: null, role: "judge", kind: "verification", department: "verification", engine: "claude", model: "test", worktree: null, started_at: at, boot_id: "test", release: "r0" })
    store.endSession(session_id, { ended_at: at + 1, status: "success", turns: 1, cost_usd: 0, cost_source: "engine", report: {}, engine_session_id: `test-${t.id}` })
    store.setSubject(t.id, { base_sha: "base", commit_sha: "", action: t.action, project: t.project, statement: statementHash(t) })
    store.addVerdict({ ticket_id: t.id, session_id, at: at + 1, verdict: "approve", overall: 4, confidence: "high", payload: {} })
    return t.id
  }

  test("two linked weekly samples, inbox medians and load per ticket survive reopening the database", () => {
    const dir = mkdtempSync(join(tmpdir(), "holdco-pilot-"))
    roots.push(dir)
    let store = Store.open(dir)
    startPilot(store, supervised, "shop", now)
    expect(() => startPilot(store, supervised, "shop", now + 1)).toThrow("already running")
    expect(() => pilotNote(store, "shop", "review", "not yet", now + 1)).toThrow("in progress")
    for (let i = 0; i < 14; i++) {
      observePilot(store, supervised, now + i * day)
      observePilot(store, supervised, now + i * day + 1)
    }
    const sample = config.policy.audit.weekly_sample
    for (let w = 0; w < 2; w++) {
      const at = now + w * week + day
      const smoke = judged(store, at, "shop", "smoke")
      store.inboxAdd("t3", smoke, {}, at + 10)
      for (let n = 0; n < sample; n++) {
        const id = judged(store, at + n, "shop", "ceo", "awaiting_approval")
        const item = store.inboxAdd("t3", id, {}, at + 10)
        store.inboxDecide(item, "approved", "ok", at + 10 + (w ? 200 : 400))
        if (!w) {
          const more = store.inboxAdd("manual_action", id, {}, at + 20)
          store.inboxDecide(more, "approved", "delivered", at + 820)
        }
        store.transition(id, "done", "kernel", "delivered", at + 900)
      }
      const end = now + (w + 1) * week
      const round = auditRound(store, supervised, end)
      for (const t of round.remaining) grade(store, supervised, end, t.id, "approve")
      expect(finishAudit(store, supervised, end)).toBe(sample)
      store.close()
      store = Store.open(dir)
    }
    const end = now + 2 * week
    expect(pilotReport(store, "shop", end - 1).complete).toBe(false)
    const report = pilotReport(store, "shop", end)
    expect(report.complete).toBe(true)
    expect(report.recommendation).toBe("operator_review")
    expect(report.weeks[0]).toMatchObject({ assisted: sample, approval_only: 0, autonomous: 0 })
    expect(report.weeks[1]).toMatchObject({ assisted: 0, approval_only: sample, autonomous: 0 })
    expect(report.weeks.map((w) => [w.days, w.graded, w.agreement, w.median_ms, w.requests_per_completion, w.extra_per_completion])).toEqual([[7, sample, 1, 600, 2, 1], [7, sample, 1, 200, 1, 0]])
    // Cutting only mandatory approvals must not look like a reduction in extra work.
    store.db.run("UPDATE inbox SET kind='t3' WHERE kind='manual_action'")
    expect(pilotReport(store, "shop", end).recommendation).toBe("hold")
    pilotNote(store, "shop", "review", "T3 stays", end + 1)
    expect(pilotReport(store, "shop", end + 1).notes.at(-1)?.note).toBe("T3 stays")
    expect(supervised.projects[0]?.min_tier).toBe("T3")
    store.close()
  })

  test("a successful session is not a completion and later retries cannot rewrite a graded disagreement", () => {
    const store = new Store(":memory:")
    const at = now + day
    const declined = store.createTicket({ project: "shop", department: "gtm", title: "draft", goal: "draft", why: "new", done_criteria: ["draft"], opened_by: "ceo", state: "triaged", action: "content.draft", now: at })
    store.startSession({ id: "draft", ticket_id: declined.id, parent_session: null, role: "senior", kind: "senior", department: "gtm", engine: "claude", model: "test", worktree: null, started_at: at, boot_id: "test", release: "r0" })
    store.endSession("draft", { ended_at: at + 1, status: "success", turns: 1, cost_usd: 4, cost_source: "engine", report: {}, engine_session_id: "real-id" })
    store.charge({ at, session_id: "draft", project: "shop", department: "gtm", role: "senior", usd: 4, source: "engine" })
    store.transition(declined.id, "declined", "kernel", "withdrawn", at + 2)
    const first = baseline(store.db, supervised, now + week + day).weeks[1]!
    expect(first.projects[0]).toMatchObject({ session_tickets: 1, completed: 0, declined: 1, requests_per_completion: null, model_usd: 4, usd_per_completion: null, autonomous_rate: null })
    const id = judged(store, at + 10)
    store.addLabel(store.ticket(id)!, store.verdictFor(id)!, "reject", at + 12)
    store.addVerdict({ ticket_id: id, session_id: "retry", at: at + 13, verdict: "reject", overall: 1, confidence: "low", payload: {} })
    const smoke = judged(store, at + 10, "shop", "smoke")
    store.charge({ at, session_id: `judge-${smoke}`, project: "shop", department: "gtm", role: "judge", usd: 20, source: "engine" })
    store.inboxAdd("manual_action", smoke, {}, at + 20)
    store.inboxAdd("blocked", declined.id, {}, at + 30)
    store.inboxAdd("t2_objection", null, {}, at + 40)
    const recent = baseline(store.db, supervised, now + week + day).weeks[1]!
    expect(recent.company).toMatchObject({ inbox: 2, approvals: 0, manual: 0, other: 2, labels: 1, agreements: 0 })
    expect(recent.projects[0]).toMatchObject({ session_tickets: 2, completed: 1, declined: 1, autonomous: 1, autonomous_rate: 1,
      inbox: 1, other: 1, requests_per_completion: 1, extra_per_completion: 1, model_usd: 4, usd_per_completion: 4, disagreements: [id] })
    store.close()
  })

  test("a completion keeps earlier requests and operator notes, with no leakage across week boundaries", () => {
    const store = new Store(":memory:")
    startPilot(store, supervised, "shop", now)
    const boundary = now + week
    const open = (at: number) => store.createTicket({ project: "shop", department: "engineering", title: "change", goal: "ship", why: "new", done_criteria: ["ship"], opened_by: "ceo", state: "awaiting_approval", action, now: at }).id
    const delayed = open(now)
    const request = store.inboxAdd("manual_action", delayed, {}, boundary - 1)
    store.inboxDecide(request, "approved", "done", boundary)
    store.transition(delayed, "done", "operator", "done", boundary)
    const approval = open(boundary)
    const required = store.inboxAdd("t3", approval, {}, boundary)
    store.inboxDecide(required, "approved", "ok", boundary + 10)
    store.transition(approval, "done", "kernel", "done", boundary + 12)
    const led = open(boundary)
    store.addComment(led, "operator", "do it this way", boundary + 10)
    store.transition(led, "done", "kernel", "done", boundary + 13)
    const withdrawn = judged(store, boundary - day)
    store.transition(withdrawn, "rolled_back", "operator", "undo", boundary - 100)
    const kept = judged(store, boundary - day)
    store.transition(kept, "rolled_back", "operator", "undo", boundary + 100)
    const [first, second] = pilotReport(store, "shop", now + 2 * week).weeks
    expect(first).toMatchObject({ completed: 1, autonomous: 1, open_at_close: 1, manual: 1, approvals: 0, median_ms: null })
    expect(second).toMatchObject({ completed: 3, approvals: 1, manual: 0, median_ms: 10, autonomous: 0, approval_only: 1, assisted: 2 })
    expect(second?.rollbacks.map((r) => r.ticket_id)).toEqual([kept])
    store.close()
  })

  test("pooled rates use registered project counts and a local midnight even across daylight saving", () => {
    const store = new Store(":memory:")
    const co = { ...supervised, company: { ...supervised.company, timezone: "Australia/Sydney" },
      projects: [{ ...supervised.projects[0]!, share: 0.5 }, { ...supervised.projects[0]!, id: "other", share: 0.5 }] }
    const now = Date.parse("2026-10-06T14:00:00+11:00")
    const from = Date.parse("2026-09-29T00:00:00+10:00")
    const until = Date.parse("2026-10-06T00:00:00+11:00")
    judged(store, from - 1)
    judged(store, from)
    judged(store, until - 1)
    const id = judged(store, from + day, "other", "ceo", "awaiting_approval")
    const manual = store.inboxAdd("manual_action", id, {}, from + 2 * day)
    store.inboxDecide(manual, "approved", "ok", from + 2 * day + 300)
    store.transition(id, "done", "operator", "delivered", from + 3 * day)
    const admin = store.inboxAdd("issue", null, {}, from + 2 * day)
    store.inboxDecide(admin, "rejected", "ok", from + 2 * day + 900)
    const expired = store.inboxAdd("issue", null, {}, from + 3 * day)
    store.inboxDecide(expired, "expired", "timeout", from + 4 * day)
    judged(store, until)
    judged(store, from + day, "removed")
    const before = store.db.query("SELECT total_changes() AS n").get()
    const [older, recent] = baseline(store.db, co, now).weeks
    expect(older?.project_totals.completed).toBe(1)
    expect(recent).toMatchObject({ from: new Date(from).toISOString(), until: new Date(until).toISOString(),
      company: { inbox: 3, manual: 1, other: 2, decided: 2, median_ms: 600, expired: 1 },
      project_totals: { completed: 3, autonomous: 2, autonomous_rate: 2 / 3, inbox: 1, extra_per_completion: 1 / 3 } })
    const digest = renderDigest(co, store, now, "r1", [])
    expect(digest).toContain("3 completed (2 without intervention, 0 approval only, 1 assisted)")
    expect(digest).toContain("3 requests (0 approval, 1 manual, 2 other)")
    expect(store.db.query("SELECT total_changes() AS n").get()).toEqual(before)
    store.close()
  })

  test("a follow-up measurement is not an incident, a new investigation still requires review", () => {
    const store = new Store(":memory:")
    startPilot(store, supervised, "shop", now)
    const id = judged(store, now + day)
    const sample = { project: "shop", observed_at: now + 2 * day, source: "shop", fingerprint: "trial", summary: "trial starts", evidence: ["log"], metric: { name: "starts", value: 9, target: 12, unit: "users" } }
    ingestObservation(store, supervised, { ...sample, id: "measurement", outcome_of: id }, sample.observed_at)
    const result = () => pilotReport(store, "shop", now + week)
    expect(result().weeks[0]).toMatchObject({ outcomes: [id], incidents: [] })
    expect(result().reasons).not.toContain("review incidents, product observations and recovery")
    const incident = ingestObservation(store, supervised, { ...sample, id: "problem", department: "engineering", done_criteria: ["check"] }, sample.observed_at)
    expect(result().weeks[0]?.incidents).toEqual([incident.ticket_id])
    expect(result().reasons).toContain("review incidents, product observations and recovery")
    store.close()
  })

  test("earlier verdicts and halted days are excluded, repeated interruptions are recorded once", () => {
    const store = new Store(":memory:")
    const id = judged(store, now - day)
    startPilot(store, supervised, "shop", now)
    const halt = { level: "L5" as const, target: "*", reason: "private details", issued_at: new Date(now).toISOString() }
    observePilot(store, supervised, now, [halt])
    observePilot(store, supervised, now + 1, [halt])
    observePilot(store, supervised, now + day, [{ level: "L2", target: "verification" }])
    grade(store, supervised, now + week, id, "approve")
    expect(finishAudit(store, supervised, now + week)).toBe(1)
    const report = pilotReport(store, "shop", now + week)
    expect(report.weeks[0]).toMatchObject({ graded: 0, audits: 0, days: 1 })
    expect(report.notes.map((n) => n.note)).toEqual([`L5 * @ ${halt.issued_at}`, "L2 verification"])
    expect(report.reasons).toContain("review incidents, product observations and recovery")
    store.close()
  })

  test("empty or unrelated audits, expired items and a changed floor cannot establish readiness", () => {
    const store = new Store(":memory:")
    const loose = { ...supervised, projects: [{ ...supervised.projects[0]!, min_tier: "T1" as const }] }
    expect(() => startPilot(store, loose, "shop", now)).toThrow("T3")
    startPilot(store, supervised, "shop", now)
    observePilot(store, supervised, now)
    observePilot(store, loose, now + day)
    observePilot(store, supervised, now + day * 2)
    expect(finishAudit(store, supervised, now + week)).toBe(0)
    const other = judged(store, now + week + 1, "other")
    grade(store, supervised, now + 2 * week, other, "approve")
    finishAudit(store, supervised, now + 2 * week)
    const t = judged(store, now + week + day * 2)
    const id = store.inboxAdd("recovery", t, {}, now + week + day * 2)
    store.inboxDecide(id, "expired", "", now + week + day * 3)
    store.transition(t, "rolled_back", "operator", "undo", now + week + day * 3)
    pilotNote(store, "shop", "incident", "timeout", now + week + day * 3)
    pilotNote(store, "shop", "recovery", "restored", now + week + day * 4)
    const report = pilotReport(store, "shop", now + week * 2)
    expect(report.complete).toBe(false)
    expect(report.recommendation).toBe("hold")
    expect(report.reasons).toContain("project or approval floor changed")
    expect(report.weeks.map((w) => [w.graded, w.agreement])).toEqual([[0, null], [0, null]])
    expect(report.weeks[1]).toMatchObject({ expired: 1, median_ms: null, recoveries: [id], rollbacks: [{ ticket_id: t, at: now + week + day * 3 }] })
    expect(report.notes.map((n) => n.kind)).toEqual(["incident", "recovery"])
    store.close()
  })
})

describe("earned autonomy (D100)", () => {
  test("one fixed weekly sample across channels and restarts, even when the backlog is larger", () => {
    const dir = mkdtempSync(join(tmpdir(), "holdco-audits-"))
    roots.push(dir)
    let store = Store.open(dir)
    const count = config.policy.audit.weekly_sample
    for (let i = 0; i < 2 * count; i++) add(store)
    const first = auditRound(store, config, now).remaining.map((t) => t.id)
    expect(first.length).toBe(count)
    grade(store, config, now, first[0]!, "approve")
    add(store)
    store.close()
    store = Store.open(dir)
    try {
      expect(auditRound(store, config, now).remaining.map((t) => t.id)).toEqual(first.slice(1))
      expect(() => grade(store, config, now, first[0]!, "reject")).toThrow()
      expect(() => finishAudit(store, config, now)).toThrow("still needed")
      for (const id of first.slice(1)) grade(store, config, now, id, "reject")
      expect(auditRound(store, config, now).remaining).toHaveLength(0)
      expect(finishAudit(store, config, now)).toBe(count)
      expect(store.db.query("SELECT sample FROM audits").get()).toEqual({ sample: count })
      expect(auditRound(store, config, now + week - 1).due).toBe(false)
      const next = auditRound(store, config, now + week)
      expect(next.remaining).toHaveLength(count)
      expect(next.remaining.every((t) => !first.includes(t.id))).toBe(true)
    } finally { store.close() }
  })

  test("changed judgments cannot be graded from an old card, and only real grades are counted", () => {
    const store = new Store(":memory:")
    try {
      const a = add(store)
      const b = add(store)
      add(store, now, "cannot-score")
      add(store, now - 3 * week)
      expect(auditRound(store, config, now).remaining).toHaveLength(2)
      grade(store, config, now, a, "approve")
      store.addVerdict({ ticket_id: b, session_id: "judge2", at: now + 1, verdict: "reject", overall: 0, confidence: "low", payload: {} })
      expect(() => grade(store, config, now + 2, b, "reject")).toThrow()
      expect(finishAudit(store, config, now + 2)).toBe(1)
      expect(store.db.query("SELECT sample FROM audits").get()).toEqual({ sample: 1 })
      expect(store.labels()).toHaveLength(1)
    } finally { store.close() }
  })

  test("a grade cannot attach an old judgment to a new action or work in progress", () => {
    const store = new Store(":memory:")
    try {
      const a = add(store)
      const b = add(store)
      const c = add(store)
      grade(store, config, now, a, "approve")
      store.db.run("UPDATE tickets SET action = 'code.branch' WHERE id = ?", [b])
      store.db.run("UPDATE tickets SET state = 'in_progress' WHERE id = ?", [c])
      expect(() => grade(store, config, now, b, "approve")).toThrow()
      expect(() => grade(store, config, now, c, "approve")).toThrow()
      expect(finishAudit(store, config, now)).toBe(1)
      expect(store.labels("code.branch")).toHaveLength(0)
    } finally { store.close() }
  })

  test("a demotion needs fresh evidence and a clean window to regain only the original tier", async () => {
    const root = mkdtempSync(join(tmpdir(), "holdco-restore-"))
    roots.push(root)
    mkdirSync(join(root, "control"))
    writeControl(root, [])
    const store = new Store(":memory:")
    let time = now
    let writes = 0
    const ctx = { root, store, now: () => time, config: () => config, saveConfig: () => { writes++ } }
    const approve = () => act(ctx, { kind: "promote", action })
    const evidence = () => {
      for (let i = 0; i < config.policy.graduation.samples; i++) {
        const id = add(store, time)
        store.addLabel(store.ticket(id)!, store.verdictFor(id)!, "approve", time)
      }
    }
    try {
      evidence()
      store.demote(action, "COO missed a violation", ++time)
      store.inboxAdd("canary_approved", null, { action }, time)
      await expect(approve()).rejects.toThrow("labeled samples")
      time += week
      evidence()
      await expect(approve()).rejects.toThrow("missed canary")
      time += 12 * week
      expect(await approve()).toMatchObject({ from: "T3", to: "T2" })
      expect(writes).toBe(0)
      expect(store.demotions(action)).toBe(0)
      await expect(approve()).rejects.toThrow("labeled samples")
    } finally { store.close() }
  })

  test("promotion rechecks evidence and the freeze without consuming a refused inbox decision", async () => {
    const root = mkdtempSync(join(tmpdir(), "holdco-promotion-"))
    roots.push(root)
    mkdirSync(join(root, "control"))
    writeControl(root, [])
    const store = new Store(":memory:")
    let current = config
    const ctx = { root, store, now: () => now, config: () => current, saveConfig: (next: CompanyConfig) => { current = next } }
    const id = store.inboxAdd("graduation", null, { action, to: "T1" }, now)
    const approve = () => act(ctx, { kind: "inbox", id, decision: "approved" })
    try {
      await expect(approve()).rejects.toThrow("labeled samples")
      expect(store.inboxItem(id)?.status).toBe("open")
      for (let i = 0; i < config.policy.graduation.samples; i++) {
        const id = add(store)
        store.addLabel(store.ticket(id)!, store.verdictFor(id)!, "approve", now)
      }
      raise(root, "L3", "*", "pause", now)
      await expect(approve()).rejects.toThrow("frozen")
      await expect(act(ctx, { kind: "promote", action })).rejects.toThrow("frozen")
      expect(store.inboxItem(id)?.status).toBe("open")
      expect(current).toBe(config)
      clear(root, "L3", "*")
      const old = store.inboxAdd("graduation", null, { action, to: "T0" }, now)
      await expect(act(ctx, { kind: "inbox", id: old, decision: "approved" })).rejects.toThrow("stale")
      await expect(act({ ...ctx, saveConfig: () => { throw new Error("write failed") } }, { kind: "inbox", id, decision: "approved" })).rejects.toThrow("write failed")
      expect(store.inboxItem(id)?.status).toBe("open")
      expect(await approve()).toMatchObject({ from: "T2", to: "T1" })
      expect(current.actions.find((a) => a.id === action)?.tier).toBe("T1")
      expect(store.inboxItem(id)?.status).toBe("approved")
      expect(store.inboxItem(old)?.status).toBe("rejected")
    } finally { store.close() }
  })
})

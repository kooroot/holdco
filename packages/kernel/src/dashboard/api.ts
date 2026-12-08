/**
 * The Operator's dashboard, data side: one snapshot of everything the Operator checks, a ticket's
 * full record with its diff, the blind audit sample, and the actions the Operator may take. Every
 * action here is the same operation the CLI performs; the dashboard is a second front for it.
 */
import { readSessionEvents } from "../supervisor/journal.ts"
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import * as NodePath from "node:path"
import { Exit, Schema } from "effect"
import { assignmentFor, CompanyConfig, type EngineId, type RoleKind, ROLE_KINDS, type Tier } from "../config/company.ts"
import { budgetMode, durationMs } from "../config/company.ts"
import { codexClientGap, codexModels, formatAssignment, parseAssignment, withTablePrice } from "../config/models.ts"
import { checkLatest, ClientError, type ClientDeps, type ClientState, clientState, liveClientDeps, readLatest, revertClient, updateClient, updateFor } from "../engine/client.ts"
import { addProject, openTicketsFor, parseVerify, type ProjectClass, ProjectError, removeProject, renderVerify, setProject, setShares } from "../config/projects.ts"
import { graduationCheck } from "../policy/graduation.ts"
import type { Level } from "../schema/interrupts.ts"
import { type ChatRow, statementHash, Store, type Ticket } from "../store/store.ts"
import { clear as clearInterrupt, raise as raiseInterrupt, readControl } from "../supervisor/control.ts"
import { OUTCOME_UNKNOWN, undoAction } from "../supervisor/executors.ts"
import { latestReleaseTag } from "../supervisor/org.ts"
import { idleWakeMs, Supervisor, WORK_WAKE_MS } from "../supervisor/supervisor.ts"
import { defaultBranch } from "../supervisor/worktrees.ts"
import { aheadOfWeek, quotaPolicy, quotaVerdict, readQuota } from "../supervisor/quota.ts"
import { type Breaker, clearBreaker, readBreaker, tripped } from "../supervisor/breaker.ts"
import { translationsFor } from "../supervisor/i18n.ts"
import { resolveProposal, type StoredProposal } from "../supervisor/ask.ts"
import { buildLabel, pendingRestart } from "../config/build.ts"
import { allProgress, type ProjectProgress } from "../supervisor/roadmap.ts"

const faultRow = (b: Breaker | undefined) => (tripped(b) ? { kind: b.kind, detail: b.detail, since: b.since, until: b.until, strikes: b.strikes } : null)
const DAY = 86_400_000

export class ActionError extends Error {}

export interface DashboardContext {
  readonly root: string
  readonly config: () => CompanyConfig
  readonly store: Store
  readonly now: () => number
  /** The live supervisor when the dashboard runs inside `holdco supervise`; releases go through it. */
  readonly supervisor?: Supervisor
  /** Writes `company.yaml` and commits (promotions). */
  readonly saveConfig: (config: CompanyConfig, message: string) => void
  /** D82: who answers the Operator's chat. Defaults to the supervisor; tests pass their own. */
  readonly assistant?: Assistant
  /** The Codex client version this company runs; read from its node_modules when not given. */
  readonly codexClient?: () => string | undefined
  /** How engine clients are looked up, installed and verified (engine/client.ts); tests pass their own. */
  readonly clientDeps?: ClientDeps
}

export interface Assistant {
  ask(text: string, channel: string): { id: number; done: Promise<ChatRow> }
}

/** A milestone id the Operator picked for a ticket: it must be on that ticket's project's roadmap. */
const milestoneFor = (store: Store, id: number | null | undefined, project: string | null): number | null => {
  if (id === undefined || id === null) return null
  const m = store.milestone(id)
  if (!m || m.project !== project) throw new ActionError(`milestone ${id} is not on ${project ?? "this ticket's project"}'s roadmap`)
  return m.id
}

/** D82: the chat thread after message `after`, and whether an answer is still being written. */
export const chat = (ctx: DashboardContext, after: number): { messages: Array<ChatRow & { proposals: ReadonlyArray<StoredProposal> }>; busy: boolean; available: boolean; epoch: number } => {
  const epoch = Number(ctx.store.getMeta("chat:epoch") ?? 0)
  const messages = ctx.store.chatSince(Math.max(after, epoch), 200) as Array<ChatRow & { proposals: ReadonlyArray<StoredProposal> }>
  return { messages, busy: ctx.store.chatSince(epoch, 400).some((m) => m.status === "pending"), available: (ctx.assistant ?? ctx.supervisor) !== undefined, epoch }
}

const supervisorAlive = (root: string): { alive: boolean; pid: number } => {
  const lock = NodePath.join(root, ".holdco", "supervisor.pid")
  try {
    const pid = Number(readFileSync(lock, "utf8"))
    return { alive: pid > 0 && spawnSync("kill", ["-0", String(pid)]).status === 0, pid }
  } catch {
    return { alive: false, pid: 0 }
  }
}

const monthStart = (config: CompanyConfig, now: number): number => {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: config.company.timezone, year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", hour12: false }).formatToParts(new Date(now))
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0)
  const local = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour") % 24, get("minute"))
  const offset = Math.round((local - now) / 900_000) * 900_000
  return Date.UTC(get("year"), get("month") - 1, 1) - offset
}

/** Each engine's client for a company, read from disk once and again after an update or a revert. */
const clientCache = new Map<string, Partial<Record<EngineId, ClientState>>>()
const clientOfEngine = (ctx: DashboardContext, id: EngineId): ClientState => {
  const cached = clientCache.get(ctx.root) ?? {}
  if (!cached[id]) { cached[id] = clientState(ctx.root, id); clientCache.set(ctx.root, cached) }
  return cached[id] as ClientState
}
/** The Codex client version this company runs: what decides which Codex models can be assigned. */
const clientOf = (ctx: DashboardContext): string | undefined => (ctx.codexClient ? ctx.codexClient() : clientOfEngine(ctx, "codex").version)

const projectRepo = (ctx: DashboardContext, t: Pick<Ticket, "project">): string => {
  const p = ctx.config().projects.find((x) => x.id === t.project)
  return p ? (NodePath.isAbsolute(p.path) ? p.path : NodePath.resolve(ctx.root, p.path)) : ctx.root
}

/** The blind sample: recent verdicts the Operator has not graded, low-confidence first. */
export const auditSample = (ctx: DashboardContext): Array<Ticket> => {
  const now = ctx.now()
  const labeled = ctx.store.labeledTicketIds()
  const since = now - 14 * DAY
  const cands = ctx.store.allTickets().filter((t) => t.updated_at >= since && ctx.store.verdictFor(t.id) && !labeled.has(t.id))
  const low = cands.filter((t) => ctx.store.verdictFor(t.id)?.confidence === "low")
  return [...low, ...cands.filter((t) => !low.includes(t))].slice(0, ctx.config().policy.audit.weekly_sample)
}

export const snapshot = (ctx: DashboardContext) => {
  const config = ctx.config()
  const store = ctx.store
  const now = ctx.now()
  const month = monthStart(config, now)
  const sup = supervisorAlive(ctx.root)
  let release = "r0"
  try {
    release = latestReleaseTag(ctx.root)
  } catch {}
  const interrupts = (() => {
    try {
      return readControl(ctx.root)
    } catch {
      return []
    }
  })()
  const timeout = durationMs(config.policy.inbox.timeout)
  const inbox = store.inboxOpen().map((i) => {
    const t = i.ticket_id ? store.ticket(i.ticket_id) : undefined
    const v = i.ticket_id ? store.verdictFor(i.ticket_id) : undefined
    const p = i.ticket_id ? store.proposal(i.ticket_id) : undefined
    const expiresAt = ["issue", "graduation", "manual_action"].includes(i.kind) ? null : i.created_at + timeout
    return { ...i, expires_at: expiresAt, ticket: t ? { id: t.id, title: t.title, department: t.department, project: t.project, action: t.action, branch: t.branch, goal: t.goal, state: t.state } : null, verdict: v ? { verdict: v.verdict, overall: v.overall, confidence: v.confidence, summary: (JSON.parse(v.payload) as { summary?: string }).summary ?? "" } : null, proposal: p?.proposal ?? null, review: p?.review ?? null }
  })
  const progress = new Map(allProgress(store, config).map((g) => [g.project, g]))
  const tickets = store.allTickets().map((t) => ({ ...t, verdict: store.verdictFor(t.id)?.verdict ?? null, cost: store.sessionsForTicket(t.id).reduce((a, s) => a + s.cost_usd, 0) }))
  const running = store.openSessions().map((s) => ({ id: s.id, ticket_id: s.ticket_id, role: s.role, kind: s.kind, engine: s.engine, model: s.model, started_at: s.started_at }))
  const recentSessions = store.allSessionsSince(now - 7 * DAY).slice(-50).reverse()
  const spentMonth = store.spentAll(month)
  const spentByProject: Record<string, number> = Object.fromEntries(store.spentByProject(month).map((r) => [r.project ?? "", r.usd]))
  const shares = Object.entries(config.budget.shares).map(([department, share]) => {
    const cap = share * config.budget.monthly_usd
    const used = store.spent(department, month)
    // D81: advisory budgets compare each department's slice of actual spend with its share; metered ones compare spend with the cap
    return { department, share, cap, used, ratio: cap > 0 ? used / cap : 0, actual: spentMonth > 0 ? used / spentMonth : 0 }
  })
  const dailySpend = Array.from({ length: 14 }, (_, i) => {
    const dayStart = now - (13 - i) * DAY
    return { day: new Date(dayStart).toISOString().slice(5, 10), usd: store.spentAll(dayStart) - store.spentAll(dayStart + DAY) }
  })
  const labels = store.labels()
  const sample = auditSample(ctx)
  // What every open ticket waits on, and when that is expected to move — the answer to "what is it doing?"
  const lastCeo = Number(store.getMeta("job:ceo") ?? 0)
  const ceoCycleMs = durationMs(config.policy.executive.ceo_cycle)
  const nextCeo = (changedAt: number): number | null => {
    if (config.modules.executive === "none") return null
    if (changedAt > lastCeo) return Math.max(now, lastCeo + WORK_WAKE_MS) // the wake-on-work rule
    return lastCeo + ceoCycleMs
  }
  const waiting = store.ticketsIn(["new", "triaged", "in_progress", "ready_for_verification", "verified", "awaiting_approval", "rejected", "blocked"]).map((t) => {
    const live = running.find((r) => r.ticket_id === t.id)
    const stallRaw = store.getMeta(`stall:${t.id}`)
    const stall = stallRaw ? (JSON.parse(stallRaw) as { since: number; reason: string; owner: "operator" | "kernel" }) : null
    const w = (on: string, eta: number | null = null, detail: string | null = null) => ({ ticket_id: t.id, title: t.title, state: t.state, on, eta, detail, stall: stall && stall.owner === "kernel" ? { since: stall.since, reason: stall.reason } : null })
    if (live) return w("session", null, live.role)
    if (t.project && ["triaged", "rejected", "ready_for_verification"].includes(t.state) && config.projects.find((p) => p.id === t.project)?.paused) return w("project_paused", null, t.project)
    if (t.not_before !== null && t.not_before > now && ["triaged", "rejected", "ready_for_verification"].includes(t.state)) return w("retry", t.not_before, `attempt ${t.attempts + 1}`) // D94
    // D98: the engine this ticket's next session runs on is waiting out a fault
    if (["triaged", "rejected", "ready_for_verification"].includes(t.state)) {
      const kind = t.state === "ready_for_verification" ? "verification" : t.department === "improvement" ? "improvement" : "senior"
      const b = readBreaker(store, assignmentFor(config, kind, kind === "senior" ? t.department : undefined).engine)
      if (tripped(b) && b.until > now) return w(`engine_${b.kind}`, b.until, b.engine)
    }
    switch (t.state) {
      case "new": return w("ceo_triage", nextCeo(t.updated_at))
      case "triaged": case "rejected": {
        const hold = store.holdOf(t) // D88
        return hold ? w(hold.on, null, hold.tickets.join(", ")) : w("senior_slot")
      }
      case "in_progress": return w("lease", t.lease_expires, t.lease_holder)
      case "ready_for_verification": return w("verification_slot")
      case "verified": return w("kernel")
      case "awaiting_approval":
        if (t.approval_stage === "needs_proposal") return w("ceo_proposal", nextCeo(t.updated_at))
        if (t.approval_stage === "needs_review") return w("coo_review")
        return w("operator", inboxExpiry(t.id))
      case "blocked": return w("operator", inboxExpiry(t.id))
      default: return w("kernel")
    }
  })
  function inboxExpiry(ticketId: string): number | null { const item = store.inboxOpen().find((i) => i.ticket_id === ticketId); return item ? item.created_at + timeout : null }
  const lastAudit = store.lastAuditAt() ?? null
  const quality = config.actions.map((a) => {
    const ls = store.labels(a.id)
    const agreed = ls.filter((l) => l.agreement === 1).length
    const demotions = store.demotions(a.id)
    const g = graduationCheck(config, a.id, { labels: ls.map((l) => ({ agreement: l.agreement === 1, at: l.at })), rollbacks: store.rollbacksSince(a.id, now - 90 * DAY), canaryMisses: demotions, frozen: interrupts.some((i) => i.level === "L3") })
    const order: ReadonlyArray<Tier> = ["T0", "T1", "T2", "T3"]
    const effective = order[Math.min(3, order.indexOf(a.tier) + demotions)] as Tier
    return { id: a.id, department: a.department, tier: a.tier, effective, graduation: a.graduation, labels: ls.length, agreement: ls.length ? agreed / ls.length : null, demotions, eligible: g.eligible, proposedTier: g.proposedTier ?? null, reasons: g.reasons, verdicts: store.verdictsSince(now - 30 * DAY).filter((v) => store.ticket(v.ticket_id)?.action === a.id).length }
  })
  const candidate = store.candidate()
  const candidateView = candidate
    ? (() => {
        const onCandidate = store.sessionsOnRelease(candidate.tag, candidate.at)
        const onRelease = store.sessionsOnRelease(release, candidate.at)
        const rate = (sessions: ReadonlyArray<{ ticket_id: string }>) => {
          const ids = new Set(sessions.map((s) => s.ticket_id))
          const vs = store.verdictsSince(candidate.at).filter((v) => ids.has(v.ticket_id))
          return vs.length === 0 ? null : vs.filter((v) => v.verdict === "reject").length / vs.length
        }
        return { ...candidate, replay: store.getMeta(`replay:${candidate.tag}`) ?? null, replays: store.replays(candidate.tag), canary_sessions: onCandidate.length, canary_reject_rate: rate(onCandidate), baseline_sessions: onRelease.length, baseline_reject_rate: rate(onRelease) }
      })()
    : null
  const releases = store.db.query<{ tag: string; at: number; watch_until: number; changes: string; status: string; promoted_to: string | null }, []>("SELECT tag, at, watch_until, changes, status, promoted_to FROM releases ORDER BY at DESC LIMIT 20").all()
  const byId = new Map(tickets.map((t) => [t.id, t]))
  const activity = store.recentEvents(40).map((e) => ({ ...e, title: byId.get(e.ticket_id)?.title ?? e.ticket_id }))
  const done24h = tickets.filter((t) => t.state === "done" && t.updated_at >= now - DAY)
  const ticketsByDept = Object.fromEntries(config.modules.departments.map((d) => [d, tickets.filter((t) => t.department === d && !["done", "declined", "rolled_back"].includes(t.state)).length]))
  const org = {
    executive: config.modules.executive,
    improvement: config.modules.improvement.enabled,
    juniors: config.modules.juniors.enabled,
    departments: config.modules.departments.map((d) => ({ id: d, share: config.budget.shares[d] ?? 0, open: ticketsByDept[d] ?? 0, senior: formatAssignment(assignmentFor(config, "senior", d)), running: running.filter((r) => r.kind !== "verification" && r.kind !== "ceo" && r.kind !== "coo" && store.ticket(r.ticket_id)?.department === d).length, actions: config.actions.filter((a) => a.department === d).map((a) => a.id) })),
    roles: Object.fromEntries(ROLE_KINDS.filter((k) => config.roles[k]).map((k) => [k, formatAssignment(config.roles[k]!)])),
    by_department: Object.fromEntries(Object.entries(config.roles.by_department ?? {}).map(([d, a]) => [d, formatAssignment(a)])),
    engines: Object.keys(config.engines),
    models: Object.fromEntries(Object.entries(config.engines).map(([id, e]) => [id, id === "codex" ? codexModels((e as { prices?: Record<string, unknown> }).prices ?? {}) : ["opus", "sonnet", "haiku", "fable"]])),
    // a model the installed Codex client is too old for is listed with the reason, and refused on choosing it
    unavailable: config.engines.codex ? Object.fromEntries(codexModels(config.engines.codex.prices).flatMap((m) => { const gap = codexClientGap(m, clientOf(ctx)); return gap === undefined ? [] : [[`codex:${m}`, gap]] })) : {},
  }
  const latest = readLatest(ctx.root)
  const engine_clients = {
    checked_at: latest?.checked_at ?? null,
    rows: (Object.keys(config.engines) as Array<EngineId>).map((id) => {
      const c = clientOfEngine(ctx, id)
      return { engine: id, package: c.package, version: c.version ?? null, from: c.from, shipped: c.shipped ?? null, unverified: c.unverified ?? null, latest: latest?.latest[id] ?? null, update: updateFor(c, latest) ?? null, error: latest?.errors[id] ?? null, fault: faultRow(readBreaker(store, id)) }
    }),
  }
  const strategyPath = NodePath.join(ctx.root, "governance", "strategy.md")
  const settings = {
    strategy: existsSync(strategyPath) ? readFileSync(strategyPath, "utf8") : "",
    budget: { monthly_usd: config.budget.monthly_usd, session_max_usd: config.budget.session_max_usd },
    inbox: config.policy.inbox,
    audit_weekly_sample: config.policy.audit.weekly_sample,
    runtime: { tick: config.runtime.tick, max_concurrent_sessions: config.runtime.max_concurrent_sessions, max_attempts: config.runtime.max_attempts },
    actions: config.actions.map((a) => ({ id: a.id, department: a.department, tier: a.tier })),
  }
  const actions = store.db.query<{ id: number; at: number; ticket_id: string | null; action: string; effective_tier: string; rolled_back: number; undo: string }, []>("SELECT id, at, ticket_id, action, effective_tier, rolled_back, undo FROM action_log ORDER BY at DESC LIMIT 30").all().map((a) => ({ ...a, undoable: (() => { try { return Object.keys(JSON.parse(a.undo) as object).length > 0 } catch { return false } })() }))
  return {
    now,
    company: { name: config.company.name, mission: config.company.mission, timezone: config.company.timezone, language: config.company.language ?? "en", preset: undefined },
    translations: translationsFor(store, config.company.language ?? "en", [
      ...[...progress.values()].flatMap((g) => [g.status?.text, ...g.milestones.flatMap((m) => [m.title, m.detail])]),
      ...tickets.flatMap((t) => [t.title, t.goal, t.note]),
      ...inbox.flatMap((i) => [String(i.payload["title"] ?? ""), String(i.payload["note"] ?? ""), String(i.payload["why_now"] ?? "")]),
      ...activity.map((e) => e.note),
      ...waiting.map((w) => w.title),
      ...done24h.map((t) => t.title),
      ...sample.map((t) => t.title),
    ]),
    supervisor: { alive: sup.alive, pid: sup.pid, release, candidate: candidate?.tag ?? null, boot_at: Number(store.getMeta("boot_at") ?? 0) || null, build: buildLabel(), restart_pending: pendingRestart() ?? null },
    interrupts,
    roles: Object.fromEntries(Object.entries(config.roles).filter(([k]) => k !== "by_department").map(([k, v]) => [k, v])),
    departments: config.modules.departments,
    executive: config.modules.executive,
    quotas: (Object.keys(config.engines) as Array<"claude" | "codex">).flatMap((id) => {
      const q = readQuota(store, id)
      if (!q) return []
      const v = quotaVerdict(q, quotaPolicy(config), now)
      return [{ engine: q.engine, plan: q.plan, fetched_at: q.fetched_at, source: q.source, error: q.error ?? null, windows: q.windows.map((w) => ({ id: w.id, label: w.label, used_pct: w.used_pct, resets_at: w.resets_at, ahead: w.id === "7d" ? aheadOfWeek(q, now) : null })), verdict: { kind: v.kind, reason: v.kind === "ok" ? null : v.reason } }]
    }),
    projects: config.projects.map((p) => ({
      id: p.id, path: p.path, class: p.class, share: p.share, merge: p.merge ?? "local", verify: p.verify ? [...p.verify] : null, verify_text: renderVerify(p.verify), kill_criteria: p.kill_criteria ?? null, min_tier: p.min_tier ?? null, paused: p.paused === true, progress: progress.get(p.id) as ProjectProgress,
      waiting_operator: inbox.filter((i) => i.ticket?.project === p.id).length,
      spent_month: spentByProject[p.id] ?? 0, cap_month: p.share * config.budget.monthly_usd, capped: budgetMode(config) === "metered" && (config.budget.project_shares ?? "hard") === "hard" && p.share * config.budget.monthly_usd - (spentByProject[p.id] ?? 0) < 0.05, open: openTicketsFor(store, p.id).length, running: running.filter((r) => store.ticket(r.ticket_id)?.project === p.id).length, exists: existsSync(NodePath.join(ctx.root, p.path, ".git")),
    })),
    inbox,
    inbox_timeout_ms: timeout,
    tickets,
    running,
    sessions: recentSessions,
    budget: { mode: budgetMode(config), monthly: config.budget.monthly_usd, session_max: config.budget.session_max_usd, spent_month: spentMonth, spent_today: store.spentAll(now - DAY), shares, daily: dailySpend },
    audit: { weekly_sample: config.policy.audit.weekly_sample, sample: sample.map((t) => ({ id: t.id, title: t.title, department: t.department, action: t.action, branch: t.branch, confidence: store.verdictFor(t.id)?.confidence ?? null })), labels_total: labels.length, agreement: labels.length ? labels.filter((l) => l.agreement === 1).length / labels.length : null, last_audit_at: lastAudit, due: lastAudit === null || now - lastAudit > 7 * DAY, freeze_after_missed: config.policy.audit.freeze_after_missed, recent_labels: store.labelRows().slice(0, 20) },
    quality,
    graduation_policy: config.policy.graduation,
    release_policy: config.policy.release,
    candidate: candidateView,
    releases,
    actions,
    activity,
    done_24h: done24h.map((t) => ({ id: t.id, title: t.title, department: t.department, cost: t.cost })),
    waiting,
    // When the CEO next runs: its cycle, or — with nothing open — the idle wake (backoff from 5 min), whichever is first.
    next_ceo_at: config.modules.executive === "none" ? null : waiting.length === 0 && running.length === 0 ? Math.min(lastCeo + ceoCycleMs, lastCeo + idleWakeMs(Number(store.getMeta("ceo_idle_streak") ?? 0))) : lastCeo + ceoCycleMs,
    org,
    engine_clients,
    settings,
  }
}

/** Files a branch changed versus its base, and one file's content at the branch head (the deliverables viewer). */
/** The live feed: the session's journal after line `after`, with its current status from the store. */
export const sessionEvents = (ctx: DashboardContext, id: string, after: number) => {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new ActionError("not a session id")
  const row = ctx.store.session(id)
  if (!row) throw new ActionError(`no session ${id}`)
  const promptFile = NodePath.join(ctx.root, ".holdco", "sessions", id, "prompt.md")
  return { session_id: id, running: row.ended_at === null, status: row.status ?? null, cost_usd: row.cost_usd, events: readSessionEvents(ctx.root, id, after), prompt: after < 0 && existsSync(promptFile) ? readFileSync(promptFile, "utf8").slice(0, 200_000) : null }
}

export const ticketFiles = (ctx: DashboardContext, id: string): { base: string; files: Array<{ path: string; status: string }> } => {
  const t = ctx.store.ticket(id)
  if (!t?.branch) return { base: "", files: [] }
  const repo = projectRepo(ctx, t)
  const base = t.department === "improvement" ? latestReleaseTag(ctx.root) : defaultBranch(repo)
  const r = spawnSync("git", ["diff", "--name-status", `${base}...${t.branch}`], { cwd: repo, encoding: "utf8" })
  const files = r.status === 0 ? r.stdout.split("\n").filter(Boolean).map((l) => { const [status, ...rest] = l.split("\t"); return { status: status ?? "M", path: rest.at(-1) ?? "" } }) : []
  return { base, files }
}
export const ticketFile = (ctx: DashboardContext, id: string, path: string): { path: string; content: string; truncated: boolean; binary: boolean } => {
  const t = ctx.store.ticket(id)
  if (!t?.branch) throw new ActionError("no branch")
  if (path.includes("..") || path.startsWith("/")) throw new ActionError("bad path")
  const repo = projectRepo(ctx, t)
  const r = spawnSync("git", ["show", `${t.branch}:${path}`], { cwd: repo, maxBuffer: 8 * 1024 * 1024 })
  if (r.status !== 0) throw new ActionError(`cannot read ${path} at ${t.branch}`)
  const buf = r.stdout
  const binary = buf.subarray(0, 8000).includes(0)
  const text = binary ? "" : buf.toString("utf8")
  const limit = 300_000
  return { path, content: text.slice(0, limit), truncated: text.length > limit, binary }
}

const diffOf = (ctx: DashboardContext, t: Ticket): { base: string; stat: string; patch: string; truncated: boolean } | null => {
  if (!t.branch) return null
  const repo = projectRepo(ctx, t)
  let base: string
  try {
    base = t.department === "improvement" ? latestReleaseTag(ctx.root) : defaultBranch(repo)
  } catch {
    return null
  }
  const stat = spawnSync("git", ["diff", "--stat", `${base}...${t.branch}`], { cwd: repo, encoding: "utf8" })
  if (stat.status !== 0) return null
  const patch = spawnSync("git", ["diff", `${base}...${t.branch}`], { cwd: repo, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 })
  const text = patch.stdout ?? ""
  const limit = 400_000
  return { base, stat: stat.stdout.trim(), patch: text.length > limit ? text.slice(0, limit) : text, truncated: text.length > limit }
}

/** One ticket in full: record, events, sessions, verdict, proposal, diff. For the audit, the verdict is withheld until graded. */
export const ticketDetail = (ctx: DashboardContext, id: string, opts: { blind?: boolean } = {}) => {
  const t = ctx.store.ticket(id)
  if (!t) throw new ActionError(`ticket ${id} not found`)
  const v = ctx.store.verdictFor(id)
  const graded = ctx.store.labeledTicketIds().has(id)
  const reveal = !opts.blind || graded
  return {
    ticket: t,
    events: ctx.store.events(id),
    sessions: ctx.store.sessionsForTicket(id).map((s) => ({ ...s, report: s.report ? (JSON.parse(s.report) as unknown) : null })),
    verdict: v && reveal ? { ...v, payload: JSON.parse(v.payload) as unknown } : null,
    verdict_hidden: Boolean(v) && !reveal,
    proposal: (() => { const p = ctx.store.proposal(id); return p ? { ...p, review: p.review ?? null } : null })(), // JSON has no undefined: a proposal without a review yet carries null
    label: ctx.store.labelRows().find((l) => l.ticket_id === id) ?? null,
    comments: ctx.store.comments(id),
    statement: statementHash(t),
    check_runs: ctx.store.checkRuns(id).map(({ ticket_id: _t, tail: _o, ...r }) => r),
    diff: diffOf(ctx, t),
    cost: ctx.store.sessionsForTicket(id).reduce((a, s) => a + s.cost_usd, 0),
    translations: translationsFor(ctx.store, ctx.config().company.language ?? "en", [t.title, t.goal, t.why, t.note, ...t.done_criteria, ...ctx.store.events(id).map((e) => e.note), ...ctx.store.comments(id).map((c) => c.body), v && reveal ? (JSON.parse(v.payload) as { summary?: string }).summary : null]),
  }
}

// ── actions ───────────────────────────────────────────────────────────────

const ephemeralSupervisor = (ctx: DashboardContext) =>
  new Supervisor({ companyRoot: ctx.root, config: ctx.config(), engines: new Map(), store: ctx.store, now: ctx.now, notifier: { send: async () => {}, heartbeat: async () => {} }, log: () => {} })

export type Action =
  | { kind: "inbox"; id: number; decision: "approved" | "rejected"; note?: string }
  | { kind: "unblock"; id: string; note: string }
  | { kind: "decline"; id: string; note?: string }
  | { kind: "grade"; id: string; verdict: "approve" | "reject"; note?: string }
  | { kind: "audit_done" }
  | { kind: "improve_now" }
  | { kind: "project_pause"; id: string; paused: boolean }
  | { kind: "milestone_add"; project: string; title: string; detail?: string }
  | { kind: "milestone_edit"; id: number; title?: string; detail?: string; status?: "open" | "done" | "dropped" }
  | { kind: "milestone_move"; id: number; dir: -1 | 1 }
  | { kind: "roadmap_now"; project?: string }
  | { kind: "ask"; text: string; channel?: string }
  | { kind: "ask_resolve"; id: number; index: number; apply: boolean }
  | { kind: "ask_reset" }
  | { kind: "interrupt"; level: Level; target: string; reason: string }
  | { kind: "resume"; level: Level; target: string }
  | { kind: "release"; note?: string }
  | { kind: "withdraw"; note?: string }
  | { kind: "rollback"; id: number; note?: string }
  | { kind: "promote"; action: string }
  | { kind: "ticket_create"; department: string; title: string; goal?: string; why?: string; criteria?: ReadonlyArray<string>; project?: string | null; action?: string | null; priority?: number; milestone?: number | null }
  | { kind: "ticket_edit"; milestone?: number | null; id: string; title?: string; goal?: string; why?: string; criteria?: ReadonlyArray<string>; priority?: number; action?: string | null; project?: string | null; department?: string }
  | { kind: "comment"; id: string; body: string }
  | { kind: "role_set"; role: string; assignment: string }
  | { kind: "engine_check" }
  | { kind: "engine_update"; engine: EngineId; version?: string }
  | { kind: "engine_revert"; engine: EngineId }
  | { kind: "engine_resume"; engine: EngineId }
  | { kind: "project_add"; path: string; id?: string; class?: ProjectClass; share?: number; verify?: string; create?: boolean }
  | { kind: "project_set"; id: string; share?: number; class?: ProjectClass; verify?: string; kill_criteria?: string | null; min_tier?: Tier | null }
  | { kind: "project_shares"; shares: Readonly<Record<string, number>> }
  | { kind: "project_remove"; id: string; force?: boolean }
  | { kind: "settings"; strategy?: string; budget?: { monthly_usd?: number; session_max_usd?: number }; inbox?: { timeout?: string; batch_at?: string }; audit_weekly_sample?: number; runtime?: { max_concurrent_sessions?: number; max_attempts?: number } }

export const act = async (ctx: DashboardContext, a: Action): Promise<Record<string, unknown>> => {
  const now = ctx.now()
  const store = ctx.store
  switch (a.kind) {
    case "inbox": {
      const item = store.inboxItem(a.id)
      if (!item || item.status !== "open") throw new ActionError(`inbox #${a.id} is not open`)
      // D85: an unknown outcome is decided and its ticket settled together (approve = done, reject = declined), never re-run
      if (store.isUnknownOutcomeItem(item)) {
        try { store.decideUnknownOutcome(a.id, a.decision, a.note ?? (a.decision === "approved" ? "recovery verified by the Operator" : "declined from the dashboard"), now) } catch (e) { throw new ActionError(e instanceof Error ? e.message : String(e)) }
        return { ok: true }
      }
      if (!store.inboxDecide(a.id, a.decision, a.note ?? (a.decision === "approved" ? "approved from the dashboard" : "rejected from the dashboard"), now)) throw new ActionError(`inbox #${a.id} was decided by someone else`)
      if ((item.kind === "blocked" || item.kind === "triage") && item.ticket_id) {
        const t = store.ticket(item.ticket_id)
        if (t && (t.state === "blocked" || t.state === "new")) store.transition(t.id, a.decision === "approved" ? "triaged" : "declined", "operator", a.note ?? `${a.decision} from the dashboard`, now, a.decision === "approved" ? {} : { end_kind: t.end_kind ?? "rejected" })
      }
      if (item.kind === "graduation" && a.decision === "approved" && typeof item.payload["action"] === "string") return act(ctx, { kind: "promote", action: item.payload["action"] })
      if (item.kind === "recovery" && item.ticket_id) {
        // D68: the action ran but its postcheck failed. Approve = you verified the effect is fine → the ticket is
        // done; reject = roll it back with the undo the kernel preserved (the latest action logged for the ticket).
        const t = store.ticket(item.ticket_id)
        if (t && t.state === "blocked") {
          if (a.decision === "approved") store.transition(t.id, "done", "operator", a.note ?? "recovery verified by the Operator", now)
          else {
            // the item names its action-log row (D85); older items fall back to the ticket's latest row
            const named = typeof item.payload["action_log"] === "number" ? store.actionLog(item.payload["action_log"]) : undefined
            const last = named ?? store.actionsSince(0).filter((x) => x.ticket_id === t.id).sort((x, y) => y.at - x.at || y.id - x.id)[0]
            const log = last ? store.actionLog(last.id) : undefined
            const undoable = (() => { try { return log !== undefined && !log.rolled_back && Object.keys(JSON.parse(log.undo) as object).length > 0 } catch { return false } })()
            if (log && undoable) {
              let r: Record<string, unknown>
              try { r = await act(ctx, { kind: "rollback", id: log.id, note: a.note ?? "rolled back from the recovery item" }) } catch (e) {
                // the undo failed: the effect is still live, so the ticket stays blocked and the decision is put back in the inbox
                store.inboxAdd("recovery", t.id, { ...item.payload, note: `rollback failed: ${e instanceof ActionError ? e.message : String(e)} — fix it by hand, then approve (done) or reject (retry the undo)` }, now, "urgent")
                throw e
              }
              store.transition(t.id, "rolled_back", "operator", a.note ?? "rolled back after a failed postcheck", now)
              return r
            }
            store.transition(t.id, "declined", "operator", a.note ?? (t.note?.startsWith(OUTCOME_UNKNOWN) ? "declined: the outcome was unknown and nothing is re-run" : "declined after a failed postcheck (no undo available)"), now)
          }
        }
      }
      return { ok: true }
    }
    case "unblock": {
      const t = store.ticket(a.id)
      if (!t) throw new ActionError(`ticket ${a.id} not found`)
      if (t.state !== "blocked") throw new ActionError(`${a.id} is ${t.state}, not blocked`)
      store.transition(a.id, "triaged", "operator", a.note, now)
      return { ok: true }
    }
    case "decline": {
      store.transition(a.id, "declined", "operator", a.note ?? "declined from the dashboard", now)
      return { ok: true }
    }
    case "grade": {
      const t = store.ticket(a.id)
      const v = store.verdictFor(a.id)
      if (!t || !v) throw new ActionError("ticket or verdict not found")
      if (store.labeledTicketIds().has(a.id)) throw new ActionError(`${a.id} is already graded`)
      store.addLabel({ ticket_id: a.id, action: t.action, at: now, agreement: v.verdict === a.verdict, operator_verdict: a.verdict, ...(a.note ? { note: a.note } : {}) })
      return { ok: true, judge: v.verdict, agreement: v.verdict === a.verdict, summary: (JSON.parse(v.payload) as { summary?: string }).summary ?? "" }
    }
    case "improve_now": {
      if (!ctx.supervisor) throw new ActionError("the supervisor is not running in this process; use holdco improve --now")
      if (!ctx.config().modules.improvement.enabled) throw new ActionError("Improvement is off in company.yaml")
      ctx.supervisor.runImprovementNow(now)
      return { ok: true }
    }
    case "project_pause": {
      // D83: stop (or restart) new work on one project; what is running finishes
      const config = ctx.config()
      const cur = config.projects.find((p) => p.id === a.id)
      if (!cur) throw new ActionError(`no project '${a.id}'`)
      if ((cur.paused === true) === a.paused) return { ok: true }
      const { paused: _p, ...rest } = cur
      ctx.saveConfig({ ...config, projects: config.projects.map((p) => (p.id === a.id ? (a.paused ? { ...rest, paused: true } : rest) : p)) }, `project ${a.paused ? "pause" : "resume"} ${a.id}`)
      return { ok: true }
    }
    case "milestone_add": {
      if (!ctx.config().projects.some((p) => p.id === a.project)) throw new ActionError(`no project '${a.project}'`)
      const title = a.title.trim()
      if (!title) throw new ActionError("a milestone needs a title")
      return { ok: true, id: store.milestoneAdd({ project: a.project, title, detail: (a.detail ?? "").trim(), by: "operator", now }).id }
    }
    case "milestone_edit": {
      const m = store.milestone(a.id)
      if (!m) throw new ActionError(`no milestone ${a.id}`)
      if (a.title !== undefined && !a.title.trim()) throw new ActionError("a milestone needs a title")
      store.milestoneEdit(a.id, { ...(a.title !== undefined ? { title: a.title.trim() } : {}), ...(a.detail !== undefined ? { detail: a.detail.trim() } : {}), ...(a.status ? { status: a.status, ...(a.status === "done" && m.status !== "done" ? { evidence: "marked done by the Operator" } : {}) } : {}) }, now)
      return { ok: true }
    }
    case "milestone_move": {
      if (!store.milestone(a.id)) throw new ActionError(`no milestone ${a.id}`)
      store.milestoneMove(a.id, a.dir, now)
      return { ok: true }
    }
    case "roadmap_now": {
      // run the CEO now so it drafts or refreshes the roadmaps and statuses instead of waiting for its hour
      if (!ctx.supervisor) throw new ActionError("the CEO runs in the supervisor: holdco service start (or holdco supervise)")
      return { ok: true, started: ctx.supervisor.runCeoNow() }
    }
    case "ask": {
      const who = ctx.assistant ?? ctx.supervisor
      if (!who) throw new ActionError("questions are answered by the running supervisor: holdco service start (or holdco supervise)")
      return { ok: true, id: who.ask(a.text, a.channel ?? "dashboard").id }
    }
    case "ask_resolve": {
      const r = await resolveProposal(ctx, a.id, a.index, a.apply)
      return { ok: r.status !== "failed", status: r.status, result: r.result }
    }
    case "ask_reset": {
      const last = store.chatSince(0, 1).at(-1)?.id ?? 0
      store.setMeta("chat:epoch", String(last))
      return { ok: true }
    }
    case "audit_done": {
      store.recordAudit(now, ctx.config().policy.audit.weekly_sample)
      return { ok: true }
    }
    case "interrupt": {
      raiseInterrupt(ctx.root, a.level, a.target, a.reason, now)
      return { ok: true }
    }
    case "resume": {
      clearInterrupt(ctx.root, a.level, a.target)
      return { ok: true }
    }
    case "release": {
      const sup = ctx.supervisor ?? ephemeralSupervisor(ctx)
      const rc = store.candidate()
      const tag = sup.release(a.note ?? (rc ? `promoted ${rc.tag} from the dashboard` : "manual release from the dashboard"), now)
      if (!ctx.supervisor) await sup.stop()
      if (!tag) throw new ActionError("release failed")
      return { ok: true, tag }
    }
    case "withdraw": {
      if (!store.candidate()) throw new ActionError("no candidate release")
      const sup = ctx.supervisor ?? ephemeralSupervisor(ctx)
      sup.withdraw(a.note ?? "withdrawn from the dashboard", now)
      if (!ctx.supervisor) await sup.stop()
      return { ok: true }
    }
    case "rollback": {
      const log = store.actionLog(a.id)
      if (!log) throw new ActionError(`action-log ${a.id} not found`)
      if (log.rolled_back) throw new ActionError("already rolled back")
      const r = undoAction(JSON.parse(log.undo) as Record<string, unknown>, process.env)
      if (!r.ok) throw new ActionError(`rollback failed: ${r.error}`)
      store.markRolledBack(a.id)
      if (log.ticket_id) {
        const t = store.ticket(log.ticket_id)
        if (t?.state === "done") store.transition(t.id, "rolled_back", "operator", a.note ?? "rolled back from the dashboard", now)
        store.demote(log.action, "Operator rollback", now)
        store.createTicket({ department: t?.department ?? "engineering", title: `Follow up rollback of ${log.ticket_id}`, goal: `Understand why ${log.ticket_id} had to be rolled back and fix it`, why: a.note ?? "Operator rollback", done_criteria: ["root cause written in the ticket", "fix verified"], opened_by: "operator", project: t?.project ?? null, state: "triaged", now })
      }
      return { ok: true }
    }
    case "ticket_create": {
      const config = ctx.config()
      const title = a.title.trim()
      if (!title) throw new ActionError("a title is required")
      if (!config.modules.departments.includes(a.department) && a.department !== "improvement") throw new ActionError(`department '${a.department}' is not enabled`)
      // D80: with several projects an unnamed one would land in the first — the wrong repository, silently
      if (a.project == null && a.department !== "improvement" && config.projects.length > 1) throw new ActionError(`pick the project this ticket is for (${config.projects.map((p) => p.id).join(", ")})`)
      const project = a.project ?? config.projects[0]?.id ?? null
      if (project !== null && !config.projects.some((p) => p.id === project)) throw new ActionError(`unknown project '${project}'`)
      const action = a.action || null
      if (action && !config.actions.some((x) => x.id === action)) throw new ActionError(`unknown action '${action}'`)
      const goal = (a.goal ?? "").trim() || title
      const criteria = (a.criteria ?? []).map((c) => c.trim()).filter(Boolean)
      const t = store.createTicket({ department: a.department, title, goal, why: (a.why ?? "").trim() || "Operator request", done_criteria: criteria.length ? criteria : [goal], opened_by: "operator", project, action, priority: a.priority ?? 3, state: "triaged", milestone: milestoneFor(store, a.milestone, project), now })
      return { ok: true, id: t.id }
    }
    case "ticket_edit": {
      const t = store.ticket(a.id)
      if (!t) throw new ActionError(`ticket ${a.id} not found`)
      if (["done", "declined", "rolled_back"].includes(t.state)) throw new ActionError(`${a.id} is ${t.state}; open a new ticket instead`)
      const config = ctx.config()
      if (a.action !== undefined && a.action !== null && !config.actions.some((x) => x.id === a.action)) throw new ActionError(`unknown action '${a.action}'`)
      if (a.project !== undefined && a.project !== null && !config.projects.some((p) => p.id === a.project)) throw new ActionError(`unknown project '${a.project}'`)
      if (a.department !== undefined && !config.modules.departments.includes(a.department) && a.department !== "improvement") throw new ActionError(`department '${a.department}' is not enabled`)
      const criteria = a.criteria?.map((c) => c.trim()).filter(Boolean)
      if (a.title !== undefined && !a.title.trim()) throw new ActionError("a title is required")
      store.editTicket(a.id, { ...(a.title !== undefined ? { title: a.title.trim() } : {}), ...(a.goal !== undefined && a.goal.trim() ? { goal: a.goal.trim() } : {}), ...(a.why !== undefined ? { why: a.why.trim() } : {}), ...(criteria && criteria.length ? { done_criteria: criteria } : {}), ...(a.priority !== undefined ? { priority: a.priority } : {}), ...(a.action !== undefined ? { action: a.action } : {}), ...(a.project !== undefined ? { project: a.project } : {}), ...(a.department !== undefined ? { department: a.department } : {}), ...(a.milestone !== undefined ? { milestone: milestoneFor(store, a.milestone, a.project !== undefined ? a.project : t.project) } : {}) }, now)
      if (t.state === "in_progress") store.addComment(a.id, "operator", "The ticket was edited while you were working; re-read goal and done criteria with ticket_get.", now)
      return { ok: true }
    }
    case "comment": {
      const t = store.ticket(a.id)
      if (!t) throw new ActionError(`ticket ${a.id} not found`)
      const body = a.body.trim()
      if (!body) throw new ActionError("empty note")
      const id = store.addComment(a.id, "operator", body, now)
      // D91: a running session is handed the note mid-run; where exactly depends on its engine, which the supervisor knows
      const live = store.openSessions().find((x) => x.ticket_id === t.id && (x.kind === "senior" || x.kind === "improvement" || x.kind === "verification"))
      return { ok: true, id, reaches: ctx.supervisor ? ctx.supervisor.steerReach(t.id) : live ? `the running ${live.kind} session mid-run where its engine allows (holdco engines), or else the next session` : "the next session on this ticket" }
    }
    case "engine_resume": {
      // D98: the Operator fixed what stopped the engine (logged in, added credit): the next session on it starts without waiting out the rest
      if (!ctx.config().engines[a.engine]) throw new ActionError(`engine '${a.engine}' is not configured`)
      const held = tripped(readBreaker(store, a.engine))
      clearBreaker(store, a.engine)
      return { ok: true, note: held ? `${a.engine}: sessions start again at the next tick` : `${a.engine} was not waiting` }
    }
    case "engine_check": {
      const latest = await checkLatest(ctx.root, Object.keys(ctx.config().engines) as Array<EngineId>, now, (ctx.clientDeps ?? liveClientDeps).lookup)
      return { ok: true, latest: latest.latest, errors: latest.errors }
    }
    case "engine_update":
    case "engine_revert": {
      if (!ctx.config().engines[a.engine]) throw new ActionError(`engine '${a.engine}' is not configured`)
      try {
        const deps = ctx.clientDeps ?? liveClientDeps
        const change = a.kind === "engine_update" ? await updateClient(ctx.root, a.engine, a.version, deps) : revertClient(ctx.root, a.engine, deps)
        return { ok: true, note: change.note, from: change.from ?? null, to: change.to ?? null }
      } catch (e) {
        if (e instanceof ClientError) throw new ActionError(e.message)
        throw e
      } finally {
        clientCache.delete(ctx.root)
      }
    }
    case "role_set": {
      const config = ctx.config()
      const asg = parseAssignment(a.assignment)
      if (!config.engines[asg.engine]) throw new ActionError(`engine '${asg.engine}' is not configured; run holdco models preset dual|codex first`)
      const gap = asg.engine === "codex" ? codexClientGap(asg.model, clientOf(ctx)) : undefined
      if (gap !== undefined) throw new ActionError(gap)
      let roles: CompanyConfig["roles"]
      if (a.role.startsWith("senior@")) roles = { ...config.roles, by_department: { ...(config.roles.by_department ?? {}), [a.role.slice(7)]: asg } }
      else {
        if (!(ROLE_KINDS as ReadonlyArray<string>).includes(a.role)) throw new ActionError(`unknown role '${a.role}'`)
        roles = { ...config.roles, [a.role as RoleKind]: asg }
      }
      const exit = Schema.decodeUnknownExit(CompanyConfig, { errors: "all" })({ ...config, roles, engines: withTablePrice(config.engines, asg) })
      if (Exit.isFailure(exit)) throw new ActionError(`refused: ${String(exit.cause).split("\n").filter((l) => l.includes("may not") || l.includes("must") || l.includes("unknown") || l.includes("no price")).join("; ") || String(exit.cause).slice(0, 300)}`)
      ctx.saveConfig(exit.value, `roles: ${a.role} → ${a.assignment}`)
      return { ok: true }
    }
    case "project_add": case "project_set": case "project_shares": case "project_remove": {
      // D70: projects and their allocation change at any time; the rules live in config/projects.ts, shared with the CLI.
      const config = ctx.config()
      const argv = (v: string | undefined) => (v === undefined ? undefined : parseVerify(v) ?? [])
      try {
        if (a.kind === "project_add") {
          const r = addProject(ctx.root, config, { path: a.path, ...(a.id ? { id: a.id } : {}), ...(a.class ? { class: a.class } : {}), ...(a.share !== undefined ? { share: a.share } : {}), ...(argv(a.verify)?.length ? { verify: argv(a.verify) as Array<string> } : {}), ...(a.create ? { create: true } : {}) })
          ctx.saveConfig(r.config, `project add ${r.project.id}`)
          return { ok: true, id: r.project.id, ...(r.created ? { created: r.created } : {}) }
        }
        if (a.kind === "project_set") {
          ctx.saveConfig(setProject(config, a.id, { ...(a.share !== undefined ? { share: a.share } : {}), ...(a.class ? { class: a.class } : {}), ...(a.verify !== undefined ? { verify: argv(a.verify) as Array<string> } : {}), ...(a.kill_criteria !== undefined ? { kill_criteria: a.kill_criteria } : {}), ...(a.min_tier !== undefined ? { min_tier: a.min_tier } : {}) }), `project set ${a.id}`)
          return { ok: true }
        }
        if (a.kind === "project_shares") {
          ctx.saveConfig(setShares(config, a.shares), "project shares edited from the dashboard")
          return { ok: true }
        }
        const r = removeProject(config, store, a.id, { force: a.force ?? false })
        ctx.saveConfig(r.config, `project remove ${a.id}`)
        return { ok: true, declined: r.declined }
      } catch (e) {
        if (e instanceof ProjectError) throw new ActionError(e.message)
        throw e
      }
    }
    case "settings": {
      const config = ctx.config()
      if (a.strategy !== undefined && !a.strategy.trim()) throw new ActionError("the strategy cannot be empty; the CEO allocates against it")
      const next = {
        ...config,
        budget: { ...config.budget, ...(a.budget?.monthly_usd !== undefined ? { monthly_usd: a.budget.monthly_usd } : {}), ...(a.budget?.session_max_usd !== undefined ? { session_max_usd: a.budget.session_max_usd } : {}) },
        policy: { ...config.policy, inbox: { ...config.policy.inbox, ...(a.inbox?.timeout ? { timeout: a.inbox.timeout } : {}), ...(a.inbox?.batch_at ? { batch_at: a.inbox.batch_at } : {}) }, audit: { ...config.policy.audit, ...(a.audit_weekly_sample !== undefined ? { weekly_sample: a.audit_weekly_sample } : {}) } },
        runtime: { ...config.runtime, ...(a.runtime?.max_concurrent_sessions !== undefined ? { max_concurrent_sessions: a.runtime.max_concurrent_sessions } : {}), ...(a.runtime?.max_attempts !== undefined ? { max_attempts: a.runtime.max_attempts } : {}) },
      }
      if (a.budget || a.inbox || a.audit_weekly_sample !== undefined || a.runtime) {
        const exit = Schema.decodeUnknownExit(CompanyConfig, { errors: "all" })(next)
        if (Exit.isFailure(exit)) throw new ActionError(`refused: ${String(exit.cause).slice(0, 400)}`) // nothing written yet: the strategy comes after validation
        ctx.saveConfig(exit.value, "settings edited from the dashboard")
      }
      if (a.strategy !== undefined) {
        const path = NodePath.join(ctx.root, "governance", "strategy.md")
        writeFileSync(path, a.strategy.endsWith("\n") ? a.strategy : `${a.strategy}\n`)
        spawnSync("git", ["add", "governance/strategy.md"], { cwd: ctx.root })
        spawnSync("git", ["-c", "user.name=holdco", "-c", "user.email=holdco@localhost", "-c", "commit.gpgsign=false", "commit", "-qm", "strategy: edited from the dashboard"], { cwd: ctx.root })
      }
      return { ok: true }
    }
    case "promote": {
      const config = ctx.config()
      const order: ReadonlyArray<Tier> = ["T0", "T1", "T2", "T3"]
      const x = config.actions.find((y) => y.id === a.action)
      if (!x) throw new ActionError(`unknown action '${a.action}'`)
      if (x.graduation === "never") throw new ActionError(`${a.action} is marked graduation: never`)
      const to = order[Math.max(0, order.indexOf(x.tier) - 1)] as Tier
      ctx.saveConfig({ ...config, actions: config.actions.map((y) => (y.id === a.action ? { ...y, tier: to } : y)) }, `promote ${a.action} ${x.tier} → ${to}`)
      store.undemote(a.action)
      return { ok: true, from: x.tier, to }
    }
  }
}

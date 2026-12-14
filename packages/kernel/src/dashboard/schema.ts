/**
 * The dashboard's wire contract (D57): every endpoint's input and output as Effect Schemas. The
 * server's handlers must produce these shapes (tsc enforces it), the typed client derives from the
 * same definitions, and the OpenAPI document is generated — one source for three consumers.
 */
import { Schema } from "effect"
import { HttpApiSchema } from "effect/http-api"
import { ENGINE_IDS } from "../config/company.ts"
import { Interrupt } from "../schema/interrupts.ts"

const Str = Schema.String
const Num = Schema.Number
const Bool = Schema.Boolean
const NullStr = Schema.NullOr(Schema.String)
const NullNum = Schema.NullOr(Schema.Number)

export class DashboardError extends Schema.TaggedError<DashboardError>()("DashboardError", { message: Str }) {}
export const DashboardErrorSchema = DashboardError.pipe(HttpApiSchema.status(400))

export const TicketState = Schema.Literals(["new", "triaged", "in_progress", "ready_for_verification", "verified", "awaiting_approval", "done", "rejected", "blocked", "declined", "rolled_back"])
export const Urgency = Schema.Literals(["routine", "urgent"])

export const Ticket = Schema.Struct({
  id: Str, project: NullStr, department: Str, action: NullStr, state: TicketState, approval_stage: NullStr, interrupt_flag: NullStr,
  priority: Num, title: Str, goal: Str, why: Str, done_criteria: Schema.Array(Str), opened_by: Str, attempts: Num,
  lease_holder: NullStr, lease_expires: NullNum, window_closes_at: NullNum, branch: NullStr, note: NullStr, milestone: NullNum, parent: NullStr, key: NullStr, not_before: NullNum, needs: Schema.Array(Str), checks: Schema.Array(Str), end_kind: NullStr, end_into: NullStr, created_at: Num, updated_at: Num,
})
export const TicketListed = Schema.Struct({ ...Ticket.fields, verdict: NullStr, cost: Num })

export const InboxTicket = Schema.Struct({ id: Str, title: Str, department: Str, project: NullStr, action: NullStr, branch: NullStr, goal: Str, state: TicketState })
export const InboxVerdict = Schema.Struct({ verdict: Str, overall: Num, confidence: Str, summary: Str })
export const InboxItem = Schema.Struct({
  id: Num, kind: Str, ticket_id: NullStr, payload: Schema.Record(Str, Schema.Unknown), status: Schema.Literals(["open", "approved", "rejected", "expired"]),
  created_at: Num, decided_at: NullNum, note: NullStr, urgency: Urgency, batched_at: NullNum,
  expires_at: NullNum, undo_on_reject: Bool, needs_receipt: Bool, ticket: Schema.NullOr(InboxTicket), verdict: Schema.NullOr(InboxVerdict), proposal: Schema.Unknown, review: Schema.Unknown,
})

export const RunningSession = Schema.Struct({ id: Str, ticket_id: Str, role: Str, kind: Str, engine: Str, model: Str, started_at: Num })
export const SessionRow = Schema.Struct({
  id: Str, ticket_id: Str, parent_session: NullStr, role: Str, kind: Str, department: Str, engine: Str, model: Str, worktree: NullStr,
  started_at: Num, ended_at: NullNum, status: NullStr, turns: Num, cost_usd: Num, cost_source: NullStr, report: NullStr, boot_id: Str, release: NullStr, engine_session_id: Schema.optionalKey(NullStr),
})

export const Share = Schema.Struct({ department: Str, share: Num, cap: Num, used: Num, ratio: Num, actual: Num })
export const Budget = Schema.Struct({ mode: Schema.Literals(["metered", "advisory"]), reserved: NullNum, translation_24h: Num, monthly: Num, session_max: Num, spent_month: Num, spent_today: Num, shares: Schema.Array(Share), daily: Schema.Array(Schema.Struct({ day: Str, usd: Num })) })

export const AuditSampleItem = Schema.Struct({ id: Str, title: Str, department: Str, action: NullStr, branch: NullStr })
export const LabelRow = Schema.Struct({ ticket_id: Str, action: NullStr, operator_verdict: Str, at: Num })
export const Audit = Schema.Struct({ weekly_sample: Num, graded: Num, sample: Schema.Array(AuditSampleItem), labels_total: Num, agreement: NullNum, last_audit_at: NullNum, due: Bool, freeze_after_missed: Num, recent_labels: Schema.Array(LabelRow) })

export const Tier = Schema.Literals(["T0", "T1", "T2", "T3"])
export const QualityRow = Schema.Struct({ id: Str, department: Str, tier: Tier, effective: Tier, graduation: Str, labels: Num, agreement: NullNum, demotions: Num, eligible: Bool, proposedTier: Schema.NullOr(Tier), reasons: Schema.Array(Str), verdicts: Num })

const Workload = {
  inbox: Num, approvals: Num, manual: Num, other: Num,
  labels: Num, agreements: Num, disagreements: Schema.Array(Str),
}
const Deliveries = {
  ...Workload, session_tickets: Num, completed: Num, declined: Num,
  autonomous: Num, approval_only: Num, assisted: Num, autonomous_rate: NullNum,
  extra_per_completion: NullNum, usd_per_completion: NullNum, outcomes: Schema.Array(Str),
}
export const Baseline = Schema.Struct({
  timezone: Str,
  weeks: Schema.Array(Schema.Struct({
    from: Str, until: Str, company: Schema.Struct({ ...Workload, median_ms: NullNum }),
    project_totals: Schema.Struct(Deliveries), projects: Schema.Array(Schema.Struct({ project: Str, ...Deliveries })),
  })),
})

export const Replay = Schema.Struct({ ticket_id: Str, operator_verdict: Str, recorded_verdict: Str, candidate_verdict: Str })
export const Candidate = Schema.Struct({ tag: Str, at: Num, watch_until: Num, changes: Str, replay: NullStr, replays: Schema.Array(Replay), canary_sessions: Num, canary_reject_rate: NullNum, baseline_sessions: Num, baseline_reject_rate: NullNum })
export const Release = Schema.Struct({ tag: Str, at: Num, watch_until: Num, changes: Str, status: Str, promoted_to: NullStr })
export const ActionLogRow = Schema.Struct({ id: Num, at: Num, ticket_id: NullStr, action: Str, effective_tier: Str, rolled_back: Num, undoable: Bool, reserved_usd: NullNum, actual_usd: NullNum, refunded_usd: NullNum, receipt_issue: NullStr })
export const Activity = Schema.Struct({ ticket_id: Str, at: Num, actor: Str, from_state: NullStr, to_state: Str, note: NullStr, title: Str })

/** D70: a registered project with what the Operator weighs it against — spend this month and open work. */
export const ProjectClass = Schema.Literals(["core", "experiment", "maintenance", "brand"])
/** D83: a project's roadmap and how far along it is. */
export const MilestoneRow = Schema.Struct({ id: Num, title: Str, detail: Str, status: Schema.Literals(["open", "done", "dropped"]), phase: Schema.Literals(["done", "active", "next", "dropped"]), position: Num, tickets_total: Num, tickets_done: Num, tickets_open: Num, ratio: Num, done_at: Schema.NullOr(Num), evidence: NullStr, created_by: Str })
export const Progress = Schema.Struct({
  project: Str, pct: Schema.NullOr(Num), basis: Schema.Literals(["roadmap", "tickets", "none"]), milestones_done: Num, milestones_total: Num,
  current: Schema.NullOr(Schema.Struct({ id: Num, title: Str })), milestones: Schema.Array(MilestoneRow),
  tickets: Schema.Struct({ done: Num, total: Num, open: Num, blocked: Num, unassigned: Num }),
  status: Schema.NullOr(Schema.Struct({ text: Str, at: Num, by: Str })), last_done: Schema.NullOr(Schema.Struct({ id: Str, title: Str, at: Num })),
})
export const ProjectRow = Schema.Struct({ paused: Bool, progress: Progress, waiting_operator: Num, id: Str, path: Str, class: ProjectClass, share: Num, merge: Str, verify: Schema.NullOr(Schema.Array(Str)), verify_text: Str, kill_criteria: NullStr, min_tier: Schema.NullOr(Tier), spent_month: Num, cap_month: Num, capped: Bool, open: Num, running: Num, exists: Bool })
/** D72: an engine's plan rate-limit windows and what the kernel does about them right now. */
export const QuotaView = Schema.Struct({
  engine: Str, plan: NullStr, fetched_at: Num, source: Schema.Literals(["endpoint", "session"]), error: NullStr,
  windows: Schema.Array(Schema.Struct({ id: Str, label: Str, used_pct: Num, resets_at: NullNum, ahead: NullNum })),
  verdict: Schema.Struct({ kind: Schema.Literals(["ok", "pause", "pace"]), reason: NullStr }),
})
export const Department = Schema.Struct({ id: Str, share: Num, open: Num, senior: Str, running: Num, actions: Schema.Array(Str) })
/** The client (SDK and bundled CLI) one engine's sessions run on, and the newer one on offer (engine/client.ts). */
export const EngineClientRow = Schema.Struct({ engine: Str, package: Str, version: NullStr, from: Schema.Literals(["company", "adapter", "missing"]), shipped: NullStr, unverified: NullStr, latest: NullStr, update: NullStr, error: NullStr,
  /** D98: the engine is failing sessions for a reason that is not the work; sessions on it wait until `until`, then one tries. */
  fault: Schema.NullOr(Schema.Struct({ kind: Schema.Literals(["limit", "billing", "auth", "outage"]), detail: Str, since: Num, until: Num, strikes: Num })) })
export const EngineClients = Schema.Struct({ checked_at: NullNum, rows: Schema.Array(EngineClientRow), available: Schema.optionalKey(Schema.Array(Str)) })
export const Org = Schema.Struct({ executive: Str, improvement: Bool, juniors: Bool, departments: Schema.Array(Department), roles: Schema.Record(Str, Str), by_department: Schema.Record(Str, Str), engines: Schema.Array(Str), models: Schema.Record(Str, Schema.Array(Str)), unavailable: Schema.Record(Str, Str) })
export const Settings = Schema.Struct({
  revision: Str, strategy: Str, strategy_revision: Str, budget: Schema.Struct({ monthly_usd: Num, session_max_usd: Num }), inbox: Schema.Struct({ batch_at: Str, timeout: Str }), audit_weekly_sample: Num,
  runtime: Schema.Struct({ tick: Str, max_concurrent_sessions: Num, max_attempts: Num }), actions: Schema.Array(Schema.Struct({ id: Str, department: Str, tier: Tier })),
})

/** What an open ticket waits on: `on` is a key the UI words (session, ceo_triage, ceo_proposal, coo_review, operator, senior_slot, verification_slot, lease, kernel; D88: needs, parts — `detail` lists the tickets; D94: retry — backing off until `eta`); `eta` when that is expected to move. */
export const Waiting = Schema.Struct({ ticket_id: Str, title: Str, state: TicketState, on: Str, eta: NullNum, detail: NullStr, stall: Schema.NullOr(Schema.Struct({ since: Num, reason: Str })) })

const SwarmRow = Schema.Struct({
  id: Num, kind: Str, baselineOnly: Bool, scope: Str, started_at: Num, closed_at: NullNum, decision: NullStr, reason: NullStr,
  target: NullStr, ticket_id: NullStr, ticket_state: NullStr, budget: Num, cost: Num, measure: NullStr, stop: NullStr,
  lanes: Schema.Array(Schema.Struct({ lane: Str, status: Str, cost: Num, attempts: Num })),
  proposals: Schema.Array(Schema.Struct({ lane: Str, title: Str, target: Str, hypothesis: Str, intervention: Str,
    measure: Str, follow_up_hours: NullNum, test: Str, stop: Str, evidence: Schema.Array(Str) })),
  follow_up: Schema.NullOr(Schema.Struct({ after_hours: Num, due_at: NullNum, checked_at: NullNum,
    result: Schema.NullOr(Schema.Literals(["baseline", "observed", "missing"])) })),
  outcome: Schema.Struct({
    status: Str, release: NullStr, name: NullStr, unit: NullStr, goal: NullNum, source: NullStr,
    before: NullNum, after: NullNum, before_n: NullNum, after_n: NullNum, observed_at: NullNum,
  }),
})

export const Snapshot = Schema.Struct({
  now: Num,
  company: Schema.Struct({ name: Str, mission: Str, timezone: Str, language: Str }),
  /** D75: translations of the English texts in this snapshot into company.language, keyed by the original. */
  translations: Schema.Record(Str, Str),
  supervisor: Schema.Struct({ alive: Bool, pid: Num, release: Str, candidate: NullStr, boot_at: NullNum, build: Str, restart_pending: NullStr }),
  interrupts: Schema.Array(Interrupt),
  departments: Schema.Array(Str),
  executive: Str,
  projects: Schema.Array(ProjectRow),
  quotas: Schema.Array(QuotaView),
  inbox: Schema.Array(InboxItem),
  inbox_timeout_ms: Num,
  tickets: Schema.Array(TicketListed),
  running: Schema.Array(RunningSession),
  sessions: Schema.Array(SessionRow),
  budget: Budget,
  audit: Audit,
  quality: Schema.Array(QualityRow),
  swarms: Schema.Array(SwarmRow),
  graduation_policy: Schema.Struct({ samples: Num, agreement: Num, demotion_agreement: Num, demotion_window: Num }),
  release_policy: Schema.Struct({ day: Str, at: Str, min_gain: Num, max_regression: Num, watch: Str, canary_traffic: Num }),
  candidate: Schema.NullOr(Candidate),
  releases: Schema.Array(Release),
  actions: Schema.Array(ActionLogRow),
  activity: Schema.Array(Activity),
  done_24h: Schema.Array(Schema.Struct({ id: Str, title: Str, department: Str, cost: Num })),
  waiting: Schema.Array(Waiting),
  next_ceo_at: NullNum,
  org: Org,
  engine_clients: EngineClients,
  settings: Settings,
})
export type Snapshot = typeof Snapshot.Type

export const Event = Schema.Struct({ at: Num, actor: Str, from_state: NullStr, to_state: Str, note: NullStr })
/** D91: `seen_*` — which session was first handed the note, when, and how (start | hook | tool); null while it waits. */
export const Comment = Schema.Struct({ id: Num, at: Num, author: Str, body: Str, seen_by_session: NullStr, seen_at: NullNum, seen_via: NullStr })
export const Diff = Schema.Struct({ base: Str, stat: Str, patch: Str, truncated: Bool })
export const VerdictFull = Schema.Struct({ verdict: Str, overall: Num, confidence: Str, at: Num, payload: Schema.Unknown })
export const TicketDetail = Schema.Struct({
  ticket: Ticket,
  document: Schema.NullOr(Schema.Struct({ path: Str, body: Str, commit: Str, blob: Str, branch: Str })),
  events: Schema.Array(Event),
  sessions: Schema.Array(Schema.Struct({ ...SessionRow.fields, report: Schema.Unknown })),
  verdict: Schema.NullOr(VerdictFull),
  verdict_hidden: Bool,
  proposal: Schema.NullOr(Schema.Struct({ proposal: Schema.Unknown, review: Schema.Unknown, canary: Bool })),
  label: Schema.NullOr(LabelRow),
  comments: Schema.Array(Comment),
  diff: Schema.NullOr(Diff),
  translations: Schema.Record(Str, Str),
  cost: Num,
  /** D90: the statement hash of the ticket now, and every check the kernel ran for it (which commit, which statement). */
  statement: Str,
  check_runs: Schema.Array(Schema.Struct({ id: Num, session_id: Str, at: Num, name: Str, command: Str, passed: Bool, ran: Bool, exit_code: NullNum, duration_ms: Num, commit_sha: Str, statement: Str, overlaid: Schema.Array(Str), sandbox: Str })),
})
export type TicketDetail = typeof TicketDetail.Type

export const JournalLine = Schema.Struct({ i: Num, at: Num, kind: Str, text: Str, ok: Schema.optionalKey(Bool) })
/** The live feed of one session: journal lines after `after`, and whether the session is still running. */
export const SessionEvents = Schema.Struct({ session_id: Str, running: Bool, status: NullStr, cost_usd: Num, events: Schema.Array(JournalLine), prompt: NullStr })

export const TicketFiles = Schema.Struct({ base: Str, files: Schema.Array(Schema.Struct({ path: Str, status: Str })) })
export const TicketFile = Schema.Struct({ path: Str, content: Str, truncated: Bool, binary: Bool })

/** D82: the Operator's chat with the company. A proposal is an action prepared from an instruction; it takes effect when confirmed. */
export const ChatProposal = Schema.Struct({
  kind: Str, summary: Str, ticket: Str, inbox_id: Num, decision: Str, department: Str, project: Str, title: Str, goal: Str, criteria: Schema.Array(Str), priority: Num, note: Str,
  status: Schema.Literals(["open", "applied", "dismissed", "failed"]), result: Schema.optionalKey(Str),
})
export const ChatMessage = Schema.Struct({ id: Num, at: Num, channel: Str, author: Schema.Literals(["operator", "assistant"]), text: Str, status: Schema.Literals(["pending", "done", "failed"]), proposals: Schema.Array(ChatProposal), cost_usd: Num })
export const Chat = Schema.Struct({ messages: Schema.Array(ChatMessage), busy: Bool, available: Bool, epoch: Num })
export type ChatMessage = typeof ChatMessage.Type

const Level = Schema.Literals(["L1", "L2", "L3", "L4", "L5"])
export const Action = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("inbox"), id: Num, decision: Schema.Literals(["approved", "rejected"]), note: Schema.optionalKey(Str), receipt: Schema.optionalKey(Schema.Struct({ id: Str, amount_usd: Num })) }),
  Schema.Struct({ kind: Schema.Literal("unblock"), id: Str, note: Str }),
  Schema.Struct({ kind: Schema.Literal("decline"), id: Str, note: Schema.optionalKey(Str) }),
  Schema.Struct({ kind: Schema.Literal("grade"), id: Str, verdict: Schema.Literals(["approve", "reject"]), note: Schema.optionalKey(Str) }),
  Schema.Struct({ kind: Schema.Literal("audit_done") }),
  Schema.Struct({ kind: Schema.Literal("improve_now") }),
  Schema.Struct({ kind: Schema.Literal("project_pause"), id: Str, paused: Bool }),
  Schema.Struct({ kind: Schema.Literal("milestone_add"), project: Str, title: Str, detail: Schema.optionalKey(Str) }),
  Schema.Struct({ kind: Schema.Literal("milestone_edit"), id: Num, title: Schema.optionalKey(Str), detail: Schema.optionalKey(Str), status: Schema.optionalKey(Schema.Literals(["open", "done", "dropped"])) }),
  Schema.Struct({ kind: Schema.Literal("milestone_move"), id: Num, dir: Schema.Literals([-1, 1]) }),
  Schema.Struct({ kind: Schema.Literal("roadmap_now"), project: Schema.optionalKey(Str) }),
  Schema.Struct({ kind: Schema.Literal("ask"), text: Str, channel: Schema.optionalKey(Str) }),
  Schema.Struct({ kind: Schema.Literal("ask_resolve"), id: Num, index: Num, apply: Bool }),
  Schema.Struct({ kind: Schema.Literal("ask_reset") }),
  Schema.Struct({ kind: Schema.Literal("interrupt"), level: Level, target: Str, reason: Str }),
  Schema.Struct({ kind: Schema.Literal("resume"), level: Level, target: Str }),
  Schema.Struct({ kind: Schema.Literal("release"), note: Schema.optionalKey(Str) }),
  Schema.Struct({ kind: Schema.Literal("withdraw"), note: Schema.optionalKey(Str) }),
  Schema.Struct({ kind: Schema.Literal("rollback"), id: Num, note: Schema.optionalKey(Str) }),
  Schema.Struct({ kind: Schema.Literal("promote"), action: Str }),
  Schema.Struct({ kind: Schema.Literal("ticket_create"), department: Str, title: Str, goal: Schema.optionalKey(Str), why: Schema.optionalKey(Str), criteria: Schema.optionalKey(Schema.Array(Str)), project: Schema.optionalKey(NullStr), action: Schema.optionalKey(NullStr), priority: Schema.optionalKey(Num), milestone: Schema.optionalKey(NullNum) }),
  Schema.Struct({ kind: Schema.Literal("ticket_edit"), milestone: Schema.optionalKey(NullNum), id: Str, title: Schema.optionalKey(Str), goal: Schema.optionalKey(Str), why: Schema.optionalKey(Str), criteria: Schema.optionalKey(Schema.Array(Str)), priority: Schema.optionalKey(Num), action: Schema.optionalKey(NullStr), project: Schema.optionalKey(NullStr), department: Schema.optionalKey(Str) }),
  Schema.Struct({ kind: Schema.Literal("comment"), id: Str, body: Str }),
  Schema.Struct({ kind: Schema.Literal("role_set"), revision: Str, role: Str, assignment: Str }),
  Schema.Struct({ kind: Schema.Literal("engine_check") }),
  Schema.Struct({ kind: Schema.Literal("engine_enable"), engine: Schema.Literals(ENGINE_IDS) }),
  Schema.Struct({ kind: Schema.Literal("engine_update"), engine: Schema.Literals(ENGINE_IDS), version: Schema.optionalKey(Str) }),
  Schema.Struct({ kind: Schema.Literal("engine_revert"), engine: Schema.Literals(ENGINE_IDS) }),
  Schema.Struct({ kind: Schema.Literal("engine_resume"), engine: Schema.Literals(ENGINE_IDS) }),
  Schema.Struct({ kind: Schema.Literal("project_add"), revision: Str, path: Str, id: Schema.optionalKey(Str), class: Schema.optionalKey(ProjectClass), share: Schema.optionalKey(Num), verify: Schema.optionalKey(Str), create: Schema.optionalKey(Bool) }),
  Schema.Struct({ kind: Schema.Literal("project_set"), revision: Str, id: Str, share: Schema.optionalKey(Num), class: Schema.optionalKey(ProjectClass), verify: Schema.optionalKey(Str), kill_criteria: Schema.optionalKey(NullStr), min_tier: Schema.optionalKey(Schema.NullOr(Tier)) }),
  Schema.Struct({ kind: Schema.Literal("project_shares"), revision: Str, shares: Schema.Record(Str, Num) }),
  Schema.Struct({ kind: Schema.Literal("project_remove"), revision: Str, id: Str, force: Schema.optionalKey(Bool) }),
  Schema.Struct({ kind: Schema.Literal("strategy"), revision: Str, strategy: Str }),
  Schema.Struct({ kind: Schema.Literal("settings"), revision: Str, budget: Schema.optionalKey(Schema.Struct({ monthly_usd: Schema.optionalKey(Num), session_max_usd: Schema.optionalKey(Num) })), inbox: Schema.optionalKey(Schema.Struct({ timeout: Schema.optionalKey(Str), batch_at: Schema.optionalKey(Str) })), audit_weekly_sample: Schema.optionalKey(Num), runtime: Schema.optionalKey(Schema.Struct({ max_concurrent_sessions: Schema.optionalKey(Num), max_attempts: Schema.optionalKey(Num) })) }),
])
export type Action = typeof Action.Type

/** Every action returns `ok` plus a few fields the UI shows (ticket id, judge's verdict, tag…). */
export const ActionResult = Schema.Record(Str, Schema.Unknown)

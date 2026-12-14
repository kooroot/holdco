# 03 — Runtime: the Supervisor

> The always-on process that starts every agent session, moves every ticket to an end state through crashes, and enforces time and budget. Deterministic code; no LLM inside.
> Implemented in `packages/kernel/src/supervisor/` (D43) with the store in `src/store/`; simulated in `test/supervisor.test.ts` with a scripted engine over real git and real MCP.
> 모든 에이전트 세션을 시작하고, 크래시가 나도 모든 티켓을 끝 상태까지 흘려보내고, 시간과 예산을 집행하는 상시 프로세스입니다. 결정론적 코드이며 내부에 LLM이 없습니다.

---

## English

### 1. Shape

```
systemd / launchd  ──restarts──▶  holdco supervise  ──pings──▶  heartbeat URL (external)
                                        │
        ┌───────────────┬───────────────┼───────────────┬────────────────┐
     Config          Store           Sessions        Executors         Notifier
  (company.yaml)   (SQLite)     (engine adapters)  (merge/deploy/   (TG/Slack/hook)
        │               │               │            publish)
        └── jobs: heartbeat · dispatch · reaper · tripwires · ceo-cycle · challenge-window
                  inbox-batch · digest · release · release-watch · audit-watch · config-watch
```

Each box is an Effect service (a `Context` tag with a live `Layer` and a test `Layer`). The supervisor is one Effect program under one `Scope`: stopping it interrupts every job and session fiber and runs their finalizers.

| Service | Interface (abridged) | Live | Test |
|---|---|---|---|
| `Config` | `current`; reload on change | file watcher + Schema decode | in-memory |
| `Org` | agent definitions and prompts **from the latest release tag** (D23) | `git show <tag>:<path>` | fixture |
| `Store` | tickets, leases, ledger, inbox, labels, demotions, canaries, releases, events | `@effect/sql-sqlite-bun` + `SqliteMigrator` | SQLite `:memory:` |
| `Worktrees` | create / remove per-session worktrees (D22) | `git worktree` via `ChildProcessSpawner` | temp dirs |
| `Sessions` | `run(spec): Effect<Outcome, SessionError, Scope>`; picks the adapter from `roles` | `@holdco/engine-claude`, `@holdco/engine-codex` (`Engine.run`) | scripted fake engine |
| `Tools` | the company MCP endpoint; one token per session (D36) | Bun HTTP server on `127.0.0.1` | in-memory |
| `Executors` | `run(action, ticket)`; secrets injected into the subprocess only | `ChildProcessSpawner`, GitHub API | recorder |
| `Notifier` | `send(severity, text)` | `HttpClient` | collector |
| `Interrupts` | `active`, `changes` | watch `control/interrupts.json` | in-memory |
| `Running` | live sessions: id → ticket, role, abort | `Ref<HashMap>` | same |
| time | `Clock` | system clock | `TestClock` (a simulated week in milliseconds) |

### 2. Boot sequence

1. **Config.** Decode `company.yaml`. Invalid → log, try to alert, exit non-zero (the service manager restarts with backoff; the heartbeat stops, so the external switch fires).
2. **Preflight.** Hook binary; sandbox dependencies (`bwrap` on Linux); model API key; alert channel (cached daily); release tag `r0` or later exists; `provider_cap_set: false` → warning.
3. **Store.** Open `.holdco/state.db` (WAL), migrate.
4. **Recover.** Leases held by a previous boot expire immediately: tickets go back to the queue with `attempts + 1` (or to `blocked` past `max_attempts`, §6). Sessions without an end record are marked `crashed`. Stale worktrees of closed tickets are pruned. An executor `action_log` row still `started` becomes an unknown outcome: its ticket is blocked and the Operator gets an urgent recovery item; it is never re-run (D85). The row keeps the captured output tails and an optional `postcheck` result. The idempotency key is stable per (ticket, action); the run number is `HOLDCO_ATTEMPT`. On a clean stop the supervisor waits up to `runtime.executor_stop_grace` (default 30s) for running executors before killing their process groups and marking them unknown.
5. **Interrupts.** Check L5 first. Missing or unreadable control state also halts work. Run a pending L4 only after the halt clears (§10).
6. **Jobs.** Fork all jobs in the program scope. Notify "supervisor started" with boot id, kernel version, release tag.

On SIGTERM: stop dispatch, interrupt running sessions, release their leases *without* an attempt penalty, flush, exit.

### 3. The session gate

Manual and scheduled jobs, helpers, check commands and replays all use the same admission rules.

1. Check the control file against the actual role, department and ticket owner. A freeze also applies to work charged to Improvement.
2. Check project pauses, engine availability and plan limits. Metered shares include reservations held by other sessions.
3. Reserve a slot. Verification runs first, followed by executive work and production. A check holds its slot and lease until it passes the work to the judge or ends. The judge must still pass admission after the check.

A lease belongs to one session. The kernel checks the lease and the ticket state on handoff and ignores reports that arrive after cancellation.

### 4. The ticket pipeline (D25)

Every state has exactly one owner, and the supervisor dispatches that owner. No state is a dead end.

| State | Owner | What happens |
|---|---|---|
| `new` | CEO (triage, each cycle) | → `triaged` or `declined`. Without a CEO: a triage item in the Operator's daily inbox |
| `triaged`, `rejected` | producing department senior | session in the ticket worktree `t-<id>` (§8) |
| `in_progress` | that session | `ticket_update` → `ready_for_verification` or `blocked` (D89: or `dead_end`, blocked with the claimed kind); `ticket_split` → `triaged`, held by its new parts |
| `ready_for_verification` | Verification | D90: the kernel first runs `verify` and the checks the ticket requires in the worktree (checker paths the branch changed are read from the default branch), records each run, and rejects on a failure without a judge (D98: a command that never reached an exit of its own — killed at `verify_timeout`, not started, stopped by the sandbox wrapper — is not a failure: the ticket stays here and is checked again, and after two such runs on the same head it is `blocked` for a decision, with no attempt counted); then a session in a fresh read-only worktree `v-<id>` of the PR head; `verdict_submit` → `verified` or `rejected` (a rejection counts as an attempt). The verdict is stored with the branch head and statement it judged; if either differs when the action is about to execute, the ticket returns here |
| `verified` | kernel | `tierForChange` on the diff. T0/T1 with gates met → executor runs the action → `done`. T2/T3 → `awaiting_approval` (stage `needs_proposal`) |
| `awaiting_approval` / `needs_proposal` | CEO (batched in the next cycle) | proposal per `approvals.md` §2 → `needs_review`. Without a CEO the kernel drafts the proposal from the ticket and PR |
| `awaiting_approval` / `needs_review` | COO | concur → T2: executor runs it, `done` with an open challenge window; T3: inbox with the COO's position attached. Object → inbox with both positions. No answer within `blocked_after` → inbox. Without a COO this stage is skipped and every item goes to the inbox (T2 runs as T3) |
| `awaiting_approval` / `inbox` | Operator | approve → executor → `done`; reject or timeout → `declined` |
| `done`, challenge window open | Operator may roll back | `challenge-window` job finalizes after the window; `holdco rollback` → `rolled_back` (§10) |
| `blocked` | CEO (each cycle) | unblock → `triaged`, re-scope (new ticket), or `declined`. Blocked longer than `blocked_after`, or no CEO → Operator inbox |
| any, flagged `interrupt:L1/L2` | — | skipped by dispatch until resumed; no attempt penalty |

Every transition appends to `ticket_events`. A property test (M2) checks that from every state some sequence of owner actions reaches `done`, `declined` or `rolled_back`.

### 5. Dispatch

```
each tick:
  if L4 or L5 active: return
  for stage in [ready_for_verification, awaiting_approval (CEO/COO stages, batched),
                triaged + rejected]:
    for ticket in stage, ordered by (project class: core > experiment > maintenance > brand,
                                     priority, age):
      skip if flagged by an interrupt
      skip if held (triaged/rejected only, D88): a need not `done`, or a part still open;
        a need that ended declined/rolled_back → blocked with the reason
      if not gate.admit(owner role):  continue          (§3)
      cap = min(budget.session_max_usd, owner's remaining share)
      if acquireLease(ticket):                           (§7)
        worktree = Worktrees.create(ticket, role)        (§8)
        fork Sessions.run(spec(ticket, role, worktree, cap)) in scope
```

`verified` tickets need no session: the kernel handles them in the same tick (tier, gates, executor or approval routing).

### 6. Sessions

One ticket per session (D5). Specs are built from the company repo **at the latest release tag** (D23), the ticket's worktree, and `company.yaml`.

Sessions are engine-neutral (D35). The kernel builds one `SessionSpec` and hands it to the adapter named by the role's assignment in `company.yaml` (`roles.<kind>`, D34). The adapter translates it into its engine's options; `07-engines.md` has the full matrix.

**The spec** (`packages/kernel/src/engine/types.ts`):

| Field | Value |
|---|---|
| `cwd` | the session's worktree (§8). Department and Verification sessions: a worktree of the project. CEO and COO: the live company checkout, read-only. Improvement: a worktree `imp-<id>` of the company repo |
| worktree dependencies | before a session starts, the kernel links the main checkout's `node_modules` into the worktree (or runs the lockfile's installer once) so tests and type checks run there; agents never install (`node_modules/` is locked) |
| `role`, `assignment` | the role file from `org/roles/` at the release tag (kind, department, capabilities, prompt) and its (engine, model, effort) |
| `instructions` | company `AGENTS.md` + department charter + role prompt + the project's `AGENTS.md` (or `CLAUDE.md`) read as text. Never loaded as engine config |
| `prompt` | the ticket, its prior returns and the branch state |
| `sandbox` | writable roots (the worktree), `denyWrite` (the company root, except Improvement's own worktree; `.holdco/`; the project's locked paths), `denyRead` (`.holdco/`, `evals/canaries/`, host credentials from `HOST_DENY_READ`, D42), network allowlist per department |
| `guard` | `evaluateInterrupts` + `evaluateGuard` with **both** repositories (D24); identity bound in the closure |
| `hookCommand` | the compiled guard binary, for engines whose hooks run as commands |
| `tools` | the company MCP endpoint for this session, with a session-bound token (D36, §9) |
| `limits` | `maxTurns`, `maxBudgetUsd` (= `cap`), `timeoutMs` (= `session_timeout`) |
| `outputSchema` | `SessionReport` (seniors), `Verdict` (Verification), `Proposal` / `Review` (CEO / COO), generated from Effect Schema (D19) |
| `env` | the Operator's environment with every credential-shaped name removed (`*_KEY`, `*_TOKEN`, `AWS_*`, `GH_*`, …) plus the engine's own credential — a desktop login (keychain, locale) keeps working headless; a repo-scoped token (push, open PR; no merge, no admin). Never production secrets (D14) |
| `price` | the price table entry, for engines that report tokens but not cost |

**What each adapter does with it:**

| Concern | Claude (`@holdco/engine-claude`, Agent SDK 0.3.337) | Codex (`@holdco/engine-codex`, Codex SDK 0.174.0) |
|---|---|---|
| Instructions | `systemPrompt: { preset: "claude_code", append }` | prepended to the first input (no system prompt option) |
| Project config | `settingSources: []` for project sessions; `["project"]` + `projectConfigRoot` = live checkout for company sessions | `CODEX_HOME` = a per-session directory under `.holdco/sessions/`, written by the kernel; nothing from `~/.codex` or the project loads |
| Guard | in-process `hooks.PreToolUse` calling `spec.guard` | the compiled binary registered as a `PreToolUse` command hook in the generated home |
| Locks | `managedSettings` deny rules + `sandbox.filesystem` | `sandbox_mode` from capabilities + a permission profile (`denyWrite` → read, `denyRead` → none) |
| Company tools | `mcpServers.company` (HTTP, bearer token) | `[mcp_servers.company]` with the token in an env var |
| Native subagents | `Agent` / `Task` always disallowed | not exposed |
| Budget | `maxBudgetUsd` inside the engine | reserve the requested budget and record usage after the turn. A turn may exceed the reservation. |
| Structured output | `outputFormat: json_schema` | `outputSchema` on the turn |
| Abort | `abortController` registered in `Running` | `signal` on the turn, registered in `Running` |

**Outcome mapping** (adapters return one `Outcome`; the kernel never sees engine result types):

| Outcome | Ticket | Attempts |
|---|---|---|
| `success`, state moved by tools | confirmed | — |
| `success`, report says partial or stopped | requeue, or `blocked` if the stop needs a decision | +1 |
| `max_turns`, `error`, `timeout` | requeue | +1 |
| `error` with a `fault` (D98: limit, billing, auth, outage) | requeue; the engine is waited on, then tried by one session (`breaker.ts`) | — |
| `max_budget` | requeue only if the share has room | +1 |
| `aborted` by an interrupt | flagged, no penalty (§10) | — |
| no outcome (process died) | reaper | +1 |
| Verification rejects | `rejected` → back to the department | +1 |

`attempts > runtime.max_attempts` → `blocked` (owner: CEO, else Operator). Every outcome writes its cost to the ledger with its source (`engine` for Claude's own figure, `price_table` for metered Codex usage); both are estimates until reconciled.

**Idempotency.** Each ticket works on branch `t/<id>` in worktree `t-<id>`. A retry reuses both; the prompt tells the senior to inspect the branch and prior returns first.

### 7. Leases and crash recovery

```sql
-- acquire: exactly one row updated means this session owns the ticket
UPDATE tickets
   SET lease_holder = :session, lease_expires = :now + :ttl,
       state = CASE state WHEN 'triaged' THEN 'in_progress' WHEN 'rejected' THEN 'in_progress' ELSE state END
 WHERE id = :id AND state = :expected_state AND interrupt_flag IS NULL
   AND (lease_expires IS NULL OR lease_expires < :now);

-- reap: every tick; crash loops end in 'blocked'
UPDATE tickets
   SET lease_holder = NULL, lease_expires = NULL, attempts = attempts + 1,
       state = CASE WHEN attempts + 1 > :max_attempts THEN 'blocked' ELSE :requeue_state END
 WHERE lease_expires < :now AND lease_holder IS NOT NULL;
```

`ttl = session_timeout + lease_grace`, renewed on every message from the session stream. `requeue_state` is the state the ticket was dispatched from (`triaged` for department work, `ready_for_verification` for a crashed Verification session, and so on).

### 8. Worktrees and repositories

- **Every session has its own working tree (D22).** No two sessions ever share a checkout.

| Session | Worktree | Branch |
|---|---|---|
| Department senior | `<project>/.claude/worktrees/t-<id>` | `t/<id>` |
| Its juniors | `<project>/.claude/worktrees/t-<id>-<brief>` | `t/<id>-<brief>` |
| Verification | `<project>/.claude/worktrees/v-<id>` (read-only use) | detached at the PR head |
| Improvement | `<company>/.claude/worktrees/imp-<id>` | `imp/<id>` |
| CEO, COO | none; live company checkout, read-only | — |

- **Projects stay in their own repositories (D12).** The kernel injects the company layer per session; nothing is copied into a project.
- **Guard with two repositories (D24, implemented).** A path is judged by the repository it resolves into, so a project session cannot write `/…/company/company.yaml` by absolute path. Every project additionally locks `.claude/settings*`, `.claude/hooks/`, `.claude/agents/`, `.claude/skills/`, `.mcp.json` and `.codex/` (kernel-fixed), plus its `projects[].locked` globs.
- **Juniors are kernel sessions (D37).** A senior calls `delegate_start`; the kernel validates the brief, creates the junior's worktree, and runs the junior as its own session with the `junior_worker` or `junior_reader` assignment. Its `cwd` and writable root are that worktree, so the junior rule (D13) holds on every engine without relying on subagent identity in hooks. The guard still checks `agent_id` / `agent_type` when an engine reports them.
- **The live company checkout changes only by release (D23, implemented).** Improvement writes `org/` (departments, roles, skills), `protocols/`, `improvement/` only inside its worktree. The merge is `improvement.merge`, and `tierForChange` makes it T3 when the diff touches a locked or approval-required path (CEO, COO, Verification definitions).

### 9. How agents talk to the kernel

Agents never touch the database or credentials. They call tools on one company MCP endpoint served by the supervisor on `127.0.0.1`. Each session gets its own bearer token, created with the session and bound to its id, role and ticket; the tool list is chosen from that binding, never from anything the agent sends (D7, amended by D36). Every engine that speaks MCP reaches the same tools the same way.

| Tool | Roles | Effect |
|---|---|---|
| `ticket_get`, `ticket_list` | seniors | own department; CEO sees all |
| `ticket_create` | any senior, CEO | a ticket for any enabled department, state `new` (CEO triages; without a CEO, the Operator's inbox). Improvement's tickets for itself are auto-triaged |
| `ticket_update` | owning senior | `in_progress → ready_for_verification` or `blocked`, with a note |
| `ticket_triage` | CEO | `new → triaged` (department, action, priority) or `declined` |
| `ticket_unblock` | CEO | `blocked → triaged` with a note, or `declined` |
| `brief_validate`, `return_validate` | seniors | same code as the CLI |
| `verdict_submit` | Verification | approve / reject / cannot-score |
| `proposal_submit` | CEO | for `needs_proposal` tickets → `needs_review` (or the inbox without a COO) |
| `proposal_review` | COO | concur / object / needs-info |
| `action_request` | seniors | request merge, deploy or publish for a `verified` ticket; the kernel decides (§4). It never executes T2/T3 without the approval path |
| `report_write` | CEO, Operations | digest narrative, incident note, health line → `reports/` |
| `issue_file` | all | a proposal to change a locked file → inbox (never a PR) |

| `delegate_start` | seniors (roles with `delegate`) | validate a brief, create `t-<id>-<brief>`, start a junior session; returns a handle. Counts against `juniors.max_per_task` and the senior's budget share |
| `delegate_wait` | seniors | wait for one or more handles; returns each validated return form (or the failure) |

Juniors get no company tools: their token carries an empty tool list, and the guard also blocks `mcp__company__*` calls carrying an `agent_id`.

### 10. Interrupts and tripwires

**Interrupts** (`control/interrupts.json`, written only through the Operator's `holdco interrupt`):

| Level | Supervisor action (in addition to the hook blocking tool calls) |
|---|---|
| L1 | abort that agent's sessions; flag their tickets `interrupt:L1` (kept: branch, worktree, attempts) |
| L2 | same for the whole department |
| L3 | abort Improvement sessions; disable release and improvement jobs; graduation proposals frozen |
| L4 | Abort sessions, restore organization files and rubrics from the previous release, commit only those paths and tag the result. Keep L4 active if recovery fails or would overwrite local changes. |
| L5 | abort all; suspend executors and envelopes; dispatch off; critical alert |

`holdco resume <level> <target>` clears a flag; flagged tickets return to their previous state with no attempt penalty.

**Tripwires** (every one listed in `governance/interrupts.md` §3 has a detector; D27):

| Tripwire | Detector | Raises |
|---|---|---|
| One hour of department usage above both `dept_spend_spike_x` × hourly average (up to 7 days) and `session_max_usd` after 24 h of history | tripwires job, ledger | Metered model budget raises L2. Advisory mode warns at most once an hour per department. |
| A metered share is exhausted or an envelope specifies `pause_department` and is exceeded | ledger and action reservations | L2 on the spending department |
| Same tool error > `loop_threshold` times | per-session counter over the event stream (`SessionEvent`) | L1 on the agent |
| Write attempt to a locked path | the guard returns `Blocked(locked)` (in-process, or logged by the binary hook and seen as a `blocked` event) | L1 on the agent + alert |
| COO approves a canary | `proposal_review` handler | L3 + alert |
| Secret pattern in tool output, a diff, or an outgoing message | scan of command and message events; executors scan diffs and messages before running | L5 |
| Release causes a demotion or tripwire within `release.watch` | release-watch job | L4 |
| Audit missed `freeze_after_missed` times | audit-watch job | L3 (freezes graduation and improvement) |

The binary hook used by unsupervised sessions blocks and logs, but cannot raise interrupts.

### 11. Jobs

| Job | Schedule | Does |
|---|---|---|
| heartbeat | every `runtime.tick` | ping the heartbeat URL |
| dispatch | every tick | §5 |
| reaper | every tick | §7 |
| tripwires | every tick | §10 |
| challenge-window | every tick | finalize T2 actions past `windows.t2_internal` / `t2_external` |
| ceo-cycle | regular `executive.ceo_cycle` and debounced changes to work, strategy, measurements or decisions | One CEO session for triage, proposals, blocked work and allocation. A valid plan suppresses idle retries. |
| swarm | after verification and ordinary production, at most once per kind per rolling day | One durable investigation, two independent readers and a reviewer with the option to abstain. See [D116 and D117](README.md). |
| inbox-batch | daily at `inbox.batch_at` (company time zone) | summarize open routine items; urgent items alerted at once when filed (D52); items past `timeout` reject every tick |
| digest | weekly at `policy.digest` | the kernel renders every deterministic section from the database (goals data, anomalies, sample list, org changes, executive health, pending T3, unresolved assumptions); the CEO adds narrative if present. A failed CEO session never skips the digest (Constitution 6.3) |
| improvement-cycle | with recent completions after one week, or two days for ten completions | Diagnose broader operational signals. Repeated producer failures enter the independent review path when eligible. |
| candidate | on an Improvement merge (or daily when one is pending) | tag `rc-<n>`; replay gate when judge-side files changed (D54); then `canary_traffic` of production sessions run on it (D53) |
| candidate-watch | every tick while a candidate exists | demotion → withdraw; after `release.watch`, promote to `r<n>` or withdraw on regression |
| release-watch | every tick for `release.watch` after a release | attributable demotion or tripwire → L4 (which also withdraws any candidate) |
| audit-watch | weekly | missed audits → L3 + alert |
| config-watch | on file change | validate, then swap (02) |

### 12. Budget

Metered model sessions, questions and translations share the monthly company and department balance (D110). Check both after subtracting in-flight caps. Charge questions and translations to the executive share. Questions request up to USD 5. Translations request up to USD 0.50 per call and USD 1 per rolling 24 hours. Each request also respects `session_max_usd`. The kernel books all reported usage, including overruns. Claude receives `maxBudgetUsd`. Codex reports usage after a turn. Set any hard spending limit at the provider.

External actions have their own envelopes (D105). Count all actions sharing an envelope. Daily and weekly limits use trailing 24-hour and 7-day windows. Monthly limits start at midnight on the first in `company.timezone`. The next attempt may reach the limit exactly. Each USD attempt reserves `max_cost_usd` before the command starts. Keep the reservation until a matching receipt arrives, even across a month boundary. Book the actual charge. Restore funds only against verified full refund evidence (D108). A manual request reserves funds until declined or recorded as performed. Unknown charges and either `policy.t3` threshold exceeded require T3. An envelope overage below those thresholds needs at least T2. A change in price invalidates an outstanding approval.

### 13. Alerts and the dead man's switch

| Severity | Examples | Delivery |
|---|---|---|
| critical | L5, secret detected, tripwire, supervisor crash loop | immediately, every channel |
| warning | share at 80%, ticket blocked, COO timeout, doctor warning | hourly roll-up |
| info | inbox batch, digest, release notes | on schedule |

For Operator decisions, the open inbox is also the delivery queue ([D120](../reviews/2026-12-13-always-on.md)). The daily job records its cutoff so a restart can recover unsent routine requests. A channel confirms with HTTP success and Telegram must also return `ok: true`. The supervisor remembers confirmed destinations and retries the rest after 1, 2, 4, 8, 16, 32 and then 60 minutes while the item stays open. Urgent items keep their own confirmation and never enter the routine batch. A crash between acceptance and recording it can repeat a notification. Notification delivery cannot approve or repeat an action.

For quota warnings the key is the engine and window ID. A change of less than one poll interval (five minutes) in a provider's reported reset time counts as the same window for alerting. A failed channel retries at the next poll if the reading is still current and over the threshold. Admission uses the exact reset time. Other announcements are best effort.

The supervisor pings `heartbeat_url_env` every tick. An external monitor alerts when pings stop, including when the host, service manager and supervisor are all down.

### 14. State schema (SQLite, `.holdco/state.db`)

| Table | Key columns |
|---|---|
| `tickets` | id, project, department, action_type, state, approval_stage, interrupt_flag, priority, goal, why, done_criteria, opened_by, attempts, lease_holder, lease_expires, window_closes_at |
| `ticket_events` | ticket_id, at, actor, from_state, to_state, note (append-only) |
| `sessions` | id, ticket_id, parent_session (juniors), role, engine, model, effort, engine_session_id, worktree, release (the org tag it ran on), started_at, ended_at, status, turns, cost_usd, cost_source, transcript_path |
| `ledger` | at, role, project, session_id, usd, source (`engine` / `price_table` / `reconciliation`) (append-only) |
| `action_log` | at, actor, ticket_id, action_type, effective_tier, forced_by, inputs, outputs, score, approvals, undo |
| `swarm_rounds` | Scope, evidence and its fingerprint, analysis allowance, decision, ticket and candidate release. One open round. Attempts use `SWARM-<id>-A`, `-B` and `-review` in the session journal. |
| `inbox` | id, kind (`cannot_score` / `t3` / `t2_objection` / `coo_timeout` / `triage` / `blocked` / `graduation` / `issue` / `manual_action` / `candidate_withdrawn`), urgency, payload, status, decided_at, decision, note, batched_at |
| `verdicts`, `labels`, `audit_work`, `demotions`, `audits` | Each blind label records the graded ticket snapshot and verdict reference in `audit_work`. See evals/README.md. |
| `releases` | tag, at, watch_until, changes, status (`released` / `candidate` / `promoted` / `withdrawn`), promoted_to |
| `replays` | candidate, ticket_id, operator_verdict, recorded_verdict, candidate_verdict, cost_usd (D54) |

### 15. Failure modes

| Failure | Detected by | Response |
|---|---|---|
| Session dies | no result; lease stops renewing | reaper requeues; past `max_attempts` → `blocked` |
| Session hangs | `session_timeout` | abort, requeue |
| Supervisor crashes | service manager | restart; boot recovery |
| Host down | heartbeat silence | external switch alerts |
| Model API 429 / 5xx, expired login, no credit (D98) | `error` outcome with a `fault` | ticket requeued with no attempt; no session starts on that engine for 1 min, then one tries, doubling to 30 min while it keeps failing; warning (critical for login and credit, which need the Operator: `holdco engines resume <engine>` after fixing) |
| A kernel check cannot run (D98) | no exit status, exit 126/127, or the sandbox wrapper failed | not a rejection: checked again after 1 min; twice on one head → `blocked` |
| Budget exhausted | ledger | role skipped by the gate; warning at 80% |
| COO silent | `blocked_after` | item goes to the inbox |
| CEO session fails | outcome | proposals and triage retry next cycle; digest still rendered by the kernel |
| `company.yaml` broken | config-watch | keep previous config; alert |
| Hook binary missing | settings wrapper | unsupervised tool calls fail closed; doctor fails |
| Sandbox unavailable | `failIfUnavailable` | session refuses to start; critical alert |
| DB locked or corrupt | Store errors | halt dispatch; critical alert; daily backups in `.holdco/backups/` |

---

## 한국어

### 1. 모양

위 다이어그램과 표와 같습니다. 각 상자는 Effect 서비스(`Context` 태그 + 실제·테스트 `Layer`)이고, 전체가 하나의 `Scope` 아래 하나의 Effect 프로그램입니다. 새로 생긴 서비스는 둘입니다. `Org`는 에이전트 정의와 프롬프트를 작업 트리가 아니라 **최신 릴리스 태그에서** 읽고(D23), `Worktrees`는 세션마다 워크트리를 만들고 지웁니다(D22).

### 2. 부팅 절차

1. **설정** 디코딩. 실패하면 기록·경보 시도·비정상 종료(서비스 관리자가 재시작, 하트비트가 끊겨 외부 스위치 발동)
2. **사전 점검**: 훅 바이너리, 샌드박스 의존성, 모델 API 키, 알림 채널, 릴리스 태그 `r0` 이상 존재, 제공사 한도 미설정 경고
3. **저장소** 열기와 마이그레이션
4. **복구**: 이전 부팅의 임대를 즉시 만료시켜 `attempts + 1`로 재대기(`max_attempts` 초과 시 `blocked`), 종료 기록 없는 세션은 `crashed`, 닫힌 티켓의 워크트리 정리, 아직 `started`인 실행기 행동 로그 행은 결과 불명으로 티켓을 blocked하고 긴급 복구 항목을 올림(다시 실행 안 함, D85). 행에는 캡처한 출력 끝부분과 선택적 `postcheck` 결과가 남고, 멱등 키는 (티켓, 행동)마다 고정이며 실행 회차는 `HOLDCO_ATTEMPT`입니다. 정상 종료 시에는 `runtime.executor_stop_grace`(기본 30초)까지 실행 중인 실행기를 기다린 뒤에야 프로세스 그룹을 종료해 결과 불명으로 표시합니다
5. **인터럽트**는 L5를 먼저 확인합니다. 제어 파일이 없거나 읽을 수 없어도 정지합니다. 대기 중인 L4는 전체 정지가 풀린 뒤에 처리합니다(§10).
6. **작업 시작**과 알림(부팅 ID, 커널 버전, 릴리스 태그)

### 3. 세션 관문

세션을 띄우는 모든 작업(배분, CEO 주기, COO 검토, 다이제스트 서술, 개선)은 하나의 관문을 통과합니다. 역할과 부서에 인터럽트가 없을 것, 그 역할의 예산 몫에 최소 세션만큼 여유가 있을 것(경영진·검증·개선도 다른 부서처럼 몫이 있음), 슬롯이 비어 있을 것. 슬롯은 **검증 → 경영진 → 생산 작업** 순으로 배정해서, 끝난 일이 판정·승인된 뒤에 새 일이 시작되게 합니다.

### 4. 티켓 파이프라인 (D25)

모든 상태에는 주인이 정확히 하나 있고, 슈퍼바이저가 그 주인을 배분합니다. 막다른 상태는 없습니다.

| 상태 | 주인 | 일어나는 일 |
|---|---|---|
| `new` | CEO(매 주기 분류) | `triaged` 또는 `declined`. CEO가 없으면 운영자 일일 인박스의 분류 항목 |
| `triaged`, `rejected` | 생산 부서 시니어 | 티켓 워크트리 `t-<id>`에서 세션 |
| `in_progress` | 그 세션 | `ticket_update`로 `ready_for_verification` 또는 `blocked` |
| `ready_for_verification` | 검증 | PR head의 새 읽기 전용 워크트리 `v-<id>`에서 세션. `verified` 또는 `rejected`(반려도 시도 1회로 셈) |
| `verified` | 커널 | diff에 `tierForChange` 적용. T0/T1이고 게이트 충족이면 실행기가 실행 후 `done`. T2/T3는 `awaiting_approval`(단계 `needs_proposal`) |
| `awaiting_approval` / `needs_proposal` | CEO(다음 주기에 묶어서) | `approvals.md` §2 형식의 제안 → `needs_review`. CEO가 없으면 커널이 티켓과 PR로 초안 작성 |
| `awaiting_approval` / `needs_review` | COO | 동의 시 T2는 실행기가 실행하고 이의제기 창이 열린 채 `done`, T3는 COO 입장을 첨부해 인박스로. 반대 시 양측 입장으로 인박스. `blocked_after` 안에 응답이 없으면 인박스. COO가 없으면 이 단계를 건너뛰고 전부 인박스(T2가 T3로) |
| `awaiting_approval` / `inbox` | 운영자 | 승인 시 실행기 실행 후 `done`, 거절이나 시한 초과 시 `declined` |
| `done`, 이의제기 창 열림 | 운영자가 롤백 가능 | `challenge-window` 작업이 창이 지나면 확정, `holdco rollback`이면 `rolled_back` |
| `blocked` | CEO(매 주기) | 해제해서 `triaged`, 범위 재조정(새 티켓), 또는 `declined`. `blocked_after`보다 오래되거나 CEO가 없으면 운영자 인박스 |
| `interrupt:L1/L2` 표시가 붙은 모든 상태 | — | 해제될 때까지 배분에서 제외, 시도 횟수 증가 없음 |

모든 전이는 `ticket_events`에 기록되며, M2의 속성 기반 테스트가 모든 상태에서 주인들의 행동만으로 `done`·`declined`·`rolled_back` 중 하나에 도달할 수 있는지 확인합니다.

### 5. 배분

L4/L5면 아무것도 하지 않습니다. 매 틱 검증 대기 → 승인 대기(CEO·COO 단계, 묶음) → 작업 대기 순으로, 각 단계 안에서는 (프로젝트 등급, 우선순위, 나이) 순으로 봅니다. 인터럽트 표시가 있으면 건너뛰고, 관문을 통과하면 임대를 잡고, 워크트리를 만들고, 세션을 띄웁니다. `verified` 티켓은 세션이 필요 없어서 커널이 같은 틱에 처리합니다.

### 6. 세션

티켓당 세션 하나이며(D5), 회사 레포의 **최신 릴리스 태그**(D23), 티켓 워크트리, `company.yaml`로 조립합니다. 세션은 엔진 중립입니다(D35). 커널이 `SessionSpec` 하나를 만들고, `company.yaml`의 `roles.<종류>` 배정(D34)이 가리키는 어댑터에 넘기면 어댑터가 자기 엔진 옵션으로 번역합니다. 표는 위와 같고, 핵심은 다음과 같습니다.
- `cwd`는 세션 자신의 워크트리입니다. 부서·검증 세션은 프로젝트 워크트리, CEO·COO는 회사 라이브 체크아웃(읽기 전용), 개선팀은 회사 레포의 워크트리 `imp-<id>`.
- **지시문은 텍스트로만 들어갑니다.** 회사 `AGENTS.md`, 부서 헌장, 역할 프롬프트, 프로젝트의 `AGENTS.md`(또는 `CLAUDE.md`)를 커널이 읽어 붙입니다. Claude는 시스템 프롬프트에 덧붙이고, 시스템 프롬프트 옵션이 없는 Codex는 첫 입력 앞에 붙입니다.
- **프로젝트 설정은 로드하지 않습니다.** Claude는 프로젝트 세션에서 `settingSources: []`(회사 세션은 `["project"]` + 라이브 체크아웃을 `projectConfigRoot`로), Codex는 커널이 `.holdco/sessions/` 아래에 만든 세션 전용 `CODEX_HOME`을 써서 `~/.codex`나 프로젝트의 설정이 아무것도 들어오지 않습니다. 에이전트가 프로젝트에 훅을 심어 다음 세션에서 샌드박스 밖으로 실행시키는 경로가 이걸로 닫힙니다.
- **가드는 두 레포를 모두 압니다(D24).** Claude는 프로세스 내 `PreToolUse` 훅이 `spec.guard`를 부르고, Codex는 같은 판정 코드를 담은 컴파일 바이너리를 생성된 홈에 커맨드 훅으로 등록합니다.
- **예산.** Claude에는 `maxBudgetUsd`를 전달합니다. Codex는 턴 종료 시 사용량을 알려 주므로 요청 금액을 초과할 수 있습니다.
- 회사 도구는 두 엔진 모두 같은 MCP 엔드포인트로 받습니다(D36). 엔진 고유 서브에이전트는 끕니다(D37).

결과 매핑은 위 표와 같습니다. D98: 오류의 원인이 엔진 쪽(한도, 크레딧, 로그인, 장애)이면 시도 횟수 없이 재대기하고, 그 엔진은 1분(계속 실패하면 최대 30분까지 두 배씩) 기다린 뒤 세션 하나로 다시 시도합니다. 커널 검사가 스스로 종료에 이르지 못한 경우(타임아웃 종료, 시작 실패, 샌드박스 래퍼 실패)는 반려가 아니며, 1분 뒤 다시 검사하고 같은 헤드에서 두 번 그러면 `blocked`로 보냅니다. 어댑터는 엔진별 결과 타입 대신 `Outcome` 하나를 돌려주고, 인터럽트로 중단된 세션은 시도 횟수 없이 표시만 붙습니다. `max_attempts`를 넘으면 `blocked`(주인은 CEO, 없으면 운영자)가 됩니다. 원장에는 비용과 출처(`engine` 또는 `price_table`)를 함께 기록합니다.

### 7. 임대와 크래시 복구

위 SQL과 같습니다. 회수 SQL이 `max_attempts`를 확인해서 크래시를 반복하는 티켓은 `blocked`로 끝나고, 무한 루프가 생기지 않습니다. 재대기 상태는 티켓이 배분된 원래 상태입니다(부서 작업이면 `triaged`, 죽은 검증 세션이면 `ready_for_verification`).

### 8. 워크트리와 레포

- **모든 세션은 자기 작업 트리를 갖습니다(D22).** 두 세션이 체크아웃을 공유하는 일은 없습니다. 배정은 위 표와 같습니다.
- **프로젝트는 각자의 레포에 둡니다(D12).**
- **두 레포를 아는 가드(D24, 구현 완료).** 경로는 실제로 귀속되는 레포 기준으로 판단하므로, 프로젝트 세션이 절대 경로로 `/…/company/company.yaml`을 쓸 수 없습니다. 모든 프로젝트는 `.claude/settings*`, `.claude/hooks/`, `.claude/agents/`, `.claude/skills/`, `.mcp.json`, `.codex/`가 커널 고정으로 잠기고, `projects[].locked` 글롭이 추가로 잠깁니다.
- **주니어는 커널 세션입니다(D37).** 시니어가 `delegate_start`를 부르면 커널이 지시서를 검증하고 주니어 워크트리를 만든 뒤, `junior_worker` 또는 `junior_reader` 배정으로 별도 세션을 띄웁니다. `cwd`와 쓰기 가능 경로가 그 워크트리이므로, 훅이 서브에이전트 신원을 알려주는지와 무관하게 모든 엔진에서 주니어 규칙(D13)이 지켜집니다. 엔진이 `agent_id`·`agent_type`을 주면 가드가 그것도 확인합니다.
- **회사 라이브 체크아웃은 릴리스로만 바뀝니다(D23, 구현 완료).** 개선팀은 조직 정의 파일을 자기 워크트리 안에서만 쓸 수 있습니다. 머지는 `improvement.merge`이고, diff가 잠긴 경로나 승인 필요 경로(CEO·COO·검증 정의)를 건드리면 `tierForChange`가 T3로 만듭니다.

### 9. 에이전트가 커널과 대화하는 방법

에이전트는 DB나 자격 증명을 절대 만지지 않습니다. 슈퍼바이저가 `127.0.0.1`에 띄운 회사 MCP 엔드포인트 하나로 도구를 부르고, 세션마다 세션 ID·역할·티켓에 묶인 전용 토큰을 받습니다. 도구 목록은 이 토큰의 바인딩으로 정하며 에이전트가 보내는 값은 보지 않습니다(D7, D36에서 수정). MCP를 쓰는 엔진은 모두 같은 도구를 같은 방식으로 씁니다. 시니어는 `delegate_start`·`delegate_wait`로 주니어를 띄우고 반환서를 받으며, 주니어 토큰에는 도구가 하나도 없습니다.

도구 목록은 위 표와 같습니다. 리뷰 이후 바뀐 점: `ticket_create`는 부서 헌장대로 모든 시니어가 쓸 수 있고(`new` 상태로 생성, CEO가 분류, CEO가 없으면 운영자 인박스), 개선팀이 자기에게 여는 티켓은 자동 분류됩니다. `ticket_unblock`(CEO)이 추가됐습니다. `proposal_submit`은 `needs_proposal` 티켓에 대해서만 쓰고, `action_request`는 T2/T3를 승인 경로 없이 절대 실행하지 않습니다.

### 10. 인터럽트와 트립와이어

**인터럽트**는 L1·L2 대상의 세션을 중단하고 해당 티켓에 표시를 남겨 재배정을 막습니다. 브랜치와 작업 트리, 시도 횟수는 유지합니다. L3는 개선 작업과 재평가, 릴리스, 승격을 동결합니다. L4는 세션을 중단하고 이전 태그의 조직 파일과 평가 기준을 복구한 뒤 새 릴리스로 기록합니다. 로컬 작업을 덮어써야 하거나 복구에 실패하면 L4를 유지합니다. L5는 L4보다 우선하며 전체 배정과 실행을 멈춥니다.

**트립와이어**: `governance/interrupts.md` §3의 모든 항목에 감지기가 있습니다(D27). 위 표와 같습니다. 부서 지출 급증(24시간 이상 관측한 뒤 시간당 평균의 설정 배수와 세션 기준액을 모두 초과하면 종량제는 L2, 구독형 안내 모드는 부서별 시간당 한 번 경고), 월 몫이나 위임 범위 100%(L2), 같은 툴 오류 반복(L1), 잠긴 경로 쓰기 시도(L1 + 경보), COO의 카나리 승인(L3 + 경보), 툴 출력·diff·외부 메시지의 시크릿 패턴(L5), 릴리스 감시 기간 내 강등이나 트립와이어(L4), 감사 누락(L3). 슈퍼바이저 밖 세션의 바이너리 훅은 막고 기록할 뿐 인터럽트를 걸 수는 없습니다.

### 11. 작업

위 표와 같습니다. 추가된 작업은 `challenge-window`(T2 이의제기 창 확정), `improvement-cycle`(실적이 있는 주에 운영 진단, 10건 완료 시 2일 간격), `swarm`(일반 작업 배정 뒤 두 가설을 독립 검토), `release-watch`(릴리스 후 감시 기간 동안 L4 트리거)입니다. **다이제스트는 커널이 DB에서 결정론적 섹션을 전부 직접 렌더링**하고, CEO가 있으면 서술만 더합니다. CEO 세션이 실패해도 다이제스트는 빠지지 않습니다(헌법 6.3).

### 12. 예산

종량제는 모델 세션·질의·번역 모두 진행 중인 요청액을 회사·부서 월 잔액에서 먼저 뺍니다(D110). 질의와 번역은 경영진 몫에 부과합니다. 질의는 최대 5달러, 번역은 회당 0.50달러·최근 24시간 1달러 범위에서 요청하며 모든 경로에 `session_max_usd`도 적용합니다. Claude에는 `maxBudgetUsd`를 전달하고 Codex는 턴 종료 후 사용량을 보고합니다. 초과분도 전액 기록하므로 실제 지출 한도는 제공사에서 설정하세요.

외부 행동은 별도 위임 범위로 관리합니다(D105). 같은 범위의 행동을 함께 집계하며, 일·주는 최근 24시간·7일, 월은 `company.timezone` 기준 매월 1일 자정부터 계산합니다. 한도와 같으면 허용합니다. USD는 명령 시작 전에 `max_cost_usd`를 반영합니다. 월이 지나도 영수증 확인 전에는 예약액을 유지합니다. 확인된 실제 금액으로 정산하고 원결제와 일치하는 전액 환불 증거가 있어야 한도를 복원합니다(D108). 수동 요청은 대기 중에도 반영하며 거절 시 해제하고 승인 시 한 건으로 기록합니다. 금액 불명 또는 `policy.t3`의 건별·월별 기준 초과는 T3, 위임 한도 초과는 최소 T2입니다. 대기 중 가격이 바뀌면 기존 승인은 무효입니다.

### 13. 알림과 데드맨 스위치

운영자 결정이 필요한 알림은 열린 인박스 항목에서 다시 만듭니다([D120](../reviews/2026-12-13-always-on.md)). 긴급 항목은 바로 보내고 일반 항목은 정시 요약에 포함합니다. HTTP 성공 응답을 확인하고 텔레그램은 `ok: true`도 검사합니다. 수락하지 않은 채널은 1분부터 두 배씩 최대 1시간 간격으로 재시도합니다. 운영자가 결정하거나 항목이 만료되면 재시도를 중단합니다. 상대가 수락한 직후 기록 전에 중단되면 알림이 중복될 수 있습니다. 이 과정에서 승인이나 외부 행동을 반복하지 않습니다.

한도 경고는 엔진과 사용 기간별로 기록합니다. 리셋 시각이 조회 간격인 5분 미만으로 달라져도 경고는 한 번만 보냅니다. 전송 실패 시 다음 조회에서도 한도 초과가 유효하면 실패한 채널에만 재시도합니다. 세션 시작 여부는 실제 리셋 시각으로 판단합니다. 다른 일반 공지는 별도로 재시도하지 않습니다. 외부 하트비트는 호스트·서비스 관리자·슈퍼바이저가 모두 중단된 상황도 감지합니다.

### 14. 상태 스키마

위 표와 같습니다. `tickets`에 `approval_stage`, `interrupt_flag`, `window_closes_at`이, `action_log`에 `forced_by`(T3로 강제한 경로)가, 인박스 종류에 `coo_timeout`·`triage`·`blocked`가, 그리고 `releases` 테이블이 추가됐습니다.

### 15. 장애 모드

위 표와 같습니다. 추가된 항목: COO 무응답은 인박스로, CEO 세션 실패는 다음 주기 재시도와 커널 다이제스트로, 크래시 반복은 `max_attempts` 이후 `blocked`로 끝납니다.

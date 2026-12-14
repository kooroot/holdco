# Product feedback and decision memory

Holdco can accept product observations from an Operator-controlled collector and reuse
explicit Operator decisions. An incident can create work. An outcome records evidence on a completed ticket. Both leave authorization unchanged.
Existing companies gain the two SQLite tables when they next open their state store.
No company template regeneration or policy change is required.

Holdco is a standalone agent-company runtime. Its kernel owns work intake, scoped
decision memory, policy enforcement, execution verification and cost accounting.
Project-specific data sources, thresholds and business logic belong in optional
external adapters; no particular business or product is required to run Holdco.

## 1. Connect a product observation

A collector writes a JSON file and invokes `holdco observe <file> --dir <company>`.
This is a local, trusted ingestion boundary, not a public webhook. The producer needs
access to the company state; do not give that access to agents or external callers.
Strip secrets and personal data before ingestion. No new credentials are configured
or external services contacted by Holdco itself.

Example producer (replace project with the registered project's id):

```ts
const observation = {
  id: "probe-20261030-1200", // stable event id; retry with exactly the same payload
  project: "app",
  source: "service-monitor",
  fingerprint: "api-latency", // same incident while its ticket remains open
  observed_at: Date.now(),
  summary: "API latency exceeds its service objective",
  evidence: ["service health probe: p95 response time is 1200ms"],
  done_criteria: ["p95 response time is below 500ms on three consecutive probe runs"],
  department: "engineering",
  metric: { name: "p95-latency", value: 1200, target: 500, unit: "milliseconds" },
}
await Bun.write("/tmp/service-observation.json", JSON.stringify(observation))
```

```sh
holdco observe /tmp/service-observation.json --dir /path/to/company
```

Send this incident shape when the collector observes a problem. The collector owns its thresholds. Inputs must be at most seven days old (one minute future
clock skew allowed), reference an enabled producing department and registered project,
and contain evidence and acceptance criteria. Extra fields such as action or command
are rejected. Limits on text and arrays keep context bounded.

The event key is `(project, source, id)`. Replaying it returns the original ticket;
changing its content is an error. Further events with the same
`(project, source, fingerprint)` reuse an open ticket. A recurrence after a terminal
ticket creates a new investigation. The insert and ticket creation are one transaction.
The new ticket has **no action** and starts at `new`, so normal triage, independent
verification and authorization still apply. Latest observations are supplied to the
ticket's sessions as untrusted data. Metric acceptance criteria must be independently
checked; observations cannot mark a ticket complete.

### Record a follow-up without creating work

Use the same `holdco observe` command with `outcome_of` and a metric. This shape has no department or acceptance criteria. The collector supplies the ID of the completed ticket in its own project. The observation time must be strictly after the completion event, no later than receipt, and at most seven days old. Retries with the same event key and payload are safe. A diagnostic, unfinished or rolled-back ticket cannot receive a new outcome.

```ts
const followUp = {
  id: "probe-follow-up-01",
  project: "app",
  source: "service-monitor",
  fingerprint: "api-latency",
  observed_at: Date.now(),
  outcome_of: "ENG-7",
  summary: "Measured after rollout",
  evidence: ["p95 across 1,200 requests in the following hour"],
  metric: { name: "p95-latency", value: 410, target: 500, unit: "milliseconds" },
}
```

For growth experiments the selected proposal can cite a baseline supplied by the kernel. A later observation must match project, source, fingerprint, metric name, unit and target. A follow-up assigned to a different ticket is excluded. Without a cited baseline, the first ticket-specific measurement establishes a starting value. Later readings inform the next plan and leave that baseline intact. A baseline study cannot claim a product gain. Timing alone cannot establish causation. The Operator's collector remains the source of product data.

### When the kernel checks a growth experiment

Each growth proposal supplies `follow_up_hours` between 1 and 336 in whole hours. Selection records the winner’s interval. Delivery sets `due_at` once, using the ticket’s completion event. Rolling back before the check cancels it. An L4 or L5 halt defers the check until the supervisor resumes. SQLite preserves pending checks independently of the recent history shown in the dashboard.

The first eligible tick at or after `due_at` records `checked_at` and one result. `observed` means a comparable reading was available, `baseline` means a first reading established a starting point and `missing` means neither was available. The check reads stored observations only. The collector can report after the check, subject to the same event age limit. In `holdco swarm <id> --json`, `follow_up.result` preserves the original check while `outcome.status` reflects the latest evidence. See the [restart and delayed observation test](../reviews/2026-12-13-always-on.md).

## 2. Record a decision once

`holdco decision add decision.json` requires an interactive Operator terminal.
There is no agent-facing write tool. The store lives under the existing protected
`.holdco` boundary. Example input:

```ts
const decision = {
  id: "reliability-first-v1",
  project: "app", // null for a company-wide decision
  scope: "Current service-reliability milestone",
  decision: "Prioritize the service latency objective before new features",
  rationale: "Slow responses prevent users from completing existing workflows",
  evidence: ["Operator planning decision, 2026-10-30"],
  expires_at: Date.now() + 30 * 24 * 60 * 60 * 1000,
}
await Bun.write("/tmp/decision.json", JSON.stringify(decision))
```

```sh
holdco decision add /tmp/decision.json --dir /path/to/company
holdco decision list --project app --dir /path/to/company
holdco decision revoke reliability-first-v1 --dir /path/to/company
```

Records are immutable; revoke and add a new id to revise one. Expired and revoked
records are excluded. Executives see recent active decisions across projects; workers
and reviewers see company-wide records and the current ticket's project only. Up to
30 recent matching records are considered, with a bounded context budget; omitted
records are explicitly counted. This is scoped retrieval, not a semantic search index.
The agent must cite a decision's id and evidence, respect its scope, and escalate
conflicts or new judgments. These records never override policy or approve an action.

## 3. Check the actual result of an external action

An executor can declare a read-only `postcheck` with the same argv placeholders,
working directory, environment allowlist and per-command timeout as its command.
The probe must exit zero only when the intended state is observed. A bounded polling
probe can implement a settling window or several consecutive healthy observations.

```yaml
executors:
  deploy.staging:
    command: ["./scripts/deploy.sh", "staging", "{branch}"]
    cwd: project
    env: [DEPLOY_TOKEN]
    undo: ["./scripts/deploy.sh", "staging", "{previous}"]
    postcheck: ["./scripts/check-service-health.sh", "staging"]
    timeout: 2m
```

Define these project scripts before configuring them. Without `postcheck`, a successful command ends the ticket. If the command succeeds and the probe fails, the effect has been applied but remains unverified. The kernel preserves output and undo, blocks the ticket and opens an urgent `recovery` item. Decide that exact item from the CLI, dashboard or Telegram. Approval confirms the effect and closes the ticket. Rejection runs the recorded undo when available. Failed undo keeps the item open. Without an undo the Operator handles recovery manually. If the outcome of the original command is unknown, rejection declines the ticket without running anything.

This is a postcondition check, not continuous production monitoring. Keep the collector
running independently to detect subsequent regressions. `postcheck` cannot use
`{previous}` from the command's output: probe arguments are validated before the action.

## 4. Recovery evidence and useful work

For `rollback-tested` the kernel runs the registered project check twice, observes a changed fixture and verifies its exact restoration. Verification cites this result. The check must match the judgment session, branch commit and statement. See [the recovery rehearsal](08-execution-and-release.md#approved-commands-and-recovery-rehearsal-d109). Doctor checks prerequisites only.

The CEO no longer has a quota of 2–3 tickets per department. Its cycle asks for a
concrete strategy objective or observed evidence, an expected user/business outcome,
and measurable completion criteria. With no justified work it should wait. This is a
planning instruction, not a deterministic proof of business value; Operator audits
remain necessary. Period spend per completed ticket now includes failed work and
executive/review overhead, rather than only successful-ticket sessions.

## 한국어 운영 요약

- 수집기에서 실제 이상이 발견될 때 JSON을 만들고 `holdco observe`로 입력합니다.
  동일 이벤트는 멱등 처리하고 진행 중인 같은 장애는 한 티켓으로 모읍니다.
- 완료 후 측정값은 `outcome_of`에 해당 티켓 ID를 넣어 같은 명령으로 보냅니다. 이때 `metric`이 필수이고 `department`와 `done_criteria`는 생략합니다. 새 티켓은 열리지 않습니다. 프로젝트·출처·지문·지표명·단위·목표가 일치할 때만 전후 수치를 비교합니다. 사전에 기준값을 인용하지 않은 경우 첫 후속 관측만 기준값으로 표시하고 이후 수치는 다음 계획에 활용합니다.
- 성장 실험은 채택된 `follow_up_hours`에 따라 완료 1~336시간 뒤 저장된 관측을 한 번 확인합니다. 점검 전 철회하면 취소하고, L4·L5 중지 중에는 재개까지 미룹니다. `follow_up.result`가 `missing`이어도 나중에 도착한 유효한 값은 `outcome.status`에 반영됩니다. 수집기는 관측 시점부터 7일 이내에 값을 보내야 합니다.
- `holdco decision add`로 적용 범위·근거·만료가 있는 운영자 결정을 저장합니다.
  변경할 때는 기존 결정을 철회하고 새 ID로 등록합니다. 권한 승인을 대신하지 않습니다.
- 배포 실행기에 `postcheck`를 추가하면 명령 성공 이후 실제 상태도 확인합니다.
  실패하면 로그·복구 정보를 남기고 차단하며, 자동으로 재배포하지 않습니다.
- `rollback-tested`에는 동일한 판정 세션·커밋·작업 조건에 연결된 [커널 복구 시험](08-execution-and-release.md#승인-대상과-복구-시험-d109)과 검증 근거가 모두 필요합니다.
- 일감 수를 채우기 위한 지시를 제거하고, 실패·관리 비용까지 포함한 완료당 비용을 봅니다.

The examples use a fictional project named `app`. No external integration, scheduler
or production credentials are configured by this feature. Each company may choose
its own observation producers and postcondition probes without changing the kernel.

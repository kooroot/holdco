# 08 — Execution and Release: the parts that were left open

> Five mechanisms the first design named but did not specify: external executors, GitHub-based merges, the urgent inbox path, canary rollout of organization changes, and the replay gate. Each is defined here to the level the kernel implements.
> 처음 설계에서 이름만 있고 정의되지 않았던 다섯 장치 — 외부 실행기, GitHub 기반 머지, 긴급 인박스, 조직 변경의 카나리 배포, 리플레이 게이트 — 를 커널이 구현하는 수준까지 정의합니다.

---

## English

### 1. External executors (D50)

**Problem.** Deploys, publishes, outreach and credential actions had no executor, so every one landed in the inbox as "do it by hand". That is honest but it makes Operations and GTM departments pointless.

**Design.** The Operator declares, in `company.yaml`, how each such action is executed. The kernel runs it; agents never do.

```yaml
executors:
  deploy.staging:
    command: ["./scripts/deploy.sh", "staging", "{branch}"]
    cwd: project                       # project | company
    env: [DEPLOY_TOKEN]                # names from the Operator's env file; nothing else is passed
    undo: ["./scripts/deploy.sh", "staging", "{previous}"]
    timeout: 15m
  content.publish.company:
    command: ["bun", "scripts/publish.ts", "{deliverable}"]
    cwd: project
    env: [X_API_TOKEN]
```

- `command` and `undo` are argv arrays (no shell), with placeholders `{branch}`, `{ticket}`, `{deliverable}` (the path recorded in the ticket's `ticket_update` note), `{previous}` (the executor's recorded output `previous`, when the command prints a JSON line `{"previous": …}`).
- The process runs with the listed env names only, plus `PATH`/`HOME`, from the supervisor's environment (the env file). Secrets stay in the kernel (D14).
- Output and exit code go to `action_log.outputs`; the undo argv to `action_log.undo`, so `holdco rollback` can run it.
- External actions without an executor stay in the `manual_action` inbox (D46). A verified, unpriced `research.report`, `content.draft` or `ops.observe` with no executor or envelope can complete as a [withdrawable internal document](../operator-guide.md#6-how-it-improves-itself) after all normal approvals (D114).
- D107 and D109 require a passing `rollback-tested` verdict with nonempty evidence and a matching kernel check. A configured executor for this gate needs `undo`. See the rehearsal below.
- A failed `postcheck` after a successful command creates a non-expiring `recovery` item. Approve after inspection to mark the work done. Reject to run the recorded undo. A failed undo leaves the item open. Without a runnable undo, rejection declines the ticket and the Operator handles the effect manually. Non-payment undo receives `HOLDCO_IDEMPOTENCY_KEY=undo:<action-log-id>`. The command should deduplicate this key. If a crash interrupts undo, inspect external state before deciding again.
- The executor is itself an action at its registry tier: T0/T1 run after Verification; T2/T3 after approval, like merges.
- Executors run off the supervisor's tick (a child process with a kill-on-timeout); the ticket stays `verified`/`awaiting_approval` until the process ends. GitHub check-waiting is likewise one poll per tick until `merge_wait` passes, never a blocking sleep.
- `{deliverable}` is the path a senior writes in the `ticket_update` note as `deliverable: <path>` (`protocols/ticket-lifecycle.md`).
- **Crash safety (D85).** Before the command starts, the kernel claims the run: it commits an `action_log` row with `status = started` and an idempotency key `<ticket>:<action>` (prefixed with a stable company UUID for payments), passed to the command and the postcheck as `HOLDCO_IDEMPOTENCY_KEY`, and the run number as `HOLDCO_ATTEMPT`. The key is the same on every retry of that action on the ticket, so a script that applied part of its work and exited non-zero can recognise the repeat (and `HOLDCO_ATTEMPT` tells it that it is one). The claim is refused while a run of the same action on the same ticket is `started` or `unknown`, or when the ticket's state has changed since the supervisor read it; a ticket with a running command is not re-classified or re-routed. The result settles that row once (`done`); a late result for a row already settled changes nothing. A row still `started` when the supervisor boots, a command killed by its timeout or a signal, or a kernel error while it ran is an **unknown outcome**: the row becomes `unknown`, the ticket is blocked with a note starting `outcome unknown:`, and the Operator gets an urgent `recovery` item and a critical alert. The kernel never re-runs it on its own: approve = you checked it took effect (done); reject = declined, nothing is run again (open a new ticket to run it again). Moving a ticket out of `blocked` supersedes its open `blocked` inbox item, and expiry handles each inbox item on its own, so a stale item can no longer abort a tick. While the recovery item is open, the store refuses any other transition out of `blocked` (an unblock or a triage by the CEO, the CLI or the dashboard), and if a ticket ever reaches execution again the claim is refused and it is blocked again: to run the action again, open a new ticket. The CLI (`holdco inbox approve|reject`), the dashboard and Telegram all settle the item. A spawn error or a non-zero exit is still a known failure (rejected, retried within `max_attempts`).

#### Payment receipts (D108)

For an action with a USD envelope set `actions[].max_cost_usd` and declare a separate read-only `receipt` command. Before starting the payer the kernel commits its key, lookup, reservation and action together. The payer must enforce `HOLDCO_MAX_COST_USD` and deduplicate `HOLDCO_IDEMPOTENCY_KEY` at the provider. The undo must deduplicate `undo:<original-key>` and refund `HOLDCO_CHARGE_ID` in full. Test those guarantees with the provider before enabling a live executor.

```yaml
executors:
  data.buy:
    cwd: company
    command: ["./billing", "charge", "{ticket}"]
    undo: ["./billing", "refund"]
    receipt: ["./billing", "lookup"]
    env: [BILLING_TOKEN]
```

Implement the three operations in a standalone program. Lookup reads `HOLDCO_RECEIPT_KIND` (`charge` or `refund`), the operation's `HOLDCO_IDEMPOTENCY_KEY`, its maximum and, on refund, `HOLDCO_CHARGE_ID`. Return one JSON object on stdout within ten seconds. Use the actual key in each response and a unique provider ID per operation. If undo requires `{previous}`, include `previous` in the charge proof so a restart can reconstruct the command.

```json
{"id":"pay-42","kind":"charge","key":"example:ENG-1:data.buy","amount_usd":12.75}
```

```json
{"id":"refund-42","kind":"refund","key":"undo:example:ENG-1:data.buy","amount_usd":12.75,"charge_id":"pay-42"}
```

A matching receipt settles the actual amount. An overcharge stays visible and requires review. Missing or inconsistent proof retains the reservation. After an interruption the supervisor or `holdco reconcile <log-id>` repeats only the lookup. Check delivery separately before deciding recovery. For a verified charge with rejected delivery, no refund is issued on rejection. An explicit `holdco rollback <log-id>` can still refund the charge while the ticket stays declined. An already requested refund closes once the exact proof arrives. A provider that never accepted a request may have no receipt. Inspect its records before taking further action. A lookup must never create a payment or a refund.

#### Approved commands and recovery rehearsal (D109)

The version covers the working directory, executor definition, resolved executable and a fixed script immediately after a recognized interpreter. Use standalone entry files with fixed dependencies. An interpreter flag, dynamic program name or `env` launcher cannot specify that script. System programs stay at their installed paths. Other entry files are copied to `.holdco/artifacts/<sha256>/` before dispatch. These hashes do not attest imported dependencies, credentials or remote services. A changed command needs fresh verification. Undo and receipt lookup verify the saved command before running it.

For a `rollback-tested` action, register a project check, for example `holdco project check app rollback-tested sh scripts/rehearse.sh`. The kernel runs it twice in the ticket branch's read-only verification checkout under Seatbelt or bubblewrap, offline, with only a temporary directory writable. On `HOLDCO_ROLLBACK_PHASE=apply`, exercise the project's deployment logic against `HOLDCO_ROLLBACK_FIXTURE`, a file populated by the kernel. On `undo` restore its original bytes. Use the same temporary `HOME` for both phases and keep the fixture a regular file of at most 1 MiB. No live credentials, deployments or undo operations belong in this test. The kernel records the before, changed and restored hashes. Both phases must exit successfully. Verification cites that evidence. The decision checks the command, session, commit and statement again at execution time. The Operator still reviews how faithfully the rehearsal represents production.

### Known approximations

- Canary attribution is by time: any demotion while a candidate is under watch withdraws it, whether or not a candidate session caused it. Safe side; may withdraw a good candidate.
- The canary comparison is a raw rejection-rate difference over the watch window. Since D86 it is used only above a sample floor (`min_sessions`, `min_verdicts`; §4); above the floor it is still a raw difference, not a significance test. When `canary_traffic` is 1 the baseline has no production sessions in the window and its rate counts as 0, the strictest comparison.
- Two different things stop a duplicate under D85. The kernel's own guard is the durable claim: a run is claimed in the same write-locked transaction that checks for a `started` or `unknown` run of the action on the ticket, so the kernel never launches it twice. The idempotency key is for the target: the key is stable per (ticket, action), so it deduplicates at the target across the kernel's retries of a known failure (and a script's own retries inside a run), while `HOLDCO_ATTEMPT` says which run this is. Whether an interrupted command left its target consistent is the script's business and the Operator's call (the recovery item).
- A timeout kills the command's whole process group and settles the result within a short grace period even if a stray descendant holds the output pipes; once the deadline has passed the run is an unknown outcome whatever exit code arrives later. What the command printed before it was lost is kept on the `unknown` row (the tail of stdout and stderr), and when the executor declares a `postcheck` it is run once (at most 2 minutes) and its answer is stored on the row and summarised on the recovery item; the status stays unknown, since a probe is evidence, not proof. The captured output is checkpointed on the row (still `started`) before the postcheck runs, so a crash during the probe still leaves the evidence for boot recovery; only a crash while the command itself runs leaves just the reason.
- **Graceful stop.** `stop()` no longer abandons a running executor: it waits up to `runtime.executor_stop_grace` (default 30s), starts no new executor meanwhile, and only then kills the process groups, which become unknown outcomes (no postcheck is run at shutdown). The generated systemd unit sets `KillMode=mixed` (SIGTERM goes to the supervisor only, so the executors are not cut off before the grace) and `TimeoutStopSec` = grace + 60s; the launchd plist sets `ExitTimeOut` the same way. Both are fixed when the service is installed: after changing `executor_stop_grace`, run `holdco service restart` to regenerate them (a longer grace than the installed timeout is cut short by the service manager). The abort also covers the postcheck, and a run's abort listener is removed when it ends.
- Canary verdicts are attributed by ticket: a ticket with sessions on both releases counts on both sides.
- The merge executor (local and GitHub) is not yet behind the D85 write-ahead row; a crash mid-merge is recovered by git state (a merge is close to idempotent), not by the action log.

### 2. GitHub-based merges (D51)

**Problem.** The v1 merge executor merges locally and pushes `main`. Teams that gate merges on GitHub branch protection, CODEOWNERS and CI never see a pull request.

**Design.** Per project, `merge: local | github`.

- `github`: the executor pushes the ticket branch, opens a PR (`gh pr create`, idempotent on an existing PR), and merges it with `gh pr merge --merge` using the Operator's `gh` login (an org-scoped token in the env file). Branch protection and CODEOWNERS apply at that moment, which is the L-h layer in `05-security.md` doing its job; a refused merge becomes a `rejected` ticket with GitHub's reason.
- `ci-green`: with `github`, Verification can cite `gh pr checks`; the kernel additionally waits for checks to be green before merging (`merge_wait`, default 20m) and rejects on failure.
- Undo: `gh pr revert`-equivalent is a revert commit of the merge on the default branch, pushed.
- `local` (default) stays as today for repositories without a remote.

### 3. Urgent inbox path (D52)

**Problem.** `approvals.md` promised "urgent items: immediately"; the kernel only timed items out.

**Design.** Inbox items carry `urgency: routine | urgent`. Urgent items alert the Operator the moment they are filed (critical severity); routine items are summarized once a day at `policy.inbox.batch_at` (the `inbox-batch` job) and in the digest. Urgent by construction: a COO canary approval, a CEO–COO objection on a `core` project, `cannot-score` on a `core` project, a blocked ticket older than `blocked_after` on a `core` project, any L5. Everything else is routine. The timeout-to-reject rule applies to both.

### 4. Canary rollout of organization changes (D53)

**Problem.** An Improvement merge changed `main` and the next release switched every session to it at once; the only safety net was L4 after the fact.

**Design.** Releases have two steps.

1. **Candidate.** When Improvement's merge lands, the kernel tags `rc-<n>` instead of `r<n>`. For `policy.release.canary_traffic` of newly dispatched *production* sessions (not Verification, not executives), the kernel builds the session's organization from `rc-<n>`; the rest keep the current release. `sessions.release` records which one each session ran on.
2. **Promotion.** After `policy.release.watch`, the candidate is promoted to `r<n>` if, over the window, its sessions are not worse than the baseline: rejection rate on candidate sessions ≤ baseline + `max_regression`, and no demotion or tripwire attributable to a candidate session. Otherwise the candidate is withdrawn (`releases.status = withdrawn`), `main` is reverted to the release tag, and the Operator is told. A demotion during the window still raises L4 as before (D26), which now also withdraws the candidate.

3. **Sample floor (D86, D118).** Each version gets credit for its completed senior production sessions. For a verdict, the kernel finds the ticket's production lease in force for that attempt. An approval or rejection belongs to that producer's version, even when the judge runs on a different version or the ticket was later retried. Delegates, diagnostics, replays, planning and review sessions add no production samples. `cannot-score` contributes no verdict. The dashboard and promotion decision use the same [sample query](../../packages/kernel/src/store/store.ts).

The candidate must reach `policy.release.min_sessions` (default 3) and `min_verdicts` (default 2) before automatic rate comparison. If the incumbent has no comparable scores, the comparison uses zero rejections. A small candidate sample extends the watch once. If still short, `canary_sample` lets the Operator promote or withdraw. An explicit decision governs even if more samples arrive. An unanswered question follows `policy.release.on_sample_timeout` at `policy.inbox.timeout`. The default is `withdraw`. With `promote` the unanswered question permits promotion. With `hold` the kernel asks again until the sample reaches the floor and then compares rates. A demotion withdraws the candidate at any time. The weekly digest counts extensions, questions and results.

The kernel chooses the release. Promotion tags the tested candidate commit. Later organization changes stay pending for a new candidate. `holdco release` lets the Operator end the watch early. A pending replay, an unsuccessful withdrawal or L3–L5 prevents promotion. Withdrawal restores the current release's organization and rubrics, preserving unrelated work. If local edits conflict, the candidate stays off production traffic while withdrawal waits for those edits to be resolved.

### 5. Replay gate (D54)

A new judge can change the apparent quality of work without changing its actual quality. The Operator’s blind grades give both judges the same reference.

The Operator's grade records the ticket and verdict as they were at grading. The candidate judge receives that task at the recorded commit with the candidate rubric and role instructions. Company tools, feedback added later and live steering are unavailable during replay. Measure the change in agreement with the same grades.

- Runs when a candidate touches `evals/rubrics/`, `org/departments/verification.md` or `org/roles/verification-senior.md` (judge-side changes); producer-side changes are tested by the canary instead.
- Fix up to `policy.audit.weekly_sample × 4` recent graded commits from closed tickets. Each replay must pass admission and reserves a slot and Improvement budget.
- A restart or interrupt leaves completed cases intact. Missing work holds the candidate and alerts the Operator while production continues. A company without eligible graded commits proceeds to the canary with a warning.
- Gate: candidate agreement ≥ recorded agreement + `min_gain`, and no single action type's agreement drops by more than `max_regression`; a failed gate withdraws the candidate before any canary traffic.
- The replay never writes to the frozen tickets; results go to `replays`.

### 6. What this does not cover

Interactive wizard, npm publishing, CI for the repository itself: packaging, not design (M4). Multi-Operator companies: out of scope by the first invariant (one human).

---

## 한국어

### 1. 외부 실행기 (D50)
복구 시험 게이트(D107)는 검증자가 격리된 환경에서 복구를 시험하고 통과 근거를 남겨야 합니다. 커널은 승인 대기 뒤에도 통과 표시와 근거를 확인합니다. 등록된 실행기에는 `undo`도 필요합니다. 실제 시험 기록의 신뢰성은 감사에서 확인합니다.

사후 검사 실패로 생긴 `recovery`는 자동 만료되지 않습니다. 효과를 확인한 뒤 승인하면 완료하고, 거절하면 기록된 되돌리기를 실행합니다. 실패하면 항목을 열어 둡니다. 명령이 없으면 거절 후 운영자가 직접 복구합니다. 되돌리기에도 `HOLDCO_IDEMPOTENCY_KEY=undo:<행동 로그 ID>`를 전달합니다. 명령에서 이 키로 중복을 방지하고, 도중에 중단되면 외부 상태부터 확인하세요.

배포·게시·외부 연락·자격 증명 행동은 `company.yaml:executors`에 운영자가 argv 배열로 선언합니다. 커널이 선언된 환경변수 이름만 넘겨 실행하고(시크릿은 커널에만, D14), 출력과 되돌리기 argv를 행동 로그에 기록해 `holdco rollback`이 되돌릴 수 있게 합니다. 플레이스홀더는 `{branch}`, `{ticket}`, `{deliverable}`, `{previous}`. 실행기가 없는 행동은 지금처럼 `manual_action` 인박스로 갑니다. 명령 실행 전에 커널이 `status = started`와 멱등 키(`HOLDCO_IDEMPOTENCY_KEY`로 명령에도 전달)를 가진 행동 로그 행을 먼저 커밋하고(D85), 부팅 때 아직 `started`인 행이나 시한 초과·시그널로 죽은 명령은 **결과 불명**으로 처리합니다: 티켓은 blocked, 운영자에게 긴급 `recovery` 항목과 critical 알림이 가고, 커널은 절대 스스로 다시 실행하지 않습니다(승인 = 반영 확인, 완료; 거절 = 거절, 재실행 없음). 그 티켓의 같은 행동이 `started`나 `unknown`이면 실행 확보가 거부되므로, 다시 하려면 새 티켓을 엽니다. 멱등 키는 (티켓, 행동)마다 고정이라 커널의 재시도에도 같은 값이고(실행 회차는 `HOLDCO_ATTEMPT`), 일부만 적용하고 0이 아닌 코드로 끝난 스크립트가 대상 쪽에서 반복을 알아볼 수 있습니다. 시한 초과는 명령의 프로세스 그룹 전체를 종료하고, 그 전까지의 출력(stdout/stderr 끝부분)은 `unknown` 행에 남으며, `postcheck`가 선언돼 있으면 한 번(최대 2분) 실행해 결과를 행과 복구 항목에 붙입니다(상태는 불명 그대로: 확인 결과는 증거이지 증명이 아님). 정상 종료(`stop()`)는 실행 중인 실행기를 `runtime.executor_stop_grace`(기본 30초)까지 기다리고 그동안 새 실행기를 시작하지 않으며, 그 뒤에야 프로세스 그룹을 죽여 결과 불명으로 만듭니다(서비스 매니저의 정지 제한시간이 그보다 길어야 함). `blocked`에서 나가는 티켓의 열린 `blocked` 인박스 항목은 대체되고, 만료는 항목별로 처리됩니다. `rollback-tested`는 격리된 환경에서 복구를 실행한 검증 증거를 요구합니다. `undo` 선언은 전제조건이며 복구 성공 증거가 아닙니다. `postcheck` 명령을 설정하면 외부 작업 후 실제 상태를 검사하고, 실패 시 되돌리기 정보와 로그를 보존한 채 작업을 차단해 운영자에게 알립니다.

외부 실행기가 없는 비과금 `research.report`, `content.draft`, `ops.observe`는 예산 봉투가 없고 검증과 승인을 마치면 [철회 가능한 내부 문서](../operator-guide.md#6-자기개선이-일어나는-방식)로 보관합니다. 외부 행동은 별도 승인이 필요합니다.

#### 결제와 환불 (D108)

USD 실행기는 행동에 `max_cost_usd`를 설정하고 위 예시처럼 결제와 별개인 읽기 전용 `receipt` 조회를 등록합니다. 커널은 실행 전 회사별 멱등 키와 예약액, 조회 명령을 함께 기록합니다. 공급자 쪽에서 `HOLDCO_IDEMPOTENCY_KEY` 중복을 막고 `HOLDCO_MAX_COST_USD` 이내에서 결제해야 합니다. 환불 키는 `undo:<원래 키>`이고 대상은 `HOLDCO_CHARGE_ID`입니다. 실제 연동 전에 공급자에서 두 키의 중복 방지와 금액 제한을 검증하세요.

조회기는 `HOLDCO_RECEIPT_KIND`와 해당 키로 공급자 장부를 읽고 10초 이내에 위 형태의 JSON 한 개를 출력합니다. 복구 명령에 `{previous}`가 필요하면 결제 영수증에도 `previous`를 넣으세요. 결제와 환불은 각기 고유한 영수증 ID가 필요합니다. 금액 초과는 전액을 기록하고 검토를 요청합니다. 영수증이 없거나 키가 다르면 예약을 유지합니다. 재시작 및 `holdco reconcile <log-id>`는 조회만 다시 실행합니다. 결제가 확인됐어도 결과 불명인 납품을 거절하면 자동 환불하지 않습니다. 별도로 `holdco rollback <로그번호>`로 요청할 수 있습니다. 원결제와 금액이 같은 전액 환불을 확인해야 한도를 복원합니다. 조회 명령에서 결제나 환불을 일으키면 안 됩니다.

#### 승인 대상과 복구 시험 (D109)

커널은 작업 경로, 실행기 설정, 실제 실행 파일과 인터프리터 바로 뒤에 고정된 스크립트를 승인에 연결합니다. 시스템 명령 외의 실행 파일은 `.holdco/artifacts/<sha256>/`에 보관합니다. 파일 교체는 재검증 대상이며 복구·조회도 저장한 버전을 확인합니다. 가져오는 모듈과 외부 서비스까지 검사하지 않으므로 고정된 의존성을 갖는 독립 실행 파일을 사용하세요.

`holdco project check app rollback-tested sh scripts/rehearse.sh`처럼 프로젝트 검사를 등록합니다. 커널이 티켓 브랜치에서 네트워크를 끊고 Seatbelt 또는 bubblewrap으로 격리한 뒤 같은 명령을 두 번 실행합니다. `HOLDCO_ROLLBACK_PHASE=apply`에서는 `HOLDCO_ROLLBACK_FIXTURE` 파일에 배포 로직을 적용하고 `undo`에서는 원래 바이트로 복원합니다. 두 단계는 같은 임시 `HOME`을 사용합니다. 파일은 1 MiB 이하의 일반 파일이어야 합니다. 운영 배포나 실제 복구 명령을 호출하지 마세요. 두 단계가 모두 성공하고 커널이 변경과 복원을 확인해야 합니다. 실행 전에 검사 명령과 판정 세션·커밋·작업 조건이 같은지 다시 확인합니다. 실제 운영을 얼마나 잘 재현했는지는 운영자가 검토합니다.

### 2. GitHub 기반 머지 (D51)
프로젝트별 `merge: local | github`. `github`면 브랜치를 push하고 PR을 열어(`gh pr create`, 기존 PR 재사용) `gh pr merge`로 머지합니다. 브랜치 보호와 CODEOWNERS가 그 시점에 적용되고, 거절되면 티켓은 사유와 함께 `rejected`. 체크가 녹색이 될 때까지 `merge_wait`(기본 20분) 기다리고 실패하면 반려. 되돌리기는 머지 커밋 revert 후 push.

### 3. 긴급 인박스 (D52)
인박스 항목에 `urgency`. 긴급(COO의 카나리 승인, core 프로젝트의 CEO·COO 불일치나 cannot-score나 장기 blocked, L5)은 즉시 critical 알림, 나머지는 하루 한 번 `inbox.batch_at`에 요약(`inbox-batch` 작업)과 다이제스트. 시한 초과 거절은 둘 다 적용.

### 4. 조직 변경의 카나리 배포 (D53)
개선 변경을 병합하면 커널이 `rc-<n>` 후보 태그를 만듭니다. 새로 시작하는 제작 작업 중 `canary_traffic` 비율만 후보에서 돌립니다. 검증 담당은 기존 릴리스에 남습니다. `policy.release.watch`가 지나고 표본이 충분하면 후보의 반려율을 기존 버전과 비교합니다. 허용치 `max_regression`을 넘으면 철회합니다. 관찰 중 강등이 발생해도 철회합니다. 승격 태그는 시험한 후보 커밋을 가리키고 그 뒤의 변경은 다음 후보로 남습니다. `holdco release`로 관찰을 일찍 마칠 수 있습니다. 재평가나 철회가 끝나지 않았거나 L3~L5가 걸린 동안은 승격을 차단합니다.

**표본과 귀속(D86, D118)** · 제작을 맡은 시니어의 종료 세션은 기본 3개, 유효한 판정은 기본 2개가 필요합니다. 검증 시도마다 작업을 맡았던 제작 세션의 버전에 승인·반려를 연결합니다. 주니어·검증·진단·리플레이·계획 세션은 제작 표본에서 제외하고 채점 불가는 판정 수에 넣지 않습니다. 기존 버전에 비교할 판정이 없으면 기준 반려율은 0입니다. 화면과 승격 로직이 같은 집계를 사용합니다.

표본이 적으면 감시 기간을 한 번 연장합니다. 그래도 부족하면 `canary_sample` 항목으로 운영자가 승격·철회를 결정합니다. 명시적 답변은 그 뒤 표본이 늘어나도 우선합니다. 기한 내 답이 없으면 `policy.release.on_sample_timeout`에 따라 철회(기본값 `withdraw`), 승격(`promote`), 관찰 연장과 재질문(`hold`) 중 하나를 적용합니다. `hold` 중에 표본이 충분해지면 반려율을 비교합니다. 연장과 질문의 결과는 주간 다이제스트에서 확인합니다.

### 5. 리플레이 게이트 (D54)
심판 역할이나 검증 헌장, `evals/rubrics/`가 바뀌면 최근 블라인드 채점 중 종료된 티켓의 커밋을 최대 `weekly_sample × 4`개 고정합니다. 후보 심판은 채점 당시의 과제와 커밋, 후보 평가 기준을 받습니다. 현재 티켓 조회와 나중에 추가된 의견은 제공하지 않습니다. 세션 배정 조건을 확인하고 개선팀 예산과 슬롯을 확보한 뒤 실행합니다. 중단 후에는 끝내지 못한 건만 다시 배정합니다. 커밋을 불러올 수 없으면 후보를 보류하고 운영자에게 알리며 일반 작업은 계속합니다.

운영자와의 일치율이 기존보다 `min_gain` 이상 오르고 행동별 하락이 `max_regression` 이내여야 통과합니다. 실패하면 카나리 전에 후보를 철회합니다. 평가 가능한 표본이 없으면 경고 후 카나리로 넘어갑니다.

### 6. 다루지 않는 것
대화형 마법사, npm 배포, 이 레포의 CI는 패키징(M4)이고 설계가 아닙니다. 운영자 여러 명은 첫 불변식(사람 한 명)에 따라 범위 밖.

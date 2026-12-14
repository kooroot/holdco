# Release Process — How the Organization Changes

> ✏️ Improvement may propose changes, but the merge gate in §2 may only be loosened by the Operator.
> ✏️ 개선팀이 변경을 제안할 수 있지만, §2의 머지 게이트를 완화하는 건 운영자만 할 수 있습니다.

---

## English

Agents improve continuously, but the organization changes only as a **tagged release**. Sessions always read `org/`, `protocols/` and `improvement/` from the latest release tag, never from the working tree, so a merge is invisible until a release is tagged, and every release is a clean rollback point (L4).

### 1. Releases

- `holdco init` tags `r0`. Every later release is `r<n>` (`r1`, `r2`, ...). Releases are two-step: an `improvement.merge` that passes the gate is merged by the merge executor into the default branch and tagged at once as a **candidate** `rc-<n>`; after the watch period (§3) the kernel promotes it to `r<n>` or withdraws it. `holdco release` can end the watch early and tag the exact candidate commit. Pending replays, unresolved withdrawals and L3–L5 block promotion. `holdco release withdraw` withdraws the candidate.
- One candidate at a time. A merge that lands while a candidate is under watch becomes the next candidate once this one is promoted.
- Improvement works on `imp/<id>` branches in worktrees cut from the latest tag; the ticket is one hypothesis.
- There is no `release/next` branch and no weekday rhythm; `policy.release.day`/`at` are kept for the digest's release notes.

### 2. Merge gate (per `improvement.merge`)

Before merge, Verification scores one reversible change against the current rubric and the kernel enforces path and approval rules. Release measurements follow the merge. Only judge-side changes require replay, using existing graded commits. With no such commits the kernel records the missing sample. Every candidate still goes through the canary policy.

| Condition | Default | Checked by |
|---|---|---|
| `verification-approved` | Verdict `approve` on the branch head | Verification |
| `replay-gain`: agreement with the Operator's labels improves | ≥ `company.yaml:policy.release.min_gain` (+2%) over the recorded verdicts, no action type regressing by more than `max_regression` | kernel replay gate, run on the candidate **when it changes the judge** (`evals/rubrics/`, the Verification charter or role file); skipped with a warning when no closed ticket has a graded commit. A selected commit that cannot be checked out holds the candidate |
| `canary-clean` | candidate sessions' rejection rate ≤ baseline + `max_regression`, and no demotion during the watch | kernel candidate-watch (§3) |
| Touches only editable paths | no change under locked paths | kernel (`tierForChange`): a locked path makes the merge T3 |
| One hypothesis per ticket | a single diagnosed failure pattern | Verification (rubric) |

A merge touching `org/ceo.md`, `org/coo.md`, `org/departments/verification.md` or their role files (`org/roles/ceo.md`, `coo.md`, `verification-senior.md`) is T3 whatever the action id: it waits for the Operator in the inbox (`governance.exec-definition-change`).

### 3. Watch period

The kernel assigns a fraction (`policy.release.canary_traffic`) of production work to the candidate. Juniors follow their senior. The independent judge stays on the released version. The sample counts completed senior production sessions and the approvals or rejections of the work they submitted. A retry belongs to its own production version. When the watch ends, an insufficient sample extends the watch once and then goes to the Operator. With sufficient evidence, a rejection rate above the baseline plus `max_regression` causes withdrawal. A demotion also withdraws the candidate. Withdrawal restores `org/`, `protocols/`, `improvement/` and `evals/rubrics/` and raises an urgent inbox item.

### 4. Rollback

- Automatic: the watch-period tripwire above → L4.
- Manual: the Operator issues `holdco interrupt L4 "*" --reason "<why>"` at any time.
- L4 restores `org/`, `protocols/`, `improvement/` and `evals/rubrics/` from the previous tag. It clears after tagging the restored release. Conflicting local changes keep L4 active. L5 takes precedence.
- A rolled-back change cannot be resubmitted without a new diagnosis (a new ticket).

### 5. Digest entry

Every release writes the "Org changes" section of the weekly digest, rendered by the kernel from the record:

| Change | Department | Diagnosis | Replay before → after | Cost delta | Canary |

---

## 한국어

에이전트는 계속 개선되지만, 조직은 **태그 릴리스**로만 바뀝니다. 세션은 항상 최신 릴리스 태그의 `org/`, `protocols/`, `improvement/`를 읽고 작업 트리는 읽지 않으므로, 머지는 릴리스가 태그되기 전까지 보이지 않고 모든 릴리스가 깨끗한 롤백 지점(L4)이 됩니다.

### 1. 릴리스

- `holdco init`이 `r0`를 태그합니다. 이후 릴리스는 `r<n>`(`r1`, `r2`, ...)이며 두 단계입니다. 게이트를 통과한 `improvement.merge`는 머지 실행기가 기본 브랜치로 머지하고 즉시 **후보** `rc-<n>`으로 태그되며, 감시 기간(§3) 뒤 커널이 `r<n>`으로 승격하거나 철회합니다. `holdco release`는 관찰을 일찍 마치고 시험한 후보 커밋을 승격합니다. 재평가나 철회가 끝나지 않았거나 L3~L5가 활성 상태이면 승격이 차단됩니다. `holdco release withdraw`는 후보를 철회합니다.
- 후보는 한 번에 하나. 감시 중에 들어온 머지는 이 후보가 승격된 뒤 다음 후보가 됩니다.
- 개선팀은 최신 태그에서 딴 워크트리의 `imp/<id>` 브랜치에서 작업하며 티켓 하나가 가설 하나입니다.
- `release/next` 브랜치도 요일 리듬도 없습니다. `policy.release.day`/`at`은 다이제스트의 릴리스 노트용입니다.

### 2. 머지 게이트 (`improvement.merge` 단위)

머지 전에는 검증 담당이 현행 루브릭으로 한 가지 가역적 변경을 평가하고, 커널이 경로와 승인 규칙을 적용합니다. 릴리스 검사는 머지 뒤에 진행합니다. 심판 쪽 변경은 채점된 커밋으로 리플레이를 수행합니다. 해당 표본이 없으면 커널에 기록하며, 모든 후보에는 카나리 정책이 적용됩니다.

`org/ceo.md`, `org/coo.md`, `org/departments/verification.md`와 그 역할 파일(`org/roles/ceo.md`, `coo.md`, `verification-senior.md`)을 건드리는 머지는 행동 ID와 무관하게 T3이며 인박스에서 운영자를 기다립니다(`governance.exec-definition-change`).

### 3. 감시 기간

커널이 `policy.release.canary_traffic` 비율의 제작 작업을 후보에 배정합니다. 주니어는 담당 시니어를 따르며 검증 담당은 기존 릴리스에서 판정합니다. 종료한 제작 시니어 세션과 그 시도가 받은 승인·반려만 표본으로 셉니다. 재시도한 작업은 해당 시도의 제작 버전에 연결합니다. 감시 기간이 끝나면 표본이 부족할 경우 한 번 연장하고 그래도 부족하면 운영자에게 묻습니다. 표본이 충분할 때 후보의 반려율이 기준선에 `max_regression`을 더한 값보다 높으면 철회합니다. 강등이 발생해도 철회합니다. 철회 시 `org/`, `protocols/`, `improvement/`, `evals/rubrics/`를 복원하고 긴급 인박스 항목을 엽니다.

### 4. 롤백

- 자동: 위 감시 기간 트립와이어 → L4
- 수동: 운영자가 언제든 `holdco interrupt L4 "*" --reason "<사유>"`
- L4는 `org/`, `protocols/`, `improvement/`, `evals/rubrics/`를 직전 태그로 복원하고 새 릴리스 태그를 만든 뒤 해제합니다. 로컬 변경과 충돌하면 L4를 유지합니다. L5가 우선합니다.
- 롤백된 변경은 새 진단(새 티켓) 없이 다시 제출할 수 없음

### 5. 다이제스트 기록

모든 릴리스는 주간 다이제스트의 "조직 변경" 섹션을 위 표 형식으로 남기며, 커널이 기록에서 렌더링합니다.

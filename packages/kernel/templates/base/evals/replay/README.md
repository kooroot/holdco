# Replay Suite

> 🔒 Locked. Refreshed only by the Operator. / 🔒 잠금. 운영자만 갱신합니다.

## English

When the judge changes, the kernel selects up to `policy.audit.weekly_sample × 4` recent closed tickets with a blind grade and a recorded commit. `audit_work` links the frozen ticket to `verdicts` and `labels`. The candidate uses that commit even if the branch has moved. Results go to `replays`. This folder is for exported copies only.

```
replay/
  engineering/<ticket-id>/
    ticket.yaml        original ticket
    brief.yaml         the brief(s) that were issued
    inputs/            repo snapshot ref or input files
    accepted.yaml      the Operator-approved outcome and its label
  research/ ...
  gtm/ ...
  verification/ ...    security reviews scored with verification.md#security
```

The first run fixes the sample. Resume unfinished cases after a pause or restart. If a selected commit is unavailable, restore it to resume the pending gate. When no ticket qualifies, the kernel alerts the Operator and starts the canary.

## 한국어

심판이 바뀌면 커널은 블라인드 채점과 커밋이 기록된 최근 종료 티켓을 최대 `policy.audit.weekly_sample × 4`개 고릅니다. `audit_work`가 당시 티켓과 `verdicts`, `labels`를 연결합니다. 후보는 브랜치가 옮겨져도 기록된 커밋을 평가합니다. 결과는 `replays`에 저장됩니다. 이 폴더에는 내보낸 사본만 둡니다.

첫 실행 때 표본을 고정하고, 중단·재시작 후에는 끝내지 못한 건만 배정합니다. 선택된 커밋을 불러오지 못하면 복구될 때까지 후보 승격을 보류합니다. 조건을 충족하는 티켓이 하나도 없으면 운영자에게 알리고 카나리를 시작합니다.

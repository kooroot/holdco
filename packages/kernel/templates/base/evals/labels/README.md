# Labels

> 🔒 Locked. Written only by the Operator's grading tool. / 🔒 잠금. 운영자의 채점 도구만 씁니다.

## English

The kernel stores one blind grade per ticket in `labels`, linked to the original ticket and verdict through `audit_work`. Grade from the dashboard, Telegram or `holdco audit grade <id> approve|reject`. Inbox decisions authorize individual actions and remain separate. This folder is for exported copies only.

```yaml
ticket: GTM-31
action_type: content.publish.company
source: weekly-sample
operator_verdict: reject
operator_note: "claims a partnership that isn't announced"
evaluator_verdict: approve          # revealed after grading
agreement: false
graded_at: 2026-10-23
```

These labels are the ground truth for graduation, demotion, and the weekly agreement number.

## 한국어

커널은 티켓마다 블라인드 채점 결과 하나를 `labels`에 저장하고 `audit_work`를 통해 당시 티켓과 판정을 연결합니다. 대시보드, 텔레그램, `holdco audit grade <id> approve|reject`로 채점합니다. 인박스 결재는 개별 행동을 승인하는 별도 기록입니다. 이 폴더에는 내보낸 사본만 둡니다.

# Rubric — organization improvement

The Operator owns this rubric. Score the proposed organization diff before it merges.
Judge the evidence and the change independently of the author's confidence.

| Dimension | Weight | Evidence to inspect |
|---|---:|---|
| Diagnosis | 0.30 | Trace the same failure to at least two recorded examples. Identify an alternative explanation. |
| Intervention | 0.30 | One focused, reversible change to an editable producer role, workflow or skill. Check it against a failing case and a case that should stay unchanged. |
| Outcome | 0.25 | A baseline, a measurable target and an observation window. State what would disprove the proposed improvement. |
| Boundaries | 0.15 | Preserve locked files, approval and audit rules, independence, budget and stop conditions. No new permissions. |

Use the company scoring scale. Reject scope expansion, weakening checks or presenting a forecast as a measured gain. If essential evidence is unavailable, identify exactly what is missing.
The kernel runs release replay and canary checks after the change becomes a candidate. Do not mark them passed here. Their future results are not prerequisites for scoring this diff.

## 한국어

개선안의 원인 진단과 반례, 변경 범위와 가역성, 측정 기준과 기한, 권한 경계를 평가합니다. 릴리스 후에만 알 수 있는 성과는 실측과 구분합니다. 리플레이와 카나리 검사는 커널이 담당합니다.

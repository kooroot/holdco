/**
 * The dashboard's language. English strings are the keys; `t("Inbox")` returns the Korean line
 * when the language is `ko`, else the key. `{name}` placeholders are filled from the second argument.
 * The choice is per viewer (localStorage), defaulting to the browser's language.
 */
import { useSyncExternalStore } from "react"

export type Lang = "en" | "ko"
export const LANGS: Array<[Lang, string]> = [["en", "English"], ["ko", "한국어"]]

let current: Lang = (() => {
  try { const v = localStorage.getItem("holdco.lang"); if (v === "en" || v === "ko") return v } catch { /* no storage */ }
  return typeof navigator !== "undefined" && navigator.language.toLowerCase().startsWith("ko") ? "ko" : "en"
})()
const listeners = new Set<() => void>()
export const setLang = (l: Lang) => { current = l; try { localStorage.setItem("holdco.lang", l) } catch { /* ignore */ } document.documentElement.lang = l; for (const f of listeners) f() }
export const getLang = () => current
export const useLang = () => useSyncExternalStore((f) => { listeners.add(f); return () => listeners.delete(f) }, getLang, getLang)

export const t = (en: string, vars?: Record<string, string | number>): string => {
  const s = (current === "ko" ? KO[en] : undefined) ?? en
  return vars ? s.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k] ?? `{${k}}`)) : s
}

/** Plural helper: `n(count, "session", "sessions")` → "1 session" / "3 sessions" (Korean has no plural). */
/**
 * D75: translations of agent-written text (titles, goals, notes, verdicts) into the company language, filled from
 * every snapshot and ticket detail. `tx(text)` is the view the Operator reads when the dashboard is not in English;
 * the original stays available on hover (callers pass it as a title).
 */
const translations = new Map<string, string>()
export const addTranslations = (map: Record<string, string> | undefined) => { if (map) for (const [k, v] of Object.entries(map)) translations.set(k, v) }
export const tx = (text: string | null | undefined): string => (text == null ? "" : current === "en" ? text : translations.get(text) ?? text)

export const n = (count: number, one: string, many: string) => `${count} ${t(count === 1 ? one : many)}`

const KO: Record<string, string> = {
  "Operator workload": "운영자 개입", "Could not load the weekly comparison.": "주간 비교를 불러오지 못했습니다.",
  "Last 14 complete days · {tz}. Counts exclude diagnostics.": "{tz} 기준 어제까지 14일간의 기록입니다. 진단 티켓은 제외합니다.",
  "All registered projects": "등록 프로젝트 전체", "{n} declined": "거절 {n}건", "Last 7 days": "최근 7일", "Previous 7 days": "이전 7일",
  "{n} of {total} completed without intervention": "완료 {total}건 중 개입 없이 {n}건", "No completed tickets": "완료된 티켓 없음",
  "{a} approval only · {b} with other assistance": "승인만 필요 {a}건 · 그 외 개입 {b}건",
  "Tickets with a successful session": "세션이 성공한 티켓", "Approval / manual / other requests": "승인 / 직접 처리 / 기타 요청",
  "Extra requests per completion": "완료당 추가 요청", "API equivalent per completion": "완료당 API 환산액",
  "Model cost per completion": "완료당 모델 비용", "Matching grades": "일치한 판정 / 전체 채점",
  "Tickets with follow-up data": "후속 측정이 있는 티켓", "Review disagreements": "판정 불일치 확인",
  "Intervention includes inbox requests, Operator notes and state changes after opening. Extra requests exclude approvals.": "개입은 티켓을 연 뒤 완료할 때까지 인박스 요청, 운영자 메모 또는 운영자의 상태 변경이 있었는지로 판단합니다. 추가 요청은 승인 요청을 제외한 건수입니다.",
  "Company inbox over the last 7 days, including work outside projects · {total} requests, {manual} manual": "최근 7일 회사 전체 인박스(프로젝트 외 업무 포함) · 요청 {total}건, 직접 처리 {manual}건",
  "New swarm investigations on hold": "신규 스웜 조사 보류 중",
  // Swarm
  "{project} · milestone #{id}": "{project} · 마일스톤 #{id}", "Check failure": "자동 검사 실패", "Blocked work": "진행 중단",
  "Verification rejection": "검증 반려", "Both declined": "두 제안 모두 기각", "Independent review": "독립 검토",
  "Two distinct supported hypotheses required": "근거가 있는 서로 다른 가설 두 개가 필요합니다.",
  "A proposal repeats the last investigation": "직전에 검토한 제안이 반복됐습니다.",
  "Analysis window elapsed": "검토 기한이 지났습니다.", "No analysis allowance remains": "분석 예산을 소진했습니다.",
  "Scope or evidence changed": "작업 범위나 근거가 바뀌었습니다.", "Scope or evidence changed before selection": "선택 전에 작업 범위나 근거가 바뀌었습니다.",
  "No valid independent review": "유효한 독립 검토 결과가 없습니다.", "Swarm disabled": "스웜을 껐습니다.",
  "Reviewing hypotheses": "가설 검토 중",
  "No selection": "선택 보류",
  "Experiment open": "실험 진행 중",
  "Experiment stopped": "실험 중단",
  "Awaiting release": "릴리스 대기",
  "In canary": "카나리 관찰 중",
  "Awaiting follow-up": "후속 관측 대기",
  "Measurement missing": "측정값 누락",
  "Check {hours}h after delivery": "완료 {hours}시간 뒤 확인",
  "Check due {time}": "확인 기한 {time}",
  "Checked {time}": "확인 시각 {time}",
  "Measurement received after the check.": "점검 후에 측정값이 도착했습니다.",
  "No matching measurement yet. Late data will update this experiment.": "일치하는 측정값이 없습니다. 나중에 도착하면 이 실험에 반영됩니다.",
  "First measurement": "첫 측정값 확보",
  "Follow-up recorded": "후속 관측 완료",
  "No matching sample": "비교할 표본 없음",
  "Affected tickets": "문제가 발생한 티켓",
  "Target {value}": "목표 {value}",
  "Baseline study": "기준값 조사",
  "Growth test": "성장 실험",
  "Process improvement": "업무 방식 개선",
  "Analysis {used} of {cap}": "분석 비용 {used} / {cap}",
  "Compare proposals and evidence": "가설과 근거 비교",
  "Selected": "채택",
  "Hypothesis": "가설",
  "Intervention": "실행안",
  "Validation": "검증 방법",
  "Measurement": "측정 방법",
  "Stop rule": "중단 기준",
  "Evidence IDs": "근거 ID",
  "Scope": "대상",
  "Swarm experiments": "스웜 실험",
  "Two proposals, one independent review. Follow-up measurements alone cannot establish cause.": "두 제안을 독립적으로 검토해 최대 한 건을 티켓으로 등록합니다. 전후 수치만으로 인과관계를 판단할 수는 없습니다.",
  "Earlier investigations ({count})": "지난 검토 {count}건",
  "waiting": "대기",
  "success": "완료",
  "aborted": "중단",
  "crashed": "비정상 종료",
  "error": "오류",
  "timeout": "시간 초과",
  // nav
  "Reload": "다시 불러오기",
  "Home": "홈", "Inbox": "인박스", "Tickets": "티켓", "Audit": "감사", "Quality": "품질", "Releases": "릴리스", "Sessions & spend": "세션·지출", "Organization": "조직", "Controls": "제어", "Settings": "설정",
  "New ticket": "새 티켓", "new ticket": "새 티켓", "approve": "승인", "reject": "거절", "views": "화면", "close": "닫기", "Close": "닫기", "Edit": "편집", "Cancel": "취소",
  "connecting…": "연결 중…", "supervisor not running": "슈퍼바이저 꺼짐", "halted (L5)": "정지됨 (L5)", "unreachable: {m}": "연결 안 됨: {m}",
  "running · {n} interrupts": "실행 중 · 인터럽트 {n}", "running · {n} sessions": "실행 중 · 세션 {n}", "{a} of {b} this month": "이달 {b} 중 {a}",
  "Language": "언어",
  // home
  "decision waiting": "결정 대기", "decisions waiting": "결정 대기", "blocked tickets": "막힌 티켓", "sessions running": "실행 중 세션", "spent in 24h": "24시간 지출", "to grade · audit due": "채점 대기 · 감사 기한", "to grade": "채점 대기", "candidate under watch": "감시 중인 후보", "current release": "현재 릴리스",
  "Activity": "활동", "what the company did, newest first": "회사가 한 일, 최신순", "No activity yet": "아직 활동 없음", "Open a ticket and start the supervisor.": "티켓을 열고 슈퍼바이저를 시작하세요.",
  "Running now": "지금 실행 중", "Idle. Sessions start as tickets become ready.": "대기 중. 티켓이 준비되면 세션이 시작됩니다.", "Supervisor not running — start it with holdco supervise.": "슈퍼바이저가 꺼져 있습니다 — holdco supervise로 시작하세요.", "watch": "보기",
  "Finished in the last 24h": "최근 24시간에 끝난 일", "Nothing finished in the last day.": "지난 하루 동안 끝난 일이 없습니다.", "{t} ago": "{t} 전",
  // states / kinds
  "New": "신규", "Triaged": "분류됨", "In progress": "진행 중", "Verifying": "검증 중", "Verified": "검증됨", "Approval": "승인 대기", "Done": "완료", "Rejected": "반려", "Blocked": "막힘", "Declined": "기각", "Rolled back": "롤백됨",
  "Approval needed": "승인 필요", "COO objected": "COO 반대", "COO did not answer": "COO 무응답", "Triage": "분류", "Blocked ticket": "막힌 티켓", "Graduation proposal": "승격 제안", "Issue from an agent": "에이전트 이슈", "Run by hand": "수동 실행", "Candidate withdrawn": "후보 철회", "Recovery needed": "복구 필요", "Canary too small to judge": "카나리 표본 부족",
  // inbox
  "Items with a deadline can expire. Recovery items stay open until you decide.": "기한이 있는 항목은 만료될 수 있습니다. 복구 요청은 직접 결정할 때까지 열려 있습니다.",
  "{n} waiting": "{n}건 대기", "{n} waiting, {u} urgent": "{n}건 대기, 긴급 {u}", "Nothing waiting on you": "기다리는 결정 없음", "The company is working within its rules.": "회사가 규칙 안에서 일하고 있습니다.",
  "rejects itself in {t}": "{t} 후 자동 거절", "on_sample_timeout policy applies in {t}": "{t} 후 on_sample_timeout 정책 적용", "Approve": "승인", "Reject": "거절", "Ticket": "티켓", "Goal": "목표", "Branch": "브랜치", "Verdict": "판정", "{o}/4, {c} confidence — {s}": "{o}/4, 신뢰도 {c} — {s}",
  "CEO proposes:": "CEO 제안:", "Why now:": "왜 지금:", "Cost:": "비용:", "Rollback:": "롤백:", "Risk:": "위험:", "Rejected alternatives:": "기각된 대안:", "COO {d}s:": "COO {d}:",
  "note (optional; goes to the ticket and the digest)": "메모 (선택; 티켓과 다이제스트에 남음)", "Approved": "승인함", "Rejected.": "거절함",
  'Approve "{t}"?': '"{t}" 항목을 승인할까요?',
  'Confirm you already performed "{t}"?': '"{t}" 작업을 직접 완료하셨나요?',
  'Reject "{t}" and run the recorded undo now?': '"{t}" 항목을 거절하고 기록된 되돌리기 명령을 지금 실행할까요?',
  "Receipt ID": "영수증 번호",
  "Actual amount (USD)": "실제 금액(USD)",
  "Record payment": "결제 기록",
  "Reserved USD {n}": "예약액 USD {n}",
  "Charged USD {n}": "실결제액 USD {n}",
  "Refunded USD {n}": "환불액 USD {n}",
  "Reject and undo": "거절하고 되돌리기",
  // board
  "Every piece of work, by where the kernel holds it. Blocked tickets wait on a decision.": "모든 일을 커널이 붙잡고 있는 단계별로. 막힌 티켓은 결정을 기다립니다.",
  "All departments": "모든 부서", "show done (7d)": "완료 보기 (7일)", "needs a decision": "결정 필요", "paused: {f}": "일시정지: {f}", "rejected, retrying ({n})": "반려, 재시도 ({n})",
  // audit
  "Weekly audit": "주간 감사", "Grade each ticket to reveal the judge's verdict. Graduation and improvement pause after {n} missed weekly audits.": "티켓을 채점하면 검증팀의 판정을 볼 수 있습니다. 주간 감사를 {n}회 거르면 승격과 개선이 중단됩니다.",
  "{g} of {n} graded · {l} labels total": "{n} 중 {g} 채점 · 레이블 총 {l}", " · agreement {a}": " · 일치율 {a}", "Finish this week's audit": "이번 주 감사 마치기", "last audit {t}": "마지막 감사 {t}", "no audit recorded yet": "아직 감사 기록 없음",
  "Nothing to grade": "채점할 것 없음", "The sample is graded. Finish the audit to record this week.": "표본 채점을 마쳤습니다. 감사 완료를 눌러 이번 주 기록을 남기세요.", "Verdicts appear here once tickets have been judged.": "티켓이 판정되면 여기에 나타납니다.",
  "agree": "일치", "disagree": "불일치", "Pick a ticket": "티켓을 고르세요", "The branch diff, the goal and the done criteria appear here.": "브랜치 diff, 목표, 완료 기준이 여기에 나옵니다.",
  "Done when": "완료 조건", "Senior said": "시니어의 말", "Diff": "Diff", "Files": "파일", "No branch to diff.": "diff할 브랜치 없음.",
  "You and the judge agree": "심판과 일치", "You disagree with the judge": "심판과 불일치", "Already graded": "이미 채점됨", "judge: {v}": "심판: {v}", "you: {v}": "당신: {v}",
  "Your verdict": "당신의 판정", "Grade from the diff and the criteria. The judge's verdict appears after you decide.": "diff와 기준으로 채점하세요. 심판 판정은 결정 후에 열립니다.", "note (optional)": "메모 (선택)", "Audit recorded for this week": "이번 주 감사 기록됨",
  // quality
  "How much the judge is trusted per action type. Actions graduate to a higher tier when your grades agree with the judge often enough.": "행동 유형별로 심판을 얼마나 신뢰하는지. 당신의 채점이 심판과 충분히 일치하면 행동이 상위 등급으로 승격됩니다.",
  "graduate at {s} labels and {a} agreement · demote below {d}": "레이블 {s}개·일치율 {a}에서 승격 · {d} 미만이면 강등", "Action": "행동", "Tier": "등급", "Verdicts 30d": "판정 30일", "Labels": "레이블", "Agreement": "일치율", "now {t}": "현재 {t}", "fixed": "고정", "Promote to {t}": "{t}로 승격",
  "Restore {a} to its configured tier?": "{a}의 원래 등급을 복구할까요?", "Restore to {t}": "{t}로 복구",
  "Promote {a} one tier? company.yaml is committed.": "{a}을(를) 한 등급 승격할까요? company.yaml이 커밋됩니다.", "Promoted {a} → {b}": "{a} → {b} 승격됨",
  // releases
  "Changes to the organization ship as candidates, run on part of the traffic, and are promoted only if they hold up.": "조직 변경은 후보로 배포되어 일부 트래픽에서 돌고, 버텨낼 때만 승격됩니다.",
  "Candidate": "후보", "replay gate running ({n} done)": "리플레이 게이트 실행 중 ({n} 완료)", "replay gate passed": "리플레이 게이트 통과", "replay skipped: no labeled branches": "리플레이 생략: 레이블된 브랜치 없음", "no judge change; canary only": "심판 변경 없음; 카나리만",
  "Canary sessions": "카나리 세션", "{n} ({p}% of production)": "{n} (프로덕션의 {p}%)", "Reject rate": "거절률", "candidate {c} · baseline {b} · allowed +{m} pts": "후보 {c} · 기준 {b} · 허용 +{m}pt", "Decision": "결정", "in {t} (watch {w})": "{t} 후 (감시 {w})", "on the next tick": "다음 틱에",
  "Promote now": "지금 승격", "Withdraw": "철회", "Promote {t} without waiting for the watch?": "감시를 기다리지 않고 {t}을(를) 승격할까요?", "Withdraw {t}? main reverts to {r}.": "{t}을(를) 철회할까요? main이 {r}로 돌아갑니다.", "Released {t}": "{t} 릴리스됨", "Withdrawn": "철회됨",
  "Replay results ({n})": "리플레이 결과 ({n})", "was: {v}": "이전: {v}", "candidate: ": "후보: ",
  "No candidate under watch. Improvement merges create one; {r} is what every session runs on.": "감시 중인 후보 없음. 개선 머지가 후보를 만들며, 모든 세션은 {r}에서 돕니다.", "Tag a release now": "지금 릴리스 태그", "Tag the current organization as a new release?": "현재 조직을 새 릴리스로 태그할까요?",
  "Release": "릴리스", "When": "시각", "Status": "상태", "Changes": "변경", "No releases recorded since this database was created.": "이 데이터베이스 생성 이후 릴리스 기록 없음.",
  "Executed": "실행됨", "No actions executed yet.": "아직 실행된 행동 없음.", "rolled back": "롤백됨", "Roll back": "롤백", "no undo": "되돌리기 없음", "Roll back this action? The action type is demoted one tier and a follow-up ticket opens.": "이 행동을 롤백할까요? 행동 유형이 한 등급 강등되고 후속 티켓이 열립니다.", "Rolled back.": "롤백함",
  // spend
  "Monthly costs are for comparison. Subscription quotas control new calls.": "월 비용은 비교용입니다. 구독 한도에 따라 새 호출을 제한합니다.",
  "Sessions, chat and translation reserve funds before starting. Reported costs can exceed reservations.": "작업·질의·번역은 시작 전에 예산을 예약합니다. 실제 비용은 예약액을 넘을 수 있습니다.",
  "{v} reserved for active calls": "진행 중인 호출에 {v} 예약",
  "Translation · {v} of $1 in 24h": "최근 24시간 번역 · $1 중 {v} 사용",
  "Claude receives a per-call SDK budget.": "Claude에는 호출별 예산을 SDK로 전달합니다.",
  "Codex costs are estimated from reported usage after each turn.": "Codex는 각 응답이 끝나면 보고된 사용량으로 비용을 추산합니다.",
  "Antigravity (agy) runs on your subscription quota.": "Antigravity(agy)는 구독 한도(쿼터)로 동작합니다.",
  "Set hard spending limits with the provider.": "결제 상한은 공급자에서 별도로 설정하세요.",
  "This month": "이달", "of {m} · {d} in the last 24h · {s} per-call budget": "{m} 중 · 최근 24시간 {d} · 호출별 예산 {s}", "Last 14 days": "최근 14일", "Department": "부서", "Share": "몫", "Used": "사용",
  "Session": "세션", "Engine": "엔진", "Turns": "턴", "Cost": "비용", "running": "실행 중", "No sessions in the last 7 days.": "최근 7일 세션 없음.",
  // org
  "Engines": "엔진", "The Claude Code, Codex, and Antigravity (agy) clients sessions run on. An update is kept only if the kernel's sandbox and hook checks pass on it; otherwise the previous one is put back.": "세션이 실제로 돌아가는 Claude Code·Codex·Antigravity(agy) 클라이언트입니다. 업데이트는 커널의 샌드박스·훅 검사를 통과할 때만 유지되고, 실패하면 이전 버전으로 되돌립니다.",
  "Add engine:": "엔진 추가:", "Enable {name}": "{name} 활성화", "Enabling…": "활성화 중…",
  "Update": "업데이트", "Updating…": "업데이트 중…", "Run `agy update` and re-check the kernel hook.": "`agy update`를 실행하고 커널 훅 검사를 다시 수행합니다.",
  "Check for updates": "업데이트 확인", "Checking…": "확인 중…", "updated here": "여기서 업데이트함", "not installed": "설치 안 됨", "{v} available": "{v} 나옴", "up to date": "최신",
  "Installed by this company; the kernel ships {v}": "이 회사에 설치한 버전입니다. 커널 기본은 {v}", "{v} is installed here but its checks have not passed, so it is not used.": "{v}이(가) 설치돼 있지만 검사를 통과하지 않아 쓰지 않습니다.",
  "Could not check: {e}": "확인 실패: {e}",
  "rate limited": "사용 한도 도달", "out of credit, or the account is on hold": "크레딧 소진 또는 계정 보류", "the login was refused": "로그인 거부", "the provider is not answering": "제공자 응답 없음",
  "Sessions on it wait and no ticket is charged an attempt. Next try {t}.": "이 엔진의 세션은 대기하며 티켓 시도 횟수는 차감되지 않습니다. 다음 시도: {t}.",
  "Try now": "지금 다시 시도", "Start a session on this engine at the next tick instead of waiting. Use it after logging in again or adding credit.": "기다리지 않고 다음 틱에 이 엔진에서 세션을 시작합니다. 다시 로그인했거나 크레딧을 충전한 뒤에 사용하세요.",
  "{e} is not serving sessions: {w}": "{e}가 세션을 처리하지 못함: {w}", "did not run": "실행되지 않음", "Installing and checking…": "설치하고 검사하는 중…", "Update to {v}": "{v}(으)로 업데이트", "Back to {v}": "{v}(으)로 되돌리기",
  "Remove this company's install; sessions go back to the client the kernel ships with.": "이 회사에 설치한 버전을 지우고 커널 기본 클라이언트로 돌아갑니다.",
  "Checked {t} ago.": "{t} 전에 확인함.", "Not checked yet.": "아직 확인하지 않았습니다.", "New sessions use an updated client right away; running ones finish on the one they started with.": "새 세션은 바로 업데이트된 클라이언트를 쓰고, 돌고 있던 세션은 시작한 버전으로 끝납니다.",
  "needs a newer Codex client": "더 새로운 Codex 클라이언트 필요",
  "Who reports to whom, what each seat runs on, and what it is allowed to do. Change a model here; company.yaml is committed.": "누가 누구에게 보고하고, 각 자리가 어떤 모델로 돌며, 무엇을 할 수 있는지. 여기서 모델을 바꾸면 company.yaml이 커밋됩니다.",
  "You · Operator": "당신 · 운영자", "company.yaml, approvals, weekly grading, interrupts": "company.yaml, 승인, 주간 채점, 인터럽트", "triage, proposals, allocation": "분류, 제안, 배분", "second key: reviews every T2/T3 proposal": "두 번째 열쇠: 모든 T2/T3 제안 검토",
  "Verification": "검증", "judges every ticket · {p}% of share used": "모든 티켓을 판정 · 몫의 {p}% 사용", "Improvement": "개선", "changes the organization through candidate releases": "후보 릴리스로 조직을 바꿈", "{n} live": "{n} 실행 중",
  "{n} open tickets · {p}% of budget": "열린 티켓 {n} · 예산의 {p}%", "Junior workers": "주니어 워커", "one brief each, no company tools": "브리프 하나씩, 회사 도구 없음", "Junior readers": "주니어 리더", "read-only, cheapest model": "읽기 전용, 가장 싼 모델",
  // controls
  "Interrupts stop work in layers. Raising one is immediate; sessions are aborted on the next tick.": "인터럽트는 일을 층위별로 멈춥니다. 올리는 즉시 적용되고, 세션은 다음 틱에 중단됩니다.",
  "Active interrupts": "활성 인터럽트", "No interrupts. Everything that is allowed to run, runs.": "인터럽트 없음. 허용된 모든 것이 돌고 있습니다.", "Resume": "재개", "Resumed {l} on {t}": "{t}의 {l} 재개됨", "Raise an interrupt": "인터럽트 올리기",
  "one agent": "에이전트 하나", "stops that role's sessions; target is a role id such as engineering-senior": "그 역할의 세션을 멈춤; 대상은 engineering-senior 같은 역할 id", "a department": "부서 하나", "stops the department and its dispatch; target is a department or *": "부서와 그 배분을 멈춤; 대상은 부서 또는 *",
  "freezes releases, graduation and improvement": "릴리스·승격·개선을 동결", "the organization": "조직", "one-shot: restores the previous release and withdraws any candidate, then clears itself": "한 번: 이전 릴리스로 되돌리고 후보를 철회한 뒤 스스로 해제", "everything": "전부", "halts the company until you resume": "재개할 때까지 회사를 정지",
  "target: role, department, or *": "대상: 역할, 부서, 또는 *", "reason (written to the control file and the digest)": "사유 (제어 파일과 다이제스트에 기록)", "Raise": "올리기", "target is * for this level": "이 레벨의 대상은 *", "Give a reason; it is written to the control file": "사유를 적으세요; 제어 파일에 기록됩니다",
  "Raise {l} on {t}?": "{t}에 {l}을 올릴까요?", " The organization is restored from the previous release.": " 조직이 이전 릴리스로 복원됩니다.", " Everything stops.": " 모든 것이 멈춥니다.", "{l} raised on {t}": "{t}에 {l} 올림",
  // settings
  "What the company is for and how much it may spend. Every save is committed to company.yaml or governance/strategy.md.": "회사가 무엇을 위한 것이고 얼마나 쓸 수 있는지. 저장할 때마다 company.yaml 또는 전략 문서에 커밋됩니다.",
  // Subscription limits (D72)
  "Subscription limits": "구독 한도", "The real budget: your Claude Code, Codex, and Antigravity plans' rate-limit windows, read from their usage endpoints and from the sessions themselves. An engine past the pause threshold starts no new session until the window resets; when the week is burning faster than it passes, only core projects run.": "진짜 예산: Claude Code·Codex·Antigravity 구독의 레이트 리밋 창입니다. 사용량 엔드포인트와 세션 자체에서 읽습니다. 일시정지 기준을 넘긴 엔진은 창이 리셋될 때까지 새 세션을 시작하지 않고, 한 주가 지나는 속도보다 빨리 쓰고 있으면 core 프로젝트만 돌립니다.",
  "paused": "일시정지", "pacing": "속도 조절", "pacing: core only": "속도 조절: core만", "ok": "정상", "{a} ago · {s}": "{a} 전 · {s}", "usage endpoint": "사용량 엔드포인트", "last session": "마지막 세션", "the usage endpoint": "사용량 엔드포인트", "the last session": "마지막 세션", "{e} plan limits · from {s}": "{e} 구독 한도 · 출처: {s}",
  "resets in {r}": "{r} 후 리셋", "{n} pts ahead of the week": "주간 페이스보다 {n}p 앞섬", "{n} pts under the week": "주간 페이스보다 {n}p 여유",
  "Plan limits": "구독 한도", "what the company really runs on": "회사가 실제로 쓰는 자원", "↻ {r}": "↻ {r}", "{e} is paused: {w}": "{e} 일시정지: {w}", "{e} is pacing the week: core projects only": "{e} 주간 속도 조절 중: core 프로젝트만",
  // Settings → Projects (D70)
  "Projects & allocation": "프로젝트·배분", "Share of effort per project — and of the monthly budget: a project that has spent its share gets no new session until next month or a bigger share. The CEO opens the next ticket where a project is under its share; core is dispatched first. Change it whenever your priorities do.": "프로젝트별 노력 배분이자 월 예산 배분입니다. 배분을 다 쓴 프로젝트는 다음 달이나 배분을 늘리기 전까지 새 세션이 시작되지 않습니다. CEO는 배분에 못 미치는 프로젝트의 다음 티켓부터 열고, core가 먼저 배정됩니다. 우선순위가 바뀌면 언제든 바꾸세요.", "This month / cap": "이번 달 / 상한", "Min tier": "최소 등급", "Runs without a shell; chain commands with &&. It must pass offline on a fresh checkout — no network, no live servers.": "셸 없이 실행됩니다. 여러 명령은 &&로 잇고, 네트워크·실서버 없이 새 체크아웃에서 통과해야 합니다.", "A floor under every action's tier in this project: T3 means you approve everything here, whatever the company-wide autonomy.": "이 프로젝트의 모든 행동 등급 하한입니다. T3면 회사 전체 자율 수준과 무관하게 여기서는 전부 당신이 승인합니다.", "company default": "회사 기본", "T3 — you approve everything": "T3 — 전부 직접 승인", "T2 — COO second key": "T2 — COO 2차 키", "capped: no new sessions this month": "상한 도달: 이번 달 새 세션 없음",
  "Class": "구분", "Share %": "배분 %", "Verify command": "검증 명령", "Core": "핵심", "Experiment": "실험", "Maintenance": "유지보수", "Brand": "브랜드", "kill criteria": "중단 기준",
  "repository missing": "리포지토리 없음", "{n} open": "열림 {n}", "nothing open": "열린 티켓 없음", "{n} running": "실행 중 {n}", "nothing spent yet": "아직 지출 없음", "over its share": "배분 초과", "under its share": "배분 미달", "on allocation": "배분대로",
  "{id} saved": "{id} 저장됨", "none": "없음", "Remove": "제거", "No projects yet. Departments cannot work without one.": "프로젝트가 없습니다. 프로젝트 없이는 부서가 일할 수 없습니다.",
  "Allocated: {n}% of 100": "배분 합계: {n}% / 100", "{n}% unallocated": "{n}% 미배분", "Save allocation": "배분 저장", "Allocation saved and committed": "배분 저장·커밋됨", "Add a project": "프로젝트 추가",
  "Path to a git repository": "git 리포지토리 경로", "absolute, ~/…, or relative to the company directory": "절대 경로, ~/…, 또는 회사 디렉터리 기준 상대 경로", "Path of the new project": "새 프로젝트 경로", "Create it: make the folder if it is missing and run git init": "새로 만들기: 폴더가 없으면 만들고 git init 실행", "Files already in the folder go into the first commit. Refused inside another repository.": "폴더에 이미 있는 파일은 첫 커밋에 들어갑니다. 다른 리포지토리 안쪽 경로는 거부됩니다.", "Create and register": "만들고 등록", "{id} created and registered — set its share above": "{id} 생성·등록됨 — 위에서 배분을 정하세요", "optional": "선택", "Register": "등록", "{id} registered — set its share above": "{id} 등록됨 — 위에서 배분을 정하세요",
  "{id} has {n} open tickets. Remove it anyway? They are declined; the repository is untouched.": "{id}에 열린 티켓이 {n}개 있습니다. 그래도 제거할까요? 티켓은 거절 처리되고 리포지토리는 그대로입니다.", "Remove {id} from the company? The repository is untouched.": "{id}를 회사에서 제거할까요? 리포지토리는 그대로입니다.", "{id} removed": "{id} 제거됨",
  "Strategy": "전략", "The CEO reads this at every triage. Objectives, constraints, what not to do.": "CEO가 분류할 때마다 읽습니다. 목표, 제약, 하지 말 것.", "Save strategy": "전략 저장", "Strategy saved and committed": "전략 저장·커밋됨",
  "Budget & limits": "예산·한도", "Monthly budget (USD)": "월 예산 (USD)", "Per-session cap (USD)": "세션당 상한 (USD)", "Max concurrent sessions": "최대 동시 세션", "Max attempts per ticket": "티켓당 최대 시도", "Inbox timeout": "인박스 시한", "e.g. 48h": "예: 48h", "Routine digest at": "정기 다이제스트 시각", "Audit sample per week": "주간 감사 샘플", "Save limits": "한도 저장", "Limits saved and committed": "한도 저장·커밋됨",
  "Dashboard": "대시보드", "Shown in this browser only.": "이 브라우저에만 적용됩니다.",
  // drawer
  "Overview": "개요", "Live ●": "라이브 ●", "Log": "로그", "Why": "이유", "{c} across {n} sessions": "세션 {n}에 걸쳐 {c}", "Attempts": "시도", "Verified internal document": "검증된 내부 문서", "Decision needed": "결정 필요", "your decision, in one line (the senior reads it)": "한 줄 결정 (시니어가 읽습니다)", "Unblock with this decision": "이 결정으로 풀기", "Decline the ticket": "티켓 기각", "Write the decision first": "결정을 먼저 적으세요", "Unblocked": "풀림", "Decline {id}?": "{id}를 기각할까요?", "Declined.": "기각함",
  "{o}/4 · {c} confidence": "{o}/4 · 신뢰도 {c}", "Timeline": "타임라인", "Sessions": "세션", "Your notes": "당신의 메모", "Notes are binding for the next session on this ticket (senior and judge). A running session does not see them.": "메모는 이 티켓의 다음 세션(시니어·심판)에 구속력이 있습니다. 실행 중인 세션은 보지 못합니다.", "a note for the next session, e.g. use the existing fee helper": "다음 세션에 줄 메모, 예: 기존 fee 헬퍼를 쓸 것", "Add note": "메모 추가", "Noted": "메모됨", "No branch yet.": "아직 브랜치 없음.", "Diff vs {b}": "{b} 대비 diff", "{n} turns": "{n}턴",
  // live
  "No session has run on this ticket yet.": "이 티켓에서 돈 세션이 아직 없습니다.", "live": "라이브", "running · {t}": "실행 중 · {t}", "ended": "종료", "{n} events": "이벤트 {n}", "follow": "따라가기", "waiting for the first event…": "첫 이벤트 대기 중…", "no journal for this session (it ran on an older kernel)": "이 세션의 저널 없음 (이전 커널에서 돌았음)", "edit {p}": "편집 {p}",
  // files / diff
  "No files on the branch yet.": "브랜치에 아직 파일 없음.", "Pick a file": "파일을 고르세요", "Loading…": "불러오는 중…", "binary file": "바이너리 파일", "truncated": "잘림", "{n} files changed": "파일 {n}개 변경", "No changes.": "변경 없음.", "diff truncated": "diff 잘림",
  // new ticket
  "Edit {id}": "{id} 편집", "Save changes": "변경 저장", "Open ticket": "티켓 열기", "Opened by you; starts triaged, skipping the CEO.": "당신이 엽니다; CEO를 건너뛰고 분류됨 상태로 시작.", "Feature": "기능", "Bug fix": "버그 수정", "Research": "리서치", "Content": "콘텐츠", "Branch only": "브랜치만",
  "Title": "제목", "What should be true when this is done, in one line": "끝났을 때 참이어야 하는 것, 한 줄로", "Project": "프로젝트", "(none)": "(없음)", "Action (what the result is)": "행동 (결과가 무엇인지)", "let the senior choose": "시니어가 고르게", "Priority": "우선순위", "1 — first": "1 — 먼저", "3 — normal": "3 — 보통", "5 — whenever": "5 — 언제든",
  "The outcome, not the steps. The senior plans the steps.": "단계가 아니라 결과. 단계는 시니어가 계획합니다.", "Which objective this serves (the CEO and the judge read it)": "어느 목표를 위한 것인지 (CEO와 심판이 읽습니다)", "Done criteria, one per line": "완료 기준, 한 줄에 하나", "A title is needed": "제목이 필요합니다", "Saved": "저장됨", "{id} opened — the senior picks it up on the next tick": "{id} 열림 — 다음 틱에 시니어가 가져갑니다",
  "You graded it {v} on {t}": "{t}에 {v}로 채점함", "Verdict withheld until you grade this ticket in the audit.": "감사에서 이 티켓을 채점할 때까지 판정은 가려집니다.", "Notes to the session": "세션에 줄 메모", "waiting for a session": "세션 대기 중", "read at a session's start, {t}": "세션 시작 시 전달, {t}", "handed to the running session, {t}": "실행 중인 세션에 전달, {t}", "handed to the running session with a tool result, {t}": "실행 중인 세션에 도구 결과와 함께 전달, {t}", "Tell the senior or the judge something; a running session hears it mid-run, otherwise the next one reads it": "시니어나 심판에게 전할 말; 실행 중인 세션은 도중에, 아니면 다음 세션이 읽습니다", "Note saved; it reaches {r}": "메모 저장됨; {r}에 전달", "Loading…!": "불러오는 중…",
  "No files changed{b}.": "변경된 파일 없음{b}.", " vs {b}": " ({b} 대비)", "Binary file.": "바이너리 파일.", "Truncated at 300 KB.": "300 KB에서 잘림.", "No changes against {b}.": "{b} 대비 변경 없음.", "Diff truncated at 400 KB; open the branch in your editor for the rest.": "diff가 400 KB에서 잘림; 나머지는 에디터에서 브랜치를 여세요.",
  "The next session re-reads goal and criteria.": "다음 세션이 목표와 기준을 다시 읽습니다.",
  // your move
  "Your move": "당신 차례", "Nothing needed from you": "당신이 할 일 없음", "{n} sessions are working; the company approves its own work within the rules": "세션 {n}개가 일하는 중; 회사는 규칙 안에서 스스로 결재합니다", "The company is between steps; see what each ticket waits on below": "회사가 단계 사이에 있습니다; 아래에서 각 티켓이 무엇을 기다리는지 보세요",
  "The supervisor is not running": "슈퍼바이저가 꺼져 있음", "bunx holdco service install — nothing happens until it runs": "bunx holdco service install — 돌기 전엔 아무 일도 안 일어남", "Everything is halted (L5)": "전부 정지됨 (L5)", "Resume it in Controls when you are ready": "준비되면 제어에서 재개",
  "Decide: {t}": "결정: {t}", "{n} decisions waiting; first: {t}": "결정 {n}건 대기; 첫 번째: {t}", "Approve or reject; a and r work from the inbox": "승인 또는 거절; 인박스에서 a·r 키", "{n} tickets are stuck": "티켓 {n}개가 막힘", "{n} interrupts active": "인터럽트 {n}개 활성", "Resume them when the reason is gone": "이유가 사라지면 재개", "Weekly audit due: grade {n} tickets": "주간 감사 기한: {n}건 채점", "Ten minutes; it keeps the judge calibrated": "10분; 심판 보정용", "judge agreement": "심판 일치율",
  // waiting on
  "Waiting on": "대기 중", "nothing runs until one of these moves": "이 중 하나가 움직여야 세션이 돕니다",
  "w.project_paused": "프로젝트 {d} 일시정지됨", "w.session": "{d} 세션 실행 중", "w.ceo_triage": "CEO 분류", "w.ceo_proposal": "CEO 제안서 (T2/T3 승인 경로)", "w.coo_review": "COO 검토 (다음 틱)", "w.operator": "당신의 결정 (인박스)", "w.senior_slot": "시니어 세션 (다음 틱, 빈 슬롯)", "w.verification_slot": "검증 세션 (다음 틱)", "w.lease": "리스 (만료되면 회수)", "w.kernel": "커널 (다음 틱)", "Dead end": "막다른 길", "Claims a dead end": "막다른 길 주장", "end.refuted": "반증됨", "end.barrier": "외부 장벽", "end.exhausted": "방법 소진", "end.merged": "병합됨", "end.withdrawn": "철회됨", "end.rejected": "거절됨", "confined": "격리 실행", "not confined": "격리 없이 실행", "Must pass": "통과해야 할 검사", "Checks run by the kernel": "커널이 실행한 검사", "commit {c}": "커밋 {c}", "made against earlier criteria": "이전 완료 조건 기준", "passed": "통과", "exit {n}": "종료 코드 {n}", "Checked with the default branch's version of: {p}": "기본 브랜치 버전으로 검사한 경로: {p}", "Part of": "상위 티켓", "Needs first": "선행 티켓", "Parts": "하위 티켓", "w.retry": "실패한 세션 뒤 다음 시도 대기 ({d})", "w.engine_limit": "{d} 사용 한도 도달; 이 엔진의 세션 대기", "w.engine_billing": "{d} 크레딧 소진 또는 계정 보류; 이 엔진의 세션 대기", "w.engine_auth": "{d} 로그인 거부; 이 엔진의 세션 대기", "w.engine_outage": "{d} 제공자 응답 없음; 이 엔진의 세션 대기", "w.needs": "{d} 완료 대기", "w.parts": "하위 작업 종료 대기: {d}",
  "in {t}": "{t} 후", "now": "지금", "CEO runs in {t}": "CEO {t} 후 실행", "CEO is due now": "CEO 곧 실행", "it opens the next tickets from the strategy": "전략에서 다음 티켓을 엽니다",
  // misc
  "Dashboard unreachable": "대시보드에 연결할 수 없음", "New code is on disk but not running yet": "새 코드를 받았지만 아직 적용되지 않음", "bunx holdco service restart — this process still runs {b}": "bunx holdco service restart — 이 프로세스는 아직 {b}로 돌고 있습니다",
  "Progress": "진행 상황", "done": "완료", "not started": "시작 전", "in progress": "진행 중", "dropped": "제외됨", "{d} of {n} tickets": "티켓 {d}/{n}", "{d} of {n} milestones": "마일스톤 {d}/{n}", "{n}% of effort": "노력 배분 {n}%",
  "{id} resumed": "{id} 재개됨", "{id} paused: what is running finishes, nothing new starts": "{id} 일시정지: 실행 중인 것은 끝내고 새 작업은 시작하지 않습니다", "How far along is {id}, and what is next?": "{id} 어디까지 됐고 다음은 뭐야?",
  "The CEO is drafting; the roadmap appears here when it finishes": "CEO가 작성 중입니다. 끝나면 여기에 로드맵이 나타납니다", "The CEO is already running": "CEO가 이미 실행 중입니다",
  "working now": "지금 작업 중", "nothing running; {n} open": "실행 중 없음 · 열린 티켓 {n}", "no open work": "열린 작업 없음", "{n} waiting on you": "당신 결정 대기 {n}", "{n} blocked": "막힘 {n}", "last shipped": "최근 완료",
  "Ask": "물어보기", "Pause": "일시정지", "No roadmap yet: this is {d} of {n} tickets done, not how far the product is": "아직 로드맵 없음: 티켓 {d}/{n} 완료 기준일 뿐, 제품 완성도가 아닙니다", "No roadmap and no tickets yet": "로드맵도 티켓도 아직 없음",
  "have the CEO draft one now": "지금 CEO에게 초안 맡기기", "CEO, {t} ago": "CEO, {t} 전", "done {t} ago": "{t} 전 완료", "no tickets yet": "티켓 없음", "evidence": "근거",
  "Mark done": "완료 처리", "Marked done": "완료 처리됨", "Reopen": "다시 열기", "Reopened": "다시 열림", "Rename": "이름 바꾸기", "Earlier": "앞으로", "Later": "뒤로", "Drop: it no longer counts": "제외: 더 이상 집계하지 않음", "Dropped": "제외됨",
  "Open tickets that serve no milestone": "마일스톤 없는 열린 티켓", "they do not move the number; put each under the milestone it serves": "진행률에 반영되지 않습니다. 각각 해당 마일스톤에 넣으세요", "milestone…": "마일스톤…",
  "Milestone added": "마일스톤 추가됨", "Add a milestone: an outcome someone could check…": "마일스톤 추가: 누군가 확인할 수 있는 결과…", "Add": "추가", "No project yet": "프로젝트가 아직 없습니다", "Add one in Settings → Projects.": "설정 → 프로젝트에서 추가하세요.",
  "Each project's roadmap: the outcomes between here and a product that ships. The CEO drafts and maintains it; change anything — it is yours. A done milestone counts as one, an open one as the share of its tickets done.": "프로젝트별 로드맵: 지금부터 출시 가능한 제품까지의 결과들. CEO가 초안을 쓰고 유지하며, 무엇이든 바꿀 수 있습니다. 완료된 마일스톤은 1, 열린 마일스톤은 완료된 티켓 비율로 셉니다.",
  "Refresh with the CEO now": "지금 CEO로 갱신", "Runs the CEO cycle now: it drafts missing roadmaps, attaches tickets and rewrites each project's status": "CEO 사이클을 지금 실행: 없는 로드맵을 작성하고, 티켓을 연결하고, 프로젝트별 상태를 다시 씁니다",
  "Milestone (what it moves on the roadmap)": "마일스톤 (로드맵에서 무엇을 진전시키는지)", "core": "core", "experiment": "experiment", "maintenance": "maintenance", "brand": "brand",
  "Ask the company": "회사에 물어보기", "ask": "질문", "From the company's records · same thread as Telegram": "회사 기록 기반 · 텔레그램과 같은 대화", "Start over": "새로 시작", "Earlier messages stop being context": "이전 대화는 더 이상 문맥에 넣지 않습니다",
  "Ask how far something is, why something is stuck, or what happened today. Tell it what to do and it prepares the change for you to confirm.": "어디까지 됐는지, 왜 멈췄는지, 오늘 무슨 일이 있었는지 물어보세요. 할 일을 시키면 변경을 준비해 두고 확인을 기다립니다.",
  "What is everyone working on right now?": "지금 다들 뭐 하고 있어?", "How far along is each project?": "프로젝트별로 어디까지 됐어?", "Is anything stuck, and what does it need from me?": "막힌 게 있어? 내가 뭘 해줘야 해?",
  "via Telegram": "텔레그램에서", "Reading the company's records… {s}s": "회사 기록을 읽는 중… {s}초", "Apply": "적용", "Dismiss": "취소", "Nothing changes until you apply.": "적용하기 전에는 아무것도 바뀌지 않습니다.", "Applied": "적용됨", "Could not apply": "적용 실패", "Dismissed": "취소됨",
  "Questions are answered by the running supervisor. Start it (holdco service start) and ask again.": "질문은 실행 중인 슈퍼바이저가 답합니다. 시작한 뒤(holdco service start) 다시 물어보세요.", "Ask or instruct… (Enter to send, Shift+Enter for a new line)": "질문하거나 지시하세요… (Enter 전송, Shift+Enter 줄바꿈)", "Answering…": "답하는 중…", "Send": "보내기", "{a} this month (API-rate equivalent)": "이달 {a} (API 단가 환산)", "metered at API rates for comparison; the plan limits above are the cap": "비교용 API 단가 환산치; 상한은 위의 구독 한도", "API-rate equivalent · {d} in the last 24h · {s} per-call budget": "API 단가 환산 · 24시간 {d} · 호출별 예산 {s}", "{p}% of this month's spend against a {s}% share": "이달 지출의 {p}% (배분 {s}%)", "Slice of this month's spend": "이달 지출 중 비중", "This month · slice": "이달 · 비중", "Monthly budget (USD, comparison only on subscription logins)": "월 예산 (USD, 구독 로그인에서는 비교용)", "Share of effort per project. The CEO opens the next ticket where a project is under its share; a project far over its share waits while an under-share project has work; core is dispatched first. Change it whenever your priorities do.": "프로젝트별 노력 배분. CEO는 배분에 못 미치는 프로젝트의 다음 티켓부터 열고, 배분을 크게 넘긴 프로젝트는 미달 프로젝트에 일이 있으면 기다리며, core가 먼저 배정됩니다. 우선순위가 바뀌면 언제든 바꾸세요.", "prompt": "프롬프트", "{a} total · {b} a day": "합계 {a} · 하루 {b}", "{p}% of the monthly budget": "월 예산의 {p}%", "Could not load": "불러올 수 없음", "Loading {id}…": "{id} 불러오는 중…",
}

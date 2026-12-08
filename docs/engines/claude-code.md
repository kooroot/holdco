# Engine — Claude Code

> `@holdco/engine-claude`: how Holdco runs a session on Claude Code through the Claude Agent SDK, and what to confirm on your installed version. The engine-neutral picture is in `docs/design/07-engines.md`.
> `@holdco/engine-claude`: Holdco가 Claude Agent SDK로 Claude Code 세션을 돌리는 방법과, 설치된 버전에서 확인할 것. 엔진 중립적인 전체 그림은 `docs/design/07-engines.md`에 있습니다.

---

## English

### 1. Mapping

| Holdco concept | Claude Code mechanism | Where |
|---|---|---|
| Company instructions | appended to the `claude_code` system prompt preset | `AGENTS.md` (+ charter, role, project `AGENTS.md`/`CLAUDE.md`) read by the kernel |
| A role (CEO, senior, judge, junior…) | one `query()` session per ticket, model and effort from `roles.<kind>` | `org/roles/<role>.md` |
| Juniors (0..N) | separate kernel sessions via `delegate_start`; native `Agent`/`Task` disallowed | D37 |
| Capabilities | `allowedTools` / `disallowedTools` per `read`, `write`, `shell`, `web` | `src/options.ts` (`toolLists`) |
| Locks | `managedSettings` deny rules (absolute paths) + `sandbox.filesystem` + in-process guard | `toClaudeOptions` |
| Project config | `settingSources: []` in project sessions; `["project"]` + `projectConfigRoot` = live checkout in company sessions | — |
| Company tools | `mcpServers.company` (HTTP, `Authorization: Bearer <session token>`) | D36 |
| Limits | `maxTurns`, `maxBudgetUsd`, `abortController` | — |
| Structured result | `outputFormat: { type: "json_schema", schema }` → `structured_output` | D19 |
| Outcome | `fromResult`: `success`, `error_max_turns`, `error_max_budget_usd`, `error_during_execution` → neutral `Outcome` with `total_cost_usd` | `src/outcome.ts` |

Claude Code needs no kernel compensation: `holdco engines` prints "every guarantee is native".

### 2. The guard, twice

- **Supervised sessions**: `hooks.PreToolUse` is an in-process callback that calls `spec.guard` (interrupts + the two-repository guard, identity bound in the closure) and returns `permissionDecision: "deny"` with the reason. A `blocked` event goes to the supervisor.
- **Sessions started by hand in the company repo**: `.claude/settings.json` registers the compiled binary (`.claude/hooks/pre-tool-use`, built by `holdco build-hook`). The registered command wraps it so that a missing binary, a crash, or an unset project dir all exit 2:

```sh
R="${CLAUDE_PROJECT_DIR:-$(cd "$(git rev-parse --git-common-dir)/.." && pwd)}"
B="$R/.claude/hooks/pre-tool-use"
[ -x "$B" ] || { echo "holdco: hook binary missing; failing closed" >&2; exit 2; }
HOLDCO_COMPANY_ROOT="$R" "$B" || exit 2
```

The binary embeds Effect and its dependencies, so editing `node_modules/` cannot change it; a source change takes effect only when the Operator rebuilds. The same binary is the Codex hook (see `codex.md`).

### 3. Identity for unsupervised sessions

| Variable | Example | Meaning |
|---|---|---|
| `AGENT_ID` | `engineering-senior` | L1 interrupts |
| `AGENT_DEPT` | `engineering` | L2/L3 interrupts; "only Improvement edits the org". CEO and COO use `exec` |
| `OPERATOR_SESSION` | `1` | The Operator's own session; bypasses the hook. Never set for agents, never trusted by the CLI |

Supervised sessions do not rely on these: identity is in the closure and the session token.

### 4. Verification status

Verified against `@anthropic-ai/claude-agent-sdk` type definitions (0.3.310 at first; the adapter now ships with and typechecks against 0.3.337, and a company can install a newer one with `holdco engines update claude`, D97 — the Claude probe checks host dependencies only, so such an update is not exercised beyond install and resolution): every option in §1, the result subtypes, `total_cost_usd`, `structured_output`, the hook callback signature. The adapter is typechecked against them and unit-tested (`test/claude.test.ts`).

**Failed API calls (D98).** A turn whose reply was an API error ends as a result with `subtype: "success"`, `is_error: true`, the error text in `result` and, when there was an HTTP response, `api_error_status` (read from the 0.3.337 CLI the SDK bundles). The adapter reports that as status `error`, not as a finished session. The cause comes from `SDKAssistantMessageError` on the last top-level assistant message, else from the status: `rate_limit` / 429 → `limit`; `billing_error`, `account_on_hold` / 402 → `billing`; `authentication_failed`, `oauth_org_not_allowed`, `verification_required`, `cloud_credential_error` / 401 → `auth`; `overloaded`, `server_error` / 5xx → `outage`. `invalid_request`, `model_not_found`, `max_output_tokens` and `unknown` are the session's own failure. A refused rate-limit window's reset time rides on a `limit` fault. Not exercised against the live API.

**What the simulation measured (D99).** Claude Code 2.1.337 (the CLI in Agent SDK 0.3.337) on Linux, run by the real supervisor against the stand-in provider of `packages/sim`:

| The provider answers | The session's result text | Fault |
|---|---|---|
| 429 `rate_limit_error` | `API Error: Request rejected (429) · This request would exceed your organization's rate limit…` | `limit` |
| 529 `overloaded_error` | `API Error: Repeated 529 Overloaded errors. The API is at capacity…` | `outage` |
| 503 | `API Error: 503 Service temporarily unavailable. This is a server-side issue…` | `outage` |
| 401 | `Invalid API key · Fix external API key` | `auth` |
| 400, credit balance | `Credit balance is too low` | `billing` |
| the connection is dropped | `API Error: Connection dropped (ECONNRESET). Check the gateway set in ANTHROPIC_BASE_URL…` | `outage` |
| the body ends halfway | `API Error: API returned an empty or malformed response (HTTP 200) — check for a proxy or gateway intercepting the request…` | `outage` |

The last two carry no error name and no failing status, so the kernel's reading of the message decides; neither wording was known to it, and a response cut short cost the ticket an attempt until D99.

| Observation | Consequence |
|---|---|
| the client retries a failing provider ten times with doubling pauses (0.5 s, 1 s, 2 s, 5 s, 8 s, 19 s, 37 s, …), 401 included; after a failed stream it also retries without streaming | a provider outage holds each session for minutes before the kernel learns of it. `CLAUDE_CODE_MAX_RETRIES=3` is honoured (about 4 s); the kernel does not set it, the simulation does unless `--patient` |
| structured output is a `StructuredOutput` tool; a model that ends without calling it is asked again | the session report always arrives through that tool |
| company tools are deferred: only their names are listed, and the model must select one through `ToolSearch` before it appears among the tools | one extra model turn before a tool's first use in a session |
| in the worktree the sandbox shows placeholder entries it protects (`.bashrc`, `.gitconfig`, `.gitmodules`, `.mcp.json`, `.vscode`, `.idea`, `.claude/`, …) | on Linux `git add -A` fails on them; a session must stage the paths it changed |
| the sandbox itself opens the project's `.git/objects`, `.git/refs/heads`, `.git/logs`, `.git/HEAD` and `packed-refs` to a session in a worktree, and refuses `.git/config`, `.git/hooks` and the worktree's `commondir` / `gitdir` | commits work without the kernel's help; and `git update-ref refs/heads/main HEAD` succeeds from a senior's session — 05-security R10 |
| two sessions starting a command at the same moment: `bwrap: Can't find source path …/claude-settings-<hash>.json` or `…/.git/config.lock` | that one command fails with exit 1 and nothing ran; running it again works. Seen in 2 of 40 seeds, both with two or three tickets |
| the supervisor is killed (SIGKILL) while a session is running | in 40 seeds no Claude client was seen asking the provider anything afterwards; a Codex client was, three times (05-security R11) |

Not measured: macOS (Seatbelt), and anything that needs a model.

Confirm on a live session before relying on them (M3):

| Item | Why it matters | Fallback |
|---|---|---|
| `managedSettings` on a machine with an admin-managed tier (R1) | The SDK docs (0.3.310) say: filtered restrictive-only (deny lists kept, allow lists dropped); applied as the sole policy tier when no admin tier exists; **dropped** when one exists unless it sets `parentSettingsBehavior: "merge"`. `holdco doctor` reports which case applies | sandbox + in-process guard cover the same paths |
| Sandbox available on the host (bubblewrap / Seatbelt) | `failIfUnavailable` refuses to start otherwise | doctor fails first |
| Exit code 2 blocks the call for the binary hook | Unsupervised sessions | the wrapper exits 2 on every failure |

### 5. Performance

The guard binary takes about 12 ms per tool call (TS + Effect, `process.env` and synchronous stdin, `bun build --compile --bytecode`). Startup, not language, was the cost: dropping Effect's `Config` module and async stdin halved init, and bytecode halved the rest. A Rust binary would be 1–2 ms, worth it only if tool-call volume makes 12 ms visible.

---

## 한국어

### 1. 매핑

위 표와 같습니다. 회사 지시문은 커널이 읽어 `claude_code` 시스템 프롬프트에 덧붙이고, 역할마다 티켓당 `query()` 세션 하나를 `roles.<종류>`의 모델과 강도로 띄웁니다. 주니어는 `delegate_start`로 띄우는 별도 커널 세션이며 엔진 고유 `Agent`/`Task` 도구는 금지합니다. 권한(`read`, `write`, `shell`, `web`)은 허용·금지 도구 목록으로, 잠금은 managed deny 규칙(절대 경로)과 샌드박스와 프로세스 내 가드로, 회사 도구는 세션 토큰이 붙은 MCP 서버로, 결과는 엔진 중립 `Outcome`으로 바꿉니다. Claude Code는 커널 보완이 필요 없습니다.

### 2. 가드는 두 번

슈퍼바이저가 띄운 세션은 프로세스 내 `PreToolUse` 콜백이 `spec.guard`를 불러 거부 사유와 함께 막습니다. 사람이 회사 레포에서 직접 띄운 세션은 `.claude/settings.json`이 컴파일된 바이너리를 등록하고, 바이너리 없음·크래시·경로 미설정이 모두 종료 코드 2가 되도록 셸로 감쌉니다. 이 바이너리는 Codex 훅으로도 그대로 씁니다.

### 3. 슈퍼바이저 밖 세션의 신원

위 표와 같습니다. 슈퍼바이저가 띄운 세션은 이 변수에 의존하지 않고, 클로저와 세션 토큰에 신원이 묶여 있습니다.

### 4. 검증 상태

SDK 타입 정의(처음 0.3.310, 지금은 0.3.337을 싣고 그 타입으로 검사. 더 새 버전은 `holdco engines update claude`로 회사에 설치할 수 있으나 Claude probe는 호스트 의존성만 확인함)로 §1의 모든 옵션과 결과 타입을 확인했고, 어댑터는 그 타입으로 타입 검사와 단위 테스트를 거쳤습니다. managed 키 유지 여부(R1), 호스트 샌드박스, 바이너리 훅의 종료 코드 2 차단은 M3 실사용 세션에서 확인합니다.

**실패한 API 호출 (D98).** 응답이 API 오류였던 턴은 `subtype: "success"`, `is_error: true`인 결과로 끝나고 오류 문구는 `result`에, HTTP 응답이 있었다면 `api_error_status`에 담깁니다(SDK에 들어 있는 0.3.337 CLI에서 확인). 어댑터는 이를 완료된 세션이 아니라 `error`로 보고합니다. 원인은 마지막 최상위 assistant 메시지의 `SDKAssistantMessageError`, 없으면 상태 코드로 정합니다: `rate_limit`/429는 한도, `billing_error`·`account_on_hold`/402는 크레딧, `authentication_failed` 등/401은 로그인, `overloaded`·`server_error`/5xx는 장애. `invalid_request`, `model_not_found`, `max_output_tokens`, `unknown`은 세션 자체의 실패입니다. 실제 API를 상대로는 돌려보지 않았습니다.

**시뮬레이션에서 측정한 것 (D99).** Claude Code 2.1.337(Agent SDK 0.3.337에 들어 있는 CLI)을 Linux에서 실제 슈퍼바이저로 돌리고 제공자만 `packages/sim`의 대역으로 바꿨습니다. 표는 위 영문과 같습니다. 429는 `Request rejected (429)`(한도), 529는 `Repeated 529 Overloaded errors`(장애), 503은 `503 Service temporarily unavailable`(장애), 401은 `Invalid API key`(로그인), 크레딧 부족은 `Credit balance is too low`(크레딧), 끊긴 연결은 `Connection dropped (ECONNRESET)`(장애), 중간에 잘린 응답은 `API returned an empty or malformed response (HTTP 200)`(장애)입니다. 마지막 둘은 오류 이름도 실패 상태 코드도 없어서 커널이 문구를 읽어 정하는데, 두 문구 모두 커널이 모르던 것이어서 잘린 응답이 D99 전까지는 티켓의 시도를 하나 썼습니다. 그 밖에: 클라이언트는 실패하는 제공자에 점점 길어지는 간격으로 10번 재시도하므로(401 포함) 장애가 나면 세션마다 몇 분씩 붙잡힌 뒤에야 커널이 알게 됩니다(`CLAUDE_CODE_MAX_RETRIES=3`은 통하며 약 4초. 커널은 설정하지 않고, 시뮬레이션은 `--patient`가 아니면 설정함). 구조화된 결과는 `StructuredOutput` 도구로 오고, 회사 도구는 지연 로딩이라 모델이 `ToolSearch`로 고른 뒤에야 쓸 수 있습니다. 워크트리 안에 샌드박스가 보호용으로 보여 주는 자리표시 항목(`.bashrc`, `.gitconfig`, `.mcp.json` 등) 때문에 Linux에서 `git add -A`가 실패하므로 세션은 바꾼 경로만 스테이징해야 합니다. 샌드박스는 워크트리 세션에 프로젝트의 `.git/objects`, `.git/refs/heads`, `.git/logs`를 스스로 열어 주므로 커밋은 커널의 도움 없이 되지만, 같은 이유로 시니어 세션에서 `git update-ref refs/heads/main HEAD`가 성공합니다(05-security R10). 두 세션이 같은 순간에 명령을 시작하면 `bwrap: Can't find source path …`로 그 명령 하나가 실행되지 않고 실패할 수 있고(시드 40개 중 2개, 둘 다 티켓이 두세 개인 실행), 다시 실행하면 됩니다. 슈퍼바이저를 SIGKILL로 죽인 뒤에도 제공자에 요청을 보낸 Claude 클라이언트는 시드 40개에서 한 번도 없었고, Codex 클라이언트는 세 번 있었습니다(05-security R11). macOS(Seatbelt)와 모델이 필요한 것은 측정하지 않았습니다.

### 5. 성능

가드 바이너리는 툴 호출당 약 12ms입니다. 차이를 만든 건 언어가 아니라 시작 비용이었습니다.

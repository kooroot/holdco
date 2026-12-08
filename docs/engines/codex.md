# Engine — Codex

> `@holdco/engine-codex`: how Holdco runs a session on OpenAI Codex through the Codex SDK, what was verified against the real Codex CLI, and what is still open. The engine-neutral picture is in `docs/design/07-engines.md`.
> `@holdco/engine-codex`: Holdco가 Codex SDK로 Codex 세션을 돌리는 방법, 실제 Codex CLI로 확인한 것, 아직 열린 것. 엔진 중립적인 전체 그림은 `docs/design/07-engines.md`에 있습니다.

---

## English

### 1. Mapping

| Holdco concept | Codex mechanism | Where |
|---|---|---|
| Company instructions | prepended to the first input (`instructions --- prompt`); Codex has no system prompt option | `toCodexOptions` |
| Project `AGENTS.md` | `project_doc_max_bytes = 0`; the kernel supplies it from the default branch, never from the worktree | `codexConfig` |
| A role | one thread per ticket: `model`, `modelReasoningEffort` from `roles.<kind>`, `workingDirectory` = the worktree, `approvalPolicy: "never"` | `toCodexOptions` |
| Capabilities | workspace `write` if the role has `write` or `shell`, else `read`; web search `live` only with `web` | `workspaceAccess` |
| Sandbox | permission profile `holdco` in a kernel-owned `CODEX_HOME` (§2) | `codexConfig` |
| Guard | the compiled guard binary as a `PreToolUse` command hook in that home | `codexHooks` |
| Hook trust | `codexPathOverride` → `bin/codex` wrapper adding `--dangerously-bypass-hook-trust` | `binary.ts` |
| Company tools | `[mcp_servers.company]`, `bearer_token_env_var = "HOLDCO_SESSION_TOKEN"` | D36 |
| Juniors | kernel sessions via `delegate_start`; `features.multi_agent = false` | D37 |
| Limits | adapter aborts after `maxTurns` completed actions or at `timeoutMs`; `signal` for interrupts | `index.ts` |
| Cost | tokens × `engines.codex.prices` (cached input at its rate; reasoning is part of output) | `costUsd` |
| Structured result | `outputSchema` on the turn when the schema is strict-compatible (every object closed, all properties required); a schema with a map (Verdict `scores`) is placed in the prompt and the final message is parsed instead — OpenAI's API rejects such schemas, which ended judge sessions with exit 1 on the first live run (2026-10-27); kernel validates either way | `strictCompatible`, `extractJson`, `CodexRunState` |

### 2. The generated home

`.holdco/sessions/<id>/codex-home/` (unreadable to every session's commands, since `.holdco/` is denied):

| File | Mode | Contents |
|---|---|---|
| `config.toml` | 600 | `approval_policy`, `default_permissions = "holdco"`, the profile (filesystem, network), `shell_environment_policy` (`inherit = "core"`, excludes `*KEY*`, `*TOKEN*`, `*SECRET*`), the company MCP server, features (`hooks` on; `multi_agent`, `plugins`, `apps`, browser and computer use, image generation and others off) |
| `hooks.json` | 600 | `PreToolUse`, matcher `*`, command = the guard binary |
| `bin/codex` | 700 | `exec '<real codex>' --dangerously-bypass-hook-trust "$@"` |

Profile rules, in order of strength (`deny` > `write` > `read`): `":root" = "read"`; for write-capable roles `":tmpdir"` and `":slash_tmp"` writable; every `denyWrite` path `read`; every `denyRead` path `deny` (company `.holdco/`, `evals/canaries/`, host credentials); `":workspace_roots"."."` = `write` or `read`. Network is off unless the department allowlists domains, in which case the domains are allowed and `features.network_proxy = true`, because Codex enforces domain rules only through its proxy.

### 3. What was verified, and how

Against the Codex CLI 0.164.0 binary that the SDK bundles, on Linux, without a model call:

| Check | Result |
|---|---|
| `codex --strict-config doctor --json` with the generated home | config loads; `filesystem sandbox = restricted`, denied-read rules counted, `network sandbox = restricted` |
| `codex sandbox -- cat <company>/.holdco/state` | Permission denied |
| `codex sandbox -- sh -c 'echo x > <company>/planted'` | Read-only file system |
| writing inside the workspace and under tmp | works |
| same home plus `sandbox_mode = "workspace-write"` | **the denied file is readable**: the profile was dropped |
| access value `none` instead of `deny` | config fails to load |
| `codex --dangerously-bypass-hook-trust exec --help` | accepted (global flag, before `exec`) |
| each disabled feature, `project_doc_max_bytes`, `shell_environment_policy` | accepted under `--strict-config` |

The first four rows are automated: `probe()` in this package runs them, `test/codex.live.test.ts` runs the probe in CI when the binary is present, and `holdco doctor` runs it on the Operator's host before any agent starts.

The bottom of the table is why the adapter never sets the SDK's `sandboxMode` (it passes `--sandbox`) or `networkAccessEnabled`, and never writes `sandbox_mode`.

**What the client says when the provider cannot serve it (D98).** `codex exec --json` 0.174.0, Linux, against a local stand-in for the Responses API (`request_max_retries = 1`, `stream_max_retries = 1`). The last `error` event and `turn.failed` carry the same message; that message is what the kernel classifies:

| The provider answers | The client's message | Fault |
|---|---|---|
| 401 | `unexpected status 401 Unauthorized: …` | `auth` |
| 429 `rate_limit_exceeded` | `exceeded retry limit, last status: 429 Too Many Requests` | `limit` |
| 429 `usage_limit_reached` | `You’ve hit your usage limit. Visit … to purchase more credits or try again later.` | `limit` |
| 429 `insufficient_quota` | `Quota exceeded. Check your plan and billing details.` | `billing` |
| 503 every time | `unexpected status 503 Service Unavailable: …` | `outage` |
| the stream closes before `response.completed`, every time | `stream disconnected before completion: …` | `outage` |
| 503 once, or the stream cut once, then a normal answer | an `error` event `Reconnecting... 1/1 (…)`, then `turn.completed`, exit 0 | none: the turn succeeded |

The last row is a defect this found: the adapter kept the reconnect notice as the session's error and reported a completed turn as failed. A completed turn now clears it.

**What the simulation measured (D99).** Client 0.174.0 on Linux, run by the real supervisor against the stand-in provider of `packages/sim`, whole tickets from triage to merge:

| Observation | Consequence |
|---|---|
| `OPENAI_BASE_URL` in the environment is ignored; `--config openai_base_url=…` (the SDK's `baseUrl`) is honoured | the adapter never passed it, so a configured gateway was not used. It now passes `baseUrl` whenever the session's environment carries `OPENAI_BASE_URL` |
| the client first tries a WebSocket (`GET /v1/responses`); answered 426 it switches to HTTP POST with SSE at once | a gateway that cannot upgrade still works |
| `shell_environment_policy.exclude` (`*KEY*`) removes `GIT_CONFIG_KEY_0` and leaves `GIT_CONFIG_COUNT=1` | every git command in the session's shell failed with `missing config key GIT_CONFIG_KEY_0` since D76. The kernel's `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n` are now put back with `shell_environment_policy.set`, which applies after the filter |
| `git commit` in a worktree: `index.lock: Read-only file system` | the worktree's git directory (`<project>/.git/worktrees/<name>`), the object store and the refs are outside the workspace. The kernel now adds to the writable roots what git writes for that worktree, and marks `commondir` and `gitdir` inside it read-only (`gitWriteAccess`); `.git/config`, `.git/hooks`, `refs/heads/main` and other departments' branches stay unwritable |
| company tools are listed as a deferred namespace, yet `tools.mcp__company__<name>(args)` in the `exec` JavaScript calls them directly | no search step is needed, unlike Claude Code |
| a company directory under `/tmp` fails at sandbox start (`bwrap: Can't bind mount … .config`) | keep companies out of `/tmp` on Linux |
| a provider fault that persists ends the session within about 15 s | the kernel sees it quickly; attempts stay 0 and the engine's wait doubles (D98) |
| the connection is dropped mid-response, every time | `stream disconnected before completion: error sending request …` → `outage` |
| the supervisor is killed (SIGKILL) while a turn is running | in 3 of 40 seeds the client went on asking the provider for its next step with no supervisor left; see 05-security R11 |

Not measured: macOS (Seatbelt). Whether a Codex senior's commit works there has not been observed; run `bun run sim --layout codex --seeds 1..5` on the Mac to find out.

### 4. Still open

| # | Item | Plan |
|---|---|---|
| R8a | **Closed.** Verified without a model: a mock Responses API (local `model_providers.mock`) made CLI 0.164.0 call `exec` → `tools.exec_command`; the kernel guard ran as the PreToolUse hook (`tool_name: "Bash"`, `tool_input.command`), exit 2 blocked writes to the company's `governance/`, reads of `.holdco/` and writes to the project's `.codex/`, and let a worktree write through. The hook is a child of the codex process, so the adapter now passes `HOLDCO_COMPANY_ROOT`, `HOLDCO_PROJECT_ROOT`, `HOLDCO_PROJECT_LOCKED`, `AGENT_ID`, `AGENT_DEPT` in its env | Codex 0.164 runs tools in "code mode": the model calls `exec` with JavaScript that invokes `tools.exec_command`; hooks still fire per shell command. Note also that `codex exec` appends `[projects.<cwd>] trust_level = "trusted"` to the session's `config.toml` — harmless because the home is per session |
| R8b | Profile enforcement on macOS (Seatbelt) | the doctor probe runs there; Linux verified so far |
| — | Usage arrives only at turn end | the adapter limits actions and time; the ledger reconciles against billing |
| — | Example prices in presets | replace with your provider's current rates; the schema refuses a Codex model with no price |

Model ids and prices: the ids are the ones the client's own catalog lists (`codex debug models`). CLI 0.164.0 lists `gpt-6-astra`, `gpt-6.1-sol`, `gpt-6-sol`, `gpt-6-luna`, `gpt-5.6-*`, `gpt-5.5`; CLI 0.174.0 adds `gpt-6.2-sol`, `gpt-6.2-astra` and `gpt-6.1-terra`. List prices in `config/models.ts` were read from OpenAI's pricing page on 2026-12-08. The catalog gives the 6.2 models a `minimal_client_version` of 0.166.0, so a company on an older client sees them listed with the reason and cannot assign them (`CODEX_MIN_CLIENT`). No session has run on the 6.2 models from this kernel.

**Client versions (D97).** The adapter ships with Codex SDK and CLI 0.174.0. A company can run a newer one: `holdco engines update codex` (or Settings → Engines) installs it in the company's `node_modules` and keeps it only if this probe passes on it. What was measured on 0.164.0 and 0.174.0, on Linux, with a local stand-in for the Responses API and no model call:

| Check | 0.164.0 | 0.174.0 |
|---|---|---|
| `--strict-config` accepts the generated config | ok | ok, with one deprecation warning (`[features].multi_agent`) |
| denied path unreadable; write outside the workspace fails; write inside works | ok | ok |
| `[features].multi_agent = false` alone: subagent tools offered to `gpt-6.1-sol` | **yes** (`spawn_agent` and five more) | **yes** |
| with `[agents].enabled = false`: subagent tools offered | no | no |
| PreToolUse hook called before a shell command (`tool_name: "Bash"`, `tool_input.command`) | yes | yes |
| hook exits 2 with a reason on stderr: the command runs | no | no |
| hook exits 2 with nothing on stderr: the command runs | **yes** | **yes** |

So `[agents].enabled = false` is written next to `multi_agent`, the kernel's hook never refuses without a reason, and a feature flag is written only if the client lists it (`codex features list`; an unknown key is ignored with a warning, not rejected). The probe fails on any config warning that is not a deprecation.

Sources: Codex hooks and permissions documentation (developers.openai.com/codex/hooks, /codex/permissions), Codex SDK source (`dist/index.js`, 0.164.0 and 0.174.0: argument construction, binary resolution).

---

## 한국어

### 1. 매핑

위 표와 같습니다. Codex에는 시스템 프롬프트 옵션이 없어서 회사 지시문을 첫 입력 앞에 붙이고, 프로젝트 `AGENTS.md`는 워크트리에서 읽지 않도록 끈 뒤(`project_doc_max_bytes = 0`) 커널이 기본 브랜치에서 읽어 넣습니다. 권한은 작업 공간 쓰기 여부와 웹 검색으로, 잠금은 커널 소유 `CODEX_HOME`의 권한 프로필로, 가드는 같은 컴파일 바이너리를 커맨드 훅으로, 회사 도구는 세션 토큰이 붙은 MCP로 연결합니다. 엔진 고유 다중 에이전트는 끄고 주니어는 커널 세션으로 띄웁니다. 턴 한도와 세션 중 예산 상한이 없어서 어댑터가 완료된 행동 수와 시간으로 직접 끊고, 비용은 토큰 × 가격표로 계산합니다.

### 2. 생성되는 홈

위 표와 같습니다. 세 파일(`config.toml`, `hooks.json`, 래퍼 `bin/codex`)이 `.holdco/sessions/<id>/codex-home/`에 생기고, `.holdco/`는 모든 세션의 명령에서 읽기가 막혀 있으므로 에이전트는 자기 설정이나 토큰을 볼 수 없습니다. 규칙 우선순위는 `deny` > `write` > `read`이고, 네트워크는 부서가 도메인을 허용할 때만 켜며 그때는 Codex 프록시를 함께 켭니다(프록시 없이는 도메인 규칙이 적용되지 않음).

### 3. 확인한 것과 방법

SDK에 들어 있는 Codex CLI 바이너리(처음에는 0.164.0, D97부터는 쓰고 있는 버전마다 probe가 다시 확인)로 Linux에서 모델 호출 없이 확인했습니다. 결과는 위 표와 같습니다. 0.164.0과 0.174.0 모두에서 `[features].multi_agent = false`만으로는 하위 에이전트 도구가 빠지지 않아 `[agents].enabled = false`를 함께 기록하고, 훅이 stderr 없이 exit 2로 끝나면 명령이 실행되므로 커널 훅은 항상 사유를 적습니다. 더 새 클라이언트는 `holdco engines update codex`(또는 설정 → 엔진)로 회사에 설치하며, 이 probe를 통과할 때만 유지됩니다. 차단해야 할 경로는 읽히지 않고, 작업 공간 밖 쓰기는 실패하고, 안쪽 쓰기는 됩니다. **`sandbox_mode`를 함께 쓰면 프로필이 조용히 무시되어 차단해야 할 파일이 읽혔고**, `none` 값은 설정 로드 자체가 실패했습니다. 이전 어댑터에 두 문제가 모두 있었고 지금은 고쳤습니다. 앞의 네 항목은 자동화되어 있습니다. 이 패키지의 `probe()`가 실행하고, CI의 `test/codex.live.test.ts`와 운영자 호스트의 `holdco doctor`가 에이전트 시작 전에 돌립니다.

**제공자가 처리하지 못할 때 클라이언트가 하는 말 (D98).** `codex exec --json` 0.174.0을 Linux에서 Responses API 대역 서버에 붙여 측정했습니다. 표는 위 영문과 같습니다: 401은 `unexpected status 401 Unauthorized`(로그인), 429는 `exceeded retry limit, last status: 429 Too Many Requests`(한도), 사용 한도는 `You’ve hit your usage limit…`(한도), 쿼터 소진은 `Quota exceeded. Check your plan and billing details.`(크레딧), 503과 스트림 끊김은 `unexpected status 503…` / `stream disconnected before completion…`(장애). 한 번 끊겼다가 정상 응답이 오면 `Reconnecting... 1/1 (…)`이라는 `error` 이벤트 뒤에 `turn.completed`가 오고 종료 코드는 0입니다 — 어댑터가 이 알림을 세션 오류로 남겨 완료된 턴을 실패로 보고하던 결함을 여기서 찾아 고쳤습니다.

**시뮬레이션에서 측정한 것 (D99).** 0.174.0 클라이언트를 Linux에서 실제 슈퍼바이저로 돌리고 제공자만 `packages/sim`의 대역으로 바꿔, 티켓을 분류부터 머지까지 보냈습니다. 표는 위 영문과 같습니다. 환경 변수 `OPENAI_BASE_URL`은 무시되고 `baseUrl` 설정만 통하는데 어댑터가 넘기지 않고 있었습니다(이제 넘김). 클라이언트는 먼저 WebSocket을 시도하고 426을 받으면 바로 HTTP SSE로 바꿉니다. 셸의 비밀 필터(`*KEY*`)가 `GIT_CONFIG_KEY_0`을 지워서 D76 이후 세션 셸의 git 명령이 모두 `missing config key`로 실패했습니다(이제 `shell_environment_policy.set`으로 필터 뒤에 다시 넣음). 워크트리에서 `git commit`은 `index.lock: Read-only file system`으로 실패했습니다: 워크트리의 git 디렉터리, 객체 저장소, ref가 작업 공간 밖이기 때문이며, 이제 커널이 git이 그 워크트리를 위해 쓰는 곳만 쓰기 가능 경로에 더하고 `commondir`·`gitdir`은 읽기 전용으로 둡니다(`.git/config`, `.git/hooks`, `refs/heads/main`, 다른 부서의 브랜치는 계속 쓸 수 없음). 회사 도구는 지연 네임스페이스로 나열되지만 `exec` JavaScript에서 `tools.mcp__company__<이름>(args)`로 바로 호출됩니다. `/tmp` 아래의 회사는 샌드박스 시작에서 실패합니다. 계속되는 제공자 장애는 15초 안에 세션을 끝내고, 연결이 끊기면 `stream disconnected before completion: error sending request`(장애)로 분류됩니다. 슈퍼바이저가 SIGKILL로 죽은 뒤에도 클라이언트가 제공자에 다음 단계를 요청한 경우가 시드 40개 중 3개에서 있었습니다(05-security R11). macOS(Seatbelt)에서는 측정하지 않았고, Codex 시니어의 커밋이 거기서 되는지도 아직 본 적이 없습니다: Mac에서 `bun run sim --layout codex --seeds 1..5`로 확인합니다.

### 4. 아직 열린 것

위 표와 같습니다. 래퍼를 통한 훅이 `codex exec`에서 실제로 발동하는지는 모델 호출이 있어야 보이므로 M3에서 확인하고, 그 전까지는 권한 프로필만으로 경계를 지킵니다. macOS 집행, 턴 종료 시에만 오는 사용량, 프리셋의 예시 가격도 남아 있습니다.

### Live findings (2026-10-27, first dual run on macOS)

- `approval_policy = "never"` refuses MCP tool calls left at Codex's default approval mode ("requires approval, but approval policy is never"); the company server is configured with `default_tools_approval_mode = "approve"`. The kernel's tool server, not Codex, scopes what a session may call.
- OpenAI structured outputs reject schemas with maps; see the Structured result row.
- The macOS sandbox probe (R8b) passed: config loads strictly, the permission profile applies, denied paths are unreadable, writes outside the workspace fail.
- The ChatGPT login works for sessions (`auth: subscription`, auth.json copied into the session home).

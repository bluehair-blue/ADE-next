# ADE

ADE는 Pi 콘솔(지시를 내리는 터미널 창)과 관제 화면(브라우저 창)을 통해 프로젝트마다 여러 AI 모델에게 작업을 맡기고 진행 상황과 결과물을 확인하는 로컬 도구입니다. 관제 화면은 진행 상황을 보는 용도이고, 지시와 중지는 Pi 콘솔에서 합니다. 서버는 이 PC 내부(`http://127.0.0.1:<포트>`, 기본값 `47950`)에서만 열립니다.

전체 설치, 설정, 위젯 사용법은 저장소 루트의 [README](../README.md)를 먼저 참고하세요. 이 문서는 ADE 폴더의 사용법과 구조를 다룹니다.

## 켜기

- 일반적으로 위젯의 **작업 시작**을 누르면 서버가 켜지고 Pi 콘솔과 관제 창이 함께 열립니다. `Ctrl+Shift+M`을 누르면 관제 화면(마지막으로 보던 지시가 있으면 그 화면)이 열립니다.
- 위젯 없이 실행할 때는 이 폴더에서 `npm start`(또는 `start.cmd`)로 서버를 켠 뒤 `start-pi.cmd`로 Pi 콘솔을 엽니다. `start-pi.cmd`에는 `--project <ID>`, `--provider <연결 id>`, `--model <모델>`, `--thinking <추론 수준>` 옵션을 넘길 수 있습니다.
- 서버가 이미 실행 중이면 중복으로 띄우지 않으며, 다른 프로그램이 같은 포트를 점유하고 있으면 오류를 알리고 멈춥니다.
- 상태 확인은 `Invoke-RestMethod http://127.0.0.1:47950/api/health`(포트는 설정값 기준), Pi 연결 점검은 `node src/launch-pi.mjs --check`로 확인합니다.

## Pi 콘솔

Pi 콘솔을 열면 바로 지시를 입력할 수 있습니다. 프로젝트를 지정하지 않고 열면 마지막에 작업한 프로젝트에 연결되며, 첫 지시 내용을 바탕으로 대상 프로젝트를 정합니다.

- **첫 지시의 프로젝트 분류:** 첫 줄을 `가계부: 11월 내역 정리`처럼 프로젝트 이름(또는 별칭)과 쌍점, 공백으로 시작하고 일치하는 프로젝트가 하나뿐이면 모델을 호출하지 않고 바로 연결합니다. 그 외에는 모델이 지시 내용을 보고 프로젝트를 고르며, 대상이 모호하면 Pi 안에서 되묻습니다. 확정된 프로젝트 폴더에서 새 대화를 시작합니다.
- **`/new`:** 새 대화를 시작합니다. 다음 첫 지시에서 다시 프로젝트를 분류하며, 기존 대화 파일과 기록은 지우지 않습니다.
- **`/resume`:** 이전 대화를 이어서 엽니다.
- **`/model`, `/login`:** 사용할 모델을 고르거나 구독 계정에 로그인합니다([연결 만들기](../안내/연결/연결%20만들기.md)).
- **`/split right`, `/split down`, `/split tab`:** 새 Pi 콘솔을 오른쪽, 아래, 또는 새 탭에 엽니다. `/split`만 입력하면 분할 방향 선택기가 열립니다. 새 콘솔은 현재 모델과 추론 수준을 이어받아 시작하며 관제 화면에 별도 창으로 표시됩니다.
- **Esc:** 실행 중인 지시를 중단합니다. 그 지시에서 파생된 보조 작업도 함께 멈춥니다. 실패한 지시는 `/retry`로 이어서 진행할 수 있습니다.
- **`/pace`:** Gemini 요청 사이의 대기 시간(`/pace off`, `/pace 10`, 0~3600초)을 설정합니다. 기본값은 0초입니다.

### 세 모델 협의(`/triad`)

협의 모드가 켜져 있으면 Pi의 메인 모델(디렉터)이 지시마다 다른 두 모델의 독립 의견을 받아 비교·결정합니다. 기본값은 꺼짐이며, 현재 상태는 Pi 상태 줄에 표시됩니다.

| 명령 | 동작 |
|---|---|
| `/triad` | 협의 모드를 켜거나 끕니다 |
| `/triad on`, `/triad off` | 이후 지시를 협의로 처리합니다 / 디렉터 혼자 처리합니다 |
| `/triad once` | 다음 지시 한 번만 협의로 처리합니다 |
| `/triad models` | 의견을 낼 두 자리의 모델과 추론 수준을 목록에서 고릅니다(연결이 확인된 모델만 표시) |
| `/triad models 1 <연결>/<모델>:<추론 수준>` | 목록을 열지 않고 바로 지정합니다. `/triad models 2 auto`는 디렉터에게 맡기고, `/triad models reset`은 기본값으로 되돌립니다 |

설정한 값은 대화에 저장되므로 `/resume`으로 이어 열어도 유지됩니다.

### 여러 모델에게 나눠 맡기기

메인 모델은 독립적으로 진행할 작업이 있거나 다른 모델의 검토가 도움이 될 때 스스로 위임 도구(`delegate_tasks`)로 다른 연결의 워커를 띄웁니다. 간단한 작업은 혼자 처리합니다. 프롬프트 지침에 따라 판단하므로 항상 위임하지는 않으며, 실제로 위임이 이뤄졌는지는 관제 화면의 참여자 목록에서 확인할 수 있습니다.

## 관제 화면

관제 화면은 왼쪽 **목록**과 오른쪽 **보기** 두 열로 구성됩니다. 상단 머리말에서 특정 프로젝트나 "모든 프로젝트"를 선택할 수 있습니다.

- 왼쪽 목록은 지시를 오늘, 어제, 최근 7일, 이전으로 나눠 최신순으로 보여 줍니다. 각 항목에는 상태, 제목, 시각, 모델, 의견·보조 작업·결과물 수가 표시되며, 진행 중이면 현재 단계를, 실패했으면 사유를 보여 줍니다. 검색창에서는 제목, 참여자, 결과물 이름으로 찾을 수 있습니다.
- 지시를 선택하면 오른쪽 보기에 상세 내용이 열립니다. 참여자가 여럿이면 상단 칩으로 전환해 볼 수 있고, 의견이 둘 이상이면 나란히 비교할 수 있습니다.

| 탭 | 표시 내용 |
|---|---|
| 응답 | 선택한 참여자의 응답. 진행 중일 때는 실시간으로 스트리밍됩니다. 디렉터가 한 지시에서 여러 번 답했으면 차례로 모두 보이고, 열면 마지막 응답이 보입니다 |
| 지시 · 도구 | 지시 원문, 대상 파일, 추가 지시, 도구 실행 내역, 재시도 기록, 실제 요청 원문 |
| 결과물 | 해당 지시에서 모델이 작성하거나 미리보기로 연 파일 |
| 대화 | 해당 지시가 속한 Pi 대화 전체 |

- 응답과 문서에 걸린 파일 링크를 누르면 그 파일이 미리보기로 열립니다(넓은 화면에서는 옆 열, 좁으면 보기 자리. **닫기**로 읽던 자리에 돌아옵니다). 등록된 프로젝트 폴더 안의 글·이미지·문서 파일만 열립니다.
- 왼쪽 위의 **파일** 버튼으로 프로젝트 폴더의 원하는 파일을 미리보기로 열 수 있고, 상단 프로젝트 메뉴에서 프로젝트를 추가할 수 있습니다.
- 설정 창에서는 연결 상태 확인 및 새로고침, 전체 이력과 진단 묶음 내려받기, 진단 화면(`/debug.html`: 서버 로그, 실행 이벤트, 환경 진단)을 제공합니다.
- 브라우저 주소의 `project`, `session`, `tab` 매개변수가 현재 위치를 유지하므로, 주소를 다시 열어도 같은 화면이 열립니다.

## 모델 연결

연결은 저장소 루트의 `settings/settings.json` 안 `connections`에 정의합니다. 인증 정보는 구독 로그인(`/login` 또는 `npm run login`), `settings/.env`의 API 키와 클라우드 자격 증명, `settings/models.json`의 로컬·호환 엔드포인트 가운데 하나로 구성합니다. 자세한 구성 예시는 [연결 만들기](../안내/연결/연결%20만들기.md)를 참고하세요. ADE는 다른 도구(Codex CLI, Claude Code, AGY CLI)의 내부 로그인 파일을 직접 읽지 않고, 필요할 때 공식 CLI를 통해 실행합니다.

- **점검:** 이 폴더에서 `npm run doctor`를 실행하면 준비물, 설정, 포트, 연결별 상태와 해결 방법을 한 줄씩 보여 줍니다(모델 호출 없음). `--live`를 붙이면 연결마다 짧은 테스트 요청을 실제로 보내며(사용량 발생), `--report`는 문제 제보용 요약(사용자 이름과 비밀 값 자동 마스킹)을 출력합니다.
- **구독 로그인 파일:** Pi 로그인으로 발급된 자격은 런타임 폴더의 `pi-auth.json`에 평문으로 저장됩니다. 런타임 폴더는 공유하거나 원격에 올리지 마세요.
- **선택 기능:** AGY 구독 우선(`routing.agyFirst`), Claude Code CLI 구독 우선(`routing.claudeCliFirst`), Claude 워커의 Chrome 연결(`routing.claudeChrome`), 주간 잔여 20% 자동 인계(`routing.quotaReserveRatio`), Copilot 우선(`routing.copilotFirst`), Cloudflare Worker 경유, Vertex 경로 전환, 같은 모델의 다른 연결 전환은 [선택 기능](../안내/연결/선택%20기능.md)에 정리되어 있습니다.
- **모델 추가:** `settings/models.json`에 Pi의 `models.json` 형식으로 추가합니다. 변경 후 서버와 Pi 콘솔을 다시 시작해야 목록에 반영됩니다.

### 모델에 전달되는 컨텍스트

ADE가 조합하는 시스템 입력은 설정의 `policyFile` 지침 구간(비우면 생략), `projects.workspaceRoot`와 `projects.notes`, 프로젝트 폴더 목록, 현재 워커와 동료 목록, 도구 사용 안내, 이미지 한도 안내로 한정됩니다. 프로젝트 내부의 `AGENTS.md`나 `CLAUDE.md`를 임의로 읽어 들이지 않습니다. 예외로 공용 스킬은 Pi 메인에 한해 설정의 `skillsDir` 안 스킬 이름·설명·경로만 싣고, 본문은 필요할 때 읽습니다.

폴더 목록과 동료 목록은 세션 시작 시점의 값으로 고정합니다. 시스템 입력이 한 글자라도 바뀌면 공급자의 프롬프트 캐시가 대화 처음부터 무효화되기 때문입니다. 이후 발생한 변경은 다음 지시 끝에 짧은 알림으로 전달합니다.

- **AGY 구독 우선(`routing.agyFirst`):** Pi 메인은 수정 없는 `agy acp --disable-telemetry`를 실행해 AGY 자체 지침(`~/.gemini/GEMINI.md` 포함)에 ADE의 프로젝트·조율 안내를 공식 ACP 확장(`systemPrompt.append`)으로 덧붙입니다. ADE의 팀·협의·프리뷰 도구는 로컬 MCP 브리지로 연결되고, 셸 명령은 `command-guard.mjs`가 금지 명령을 자동 거절합니다.
- **Claude Code 실행(`transport: "claude-cli"` 또는 `routing.claudeCliFirst`):** 공식 Claude Code CLI가 자체 환경·계정 안내를 덧붙이며, 실제 전송된 스냅샷은 관제 화면의 "실제 요청 원문"에 기록됩니다.

### 이미지

읽거나 캡처한 이미지는 축소된 사본(긴 변 1568px, 장당 240KB 이내 JPEG)으로 대화에 포함되며, 요청에는 최근 10장만 유지합니다. 원본 파일은 수정하지 않습니다. 원본 메타데이터는 `image_info`가, 원본 해상도의 부분 확대는 `image_region`이 처리합니다.

### 자동 재시도와 압축

Pi 메인과 워커는 429, 일시적인 서버 오류, 네트워크 오류를 만나면 최대 3회까지 재시도합니다(Gemini는 30~35초, 60~70초, 120~140초 뒤, 다른 공급자는 2·4·8초 뒤). 서버가 `Retry-After` 헤더를 보내면 그 시각 이후에 재시도합니다. 인증 오류, 결제 한도, 할당량 소진은 재시도하지 않습니다. 이미 완료된 도구는 다시 실행하지 않으며, 앱을 다시 열어도 중단된 작업을 임의로 재개하지 않습니다.

Gemini는 대화가 256,000토큰을 넘으면 앞부분을 요약해 압축합니다. 기준 토큰 수는 `settings/.env`의 `ADE_GEMINI_COMPACT_AT`으로 조정할 수 있습니다.

## 기록

모든 실행 기록은 설정의 `runtimeDir`(기본값은 저장소 안의 `runtime`)에 저장됩니다.

| 위치 | 내용 |
|---|---|
| `ade.sqlite` | 지시, 워커, 결과물, 실행 이벤트 |
| `workers/<워커>/requests/` | 공급자에 보낸 요청 원문. 큰 조각은 `parts/`에 한 번만 저장해 참조합니다 |
| `pi/<워커>/` | Pi 콘솔 대화 기록과 서버 전송 전 이벤트 저널(`telemetry-*.jsonl`). 전송이 끝난 저널은 종료 시 정리합니다 |
| `debug/<날짜>/` | 상세 디버그 로그. 자동으로 덮어쓰거나 삭제하지 않으며 관제 진단 화면에서 조회합니다 |
| `intake-drafts/` | 첫 지시 원문과 첨부. 프로젝트 분류나 연결 준비에 실패해도 보존됩니다 |
| `agy-quota.json`, `claude-quota.json`, `copilot-quota.json` | 구독 우선 라우팅의 주간 잔여량·한도 소진·재확인 시각 캐시 |
| `backups/` | 서버 재시작 시 저장되는 상태 백업 |

정리 스크립트(인수 없이 실행하면 파일을 바꾸지 않고 크기만 확인합니다):

```powershell
node scripts/Compact-RequestRecords.mjs
```

```powershell
node scripts/clean-sent-journals.mjs
```

`Compact-RequestRecords.mjs --apply`는 예전 형식의 요청 기록을 조각 참조 형식으로 변환해 용량을 줄이며, 변환 결과를 다시 읽어 원본과 일치할 때만 교체합니다. `clean-sent-journals.mjs --recycle`은 사용하지 않는 워커 폴더에 남은 완료 저널을 휴지통으로 보냅니다. 열려 있는 Pi 콘솔 폴더는 서버에 확인해 건너뛰며, 서버가 꺼져 있을 때는 모든 Pi 콘솔을 닫았다는 뜻의 `--no-live-consoles` 옵션이 필요합니다.

## 다시 켜기와 문제 해결

1. 열린 Pi 콘솔을 모두 닫습니다. 연결된 Pi나 진행 중인 작업이 있으면 서버가 안전을 위해 재시작을 거절합니다.
2. `restart-ade.cmd`를 실행해 상태를 백업하고 서버를 정상 종료한 뒤 다시 시작합니다.
3. `/api/health` 응답을 확인한 뒤 위젯의 **작업 시작**으로 Pi를 다시 엽니다. 이전 대화는 `/resume`으로 이어갈 수 있습니다.

- 연결 문제가 생기면 `npm run doctor`를 먼저 확인하고, 제보할 때는 `npm run doctor -- --report` 출력을 첨부하세요.
- 첫 지시 전달에 실패하면 Pi 오류 메시지에 접수 ID가 표시됩니다. `Invoke-RestMethod http://127.0.0.1:47950/api/intake/<접수 ID>`로 상태를 확인하세요. `delivered` 상태라면 이미 전달된 것이므로 다시 보내지 마세요.
- 화면 조작 도우미가 없으면 `npm run desktop:build`(.NET 10 SDK 필요), 브라우저 실행 파일이 없으면 `npm exec -- playwright install chromium`을 실행합니다.

## Pi 버전 올리기

Pi는 이 폴더의 `package.json`에 정확한 버전으로 고정한 세 패키지(`@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`)를 사용합니다. 버전을 올릴 때는 Pi 콘솔을 닫고 서버를 멈춘 뒤 설치와 검사를 진행합니다.

```powershell
Invoke-RestMethod 'http://127.0.0.1:47950/api/service/stop' -Method Post -ContentType 'application/json' -Body '{}'
npm.cmd install @earendil-works/pi-ai@<버전> @earendil-works/pi-coding-agent@<버전> @earendil-works/pi-tui@<버전> --save-exact
npm test
```

검사가 실패하면 `git restore package.json package-lock.json` 후 `npm ci`로 되돌립니다. 올리기 전에 `node_modules/@earendil-works/pi-coding-agent/CHANGELOG.md`에서 기본값 변경 사항을 확인하세요.

## 검사

```powershell
npm test
```

공급자 응답은 모의 객체로 대체하므로 실제 모델 API를 호출하지 않습니다. 전체 실행에는 몇 분 정도 걸립니다.

## 참고

- [Pi SDK](https://pi.dev/docs/latest/sdk), [Pi RPC](https://pi.dev/docs/latest/rpc), [Pi extensions](https://pi.dev/docs/latest/extensions)
- [OpenHands architecture](https://github.com/OpenHands/OpenHands/blob/main/docs/architecture.md): 프로젝트·세션·도구 실행 분리
- [Playwright MCP](https://github.com/microsoft/playwright-mcp): 브라우저 조작 방식
- 브라우저·화면 조작·MCP·미리보기 모듈은 `src/platform`과 `native/desktop`에 있으며, 서드파티 라이브러리 라이선스 고지는 `public/vendor/*.LICENSE`에 있습니다.

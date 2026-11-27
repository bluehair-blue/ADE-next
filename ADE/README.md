# ADE

ADE는 Pi 콘솔(지시를 내리는 터미널 창)과 관제 화면(브라우저 창)으로 프로젝트마다 GPT·Gemini·Claude 같은 모델에게 일을 시키고 그 진행과 결과물을 보는 로컬 도구입니다. 관제 화면은 보기만 하고, 지시와 중지는 Pi 콘솔에서 합니다. 서버는 이 PC 안(`http://127.0.0.1:<포트>`, 기본 47950)에서만 열립니다.

설치, 설정, 위젯은 저장소 루트의 [README](../README.md)를 먼저 봅니다. 이 문서는 ADE 폴더 안의 쓰임을 적습니다.

## 켜기

- 보통은 위젯의 **작업 시작**이 서버를 켜고 Pi 콘솔과 관제 창을 함께 엽니다. Ctrl+Shift+M은 관제 화면(마지막으로 본 지시가 있으면 그 지시)을 엽니다.
- 위젯 없이: 이 폴더에서 `npm start`(또는 탐색기에서 `start.cmd`)로 서버를 켜고, `start-pi.cmd`로 Pi 콘솔을 엽니다. `start-pi.cmd`에는 `--project <ID>`, `--provider <연결 id>`, `--model <모델>`, `--thinking <추론 수준>`을 줄 수 있습니다.
- 이미 켜져 있으면 다시 켜지 않습니다. 포트를 다른 프로그램이 쓰고 있으면 멈추고 알립니다.
- 상태 확인: `Invoke-RestMethod http://127.0.0.1:47950/api/health`(포트는 설정 값), Pi 연결 지원 확인은 `node src/launch-pi.mjs --check`.

## Pi 콘솔

Pi 콘솔은 열리면 바로 지시를 받습니다. 프로젝트를 정하지 않고 열면 마지막에 쓴 프로젝트에 붙고, 첫 지시로 프로젝트를 정합니다.

- **첫 지시의 프로젝트:** 첫 줄을 `가계부: 11월 내역 정리`처럼 프로젝트 이름이나 별칭과 쌍점, 빈칸으로 시작하고 그것이 프로젝트 하나에만 맞으면 모델을 부르지 않고 바로 정합니다. 그 밖에는 모델이 지시의 뜻으로 프로젝트를 고르고, 대상이 불분명하면 Pi 안에서 되묻습니다. 정한 프로젝트의 폴더에서 새 대화를 시작합니다.
- **`/new`:** 새 대화를 시작합니다. 다음 첫 지시로 다시 프로젝트를 정합니다. 이전 대화 파일과 기록은 지우지 않습니다.
- **`/resume`:** 지난 대화를 이어 엽니다.
- **`/model`, `/login`:** 모델을 고르고, 구독에 로그인합니다([연결 안내](../안내/연결/연결%20만들기.md)).
- **`/split right`, `/split down`, `/split tab`:** 새 Pi 콘솔을 옆, 아래, 새 탭에 엽니다. `/split`만 입력하면 자리를 고르는 선택기가 열립니다. 새 콘솔은 지금 모델과 추론 수준으로 시작하고, 관제 화면에는 따로 나타납니다.
- **Esc:** 도는 지시를 멈춥니다. 그 지시에서 나온 보조 작업도 함께 멈춥니다. 실패한 지시는 `/retry`로 이어 갑니다.
- **`/pace`:** Gemini 요청 사이에 기다릴 초(`/pace off`, `/pace 10`, 0~3600)를 정합니다. 기본은 0초입니다.

### 세 모델 협의(`/triad`)

켜져 있으면 Pi에서 고른 모델(디렉터)이 지시마다 다른 두 모델의 의견을 받아 결정합니다. 처음에는 꺼져 있고, 지금 상태는 Pi 상태 줄에 보입니다.

| 명령 | 하는 일 |
|---|---|
| `/triad` | 켜짐과 꺼짐을 바꿉니다 |
| `/triad on`, `/triad off` | 이후 지시를 협의로 처리합니다 / 디렉터 혼자 처리합니다 |
| `/triad once` | 다음 지시 한 번만 협의로 처리합니다 |
| `/triad models` | 의견을 낼 두 자리의 모델과 추론 수준을 목록에서 고릅니다. 연결이 확인된 모델만 나옵니다 |
| `/triad models 1 <연결>/<모델>:<추론 수준>` | 목록 없이 바로 정합니다. `/triad models 2 auto`는 그 자리를 디렉터에게 맡기고, `/triad models reset`은 되돌립니다 |

바꾼 값은 대화에 저장되어 `/resume`으로 이어 열어도 남습니다.

### 여러 모델에게 나눠 맡기기

메인 모델은 독립적으로 진행할 일이 있거나 다른 모델의 검토가 도움이 될 때 스스로 위임 도구(`delegate_tasks`)로 다른 연결의 워커를 띄웁니다. 간단한 일은 혼자 합니다. 이것은 프롬프트의 판단 지침이라 항상 나누지는 않습니다. 실제로 나눴는지는 관제 화면의 참여자로 봅니다.

## 관제 화면

왼쪽 **목록**과 오른쪽 **보기** 두 열입니다. 머리말에서 프로젝트를 고르거나 "모든 프로젝트"를 고릅니다.

- 목록은 지시를 오늘, 어제, 최근 7일, 이전으로 나눠 새것부터 보입니다. 줄마다 상태, 제목, 시각, 모델과 의견·보조 작업·결과물 수가 있고, 진행 중이면 지금 하는 일을, 실패했으면 사유를 보입니다. 찾기 칸은 제목, 참여자, 결과물 이름에서 찾습니다.
- 지시를 누르면 보기에 열립니다. 참여자가 여럿이면 칩으로 바꿔 보고, 의견이 둘 이상이면 나란히 비교합니다.

| 탭 | 보이는 것 |
|---|---|
| 응답 | 고른 참여자의 응답. 진행 중이면 쓰이는 대로 흐릅니다 |
| 지시 · 도구 | 지시 원문, 대상 파일, 추가 지시, 도구 실행, 재시도 기록, 실제 요청 원문 |
| 결과물 | 그 지시에서 모델이 쓰거나 보인 파일과 미리보기 |
| 대화 | 그 지시가 속한 Pi 대화 |

- 왼쪽 위 **파일**은 프로젝트 폴더의 아무 파일이나 미리보기로 엽니다. 머리말의 프로젝트 메뉴에서 프로젝트를 더합니다.
- 설정 창에는 연결 상태와 새로고침, 전체 이력과 진단 묶음 내려받기, 진단 화면(`/debug.html`: 서버 로그, 실행 이벤트, 환경 진단)이 있습니다.
- 주소의 `project`, `session`, `tab`이 지금 자리를 가리키므로 주소를 다시 열면 같은 자리가 열립니다.

## 모델 연결

연결은 저장소 루트의 `settings/settings.json`의 `connections`에 적고, 자격은 구독 로그인(`/login` 또는 이 폴더에서 `npm run login`), `settings/.env`의 API 키와 클라우드 자격, `settings/models.json`의 로컬·호환 엔드포인트 가운데 하나로 넣습니다. 가진 것에 따라 고르는 법과 예는 [연결 만들기](../안내/연결/연결%20만들기.md)에 있습니다. ADE는 다른 도구(Codex CLI, Claude Code)의 로그인 파일을 읽지 않습니다.

- **점검:** 이 폴더에서 `npm run doctor`. 준비물, 설정, 포트, 연결마다의 상태를 한 줄씩 보이고 빠진 것은 고치는 법을 적습니다. 모델은 부르지 않습니다. `--live`는 연결마다 짧은 요청을 실제로 보내고(사용량이 듭니다), `--report`는 문제를 알릴 때 붙여 넣을 요약을 냅니다(경로의 사용자 이름과 비밀 값은 가립니다).
- **구독 로그인 파일:** 받은 자격은 런타임 폴더의 `pi-auth.json`에 평문으로 있습니다. 런타임 폴더를 나누거나 올리지 마세요.
- **선택 기능:** Copilot으로 먼저 보내기, Cloudflare Worker 경유, Vertex 경로 전환, 같은 모델을 가진 다른 연결로 넘기기는 [선택 기능](../안내/연결/선택%20기능.md)에 있습니다.
- **새 모델:** `settings/models.json`에 Pi의 models.json 형식으로 더합니다. 서버와 Pi 콘솔을 다시 켜야 목록에 나옵니다.

### 모델에게 들어가는 것

ADE가 만드는 시스템 입력은 설정의 `policyFile`에서 읽은 지침 구간(비우면 없음), `projects.workspaceRoot`와 `projects.notes`(비우면 없음), 프로젝트 폴더 목록, 지금 워커와 동료, 도구 쓰는 법, 이미지 한도 안내뿐입니다. 프로젝트의 AGENTS.md나 CLAUDE.md 같은 파일을 저절로 싣지 않습니다. 예외는 공용 스킬로, Pi 메인은 설정의 `skillsDir`에 있는 스킬마다 이름·설명·경로만 싣고 본문은 필요할 때 읽습니다.

폴더 목록과 동료 목록은 대화를 시작할 때의 값으로 고정합니다. 시스템 입력이 한 글자라도 바뀌면 공급자의 프롬프트 캐시가 처음부터 빗나가기 때문입니다. 그 뒤의 변화는 다음 지시 끝에 짧은 알림으로 전합니다.

Claude Code를 실행하는 연결(`transport: "claude-cli"`)은 Claude Code가 자기 안내를 따로 붙이므로 위 목록만으로 이루어지지 않습니다. 실제로 보낸 내용은 관제의 "실제 요청 원문"에 남습니다.

### 이미지

읽거나 캡처한 이미지는 줄인 사본(긴 변 1568px, 장당 240KB 안의 JPEG)으로 대화에 실리고, 요청에는 최근 10장만 남습니다. 원본은 읽기만 합니다. 원본의 메타데이터는 `image_info`가, 원본 해상도의 일부는 `image_region`이 읽습니다.

### 자동 재시도

Pi 메인과 워커는 429, 일시적인 서버 오류, 네트워크 오류를 만나면 최대 3번 더 보냅니다(Gemini는 30~35초, 60~70초, 120~140초 뒤, 다른 공급자는 2·4·8초 뒤). 서버가 Retry-After를 보내면 그 시각보다 먼저 보내지 않습니다. 인증 오류, 결제 한도, 할당량 소진은 다시 보내지 않습니다. 이미 끝난 도구는 다시 실행하지 않고, 앱을 다시 연다고 이전 작업을 저절로 다시 돌리지 않습니다.

Gemini는 대화가 256,000토큰을 넘으면 앞부분을 요약해 압축합니다. 기준은 `settings/.env`의 `ADE_GEMINI_COMPACT_AT=토큰 수`로 바꿉니다.

## 기록

모든 기록은 설정의 `runtimeDir`(기본은 저장소 안의 `runtime`)에 쌓입니다.

| 자리 | 내용 |
|---|---|
| `ade.sqlite` | 지시, 워커, 결과물, 이벤트 |
| `workers/<워커>/requests/` | 공급자에 보낸 요청 원문. 큰 조각은 `parts/`에 한 번만 두고 참조합니다 |
| `pi/<워커>/` | Pi 콘솔의 대화와, 서버에 보낼 이벤트를 먼저 적는 저널(`telemetry-*.jsonl`). 다 보낸 저널은 닫을 때 지웁니다 |
| `debug/<날짜>/` | 상세 디버그 로그. 덮거나 저절로 지우지 않습니다. 관제의 진단 화면에서 봅니다 |
| `intake-drafts/` | 첫 지시의 원문과 첨부. 프로젝트 분류나 연결 준비에 실패해도 남습니다 |
| `backups/` | 다시 켤 때의 상태 백업 |

정리 스크립트(인수 없이 돌리면 바꾸지 않고 크기만 알려 줍니다):

```powershell
node scripts/Compact-RequestRecords.mjs
```

```powershell
node scripts/clean-sent-journals.mjs
```

`Compact-RequestRecords.mjs --apply`는 옛 형식의 요청 기록을 조각 형식으로 바꿔 줄입니다. 바꾼 것을 되읽어 원본과 같을 때만 갈아 끼웁니다. `clean-sent-journals.mjs --recycle`은 다시 열지 않을 워커 폴더에 남은, 다 보낸 저널을 휴지통으로 보냅니다. 켜져 있는 Pi 콘솔의 폴더는 서버에게 물어 건너뛰고, 서버가 꺼져 있으면 Pi 콘솔을 모두 닫았다는 `--no-live-consoles`가 있어야 보냅니다.

## 다시 켜기와 문제가 생기면

1. Pi 콘솔을 모두 닫습니다. 연결된 Pi나 진행 중인 작업이 있으면 서버가 다시 켜기를 거절합니다.
2. `restart-ade.cmd`를 실행합니다. 상태를 백업하고 서버를 정상 종료한 뒤 다시 켭니다.
3. `/api/health`가 답하는지 보고, 위젯의 **작업 시작**으로 Pi를 다시 엽니다. 지난 대화는 `/resume`으로 이어 엽니다.

- 연결이 안 되면 `npm run doctor`를 먼저 봅니다. 알릴 때는 `npm run doctor -- --report`의 출력을 붙입니다.
- 첫 지시가 실패하면 Pi 오류에 접수 ID가 나옵니다. `Invoke-RestMethod http://127.0.0.1:47950/api/intake/<접수 ID>`로 상태를 봅니다. `delivered`면 이미 전달된 것이라 다시 보내지 않습니다. 결과가 불명확한 지시는 디버그 로그를 먼저 보고, 저절로 다시 보내지 않습니다.
- 컴퓨터 조작 도우미가 없으면 `npm run desktop:build`(.NET 10 SDK), 브라우저 실행 파일이 없으면 `npm exec -- playwright install chromium`.

## Pi 올리기

Pi는 이 폴더의 `package.json`에 정확한 버전으로 고정한 세 패키지(`@earendil-works/pi-ai`, `pi-coding-agent`, `pi-tui`)입니다. 올릴 때는 Pi 콘솔을 닫고 서버를 멈춘 뒤 설치하고 검사합니다.

```powershell
Invoke-RestMethod 'http://127.0.0.1:47950/api/service/stop' -Method Post -ContentType 'application/json' -Body '{}'
npm.cmd install @earendil-works/pi-ai@<버전> @earendil-works/pi-coding-agent@<버전> @earendil-works/pi-tui@<버전> --save-exact
npm test
```

검사가 실패하면 `git restore package.json package-lock.json` 뒤 `npm ci`로 되돌립니다. 올리기 전에 `node_modules/@earendil-works/pi-coding-agent/CHANGELOG.md`에서 기본값이 바뀐 것을 확인합니다.

## 검사

```powershell
npm test
```

공급자 응답은 가짜로 넣으므로 모델을 부르지 않습니다. 몇 분 걸립니다.

## 참고

- [Pi SDK](https://pi.dev/docs/latest/sdk), [Pi RPC](https://pi.dev/docs/latest/rpc), [Pi extensions](https://pi.dev/docs/latest/extensions)
- [OpenHands architecture](https://github.com/OpenHands/OpenHands/blob/main/docs/architecture.md): 프로젝트·세션·도구 실행 분리
- [Playwright MCP](https://github.com/microsoft/playwright-mcp): 브라우저 조작 방식
- 브라우저·컴퓨터 조작·MCP·미리보기 모듈은 `src/platform`과 `native/desktop`에 있습니다. 가져다 쓴 라이브러리의 고지는 `public/vendor/*.LICENSE`입니다.

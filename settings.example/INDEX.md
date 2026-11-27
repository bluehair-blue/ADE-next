# 설정 예시

사람이 고치는 값의 예시다. 저장소 루트에 `settings/`로 복사해 고친다. `settings/`는 Git에서 제외되므로 `git pull`과 부딪히지 않는다. 폴더나 파일이 없으면 기본값으로 켜진다.

```powershell
Copy-Item settings.example settings -Recurse
Rename-Item settings\.env.example .env
```

## 파일

| 파일 | 내용 |
|---|---|
| [settings.json](settings.json) | 경로와 포트. 아래 표. 예시의 값이 기본값이다 |
| [.env.example](.env.example) | API 키와 클라우드 자격. `settings/.env`로 이름을 바꿔 쓴다 |
| [priorities.example.json](priorities.example.json) | 손으로 쓴 할 일 파일의 예. 경로가 없어 어느 PC에서나 `widget.todo.source`에 그대로 적어 볼 수 있다. 설치가 `settings/`로 복사하지 않는다 |
| [mcp-config.toml](mcp-config.toml) | ADE가 쓰는 MCP 서버 목록. `settings/`에 두면 런타임 폴더의 것 대신 읽는다. 없으면 MCP 서버 0개 |
| `models.json`(예시 없음) | 로컬·호환 엔드포인트와 Pi가 모르는 모델. Pi의 `models.json` 형식이고 예는 [로컬 모델](../안내/연결/로컬%20모델.md)에 있다. 예시 파일을 두지 않는 것은 폴더째 복사하면 없는 서버가 연결로 켜지기 때문이다 |
| `egress-hub.json`, `vertex-routes.json`, `vertex-endpoint.json`(예시 없음) | 선택 기능의 설정. `settings/`에 있으면 런타임 폴더의 것 대신 읽는다. [선택 기능](../안내/연결/선택%20기능.md) |

## settings.json의 키

| 키 | 뜻 | 기본값 |
|---|---|---|
| `runtimeDir` | 실행 기록과 세션이 쌓이는 폴더 | `runtime`(저장소 안) |
| `port` | ADE 서버 포트 | `47950` |
| `policyFile` | 워커 프롬프트 맨 앞에 넣는 개인 지침 파일. `<!-- BEGIN HUMAN FOLDER ORGANIZATION -->`와 `<!-- END HUMAN FOLDER ORGANIZATION -->` 사이만 넣는다. 정한 파일을 읽지 못하거나 표식이 깨졌으면 지시를 보내지 않고 멈춘다 | 비움(지침 없음) |
| `skillsDir` | Pi 메인이 싣는 공용 스킬 폴더. 그 아래 폴더마다 `SKILL.md` 하나 | 비움(스킬 없음) |
| `projects.roots` | 바로 아래 폴더들을 프로젝트로 보는 폴더 목록. 항목은 경로 글자나 `{ "path": …, "category": …, "nested": […] }`. `category`는 그 폴더에서 찾은 프로젝트의 분류(기본은 폴더 이름), `nested`에 적은 하위 폴더는 한 단계 더 들어가 그 아래 폴더를 프로젝트로 보고 분류는 그 하위 폴더 이름이다. `_`나 `.`으로 시작하는 폴더는 건너뛴다 | 비움(프로젝트 0개) |
| `projects.paths` | 낱개로 더하는 프로젝트 폴더 | 비움 |
| `projects.workspaceRoot` | 상대 경로를 푸는 기준이자 그 안을 통째로 허용하는 폴더. 정하면 프롬프트에 `Workspace root:`로 들어간다 | 비움 |
| `projects.newProjectDir` | 관제 화면과 첫 지시가 새 프로젝트를 만드는 폴더 | 첫 번째 `roots` |
| `projects.notes` | 시스템 프롬프트에 넣는 작업 공간 설명 한 단락 | 비움 |
| `projects.indexSkip` | 프롬프트의 프로젝트 폴더 목록에서 뺄 폴더 이름. `node_modules`, `.git`, `.env` 등은 늘 뺀다 | 비움 |
| `widget.font` | 위젯의 글꼴 이름. 이 PC에 없는 글꼴이면 맑은 고딕을 쓴다 | 비움(Noto Sans KR, 없으면 맑은 고딕) |
| `widget.monitor` | 위젯을 둘 모니터. `"primary"`(주 모니터), 번호(`2`는 장치 이름 `\\.\DISPLAY2`), 장치 이름. 적은 모니터가 없으면 주 모니터에 둔다. 이 PC의 장치 이름은 `app\CodexNext.exe --print-settings`의 `screens`에 나온다. 고친 뒤 위젯을 다시 켠다 | `primary` |
| `widget.todo.source` | '오늘의 할 일' 파일. 비우면 할 일 영역을 그리지 않는다. 형식은 [할 일 형식](../안내/할%20일%20형식.md) | 비움 |
| `widget.usage` | 사용량 줄 목록. 항목마다 `id`(파일 `data/usage-<id>.json`), `label`(보이는 이름), 선택 `link`(이름을 누르면 여는 주소). 비우면 사용량 영역을 그리지 않는다 | 비움 |

워커와 Pi는 `workspaceRoot`, `roots`, `paths`에 적은 폴더의 안만 다룬다. 그 밖을 가리키는 경로와 연결 폴더는 거절한다.

예: 문서 폴더의 `Projects` 아래 폴더들과 `D:\tools` 아래 폴더들을 프로젝트로 쓴다.

```json
"projects": {
  "roots": [
    { "path": "~/Documents/Projects", "category": "projects" },
    { "path": "D:/tools", "category": "tools" }
  ]
}
```

- 상대 경로는 저장소 루트에서 푼다. `~`와 `%USERPROFILE%` 같은 환경변수를 쓸 수 있다.
- 환경변수 `ADE_RUNTIME_DIR`, `ADE_PORT`, `ADE_LIBRARY_ROOT`, `ADE_MCP_CONFIG`가 있으면 이 파일보다 먼저 쓴다.
- `settings/`의 위치는 `CODEXNEXT_SETTINGS_DIR`로 바꿀 수 있다.
- 모르는 키는 무시한다. 키는 지인 배포 계획의 단계를 따라 늘어난다.

## 연결

| 키 | 뜻 | 기본값 |
|---|---|---|
| `connections` | 연결 목록. 항목마다 `id`(영문·숫자·`-`·`_`, 위임과 기록에 쓰는 이름), `label`(보이는 이름), `provider`(Pi의 공급자 ID나 `models.json`에 적은 공급자), `model`(기본 모델), `transport`(`pi` 또는 이 PC의 Claude Code를 실행하는 `claude-cli`) | 비움 |
| `defaults.main` | Pi 메인을 처음 열 때의 연결. 연결 `id`나 `{ "connection", "model", "thinkingLevel" }` | 첫 번째 켜진 연결 |
| `defaults.worker` | 위임에서 연결을 고르지 않았을 때의 연결·모델·추론 수준 | 첫 번째 켜진 연결, medium |
| `defaults.consult` | 협의 자리의 우선순위. 디렉터가 아닌 앞의 둘을 쓴다 | 연결 목록의 순서 |
| `routing.copilotFirst` | GitHub Copilot에 로그인돼 있으면 다른 연결의 요청도 Copilot으로 먼저 보내고, 못 받으면 원래 연결로 보낸다 | `false` |
| `claudeExe` | `claude-cli` 연결이 실행하는 Claude Code. 비우면 설치기의 자리(`~/.local/bin`)와 PATH에서 찾는다 | 비움 |

연결 목록의 순서가 화면, Pi의 `/model` 묶음, 위임 도구의 선택지 순서다. 연결마다 넣을 자격과 예는 [연결 안내](../안내/연결/연결%20만들기.md)에 있다.

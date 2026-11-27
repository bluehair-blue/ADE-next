# ADE Next

Windows 바탕화면 오른쪽에 붙는 작은 위젯과, 프로젝트마다 여러 AI 모델에게 일을 시키고 그 진행을 보는 ADE를 묶은 것입니다. 위젯의 **작업 시작**을 누르면 지시를 내리는 Pi 콘솔과 진행을 보는 관제 창이 함께 열립니다. 모델은 각자 자기 계정(구독 로그인, API 키, 클라우드, 로컬 모델)으로 연결합니다. 폴더와 실행 파일의 이름(`CodexNext.exe`)은 예전 이름 그대로입니다.

## 준비물

`Install.ps1`이 먼저 확인하고, 빠진 것은 설치 명령을 보여 주고 멈춥니다(직접 깔지 않습니다).

| 준비물 | 설치 |
|---|---|
| Windows 10 이상(만든 쪽은 Windows 11에서 확인) | |
| Node.js 22.19 이상 | `winget install OpenJS.NodeJS.LTS` |
| Git | `winget install Git.Git` |
| Windows Terminal | `winget install Microsoft.WindowsTerminal` |
| .NET 10 SDK | 첫 설치에서 화면 조작 도우미(`AdeDesktop.exe`)를 빌드합니다. Desktop Runtime 10을 함께 깝니다. `winget install Microsoft.DotNet.SDK.10` |
| GitHub CLI와 로그인 | 비공개 저장소를 받고 위젯을 Release에서 받습니다. `winget install GitHub.cli` 뒤 `gh auth login` |
| WebView2 런타임 | 대개 깔려 있습니다. 없으면 `winget install Microsoft.EdgeWebView2Runtime` |
| PowerShell 7.5 이상 | Claude 사용량 줄을 켤 때만. `winget install Microsoft.PowerShell` |

## 설치

1. 저장소를 받고 그 폴더로 갑니다. 비공개 저장소라 초대를 받은 GitHub 계정으로 `gh auth login`을 먼저 해 둡니다. 받을 자리는 바꾸지 않을 곳으로 고릅니다(옮기면 자동 시작 예약 작업을 다시 등록해야 합니다).

   ```powershell
   gh repo clone <소유자>/ADE-next
   ```

   ```powershell
   cd ADE-next
   ```

2. 설치를 돌립니다. 다시 돌려도 이미 된 일은 건너뛰고 설정과 데이터를 덮지 않습니다.

   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File Install.ps1
   ```

   하는 일: 준비물 확인 → `settings/`가 없으면 `settings.example/`의 `settings.json`, `mcp-config.toml`, `.env.example`(→ `.env`)을 복사 → `ADE`에서 `npm ci`와 화면 조작 도우미 빌드, Playwright 브라우저는 물어보고 받음 → 위젯 실행 파일(`app/CodexNext.exe`)이 없으면 Release의 `CodexNext-widget.zip`을 받음 → 로그인 자동 시작(Windows 예약 작업 `Codex Next Widget`)을 등록하고 위젯을 켬.

   - `-Build`: 위젯을 받지 않고 .NET 10 SDK로 직접 빌드합니다.
   - `-NoStartup`, `-NoStart`: 자동 시작 등록, 위젯 켜기를 건너뜁니다.
   - `-InstallBrowser`, `-SkipBrowser`: 브라우저를 묻지 않고 받거나 건너뜁니다.

3. ADE가 프로젝트로 볼 폴더를 정합니다. `settings/settings.json`의 `projects.roots`에 폴더를 적으면 그 바로 아래 폴더들이 프로젝트가 됩니다(아래 '설정').
4. 모델 연결을 하나 만듭니다: [연결 만들기](안내/연결/연결%20만들기.md). 만든 뒤 `ADE` 폴더에서 `npm run doctor`로 연결이 켜졌는지 봅니다.
5. 위젯의 **작업 시작**을 누르고 Pi 콘솔에 지시를 적습니다. Pi 콘솔과 관제 화면의 쓰임은 [ADE README](ADE/README.md)에 있습니다. Copilot으로 먼저 보내기, Worker 경유 같은 선택 기능은 [선택 기능](안내/연결/선택%20기능.md)에 있습니다.

처음 설치하셨다면 [첫 설치 확인표](안내/첫%20설치%20확인표.md)를 채워 돌려주세요.

## 설정

사람이 고치는 값은 모두 저장소 안의 `settings/`에 있고, Git이 추적하지 않아 `git pull`과 부딪히지 않습니다.

| 파일 | 내용 |
|---|---|
| `settings/settings.json` | 포트, 기록 폴더, 프로젝트 폴더, 모델 연결, 위젯 값. 키마다의 뜻과 기본값은 [설정 예시](settings.example/INDEX.md) |
| `settings/.env` | API 키와 클라우드 자격 |
| `settings/models.json` | 로컬·호환 엔드포인트와 목록에 없는 모델(선택) |
| `settings/mcp-config.toml` | ADE가 쓰는 MCP 서버(선택) |

가장 먼저 고칠 것은 `projects.roots`(ADE가 프로젝트로 볼 폴더)입니다. 그 폴더 바로 아래의 폴더들이 프로젝트가 되고, 모델은 그 안의 파일만 다룹니다. 고친 뒤에는 ADE 서버(`ADE\restart-ade.cmd`)와 위젯을 다시 켭니다.

## 위젯

위젯은 고른 모니터(`widget.monitor`, 기본은 주 모니터) 작업 영역의 오른쪽 위에 붙고, 그 모니터의 배율에 맞춰 커집니다(100%에서 폭 432px). 처음에는 제목 "ADE Next"와 **작업 시작**만 있습니다.

- **오늘의 할 일:** `widget.todo.source`에 할 일 파일을 적으면 그 파일을 읽어 '내가 할 일'과 '에이전트가 이어갈 일'을 그리고, 파일이 바뀌면 바로 다시 그립니다. 위젯은 파일을 읽기만 합니다. 손으로 써도 되고 다른 도구가 써도 됩니다.
- **사용량:** `widget.usage`에 적은 줄마다 `data/usage-<id>.json`을 읽어 남은 한도를 막대로 그립니다. Claude Code 구독의 사용량은 [Refresh-ClaudeUsage.ps1](Refresh-ClaudeUsage.ps1)로 읽을 수 있습니다.
- 두 파일의 형식, 예시, Claude 사용량 켜는 법은 [할 일 형식](안내/할%20일%20형식.md)에 있습니다.
- 위젯이나 알림 영역 아이콘을 오른쪽 클릭하면 관제 열기, 최근 세션, 작업 시작, 할 일 갱신 일시정지(할 일 출처가 있을 때), 보이기·숨기기, 폴더 열기, 종료가 있습니다. Ctrl+Shift+M은 관제를 엽니다.
- 켜기·끄기: 저장소 폴더에서 `powershell -NoProfile -ExecutionPolicy Bypass -File Start-Widget.ps1`(끄기는 `Stop-Widget.ps1`). 로그인 자동 시작을 다시 등록하려면 같은 꼴로 `Enable-Startup.ps1`.
- 색은 [theme.json](theme.json)의 OKLCH 값입니다. 고친 뒤 위젯을 다시 켜면 적용됩니다.

## 문제가 생기면

1. `ADE` 폴더에서 `npm run doctor`를 돌립니다. 준비물, 설정, 포트, 연결마다 문제와 고치는 법을 한 줄씩 보입니다.
2. 위젯이 읽은 설정은 `app\CodexNext.exe --print-settings`로 봅니다.
3. 알릴 때는 GitHub 저장소의 Issue에 아래 출력을 붙입니다. 사용자 이름과 비밀 값은 가려져 나옵니다. 키, 토큰, `settings/.env`, 런타임 폴더의 `pi-auth.json`은 보내지 않습니다.

   ```powershell
   npm run doctor -- --report
   ```

## 갱신

1. 하던 작업을 끝내고 Pi 콘솔을 모두 닫습니다. 위젯도 끕니다(파일이 잠겨 있으면 의존성 설치가 실패합니다).

   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File Stop-Widget.ps1
   ```

2. 받은 변경을 가져옵니다.

   ```powershell
   git pull
   ```

3. 새 위젯을 받으려면 `app` 폴더를 지웁니다(`Install.ps1`은 `app`에 위젯이 있으면 다시 받지 않습니다). 화면 조작 도우미가 바뀌었다는 안내가 있으면 `ADE` 폴더에서 `npm run desktop:build`도 돌립니다.
4. 설치를 다시 돌립니다. 의존성이 바뀌었으면 다시 설치하고 위젯을 켭니다.

   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File Install.ps1
   ```

5. ADE 서버가 켜져 있었다면 `ADE\restart-ade.cmd`로 다시 켭니다.

## 제거

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File Uninstall.ps1
```

위젯을 끄고 자동 시작 예약 작업을 지웁니다. `settings/`, `data/`, 기록 폴더는 남깁니다. 다 지우려면 그 뒤 저장소 폴더를 지웁니다.

## 한계

- 예약 작업 이름 `Codex Next Widget`은 PC 전체에서 하나입니다. 같은 PC의 다른 Windows 계정이나 다른 폴더에 또 설치하면 `Enable-Startup.ps1`이 멈춥니다. 한 PC에는 한 계정, 한 폴더만 설치합니다.
- 위젯은 Explorer의 바탕화면 창에 붙습니다. Windows의 바탕화면 구조가 바뀌면 일반 창으로 뜰 수 있습니다. Explorer를 다시 켠 뒤 위젯이 사라지면 `Start-Widget.ps1`로 켭니다.
- 배율은 100·125·150·200% 렌더 검사로 확인했고, 듀얼 모니터와 원격 데스크톱 전환은 실제 장비로 확인하지 못했습니다.
- 할 일 영역이 없을 때 위젯 높이를 내용만큼 줄이는 것은 아직 다듬는 중입니다.
- 모델의 답과 위임 판단은 모델이 정합니다. 중요한 변경은 결과물을 확인하세요.

## 구성

| 폴더·파일 | 내용 |
|---|---|
| [ADE](ADE/README.md) | 서버, Pi 콘솔, 관제 화면(Node) |
| [src](src/) | 위젯(.NET Windows Forms) |
| [안내](안내/) | 연결 만들기, 할 일 형식, 첫 설치 확인표 |
| [settings.example](settings.example/INDEX.md) | 설정 예시 |
| [검증](검증/) | 전체 검사(`검증\전체 검사.ps1`), 설정 읽기 비교, 빈 환경 검사 |
| `Install.ps1`, `Uninstall.ps1`, `Start-Widget.ps1`, `Stop-Widget.ps1` | 설치와 위젯 켜기·끄기 |

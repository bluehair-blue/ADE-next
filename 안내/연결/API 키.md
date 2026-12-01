# API 키

공급자에게서 받은 API 키로 연결을 만든다. 쓴 만큼 그 공급자에게 요금을 낸다.

## 넣는 법

1. 저장소 루트의 `settings/.env`에 Pi가 아는 이름으로 한 줄 적는다. 파일이 없으면 [설정 예시](../../settings.example/INDEX.md)의 `.env.example`을 복사해 이름을 바꾼다.

   ```
   OPENAI_API_KEY=sk-...
   ```

2. 열린 Pi 콘솔을 닫고 ADE를 다시 시작합니다(`.env`는 시작 시 읽습니다). [연결 만들기](연결%20만들기.md#설정-순서)의 3번을 참고하세요.
3. `ADE` 폴더에서 `npm run doctor`로 켜졌는지 본다. 점검은 키의 값을 찍지 않고 읽은 이름의 수만 센다.

- 연결 목록(`connections`)을 비워 두면 키를 넣은 공급자가 저절로 연결로 나오고, 기본 모델은 Pi가 그 공급자에 정한 값이다. 이름과 모델을 정하려면 목록에 적는다.

  ```json
  { "id": "openai", "label": "OpenAI", "provider": "openai", "model": "gpt-6.2-sol" }
  ```

- 같은 공급자에 구독 로그인도 있으면 로그인이 먼저 쓰인다. 키로 바꾸려면 Pi 콘솔에서 `/logout`으로 로그인을 지운다.
- 실행 환경에 같은 이름의 변수가 이미 있으면 그 값이 먼저다. `ADE/.env`도 읽으며, 같은 이름이면 `settings/.env`가 이긴다.
- 키를 넣은 공급자는 같은 모델을 가진 다른 연결의 예비로도 쓰인다. 고른 연결이 혼잡이나 서버 오류로 답을 시작하지 못하면 그 연결로 다시 보낸다([선택 기능](선택%20기능.md)의 '같은 모델을 가진 다른 연결로 넘기기'). 예비로 넘어가면 그 키의 요금이 든다. 무료 등급의 키는 입력이 학습에 쓰일 수 있으니 어떤 키를 넣을지 확인한다.
- 키를 채팅, 소스, 설정 예시에 적지 않는다.

## 공급자와 변수

| 공급자 | 공급자 ID | 변수 | 기본 모델(Pi) | 확인 |
|---|---|---|---|---|
| Anthropic | `anthropic` | `ANTHROPIC_API_KEY` | `claude-opus-5-5` | 써 봄 |
| OpenAI | `openai` | `OPENAI_API_KEY` | `gpt-6.2-sol` | 목록 확인 |
| Google Gemini(AI Studio) | `google` | `GEMINI_API_KEY` | `gemini-4-argon` | 목록 확인 |
| OpenRouter | `openrouter` | `OPENROUTER_API_KEY` | `moonshotai/kimi-k2.7-code` | 목록 확인 |
| Groq | `groq` | `GROQ_API_KEY` | `openai/gpt-oss-120b` | 문서만 |
| xAI | `xai` | `XAI_API_KEY` | `grok-4.7` | 문서만 |
| DeepSeek | `deepseek` | `DEEPSEEK_API_KEY` | `deepseek-v4-pro` | 문서만 |
| Mistral | `mistral` | `MISTRAL_API_KEY` | `mistral-medium-latest` | 문서만 |
| Cerebras | `cerebras` | `CEREBRAS_API_KEY` | `gpt-oss-120b` | 문서만 |
| Together AI | `together` | `TOGETHER_API_KEY` | `moonshotai/Kimi-K3` | 문서만 |
| Fireworks | `fireworks` | `FIREWORKS_API_KEY` | `accounts/fireworks/models/kimi-k3` | 문서만 |
| Hugging Face | `huggingface` | `HF_TOKEN` | `moonshotai/Kimi-K2.7-Code` | 문서만 |
| NVIDIA NIM | `nvidia` | `NVIDIA_API_KEY` | `nvidia/nemotron-3.5-super-vl-120b-a12b` | 문서만 |
| Baseten | `baseten` | `BASETEN_API_KEY` | `zai-org/GLM-5.3` | 문서만 |
| Kimi For Coding | `kimi-coding` | `KIMI_API_KEY` | `kimi-for-coding` | 문서만 |
| Moonshot AI | `moonshotai`, 중국은 `moonshotai-cn` | `MOONSHOT_API_KEY` | `kimi-k2.7-code` | 문서만 |
| MiniMax | `minimax`, 중국은 `minimax-cn` | `MINIMAX_API_KEY`, `MINIMAX_CN_API_KEY` | `MiniMax-M3` | 문서만 |
| ZAI Coding Plan | `zai`, 중국은 `zai-coding-cn` | `ZAI_API_KEY`, `ZAI_CODING_CN_API_KEY` | `glm-5.3` | 문서만 |
| Meta | `meta` | `META_API_KEY` | `muse-spark-1.3` | 문서만 |
| Radius | `radius` | `RADIUS_API_KEY` | `balanced` | 문서만 |
| OpenCode Zen, Go | `opencode`, `opencode-go` | `OPENCODE_API_KEY` | `kimi-k2.7-code`, `kimi-k3.1-pro` | 문서만 |
| Ant Ling | `ant-ling` | `ANT_LING_API_KEY` | `Ring-2.6-1T` | 문서만 |
| Qwen Token Plan | `qwen-token-plan`(팀), `qwen-token-plan-individual`(개인), 중국은 끝에 `-cn` | `QWEN_TOKEN_PLAN_TEAM_API_KEY`, `QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY`, 중국은 `QWEN_TOKEN_PLAN_TEAM_CN_API_KEY`, `QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY` | `qwen3.8-max` | 문서만 |
| Xiaomi MiMo | `xiaomi`, `xiaomi-token-plan-cn`, `xiaomi-token-plan-ams`, `xiaomi-token-plan-sgp` | `XIAOMI_API_KEY`, `XIAOMI_TOKEN_PLAN_CN_API_KEY`, `XIAOMI_TOKEN_PLAN_AMS_API_KEY`, `XIAOMI_TOKEN_PLAN_SGP_API_KEY` | `mimo-v2.6-pro` | 문서만 |
| TypeSafe(판정 모델) | `typesafe` | `TYPESAFE_API_KEY` | 대화 모델 없음 | 문서만 |
| GitHub Copilot | `github-copilot` | `COPILOT_GITHUB_TOKEN` | `gpt-6.1-sol` | 문서만 |

Google Cloud의 Vertex AI, Amazon Bedrock, Azure OpenAI, Cloudflare, Vercel AI Gateway는 키 말고도 적을 값이 있어 [클라우드와 게이트웨이](클라우드와%20게이트웨이.md)에 따로 적었다.

## Anthropic 키에 더 적는 것

- 키의 범위가 조직이면(특정 워크스페이스에 묶이지 않은 키) `ANTHROPIC_WORKSPACE_ID=워크스페이스 ID`도 적는다. ADE가 요청마다 `anthropic-workspace-id` 헤더로 보낸다. 워크스페이스에 묶인 키는 적지 않는다.
- Pi는 `ANTHROPIC_OAUTH_TOKEN`, `ANTHROPIC_AUTH_TOKEN`(Bearer)과 워크로드 ID 연동 변수도 읽는다. 확인하지 않았다.

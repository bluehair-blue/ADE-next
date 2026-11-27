// npm test가 --import로 먼저 불러 모든 검사 파일과 그 자식 프로세스가 이 폴더의 설정(연결 넷: gpt, gemini, claude, copilot)을 쓰게 한다.
// 셸에 CODEXNEXT_SETTINGS_DIR이 있어도 덮어써서 검사가 사용자의 settings/를 읽지 않는다.
// 파일 하나만 돌릴 때: node --import ./tests/fixtures/test-settings.mjs --test tests/<파일>
import path from 'node:path';
process.env.CODEXNEXT_SETTINGS_DIR=path.join(import.meta.dirname,'settings');

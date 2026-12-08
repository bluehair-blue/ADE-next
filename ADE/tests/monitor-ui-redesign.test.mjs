// 관제화면 UI 개편 4대 기능 통합 검증:
// 1. 공유 셸 명령 코드블럭 추출기(public/command-blocks.js)
// 2. 세션 토글 트리 구조(기본 펼침·접힘, 클릭 토글, Escape+포커스 복원, 검색 자동 펼침)
// 3. 코드블럭 복사 확인 팝업(정상·CLIPBOARD_MISMATCH·NotAllowedError·CLIPBOARD_UNAVAILABLE·읽기 권한 없음)
// 4. 셸 명령 복사 완료 상태(다중 블록 완료 판정, 배지, 미복사 필터, SQLite 영속성, 멀티탭 SSE, API 검증)
// 5. 다크 모드 블루 팔레트 색조 및 신규 배지·토스트·구문 강조 WCAG 4.5:1 대비
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { chromium } from 'playwright';
import { createApp } from '../src/server.mjs';
import { fixtureProjects } from './fixtures/workspace.mjs';
import {
  isShellLanguage,
  commandBlockKey,
  extractCommandKeys,
  isValidCommandKey,
} from '../public/command-blocks.js';

test('command-blocks extracts only target shell code blocks with CRLF-invariant deterministic keys', () => {
  for (const lang of ['powershell', 'ps1', 'pwsh', 'bash', 'sh', 'shell', 'zsh', 'cmd', 'bat', 'PowerShell title="x"']) {
    assert.equal(isShellLanguage(lang), true, `expected shell lang: ${lang}`);
  }
  for (const lang of ['js', 'javascript', 'json', 'python', 'html', 'css', '']) {
    assert.equal(isShellLanguage(lang), false, `expected non-shell lang: ${lang}`);
  }

  const md = [
    '설명용 JS:',
    '```js',
    'console.log("ignore");',
    '```',
    '',
    '직접 실행할 명령:',
    '```powershell',
    'git push origin main',
    '```',
    '',
    '- 중첩 목록 안의 명령:',
    '  ```bash',
    '  npm run build',
    '  ```',
    '',
    '같은 명령 중복:',
    '```pwsh',
    'git push origin main',
    '```',
  ].join('\n');

  const keys = extractCommandKeys(md);
  assert.equal(keys.length, 2, 'deduplicates identical shell commands and ignores non-shell blocks');
  assert.ok(keys.every(isValidCommandKey));
  assert.equal(commandBlockKey('git push origin main\r\n'), commandBlockKey('git push origin main\n'));
  assert.equal(keys[0], commandBlockKey('git push origin main\n'));
  assert.equal(keys[1], commandBlockKey('npm run build\n'));
});

async function seedMonitorApp(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ade-ui-redesign-')));
  const projectDir = path.join(root, 'projects', 'AdeNext');
  const runtime = path.join(root, 'runtime');
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(runtime, { recursive: true });

  const convDir = path.join(runtime, 'pi', 'main-p0', 'sessions');
  fs.mkdirSync(convDir, { recursive: true });
  const t0 = Date.now() - 600000;
  const iso = offset => new Date(t0 + offset).toISOString();

  const fileA = path.join(convDir, 'sess-a.jsonl');
  const fileB = path.join(convDir, 'sess-b.jsonl');
  fs.writeFileSync(fileA, [
    { type: 'session', id: 'sess-a', cwd: projectDir, timestamp: iso(0) },
    { type: 'message', timestamp: iso(1000), message: { role: 'user', content: '세션 A: 배포 및 보안 패치' } },
  ].map(l => JSON.stringify(l)).join('\n') + '\n');
  fs.writeFileSync(fileB, [
    { type: 'session', id: 'sess-b', cwd: projectDir, timestamp: iso(-200000) },
    { type: 'message', timestamp: iso(-199000), message: { role: 'user', content: '세션 B: 지난 문서 정리' } },
  ].map(l => JSON.stringify(l)).join('\n') + '\n');

  const convKeyA = createHash('sha256').update('pi/main-p0/sess-a.jsonl').digest('hex');
  const convKeyB = createHash('sha256').update('pi/main-p0/sess-b.jsonl').digest('hex');

  const browser = await chromium.launch({ headless: true });
  let app;
  t.after(async () => {
    await browser.close();
    await app?.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  });

  app = await createApp({ projects: fixtureProjects(root), runtime, port: 0 });
  const project = app.library.list()[0];
  const worker = {
    id: 'main-p0',
    projectId: project.id,
    name: '디렉터',
    role: 'main',
    provider: 'gemini',
    model: 'gemini-4-neon',
    status: 'completed',
    sessionFile: fileA,
  };
  app.store.state.workers.push(worker);
  app.store.save();

  const cmdResponse = [
    '아래 명령을 직접 실행하세요.',
    '',
    '```powershell',
    'git push origin main',
    '```',
    '',
    '그리고 릴리즈 태그도 올려주세요:',
    '',
    '```bash',
    'git tag v0.6.1 && git push --tags',
    '```',
    '',
    '참고 JSON(복사 필수 아님):',
    '```json',
    '{"ok": true}',
    '```',
  ].join('\n');

  // 세션 A: 지시 2건 (최신은 명령 2건 포함 완료, 이전은 일반 완료)
  const emitRun = (runId, text, output, sessionFile, startOffset) => {
    app.workers.update(worker, { status: 'running', runId, sessionFile, output: '' });
    app.store.event('user_message', { workerId: worker.id, projectId: project.id, runId, text });
    app.store.event('run_started', { workerId: worker.id, projectId: project.id, runId });
    app.store.event('output', { workerId: worker.id, projectId: project.id, runId, delta: output });
    app.store.event('usage', { workerId: worker.id, projectId: project.id, runId, usage: { input: 10, output: 20 } });
    app.store.event('run_finished', { workerId: worker.id, projectId: project.id, runId, text: output, sessionFile });
    const run = app.store.db.getRun(`run:${worker.id}:${runId}`);
    if (run && startOffset != null) {
      run.startedAt = iso(startOffset);
      run.endedAt = iso(startOffset + 5000);
      app.store.db.putRun(run);
    }
  };

  emitRun('r-b1', '세션 B의 옛 지시', '일반 정리 완료입니다.', fileB, -180000);
  emitRun('r-a1', '보안 패치 적용해줘', '패치를 마쳤습니다.', fileA, 10000);
  emitRun('r-a2', '배포 명령 안내해줘', cmdResponse, fileA, 30000);

  return { app, browser, project, root, runtime, convKeyA, convKeyB, cmdResponse };
}

test('session tree toggle, Escape focus restore, copy verification popups, shell copy tracking, filter, persistence and SSE sync', { timeout: 90000 }, async t => {
  const { app, browser, project, convKeyA, convKeyB } = await seedMonitorApp(t);
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write']);
  const page = await ctx.newPage();
  const page2 = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page2.on('pageerror', e => errors.push(e.message));

  const readPosts = [];
  page.on('request', req => {
    if (req.method() === 'POST' && new URL(req.url()).pathname.endsWith('/read')) readPosts.push(req.url());
  });

  const url = `${app.url}/monitor.html?project=${encodeURIComponent(project.id)}`;
  await page.goto(url);
  await page2.goto(url);
  await page.waitForSelector('.session-group[data-session-key]');
  await page2.waitForSelector('.session-group[data-session-key]');

  // 1. 세션 트리 구조 확인: 세션 A(선택됨)는 기본 펼침, 세션 B(미선택·완료)는 기본 접힘
  const groupA = page.locator(`.session-group[data-session-key="${convKeyA}"]`);
  const groupB = page.locator(`.session-group[data-session-key="${convKeyB}"]`);
  assert.equal(await groupA.locator('.session-row').getAttribute('aria-expanded'), 'true');
  assert.equal(await groupA.locator('.thread-item').count(), 2);
  assert.equal(await groupB.locator('.session-row').getAttribute('aria-expanded'), 'false');
  assert.equal(await groupB.locator('.session-children').isHidden(), true);

  // 세션 B 헤더 클릭 → 펼침, 읽음 POST 발생 안 함
  const readCountBefore = readPosts.length;
  await groupB.locator('.session-row').click();
  assert.equal(await groupB.locator('.session-row').getAttribute('aria-expanded'), 'true');
  assert.equal(await groupB.locator('.session-children').isHidden(), false);
  assert.equal(readPosts.length, readCountBefore, 'toggling a session header sends zero read POSTs');

  // 세션 B 내부에서 Escape → 접히고 포커스가 .session-row로 복원
  await groupB.locator('.thread-row').first().focus();
  await page.keyboard.press('Escape');
  assert.equal(await groupB.locator('.session-row').getAttribute('aria-expanded'), 'false');
  assert.equal(await groupB.locator('.session-row').evaluate(el => el === document.activeElement), true);

  // 접힌 세션 헤더에 포커스가 있는 상태에서 다른 필터/이벤트로 재렌더돼도 접힘 유지
  await page.evaluate(() => window.dispatchEvent(new Event('resize')));
  assert.equal(await groupB.locator('.session-row').getAttribute('aria-expanded'), 'false');

  // 검색 시 접힌 세션 B가 자동으로 펼쳐져 결과 지시가 보임
  await page.fill('#master-search', '옛 지시');
  assert.equal(await groupB.locator('.session-row').getAttribute('aria-expanded'), 'true');
  assert.equal(await groupB.locator('.thread-row').first().isVisible(), true);
  await page.fill('#master-search', '');

  // 2. 미복사 배지 & 필터 칩 초기 상태 확인
  assert.equal(await page.locator('#count-uncopied').textContent(), '1');
  assert.match(await groupA.locator('.session-row .copy-badge').textContent(), /미복사 1/);
  const turnA2 = groupA.locator('.thread-item[data-thread-id="run:main-p0:r-a2"]');
  assert.match(await turnA2.locator('.copy-badge').textContent(), /미복사 2/);
  assert.equal(await page.locator('#session-reader .markdown-code[data-shell-copy="pending"]').count(), 2);

  // 미복사 필터 칩 클릭 → 미복사 지시 1건만 표시
  await page.locator('[data-filter="uncopied"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.thread-item').length === 1);
  assert.equal(await page.locator('[data-filter="uncopied"]').getAttribute('aria-pressed'), 'true');
  await page.locator('[data-filter="all"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.thread-item').length === 3);

  // 3. 첫 번째 셸 명령 복사 → 성공 팝업 + 미복사 1건 남음
  const shellCopyButtons = page.locator('#session-reader .run-output-stream .markdown-code[data-shell-command="1"] [data-code-copy]');
  assert.equal(await shellCopyButtons.count(), 2);
  await shellCopyButtons.nth(0).click();
  await page.waitForSelector('#notice.ok:not([hidden])');
  assert.match(await page.locator('#notice').textContent(), /복사되었습니다/);
  await page.waitForFunction(() => document.querySelectorAll('#session-reader .markdown-code[data-shell-copy="done"]').length === 1);
  assert.match(await shellCopyButtons.nth(0).getAttribute('aria-label'), /복사됨/);
  assert.match(await turnA2.locator('.copy-badge').textContent(), /^미복사$/);
  assert.equal(await page.locator('#count-uncopied').textContent(), '1');

  // Escape로 팝업 닫기
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#notice').isHidden(), true);

  // 4. 두 번째 셸 명령 복사 → 지시·세션 모두 복사됨, 멀티탭(page2)도 SSE로 즉시 동기화
  await shellCopyButtons.nth(1).click();
  await page.waitForSelector('#notice.ok:not([hidden])');
  await page.waitForFunction(() => document.querySelector('#count-uncopied')?.textContent === '0');
  assert.match(await turnA2.locator('.copy-badge').textContent(), /복사됨/);
  assert.match(await groupA.locator('.session-row .copy-badge').textContent(), /복사됨/);
  assert.equal(await page.locator('#session-reader .markdown-code[data-shell-copy="done"]').count(), 2);

  // 두 번째 창(SSE) 동기화 확인
  await page2.waitForFunction(() => document.querySelector('#count-uncopied')?.textContent === '0');
  assert.match(await page2.locator(`.session-group[data-session-key="${convKeyA}"] .session-row .copy-badge`).textContent(), /복사됨/);

  // 5. 페이지 새로고침 후에도 SQLite copy_marks에서 복사 완료 상태 유지
  await page.reload();
  await page.waitForSelector(`.session-group[data-session-key="${convKeyA}"]`);
  assert.equal(await page.locator('#count-uncopied').textContent(), '0');
  assert.match(await page.locator(`.session-group[data-session-key="${convKeyA}"] .session-row .copy-badge`).textContent(), /복사됨/);
  assert.equal(await page.locator('#session-reader .markdown-code[data-shell-copy="done"]').count(), 2);

  // 6. 복사 실패 오류 코드 팝업 검증: CLIPBOARD_MISMATCH, NotAllowedError, CLIPBOARD_UNAVAILABLE 및 읽기 권한 미허용(write 성공)
  // (0) 읽기 권한 미허용(prompt) 환경: writeText 성공으로 정상 복사됨 팝업 표시
  await page.evaluate(() => {
    window.__origPermQuery = navigator.permissions.query.bind(navigator.permissions);
    navigator.permissions.query = async () => ({ state: 'prompt' });
  });
  await page.locator('#session-reader .run-output-stream .markdown-code [data-code-copy]').first().click();
  await page.waitForSelector('#notice.ok:not([hidden])');
  assert.match(await page.locator('#notice').textContent(), /복사되었습니다/);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.querySelector('#notice')?.hidden === true);
  await page.evaluate(() => { navigator.permissions.query = window.__origPermQuery; });

  // (a) CLIPBOARD_MISMATCH
  await page.evaluate(() => {
    window.__origReadText = navigator.clipboard.readText.bind(navigator.clipboard);
    navigator.clipboard.readText = async () => 'WRONG_CONTENT';
  });
  await page.locator('#session-reader .run-output-stream .markdown-code [data-code-copy]').first().click();
  await page.waitForSelector('#notice.error:not([hidden])');
  assert.equal(await page.locator('#notice .notice-code').textContent(), 'CLIPBOARD_MISMATCH');
  assert.equal(await page.locator('#notice').getAttribute('role'), 'alert');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.querySelector('#notice')?.hidden === true);

  // (b) NotAllowedError
  await page.evaluate(() => {
    navigator.clipboard.readText = window.__origReadText;
    window.__origWriteText = navigator.clipboard.writeText.bind(navigator.clipboard);
    navigator.clipboard.writeText = async () => {
      const err = new Error('denied');
      err.name = 'NotAllowedError';
      throw err;
    };
  });
  await page.locator('#session-reader .run-output-stream .markdown-code [data-code-copy]').first().click();
  await page.waitForSelector('#notice.error:not([hidden])');
  assert.equal(await page.locator('#notice .notice-code').textContent(), 'NotAllowedError');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.querySelector('#notice')?.hidden === true);

  // (c) CLIPBOARD_UNAVAILABLE (clipboard 없음 + execCommand 실패)
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    document.execCommand = () => false;
  });
  await page.locator('#session-reader .run-output-stream .markdown-code [data-code-copy]').first().click();
  await page.waitForSelector('#notice.error:not([hidden])');
  assert.equal(await page.locator('#notice .notice-code').textContent(), 'CLIPBOARD_UNAVAILABLE');

  // 7. 복사 기록 API 유효성 검증 (400 / 422 / 404)
  const postCopy = (id, body) => fetch(`${app.url}/api/threads/${encodeURIComponent(id)}/copy`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal((await postCopy('run:main-p0:r-a2', { key: 'invalid!' })).status, 400);
  assert.equal((await postCopy('run:main-p0:r-a2', { key: '0123456789abcdef' })).status, 422);
  assert.equal((await postCopy('run:main-p0:does-not-exist', { key: '0123456789abcdef' })).status, 404);

  assert.deepEqual(errors, []);
  await ctx.close();
});

test('dark blue palette has genuine blue chroma and all new badge/toast/syntax pairs meet WCAG 4.5:1 in dark and light themes', { timeout: 60000 }, async t => {
  const { app, browser, project } = await seedMonitorApp(t);
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(`${app.url}/monitor.html?project=${encodeURIComponent(project.id)}`);
  await page.waitForSelector('.session-group');

  for (const theme of ['dark', 'light']) {
    await page.evaluate(th => { document.documentElement.dataset.theme = th; }, theme);
    const result = await page.evaluate(() => {
      const style = getComputedStyle(document.documentElement);
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      canvas.width = canvas.height = 1;
      const rgb = token => {
        ctx.fillStyle = style.getPropertyValue(token).trim();
        ctx.fillRect(0, 0, 1, 1);
        return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3);
      };
      const lum = token => {
        const c = rgb(token).map(v => v / 255).map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
        return c[0] * 0.2126 + c[1] * 0.7152 + c[2] * 0.0722;
      };
      const ratio = (bg, fg) => {
        const a = lum(bg), b = lum(fg);
        return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      };
      const pairs = [
        ['--copy-pending-bg', '--copy-pending'],
        ['--copy-done-bg', '--copy-done'],
        ['--ok-bg', '--ok'],
        ['--ok-bg', '--text'],
        ['--err-bg', '--err'],
        ['--err-bg', '--text'],
        ['--code-bg', '--syntax-title'],
        ['--code-bg', '--syntax-type'],
        ['--code-bg', '--run'],
        ['--code-bg', '--ok'],
        ['--code-bg', '--warn'],
        ['--code-bg', '--err'],
      ].map(([bg, fg]) => ({ bg, fg, ratio: ratio(bg, fg) }));
      return {
        theme: document.documentElement.dataset.theme,
        bgRgb: rgb('--bg'),
        panelRgb: rgb('--panel'),
        selectedRgb: rgb('--selected'),
        pairs,
      };
    });

    if (theme === 'dark') {
      assert.ok(result.bgRgb[2] > result.bgRgb[0] + 10, `dark --bg must be visibly blue-tinted: ${result.bgRgb}`);
      assert.ok(result.panelRgb[2] > result.panelRgb[0] + 10, `dark --panel must be visibly blue-tinted: ${result.panelRgb}`);
      assert.ok(result.selectedRgb[2] > result.selectedRgb[0] + 18, `dark --selected must be blue-tinted: ${result.selectedRgb}`);
    }
    for (const pair of result.pairs) {
      assert.ok(pair.ratio >= 4.5, `${theme} ${pair.bg} / ${pair.fg} ratio=${pair.ratio.toFixed(2)}`);
    }
  }
});

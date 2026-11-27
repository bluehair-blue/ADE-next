// 재시도와 호출 간격을 기다리는 세션은 왼쪽 목록과 오른쪽 보기에서 상태 표식·남은 시간으로 보이며 멈추는 버튼은 없다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { sessionPage, instruction, child, iso } from './fixtures/session-page.mjs';

for (const kind of ['retry', 'pacing']) test(`a session waiting for ${kind} shows countdown in the master list and reader tools tab without stop controls`, async t => {
  const root = instruction('d0', 'p0', '캐시 구조를 정한다');
  const waiting = child('wait', root, 'normal', 'gemini', '기존 캐시 코드를 읽는다', { status: 'waiting', waitUntil: iso(30000) });
  const history = {
    'w-wait': [
      { seq: 1, type: 'run_started', projectId: 'p0', workerId: 'w-wait', runId: 'r-wait', at: iso(-60000) },
      { seq: 2, type: 'user_message', projectId: 'p0', workerId: 'w-wait', runId: 'r-wait', text: '기존 캐시 코드를 읽어 주세요', at: iso(-60000) },
    ],
  };
  const f = await sessionPage(t, { sessions: [root, child('run', root, 'high', 'claude', '쓰기 횟수를 잰다'), waiting], history });
  const { page } = f;

  const worker = f.state.workers.find(item => item.id === 'w-wait');
  Object.assign(worker, {
    status: 'running',
    [kind]: { runId: 'r-wait', status: 'waiting', attempt: 1, maxAttempts: 3, delayMs: 60000, nextAttemptAt: waiting.waitUntil },
  });

  await f.open('project=p0');

  // 왼쪽 목록 행: 대기 상태 표식과 1초마다 줄어드는 대기 안내 줄
  const subRow = page.locator('.sub-row[data-participant-id="task:wait"]');
  await subRow.waitFor();
  assert.equal(await subRow.locator('svg').getAttribute('aria-label'), '대기');

  const liveLine = page.locator(`.thread-item[data-thread-id="${root.id}"] .row-live`);
  const label = kind === 'pacing' ? '호출 간격 대기' : '다시 시도 대기';
  assert.match(await liveLine.textContent(), new RegExp(label + ' · \\d+초'));
  const before = await liveLine.textContent();
  await page.waitForFunction(
    ({ id, prev }) => document.querySelector(`.thread-item[data-thread-id="${id}"] .row-live`)?.textContent !== prev,
    { id: root.id, prev: before },
    { timeout: 3000 }
  );

  // 하위 참여 행을 클릭해 오른쪽 보기의 '지시 · 도구' 탭에서 재시도/호출 대기 카운트다운 확인
  await subRow.click();
  await page.locator('[data-tab="tools"]').click();
  const status = f.reader.locator('.retry-status');
  await status.waitFor();
  assert.match(await status.textContent(), kind === 'pacing' ? /호출 간격 조절/ : /자동 재시도 1\/3/);
  const shown = await status.textContent();
  await page.waitForFunction(prev => document.querySelector('#session-reader .retry-status')?.textContent !== prev, shown, { timeout: 3000 });

  // 멈추거나 취소하는 조작 버튼은 화면 어디에도 없다.
  const actingButtons = await page.$$eval('button,a,[role=button]', nodes =>
    nodes.map(node => (node.textContent || '') + ' ' + (node.getAttribute('aria-label') || '') + ' ' + (node.title || ''))
      .filter(text => /중지|중단|취소|멈추|승인|확인/.test(text))
  );
  assert.deepEqual(actingButtons, []);
  assert.equal(await page.locator('.retry-cancel').count(), 0);
  assert.deepEqual(f.posts.filter(post => /cancel|workers|tasks/.test(post.path)), []);
  assert.deepEqual(f.errors, []);
});

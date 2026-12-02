import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import { chromium } from 'playwright';
import { listenSafe } from './fixtures/safe-listen.mjs';

const richMarkdown = '# 실행 결과\n\n## 확인 사항\n\n- **첫 항목**\n- 둘째 항목\n\n| 이름 | 값 |\n| --- | --- |\n| 결과 | 성공 |\n\n```js\nconst value = `<safe>`;\n```\n\n[참조](./guide.md)\n';

async function fixture(t) {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const server = http.createServer(async (req, res) => {
    try {
      const name = req.url.split('?')[0].slice(1) || 'monitor.html';
      const ext = name.split('.').pop();
      const types = { js: 'text/javascript', css: 'text/css', html: 'text/html', svg: 'image/svg+xml' };
      res.setHeader('Content-Type', (types[ext] || 'text/plain') + '; charset=utf-8');
      res.end(await fs.readFile(new URL('../public/' + name, import.meta.url)));
    } catch {
      res.writeHead(404);
      res.end();
    }
  });
  await listenSafe(server);
  t.after(() => { server.closeAllConnections(); server.close(); });

  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.setDefaultTimeout(6000);
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(() => {
    window.SharedWorker = undefined;
    window.EventSource = class {
      constructor() { window.events = this; setTimeout(() => this.onopen?.({}), 0); }
      close() {}
    };
  });

  const at = new Date().toISOString();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const projects = Array.from({ length: 10 }, (_, i) => ({ id: 'p' + i, name: 'Project ' + i, path: '/projects/' + i }));
  const worker = { id: 'w', projectId: 'p0', name: 'Worker', provider: 'gpt', model: 'gpt-6-astra', role: 'main', status: 'running', runId: 'r', startedAt: at };
  const state = {
    projects,
    workers: [worker],
    tasks: [],
    artifacts: [],
    providers: [{ id: 'gpt', name: 'GPT', configured: true }],
    seq: 1,
    capabilities: { standaloneRuntime: 1, terminal: 'ready' },
  };
  const history = [
    { seq: 1, projectId: 'p0', workerId: 'w', runId: 'r', type: 'user_message', text: 'Test request', at },
    ...Array.from({ length: 12 }, (_, i) => ({ seq: i + 2, projectId: 'p0', workerId: 'w', runId: 'r', type: 'tool_start', toolCallId: 'c' + i, name: 'Tool ' + i, args: { line: i }, at })),
  ];
  const threads = [
    {
      id: 'run:w:r',
      kind: 'instruction',
      workerId: 'w',
      runId: 'r',
      projectId: 'p0',
      title: '진행 중인 설계 지시',
      status: 'running',
      provider: 'gpt',
      model: 'gpt-6-astra',
      thinkingLevel: 'high',
      startedAt: at,
      endedAt: null,
      children: [],
      opinions: 0,
      tasks: 0,
      artifacts: 0,
      unread: false,
      hasFailure: false,
    },
    {
      id: 'conv-archive',
      kind: 'conversation',
      conversationKey: 'conv-archive',
      workerId: 'w',
      projectId: 'p2',
      title: '찾고 싶은 이전 대화',
      status: 'completed',
      startedAt: at,
      endedAt: at,
      children: [],
      opinions: 0,
      tasks: 0,
      artifacts: 0,
      unread: false,
      hasFailure: false,
    },
  ];
  let threadOutput = '# 초기 응답\n\n본문입니다.';

  await page.route('**/api/**', route => {
    const req = route.request();
    const url = new URL(req.url());
    if (req.method() === 'POST') {
      if (url.pathname === '/api/artifact/open') {
        const body = req.postDataJSON?.() || {};
        const art = state.artifacts.find(a => a.path === body.path) || state.artifacts[0] || {};
        return route.fulfill({ json: art });
      }
      return route.fulfill({ json: { ok: true } });
    }
    if (url.pathname === '/api/state') return route.fulfill({ json: state });
    if (url.pathname === '/api/health') return route.fulfill({ json: { service: 'project-ade', standaloneRuntime: 1 } });
    if (url.pathname === '/api/threads') {
      const proj = url.searchParams.get('project');
      const list = threads.filter(th => !proj || th.projectId === proj);
      return route.fulfill({ json: { threads: list, counts: { all: list.length, running: 1, failed: 0 }, nextCursor: null } });
    }
    const detailMatch = url.pathname.match(/^\/api\/threads\/([^/]+)$/);
    if (detailMatch) {
      const id = decodeURIComponent(detailMatch[1]);
      const th = threads.find(x => x.id === id) || threads[0];
      if (th.kind === 'conversation') {
        return route.fulfill({
          json: {
            requestedId: id,
            thread: th,
            conversation: { key: th.id, title: th.title },
            participants: [],
            artifacts: [],
            messages: [{ role: 'user', text: '선택한 대화 내용', at }],
          },
        });
      }
      return route.fulfill({
        json: {
          requestedId: id,
          thread: th,
          conversation: { key: 'conv-main', title: '진행 대화' },
          participants: [{
            ...th,
            role: 'director',
            instruction: '**지시 원문**',
            output: threadOutput,
            files: ['src/server.mjs'],
            interventions: [],
            toolCount: 12,
            events: history.filter(e => e.type !== 'user_message'),
          }],
          artifacts: state.artifacts,
          messages: [{ role: 'user', text: '진행 중인 설계 지시', at }, { role: 'assistant', text: threadOutput, at }],
        },
      });
    }
    if (url.pathname === '/api/history') return route.fulfill({ json: { events: history, hasMore: false } });
    if (url.pathname === '/api/debug/status') return route.fulfill({ json: { enabled: true, directory: '/debug', logger: { healthy: true }, files: [] } });
    if (url.pathname === '/api/debug/records') return route.fulfill({ json: { records: history.map(e => ({ ...e, event: e.type })) } });
    return route.fulfill({ json: {} });
  });

  return {
    page,
    state,
    worker,
    history,
    threads,
    setOutput: text => { threadOutput = text; },
    errors,
    url: baseUrl,
    emit: async event => {
      await page.evaluate(e => window.events.onmessage({ data: JSON.stringify(e) }), event);
      await page.waitForTimeout(260);
    },
  };
}

async function selectAndCopy(page, selector, { start, end } = {}) {
  await page.locator(selector).evaluate((el, rangeOffsets) => {
    const range = document.createRange();
    if (rangeOffsets.start !== undefined) {
      range.setStart(el.firstChild, rangeOffsets.start);
      range.setEnd(el.firstChild, rangeOffsets.end);
    } else range.selectNodeContents(el);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  }, { start, end });
  await page.keyboard.press('Control+c');
  return page.evaluate(async () => (await navigator.clipboard.readText()).replace(/\r\n/g, '\n'));
}

test('master search filters threads and legacy conversations in place without opening extra doors', async t => {
  const { page, url, errors } = await fixture(t);
  await page.goto(url + '/monitor.html');
  await page.locator('.thread-item').first().waitFor();
  assert.equal(await page.locator('.thread-item').count(), 2);

  const search = page.locator('#master-search');
  await search.fill('찾고 싶은');
  assert.equal(await page.locator('.thread-item').count(), 1);
  await page.locator('.thread-row').first().click();
  await page.waitForFunction(() => document.querySelector('#session-reader')?.dataset.loadedKey === 'conv-archive');
  assert.equal(await page.locator('.conv-user-text').textContent(), '선택한 대화 내용');
  assert.equal(await search.inputValue(), '찾고 싶은');
  assert.deepEqual(errors, []);
});

test('master list row DOM node stays attached across live tool and session updates', async t => {
  const f = await fixture(t);
  const { page } = f;
  await page.goto(f.url + '/monitor.html?project=p0');
  const row = page.locator('.thread-item[data-thread-id="run:w:r"]');
  await row.waitFor();
  await page.evaluate(() => { window.savedRow = document.querySelector('.thread-item[data-thread-id="run:w:r"]'); });
  await f.emit({ seq: 50, type: 'tool_start', projectId: 'p0', workerId: 'w', runId: 'r', toolCallId: 'c99', name: 'grep', args: { path: 'ADE/src' } });
  assert.equal(await page.evaluate(() => window.savedRow.isConnected && window.savedRow === document.querySelector('.thread-item[data-thread-id="run:w:r"]')), true);
  assert.match(await row.locator('.row-live').textContent(), /grep 실행 중 · ADE\/src/);
  assert.deepEqual(f.errors, []);
});

test('debug selection keeps the row focused, and execution events / capabilities tabs work cleanly', async t => {
  const f = await fixture(t);
  const { page } = f;
  await page.goto(f.url + '/debug.html');
  const row = page.locator('#records tr').nth(2);
  await row.waitFor();
  await row.focus();
  await page.evaluate(() => { window.savedRow = document.activeElement; });
  await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(() => window.savedRow === document.activeElement && window.savedRow.isConnected), true);

  await page.locator('[data-debug-tab="events"]').click();
  await page.locator('#events-log .event-row').first().waitFor();
  assert.ok(await page.locator('#events-log .event-row').count() >= 1);

  await page.locator('[data-debug-tab="capabilities"]').click();
  await page.waitForFunction(() => document.querySelector('#cap-capabilities')?.textContent.includes('terminal'));
  assert.deepEqual(f.errors, []);
});

test('shared text and action colors meet WCAG 4.5 contrast in light and dark themes', async t => {
  const { page, url } = await fixture(t);
  await page.goto(url + '/monitor.html?project=p0');
  await page.locator('#theme-toggle').waitFor();
  for (let i = 0; i < 2; i++) {
    await page.locator('#theme-toggle').click();
    const checks = await page.evaluate(() => {
      const style = getComputedStyle(document.documentElement);
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      canvas.width = canvas.height = 1;
      const lum = token => {
        ctx.fillStyle = style.getPropertyValue(token).trim();
        ctx.fillRect(0, 0, 1, 1);
        const c = [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3).map(v => v / 255).map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
        return c[0] * 0.2126 + c[1] * 0.7152 + c[2] * 0.0722;
      };
      return ['--bg', '--panel', '--selected'].flatMap(bg =>
        ['--text', '--muted', '--subtle', '--run', '--ok', '--warn', '--err'].map(fg => {
          const a = lum(bg), b = lum(fg);
          return { bg, fg, ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05), theme: document.documentElement.dataset.theme };
        })
      );
    });
    for (const c of checks) assert.ok(c.ratio >= 4.5, JSON.stringify(c));
  }
});

test('theme persists between monitor and debug surfaces, and advanced debug filters toggle cleanly', async t => {
  const { page, url } = await fixture(t);
  await page.goto(url + '/monitor.html?project=p0');
  await page.locator('#theme-toggle').click();
  const theme = await page.locator('html').getAttribute('data-theme');
  await page.goto(url + '/debug.html');
  assert.equal(await page.locator('html').getAttribute('data-theme'), theme);
  assert.equal(await page.locator('#component').isVisible(), false);
  await page.locator('#filters details summary').click();
  assert.equal(await page.locator('#component').isVisible(), true);
  await page.locator('#component').fill('worker');
  assert.equal(await page.locator('#component').inputValue(), 'worker');
});

test('reader response, markdown artifact preview, code copy, selection copy and XSS sanitization work accurately', async t => {
  const f = await fixture(t);
  const { page } = f;
  f.setOutput(richMarkdown);
  f.state.artifacts = [{ id: 'md', projectId: 'p0', runId: 'r', name: '결과.md', path: '결과.md', url: f.url + '/sample.md', kind: 'text', version: 1 }];
  await page.route('**/sample.md*', r => r.fulfill({ contentType: 'text/markdown', body: richMarkdown }));
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);

  await page.goto(f.url + '/monitor.html?project=p0');
  const stream = '#session-reader .run-output-stream';
  await page.locator(stream + ' h1').waitFor();
  assert.equal(await page.locator(stream + ' h1').textContent(), '실행 결과');
  assert.equal(await page.locator(stream + ' ul li').count(), 2);
  assert.equal(await page.locator(stream + ' table tbody td').last().textContent(), '성공');
  assert.equal(await page.locator(stream + ' pre code').textContent(), 'const value = `<safe>`;\n');

  await page.locator('#session-reader .prose-toolbar [data-markdown-copy]').click();
  assert.equal(await page.evaluate(async () => (await navigator.clipboard.readText()).replace(/\r\n/g, '\n')), richMarkdown);

  // 부분 마크다운 선택 복사 및 한국어 조사 강조, 악성 HTML 차단 검증
  assert.equal(await selectAndCopy(page, stream + ' h1'), '# 실행 결과');
  assert.match(await selectAndCopy(page, stream + ' strong', { start: 0, end: 3 }), /\*\*첫 항\*\*/);
  assert.match(await selectAndCopy(page, stream + ' pre code'), /^```js\nconst value = `<safe>`;\n```$/);

  const safety = await page.evaluate(async () => {
    const { markdownHTML } = await import('/markdown.js');
    const div = document.createElement('div');
    div.innerHTML = markdownHTML('**100% 비교 시트 (`sheet.png`)**에서 점검\n\n<script>window.x=1</script><img src=x onerror=alert(1)>[bad](javascript:alert(1))');
    return {
      strong: div.querySelector('strong')?.textContent,
      scripts: div.querySelectorAll('script,img,iframe').length,
      unsafe: [...div.querySelectorAll('[href]')].some(a => a.href.startsWith('javascript:')),
    };
  });
  assert.deepEqual(safety, { strong: '100% 비교 시트 (sheet.png)', scripts: 0, unsafe: false });

  // 파일 링크는 주소를 data-file-link에 두고, 웹 링크만 href를 가지며, 열 수 없는 링크는 글만 남는다.
  const links = await page.evaluate(async () => {
    const { markdownHTML } = await import('/markdown.js');
    const render = (source, options) => { const div = document.createElement('div'); div.innerHTML = markdownHTML(source, options); return div; };
    const div = render('[가](file:///E:/x/y%20z.md#L5-L9) [나](docs/a.md) [다](E:/x/a.md) [라](README.md:10) [마](https://example.org/p) [바](#top) [사](vscode://file/x) [아](javascript:alert(1))');
    return {
      anchors: [...div.querySelectorAll('a')].map(a => [a.textContent, a.dataset.fileLink ?? null, a.getAttribute('href'), a.getAttribute('role'), a.tabIndex]),
      text: div.textContent.trim(),
      passive: [...render('[나](docs/a.md) [마](https://example.org/p)', { interactive: false }).querySelectorAll('a')].map(a => [a.hasAttribute('href'), a.hasAttribute('data-file-link')]),
    };
  });
  assert.deepEqual(links.anchors, [
    ['가', 'file:///E:/x/y%20z.md#L5-L9', null, 'link', 0],
    ['나', 'docs/a.md', null, 'link', 0],
    ['다', 'E:/x/a.md', null, 'link', 0],
    ['라', 'README.md:10', null, 'link', 0],
    ['마', null, 'https://example.org/p', null, 0],
  ]);
  assert.equal(links.text, '가 나 다 라 마 바 사 아');
  assert.deepEqual(links.passive, [[false, false], [false, false]]);
  // 파일 링크를 낀 선택을 복사하면 링크 주소가 따라 나간다.
  assert.equal(await selectAndCopy(page, stream + ' p:last-of-type'), '[참조](./guide.md)');

  // 결과물 탭의 인라인 마크다운 미리보기
  await page.locator('[data-tab="artifacts"]').click();
  await page.locator('#preview h1').waitFor();
  // 문서 속 상대 경로 링크는 그 문서의 폴더에서 푸는 파일 링크다(미리보기 주소에 이어 붙인 웹 주소가 아니다).
  assert.equal(await page.locator('#preview a').getAttribute('data-file-link'), './guide.md');
  assert.equal(await page.locator('#preview a').getAttribute('href'), null);
  await page.locator('#preview [data-markdown-copy]').click();
  assert.equal(await page.evaluate(async () => (await navigator.clipboard.readText()).replace(/\r\n/g, '\n')), richMarkdown);
  assert.deepEqual(f.errors, []);
});

test('streamed Markdown batches updates while keeping selected text stable until selection clears', async t => {
  const f = await fixture(t);
  const { page } = f;
  f.setOutput('# 진행\n\n```js\nconst first = 1;');
  await page.goto(f.url + '/monitor.html?project=p0');
  await page.locator('.run-output-stream pre code').waitFor();
  await page.locator('.run-output-stream h1').evaluate(el => {
    const range = document.createRange();
    range.selectNodeContents(el);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  });
  await f.emit({ seq: 99, type: 'output', projectId: 'p0', workerId: 'w', runId: 'r', delta: '\n```\n\n## 완료' });
  await page.waitForTimeout(300);
  assert.equal(await page.evaluate(() => getSelection().toString()), '진행');
  assert.equal(await page.locator('.run-output-stream h2').count(), 0);
  await page.evaluate(() => getSelection().removeAllRanges());
  await page.locator('.run-output-stream h2').waitFor();
  assert.equal(await page.locator('.run-output-stream h2').textContent(), '완료');
  assert.deepEqual(f.errors, []);
});

test('monitor zooms just the preview image around the Ctrl-wheel pointer and pans cleanly', async t => {
  const f = await fixture(t);
  const { page } = f;
  f.state.artifacts = [{ id: 'image', projectId: 'p0', runId: 'r', name: 'drawing.svg', path: 'drawing.svg', url: f.url + '/drawing.svg', kind: 'image', version: 1 }];
  await page.route('**/drawing.svg*', r => r.fulfill({
    contentType: 'image/svg+xml',
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="1600"><rect width="100%" height="100%" fill="gray"/></svg>',
  }));
  await page.goto(f.url + '/monitor.html?project=p0&tab=artifacts');
  const view = page.locator('.image-preview-viewport'), img = view.locator('img');
  await img.waitFor();
  await img.evaluate(el => el.decode());
  const initial = await img.boundingBox(), bounds = await view.boundingBox();
  const cx = bounds.x + bounds.width / 2, cy = bounds.y + bounds.height / 2;

  await page.mouse.move(cx, cy);
  await page.keyboard.down('Control');
  for (let n = 0; n < 6; n++) await page.mouse.wheel(0, -120);
  await page.waitForFunction(w => document.querySelector('.image-preview-viewport img').getBoundingClientRect().width > w, initial.width * 2.5);
  await page.keyboard.up('Control');

  const position = () => view.evaluate(el => [el.scrollLeft, el.scrollTop]);
  const origin = await position();
  await page.mouse.move(cx, cy);
  assert.equal(await img.evaluate(el => getComputedStyle(el).cursor), 'grab');
  await page.mouse.down();
  await page.mouse.move(cx - 40, cy + 28, { steps: 4 });
  assert.equal(await img.evaluate(el => getComputedStyle(el).cursor), 'grabbing');
  const panned = await position();
  assert.ok(Math.abs(panned[0] - origin[0] - 40) < 3);
  await page.mouse.up();

  await page.mouse.dblclick(cx, cy);
  assert.ok(Math.abs((await img.boundingBox()).width - initial.width) < 2);
  assert.equal(await view.evaluate(el => el.classList.contains('can-pan')), false);
  assert.deepEqual(f.errors, []);
});

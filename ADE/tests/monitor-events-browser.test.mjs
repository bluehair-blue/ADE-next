import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { listenSafe } from './fixtures/safe-listen.mjs';
import { createApp } from '../src/server.mjs';
import {fixtureProjects} from './fixtures/workspace.mjs';

test('new instruction, opinion and task sessions appear in the 2-column master list within two seconds via SSE without calling legacy routes', { timeout: 60000 }, async t => {
  const root = fsSync.mkdtempSync(path.join(os.tmpdir(), 'ade-auto-display-'));
  fsSync.mkdirSync(path.join(root, 'projects', 'fixture'), { recursive: true });
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1424, height: 901 } });
  let app;
  t.after(async () => {
    await browser.close();
    await app?.close();
    fsSync.rmSync(root, { recursive: true, force: true });
  });

  const legacyRoutes = [];
  page.on('request', req => {
    const pathname = new URL(req.url()).pathname;
    if (pathname.startsWith('/api/work-sessions') || pathname.startsWith('/api/sessions')) {
      legacyRoutes.push(pathname);
    }
  });

  for (let attempt = 0; ; attempt++) {
    app = await createApp({projects:fixtureProjects(root), runtime: path.join(root, 'runtime'), port: 0 });
    try {
      await page.goto(app.url + '/monitor.html?follow=off&project=' + app.library.list()[0].id);
      break;
    } catch (error) {
      if (attempt >= 4 || !/ERR_UNSAFE_PORT/.test(error.message)) throw error;
      await app.close();
      app = undefined;
    }
  }

  const projectId = app.library.list()[0].id;
  app.workers.providers = ['gpt', 'gemini', 'claude'].map(id => ({ id, label: id.toUpperCase(), name: id.toUpperCase(), available: true, model: id + '-default' }));
  app.workers.refresh = async () => app.workers.providers;
  app.workers.run = async (id, message, { runId, taskId } = {}) => {
    const w = app.workers.get(id);
    app.workers.update(w, { status: 'starting', output: '', error: null, runId, taskId });
    app.store.event('user_message', { workerId: w.id, projectId: w.projectId, runId, taskId, text: message });
    app.workers.applyExecutionEvent(w, {}, { type: 'run_started', runId });
    return w;
  };

  await page.waitForFunction(() => document.querySelector('#connection')?.classList.contains('online') && document.querySelector('#thread-list')?.dataset.sessions === '0');
  await page.evaluate(() => { window.loadedOnce = true; });
  assert.equal(await page.locator('#thread-list .empty').textContent(), 'Pi 콘솔에 지시하면 여기에 나타납니다');

  // 디렉터의 지시 시작
  const main = await app.team.main(projectId, 'gpt');
  app.workers.update(main, { status: 'running', runId: 'director-1' });
  app.store.event('run_started', { workerId: main.id, projectId, runId: 'director-1' });
  app.store.event('user_message', { workerId: main.id, projectId, runId: 'director-1', text: '열 가지를 동시에 처리해 줘' });

  await page.waitForFunction(() => document.querySelectorAll('#thread-list .thread-item').length === 1);

  // 협의 의견 2건 + 보조 작업 8건 동시 위임
  const started = Date.now();
  const pending = Promise.all([
    app.team.request(main.id, 'delegate_tasks', {
      triad: { id: 'triad-1', round: 1 },
      tasks: ['gemini', 'claude'].map((provider, i) => ({ provider, instruction: '의견 요청 ' + i, title: '의견 1-' + (i + 1) + ' · 어느 안이 맞는지', attention: 'high' })),
    }),
    app.team.request(main.id, 'delegate_tasks', {
      tasks: Array.from({ length: 8 }, (_, i) => ({ provider: ['gpt', 'gemini'][i % 2], instruction: '보조 작업 ' + i, title: '보조 작업 ' + i })),
    }),
  ]);
  pending.catch(() => {});

  // 지시 1건 아래에 디렉터 + 의견 2 + 보조 8 = 11개의 하위 참여 줄이 즉시 펼쳐진다.
  await page.waitForFunction(() => document.querySelectorAll('#thread-list .sub-row').length === 11, null, { timeout: 2000 });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 2000, `appeared after ${elapsed} ms`);

  assert.equal(await page.locator('#thread-list .thread-item').count(), 1);
  assert.equal(await page.locator('#thread-list .row-title').textContent(), '열 가지를 동시에 처리해 줘');
  assert.match(await page.locator('#thread-list .row-meta').textContent(), /의견 2 · 보조 8/);
  assert.equal(await page.locator('#count-all').textContent(), '1');
  assert.equal(await page.locator('#count-running').textContent(), '1');
  assert.equal(await page.evaluate(() => window.loadedOnce), true, 'the page was never reloaded');
  assert.deepEqual(legacyRoutes, [], 'the new monitor never calls /api/work-sessions or /api/sessions');
});

test('eight monitor panes share one SSE stream and release it when all detach', async t => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const streams = new Set();
  let opened = 0;
  const server = http.createServer(async (req, res) => {
    if (req.url.startsWith('/api/events')) {
      opened++;
      streams.add(res);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.write(': connected\n\n');
      res.on('close', () => streams.delete(res));
      return;
    }
    if (req.url === '/pane') {
      res.setHeader('Content-Type', 'text/html');
      res.end(`<script type="module">import {monitorEvents} from '/monitor-events.js'; window.events=[];window.connection=monitorEvents(0);connection.onopen=()=>window.ready=true;connection.onmessage=e=>events.push(e.data);</script>`);
      return;
    }
    if (req.url === '/') {
      res.setHeader('Content-Type', 'text/html');
      res.end(Array.from({ length: 8 }, () => '<iframe src="/pane"></iframe>').join(''));
      return;
    }
    try {
      res.setHeader('Content-Type', 'text/javascript');
      res.end(await fs.readFile(new URL('../public' + req.url, import.meta.url)));
    } catch {
      res.writeHead(404);
      res.end();
    }
  });
  await listenSafe(server);
  t.after(() => { for (const s of streams) s.end(); server.closeAllConnections(); server.close(); });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.waitForFunction(() => [...document.querySelectorAll('iframe')].every(f => f.contentWindow.ready));
  assert.equal(opened, 1);
  assert.equal(streams.size, 1);
  for (const s of streams) s.write('id: 42\ndata: {"seq":42,"type":"test"}\n\n');
  await page.waitForFunction(() => [...document.querySelectorAll('iframe')].every(f => f.contentWindow.events.length === 1));
  await page.evaluate(() => [...document.querySelectorAll('iframe')].forEach(f => f.contentWindow.connection.close()));
  for (let i = 0; i < 100 && streams.size; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(streams.size, 0);
});

// 숨어 있어 공유 연결에서 떨어진 창은, 그 사이 다른 창이 받은 이벤트를 받지 못한 채 돌아온다. 연결을 새로 열 때도 그만큼을 건너뛰므로 다시 맞추라고 알려야 한다.
test('a pane dropped while hidden is told to reconcile when the shared stream moved on without it', { timeout: 30000 }, async t => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const streams = new Set(), afters = [];
  const server = http.createServer(async (req, res) => {
    if (req.url.startsWith('/api/events')) {
      afters.push(Number(new URL(req.url, 'http://localhost').searchParams.get('after')));
      streams.add(res);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.write(': connected\n\n');
      res.on('close', () => streams.delete(res));
      return;
    }
    if (req.url === '/') { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html>'); return; }
    if (req.url === '/monitor-events-worker.js') {
      // 소식이 없는 창을 떨구는 90초를 기다리지 않도록 시간만 줄여서 준다.
      const source = await fs.readFile(new URL('../public/monitor-events-worker.js', import.meta.url), 'utf8');
      assert.ok(source.includes('>90000') && source.includes(',30000)'), 'the worker still drops silent panes on these timers');
      res.setHeader('Content-Type', 'text/javascript');
      res.end(source.replace('>90000', '>300').replace(',30000)', ',50)'));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await listenSafe(server);
  t.after(() => { for (const s of streams) s.end(); server.closeAllConnections(); server.close(); });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.evaluate(() => {
    window.log = { a: [], b: [] }; window.keep = {};
    for (const name of ['a', 'b']) {
      const { port } = new SharedWorker('/monitor-events-worker.js', { name: 'ade-monitor-events-test' });
      port.onmessage = ({ data }) => log[name].push(data); port.start(); port.postMessage({ type: 'join', after: 0 });
      window[name] = port; keep[name] = setInterval(() => port.postMessage({ type: 'ping' }), 50);
    }
  });
  const push = seq => { for (const s of streams) s.write(`id: ${seq}\ndata: {"seq":${seq},"type":"test"}\n\n`); };
  const got = (name, seq) => page.waitForFunction(([name, seq]) => log[name].some(m => m.type === 'event' && m.id === String(seq)), [name, seq]);
  await page.waitForFunction(() => ['a', 'b'].every(name => log[name].some(m => m.type === 'open')));
  push(5); await got('a', 5); await got('b', 5);
  // a가 숨어 소식을 끊는다. 떨어진 뒤의 이벤트는 b만 받는다.
  await page.evaluate(() => clearInterval(keep.a));
  await new Promise(r => setTimeout(r, 700));
  push(9); await got('b', 9);
  assert.equal(await page.evaluate(() => log.a.some(m => m.type === 'event' && m.id === '9')), false, 'the dropped pane missed the event');
  // b가 떠나 연결이 닫힌 뒤에 a가 돌아온다.
  await page.evaluate(() => { clearInterval(keep.b); b.postMessage({ type: 'leave' }); });
  for (let i = 0; i < 100 && streams.size; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(streams.size, 0);
  await page.evaluate(() => { log.a.length = 0; a.postMessage({ type: 'resume', after: 5 }); });
  await page.waitForFunction(() => log.a.some(m => m.type === 'open'));
  assert.equal(afters.at(-1), 9, 'the stream reopens after the last event the worker saw');
  assert.equal(await page.evaluate(() => log.a.find(m => m.type === 'open').reconcile), true, 'so the returning pane must reload what it missed');
});

// 끊겨 있는 동안 이벤트가 많이 쌓여도(다시 받을 양이 1MB를 넘어도) 관제 화면은 한 번 다시 이어지고 그대로 이어져 있다. 서버가 다시 보내는 도중에 연결을 끊으면 브라우저가 3초마다 다시 붙는다.
test('a monitor that missed more than a megabyte of events reconnects once and stays connected', { timeout: 60000 }, async t => {
  const root = fsSync.realpathSync(fsSync.mkdtempSync(path.join(os.tmpdir(), 'ade-reconnect-')));
  fsSync.mkdirSync(path.join(root, 'projects', 'p'), { recursive: true });
  const browser = await chromium.launch({ headless: true });
  const app = await createApp({projects:fixtureProjects(root), runtime: path.join(root, 'runtime'), port: 0 });
  t.after(async () => { await browser.close(); await app.close(); fsSync.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }); });
  let opens = 0;
  app.server.on('request', request => { if (request.url.startsWith('/api/events')) opens++; });
  const page = await browser.newPage();
  await page.goto(app.url + '/monitor.html');
  for (let i = 0; i < 200 && !opens; i++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(opens, 1, 'the monitor opened its stream');
  await page.waitForTimeout(300);
  app.server.closeAllConnections();
  for (let i = 0; i < 1300; i++) app.store.event('output', { workerId: 'w', projectId: 'p', runId: 'r', delta: '가'.repeat(1500) });
  const before = opens;
  await page.waitForFunction(() => document.querySelector('#connection-text')?.textContent === '재연결 중');
  await page.waitForFunction(() => document.querySelector('#connection-text')?.textContent === '실시간 연결됨', null, { timeout: 20000 });
  await page.waitForTimeout(8000);
  assert.equal(opens - before, 1, 'the stream is opened again once, not every few seconds');
  assert.equal(await page.textContent('#connection-text'), '실시간 연결됨');
});

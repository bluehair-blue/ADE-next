// 끝난 지시·보조 작업의 목록 제자리 유지, 미확인 실패 보존, 재시작 뒤 상태·읽음 표시 유지 검증 (3단계 2열 개편 기준).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Sessions } from '../src/threads.mjs';
import { createApp } from '../src/server.mjs';
import {fixtureProjects} from './fixtures/workspace.mjs';

class MemoryStore extends EventEmitter {
  constructor({ workers = [], tasks = [], sessions = [] } = {}) {
    super();
    this.state = { workers, tasks };
    this.sessions = sessions;
    this.events = [];
    this.saves = 0;
    this.seq = 0;
  }
  event(type, data = {}) {
    const event = { seq: ++this.seq, type, ...data };
    this.events.push(event);
    this.emit('event', event);
    return event;
  }
  saveSessions() { this.saves++; }
  task(id) { return this.state.tasks.find(task => task.id === id); }
}

const director = { id: 'main', projectId: 'p', role: 'main', provider: 'gpt', model: 'gpt-6-astra', status: 'running', runId: 'r1' };

function setup(t, options = {}) {
  const store = new MemoryStore({ workers: [structuredClone(director)], ...options });
  const sessions = new Sessions({ store, ...options.sessionOptions });
  t.after(() => sessions.close());
  const task = (id, extra = {}) => {
    const value = {
      id,
      projectId: 'p',
      ownerId: 'main',
      workerId: 'w-' + id,
      parentRunId: 'r1',
      kind: 'task',
      title: '작업 ' + id,
      attention: 'normal',
      provider: 'gemini',
      model: 'gemini-4-argon',
      status: 'running',
      createdAt: '2026-11-11T00:00:00.000Z',
      ...extra,
    };
    const index = store.state.tasks.findIndex(item => item.id === id);
    if (index < 0) store.state.tasks.push(value);
    else store.state.tasks[index] = value;
    if (!store.state.workers.some(worker => worker.id === value.workerId)) {
      store.state.workers.push({ id: value.workerId, projectId: 'p', role: 'worker', provider: 'gemini', status: 'running', taskId: id });
    }
    store.event('task_status', { projectId: 'p', workerId: value.workerId, ownerId: 'main', task: { ...value } });
    return value;
  };
  const main = (type, data = {}) => store.event(type, { workerId: 'main', projectId: 'p', runId: 'r1', ...data });
  return { store, sessions, task, main };
}

test('ended sessions trim oldest first in memory whether they failed or completed', t => {
  const { sessions, task, main } = setup(t, { sessionOptions: { keepEnded: 3 } });
  main('run_started');
  task('bad');
  task('bad', { status: 'failed', error: 'x', finishedAt: '2026-11-11T00:00:01.000Z' });
  task('seen');
  task('seen', { status: 'failed', error: 'y', finishedAt: '2026-11-11T00:00:02.000Z' });
  for (let i = 0; i < 6; i++) {
    task('e' + i);
    task('e' + i, { status: 'completed', finishedAt: `2026-11-11T00:1${i}:00.000Z` });
  }
  const ids = sessions.list().map(s => s.id);
  assert.equal(ids.includes('task:bad'), false, 'an old failure trims like any other ended session');
  assert.equal(ids.includes('task:seen'), false);
  assert.deepEqual(ids.filter(id => id.startsWith('task:e')).sort(), ['task:e3', 'task:e4', 'task:e5']);
});

test('what a restart cuts off ends as failed and finished records stay untouched', t => {
  const saved = () => [
    { id: 'task:old-fail', kind: 'task', projectId: 'p', workerId: 'w1', taskId: 'f', parentId: null, purpose: '예전 실패', attention: 'normal', status: 'failed', error: 'x', endedAt: '2026-11-10T00:00:00.000Z', seq: 2 },
    { id: 'task:cut', kind: 'task', projectId: 'p', workerId: 'w2', taskId: 'cut', parentId: null, purpose: '끊긴 작업', attention: 'normal', status: 'running', seq: 1 },
  ];
  const store = new MemoryStore({ sessions: saved(), tasks: [{ id: 'cut', status: 'interrupted' }] });
  const first = new Sessions({ store });
  t.after(() => first.close());
  assert.equal(first.get('task:old-fail').status, 'failed');
  assert.equal(first.get('task:cut').status, 'failed');
  assert.equal(store.saves, 1);
});

async function server(t, root = fs.mkdtempSync(path.join(os.tmpdir(), 'ade-threads-cleanup-'))) {
  fs.mkdirSync(path.join(root, 'projects', 'fixture'), { recursive: true });
  const app = await createApp({projects:fixtureProjects(root), runtime: path.join(root, 'runtime'), port: 0 });
  app.workers.providers = ['gpt', 'gemini', 'claude'].map(id => ({ id, label: id.toUpperCase(), name: id.toUpperCase(), available: true, model: id + '-default' }));
  app.workers.refresh = async () => app.workers.providers;
  const runs = [];
  app.workers.run = async (id, message, { runId, taskId } = {}) => {
    const w = app.workers.get(id);
    runs.push({ id, runId, taskId });
    app.workers.update(w, { status: 'starting', output: '', error: null, runId, taskId });
    app.store.event('user_message', { workerId: w.id, projectId: w.projectId, runId, taskId, text: message });
    app.workers.applyExecutionEvent(w, {}, { type: 'run_started', runId });
    return w;
  };
  const call = async (route, body) => {
    const response = await fetch(app.url + route, body === undefined ? undefined : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  return { app, root, runs, call, projectId: app.library.list()[0].id };
}

const until = async check => {
  for (let i = 0; i < 300; i++) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('timed out');
};

test('finished instructions and helper tasks stay in /api/threads in place, and read marks & interrupted failures persist across restart', async t => {
  let s = await server(t);
  t.after(async () => {
    await s.app.close().catch(() => {});
    fs.rmSync(s.root, { recursive: true, force: true });
  });

  // 첫 번째 지시(완료 + 읽음 표시)와 두 번째 지시(보조 작업 완료·실패·중단)
  const main = await s.app.team.main(s.projectId, 'gpt');
  s.app.workers.update(main, { status: 'running', runId: 'dir-done' });
  s.app.store.event('run_started', { workerId: main.id, projectId: s.projectId, runId: 'dir-done' });
  s.app.store.event('user_message', { workerId: main.id, projectId: s.projectId, runId: 'dir-done', text: '먼저 끝나는 지시' });
  s.app.workers.applyExecutionEvent(main, {}, { type: 'run_finished', runId: 'dir-done', text: '첫 지시 완료 응답' });

  const doneId = `run:${main.id}:dir-done`;
  let listed = (await s.call('/api/threads')).body;
  assert.equal(listed.threads[0].id, doneId);
  assert.equal(listed.threads[0].unread, true);
  await s.call(`/api/threads/${encodeURIComponent(doneId)}/read`, {});
  listed = (await s.call('/api/threads')).body;
  assert.equal(listed.threads[0].unread, false, 'POST /api/threads/:id/read clears unread');

  // 두 번째 지시에서 보조 작업 3건 위임
  await new Promise(resolve => setTimeout(resolve, 15));
  s.app.workers.update(main, { status: 'running', runId: 'dir-live' });
  s.app.store.event('run_started', { workerId: main.id, projectId: s.projectId, runId: 'dir-live' });
  s.app.store.event('user_message', { workerId: main.id, projectId: s.projectId, runId: 'dir-live', text: '세 가지를 점검해 줘' });
  const pending = s.app.team.request(main.id, 'delegate_tasks', {
    tasks: ['끝나는 작업', '실패하는 작업', '끊기는 작업'].map(title => ({ provider: 'gemini', instruction: title + ' 지시', title })),
  });
  pending.catch(() => {});
  await until(() => s.runs.length === 3);

  s.app.workers.applyExecutionEvent(s.app.workers.get(s.runs[0].id), {}, { type: 'run_finished', runId: s.runs[0].runId, text: '점검 완료' });
  s.app.workers.applyExecutionEvent(s.app.workers.get(s.runs[1].id), { reject() {}, resolve() {} }, { type: 'run_failed', runId: s.runs[1].runId, error: 'Claude 로그인 필요' });
  await until(() => {
    const thread = s.app.store.db.childRunRows(`run:${main.id}:dir-live`);
    return thread.filter(r => r.ended_at).length === 2;
  });

  // 서버 재시작 뒤에도 끝난 첫 지시는 제자리에 읽음 상태로 남고, 끊긴 두 번째 지시와 보조 작업은 실패·미확인으로 남는다.
  await s.app.close();
  const root = s.root;
  s = await server(t, root);

  const after = (await s.call('/api/threads')).body;
  assert.deepEqual(after.threads.map(th => th.id), [`run:${main.id}:dir-live`, doneId]);
  assert.equal(after.threads[1].unread, false, 'read mark persisted across restart');
  assert.equal(after.threads[0].status, 'failed');
  assert.equal(after.threads[0].hasFailure, true);
  assert.equal(after.threads[0].unread, true);
  const byTitle = Object.fromEntries(after.threads[0].children.map(c => [c.title, c]));
  assert.equal(byTitle['끝나는 작업'].status, 'completed');
  assert.equal(byTitle['실패하는 작업'].status, 'failed');
  assert.equal(byTitle['실패하는 작업'].error, 'Claude 로그인 필요');
  assert.equal(byTitle['끊기는 작업'].status, 'failed');
  assert.match(byTitle['끊기는 작업'].error, /중단/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { Store } from './fixtures/closing-store.mjs';
import { Library, resolveInside } from '../src/library.mjs';
import { Artifacts } from '../src/artifacts.mjs';
import { Workers } from '../src/workers.mjs';
import { createApp } from '../src/server.mjs';
import {fixtureProjects} from './fixtures/workspace.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ade-core-'));
  const runtime = path.join(root, 'runtime');
  const store = new Store(runtime), library = new Library(fixtureProjects(root), store);
  const project = library.add({ name: 'First' }), second = library.add({ name: 'Second' });
  const artifacts = new Artifacts({ library, store });
  const workers = new Workers({ store, library, artifacts, runtimeDir: runtime });
  workers.providers = [{ id: 'stub', label: 'Stub', model: 'test', available: true }];
  t.after(() => { artifacts.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, runtime, store, library, project, second, artifacts, workers };
}

test('moving a project preserves artifact links and merges IDs issued under both roots', t => {
  const { project, artifacts, store } = fixture(t);
  fs.writeFileSync(path.join(project.path, 'result.txt'), 'complete');
  const original = artifacts.register(project.id, 'result.txt', 'writer');
  const moved = project.path + '-moved';
  fs.renameSync(project.path, moved);
  project.path = moved;
  assert.equal(artifacts.register(project.id, 'result.txt').id, original.id);
  store.state.artifacts.push({ ...original, id: 'interim-id' });
  for (let i = 0; i < 2; i++) artifacts.restore();
  assert.equal(store.state.artifacts.length, 1);
  for (const id of [original.id, 'interim-id']) {
    const { artifact, file } = artifacts.get(id);
    assert.equal(file, path.join(moved, 'result.txt'));
    assert.equal(artifact.id, original.id);
    assert.equal(artifact.workerId, 'writer');
  }
});

test('store recovery preserves completed work and interrupts only active states', t => {
  const { runtime, store } = fixture(t);
  store.state.workers = ['running', 'starting', 'cancelling', 'completed', 'idle', 'failed', 'waiting_tool'].map((status, i) => ({ id: String(i), status, output: `saved-${i}`, sessionFile: `session-${i}` }));
  store.event('output', { workerId: '0', text: 'persistent history' }); store.save();
  const recovered = new Store(runtime);
  assert.deepEqual(recovered.state.workers.map(w => w.status), ['interrupted', 'interrupted', 'interrupted', 'completed', 'idle', 'failed', 'interrupted']);
  assert.equal(recovered.state.workers[3].output, 'saved-3');
  assert.equal(recovered.state.workers[0].sessionFile, 'session-0');
  assert.equal(recovered.history({ workerId: '0' })[0].text, 'persistent history');
  assert.equal(recovered.event('next').seq, store.seq + 1);
  assert.ok(new Store(runtime).history().some(e => e.type === 'next'), 'an event written after a restart survives the next restart');
});

test('persisted history includes older events while recent replay stays bounded and sequence advances', t => {
  const { store, runtime } = fixture(t);
  const first = store.event('old', { workerId: 'old-worker', projectId: 'old-project' });
  for (let i = 0; i < 2505; i++) store.event('newer', { workerId: 'new-worker', projectId: 'new-project', index: i });
  assert.equal(store.history().length, 2500);
  assert.deepEqual(store.history({ workerId: 'old-worker', projectId: 'old-project' }), [first]);
  const before = store.seq;
  assert.equal(store.historyPage().events.at(-1).seq, before);
  assert.equal(store.seq, before);
  const recovered = new Store(runtime);
  const latest = recovered.event('latest', { workerId: 'new-worker' });
  assert.equal(latest.seq, before + 1);
  assert.deepEqual(recovered.history({ after: before }), [latest]);
  assert.equal(recovered.history({ workerId: 'old-worker' }).find(e => e.id === first.id).seq, first.seq);
});

test('library rejects lexical traversal and junction escapes including nonexistent children', t => {
  const { root, project, library, store } = fixture(t);
  const external = fs.mkdtempSync(path.join(os.tmpdir(), 'ade-outside-'));
  const junction = path.join(project.path, 'escape');
  t.after(() => fs.rmSync(external, { recursive: true, force: true }));
  fs.writeFileSync(path.join(external, 'secret.txt'), 'outside');
  fs.symlinkSync(external, junction, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => resolveInside(project.path, '../Second'));
  assert.throws(() => resolveInside(project.path, 'escape/secret.txt'));
  assert.throws(() => resolveInside(project.path, 'escape/new/deep.txt'));
  assert.throws(() => library.add({ name: 'Escape', relative: '../outside' }));
  assert.equal(resolveInside(root, 'projects/First/new/deep.txt'), path.join(project.path, 'new/deep.txt'));
  store.state.projects.push({ id: 'external', name: 'External', path: external }, { id: 'junction', name: 'Junction', path: junction }, { id: 'file', name: 'File', path: path.join(external, 'secret.txt') });
  library.refresh();
  assert.deepEqual(library.list().map(p => p.id).sort(), [project.id, store.state.projects.find(p => p.name === 'Second').id].sort());
  const reloaded = new Store(store.root);
  assert.equal(reloaded.state.projects.length, 2);
  assert.equal(reloaded.state.projects.find(p => p.id === project.id).name, 'First');
});

test('worker messages queue without starting a model, deliver to active peers, and reject cross-project senders', async t => {
  const { workers, project, second, store } = fixture(t);
  const a = await workers.create({ projectId: project.id, provider: 'stub' });
  const b = await workers.create({ projectId: project.id, provider: 'stub' });
  const other = await workers.create({ projectId: second.id, provider: 'stub' });
  workers.ensure = async () => { throw new Error('An idle message must not start a child'); };
  const queued = workers.message({ from: a.id, to: b.id, text: 'queued' });
  assert.equal(queued.queued, true);
  assert.deepEqual(b.inbox, [{ id: queued.id, from: a.id, text: 'queued' }]);
  assert.equal(workers.children.size, 0);
  const messages = []; b.status = 'running';
  workers.children.set(b.id, { transport: { send: message => messages.push(message) } });
  const submitted = workers.message({ from: a.id, to: b.id, text: 'live' });
  assert.equal(submitted.submitted, true); assert.equal(submitted.delivered, false);
  assert.deepEqual(messages, [{ type: 'message', messageId: submitted.id, message: `[${a.id}] live` }]);
  assert.equal(b.inbox.length, 2);
  assert.throws(() => workers.message({ from: other.id, to: b.id, text: 'wrong project' }));
  assert.equal(store.state.messages.length, 2);
});

test('cancel sends only to the selected independent worker', async t => {
  const { workers, project } = fixture(t);
  const a = await workers.create({ projectId: project.id, provider: 'stub' });
  const b = await workers.create({ projectId: project.id, provider: 'stub' });
  const messagesA = [], messagesB = [];
  a.status = b.status = 'running';
  workers.children.set(a.id, { transport: { forceStop() {}, send: message => messagesA.push(message) } });
  workers.children.set(b.id, { transport: { forceStop() {}, send: message => messagesB.push(message) } });
  await workers.cancel(a.id);
  assert.deepEqual(messagesA, [{ type: 'cancel' }]); assert.deepEqual(messagesB, []);
  assert.equal(a.status, 'cancelling'); assert.equal(b.status, 'running');
  assert.equal(workers.children.get(b.id).stopping, undefined);
});

test('messages survive busy-to-idle races until exact child acknowledgement; native sessions persist early', async t => {
  const { workers, project, store } = fixture(t);
  const originalFork = childProcess.fork, sent = [];
  const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.exitCode = null;
  child.send = message => {
    sent.push(message);
    if (message.type === 'message') {
      assert.ok(store.db.rows('workers')[0].inbox.some(item => item.id === message.messageId), 'persist before submitting');
    }
    if (message.type === 'init') queueMicrotask(() => child.emit('message', { type: 'ready' }));
  };
  childProcess.fork = () => child; syncBuiltinESMExports();
  t.after(() => { childProcess.fork = originalFork; syncBuiltinESMExports(); });
  const worker = await workers.create({ projectId: project.id, provider: 'stub' });
  await workers.ensure(worker);
  assert.deepEqual(sent[0].config.peers, [], 'a worker is not its own peer');
  const event = value => child.emit('message', { type: 'event', event: value });
  worker.status = 'running';
  const first = workers.message({ to: worker.id, text: 'race message' });
  assert.equal(first.submitted, true); assert.equal(first.delivered, false);
  event({ type: 'run_finished', text: 'completed before IPC arrived' });
  event({ type: 'message_queued', messageId: first.id });
  assert.equal(worker.inbox[0].id, first.id);
  const second = workers.message({ to: worker.id, text: 'next message' });
  event({ type: 'message_received', messageId: 'unknown-id' });
  assert.equal(worker.inbox.length, 2);
  event({ type: 'message_received', messageId: first.id });
  assert.deepEqual(worker.inbox.map(item => item.id), [second.id]);
  event({ type: 'message_received', messageId: first.id });
  assert.equal(worker.inbox.length, 1, 'duplicate acknowledgement is harmless');
  event({ type: 'native_session', nativeSessionId: 'official-session' });
  event({ type: 'run_failed', error: 'first turn error' });
  const recovered = new Store(store.root);
  assert.equal(recovered.state.workers[0].nativeSessionId, 'official-session');
  assert.deepEqual(recovered.state.workers[0].inbox.map(item => item.id), [second.id]);
  // Claude Code를 실행하는 연결의 워커는 실행 중에 메시지를 받지 못하므로 다음 차례로 미룬다.
  workers.providers.push({ id: 'claude-cli', label: 'Claude CLI', model: 'test', available: true, transport: 'official-claude-cli' });
  worker.status = 'running'; worker.provider = 'claude-cli';
  const count = sent.length;
  const claude = workers.message({ to: worker.id, text: 'Claude next turn' });
  assert.equal(claude.queued, true); assert.equal(claude.submitted, false); assert.equal(sent.length, count);
});

test('successful write tool publishes artifact immediately with project and worker ownership', async t => {
  const { workers, project, second, artifacts, store } = fixture(t);
  const originalFork = childProcess.fork;
  const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.exitCode = null;
  child.send = message => { if (message.type === 'init') queueMicrotask(() => child.emit('message', { type: 'ready', sessionFile: 'stub.session', systemPrompt: '' })); };
  childProcess.fork = () => child; syncBuiltinESMExports();
  t.after(() => { childProcess.fork = originalFork; syncBuiltinESMExports(); });
  const worker = await workers.create({ projectId: project.id, provider: 'stub' });
  await workers.ensure(worker);
  const event = value => child.emit('message', { type: 'event', event: value });
  event({ type: 'tool_start', name: 'write', toolCallId: 'write-1', args: { path: 'result.txt' } });
  fs.writeFileSync(path.join(project.path, 'result.txt'), 'complete');
  event({ type: 'tool_end', toolCallId: 'write-1', isError: false });
  const published = store.history().find(e => e.type === 'artifact');
  assert.ok(published); assert.equal(published.workerId, worker.id); assert.equal(published.projectId, project.id);
  assert.equal(published.artifact.path, 'result.txt'); assert.equal(worker.editingFile, undefined);
  assert.equal(store.state.artifacts.length, 1);
  fs.writeFileSync(path.join(second.path, 'elsewhere.txt'), 'other');
  assert.throws(() => artifacts.register(project.id, path.join(second.path, 'elsewhere.txt'), worker.id));
  fs.writeFileSync(path.join(project.path, '.env'), 'secret');
  assert.equal(artifacts.register(project.id, '.env', worker.id), null);
  worker.status = 'running';
  child.emit('exit', 1);
  assert.equal(worker.status, 'failed');
});

test('artifacts use same-origin text routes and actual visual preview MIME types', async t => {
  const { artifacts, project } = fixture(t);
  await artifacts.initialize();
  for (const extension of ['txt','md','json','csv','js','mjs','ts','tsx','jsx','css','py','ps1']) {
    const name = 'source.' + extension;
    fs.writeFileSync(path.join(project.path, name), 'example');
    const artifact = artifacts.register(project.id, name, 'writer');
    assert.equal(artifact.kind, 'text', extension);
    assert.equal(artifact.previewUrl, undefined, extension);
    assert.equal(artifact.url, '/api/artifacts/' + artifact.id, extension);
  }
  for (const [extension, kind, mime] of [
    ['html','program','text/html'], ['png','image','image/png'], ['avif','image','image/avif'],
    ['pdf','pdf','application/pdf'], ['mp3','audio','audio/mpeg'], ['wav','audio','audio/wav'],
    ['mp4','video','video/mp4'], ['webm','video','video/webm'],
  ]) {
    const name = 'visual.' + extension;
    fs.writeFileSync(path.join(project.path, name), 'preview transport test');
    const artifact = artifacts.register(project.id, name, 'writer');
    assert.equal(artifact.kind, kind, extension);
    assert.match(artifact.previewUrl, /^http:\/\/127\.0\.0\.1:\d+\/p\//, extension);
    assert.equal(artifact.url, artifact.previewUrl, extension);
    const response = await fetch(artifact.previewUrl);
    assert.equal(response.status, 200, extension);
    assert.equal(response.headers.get('content-type'), mime, extension);
    assert.equal(await response.text(), 'preview transport test');
  }
});

test('HTTP rejects remote Host/Origin, non-JSON mutations and escaping project paths', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ade-http-'));
  const runtime = path.join(root, 'runtime');
  const refresh = Workers.prototype.refresh;
  Workers.prototype.refresh = async function () { this.providers = []; return []; };
  let app;
  try { app = await createApp({projects:fixtureProjects(root), runtime: path.join(runtime, 'http'), port: 0 }); }
  finally { Workers.prototype.refresh = refresh; }
  t.after(async () => { await app.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const request = (route, headers = {}, method = 'GET', body) => new Promise((resolve, reject) => {
    const req = http.request(app.url + route, { headers, method }, res => { let text = ''; res.on('data', chunk => text += chunk); res.on('end', () => resolve({ status: res.statusCode, text, headers: res.headers })); });
    req.on('error', reject); req.end(body);
  });
  assert.equal((await request('/api/health')).status, 200);
  const historic = app.store.event('historic', { workerId: 'historic-worker' });
  for (let i = 0; i < 2501; i++) app.store.event('later');
  const history = await request('/api/history?workerId=historic-worker');
  assert.equal(history.status, 200);
  assert.deepEqual(JSON.parse(history.text), [historic]);
  assert.equal(history.headers['x-ade-history-has-more'], 'false');
  const recent = await request('/api/history');
  assert.equal(JSON.parse(recent.text).length, 2500);
  assert.equal(recent.headers['x-ade-history-has-more'], 'true');
  const older = await request('/api/history?beforeSeq='+recent.headers['x-ade-history-before-seq']);
  assert.ok(JSON.parse(older.text).some(event=>event.id===historic.id));
  assert.match(recent.headers.link, /download=1/);
  assert.equal((await request('/api/state', { Host: 'attacker.example' })).status, 403);
  assert.equal((await request('/api/state', { Origin: 'https://attacker.example' })).status, 403);
  assert.equal((await request('/api/projects', {}, 'POST', '{}')).status, 415);
  assert.equal((await request('/api/projects', { 'Content-Type': 'application/json' }, 'POST', JSON.stringify({ name: 'Escape', relative: '../outside' }))).status, 400);
  assert.ok([400, 404].includes((await request('/..%5csrc%5cserver.mjs')).status));
  // ADE는 보기만 하는 화면이다. 브라우저가 쓰던 지시·중지·도구 실행 경로는 없어졌고, 부르면 아무 일도 하지 않고 안내를 돌려준다.
  const invoked = [];
  app.workers.run = async id => { invoked.push(id); return { id }; };
  app.workers.cancel = async id => { invoked.push('cancel ' + id); return {}; };
  app.workers.tool = async id => { invoked.push('tool ' + id); return {}; };
  const json = { 'Content-Type': 'application/json' };
  for (const [route, body] of [['/api/broadcast', { workerIds: ['A', 'B'], message: 'test' }], ['/api/workers', { projectId: 'p', provider: 'gpt' }], ['/api/workers/A/run', { message: 'test' }], ['/api/workers/A/cancel', {}], ['/api/workers/A/capabilities', {}], ['/api/message', { from: 'user', to: 'A', text: 'test' }], ['/api/tools', { workerId: 'A', name: 'terminal', args: { command: 'dir' } }], ['/api/team/main', { projectId: 'p', provider: 'gpt' }], ['/api/tasks/t1/message', { text: 'test' }], ['/api/tasks/t1/replace', { message: 'test' }], ['/api/tasks/t1/cancel', {}], ['/api/triad/action', { tool: 'consult' }]]) {
    const gone = await request(route, json, 'POST', JSON.stringify(body));
    assert.equal(gone.status, 410, route); assert.match(JSON.parse(gone.text).error, /Pi 콘솔/, route);
  }
  assert.equal((await request('/api/triad/workspace?projectId=p')).status, 410);
  assert.deepEqual(invoked, [], 'nothing was started, stopped or run');
  const health = JSON.parse((await request('/api/health')).text); assert.equal(health.readOnly, 1); assert.equal(health.splitWorkspace, undefined);
  // 조회는 그대로 된다.
  assert.equal((await request('/api/tasks')).status, 200); assert.equal((await request('/api/threads')).status, 200);
  // 구 화면만 쓰던 경로는 없다.
  assert.equal((await request('/api/work-sessions')).status, 404);
  for (const gone of ['/api/work-sessions/display', '/api/work-sessions/opened', '/api/work-sessions/closed', '/api/sessions/seen']) assert.equal((await request(gone, { 'content-type': 'application/json' }, 'POST', '{}')).status, 404, gone);
});

test('a saved worker whose connection is gone from the settings stops with the name, and no connection at all stops the main worker',async t=>{
 const {workers,project,store}=fixture(t);
 const w={id:'old-worker',projectId:project.id,name:'Old',provider:'renamed',model:'m',role:'worker',status:'idle',output:''};store.state.workers.push(w);
 await assert.rejects(()=>workers.ensure(w),/renamed 연결이 없습니다/);
 workers.providers=[];
 await assert.rejects(()=>workers.create({projectId:project.id}),/쓸 수 있는 연결이 없습니다/);
});

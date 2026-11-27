// 2026-11-26 Pi 세션에서 찾은 결함(지인 배포 8단계)의 검사: 저널 정리, 동료 목록, 결과물 되살리기, 스스로 닫은 연결의 기록.
// 프로젝트 분류의 쌍점 접두는 project-router.test.mjs에 있다.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { Workers } from '../src/workers.mjs';
import { createApp } from '../src/server.mjs';
import { connectPiMonitor } from '../src/pi-monitor-client.mjs';
import { spawnSync } from 'node:child_process';
import { fixtureProjects } from './fixtures/workspace.mjs';

const tick = () => new Promise(resolve => setTimeout(resolve, 10));
async function until(check, ms = 5000) { const deadline = Date.now() + ms; while (!check() && Date.now() < deadline) await tick(); return check(); }

async function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ade-session-defects-'));
  fs.mkdirSync(path.join(root, 'projects', 'example'), { recursive: true });
  const runtime = path.join(root, 'runtime');
  const originalRefresh = Workers.prototype.refresh;
  Workers.prototype.refresh = async function () { this.providers = [{ id: 'gpt', label: 'GPT', model: 'test-model', available: true }]; return this.providers; };
  const apps = [], monitors = [];
  const open = async () => { const app = await createApp({ projects: fixtureProjects(root), runtime, port: 0 }); apps.push(app); return app; };
  const connect = async (app, options = {}) => { const monitor = await connectPiMonitor({ runtimeDir: runtime, server: app.url, projectId: app.library.list()[0].id, thinkingLevel: 'off', ...options }); monitors.push(monitor); return monitor; };
  t.after(async () => {
    for (const monitor of monitors) await monitor.close().catch(() => {});
    for (const app of apps) await app.close().catch(() => {});
    Workers.prototype.refresh = originalRefresh;
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, runtime, open, connect };
}

function debugRecords(runtime) {
  const records = [], walk = dir => { for (const entry of fs.readdirSync(dir, { withFileTypes: true })) { const full = path.join(dir, entry.name); if (entry.isDirectory()) walk(full); else if (entry.name.endsWith('.jsonl')) for (const line of fs.readFileSync(full, 'utf8').split('\n')) { if (!line.trim()) continue; try { records.push(JSON.parse(line)); } catch {} } } };
  if (fs.existsSync(path.join(runtime, 'debug'))) walk(path.join(runtime, 'debug'));
  return records;
}

test('a finished journal is removed on close, an unsent one stays, and a new connection removes only finished old journals', async t => {
  const { runtime, open, connect } = await workspace(t);
  const app = await open();
  const first = await connect(app);
  const folder = path.join(runtime, 'pi', first.workerId);
  await first.event({ type: 'session_ready', sessionFile: 'first.jsonl', systemPrompt: 'prompt' });
  await first.event({ type: 'run_started', runId: 'r1' });
  await first.event({ type: 'run_finished', runId: 'r1', text: 'done' });
  assert.ok(fs.readdirSync(folder).some(name => name.endsWith('.jsonl')), 'the journal exists while the connection lives');
  await first.close();
  assert.deepEqual(fs.readdirSync(folder).filter(name => name.startsWith('telemetry-')), [], 'all sent: journal and checkpoint are gone');

  // 이벤트를 받지 못하는 연결을 덜 보낸 채 닫는다.
  const offline = await connect(app, { fetchImpl: (url, options) => String(url).endsWith('/event') ? Promise.reject(Object.assign(new Error('offline'), { code: 'ECONNREFUSED' })) : fetch(url, options) });
  await offline.event({ type: 'run_started', runId: 'r2' });
  await offline.close();
  const unsent = fs.readdirSync(folder).filter(name => name.startsWith('telemetry-') && !name.includes('.rejected.'));
  assert.equal(unsent.length, 2, 'unsent journal and its checkpoint stay');

  // 옛 연결이 다 보내고 끝난 저널(서버가 꺼져 닫기 전에 끝난 경우)을 하나 더 둔다. 체크포인트보다 긴 저널도 하나 둔다.
  const line = JSON.stringify({ type: 'output' }) + '\n';
  const finished = (name, extra = '') => { fs.writeFileSync(path.join(folder, `telemetry-${name}.jsonl`), line + extra); fs.writeFileSync(path.join(folder, `telemetry-${name}.json`), JSON.stringify({ format: 'ade-telemetry-journal-v1', journal: `telemetry-${name}.jsonl`, readOffset: line.length, writeOffset: line.length, pendingEvents: 0 })); };
  finished('old-done'); finished('old-longer', line); fs.writeFileSync(path.join(folder, 'telemetry-old.rejected.jsonl'), line);
  const second = await connect(app);
  const left = fs.readdirSync(folder).filter(name => name.startsWith('telemetry-'));
  assert.ok(!left.some(name => name.includes('old-done')), 'finished old journal removed when a new connection starts');
  assert.ok(left.includes('telemetry-old-longer.jsonl') && left.includes('telemetry-old.rejected.jsonl') && unsent.every(name => left.includes(name)), 'unsent, longer-than-checkpoint and rejected-event files are kept');
  await second.close();
});

test('peers exclude the worker itself and finished or disconnected workers, and changes reach the live console', async t => {
  const { open, connect } = await workspace(t);
  const app = await open();
  const projectId = app.library.list()[0].id;
  const oldMain = await connect(app);
  await oldMain.event({ type: 'run_started', runId: 'old' }); await oldMain.event({ type: 'run_finished', runId: 'old', text: 'old work' });
  await oldMain.close();
  const finishedWorker = await app.workers.create({ projectId, provider: 'gpt', name: 'Finished delegate' });
  app.workers.update(finishedWorker, { status: 'completed' });
  const commands = [];
  const console2 = await connect(app, { surfaceId: 'second', onCommand: command => commands.push(command) });
  assert.deepEqual(console2.peers, [], 'new main sees neither itself, the disconnected old main nor the finished delegate');
  const delegate = await app.workers.create({ projectId, provider: 'gpt', name: 'Live delegate' });
  const contexts = () => commands.filter(command => command.type === 'context');
  assert.ok(await until(() => contexts().some(command => command.peers.some(peer => peer.id === delegate.id))), 'a started delegate is announced');
  assert.ok(contexts().every(command => command.peers.every(peer => peer.id !== console2.workerId)), 'the console is never its own peer');
  app.workers.update(delegate, { status: 'completed' });
  assert.ok(await until(() => contexts().at(-1)?.peers.length === 0), 'a finished delegate leaves the list');
  // 두 번째 Pi 콘솔: 붙으면 알리고, 끝난 실행 뒤에도 연결돼 있으면 동료이며, 닫으면 빠진다.
  const console3 = await connect(app, { surfaceId: 'third' });
  assert.deepEqual(console3.peers.map(peer => peer.id), [console2.workerId]);
  assert.ok(await until(() => contexts().at(-1)?.peers.some(peer => peer.id === console3.workerId)), 'a newly attached console is announced');
  await console3.event({ type: 'run_started', runId: 'r3' }); await console3.event({ type: 'run_finished', runId: 'r3', text: 'ok' });
  assert.equal(app.workers.get(console3.workerId).status, 'completed');
  assert.deepEqual(app.workers.peers(projectId, console2.workerId).map(peer => peer.id), [console3.workerId], 'a connected console stays a peer after its run finishes');
  await console3.close();
  assert.ok(await until(() => contexts().at(-1)?.peers.length === 0), 'a closed console leaves the list');
  assert.equal(app.workers.get(oldMain.workerId).externalConnected, false);
});

test('restoring saved artifacts emits no artifact events and keeps updatedAt while refreshing size, version and preview', async t => {
  const { root, open } = await workspace(t);
  const file = path.join(root, 'projects', 'example', 'picture.png');
  fs.writeFileSync(file, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  let app = await open();
  const projectId = app.library.list()[0].id;
  const saved = app.artifacts.register(projectId, 'picture.png');
  fs.writeFileSync(path.join(root, 'projects', 'example', 'same.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  const same = app.artifacts.register(projectId, 'same.svg');
  const artifactEvents = () => app.store.db.eventBatch(0, 100000).filter(row => JSON.parse(row.payload_json).type === 'artifact').length;
  assert.equal(artifactEvents(), 2);
  await app.close();
  // 서버가 꺼진 동안 파일이 바뀐다.
  fs.writeFileSync(file, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
  app = await open();
  assert.equal(artifactEvents(), 2, 'no artifact event at startup');
  const unchanged = app.store.state.artifacts.find(entry => entry.id === same.id);
  assert.equal(unchanged.updatedAt, same.updatedAt, 'unchanged file keeps updatedAt');
  assert.ok(unchanged.previewUrl && unchanged.previewUrl !== same.previewUrl && (await fetch(unchanged.previewUrl)).status === 200, 'unchanged file gets a working new preview address');
  const restored = app.store.state.artifacts.find(entry => entry.id === saved.id);
  assert.equal(restored.size, 8); assert.notEqual(restored.version, saved.version);
  assert.equal(restored.updatedAt, saved.updatedAt, 'updatedAt keeps the saved value');
  assert.ok(restored.previewUrl && restored.previewUrl !== saved.previewUrl, 'preview address is issued again');
  assert.equal((await fetch(restored.previewUrl)).status, 200);
});

test('a connection closed on purpose leaves no warning or error on either side', async t => {
  const { runtime, open, connect } = await workspace(t);
  const app = await open();
  const monitor = await connect(app);
  await until(() => monitor.connectionStatus?.receivingCommands);
  await monitor.event({ type: 'run_started', runId: 'r' }); await monitor.event({ type: 'run_finished', runId: 'r', text: 'ok' });
  await monitor.close(); await tick(); await app.close();
  const records = debugRecords(runtime);
  assert.ok(records.some(record => record.event === 'sse.closed' && record.level === 'info'), 'the client records its own close as info');
  assert.ok(records.some(record => record.event === 'http.disconnected' && /\/events$/.test(record.data?.url ?? '') && record.level === 'info'), 'the server records the closed event stream as info');
  assert.deepEqual(records.filter(record => ['warn', 'error'].includes(record.level)).map(record => record.component + ' ' + record.event), []);
});

test('an expired lease and a cut upload are still recorded as error and warning', async t => {
  const { runtime, open, connect } = await workspace(t);
  const app = await open();
  // 닫을 때의 /disconnect가 네트워크 오류로 실패한다. 스스로 닫는 중이어도 중단(AbortError)이 아니므로 오류로 남아야 한다.
  const lost = await connect(app, { fetchImpl: (url, options) => String(url).endsWith('/disconnect') ? Promise.reject(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })) : fetch(url, options) });
  await until(() => lost.connectionStatus?.receivingCommands);
  await app.externalBridge.disconnect(lost.connectionId);
  await until(() => lost.connectionStatus?.reconnectRequired);
  await lost.close();
  // 본문을 보내다 끊긴 요청.
  const port = new URL(app.url).port;
  await new Promise(resolve => { const socket = net.connect(port, '127.0.0.1', () => { socket.write(`POST /api/intake HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"instr`); setTimeout(() => { socket.destroy(); resolve(); }, 100); }); });
  await tick(); await app.close();
  const records = debugRecords(runtime);
  assert.ok(records.some(record => record.event === 'sse.error' && record.level === 'error'), 'an expired lease is an error on the client');
  assert.ok(records.some(record => record.component === 'pi-monitor' && record.event === 'http.error' && record.level === 'error'), 'a failed request while closing is still an error');
  assert.ok(records.some(record => record.event === 'http.disconnected' && !/\/events$/.test(record.data?.url ?? '') && record.level === 'warn'), 'a cut upload is a warning on the server');
});

test('the one-time cleanup lists finished journals and refuses to recycle when live consoles cannot be checked', t => {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'ade-clean-script-')); t.after(() => fs.rmSync(runtime, { recursive: true, force: true }));
  const folder = path.join(runtime, 'pi', 'worker'); fs.mkdirSync(folder, { recursive: true });
  const line = '{"type":"output"}\n';
  fs.writeFileSync(path.join(folder, 'telemetry-a.jsonl'), line);
  fs.writeFileSync(path.join(folder, 'telemetry-a.json'), JSON.stringify({ format: 'ade-telemetry-journal-v1', journal: 'telemetry-a.jsonl', readOffset: line.length, writeOffset: line.length, pendingEvents: 0 }));
  const run = (...args) => spawnSync(process.execPath, [path.join(import.meta.dirname, '..', 'scripts', 'clean-sent-journals.mjs'), runtime, ...args], { encoding: 'utf8' });
  const listed = run();
  assert.equal(listed.status, 0); assert.match(listed.stdout, /전송이 끝난 저널 1개/);
  const refused = run('--recycle');
  assert.equal(refused.status, 2); assert.match(refused.stdout, /--no-live-consoles/);
  assert.deepEqual(fs.readdirSync(folder).sort(), ['telemetry-a.json', 'telemetry-a.jsonl'], 'nothing is removed without knowing the live consoles');
});

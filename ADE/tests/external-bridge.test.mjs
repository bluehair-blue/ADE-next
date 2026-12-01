import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Workers } from '../src/workers.mjs';
import { Team } from '../src/team.mjs';
import { ExternalBridge } from '../src/external-bridge.mjs';
import { createApp } from '../src/server.mjs';
import { connectPiMonitor } from '../src/pi-monitor-client.mjs';
import {fixtureProjects} from './fixtures/workspace.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
test('attach validates thinking levels before acquiring a worker and persists each supported level',async t=>{
 const {bridge,store}=fixture(t);
 for(const thinkingLevel of ['invalid','',null,1])await assert.rejects(bridge.connect({projectId:'p',thinkingLevel}),{status:400});
 assert.equal(store.state.workers.length,0);assert.equal(bridge.connections.size,0);
 for(const thinkingLevel of ['off','minimal','low','medium','high','xhigh','max']){
  const connection=await bridge.connect({projectId:'p',thinkingLevel});assert.equal(connection.worker.thinkingLevel,thinkingLevel);await bridge.disconnect(connection.connectionId);
 }
});
test('more than 128 active requests stay pending without an arbitrary call-count rejection',async t=>{
 const {bridge}=fixture(t),connection=await bridge.connect({projectId:'p'}),releases=[];
 bridge.team.request=()=>new Promise(resolve=>releases.push(resolve));
 const pending=Array.from({length:140},(_,i)=>bridge.request(connection.connectionId,{id:'long-'+i,name:'delegate_tasks',args:{tasks:[]}}));
 await tick();assert.equal(bridge.stats().activeRequests,140);assert.equal(releases.length,140);
 for(const release of releases)release({tasks:[]});await Promise.all(pending);assert.equal(bridge.stats().activeRequests,0);
});
test('bridge stats expose bounded aggregate counts without request results or connection IDs',async t=>{
 const {bridge}=fixture(t),connection=await bridge.connect({projectId:'p'}),c=bridge.get(connection.connectionId);
 for(let i=1;i<=300;i++){bridge.enqueue(c,{type:'context',text:'fixture'});bridge.ingest(c.id,{event:{type:'output',delta:'',sourceEventId:'seq-'+i,sourceEventSeq:i}});}
 const stats=bridge.stats();assert.equal(stats.connections,1);assert.equal(stats.activeRequests,0);assert.equal(stats.eventCacheEntries,256);assert.equal(stats.sourceEventsThrough,300);assert.ok(Object.values(stats).every(value=>typeof value==='number'));assert.doesNotMatch(JSON.stringify(stats),new RegExp(connection.connectionId));
 await bridge.disconnect(c.id);assert.equal(bridge.stats().connections,0);
});
test('external SSE heartbeat survives idle time without command growth and cleans replaced streams',async t=>{
 t.mock.timers.enable({apis:['setInterval']});
 const {bridge}=fixture(t),connection=await bridge.connect({projectId:'p'}),c=bridge.get(connection.connectionId);
 const response=()=>{const res=new EventEmitter();res.frames=[];res.writeHead=()=>{};res.write=data=>{res.frames.push(data);return !res.blockNext;};res.end=()=>{res.writableEnded=true;res.emit('close');};return res;};
 const first=response();bridge.stream(c.id,first,c.seq);const seq=c.seq;
 t.mock.timers.tick(15000);assert.equal(first.frames.filter(f=>f===': heartbeat\n\n').length,1);assert.equal(c.seq,seq);
 first.writableNeedDrain=true;t.mock.timers.tick(45000);assert.equal(first.frames.length,2,'skip heartbeats while socket is backpressured');
 first.writableNeedDrain=false;first.blockNext=true;t.mock.timers.tick(15000);assert.equal(first.frames.length,3);t.mock.timers.tick(45000);assert.equal(first.frames.length,3,'false write result pauses future writes');
 first.blockNext=false;first.emit('drain');t.mock.timers.tick(15000);assert.equal(first.frames.length,4);
 const second=response();bridge.stream(c.id,second,c.seq);assert.equal(first.listenerCount('drain'),0);t.mock.timers.tick(15000);assert.equal(first.frames.length,4);assert.equal(second.frames.length,2);
 await bridge.disconnect(c.id);t.mock.timers.tick(60000);assert.equal(second.frames.length,2);assert.equal(second.listenerCount('drain'),0);assert.equal(c.seq,seq);
});
test('ten thousand ordered telemetry events use scalar high water with no per-delta files',async t=>{
 const {bridge,store}=fixture(t),connection=await bridge.connect({projectId:'p'}),c=bridge.get(connection.connectionId);let outputs=0;
 store.event=type=>{if(type==='output')outputs++;return {id:'fixture'};};
 for(let i=1;i<=10000;i++)bridge.ingest(c.id,{event:{type:'output',delta:'',sourceEventId:'seq-'+i,sourceEventSeq:i}});
 assert.equal(outputs,10000);assert.equal(c.lastSourceEventSeq,10000);assert.ok(c.events.size<=256);assert.equal(fs.readdirSync(path.join(c.directory,'events')).length,0);
 bridge.ingest(c.id,{event:{type:'output',delta:'',sourceEventId:'seq-1',sourceEventSeq:1}});assert.equal(outputs,10000);
 assert.throws(()=>bridge.ingest(c.id,{event:{type:'invalid',sourceEventId:'bad',sourceEventSeq:10001}}),/Unsupported/);
 bridge.ingest(c.id,{event:{type:'output',delta:'',sourceEventId:'after-quarantine',sourceEventSeq:10002}});assert.equal(c.lastSourceEventSeq,10002);
 bridge.ingest(c.id,{event:{type:'output',delta:'',sourceEventId:'legacy'}});bridge.ingest(c.id,{event:{type:'output',delta:'',sourceEventId:'legacy'}});assert.equal(outputs,10002);assert.equal(fs.readdirSync(path.join(c.directory,'events')).length,1);
});
test('request summaries avoid parsing payloads and exact detail rejects foreign paths',async t=>{
 const {bridge,workers}=fixture(t),connection=await bridge.connect({projectId:'p'});const dir=path.join(workers.runtimeDir,'workers',connection.workerId,'requests');fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,'fixture.json'),'payload not parsed by summary');
 const summaries=workers.requests(connection.workerId,{summary:true});assert.equal(summaries[0].id,'fixture');assert.ok(summaries[0].bytes>0);assert.ok(summaries[0].at);
 fs.writeFileSync(path.join(dir,'fixture.json'),JSON.stringify({id:'fixture',payload:{user:'full preserved request'}}));assert.equal(workers.requests(connection.workerId,{id:'fixture'}).payload.user,'full preserved request');assert.throws(()=>workers.requests(connection.workerId,{id:'../fixture'}),/Invalid request id/);
});
test('long-lived bridge bounds memory and replays disk receipts without repeating work',async t=>{
 const {bridge,team,store}=fixture(t),connection=await bridge.connect({projectId:'p'}),c=bridge.get(connection.connectionId);let calls=0,outputs=0;
 team.request=async()=>{calls++;return {output:'complete result '+calls};};
 store.event=(type)=>{if(type==='output')outputs++;return {id:'fixture'};};
 const count=10000;
 for(let i=0;i<count;i++){
  bridge.enqueue(c,{type:'context',text:'command-'+i});
  bridge.ingest(c.id,{event:{type:'output',delta:'',sourceEventId:'event-'+i,sourceEventSeq:i+1}});
  await bridge.request(c.id,{id:'request-'+i,name:'delegate_tasks',args:{index:i}});
  bridge.cancelRequest(c.id,'cancel-'+i);
 }
 assert.ok(c.events.size<=256);assert.equal(c.requests.size,0);
 assert.deepEqual(await bridge.request(c.id,{id:'request-0',name:'delegate_tasks',args:{index:0}}),{output:'complete result 1'});assert.equal(calls,count);
 bridge.ingest(c.id,{event:{type:'output',delta:'',sourceEventId:'event-0',sourceEventSeq:1}});assert.equal(outputs,count);assert.equal(c.lastSourceEventSeq,count);assert.equal(fs.readdirSync(path.join(c.directory,'events')).length,0);
 bridge.ingest(c.id,{event:{type:'output',delta:'',sourceEventId:'legacy'}});bridge.ingest(c.id,{event:{type:'output',delta:'',sourceEventId:'legacy'}});assert.equal(outputs,count+1);assert.equal(fs.readdirSync(path.join(c.directory,'events')).length,1);
 await assert.rejects(bridge.request(c.id,{id:'cancel-0',name:'delegate_tasks'}),{name:'AbortError'});assert.equal(calls,count);
 const response=new EventEmitter();let frames=0,first;response.writeHead=()=>{};response.end=()=>response.emit('close');response.write=data=>{if(data.startsWith('id:')){frames++;first??=data;}return frames!==1;};
 bridge.stream(c.id,response,0);assert.equal(frames,1,'backpressure pauses disk replay');assert.match(first,/command-0|context/);response.emit('drain');while(frames<c.seq)await tick();assert.equal(frames,c.seq);response.end();assert.equal(response.listenerCount('drain'),0);
});
const recordedCommands = c => fs.readdirSync(path.join(c.directory, 'commands')).map(name => JSON.parse(fs.readFileSync(path.join(c.directory, 'commands', name), 'utf8')).message);
const lastCommand = c => JSON.parse(fs.readFileSync(path.join(c.directory, 'commands', c.seq + '.json'), 'utf8')).message;
function fixture(t) {
  const store = new EventEmitter(); store.state = { workers: [], projects: [{ id: 'p', name: 'Project', path: process.cwd() }], tasks: [], artifacts: [], messages: [] }; store.recent = [];
  store.save = () => {}; store.event = (type, data = {}) => { const event = { id: 'event-' + store.recent.length, type, ...data }; store.recent.push(event); store.emit('event', event); return event; };
  const library = { root: process.cwd(), list: () => store.state.projects, get: id => { const project = store.state.projects.find(p => p.id === id); if (!project) throw Error('Unknown project'); return project; } };
  const artifacts = { watch() {}, register() { return null; } };
  const runtimeDir=fs.mkdtempSync(path.join(os.tmpdir(),'ade-external-'));
  const workers = new Workers({ store, library, artifacts, runtimeDir, loadModels: async () => [] });
  workers.providers = ['gpt','gemini'].map(id => ({ id, available: true, model: id + '-model', label: id })); workers.refresh = async () => workers.providers;
  const team = new Team({ store, workers, library }); workers.team = team;
  const bridge = new ExternalBridge({ store, workers, library, team });
  t.after(async () => { team.close(); await bridge.close();fs.rmSync(runtimeDir,{recursive:true,force:true}); });
  return { store, workers, team, bridge, library };
}

test('external attach leases one main and ensure reuses adapter instead of forking', async t => {
  const { bridge, workers, store } = fixture(t);
  const a = await bridge.connect({ projectId: 'p', sessionId: 'session' });
  assert.equal(a.worker.thinkingLevel, 'medium');
  assert.equal(a.worker.role, 'main'); assert.equal(a.worker.externalConnected, true);
  assert.equal((await workers.ensure(a.worker)).external, true);
  assert.equal((await bridge.connect({ projectId: 'p', sessionId: 'session' })).connectionId, a.connectionId);
  await assert.rejects(bridge.connect({ projectId: 'p', provider: 'gemini' }), /이미 연결/);
  assert.equal(store.state.workers.length, 1);
  await bridge.disconnect(a.connectionId);
  assert.equal(a.worker.externalConnected, false);
  await assert.rejects(workers.ensure(a.worker), /Pi/);
});

test('missing project selection returns chooser without mutating workers', async t => {
  const { bridge, store } = fixture(t); store.state.projects.push({ id: 'q', name: 'Second', path: process.cwd() });
  const selection = await bridge.connect(); assert.equal(selection.requiresProject, true); assert.equal(selection.projects.length, 2); assert.equal(store.state.workers.length, 0);
});

test('Pi events use normal worker reducer, persist sessions, deduplicate output and reject stale runs', async t => {
  const { bridge, workers, store } = fixture(t), connection = await bridge.connect({ projectId: 'p' });
  const id = connection.connectionId;
  bridge.ingest(id, { event: { type: 'session_ready', sessionFile: 'pi-session.jsonl', systemPrompt: 'tools only' } });
  bridge.ingest(id, { events: [{ type: 'run_started', runId: 'r1' }, { type: 'user_message', runId: 'r1', text: 'Actual Pi instruction' }] });
  const output = { type: 'output', runId: 'r1', delta: 'hello', sourceEventId: 'once' };
  bridge.ingest(id, { event: output }); bridge.ingest(id, { event: output });
  assert.equal(connection.worker.output, 'hello'); assert.equal(connection.worker.status, 'running');
  bridge.ingest(id, { event: { type: 'run_finished', runId: 'r1', text: 'completed output' } });
  assert.equal(connection.worker.status, 'completed'); assert.equal(connection.worker.sessionFile, 'pi-session.jsonl');
  bridge.ingest(id, { event: { type: 'run_started', runId: 'r2' } });
  assert.throws(() => bridge.ingest(id, { event: { type: 'run_finished', runId: 'r1', text: 'stale' } }), /Stale/);
  assert.equal(connection.worker.output, '');
  assert.ok(store.recent.some(e => e.type === 'user_message' && e.workerId === connection.workerId && e.projectId === 'p'));
});

test('backend run and cancel become external commands; reconnect resumes from cursor', async t => {
  const { bridge, workers } = fixture(t), connection = await bridge.connect({ projectId: 'p' });
  await workers.run(connection.workerId, 'Monitor instruction', { runId: 'r' });
  const c = bridge.get(connection.connectionId); assert.equal(lastCommand(c).type, 'run');
  assert.equal(lastCommand(c).runId, 'r');
  await workers.cancel(connection.workerId); assert.equal(lastCommand(c).type, 'cancel');
  const response = new EventEmitter(); response.frames = []; response.writeHead = () => {}; response.write = data => response.frames.push(data); response.end = () => response.emit('close');
  bridge.stream(connection.connectionId, response, c.seq - 1);
  assert.match(response.frames.join(''), /"type":"cancel"/); assert.doesNotMatch(response.frames.join(''), /"type":"run"/);
  response.end();
  assert.equal(bridge.get(connection.connectionId), c, 'transport loss must retain the same live host lease');
  assert.equal(connection.worker.externalConnected, true);
  assert.equal(workers.children.get(connection.workerId), c.state);
  bridge.ingest(connection.connectionId, { event: { type: 'cancelled', runId: 'r' } });
  assert.equal(connection.worker.status, 'cancelled');
});

test('backend startup clears persisted connection flags even for idle external workers', t => {
  const { workers, store, library } = fixture(t);
  store.state.workers.push({ id: 'prior-pi', projectId: 'p', status: 'idle', external: true, externalConnected: true });
  const recovered = new Workers({ store, library, artifacts: workers.artifacts, runtimeDir: process.cwd() });
  assert.equal(recovered.get('prior-pi').externalConnected, false); assert.equal(recovered.get('prior-pi').status, 'idle');
});

test('abrupt Pi process loss releases its lease without cancelling delegated work', async t => {
  const { bridge, workers } = fixture(t);
  bridge.isAlive = () => false;
  const c = await bridge.connect({ projectId: 'p', pid: 12345 });
  bridge.ingest(c.connectionId, { event: { type: 'run_started', runId: 'r' } });
  let cancelled = 0; workers.cancel = async () => { cancelled++; };
  await bridge.checkConnections();
  assert.equal(bridge.connections.size, 0); assert.equal(c.worker.status, 'interrupted'); assert.equal(c.worker.externalConnected, false); assert.equal(cancelled, 0);
  const restored = await bridge.connect({ projectId: 'p' }); assert.equal(restored.workerId, c.workerId);
});

test('request cancellation arriving before its HTTP request prevents later dispatch', async t => {
  const { bridge, team } = fixture(t), c = await bridge.connect({ projectId: 'p' });
  let calls = 0; team.request = async () => { calls++; return {}; };
  bridge.cancelRequest(c.connectionId, 'race');
  await assert.rejects(bridge.request(c.connectionId, { id: 'race', name: 'delegate_tasks' }), { name: 'AbortError' });
  assert.equal(calls, 0);
});

test('native Pi can read queued messages and acknowledge only injected ids', async t => {
  const { bridge, workers } = fixture(t), c = await bridge.connect({ projectId: 'p' });
  const first = workers.message({ to: c.workerId, text: 'queued one' });
  const second = workers.message({ to: c.workerId, text: 'queued two' });
  const inbox = await bridge.request(c.connectionId, { id: 'inbox', name: 'inbox' });
  assert.deepEqual(inbox.messages.map(m => m.id), [first.id, second.id]);
  await bridge.request(c.connectionId, { id: 'ack', name: 'inbox_ack', args: { ids: [first.id] } });
  assert.deepEqual(c.worker.inbox.map(m => m.id), [second.id]);
});

test('concurrent main requests re-evaluate a different provider instead of returning the first provider', async t => {
  const { team } = fixture(t);
  const [first, second] = await Promise.all([team.main('p', 'gpt'), team.main('p', 'gemini')]);
  assert.equal(first.provider, 'gpt'); assert.equal(second.provider, 'gemini');
});

test('external Team request returns all delegated results and duplicate request id never reruns work', async t => {
  const { bridge, workers, store } = fixture(t), connection = await bridge.connect({ projectId: 'p' }), runs = [];
  workers.run = async (id, instruction, meta) => { const w = workers.get(id); Object.assign(w, { status: 'running', runId: meta.runId }); runs.push({ id, ...meta }); store.event('run_started', { workerId: id, runId: meta.runId, projectId: 'p' }); return w; };
  const body = { id: 'batch', name: 'delegate_tasks', args: { tasks: [{ provider: 'gpt', instruction: 'one' }, { provider: 'gemini', instruction: 'two' }] } };
  const result = bridge.request(connection.connectionId, body), again = bridge.request(connection.connectionId, body);
  assert.equal(result, again);
  await tick(); assert.equal(runs.length, 2); assert.equal(bridge.busy, true);
  for (const run of runs) { workers.get(run.id).status = 'completed'; store.event('run_finished', { workerId: run.id, runId: run.runId, text: run.id + ' output' }); }
  const answer = await result; assert.equal(answer.tasks.length, 2); assert.ok(answer.tasks.every(task => task.status === 'completed'));
  assert.equal(bridge.busy, false); assert.ok(recordedCommands(bridge.get(connection.connectionId)).some(message => message.type === 'team_progress'));
  assert.throws(() => bridge.request(connection.connectionId, { ...body, name: 'team_status' }), /different arguments/);
});

test('detaching Pi preserves delegated work; explicit request cancellation aborts its waiter', async t => {
  const { bridge, workers, team } = fixture(t), connection = await bridge.connect({ projectId: 'p' });
  let cancelled = 0; workers.cancel = async () => { cancelled++; };
  team.request = async (_owner, _name, _args, { signal }) => new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(Object.assign(Error('aborted'), { name: 'AbortError' })), { once: true }));
  const pending = bridge.request(connection.connectionId, { id: 'request', name: 'delegate_tasks' });
  const rejected = assert.rejects(pending, { name: 'AbortError' }); await tick();
  bridge.cancelRequest(connection.connectionId, 'request'); await rejected;
  await bridge.disconnect(connection.connectionId); assert.equal(cancelled, 0);
});

test('actual HTTP bridge connects the Pi client, records native input, streams commands and protects live leases', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ade-external-http-'));
  fs.mkdirSync(path.join(root, 'projects', 'example'), { recursive: true });
  const originalRefresh = Workers.prototype.refresh;
  Workers.prototype.refresh = async function () { this.providers = [{ id: 'gpt', label: 'GPT', model: 'test-model', available: true }]; return this.providers; };
  let app, monitor;
  try {
    app = await createApp({projects:fixtureProjects(root), runtime: path.join(root, 'runtime'), port: 0 });
    const health = await (await fetch(app.url + '/api/health')).json(); assert.equal(health.externalBridge, 1);
    const commands = [];
    monitor = await connectPiMonitor({ runtimeDir: app.workers.runtimeDir, server: app.url, projectId: app.library.list()[0].id, thinkingLevel: 'off', onCommand: command => commands.push(command) });
    assert.equal(monitor.worker.thinkingLevel, 'off');
    await monitor.event({ type: 'session_ready', sessionFile: 'test-session.jsonl', systemPrompt: 'test prompt' });
    await monitor.event({ type: 'run_started', runId: 'native-run' });
    await monitor.event({ type: 'user_message', runId: 'native-run', text: 'Native terminal input' });
    await monitor.event({ type: 'run_finished', runId: 'native-run', text: 'Native result' });
    const state = await (await fetch(app.url + '/api/state')).json();
    assert.equal(state.workers[0].output, 'Native result'); assert.equal(state.workers[0].sessionFile, 'test-session.jsonl');
    assert.equal(state.capabilities.externalBridge, 1);
    assert.equal(state.workers[0].thinkingLevel, 'off');
    const history = await (await fetch(app.url + '/api/history?workerId=' + monitor.workerId)).json();
    assert.ok(history.some(e => e.type === 'user_message' && e.runId === 'native-run'));
    const request = await monitor.request('team_status', {}); assert.deepEqual(request.tasks, []);
    const stop = await fetch(app.url + '/api/service/stop', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(stop.status, 409);
    await app.workers.run(monitor.workerId, 'External command', { runId: 'command-run' });
    const receivedRun = () => commands.some(c => c.type === 'run' && c.runId === 'command-run');
    const deadline = Date.now() + 5000;
    while (!receivedRun() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(receivedRun(), 'Pi should receive the requested run over the HTTP stream');
    await monitor.close(); monitor = null;
    assert.equal(app.workers.get(state.workers[0].id).status, 'interrupted');
  } finally {
    await monitor?.close(); await app?.close(); Workers.prototype.refresh = originalRefresh;
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test('named surfaces lease persistent isolated mains while legacy main coexists',async t=>{
 const {bridge,store,workers}=fixture(t);
 for(const surfaceId of ['', '../bad', null, 'x'.repeat(65)])await assert.rejects(bridge.connect({projectId:'p',surfaceId}),{status:400});
 const left=await bridge.connect({projectId:'p',surfaceId:'left'}),right=await bridge.connect({projectId:'p',surfaceId:'right'}),legacy=await bridge.connect({projectId:'p'});
 assert.equal(new Set([left.workerId,right.workerId,legacy.workerId]).size,3);assert.equal(store.state.projects[0].mainWorkerId,legacy.workerId);
 await assert.rejects(bridge.connect({projectId:'p',surfaceId:'left'}),{status:409});
 store.state.projects.push({id:'q',name:'Other',path:process.cwd()});
 const staged=await bridge.connect({projectId:'q',surfaceId:'left'});assert.notEqual(staged.workerId,left.workerId);assert.equal(workers.get(left.workerId).externalConnected,true);
 workers.update(left.worker,{sessionFile:'left-history.jsonl'});await bridge.disconnect(left.connectionId);
 const resumed=await bridge.connect({projectId:'p',surfaceId:'left'});assert.equal(resumed.workerId,left.workerId);assert.equal(resumed.sessionFile,'left-history.jsonl');assert.equal(right.sessionFile,undefined);
});

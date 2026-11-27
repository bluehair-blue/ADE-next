import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createRequestPacer, installPaceCommand} from '../src/request-pacing.mjs';
const request = {provider: 'google-vertex', model: 'gemini-4-argon'};
function fixture(t, overrides = {}) {
  const runtimeDir = mkdtempSync(join(tmpdir(), 'ade-pace-'));
  t.after(() => rmSync(runtimeDir, {recursive: true, force: true}));
  let time = 10000;
  const events = [];
  const options = {runtimeDir, now: () => time, sleep: async ms => {time += ms;}, onWait: event => events.push(event), ...overrides};
  return {pacer: createRequestPacer(options), options, events, time: () => time};
}
test('default zero imposes no delay or status and ignores non-Gemini models', async t => {
  const f = fixture(t, {sleep: () => {throw Error('unexpected sleep');}});
  await f.pacer.beforeRequest(request); await f.pacer.beforeRequest(request);
  f.pacer.setIntervalSeconds(20);
  await f.pacer.beforeRequest({...request, model: 'claude-opus'});
  assert.equal(f.time(), 10000); assert.deepEqual(f.events, []);
});
test('spaces starts per model and serializes simultaneous requests', async t => {
  const f = fixture(t); f.pacer.setIntervalSeconds(5);
  await f.pacer.beforeRequest(request);
  await Promise.all([f.pacer.beforeRequest(request), f.pacer.beforeRequest(request)]);
  assert.equal(f.time(), 20000);
  await f.pacer.beforeRequest({...request, model: 'gemini-other'});
  assert.equal(f.time(), 20000);
  assert.equal(f.events.filter(e => e.status === 'requesting').length, 2);
});
test('aborted queued request exits promptly without taking a start slot', async t => {
  let release; let entered;
  const started = new Promise(resolve => {entered = resolve;});
  const f = fixture(t, {sleep: async () => {entered(); await new Promise(resolve => {release = resolve;});}});
  f.pacer.setIntervalSeconds(5); await f.pacer.beforeRequest(request);
  const activeController = new AbortController();
  const active = f.pacer.beforeRequest({...request, signal: activeController.signal});
  const activeRejected = assert.rejects(active, {name: 'AbortError'});
  await started;
  const queuedController = new AbortController();
  const queued = f.pacer.beforeRequest({...request, signal: queuedController.signal});
  const queuedRejected = assert.rejects(queued, {name: 'AbortError'});
  queuedController.abort(); await queuedRejected;
  activeController.abort(); release(); await activeRejected;
  f.pacer.setIntervalSeconds(0); await f.pacer.beforeRequest(request);
  assert.equal(f.events.filter(e => e.status === 'cancelled').length, 2);
});
test('default timer aborts active waits', async t => {
  const runtimeDir = mkdtempSync(join(tmpdir(), 'ade-pace-real-'));
  t.after(() => rmSync(runtimeDir, {recursive:true, force:true}));
  const pacer = createRequestPacer({runtimeDir}); pacer.setIntervalSeconds(60);
  await pacer.beforeRequest(request);
  const controller = new AbortController();
  const waiting = pacer.beforeRequest({...request, signal: controller.signal});
  const rejected = assert.rejects(waiting, {name: 'AbortError'});
  setImmediate(() => controller.abort()); await rejected;
});
test('settings are durable, reload on requests and reject invalid values', async t => {
  const f = fixture(t); const peer = createRequestPacer(f.options);
  for (const invalid of [-1, 3601, NaN, Infinity, '5', undefined]) assert.throws(() => peer.setIntervalSeconds(invalid), RangeError);
  await f.pacer.beforeRequest(request); peer.setIntervalSeconds(10);
  assert.equal(f.pacer.getIntervalSeconds(), 10);
  await f.pacer.beforeRequest(request); assert.equal(f.time(), 20000);
  peer.setIntervalSeconds(0); await f.pacer.beforeRequest(request); assert.equal(f.time(), 20000);
});
test('live off interrupts manual pacing and Retry-After remains effective without retries', async t => {
  let calls = 0; let time = 10000; let peer;
  const f = fixture(t, {now: () => time, sleep: async ms => {calls++; time += ms; peer.setIntervalSeconds(0);}});
  peer = createRequestPacer(f.options); peer.setIntervalSeconds(60);
  await f.pacer.beforeRequest(request); await f.pacer.beforeRequest(request);
  assert.equal(calls, 1);
  await f.pacer.beforeRequest({...request, notBefore: 11000});
  assert.equal(time, 11000);
  assert.ok(f.events.some(e => e.reason === 'retry_after' && e.status === 'waiting'));
});
test('/pace supports choices, numeric arguments, cancellation and native completion', async t => {
  const f = fixture(t); let command; const notices = []; let selected = '20';
  installPaceCommand({registerCommand(name, spec) {assert.equal(name, 'pace'); command = spec;}}, {pacer:f.pacer});
  const ctx = {ui:{select: async (_title, values) => {assert.deepEqual(values, ['off','5','10','20','30','60']); return selected;}, notify: (text, level) => notices.push({text,level})}};
  await command.handler('', ctx); assert.equal(f.pacer.getIntervalSeconds(), 20);
  await command.handler('1.5', ctx); assert.equal(f.pacer.getIntervalSeconds(), 1.5);
  await command.handler('off', ctx); assert.equal(f.pacer.getIntervalSeconds(), 0);
  await command.handler('Infinity', ctx); assert.equal(notices.at(-1).level, 'error');
  await command.handler('3601', ctx); assert.equal(notices.at(-1).level, 'error');
  selected = undefined; await command.handler('', ctx); assert.equal(f.pacer.getIntervalSeconds(), 0);
  assert.deepEqual(command.getArgumentCompletions('1').map(x => x.value), ['10']);
});
test('waiting deadline updates only when changed and uses ISO timestamps', async t => {
  let time = 10000; let calls = 0; let peer;
  const f = fixture(t, {now: () => time, sleep: async ms => {
    time += ms;
    if (++calls === 1) peer.setIntervalSeconds(2);
  }});
  peer = createRequestPacer(f.options); t.after(() => {f.pacer.dispose(); peer.dispose();});
  f.pacer.setIntervalSeconds(1); await f.pacer.beforeRequest(request); await f.pacer.beforeRequest(request);
  const waits = f.events.filter(e => e.status === 'waiting');
  assert.deepEqual(waits.map(e => e.nextAttemptAt), ['1970-01-01T00:00:11.000Z', '1970-01-01T00:00:12.000Z']);
  assert.equal(time, 12000);
  assert.ok(f.events.every(e => typeof e.nextAttemptAt === 'string' && Number.isFinite(Date.parse(e.nextAttemptAt))));
});
test('dispose preserves peer references then releases the shared schedule', async t => {
  const f = fixture(t); f.pacer.setIntervalSeconds(5);
  const peer = createRequestPacer(f.options);
  await f.pacer.beforeRequest(request); await peer.beforeRequest(request);
  f.pacer.dispose(); f.pacer.dispose();
  await assert.rejects(f.pacer.beforeRequest(request), /disposed/);
  await peer.beforeRequest(request); assert.equal(f.time(), 20000);
  peer.dispose();
  const fresh = createRequestPacer(f.options); t.after(() => fresh.dispose());
  await fresh.beforeRequest(request); assert.equal(f.time(), 20000);
});
test('dispose retains pending schedules until their waits finish', async t => {
  let time = 10000; let release; let entered;
  const started = new Promise(resolve => {entered = resolve;});
  const f = fixture(t, {now: () => time, sleep: async ms => {
    entered(); await new Promise(resolve => {release = resolve;}); time += ms;
  }});
  f.pacer.setIntervalSeconds(0.25); await f.pacer.beforeRequest(request);
  const active = f.pacer.beforeRequest(request); await started; f.pacer.dispose();
  const peer = createRequestPacer({...f.options, sleep: async ms => {time += ms;}});
  const next = peer.beforeRequest(request);
  release(); await Promise.all([active, next]);
  assert.equal(time, 10500);
  peer.dispose();
  const fresh = createRequestPacer(f.options); t.after(() => fresh.dispose());
  await fresh.beforeRequest(request); assert.equal(time, 10500);
});
test('queued and waiting requests re-read a changing Retry-After deadline', async t => {
  let time = 10000; let retryAt = 11000; let sleeps = 0;
  const f = fixture(t, {now: () => time, sleep: async ms => {
    time += ms;
    if (++sleeps === 1) retryAt = 12000;
  }});
  t.after(() => f.pacer.dispose());
  await Promise.all([
    f.pacer.beforeRequest({...request, notBefore: () => retryAt}),
    f.pacer.beforeRequest({...request, notBefore: () => retryAt}),
  ]);
  assert.equal(time, 12000);
  const deadlines = f.events.filter(e => e.status === 'waiting').map(e => Date.parse(e.nextAttemptAt));
  assert.ok(deadlines.includes(11000)); assert.ok(deadlines.includes(12000));
  assert.equal(f.events.filter(e => e.status === 'requesting').length, 2);
  assert.ok(f.events.every(e => e.reason === 'retry_after'));
});

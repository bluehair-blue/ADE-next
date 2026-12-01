import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Workers } from '../src/workers.mjs';
import { Team } from '../src/team.mjs';

const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(check) { for (let n = 0; n < 30; n++) { if (check()) return; await tick(); } assert.fail('Expected launch state did not arrive'); }
function fixture(t) {
  const store = new EventEmitter();
  store.state = { workers: [{ id: 'main', projectId: 'p', provider: 'gpt', role: 'main', status: 'idle' }, { id: 'child', projectId: 'p', provider: 'gpt', status: 'idle', inbox: [{ id: 'message', from: 'user', text: 'retain queued instruction' }] }], tasks: [], artifacts: [] };
  store.save = () => {}; store.event = (type, data = {}) => { const event = { type, ...data }; store.emit('event', event); return event; };
  const library = { get: () => ({ id: 'p', path: process.cwd() }) };
  const workers = new Workers({ store, library, artifacts: { watch() {} }, runtimeDir: process.cwd(), loadModels: async () => [] });
  workers.providers = [{ id: 'gpt', available: true }]; workers.refresh = async () => workers.providers;
  const sent = [], transport = { isAlive: () => true, forceStop() {}, send: message => sent.push(message) }, state = { transport };
  workers.ensure = async () => { workers.children.set('child', state); return state; };
  const team = new Team({ store, workers, library }); workers.team = team; t.after(() => team.close());
  return { workers, team, store, sent, state, worker: workers.get('child') };
}

for (const phase of ['refresh', 'ensure']) test(`cancel during ${phase} prevents model dispatch and retains inbox`, async t => {
  const { workers, worker, sent, state, store } = fixture(t), gate = deferred();
  let entered = false;
  if (phase === 'refresh') workers.refresh = async () => { entered = true; await gate.promise; return workers.providers; };
  else workers.ensure = async () => { entered = true; workers.children.set(worker.id, state); await gate.promise; return state; };
  const run = workers.run(worker.id, 'must never dispatch', { runId: 'cancelled-run' });
  const rejected = assert.rejects(run, { name: 'AbortError' });
  await until(() => entered);
  await workers.cancel(worker.id);
  assert.equal(worker.status, 'cancelled'); assert.equal(workers.launching.has(worker.id), true);
  await tick(); assert.equal(workers.launching.has(worker.id), true, 'cancelled status alone is not settled startup');
  gate.resolve(); await rejected;
  assert.equal(sent.filter(message => message.type === 'run').length, 0);
  assert.equal(worker.inbox.length, 1); assert.equal(worker.status, 'cancelled');
  assert.equal(workers.launching.size, 0); assert.equal(workers.cancelledLaunches.size, 0);
  assert.equal(store.listenerCount('event'), 1);
});

test('a worker that stays cancelling is force-stopped even when its message channel is gone', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { workers, worker, state } = fixture(t); let stopped = 0;
  state.transport = { isAlive: () => false, forceStop: () => { stopped++; }, send() {} }; workers.children.set(worker.id, state); worker.status = 'running';
  await workers.cancel(worker.id); assert.equal(worker.status, 'cancelling');
  t.mock.timers.tick(5000); assert.equal(stopped, 1);
});

test('cancelled provider discovery failure stays cancelled instead of becoming failed', async t => {
  const { workers, worker, sent } = fixture(t), gate = deferred();
  workers.refresh = () => gate.promise;
  const pending = workers.run(worker.id, 'cancel'); const rejected = assert.rejects(pending, { name: 'AbortError' });
  await workers.cancel(worker.id); gate.reject(Error('late discovery failure')); await rejected;
  assert.equal(worker.status, 'cancelled'); assert.equal(sent.length, 0);
});

test('team cancellation before startup finishes records cancelled rather than failed', async t => {
  const { team, workers, store, worker, sent } = fixture(t), gate = deferred(); let entered = false;
  workers.ensure = async () => { entered = true; await gate.promise; return { transport: { send: message => sent.push(message) } }; };
  const pending = team.request('main', 'delegate_tasks', { tasks: [{ workerId: worker.id, provider: 'gpt', instruction: 'original' }] });
  await until(() => entered);
  await team.cancel(store.state.tasks[0].id); gate.resolve();
  assert.equal((await pending).tasks[0].status, 'cancelled'); assert.equal(sent.length, 0);
});

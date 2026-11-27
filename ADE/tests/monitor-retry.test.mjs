import test from 'node:test';
import assert from 'node:assert/strict';
import { retryText, pacingText, monitorOperation, operationHistory, sessionWait } from '../public/monitor-data.js';

test('retry countdown clamps at zero and phases remain readable', () => {
  const retry = { status: 'waiting', attempt: 1, maxAttempts: 3, nextAttemptAt: '2026-11-03T00:00:04Z' };
  assert.match(retryText(retry, Date.parse('2026-11-03T00:00:01Z')), /1\/3 · 3초 후/);
  assert.match(retryText(retry, Date.parse('2026-11-03T00:00:10Z')), /0초 후/);
  assert.match(retryText({ ...retry, status: 'requesting' }), /응답 대기/);
  assert.equal(retryText(null), '');
});

test('operation history retains retry phases and short single-line error context', () => {
  const entries = operationHistory({
    events: [{
      type: 'progress',
      phase: 'retry',
      at: '2026-11-03T00:00:00Z',
      retry: { status: 'waiting', attempt: 1, maxAttempts: 3, nextAttemptAt: '2026-11-03T00:00:02Z', errorMessage: 'Temporary service error\nstack trace' },
    }],
  });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].reason, 'Temporary service error');
  assert.match(entries[0].text, /2초 후/);
});

test('standalone summary retry is ignored by sessionWait and only matches when operationId exists', () => {
  const now = Date.parse('2026-11-03T00:00:00Z');
  const standaloneRetry = { standalone: true, operationId: 'summary-1', status: 'waiting', attempt: 1, maxAttempts: 3, nextAttemptAt: '2026-11-03T00:00:10Z' };
  const idleWorker = { id: 'w', status: 'idle', retry: standaloneRetry };
  assert.equal(sessionWait({ status: 'completed' }, idleWorker, now), null);
  assert.equal(monitorOperation({ id: 'w', status: 'idle', retry: { standalone: true, status: 'waiting' } }), null);
});

test('pacing waits take priority without counting as retry attempts', () => {
  const pacing = { status: 'waiting', runId: 'r', nextAttemptAt: '2026-11-03T00:00:03Z' };
  const worker = { status: 'running', runId: 'r', pacing, retry: { status: 'waiting', runId: 'r', attempt: 2, maxAttempts: 3 } };
  assert.equal(monitorOperation(worker).kind, 'pacing');
  assert.equal(pacingText(pacing, Date.parse('2026-11-03T00:00:01Z')), '호출 간격 조절 · 2초 후');
  assert.match(pacingText(pacing, Date.parse('2026-11-03T00:00:10Z')), /0초 후/);
  const run = {
    events: [
      { type: 'progress', phase: 'pacing', at: '2026-11-03T00:00:01Z', pacing },
      { type: 'progress', phase: 'pacing', pacing: { ...pacing, status: 'cancelled' } },
    ],
  };
  assert.equal(operationHistory(run).length, 2);
  assert.match(operationHistory(run)[1].text, /중단됨/);
  worker.pacing = { ...pacing, status: 'requesting' };
  assert.equal(monitorOperation(worker).kind, 'retry');
  worker.retry = null;
  assert.equal(monitorOperation(worker), null);
  worker.pacing.runId = 'old';
  assert.equal(monitorOperation(worker), null);
});

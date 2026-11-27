import test from 'node:test';
import assert from 'node:assert/strict';
import { api, installClientDebug, sanitizeClientData } from '../public/client-debug.js';

const flush = () => new Promise(resolve => setImmediate(resolve));

function browser(fetchFn) {
  const events = new Map(), documentEvents = new Map();
  return {
    fetch: fetchFn,
    location: { href: 'http://127.0.0.1:47950/monitor.html?project=test', pathname: '/monitor.html' },
    document: {
      readyState: 'interactive',
      visibilityState: 'visible',
      addEventListener: (name, fn) => documentEvents.set(name, fn),
    },
    addEventListener: (name, fn) => events.set(name, fn),
    events,
    documentEvents,
  };
}

test('browser diagnostics redact sensitive keys, URL queries, credentials, and bound oversized values', () => {
  const source = {
    headers: { authorization: 'private' },
    password: 'private',
    context: { localStorage: 'private' },
    message: 'token=private Bearer private https://user:private@example.test/path?token=private#secret',
    large: 'x'.repeat(9000),
  };
  const value = sanitizeClientData(source);
  assert.equal(value.headers, '[redacted]');
  assert.equal(value.password, '[redacted]');
  assert.equal(value.context.localStorage, '[redacted]');
  assert.ok(!JSON.stringify(value).includes('private'));
  assert.match(value.message, /https:\/\/example.test\/path/);
  assert.equal(value.large.length, 8000);
  source.loop = source;
  assert.equal(sanitizeClientData(source).loop, '[circular]');
});

test('installClientDebug does not patch global fetch or emit page load, visibility, or action telemetry', async () => {
  const calls = [];
  const originalFetch = async (input, init) => { calls.push({ input, init }); return { ok: true, status: 202 }; };
  const target = browser(originalFetch);
  const logger = installClientDebug(target);
  assert.equal(target.fetch, originalFetch, 'global fetch stays untouched');
  assert.equal(target.documentEvents.has('visibilitychange'), false, 'visibilitychange is not tracked');
  assert.equal(target.events.has('pagehide'), false);
  await flush();
  assert.equal(calls.length, 0, 'no page_loaded telemetry sent on startup');
  assert.equal(installClientDebug(target), logger);
});

test('shared api() helper attaches x-ade-client-request-id only to same-origin non-debug /api routes without mutating caller options', async () => {
  const calls = [];
  const target = browser(async (input, init) => { calls.push({ input, init }); return { ok: true, status: 200 }; });
  installClientDebug(target);

  const reqInit = { method: 'POST', headers: { 'X-Test': 'same' }, body: 'keep unchanged' };
  await api('/api/projects?token=private', reqInit, target);
  const sent = calls.at(-1).init;
  assert.equal(sent.body, 'keep unchanged');
  assert.equal(sent.method, 'POST');
  assert.equal(sent.headers.get('X-Test'), 'same');
  assert.match(sent.headers.get('x-ade-client-request-id'), /^[a-f0-9-]{36}$/);
  assert.equal(reqInit.headers['x-ade-client-request-id'], undefined);

  const request = new Request('http://127.0.0.1:47950/api/example', {
    method: 'POST',
    body: 'unchanged-body',
    headers: { 'x-ade-client-request-id': 'existing-request', 'X-Keep': 'yes' },
  });
  await api(request, undefined, target);
  const sentReq = calls.at(-1).input;
  assert.notEqual(sentReq, request);
  assert.equal(request.bodyUsed, true);
  assert.equal(sentReq.headers.get('x-ade-client-request-id'), 'existing-request');
  assert.equal(sentReq.headers.get('X-Keep'), 'yes');
  assert.equal(await sentReq.text(), 'unchanged-body');

  const foreign = { method: 'POST', body: 'foreign', headers: { 'X-Keep': 'same' } };
  await api('https://example.test/api/action', foreign, target);
  assert.equal(calls.at(-1).init, foreign);

  const diagnostics = { headers: { 'X-Keep': 'same' } };
  await api('/api/debug/status', diagnostics, target);
  assert.equal(calls.at(-1).init, diagnostics);
  assert.equal(calls.some(c => c.input === '/api/debug/client'), false, 'api() never sends telemetry on its own');
});

test('only browser error and unhandledrejection events transmit sanitized records to /api/debug/client', async () => {
  const records = [];
  const target = browser(async (input, init) => {
    if (input === '/api/debug/client') records.push(JSON.parse(init.body));
    return { ok: true, status: 202 };
  });
  Object.defineProperty(target, 'localStorage', { get() { throw Error('storage must not be read'); } });
  Object.defineProperty(target.document, 'cookie', { get() { throw Error('cookies must not be read'); } });

  const logger = installClientDebug(target);
  logger.context(() => ({ projectId: 'p1' }));
  target.events.get('error')({ message: 'ordinary error', filename: 'http://127.0.0.1/a.js?secret=private', lineno: 4, colno: 2 });
  target.events.get('unhandledrejection')({ reason: new Error('rejected') });
  await flush();

  assert.deepEqual(records.map(e => e.event), ['javascript_error', 'unhandled_rejection']);
  assert.equal(records[0].data.source, '/a.js');
  assert.equal(records[0].context.projectId, 'p1');
  assert.ok(!JSON.stringify(records).includes('private'));
});

test('diagnostic endpoint failure never loops and temporarily suppresses subsequent logging', async () => {
  const calls = [];
  const target = browser(async input => {
    calls.push(input);
    if (input === '/api/debug/client') throw Error('logger offline');
    return { ok: true, status: 200 };
  });
  const logger = installClientDebug(target);
  target.events.get('error')({ message: 'first error', filename: 'http://127.0.0.1/a.js', lineno: 1, colno: 1 });
  await flush();
  logger.record('second_error', { message: 'suppressed' });
  await flush();
  assert.deepEqual(calls, ['/api/debug/client']);
});

test('rate limiting emits one counted summary for the suppressed window', async () => {
  const records = [];
  const target = browser(async (input, init) => {
    if (input === '/api/debug/client') records.push(JSON.parse(init.body));
    return { ok: true, status: 202 };
  });
  const logger = installClientDebug(target);
  for (let index = 0; index < 100; index++) logger.record('fixture_' + index, { message: 'msg_' + index });
  logger.flushRateLimit();
  logger.flushRateLimit();
  await flush();
  const summaries = records.filter(record => record.event === 'rate_limited');
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].data.droppedCount, 40);
  assert.equal(summaries[0].data.submittedCount, 60);
  assert.equal(records.length, 61);
  assert.ok(records.every(record => record.context.clientSessionId === logger.clientSessionId));
});

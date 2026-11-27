// 경유 Worker(deploy/egress-worker)의 핸들러를 실제 Vertex·Copilot·Cloudflare 없이 본다. 바깥 호출은 로컬 가짜 서버로 돌린다.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import worker from '../deploy/egress-worker/worker.mjs';

const KEY = 'test-hub-key';
const realFetch = globalThis.fetch;
const sse = 'data: {"candidates":[{"content":{"parts":[{"text":"OK"}]}}]}\n\ndata: {"usageMetadata":{}}\n\n';

function listen(handler) {
  return new Promise(resolve => { const server = http.createServer(handler); server.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` })); });
}
const readBody = req => new Promise(resolve => { let body = ''; req.on('data', c => body += c); req.on('end', () => resolve(body)); });

// Worker가 부르는 바깥 주소를 로컬 가짜로 돌린다.
function routeWorkerFetch(upstreamBase, seen) {
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.hostname === 'www.cloudflare.com') return new Response('fl=1\ncolo=IAD\nloc=US\n');
    seen?.push({ url: url.href, headers: new Headers(init.headers) });
    return realFetch(upstreamBase + url.pathname + url.search, { ...init, duplex: 'half' });
  };
}

const call = (path, { key = KEY, target, method = 'POST', body = '{"x":1}', headers = {} } = {}) => {
  const h = { authorization: 'Bearer secret-token', 'content-type': 'application/json', ...headers };
  if (key) h['x-hub-key'] = key;
  if (target) h['x-hub-target-host'] = target;
  return worker.fetch(new Request('https://hub.example' + path, { method, headers: h, body: method === 'POST' ? body : undefined }), { HUB_KEY: KEY });
};

test('Worker: 비밀이 없거나 틀리면 업스트림을 부르지 않는다', async t => {
  const seen = []; routeWorkerFetch('http://127.0.0.1:9', seen); t.after(() => { globalThis.fetch = realFetch; });
  const path = '/v1/projects/p/locations/global/publishers/google/models/m:streamGenerateContent?alt=sse';
  assert.equal((await worker.fetch(new Request('https://hub.example' + path, { method: 'POST', headers: { 'x-hub-key': KEY } }), {})).status, 503);
  assert.equal((await call(path, { key: null })).status, 401);
  assert.equal((await call(path, { key: 'wrong' })).status, 401);
  assert.equal((await call(path, { key: KEY + 'x' })).status, 401);
  assert.equal(seen.length, 0);
});

test('Worker: aiplatform 호스트의 /v1 경로만 허용한다', async t => {
  const seen = []; routeWorkerFetch('http://127.0.0.1:9', seen); t.after(() => { globalThis.fetch = realFetch; });
  for (const target of ['example.com', 'aiplatform.googleapis.com.evil.com', 'storage.googleapis.com', 'aiplatform.googleapis.com:8443', 'evil.com/aiplatform.googleapis.com'])
    assert.equal((await call('/v1/x', { target })).status, 403, target);
  for (const p of ['/v2/x', '/', '/hub/other', '/v1beta/x']) assert.equal((await call(p)).status, 403, p);
  assert.equal((await call('/v1/x', { method: 'DELETE' })).status, 405);
  assert.equal(seen.length, 0);
});

test('Worker: Copilot은 세 호스트의 세 API 경로만 허용하고, Vertex 경로 규칙과 섞이지 않는다', async t => {
  const { server, base } = await listen(async (req, res) => { await readBody(req); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); });
  const seen = []; routeWorkerFetch(base, seen); t.after(() => { globalThis.fetch = realFetch; server.close(); });
  for (const [target, path] of [['api.individual.githubcopilot.com', '/chat/completions'], ['api.business.githubcopilot.com', '/responses'], ['api.enterprise.githubcopilot.com', '/v1/messages?beta=true'], ['api.githubcopilot.com', '/responses']])
    assert.equal((await call(path, { target })).status, 200, target + path);
  assert.deepEqual(seen.map(item => item.url), ['https://api.individual.githubcopilot.com/chat/completions', 'https://api.business.githubcopilot.com/responses', 'https://api.enterprise.githubcopilot.com/v1/messages?beta=true', 'https://api.githubcopilot.com/responses']);
  assert.equal(seen[0].headers.get('authorization'), 'Bearer secret-token'); assert.equal(seen[0].headers.get('x-hub-key'), null);
  const before = seen.length;
  // 토큰 발급, 모델 목록, 정책 변경 같은 다른 Copilot 주소와 비슷하게 생긴 호스트는 받지 않는다.
  for (const [target, path] of [['api.individual.githubcopilot.com', '/models'], ['api.individual.githubcopilot.com', '/v1/projects/x'], ['api.individual.githubcopilot.com', '/models/gpt/policy'], ['api.github.com', '/copilot_internal/v2/token'], ['api.individual.githubcopilot.com.evil.com', '/responses'], ['evil.githubcopilot.com', '/responses'], ['proxy.individual.githubcopilot.com', '/responses']])
    assert.equal((await call(path, { target })).status, 403, target + path);
  // Vertex 대상에는 Copilot 경로가 통하지 않는다.
  assert.equal((await call('/chat/completions')).status, 403); assert.equal((await call('/responses', { target: 'us-east4-aiplatform.googleapis.com' })).status, 403);
  assert.equal(seen.length, before);
});

test('Worker: 헤더·본문·SSE를 그대로 전달하고 경유 헤더는 떼며 위치 헤더를 붙인다', async t => {
  let got;
  const { server, base } = await listen(async (req, res) => {
    got = { url: req.url, method: req.method, headers: req.headers, body: await readBody(req) };
    res.writeHead(429, { 'content-type': 'text/event-stream', 'retry-after': '7', 'x-upstream': 'yes' });
    res.write(sse.slice(0, 20)); setTimeout(() => res.end(sse.slice(20)), 30);
  });
  const seen = []; routeWorkerFetch(base, seen); t.after(() => { globalThis.fetch = realFetch; server.close(); });
  const path = '/v1/projects/p/locations/us-east4/publishers/google/models/m:streamGenerateContent?alt=sse';
  const response = await call(path, { target: 'us-east4-aiplatform.googleapis.com', body: '{"contents":[1]}', headers: { 'cf-connecting-ip': '203.0.113.9' } });
  assert.equal(seen[0].url, 'https://us-east4-aiplatform.googleapis.com' + path);
  assert.equal(got.url, path);
  assert.equal(got.method, 'POST');
  assert.equal(got.body, '{"contents":[1]}');
  assert.equal(got.headers.authorization, 'Bearer secret-token');
  assert.equal(got.headers['x-hub-key'], undefined);
  assert.equal(got.headers['x-hub-target-host'], undefined);
  assert.equal(got.headers['cf-connecting-ip'], undefined);
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('retry-after'), '7');
  assert.equal(response.headers.get('x-upstream'), 'yes');
  assert.equal(response.headers.get('x-hub-target'), 'us-east4-aiplatform.googleapis.com');
  assert.ok(response.headers.has('x-hub-colo'));
  assert.equal(await response.text(), sse);
  const where = await call('/hub/where', { method: 'GET' });
  assert.deepEqual((await where.json()).egress, { colo: 'IAD', loc: 'US' });
});

test('Worker: 아무것도 콘솔에 남기지 않는다', async t => {
  const { server, base } = await listen((req, res) => res.end('ok'));
  routeWorkerFetch(base); const logged = [];
  const saved = ['log', 'info', 'warn', 'error', 'debug'].map(k => [k, console[k]]);
  for (const [k] of saved) console[k] = (...a) => logged.push(a);
  t.after(() => { for (const [k, f] of saved) console[k] = f; globalThis.fetch = realFetch; server.close(); });
  await (await call('/v1/x')).text(); await call('/v1/x', { key: 'bad' }); await call('/v2/x');
  assert.equal(logged.length, 0);
});

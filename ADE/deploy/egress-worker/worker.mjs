// Vertex AI와 GitHub Copilot의 모델 요청만 통과시키는 경유 Worker. 본문·헤더는 기록하지 않는다.
const DEFAULT_TARGET = 'aiplatform.googleapis.com';
const TARGET_HEADER = 'x-hub-target-host';
const KEY_HEADER = 'x-hub-key';
const vertexHost = host => host === DEFAULT_TARGET || /^[a-z0-9]+(-[a-z0-9]+)*-aiplatform\.googleapis\.com$/.test(host) || /^aiplatform\.(us|eu)\.rep\.googleapis\.com$/.test(host);
// Copilot은 계정 종류에 따라 호스트가 다르고, 모델에 따라 세 가지 API 경로를 쓴다.
const copilotHost = host => /^api(\.(individual|business|enterprise))?\.githubcopilot\.com$/.test(host);
const COPILOT_PATHS = new Set(['/chat/completions', '/responses', '/v1/messages']);
const allowedTarget = host => vertexHost(host) || copilotHost(host);
const allowedPath = (host, pathname) => !pathname.includes('..') && (copilotHost(host) ? COPILOT_PATHS.has(pathname) : pathname.startsWith('/v1/'));
const dropOnForward = new Set(['host', KEY_HEADER, TARGET_HEADER, 'content-length', 'connection', 'x-forwarded-for', 'x-real-ip', 'cf-connecting-ip', 'cf-ipcountry', 'cf-ray', 'cf-visitor', 'cdn-loop', 'true-client-ip']);

// 길이가 달라도 같은 시간에 비교하도록 해시끼리 견준다.
async function sameSecret(given, expected) {
  if (!given) return false;
  const digest = async text => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  const [a, b] = await Promise.all([digest(given), digest(expected)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function placementInfo(request) {
  return { colo: request.cf?.colo ?? null, country: request.cf?.country ?? null, placement: request.headers.get('cf-placement') };
}

function reply(status, body, request) {
  const info = placementInfo(request);
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'x-hub-colo': info.colo ?? '', 'x-hub-placement': info.placement ?? '' } });
}

// cdn-cgi/trace는 Worker가 밖으로 나간 지점의 colo를 알려 준다. 진입 colo(request.cf.colo)와 다를 수 있어 따로 본다.
async function egressTrace() {
  try {
    const text = await (await fetch('https://www.cloudflare.com/cdn-cgi/trace')).text();
    const fields = Object.fromEntries(text.trim().split('\n').map(line => line.split('=')));
    return { colo: fields.colo ?? null, loc: fields.loc ?? null };
  } catch (error) {
    return { error: error.name };
  }
}

export default {
  async fetch(request, env) {
    if (!env.HUB_KEY) return reply(503, { error: 'hub key not configured' }, request);
    if (!await sameSecret(request.headers.get(KEY_HEADER) ?? '', env.HUB_KEY)) return reply(401, { error: 'unauthorized' }, request);

    const url = new URL(request.url);
    if (url.pathname === '/hub/where' && request.method === 'GET') return reply(200, { ingress: placementInfo(request), egress: await egressTrace() }, request);

    const target = (request.headers.get(TARGET_HEADER) ?? DEFAULT_TARGET).toLowerCase();
    if (!allowedTarget(target)) return reply(403, { error: 'target not allowed' }, request);
    if (!allowedPath(target, url.pathname)) return reply(403, { error: 'path not allowed' }, request);
    if (request.method !== 'POST' && request.method !== 'GET') return reply(405, { error: 'method not allowed' }, request);

    const headers = new Headers();
    for (const [name, value] of request.headers) if (!dropOnForward.has(name) && !name.startsWith('cf-')) headers.set(name, value);
    const upstream = await fetch(`https://${target}${url.pathname}${url.search}`, { method: request.method, headers, body: request.method === 'POST' ? request.body : undefined, redirect: 'manual' });

    const out = new Headers(upstream.headers);
    const info = placementInfo(request);
    out.set('x-hub-colo', info.colo ?? '');
    out.set('x-hub-placement', info.placement ?? '');
    out.set('x-hub-target', target);
    return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: out });
  },
};

import path from 'node:path';
import {runtimeDir as defaultRuntimeDir,connectionFile} from './config.mjs';
import {changedFile} from './changed-file.mjs';

// 모델 요청을 사용자의 Cloudflare Worker로 경유시키는 설정. Worker는 미국 동부에서 실행되도록 놓여 있어 요청이 그곳에서 공급자로 나간다.
// 런타임의 egress-hub.json이 없거나 enabled가 false면 직접 보낸다. 요청마다 파일이 바뀌었는지 보므로 켜고 끌 때 다시 시작하지 않아도 된다.
export const HUB_PROVIDERS = ['google-vertex', 'github-copilot'];
export const egressHubFile = runtimeDir => connectionFile('egress-hub.json', runtimeDir);

const readers = new Map();
export function readEgressHub({ runtimeDir = defaultRuntimeDir } = {}) {
  const file = egressHubFile(runtimeDir);
  if (!readers.has(file)) readers.set(file, changedFile(file, parseEgressHub));
  return readers.get(file)();
}
function parseEgressHub(text) {
  if (text === null) return null;
  let value;
  try { value = JSON.parse(text.replace(/^﻿/, '')); }
  catch (error) { throw Error('egress-hub.json을 읽을 수 없습니다: ' + error.message); }
  if (value.enabled === false) return null;
  if (typeof value.key !== 'string' || value.key.length < 32) throw Error('egress-hub.json에 key가 없습니다.');
  const providers = value.providers ?? HUB_PROVIDERS;
  if (!Array.isArray(providers) || providers.some(provider => !HUB_PROVIDERS.includes(provider))) throw Error('egress-hub.json의 providers는 ' + HUB_PROVIDERS.join(', ') + ' 가운데서 고릅니다.');
  // alternates: 같은 key를 쓰는 다른 Worker들(예: placement 없는 비교군). Vertex 경로 전환이 나가는 길의 후보로 쓴다.
  const alternates = value.alternates ?? {};
  if (typeof alternates !== 'object' || Array.isArray(alternates) || Object.keys(alternates).some(name => !/^[a-z0-9-]+$/.test(name))) throw Error('egress-hub.json의 alternates는 {"이름": "https://호스트"} 꼴이고 이름은 영문 소문자, 숫자, -만 씁니다.');
  return { origin: hubOrigin(value.url, 'url'), key: value.key, providers, alternates: Object.entries(alternates).map(([name, address]) => ({ name, origin: hubOrigin(address, `alternates.${name}`) })) };
}
function hubOrigin(address, field) {
  let url;
  try { url = new URL(address); } catch { throw Error(`egress-hub.json의 ${field}이 주소가 아닙니다.`); }
  if (url.protocol !== 'https:' || url.pathname !== '/' || url.search || url.username || url.password) throw Error(`egress-hub.json의 ${field}은 https://호스트 꼴이어야 합니다.`);
  return url.origin;
}

// 보낼 주소를 Worker 주소로 바꾸고, Worker가 호출자와 원래 대상을 알 수 있게 두 헤더를 붙인다. 경로, 본문, 나머지 헤더는 그대로다.
export function hubRequest(input, init, hub) {
  const original = input instanceof Request ? new Request(input, init) : null, url = new URL(original ? original.url : String(input));
  const headers = new Headers(original ? original.headers : init?.headers);
  headers.set('x-hub-key', hub.key); headers.set('x-hub-target-host', url.host);
  const target = hub.origin + url.pathname + url.search;
  return original ? [new Request(target, { method: original.method, headers, body: original.body, signal: original.signal, duplex: 'half' })] : [target, { ...init, headers }];
}

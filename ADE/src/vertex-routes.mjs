import fs from 'node:fs';
import path from 'node:path';
import {runtimeDir as defaultRuntimeDir,connectionFile} from './config.mjs';
import {VERTEX_LOCATION} from './vertex-location.mjs';

// Vertex 요청이 실패했을 때 바꿔 보낼 경로의 설정, 주소 바꾸기, 시간대별 기록.
// 경로는 나가는 길(hub, hub:<이름>, direct)과 리전의 조합이고 이름은 "hub@global" 꼴이다.
export const routesFile = runtimeDir => connectionFile('vertex-routes.json', runtimeDir);
export const routeStatsFile = runtimeDir => path.join(runtimeDir, 'vertex-route-stats.json');
// 리전마다 모델 제공 여부가 달라서 후보일 뿐이다. 모델이 없는 리전은 404를 한 번 받은 뒤 기록부가 건너뛴다.
export const DEFAULT_LOCATIONS = Object.freeze(['global', 'us-central1', 'us-east5', 'us-east4', 'us-east1', 'us-south1', 'us-west1', 'us-west4', 'europe-west4', 'europe-west1', 'europe-west3', 'europe-west2', 'europe-west9', 'europe-north1', 'europe-southwest1', 'europe-central2', 'asia-southeast1', 'asia-northeast1', 'asia-northeast3', 'asia-east1', 'asia-south1', 'australia-southeast1', 'northamerica-northeast1', 'southamerica-east1', 'me-central1', 'us', 'eu']);
// 요청 하나가 혼잡 실패를 겪는 횟수의 한도. Worker 경로는 실패 한 번이 125초라서, Pi의 재시도(3번)와 곱해져도 길어지지 않게 작게 둔다.
export const MAX_ATTEMPTS = 3;
// 없는 리전을 건너뛰는 일은 금방 끝나지만, 처음 보는 리전이 많을 때 요청 하나가 그것만 하다 끝나지 않게 한다.
export const MAX_SKIPS = 6;
// 첫 응답 시간에는 프롬프트 크기와 추론 깊이도 섞여 있다. 한 건이 점수를 뒤집지 않도록 120초에서 자르고 20초짜리 가상의 한 건을 섞는다.
const DAY = 86_400_000, HALF_LIFE_DAYS = 7, PRIOR_FIRST_BYTE_MS = 20_000, SLOW_MS = 120_000;
// 느린 구간은 30~40분씩 이어졌다(2026-11-12~13 직접 전송 기록). 미룬 경로도 다른 경로가 다 실패하면 다시 쓴다.
export const ROUTE_HOLD_MS = Object.freeze({server: 600_000, transport: 600_000, stream: 600_000, capacity: 120_000, refused: 3_600_000});
export const MISSING_MS = 7 * DAY;
// 응답의 Retry-After를 따르되, 값이 터무니없이 길어도 경로를 오래 버리지 않는다.
const MAX_RETRY_AFTER_HOLD_MS = 600_000;

export function readVertexRoutes({runtimeDir = defaultRuntimeDir} = {}) {
  let value;
  try { value = JSON.parse(fs.readFileSync(routesFile(runtimeDir), 'utf8').replace(/^﻿/, '')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw Error('vertex-routes.json을 읽을 수 없습니다: ' + error.message); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('vertex-routes.json은 {"locations": [...]} 꼴의 객체여야 합니다.');
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean') throw Error('vertex-routes.json의 enabled는 true나 false입니다.');
  if (value.enabled === false) return null;
  const locations = value.locations ?? DEFAULT_LOCATIONS, maxAttempts = value.maxAttempts ?? MAX_ATTEMPTS;
  if (!Array.isArray(locations) || locations.some(location => typeof location !== 'string' || !VERTEX_LOCATION.test(location))) throw Error('vertex-routes.json의 locations는 리전 이름의 배열입니다.');
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 12) throw Error('vertex-routes.json의 maxAttempts는 1~12의 정수입니다.');
  return {locations: [...new Set(locations)], maxAttempts};
}

const MULTI_REGION = new Set(['us', 'eu']);
// Google GenAI SDK가 Vertex 주소를 만드는 규칙과 같다.
export const vertexHost = location => location === 'global' ? 'aiplatform.googleapis.com' : MULTI_REGION.has(location) ? `aiplatform.${location}.rep.googleapis.com` : `${location}-aiplatform.googleapis.com`;
/** 주소가 가리키는 리전. 경로에 /locations/가 없는 주소는 리전을 바꿔 보낼 수 없어 null이다. */
export const locationOf = url => new URL(url).pathname.match(/\/locations\/([^/]+)\//)?.[1] ?? null;
/** 같은 요청을 다른 리전으로 보낼 주소. 호스트와 경로의 리전을 함께 바꾼다. */
export function routeTarget(url, location) {
  const next = new URL(url), from = locationOf(next);
  if (!from) return null;
  if (from !== location) { next.host = vertexHost(location); next.pathname = next.pathname.replace(`/locations/${from}/`, `/locations/${location}/`); }
  return next.toString();
}

/** 이 요청이 갈 수 있는 경로들. 맨 앞이 기본 경로다(허브가 켜져 있으면 허브, 리전은 요청이 가리키던 곳). 설정이 없으면 기본 리전 안에서만 오간다. */
export function candidateRoutes(url, {hub = null, config = null} = {}) {
  const base = locationOf(url);
  const vias = [...(hub ? ['hub'] : []), 'direct', ...(hub && config ? (hub.alternates ?? []).map(alternate => 'hub:' + alternate.name) : [])];
  const locations = base && config ? [base, ...config.locations.filter(location => location !== base)] : [base];
  return locations.flatMap(location => vias.map(via => ({id: `${via}@${location ?? '-'}`, via, location})));
}

/**
 * 응답 상태가 다른 경로로 넘길 사유인지. capacity(429·503), server(그 밖의 5xx, Cloudflare 520~530 포함),
 * 기본 리전이 아닌 곳에서만 missing(404: 모델이 그 리전에 없다). 그 밖은 null.
 * 400·401·403은 어느 리전에서든 요청 자체의 문제일 수 있어 넘기지 않고 그대로 돌려준다.
 */
export function routeFailure(status, {atBase = true} = {}) {
  if (status === 429 || status === 503) return 'capacity';
  if (status >= 500 && status <= 599) return 'server';
  if (!atBase && status === 404) return 'missing';
  return null;
}
/** 기본 리전이 아닌 곳이 요청을 거절했는지. 넘기지는 않지만, 같은 리전을 다음 전환에서 또 고르지 않도록 미뤄 둔다. */
export const regionalRefusal = (status, {atBase = true} = {}) => !atBase && (status === 400 || status === 403);
/**
 * 혼잡 실패가 같은 리전의 어느 경로까지 불리하게 만드는지. 'all'은 그 리전의 모든 경로, 'hub'는 Worker를 거치는 경로만이다.
 * Worker가 낸 5xx(524는 125초 한도)와 Worker 연결 실패는 직접 전송과 상관이 없다. 용량 오류와 직접 전송의 실패는 리전의 사정이다.
 */
export const troubleScope = (kind, via) => kind !== 'capacity' && via !== 'direct' ? 'hub' : 'all';
// 응답이 시작된 뒤 연결이 끊겨 끝난 스트림의 오류 글(undici와 Node의 표현). 모델이나 내용 때문에 끝난 오류는 경로 탓이 아니라 세지 않는다.
const BROKEN_STREAM = /terminated|ECONNRESET|ETIMEDOUT|EPIPE|UND_ERR|socket hang up|other side closed|fetch failed|premature close|body timeout/i;
export const brokenStream = errorMessage => BROKEN_STREAM.test(errorMessage || '');

const VIA_LABEL = via => via === 'direct' ? '직접' : via === 'hub' ? 'Worker' : `Worker(${via.slice(4)})`;
export const vertexRouteLabel = ({location, via}) => `Vertex 경로 전환 · ${location ?? '기본 리전'} · ${VIA_LABEL(via)}`;

/**
 * 경로 기록부. 모델·경로·시(현지 시각 0~23)마다 성공, 실패, 첫 응답 시간을 모아 "이 시간대에 어디가 원활했나"를 답한다.
 * file이 있으면 Pi 메인과 워커 프로세스가 같은 파일을 읽고 고쳐 쓴다. 둘이 겹치면 한쪽 갱신이 사라질 수 있는데 통계라서 감수한다.
 */
export function createRouteBook({file, now = Date.now} = {}) {
  let memory = {version: 1, models: {}};
  // 기록이 깨졌으면 비어 있는 것으로 본다. 설정과 달리 다음 쓰기에서 저절로 복구되고, 기록 때문에 요청이 막히면 안 된다.
  const load = () => { if (!file) return memory; try { const value = JSON.parse(fs.readFileSync(file, 'utf8')); return value?.models && typeof value.models === 'object' ? value : {version: 1, models: {}}; } catch { return {version: 1, models: {}}; } };
  const lock = file && file + '.lock', token = `${process.pid}.${Math.random().toString(36).slice(2)}`, pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  // 갱신할 때는 읽기 실패를 빈 기록으로 보지 않는다. 다른 프로세스가 파일을 바꾸는 순간의 읽기 오류 때문에 쌓인 기록을 덮어쓰면 안 된다.
  const current = () => { try { const value = JSON.parse(fs.readFileSync(file, 'utf8')); return value?.models && typeof value.models === 'object' ? value : {version: 1, models: {}}; } catch (error) { return error.code === 'ENOENT' || error instanceof SyntaxError ? {version: 1, models: {}} : null; } };
  // 읽고 고쳐 쓰는 동안 다른 프로세스가 끼어들면 갱신이 사라진다(Windows에서는 rename도 실패한다). 잠금 파일로 차례를 세운다.
  // 잠금이 이미 있을 때만 기다리고(Windows는 지워지는 중인 파일에 EPERM을 낸다) 합쳐서 0.1초쯤이면 그만둔다. 그동안 이 프로세스는 멈춘다.
  // 잠금을 못 잡아도 쓴다: 실패한 경로를 미뤄 두는 일이 다른 프로세스의 통계 한 건보다 급하다. 죽은 프로세스의 잠금은 2초 뒤에 치운다.
  const change = edit => {
    if (!file) { edit(memory); return; }
    let held = false;
    try { fs.mkdirSync(path.dirname(file), {recursive: true}); } catch {}
    for (let turn = 0; turn < 30 && !held; turn++) {
      try { fs.writeFileSync(lock, token, {flag: 'wx'}); held = true; }
      catch (error) {
        if (error.code !== 'EEXIST' && error.code !== 'EPERM') break;
        try { if (Date.now() - fs.statSync(lock).mtimeMs > 2000) fs.rmSync(lock, {force: true}); } catch {}
        pause(2 + turn % 4);
      }
    }
    const temp = `${file}.${process.pid}.tmp`;
    try { const data = current(); if (data) { edit(data); fs.writeFileSync(temp, JSON.stringify(data)); fs.renameSync(temp, file); } }
    catch { try { fs.rmSync(temp, {force: true}); } catch {} }
    // 오래 걸려 잠금을 빼앗겼으면 남의 잠금이니 지우지 않는다.
    finally { if (held) try { if (fs.readFileSync(lock, 'utf8') === token) fs.rmSync(lock, {force: true}); } catch {} }
  };
  const hourOf = at => new Date(at).getHours(), dayOf = at => Math.floor((at - new Date(at).getTimezoneOffset() * 60_000) / DAY);
  // 오래된 기록은 7일마다 절반으로 옅어져, 요즘의 시간대 모습이 점수를 정한다.
  const faded = (cell, today) => { if (!cell) return {ok: 0, fail: 0, ms: 0}; const keep = 0.5 ** (Math.max(0, today - cell.day) / HALF_LIFE_DAYS); return {ok: cell.ok * keep, fail: cell.fail * keep, ms: cell.ms * keep}; };
  const rounded = cell => ({ok: +cell.ok.toFixed(3), fail: +cell.fail.toFixed(3), ms: Math.round(cell.ms), day: cell.day});
  const entryOf = (data, model) => (data.models[model] ??= {routes: {}, missing: {}});

  /** outcome: {ok:true, ms}(첫 응답까지 걸린 시간) 또는 {kind, holdMs?}. missing은 리전 단위로 기억한다. */
  function record(model, route, outcome) {
    const at = now();
    change(data => {
      const entry = entryOf(data, model);
      entry.routes ??= {}; entry.missing ??= {};
      if (outcome.kind === 'missing') { if (route.location) entry.missing[route.location] = at + MISSING_MS; return; }
      const row = (entry.routes[route.id] ??= {hours: {}}), hour = String(hourOf(at)), today = dayOf(at), cell = {...faded(row.hours[hour], today), day: today};
      if (outcome.ok) { cell.ok += 1; cell.ms += Math.min(SLOW_MS, Math.max(0, outcome.ms || 0)); delete row.until; delete row.failure; if (route.location) delete entry.missing[route.location]; }
      else { cell.fail += 1; row.failure = outcome.kind; row.until = Math.max(row.until ?? 0, at + (outcome.holdMs > 0 ? Math.min(MAX_RETRY_AFTER_HOLD_MS, outcome.holdMs) : ROUTE_HOLD_MS[outcome.kind] ?? ROUTE_HOLD_MS.server)); }
      row.hours[hour] = rounded(cell);
    });
  }

  /** 탐색 결과를 적는다. 탐색의 짧은 요청은 실제 대화의 속도를 말해 주지 않아 시간대 칸에는 넣지 않고, 리전에 모델이 있는지만 남긴다. */
  function mark(model, location, present) {
    const at = now();
    change(data => { const entry = entryOf(data, model); entry.missing ??= {}; if (present) delete entry.missing[location]; else entry.missing[location] = at + MISSING_MS; });
  }

  // 지금 시의 칸에 앞뒤 한 시간을 절반 무게로 더한다. 점수 = 성공률 × 속도 계수(평균 첫 응답이 120초면 절반).
  function scoreOf(row, at) {
    const today = dayOf(at), hour = hourOf(at); let ok = 0, fail = 0, ms = 0;
    for (const [offset, weight] of [[0, 1], [-1, 0.5], [1, 0.5]]) { const cell = faded(row?.hours?.[String((hour + offset + 24) % 24)], today); ok += cell.ok * weight; fail += cell.fail * weight; ms += cell.ms * weight; }
    const firstByteMs = (ms + PRIOR_FIRST_BYTE_MS) / (ok + 1);
    return {score: (ok + 1) / (ok + fail + 2) / (1 + firstByteMs / SLOW_MS), ok, fail, firstByteMs: ok > 0 ? ms / ok : null};
  }

  /**
   * 보낼 순서. 모델이 없다고 기억한 리전은 뺀다(기본 리전은 빼지 않는다). 미뤄지지 않은 경로가 먼저이고 그 안에서는 기본 경로, 점수 높은 순, 설정 순서다.
   * troubled: 이 요청에서 이미 혼잡으로 실패한 리전 → troubleScope 값. 해당하는 경로는 점수를 절반으로 본다.
   */
  function rank(model, routes, {primary, base, troubled} = {}) {
    const at = now(), entry = load().models[model] ?? {};
    const rows = routes.filter(route => route.location === base || !((entry.missing?.[route.location] ?? 0) > at)).map((route, index) => {
      const row = entry.routes?.[route.id], held = (row?.until ?? 0) > at ? row.until : 0, {score} = scoreOf(row, at), trouble = troubled?.get(route.location);
      return {route, index, held, first: route.id === primary, score: trouble === 'all' || (trouble === 'hub' && route.via !== 'direct') ? score / 2 : score};
    });
    rows.sort((a, b) => (a.held ? 1 : 0) - (b.held ? 1 : 0) || (a.held ? a.held - b.held : (b.first - a.first) || b.score - a.score) || a.index - b.index);
    return rows.map(row => row.route);
  }

  /** 그 경로가 미뤄져 있으면 풀리는 시각, 아니면 0. */
  const heldUntil = (model, routeId) => { const until = load().models[model]?.routes?.[routeId]?.until ?? 0; return until > now() ? until : 0; };

  /** 사람이 보는 현황: 모델마다 경로별 지금 점수, 미룸, 시간대 칸, 없는 리전. */
  function snapshot() {
    const at = now(), data = load(), today = dayOf(at);
    return {at, hour: hourOf(at), models: Object.fromEntries(Object.entries(data.models).map(([model, entry]) => [model, {
      missing: Object.entries(entry.missing ?? {}).filter(([, until]) => until > at).map(([location]) => location).sort(),
      routes: Object.entries(entry.routes ?? {}).map(([id, row]) => ({id, ...scoreOf(row, at), heldUntil: (row.until ?? 0) > at ? row.until : null, failure: (row.until ?? 0) > at ? row.failure : null,
        hours: Object.fromEntries(Object.entries(row.hours ?? {}).map(([hour, cell]) => [hour, rounded({...faded(cell, today), day: today})]))})).sort((a, b) => b.score - a.score),
    }]))};
  }
  return {record, mark, rank, heldUntil, snapshot};
}

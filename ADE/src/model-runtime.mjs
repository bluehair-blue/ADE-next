import {applyProviderOperationPolicy} from './provider-operation-policy.mjs';
import {applyCopilotFirst} from './copilot-route.mjs';
import {applyConnectionFallback} from './connection-fallback.mjs';
import {readEgressHub} from './egress-hub.mjs';
import {createRequestPacer} from './request-pacing.mjs';
import {runtimeDir as defaultRuntimeDir,routing,modelsFile} from './config.mjs';
import {configuredConnections,transportOf,CLAUDE_CLI_TRANSPORT,isGeminiProvider,claudeExecutable} from './connections.mjs';
import {readVertexLocation} from './vertex-location.mjs';
import {readVertexRoutes,createRouteBook,routeStatsFile} from './vertex-routes.mjs';
import fs from 'node:fs';
import path from 'node:path';

// Pi의 내장 목록에 얹는 파일(settings/models.json). Pi의 models.json 형식이다(로컬·호환 엔드포인트와 Pi가 아직 모르는 모델을 더하고, 내장 값을 modelOverrides로 고친다).
export const extraModelsPath = modelsFile;
const definitionsOf = connections => connections.map(connection => ({ id: connection.id, provider: connection.provider, model: connection.model, label: connection.label, transport: transportOf(connection) }));
const readJson = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
// ADE가 Pi에 얹는 자격. 로그인 파일은 읽지 않고 환경변수(settings/.env 포함)만 본다.
// Anthropic은 API 키, Vertex는 서비스 계정 키 파일과 프로젝트에 ADE가 정한 리전(vertex-endpoint.json)을 얹는다(경로 전환이 이 리전에 기댄다).
async function credential(provider,runtimeDir=defaultRuntimeDir) {
  if (provider === 'anthropic' && process.env.ANTHROPIC_API_KEY) return { type: 'api_key', key: process.env.ANTHROPIC_API_KEY };
  if (provider === 'google-vertex' && process.env.GOOGLE_APPLICATION_CREDENTIALS && fs.existsSync(process.env.GOOGLE_APPLICATION_CREDENTIALS)) {
    const keyFile = process.env.GOOGLE_APPLICATION_CREDENTIALS, metadata = readJson(keyFile);
    let project = process.env.GOOGLE_CLOUD_PROJECT || metadata?.project_id || metadata?.quota_project_id;
    if (!project) {
      const { GoogleAuth } = await import('google-auth-library');
      project = await new GoogleAuth({ keyFilename: keyFile }).getProjectId().catch(() => undefined);
    }
    if (!project) return undefined;
    return { type: 'api_key', env: { GOOGLE_APPLICATION_CREDENTIALS: keyFile, GOOGLE_CLOUD_PROJECT: project, GOOGLE_CLOUD_LOCATION: readVertexLocation({runtimeDir}) } };
  }
}

export const ownedAuthFile = runtimeDir => path.join(runtimeDir, 'pi-auth.json');
export const ownedAuthStamp = (runtimeDir = defaultRuntimeDir) => { try { return fs.statSync(ownedAuthFile(runtimeDir)).mtimeMs; } catch { return 0; } };
// pi-auth.json은 서버, Pi 콘솔, 워커 프로세스가 함께 쓴다. 갱신할 때 토큰이 바뀌는 로그인(ChatGPT, Claude 등)이 겹치면
// 한쪽 토큰이 무효가 되거나 한쪽의 저장이 다른 공급자의 변경을 덮으므로, 프로세스 사이 잠금을 잡고 파일을 다시 읽은 뒤 바꾼다.
// Pi는 잠금 안에서 받은 값으로 '아직 갱신이 필요한지'를 다시 묻으므로, 다른 프로세스가 먼저 갱신했으면 그 값을 쓴다.
// 잠금을 쥔 프로세스가 죽으면 stale 뒤에 풀린다. 기다리는 쪽이 그보다 오래 기다려야 남은 잠금을 넘겨받는다.
const LOCK_WAIT_MS = 30_000, LOCK_STALE_MS = 10_000, WINDOWS_BUSY = ['EPERM', 'EBUSY', 'EACCES'];
const pause = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(signal.reason);
  const done = () => { signal?.removeEventListener('abort', stop); resolve(); }, stop = () => { clearTimeout(id); reject(signal.reason); };
  const id = setTimeout(done, ms); signal?.addEventListener('abort', stop, { once: true });
});
// 잠금 안에서 읽는 값. 파일이 없거나 비었으면 빈 목록이고, 읽거나 풀지 못하면 멈춘다(빈 목록으로 저장하면 다른 공급자의 로그인이 지워진다).
function readStrict(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
  if (!text.trim()) return {};
  const value = JSON.parse(text.replace(/^\uFEFF/, ''));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error(`${file}의 최상위가 객체가 아닙니다.`);
  return value;
}
class OwnedCredentialFile {
  constructor(file) { this.file = file; this.queue = Promise.resolve(); }
  read(provider) { return readJson(this.file)?.[provider]; }
  all() { return readJson(this.file) ?? {}; }
  async lock(signal) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    try { fs.writeFileSync(this.file, '{}', { mode: 0o600, flag: 'wx' }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    const { default: lockfile } = await import('proper-lockfile');
    const deadline = Date.now() + LOCK_WAIT_MS, held = { lost: null };
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      // 잠금을 잃으면(잠금 폴더를 갱신하지 못하면) 기본 동작은 프로세스를 끝내는 예외라서 기록만 하고, 저장하기 전에 확인한다.
      try { held.release = await lockfile.lock(this.file, { stale: LOCK_STALE_MS, realpath: false, retries: 0, onCompromised: error => { held.lost = error; } }); return held; }
      catch (error) {
        // Windows에서는 막 지운 잠금 폴더가 잠시 EPERM을 낸다(Pi의 auth-storage와 같은 처리).
        if (!['ELOCKED', ...WINDOWS_BUSY].includes(error.code) || Date.now() >= deadline) throw error;
        await pause(Math.min(10 * 2 ** attempt, 250) * (1 + Math.random()), signal);
      }
    }
  }
  serialized(change, signal) {
    const run = this.queue.then(async () => {
      signal?.throwIfAborted();
      const held = await this.lock(signal);
      try { return await change(readStrict(this.file), held); }
      finally { await held.release().catch(() => {}); }
    });
    this.queue = run.catch(() => {});
    return run;
  }
  async save(data, held) {
    if (held?.lost) throw Error(`pi-auth.json 잠금을 잃어 저장하지 않았습니다: ${held.lost.message}`);
    const temp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(data, null, 2), { mode: 0o600 });
    // Windows에서는 다른 프로세스가 잠금 없이 읽는 순간 바꾸기가 잠시 EPERM으로 실패한다.
    for (let attempt = 0; ; attempt++) {
      try { fs.renameSync(temp, this.file); return; }
      catch (error) {
        if (!WINDOWS_BUSY.includes(error.code) || attempt >= 20) { fs.rmSync(temp, { force: true }); throw error; }
        await pause(25 * (attempt + 1));
      }
    }
  }
  modify(provider, fn, { signal } = {}) {
    return this.serialized(async (data, held) => {
      const next = await fn(data[provider]);
      if (next === undefined) return data[provider];
      await this.save({ ...data, [provider]: next }, held);
      return next;
    }, signal);
  }
  delete(provider, { signal } = {}) {
    return this.serialized(async (data, held) => { if (!(provider in data)) return; delete data[provider]; await this.save(data, held); }, signal);
  }
}

// Pi의 /login이 받은 로그인은 모두 ADE가 런타임의 pi-auth.json에 두고 갱신한다. 다른 도구의 로그인 파일은 읽지 않는다.
export class SharedCredentialStore {
  constructor({runtimeDir=defaultRuntimeDir}={}){this.runtimeDir=runtimeDir;this.owned=new OwnedCredentialFile(ownedAuthFile(runtimeDir));}
  async read(provider) { return this.owned.read(provider) ?? credential(provider,this.runtimeDir); }
  /** 이 공급자의 자격이 ADE의 로그인 파일에 있는지. */
  ownsLogin(provider) { return this.owned.read(provider) !== undefined; }
  async list() {
    const rows = new Map(Object.entries(this.owned.all()).map(([providerId, value]) => [providerId, { providerId, type: value?.type }]));
    for (const provider of new Set(configuredConnections().map(connection => connection.provider))) if (!rows.has(provider)) { const c = await credential(provider, this.runtimeDir); if (c) rows.set(provider, { providerId: provider, type: c.type }); }
    return [...rows.values()];
  }
  modify(provider, fn, options) { return this.owned.modify(provider, fn, options); }
  delete(provider, options) { return this.owned.delete(provider, options); }
}

// 워커 기록에는 연결 id를 적는다. 연결 목록 밖 공급자의 모델은 연결을 그대로 두고 '공급자/모델'로 적어, 다시 열 때 같은 공급자로 풀리게 한다.
export function workerSelection(model, family, connections = configuredConnections()) {
  const current = connections.find(d => d.id === family), known = current?.provider === model.provider ? current : connections.find(d => d.provider === model.provider && transportOf(d) !== CLAUDE_CLI_TRANSPORT);
  return known ? { provider: known.id, model: model.id } : { provider: family, model: `${model.provider}/${model.id}` };
}

// 연결마다 쓸 수 있는지는 Pi에게 묻는다. 환경변수의 API 키, 클라우드 자격, models.json의 키로 만든 연결도 켜짐으로 나온다.
// 설정에 연결 목록이 없으면 Pi가 인증을 찾은 공급자를 그대로 연결로 보인다(id와 이름은 공급자 ID, 기본 모델은 Pi가 공급자마다 정한 대화 모델).
export async function discoverProviders({runtimeDir=defaultRuntimeDir,connections=configuredConnections(),modelRuntime}={}) {
  const store = new SharedCredentialStore({runtimeDir});
  const pi = modelRuntime ?? await createModelRuntime(store, runtimeDir);
  // 인수 없는 getAvailable은 겹쳐 부르면 앞선 호출이 빈 목록을 준다(2026-11-24 실측). 공급자를 지정해 하나씩 묻고 결과를 다시 쓴다.
  const asked = new Map();
  const availableOf = provider => { if (!asked.has(provider)) asked.set(provider, Promise.resolve().then(() => pi.getAvailable(provider)).catch(() => [])); return asked.get(provider); };
  const preferredModels = await piDefaultModels();
  if (!connections.length) {
    const ordered = [];
    for (const { id: provider } of pi.getProviders()) { const models = await availableOf(provider); if (models.length) ordered.push({ id: provider, label: provider, provider, model: autoModel(provider, models, preferredModels), transport: 'pi' }); }
    connections = ordered;
  }
  return Promise.all(definitionsOf(connections).map(async definition => {
    // Claude Code를 실행하는 연결은 그 프로그램이 자기 로그인을 쓴다. 실행 파일이 있으면 켜진 것으로 본다.
    if (definition.transport === CLAUDE_CLI_TRANSPORT) {
      const executable = claudeExecutable();
      return { ...definition, configured: !!executable, available: !!executable, verified: false, expiresAt: null, status: executable ? 'configured' : 'missing_executable', authSource: 'official_claude_cli_login', providerPromptAdditions: ['Official Claude CLI also attaches environment, model, date and account context; actual sanitized attachments are recorded in the request audit.'] };
    }
    try {
      // ADE가 맡은 로그인은 요청할 때 스스로 갱신하므로 만료 시각으로 연결 여부를 가리지 않는다.
      const owned = store.ownsLogin(definition.provider), value = await store.read(definition.provider);
      const offered = await availableOf(definition.provider), ready = offered.length > 0;
      // 연결에 model을 적지 않았으면 목록을 비웠을 때와 같이 Pi가 그 공급자에 정한 대화 모델을 쓴다.
      if (!definition.model && ready) definition = { ...definition, model: autoModel(definition.provider, offered, preferredModels) };
      const authSource = owned ? 'ade_pi_login' : value ? (definition.provider === 'google-vertex' ? 'environment_service_account' : 'environment_api_key') : ready ? 'pi_configured' : undefined;
      const configured = !!value || ready;
      return { ...definition, configured, available: configured && ready, verified: false, expiresAt: null, status: !configured ? 'missing_auth' : !ready ? 'no_models' : 'configured', ...(authSource ? { authSource } : {}), providerPromptAdditions: [] };
    } catch { return { ...definition, configured: false, available: false, verified: false, status: 'auth_unavailable' }; }
  }));
}

// 공급자별 모델과 추론 수준 목록. 설치된 Pi 카탈로그와 기존 자격증명만 읽고 모델을 호출하지 않는다.
// 협의 자리의 모델 목록(/triad models)과 ADE 서버의 작업 분배 검사가 이 한 곳을 쓴다.
// 모델 선택 목록은 최신 모델이 위로 오게 한다: ID의 버전 숫자가 큰 것부터, 같으면 원래 순서. 날짜처럼 긴 숫자는 버전으로 치지 않는다.
const versionOf = id => (String(id).match(/\d+(?:\.\d+)*/g) || []).filter(part => part.length < 6).flatMap(part => part.split('.').map(Number));
export function newestFirst(models) {
  return models.map((model, index) => ({ model, index, version: versionOf(model.id) })).sort((a, b) => {
    for (let i = 0; i < Math.max(a.version.length, b.version.length); i++) { const gap = (b.version[i] ?? 0) - (a.version[i] ?? 0); if (gap) return gap; }
    return a.index - b.index;
  }).map(entry => entry.model);
}

// 연결 목록을 비웠을 때의 기본 모델은 Pi가 공급자마다 정한 대화 모델이다. 가장 새 ID를 고르면 deep-research 같은 특수 모델이 잡힌다.
// Pi가 이 표를 패키지 밖으로 내보내지 않아 설치된 파일을 직접 읽는다. 버전을 고정해 두었고, 없으면 가장 새 모델로 고른다.
let defaultModelTable;
export function piDefaultModels() {
  defaultModelTable ??= (async () => { try { return (await import(new URL('./core/model-resolver.js', import.meta.resolve('@earendil-works/pi-coding-agent')).href)).defaultModelPerProvider ?? {}; } catch { return {}; } })();
  return defaultModelTable;
}
export function autoModel(provider, models, preferred = {}) {
  return models.find(model => model.id === preferred[provider])?.id ?? newestFirst(models)[0].id;
}

export async function listProviderModels({ runtimeFactory = createRuntime } = {}) {
  const { getSupportedThinkingLevels } = await import('@earendil-works/pi-ai');
  const runtime = await runtimeFactory();
  try {
    // 연결마다 Pi가 그 자격으로 쓸 수 있다고 보는 모델이다(Copilot처럼 계정마다 열린 모델이 다른 로그인 포함). 쓸 수 없는 연결은 빈 목록이다.
    // 공급자를 지정해 하나씩 묻는다(인수 없는 getAvailable은 겹쳐 부르면 빈 목록을 준다).
    const offered = new Map();
    const keyOf = provider => provider.transport + '|' + provider.provider;
    for (const provider of runtime.providers) if (!offered.has(keyOf(provider))) offered.set(keyOf(provider), provider.transport === CLAUDE_CLI_TRANSPORT ? runtime.modelRuntime.getModels(provider.provider) : await runtime.modelRuntime.getAvailable(provider.provider).catch(() => []));
    const modelsOf = provider => offered.get(keyOf(provider)) ?? [];
    return runtime.providers.map(provider => ({
      id: provider.id, label: provider.label, defaultModel: provider.model, transport: provider.transport, available: !!provider.available,
      models: newestFirst(modelsOf(provider)).map(model => ({ id: model.id, name: model.name || model.id, thinkingLevels: getSupportedThinkingLevels(model) })),
    }));
  } finally { runtime.close(); }
}

// Gemini는 창이 약 105만 토큰이라 Pi 기본값(창이 16,384토큰 남을 때)으로는 대화가 수십만 토큰까지 자란 뒤에야 압축한다.
// Vertex 암묵 캐시는 앞부분이 같아도 가끔 통째로 빗나가고 Gemini 4는 명시 캐시가 없어서, 그때마다 대화 전체가 새 입력으로 청구된다.
// 압축을 GPT(창 272,000)와 비슷한 지점에서 시작해 미적중 한 번의 비용을 줄인다. ADE_GEMINI_COMPACT_AT(토큰 수)로 바꿀 수 있다.
export const GEMINI_COMPACT_AT = 256_000;
export function geminiCompactAt(env = process.env) {
  const value = Number(env.ADE_GEMINI_COMPACT_AT);
  return Number.isSafeInteger(value) && value > 0 ? value : GEMINI_COMPACT_AT;
}
// Pi의 compaction 설정 모양. 창이 기준보다 큰 Gemini 모델마다 "창 − 기준"을 남길 토큰으로 지정한다. 다른 공급자는 Pi 기본값 그대로다.
export function geminiCompactionSettings(modelRuntime, { compactAt = geminiCompactAt() } = {}) {
  const modelOverrides = {};
  for (const model of ['google-vertex', 'google'].flatMap(provider => modelRuntime?.getModels?.(provider) ?? [])) {
    if (model.contextWindow > compactAt) modelOverrides[`${model.provider}/${model.id}`] = { reserveTokens: model.contextWindow - compactAt };
  }
  return { modelOverrides };
}

// 다른 연결로 넘길 때 그 공급자를 지금 쓸 수 있는지. Pi가 인증을 찾은 공급자면 된다(.env에 넣은 API 키 포함).
// 공급자를 지정해 묻는다. 인수 없는 getAvailable은 여러 번 겹쳐 부르면 앞선 호출이 빈 목록을 돌려준다(2026-11-24 실측).
// Claude를 Pi로 직접 부를 수 있는지(Pi 콘솔의 /model 목록과 메인 시작 검사가 쓴다). API 키나 Pi의 /login으로 받은 로그인이 있어야 한다.
export const piCanUseAnthropic = ({ runtimeDir = defaultRuntimeDir, env = process.env } = {}) => !!env.ANTHROPIC_API_KEY || new SharedCredentialStore({ runtimeDir }).ownsLogin('anthropic');
export const connectionReadyFor = modelRuntime => async model => (await modelRuntime.getAvailable(model.provider)).some(candidate => candidate.id === model.id);

// 경유·전환 덮개 없이 Pi만.
export async function createModelRuntime(credentials, catalogDir) {
  const { ModelRuntime } = await import('@earendil-works/pi-coding-agent');
  return ModelRuntime.create({ credentials, modelsPath: extraModelsPath, refreshOnCreate: false, allowModelNetwork: false, modelsStorePath: path.join(catalogDir, 'model-catalog.json') });
}

// 연결 하나를 실제와 같은 전송으로 부른다: Anthropic 워크스페이스 헤더, Worker 경유, Vertex 경로 전환은 얹고 Copilot 먼저와 연결 전환은 얹지 않는다.
// 경로 기록은 메모리에만 두어 점검 요청이 실제 사용 기록을 바꾸지 않게 한다.
export async function createConnectionRuntime(credentials, catalogDir) {
  const runtime = await createModelRuntime(credentials, catalogDir);
  const release = applyProviderOperationPolicy(runtime, { hub: () => readEgressHub({ runtimeDir: credentials.runtimeDir }), routes: () => readVertexRoutes({ runtimeDir: credentials.runtimeDir }) });
  return { runtime, close: release };
}

export async function createRuntime({ runtimeDir, pacingRoot, onEvent = () => {} } = {}) {
  const credentials = new SharedCredentialStore({runtimeDir:pacingRoot??runtimeDir??defaultRuntimeDir});
  const modelRuntime = await createModelRuntime(credentials, runtimeDir ?? credentials.runtimeDir);
  const pacer=createRequestPacer({runtimeDir:pacingRoot??runtimeDir??defaultRuntimeDir,onWait:data=>onEvent({type:'provider_pacing',...data})});
  const routeBook=createRouteBook({file:routeStatsFile(credentials.runtimeDir)});
  const releaseOperationPolicy=applyProviderOperationPolicy(modelRuntime,{pacer,onTransport:data=>onEvent({type:'provider_transport',...data}),hub:()=>readEgressHub({runtimeDir:credentials.runtimeDir}),routes:()=>readVertexRoutes({runtimeDir:credentials.runtimeDir}),routeBook});
  const releaseConnections=applyConnectionFallback(modelRuntime,{book:routeBook,ready:connectionReadyFor(modelRuntime),onEvent});
  // 전송 정책은 실제로 보내는 공급자에 맞아야 하므로, 어디로 보낼지를 정하는 쪽을 그 바깥에 둔다.
  // 원래 연결이 준비됐는지는 Pi의 사용 가능 목록으로 본다(API 키, Pi /login 로그인, 클라우드 자격 모두).
  const nativeReady=connectionReadyFor(modelRuntime);
  // Copilot으로 먼저 보내기는 설정(routing.copilotFirst)으로 켠다. 꺼져 있어도 Gemini 서명 보정과 큰 본문 판정은 이 덮개가 계속 한다.
  const nativeProviders=[...new Set(configuredConnections().map(connection=>connection.provider).filter(provider=>provider!=='github-copilot'))];
  const route=applyCopilotFirst(modelRuntime,{readLogin:()=>routing.copilotFirst?credentials.owned.read('github-copilot'):undefined,runtimeDir:credentials.runtimeDir,onRoute:onEvent,nativeReady,nativeProviders});
  const providers = await discoverProviders({runtimeDir:credentials.runtimeDir,modelRuntime});
  onEvent({ type: 'provider_status', providers });
  return {
    modelRuntime, providers, pacer, getVertexLocation:()=>readVertexLocation({runtimeDir:credentials.runtimeDir}),
    getModel(provider, modelId) {
      // 'codex'는 옛 기록의 별칭이다. ChatGPT 로그인 공급자의 연결로 푼다.
      const list = configuredConnections(), d = list.find(d => d.id === provider) ?? list.find(d => d.provider === provider) ?? (provider === 'codex' ? list.find(d => d.provider === 'openai-codex') : undefined);
      const slash = modelId?.indexOf('/') ?? -1;
      // 모델을 고르지 않았으면 설정의 model, 그것도 없으면 탐색이 채운 기본 모델(연결 목록을 비웠거나 model을 뺀 연결)을 쓴다.
      const model = modelRuntime.getModel(d?.provider ?? provider, modelId ?? d?.model ?? providers.find(found => found.id === provider)?.model)
        ?? (slash > 0 ? modelRuntime.getModel(modelId.slice(0, slash), modelId.slice(slash + 1)) : undefined);
      if (!model) throw new Error('MODEL_NOT_IN_CATALOG');
      return model;
    },
    async refreshCredentials() { const updated = await discoverProviders({runtimeDir:credentials.runtimeDir,modelRuntime}); onEvent({ type: 'provider_status', providers: updated }); return updated; },
    acceptsLargeBody: route.acceptsLargeBody,
    close() {route.release();releaseConnections();releaseOperationPolicy();pacer.dispose?.();},
  };
}

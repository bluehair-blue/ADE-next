import fs from 'node:fs';
import path from 'node:path';
import {createAssistantMessageEventStream,getSupportedThinkingLevels} from '@earendil-works/pi-ai';

// Copilot 구독을 먼저 쓰고, Copilot이 할당량 소진이나 요청 제한(429)을 알리거나 답을 시작하기 전에 실패하면 같은 요청을 원래 연결(Codex 로그인, Anthropic API 키, Vertex)로 다시 보낸다.
// GPT·Claude·Gemini 계열로 고른 모델은 계정의 Copilot에 같은 모델이 있으면 Copilot으로 먼저 나간다.
// Copilot 계열로 직접 고른 모델은 같은 모델이 원래 연결에 있고 그 연결이 준비돼 있을 때만 넘긴다.
const COPILOT = 'github-copilot';
// 같은 모델을 Copilot은 claude-opus-5.5, Anthropic은 claude-opus-5-5로 적는다.
export const sameModel = id => id.toLowerCase().replaceAll('.', '-');
// 소진을 알리는 실제 응답은 확인하지 못했다. 알려진 안내문("exceeded your premium request allowance")과 결제·할당량 표현으로 가린다.
const EXHAUSTED = /(?<![a-z0-9])402(?![a-z0-9])|quota|allowance|payment required|usage limit|billing|out of budget/i;
const RATE_LIMITED = /(?<![a-z0-9])429(?![a-z0-9])|rate.?limit|too many requests/i;
// Pi가 만드는 오류 글은 "413 Request Entity Too Large"나 "github-copilot API error (413): ..." 꼴이다.
const TOO_LARGE = /^(?:[\w -]+ API error \(413\):|413(?:\s|:|$))|request entity too large/i;
export const allowanceExhausted = errorMessage => EXHAUSTED.test(errorMessage || '');
export const rateLimited = errorMessage => RATE_LIMITED.test(errorMessage || '');
// Copilot의 Gemini 중계가 내용도 종료 사유도 없이 스트림을 닫을 때 Pi가 내는 오류. 같은 대화를 다시 보내도 똑같이 끝나고, Vertex에 직접 보내면 정상 처리된다(2026-11-22 실측).
const EMPTY_STREAM = /stream ended without finish_reason/i;
// Copilot이나 그 앞 게이트웨이의 5xx(500~504, Cloudflare 520~530)와 끊기거나 시간이 넘은 연결. Pi의 재시도는 같은 Copilot으로 가서, 524가 120초씩 세 번 이어졌다(2026-11-22).
const UNAVAILABLE = /^(?:[\w -]+ API error \(5\d\d\):|5\d\d(?:\s|:|$)|Connection error\.|Request timed out\.|terminated(?::|$))/i;
/** Copilot의 오류가 다른 연결로 넘길 사유인지: 'exhausted'(할당량 소진), 'rate_limited'(요청 제한), 'too_large'(본문 한도), 'empty'(빈 응답), 'unavailable'(서버·게이트웨이 오류, 끊긴 연결), 그 밖은 null. */
export const copilotFailure = errorMessage => allowanceExhausted(errorMessage) ? 'exhausted' : RATE_LIMITED.test(errorMessage || '') ? 'rate_limited' : TOO_LARGE.test(errorMessage || '') ? 'too_large' : EMPTY_STREAM.test(errorMessage || '') ? 'empty' : UNAVAILABLE.test(errorMessage || '') ? 'unavailable' : null;
// 이 요청 하나에만 해당하는 사유. 다음 요청은 다시 Copilot으로 보내도록 copilot-quota.json에 남기지 않는다.
// 'slow'는 답이 시작되기 전의 침묵, 'other'는 직전 시도가 실패한 세션에서 난 그 밖의 오류다.
const ONCE = { too_large: 'copilot_body_limit', empty: 'copilot_empty_response', unavailable: 'copilot_unavailable', slow: 'copilot_slow', other: 'copilot_error' };
const ONCE_LABEL = { copilot_body_limit: 'Copilot 본문 한도', copilot_empty_response: 'Copilot 빈 응답', copilot_unavailable: 'Copilot 서버 오류', copilot_slow: 'Copilot 응답 지연', copilot_error: 'Copilot 오류' };
// 정상 응답 441건은 응답 시작까지 중앙값 5.6초, 최대 45초였고 Copilot 앞의 Cloudflare는 120초에 524를 낸다(2026-11-21~22 실측).
export const COPILOT_SILENCE_MS = 90_000;
// 한 세션에서 Copilot 시도가 연달아 실패한 횟수의 상태. 두 번째 실패에서 그 세션을 원래 연결에 고정한다.
const STRUCK = 'struck', FIXED = 'fixed';
const SILENT = Symbol('silent');
const quietFor = ms => { let id; return { passed: new Promise(resolve => { id = setTimeout(resolve, ms, SILENT); }), clear: () => clearTimeout(id) }; };
// Copilot은 본문 4.4MB를 받고 10.4MB를 413으로 거절했다(2026-11-21). 보통 이미지 10장은 base64 3.2MB 안이다(image-context).
// 이미지가 이보다 많이 실린 요청은 세부 보기라서 Copilot을 거치지 않는다.
export const COPILOT_IMAGE_CHARS = 3_400_000;
// 큰 본문을 받는다고 문서로 아는 연결. openai-codex는 한도를 몰라 뺀다.
export const LARGE_BODY = ['google-vertex', 'anthropic'];
const imageBlocks = context => (context?.messages ?? []).flatMap(message => Array.isArray(message.content) ? message.content.filter(block => block?.type === 'image' && typeof block.data === 'string') : []);
export const imageChars = context => imageBlocks(context).reduce((sum, block) => sum + block.data.length, 0);
// Vertex의 Gemini는 대화 기록의 도구 호출에 thought signature가 없으면 400으로 거절한다(2026-11-21 실측). Copilot이나 다른 모델이 만든 호출에는 서명이 없다.
// Google이 안내하는 검증 생략 값을 모델 차례마다 첫 호출에 붙인다. Pi는 base64가 아닌 서명을 지우므로 보내기 직전의 본문에서 붙인다.
const SKIP_SIGNATURE = 'context_engineering_is_the_way_to_go';
export function signForeignCalls(payload) {
  for (const content of payload?.contents ?? []) {
    const first = content.role === 'model' ? content.parts?.find(part => part.functionCall) : undefined;
    if (first && !first.thoughtSignature) first.thoughtSignature = SKIP_SIGNATURE;
  }
  return payload;
}
// AI Studio(google)도 같은 Gemini라 같은 검증을 한다고 보고 붙인다(키가 없어 실제 응답은 확인하지 못했다).
export const forProvider = (model, options) => model.provider !== 'google-vertex' && model.provider !== 'google' ? options : { ...options, onPayload: (payload, current) => { signForeignCalls(payload); return options.onPayload?.(payload, current); } };
// 언제 풀리는지 응답으로 알 수 없어서, 이 시간이 지나면 다음 요청 하나를 Copilot으로 보내 다시 확인한다. 요청 제한은 금방 풀리므로 짧게 둔다.
export const RECHECK_MS = 60 * 60 * 1000;
export const RATE_LIMIT_RECHECK_MS = 5 * 60 * 1000;
const LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
export const quotaFile = runtimeDir => path.join(runtimeDir, 'copilot-quota.json');
export const routeLabel = route => route.via === COPILOT ? 'Copilot 경유'
  : route.reason === 'copilot_session_fixed' ? 'Copilot 연속 장애 · 이 세션은 기존 연결 사용'
  : ONCE_LABEL[route.reason] ? `${ONCE_LABEL[route.reason]} · ${route.sessionFixed ? '이 세션은 계속' : '이 요청만'} 기존 연결 사용`
  : `Copilot ${route.reason === 'copilot_rate_limited' ? '요청 제한' : '할당량 소진'} · 기존 연결 사용 · ${new Date(route.recheckAt).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' })}에 다시 확인`;

function readBlock(file) { try { const value = JSON.parse(fs.readFileSync(file, 'utf8')); return { recheckAt: value.recheckAt || 0, reason: value.reason || 'copilot_exhausted' }; } catch { return { recheckAt: 0 }; } }
function saveBlock(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2));
  fs.renameSync(temp, file);
}
// 다른 모델의 한도로 만든 요청 옵션을 실제로 보낼 모델이 받는 범위로 맞춘다.
export function fitted(options, target) {
  // 호출자가 직접 실은 인증 값은 처음 고른 공급자의 것이다. 다른 공급자에는 넘기지 않고 그쪽 로그인으로 다시 풀게 한다.
  const { apiKey, headers, env, ...next } = options;
  if (next.maxTokens > target.maxTokens) next.maxTokens = target.maxTokens;
  const levels = getSupportedThinkingLevels(target).filter(level => level !== 'off');
  if (next.reasoning && !levels.includes(next.reasoning)) next.reasoning = LEVELS.slice(0, LEVELS.indexOf(next.reasoning)).reverse().find(level => levels.includes(level)) ?? levels[0];
  return next;
}
// Copilot의 모델은 창이 더 큰 경우가 있다(GPT는 Copilot 105만, Codex 27만 2천 토큰). 대화가 원래 연결의 창에 들지 못하면 넘기지 않는다.
// 토큰 수를 정확히 셀 수 없어 글자 수의 절반으로 넉넉히 잡는다. 이미지는 base64 길이가 아니라 Pi의 장당 추정치(4,800자)로 센다.
export const fitsWindow = (context, target) => (JSON.stringify(context?.messages ?? []).length - imageChars(context) + imageBlocks(context).length * 4800) / 2 < target.contextWindow * 0.8;

/**
 * readLogin(): 저장된 Copilot 로그인(없으면 undefined). nativeReady(model): 그 모델의 원래 연결을 지금 쓸 수 있는지.
 * onRoute(event): 요청이 어느 연결로 나갔는지 알린다. silenceMs: 답이 시작되기 전에 Copilot의 침묵을 기다리는 시간.
 */
// nativeProviders: Copilot 계열로 고른 모델을 넘길 원래 연결의 공급자 순서(설정의 연결 목록에서 온다).
export function applyCopilotFirst(runtime, { readLogin, runtimeDir, onRoute = () => {}, now = Date.now, nativeReady = async () => true, silenceMs = COPILOT_SILENCE_MS, nativeProviders = ['openai-codex', 'anthropic', 'google-vertex'] }) {
  const original = runtime.streamSimple, file = quotaFile(runtimeDir);
  // 세션(options.sessionId)마다 Copilot의 연속 실패를 센다. 이 런타임이 떠 있는 동안만 기억하고, 세션 ID가 없는 호출은 세지 않는다.
  const trouble = new Map();
  const twin = (model, providers) => { for (const provider of providers) { const found = runtime.getModels(provider).find(candidate => sameModel(candidate.id) === sameModel(model.id)); if (found) return found; } return undefined; };
  // 이 요청을 Copilot의 어느 모델로 보낼지와, Copilot이 받지 못할 때 대신 보낼 모델.
  const planFor = model => {
    const login = readLogin();
    if (!login) return null;
    if (model.provider === COPILOT) { const native = twin(model, nativeProviders); return native ? { copilot: model, native, chosen: COPILOT } : null; }
    const open = Array.isArray(login.availableModelIds) ? login.availableModelIds : null, copilot = twin(model, [COPILOT]);
    return copilot && (!open || open.includes(copilot.id)) ? { copilot, native: model, chosen: model.provider } : null;
  };
  runtime.streamSimple = function (model, context, options = {}) {
    const plan = planFor(model);
    if (!plan) return original.call(this, model, context, forProvider(model, options));
    const report = data => { try { onRoute({ type: 'provider_route', requested: `${model.provider}/${model.id}`, ...data }); } catch {} };
    const copilotOptions = plan.chosen === COPILOT ? options : fitted(options, plan.copilot), nativeOptions = plan.chosen === COPILOT ? fitted(options, plan.native) : options;
    // 계열에서 고른 모델은 그 연결이 사용자가 고른 것이라 그대로 넘긴다. Copilot에서 직접 고른 모델은 대신할 연결이 준비돼 있고 대화가 그 창에 들 때만 넘긴다.
    const canSwitch = async () => plan.chosen !== COPILOT || (fitsWindow(context, plan.native) && await nativeReady(plan.native));
    const out = createAssistantMessageEventStream();
    const pipe = async source => { for await (const event of source) out.push(event); out.end(); };
    const viaNative = (reason, recheckAt, sessionFixed) => { report({ via: plan.native.provider, model: plan.native.id, reason, recheckAt, ...(sessionFixed ? { sessionFixed } : {}) }); return pipe(original.call(this, plan.native, context, forProvider(plan.native, nativeOptions))); };
    const session = options.sessionId;
    // 같은 세션의 요청이 동시에 나가 함께 실패해도 한 번으로 세도록, 이 요청이 떠날 때의 상태를 기준으로 삼는다.
    let before;
    /** 이 세션의 Copilot 실패를 하나 더 센다. 직전 시도도 실패였으면 세션을 고정하고 true를 돌려준다. */
    const strike = () => { if (session == null) return false; const fixed = before !== undefined || trouble.get(session) === FIXED; trouble.set(session, fixed ? FIXED : STRUCK); return fixed; };
    const cancelled = event => event.error?.stopReason === 'aborted' || !!options.signal?.aborted;
    const forward = async () => {
      const block = readBlock(file);
      if (block.recheckAt > now() && await canSwitch()) return viaNative(block.reason, block.recheckAt);
      if (trouble.get(session) === FIXED && await canSwitch()) return viaNative('copilot_session_fixed');
      if (imageChars(context) > COPILOT_IMAGE_CHARS && await canSwitch()) return viaNative('copilot_body_limit');
      // 침묵이 길면 Copilot 요청만 끊고 넘긴다. 호출자의 취소 신호는 그대로 따른다.
      const stop = new AbortController();
      before = trouble.get(session);
      const source = original.call(this, plan.copilot, context, { ...copilotOptions, signal: options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal })[Symbol.asyncIterator]();
      // Pi는 start마다 대화에 새 메시지를 넣으므로, 한 번 내보낸 뒤에는 다른 연결의 응답으로 바꿀 수 없다.
      // 그래서 시작 알림과 추론은 붙들어 두고, 본문이나 도구 호출이 나오면 Copilot으로, 그 전에 오류나 긴 침묵이 오면 원래 연결로 정한다.
      // Copilot의 Gemini는 추론을 1만 자쯤 보낸 뒤에 빈 응답으로 끊기기도 한다(2026-11-22).
      const held = [];
      let next = source.next(), watching = true, ended = false;
      for (;;) {
        const quiet = watching ? quietFor(silenceMs) : null;
        let step = await (quiet ? Promise.race([next, quiet.passed]) : next);
        quiet?.clear();
        if (step === SILENT) {
          const able = !options.signal?.aborted && await canSwitch();
          // 넘길 수 있는지 확인하는 사이에 Copilot이 이벤트를 보냈으면 그것을 따른다.
          step = await Promise.race([next, SILENT]);
          if (step === SILENT) {
            if (able && !options.signal?.aborted) { stop.abort(); return viaNative(ONCE.slow, undefined, strike()); }
            watching = false;
            continue;
          }
        }
        if (step.done) { ended = true; break; }
        const event = step.value;
        if (event.type === 'start' || event.type.startsWith('thinking_')) { held.push(event); next = source.next(); continue; }
        if (event.type === 'error' && !cancelled(event)) {
          const known = copilotFailure(event.error?.errorMessage);
          if (known === 'exhausted' || known === 'rate_limited') {
            if (await canSwitch()) {
              const reason = known === 'exhausted' ? 'copilot_exhausted' : 'copilot_rate_limited', recheckAt = now() + (known === 'exhausted' ? RECHECK_MS : RATE_LIMIT_RECHECK_MS);
              // 기록을 못 써도 이 요청은 넘긴다. 그때는 다음 요청이 Copilot을 다시 두드릴 뿐이다.
              try { saveBlock(file, { recheckAt, reason, at: new Date(now()).toISOString(), message: event.error.errorMessage }); } catch {}
              return viaNative(reason, recheckAt);
            }
          } else {
            const failure = known ?? (before !== undefined ? 'other' : null), fixed = strike();
            if (failure && await canSwitch()) return viaNative(ONCE[failure], undefined, fixed);
          }
        }
        report({ via: COPILOT, model: plan.copilot.id });
        held.push(event);
        break;
      }
      for (const event of held) out.push(event);
      const settle = event => { if (event.type === 'done' && trouble.get(session) === STRUCK) trouble.delete(session); else if (event.type === 'error' && !cancelled(event) && !['exhausted', 'rate_limited'].includes(copilotFailure(event.error?.errorMessage))) strike(); };
      if (!ended) {
        // 붙든 것의 마지막이 done이면 여기서 센다. 오류는 위에서 이미 셌다.
        if (held.at(-1).type === 'done') settle(held.at(-1));
        for (let step = await source.next(); !step.done; step = await source.next()) { settle(step.value); out.push(step.value); }
      }
      out.end();
    };
    void forward();
    return out;
  };
  /** 이 요청이 큰 본문으로 Copilot 아닌 연결에 갈 수 있는지. 세부 이미지를 실을지 정하는 쪽(image-context)이 묻는다. */
  const acceptsLargeBody = async (model, context) => {
    const plan = planFor(model), target = plan ? plan.native : model;
    return LARGE_BODY.includes(target.provider) && (!plan || plan.chosen !== COPILOT || (fitsWindow(context, plan.native) && await nativeReady(plan.native)));
  };
  return { release: () => { runtime.streamSimple = original; }, acceptsLargeBody };
}

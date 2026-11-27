import {createAssistantMessageEventStream,isRetryableAssistantError} from '@earendil-works/pi-ai';
import {sameModel,rateLimited,fitted,fitsWindow,forProvider,imageChars,COPILOT_IMAGE_CHARS,LARGE_BODY} from './copilot-route.mjs';
import {brokenStream} from './vertex-routes.mjs';

// 고른 연결이 혼잡이나 서버 오류로 답을 시작하지 못하면, 같은 모델을 가진 등록된 다른 연결(공급자)로 같은 요청을 다시 보낸다.
// 후보는 Pi가 쓸 수 있다고 하는 공급자에서 찾으므로, ADE의 .env에 API 키를 넣으면(GEMINI_API_KEY, OPENAI_API_KEY 등) 그 연결이 저절로 후보가 된다.
// Copilot으로 먼저 보내는 일은 바깥의 copilot-route가, Vertex 안에서 리전과 나가는 길을 바꾸는 일은 안쪽의 provider-operation-policy가 한다.
const COPILOT = 'github-copilot';
// 요청 하나가 거치는 연결 수의 한도. 고른 연결의 자리는 늘 남겨 둔다.
export const MAX_CONNECTIONS = 3;
// 쓸 수 있는 연결인지 다시 확인하는 간격. 키는 .env에 넣고 다시 켜야 읽히므로 자주 볼 까닭이 없다.
export const READY_TTL_MS = 300_000;
// 쓸 수 있는지 묻는 일이 끝나지 않으면 그 연결은 없는 것으로 치고 넘어간다.
const READY_WAIT_MS = 5000;
/** 기록부에 적는 연결의 이름. 리전이 없어서 '모델이 없는 리전' 판정을 받지 않는다. */
export const connectionRoute = provider => ({id: 'api@' + provider, via: 'api', location: undefined});
export const connectionLabel = event => `연결 전환 · ${event.via}`;
// Pi가 같은 연결로 다시 보내 볼 만하다고 보는 오류(429, 5xx, 과부하, 끊긴 연결). 그런 오류일 때만 다른 연결로 넘긴다.
const transient = errorMessage => isRetryableAssistantError({stopReason: 'error', errorMessage});
const errorEvent = (model, errorMessage, stopReason = 'error') => ({type: 'error', reason: stopReason, error: {role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id, usage: {}, stopReason, errorMessage, timestamp: Date.now()}});

/**
 * book: 경로 기록부(vertex-routes의 createRouteBook). 연결도 경로처럼 실패하면 미루고 시간대별 기록으로 순서를 정한다.
 * ready(model): 그 공급자의 연결을 지금 쓸 수 있는지. onEvent: 어느 연결로 넘어갔는지 알린다.
 */
export function applyConnectionFallback(runtime, {book, ready = async () => true, onEvent = () => {}, now = Date.now, maxConnections = MAX_CONNECTIONS, readyTtlMs = READY_TTL_MS} = {}) {
  const original = runtime.streamSimple;
  // switched: 지금 쓰는(써 보는) 연결이 고른 연결이 아닌지. 상태줄은 이 값으로 띄우고 지운다. 이 런타임의 요청들이 표시 하나를 함께 쓴다.
  let labelled = false;
  const report = (data, switched) => { labelled = switched; try { onEvent({type: 'provider_connection', ...data, switched}); } catch {} };
  const clear = (requested, model) => { if (labelled) report({phase: 'cleared', requested, via: model.provider, model: model.id}, false); };
  // 연결을 쓸 수 있는지는 잠깐 기억해 둔다. 쓸 수 있는 다른 연결이 없다고 확인된 모델은 감싸지 않고 그대로 보내기 위해서다.
  const readiness = new Map();
  const readyState = twin => {
    const name = `${twin.provider}/${twin.id}`, known = readiness.get(name);
    if (known && now() - known.at < readyTtlMs) return known;
    const late = new Promise(resolve => { setTimeout(resolve, READY_WAIT_MS, false).unref?.(); });
    const state = {at: now(), settled: undefined, promise: Promise.race([Promise.resolve().then(() => ready(twin)).then(Boolean, () => false), late])};
    state.promise.then(value => { state.settled = value; });
    readiness.set(name, state);
    return state;
  };
  runtime.streamSimple = function (model, context, options = {}) {
    const requested = `${model.provider}/${model.id}`;
    if (model.provider === COPILOT) { clear(requested, model); return original.call(this, model, context, options); }
    const sameId = sameModel(model.id);
    // 쓸 수 없다고 확인된 연결을 뺀 나머지. 아직 모르는 연결은 실패했을 때 확인한다.
    const possible = runtime.getModels().filter(twin => twin.provider !== model.provider && twin.provider !== COPILOT && sameModel(twin.id) === sameId).map(twin => ({twin, state: readyState(twin)})).filter(({state}) => state.settled !== false);
    if (!possible.length) { clear(requested, model); return original.call(this, model, context, options); }

    // 기록부의 모델 이름은 Vertex 경로가 쓰는 것과 같게 고른 연결의 ID를 그대로 쓴다.
    const out = createAssistantMessageEventStream(), key = model.id, primary = {model, options, route: connectionRoute(model.provider)};
    const aborted = () => !!options.signal?.aborted, cancelled = event => event.error?.stopReason === 'aborted' || aborted();
    // 기록부에 적다가 난 오류가 이미 내보낸 답을 망치지 않게 한다.
    const note = (route, outcome) => { try { book.record(key, route, outcome); } catch {} };
    let pool, flowing = null;
    // 대화가 창에 들고, 이미지가 많은 요청이면 큰 본문을 받는다고 아는 연결만 후보다.
    const alternates = async () => pool ??= await (async () => {
      const found = [], heavy = imageChars(context) > COPILOT_IMAGE_CHARS;
      for (const {twin, state} of possible) if (await state.promise && fitsWindow(context, twin) && (!heavy || LARGE_BODY.includes(twin.provider))) found.push({model: twin, options: forProvider(twin, fitted(options, twin)), route: connectionRoute(twin.provider)});
      return found;
    })();
    // 한 연결로 보내 본다. 답이 시작되면 그 연결로 정해 끝까지 흘리고 {last, firstMs}를, 답이 시작되기 전에 오류로 끝나면 그때까지의 이벤트를 {events, errorMessage}로 돌려준다.
    // Pi는 start마다 대화에 새 메시지를 넣으므로 start는 붙들어 두고, 그다음 이벤트가 오류가 아닐 때 함께 내보낸다. 추론은 붙들지 않아 실시간으로 보인다.
    const attempt = async target => {
      const held = [], started = now();
      try {
        const source = original.call(this, target.model, context, target.options)[Symbol.asyncIterator]();
        for (let step = await source.next(); !step.done; step = await source.next()) {
          const event = step.value;
          if (event.type === 'start') { held.push(event); continue; }
          if (event.type === 'error' && !cancelled(event)) return {events: [...held, event], errorMessage: event.error?.errorMessage};
          flowing = target;
          const firstMs = now() - started;
          // 취소로 끝난 시도는 어느 연결이 답했다고 알리지 않는다.
          if (event.type !== 'error') { if (target !== primary) report({phase: 'served', requested, via: target.model.provider, model: target.model.id}, true); else if (labelled) report({phase: 'served', requested, via: model.provider, model: model.id}, false); }
          for (const kept of held) out.push(kept);
          out.push(event);
          let last = event;
          for (let rest = await source.next(); !rest.done; rest = await source.next()) { last = rest.value; out.push(last); }
          return {last, firstMs};
        }
        flowing = target;
        for (const kept of held) out.push(kept);
        return {};
      } catch (error) {
        // 답을 내보내기 시작한 뒤의 예외는 숨길 수 없다. 그 전의 예외는 이 연결의 실패로 다룬다(다른 연결의 예외가 밖으로 나가지 않는다).
        if (flowing) throw error;
        const errorMessage = String(error?.message ?? error);
        return {events: [...held, errorEvent(target.model, errorMessage)], errorMessage};
      }
    };
    // 끝까지 온 답만 성공으로 센다. 답하던 연결이 도중에 끊겼으면 미뤄, Pi의 재시도가 다른 연결로 나가게 한다(Vertex는 경로 단위로 이미 미룬다).
    const settle = async (target, {last, firstMs}) => {
      try {
        if (!last || aborted() || !(await alternates()).length) return;
        if (last.type === 'done') note(target.route, {ok: true, ms: firstMs});
        else if (last.type === 'error' && last.error?.stopReason !== 'aborted' && target.model.provider !== 'google-vertex' && brokenStream(last.error?.errorMessage)) note(target.route, {kind: 'stream'});
      } catch {}
    };
    const forward = async () => {
      const tried = new Set(), heldAtStart = book.heldUntil(key, primary.route.id) > 0;
      // kept: 고른 연결의 실패. 다른 연결이 모두 실패하면 이것을 내보내 Pi가 전처럼 재시도한다. 다른 연결의 오류는 내보내지 않는다.
      // suspects: 고른 연결을 써 보기 전에 요청을 거절한 다른 연결들. 요청 자체의 문제일 수 있어 고른 연결의 답을 본 뒤에 탓한다.
      let kept = null, previous = null, primaryNext = false;
      const suspects = [];
      for (;;) {
        const primaryTried = tried.has(primary.route.id);
        let target = (!tried.size && !heldAtStart) || (primaryNext && !primaryTried) ? primary : null;
        if (!target) {
          // 취소됐으면 다른 연결을 부르지 않는다.
          if (aborted()) break;
          // 방금 실패해 미뤄 둔 연결은 다시 두드리지 않는다. 고른 연결의 자리는 남겨 두어, 다른 연결만 돌다 끝나지 않게 한다.
          const open = (await alternates()).filter(candidate => !tried.has(candidate.route.id) && !book.heldUntil(key, candidate.route.id));
          const first = maxConnections - tried.size - (primaryTried ? 0 : 1) > 0 ? book.rank(key, open.map(candidate => candidate.route))[0] : undefined;
          target = open.find(candidate => candidate.route.id === first?.id) ?? (primaryTried ? null : primary);
        }
        if (!target) break;
        tried.add(target.route.id);
        if (previous) report({phase: 'switch', requested, from: previous.provider, via: target.model.provider, model: target.model.id, reason: previous.kind}, target !== primary);
        const result = await attempt(target);
        if (!result.events) {
          out.end();
          // 고른 연결이 답했으니 요청은 멀쩡했다. 앞서 거절한 연결들이 문제였다.
          if (target === primary) for (const route of suspects) note(route, {kind: 'refused'});
          await settle(target, result);
          return;
        }
        // 일시적이지 않은 오류(키가 틀렸거나 그 API가 대화 기록을 받지 않음)를 낸 다른 연결은 오래 미룬다.
        const passing = transient(result.errorMessage), kind = !passing ? 'refused' : rateLimited(result.errorMessage) ? 'capacity' : 'server';
        if (target === primary) {
          kept = result;
          if (passing) for (const route of suspects) note(route, {kind: 'refused'});
          suspects.length = 0;
          // 요청 자체의 문제는 다른 연결로 넘기지 않는다. 넘길 연결이 없을 때도 기록부를 건드리지 않고 끝낸다.
          if (!passing || !(await alternates()).length) break;
          note(target.route, {kind});
        } else {
          report({phase: 'skipped', requested, via: target.model.provider, model: target.model.id, reason: kind}, false);
          if (!passing && !primaryTried) { suspects.push(target.route); primaryNext = true; } else note(target.route, {kind});
        }
        previous = {provider: target.model.provider, kind};
      }
      // 고른 연결은 취소됐을 때 말고는 반드시 한 번 써 보므로, kept가 없으면 취소된 것이다.
      for (const event of aborted() || !kept ? [errorEvent(model, 'Request was aborted', 'aborted')] : kept.events) out.push(event);
      out.end();
    };
    forward().catch(error => { try { out.push(errorEvent((flowing ?? primary).model, String(error?.message ?? error))); } catch {} out.end(); });
    return out;
  };
  return () => { runtime.streamSimple = original; };
}

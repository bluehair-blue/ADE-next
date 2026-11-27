import {mkdirSync, writeFileSync, renameSync, rmSync} from 'node:fs';
import {resolve, join} from 'node:path';
import {changedFile} from './changed-file.mjs';
import {randomUUID} from 'node:crypto';
import {setTimeout as abortableTimer} from 'node:timers/promises';

// Shared settings, process-local scheduling. This is not a cross-process coordinator.
const schedules = new Map();
const choices = ['off', '5', '10', '20', '30', '60'];
const abortError = signal => signal?.reason ?? new DOMException('Request cancelled', 'AbortError');
function checkAbort(signal) { if (signal?.aborted) throw abortError(signal); }
function waitFor(promise, signal) {
  if (!signal) return promise;
  checkAbort(signal);
  return new Promise((resolveWait, rejectWait) => {
    const abort = () => { cleanup(); rejectWait(abortError(signal)); };
    const cleanup = () => signal.removeEventListener('abort', abort);
    signal.addEventListener('abort', abort, {once: true});
    promise.then(value => { cleanup(); resolveWait(value); }, error => { cleanup(); rejectWait(error); });
  });
}
export function createRequestPacer({runtimeDir, now = Date.now, sleep = abortableTimer, onWait = () => {}}) {
  const directory = resolve(runtimeDir);
  const file = join(directory, 'request-pacing.json');
  const owned = new Map();
  let disposed = false;
  const prune = (key, schedule) => {
    if (!schedule.references && !schedule.pending && schedules.get(key) === schedule) schedules.delete(key);
  };
  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const [key, schedule] of owned) { schedule.references--; prune(key, schedule); }
    owned.clear();
  }
  // 기다리는 동안 250ms마다 불리므로 파일이 바뀌었을 때만 다시 읽는다.
  const getIntervalSeconds = changedFile(file, text => {
    if (text === null) return 0;
    let value;
    try { value = JSON.parse(text).geminiIntervalSeconds; } catch { return 0; }
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 3600 ? value : 0;
  });
  function setIntervalSeconds(seconds) {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0 || seconds > 3600) throw new RangeError('간격은 0~3600초의 숫자여야 합니다.');
    mkdirSync(directory, {recursive: true});
    const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify({geminiIntervalSeconds: seconds}) + '\n', {encoding: 'utf8', flag: 'wx'});
      renameSync(temporary, file);
    } finally { rmSync(temporary, {force: true}); }
    return seconds;
  }
  async function beforeRequest({provider, model, signal, notBefore = 0} = {}) {
    if (disposed) throw new Error('Request pacer is disposed');
    checkAbort(signal);
    const modelId = typeof model === 'string' ? model : model?.id;
    if (!String(modelId ?? '').toLowerCase().startsWith('gemini')) return;
    const key = `${directory}\0${provider}\0${modelId}`;
    let schedule = schedules.get(key);
    if (!schedule) { schedule = {tail: Promise.resolve(), lastStart: undefined, references: 0, pending: 0}; schedules.set(key, schedule); }
    if (!owned.has(key)) { owned.set(key, schedule); schedule.references++; }
    schedule.pending++;
    const readRetryAt = () => {
      const value = typeof notBefore === 'function' ? notBefore() : notBefore;
      return Number.isFinite(value) ? Math.max(0, value) : 0;
    };
    const previous = schedule.tail;
    let release;
    const own = new Promise(done => { release = done; });
    // Keep successors behind predecessors even if this queued request aborts early.
    schedule.tail = previous.then(() => own);
    let waited = false;
    let emittedDeadline;
    let reason = 'manual';
    const emit = (status, delayMs = 0, nextAttemptAt = now()) => {
      try { onWait({status, delayMs, nextAttemptAt: new Date(nextAttemptAt).toISOString(), provider, model: modelId, reason}); } catch { /* telemetry must not block requests */ }
    };
    try {
      const retryAt = readRetryAt();
      const interval = getIntervalSeconds() * 1000;
      const initialManual = interval && schedule.lastStart !== undefined ? schedule.lastStart + interval : 0;
      const initialNext = Math.max(initialManual, retryAt);
      reason = retryAt > initialManual ? 'retry_after' : 'manual';
      if (now() < initialNext) {
        waited = true; emittedDeadline = initialNext; emit('waiting', initialNext - now(), initialNext);
      }
      await waitFor(previous, signal);
      for (;;) {
        checkAbort(signal);
        const retryAt = readRetryAt();
        const intervalMs = getIntervalSeconds() * 1000;
        const manualNext = intervalMs && schedule.lastStart !== undefined ? schedule.lastStart + intervalMs : 0;
        const next = Math.max(manualNext, retryAt);
        reason = retryAt > manualNext ? 'retry_after' : 'manual';
        const delay = Math.max(0, next - now());
        if (!delay) break;
        if (!waited || emittedDeadline !== next) { waited = true; emittedDeadline = next; emit('waiting', delay, next); }
        // Re-read settings during waits so /pace off takes effect without a restart.
        await sleep(Math.min(delay, 250), undefined, {signal});
      }
      checkAbort(signal);
      schedule.lastStart = now();
      if (waited) emit('requesting');
    } catch (error) {
      if (waited) emit('cancelled');
      throw error;
    } finally { release(); schedule.pending--; prune(key, schedule); }
  }
  return {beforeRequest, getIntervalSeconds, setIntervalSeconds, dispose};
}

export function installPaceCommand(pi, {pacer}) {
  pi.registerCommand('pace', {
    description: 'Gemini 요청 간격 설정 (off 또는 0~3600초)',
    getArgumentCompletions: prefix => choices.filter(value => value.startsWith(prefix.trim())).map(value => ({value, label: value === 'off' ? 'off · 추가 대기 없음' : `${value}초`})),
    handler: async (args, ctx) => {
      try {
        let value = args?.trim();
        if (!value) {
          value = await ctx.ui.select(`Gemini 요청 간격 · 현재 ${pacer.getIntervalSeconds()}초`, choices);
          if (value === undefined) return;
        }
        if (value !== 'off' && !/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value)) throw new RangeError('/pace off 또는 /pace 0~3600 을 입력하세요.');
        const seconds = pacer.setIntervalSeconds(value === 'off' ? 0 : Number(value));
        ctx.ui.notify(seconds ? `Gemini 요청 간격 ${seconds}초 · 실행 중인 각 프로세스에 적용` : 'Gemini 추가 대기 해제', 'info');
      } catch (error) { ctx.ui.notify(error.message, 'error'); }
    },
  });
}

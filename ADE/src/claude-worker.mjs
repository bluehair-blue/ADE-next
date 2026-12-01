// Anthropic 계열 위임 워커를 Claude Code CLI 구독으로 먼저 실행하고,
// 주간 잔여량이 20% 미만이거나 CLI가 실패하면 같은 워커의 Pi 세션(Copilot → Anthropic API)으로 인계한다.
import { runClaude } from './claude-runtime.mjs';
import {
  DEFAULT_CLAUDE_RESERVE_RATIO,
  classifyClaudeError,
  claudeFallbackLabel,
  claudeQuotaBlock,
  forgetClaudeExhausted,
  readClaudeQuotaSummary,
  recordClaudeRateLimit,
  rememberClaudeExhausted,
} from './claude-quota.mjs';
import { handoffMessage } from './agy-worker.mjs';

const MISSED_TURNS = 3;

export const claudeRouteLabel = (result, served) => {
  if (result.status === 'ok') {
    const pct = typeof result.weeklyRemaining === 'number' ? ` · 주간 ${Math.round(result.weeklyRemaining * 100)}%` : '';
    return `Claude CLI 구독 · ${result.model}${pct}`;
  }
  return claudeFallbackLabel(result) + (served ? ` → ${served}` : '');
};

/**
 * 워커 하나의 "Claude CLI 먼저".
 * 주간 잔여 >= reserveRatio이면 공식 Claude Code CLI(구독)로 실행하고,
 * 미만(< 20%)이거나 실패하면 Pi 세션(Copilot → Anthropic API)에 앞 대화를 붙여 넘긴다.
 */
export function createClaudeCliFirst({
  enabled,
  exe,
  runtimeDir,
  provider,
  worker,
  project,
  tools,
  getPromptText,
  getNotice = () => undefined,
  connectionLabel,
  emit,
  isCancelled = () => false,
  requestParts = false,
  trace = () => {},
  reserveRatio = DEFAULT_CLAUDE_RESERVE_RATIO,
  now = Date.now,
  runImpl = runClaude,
}) {
  let controller, running, nativeSessionId = worker?.nativeSessionId, missed = [], piTookOver = false, handoff, shown;
  const eligible = () => enabled && provider === 'anthropic';
  const report = data => {
    if (data.label === shown) return;
    shown = data.label;
    emit('route', data);
  };
  const forPi = (message, attempt) => ({ message: handoffMessage(message, { missed, attempt }) });

  async function attempt({ runId, message }) {
    if (!eligible()) return forPi(message);
    if (!exe()) {
      handoff = { status: 'missing', message: 'Claude CLI 실행 파일을 찾지 못했습니다.' };
      report({ via: 'connection', label: claudeRouteLabel(handoff, connectionLabel), reason: handoff.message });
      return forPi(message);
    }
    const blocked = claudeQuotaBlock(runtimeDir, { now: now(), reserveRatio });
    if (blocked) {
      handoff = blocked;
      report({ via: 'connection', label: claudeRouteLabel(blocked, connectionLabel) });
      return forPi(message);
    }
    controller = new AbortController();
    let toolSteps = 0, wrote = false, lastResetAt = null, lastWeeklyRemaining = null;
    const notice = getNotice();
    const userMessage = notice ? `${notice}\n\n${message}` : message;
    try {
      const result = await runImpl({
        worker,
        project,
        promptText: getPromptText(),
        message: userMessage,
        runtimeDir,
        requestParts,
        runId,
        tools,
        sessionId: nativeSessionId,
        signal: controller.signal,
        onRateLimit: info => {
          try {
            const saved = recordClaudeRateLimit(runtimeDir, info, { now: now(), reserveRatio });
            if (saved?.weekly && typeof saved.weekly.remaining === 'number') lastWeeklyRemaining = saved.weekly.remaining;
            if (saved?.exhaustedUntil) lastResetAt = saved.exhaustedUntil;
          } catch {}
        },
        onEvent: e => {
          if (e.type === 'native_session') nativeSessionId = e.nativeSessionId;
          if (e.type === 'output' && e.delta) wrote = true;
          if (e.type === 'tool_start') toolSteps++;
          const name = e.name === 'Write' ? 'write' : e.name === 'Edit' ? 'edit' : e.name;
          emit(e.type, { ...e, ...(name ? { name } : {}), ...(e.args?.file_path ? { args: { ...e.args, path: e.args.file_path } } : {}) });
          if (e.type === 'tool_end' && ['write', 'edit'].includes(name) && !e.isError) emit('files_changed', {});
        },
      });
      nativeSessionId = result.sessionId ?? nativeSessionId;
      try { forgetClaudeExhausted(runtimeDir); } catch {}
      const summary = readClaudeQuotaSummary(runtimeDir, { now: now(), reserveRatio });
      const weeklyRemaining = lastWeeklyRemaining ?? summary.weeklyRemaining;
      missed = [...missed, { instruction: message, answer: result.text }].slice(-MISSED_TURNS);
      report({ via: 'claude-cli', label: claudeRouteLabel({ status: 'ok', model: worker.model, weeklyRemaining }) });
      trace('claude_cli.result', { status: 'ok', model: worker.model, weeklyRemaining, usage: result.usage });
      return { completion: { type: 'run_finished', data: { text: result.text, nativeSessionId, usage: result.usage } } };
    } catch (error) {
      if (isCancelled() || error?.name === 'AbortError') return { completion: { type: 'cancelled', data: {} } };
      const status = classifyClaudeError(error);
      let recheckAt;
      if (status === 'exhausted') {
        try { recheckAt = rememberClaudeExhausted(runtimeDir, { now: now(), resetAt: lastResetAt, message: error.message }); } catch {}
      }
      handoff = { status, message: error.message, ...(recheckAt ? { recheckAt } : {}) };
      trace('claude_cli.fallback', { status, message: error.message, toolSteps, recheckAt }, 'warn');
      report({ via: 'connection', label: claudeRouteLabel(handoff, connectionLabel), reason: String(error.message || '').replace(/\s+/g, ' ').slice(0, 300) });
      if (wrote) emit('output', { delta: `\n\n---\n${claudeRouteLabel(handoff, connectionLabel)}\n\n` });
      return forPi(message, { result: handoff, toolSteps });
    } finally {
      controller = undefined;
    }
  }

  return {
    get active() { return !!controller; },
    get nativeSessionId() { return nativeSessionId; },
    async abort() { controller?.abort(); await running?.catch(() => {}); },
    servedBy(label) { if (handoff && label) report({ via: 'connection', label: claudeRouteLabel(handoff, label) }); },
    delivered() { missed = []; piTookOver = true; },
    run({ runId, taskId, continuation, message }) {
      handoff = shown = undefined;
      if (!eligible()) return Promise.resolve({ message });
      // 이미 Pi 세션이 이어받은 뒤의 연속 실행은 문맥이 끊기지 않게 Pi 세션에 둔다.
      if (continuation && piTookOver) return Promise.resolve(forPi(message));
      // 손으로 시작한 단독 실행(taskId 없음)도 위임과 같게 CLI를 먼저 쓰되, 이미 Pi가 맡았으면 유지한다.
      if (!taskId && piTookOver) return Promise.resolve(forPi(message));
      return running = attempt({ runId, message }).finally(() => { running = undefined; });
    },
  };
}

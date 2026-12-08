import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CLAUDE_RETRY_MS,
  classifyClaudeError,
  claudeFallbackLabel,
  claudeQuotaBlock,
  extractClaudeRateLimit,
  recordClaudeRateLimit,
  rememberClaudeExhausted,
  forgetClaudeExhausted,
} from '../src/claude-quota.mjs';
import { createClaudeCliFirst, claudeRouteLabel } from '../src/claude-worker.mjs';

function tempDir(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ade-claude-worker-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

const rateEvent = (fiveUtil, sevenUtil, { status = 'allowed', resetsAt = 1800000000, weeklyResetsAt = 1800500000 } = {}) => ({
  status,
  resetsAt,
  rateLimitType: 'five_hour',
  unifiedWindows: {
    five_hour: { utilization: fiveUtil, resetsAt },
    seven_day: { utilization: sevenUtil, resetsAt: weeklyResetsAt },
  },
});

test('Claude weekly reserve guard triggers only when seven_day remaining drops below 20%, ignoring five_hour reserve', t => {
  const runtimeDir = tempDir(t);
  const now = 1_794_400_000_000;
  const weeklyResetSec = Math.floor((now + 3 * 86_400_000) / 1000);
  const fiveResetSec = Math.floor((now + 3_600_000) / 1000);

  // 5시간 한도가 10% 남아도 주간 한도가 70% 남았으면 선제 인계하지 않는다.
  const parsed = extractClaudeRateLimit(rateEvent(0.90, 0.30, { resetsAt: fiveResetSec, weeklyResetsAt: weeklyResetSec }));
  assert.ok(Math.abs(parsed.fiveHour.remaining - 0.10) < 1e-9);
  assert.ok(Math.abs(parsed.weekly.remaining - 0.70) < 1e-9);
  recordClaudeRateLimit(runtimeDir, rateEvent(0.90, 0.30, { resetsAt: fiveResetSec, weeklyResetsAt: weeklyResetSec }), { now, reserveRatio: 0.2 });
  assert.equal(claudeQuotaBlock(runtimeDir, { now, reserveRatio: 0.2 }), null);

  // 주간 한도가 18% 남으면(utilization 0.82) reserve_low 플래그가 서고 주간 reset_time까지 유지된다.
  recordClaudeRateLimit(runtimeDir, rateEvent(0.25, 0.82, { resetsAt: fiveResetSec, weeklyResetsAt: weeklyResetSec }), { now, reserveRatio: 0.2 });
  const block = claudeQuotaBlock(runtimeDir, { now, reserveRatio: 0.2 });
  assert.equal(block.status, 'reserve_low');
  assert.ok(Math.abs(block.remaining - 0.18) < 1e-9);
  assert.equal(block.recheckAt, weeklyResetSec * 1000);
  assert.match(claudeFallbackLabel(block), /^Claude CLI 주간 잔여 18% · 기존 연결 사용/);

  // 주간 리셋 시각이 지나면 플래그가 해제된다.
  assert.equal(claudeQuotaBlock(runtimeDir, { now: weeklyResetSec * 1000 + 1, reserveRatio: 0.2 }), null);
});

test('reactive rate limit rejection blocks Claude CLI until resetsAt and clears after a successful run', t => {
  const runtimeDir = tempDir(t);
  const now = 1_794_400_000_000;
  const resetAt = now + 1_800_000;
  const until = rememberClaudeExhausted(runtimeDir, { now, resetAt, message: 'rate limit exceeded' });
  assert.equal(until, resetAt);
  assert.equal(claudeQuotaBlock(runtimeDir, { now })?.status, 'exhausted');
  forgetClaudeExhausted(runtimeDir);
  assert.equal(claudeQuotaBlock(runtimeDir, { now }), null);
  // resetAt이 없으면 첫 실패는 5분 뒤 재확인한다.
  assert.equal(rememberClaudeExhausted(runtimeDir, { now, message: '429' }), now + CLAUDE_RETRY_MS);
  assert.equal(classifyClaudeError(new Error('Hit your usage limit (429)')), 'exhausted');
  assert.equal(classifyClaudeError(new Error('Please run claude auth login')), 'logged_out');
  // 2026-12-07에 만료된 로그인이 '오류'로 분류돼 인계 표시에 원인이 드러나지 않았다.
  assert.equal(classifyClaudeError(new Error('Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again')), 'logged_out');
  assert.equal(classifyClaudeError(new Error('proxy could not authenticate the TLS certificate; run gh auth login for GitHub')), 'failed');
  assert.equal(classifyClaudeError(Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })), 'missing');
});

test('createClaudeCliFirst uses Claude CLI first, records weekly usage, and hands off to Pi (Copilot/API) once below 20%', async t => {
  const runtimeDir = tempDir(t);
  const events = [];
  const calls = [];
  let clock = 1_794_400_000_000;
  const weeklyResetSec = Math.floor((clock + 2 * 86_400_000) / 1000);
  let nextRate = rateEvent(0.30, 0.81, { weeklyResetsAt: weeklyResetSec });

  const claudeCli = createClaudeCliFirst({
    enabled: true,
    exe: () => 'claude.exe',
    runtimeDir,
    provider: 'anthropic',
    worker: { id: 'w1', model: 'claude-fable-5-2', thinkingLevel: 'high' },
    project: { id: 'p1', path: runtimeDir },
    tools: [],
    getPromptText: () => 'prompt',
    connectionLabel: 'Claude 연결',
    emit: (type, data) => events.push({ type, ...data }),
    reserveRatio: 0.2,
    now: () => clock,
    runImpl: async input => {
      calls.push(input);
      input.onRateLimit(nextRate);
      input.onEvent({ type: 'output', delta: '구현 완료' });
      return { text: '구현 완료', sessionId: '11111111-1111-1111-1111-111111111111', usage: { input_tokens: 100, output_tokens: 20 } };
    },
  });

  // 1회차: 아직 기록이 없으므로 Claude CLI로 실행되고, 끝난 뒤 주간 잔여 19%가 기록된다.
  const first = await claudeCli.run({ runId: 'r1', taskId: 't1', message: '기능 구현해 줘' });
  assert.equal(first.completion.type, 'run_finished');
  assert.equal(first.completion.data.text, '구현 완료');
  assert.equal(calls.length, 1);
  assert.equal(events.find(e => e.type === 'route').label, 'Claude CLI 구독 · claude-fable-5-2 · 주간 19%');

  // 2회차: 주간 잔여 19% (< 20%) 플래그가 서 있어 CLI를 부르지 않고 바로 Pi 세션으로 인계한다.
  const second = await claudeCli.run({ runId: 'r2', taskId: 't2', message: '테스트 추가해 줘' });
  assert.equal(second.completion, undefined);
  assert.equal(calls.length, 1);
  assert.match(second.message, /기능 구현해 줘/);
  assert.ok(second.message.endsWith('Instruction:\n테스트 추가해 줘'));
  claudeCli.servedBy('Copilot 경유');
  const routeEvents = events.filter(e => e.type === 'route');
  assert.match(routeEvents.at(-1).label, /^Claude CLI 주간 잔여 19% · 기존 연결 사용 · .+ → Copilot 경유$/);
  assert.equal(claudeRouteLabel({ status: 'ok', model: 'claude-fable-5-2', weeklyRemaining: 0.65 }), 'Claude CLI 구독 · claude-fable-5-2 · 주간 65%');
});

test('createClaudeCliFirst falls back immediately when Claude CLI fails with a rate limit error', async t => {
  const runtimeDir = tempDir(t);
  const events = [];
  const claudeCli = createClaudeCliFirst({
    enabled: true,
    exe: () => 'claude.exe',
    runtimeDir,
    provider: 'anthropic',
    worker: { id: 'w1', model: 'claude-fable-5-2', thinkingLevel: 'high' },
    project: { id: 'p1', path: runtimeDir },
    tools: [],
    getPromptText: () => 'prompt',
    connectionLabel: 'Claude 연결',
    emit: (type, data) => events.push({ type, ...data }),
    runImpl: async () => { throw new Error('429 rate limit exceeded'); },
  });

  const outcome = await claudeCli.run({ runId: 'r1', taskId: 't1', message: '설계 검토' });
  assert.equal(outcome.completion, undefined);
  assert.equal(outcome.message, '설계 검토');
  assert.match(events.find(e => e.type === 'route').label, /^Claude CLI 한도 소진 · 기존 연결 사용/);
});

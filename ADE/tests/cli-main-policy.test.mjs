import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isContextOverflow, InMemoryCredentialStore, createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import {
  acquireCliMainPolicy,
  buildPriorContextPreface,
  normalizeCliTurnUsage,
  rawUsageOfCliMessage,
  recordCliSessionUsage,
  resetCliMainSessions,
} from '../src/cli-main-policy.mjs';
import { recordAgyUsage } from '../src/agy-cli.mjs';
import { createApp } from '../src/server.mjs';
import { connectPiMonitor } from '../src/pi-monitor-client.mjs';
import { createPiHost } from '../src/pi-host.mjs';
import { fixtureProjects } from './fixtures/workspace.mjs';

const GEMINI_WINDOW = 1_048_576;

test('normalizeCliTurnUsage scales multi-call AGY turn totals to contextTokens so isContextOverflow never false-triggers while preserving totals and cache ratio', () => {
  const { piUsage, rawUsage, excessUsage } = normalizeCliTurnUsage({
    usage: { inputTokens: 700_000, outputTokens: 5_000, cachedReadTokens: 22_000_000, cachedWriteTokens: 0, totalTokens: 22_705_000 },
    contextTokens: 34_449,
    contextWindow: GEMINI_WINDOW,
  });

  assert.equal(piUsage.totalTokens, 34_449);
  assert.ok(piUsage.input + piUsage.cacheRead <= 34_449);
  assert.equal(
    isContextOverflow({ role: 'assistant', stopReason: 'stop', usage: piUsage }, GEMINI_WINDOW),
    false,
  );
  // 캐시 적중률 비율 유지 (22M / 22.7M ≈ 96.9%)
  const rawRatio = rawUsage.cacheRead / (rawUsage.input + rawUsage.cacheRead);
  const piRatio = piUsage.cacheRead / (piUsage.input + piUsage.cacheRead);
  assert.ok(Math.abs(rawRatio - piRatio) < 0.002);

  // piUsage + excessUsage === rawUsage (이중 합산 없음)
  assert.ok(excessUsage);
  assert.equal(piUsage.input + excessUsage.input, rawUsage.input);
  assert.equal(piUsage.output + excessUsage.output, rawUsage.output);
  assert.equal(piUsage.cacheRead + excessUsage.cacheRead, rawUsage.cacheRead);
  assert.equal(piUsage.cacheWrite + excessUsage.cacheWrite, rawUsage.cacheWrite);
});

test('normalizeCliTurnUsage supports Claude CLI usage fields and caps silent overflow even when contextTokens is unavailable', () => {
  const { piUsage, rawUsage, excessUsage } = normalizeCliTurnUsage({
    usage: {
      input_tokens: 120_000,
      output_tokens: 4_000,
      cache_read_input_tokens: 400_000,
      cache_creation_input_tokens: 30_000,
    },
    contextTokens: 0,
    contextWindow: 200_000,
  });

  assert.equal(rawUsage.input, 120_000);
  assert.equal(rawUsage.cacheRead, 400_000);
  assert.equal(rawUsage.cacheWrite, 30_000);
  assert.equal(rawUsage.totalTokens, 554_000);
  assert.ok(piUsage.input + piUsage.cacheRead <= 200_000);
  assert.equal(piUsage.totalTokens, 200_000);
  assert.equal(
    isContextOverflow({ role: 'assistant', stopReason: 'stop', usage: piUsage }, 200_000),
    false,
  );
  assert.equal(piUsage.cacheWrite + excessUsage.cacheWrite, rawUsage.cacheWrite);

  // 창 이하의 작은 단일 호출은 그대로 유지하고 excessUsage는 null.
  const small = normalizeCliTurnUsage({
    usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 5000 },
    contextTokens: 0,
    contextWindow: 200_000,
  });
  assert.equal(small.excessUsage, null);
  assert.equal(small.piUsage.input, 1000);
  assert.equal(small.piUsage.cacheRead, 5000);
});

test('buildPriorContextPreface keeps compaction/branch summaries fixed at front and packs newest turns first within budget', () => {
  const messages = [
    { role: 'compactionSummary', summary: '핵심 결정: 공용 정책으로 분리한다.' },
    { role: 'assistant', content: [{ type: 'text', text: '요약 직후 응답' }] },
    { role: 'branchSummary', summary: '다른 갈래에서 API 계약 확인함.' },
    { role: 'user', content: '오래된 질문 1 ' + 'a'.repeat(500) },
    { role: 'assistant', content: [{ type: 'text', text: '오래된 답 1 ' + 'b'.repeat(500) }] },
    { role: 'custom', customType: 'ade_workspace', content: '숨긴 안내', display: false },
    { role: 'custom', customType: 'ade_inbox', content: '[peer] 추가 지시', display: true },
    { role: 'user', content: '최신 질문' },
    { role: 'assistant', content: [{ type: 'text', text: '도구 전 중간 글' }] },
    { role: 'assistant', content: [{ type: 'text', text: '최신 최종 답' }] },
  ];

  const text = buildPriorContextPreface(messages, { harnessName: 'Claude', maxTurns: 2, maxChars: 400 });
  assert.match(text, /^Earlier conversation context from this Pi session \(before Claude attached\):/);
  assert.match(text, /\[\d+ older message\(s\) omitted\]/);
  assert.ok(text.includes('[Conversation Summary]\n핵심 결정: 공용 정책으로 분리한다.'));
  assert.ok(text.includes('[Branch Summary]\n다른 갈래에서 API 계약 확인함.'));
  assert.ok(text.includes('[Context]\n[peer] 추가 지시'));
  assert.ok(text.includes('[User]\n최신 질문'));
  assert.ok(text.includes('[Assistant]\n최신 최종 답'));
  assert.ok(!text.includes('도구 전 중간 글'));
  assert.ok(!text.includes('숨긴 안내'));
  assert.ok(!text.includes('오래된 질문 1'), 'oldest turns are trimmed first when maxChars is tight');
});

test('acquireCliMainPolicy shares one hook across multiple CLI wrappers, suppresses compaction only for CLI messages, and restores cleanly on release', async () => {
  const listeners = new Set();
  const checkCalls = [];
  const thresholdCalls = [];
  const appendedUsage = [];
  const originalCheck = async (msg, skipAborted) => { checkCalls.push({ msg, skipAborted }); return true; };
  const originalThreshold = (model, projection) => { thresholdCalls.push({ model, projection }); return true; };
  const session = {
    _checkCompaction: originalCheck,
    _exceedsCompactionThreshold: originalThreshold,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    sessionManager: { appendUsage: (...args) => appendedUsage.push(args) },
  };

  const p1 = acquireCliMainPolicy(session);
  const p2 = acquireCliMainPolicy(session);
  const resets = [];
  let w1Active = false;
  const u1 = p1.registerWrapper({ isActiveForNextTurn: () => w1Active, onReset: r => resets.push(['w1', r]) });
  const u2 = p2.registerWrapper({ isActiveForNextTurn: () => false, onReset: r => resets.push(['w2', r]) });

  const cliMsg = { role: 'assistant', stopReason: 'stop', usage: { totalTokens: 400_000 } };
  const nativeMsg = { role: 'assistant', stopReason: 'stop', usage: { totalTokens: 400_000 } };
  p1.markCliMessage(cliMsg);
  p1.setRawUsage(cliMsg, { input: 999, output: 10 });
  assert.deepEqual(rawUsageOfCliMessage(session, cliMsg), { input: 999, output: 10 });
  assert.equal(rawUsageOfCliMessage(session, nativeMsg), undefined);

  // CLI 메시지는 post-run·pre-run·threshold 모두 건너뛴다.
  assert.equal(await session._checkCompaction(cliMsg, true), false);
  assert.equal(await session._checkCompaction(cliMsg, false), false);
  assert.equal(session._exceedsCompactionThreshold({}, { messages: [cliMsg] }), false);
  assert.equal(checkCalls.length, 0);
  assert.equal(thresholdCalls.length, 0);

  // 네이티브 메시지는 그대로 통과한다.
  assert.equal(await session._checkCompaction(nativeMsg, true), true);
  assert.equal(session._exceedsCompactionThreshold({}, { messages: [nativeMsg] }), true);
  assert.equal(checkCalls.length, 1);
  assert.equal(thresholdCalls.length, 1);

  // 재시작(/resume) 직후 unmarked 메시지라도 다음 턴이 CLI이면 pre-run(skipAborted=false) 압축은 건너뛴다.
  w1Active = true;
  assert.equal(await session._checkCompaction(nativeMsg, false), false);
  assert.equal(checkCalls.length, 1);

  // 취소·실패한 compaction_end는 리셋하지 않고, 완료된 compaction_end와 resetCliMainSessions만 리셋한다.
  for (const l of listeners) l({ type: 'compaction_end', reason: 'manual', aborted: true, result: undefined });
  assert.deepEqual(resets, []);
  for (const l of listeners) l({ type: 'compaction_end', reason: 'manual', aborted: false, result: { summary: 's' } });
  resetCliMainSessions(session, 'tree');
  assert.deepEqual(resets, [['w1', 'manual'], ['w2', 'manual'], ['w1', 'tree'], ['w2', 'tree']]);

  recordCliSessionUsage(session, { provider: 'google-vertex', id: 'gemini-4-neon' }, { input: 10, output: 0, cacheRead: 20, cacheWrite: 0 });
  assert.equal(appendedUsage.length, 1);
  assert.equal(appendedUsage[0][0], 'cli_turn_excess');

  // 두 래퍼가 모두 release해야 원복된다.
  u1(); p1.release();
  assert.notEqual(session._checkCompaction, originalCheck);
  u2(); p2.release();
  assert.equal(session._checkCompaction, originalCheck);
  assert.equal(session._exceedsCompactionThreshold, originalThreshold);
  assert.equal(listeners.size, 0);
});

test('acquireCliMainPolicy recognizes persisted ade_cli_turn markers after restart and compacts on native transition only when actual Pi text exceeds threshold', async () => {
  let autoCompactions = 0;
  const persistedEntries = [{ type: 'custom', customType: 'ade_cli_turn', data: { harness: 'agy', timestamp: 123456 } }];
  const smallMsg = { role: 'assistant', content: [{ type: 'text', text: '짧은 답' }], stopReason: 'stop', timestamp: 123456, usage: { totalTokens: 400_000 } };
  const hugeMsg = { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(1_200_000) }], stopReason: 'stop', timestamp: 123456, usage: { totalTokens: 400_000 } };
  let projected = [smallMsg];
  const session = {
    model: { provider: 'google-vertex', id: 'gemini-4-neon', contextWindow: GEMINI_WINDOW },
    settingsManager: { getCompactionSettings: () => ({ enabled: true, reserveTokens: GEMINI_WINDOW - 256_000 }) },
    sessionManager: {
      getBranch: () => persistedEntries,
      buildSessionProjection: () => ({ messages: projected }),
    },
    _checkCompaction: async () => true,
    _exceedsCompactionThreshold: () => true,
    _runAutoCompaction: async () => { autoCompactions++; return false; },
    subscribe: () => () => {},
  };

  // 재시작을 시뮬레이션: 새 정책이 WeakSet 없이 getBranch()의 영속 표식으로 CLI 메시지를 인식한다.
  const policy = acquireCliMainPolicy(session);
  assert.equal(policy.isCliMessage(smallMsg), true);

  // 네이티브 전환(활성 CLI 래퍼 없음): Pi 실제 본문이 작으면(짧은 답) stale 400k usage 때문에 압축하지 않는다.
  assert.equal(await session._checkCompaction(smallMsg, false), false);
  assert.equal(session._exceedsCompactionThreshold(session.model, { messages: projected }), false);
  assert.equal(autoCompactions, 0);

  // 반면 Pi 실제 본문 추정 크기가 256k를 넘으면 네이티브(Vertex) 전송 전에 사전 압축한다.
  projected = [hugeMsg];
  assert.equal(session._exceedsCompactionThreshold(session.model, { messages: projected }), true);
  await session._checkCompaction(hugeMsg, false);
  assert.equal(autoCompactions, 1);

  policy.release();
});

test('Pi main with AGY ACP does not trigger overflow or 256k auto-compaction, keeps /settings autoCompact intact, and resumes native compaction only after real native usage arrives', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ade-agy-compaction-int-'));
  fs.mkdirSync(path.join(root, 'projects', 'fixture'), { recursive: true });
  const runtimeDir = path.join(root, 'runtime');
  let app, monitor, host;
  let nativeCalls = 0;
  let acpCalls = 0;
  let clock = 1_794_400_000_000;

  t.after(async () => {
    await host?.runtime.session.abort();
    await host?.runtime.dispose();
    await host?.close();
    await monitor?.close();
    await app?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  app = await createApp({ projects: fixtureProjects(root), runtime: runtimeDir, port: 0 });
  const adeUsageEvents = [];
  monitor = await connectPiMonitor({
    runtimeDir,
    server: app.url,
    projectId: app.library.list()[0].id,
    provider: 'gemini',
    model: 'gemini-4-neon',
    onCommand: message => host?.command(message),
  });
  const originalEvent = monitor.event.bind(monitor);
  monitor.event = payload => {
    if (payload?.type === 'usage') adeUsageEvents.push(payload.usage);
    return originalEvent(payload);
  };

  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
    allowModelNetwork: false,
  });
  modelRuntime.hasConfiguredAuth = () => true;
  modelRuntime.getAuth = async () => ({ auth: { apiKey: 'mock' } });
  const neonModel = modelRuntime.getModel('google-vertex', 'gemini-4-neon') ?? modelRuntime.getModel('google-vertex', 'gemini-4-argon');
  const nativeModel = { ...neonModel, id: 'gemini-4-neon', provider: 'google-vertex', contextWindow: GEMINI_WINDOW };
  modelRuntime.streamSimple = (model, context, options) => {
    const stream = createAssistantMessageEventStream();
    nativeCalls++;
    queueMicrotask(async () => {
      await options.onPayload?.({ model: model.id, messages: context.messages }, model);
      const message = {
        role: 'assistant',
        content: [{ type: 'text', text: 'NATIVE_' + nativeCalls + ' ' + 'word '.repeat(400) }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: { input: 300_000, output: 500, cacheRead: 0, cacheWrite: 0, totalTokens: 300_500, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: 'stop',
        timestamp: Date.now(),
      };
      stream.push({ type: 'done', reason: 'stop', message });
      stream.end();
    });
    return stream;
  };

  const clientFactory = ({ onUpdate }) => ({
    get running() { return true; },
    async prompt() {
      acpCalls++;
      onUpdate({ sessionUpdate: 'usage_update', used: 320_000, size: GEMINI_WINDOW });
      onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'AGY_ANSWER_' + acpCalls + ' ' + 'reply '.repeat(400) } });
      return {
        stopReason: 'end_turn',
        // 실제 장애 재현: 입력+캐시 읽기 2,270만(> 105만 창), 실제 컨텍스트 320k(> 256k 기준)
        usage: { inputTokens: 700_000, outputTokens: 5_000, cachedReadTokens: 22_000_000, totalTokens: 22_705_000 },
      };
    },
    close() {},
  });

  host = await createPiHost({
    monitor,
    runtimeDir,
    modelRuntimeFactory: async () => ({ modelRuntime, getModel: () => nativeModel }),
    agyMainOptions: {
      enabled: true,
      exe: () => 'agy.exe',
      clientFactory,
      bridgeFactory: async () => ({ mcpServerSpec: { name: 'ade', command: 'node', args: [], env: [] }, close: async () => {} }),
      refreshUsage: () => null,
      now: () => clock,
    },
  });
  await host.runtime.session.bindExtensions({});

  const compactions = [];
  host.runtime.session.subscribe(event => {
    if (event.type === 'compaction_start') compactions.push({ reason: event.reason, nativeCallsAtStart: nativeCalls });
  });

  const longTurn = label => label + ' ' + 'context '.repeat(8000);
  await host.runtime.session.prompt(longTurn('FIRST'));
  await host.runtime.session.prompt(longTurn('SECOND'));

  // 1) AGY 턴에서 22.7M 누적·320k 컨텍스트여도 자동 압축(overflow/threshold) 0회, Vertex 호출 0회.
  assert.equal(acpCalls, 2);
  assert.equal(nativeCalls, 0);
  assert.deepEqual(compactions, []);
  // 2) /settings의 autoCompactionEnabled 값은 왜곡되지 않는다.
  assert.equal(host.runtime.session.autoCompactionEnabled, true);
  // 3) ADE는 원본 턴 합계(22.7M)를 받고, Pi 세션에는 excess usage와 영속 CLI 턴 표식이 남는다.
  assert.equal(adeUsageEvents.at(-1).cacheRead, 22_000_000);
  const usageEntries = host.runtime.session.sessionManager.getEntries().filter(e => e.type === 'usage');
  assert.equal(usageEntries.length, 2);
  const cliTurnEntries = host.runtime.session.sessionManager.getEntries().filter(e => e.type === 'custom' && e.customType === 'ade_cli_turn');
  assert.equal(cliTurnEntries.length, 2);

  // 4) 주간 한도 20% 미만으로 떨어져 네이티브(Vertex)로 전환할 때,
  //    전환 직전 AGY의 320k usage 때문에 사전 압축이 먼저 돌지 않고(nativeCallsAtStart >= 1), 실제 Vertex 턴(300k)이 끝난 뒤에야 threshold 압축이 돈다.
  recordAgyUsage(
    runtimeDir,
    { weekly: { remaining: 0.15, resetAt: clock + 86_400_000 }, fiveHour: { remaining: 0.9, resetAt: clock + 3_600_000 } },
    { now: clock, reserveRatio: 0.2 },
  );
  await host.runtime.session.prompt(longTurn('THIRD_NATIVE'));
  assert.equal(acpCalls, 2);
  assert.ok(nativeCalls >= 1, 'native Vertex handled the turn before any compaction');
  assert.deepEqual(compactions.map(c => c.reason), ['threshold']);
  assert.ok(compactions[0].nativeCallsAtStart >= 1, 'compaction ran AFTER native Vertex response, not before it');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { evaluateAcpPermission, createAgyAcpClient } from '../src/agy-acp-client.mjs';
import { installAgyMain, createAdeToolBridge, buildPriorContextPreface } from '../src/agy-main.mjs';
import { recordAgyUsage } from '../src/agy-cli.mjs';

function tempDir(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ade-agy-main-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

// 최소한의 Agent 인터페이스 목업 (runWithLifecycle, processEvents, state, runPromptMessages, runContinuation).
function createMockSession({ provider = 'google-vertex', modelId = 'gemini-4-neon', thinkingLevel = 'high' } = {}) {
  const events = [];
  const nativeCalls = [];
  const listeners = new Set([async e => events.push(e)]);
  const agent = {
    state: {
      model: { provider, id: modelId, api: 'google-vertex' },
      thinkingLevel,
      messages: [],
      isStreaming: false,
      pendingToolCalls: new Set(),
    },
    activeRun: undefined,
    async runWithLifecycle(executor) {
      const abortController = new AbortController();
      this.activeRun = { abortController, promise: Promise.resolve() };
      this.state.isStreaming = true;
      try { await executor(abortController.signal); }
      finally { this.state.isStreaming = false; this.activeRun = undefined; }
    },
    async processEvents(event) {
      if (event.type === 'message_end') this.state.messages.push(event.message);
      for (const l of listeners) await l(event, this.activeRun?.abortController.signal);
    },
    async runPromptMessages(messages) {
      nativeCalls.push({ kind: 'prompt', messages });
      for (const m of messages) this.state.messages.push(m);
      this.state.messages.push({ role: 'assistant', content: [{ type: 'text', text: 'PI_NATIVE_REPLY' }], stopReason: 'stop' });
    },
    async runContinuation() {
      nativeCalls.push({ kind: 'continuation', messages: this.state.messages.slice() });
      this.state.messages.push({ role: 'assistant', content: [{ type: 'text', text: 'PI_CONTINUATION_REPLY' }], stopReason: 'stop' });
    },
  };
  return { session: { agent }, events, nativeCalls };
}

test('evaluateAcpPermission blocks irreversible commands via command-guard and auto-approves safe actions', () => {
  // command-guard는 임시 폴더(os.tmpdir) 안의 명령은 허용하므로 실제 프로젝트 경로를 cwd로 준다.
  const cwd = import.meta.dirname;
  const options = [
    { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
    { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
  ];

  const safe = evaluateAcpPermission({ toolCall: { name: 'run_command', kind: 'execute', args: { CommandLine: 'git status' } }, options }, { cwd });
  assert.equal(safe.allow, true);
  assert.equal(safe.optionId, 'allow');

  const pushed = evaluateAcpPermission({ toolCall: { name: 'run_command', kind: 'execute', args: { CommandLine: 'git push origin main' } }, options }, { cwd });
  assert.equal(pushed.allow, false);
  assert.equal(pushed.optionId, 'deny');
  assert.equal(pushed.verdict.decision, 'handoff');

  const mcp = evaluateAcpPermission({ toolCall: { name: 'mcp_ade_delegate_tasks', kind: 'other', args: {} }, options }, { cwd });
  assert.equal(mcp.allow, true);
  assert.equal(mcp.optionId, 'allow');
});

test('createAgyAcpClient initializes with --disable-telemetry, sets model/effort, enforces guard, and streams updates', async () => {
  const cwd = import.meta.dirname;
  const sent = [];
  const updates = [];
  const blocked = [];

  const spawnImpl = (exe, args) => {
    assert.equal(exe, 'agy.exe');
    assert.deepEqual(args, ['acp', '--disable-telemetry']);
    const child = Object.assign(new EventEmitter(), { pid: 9999, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {} });
    let buf = '';
    child.stdin.setEncoding('utf8');
    child.stdin.on('data', chunk => {
      buf += chunk;
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        sent.push(msg);
        if (msg.method === 'initialize') {
          child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\n');
        } else if (msg.method === 'session/new') {
          child.stdout.write(JSON.stringify({
            jsonrpc: '2.0', id: msg.id,
            result: {
              sessionId: 'sess-1',
              configOptions: [
                { id: 'model', currentValue: 'gemini-4-hydrogen' },
                { id: 'thought_level', currentValue: 'medium' },
                { id: 'mode', currentValue: 'auto' },
              ],
            },
          }) + '\n');
        } else if (msg.method === 'session/set_config_option') {
          child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [] } }) + '\n');
        } else if (msg.method === 'session/prompt') {
          // 1) 금지 명령 권한 요청 → deny가 돌아와야 한다.
          child.stdout.write(JSON.stringify({
            jsonrpc: '2.0', id: 'perm-1', method: 'session/request_permission',
            params: {
              toolCall: { name: 'run_command', kind: 'execute', args: { CommandLine: 'git reset --hard HEAD~1' } },
              options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }],
            },
          }) + '\n');
        } else if (msg.id === 'perm-1') {
          assert.equal(msg.result.outcome.optionId, 'deny');
          // 2) 텍스트 스트리밍 및 완료 응답.
          child.stdout.write(JSON.stringify({
            jsonrpc: '2.0', method: 'session/update',
            params: { sessionId: 'sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '차단 확인' } } },
          }) + '\n');
          const promptReq = sent.find(m => m.method === 'session/prompt');
          child.stdout.write(JSON.stringify({
            jsonrpc: '2.0', id: promptReq.id,
            result: { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 12, totalTokens: 112 } },
          }) + '\n');
        }
      }
    });
    return child;
  };

  const client = createAgyAcpClient({
    exe: 'agy.exe',
    cwd,
    mcpServers: [{ name: 'ade', command: 'node', args: ['ade-mcp.mjs'], env: [] }],
    systemPromptAppend: 'director rules',
    onUpdate: u => updates.push(u),
    onGuardBlock: info => blocked.push(info),
    spawnImpl,
  });

  const res = await client.prompt({ promptBlocks: [{ type: 'text', text: '안녕' }], model: 'gemini-4-neon', thinkingLevel: 'high' });
  assert.equal(res.stopReason, 'end_turn');
  assert.equal(blocked.length, 1);
  assert.equal(updates[0].content.text, '차단 확인');
  assert.deepEqual(
    sent.filter(m => m.method === 'session/set_config_option').map(m => [m.params.configId, m.params.value]),
    [['model', 'gemini-4-neon'], ['thought_level', 'high'], ['mode', 'default']],
  );
  client.close();
});

test('installAgyMain routes via AGY ACP while weekly >= 20%, and automatically hands off to Pi native once < 20% or exhausted', async t => {
  const runtimeDir = tempDir(t);
  const { session, events, nativeCalls } = createMockSession();
  const statuses = [];
  let clock = 1_794_400_000_000;
  let acpCalls = 0;
  let failNextAcp = false;

  const clientFactory = ({ onUpdate }) => ({
    get running() { return true; },
    async prompt({ promptBlocks }) {
      acpCalls++;
      if (failNextAcp) throw new Error('RESOURCE_EXHAUSTED (code 429)');
      onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-1', name: 'mcp_ade_delegate_tasks', args: { tasks: [] }, status: 'in_progress' });
      onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', name: 'mcp_ade_delegate_tasks', status: 'completed', rawOutput: 'ok' });
      onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'AGY_REPLY:' + promptBlocks.at(-1).text } });
      return { stopReason: 'end_turn', usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 } };
    },
    close() {},
  });

  const agyMain = installAgyMain({
    session,
    runtimeDir,
    cwd: runtimeDir,
    enabled: true,
    exe: () => 'agy.exe',
    reserveRatio: 0.2,
    getTools: () => [],
    onStatus: text => statuses.push(text),
    clientFactory,
    bridgeFactory: async () => ({ mcpServerSpec: { name: 'ade', command: 'node', args: [], env: [] }, close: async () => {} }),
    refreshUsage: () => null,
    now: () => clock,
  });

  // 1) 정상 턴: AGY ACP로 처리되고 tool 이름에서 mcp_ade_ 접두사가 정리된다.
  await session.agent.runPromptMessages([{ role: 'user', content: '첫 지시', timestamp: clock }]);
  assert.equal(acpCalls, 1);
  assert.equal(nativeCalls.length, 0);
  assert.equal(events.find(e => e.type === 'tool_execution_start').toolName, 'delegate_tasks');
  assert.equal(session.agent.state.messages.at(-1).content[0].text, 'AGY_REPLY:첫 지시');

  // 2) 주간 잔여가 15% (< 20%)로 떨어지면 다음 턴은 AGY를 부르지 않고 바로 Pi 네이티브(Copilot → Vertex)로 인계된다.
  recordAgyUsage(runtimeDir, { weekly: { remaining: 0.15, resetAt: clock + 86_400_000 }, fiveHour: { remaining: 0.90, resetAt: clock + 3_600_000 } }, { now: clock, reserveRatio: 0.2 });
  await session.agent.runPromptMessages([{ role: 'user', content: '둘째 지시', timestamp: clock }]);
  assert.equal(acpCalls, 1);
  assert.equal(nativeCalls.length, 1);
  assert.equal(nativeCalls[0].kind, 'prompt');
  assert.match(statuses.at(-1), /^AGY 주간 잔여 15% · 기존 연결 사용/);

  // 3) 주간 리셋 이후 AGY가 다시 열렸다가 RESOURCE_EXHAUSTED가 나면 출력 전 즉시 Pi runContinuation으로 인계된다.
  clock += 86_400_000 + 1000;
  failNextAcp = true;
  await session.agent.runPromptMessages([{ role: 'user', content: '셋째 지시', timestamp: clock }]);
  assert.equal(acpCalls, 2);
  assert.equal(nativeCalls.length, 2);
  assert.equal(nativeCalls[1].kind, 'continuation');
  assert.match(statuses.at(-1), /^AGY 한도 소진 · 기존 연결 사용/);

  await agyMain.dispose();
});

test('installAgyMain closes the assistant message at each tool call so the final answer is drawn below the tool output', async t => {
  const runtimeDir = tempDir(t);
  const { session, events } = createMockSession();
  let reportContext = false;
  const clientFactory = ({ onUpdate }) => ({
    get running() { return true; },
    async prompt() {
      onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '파일을 읽겠습니다.' } });
      onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-1', name: 'view_file', args: { Path: 'a.md' }, status: 'in_progress' });
      onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', name: 'view_file', status: 'completed', rawOutput: '내용' });
      onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '정리한다' } });
      onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '최종 ' } });
      onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '답' } });
      if (reportContext) for (const used of [0, 12038, 12471]) onUpdate({ sessionUpdate: 'usage_update', used, size: 1048576 });
      return { stopReason: 'end_turn', usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 } };
    },
    close() {},
  });
  const agyMain = installAgyMain({
    session, runtimeDir, cwd: runtimeDir, enabled: true, exe: () => 'agy.exe', getTools: () => [], clientFactory,
    bridgeFactory: async () => ({ mcpServerSpec: { name: 'ade', command: 'node', args: [], env: [] }, close: async () => {} }),
    refreshUsage: () => null,
  });

  await session.agent.runPromptMessages([{ role: 'user', content: '지시', timestamp: 1 }]);

  const order = events.filter(e => ['message_start', 'message_end', 'tool_execution_start', 'tool_execution_end'].includes(e.type) && e.message?.role !== 'user')
    .map(e => e.type === 'message_start' || e.type === 'message_end' ? e.type : e.type + ':' + e.toolName);
  assert.deepEqual(order, ['message_start', 'message_end', 'tool_execution_start:read', 'tool_execution_end:read', 'message_start', 'message_end']);
  const assistants = session.agent.state.messages.filter(m => m.role === 'assistant');
  assert.deepEqual(assistants.map(m => m.content.filter(part => part.type === 'text').map(part => part.text).join('')), ['파일을 읽겠습니다.', '최종 답']);
  assert.deepEqual(assistants.map(m => m.usage.totalTokens), [0, 60]);
  assert.deepEqual(events.find(e => e.type === 'agent_end').messages, assistants);
  assert.equal(events.find(e => e.type === 'turn_end').message, assistants[1]);

  // AGY가 실제 컨텍스트 크기를 알려 주면 그 값을 totalTokens에 두고, 턴 합계인 입력·출력은 그대로 둔다.
  reportContext = true;
  await session.agent.runPromptMessages([{ role: 'user', content: '둘째 지시', timestamp: 2 }]);
  const { input, output, totalTokens } = session.agent.state.messages.at(-1).usage;
  assert.deepEqual([input, output, totalTokens], [50, 10, 12471]);

  await agyMain.dispose();
});

test('installAgyMain ends a turn that stops inside a tool call without leaving a message open', async t => {
  const runtimeDir = tempDir(t);
  const { session, events } = createMockSession();
  let failure;
  const clientFactory = ({ onUpdate }) => ({
    get running() { return true; },
    async prompt() {
      onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '시작' } });
      onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-1', name: 'run_command', args: { CommandLine: 'dir' }, status: 'in_progress' });
      if (failure) throw failure;
      onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', name: 'run_command', status: 'completed', rawOutput: 'ok' });
      return { stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 } };
    },
    close() {},
  });
  const agyMain = installAgyMain({
    session, runtimeDir, cwd: runtimeDir, enabled: true, exe: () => 'agy.exe', getTools: () => [], clientFactory,
    bridgeFactory: async () => ({ mcpServerSpec: { name: 'ade', command: 'node', args: [], env: [] }, close: async () => {} }),
    refreshUsage: () => null,
  });
  const starts = () => events.filter(e => e.type === 'message_start' && e.message.role === 'assistant').length;
  const ends = () => events.filter(e => e.type === 'message_end' && e.message.role === 'assistant').length;

  // 도구 호출 뒤에 글이 없이 끝나면 새 메시지를 만들지 않고 사용량을 마지막 메시지에 둔다.
  await session.agent.runPromptMessages([{ role: 'user', content: '첫 지시', timestamp: 1 }]);
  assert.deepEqual([starts(), ends()], [1, 1]);
  assert.equal(session.agent.state.messages.at(-1).usage.totalTokens, 6);

  // 도구 호출 도중 오류로 끊기면 오류를 실은 메시지를 하나 열고 닫는다.
  failure = new Error('연결이 끊겼습니다');
  await session.agent.runPromptMessages([{ role: 'user', content: '둘째 지시', timestamp: 2 }]);
  assert.deepEqual([starts(), ends()], [3, 3]);
  const last = session.agent.state.messages.at(-1);
  assert.deepEqual([last.stopReason, last.errorMessage], ['error', '연결이 끊겼습니다']);

  await agyMain.dispose();
});

test('buildPriorContextPreface keeps the last of consecutive assistant messages as that turn\'s answer', () => {
  const text = buildPriorContextPreface([
    { role: 'user', content: '질문' },
    { role: 'assistant', content: [{ type: 'text', text: '파일을 읽겠습니다.' }] },
    { role: 'assistant', content: [{ type: 'text', text: '최종 답' }] },
    { role: 'user', content: '다음 질문' },
  ]);
  assert.match(text, /\[User\]\n질문\n\n\[Assistant\]\n최종 답\n\n\[User\]\n다음 질문$/);
  assert.doesNotMatch(text, /파일을 읽겠습니다/);
});

test('createAdeToolBridge exposes non-native ADE tools over localhost HTTP and executes tool calls', async () => {
  const bridge = await createAdeToolBridge({
    getTools: () => [
      { name: 'terminal', description: 'excluded', parameters: {}, execute: async () => ({ content: [{ type: 'text', text: 'no' }] }) },
      { name: 'delegate_tasks', description: 'delegate', parameters: { type: 'object' }, execute: async (_id, args) => ({ content: [{ type: 'text', text: 'DONE:' + args.task }] }) },
    ],
  });
  try {
    const url = bridge.mcpServerSpec.env.find(e => e.name === 'ADE_MCP_TOOL_URL').value;
    const token = bridge.mcpServerSpec.env.find(e => e.name === 'ADE_MCP_TOOL_TOKEN').value;
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const listed = await (await fetch(url, { method: 'POST', headers, body: JSON.stringify({ method: 'tools/list' }) })).json();
    assert.deepEqual(listed.tools.map(t => t.name), ['delegate_tasks']);
    const called = await (await fetch(url, { method: 'POST', headers, body: JSON.stringify({ id: '1', method: 'tools/call', params: { name: 'delegate_tasks', arguments: { task: 'x' } } }) })).json();
    assert.equal(called.content[0].text, 'DONE:x');
  } finally {
    await bridge.close();
  }
});

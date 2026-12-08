import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import readline from 'node:readline';
import { agyEnvironment } from '../src/agy-cli.mjs';
import { createAgyAcpClient } from '../src/agy-acp-client.mjs';
import {
  installAgyMain,
  createAdeToolBridge,
  readConfiguredAdeMcp,
  WAIT_ADE_TOOL_NAME,
  DEFAULT_BRIDGE_SOFT_TIMEOUT_MS,
} from '../src/agy-main.mjs';
import { applyAgyMcpConfig, planAgyMcpConfig } from '../scripts/configure-agy-mcp.mjs';

function tempDir(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ade-agy-mcp-timeout-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

async function bridgePost(bridge, payload) {
  const res = await fetch(bridge.envVars.ADE_MCP_TOOL_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${bridge.envVars.ADE_MCP_TOOL_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  return { status: res.status, body: await res.json() };
}

function createMockSession({ provider = 'google-vertex', modelId = 'gemini-4-neon', thinkingLevel = 'high', contextWindow = 1_048_576 } = {}) {
  const events = [];
  const listeners = new Set([async e => events.push(e)]);
  const agent = {
    state: {
      model: { provider, id: modelId, api: 'google-vertex', contextWindow },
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
    async runPromptMessages() {},
    async runContinuation() {},
  };
  const session = {
    agent,
    subscribe() { return () => {}; },
    sessionManager: { appendUsage() {} },
  };
  return { session, events };
}

test('ade-mcp.mjs runs quietly with empty tool list when bridge env vars are absent', async () => {
  const script = path.resolve(import.meta.dirname, '..', 'src', 'ade-mcp.mjs');
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^ADE_MCP_TOOL_/i.test(k)));
  const child = spawn(process.execPath, [script], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const rl = readline.createInterface({ input: child.stdout });
  const replies = [];
  const nextReply = () => new Promise(resolve => {
    if (replies.length) return resolve(replies.shift());
    rl.once('line', line => resolve(JSON.parse(line)));
  });
  let stderr = '';
  child.stderr.on('data', d => { stderr += d; });

  const send = obj => child.stdin.write(JSON.stringify(obj) + '\n');
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
  const init = await nextReply();
  assert.equal(init.id, 1);
  assert.equal(init.result.serverInfo.name, 'ade');

  send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  const listed = await nextReply();
  assert.deepEqual(listed.result, { tools: [] });

  send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 99 } });

  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'delegate_tasks', arguments: {} } });
  const callErr = await nextReply();
  assert.equal(callErr.error.code, -32602);

  send({ jsonrpc: '2.0', id: 4, method: 'server/discover', params: {} });
  const unknown = await nextReply();
  assert.equal(unknown.error.code, -32601);

  child.stdin.end();
  const code = await new Promise(resolve => child.once('close', resolve));
  rl.close();
  assert.equal(code, 0);
  assert.equal(stderr, '');
});

test('agyEnvironment strips ADE_MCP_TOOL_* and createAgyAcpClient injects extraEnv only when requested', async () => {
  const filtered = agyEnvironment({
    PATH: 'x',
    ADE_MCP_TOOL_URL: 'http://127.0.0.1:1234',
    ADE_MCP_TOOL_TOKEN: 'secret-token',
  });
  assert.equal(filtered.ADE_MCP_TOOL_URL, undefined);
  assert.equal(filtered.ADE_MCP_TOOL_TOKEN, undefined);
  assert.equal(filtered.PATH, 'x');

  const seenEnv = [];
  const spawnImpl = (exe, _args, opts) => {
    if (exe === 'taskkill.exe') return new EventEmitter();
    seenEnv.push(opts.env);
    const child = Object.assign(new EventEmitter(), { pid: 1234, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() { this.emit('close', 0); } });
    let buf = '';
    child.stdin.setEncoding('utf8');
    child.stdin.on('data', chunk => {
      buf += chunk;
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\n');
        else if (msg.method === 'session/new') child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's1' } }) + '\n');
        else if (msg.method === 'session/set_config_option') child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [] } }) + '\n');
      }
    });
    return child;
  };

  const baseEnv = { ADE_MCP_TOOL_URL: 'http://leaked', ADE_MCP_TOOL_TOKEN: 'leaked' };
  const c1 = createAgyAcpClient({ exe: 'agy.exe', cwd: import.meta.dirname, env: baseEnv, spawnImpl, exitWaitMs: 20 });
  await c1.ensureSession({});
  await c1.close();
  assert.equal(seenEnv[0].ADE_MCP_TOOL_URL, undefined);

  const c2 = createAgyAcpClient({
    exe: 'agy.exe',
    cwd: import.meta.dirname,
    env: baseEnv,
    extraEnv: { ADE_MCP_TOOL_URL: 'http://127.0.0.1:4321', ADE_MCP_TOOL_TOKEN: 'director-only' },
    spawnImpl,
    exitWaitMs: 20,
  });
  await c2.ensureSession({});
  await c2.close();
  assert.equal(seenEnv[1].ADE_MCP_TOOL_URL, 'http://127.0.0.1:4321');
  assert.equal(seenEnv[1].ADE_MCP_TOOL_TOKEN, 'director-only');
});

test('configure-agy-mcp merges mcp_config.json with backup and readConfiguredAdeMcp validates strictly', t => {
  const dir = tempDir(t);
  const cfg = path.join(dir, 'mcp_config.json');
  const script = path.resolve(import.meta.dirname, '..', 'src', 'ade-mcp.mjs');

  assert.equal(readConfiguredAdeMcp({ configFile: cfg, scriptPath: script }), null);

  fs.writeFileSync(cfg, JSON.stringify({ mcpServers: { other: { command: 'echo', args: ['hi'] } } }, null, 2));
  const first = applyAgyMcpConfig({ configFile: cfg, scriptPath: script });
  assert.equal(first.applied, true);
  assert.ok(first.backupFile && fs.existsSync(first.backupFile));

  const saved = JSON.parse(fs.readFileSync(cfg, 'utf8'));
  assert.deepEqual(saved.mcpServers.other, { command: 'echo', args: ['hi'] });
  assert.equal(saved.mcpServers.ade.timeoutSeconds, -1);
  assert.equal(saved.mcpServers.ade.tools.delegate_tasks.eager, true);

  // Idempotent second run
  const second = applyAgyMcpConfig({ configFile: cfg, scriptPath: script });
  assert.equal(second.applied, false);
  assert.equal(planAgyMcpConfig({ configFile: cfg, scriptPath: script }).changed, false);

  // Strict validation checks
  assert.deepEqual(readConfiguredAdeMcp({ configFile: cfg, scriptPath: script }), {
    configured: true,
    timeoutSeconds: -1,
    softTimeoutMs: 0,
  });

  // Positive > 180 computes softTimeoutMs = timeoutSeconds*1000 - 30_000
  saved.mcpServers.ade.timeoutSeconds = 600;
  fs.writeFileSync(cfg, JSON.stringify(saved));
  assert.deepEqual(readConfiguredAdeMcp({ configFile: cfg, scriptPath: script }), {
    configured: true,
    timeoutSeconds: 600,
    softTimeoutMs: 570_000,
  });

  // <= 180, disabled, or other checkout path are rejected
  saved.mcpServers.ade.timeoutSeconds = 180;
  fs.writeFileSync(cfg, JSON.stringify(saved));
  assert.equal(readConfiguredAdeMcp({ configFile: cfg, scriptPath: script }), null);

  saved.mcpServers.ade.timeoutSeconds = -1;
  saved.mcpServers.ade.disabled = true;
  fs.writeFileSync(cfg, JSON.stringify(saved));
  assert.equal(readConfiguredAdeMcp({ configFile: cfg, scriptPath: script }), null);

  saved.mcpServers.ade.disabled = false;
  saved.mcpServers.ade.args = [path.join(dir, 'other-checkout', 'ade-mcp.mjs')];
  fs.writeFileSync(cfg, JSON.stringify(saved));
  assert.equal(readConfiguredAdeMcp({ configFile: cfg, scriptPath: script }), null);
});

test('createAdeToolBridge detaches long delegate_tasks on softTimeout, deduplicates retries, annotates team_status, and delivers via wait_for_ade_task', async t => {
  let execCount = 0;
  let releaseWorker;
  let aborted = false;
  const delegateTool = {
    name: 'delegate_tasks',
    description: 'delegate',
    parameters: { type: 'object', properties: {} },
    execute: (_id, args, signal) => {
      execCount++;
      signal.addEventListener('abort', () => { aborted = true; }, { once: true });
      return new Promise(resolve => {
        releaseWorker = () => resolve({ content: [{ type: 'text', text: JSON.stringify({ tasks: [{ status: 'completed', output: 'FINAL_REVIEW_OK', args }] }) }] });
      });
    },
  };
  const statusTool = {
    name: 'team_status',
    description: 'status',
    parameters: { type: 'object', properties: {} },
    execute: async () => ({ content: [{ type: 'text', text: JSON.stringify({ tasks: [] }) }] }),
  };

  const bridge = await createAdeToolBridge({ getTools: () => [delegateTool, statusTool], softTimeoutMs: 60 });
  t.after(() => bridge.close());

  const listed = await bridgePost(bridge, { method: 'tools/list', id: 1, params: {} });
  assert.ok(listed.body.tools.some(tool => tool.name === WAIT_ADE_TOOL_NAME));

  // 1) Initial delegate_tasks hits 60ms softTimeout without aborting worker
  const checkpoint = await bridgePost(bridge, { method: 'tools/call', id: 2, params: { name: 'delegate_tasks', arguments: { b: 2, a: 1 } } });
  const cpData = JSON.parse(checkpoint.body.content[0].text);
  assert.equal(checkpoint.body.isError, false);
  assert.equal(cpData.status, 'running');
  assert.ok(cpData.waitId);
  assert.equal(aborted, false);
  assert.equal(execCount, 1);

  // 2) Duplicate delegate_tasks with same args (different key order) joins existing run instead of spawning a second worker
  const dup = await bridgePost(bridge, { method: 'tools/call', id: 3, params: { name: 'delegate_tasks', arguments: { a: 1, b: 2 } } });
  const dupData = JSON.parse(dup.body.content[0].text);
  assert.equal(dupData.waitId, cpData.waitId);
  assert.equal(execCount, 1);

  // 3) team_status includes pendingWaits hint
  const st = await bridgePost(bridge, { method: 'tools/call', id: 4, params: { name: 'team_status', arguments: {} } });
  const stData = JSON.parse(st.body.content[0].text);
  assert.equal(stData.pendingWaits.length, 1);
  assert.equal(stData.pendingWaits[0].waitId, cpData.waitId);

  // 4) Concurrent wait_for_ade_task calls share completion and both receive full result
  const w1 = bridgePost(bridge, { method: 'tools/call', id: 5, params: { name: WAIT_ADE_TOOL_NAME, arguments: { waitId: cpData.waitId } } });
  const w2 = bridgePost(bridge, { method: 'tools/call', id: 6, params: { name: WAIT_ADE_TOOL_NAME, arguments: { waitId: cpData.waitId } } });
  setTimeout(() => releaseWorker(), 20);
  const [r1, r2] = await Promise.all([w1, w2]);
  assert.match(r1.body.content[0].text, /FINAL_REVIEW_OK/);
  assert.match(r2.body.content[0].text, /FINAL_REVIEW_OK/);

  // 5) Re-calling wait_for_ade_task after delivery returns non-error status: "none"
  const after = await bridgePost(bridge, { method: 'tools/call', id: 7, params: { name: WAIT_ADE_TOOL_NAME, arguments: { waitId: cpData.waitId } } });
  assert.equal(after.body.isError, false);
  assert.equal(JSON.parse(after.body.content[0].text).status, 'none');
});

test('MCP notifications/cancelled detaches delegate_tasks without killing worker, aborts regular tools, and abortTurnCalls cancels workers cleanly', async t => {
  let delegateAborted = false;
  let previewAborted = false;
  let releaseDelegate;
  const delegateTool = {
    name: 'delegate_tasks',
    description: 'delegate',
    parameters: { type: 'object', properties: {} },
    execute: (_id, _args, signal) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => { delegateAborted = true; reject(Object.assign(Error('cancelled'), { name: 'AbortError' })); }, { once: true });
      releaseDelegate = () => resolve({ content: [{ type: 'text', text: 'SURVIVED_CANCEL' }] });
    }),
  };
  const previewTool = {
    name: 'preview',
    description: 'preview',
    parameters: { type: 'object', properties: {} },
    execute: (_id, _args, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => { previewAborted = true; reject(Error('preview aborted')); }, { once: true });
    }),
  };

  const bridge = await createAdeToolBridge({ getTools: () => [delegateTool, previewTool], softTimeoutMs: 0 });
  t.after(() => bridge.close());

  // 1) MCP cancel on delegate_tasks must NOT abort worker and must free request id
  const call1 = bridgePost(bridge, { method: 'tools/call', id: 10, params: { name: 'delegate_tasks', arguments: { tasks: [{ instruction: 'work' }] } } });
  await new Promise(r => setTimeout(r, 20));
  await bridgePost(bridge, { method: 'notifications/cancelled', params: { requestId: 10 } });
  const c1 = await call1;
  assert.equal(c1.body.isError, true);
  assert.equal(delegateAborted, false);
  assert.equal(bridge.pendingDetached().length, 1);

  // Same JSON-RPC id (10) can now be reused cleanly via wait_for_ade_task
  releaseDelegate();
  const recovered = await bridgePost(bridge, { method: 'tools/call', id: 10, params: { name: WAIT_ADE_TOOL_NAME, arguments: {} } });
  assert.equal(recovered.body.isError, false);
  assert.equal(recovered.body.content[0].text, 'SURVIVED_CANCEL');

  // 2) MCP cancel on regular tool (preview) DOES abort it
  const pCall = bridgePost(bridge, { method: 'tools/call', id: 11, params: { name: 'preview', arguments: {} } });
  await new Promise(r => setTimeout(r, 20));
  await bridgePost(bridge, { method: 'notifications/cancelled', params: { requestId: 11 } });
  await pCall;
  assert.equal(previewAborted, true);

  // 3) User abort via abortTurnCalls DOES abort detached delegate_tasks and settles promise
  const call2 = bridgePost(bridge, { method: 'tools/call', id: 12, params: { name: 'delegate_tasks', arguments: { tasks: [{ instruction: 'work-2' }] } } });
  await new Promise(r => setTimeout(r, 20));
  await bridge.abortTurnCalls();
  await call2;
  assert.equal(delegateAborted, true);
  assert.equal(bridge.pendingDetached().length, 0);
});

test('installAgyMain uses global mcp_config when verified and automatically falls back to ACP mcpServers + softTimeout if tools/list never arrives', async t => {
  const dir = tempDir(t);
  const cfg = path.join(dir, 'mcp_config.json');
  const script = path.resolve(import.meta.dirname, '..', 'src', 'ade-mcp.mjs');
  applyAgyMcpConfig({ configFile: cfg, scriptPath: script });

  const { session } = createMockSession();
  const clientCalls = [];
  const traces = [];
  let simulateGlobalConnect = false;

  const bridgeObj = {
    mcpServerSpec: { name: 'ade', command: 'node', args: [script], env: [] },
    envVars: { ADE_MCP_TOOL_URL: 'http://127.0.0.1:9999', ADE_MCP_TOOL_TOKEN: 'tok' },
    toolsListCount: 0,
    softTimeoutMs: 0,
    setSoftTimeoutMs(ms) { this.softTimeoutMs = ms; },
    async waitForToolsList(after) { return this.toolsListCount > after; },
    pendingDetached: () => [],
    abortTurnCalls: async () => {},
    close: async () => {},
  };

  const clientFactory = opts => {
    clientCalls.push(opts);
    return {
      get running() { return true; },
      async ensureSession() {
        if (simulateGlobalConnect && opts.mcpServers.length === 0) bridgeObj.toolsListCount++;
        return 'sess-1';
      },
      async prompt() { return { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }; },
      async close() {},
    };
  };

  const agyMain = installAgyMain({
    session,
    runtimeDir: dir,
    cwd: dir,
    enabled: true,
    exe: () => 'agy.exe',
    getTools: () => [],
    agyMcpConfigFile: cfg,
    adeMcpScriptPath: script,
    globalMcpVerifyMs: 20,
    trace: (name, data) => traces.push({ name, data }),
    clientFactory,
    bridgeFactory: async () => bridgeObj,
    refreshUsage: () => null,
  });

  // Global MCP fails to connect -> must fall back to ACP mcpServers + 150s softTimeout
  await session.agent.runPromptMessages([{ role: 'user', content: 'hi', timestamp: 1 }]);
  assert.equal(clientCalls.length, 2);
  assert.deepEqual(clientCalls[0].mcpServers, []);
  assert.equal(clientCalls[0].extraEnv.ADE_MCP_TOOL_TOKEN, 'tok');
  assert.equal(clientCalls[1].mcpServers.length, 1);
  assert.equal(clientCalls[1].extraEnv, undefined);
  assert.equal(bridgeObj.softTimeoutMs, DEFAULT_BRIDGE_SOFT_TIMEOUT_MS);
  assert.ok(traces.some(e => e.name === 'agy_main.global_mcp_fallback'));
  await agyMain.dispose();

  // Now verify positive case: global MCP connects -> keeps mcpServers: [] and softTimeoutMs: 0
  simulateGlobalConnect = true;
  clientCalls.length = 0;
  const s2 = createMockSession();
  const agyMain2 = installAgyMain({
    session: s2.session,
    runtimeDir: dir,
    cwd: dir,
    enabled: true,
    exe: () => 'agy.exe',
    getTools: () => [],
    agyMcpConfigFile: cfg,
    adeMcpScriptPath: script,
    globalMcpVerifyMs: 20,
    clientFactory,
    bridgeFactory: async () => bridgeObj,
    refreshUsage: () => null,
  });
  await s2.session.agent.runPromptMessages([{ role: 'user', content: 'hi2', timestamp: 2 }]);
  assert.equal(clientCalls.length, 1);
  assert.deepEqual(clientCalls[0].mcpServers, []);
  assert.equal(bridgeObj.softTimeoutMs, 0);
  await agyMain2.dispose();
});

test('installAgyMain awaits orphaned detached calls on end_turn and feeds results back into continuation turn', async t => {
  const dir = tempDir(t);
  const { session } = createMockSession();
  let releaseWorker;
  const delegateTool = {
    name: 'delegate_tasks',
    description: 'delegate',
    parameters: { type: 'object', properties: {} },
    execute: () => new Promise(resolve => {
      releaseWorker = () => resolve({ content: [{ type: 'text', text: 'LONG_WORKER_RESULT_42' }] });
    }),
  };

  let realBridge;
  const seenPrompts = [];
  const clientFactory = ({ onUpdate }) => ({
    get running() { return true; },
    async prompt({ promptBlocks }) {
      const text = promptBlocks.map(b => b.text).join('\n');
      seenPrompts.push(text);
      if (seenPrompts.length === 1) {
        // Simulate director calling delegate_tasks, getting soft-timeout checkpoint, then ending turn early
        const cp = await bridgePost(realBridge, { method: 'tools/call', id: 1, params: { name: 'delegate_tasks', arguments: { tasks: [] } } });
        assert.equal(JSON.parse(cp.body.content[0].text).status, 'running');
        setTimeout(() => releaseWorker(), 30);
        onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '대기 중...' } });
        return { stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25 } };
      }
      onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '최종 완료: ' + (text.includes('LONG_WORKER_RESULT_42') ? 'OK' : 'MISSING') } });
      return { stopReason: 'end_turn', usage: { inputTokens: 30, outputTokens: 10, totalTokens: 40 } };
    },
    close() {},
  });

  const agyMain = installAgyMain({
    session,
    runtimeDir: dir,
    cwd: dir,
    enabled: true,
    exe: () => 'agy.exe',
    getTools: () => [delegateTool],
    agyMcpConfigFile: path.join(dir, 'nonexistent.json'),
    softTimeoutMs: 40,
    clientFactory,
    bridgeFactory: async opts => {
      realBridge = await createAdeToolBridge(opts);
      return realBridge;
    },
    refreshUsage: () => null,
  });

  await session.agent.runPromptMessages([{ role: 'user', content: '긴 작업 위임해 줘', timestamp: 100 }]);
  assert.equal(seenPrompts.length, 2);
  assert.match(seenPrompts[1], /LONG_WORKER_RESULT_42/);
  assert.match(session.agent.state.messages.at(-1).content[0].text, /최종 완료: OK/);
  assert.equal(realBridge.pendingDetached().length, 0);
  await agyMain.dispose();
});

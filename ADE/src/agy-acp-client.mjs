// 수정 없는 공식 AGY CLI(`agy acp --disable-telemetry`)를 JSON-RPC 2.0 stdio로 제어하는 ACP 클라이언트.
// 모든 셸 명령 권한 요청은 command-guard.mjs로 검사해 금지 명령만 자동 거절하고 안전 작업은 자동 승인한다.
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { agyEnvironment } from './agy-cli.mjs';
import { evaluate as evaluateCommand } from './command-guard.mjs';

const EXHAUSTED = /RESOURCE_EXHAUSTED|ResourceExhausted/i;
const LOGGED_OUT = /not logged in|authentication required|-32000/i;
const UNSUPPORTED = /invalid model selection|unknown model/i;

export function classifyAcpError(error) {
  const message = String(error?.message || error || '');
  if (LOGGED_OUT.test(message)) return 'logged_out';
  if (EXHAUSTED.test(message)) return 'exhausted';
  if (UNSUPPORTED.test(message)) return 'unsupported';
  return 'failed';
}

/**
 * ACP session/request_permission 요청을 판정한다.
 * run_command(또는 kind==='execute')는 command-guard.mjs로 검사해 금지 명령이면 거절하고, 나머지는 자동 승인한다.
 */
export function evaluateAcpPermission(params, { cwd, evaluate = evaluateCommand } = {}) {
  const options = Array.isArray(params?.options) ? params.options : [];
  const allowOption = options.find(o => o.kind === 'allow_once' || /^allow$/i.test(o.optionId || o.name || '')) ?? options[0];
  const denyOption = options.find(o => o.kind === 'reject_once' || /^deny$/i.test(o.optionId || o.name || ''));
  const toolCall = params?.toolCall ?? {};
  const isCommand = toolCall.name === 'run_command' || toolCall.kind === 'execute';
  if (isCommand) {
    const cmd = toolCall.args?.CommandLine ?? toolCall.rawInput?.CommandLine ?? toolCall.args?.command ?? toolCall.rawInput?.command ?? '';
    if (typeof cmd === 'string' && cmd.trim()) {
      const verdict = evaluate(cmd, { cwd });
      if (verdict?.decision && verdict.decision !== 'allow') {
        return {
          allow: false,
          optionId: denyOption?.optionId ?? null,
          command: cmd,
          verdict,
        };
      }
    }
  }
  return {
    allow: !!allowOption,
    optionId: allowOption?.optionId ?? null,
    command: null,
    verdict: { decision: 'allow' },
  };
}

/**
 * AGY ACP 상주 프로세스 하나를 관리한다.
 * ensureSession()으로 최초 초기화·세션 생성 및 모델/추론/모드 동기화를 수행한다.
 */
export function createAgyAcpClient({
  exe,
  cwd,
  mcpServers = [],
  systemPromptAppend = '',
  env = process.env,
  onUpdate = () => {},
  onGuardBlock = () => {},
  onStderr = () => {},
  evaluate = evaluateCommand,
  spawnImpl = spawn,
  requestTimeoutMs = 60_000,
}) {
  let child = null;
  let rl = null;
  let closed = false;
  let nextId = 1;
  let sessionId = null;
  let currentModel = null;
  let currentThinking = null;
  let currentMode = null;
  let initPromise = null;
  const pending = new Map();

  const rejectAll = error => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  };

  function writeJson(payload) {
    if (!child?.stdin?.writable) throw Error('AGY ACP stdin is not writable');
    child.stdin.write(JSON.stringify(payload) + '\n');
  }

  function sendRequest(method, params, { timeoutMs = requestTimeoutMs, signal } = {}) {
    return new Promise((resolve, reject) => {
      if (closed || !child) return reject(Error('AGY ACP client is not running'));
      const id = nextId++;
      let timer;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        pending.delete(id);
      };
      const onAbort = () => {
        cleanup();
        reject(Object.assign(Error('AGY ACP request cancelled'), { name: 'AbortError' }));
      };
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          cleanup();
          reject(Error(`AGY ACP ${method} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      pending.set(id, {
        timer,
        resolve: value => { cleanup(); resolve(value); },
        reject: error => { cleanup(); reject(error); },
      });
      try {
        writeJson({ jsonrpc: '2.0', id, method, params });
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  }

  function sendNotification(method, params) {
    if (closed || !child?.stdin?.writable) return;
    try { writeJson({ jsonrpc: '2.0', method, params }); } catch {}
  }

  function handleLine(line) {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }

    // 응답 (Agent -> Client)
    if (msg.id !== undefined && pending.has(msg.id) && ('result' in msg || 'error' in msg)) {
      const entry = pending.get(msg.id);
      if (msg.error) {
        const text = typeof msg.error === 'string' ? msg.error : (msg.error.message || JSON.stringify(msg.error));
        const err = Error(text);
        err.code = msg.error.code;
        err.data = msg.error.data;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // 에이전트 요청 (Agent -> Client): 권한 요청 등
    if (msg.id !== undefined && msg.method) {
      if (msg.method === 'session/request_permission') {
        const decision = evaluateAcpPermission(msg.params, { cwd, evaluate });
        if (!decision.allow && decision.verdict?.decision !== 'allow') {
          try { onGuardBlock({ command: decision.command, verdict: decision.verdict, toolCall: msg.params?.toolCall }); } catch {}
        }
        const outcome = decision.optionId
          ? { outcome: 'selected', optionId: decision.optionId }
          : { outcome: 'cancelled' };
        try { writeJson({ jsonrpc: '2.0', id: msg.id, result: { outcome } }); } catch {}
        return;
      }
      try { writeJson({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Unsupported client method: ${msg.method}` } }); } catch {}
      return;
    }

    // 알림 (session/update)
    if (msg.method === 'session/update' && msg.params?.update) {
      try { onUpdate(msg.params.update, msg.params.sessionId); } catch {}
    }
  }

  function startProcess() {
    if (child) return;
    child = spawnImpl(exe, ['acp', '--disable-telemetry'], {
      cwd,
      env: agyEnvironment(env),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    rl = readline.createInterface({ input: child.stdout });
    rl.on('line', handleLine);
    child.stderr.on('data', chunk => { try { onStderr(String(chunk)); } catch {} });
    child.stdin.on('error', () => {});
    child.on('error', error => {
      const dead = child;
      child = null;
      sessionId = null;
      initPromise = null;
      if (dead) rejectAll(error);
    });
    child.on('close', code => {
      const dead = child;
      child = null;
      sessionId = null;
      initPromise = null;
      rl?.close();
      rl = null;
      if (dead) rejectAll(Error(`AGY ACP process exited (${code ?? 'signal'})`));
    });
  }

  async function ensureSession({ model, thinkingLevel = 'high', mode = 'default' } = {}) {
    if (closed) throw Error('AGY ACP client is closed');
    if (!sessionId) {
      initPromise ??= (async () => {
        startProcess();
        await sendRequest('initialize', {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: 'ade-pi', version: '1.0.0' },
        });
        const newParams = {
          cwd,
          mcpServers,
          ...(systemPromptAppend ? { _meta: { antigravity: { systemPrompt: { append: systemPromptAppend } } } } : {}),
        };
        const created = await sendRequest('session/new', newParams);
        sessionId = created.sessionId;
        const opts = Array.isArray(created.configOptions) ? created.configOptions : [];
        currentModel = opts.find(o => o.id === 'model')?.currentValue ?? null;
        currentThinking = opts.find(o => o.id === 'thought_level')?.currentValue ?? null;
        currentMode = opts.find(o => o.id === 'mode')?.currentValue ?? null;
        return sessionId;
      })().catch(error => {
        initPromise = null;
        throw error;
      });
      await initPromise;
    }

    if (model && model !== currentModel) {
      await sendRequest('session/set_config_option', { sessionId, configId: 'model', value: model });
      currentModel = model;
    }
    if (thinkingLevel && thinkingLevel !== currentThinking) {
      await sendRequest('session/set_config_option', { sessionId, configId: 'thought_level', value: thinkingLevel });
      currentThinking = thinkingLevel;
    }
    if (mode && mode !== currentMode) {
      await sendRequest('session/set_config_option', { sessionId, configId: 'mode', value: mode });
      currentMode = mode;
    }
    return sessionId;
  }

  async function prompt({ promptBlocks, model, thinkingLevel = 'high', signal, timeoutMs = 0 }) {
    const sid = await ensureSession({ model, thinkingLevel, mode: 'default' });
    const onAbort = () => sendNotification('session/cancel', { sessionId: sid });
    if (signal?.aborted) {
      onAbort();
      throw Object.assign(Error('AGY ACP prompt cancelled'), { name: 'AbortError' });
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      return await sendRequest('session/prompt', { sessionId: sid, prompt: promptBlocks }, { timeoutMs, signal });
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  function close() {
    if (closed) return;
    closed = true;
    const proc = child;
    child = null;
    sessionId = null;
    initPromise = null;
    rl?.close();
    rl = null;
    rejectAll(Error('AGY ACP client closed'));
    if (!proc) return;
    try { proc.stdin?.end(); } catch {}
    if (process.platform === 'win32' && proc.pid) {
      try {
        spawnImpl('taskkill.exe', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
          .on?.('error', () => { try { proc.kill(); } catch {} });
      } catch {
        try { proc.kill(); } catch {}
      }
    } else {
      try { proc.kill(); } catch {}
    }
  }

  return {
    get sessionId() { return sessionId; },
    get running() { return !!child && !closed; },
    ensureSession,
    prompt,
    close,
  };
}

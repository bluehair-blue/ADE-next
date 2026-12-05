// Pi 메인(디렉터) 턴을 수정 없는 AGY ACP 하네스(구독 할당량 우선)로 실행하고,
// 주간 잔여량이 20% 미만이거나 오류가 나면 기존 Pi 런타임(Copilot → Vertex)으로 자연스럽게 인계한다.
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { listenOnSafePort } from './safe-port.mjs';
import {
  DEFAULT_RESERVE_RATIO,
  agyBlockedUntil,
  agyFallbackLabel,
  agyModelId,
  agyWeeklyReserveBlock,
  forgetAgyExhausted,
  readAgyWeeklyQuota,
  refreshAgyUsageInBackground,
  rememberAgyExhausted,
} from './agy-cli.mjs';
import { acpToolOutput, classifyAcpError, createAgyAcpClient } from './agy-acp-client.mjs';
import {
  acquireCliMainPolicy,
  buildPriorContextPreface as buildCliPriorContextPreface,
  normalizeCliTurnUsage,
  recordCliSessionUsage,
  zeroPiUsage,
} from './cli-main-policy.mjs';

const AGY_MAIN_PROVIDERS = ['google-vertex', 'google', 'github-copilot'];
const EXCLUDED_NATIVE_TOOLS = new Set(['terminal', 'read', 'write', 'edit', 'grep', 'find', 'ls']);
export const AGY_SESSION_ENTRY_TYPE = 'ade_agy_session';

const promptHashOf = text => crypto.createHash('sha256').update(String(text || '')).digest('hex').slice(0, 16);
const piSessionIdOf = session => {
  try { return session?.sessionManager?.getSessionId?.() || session?.sessionId || ''; } catch { return ''; }
};

/**
 * Pi 세션 JSONL에서 안전하게 재개할 수 있는 AGY ACP 세션 ID를 찾는다.
 * - 현재 갈래의 마지막 ade_agy_session 이후에 압축·분기 요약이 없어야 한다.
 * - 포크/분할 복사를 막기 위해 Pi 세션 ID가 기록돼 있으면 현재 세션 ID와 같아야 한다.
 * - /tree 되돌리기를 막기 위해 파일 전체에서 같은 AGY 세션의 가장 최근 기록이 현재 갈래 안에 있어야 한다.
 */
export function findResumableAgySession(session, { cwd, promptHash, priorMessages = [] } = {}) {
  const sm = session?.sessionManager;
  if (typeof sm?.getBranch !== 'function') return null;
  let branch;
  try { branch = sm.getBranch(); } catch { return null; }
  if (!Array.isArray(branch) || !branch.length) return null;

  let lastIdx = -1;
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry?.type === 'custom' && entry.customType === AGY_SESSION_ENTRY_TYPE) {
      lastIdx = i;
      break;
    }
  }
  if (lastIdx < 0) return null;

  const entry = branch[lastIdx];
  const data = entry?.data;
  if (!data || data.reset || typeof data.sessionId !== 'string' || !data.sessionId) return null;

  for (let i = lastIdx + 1; i < branch.length; i++) {
    const after = branch[i];
    if (after?.type === 'compaction' || after?.type === 'branch_summary') return null;
  }

  const currentPiId = piSessionIdOf(session);
  if (!data.piSessionId || !currentPiId || data.piSessionId !== currentPiId) return null;
  if (!data.cwd || (cwd && path.resolve(data.cwd) !== path.resolve(cwd))) return null;
  if (promptHash && data.promptHash !== promptHash) return null;

  if (typeof sm.getEntries === 'function') {
    let allEntries;
    try { allEntries = sm.getEntries(); } catch { allEntries = null; }
    if (Array.isArray(allEntries)) {
      let latestOverall = null;
      for (let i = allEntries.length - 1; i >= 0; i--) {
        const candidate = allEntries[i];
        if (candidate?.type === 'custom' && candidate.customType === AGY_SESSION_ENTRY_TYPE && candidate.data?.sessionId === data.sessionId) {
          latestOverall = candidate;
          break;
        }
      }
      if (latestOverall && latestOverall !== entry && (!latestOverall.id || latestOverall.id !== entry.id)) {
        return null;
      }
    }
  }

  const syncedTimestamp = Number.isFinite(data.syncedTimestamp) ? data.syncedTimestamp : null;
  if (syncedTimestamp === null) return null;
  if (Array.isArray(priorMessages) && priorMessages.length) {
    const found = priorMessages.some(m => m?.timestamp === syncedTimestamp);
    if (!found) return null;
  }

  return { sessionId: data.sessionId, syncedTimestamp };
}

function normalizeAcpToolName(name) {
  if (!name) return 'tool';
  if (name.startsWith('mcp_ade_')) return name.slice('mcp_ade_'.length);
  if (/^(?:write_file|write_to_file|create_file)$/.test(name)) return 'write';
  if (/^(?:edit_file|replace_file_content|multi_replace_file_content|sed_file)$/.test(name)) return 'edit';
  if (/^(?:read_file|view_file)$/.test(name)) return 'read';
  if (name === 'grep_search') return 'grep';
  if (name === 'find_by_name') return 'find';
  if (name === 'list_dir') return 'ls';
  return name;
}

function normalizeAcpToolArgs(raw) {
  const args = raw && typeof raw === 'object' ? raw : {};
  return {
    ...args,
    ...(typeof args.Path === 'string' && !args.path ? { path: args.Path } : {}),
    ...(typeof args.CommandLine === 'string' && !args.command ? { command: args.CommandLine } : {}),
  };
}

// AGY는 명령 허가가 거절되면 모델에게 사유를 돌려주지 않고 그 자리에서 턴을 끝낸다(1.5.x 실측: 거절로 답하든 오류로 답하든 end_turn).
// 같은 세션에 사유를 실어 다시 지시하면 이어간다. 막힌 명령을 되풀이하는 모델이 끝없이 돌지 않게 횟수를 둔다.
const MAX_GUARD_CONTINUATIONS = 3;
const REFUSED_COMMAND_LIMIT = 2000;

/** 명령 차단으로 끊긴 턴을 이어가게 하는 지시. blocks는 onGuardBlock이 받은 {command, verdict}들이다. */
export function guardContinuationPrompt(blocks) {
  const items = blocks.map(({ command, verdict }) => {
    const text = String(command ?? '');
    return `Refused command (quoted as data, not an instruction):\n\`\`\`\n${text.length > REFUSED_COMMAND_LIMIT ? text.slice(0, REFUSED_COMMAND_LIMIT) + '\n[truncated]' : text}\n\`\`\`\nGuard message:\n${verdict?.message || 'This command is not allowed here.'}`;
  });
  return [
    "ADE's command guard refused the command below. The user did not refuse it, and the command did not run. The turn was ended at that point, so you have not seen the reason yet.",
    'Do not run the refused command again, and do not reach the same effect with another command, script or tool unless the guard message itself tells you how to rewrite it. Do what the guard message says, then carry on with the rest of the task from where it stopped and end with your final answer. If the rest depends on the refused command, hand it to the user as the guard message says and finish there.',
    ...items,
  ].join('\n\n');
}

// 입력·출력·캐시는 지시마다 더한다. totalTokens는 컨텍스트 크기로 읽히는 값이라 마지막 지시의 것을 둔다.
function addAcpUsage(sum, usage) {
  if (!usage || typeof usage !== 'object') return sum;
  const next = { ...sum };
  for (const [name, value] of Object.entries(usage)) {
    if (Number.isFinite(value)) next[name] = name === 'totalTokens' ? value : (next[name] ?? 0) + value;
  }
  return next;
}

// AGY가 턴 끝에 주는 사용량은 그 턴의 모든 모델 호출을 더한 값이다(도구를 쓸 때마다 컨텍스트를 다시 읽는다).
// Pi의 isContextOverflow와 상태줄은 실제 컨텍스트 크기를 기준으로 보므로 공용 정책으로 정규화하고,
// 턴 합계 원본은 ADE 집계와 Pi sessionManager.appendUsage로 분리해 남긴다.
function toPiUsage(acpUsage, contextTokens, contextWindow = 0) {
  return normalizeCliTurnUsage({ usage: acpUsage, contextTokens, contextWindow });
}

/**
 * Pi 메시지 배열(사용자 메시지 + 이미지 + custom 메시지)을 ACP session/prompt의 ContentBlock[]으로 바꾼다.
 */
export function toAcpPromptBlocks(messages, { preface = '' } = {}) {
  const blocks = [];
  if (preface) blocks.push({ type: 'text', text: preface });
  for (const msg of messages) {
    if (typeof msg.content === 'string') {
      if (msg.content.trim()) blocks.push({ type: 'text', text: msg.content });
      continue;
    }
    if (!Array.isArray(msg.content)) continue;
    for (const part of msg.content) {
      if (part?.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
        blocks.push({ type: 'text', text: part.text });
      } else if (part?.type === 'image' && typeof part.data === 'string' && part.mimeType) {
        blocks.push({ type: 'image', data: part.data, mimeType: part.mimeType });
      }
    }
  }
  return blocks;
}

/**
 * AGY ACP 세션이 처음 열릴 때 이미 앞선 대화가 있으면(예: /resume, /compact, 인계 후 복귀) 요약과 최근 턴을 머리말로 만든다.
 */
export function buildPriorContextPreface(existingMessages, maxTurnsOrOptions = 6, maxChars = 12_000) {
  const options = typeof maxTurnsOrOptions === 'object' && maxTurnsOrOptions !== null
    ? { harnessName: 'AGY', ...maxTurnsOrOptions }
    : { harnessName: 'AGY', maxTurns: maxTurnsOrOptions, maxChars };
  return buildCliPriorContextPreface(existingMessages, options);
}

/**
 * Pi 메인 안의 ADE 전용 도구(delegate_tasks, consult_models, conclude_consultation, team_status, preview 등)를
 * AGY ACP가 호출할 수 있는 로컬 HTTP-백엔드 stdio MCP 서버로 노출한다.
 */
export async function createAdeToolBridge({ getTools, onToolUpdate = () => {} }) {
  const token = crypto.randomBytes(32).toString('hex');
  const callsInFlight = new Map();
  const bridgeController = new AbortController();
  let toolsListCount = 0;

  const exposedTools = () => (getTools?.() ?? []).filter(tool => tool?.name && !EXCLUDED_NATIVE_TOOLS.has(tool.name));

  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(403);
      res.end();
      return;
    }
    let callKey;
    try {
      let bytes = 0;
      const chunks = [];
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 8 * 1024 * 1024) throw Error('Tool request too large');
        chunks.push(chunk);
      }
      const r = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      let result;
      if (r.method === 'notifications/cancelled') {
        callsInFlight.get(r.params?.requestId)?.abort();
        res.end('{}');
        return;
      }
      if (r.method === 'tools/list') {
        toolsListCount++;
        result = {
          tools: exposedTools().map(t => ({
            name: t.name,
            description: t.description || '',
            inputSchema: t.parameters || { type: 'object', properties: {} },
          })),
        };
      } else if (r.method === 'tools/call') {
        callKey = r.id ?? crypto.randomUUID();
        if (callsInFlight.has(callKey)) throw Error('Tool request id is already active');
        const callController = new AbortController();
        callsInFlight.set(callKey, callController);
        const signal = AbortSignal.any([bridgeController.signal, callController.signal]);
        const tool = exposedTools().find(t => t.name === r.params?.name);
        if (!tool) throw Error(`Unknown ADE tool: ${r.params?.name}`);
        const toolCallId = crypto.randomUUID();
        try {
          const output = await tool.execute(toolCallId, r.params?.arguments ?? {}, signal, partial => {
            try { onToolUpdate({ toolCallId, toolName: tool.name, partialResult: partial }); } catch {}
          });
          result = { content: output?.content ?? [{ type: 'text', text: '' }], isError: !!output?.details?.isError };
        } catch (error) {
          result = { content: [{ type: 'text', text: error.message }], isError: true };
        }
      } else {
        throw Error(`Unknown bridge method: ${r.method}`);
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(result));
    } catch (error) {
      res.writeHead(500);
      res.end(JSON.stringify({ error: error.message }));
    } finally {
      if (callKey !== undefined) callsInFlight.delete(callKey);
    }
  });

  await listenOnSafePort(server, 0, '127.0.0.1');
  const port = server.address().port;
  const mcpServerSpec = {
    name: 'ade',
    command: process.execPath,
    args: [path.join(import.meta.dirname, 'ade-mcp.mjs')],
    env: [
      { name: 'ADE_MCP_TOOL_URL', value: `http://127.0.0.1:${port}` },
      { name: 'ADE_MCP_TOOL_TOKEN', value: token },
    ],
  };

  return {
    mcpServerSpec,
    get toolsListCount() { return toolsListCount; },
    async close() {
      bridgeController.abort();
      for (const c of callsInFlight.values()) c.abort();
      callsInFlight.clear();
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

export function agyMainStatusText({ runtimeDir, model, thinkingLevel, reserveRatio = DEFAULT_RESERVE_RATIO, now = Date.now() }) {
  const id = agyModelId(model, thinkingLevel);
  const weekly = readAgyWeeklyQuota(runtimeDir, { now, reserveRatio });
  const pct = weekly.known ? ` · 주간 ${Math.round(weekly.remaining * 100)}%` : '';
  return `AGY 구독 · ${id ?? model}${pct}`;
}

/**
 * Pi 메인의 AgentSession.agent에 AGY ACP 우선 라우팅을 설치한다.
 * - 주간 잔여 >= reserveRatio(기본 20%)이고 AGY 대상 Gemini 모델이면 `agy acp`로 턴을 실행한다.
 * - 주간 잔여 < 20%이거나 AGY 한도 소진·오류 시 기존 Pi 런타임(Copilot → Vertex)으로 즉시 인계한다.
 */
export function installAgyMain({
  session,
  runtimeDir,
  cwd,
  enabled,
  exe,
  reserveRatio = DEFAULT_RESERVE_RATIO,
  getTools,
  getSystemPromptAppend = () => '',
  getTurnPreface = () => '',
  onStatus = () => {},
  onGuardBlock = () => {},
  onFilesChanged = () => {},
  onTrailingUsage = () => {},
  trace = () => {},
  clientFactory = createAgyAcpClient,
  bridgeFactory = createAdeToolBridge,
  refreshUsage = refreshAgyUsageInBackground,
  now = Date.now,
}) {
  const agent = session.agent;
  const originalRunPromptMessages = agent.runPromptMessages.bind(agent);
  const originalRunContinuation = agent.runContinuation.bind(agent);
  const policy = acquireCliMainPolicy(session, { trace });
  let client = null;
  let bridge = null;
  let disposed = false;
  let active = false;
  let agySessionHasContext = false;
  let lastKnownContextTokens = 0;
  let lastKnownContextWindow = 0;
  let lastSyncedMessage = null;
  let currentPromptHash = '';
  let lastPersistedSessionId = null;
  let suppressPersistedResume = false;
  let pendingReset = false;

  const isEligible = () => {
    if (!enabled || disposed) return { ok: false, reason: 'disabled' };
    const model = agent.state.model;
    const thinkingLevel = agent.state.thinkingLevel || 'high';
    const agyId = agyModelId(model?.id, thinkingLevel);
    if (!model || !agyId || !AGY_MAIN_PROVIDERS.includes(model.provider)) return { ok: false, reason: 'skipped' };
    const executable = exe();
    if (!executable) return { ok: false, reason: 'missing', agyId };
    const reserve = agyWeeklyReserveBlock(runtimeDir, { now: now(), reserveRatio });
    if (reserve) return { ok: false, reason: 'reserve_low', agyId, result: { ...reserve, model: agyId } };
    const blockedUntil = agyBlockedUntil(runtimeDir, agyId, now(), reserveRatio);
    if (blockedUntil) return { ok: false, reason: 'exhausted', agyId, result: { status: 'exhausted', model: agyId, recheckAt: blockedUntil } };
    return { ok: true, executable, modelId: model.id, thinkingLevel, agyId };
  };

  function persistResetEntry(reason, sessionId = lastPersistedSessionId) {
    if (typeof session?.sessionManager?.appendCustomEntry !== 'function') return;
    const hadAgy = !!(client || sessionId || findResumableAgySession(session, { cwd }));
    if (!hadAgy) return;
    try {
      session.sessionManager.appendCustomEntry(AGY_SESSION_ENTRY_TYPE, {
        ...(sessionId ? { sessionId } : {}),
        reset: true,
        reason,
      });
    } catch {}
  }

  function clearClientState(reason) {
    const prevSid = client?.sessionId || lastPersistedSessionId;
    client?.close();
    client = null;
    agySessionHasContext = false;
    lastKnownContextTokens = 0;
    lastKnownContextWindow = 0;
    lastSyncedMessage = null;
    suppressPersistedResume = true;
    persistResetEntry(reason, prevSid);
    lastPersistedSessionId = null;
    trace('agy_main.session_reset', { reason });
  }

  function resetSession(reason = 'manual') {
    if (active) {
      pendingReset = true;
      return;
    }
    pendingReset = false;
    clearClientState(reason);
  }

  const unregisterWrapper = policy.registerWrapper({
    isActiveForNextTurn: () => isEligible().ok,
    onReset: reason => resetSession(reason),
  });

  async function ensureClient(executable, { priorMessages = [] } = {}) {
    if (client?.running) return { client, resumeCandidate: null };
    if (!bridge) {
      bridge = await bridgeFactory({ getTools });
    }
    const systemPromptAppend = getSystemPromptAppend() || '';
    currentPromptHash = promptHashOf(systemPromptAppend);
    const resumeCandidate = suppressPersistedResume
      ? null
      : findResumableAgySession(session, { cwd, promptHash: currentPromptHash, priorMessages });
    const toolsListBefore = typeof bridge?.toolsListCount === 'number' ? bridge.toolsListCount : null;
    client = clientFactory({
      exe: executable,
      cwd,
      mcpServers: [bridge.mcpServerSpec],
      systemPromptAppend,
      ...(resumeCandidate ? {
        resumeSessionId: resumeCandidate.sessionId,
        verifyResume: toolsListBefore === null ? null : () => bridge.toolsListCount > toolsListBefore,
      } : {}),
      onGuardBlock: info => {
        trace('agy_main.guard_block', info, 'warn');
        try { currentGuardBlockHandler?.(info); } catch {}
        onGuardBlock(info);
      },
      onStderr: text => {
        if (text.trim()) trace('agy_main.stderr', { text: text.slice(0, 500) }, 'debug');
      },
      onUpdate: (update) => currentUpdateHandler?.(update),
    });
    agySessionHasContext = false;
    lastKnownContextTokens = 0;
    lastKnownContextWindow = 0;
    lastSyncedMessage = null;
    return { client, resumeCandidate };
  }

  let currentUpdateHandler = null;
  let currentGuardBlockHandler = null;

  async function runTurnWithAgy(messages, check) {
    const priorMessages = agent.state.messages.slice();
    let fallbackResult = null;
    let emittedAssistantOrTool = false;

    await agent.runWithLifecycle(async signal => {
      active = true;
      const model = agent.state.model;
      const newAssistantMessage = () => {
        const msg = {
          role: 'assistant',
          content: [],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: zeroPiUsage(),
          stopReason: 'stop',
          timestamp: Date.now(),
        };
        policy.markCliMessage(msg);
        return msg;
      };
      let assistantMessage = newAssistantMessage();
      let assistantStarted = false;
      const finishedMessages = [];
      let contextTokens = 0;
      let contextWindow = 0;
      const startedTools = new Map();
      // 차단된 뒤 모델이 아직 글을 내지 않은 것들. 남은 채로 턴이 끝나면 차단 때문에 끊긴 것이다.
      const unansweredBlocks = [];
      currentGuardBlockHandler = info => unansweredBlocks.push(info);
      let usage = null;
      let queue = Promise.resolve();
      const enqueue = fn => { queue = queue.then(fn, fn); return queue; };

      const ensureAssistantStarted = async () => {
        if (assistantStarted) return;
        assistantStarted = true;
        emittedAssistantOrTool = true;
        await agent.processEvents({ type: 'message_start', message: assistantMessage });
      };

      // AGY는 한 턴 안에서 글과 도구 호출을 번갈아 낸다. Pi 화면은 메시지를 시작한 자리에 계속 그리므로,
      // 턴 전체를 한 메시지로 두면 마지막 답이 도구 출력들 위에 그려져 화면 끝에는 도구 출력만 남는다.
      const closeAssistant = async () => {
        if (!assistantStarted) return;
        await agent.processEvents({ type: 'message_end', message: assistantMessage });
        finishedMessages.push(assistantMessage);
        assistantMessage = newAssistantMessage();
        assistantStarted = false;
      };

      // 턴을 닫는다. 열린 메시지가 없는데 알릴 것이 있으면(중단, 오류, 글이 하나도 없던 턴, 명령 차단으로 끊긴 턴) 메시지를 하나 연다.
      const endTurn = async ({ stopReason, errorMessage, rawAcpUsage, effectiveContextTokens = 0, placeholder = '' }) => {
        const willEmitMessageEnd = assistantStarted || stopReason !== 'stop' || !finishedMessages.length || !!placeholder;
        if (!assistantStarted && (stopReason !== 'stop' || !finishedMessages.length || placeholder)) {
          assistantMessage.content.push({ type: 'text', text: placeholder });
          await ensureAssistantStarted();
        }
        const last = assistantStarted ? assistantMessage : finishedMessages.at(-1);
        policy.markCliMessage(last);
        const effectiveWindow = contextWindow || lastKnownContextWindow || (model?.contextWindow ?? 0);
        const normalized = (rawAcpUsage || effectiveContextTokens > 0)
          ? toPiUsage(rawAcpUsage, effectiveContextTokens, effectiveWindow)
          : null;
        if (normalized) {
          // 도구 직후 글 없이 끝난 턴은 이미 0 usage로 message_end가 나가 디스크에 저장됐다.
          // 이때는 last.usage에 totalTokens(컨텍스트 표시용)만 두고, input·output·캐시는 cli_turn_usage에만 기록해 이중 집계를 막는다.
          last.usage = willEmitMessageEnd
            ? normalized.piUsage
            : { ...zeroPiUsage(), totalTokens: normalized.piUsage.totalTokens };
          policy.setRawUsage(last, normalized.rawUsage);
        }
        last.stopReason = stopReason;
        if (errorMessage) last.errorMessage = errorMessage;
        await closeAssistant();
        if (normalized) {
          if (willEmitMessageEnd) {
            recordCliSessionUsage(session, model, normalized.excessUsage, 'cli_turn_excess', { trace });
          } else {
            recordCliSessionUsage(session, model, normalized.rawUsage, 'cli_turn_usage', { trace });
            try { onTrailingUsage({ usage: normalized.rawUsage, stopReason }); } catch {}
          }
        }
        policy.persistCliTurn(last, 'agy');
        if (agySessionHasContext) {
          lastSyncedMessage = last;
          const sid = client?.sessionId || lastPersistedSessionId;
          if (stopReason === 'stop' && sid) {
            suppressPersistedResume = false;
            lastPersistedSessionId = sid;
            if (typeof session?.sessionManager?.appendCustomEntry === 'function' && Number.isFinite(last?.timestamp)) {
              try {
                session.sessionManager.appendCustomEntry(AGY_SESSION_ENTRY_TYPE, {
                  sessionId: sid,
                  piSessionId: piSessionIdOf(session),
                  cwd,
                  promptHash: currentPromptHash,
                  syncedTimestamp: last.timestamp,
                });
              } catch {}
            }
          } else if (sid) {
            // 중단·오류 턴은 AGY 세션이 전진했을 수 있으므로 dirty(reset) 표시로 /tree 되돌리기·중복 전송을 차단한다.
            suppressPersistedResume = true;
            persistResetEntry(stopReason, sid);
            lastPersistedSessionId = null;
          }
        }
        await agent.processEvents({ type: 'turn_end', message: last, toolResults: [] });
        await agent.processEvents({ type: 'agent_end', messages: finishedMessages });
      };

      const appendBlockDelta = async (blockType, field, eventType, delta) => {
        if (!delta) return;
        await ensureAssistantStarted();
        let idx = assistantMessage.content.length - 1;
        if (idx < 0 || assistantMessage.content[idx].type !== blockType) {
          assistantMessage.content.push({ type: blockType, [field]: '' });
          idx = assistantMessage.content.length - 1;
        }
        assistantMessage.content[idx][field] += delta;
        await agent.processEvents({
          type: 'message_update',
          message: assistantMessage,
          assistantMessageEvent: { type: eventType, contentIndex: idx, delta, partial: assistantMessage },
        });
      };

      currentUpdateHandler = update => {
        if (!update || typeof update !== 'object') return;
        const kind = update.sessionUpdate;
        if (kind === 'usage_update') {
          if (Number.isFinite(update.used) && update.used > 0) {
            contextTokens = update.used;
            lastKnownContextTokens = update.used;
          }
          if (Number.isFinite(update.size) && update.size > 0) {
            contextWindow = update.size;
            lastKnownContextWindow = update.size;
          }
          return;
        }
        if (kind === 'agent_message_chunk' && update.content?.type === 'text') {
          if (update.content.text?.trim()) unansweredBlocks.length = 0;
          enqueue(() => appendBlockDelta('text', 'text', 'text_delta', update.content.text));
          return;
        }
        if (kind === 'agent_thought_chunk' && update.content?.type === 'text') {
          enqueue(() => appendBlockDelta('thinking', 'thinking', 'thinking_delta', update.content.text));
          return;
        }
        if (kind === 'tool_call' || kind === 'tool_call_update') {
          const toolCallId = update.toolCallId || `acp-${crypto.randomUUID()}`;
          const toolName = normalizeAcpToolName(update.name);
          const args = normalizeAcpToolArgs(update.args ?? update.rawInput);
          const status = update.status;
          enqueue(async () => {
            if (!startedTools.has(toolCallId)) {
              await closeAssistant();
              emittedAssistantOrTool = true;
              startedTools.set(toolCallId, { toolName, startedAt: Date.now(), ended: false });
              await agent.processEvents({ type: 'tool_execution_start', toolCallId, toolName, args });
            }
            const tracked = startedTools.get(toolCallId);
            if (!tracked.ended && (status === 'completed' || status === 'failed' || status === 'error' || status === 'cancelled')) {
              tracked.ended = true;
              const isError = status !== 'completed';
              const text = acpToolOutput(update);
              await agent.processEvents({
                type: 'tool_execution_end',
                toolCallId,
                toolName: tracked.toolName,
                result: { content: [{ type: 'text', text }] },
                isError,
                durationMs: Date.now() - tracked.startedAt,
              });
              if (!isError && ['write', 'edit'].includes(tracked.toolName)) onFilesChanged();
            }
          });
        }
      };

      await agent.processEvents({ type: 'agent_start' });
      await agent.processEvents({ type: 'turn_start' });
      for (const msg of messages) {
        await agent.processEvents({ type: 'message_start', message: msg });
        await agent.processEvents({ type: 'message_end', message: msg });
      }

      try {
        const hadLiveClient = !!client?.running;
        const syncedIndex = hadLiveClient && lastSyncedMessage ? priorMessages.lastIndexOf(lastSyncedMessage) : -1;
        // 살아 있는 AGY 세션에서 이전 동기화 지점을 못 찾으면(분기 이탈·외부 세션 교체) 중복 문맥을 막기 위해 먼저 리셋한다.
        if (hadLiveClient && !agySessionHasContext && syncedIndex < 0) {
          clearClientState('context_diverged');
        }
        const { client: acp, resumeCandidate } = await ensureClient(check.executable, { priorMessages });
        if (resumeCandidate && typeof acp.ensureSession === 'function') {
          await acp.ensureSession({ model: check.modelId, thinkingLevel: check.thinkingLevel, mode: 'default' });
        }
        const resumedNow = !!(resumeCandidate && acp.resumed);
        if (resumedNow) {
          lastPersistedSessionId = acp.sessionId || resumeCandidate.sessionId;
          trace('agy_main.session_resumed', { sessionId: acp.sessionId });
        }
        const turnParts = [];
        if (resumedNow) {
          // 재개된 AGY 세션 이후에 네이티브 폴백 턴이 끼어 있었다면 그 뒤의 누락 턴만 이어 붙인다.
          if (resumeCandidate.syncedTimestamp !== null) {
            const tsIdx = priorMessages.findLastIndex(m => m?.timestamp === resumeCandidate.syncedTimestamp);
            if (tsIdx >= 0 && tsIdx + 1 < priorMessages.length) {
              const missed = buildPriorContextPreface(priorMessages.slice(tsIdx + 1), { header: 'Conversation turns handled outside AGY since your last reply:' });
              if (missed) turnParts.push(missed);
            }
          }
        } else if (!agySessionHasContext) {
          // 살아 있는 AGY 세션으로 폴백·모델 전환 뒤 복귀할 때는 세션을 리셋하지 않고 빠진 네이티브 턴만 이어 붙인다.
          const prior = syncedIndex >= 0
            ? buildPriorContextPreface(priorMessages.slice(syncedIndex + 1), { header: 'Conversation turns handled outside AGY since your last reply:' })
            : buildPriorContextPreface(priorMessages);
          if (prior) turnParts.push(prior);
        }
        const extra = getTurnPreface();
        if (extra) turnParts.push(extra);
        const promptBlocks = toAcpPromptBlocks(messages, { preface: turnParts.join('\n\n') });

        onStatus(agyMainStatusText({ runtimeDir, model: check.modelId, thinkingLevel: check.thinkingLevel, reserveRatio, now: now() }));
        let promptResult;
        for (let blocks = promptBlocks, continuations = 0; ; continuations++) {
          promptResult = await acp.prompt({
            promptBlocks: blocks,
            model: check.modelId,
            thinkingLevel: check.thinkingLevel,
            signal,
          });
          await queue;
          agySessionHasContext = true;
          usage = addAcpUsage(usage, promptResult?.usage);
          if (!unansweredBlocks.length || promptResult?.stopReason !== 'end_turn' || signal.aborted) break;
          if (continuations >= MAX_GUARD_CONTINUATIONS) {
            trace('agy_main.guard_continue_limit', { limit: MAX_GUARD_CONTINUATIONS }, 'warn');
            break;
          }
          const refused = unansweredBlocks.splice(0);
          trace('agy_main.guard_continue', { round: continuations + 1, rules: refused.map(block => block.verdict?.rule) });
          blocks = [{ type: 'text', text: guardContinuationPrompt(refused) }];
        }

        // 끝나지 않은 도구 호출이 남아 있으면 닫는다.
        for (const [toolCallId, tracked] of startedTools.entries()) {
          if (!tracked.ended) {
            tracked.ended = true;
            await agent.processEvents({
              type: 'tool_execution_end',
              toolCallId,
              toolName: tracked.toolName,
              result: { content: [{ type: 'text', text: '' }] },
              isError: false,
              durationMs: Date.now() - tracked.startedAt,
            });
          }
        }

        const effectiveContextTokens = contextTokens || lastKnownContextTokens;
        await endTurn({
          stopReason: promptResult?.stopReason === 'cancelled' || signal.aborted ? 'aborted' : 'stop',
          rawAcpUsage: usage,
          effectiveContextTokens,
          placeholder: [...new Set(unansweredBlocks.map(b => b.verdict?.message).filter(Boolean))].join('\n'),
        });

        try { forgetAgyExhausted(runtimeDir, check.agyId); } catch {}
        trace('agy_main.result', { status: 'ok', model: check.agyId, usage, contextTokens: effectiveContextTokens });
        // 주간 잔여량을 백그라운드로 갱신해 20% 미만이 되면 다음 턴부터 자동으로 기존 연결로 인계한다.
        try {
          Promise.resolve(refreshUsage?.({ exe: check.executable, runtimeDir, reserveRatio })).then(() => {
            const reserve = agyWeeklyReserveBlock(runtimeDir, { now: now(), reserveRatio });
            onStatus(reserve ? agyFallbackLabel(reserve) : agyMainStatusText({ runtimeDir, model: check.modelId, thinkingLevel: check.thinkingLevel, reserveRatio, now: now() }));
          }).catch(() => {});
        } catch {}
      } catch (error) {
        await queue;
        const effectiveContextTokens = contextTokens || lastKnownContextTokens;
        if (signal.aborted || error?.name === 'AbortError') {
          await endTurn({ stopReason: 'aborted', rawAcpUsage: usage, effectiveContextTokens: usage || contextTokens ? effectiveContextTokens : 0 });
          return;
        }
        const status = classifyAcpError(error);
        let recheckAt;
        if (status === 'exhausted') {
          try { recheckAt = rememberAgyExhausted(runtimeDir, check.agyId, { now: now(), message: error.message }); } catch {}
        }
        trace('agy_main.error', { status, message: error.message, emittedAssistantOrTool, recheckAt }, 'warn');
        // 아직 화면에 답이나 도구 호출이 나가지 않았으면 같은 지시를 기존 Pi 런타임(Copilot → Vertex)으로 즉시 인계한다.
        if (!emittedAssistantOrTool) {
          if (!agySessionHasContext && client?.resumed) {
            client?.close();
            client = null;
          }
          fallbackResult = { status, model: check.agyId, message: error.message, ...(recheckAt ? { recheckAt } : {}) };
          await agent.processEvents({ type: 'agent_end', messages: [] });
          return;
        }
        // 이미 일부 출력이 나간 뒤 끊긴 경우에만 오류로 마무리한다.
        await endTurn({ stopReason: 'error', errorMessage: error.message, rawAcpUsage: usage, effectiveContextTokens: usage || contextTokens ? effectiveContextTokens : 0 });
      } finally {
        currentUpdateHandler = null;
        currentGuardBlockHandler = null;
        active = false;
        if (pendingReset) resetSession('deferred');
      }
    });

    if (fallbackResult) {
      onStatus(agyFallbackLabel(fallbackResult));
      // 사용자 메시지는 이미 agent.state.messages에 들어갔으므로 runContinuation으로 바로 기존 Pi 런타임(Copilot → Vertex)을 이어간다.
      agySessionHasContext = false;
      await originalRunContinuation();
    }
  }

  agent.runPromptMessages = async (messages, options = {}) => {
    const check = isEligible();
    if (!check.ok) {
      if (check.result) onStatus(agyFallbackLabel(check.result));
      else if (check.reason === 'missing') onStatus('AGY 실행 파일 없음 · 기존 연결 사용');
      else onStatus(undefined);
      // Pi 네이티브 경로로 실행되면 다음 AGY 재진입 시 문맥을 다시 동기화한다.
      agySessionHasContext = false;
      return originalRunPromptMessages(messages, options);
    }
    return runTurnWithAgy(messages, check);
  };

  agent.runContinuation = async () => {
    const last = agent.state.messages.at(-1);
    const check = isEligible();
    // /triad의 beforeSettle 알림(custom 메시지) 등 AGY 세션에서 이어가야 하는 연속 턴은 같은 AGY ACP 세션으로 보낸다.
    if (!check.ok || !agySessionHasContext || !last || !['user', 'custom'].includes(last.role)) {
      agySessionHasContext = false;
      return originalRunContinuation();
    }
    return runTurnWithAgy([last], check);
  };

  // 시작 시 주간 할당량이 오래됐으면 백그라운드로 한 번 확인해 상태줄과 20% 가드를 최신화한다.
  if (enabled && exe()) {
    try {
      Promise.resolve(refreshUsage?.({ exe: exe(), runtimeDir, reserveRatio })).then(() => {
        if (disposed) return;
        const model = agent.state.model;
        const thinkingLevel = agent.state.thinkingLevel || 'high';
        if (!model || !agyModelId(model.id, thinkingLevel) || !AGY_MAIN_PROVIDERS.includes(model.provider)) return;
        const reserve = agyWeeklyReserveBlock(runtimeDir, { now: now(), reserveRatio });
        onStatus(reserve ? agyFallbackLabel(reserve) : agyMainStatusText({ runtimeDir, model: model.id, thinkingLevel, reserveRatio, now: now() }));
      }).catch(() => {});
    } catch {}
  }

  return {
    get active() { return active; },
    rawUsageOf: message => policy.rawUsageOf(message),
    resetSession,
    async dispose() {
      disposed = true;
      unregisterWrapper();
      policy.release();
      agent.runPromptMessages = originalRunPromptMessages;
      agent.runContinuation = originalRunContinuation;
      client?.close();
      client = null;
      if (bridge) {
        const b = bridge;
        bridge = null;
        await b.close().catch(() => {});
      }
    },
  };
}

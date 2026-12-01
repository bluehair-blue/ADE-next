// 2열 관제 화면이 쓰는 순수 데이터 투영: 스레드 날짜 구획, 시간·대기·재시도 문구, 도구 호출 요약, 안전한 평문 변환.
const activeWorkerStates = new Set(['queued', 'starting', 'running', 'waiting_tool', 'intervening', 'cancelling']);
const terminalWorkerStates = new Set(['completed', 'failed', 'cancelled', 'interrupted']);
const visibleTypes = new Set([
  'user_message', 'run_started', 'tool_start', 'tool_end', 'tool_error',
  'run_finished', 'run_failed', 'cancelled', 'shared_message',
  'message_received', 'message_queued', 'artifact', 'preview', 'editing', 'work_summary',
]);

const time = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;
const stamp = value => typeof value === 'number' && Number.isFinite(value) ? value : time(value) ? Date.parse(value) : 0;
const liveSession = session => session?.status === 'running' || session?.status === 'waiting';

/** HTML·이진 이미지·[object Object]를 내보내지 않는 안전한 평문 변환. */
export function displayText(value) {
  const seen = new WeakSet();
  function read(item) {
    if (item == null) return '';
    if (typeof item === 'string') return item;
    if (typeof item !== 'object') return String(item);
    if (seen.has(item)) return '[circular]';
    seen.add(item);
    if (Array.isArray(item)) return item.map(read).filter(Boolean).join('\n');
    if (['image', 'audio'].includes(item.type)) return item.mimeType ? `[${item.type}: ${item.mimeType}]` : `[${item.type}]`;
    if (item.text != null) return read(item.text);
    if (item.content != null) return read(item.content);
    if (item.result != null) return read(item.result);
    try {
      return JSON.stringify(item, (key, nested) => key === 'data' && typeof nested === 'string' && nested.length > 1000 ? '[binary data]' : typeof nested === 'bigint' ? String(nested) : nested, 2);
    } catch {
      return '[unserializable object]';
    }
  }
  return read(value);
}

export function visibleEvents(run) {
  return (run?.events || []).filter(event => visibleTypes.has(event.type)
    || event.type === 'progress' && ['retry', 'pacing'].includes(event.phase)
    || event.type === 'worker_status' && terminalWorkerStates.has(event.worker?.status)
    || event.type === 'tool_event' && ['tool', 'tool_output', 'work_summary'].includes(event.kind)
    || event.type === 'task_status' && (terminalWorkerStates.has(event.task?.status) || event.task?.status === 'intervening'));
}

export const THREAD_ERAS = [['today', '오늘'], ['yesterday', '어제'], ['week', '최근 7일'], ['older', '이전']];

export function threadEra(at, now = Date.now()) {
  const t = stamp(at);
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const today = start.getTime();
  return t >= today ? 'today' : t >= today - 86400000 ? 'yesterday' : t >= today - 6 * 86400000 ? 'week' : 'older';
}

const shortSpan = seconds => seconds < 60 ? `${seconds}초` : seconds < 3600 ? `${Math.floor(seconds / 60)}분` : `${Math.floor(seconds / 3600)}시간 ${Math.floor(seconds % 3600 / 60)}분`;
export const longSpan = seconds => seconds < 60 ? `${seconds}초` : seconds < 3600 ? `${Math.floor(seconds / 60)}분 ${seconds % 60}초` : `${Math.floor(seconds / 3600)}시간 ${Math.floor(seconds % 3600 / 60)}분`;

export function sessionElapsed(session, now = Date.now()) {
  const start = stamp(session?.startedAt);
  if (!start) return '';
  const end = liveSession(session) ? now : stamp(session?.endedAt) || now;
  return shortSpan(Math.max(0, Math.floor((end - start) / 1000)));
}

export function sessionDurationLong(session, now = Date.now()) {
  const start = stamp(session?.startedAt);
  if (!start) return '';
  const end = liveSession(session) ? now : stamp(session?.endedAt) || now;
  return longSpan(Math.max(0, Math.floor((end - start) / 1000)));
}

export function threadRowTime(thread, now = Date.now()) {
  const isLive = liveSession(thread) || (thread?.children || []).some(liveSession);
  if (isLive) return sessionElapsed(thread, now);
  // 목록의 날짜 구획·정렬 기준과 같게 시작 시각(startedAt)으로 표시해 구획과 시각이 어긋나지 않게 한다.
  const at = stamp(thread?.startedAt || thread?.endedAt);
  if (!at) return '';
  const date = new Date(at);
  if (threadEra(at, now) === 'today') {
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  }
  return `${date.getMonth() + 1}. ${date.getDate()}.`;
}

export function sessionWait(session, worker, now = Date.now()) {
  const operation = [worker?.pacing, worker?.retry].find(item => item?.status === 'waiting' && !item.standalone);
  const until = stamp(session?.waitUntil || operation?.nextAttemptAt);
  if ((session?.status !== 'waiting' && !operation) || !until) return null;
  const total = Number(operation?.delayMs) || 0;
  const left = Math.max(0, until - now);
  return {
    seconds: Math.ceil(left / 1000),
    fraction: total > 0 ? Math.max(0, Math.min(1, left / total)) : 0.5,
    kind: worker?.pacing?.status === 'waiting' ? 'pacing' : 'retry',
  };
}

export function threadSummaryParts(thread, { providerLabel = id => id || '', projectName = '' } = {}) {
  const parts = [];
  if (thread?.kind === 'conversation') {
    parts.push('이전 대화');
  } else {
    const model = providerLabel(thread?.provider) || thread?.model || '';
    if (model) parts.push(model);
  }
  const opinions = Number(thread?.opinions) || 0;
  const tasks = Number(thread?.tasks) || 0;
  const artifacts = Number(thread?.artifacts) || 0;
  if (opinions) parts.push(`의견 ${opinions}`);
  if (tasks) parts.push(`보조 ${tasks}`);
  if (!opinions && !tasks && thread?.kind === 'instruction' && !artifacts) parts.push('단독 실행');
  if (artifacts) parts.push(`결과물 ${artifacts}`);
  if (projectName) parts.push(projectName);
  return parts;
}

/** 응답 탭의 상태 줄: 진행 상태, 토큰 수, 실제로 답한 길(AGY 구독, 또는 넘긴 사유와 넘어간 연결). */
export function responseStatusText(participant, statusName) {
  const running = liveSession(participant);
  return [
    running ? '실시간 응답 스트리밍 중 · 맨 아래 자동 따라감' : statusName || '완료',
    !running && participant?.tokens ? `토큰 ${Number(participant.tokens).toLocaleString('ko-KR')}` : '',
    participant?.route || '',
  ].filter(Boolean).join(' · ');
}

export function retryText(retry, now = Date.now()) {
  if (!retry) return '';
  const count = `${retry.attempt}/${retry.maxAttempts || 3}`;
  if (retry.status === 'waiting') return `자동 재시도 ${count} · ${Math.max(0, Math.ceil((Date.parse(retry.nextAttemptAt) - now) / 1000)) || 0}초 후`;
  if (retry.status === 'requesting') return `재시도 ${count} · 응답 대기`;
  return ({
    exhausted: `자동 재시도 ${count} · 모두 실패`,
    cancelled: `자동 재시도 ${count} · 중단됨`,
    succeeded: `자동 재시도 ${count} · 성공`,
  })[retry.status] || '';
}

export function pacingText(pacing, now = Date.now()) {
  if (!pacing) return '';
  if (pacing.status === 'waiting') return `호출 간격 조절 · ${Math.max(0, Math.ceil((Date.parse(pacing.nextAttemptAt) - now) / 1000)) || 0}초 후`;
  return ({
    requesting: '호출 간격 조절 · 응답 대기',
    cancelled: '호출 간격 조절 · 중단됨',
    finished: '호출 간격 조절 · 완료',
  })[pacing.status] || '';
}

export function monitorOperation(worker) {
  const valid = operation => operation
    && ['waiting', 'requesting'].includes(operation.status)
    && (operation.standalone ? !!operation.operationId : activeWorkerStates.has(worker.status) && (!operation.runId || operation.runId === worker.runId));
  if (worker?.pacing?.status === 'waiting' && valid(worker.pacing)) return { kind: 'pacing', ...worker.pacing };
  if (valid(worker?.retry)) return { kind: 'retry', ...worker.retry };
  return null;
}

export function operationHistory(run) {
  return visibleEvents(run)
    .filter(e => e.type === 'progress' && ['retry', 'pacing'].includes(e.phase) && e[e.phase])
    .map(e => ({
      at: e.at,
      text: e.phase === 'pacing' ? pacingText(e.pacing, Date.parse(e.at)) : retryText(e.retry, Date.parse(e.at)),
      reason: e.phase === 'retry' ? String(e.retry.errorMessage || '').split(/\r?\n/)[0].slice(0, 180) : '',
    }));
}

function oneLine(value) {
  return typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180) : '';
}

export function toolGroups(events = []) {
  const groups = new Map();
  let n = 0;
  for (const e of visibleEvents({ events })) {
    if (!['tool_start', 'tool_end', 'tool_error'].includes(e.type)) continue;
    let key = e.toolCallId || e.callId;
    if (!key) {
      if (e.type === 'tool_start') key = `anonymous-${n++}`;
      else key = [...groups.keys()].reverse().find(k => !groups.get(k).end && groups.get(k).start?.name === e.name) || `anonymous-${n++}`;
    }
    const group = groups.get(key) || {};
    if (e.type === 'tool_start') group.start = e;
    else group.end = e;
    groups.set(key, group);
  }
  return groups;
}

export function toolPreview(group) {
  if (!group) return '';
  const input = group.start?.args ?? group.start?.input;
  if (typeof input === 'string') return oneLine(input);
  if (input && typeof input === 'object') {
    const parts = ['description', 'goal', 'command', 'path', 'file_path', 'filePath', 'pattern', 'query', 'url', 'tool', 'action']
      .map(key => oneLine(input[key]))
      .filter(Boolean);
    if (parts.length) return [...new Set(parts)].slice(0, 3).join(' · ').slice(0, 180);
  }
  return oneLine(group.end?.error) || oneLine(group.end?.output) || oneLine(group.end?.result?.text) || '';
}

export function toolActivityLine(event) {
  if (!event) return '';
  const name = event.name || event.tool || '도구';
  if (event.type === 'tool_start') {
    const detail = toolPreview({ start: event });
    return `↳ ${name} 실행 중${detail ? ' · ' + detail.slice(0, 60) : ''}`;
  }
  if (event.type === 'tool_error' || event.isError || event.error) {
    return `↳ ${name} 오류`;
  }
  if (event.type === 'tool_end') {
    return `↳ 도구 ${name} 완료`;
  }
  return '';
}

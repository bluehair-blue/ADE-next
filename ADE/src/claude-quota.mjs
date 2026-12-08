// Claude Code CLI 구독의 주간 잔여 한도(claude-quota.json)와 20% 미만 자동 인계 판정.
// Claude CLI의 stream-json이 내는 rate_limit_event(unifiedWindows.seven_day)를 읽어 기록한다.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const CLAUDE_RETRY_MS = 300_000;
export const CLAUDE_RECHECK_MS = 3_600_000;
export const DEFAULT_CLAUDE_RESERVE_RATIO = 0.2;

const quotaFile = runtimeDir => path.join(runtimeDir, 'claude-quota.json');

function readQuota(runtimeDir) {
  try {
    const value = JSON.parse(fs.readFileSync(quotaFile(runtimeDir), 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

function writeQuota(runtimeDir, quota) {
  fs.mkdirSync(runtimeDir, { recursive: true });
  const file = quotaFile(runtimeDir);
  const draft = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(draft, JSON.stringify(quota, null, 1));
  try { fs.renameSync(draft, file); } catch (error) { fs.rmSync(draft, { force: true }); throw error; }
}

const clamp01 = n => Math.max(0, Math.min(1, n));
const toMs = sec => (typeof sec === 'number' && Number.isFinite(sec) && sec > 0 ? (sec > 1e12 ? sec : sec * 1000) : null);

function parseWindow(win) {
  if (!win || typeof win !== 'object' || typeof win.utilization !== 'number' || !Number.isFinite(win.utilization)) return null;
  const utilization = Math.max(0, win.utilization);
  return { utilization, remaining: clamp01(1 - utilization), resetAt: toMs(win.resetsAt) };
}

/** Claude CLI rate_limit_event의 rate_limit_info에서 주간(seven_day)·5시간(five_hour) 정보를 꺼낸다. */
export function extractClaudeRateLimit(info) {
  if (!info || typeof info !== 'object') return null;
  const unified = info.unifiedWindows && typeof info.unifiedWindows === 'object' ? info.unifiedWindows : null;
  let weekly = parseWindow(unified?.seven_day);
  let fiveHour = parseWindow(unified?.five_hour);
  if (!weekly && info.rateLimitType === 'seven_day') weekly = parseWindow(info);
  if (!fiveHour && info.rateLimitType === 'five_hour') fiveHour = parseWindow(info);
  const status = typeof info.status === 'string' ? info.status : null;
  const resetsAt = toMs(info.resetsAt);
  if (!weekly && !fiveHour && !status) return null;
  return { status, rejected: status === 'rejected', resetsAt, rateLimitType: info.rateLimitType ?? null, weekly, fiveHour };
}

/** rate_limit_event를 claude-quota.json에 반영한다. 선제 20% 가드는 주간 한도(seven_day)만 본다. */
export function recordClaudeRateLimit(runtimeDir, info, { now = Date.now(), reserveRatio = DEFAULT_CLAUDE_RESERVE_RATIO } = {}) {
  const parsed = extractClaudeRateLimit(info);
  if (!parsed) return null;
  const quota = readQuota(runtimeDir);
  const weekly = parsed.weekly ?? quota.weekly ?? null;
  const fiveHour = parsed.fiveHour ?? quota.fiveHour ?? null;
  const belowReserve = !!(weekly && reserveRatio > 0 && weekly.remaining < reserveRatio);
  const reserveRecheckAt = belowReserve ? (weekly.resetAt && weekly.resetAt > now ? weekly.resetAt : now + CLAUDE_RECHECK_MS) : null;
  let exhaustedUntil = quota.exhaustedUntil > now ? quota.exhaustedUntil : null;
  if (parsed.rejected) {
    const candidate = parsed.resetsAt && parsed.resetsAt > now ? parsed.resetsAt : now + CLAUDE_RETRY_MS;
    exhaustedUntil = Math.max(exhaustedUntil ?? 0, candidate);
  }
  const next = {
    ...quota,
    ...(weekly ? { weekly } : {}),
    ...(fiveHour ? { fiveHour } : {}),
    checkedAt: now,
    reserveRatio,
    belowReserve,
    ...(reserveRecheckAt ? { reserveRecheckAt } : {}),
    ...(exhaustedUntil ? { exhaustedUntil } : {}),
  };
  if (!reserveRecheckAt) delete next.reserveRecheckAt;
  if (!exhaustedUntil) delete next.exhaustedUntil;
  writeQuota(runtimeDir, next);
  return next;
}

export function rememberClaudeExhausted(runtimeDir, { now = Date.now(), resetAt, message } = {}) {
  const quota = readQuota(runtimeDir);
  const strikes = (quota.strikes ?? 0) + 1;
  const fallback = now + (strikes > 1 ? CLAUDE_RECHECK_MS : CLAUDE_RETRY_MS);
  const exhaustedUntil = resetAt && resetAt > now ? resetAt : fallback;
  const next = { ...quota, strikes, exhaustedUntil, exhaustedAt: new Date(now).toISOString(), ...(message ? { exhaustedMessage: String(message).slice(0, 500) } : {}) };
  writeQuota(runtimeDir, next);
  return exhaustedUntil;
}

export function forgetClaudeExhausted(runtimeDir) {
  const quota = readQuota(runtimeDir);
  if (!('strikes' in quota) && !('exhaustedUntil' in quota)) return;
  delete quota.strikes;
  delete quota.exhaustedUntil;
  delete quota.exhaustedAt;
  delete quota.exhaustedMessage;
  writeQuota(runtimeDir, quota);
}

/** 현재 Claude Code CLI를 건너뛰어야 하는지 판정한다. 주간 잔여 < reserveRatio면 reserve_low, 실제 소진이면 exhausted. */
export function claudeQuotaBlock(runtimeDir, { now = Date.now(), reserveRatio = DEFAULT_CLAUDE_RESERVE_RATIO } = {}) {
  const quota = readQuota(runtimeDir);
  const weekly = quota.weekly;
  if (weekly && typeof weekly.remaining === 'number' && reserveRatio > 0 && weekly.remaining < reserveRatio) {
    const recheckAt = quota.reserveRecheckAt || (weekly.resetAt && weekly.resetAt > now ? weekly.resetAt : (quota.checkedAt || now) + CLAUDE_RECHECK_MS);
    if (recheckAt > now) return { status: 'reserve_low', remaining: weekly.remaining, fiveHourRemaining: quota.fiveHour?.remaining ?? null, recheckAt };
  }
  if (quota.exhaustedUntil > now) {
    return { status: 'exhausted', remaining: weekly?.remaining ?? null, recheckAt: quota.exhaustedUntil };
  }
  return null;
}

export function readClaudeQuotaSummary(runtimeDir, { now = Date.now(), reserveRatio = DEFAULT_CLAUDE_RESERVE_RATIO } = {}) {
  const quota = readQuota(runtimeDir);
  const block = claudeQuotaBlock(runtimeDir, { now, reserveRatio });
  return {
    known: typeof quota.weekly?.remaining === 'number',
    weeklyRemaining: quota.weekly?.remaining ?? null,
    fiveHourRemaining: quota.fiveHour?.remaining ?? null,
    checkedAt: quota.checkedAt ?? 0,
    blocked: !!block,
    block,
  };
}

const RATE_LIMIT_ERROR = /rate.?limit|hit your limit|usage limit|quota|overloaded|429|529|credit balance|out of credits/i;
// 만료된 로그인은 "Failed to authenticate: this login reached its time limit ... Run `claude auth login`" 꼴이다(2026-12-07 위임 워커 로그).
const AUTH_ERROR = /not logged in|login required|authentication|failed to authenticate|invalid api key|unauthorized|claude auth login|please run.*login/i;

export function classifyClaudeError(error) {
  const message = String(error?.message || error || '');
  if (error?.code === 'ENOENT' || /ENOENT/i.test(message)) return 'missing';
  if (AUTH_ERROR.test(message)) return 'logged_out';
  if (RATE_LIMIT_ERROR.test(message)) return 'exhausted';
  return 'failed';
}

const recheckText = recheckAt => {
  const d = new Date(recheckAt);
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay ? d.toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' }) : d.toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
};

const REASON = {
  reserve_low: 'Claude CLI 주간 잔여 20% 미만',
  exhausted: 'Claude CLI 한도 소진',
  logged_out: 'Claude CLI 로그인 없음',
  missing: 'Claude CLI 실행 파일 없음',
  timeout: 'Claude CLI 응답 지연',
  empty: 'Claude CLI 빈 응답',
  failed: 'Claude CLI 오류',
};

export function claudeFallbackLabel(result) {
  const head = result.status === 'reserve_low' && typeof result.remaining === 'number'
    ? `Claude CLI 주간 잔여 ${Math.round(result.remaining * 100)}%`
    : (REASON[result.status] ?? 'Claude CLI 오류');
  return `${head} · 기존 연결 사용${result.recheckAt ? ` · ${recheckText(result.recheckAt)}에 다시 확인` : ''}`;
}

// 브라우저 예외 기록과 요청 상관 헤더 부여만 맡는다. 전역 fetch를 덮어쓰거나 화면 조작·가시성 변화를 전송하지 않는다.
const installed = new WeakMap();
const secretKey = /authorization|cookie|password|passwd|secret|token|api.?key|credential|localstorage|sessionstorage|headers/i;

function makeUuid(target = globalThis) {
  return target.crypto?.randomUUID?.()
    || globalThis.crypto?.randomUUID?.()
    || 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
      const r = Math.random() * 16 | 0;
      return (c === 'x' ? r : (r & 3 | 8)).toString(16);
    });
}

function cleanText(value) {
  return String(value)
    .replace(/Bearer\s+[^\s]+|(?:sk-|AIza)[A-Za-z0-9_-]+/gi, '[redacted]')
    .replace(/\b(password|passwd|secret|token|api[_-]?key)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]')
    .replace(/https?:\/\/[^\s"'<>]+/g, url => {
      try { const u = new URL(url); return u.origin + u.pathname; } catch { return '[url]'; }
    })
    .slice(0, 8000);
}

export function sanitizeClientData(value, depth = 0, seen = new WeakSet()) {
  if (value == null || typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') return cleanText(value);
  if (typeof value !== 'object') return String(value);
  if (depth > 4) return '[depth limit]';
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  if (value instanceof Error) return { name: cleanText(value.name), message: cleanText(value.message), stack: cleanText(value.stack || '') };
  if (Array.isArray(value)) return value.slice(0, 30).map(item => sanitizeClientData(item, depth + 1, seen));
  return Object.fromEntries(Object.entries(value).slice(0, 40).map(([key, item]) => [key, secretKey.test(key) ? '[redacted]' : sanitizeClientData(item, depth + 1, seen)]));
}

function parseRoute(value, baseHref = 'http://127.0.0.1/') {
  try {
    const u = new URL(typeof value === 'string' ? value : value?.url || String(value), baseHref);
    return { path: u.pathname, origin: u.origin };
  } catch {
    return { path: '[invalid URL]', origin: '' };
  }
}

export function api(input, init, target = globalThis) {
  const fetchFn = target.fetch?.bind(target);
  if (!fetchFn) throw new Error('fetch unavailable');
  const baseHref = target.location?.href || 'http://127.0.0.1/';
  const baseOrigin = new URL(baseHref).origin;
  const address = parseRoute(input, baseHref);
  const excluded = address.path.startsWith('/api/debug/');
  let request = input, options = init;
  if (!excluded && address.path.startsWith('/api/') && address.origin === baseOrigin) {
    try {
      const HeadersType = target.Headers || globalThis.Headers;
      const RequestType = target.Request || globalThis.Request;
      if (RequestType && input instanceof RequestType) {
        if (!input.bodyUsed && !input.body?.locked) {
          const headers = new HeadersType(init?.headers || input.headers);
          if (!headers.get('x-ade-client-request-id')) headers.set('x-ade-client-request-id', makeUuid(target));
          request = new RequestType(input, { ...init, headers });
          options = undefined;
        }
      } else {
        const headers = new HeadersType(init?.headers);
        if (!headers.get('x-ade-client-request-id')) headers.set('x-ade-client-request-id', makeUuid(target));
        options = { ...init, headers };
      }
    } catch {
      request = input;
      options = init;
    }
  }
  return fetchFn(request, options);
}

export function installClientDebug(target = globalThis) {
  if (installed.has(target)) return installed.get(target);
  const fetchFn = target.fetch?.bind(target);
  if (!fetchFn || !target.addEventListener) {
    return { record() {}, context() {}, flushRateLimit() {}, api: (input, init) => api(input, init, target) };
  }
  const uuid = () => makeUuid(target);
  const clientSessionId = uuid();
  let context = () => ({}), blockedUntil = 0, count = 0, windowAt = Date.now(), dropped = 0, rateTimer;
  const recent = new Map();

  function transmit(event, data, level) {
    if (Date.now() < blockedUntil) return;
    let selected = {};
    try { selected = context() || {}; } catch {}
    const payload = {
      event,
      level: ['debug', 'info', 'warn', 'error'].includes(level) ? level : 'error',
      data: sanitizeClientData(data),
      context: sanitizeClientData({ page: target.location?.pathname || '', clientSessionId, ...selected }),
    };
    if (JSON.stringify(payload).length > 32000) payload.data = { truncated: true, description: 'Browser diagnostic exceeded 32 KB' };
    try {
      Promise.resolve(fetchFn('/api/debug/client', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        keepalive: true,
      })).then(response => {
        if (!response?.ok) blockedUntil = Date.now() + 30000;
      }).catch(() => {
        blockedUntil = Date.now() + 30000;
      });
    } catch {
      blockedUntil = Date.now() + 30000;
    }
  }

  function flushRateLimit() {
    if (rateTimer) { clearTimeout(rateTimer); rateTimer = null; }
    if (dropped) {
      transmit('rate_limited', { droppedCount: dropped, submittedCount: count, windowStartedAt: new Date(windowAt).toISOString(), windowMs: 60000 }, 'warn');
      dropped = 0;
    }
  }

  function record(event, data = {}, level = 'error') {
    const now = Date.now();
    if (now < blockedUntil) return;
    if (now - windowAt >= 60000) { flushRateLimit(); windowAt = now; count = 0; }
    if (count >= 60) {
      dropped++;
      if (!rateTimer) { rateTimer = setTimeout(flushRateLimit, Math.max(1, windowAt + 60000 - now)); rateTimer.unref?.(); }
      return;
    }
    const key = event + ':' + String(data.message || data.source || data.reason?.message || data.reason || '');
    if (now - (recent.get(key) || 0) < 1500) return;
    recent.set(key, now);
    if (recent.size > 100) recent.delete(recent.keys().next().value);
    count++;
    transmit(event, data, level);
  }

  target.addEventListener('error', event => {
    const baseHref = target.location?.href || 'http://127.0.0.1/';
    if (event.error || event.message) {
      record('javascript_error', { error: event.error, message: event.message, source: parseRoute(event.filename || '', baseHref).path, line: event.lineno, column: event.colno }, 'error');
    } else {
      const element = event.target;
      if (element && element !== target) {
        record('resource_error', { tag: element.tagName, source: parseRoute(element.src || element.href || '', baseHref).path }, 'warn');
      }
    }
  }, true);

  target.addEventListener('unhandledrejection', event => {
    record('unhandled_rejection', { reason: event.reason }, 'error');
  });

  const handle = {
    record,
    clientSessionId,
    requestId: uuid,
    flushRateLimit,
    context: fn => { context = fn; },
    api: (input, init) => api(input, init, target),
  };
  installed.set(target, handle);
  return handle;
}

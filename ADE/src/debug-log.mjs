import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';

const contexts = new AsyncLocalStorage();
const normalized = key => String(key).replace(/[^a-z0-9]/gi, '').toLowerCase();
function secretKey(key, value) {
  const name = normalized(key);
  if (/^(?:input|output|total|prompt|completion|cached|cacheread|cachewrite|reasoning)(?:input|output)?tokens?$/.test(name) && typeof value === 'number') return false;
  return /^(?:authorization|proxyauthorization|cookie|setcookie|password|passwd|pwd|secret|secrets|credentials|credential|token|accessToken|refreshToken|idToken|apiKey|clientSecret|privateKey|leaseId|connectionId|sessionToken|authToken|bearerToken)$/i.test(name)
    || /(?:apikey|accesstoken|refreshtoken|idtoken|clientsecret|privatekey|password|passwd|credentials?|brokertoken|authtoken|secretkey)$/.test(name)
    || /(?:token|secret)$/.test(name) || /secret.*key$/.test(name)
    || /^(?:openai|anthropic|google|gemini|aws|azure|github|gitlab|ade).*(?:token|secret|key)$/.test(name);
}
const credentialQuery = key => secretKey(key, '') || /^(?:key|code|auth|session|sessionid|sig|signature|xamzsignature|xamzcredential|xgoogsignature|xgoogcredential)$/i.test(normalized(key));
function cleanText(value) {
  if (/^\s*[\[{]/.test(value)) { try { return JSON.stringify(sanitizeDebug(JSON.parse(value))); } catch { /* Malformed request bodies use conservative key redaction below. */ } }
  return value
    .replace(/\b[a-z][a-z0-9+.-]{0,31}:\/\/[^\s<>"']+/gi, candidate => {
      try {
        const url = new URL(candidate);
        let changed = false;
        if (url.username) { url.username = '[redacted]'; changed = true; }
        if (url.password) { url.password = '[redacted]'; changed = true; }
        for (const key of [...url.searchParams.keys()]) if (credentialQuery(key)) { url.searchParams.set(key, '[redacted]'); changed = true; }
        return changed ? url.href : candidate;
      } catch { return candidate; }
    })
    .replace(/(\/api\/external\/)[a-f0-9]{48}(?=[/?#\s"']|$)/gi, '$1[redacted]')
    .replace(/(\/p\/)[a-f0-9]{48}(?=[/?#\s"']|$)/gi, '$1[redacted]')
    .replace(/(external-bridge[\\/])[a-f0-9]{48}(?=[\\/\s"']|$)/gi, '$1[redacted]')
    .replace(/(\btelemetry-)[a-f0-9]{48}(?=\.json\b)/gi, '$1[redacted]')
    .replace(/([?&#])([^=&\s]+)=([^&#\s"']*)/g, (match, separator, key) => { try { return credentialQuery(decodeURIComponent(key)) ? `${separator}${key}=[redacted]` : match; } catch { return match; } })
    .replace(/((["'])([^"'\\\r\n]+)\2\s*:\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^,}\]\r\n]+)/g, (match, prefix, _quote, key) => { const raw = match.slice(prefix.length).trim(), value = /^-?\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : ''; return secretKey(key, value) ? prefix + '"[redacted]"' : match; })
    .replace(/\b(Bearer|Basic)\s+([A-Za-z0-9._~+/=-]+)/gi, (match, scheme, credential) => scheme.toLowerCase() === 'bearer' || Buffer.from(credential, 'base64').includes(58) ? `${scheme} [redacted]` : match)
    .replace(/\b(?:sk-(?:ant-)?[A-Za-z0-9_-]{12,}|AIza[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[redacted]')
    .replace(/-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z ]+ )?PRIVATE KEY-----/g, '[redacted private key]')
    .replace(/(^|\n)(\s*(?:authorization|proxy-authorization|cookie|set-cookie)\s*:\s*)[^\r\n]*/gi, '$1$2[redacted]')
    .replace(/(["']?\b(?:[A-Z][A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS)|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|private[_-]?key)["']?\s*[:=]\s*)("[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}&\#]+)/gi, '$1[redacted]')
    .replace(/data:([^;,\s]+)?;base64,([A-Za-z0-9+/=]+)/gi, (_all, mime, encoded) => JSON.stringify(binaryMetadata(Buffer.from(encoded, 'base64'), mime || 'application/octet-stream')));
}
function binaryMetadata(bytes, mimeType) {
  return { type: 'binary', bytes: bytes.byteLength, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), ...(mimeType ? { mimeType } : {}) };
}

/** Serialize diagnostic values without credentials, binary bodies or lost Error causes. */
export function sanitizeDebug(value) {
  const ancestors = new WeakSet();
  function visit(item, key = '', parent) {
    if (secretKey(key, item)) return '[redacted]';
    if (parent?.type === 'oauth' && ['access','refresh'].includes(normalized(key))) return '[redacted]';
    if (item == null || typeof item === 'boolean' || typeof item === 'number') return item;
    if (typeof item === 'bigint') return item.toString();
    if (typeof item === 'string') {
      if (/^(?:base64|imagebase64|audiobase64)$/i.test(normalized(key)) || key === 'data' && (['image','audio'].includes(parent?.type) || parent?.encoding === 'base64')) return binaryMetadata(Buffer.from(item, 'base64'), parent?.mimeType);
      return cleanText(item);
    }
    if (typeof item === 'undefined') return null;
    if (typeof item !== 'object') return `[${typeof item}]`;
    if (Buffer.isBuffer(item)) return binaryMetadata(item);
    if (ArrayBuffer.isView(item)) return binaryMetadata(Buffer.from(item.buffer, item.byteOffset, item.byteLength));
    if (item instanceof ArrayBuffer) return binaryMetadata(Buffer.from(item));
    if (item instanceof Date) return Number.isFinite(item.getTime()) ? item.toISOString() : 'Invalid Date';
    if (ancestors.has(item)) return '[circular]';
    ancestors.add(item);
    try {
      if (typeof Headers !== 'undefined' && item instanceof Headers) return visit(Object.fromEntries(item.entries()));
      if (item instanceof Map) return [...item].map(([k, v]) => [visit(k), visit(v, String(k), item)]);
      if (item instanceof Set) return [...item].map(v => visit(v));
      if (Array.isArray(item)) return item.map(v => visit(v));
      const output = Object.create(null);
      const keys = item instanceof Error ? [...new Set(['name','message','stack','cause',...Object.getOwnPropertyNames(item)])] : Object.keys(item);
      for (const name of keys) {
        try { if (item[name] !== undefined) output[cleanText(name)] = visit(item[name], name, item); }
        catch { output[cleanText(name)] = '[unreadable]'; }
      }
      return output;
    } catch { return '[unserializable object]'; }
    finally { ancestors.delete(item); }
  }
  try { return visit(value); } catch { return '[serialization failed]'; }
}

export function withDebugContext(context, callback) { return contexts.run({ ...(contexts.getStore() || {}), ...context }, callback); }
const inside = (root, file) => { const relative = path.relative(root, file); return relative === '' || relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative); };
const sizeOption = (value, fallback) => Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : fallback;

export function createDebugLogger({ runtimeDir, component = 'app', context = {}, maxFileBytes = process.env.ADE_DEBUG_MAX_FILE_BYTES, sidecarBytes = process.env.ADE_DEBUG_SIDECAR_BYTES, maxPendingBytes = process.env.ADE_DEBUG_MAX_PENDING_BYTES, maxPendingRecords = process.env.ADE_DEBUG_MAX_PENDING_RECORDS, recentFileLimit = 64, batchBytes = 64 * 1024, warnOnError = true, streamFactory = fs.createWriteStream } = {}) {
  const start = performance.now(), instance = crypto.randomUUID(), safeComponent = String(component).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 100) || 'app';
  const maximum = sizeOption(maxFileBytes, 16 * 1024 * 1024), threshold = sizeOption(sidecarBytes, 256 * 1024);
  const byteLimit = sizeOption(maxPendingBytes, 2 * 1024 * 1024), recordLimit = sizeOption(maxPendingRecords, 1024), metadataLimit = sizeOption(recentFileLimit, 64), batchLimit = sizeOption(batchBytes, 64 * 1024);
  let directory = '', current, overflow, rootReady = false, closed = false, sequence = 0, pending = 0, pendingBytes = 0, highWaterBytes = 0, highWaterRecords = 0, overflowWrites = 0, overflowBytes = 0, overflowEpisodes = 0, rejectedWrites = 0, overflowMode = false, written = 0, bytes = 0, totalFiles = 0, writeCalls = 0, healthy = true, lastError = null, errorCount = 0, drainPromise, scheduled = false;
  const queue = [];
  const files = [], reported = new WeakSet(), warned = new Set(), ownedDirectories = new Set();
  function report(error) {
    healthy = false;
    if (error && typeof error === 'object') { if (reported.has(error)) return; reported.add(error); }
    errorCount++; lastError = { at: new Date().toISOString(), error: sanitizeDebug(error) };
    const key = error?.code || error?.name || 'Error';
    if (warnOnError && !warned.has(key)) { warned.add(key); try { fs.writeSync(2, JSON.stringify({ component: safeComponent, event: 'debug_log_error', error: sanitizeDebug({ code: error?.code, message: error?.message || String(error) }) }) + '\n'); } catch { /* Diagnostic failures must never affect the application. */ } }
  }
  try { if (typeof runtimeDir !== 'string' || !runtimeDir) throw Error('Debug logger requires runtimeDir'); directory = path.join(path.resolve(runtimeDir), 'debug'); } catch (error) { report(error); }
  const status = () => ({ healthy, closed, pending, pendingBytes, highWaterBytes, highWaterRecords, maxPendingBytes: byteLimit, maxPendingRecords: recordLimit, overflowWrites, overflowBytes, overflowEpisodes, rejectedWrites, writeCalls, written, bytes, directory, files: files.map(file => ({ ...file })), totalFiles, filesTruncated: totalFiles > files.length, cachedDirectories: ownedDirectories.size, lastError, errorCount });
  function rememberFile(info) { totalFiles++; files.push(info); if (files.length > metadataLimit) files.shift(); return info; }
  function rememberDirectory(target) { ownedDirectories.add(target); if (ownedDirectories.size > 8) ownedDirectories.delete(ownedDirectories.values().next().value); }
  async function ensureOwnedDirectory(target) {
    if (!directory) throw Error('Debug directory is unavailable');
    if (!rootReady) {
      await fsp.mkdir(path.dirname(directory), { recursive: true });
      const runtime = await fsp.realpath(path.dirname(directory));
      await fsp.mkdir(directory, { recursive: true });
      if ((await fsp.lstat(directory)).isSymbolicLink()) throw Error('Debug directory is a symbolic link');
      const real = await fsp.realpath(directory);
      if (!inside(runtime, real)) throw Error('Debug directory resolves outside the runtime');
      directory = real; rootReady = true;
    }
    if (ownedDirectories.has(target)) return;
    await fsp.mkdir(target, { recursive: true });
    if ((await fsp.lstat(target)).isSymbolicLink()) throw Error('Debug destination is a symbolic link');
    if (!inside(directory, await fsp.realpath(target))) throw Error('Debug destination resolves outside its directory');
    rememberDirectory(target);
  }
  async function endCurrent() {
    if (!current) return;
    const stream = current.stream; current = null;
    if (stream.destroyed) return;
    await new Promise((resolve, reject) => { stream.once('error', reject); stream.end(() => { stream.off('error', reject); resolve(); }); });
  }
  function ensureSync(day) {
    if (!directory) throw Error('Debug directory is unavailable');
    if (!rootReady) {
      fs.mkdirSync(path.dirname(directory), { recursive: true }); const runtime = fs.realpathSync(path.dirname(directory));
      fs.mkdirSync(directory, { recursive: true });
      if (fs.lstatSync(directory).isSymbolicLink() || !inside(runtime, fs.realpathSync(directory))) throw Error('Debug directory is not owned by runtime');
      directory = fs.realpathSync(directory); rootReady = true;
    }
    const target = path.join(directory, day);
    let checked = directory;
    for (const part of day.split(/[\\/]/)) { checked = path.join(checked, part); if (!ownedDirectories.has(checked)) { fs.mkdirSync(checked, { recursive: true }); if (fs.lstatSync(checked).isSymbolicLink() || !inside(directory, fs.realpathSync(checked))) throw Error('Debug destination is outside its directory'); rememberDirectory(checked); } }
    return target;
  }
  function prepare(record) {
    let serialized = JSON.stringify(record); const day = record.at.slice(0, 10);
    if (Buffer.byteLength(serialized) > threshold) {
      const folder = ensureSync(path.join(day, 'payloads')), file = path.join(folder, `${safeComponent}-${process.pid}-${instance}-${record.seq}.payload.json`), content = Buffer.from(serialized);
      fs.writeFileSync(file, content, { flag: 'wx' }); bytes += content.length;
      const payload = { path: path.relative(directory, file).replaceAll('\\', '/'), bytes: content.length, sha256: crypto.createHash('sha256').update(content).digest('hex'), format: 'json', scope: 'record' };
      rememberFile({ path: payload.path, bytes: payload.bytes, kind: 'payload' });
      const correlations = Object.fromEntries(Object.entries(record).filter(([key, value]) => !['data','payload'].includes(key) && (typeof value === 'string' && value.length <= 1024 || typeof value === 'number' || typeof value === 'boolean')));
      serialized = JSON.stringify({ ...correlations, payload });
    }
    const line = serialized + '\n'; return { day, seq: record.seq, line, length: Buffer.byteLength(line) };
  }
  function closeOverflow() { if (overflow) { const old = overflow; overflow = null; fs.closeSync(old.fd); } }
  function spill(entry) {
    ensureSync(entry.day);
    if (overflow && (overflow.day !== entry.day || overflow.bytes > 0 && overflow.bytes + entry.length > maximum)) closeOverflow();
    if (!overflow) {
      const file = path.join(directory, entry.day, `${safeComponent}-${process.pid}-${instance}-overflow-${entry.seq}.jsonl`);
      overflow = { fd: fs.openSync(file, 'wx'), day: entry.day, bytes: 0, info: rememberFile({ path: path.relative(directory, file).replaceAll('\\', '/'), bytes: 0, kind: 'overflow' }) };
    }
    const content = Buffer.from(entry.line); let offset = 0;
    while (offset < content.length) { const count = fs.writeSync(overflow.fd, content, offset, content.length - offset); if (!count) throw Error('Debug overflow write made no progress'); offset += count; }
    overflow.bytes += entry.length; overflow.info.bytes = overflow.bytes; bytes += entry.length; written++; overflowWrites++; overflowBytes += entry.length; writeCalls++; healthy = true;
  }
  async function persistBatch(batch) {
    const day = batch[0].day, length = batch.reduce((sum, entry) => sum + entry.length, 0);
    await ensureOwnedDirectory(path.join(directory, day));
    if (current && (current.day !== day || current.bytes > 0 && current.bytes + length > maximum)) await endCurrent();
    if (!current) {
      const name = `${safeComponent}-${process.pid}-${instance}-${batch[0].seq}.jsonl`, file = path.join(directory, day, name);
      const stream = streamFactory(file, { flags: 'wx' }); stream.on('error', report);
      const info = rememberFile({ path: path.relative(directory, file).replaceAll('\\', '/'), bytes: 0, kind: 'events' });
      current = { stream, day, bytes: 0, info };
    }
    const target = current;
    const line = batch.map(entry => entry.line).join('');
    await new Promise((resolve, reject) => target.stream.write(line, error => error ? reject(error) : resolve()));
    target.bytes += length; target.info.bytes = target.bytes; written += batch.length; bytes += length; writeCalls++; healthy = true;
  }
  function drain() {
    if (drainPromise) return drainPromise;
    drainPromise = (async () => {
      while (queue.length) {
        const batch = [queue.shift()]; let length = batch[0].length;
        while (queue.length && batch.length < 256 && queue[0].day === batch[0].day && length + queue[0].length <= Math.min(batchLimit, maximum)) { const entry = queue.shift(); batch.push(entry); length += entry.length; }
        try { await persistBatch(batch); pending -= batch.length; pendingBytes -= length; }
        catch (error) { report(error); current?.stream.destroy(); current = null; queue.unshift(...batch); break; }
      }
      if (!queue.length) { overflowMode = false; try { closeOverflow(); } catch (error) { report(error); } }
    })().finally(() => { drainPromise = null; });
    return drainPromise;
  }
  function schedule() { if (!scheduled && !drainPromise) { scheduled = true; setImmediate(() => { scheduled = false; if (!closed) void drain(); }); } }
  const makeRecord = (event, data, options) => ({ ...sanitizeDebug({ ...context, ...(contexts.getStore() || {}), ...(options.context || {}) }), at: new Date().toISOString(), elapsedMs: performance.now() - start, pid: process.pid, component: safeComponent, loggerId: instance, event: cleanText(String(event)), level: cleanText(String(options.level || 'info')), seq: ++sequence, data: sanitizeDebug(data) });
  function write(event, data = {}, options = {}) {
    if (closed) return false;
    try {
      const entry = prepare(makeRecord(event, data, options));
      if (overflowMode || pending >= recordLimit || pendingBytes + entry.length > byteLimit) {
        if (!overflowMode) { overflowMode = true; overflowEpisodes++; }
        spill(entry); schedule(); return true;
      }
      queue.push(entry); pending++; pendingBytes += entry.length;
      highWaterBytes = Math.max(highWaterBytes, pendingBytes); highWaterRecords = Math.max(highWaterRecords, pending); schedule();
      return true;
    } catch (error) { rejectedWrites++; report(error); return false; }
  }
  async function flush() { await drain(); return status(); }
  async function close() { closed = true; await drain(); try { await endCurrent(); closeOverflow(); } catch (error) { report(error); } return status(); }
  // Fatal-exception observers cannot await streams. This never changes exit semantics.
  function emergency(event, data = {}, options = {}) {
    try {
      if (!directory) throw Error('Debug directory is unavailable');
      fs.mkdirSync(path.dirname(directory), { recursive: true });
      const runtime = fs.realpathSync(path.dirname(directory));
      fs.mkdirSync(directory, { recursive: true });
      if (fs.lstatSync(directory).isSymbolicLink() || !inside(runtime, fs.realpathSync(directory))) throw Error('Debug directory is not owned by runtime');
      directory = fs.realpathSync(directory);
      const record = makeRecord(event, data, { level: 'fatal', ...options }), day = path.join(directory, record.at.slice(0, 10));
      fs.mkdirSync(day, { recursive: true });
      if (fs.lstatSync(day).isSymbolicLink() || !inside(directory, fs.realpathSync(day))) throw Error('Crash directory is outside debug root');
      let serialized = JSON.stringify(record);
      if (Buffer.byteLength(serialized) > threshold) {
        const folder = path.join(day, 'payloads'); fs.mkdirSync(folder, { recursive: true });
        if (fs.lstatSync(folder).isSymbolicLink() || !inside(directory, fs.realpathSync(folder))) throw Error('Crash payload directory is outside debug root');
        const file = path.join(folder, `${safeComponent}-${process.pid}-${instance}-crash-${record.seq}.payload.json`), content = Buffer.from(serialized);
        fs.writeFileSync(file, content, { flag: 'wx' }); bytes += content.length;
        const payload = { path: path.relative(directory, file).replaceAll('\\', '/'), bytes: content.length, sha256: crypto.createHash('sha256').update(content).digest('hex'), format: 'json', scope: 'record' };
        rememberFile({ path: payload.path, bytes: payload.bytes, kind: 'payload' });
        const correlations = Object.fromEntries(Object.entries(record).filter(([key, value]) => !['data','payload'].includes(key) && (typeof value === 'string' && value.length <= 1024 || typeof value === 'number' || typeof value === 'boolean')));
        serialized = JSON.stringify({ ...correlations, payload });
      }
      const file = path.join(day, `${safeComponent}-${process.pid}-${instance}-crash-${record.seq}.jsonl`), line = serialized + '\n';
      fs.writeFileSync(file, line, { flag: 'wx' }); const length = Buffer.byteLength(line);
      rememberFile({ path: path.relative(directory, file).replaceAll('\\', '/'), bytes: length, kind: 'crash' }); written++; bytes += length; healthy = true; return true;
    } catch (error) { report(error); return false; }
  }
  return { write, flush, close, status, emergency };
}

/** Streaming owned-file enumeration. No per-directory filename array or retained global inventory. */
export async function* iterateDebugFiles({ runtimeDir, eventsOnly = false, component } = {}) {
  const directory = path.join(path.resolve(runtimeDir), 'debug');
  let real;
  try {
    const runtime = await fsp.realpath(path.dirname(directory)), stat = await fsp.lstat(directory);
    if (stat.isSymbolicLink()) throw Error('Debug root is a symbolic link');
    real = await fsp.realpath(directory); if (!inside(runtime, real)) throw Error('Debug directory is outside runtime');
  } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  async function* visit(folder) {
    const handle = await fsp.opendir(folder);
    for await (const entry of handle) {
      if (entry.isSymbolicLink()) continue;
      const file = path.join(folder, entry.name);
      if (entry.isDirectory()) {
        if (eventsOnly && entry.name === 'payloads') continue;
        if ((await fsp.lstat(file)).isSymbolicLink() || !inside(real, await fsp.realpath(file))) continue;
        yield* visit(file); continue;
      }
      if (!entry.isFile() || !(eventsOnly ? /\.jsonl$/ : /\.(?:jsonl|payload\.json)$/).test(entry.name) || component && !entry.name.startsWith(component + '-')) continue;
      const stat = await fsp.lstat(file); if (!stat.isFile()) continue;
      yield { path: path.relative(real, file).replaceAll('\\', '/'), bytes: stat.size, modifiedAt: stat.mtime.toISOString() };
    }
  }
  yield* visit(real);
}

export async function listDebugFiles({ runtimeDir, limit = 200, eventsOnly = false, component } = {}) {
  let directory = '', totalFiles = 0; const files = [], maximum = limit === Infinity ? Infinity : sizeOption(limit, 200);
  try {
    directory = path.join(path.resolve(runtimeDir), 'debug');
    for await (const file of iterateDebugFiles({ runtimeDir, eventsOnly, component })) {
      totalFiles++;
      let low = 0, high = files.length;
      while (low < high) { const middle = (low + high) >>> 1; if (files[middle].modifiedAt > file.modifiedAt || files[middle].modifiedAt === file.modifiedAt && files[middle].path < file.path) low = middle + 1; else high = middle; }
      if (low < maximum) { files.splice(low, 0, file); if (files.length > maximum) files.pop(); }
    }
    return { directory, files, totalFiles, filesTruncated: totalFiles > files.length, error: null };
  } catch (error) { return { directory, files, totalFiles, filesTruncated: totalFiles > files.length, error: error.code === 'ENOENT' ? null : sanitizeDebug(error) }; }
}

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createDebugLogger, sanitizeDebug, withDebugContext, listDebugFiles } from '../src/debug-log.mjs';

function temp(t) { const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ade-debug-')); t.after(() => fs.rmSync(root, { recursive: true, force: true })); return root; }
const plain = value => JSON.parse(JSON.stringify(value));
async function records(runtimeDir) {
  const listing = await listDebugFiles({ runtimeDir });
  assert.equal(listing.error, null);
  return listing.files.filter(file => file.path.endsWith('.jsonl')).flatMap(file => fs.readFileSync(path.join(listing.directory, file.path), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))).sort((a, b) => a.seq - b.seq);
}

test('sanitization removes credentials, lease paths and binary bodies while preserving usage and ordinary user text', () => {
  const lease = 'abcdef012345'.repeat(4), api = 'sk-' + 'a'.repeat(30), ordinary = '토큰 42개를 사용해 http://example.com 문서를 요약하세요. Password manager design is useful.';
  const input = {
    headers: { Authorization: 'Bearer HEADER_SECRET', 'Set-Cookie': 'session=COOKIE_SECRET', 'X-API-Key': 'HEADER_KEY_SECRET' },
    env: { OPENAI_API_KEY: api, CUSTOM_TOKEN: 'ENV_TOKEN_SECRET', AWS_SECRET_ACCESS_KEY: 'AWS_VALUE_PRIVATE', GOOGLE_APPLICATION_CREDENTIALS: 'C:/private/account.json', PATH: 'C:/node' },
    user: ordinary,
    usage: { inputTokens: 42, outputTokens: 8, total_tokens: 50, reasoning_tokens: 2, cacheReadInputTokens: 10 },
    url: `https://USER_SECRET:PASS_SECRET@example.com/mcp?api_key=QUERY_SECRET&mode=read`,
    route: `/api/external/${lease}/events`, connectionId: lease,
    nestedText: `Authorization: Basic BASIC_SECRET\nOPENAI_API_KEY="INLINE_SECRET"\nurl=https://example.com/?access_token=URL_SECRET`,
    image: { type: 'image', mimeType: 'image/png', data: Buffer.from('binary secret payload').toString('base64') },
  };
  const result = plain(sanitizeDebug(input)), serialized = JSON.stringify(result);
  for (const secret of ['HEADER_SECRET','COOKIE_SECRET','HEADER_KEY_SECRET',api,'ENV_TOKEN_SECRET','AWS_VALUE_PRIVATE','C:/private/account.json','USER_SECRET','PASS_SECRET','QUERY_SECRET',lease,'BASIC_SECRET','INLINE_SECRET','URL_SECRET',input.image.data]) assert.ok(!serialized.includes(secret), secret);
  assert.equal(result.user, ordinary); assert.deepEqual(result.usage, input.usage); assert.equal(result.env.PATH, 'C:/node');
  assert.equal(result.image.data.type, 'binary'); assert.equal(result.image.data.bytes, Buffer.byteLength('binary secret payload'));
  assert.equal(result.image.data.sha256.length, 64);
});

test('Error stacks, causes, AggregateError and shared references retain full sanitized evidence', () => {
  const cause = Object.assign(Error('inner Bearer CAUSE_SECRET'), { code: 'ECONNRESET' });
  const outer = new AggregateError([cause], 'request failed', { cause }); outer.stack = 'Error: request failed\n at https://example.com/?token=STACK_SECRET';
  const schema = { name: 'terminal', properties: { command: { type: 'string' } } };
  const object = { error: outer, first: schema, second: schema }; object.self = object;
  const result = plain(sanitizeDebug(object));
  assert.equal(result.error.name, 'AggregateError'); assert.equal(result.error.cause.code, 'ECONNRESET');
  assert.equal(result.error.errors[0].code, 'ECONNRESET'); assert.match(result.error.stack, /request failed/);
  assert.doesNotMatch(JSON.stringify(result), /CAUSE_SECRET|STACK_SECRET/);
  assert.deepEqual(result.first, result.second); assert.equal(result.self, '[circular]');
});

test('Headers, Buffer and data URLs cannot dump authentication or media into diagnostics', () => {
  const result = plain(sanitizeDebug({ headers: new Headers({ cookie: 'COOKIE_VALUE', authorization: 'Bearer AUTH_VALUE' }), bytes: Buffer.from([1, 2, 3]), audio: 'data:audio/wav;base64,AQID' }));
  assert.doesNotMatch(JSON.stringify(result), /COOKIE_VALUE|AUTH_VALUE|AQID/);
  assert.equal(result.bytes.bytes, 3); assert.match(result.audio, /"bytes":3/);
});

test('ordered stream writes preserve every delta with isolated async request context and awaitable shutdown', async t => {
  const runtimeDir = temp(t), logger = createDebugLogger({ runtimeDir, component: 'worker', context: { workerId: 'worker-1' } });
  await Promise.all(['request-a', 'request-b'].map(requestId => withDebugContext({ requestId }, async () => {
    await Promise.resolve();
    for (let i = 0; i < 100; i++) assert.equal(logger.write('output', { delta: `δ-${requestId}-${i}` }, { context: { runId: 'run-1' } }), true);
  })));
  const result = await logger.close(), data = await records(runtimeDir);
  assert.equal(result.healthy, true); assert.equal(result.pending, 0); assert.equal(result.written, 200);
  assert.deepEqual(data.map(record => record.seq), Array.from({ length: 200 }, (_, i) => i + 1));
  for (const record of data) { assert.equal(record.pid, process.pid); assert.equal(record.component, 'worker'); assert.equal(record.workerId, 'worker-1'); assert.equal(record.runId, 'run-1'); assert.match(record.at, /^\d{4}-\d\d-\d\dT/); assert.ok(record.elapsedMs >= 0); assert.ok(record.data.delta.includes(record.requestId)); }
  assert.equal(logger.write('after_close', {}), false);
});

test('large sanitized records move to hashed sidecars without truncating their content', async t => {
  const runtimeDir = temp(t), logger = createDebugLogger({ runtimeDir, component: 'http', sidecarBytes: 500 });
  const body = '내용'.repeat(2000);
  logger.write('response', { body, apiKey: 'SIDECAR_SECRET' }, { level: 'debug', context: { requestId: 'req-sidecar' } });
  const result = await logger.close(), [record] = await records(runtimeDir);
  assert.equal(record.requestId, 'req-sidecar'); assert.equal(record.payload.scope, 'record');
  const content = fs.readFileSync(path.join(result.directory, record.payload.path));
  assert.equal(record.payload.bytes, content.length); assert.equal(record.payload.sha256, crypto.createHash('sha256').update(content).digest('hex'));
  assert.equal(JSON.parse(content).data.body, body); assert.doesNotMatch(content.toString(), /SIDECAR_SECRET/);
  assert.equal(result.bytes, result.files.reduce((total, file) => total + file.bytes, 0));
});

test('rotation and independent logger instances keep all old files and never overwrite one another', async t => {
  const runtimeDir = temp(t), first = createDebugLogger({ runtimeDir, component: 'server', maxFileBytes: 800 }), second = createDebugLogger({ runtimeDir, component: 'server' });
  for (let i = 0; i < 20; i++) first.write('rotation', { i, text: 'x'.repeat(100) });
  second.write('independent', { value: 'retained' });
  await Promise.all([first.close(), second.close()]);
  const listed = await listDebugFiles({ runtimeDir }), data = await records(runtimeDir);
  assert.ok(listed.files.length > 2); assert.equal(new Set(listed.files.map(file => file.path)).size, listed.files.length);
  assert.equal(data.length, 21); assert.ok(listed.files.every(file => /^\d{4}-\d\d-\d\d\/server-\d+-/.test(file.path)));
  assert.ok(first.status().files.every(file => file.bytes <= 800));
});

test('filesystem failures expose unhealthy status without throwing and later writes can recover', async t => {
  const root = temp(t), runtimeDir = path.join(root, 'blocked'); fs.writeFileSync(runtimeDir, 'a file blocks the directory');
  const logger = createDebugLogger({ runtimeDir, component: 'failure' });
  assert.doesNotThrow(() => logger.write('event', { text: 'work continues' }));
  const failed = await logger.flush(); assert.equal(failed.healthy, false); assert.ok(failed.lastError); assert.ok(failed.errorCount > 0);
  fs.unlinkSync(runtimeDir); fs.mkdirSync(runtimeDir);
  logger.write('recovered', { okay: true });
  const recovered = await logger.close(); assert.equal(recovered.healthy, true); assert.equal(recovered.written, 2); assert.ok(recovered.lastError);
  assert.deepEqual((await records(runtimeDir)).map(record=>record.event), ['event','recovered']);
  const invalid = createDebugLogger(); invalid.write('invalid'); assert.equal((await invalid.close()).healthy, false);
});

test('owned file listing skips junction escapes and logging refuses a redirected debug root', async t => {
  const root = temp(t), runtimeDir = path.join(root, 'runtime'), outside = path.join(root, 'outside'); fs.mkdirSync(runtimeDir); fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'secret.jsonl'), 'outside');
  fs.symlinkSync(outside, path.join(runtimeDir, 'debug'), process.platform === 'win32' ? 'junction' : 'dir');
  const logger = createDebugLogger({ runtimeDir, component: '../escape' }); logger.write('test', {});
  assert.equal((await logger.close()).healthy, false); assert.deepEqual(fs.readdirSync(outside), ['secret.jsonl']);
  const listing = await listDebugFiles({ runtimeDir }); assert.ok(listing.error); assert.equal(listing.files.length, 0);
});

test('reserved record fields cannot be forged through request context', async t => {
  const runtimeDir = temp(t), logger = createDebugLogger({ runtimeDir, component: 'auth', context: { pid: 0, component: 'fake', at: 'fake', event: 'fake', requestId: 'real' } });
  logger.write('actual', { value: 1 }); await logger.close();
  const [record] = await records(runtimeDir); assert.equal(record.pid, process.pid); assert.equal(record.component, 'auth'); assert.equal(record.event, 'actual'); assert.equal(record.requestId, 'real'); assert.notEqual(record.at, 'fake');
});

test('raw and malformed JSON, relative credential queries and telemetry lease filenames stay sanitized', () => {
  const lease = '012345abcdef'.repeat(4);
  const valid = JSON.stringify({ authorization: 'RAW_AUTH_VALUE', cookie: 'RAW_COOKIE_VALUE', token: 'RAW_TOKEN_VALUE', connectionId: lease, usage: { tokens: 42, totalTokens: 42 }, text: 'Basic explanation of token counts' });
  const malformed = '{"authorization":"BROKEN_AUTH_VALUE", "cookie":"BROKEN_COOKIE_VALUE", "token":"BROKEN_TOKEN_VALUE", "connectionId":"' + lease + '", "tokens":42,';
  const result = sanitizeDebug({ valid, malformed, spool: `C:/runtime/telemetry-${lease}.json`, relative: '/callback?token=RELATIVE_VALUE&mode=read', text: 'Basic explanation of token counts' });
  assert.doesNotMatch(JSON.stringify(result), /RAW_AUTH_VALUE|RAW_COOKIE_VALUE|RAW_TOKEN_VALUE|BROKEN_AUTH_VALUE|BROKEN_COOKIE_VALUE|BROKEN_TOKEN_VALUE|RELATIVE_VALUE/);
  assert.ok(!JSON.stringify(result).includes(lease));
  assert.equal(JSON.parse(result.valid).usage.tokens, 42); assert.match(result.malformed, /"tokens":42/);
  assert.equal(result.text, 'Basic explanation of token counts'); assert.match(result.relative, /mode=read/);
});

test('fatal exception observer synchronously persists a sanitized crash record without changing process failure', async t => {
  const runtimeDir = temp(t);
  const moduleUrl = new URL('../src/debug-log.mjs', import.meta.url).href;
  const script = `import {createDebugLogger} from ${JSON.stringify(moduleUrl)};const logger=createDebugLogger({runtimeDir:process.argv[1],component:'fatal-child'});process.on('uncaughtExceptionMonitor',error=>logger.emergency('uncaught_exception',{error}));throw Error('crash Bearer FATAL_SECRET_VALUE');`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, runtimeDir], { encoding: 'utf8', windowsHide: true });
  assert.notEqual(child.status, 0);
  const [record] = await records(runtimeDir); assert.equal(record.level, 'fatal'); assert.equal(record.event, 'uncaught_exception');
  assert.match(record.data.error.stack, /crash/); assert.doesNotMatch(JSON.stringify(record), /FATAL_SECRET_VALUE/);
});

test('emergency logging is nonthrowing on failure and uses a full hashed sidecar for large crash evidence', async t => {
  const runtimeDir = temp(t), logger = createDebugLogger({ runtimeDir, component: 'crash', sidecarBytes: 300 });
  const body = 'complete crash evidence '.repeat(100);
  assert.equal(logger.emergency('fatal', { body, password: 'CRASH_PASSWORD_VALUE' }), true);
  const [record] = await records(runtimeDir), payload = fs.readFileSync(path.join(logger.status().directory, record.payload.path));
  assert.equal(JSON.parse(payload).data.body, body); assert.doesNotMatch(payload.toString(), /CRASH_PASSWORD_VALUE/);
  assert.equal(record.payload.sha256, crypto.createHash('sha256').update(payload).digest('hex'));
  await logger.close();
  const invalid = createDebugLogger({ warnOnError: false }); assert.equal(invalid.emergency('fatal', {}), false); assert.equal(invalid.status().healthy, false);
});

test('native OAuth credential shapes, short auth tokens and non-HTTP connection URLs are redacted', () => {
  const result = plain(sanitizeDebug({ oauth: { type: 'oauth', access: 'OAUTH_ACCESS_VALUE', refresh: 'OAUTH_REFRESH_VALUE', expires: 123 }, url: 'postgres://DATABASE_USER:DATABASE_PASSWORD@example.com/db', fragment: 'https://example.com/#access_token=FRAGMENT_VALUE&mode=read', short: 'Bearer abc Basic dTpw', ordinary: 'Basic explanation remains intact' }));
  assert.doesNotMatch(JSON.stringify(result), /OAUTH_ACCESS_VALUE|OAUTH_REFRESH_VALUE|DATABASE_USER|DATABASE_PASSWORD|FRAGMENT_VALUE|\babc\b|dTpw/);
  assert.equal(result.oauth.expires, 123); assert.match(result.fragment, /mode=read/); assert.equal(result.ordinary, 'Basic explanation remains intact');
});

test('preview mount capabilities are masked without losing filenames or symbol-safe request context', async t => {
  const runtimeDir = temp(t), logger = createDebugLogger({ runtimeDir, component: 'preview', context: { value: Symbol('diagnostic') } }), capability = 'abcdef012345'.repeat(4);
  withDebugContext({ requestId: 'preview-request', [Symbol('private')]: 'symbol metadata' }, () => logger.write('preview.http', { url: `http://127.0.0.1:5000/p/${capability}/folder/result.html` }));
  await logger.close(); const [record] = await records(runtimeDir);
  assert.ok(!JSON.stringify(record).includes(capability)); assert.match(record.data.url, /\/p\/\[redacted\]\/folder\/result\.html$/);
  assert.equal(record.requestId, 'preview-request'); assert.equal(record.value, '[symbol]');
});

test('large plain text and dotted content preserve full diagnostics without pathological URL matching', () => {
  const plainText = 'x'.repeat(900000), dottedText = 'a.'.repeat(100000);
  assert.equal(sanitizeDebug(plainText), plainText); assert.equal(sanitizeDebug(dottedText), dottedText);
});

test('slow-I/O bursts keep a bounded queue and heap plateau while every ordered record reaches disk', t => {
  const runtimeDir=temp(t),moduleUrl=new URL('../src/debug-log.mjs',import.meta.url).href;
  const script=`import fs from 'node:fs';import path from 'node:path';import {createDebugLogger,iterateDebugFiles} from ${JSON.stringify(moduleUrl)};
const streamFactory=(file,options)=>{const stream=fs.createWriteStream(file,options),write=stream.write.bind(stream);stream.write=(chunk,callback)=>write(chunk,error=>setTimeout(()=>callback(error),30));return stream;};
const logger=createDebugLogger({runtimeDir:process.argv[1],component:'stress',maxPendingBytes:65536,maxPendingRecords:32,streamFactory});
const add=(start,end)=>{for(let index=start;index<end;index++)logger.write('delta',{index,text:String(index).padStart(6,'0')+'x'.repeat(2048)});};
add(0,32);await new Promise(resolve=>setImmediate(resolve));add(32,3000);global.gc();const first=process.memoryUsage().heapUsed;add(3000,6000);global.gc();const second=process.memoryUsage().heapUsed;const before=logger.status();const status=await logger.close();
const seen=[];let fileCount=0;for await(const file of iterateDebugFiles({runtimeDir:process.argv[1],eventsOnly:true})){fileCount++;for(const line of fs.readFileSync(path.join(status.directory,file.path),'utf8').trim().split('\\n')){const record=JSON.parse(line);if(record.data.text.length!==2054)throw Error('Payload lost');seen.push([record.seq,record.data.index]);}}
seen.sort((a,b)=>a[0]-b[0]);if(seen.length!==6000||seen.some((entry,index)=>entry[0]!==index+1||entry[1]!==index))throw Error('Missing, duplicated or unordered record');console.log(JSON.stringify({before,status,heapGrowth:second-first,fileCount}));`;
  const child=spawnSync(process.execPath,['--expose-gc','--input-type=module','-e',script,runtimeDir],{encoding:'utf8',windowsHide:true});
  assert.equal(child.status,0,child.stderr);const measured=JSON.parse(child.stdout);
  assert.ok(measured.before.pendingBytes<=65536);assert.ok(measured.before.pending<=32);assert.ok(measured.status.highWaterBytes<=65536);assert.ok(measured.status.highWaterRecords<=32);
  assert.equal(measured.status.written,6000);assert.equal(measured.status.pending,0);assert.equal(measured.status.rejectedWrites,0);assert.ok(measured.status.overflowWrites>5900);
  assert.ok(measured.heapGrowth<4*1024*1024,`Retained heap grew ${measured.heapGrowth} bytes`);assert.ok(measured.fileCount<=3,`Unexpected per-delta files: ${measured.fileCount}`);
  t.diagnostic(JSON.stringify({records:6000,highWaterBytes:measured.status.highWaterBytes,highWaterRecords:measured.status.highWaterRecords,overflowRecords:measured.status.overflowWrites,heapGrowthBytes:measured.heapGrowth,files:measured.fileCount}));
});

test('normal bursts batch small writes and retained file metadata stays bounded without deleting files', async t => {
  const runtimeDir=temp(t),batched=createDebugLogger({runtimeDir,component:'batch'});
  for(let index=0;index<500;index++)batched.write('delta',{index});
  const batch=await batched.close();assert.equal(batch.written,500);assert.ok(batch.writeCalls<20,`Unbatched writes: ${batch.writeCalls}`);
  const rotated=createDebugLogger({runtimeDir,component:'rotate',maxFileBytes:400,recentFileLimit:8});
  for(let index=0;index<100;index++)rotated.write('record',{index,text:'x'.repeat(100)});
  const result=await rotated.close();assert.equal(result.files.length,8);assert.ok(result.totalFiles>8);assert.equal(result.filesTruncated,true);assert.ok(result.cachedDirectories<=8);
  const inventory=await listDebugFiles({runtimeDir,limit:10});assert.equal(inventory.files.length,10);assert.equal(inventory.filesTruncated,true);assert.equal(inventory.totalFiles,result.totalFiles+batch.totalFiles);
  const all=await listDebugFiles({runtimeDir,limit:Infinity});assert.equal(all.files.length,inventory.totalFiles);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createApp} from '../src/server.mjs';
import {Workers} from '../src/workers.mjs';
import {createDebugLogger} from '../src/debug-log.mjs';
import {createTools} from '../src/tools.mjs';
import {EventEmitter} from 'node:events';
import {debugBundle} from '../src/debug-api.mjs';
import {fixtureProjects} from './fixtures/workspace.mjs';

async function fixture(t){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-debug-api-')),runtime=path.join(root,'runtime'),original=Workers.prototype.refresh;
 Workers.prototype.refresh=async function(){this.providers=[];return [];};let app;
 try{app=await createApp({projects:fixtureProjects(root),runtime,port:0});}finally{Workers.prototype.refresh=original;}
 t.after(async()=>{await app.close();fs.rmSync(root,{recursive:true,force:true});});
 const get=route=>fetch(app.url+route),post=(route,data)=>fetch(app.url+route,{method:'POST',headers:{'content-type':'application/json','x-ade-client-request-id':'browser-test'},body:JSON.stringify(data)});
 return {root,runtime,app,get,post};
}
test('request audit HTTP summaries omit payloads and explicit detail keeps original content',async t=>{
 const {runtime,app,get}=await fixture(t),id='request-fixture';
 app.store.state.workers.push({id,provider:'gpt',status:'completed'});
 const dir=path.join(runtime,'workers',id,'requests');fs.mkdirSync(dir,{recursive:true});
 const audit={id:'audit-fixture',at:new Date().toISOString(),payload:{message:'original request '.repeat(1000)}};
 fs.writeFileSync(path.join(dir,audit.id+'.json'),JSON.stringify(audit));
 const response=await get('/api/requests?workerId='+id+'&summary=1');assert.equal(response.status,200);
 const summaries=await response.json();assert.equal(summaries.length,1);assert.equal(summaries[0].id,audit.id);assert.equal(summaries[0].payload,undefined);assert.ok(summaries[0].bytes>1000);
 assert.deepEqual(await (await get('/api/requests?workerId='+id+'&id='+audit.id)).json(),audit);
 assert.deepEqual(await (await get('/api/requests?workerId='+id)).json(),[audit]);
 assert.equal((await get('/api/requests?workerId='+id+'&id=')).status,400);
});

test('HTTP failures retain full stack, instructions and correlated client/server request IDs with redacted credentials',async t=>{
 const {app,get,post}=await fixture(t);
 const response=await post('/api/threads/task%3Anot-found/read',{message:'조사할 원문 지시',apiKey:'plain-secret'});assert.equal(response.status,404);
 const requestId=response.headers.get('x-ade-request-id');
 const result=await (await get('/api/debug/records?limit=1000')).json();
 const records=result.records.filter(r=>r.httpRequestId===requestId);
 assert.ok(records.some(r=>r.event==='http.body'&&r.data.body.message==='조사할 원문 지시'));
 assert.ok(records.some(r=>r.event==='http.error'&&r.data.error.stack.includes('markThreadRead')));
 assert.ok(records.some(r=>r.event==='http.end'&&r.data.status===404&&r.data.durationMs>=0));
 assert.ok(records.every(r=>r.clientRequestId==='browser-test'));
 assert.ok(!JSON.stringify(result).includes('plain-secret'));
 assert.equal(app.store.state.workers.length,0);
});
test('browser events survive service shutdown, and large payloads download in full with sanitized bundle metadata',async t=>{
 const {runtime,app,get,post}=await fixture(t);
 assert.equal((await post('/api/debug/client',{event:'unhandledrejection',level:'error',data:{message:'browser-failure',password:'browser-secret'},context:{clientSessionId:'tab-test',workerId:'worker-A'}})).status,202);
 const text='원문 기록 '.repeat(60000);app.debug.write('full.large',{text,authorization:'Bearer secret-value'});
 const recordSet=await (await get('/api/debug/records?limit=1000')).json(),record=recordSet.records.find(r=>r.event==='full.large');
 assert.ok(record.payload?.path);const payload=await (await get('/api/debug/file?path='+encodeURIComponent(record.payload.path))).json();
 assert.equal(payload.data.text,text);assert.equal(payload.data.authorization,'[redacted]');
 const bundleResponse=await get('/api/debug/bundle');assert.equal(bundleResponse.status,200);assert.match(bundleResponse.headers.get('content-disposition'),/attachment/);
 const bundle=await bundleResponse.json();assert.equal(bundle.format,'ade-debug-bundle-v1');assert.ok(bundle.files.some(f=>f.path===record.payload.path));
 assert.equal(JSON.parse(bundle.files.find(f=>f.path===record.payload.path).content).data.text,text);
 assert.ok(!JSON.stringify(bundle).includes('browser-secret'));assert.ok(!JSON.stringify(bundle).includes('secret-value'));
 const browser=recordSet.records.find(r=>r.event==='browser.unhandledrejection');assert.equal(browser.clientSessionId,'tab-test');assert.equal(browser.level,'error');
 await app.debug.flush();assert.ok(fs.existsSync(path.join(runtime,'debug',browser._file)));
});
test('debug file endpoint rejects traversal, junctions and foreign origins',async t=>{
 const {root,runtime,get}=await fixture(t);
 fs.writeFileSync(path.join(runtime,'secret.json'),'do-not-return');await (await get('/api/debug/status')).json();
 assert.equal((await get('/api/debug/file?path=..%2Fsecret.json')).status,400);
 const outside=path.join(root,'outside');fs.mkdirSync(outside);fs.writeFileSync(path.join(outside,'secret.json'),'do-not-return');
 fs.symlinkSync(outside,path.join(runtime,'debug','escape'),process.platform==='win32'?'junction':'dir');
 assert.equal((await get('/api/debug/file?path=escape%2Fsecret.json')).status,400);
 const listing=await (await get('/api/debug/status')).json();assert.ok(listing.files.every(f=>!f.path.includes('escape')));
 const response=await fetch((await fixture(t)).app.url+'/api/debug/bundle',{headers:{origin:'https://foreign.example'}});assert.equal(response.status,403);
});
test('bounded viewer reports omitted older lines without truncating original downloadable records',async t=>{
 const {runtime,get}=await fixture(t),logger=createDebugLogger({runtimeDir:runtime,component:'history',sidecarBytes:8*1024*1024,maxFileBytes:8*1024*1024});
 const text='x'.repeat(900000);for(let index=0;index<4;index++)logger.write('history.record',{index,text});await logger.close();
 const records=await (await get('/api/debug/records?component=history&limit=2')).json();assert.equal(records.truncated,true);assert.equal(records.records.length,2);
 let count=0;for(const file of records.files.filter(f=>f.path.includes('history-'))){const raw=await (await get('/api/debug/file?path='+encodeURIComponent(file.path))).text();count+=raw.trim().split('\n').length;}assert.equal(count,4);
});
test('tools retain original result and exception stack before UI transformations',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-tool-log-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const tools=createTools({projectRoot:root,runtimeDir:root,workerId:'tool-worker',bridgeFactory:()=>({resume(){},async call(){throw new Error('MCP transport failed');},async close(){}})});
 const result=await tools.find(t=>t.name==='browser').execute('call-123',{action:'snapshot'});assert.equal(result.details.isError,true);await tools.dispose();
 const dir=path.join(root,'debug',new Date().toISOString().slice(0,10));const records=fs.readdirSync(dir).filter(f=>f.endsWith('.jsonl')).flatMap(f=>fs.readFileSync(path.join(dir,f),'utf8').trim().split('\n').map(JSON.parse));
 const error=records.find(r=>r.event==='tool.bridge_error');assert.equal(error.toolCallId,'call-123');assert.match(error.data.error.stack,/MCP transport failed/);assert.ok(records.some(r=>r.event==='tool.result'&&r.data.result.details.isError));
});

test('viewer retains only top-K records while full bundles include files beyond bounded inventory',async t=>{
 const {runtime,app,get}=await fixture(t),logger=createDebugLogger({runtimeDir:runtime,component:'many',maxFileBytes:800});
 for(let index=0;index<1000;index++)logger.write('many.record',{index});await logger.close();
 const result=await(await get('/api/debug/records?component=many&limit=7')).json();
 assert.equal(result.records.length,7);assert.equal(result.peakRetainedRecords,7);assert.equal(result.filesTruncated,true);assert.equal(result.files.length,200);assert.ok(result.totalFiles>200);assert.equal(result.truncated,true);
 const bundle=await(await get('/api/debug/bundle')).json();const files=bundle.files.filter(file=>path.basename(file.path).startsWith('many-')&&file.path.endsWith('.jsonl'));
 assert.equal(files.length,logger.status().totalFiles);assert.ok(files.length>200);
 const values=files.flatMap(file=>file.content.trim().split('\n').map(line=>JSON.parse(line).data.index)).sort((a,b)=>a-b);
 assert.deepEqual(values,Array.from({length:1000},(_,index)=>index));
 assert.equal(app.debug.status().healthy,true);
});

test('bundle backpressure and disconnect release stream listeners and enumeration',async t=>{
 const {runtime,app}=await fixture(t);app.debug.write('bundle.payload',{text:'x'.repeat(50000)});await app.debug.flush();
 const response=new EventEmitter();response.destroyed=false;response.writeHead=()=>{};response.write=()=>{setImmediate(()=>{response.destroyed=true;response.emit('close');});return false;};response.end=()=>{};
 await assert.rejects(debugBundle(response,{runtimeDir:runtime,snapshot:{},logger:app.debug}),/disconnected/);
 assert.equal(response.listenerCount('drain'),0);assert.equal(response.listenerCount('close'),0);assert.equal(response.listenerCount('error'),0);
 const probe=path.join(runtime,'debug','probe');fs.mkdirSync(probe);fs.rmdirSync(probe);
});

test('reading the debug screen and checking health leave no request lines unless the request fails',async t=>{
 const {get}=await fixture(t);
 for(const route of ['/api/health','/api/debug/status','/api/debug/records?limit=10','/api/state'])assert.equal((await get(route)).status,200,route);
 const failed=await get('/api/debug/file?path=..%2Foutside.log');assert.ok(failed.status>=400);
 const {records}=await (await get('/api/debug/records?limit=1000')).json();
 const lines=records.filter(r=>r.event==='http.begin'||r.event==='http.end').map(r=>r.event+' '+r.data.url);
 assert.deepEqual(lines.filter(line=>/debug|health/.test(line)),['http.end /api/debug/file?path=..%2Foutside.log'],'only the failed debug request is recorded');
 assert.ok(lines.includes('http.begin /api/state')&&lines.includes('http.end /api/state'),'other requests are recorded as before');
});

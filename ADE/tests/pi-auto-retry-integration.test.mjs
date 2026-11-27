import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {ModelRuntime} from '@earendil-works/pi-coding-agent';
import {InMemoryCredentialStore,createAssistantMessageEventStream} from '@earendil-works/pi-ai';
import {createApp} from '../src/server.mjs';
import {connectPiMonitor} from '../src/pi-monitor-client.mjs';
import {createPiHost} from '../src/pi-host.mjs';
import {fixtureProjects} from './fixtures/workspace.mjs';

async function fixture(t,{failFirst=true,provider='gpt'}={}){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-auto-retry-host-'));fs.mkdirSync(path.join(root,'projects','fixture'),{recursive:true});const runtimeDir=path.join(root,'runtime');let app,monitor,host,calls=0,forceFailure=false;
 t.after(async()=>{await host?.runtime.session.abort();await host?.runtime.dispose();await host?.close();await monitor?.close();await app?.close();fs.rmSync(root,{recursive:true,force:true});});
 app=await createApp({projects:fixtureProjects(root),runtime:runtimeDir,port:0});
 monitor=await connectPiMonitor({runtimeDir,server:app.url,projectId:app.library.list()[0].id,provider,model:provider==='gemini'?'gemini-4-argon':'gpt-6-astra',onCommand:message=>host?.command(message)});
 const modelRuntime=await ModelRuntime.create({credentials:new InMemoryCredentialStore(),modelsPath:null,refreshOnCreate:false,allowModelNetwork:false});modelRuntime.hasConfiguredAuth=()=>true;modelRuntime.getAuth=async()=>({auth:{apiKey:'mock'}});
 modelRuntime.streamSimple=(model,context,options)=>{const stream=createAssistantMessageEventStream(),first=(++calls===1&&failFirst)||forceFailure;queueMicrotask(async()=>{await options.onPayload?.({model:model.id,messages:context.messages},model);const message={role:'assistant',content:first?[]:[{type:'text',text:'Recovered'}],api:model.api,provider:model.provider,model:model.id,usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:first?'error':'stop',...(first?{errorMessage:'429 Too Many Requests'}:{}),timestamp:Date.now()};stream.push(first?{type:'error',reason:'error',error:message}:{type:'done',reason:'stop',message});stream.end(message);});return stream;};
 host=await createPiHost({monitor,runtimeDir,modelRuntimeFactory:async()=>({modelRuntime,getModel:()=>modelRuntime.getModel(provider==='gemini'?'google-vertex':'openai-codex',provider==='gemini'?'gemini-4-argon':'gpt-6-astra')})});await host.runtime.session.bindExtensions({});
 const worker=()=>app.workers.get(monitor.workerId);
 const waitFor=async predicate=>{const deadline=Date.now()+5000;while(Date.now()<deadline){await monitor.flush();if(predicate())return;await new Promise(resolve=>setTimeout(resolve,10));}assert.fail(`Timed out: ${JSON.stringify(worker())}`);};
 // 중지는 Pi 콘솔에서만 한다. 브라우저용 경로는 없어졌으므로(410) 서버 안의 같은 동작을 직접 불러 재시도 대기의 취소를 확인한다.
 const cancelWith=async options=>{const gone=await fetch(`${app.url}/api/workers/${monitor.workerId}/cancel`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(options)});assert.equal(gone.status,410);await gone.json();try{const value=await app.workers.cancel(monitor.workerId,options);return {status:200,json:async()=>value};}catch(error){return {status:error.status||400,json:async()=>({error:error.message})};}};
 const cancel=runId=>cancelWith({runId});
 const history=()=>app.store.history({workerId:monitor.workerId,persisted:true});
 return {app,monitor,host,worker,waitFor,cancel,cancelWith,history,failProvider(){forceFailure=true;},get calls(){return calls;}};
}

test('Pi retry progress persists and HTTP cancellation rejects stale run then stops matching run',async t=>{
 const f=await fixture(t),pending=f.host.runtime.session.prompt('ORIGINAL_ONCE');
 await f.waitFor(()=>f.worker().retry?.status==='waiting');
 const w=f.worker(),runId=w.runId;assert.ok(runId);assert.equal(w.retry.attempt,1);assert.equal(w.retry.maxAttempts,3);assert.equal(w.retry.delayMs,2000);assert.ok(Date.parse(w.retry.nextAttemptAt)>Date.now());assert.equal(f.calls,1);
 const state=await (await fetch(`${f.app.url}/api/state`)).json();assert.equal(state.workers.find(x=>x.id===w.id).retry.status,'waiting');
 const stale=await f.cancel('stale-run');assert.equal(stale.status,409);await stale.json();assert.equal(f.worker().retry.status,'waiting');assert.equal(f.worker().runId,runId);
 const accepted=await f.cancel(runId);assert.equal(accepted.status,200);await accepted.json();await pending;
 await f.waitFor(()=>f.worker().status==='cancelled');assert.equal(f.calls,1);assert.equal(f.worker().retry,null);
 const events=f.history();assert.equal(events.filter(e=>e.type==='run_started').length,1);assert.equal(events.filter(e=>e.type==='cancelled').length,1);assert.equal(events.filter(e=>e.type==='user_message'&&e.text==='ORIGINAL_ONCE').length,1);assert.ok(events.some(e=>e.type==='progress'&&e.retry?.status==='cancelled'));
 assert.equal(f.host.runtime.session.messages.filter(m=>m.role==='user').length,1);
});

test('Pi native retry recovers within the same monitored run after the production first delay',async t=>{
 const f=await fixture(t),started=Date.now(),pending=f.host.runtime.session.prompt('ORIGINAL_ONCE');
 await f.waitFor(()=>f.worker().retry?.status==='waiting');await pending;await f.waitFor(()=>f.worker().status==='completed');
 assert.equal(f.calls,2);assert.ok(Date.now()-started>=2000);assert.equal(f.worker().retry,null);
 const events=f.history(),retries=events.filter(e=>e.type==='progress'&&e.phase==='retry');
 assert.deepEqual(retries.map(e=>e.retry.status),['waiting','requesting','succeeded']);assert.equal(new Set(retries.map(e=>e.runId)).size,1);
 assert.equal(events.filter(e=>e.type==='run_started').length,1);assert.equal(events.filter(e=>e.type==='run_finished').length,1);assert.equal(events.filter(e=>e.type==='run_failed').length,0);assert.equal(events.filter(e=>e.type==='user_message'&&e.text==='ORIGINAL_ONCE').length,1);
 assert.equal(f.host.runtime.session.messages.filter(m=>m.role==='user').length,1);
});

test('standalone native compaction retry cancels by operation ID and preserves completed run',async t=>{
 const f=await fixture(t,{failFirst:false}),session=f.host.runtime.session;
 await session.prompt('ORIGINAL_DECISION '+('preserve history '.repeat(1500)));
 await session.prompt('Keep working from the original decision.');await f.waitFor(()=>f.worker().status==='completed');
 const completed={runId:f.worker().runId,status:f.worker().status,output:f.worker().output},callsBefore=f.calls;
 session.settingsManager.applyOverrides({compaction:{enabled:true,keepRecentTokens:10,reserveTokens:100}});f.failProvider();
 const pending=session.compact().then(result=>({result}),error=>({error}));
 await f.waitFor(()=>f.worker().retry?.status==='waiting');
 assert.equal(f.calls,callsBefore+1);assert.equal(f.worker().retry.standalone,true);assert.equal(f.worker().retry.runId,undefined);
 const retryId=f.worker().retry.operationId;assert.ok(retryId);
 const cancel=retryId=>f.cancelWith({retryId});
 const stale=await cancel('expired-summary');assert.equal(stale.status,409);await stale.json();assert.equal(f.worker().retry.operationId,retryId);
 const accepted=await cancel(retryId);assert.equal(accepted.status,200);await accepted.json();await pending;
 await f.waitFor(()=>f.worker().retry===null);assert.equal(f.calls,callsBefore+1);
 for(const [key,value]of Object.entries(completed))assert.equal(f.worker()[key],value);
 assert.equal(session.messages.filter(message=>message.role==='user').length,2);
 assert.ok(f.history().some(e=>e.type==='progress'&&e.retry?.operationId===retryId&&e.retry?.status==='cancelled'));
});

test('Gemini host exposes longer cancellable native recovery without changing other providers',async t=>{
 const f=await fixture(t,{provider:'gemini'}),pending=f.host.runtime.session.prompt('Synthetic failure');
 await f.waitFor(()=>f.worker().retry?.status==='waiting');
 const retry=f.worker().retry;assert.ok(retry.delayMs>=30000&&retry.delayMs<=35000);assert.equal(retry.maxAttempts,3);
 const accepted=await f.cancel(f.worker().runId);assert.equal(accepted.status,200);await accepted.json();await pending;
 assert.equal(f.calls,1);await f.waitFor(()=>f.worker().status==='cancelled');
});

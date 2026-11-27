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

test('registered /retry drives host lifecycle and monitor without replaying original instruction',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-retry-host-'));fs.mkdirSync(path.join(root,'projects','fixture'),{recursive:true});const runtimeDir=path.join(root,'runtime');let app,monitor,host;
 t.after(async()=>{await host?.runtime.dispose();await host?.close();await monitor?.close();await app?.close();fs.rmSync(root,{recursive:true,force:true});});
 app=await createApp({projects:fixtureProjects(root),runtime:runtimeDir,port:0});
 monitor=await connectPiMonitor({runtimeDir,server:app.url,projectId:app.library.list()[0].id});
 const modelRuntime=await ModelRuntime.create({credentials:new InMemoryCredentialStore(),modelsPath:null,refreshOnCreate:false,allowModelNetwork:false});modelRuntime.hasConfiguredAuth=()=>true;modelRuntime.getAuth=async()=>({auth:{apiKey:'mock'}});let calls=0;
 modelRuntime.streamSimple=model=>{const stream=createAssistantMessageEventStream(),first=++calls===1;queueMicrotask(()=>{const message={role:'assistant',content:first?[]:[{type:'text',text:'Continued'}],api:model.api,provider:model.provider,model:model.id,usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:first?'error':'stop',...(first?{errorMessage:'400 Invalid request fixture'}:{}),timestamp:Date.now()};stream.push(first?{type:'error',reason:'error',error:message}:{type:'done',reason:'stop',message});stream.end(message);});return stream;};
 host=await createPiHost({monitor,runtimeDir,modelRuntimeFactory:async()=>({modelRuntime,getModel:()=>modelRuntime.getModel('openai-codex','gpt-6-astra')})});await host.runtime.session.bindExtensions({});
 await host.runtime.session.prompt('ORIGINAL_ONCE');await monitor.flush();assert.equal(app.workers.get(monitor.workerId).status,'failed');
 await host.runtime.session.prompt('/retry');await monitor.flush();assert.equal(calls,2);assert.equal(app.workers.get(monitor.workerId).status,'completed');
 const events=app.store.history({workerId:monitor.workerId,persisted:true});assert.equal(events.filter(e=>e.type==='run_started').length,2);assert.equal(events.filter(e=>e.type==='run_failed').length,1);assert.equal(events.filter(e=>e.type==='run_finished').length,1);assert.equal(events.filter(e=>e.type==='user_message'&&e.text==='ORIGINAL_ONCE').length,1);assert.equal(events.filter(e=>e.type==='user_message'&&e.manualRetry).length,1);
 assert.equal(host.runtime.session.messages.filter(m=>m.role==='user').length,1);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {ModelRuntime} from '@earendil-works/pi-coding-agent';
import {InMemoryCredentialStore} from '@earendil-works/pi-ai';
import {createApp} from '../src/server.mjs';
import {connectPiMonitor} from '../src/pi-monitor-client.mjs';
import {createPiHost} from '../src/pi-host.mjs';
import {fixtureProjects} from './fixtures/workspace.mjs';

test('selected non-default model reaches actual bridge worker and Pi SDK session without generating',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-model-selection-'));fs.mkdirSync(path.join(root,'projects','fixture'),{recursive:true});
 const runtime=path.join(root,'runtime');let app,monitor,host;
 t.after(async()=>{await host?.runtime.dispose();await host?.close();await monitor?.close();await app?.close();fs.rmSync(root,{recursive:true,force:true});});
 app=await createApp({projects:fixtureProjects(root),runtime,port:0});app.workers.providers=[{id:'gemini',label:'Gemini',available:true,model:'gemini-4-argon'}];app.workers.refresh=async()=>app.workers.providers;
 // 실행 인자(--provider, --model, --thinking)로 고른 모델.
 const options={runtimeDir:runtime,server:app.url,projectId:app.library.list()[0].id,provider:'gemini',model:'gemini-3.8-flash',thinkingLevel:'high'};
 monitor=await connectPiMonitor(options);assert.equal(monitor.worker.provider,'gemini');assert.equal(monitor.worker.model,'gemini-3.8-flash');assert.equal(monitor.worker.thinkingLevel,'high');
 const modelRuntime=await ModelRuntime.create({credentials:new InMemoryCredentialStore(),modelsPath:null,refreshOnCreate:false});modelRuntime.hasConfiguredAuth=()=>true;modelRuntime.getAuth=async()=>({auth:{apiKey:'mock'}});modelRuntime.streamSimple=()=>{throw Error('No generation expected');};
 host=await createPiHost({monitor,runtimeDir:runtime,modelRuntimeFactory:async()=>({modelRuntime,getModel:(provider,id)=>{assert.equal(provider,'gemini');assert.equal(id,'gemini-3.8-flash');return modelRuntime.getModel('google-vertex',id);}})});
 assert.equal(host.runtime.session.model.id,'gemini-3.8-flash');assert.equal(host.runtime.session.model.provider,'google-vertex');assert.equal(host.runtime.session.thinkingLevel,'high');
});

// Gemini는 창이 약 105만 토큰이라 Pi 기본값으로는 창이 거의 찰 때까지 압축하지 않는다.
// Vertex 암묵 캐시가 빗나가면 대화 전체가 새 입력으로 청구되므로, ADE는 Gemini만 256,000토큰에서 압축을 시작하게 한다.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {ModelRuntime,SettingsManager,shouldCompact} from '@earendil-works/pi-coding-agent';
import {InMemoryCredentialStore,createAssistantMessageEventStream} from '@earendil-works/pi-ai';
import {createApp} from '../src/server.mjs';
import {connectPiMonitor} from '../src/pi-monitor-client.mjs';
import {createPiHost} from '../src/pi-host.mjs';
import {createRuntime,geminiCompactionSettings,geminiCompactAt,GEMINI_COMPACT_AT} from '../src/model-runtime.mjs';
import {fixtureProjects} from './fixtures/workspace.mjs';

test('Gemini models start compacting at 256,000 tokens and the other providers keep the Pi default',async()=>{
 const runtime=await createRuntime();
 try{
  const settings=SettingsManager.inMemory({compaction:geminiCompactionSettings(runtime.modelRuntime,{compactAt:GEMINI_COMPACT_AT})});
  for(const id of ['gemini-4-argon','gemini-4-carbon']){
   const model=runtime.getModel('gemini',id),resolved=settings.getCompactionSettings(model);
   assert.equal(model.contextWindow-resolved.reserveTokens,256000,id);assert.equal(resolved.enabled,true);
   assert.equal(shouldCompact(256000,model.contextWindow,resolved),false);assert.equal(shouldCompact(256001,model.contextWindow,resolved),true);
  }
  // 다른 공급자는 창이 16,384토큰 남을 때 압축하는 Pi 기본값 그대로다.
  for(const [provider,id] of [['gpt','gpt-6-astra'],['claude','claude-opus-5-5']])assert.equal(settings.getCompactionSettings(runtime.getModel(provider,id)).reserveTokens,16384,id);
  // Gemini는 Vertex(google-vertex)와 AI Studio(google) 둘 다다.
  const keys=Object.keys(geminiCompactionSettings(runtime.modelRuntime).modelOverrides);
  assert.deepEqual(keys.filter(key=>!key.startsWith('google-vertex/')&&!key.startsWith('google/')),[]);assert.ok(keys.some(key=>key.startsWith('google/')));
 }finally{runtime.close();}
});

test('the starting point can be changed with ADE_GEMINI_COMPACT_AT and a bad value falls back to the default',()=>{
 assert.equal(geminiCompactAt({}),256000);
 assert.equal(geminiCompactAt({ADE_GEMINI_COMPACT_AT:'400000'}),400000);
 for(const bad of ['','0','-5','abc','1.5'])assert.equal(geminiCompactAt({ADE_GEMINI_COMPACT_AT:bad}),256000,bad);
 const models=[{provider:'google-vertex',id:'big',contextWindow:1048576},{provider:'google-vertex',id:'small',contextWindow:200000}];
 // 창이 기준보다 작은 모델은 건드리지 않는다.
 assert.deepEqual(geminiCompactionSettings({getModels:()=>models},{compactAt:400000}),{modelOverrides:{'google-vertex/big':{reserveTokens:648576}}});
 assert.deepEqual(geminiCompactionSettings({}),{modelOverrides:{}});
});

test('Pi main and delegated workers pass the Gemini compaction setting to Pi',()=>{
 for(const file of ['worker.mjs','pi-host.mjs'])assert.match(fs.readFileSync(new URL('../src/'+file,import.meta.url),'utf8'),/SettingsManager\.inMemory\(\{[\s\S]{0,700}?compaction:\s*geminiCompactionSettings\(/);
});

async function hostWith(t,{promptTokens}){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-gemini-compaction-'));fs.mkdirSync(path.join(root,'projects','fixture'),{recursive:true});const runtimeDir=path.join(root,'runtime');let app,monitor,host,calls=0;
 t.after(async()=>{await host?.runtime.session.abort();await host?.runtime.dispose();await host?.close();await monitor?.close();await app?.close();fs.rmSync(root,{recursive:true,force:true});});
 app=await createApp({projects:fixtureProjects(root),runtime:runtimeDir,port:0});
 monitor=await connectPiMonitor({runtimeDir,server:app.url,projectId:app.library.list()[0].id,provider:'gemini',model:'gemini-4-argon',onCommand:message=>host?.command(message)});
 const modelRuntime=await ModelRuntime.create({credentials:new InMemoryCredentialStore(),modelsPath:null,refreshOnCreate:false,allowModelNetwork:false});modelRuntime.hasConfiguredAuth=()=>true;modelRuntime.getAuth=async()=>({auth:{apiKey:'mock'}});
 // 공급자가 프롬프트 크기를 promptTokens로 알려 준 것처럼 답한다.
 modelRuntime.streamSimple=(model,context,options)=>{const stream=createAssistantMessageEventStream();calls++;queueMicrotask(async()=>{await options.onPayload?.({model:model.id,messages:context.messages},model);const message={role:'assistant',content:[{type:'text',text:'Answer '+calls+' '+'word '.repeat(400)}],api:model.api,provider:model.provider,model:model.id,usage:{input:promptTokens,output:500,cacheRead:0,cacheWrite:0,totalTokens:promptTokens+500,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'stop',timestamp:Date.now()};stream.push({type:'done',reason:'stop',message});stream.end();});return stream;};
 host=await createPiHost({monitor,runtimeDir,modelRuntimeFactory:async()=>({modelRuntime,getModel:()=>modelRuntime.getModel('google-vertex','gemini-4-argon')})});await host.runtime.session.bindExtensions({});
 const compactions=[];host.runtime.session.subscribe(event=>{if(event.type==='compaction_start')compactions.push(event.reason);});
 return {host,compactions};
}

// Pi는 최근 20,000토큰을 남기고 그 앞을 요약하므로, 요약할 것이 생기도록 지시마다 긴 글을 넣는다(글자 수로 약 16,000토큰).
const longInstruction=label=>label+' '+'context '.repeat(8000);

test('a Gemini conversation past 256,000 tokens is compacted before the next instruction',async t=>{
 const {host,compactions}=await hostWith(t,{promptTokens:300000});
 for(const label of ['FIRST','SECOND','THIRD'])await host.runtime.session.prompt(longInstruction(label));
 await host.runtime.session.prompt('FOURTH');
 assert.ok(compactions.length>=1,'compaction started');assert.equal(compactions[0],'threshold');
});

test('a Gemini conversation under 256,000 tokens is left alone',async t=>{
 const {host,compactions}=await hostWith(t,{promptTokens:200000});
 for(const label of ['FIRST','SECOND','THIRD'])await host.runtime.session.prompt(longInstruction(label));
 await host.runtime.session.prompt('FOURTH');
 assert.deepEqual(compactions,[]);
});

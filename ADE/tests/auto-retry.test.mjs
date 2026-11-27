import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {AUTO_RETRY_SETTINGS,createRetryReporter,retrySettingsFor} from '../src/auto-retry.mjs';
const sdk=name=>process.env.ADE_RETRY_SDK_ROOT?pathToFileURL(path.join(process.env.ADE_RETRY_SDK_ROOT,'@earendil-works',name,'dist/index.js')).href:`@earendil-works/${name}`;
const {createAgentSession,DefaultResourceLoader,SessionManager,SettingsManager,ModelRuntime}=await import(sdk('pi-coding-agent'));
const {InMemoryCredentialStore,createAssistantMessageEventStream}=await import(sdk('pi-ai'));

test('Gemini recovery has 30/60/120 second base plus bounded jitter, no extra attempts',()=>{
 for(const provider of ['gemini','google-vertex']){
  const low=retrySettingsFor(provider,{random:()=>0}),high=retrySettingsFor(provider,{random:()=>1});
  assert.deepEqual(low,{...AUTO_RETRY_SETTINGS,baseDelayMs:30000,maxAgentDelayMs:120000});
  assert.equal(high.baseDelayMs,35000);assert.equal(high.maxAgentDelayMs,140000);
  assert.equal(high.maxRetries,3);assert.equal(high.provider.maxRetries,0);
 }
 assert.equal(retrySettingsFor('gpt'),AUTO_RETRY_SETTINGS);
 assert.equal(retrySettingsFor('anthropic'),AUTO_RETRY_SETTINGS);
});

test('production policy and reporter expose actual retry lifecycle without scheduling requests',()=>{
 assert.deepEqual(AUTO_RETRY_SETTINGS,{enabled:true,maxRetries:3,baseDelayMs:2000,maxAgentDelayMs:8000,provider:{maxRetries:0}});
 const events=[],r=createRetryReporter({emit:e=>events.push(e),now:()=>0});
 r.requestStarted();assert.equal(events.length,0);
 r.handle({type:'auto_retry_start',attempt:1,maxAttempts:3,delayMs:2000,errorMessage:'429'});
 assert.equal(events.at(-1).retry.nextAttemptAt,'1970-01-01T00:00:02.000Z');
 r.requestStarted();r.handle({type:'auto_retry_end',attempt:1,success:true});
 assert.deepEqual(events.map(e=>e.retry.status),['waiting','requesting','succeeded']);
 r.reset();r.requestStarted();assert.equal(events.length,3);
 r.handle({type:'summarization_retry_scheduled',attempt:1,maxAttempts:3,delayMs:2000,errorMessage:'503'});
 r.handle({type:'summarization_retry_attempt_start',source:'compaction'});
 r.handle({type:'summarization_retry_finished'});assert.equal(events.at(-1).retry.status,'requesting');
 r.handle({type:'compaction_end',errorMessage:'503',aborted:false});assert.equal(events.at(-1).retry.status,'exhausted');
});

async function fixture(t,{responses=['429 Too Many Requests'],delay=1,tool=false,onEvent}={}){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-auto-retry-'));let session;
 const runtime=await ModelRuntime.create({credentials:new InMemoryCredentialStore(),modelsPath:null,refreshOnCreate:false,allowModelNetwork:false});
 t.after(()=>{session?.dispose();fs.rmSync(root,{recursive:true,force:true});});
 runtime.hasConfiguredAuth=()=>true;runtime.getAuth=async()=>({auth:{apiKey:'mock-only'}});
 const model=runtime.getModel('openai-codex','gpt-6-astra'),contexts=[],optionsSeen=[],events=[],progress=[];let calls=0,toolCalls=0;
 const reporter=createRetryReporter({emit:e=>progress.push(e)});
 runtime.streamSimple=(current,context,options)=>{
  reporter.requestStarted();contexts.push(structuredClone(context));optionsSeen.push(options);const index=calls++,stream=createAssistantMessageEventStream();
  queueMicrotask(()=>{
   const response=responses[Math.min(index,responses.length-1)];
   const isTool=response==='tool',success=response==='success';
   const message={role:'assistant',api:current.api,provider:current.provider,model:current.id,timestamp:Date.now(),
    usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},
    content:isTool?[{type:'toolCall',id:'completed-1',name:'completed_action',arguments:{}}]:success?[{type:'text',text:'Finished'}]:[],
    stopReason:isTool?'toolUse':success?'stop':'error',...(!isTool&&!success?{errorMessage:response}:{})};
   stream.push(message.stopReason==='error'?{type:'error',reason:'error',error:message}:{type:'done',reason:message.stopReason,message});stream.end(message);
  });return stream;
 };
 const settingsManager=SettingsManager.inMemory({telemetry:{enabled:false},compaction:{enabled:false},retry:{...AUTO_RETRY_SETTINGS,baseDelayMs:delay}});
 const resourceLoader=new DefaultResourceLoader({cwd:root,agentDir:root,settingsManager,noContextFiles:true,noExtensions:true,noSkills:true,noPromptTemplates:true,noThemes:true,systemPrompt:'Integration fixture.'});await resourceLoader.reload();
 const manager=SessionManager.create(root,path.join(root,'sessions'));
 ({session}=await createAgentSession({cwd:root,agentDir:root,modelRuntime:runtime,model,resourceLoader,settingsManager,sessionManager:manager,tools:tool?['completed_action']:[],
  customTools:tool?[{name:'completed_action',label:'Completed action',description:'Fixture',parameters:{type:'object',properties:{}},execute:async()=>{toolCalls++;return {content:[{type:'text',text:'COMPLETED_RESULT'}],details:{}};}}]:[]}));
 session.subscribe(event=>{events.push(event);reporter.handle(event);onEvent?.(event,session);});
 return {session,events,progress,contexts,optionsSeen,manager,get calls(){return calls;},get toolCalls(){return toolCalls;}};
}

test('native SDK caps transient failures at four requests with increasing delays and no provider retry',async t=>{
 const f=await fixture(t);await f.session.prompt('ORIGINAL_TASK_ONCE');
 assert.equal(f.calls,4);assert.deepEqual(f.events.filter(e=>e.type==='auto_retry_start').map(e=>e.delayMs),[1,2,4]);
 assert.equal(f.progress.at(-1).retry.status,'exhausted');assert.ok(f.optionsSeen.every(o=>o.maxRetries===0));
 assert.equal(f.session.messages.filter(m=>m.role==='user').length,1);
});

for(const error of ['401 Unauthorized','403 Forbidden','429 insufficient_quota billing limit','429 quota exceeded']){
 test(`native SDK does not retry permanent error: ${error}`,async t=>{const f=await fixture(t,{responses:[error]});await f.session.prompt('One request');assert.equal(f.calls,1);assert.equal(f.progress.length,0);});
}

for(const error of ['503 service unavailable','fetch failed','socket hang up','stream disconnected before completion']){
 test(`native SDK recovers transient failure: ${error}`,async t=>{const f=await fixture(t,{responses:[error,'success']});await f.session.prompt('Recover request');assert.equal(f.calls,2);assert.equal(f.progress.at(-1).retry.status,'succeeded');});
}

test('native SDK abort during backoff prevents future provider calls',async t=>{
 let abort;const f=await fixture(t,{delay:50,onEvent:(event,session)=>{if(event.type==='auto_retry_start')queueMicrotask(()=>{abort=session.abort();});}});
 await f.session.prompt('Cancel during wait');await abort;await new Promise(resolve=>setTimeout(resolve,80));
 assert.equal(f.calls,1);assert.equal(f.progress.at(-1).retry.status,'cancelled');
});

test('native SDK success stops retrying and preserves completed tools and the original user in JSONL',async t=>{
 const f=await fixture(t,{tool:true,responses:['tool','503 unavailable','429 Too Many Requests','success']});await f.session.prompt('ORIGINAL_TASK_ONCE');
 assert.equal(f.calls,4);assert.equal(f.toolCalls,1);assert.equal(f.progress.at(-1).retry.status,'succeeded');
 assert.deepEqual(f.events.filter(e=>e.type==='auto_retry_start').map(e=>e.attempt),[1,2]);
 const entries=fs.readFileSync(f.manager.getSessionFile(),'utf8').trim().split('\n').map(line=>JSON.parse(line));
 assert.equal(entries.filter(e=>e.message?.role==='user').length,1);assert.equal(entries.filter(e=>e.message?.role==='toolResult').length,1);
 assert.equal(entries.filter(e=>e.message?.stopReason==='error').length,2,'raw error history remains durable');
 for(const context of f.contexts.slice(1)){assert.match(JSON.stringify(context),/ORIGINAL_TASK_ONCE/);assert.match(JSON.stringify(context),/COMPLETED_RESULT/);}
 assert.equal(f.session.messages.filter(m=>m.role==='custom').length,0,'no synthetic continuation instructions');
});

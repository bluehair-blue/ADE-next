import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createAgentSession,DefaultResourceLoader,SessionManager,SettingsManager,ModelRuntime} from '@earendil-works/pi-coding-agent';
import {InMemoryCredentialStore,createAssistantMessageEventStream} from '@earendil-works/pi-ai';
import {installRetryCommand,RETRY_HINT,RETRY_UNCERTAIN_HINT,RETRY_INSTRUCTION} from '../src/pi-retry.mjs';

function harness(session){
 const events={},notices=[],statuses=[];let command;
 const pi={registerCommand(name,options){assert.equal(name,'retry');command=options;},on(name,handler){events[name]=handler;}};
 const ctx={ui:{notify(text){notices.push(text);}}};
 installRetryCommand(pi,{getSession:()=>session,setStatus:text=>statuses.push({text})});
 return {command,events,notices,statuses,ctx};
}

test('manual retry rejects arguments, busy state, successful and aborted turns; latches duplicate commands',async()=>{
 const failure={role:'assistant',stopReason:'error',errorMessage:'429'};let calls=0,release;
 const session={isIdle:true,messages:[failure],sendCustomMessage:async()=>{calls++;await new Promise(resolve=>{release=resolve;});}};
 const h=harness(session),run=args=>h.command.handler(args,h.ctx);
 await run('extra');assert.equal(calls,0);
 session.isIdle=false;await run('');assert.equal(calls,0);session.isIdle=true;
 for(const stopReason of ['stop','aborted','toolUse']){session.messages=[{role:'assistant',stopReason}];await run('');}assert.equal(calls,0);
 session.messages=[failure];const pending=run('');await run('');assert.equal(calls,1);release();await pending;
 await run('');assert.equal(calls,1);
 h.events.agent_settled({},h.ctx);assert.equal(h.statuses.at(-1).text,RETRY_UNCERTAIN_HINT);
 session.messages=[{role:'user',content:'new work'}];h.events.agent_settled({},h.ctx);assert.equal(h.statuses.at(-1).text,undefined);
});

test('dispatch rejection does not automatically retry an uncertain request',async()=>{
 let calls=0;const session={isIdle:true,messages:[{role:'assistant',stopReason:'error'}],async sendCustomMessage(){calls++;throw Error('dispatch uncertain');}};
 const h=harness(session);await h.command.handler('',h.ctx);await h.command.handler('',h.ctx);
 assert.equal(calls,1);assert.match(h.notices[0],/dispatch uncertain/);
 assert.equal(h.statuses.at(-1).text,RETRY_UNCERTAIN_HINT);
});

test('real SDK retry preserves session, user instruction and completed tool result through repeated provider errors',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-retry-'));let session;
 t.after(()=>{session?.dispose();fs.rmSync(root,{recursive:true,force:true});});
 const runtime=await ModelRuntime.create({credentials:new InMemoryCredentialStore(),modelsPath:null,refreshOnCreate:false,allowModelNetwork:false});
 runtime.hasConfiguredAuth=()=>true;runtime.getAuth=async()=>({auth:{apiKey:'mock-only'}});
 const model=runtime.getModel('openai-codex','gpt-6-astra');
 const usage={input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}};
 const assistant=(stopReason,content=[],errorMessage)=>({role:'assistant',content,api:model.api,provider:model.provider,model:model.id,usage,stopReason,timestamp:Date.now(),...(errorMessage?{errorMessage}:{})});
 const manager=SessionManager.create(root,path.join(root,'sessions'));
 manager.appendMessage({role:'user',content:[{type:'text',text:'ORIGINAL_TASK_ONCE'}],timestamp:Date.now()});
 manager.appendMessage(assistant('toolUse',[{type:'toolCall',id:'completed-1',name:'completed_action',arguments:{}}]));
 manager.appendMessage({role:'toolResult',toolCallId:'completed-1',toolName:'completed_action',content:[{type:'text',text:'COMPLETED_RESULT'}],isError:false,timestamp:Date.now()});
 manager.appendMessage(assistant('error',[],'429 quota exhausted'));
 const original=fs.readFileSync(manager.getSessionFile(),'utf8'),sessionId=manager.getSessionId(),contexts=[];let calls=0;
 runtime.streamSimple=(_model,context)=>{
  contexts.push(structuredClone(context));calls++;const stream=createAssistantMessageEventStream();
  queueMicrotask(()=>{const message=calls===1?assistant('error',[],'503 unavailable'):assistant('stop',[{type:'text',text:'continued'}]);stream.push(message.stopReason==='error'?{type:'error',reason:'error',error:message}:{type:'done',reason:'stop',message});stream.end(message);});return stream;
 };
 const settingsManager=SettingsManager.inMemory({compaction:{enabled:false},retry:{enabled:false,provider:{maxRetries:0}}});
 const resourceLoader=new DefaultResourceLoader({cwd:root,agentDir:root,settingsManager,noContextFiles:true,noExtensions:true,noSkills:true,noPromptTemplates:true,noThemes:true,systemPrompt:'Test continuation.'});await resourceLoader.reload();
 ({session}=await createAgentSession({cwd:root,agentDir:root,modelRuntime:runtime,model,resourceLoader,settingsManager,sessionManager:manager,tools:[]}));
 const h=harness(session),events=[];session.subscribe(event=>events.push(event.type));
 assert.equal(calls,0,'registration never automatically retries');
 await h.command.handler('',h.ctx);assert.equal(calls,1);assert.equal(session.messages.at(-1).stopReason,'error');
 await h.command.handler('',h.ctx);assert.equal(calls,2);assert.equal(session.messages.at(-1).stopReason,'stop');
 await h.command.handler('',h.ctx);assert.equal(calls,2);
 assert.equal(manager.getSessionId(),sessionId);assert.ok(fs.readFileSync(manager.getSessionFile(),'utf8').startsWith(original));
 assert.equal(session.messages.filter(m=>m.role==='user').length,1);
 assert.equal(session.messages.filter(m=>m.role==='toolResult').length,1);
 assert.equal(session.messages.filter(m=>m.customType==='ade_retry').length,2);
 for(const context of contexts){const serialized=JSON.stringify(context);assert.match(serialized,/ORIGINAL_TASK_ONCE/);assert.match(serialized,/COMPLETED_RESULT/);assert.ok(serialized.includes(RETRY_INSTRUCTION));}
 assert.equal(events.filter(type=>type==='agent_start').length,2);assert.equal(events.filter(type=>type==='agent_settled').length,2);assert.ok(!events.includes('tool_execution_start'));
});

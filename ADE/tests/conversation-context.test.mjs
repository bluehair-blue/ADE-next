import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createAgentSession,DefaultResourceLoader,SessionManager,SettingsManager,ModelRuntime} from '@earendil-works/pi-coding-agent';
import {InMemoryCredentialStore,createAssistantMessageEventStream} from '@earendil-works/pi-ai';
import {createSessionRecall,auditCompactionRequests} from '../src/conversation-context.mjs';
import {createInboxTracker} from '../src/pi-host.mjs';

test('recall bounds serialized JSON including escapes and many records without losing text',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-recall-pages-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));const dir=path.join(root,'long-session-location-'.repeat(6));fs.mkdirSync(dir);const file=path.join(dir,'session.jsonl');
 const texts=['"\\\n\t\u0000'.repeat(200),...Array.from({length:120},(_,i)=>'short message '+i)];
 const records=[{message:{content:[null,{type:'tool_result'},{type:'tool_result',content:null},{type:'tool_result',content:{malformed:true}}]}},...texts.map(text=>({message:{role:'user',content:[{type:'text',text}]}}))];fs.writeFileSync(file,records.map(record=>JSON.stringify(record)).join('\n')+'\n');
 const tool=createSessionRecall({allowedRoot:root,getSessionFile:()=>file}),restored=new Map();let line=1,offset=0,pages=0;
 do{const output=await tool.execute('page',{line,offset,maxChars:256});assert.ok(output.content[0].text.length<=256);const page=JSON.parse(output.content[0].text);for(const entry of page.entries){const prior=restored.get(entry.line)||'';assert.equal(entry.offset,prior.length);restored.set(entry.line,prior+entry.text);}line=page.nextLine;offset=page.nextOffset;assert.ok(++pages<500);}while(line!==null);
 assert.deepEqual([...restored.values()],texts);assert.ok(pages>10);
});

test('inbox acknowledgement failure keeps suppression; success and session reset release IDs',()=>{
 const tracker=createInboxTracker(),message={id:'pending',text:'keep original'};assert.deepEqual(tracker.select([message]),[message]);const failedAttempt=tracker.begin();assert.deepEqual(failedAttempt,['pending']);
 assert.deepEqual(tracker.select([message]),[],'failed ack must not inject the same message twice');assert.deepEqual(tracker.begin(),failedAttempt,'retry retains pending IDs');tracker.acknowledge(failedAttempt);assert.deepEqual(tracker.size(),{accepted:0,pending:0});
 for(let i=0;i<10000;i++){tracker.select([{id:String(i)}]);tracker.acknowledge(tracker.begin());}assert.deepEqual(tracker.size(),{accepted:0,pending:0});tracker.select([message]);tracker.begin();tracker.clear();assert.deepEqual(tracker.size(),{accepted:0,pending:0});
});

test('application restores SDK compaction defaults without overriding token caches',()=>{
 const settings=SettingsManager.inMemory();assert.equal(settings.getCompactionEnabled(),true);assert.deepEqual(settings.getCompactionSettings(),{enabled:true,reserveTokens:16384,keepRecentTokens:20000});
 for(const file of ['worker.mjs','pi-host.mjs']){const source=fs.readFileSync(new URL('../src/'+file,import.meta.url),'utf8');assert.doesNotMatch(source,/compaction:\{enabled:false\}|cacheRetention\s*:|cacheControl\s*:/);assert.match(source,file==='worker.mjs'?/retry:retrySettingsFor\(config\.worker\.provider\)/:/retry:retrySettingsFor\(worker\.provider\)/);assert.match(source,/createSessionRecall/);}
});

test('native SDK compaction reduces projected context, appends originals and supports bounded recall',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-compaction-'));let session;t.after(()=>{session?.dispose();fs.rmSync(root,{recursive:true,force:true});});
 const runtime=await ModelRuntime.create({credentials:new InMemoryCredentialStore(),modelsPath:null,refreshOnCreate:false,allowModelNetwork:false});runtime.hasConfiguredAuth=()=>true;runtime.getAuth=async()=>({auth:{apiKey:'mock-only'}});
 const model=runtime.getModel('openai-codex','gpt-6-astra'),usage={input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}};
 const assistant=text=>({role:'assistant',content:[{type:'text',text}],api:model.api,provider:model.provider,model:model.id,usage,stopReason:'stop',timestamp:Date.now()});let calls=0,failSummary=false;const audit=[];
 runtime.streamSimple=(current,context,options)=>{calls++;const stream=createAssistantMessageEventStream();queueMicrotask(async()=>{await options.onPayload?.({model:current.id,context},current);const message=assistant('Goal: preserve ORIGINAL_DECISION and continue recent work. Next: finish the requested change.');if(failSummary)message.stopReason='length';stream.push({type:'done',reason:message.stopReason,message});stream.end(message);});return stream;};
 auditCompactionRequests(runtime,{isCompacting:()=>!!session?.isCompacting,onRequest:record=>audit.push(record)});
 const manager=SessionManager.create(root,path.join(root,'sessions'));
 for(let i=0;i<8;i++){manager.appendMessage({role:'user',content:[{type:'text',text:'ORIGINAL_DECISION-'+i+' '+('history '.repeat(1000))}],timestamp:Date.now()});manager.appendMessage(assistant('Preserved response '+i));}
 manager.appendMessage({role:'user',content:[{type:'text',text:'Recent task: finish the requested change.'}],timestamp:Date.now()});manager.appendMessage(assistant('Recent state: implementation in progress.'));
 const original=fs.readFileSync(manager.getSessionFile(),'utf8'),before=JSON.stringify(manager.buildSessionProjection().messages).length;
 const settingsManager=SettingsManager.inMemory({compaction:{keepRecentTokens:100,reserveTokens:100},retry:{enabled:false,provider:{maxRetries:0}}});
 const resourceLoader=new DefaultResourceLoader({cwd:root,agentDir:root,settingsManager,noContextFiles:true,noExtensions:true,noSkills:true,noPromptTemplates:true,noThemes:true,systemPrompt:'Explicit connection only.'});await resourceLoader.reload();
 ({session}=await createAgentSession({cwd:root,agentDir:root,modelRuntime:runtime,model,resourceLoader,settingsManager,sessionManager:manager,tools:[]}));
 failSummary=true;await assert.rejects(session.compact(),/incomplete|token cap/);assert.ok(fs.readFileSync(manager.getSessionFile(),'utf8').startsWith(original));assert.equal(manager.getEntries().filter(e=>e.type==='compaction').length,0);failSummary=false;
 await session.compact();const after=JSON.stringify(manager.buildSessionProjection().messages);assert.ok(after.length<before/2);assert.match(after,/ORIGINAL_DECISION|Recent/);assert.ok(fs.readFileSync(manager.getSessionFile(),'utf8').startsWith(original));assert.ok(manager.getEntries().some(e=>e.type==='compaction'));assert.ok(calls>0);assert.ok(audit.some(e=>e.payload));assert.doesNotMatch(JSON.stringify(audit),/mock-only/);
 const recall=createSessionRecall({allowedRoot:root,getSessionFile:()=>manager.getSessionFile()});const page=JSON.parse((await recall.execute('recall',{query:'ORIGINAL_DECISION-0',maxChars:256})).content[0].text);assert.match(page.entries[0].text,/ORIGINAL_DECISION-0/);assert.ok(JSON.stringify(page).length<=256);assert.equal(page.nextOffset,page.entries[0].text.length);
 const next=JSON.parse((await recall.execute('recall',{line:page.nextLine,offset:page.nextOffset,query:'ORIGINAL_DECISION-0',maxChars:256})).content[0].text);assert.equal(next.entries[0].offset,page.nextOffset);
});

test('recall rejects paths outside its own session root and excludes binary blocks',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-recall-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));const allowed=path.join(root,'owned');fs.mkdirSync(allowed);const outside=path.join(root,'outside.jsonl');fs.writeFileSync(outside,'{}\n');
 await assert.rejects(createSessionRecall({allowedRoot:allowed,getSessionFile:()=>outside}).execute('x',{}),/restricted/);
 const file=path.join(allowed,'session.jsonl');fs.writeFileSync(file,JSON.stringify({type:'message',message:{role:'user',content:[{type:'text',text:'Original instruction'},{type:'image',data:'BINARY_SENTINEL'}]}})+'\n');const result=await createSessionRecall({allowedRoot:allowed,getSessionFile:()=>file}).execute('x',{});assert.match(result.content[0].text,/Original instruction/);assert.doesNotMatch(result.content[0].text,/BINARY_SENTINEL/);
});

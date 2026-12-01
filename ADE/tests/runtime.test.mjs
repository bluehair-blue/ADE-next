import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createAgentSession,DefaultResourceLoader,SessionManager,SettingsManager,ModelRuntime} from '@earendil-works/pi-coding-agent';
import {createAssistantMessageEventStream,getSystemMessageText,InMemoryCredentialStore} from '@earendil-works/pi-ai';
import {createDebugLogger} from '../src/debug-log.mjs';
import {buildPrompt,redact} from '../src/prompt.mjs';
import {readClaudeSnapshot,runClaude} from '../src/claude-runtime.mjs';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';

test('all three target model descriptors exist without any account or network lookup',async()=>{
 const runtime=await ModelRuntime.create({credentials:new InMemoryCredentialStore(),modelsPath:null,refreshOnCreate:false,allowModelNetwork:false});
 for(const [provider,id,api] of [['openai-codex','gpt-6-astra','openai-codex-responses'],['anthropic','claude-opus-5-5','anthropic-messages'],['google-vertex','gemini-4-argon','google-vertex']]){
  const model=runtime.getModel(provider,id);assert.equal(model?.id,id);assert.equal(model.api,api);assert.ok(model.input.includes('text'));
 }
});

test('mock request contains only explicit prompt, user input and tool schema despite global/project sentinels',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-prompt-test-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const project=path.join(root,'project'),agentDir=path.join(root,'global');fs.mkdirSync(project);fs.mkdirSync(agentDir);
 for(const [dir,sentinel] of [[project,'PROJECT_SENTINEL_DO_NOT_LOAD'],[agentDir,'GLOBAL_SENTINEL_DO_NOT_LOAD']]){
  fs.writeFileSync(path.join(dir,'AGENTS.md'),sentinel);fs.writeFileSync(path.join(dir,'SYSTEM.md'),sentinel);fs.writeFileSync(path.join(dir,'APPEND_SYSTEM.md'),sentinel);
  fs.mkdirSync(path.join(dir,'skills'),{recursive:true});fs.writeFileSync(path.join(dir,'skills','SKILL.md'),'---\nname: unwanted\ndescription: '+sentinel+'\n---\n'+sentinel);
 }
 const prompt=buildPrompt({libraryRoot:root,project:{name:'Fixture',path:project},worker:{id:'worker-1',name:'GPT',role:'main'},peers:[]});
 const settingsManager=SettingsManager.inMemory({compaction:{enabled:false},retry:{enabled:false},telemetry:{enabled:false}});
 const logger=createDebugLogger({runtimeDir:path.join(root,'diagnostics'),component:'token-invariance'});t.after(async()=>{await logger.close();});let observed,requestCount=0;
 const loader=new DefaultResourceLoader({cwd:project,agentDir,settingsManager,noContextFiles:true,noExtensions:true,noSkills:true,noPromptTemplates:true,noThemes:true,systemPrompt:prompt,appendSystemPromptOverride:()=>[],agentsFilesOverride:()=>({agentsFiles:[]}),extensionFactories:[pi=>{
  pi.on('before_agent_start',()=>({systemPrompt:prompt}));
  pi.on('before_provider_request',e=>{const before=JSON.stringify(e.payload);logger.write('provider.request',{payload:e.payload});assert.equal(JSON.stringify(e.payload),before,'logging must never mutate provider payload');observed=redact(e.payload);});
 }]});await loader.reload();
 assert.deepEqual(loader.getAgentsFiles().agentsFiles,[]);assert.deepEqual(loader.getSkills().skills,[]);assert.deepEqual(loader.getAppendSystemPrompt(),[]);
 const runtime=await ModelRuntime.create({credentials:new InMemoryCredentialStore(),modelsPath:null,refreshOnCreate:false,allowModelNetwork:false});
 runtime.hasConfiguredAuth=()=>true;runtime.getAuth=async()=>({auth:{apiKey:'mock-only'}});
 runtime.streamSimple=(model,context,options)=>{
  requestCount++;const stream=createAssistantMessageEventStream();
  queueMicrotask(async()=>{await options.onPayload?.({model:model.id,messages:context.messages,tools:context.tools},model);
   const message={role:'assistant',content:[{type:'text',text:'mock complete'}],api:model.api,provider:model.provider,model:model.id,usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'stop',timestamp:Date.now()};
   stream.push({type:'done',reason:'stop',message});stream.end(message);
  });return stream;
 };
 const {session}=await createAgentSession({cwd:project,agentDir,modelRuntime:runtime,model:runtime.getModel('openai-codex','gpt-6-astra'),resourceLoader:loader,settingsManager,sessionManager:SessionManager.inMemory(project),tools:['read']});
 t.after(()=>session.dispose());await session.prompt('Explicit user request');
 for(let i=0;i<1000;i++)logger.write('output',{text:'LOG_SENTINEL_NEVER_MODEL_INPUT',i});await logger.flush();assert.equal(requestCount,1,'debug traffic cannot trigger another model request');
 const system=observed.messages.filter(m=>m.role==='system').map(getSystemMessageText).join('\n');assert.equal(system,prompt);
 const wire=JSON.stringify(observed);assert.doesNotMatch(wire,/LOG_SENTINEL_NEVER_MODEL_INPUT|PROJECT_SENTINEL_DO_NOT_LOAD|GLOBAL_SENTINEL_DO_NOT_LOAD|expert coding assistant operating inside pi/);
 assert.ok(observed.messages.flatMap(m=>m.toolsAdded??[]).some(t=>t.name==='read'&&t.description));assert.ok(observed.messages.some(m=>m.role==='user'));
 assert.equal(observed.headers,undefined);assert.doesNotMatch(wire,/mock-access|mock-only/);await logger.close();
});

test('worker audit subscribes to payload only and redaction removes authentication fields',()=>{
 const source=fs.readFileSync(new URL('../src/worker.mjs',import.meta.url),'utf8');
 assert.match(source,/before_provider_request/);assert.doesNotMatch(source,/before_provider_headers/);
 const value=redact({headers:{Authorization:'Bearer sensitive'},access_token:'secret',nested:{private_key:'secret'},payload:{model:'fixture'}});
 assert.equal(value.headers.Authorization,'[redacted]');assert.equal(value.access_token,'[redacted]');assert.equal(value.nested.private_key,'[redacted]');assert.equal(value.payload.model,'fixture');
});

test('official Claude snapshot audit retains actual prompt/tool schemas but omits account details',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-native-audit-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const project='E:\\Fixture\\Project',id='11111111-1111-1111-1111-111111111111';const dir=path.join(root,'projects',project.replace(/[^a-zA-Z0-9]/g,'-'));fs.mkdirSync(dir,{recursive:true});
 const entries=[{type:'attachment',attachment:{type:'prompt_snapshot',systemPrompt:['explicit prompt'],tools:[{name:'Write',schema:{type:'object'}}]}},{type:'attachment',attachment:{type:'session_context',context:{userEmail:'private@example.test'}},rendered:[{content:'private@example.test'}]},{type:'attachment',attachment:{type:'credential_org',organizationUuid:'private-org'}},{type:'attachment',attachment:{type:'environment'},rendered:[{content:'Native environment reminder'}]}];
 fs.writeFileSync(path.join(dir,id+'.jsonl'),entries.map(e=>JSON.stringify(e)).join('\n'));
 const audit=readClaudeSnapshot(project,id,{configDir:root});assert.equal(audit.snapshots[0].systemPrompt[0],'explicit prompt');assert.equal(audit.snapshots[0].tools[0].name,'Write');assert.match(JSON.stringify(audit),/Native environment reminder/);assert.doesNotMatch(JSON.stringify(audit),/private@example|private-org/);assert.equal(readClaudeSnapshot(project,'..'),null);
});

test('future Pi requests use visible native retry without hidden provider retries or task timeout',()=>{
 const source=fs.readFileSync(new URL('../src/worker.mjs',import.meta.url),'utf8');assert.match(source,/retry:retrySettingsFor\(config\.worker\.provider\)/);assert.match(fs.readFileSync(new URL('../src/provider-operation-policy.mjs',import.meta.url),'utf8'),/retryOptions:\{attempts:1\}/);assert.doesNotMatch(source,/AbortSignal\.timeout|httpOptions[^;]*timeout:/);assert.match(source,/provider_waiting/);
});

test('failed first native turn emits its resumable session before error and marks missing snapshot',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-native-failure-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));const events=[],sessionId='22222222-2222-2222-2222-222222222222';
 const spawnProcess=()=>{const child=new EventEmitter();Object.assign(child,{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),exitCode:0,killed:false});queueMicrotask(()=>{child.stdout.write(JSON.stringify({type:'system',subtype:'init',session_id:sessionId})+'\n');child.stdout.write(JSON.stringify({type:'result',session_id:sessionId,is_error:true,errors:['mock failure']})+'\n');});return child;};
 await assert.rejects(runClaude({worker:{id:'fixture',model:'claude-opus-5-5'},project:{path:root},promptText:'Fixture only',message:'Mock only',runtimeDir:root,onEvent:e=>events.push(e),spawnProcess}),/mock failure/);
 assert.ok(events.some(e=>e.type==='native_session'&&e.nativeSessionId===sessionId));const auditDir=path.join(root,'workers','fixture','requests');const audit=JSON.parse(fs.readFileSync(path.join(auditDir,fs.readdirSync(auditDir)[0])));assert.equal(audit.snapshotMissing,true);
 const logDir=path.join(root,'debug',new Date().toISOString().slice(0,10));const records=fs.readdirSync(logDir).filter(f=>f.endsWith('.jsonl')).flatMap(f=>fs.readFileSync(path.join(logDir,f),'utf8').trim().split('\n').map(JSON.parse));assert.ok(records.some(r=>r.event==='provider.request'&&r.data.payload.user==='Mock only'));assert.ok(records.some(r=>r.event==='native.stdout'&&r.data.session_id===sessionId));assert.ok(records.some(r=>r.event==='native.settled'&&r.data.error.stack.includes('mock failure')));assert.ok(records.some(r=>r.event==='bridge.closed'));assert.doesNotMatch(JSON.stringify(records),/ADE_CLAUDE_TOOL_TOKEN|Bearer /);
});

test('idle worker messages retain parent queue ownership and include delivery identifiers',()=>{
 const source=fs.readFileSync(new URL('../src/worker.mjs',import.meta.url),'utf8');assert.match(source,/if\(useNativeClaude\|\|!busy\|\|agy\?\.active\|\|claudeCli\?\.active\).*message_queued.*messageId:msg.messageId/);assert.match(source,/await session.steer\(msg.message\);event\('message_received',\{messageId:msg.messageId/);assert.doesNotMatch(source,/nativeInbox/);
});




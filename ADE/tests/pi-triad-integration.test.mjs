// 실제 ADE 서버, 실제 Pi 연결, 실제 Pi SDK 세션으로 협의 한 건을 끝까지 돌린다.
// 모델 응답과 의견 워커의 실행만 대본으로 바꿨다. 모델을 호출하지 않는다.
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
import {Workers} from '../src/workers.mjs';
import {listProviderModels} from '../src/model-runtime.mjs';
import {TRIAD_ENTRY,readTriadFile,writeTriadFile,triadFile} from '../src/pi-triad.mjs';
import {fixtureProjects} from './fixtures/workspace.mjs';

const flashSeat={provider:'gemini',model:'gemini-3.8-flash',thinkingLevel:'high'};

const models={gpt:[{id:'gpt-6-astra',thinkingLevels:['low','medium','high']}],gemini:[{id:'gemini-4-argon',thinkingLevels:['low','medium','high']},{id:'gemini-3.8-flash',thinkingLevels:['low','medium','high']}],claude:[{id:'claude-opus-5-5',thinkingLevels:['low','medium','high']}]};
const call=(name,args)=>({type:'toolCall',id:'call-'+Math.random().toString(36).slice(2),name,arguments:args});
const say=text=>({type:'text',text});

async function fixture(t,{script,triad=true,unavailable=[],failing=[]}={}){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-triad-host-'));fs.mkdirSync(path.join(root,'projects','fixture'),{recursive:true});const runtimeDir=path.join(root,'runtime');let app,monitor,host,turn=0;const runs=[],payloads=[];
 t.after(async()=>{await host?.runtime.session.abort();await host?.runtime.dispose();await host?.close();await monitor?.close();await app?.close();fs.rmSync(root,{recursive:true,force:true});});
 app=await createApp({projects:fixtureProjects(root),runtime:runtimeDir,port:0});
 app.workers.providers=['gpt','gemini','claude'].map(id=>({id,label:id.toUpperCase(),name:id.toUpperCase(),available:!unavailable.includes(id),reason:unavailable.includes(id)?'공식 클라이언트에서 로그인을 갱신해 주세요.':'',model:models[id][0].id}));
 app.workers.refresh=async()=>app.workers.providers;app.workers.loadModels=async()=>Object.entries(models).map(([id,list])=>({id,models:list}));
 // 의견 워커는 모델 대신 정해 둔 답으로 끝난다. 나머지 기록과 상태 변경은 서버의 원래 경로를 탄다.
 app.workers.run=async(id,message,{runId,taskId}={})=>{const w=app.workers.get(id);runs.push({id,message,runId,taskId,provider:w.provider,model:w.model,thinkingLevel:w.thinkingLevel});app.workers.update(w,{status:'starting',output:'',error:null,runId,taskId});app.store.event('user_message',{workerId:w.id,projectId:w.projectId,runId,taskId,text:message});setImmediate(()=>{app.workers.applyExecutionEvent(w,{},{type:'run_started',runId});if(failing.includes(w.provider))app.workers.applyExecutionEvent(w,{reject(){}},{type:'run_failed',runId,error:w.provider+' 응답 실패'});else app.workers.applyExecutionEvent(w,{},{type:'run_finished',runId,text:w.provider+' 의견: 안 A'});});return w;};
 const modelRuntime=await ModelRuntime.create({credentials:new InMemoryCredentialStore(),modelsPath:null,refreshOnCreate:false,allowModelNetwork:false});modelRuntime.hasConfiguredAuth=()=>true;modelRuntime.getAuth=async()=>({auth:{apiKey:'mock'}});
 modelRuntime.streamSimple=(model,context,options)=>{const stream=createAssistantMessageEventStream(),content=script[turn++]??[say('대본 끝')];queueMicrotask(async()=>{payloads.push(context);await options.onPayload?.({model:model.id,messages:context.messages},model);const toolUse=content.some(part=>part.type==='toolCall');const message={role:'assistant',content,api:model.api,provider:model.provider,model:model.id,usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:toolUse?'toolUse':'stop',timestamp:Date.now()};stream.push({type:'done',reason:toolUse?'toolUse':'stop',message});stream.end(message);});return stream;};
 // triad가 null이면 Pi를 그냥 연 것과 같다(설정 파일과 세션 기록을 따른다). 다시 부르면 Pi를 닫았다 여는 것과 같다.
 const open=async({triad:mode=null,freshSession=false}={})=>{if(host){await host.runtime.dispose();await host.close();await monitor.close();}
  monitor=await connectPiMonitor({runtimeDir,server:app.url,projectId:app.library.list()[0].id,provider:'gpt',model:'gpt-6-astra',onCommand:message=>host?.command(message)});
  host=await createPiHost({monitor,runtimeDir,freshSession,...(mode===null?{}:{triad:mode}),modelRuntimeFactory:async()=>({modelRuntime,getModel:()=>modelRuntime.getModel('openai-codex','gpt-6-astra')})});await host.runtime.session.bindExtensions({});};
 await open({triad});
 const settle=async()=>{const deadline=Date.now()+5000;while(Date.now()<deadline){await monitor.flush();if(app.workers.get(monitor.workerId).status==='completed')return;await new Promise(resolve=>setTimeout(resolve,10));}assert.fail('director run did not complete: '+app.workers.get(monitor.workerId).status);};
 const history=()=>app.store.history({projectId:monitor.project.id,persisted:true});
 const triadEvents=()=>history().filter(e=>e.type==='triad');
 // 지시나 명령을 Pi 콘솔에 입력한 것처럼 보낸다.
 const type=async text=>{await host.runtime.session.prompt(text);await monitor.flush();};
 return {app,get monitor(){return monitor;},get host(){return host;},runtimeDir,runs,payloads,settle,history,triadEvents,open,type,phases:()=>triadEvents().map(e=>e.phase),get turns(){return turn;},toolResults:()=>host.runtime.session.messages.filter(m=>m.role==='toolResult')};
}

test('one Pi console instruction runs a three-model consultation to the end and every step reaches ADE',async t=>{
 const f=await fixture(t,{script:[
  [call('consult_models',{agenda:'캐시를 메모리에 둘지 디스크에 둘지',purpose:'캐시 저장 위치를 정한다',context:'src/cache.mjs',opinions:[{provider:'gemini',model:'gemini-3.8-flash',thinkingLevel:'high',attention:'high'}]})],
  [call('conclude_consultation',{decision:'디스크에 둔다',basis:'두 의견이 안 A로 일치'})],
  [say('디스크 캐시로 결정했습니다. Gemini와 Claude가 의견을 냈습니다.')],
 ]});
 await f.host.runtime.session.prompt('캐시 구조를 정해 줘');await f.settle();
 assert.equal(f.turns,3);
 assert.deepEqual(f.phases(),['started','agenda','round_started','round_finished','decided','finished']);
 const events=f.triadEvents(),main=f.app.workers.get(f.monitor.workerId);
 assert.equal(new Set(events.map(e=>e.triadId)).size,1);assert.ok(events.every(e=>e.workerId===main.id&&e.runId===main.runId),'every step belongs to the director run');
 assert.deepEqual(events[0].director,{provider:'gpt',model:'gpt-6-astra',thinkingLevel:'medium'});
 // 의견 워커 둘이 고른 모델과 추론 수준으로 실행됐고, 실제 값이 이벤트에 있다.
 assert.deepEqual(f.runs.map(run=>[run.provider,run.model,run.thinkingLevel]),[['gemini','gemini-3.8-flash','high'],['claude','claude-opus-5-5','medium']]);
 const finishedRound=events.find(e=>e.phase==='round_finished');
 assert.deepEqual(finishedRound.opinions.map(o=>[o.provider,o.model,o.thinkingLevel,o.attention,o.status]),[['gemini','gemini-3.8-flash','high','high','completed'],['claude','claude-opus-5-5','medium','normal','completed']]);
 assert.equal(events.find(e=>e.phase==='decided').decision,'디스크에 둔다');
 const done=events.at(-1);assert.equal(done.consulted,true);assert.equal(done.opinionsUsed,2);assert.equal(done.opinionsFailed,0);
 const history=f.history();
 assert.deepEqual(history.filter(e=>e.type==='purpose').map(e=>e.purpose),['캐시 저장 위치를 정한다']);
 // 모든 작업에 주목도, 실제 모델·추론 수준, 상위 지시, 협의 묶음이 기록된다.
 const tasks=f.app.store.state.tasks;assert.equal(tasks.length,2);
 assert.deepEqual(tasks.map(task=>[task.kind,task.attention,task.model,task.thinkingLevel,task.parentRunId,task.triad.round,task.triad.seat,task.status]),[['opinion','high','gemini-3.8-flash','high',main.runId,1,1,'completed'],['opinion','normal','claude-opus-5-5','medium',main.runId,1,2,'completed']]);
 assert.ok(tasks.every(task=>task.triad.id===events[0].triadId));
 const statuses=history.filter(e=>e.type==='task_status');assert.ok(statuses.length>0&&statuses.every(e=>e.task.attention&&e.task.status&&e.task.instruction===undefined&&e.task.output===undefined),'status events carry state only');
 // 디렉터가 받은 결과에 두 의견 원문이 있다.
 const opinions=JSON.parse(f.toolResults()[0].content[0].text);assert.equal(opinions.dispatched,true);assert.deepEqual(opinions.opinions.map(o=>o.opinion),['gemini 의견: 안 A','claude 의견: 안 A']);
 // 같은 지시의 중복 실행이 없다: 디렉터 실행 1건, 의견 워커 실행 2건.
 assert.equal(history.filter(e=>e.type==='run_started'&&e.workerId===main.id).length,1);assert.equal(history.filter(e=>e.type==='user_message'&&e.workerId===main.id).length,1);assert.equal(f.runs.length,2);assert.equal(new Set(f.runs.map(run=>run.taskId)).size,2);
 const sent=JSON.stringify(f.payloads[0]);assert.match(sent,/Consultation mode is ON/);assert.match(sent,/Attention: every delegated task/);assert.match(sent,/conclude_consultation/);
 assert.equal(f.host.closeReason(),'');
 // 서버의 세션 목록: 지시 1건 아래에 의견 2건. 목적은 디렉터가 정한 문장, 의견의 목적은 안건이다(3단계).
 const sessions=f.app.sessions.list({projectId:f.monitor.project.id}),instruction=sessions.find(session=>session.kind==='instruction'),children=sessions.filter(session=>session.kind==='opinion');
 assert.equal(sessions.length,3);assert.deepEqual([instruction.id,instruction.purpose,instruction.purposeSource,instruction.status],['run:'+main.id+':'+main.runId,'캐시 저장 위치를 정한다','director','completed']);
 assert.deepEqual([instruction.consultation.decided,instruction.consultation.round,instruction.consultation.opinions,instruction.consultation.phase],[true,1,2,'finished']);assert.match(instruction.lastResponse,/디스크 캐시로 결정/);
 assert.deepEqual(children.map(session=>[session.parentId,session.purpose,session.attention,session.model,session.thinkingLevel,session.status]),[[instruction.id,'캐시를 메모리에 둘지 디스크에 둘지','high','gemini-3.8-flash','high','completed'],[instruction.id,'캐시를 메모리에 둘지 디스크에 둘지','normal','claude-opus-5-5','medium','completed']]);
});

test('a director that answers without consulting is continued once, and a failed opinion does not stop the run',async t=>{
 const f=await fixture(t,{failing:['gemini'],script:[
  [say('바로 답하겠습니다.')],
  [call('consult_models',{agenda:'어느 안이 맞는지'})],
  [say('Claude 의견으로 결정했습니다. Gemini는 응답 실패로 빠졌습니다.')],
 ]});
 await f.host.runtime.session.prompt('안을 골라 줘');await f.settle();
 assert.equal(f.turns,3);
 assert.deepEqual(f.phases(),['started','reminded','agenda','round_started','round_finished','decided','finished']);
 const events=f.triadEvents(),round=events.find(e=>e.phase==='round_finished');
 assert.deepEqual(round.opinions.map(o=>[o.provider,o.status,o.error]),[['gemini','failed','gemini 응답 실패'],['claude','completed',null]]);assert.equal(round.failed,1);
 const decided=events.find(e=>e.phase==='decided');assert.equal(decided.implicit,true);assert.match(decided.decision,/Claude 의견으로 결정/);assert.equal(decided.opinionsUsed,1);assert.equal(decided.opinionsFailed,1);
 assert.equal(f.history().filter(e=>e.type==='run_finished'&&e.workerId===f.monitor.workerId).length,1,'the reminder continues the same run');
 const result=JSON.parse(f.toolResults()[0].content[0].text);assert.match(result.guidance,/state which model failed/);
});

test('an unconnected model chosen by the director creates no worker, and an unconnected default seat is left out with its reason',async t=>{
 const f=await fixture(t,{unavailable:['claude'],script:[
  [call('consult_models',{agenda:'어느 안이 맞는지',opinions:[{provider:'gemini'},{provider:'claude'}]})],
  [call('consult_models',{agenda:'어느 안이 맞는지',opinions:[{provider:'gemini',model:'gemini-none'}]})],
  [call('consult_models',{agenda:'어느 안이 맞는지'})],
  [say('Gemini 의견으로 결정했습니다. Claude는 로그인이 필요해 참여하지 못했습니다.')],
 ]});
 const workersBefore=f.app.store.state.workers.length;
 await f.host.runtime.session.prompt('안을 골라 줘');await f.settle();
 const results=f.toolResults().map(m=>JSON.parse(m.content[0].text));
 assert.equal(results[0].dispatched,false);assert.match(results[0].reason,/CLAUDE 연결이 확인되지 않았습니다 · 공식 클라이언트/);
 assert.equal(results[1].dispatched,false);assert.match(results[1].reason,/연결된 모델이 아닙니다: gemini-none/);
 assert.equal(results[2].dispatched,true);assert.equal(results[2].round,1,'refusals use no round');assert.deepEqual(results[2].opinions.map(o=>o.provider),['gemini']);assert.deepEqual(results[2].unavailable.map(u=>u.provider),['claude']);
 assert.deepEqual(f.phases(),['started','agenda','blocked','blocked','round_started','round_finished','decided','finished']);
 assert.deepEqual(f.runs.map(run=>run.provider),['gemini']);assert.equal(f.app.store.state.workers.length,workersBefore+1,'only the one connected opinion worker exists');
 assert.equal(f.app.store.state.tasks.length,1);
});

test('without the consultation switch the Pi host keeps its previous behaviour',async t=>{
 const f=await fixture(t,{triad:false,script:[[say('혼자 처리했습니다.')]]});
 await f.host.runtime.session.prompt('간단한 질문');await f.settle();
 assert.equal(f.turns,1);assert.deepEqual(f.phases(),[]);assert.equal(f.runs.length,0);assert.equal(f.app.store.state.tasks.length,0);
 // 모델에 보낸 프롬프트와 도구 선언 어디에도 협의 도구가 없고, 주목도 도구와 기준은 있다.
 const sent=JSON.stringify(f.payloads[0]);assert.equal(/Consultation mode is ON|consult_models|conclude_consultation/.test(sent),false);
 assert.match(sent,/delegate_tasks/);assert.match(sent,/set_task_attention/);assert.match(sent,/Attention: every delegated task/);
 assert.equal(f.history().some(e=>e.type==='triad'||e.type==='purpose'),false);
});

// 모델에 알린 도구는 대화의 시스템 메시지에 더한 것과 뺀 것으로 실려 간다. 그 요청 시점에 켜져 있는 도구를 계산한다.
const nameOf=tool=>typeof tool==='string'?tool:tool?.name;
function declares(payload,name){const active=new Set();for(const message of payload.messages)if(message.role==='system'){for(const tool of message.toolsAdded??[])active.add(nameOf(tool));for(const tool of message.toolsRemoved??[])active.delete(nameOf(tool));}assert.ok(active.has('delegate_tasks'),'tool declarations were read');return active.has(name);}
// 그 요청에 적용된 시스템 프롬프트(마지막 시스템 메시지의 글).
const promptOf=payload=>JSON.stringify(payload.messages.filter(message=>message.role==='system'&&message.content).at(-1)?.content??'');

test('/triad switches consultation from the next instruction: off creates no worker, once covers exactly one instruction',async t=>{
 const consult=[call('consult_models',{agenda:'어느 안이 맞는지'})];
 const f=await fixture(t,{triad:null,script:[[say('혼자 처리 1')],consult,[say('협의로 결정')],[say('혼자 처리 2')],consult,[say('한 번만 협의')],[say('혼자 처리 3')]]});
 assert.deepEqual(f.host.triadSettings,{mode:'off',seats:[null,null],source:'default'},'a plain Pi starts with consultation off');
 await f.type('첫 지시');assert.equal(f.turns,1);assert.equal(f.runs.length,0);assert.deepEqual(f.phases(),[]);assert.equal(declares(f.payloads[0],'consult_models'),false);
 // Pi 콘솔의 협의 상태는 ADE 서버에도 전해져 관제 화면 머리말에 보인다(4단계).
 assert.deepEqual(f.app.workers.get(f.monitor.workerId).triad,{mode:'off',models:false});
 await f.type('/triad');assert.equal(f.host.triadSettings.mode,'on');assert.equal(f.turns,1,'the command itself is not sent to the model');
 assert.deepEqual(f.app.workers.get(f.monitor.workerId).triad,{mode:'on',models:false});assert.ok(f.history().some(e=>e.type==='triad_mode'&&e.mode==='on'));
 await f.type('둘째 지시');assert.equal(f.turns,3);assert.equal(f.runs.length,2);assert.equal(declares(f.payloads[1],'consult_models'),true);assert.match(JSON.stringify(f.payloads[1]),/Consultation mode is ON/);
 assert.deepEqual(f.phases(),['started','agenda','round_started','round_finished','decided','finished']);
 await f.type('/triad off');await f.type('셋째 지시');
 assert.equal(f.turns,4);assert.equal(f.runs.length,2,'an instruction given while off starts no worker');assert.equal(f.app.store.state.tasks.length,2);
 assert.equal(declares(f.payloads[3],'consult_models'),false);assert.equal(/Consultation mode is ON/.test(promptOf(f.payloads[3])),false);assert.equal(f.phases().length,6);
 await f.type('/triad once');assert.equal(f.host.triadSettings.mode,'once');
 await f.type('넷째 지시');assert.equal(f.turns,6);assert.equal(f.runs.length,4);assert.equal(f.phases().filter(phase=>phase==='finished').length,2);
 assert.equal(f.host.triadSettings.mode,'off','once switches itself off after that instruction');
 await f.type('다섯째 지시');assert.equal(f.turns,7);assert.equal(f.runs.length,4);assert.equal(declares(f.payloads[6],'consult_models'),false);
 const main=f.monitor.workerId,history=f.history();
 assert.equal(history.filter(e=>e.type==='run_started'&&e.workerId===main).length,5);assert.equal(history.filter(e=>e.type==='user_message'&&e.workerId===main).length,5,'commands are not recorded as instructions');
});

test('models chosen with /triad models are used as they are, and the state survives /resume and a Pi restart',async t=>{
 const asked=[call('consult_models',{agenda:'어느 안이 맞는지',opinions:[{provider:'claude',thinkingLevel:'low'},{provider:'claude',thinkingLevel:'low'}]})];
 const f=await fixture(t,{triad:null,script:[asked,[say('결정 1')],asked,[say('결정 2')],asked,[say('결정 3')]]});
 await f.type('/triad on');await f.type('/triad models 1 gemini/gemini-3.8-flash:high');await f.type('/triad models 2 gemini-none');
 assert.deepEqual(f.host.triadSettings.seats,[flashSeat,null],'a model that is not connected is not accepted');
 await f.type('첫 지시');
 assert.deepEqual(f.runs.map(run=>[run.provider,run.model,run.thinkingLevel]),[['gemini','gemini-3.8-flash','high'],['claude','claude-opus-5-5','low']],'seat 1 is the user choice, seat 2 the director choice');
 assert.deepEqual(f.triadEvents().find(e=>e.phase==='round_started').seats.map(seat=>seat.source),['user','director']);
 // 설정 파일과 세션 파일 양쪽에 남는다.
 const file=triadFile(f.runtimeDir);assert.deepEqual(readTriadFile(file),{mode:'on',seats:[flashSeat,null]});
 const sessionFile=f.host.runtime.session.sessionManager.getSessionFile();assert.ok(fs.readFileSync(sessionFile,'utf8').includes(TRIAD_ENTRY));
 // 다른 Pi 창이 설정 파일을 꺼짐으로 바꿔도, 이 대화를 이어 열면 대화에 남은 값이 돌아온다.
 writeTriadFile(file,{mode:'off',seats:[null,null]});
 await f.open();assert.equal(f.host.runtime.session.sessionManager.getSessionFile(),sessionFile,'the same conversation was reopened');
 assert.deepEqual(f.host.triadSettings,{mode:'on',seats:[flashSeat,null],source:'session'});
 await f.type('이어 연 뒤 지시');assert.deepEqual(f.runs.slice(2).map(run=>[run.provider,run.model,run.thinkingLevel]),[['gemini','gemini-3.8-flash','high'],['claude','claude-opus-5-5','low']]);
 // "디렉터가 정함"으로 되돌리면 디렉터가 고른 값이 쓰인다. 이 변경도 파일에 남는다.
 await f.type('/triad models 1 auto');await f.type('되돌린 뒤 지시');
 assert.deepEqual(f.runs.slice(4).map(run=>[run.provider,run.thinkingLevel]),[['claude','low'],['claude','low']]);assert.notEqual(f.runs[4].id,f.runs[5].id);
 assert.deepEqual(readTriadFile(file),{mode:'on',seats:[null,null]});
 // Pi를 다시 열어 새 대화를 시작하면 설정 파일의 값으로 시작한다.
 await f.open({freshSession:true});assert.notEqual(f.host.runtime.session.sessionManager.getSessionFile(),sessionFile);
 assert.deepEqual(f.host.triadSettings,{mode:'on',seats:[null,null],source:'file'});
 // 여는 쪽이 정한 값(triad 인자나 ADE_TRIAD)은 이어 여는 대화의 기록보다 앞선다.
 await f.open({triad:'off'});assert.deepEqual(f.host.triadSettings,{mode:'off',seats:[null,null],source:'launch'});
});

test('connected providers and their models come from one catalogue, read once',async()=>{
 let loads=0;const store={state:{workers:[]},save(){},event(){}};
 const workers=new Workers({store,library:{},artifacts:{},runtimeDir:os.tmpdir(),loadModels:async()=>{loads++;return [{id:'gpt',models:models.gpt},{id:'gemini',models:models.gemini}];}});
 workers.refresh=async()=>(workers.providers=[{id:'gpt',label:'GPT',name:'GPT',available:true,model:'gpt-6-astra',reason:''},{id:'claude',label:'Claude',name:'Claude',available:false,model:'claude-opus-5-5',reason:'연결된 자격증명이 없습니다.'}]);
 const first=await workers.catalog();await workers.catalog();assert.equal(loads,1);
 assert.deepEqual(first,[{id:'gpt',label:'GPT',available:true,reason:'',defaultModel:'gpt-6-astra',models:models.gpt},{id:'claude',label:'Claude',available:false,reason:'연결된 자격증명이 없습니다.',defaultModel:'claude-opus-5-5',models:null}]);
 const listed=await listProviderModels({runtimeFactory:async()=>({providers:[{id:'gemini',label:'Gemini',provider:'google-vertex',model:'gemini-4-argon',available:true,transport:'pi-provider-api'}],modelRuntime:{getAvailable:async provider=>provider==='google-vertex'?[{id:'gemini-4-argon',name:'Gemini 4 Argon',reasoning:true}]:[]},close(){}})});
 assert.equal(listed[0].id,'gemini');assert.equal(listed[0].defaultModel,'gemini-4-argon');assert.equal(listed[0].available,true);assert.equal(listed[0].models[0].id,'gemini-4-argon');assert.ok(Array.isArray(listed[0].models[0].thinkingLevels));
});

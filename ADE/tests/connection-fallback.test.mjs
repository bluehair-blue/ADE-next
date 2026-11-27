// 연결 전환: 고른 연결이 혼잡이나 서버 오류로 답을 시작하지 못하면, 같은 모델을 가진 등록된 다른 연결(공급자)로 같은 요청이 나가는지.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createAssistantMessageEventStream} from '@earendil-works/pi-ai';
import {applyConnectionFallback,connectionLabel,connectionRoute,MAX_CONNECTIONS,READY_TTL_MS} from '../src/connection-fallback.mjs';
import {applyCopilotFirst,COPILOT_IMAGE_CHARS} from '../src/copilot-route.mjs';
import {createRouteBook,routeStatsFile} from '../src/vertex-routes.mjs';
import {createRuntime,connectionReadyFor} from '../src/model-runtime.mjs';

const tempRuntime=t=>{const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ade-connection-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;};
const message=(model,extra={})=>({role:'assistant',content:[],api:model.api,provider:model.provider,model:model.id,usage:{},stopReason:'stop',timestamp:Date.now(),...extra});
const failed=(model,errorMessage,stopReason='error')=>({type:'error',reason:stopReason,error:message(model,{stopReason,errorMessage})});
const said=model=>[{type:'text_delta',delta:'ok'},{type:'done',reason:'stop',message:message(model)}];
// 시작 알림 뒤에 준 이벤트를 차례로 내는 응답.
const play=(model,events)=>{const stream=createAssistantMessageEventStream();queueMicrotask(()=>{stream.push({type:'start',partial:message(model)});for(const event of events)stream.push(event);stream.end();});return stream;};
const collect=async stream=>{const events=[];for await(const event of stream)events.push(event);return events;};
// 실제 응답에서 본 오류 글의 꼴.
const BUSY_429='{"error":{"message":"Resource exhausted. Please try again later.","code":429,"status":"RESOURCE_EXHAUSTED"}}';
const OVERLOADED='529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}';
const BAD_REQUEST='{"error":{"message":"Invalid JSON payload received.","code":400,"status":"INVALID_ARGUMENT"}}';
const BAD_KEY='401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}';

// 실제 Pi 카탈로그의 모델 정보를 쓰고, 전송만 대본으로 바꾼다. registered: 쓸 수 있다고 볼 공급자들. answers: 공급자 → 오류 글(실패), 이벤트 배열, 없으면 정상 답.
async function scripted(t,{registered=[],answers={},routeBook,ready}={}){
 const root=tempRuntime(t),real=await createRuntime({runtimeDir:root});t.after(()=>real.close());
 const sent=[],events=[],asked=[],clock={at:Date.now()};
 routeBook??=createRouteBook({now:()=>clock.at});
 const runtime={getModels:provider=>provider?real.modelRuntime.getModels(provider):real.modelRuntime.getModels(),streamSimple(model,context,options){
  sent.push({provider:model.provider,id:model.id,options});
  let answer=answers[model.provider];if(typeof answer==='function')answer=answer(model,options);
  return Object.assign(play(model,typeof answer==='string'?[failed(model,answer)]:answer??said(model)),{untouched:true});
 }};
 t.after(applyConnectionFallback(runtime,{book:routeBook,ready:ready??(async model=>{asked.push(model.provider);return registered.includes(model.provider);}),onEvent:event=>events.push(event),now:()=>clock.at}));
 return {runtime,sent,events,asked,answers,registered,clock,routeBook,model:(provider,id)=>real.modelRuntime.getModel(provider,id),providers:()=>sent.map(call=>call.provider)};
}
// 기록은 답을 다 내보낸 뒤에 적는다. 기록부를 보기 전에 한 박자 기다린다.
const settled=()=>new Promise(resolve=>setImmediate(resolve));
const rows=(routeBook,model)=>routeBook.snapshot().models[model].routes.map(({id,ok,fail,failure})=>({id,ok,fail,failure})).sort((a,b)=>a.id.localeCompare(b.id));

test('a busy connection hands the same request to another registered connection with the same model, the caller sees only the answer, and the busy one is skipped until its hold ends',async t=>{
 const {runtime,sent,events,answers,clock,routeBook,model,providers}=await scripted(t,{registered:['google'],answers:{'google-vertex':BUSY_429}});
 const vertex=model('google-vertex','gemini-4-carbon'),studio=model('google','gemini-4-carbon');
 const seen=await collect(runtime.streamSimple(vertex,{messages:[]},{apiKey:'vertex-secret',headers:{'x-private':'1'},env:{GOOGLE_CLOUD_PROJECT:'private-project'},maxTokens:vertex.maxTokens,reasoning:'medium',sessionId:'s1'}));
 assert.deepEqual(seen.map(event=>event.type),['start','text_delta','done']);assert.equal(seen[0].partial.provider,'google','nothing of the failed attempt reaches the caller');
 assert.deepEqual(providers(),['google-vertex','google']);
 // 다른 공급자에는 처음 연결의 인증 값을 넘기지 않고, 한도는 그 모델에 맞춘다.
 const {apiKey,headers,env,maxTokens,reasoning,sessionId,onPayload}=sent[1].options;
 assert.deepEqual({apiKey,headers,env,maxTokens,reasoning,sessionId},{apiKey:undefined,headers:undefined,env:undefined,maxTokens:studio.maxTokens,reasoning:'medium',sessionId:'s1'});assert.ok(studio.maxTokens<vertex.maxTokens);
 // Gemini로 가는 요청은 다른 연결이 만든 도구 호출에 서명 생략 값을 붙인다.
 const payload={contents:[{role:'model',parts:[{functionCall:{name:'read',args:{}}}]}]};onPayload(payload);assert.equal(typeof payload.contents[0].parts[0].thoughtSignature,'string');
 assert.deepEqual(events,[{type:'provider_connection',phase:'switch',requested:'google-vertex/gemini-4-carbon',from:'google-vertex',via:'google',model:'gemini-4-carbon',reason:'capacity',switched:true},{type:'provider_connection',phase:'served',requested:'google-vertex/gemini-4-carbon',via:'google',model:'gemini-4-carbon',switched:true}]);await settled();
 assert.equal(connectionLabel(events[0]),'연결 전환 · google');
 assert.deepEqual(rows(routeBook,'gemini-4-carbon'),[{id:'api@google',ok:1,fail:0,failure:null},{id:'api@google-vertex',ok:0,fail:1,failure:'capacity'}]);
 assert.doesNotMatch(JSON.stringify(events)+JSON.stringify(routeBook.snapshot()),/vertex-secret|private-project|x-private/);
 // 미뤄 둔 동안에는 처음부터 다른 연결로 가고, 미룸이 끝나면 고른 연결부터 다시 보낸다.
 delete answers['google-vertex'];
 await runtime.streamSimple(vertex,{messages:[]},{}).result();assert.deepEqual(providers().slice(2),['google']);await settled();
 clock.at+=3*60_000;
 await runtime.streamSimple(vertex,{messages:[]},{}).result();assert.deepEqual(providers().slice(3),['google-vertex']);
 assert.deepEqual(events.at(-1),{type:'provider_connection',phase:'served',requested:'google-vertex/gemini-4-carbon',via:'google-vertex',model:'gemini-4-carbon',switched:false});
});

test('with no other registered connection nothing changes: the error comes back as it is, no record is kept, and once that is known the request is not even wrapped',async t=>{
 const root=tempRuntime(t),file=routeStatsFile(root);
 const {runtime,events,asked,clock,registered,model,providers}=await scripted(t,{answers:{'google-vertex':BUSY_429},routeBook:createRouteBook({file})});
 const vertex=model('google-vertex','gemini-4-carbon');
 const seen=await collect(runtime.streamSimple(vertex,{messages:[]},{}));
 assert.deepEqual(seen.map(event=>event.type),['start','error']);assert.equal(seen[1].error.errorMessage,BUSY_429);
 assert.deepEqual(providers(),['google-vertex']);assert.deepEqual(events,[]);assert.equal(fs.existsSync(file),false);
 // 쓸 수 있는 다른 연결이 없다고 확인된 뒤에는 Pi의 스트림을 그대로 돌려준다.
 const checks=asked.length;
 assert.equal(runtime.streamSimple(vertex,{messages:[]},{}).untouched,true);assert.equal(asked.length,checks,'the answer is remembered');
 // 나중에 키를 등록하면 다시 확인할 때 후보가 된다.
 registered.push('google');clock.at+=READY_TTL_MS+1;
 assert.equal((await runtime.streamSimple(vertex,{messages:[]},{}).result()).provider,'google');
});

test('a request problem is never moved, an answer that already began is never moved, cancellation passes through, and Copilot requests are left to the Copilot rule',async t=>{
 const {runtime,answers,model,providers,sent}=await scripted(t,{registered:['google','opencode'],answers:{'google-vertex':BAD_REQUEST}});
 const vertex=model('google-vertex','gemini-4-carbon');
 assert.equal((await runtime.streamSimple(vertex,{messages:[]},{}).result()).errorMessage,BAD_REQUEST);
 answers['google-vertex']=[{type:'thinking_start',contentIndex:0,partial:message(vertex)},failed(vertex,BUSY_429)];
 assert.deepEqual((await collect(runtime.streamSimple(vertex,{messages:[]},{}))).map(event=>event.type),['start','thinking_start','error']);
 answers['google-vertex']=[failed(vertex,'Request was aborted','aborted')];
 assert.equal((await runtime.streamSimple(vertex,{messages:[]},{}).result()).stopReason,'aborted');
 assert.deepEqual(providers(),['google-vertex','google-vertex','google-vertex']);
 const copilot=model('github-copilot','gemini-4-carbon');answers['github-copilot']=BUSY_429;
 assert.equal(runtime.streamSimple(copilot,{messages:[]},{}).untouched,true);assert.deepEqual(sent.at(-1).provider,'github-copilot');assert.equal(sent.length,4);
});

test('errors of the other connections stay hidden and a connection that just failed is not knocked on again: when all fail the caller gets the error of the chosen connection',async t=>{
 const {runtime,events,routeBook,model,providers}=await scripted(t,{registered:['cloudflare-ai-gateway','opencode','radius'],answers:{anthropic:OVERLOADED,'cloudflare-ai-gateway':BAD_KEY,opencode:'503 Service Unavailable',radius:BUSY_429}});
 const claude=model('anthropic','claude-opus-5-5');
 const seen=await collect(runtime.streamSimple(claude,{messages:[]},{}));
 assert.deepEqual(seen.map(event=>event.type),['start','error']);assert.equal(seen[1].error.errorMessage,OVERLOADED);assert.equal(seen[1].error.provider,'anthropic');
 assert.equal(providers().length,MAX_CONNECTIONS);assert.deepEqual(providers(),['anthropic','cloudflare-ai-gateway','opencode']);
 await settled();assert.deepEqual(rows(routeBook,'claude-opus-5-5').map(({id,failure})=>({id,failure})),[{id:'api@anthropic',failure:'server'},{id:'api@cloudflare-ai-gateway',failure:'refused'},{id:'api@opencode',failure:'server'}]);
 assert.deepEqual(events.map(({phase,from,via,reason})=>({phase,from,via,reason})),[{phase:'switch',from:'anthropic',via:'cloudflare-ai-gateway',reason:'server'},{phase:'skipped',from:undefined,via:'cloudflare-ai-gateway',reason:'refused'},{phase:'switch',from:'cloudflare-ai-gateway',via:'opencode',reason:'refused'},{phase:'skipped',from:undefined,via:'opencode',reason:'server'}]);
 assert.doesNotMatch(JSON.stringify(events),/x-api-key|Overloaded/,'only the kind of failure is recorded');
 // Pi가 다시 보내면: 미뤄 둔 고른 연결보다 아직 안 써 본 연결이 먼저고, 고른 연결의 자리는 남아 있어 그 오류가 돌아온다.
 assert.equal((await runtime.streamSimple(claude,{messages:[]},{}).result()).errorMessage,OVERLOADED);assert.deepEqual(providers().slice(3),['radius','anthropic']);
 // 모두 미뤄진 뒤에는 고른 연결 하나만 두드린다.
 assert.equal((await runtime.streamSimple(claude,{messages:[]},{}).result()).errorMessage,OVERLOADED);assert.deepEqual(providers().slice(5),['anthropic']);
});

test('while the chosen connection is on hold, a wrong key on another connection never reaches the caller: the chosen one still gets its turn',async t=>{
 const {runtime,routeBook,answers,events,model,providers}=await scripted(t,{registered:['google'],answers:{google:BAD_KEY}});
 const vertex=model('google-vertex','gemini-4-carbon');
 routeBook.record(vertex.id,connectionRoute('google-vertex'),{kind:'server'});
 assert.equal((await runtime.streamSimple(vertex,{messages:[]},{}).result()).stopReason,'stop');assert.deepEqual(providers(),['google','google-vertex']);await settled();
 // 고른 연결이 답했으니 요청은 멀쩡했다: 거절한 연결이 미뤄진다. 고른 연결로 돌아갈 때는 전환 표시를 지운다.
 assert.equal(rows(routeBook,vertex.id).find(row=>row.id==='api@google').failure,'refused');
 assert.deepEqual(events.map(({phase,via,switched})=>({phase,via,switched})),[{phase:'skipped',via:'google',switched:false},{phase:'switch',via:'google-vertex',switched:false}]);
 // 고른 연결도 같은 요청을 거절하면 요청 자체의 문제다: 그 오류가 돌아가고 다른 연결은 탓하지 않는다.
 const hold=()=>{routeBook.record(vertex.id,connectionRoute('google-vertex'),{kind:'server'});routeBook.record(vertex.id,connectionRoute('google'),{ok:true,ms:10});};
 hold();answers.google=BAD_REQUEST;answers['google-vertex']=BAD_REQUEST;
 assert.equal((await runtime.streamSimple(vertex,{messages:[]},{}).result()).errorMessage,BAD_REQUEST);assert.deepEqual(providers().slice(2),['google','google-vertex']);await settled();
 assert.equal(rows(routeBook,vertex.id).find(row=>row.id==='api@google').failure,null);
 // 고른 연결이 혼잡으로 실패하면 그 오류가 돌아가고, 틀린 키를 낸 연결의 오류는 나가지 않는다.
 hold();answers.google=BAD_KEY;answers['google-vertex']=BUSY_429;
 assert.equal((await runtime.streamSimple(vertex,{messages:[]},{}).result()).errorMessage,BUSY_429);assert.deepEqual(providers().slice(4),['google','google-vertex']);
});

test('a connection that breaks in the middle of its answer is put on hold so the retry leaves another way, but a model error in the middle is not blamed on the connection',async t=>{
 const {runtime,routeBook,answers,model,providers}=await scripted(t,{registered:['opencode']});
 const claude=model('anthropic','claude-opus-5-5');
 answers.anthropic=[{type:'text_delta',delta:'half'},failed(claude,'terminated')];
 assert.deepEqual((await collect(runtime.streamSimple(claude,{messages:[]},{}))).map(event=>event.type),['start','text_delta','error']);await settled();
 assert.deepEqual(rows(routeBook,'claude-opus-5-5'),[{id:'api@anthropic',ok:0,fail:1,failure:'stream'}]);
 delete answers.anthropic;
 assert.equal((await runtime.streamSimple(claude,{messages:[]},{}).result()).provider,'opencode');assert.deepEqual(providers(),['anthropic','opencode']);
 const {runtime:other,routeBook:calm,answers:script,model:pick}=await scripted(t,{registered:['opencode']});
 script.anthropic=[{type:'text_delta',delta:'half'},failed(pick('anthropic','claude-opus-5-5'),'The model produced an invalid tool call')];
 await other.streamSimple(pick('anthropic','claude-opus-5-5'),{messages:[]},{}).result();await settled();assert.equal(calm.snapshot().models['claude-opus-5-5'],undefined);
 // Vertex의 도중 끊김은 경로 단위에서 미루므로 연결 단위로는 적지 않는다.
 const vertexSide=await scripted(t,{registered:['google']}),vertex=vertexSide.model('google-vertex','gemini-4-carbon');
 vertexSide.answers['google-vertex']=[{type:'text_delta',delta:'half'},failed(vertex,'terminated')];
 await vertexSide.runtime.streamSimple(vertex,{messages:[]},{}).result();await settled();assert.equal(vertexSide.routeBook.snapshot().models[vertex.id],undefined);
});

test('a connection that cannot hold the conversation or its images is not a candidate',async t=>{
 const {runtime,model,providers}=await scripted(t,{registered:['openai-codex','azure'],answers:{openai:BUSY_429}});
 const openai=model('openai','gpt-6-astra'),codex=model('openai-codex','gpt-6-astra'),azure=model('azure','gpt-6-astra'),context={messages:[{role:'user',content:'가'.repeat(600_000),timestamp:Date.now()}]};
 assert.ok(codex.contextWindow*0.8<300_000&&azure.contextWindow*0.8>300_000,'the fixture needs one small and one large window');
 assert.equal((await runtime.streamSimple(openai,context,{}).result()).stopReason,'stop');
 assert.deepEqual(providers(),['openai','azure']);
 // 이미지가 많이 실린 요청은 큰 본문을 받는다고 아는 연결로만 넘긴다.
 const images=await scripted(t,{registered:['google'],answers:{'google-vertex':BUSY_429}}),vertex=images.model('google-vertex','gemini-4-carbon');
 const heavy={messages:[{role:'user',content:[{type:'image',data:'A'.repeat(COPILOT_IMAGE_CHARS+1),mimeType:'image/jpeg'}],timestamp:Date.now()}]};
 assert.equal((await images.runtime.streamSimple(vertex,heavy,{}).result()).errorMessage,BUSY_429);assert.deepEqual(images.providers(),['google-vertex']);
});

test('a connection is ready when Pi finds its login or key, so a key in the environment joins without any setting, and Claude counts once its key is there',async t=>{
 const root=tempRuntime(t),saved={GEMINI_API_KEY:process.env.GEMINI_API_KEY,ANTHROPIC_API_KEY:process.env.ANTHROPIC_API_KEY};
 t.after(()=>{for(const [name,value] of Object.entries(saved)){if(value===undefined)delete process.env[name];else process.env[name]=value;}});
 delete process.env.GEMINI_API_KEY;delete process.env.ANTHROPIC_API_KEY;
 const without=await createRuntime({runtimeDir:root});t.after(()=>without.close());
 const studio=without.modelRuntime.getModel('google','gemini-4-carbon'),claude=without.modelRuntime.getModel('anthropic','claude-opus-5-5');
 assert.equal(await connectionReadyFor(without.modelRuntime)(studio),false);
 process.env.GEMINI_API_KEY='synthetic-key-for-test';
 const withKey=await createRuntime({runtimeDir:root});t.after(()=>withKey.close());
 // 요청 하나가 후보 여럿을 한꺼번에 묻는다. Pi의 전체 목록 조회는 겹쳐 부르면 앞선 호출이 빈 목록을 주므로, 겹쳐 물어도 답이 같아야 한다.
 const ready=connectionReadyFor(withKey.modelRuntime),twins=withKey.modelRuntime.getModels().filter(model=>model.id==='gemini-4-carbon'&&['google','opencode'].includes(model.provider));
 assert.deepEqual(await Promise.all([...twins,...twins].map(model=>ready(model).then(value=>`${model.provider}:${value}`))),['google:true','opencode:false','google:true','opencode:false']);
 assert.equal(await ready(studio),true);
 assert.equal(await ready(claude),false);
 process.env.ANTHROPIC_API_KEY='synthetic-key-for-test';
 const withClaude=await createRuntime({runtimeDir:root});t.after(()=>withClaude.close());
 assert.equal(await connectionReadyFor(withClaude.modelRuntime)(claude),true);
});

test('cancellation stops the switching: no other connection is called after it, a cancelled attempt is not announced as an answer, and the caller gets a cancelled result',async t=>{
 // 고른 연결이 실패한 뒤, 다른 연결을 고르는 사이에 취소된다.
 const controller=new AbortController();
 const between=await scripted(t,{answers:{'google-vertex':BUSY_429},ready:async model=>{await new Promise(resolve=>setTimeout(resolve,5));controller.abort();return model.provider==='google';}}),vertex=between.model('google-vertex','gemini-4-carbon');
 assert.equal((await between.runtime.streamSimple(vertex,{messages:[]},{signal:controller.signal}).result()).stopReason,'aborted');
 assert.deepEqual(between.providers(),['google-vertex']);assert.deepEqual(between.events,[]);
 const during=await scripted(t,{registered:['google'],answers:{'google-vertex':BUSY_429,google:model=>[failed(model,'Request was aborted','aborted')]}});
 assert.equal((await during.runtime.streamSimple(vertex,{messages:[]},{}).result()).stopReason,'aborted');
 assert.deepEqual(during.events.map(event=>event.phase),['switch'],'a cancelled attempt is not reported as served');
});

test('an exception inside another connection stays hidden like its errors, a connection error before the answer moves on, and an exception of the chosen connection comes back as its error',async t=>{
 const {runtime,model,providers}=await scripted(t,{registered:['opencode','radius'],answers:{anthropic:'Connection error.',opencode:()=>{throw Error('adapter exploded with secret-detail');}}});
 const claude=model('anthropic','claude-opus-5-5');
 const answered=await runtime.streamSimple(claude,{messages:[]},{}).result();
 assert.equal(answered.stopReason,'stop');assert.equal(answered.provider,'radius');assert.deepEqual(providers(),['anthropic','opencode','radius']);
 const alone=await scripted(t,{answers:{anthropic:()=>{throw Error('local setup is broken');}}});
 const broken=await alone.runtime.streamSimple(alone.model('anthropic','claude-opus-5-5'),{messages:[]},{}).result();
 assert.equal(broken.stopReason,'error');assert.equal(broken.errorMessage,'local setup is broken');
});

test('among several other connections the one that did well at this hour goes first',async t=>{
 const {runtime,routeBook,model,providers}=await scripted(t,{registered:['opencode','radius','cloudflare-ai-gateway'],answers:{anthropic:OVERLOADED}});
 const claude=model('anthropic','claude-opus-5-5');
 for(let i=0;i<4;i++)routeBook.record(claude.id,connectionRoute('radius'),{ok:true,ms:4000});
 assert.equal((await runtime.streamSimple(claude,{messages:[]},{}).result()).provider,'radius');assert.deepEqual(providers(),['anthropic','radius']);
});

test('under the Copilot rule the layers work in order: Copilot first, then the chosen connection, then another registered one, and the mark is cleared when a later request leaves through Copilot',async t=>{
 const {runtime,events,answers,model,providers}=await scripted(t,{registered:['google'],answers:{'github-copilot':'503 Service Unavailable','google-vertex':BUSY_429}});
 const routes=[],root=tempRuntime(t);
 const copilot=applyCopilotFirst(runtime,{readLogin:()=>({type:'oauth',refresh:'fake-github-token',access:'tid=fake;proxy-ep=proxy.individual.githubcopilot.com',expires:Date.now()+3600_000,availableModelIds:['gemini-4-carbon']}),runtimeDir:root,onRoute:route=>routes.push(route)});
 t.after(copilot.release);
 const vertex=model('google-vertex','gemini-4-carbon');
 const answered=await runtime.streamSimple(vertex,{messages:[]},{sessionId:'s1'}).result();
 assert.equal(answered.stopReason,'stop');assert.equal(answered.provider,'google');assert.deepEqual(providers(),['github-copilot','google-vertex','google']);
 assert.deepEqual(routes.map(({via,reason})=>({via,reason})),[{via:'google-vertex',reason:'copilot_unavailable'}]);
 assert.deepEqual(events.map(({phase,via,switched})=>({phase,via,switched})),[{phase:'switch',via:'google',switched:true},{phase:'served',via:'google',switched:true}]);
 delete answers['github-copilot'];
 assert.equal((await runtime.streamSimple(vertex,{messages:[]},{sessionId:'s2'}).result()).provider,'github-copilot');
 assert.deepEqual(events.at(-1),{type:'provider_connection',phase:'cleared',requested:'github-copilot/gemini-4-carbon',via:'github-copilot',model:'gemini-4-carbon',switched:false});
});

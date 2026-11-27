// Vertex 경로 전환: 요청이 혼잡이나 서버 오류로 실패하면 같은 요청이 그 시간대에 원활했던 다른 경로(나가는 길 × 리전)로 곧바로 나가는지.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {readVertexRoutes,routesFile,routeStatsFile,routeTarget,candidateRoutes,routeFailure,createRouteBook,vertexRouteLabel,brokenStream,DEFAULT_LOCATIONS,MAX_ATTEMPTS,MAX_SKIPS} from '../src/vertex-routes.mjs';
import {readEgressHub,egressHubFile} from '../src/egress-hub.mjs';
import {applyProviderOperationPolicy} from '../src/provider-operation-policy.mjs';
import {main,probeVerdict} from '../scripts/vertex-routes.mjs';

const KEY='k'.repeat(64),HUB='https://vertex-hub.example.workers.dev',LAX='https://vertex-hub-lax.example.workers.dev';
const hubOn={origin:HUB,key:KEY,providers:['google-vertex'],alternates:[]},hubWithLax={...hubOn,alternates:[{name:'lax',origin:LAX}]};
const MODEL={provider:'google-vertex',id:'gemini-4-carbon'},M=MODEL.id;
const GLOBAL='https://aiplatform.googleapis.com/v1/projects/private-project/locations/global/publishers/google/models/gemini-4-carbon:streamGenerateContent?alt=sse';
const tempRuntime=t=>{const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ade-vertex-routes-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;};
const route=(via,location)=>({id:`${via}@${location}`,via,location});
// 현지 시각으로 고정해, 어느 시간대에서 돌려도 같은 시(hour) 칸에 적힌다.
const localTime=(day,hour,minute=30)=>new Date(2026,10,day,hour,minute).getTime();
const SECRETS=new RegExp(`${KEY}|private-project|secret-token|private prompt|workers\\.dev`);

// 나간 요청이 어느 경로였는지 주소와 허브 헤더로 되짚는다.
function seen(input,init){
 const url=new URL(String(input?.url??input)),headers=new Headers(init?.headers??input?.headers);
 const via=url.origin===HUB?'hub':url.origin===LAX?'hub:lax':'direct',location=url.pathname.match(/\/locations\/([^/]+)\//)?.[1];
 return {id:`${via}@${location}`,host:headers.get('x-hub-target-host')??url.host,key:headers.get('x-hub-key'),authorization:headers.get('authorization'),path:url.pathname,body:init?.body};
}
// 대본 밖으로 나가는 요청은 실패시킨다. 정책이 fetch에 건 라우터를 덮어쓰지 않도록 검사 하나에 한 번만 건다.
const guarded=new WeakSet();
function guardNetwork(t){
 if(guarded.has(t))return;guarded.add(t);
 const original=globalThis.fetch;globalThis.fetch=()=>{throw Error('Unexpected network');};t.after(()=>{globalThis.fetch=original;});
}
// answers: 경로 이름 → 상태 코드, Error(던짐), Response, 또는 그것을 돌려주는 함수. 적지 않은 경로는 200.
function setup(t,{hub=hubOn,config=null,answers={},clock={at:localTime(24,13)},routeBook,pacer,streaming}={}){
 guardNetwork(t);
 const sent=[],records=[];
 routeBook??=createRouteBook({now:()=>clock.at});
 const request=({url=GLOBAL,signal,input}={})=>globalThis.fetch(input??url,{method:'POST',headers:{authorization:'Bearer secret-token'},body:'private prompt',signal});
 const runtime={streamSimple:(_model,_context,options)=>streaming?streaming(request(options)):request(options)};
 const release=applyProviderOperationPolicy(runtime,{hub:()=>hub,routes:()=>config,routeBook,pacer,onTransport:record=>records.push(record),fetchImpl:async(input,init)=>{
  const hit=seen(input,init);sent.push(hit);
  let answer=answers[hit.id]??200;if(typeof answer==='function')answer=answer(hit);
  if(answer instanceof Error)throw answer;
  return answer instanceof Response?answer:new Response(answer===200?'ok':`error ${answer} from ${hit.id}`,{status:answer});
 }});
 t.after(release);
 return {sent,records,clock,routeBook,answers,ask:options=>runtime.streamSimple(MODEL,{},options),ids:()=>sent.map(hit=>hit.id)};
}

test('the routes setting is read from the runtime folder: absent or switched off means no region switching, and a broken one is an error',t=>{
 const root=tempRuntime(t),write=value=>fs.writeFileSync(routesFile(root),typeof value==='string'?value:JSON.stringify(value));
 assert.equal(readVertexRoutes({runtimeDir:root}),null);
 write({});assert.deepEqual(readVertexRoutes({runtimeDir:root}),{locations:[...DEFAULT_LOCATIONS],maxAttempts:MAX_ATTEMPTS});
 write({locations:['us-central1','eu','us-central1'],maxAttempts:2});assert.deepEqual(readVertexRoutes({runtimeDir:root}),{locations:['us-central1','eu'],maxAttempts:2});
 write({enabled:false,locations:['us-central1']});assert.equal(readVertexRoutes({runtimeDir:root}),null);
 for(const [value,expected] of [['null',/객체/],['[]',/객체/],[{enabled:'false'},/enabled/],[{locations:'us-central1'},/locations/],[{locations:['US-Central1']},/locations/],[{locations:['https://evil.example']},/locations/],[{maxAttempts:0},/maxAttempts/],[{maxAttempts:2.5},/maxAttempts/],['{broken',/읽을 수 없습니다/]]){write(value);assert.throws(()=>readVertexRoutes({runtimeDir:root}),expected,JSON.stringify(value));}
});

test('the hub setting accepts other Workers that share its key, and rejects names or addresses that are not plain',t=>{
 const root=tempRuntime(t),write=value=>fs.writeFileSync(egressHubFile(root),JSON.stringify(value));
 write({url:HUB,key:KEY,alternates:{lax:LAX+'/'}});assert.deepEqual(readEgressHub({runtimeDir:root}).alternates,[{name:'lax',origin:LAX}]);
 for(const [alternates,expected] of [[{'https://x.example':LAX},/alternates/],[['lax'],/alternates/],[{lax:'http://plain.example'},/https/],[{lax:LAX+'/path'},/https/],[{lax:'not a url'},/주소/]]){write({url:HUB,key:KEY,alternates});assert.throws(()=>readEgressHub({runtimeDir:root}),expected,JSON.stringify(alternates));}
});

test('a request is moved to another region by changing the host and the path together, following the SDK address rule',()=>{
 assert.equal(routeTarget(GLOBAL,'global'),GLOBAL);
 assert.equal(routeTarget(GLOBAL,'asia-southeast1'),'https://asia-southeast1-aiplatform.googleapis.com/v1/projects/private-project/locations/asia-southeast1/publishers/google/models/gemini-4-carbon:streamGenerateContent?alt=sse');
 assert.equal(routeTarget(GLOBAL,'eu'),'https://aiplatform.eu.rep.googleapis.com/v1/projects/private-project/locations/eu/publishers/google/models/gemini-4-carbon:streamGenerateContent?alt=sse');
 assert.equal(routeTarget(routeTarget(GLOBAL,'us-central1'),'global'),GLOBAL);
 // 리전이 주소에 없으면 바꿔 보낼 수 없다.
 assert.equal(routeTarget('https://us-central1-aiplatform.googleapis.com/v1/projects/p/models/m:streamGenerateContent','global'),null);
});

test('candidate routes start with the configured one; without the routes setting they stay in the request region, and a request without a region never multiplies',()=>{
 const config={locations:['global','us-central1'],maxAttempts:3};
 assert.deepEqual(candidateRoutes(GLOBAL).map(r=>r.id),['direct@global']);
 assert.deepEqual(candidateRoutes(GLOBAL,{hub:hubWithLax}).map(r=>r.id),['hub@global','direct@global'],'other Workers join only with the routes setting');
 assert.deepEqual(candidateRoutes(GLOBAL,{hub:hubWithLax,config}).map(r=>r.id),['hub@global','direct@global','hub:lax@global','hub@us-central1','direct@us-central1','hub:lax@us-central1']);
 assert.deepEqual(candidateRoutes(GLOBAL,{config}).map(r=>r.id),['direct@global','direct@us-central1']);
 assert.deepEqual(candidateRoutes('https://us-central1-aiplatform.googleapis.com/v1/projects/p/models/m:streamGenerateContent',{hub:hubOn,config}).map(r=>r.id),['hub@-','direct@-']);
});

test('only congestion and server failures move on: 400, 401 and 403 never do, and 404 only away from the request region',()=>{
 assert.deepEqual([429,503,500,502,504,520,524,529].map(status=>routeFailure(status)),['capacity','capacity','server','server','server','server','server','server']);
 for(const status of [200,400,401,403,404,408])assert.equal(routeFailure(status),null,String(status));
 assert.equal(routeFailure(404,{atBase:false}),'missing');
 for(const status of [400,401,403])assert.equal(routeFailure(status,{atBase:false}),null,String(status));
 assert.equal(brokenStream('terminated'),true);assert.equal(brokenStream('fetch failed'),true);assert.equal(brokenStream('Model produced a malformed function call'),false);
 assert.equal(vertexRouteLabel({location:'asia-southeast1',via:'hub:lax'}),'Vertex 경로 전환 · asia-southeast1 · Worker(lax)');
});

test('when the Worker answers 524 the same request leaves again at once without the Worker, and the Worker is skipped until its hold ends',async t=>{
 const {sent,records,clock,answers,ask,ids}=setup(t,{answers:{'hub@global':524}});
 const response=await ask();
 assert.equal(response.status,200);assert.deepEqual(ids(),['hub@global','direct@global']);
 assert.deepEqual(sent.map(({host,key,authorization,body})=>({host,key,authorization,body})),[{host:'aiplatform.googleapis.com',key:KEY,authorization:'Bearer secret-token',body:'private prompt'},{host:'aiplatform.googleapis.com',key:null,authorization:'Bearer secret-token',body:'private prompt'}]);
 assert.deepEqual(records.map(({phase,route,attempt,via,status,from,reason,switched})=>({phase,route,attempt,via,status,from,reason,switched})),[
  {phase:'request',route:'hub@global',attempt:1,via:'hub',status:undefined,from:undefined,reason:undefined,switched:undefined},
  {phase:'response',route:'hub@global',attempt:1,via:'hub',status:524,from:undefined,reason:undefined,switched:undefined},
  {phase:'route_switch',route:'direct@global',attempt:2,via:'direct',status:524,from:'hub@global',reason:'server',switched:true},
  {phase:'request',route:'direct@global',attempt:2,via:'direct',status:undefined,from:undefined,reason:undefined,switched:true},
  {phase:'response',route:'direct@global',attempt:2,via:'direct',status:200,from:undefined,reason:undefined,switched:true},
 ]);
 assert.doesNotMatch(JSON.stringify(records),SECRETS);
 // 방금 실패한 기본 경로는 건너뛰고, 미룸이 끝나면 다시 기본 경로부터 보낸다.
 answers['hub@global']=200;
 await ask();assert.deepEqual(ids().slice(2),['direct@global']);
 clock.at+=11*60_000;
 await ask();assert.deepEqual(ids().slice(3),['hub@global']);
});

test('a capacity error moves to another region through the same Worker, a region without the model is skipped and remembered, and the next request starts where it worked',async t=>{
 const {sent,records,ask,ids,routeBook}=setup(t,{config:{locations:['us-central1','asia-southeast1'],maxAttempts:3},answers:{'hub@global':429,'hub@us-central1':404}});
 assert.equal((await ask()).status,200);
 assert.deepEqual(ids(),['hub@global','hub@us-central1','hub@asia-southeast1']);
 assert.deepEqual({host:sent[2].host,path:sent[2].path,key:sent[2].key},{host:'asia-southeast1-aiplatform.googleapis.com',path:'/v1/projects/private-project/locations/asia-southeast1/publishers/google/models/gemini-4-carbon:streamGenerateContent',key:KEY});
 assert.deepEqual(records.filter(r=>r.phase==='route_switch').map(({from,reason,status,location})=>({from,reason,status,location})),[{from:'hub@global',reason:'capacity',status:429,location:'us-central1'},{from:'hub@us-central1',reason:'missing',status:404,location:'asia-southeast1'}]);
 assert.deepEqual(routeBook.snapshot().models[M].missing,['us-central1']);
 assert.doesNotMatch(JSON.stringify(records)+JSON.stringify(routeBook.snapshot()),SECRETS);
 await ask();assert.deepEqual(ids().slice(3),['hub@asia-southeast1'],'the held route and the missing region are not tried');
});

test('after a Worker timeout the direct route in the same region is not counted as troubled, but after a capacity error the whole region is',async t=>{
 const config={locations:['us-central1'],maxAttempts:3};
 const timeout=setup(t,{config,answers:{'hub@global':524}});await timeout.ask();
 assert.deepEqual(timeout.ids(),['hub@global','direct@global']);
 const capacity=setup(t,{config,answers:{'hub@global':429}});await capacity.ask();
 assert.deepEqual(capacity.ids(),['hub@global','hub@us-central1']);
});

test('a request problem is returned as it is from any region: 400 is never retried elsewhere, and a region that refused is held without a cascade',async t=>{
 const atBase=setup(t,{config:{locations:['us-central1'],maxAttempts:3},answers:{'hub@global':400}});
 assert.equal((await atBase.ask()).status,400);assert.deepEqual(atBase.ids(),['hub@global']);
 const away=setup(t,{config:{locations:['us-central1'],maxAttempts:3},answers:{'hub@global':429,'hub@us-central1':403}});
 assert.equal((await away.ask()).status,403);assert.deepEqual(away.ids(),['hub@global','hub@us-central1']);
 assert.equal(away.routeBook.snapshot().models[M].routes.find(r=>r.id==='hub@us-central1').failure,'refused');
});

test('when every route fails the last failure comes back readable after at most the attempt limit, so the caller retries as before',async t=>{
 const all=setup(t,{config:{locations:['us-central1'],maxAttempts:3},answers:{'hub@global':429,'direct@global':429,'hub@us-central1':429,'direct@us-central1':429}});
 const response=await all.ask();
 assert.deepEqual(all.ids(),['hub@global','hub@us-central1','direct@global']);
 assert.equal(response.status,429);assert.equal(await response.text(),'error 429 from direct@global');
 // 혼잡 실패 뒤에 없는 리전만 남았으면, 읽어 둔 그 실패를 돌려준다.
 const skipped=setup(t,{hub:null,config:{locations:['us-central1'],maxAttempts:3},answers:{'direct@global':503,'direct@us-central1':404}});
 const kept=await skipped.ask();
 assert.deepEqual(skipped.ids(),['direct@global','direct@us-central1']);assert.equal(kept.status,503);assert.equal(await kept.text(),'error 503 from direct@global');
});

test('a held configured route is still tried when only regions without the model were found, and the skips stop at their limit',async t=>{
 const locations=['us-central1','us-east1','us-east4','us-east5','us-south1','us-west1','us-west4','europe-west1'];
 const {ask,ids,routeBook}=setup(t,{hub:null,config:{locations,maxAttempts:3},answers:Object.fromEntries(locations.map(location=>[`direct@${location}`,404]))});
 routeBook.record(M,route('direct','global'),{kind:'server'});
 assert.equal((await ask()).status,200);
 assert.deepEqual(ids(),[...locations.slice(0,MAX_SKIPS).map(location=>`direct@${location}`),'direct@global']);
 assert.equal(routeBook.snapshot().models[M].missing.length,MAX_SKIPS);
});

test('cancellation is never taken for a route failure, a broken connection is, and the pacing gate is passed before every attempt',async t=>{
 const controller=new AbortController();
 const cancelled=setup(t,{answers:{'hub@global':()=>{controller.abort();return Object.assign(Error('This operation was aborted'),{name:'AbortError'});}}});
 await assert.rejects(cancelled.ask({signal:controller.signal}),{name:'AbortError'});assert.deepEqual(cancelled.ids(),['hub@global']);
 let gates=0;
 const broken=setup(t,{answers:{'hub@global':new TypeError('fetch failed')},pacer:{beforeRequest:async()=>{gates++;}}});
 assert.equal((await broken.ask()).status,200);assert.deepEqual(broken.ids(),['hub@global','direct@global']);assert.equal(gates,2);
 assert.deepEqual(broken.records.filter(r=>r.phase==='transport_error'||r.phase==='route_switch').map(({phase,errorType,reason})=>({phase,errorType,reason})),[{phase:'transport_error',errorType:'TypeError',reason:undefined},{phase:'route_switch',errorType:undefined,reason:'transport'}]);
 // 모든 경로가 끊기면 마지막 오류를 그대로 던진다.
 const dead=setup(t,{answers:{'hub@global':new TypeError('fetch failed'),'direct@global':new TypeError('other side closed')}});
 await assert.rejects(dead.ask(),/other side closed/);
});

test('with a single route nothing changes: one request, the very response object, and no record file',async t=>{
 const root=tempRuntime(t),file=routeStatsFile(root),answer=new Response('quota',{status:429});
 const {ask,ids,records}=setup(t,{hub:null,routeBook:createRouteBook({file}),answers:{'direct@global':answer}});
 assert.equal(await ask(),answer);assert.deepEqual(ids(),['direct@global']);assert.equal(fs.existsSync(file),false);
 assert.deepEqual(records.map(r=>Object.keys(r).sort().join()),['global,host,location,model,phase,provider,requestId,via','elapsedMs,global,host,location,model,phase,provider,requestId,retryAfter,status,via']);
 // Request 객체로 온 요청은 본문을 다시 보낼 수 없어, 경로가 여럿이어도 기본 경로로 한 번만 보낸다.
 const object=setup(t,{config:{locations:['us-central1'],maxAttempts:3},answers:{'hub@global':524}});
 assert.equal((await object.ask({input:new Request(GLOBAL,{method:'POST',body:'private prompt'})})).status,524);assert.deepEqual(object.ids(),['hub@global']);
});

test('a stream that breaks after the answer began puts its route on hold so the retry leaves another way, and a finished stream counts as a success only at its end',async t=>{
 let ending={stopReason:'error',errorMessage:'terminated'};
 const {ask,ids,records,routeBook}=setup(t,{streaming:pending=>({result:()=>pending.then(()=>ending)})});
 await ask().result();await new Promise(resolve=>setImmediate(resolve));
 assert.deepEqual(records.filter(r=>r.phase==='route_held').map(({route,reason})=>({route,reason})),[{route:'hub@global',reason:'stream'}]);
 assert.deepEqual(routeBook.snapshot().models[M].routes.map(({id,ok,fail,failure})=>({id,ok,fail,failure})),[{id:'hub@global',ok:0,fail:1,failure:'stream'}]);
 ending={stopReason:'stop'};
 await ask().result();await new Promise(resolve=>setImmediate(resolve));
 assert.deepEqual(ids(),['hub@global','direct@global']);
 assert.deepEqual(routeBook.snapshot().models[M].routes.find(r=>r.id==='direct@global').ok,1);
 // 모델이나 내용 때문에 끝난 오류는 경로를 미루지 않는다.
 ending={stopReason:'error',errorMessage:'Model produced a malformed function call'};
 await ask().result();await new Promise(resolve=>setImmediate(resolve));
 assert.equal(routeBook.snapshot().models[M].routes.find(r=>r.id==='direct@global').heldUntil,null);
});

test('the route that did well at this hour of day goes first, old records fade, and one slow answer does not sink a route',()=>{
 const clock={at:localTime(24,13)},book=createRouteBook({now:()=>clock.at});
 const a=route('hub','us-central1'),b=route('hub','asia-southeast1'),order=()=>book.rank(M,[a,b]).map(r=>r.id);
 for(let i=0;i<6;i++){book.record(M,a,{ok:true,ms:9000});book.record(M,b,{kind:'capacity'});}
 clock.at=localTime(25,3);
 for(let i=0;i<6;i++){book.record(M,b,{ok:true,ms:9000});book.record(M,a,{kind:'capacity'});}
 clock.at=localTime(25,13);assert.deepEqual(order(),[a.id,b.id],'13시에는 그 시각에 원활했던 경로');
 clock.at=localTime(26,3);assert.deepEqual(order(),[b.id,a.id],'03시에는 반대');
 clock.at=localTime(26,14);assert.deepEqual(order(),[a.id,b.id],'앞뒤 한 시간의 기록도 본다');
 // 오래된 실패는 옅어져, 요즘의 성공 한 번이 순위를 되돌린다.
 const fading={at:localTime(1,9)},old=createRouteBook({now:()=>fading.at}),c=route('direct','global'),d=route('direct','us-east5');
 for(let i=0;i<8;i++)old.record(M,c,{kind:'server'});
 fading.at=localTime(2,9);assert.deepEqual(old.rank(M,[c,d]).map(r=>r.id),[d.id,c.id]);
 fading.at=localTime(29,9);old.record(M,c,{ok:true,ms:9000});assert.deepEqual(old.rank(M,[c,d]).map(r=>r.id),[c.id,d.id]);
 // 400초 걸린 성공 한 번이 실패한 경로보다 아래로 가지 않는다.
 const slow={at:localTime(24,13)},mixed=createRouteBook({now:()=>slow.at});
 mixed.record(M,c,{ok:true,ms:400_000});mixed.record(M,d,{kind:'server'});slow.at+=11*60_000;
 assert.deepEqual(mixed.rank(M,[d,c]).map(r=>r.id),[c.id,d.id]);
});

test('the record book is shared through its file: holds, missing regions and probe marks written by one process are seen by another, and a broken file reads as empty',t=>{
 const root=tempRuntime(t),file=routeStatsFile(root),clock={at:localTime(24,13)},one=createRouteBook({file,now:()=>clock.at}),two=createRouteBook({file,now:()=>clock.at});
 const primary=route('hub','global'),direct=route('direct','global'),away=route('hub','us-central1'),known=route('hub','asia-southeast1');
 one.record(M,primary,{kind:'server'});one.mark(M,'us-central1',false);one.record(M,known,{ok:true,ms:8000});
 assert.deepEqual(two.rank(M,[primary,direct,away,known],{primary:primary.id,base:'global'}).map(r=>r.id),[known.id,direct.id,primary.id]);
 // 기본 리전은 없다고 적혀 있어도 빼지 않는다. 탐색이 있다고 확인하면 다시 후보가 된다.
 one.mark(M,'global',false);assert.equal(two.rank(M,[primary,direct],{base:'global'}).length,2);
 two.mark(M,'us-central1',true);assert.deepEqual(one.snapshot().models[M].missing,['global']);
 assert.doesNotMatch(fs.readFileSync(file,'utf8'),SECRETS);
 fs.writeFileSync(file,'{broken');assert.deepEqual(one.rank(M,[primary,direct],{primary:primary.id,base:'global'}).map(r=>r.id),[primary.id,direct.id]);
 one.record(M,direct,{ok:true,ms:5000});assert.equal(two.snapshot().models[M].routes[0].id,direct.id);
});

test('another Worker that shares the key is a way out like any other once the routes setting is on',async t=>{
 const {sent,ask,ids}=setup(t,{hub:hubWithLax,config:{locations:[],maxAttempts:3},answers:{'hub@global':429,'direct@global':429}});
 assert.equal((await ask()).status,200);
 assert.deepEqual(ids(),['hub@global','direct@global','hub:lax@global']);
 assert.deepEqual({host:sent[2].host,key:sent[2].key},{host:'aiplatform.googleapis.com',key:KEY});
});

test('a lock left behind by a dead process does not stop the record book',t=>{
 const root=tempRuntime(t),file=routeStatsFile(root),lock=file+'.lock',book=createRouteBook({file});
 fs.writeFileSync(lock,'999999');const old=new Date(Date.now()-60_000);fs.utimesSync(lock,old,old);
 book.record(M,route('direct','global'),{ok:true,ms:4000});
 assert.equal(book.snapshot().models[M].routes[0].ok,1);assert.equal(fs.existsSync(lock),false);
});

test('the probe marks where a model is offered without touching the hour records, writes the found regions as the candidates, and prints no project, token or address',async t=>{
 const root=tempRuntime(t),lines=[],asked=[];
 fs.writeFileSync(egressHubFile(root),JSON.stringify({url:HUB,key:KEY,alternates:{lax:LAX}}));
 const fetchImpl=async(input,init)=>{const hit=seen(input,init);asked.push(hit.id);const status={'direct@global':200,'direct@eu':200,'direct@us':429,'direct@us-central1':404,'hub@global':200,'hub:lax@global':524}[hit.id]??404;return new Response(status===200?'data: {}\n\n':JSON.stringify({error:{status:status===404?'NOT_FOUND':'RESOURCE_EXHAUSTED',message:'projects/private-project is busy'}}),{status,headers:hit.id.startsWith('hub@')?{'cf-placement':'remote-IAD'}:{}});};
 const options={runtimeDir:root,out:line=>lines.push(line),fetchImpl,access:{project:'private-project',token:async()=>'secret-token'}};
 await main(['probe','--model',M,'--locations','eu,us,us-central1','--write-config'],options);
 assert.deepEqual(asked.sort(),['direct@eu','direct@global','direct@us','direct@us-central1']);
 const book=createRouteBook({file:routeStatsFile(root)}).snapshot().models[M];
 assert.deepEqual({missing:book.missing,routes:book.routes},{missing:['us-central1'],routes:[]},'429 leaves the region undecided');
 assert.deepEqual(readVertexRoutes({runtimeDir:root}),{locations:['eu'],maxAttempts:MAX_ATTEMPTS});
 await main(['check','--model',M],options);
 assert.match(lines.join('\n'),/hub\s+200.*remote-IAD[\s\S]*hub:lax\s+524[\s\S]*direct\s+200/);
 await main(['show'],options);
 assert.match(lines.join('\n'),/모델이 없는 리전: us-central1/);
 assert.doesNotMatch(lines.join('\n'),SECRETS);
 await assert.rejects(main(['probe'],options),/사용법/);await assert.rejects(main(['probe','--model',M,'--locations','https://evil.example'],options),/리전 이름/);
 assert.deepEqual([200,404,400,403,429,503,null].map(status=>probeVerdict(status)),['present','missing','unknown','unknown','unknown','unknown','unknown']);
 assert.deepEqual([400,403].map(status=>probeVerdict(status,{baseWorks:true})),['missing','missing'],'a refusal counts only when the request region answered the same request');
 // 꺼 둔 설정 위에 후보를 적어도 켜지 않고, 꺼져 있다고 알린다.
 fs.writeFileSync(routesFile(root),JSON.stringify({enabled:false,maxAttempts:2}));
 await main(['probe','--model',M,'--locations','eu','--write-config'],options);
 assert.deepEqual(JSON.parse(fs.readFileSync(routesFile(root),'utf8')),{enabled:false,maxAttempts:2,locations:['eu']});assert.match(lines.at(-1),/꺼져/);
 // 기본 리전이 403이면 자격 문제일 수 있어 어느 리전도 없다고 적지 않는다.
 const denied=tempRuntime(t);
 await main(['probe','--model',M,'--locations','eu,us'],{...options,runtimeDir:denied,fetchImpl:async()=>new Response('{}',{status:403})});
 assert.equal(createRouteBook({file:routeStatsFile(denied)}).snapshot().models[M],undefined);
});

test('a capacity error with Retry-After holds only its route when another route answers, and makes the model wait only when the failure is what comes back',async t=>{
 const wait=()=>new Response('quota',{status:429,headers:{'retry-after':'30'}});let notBefore;
 const pacer={beforeRequest:async options=>{notBefore=options.notBefore;}};
 const moved=setup(t,{pacer,answers:{'hub@global':wait}});
 assert.equal((await moved.ask()).status,200);assert.equal(notBefore(),0,'the request was answered, so the model does not wait');
 const held=moved.routeBook.snapshot().models[M].routes.find(r=>r.id==='hub@global').heldUntil-moved.clock.at;
 assert.ok(held>25_000&&held<=30_000,String(held));
 const failed=setup(t,{pacer,answers:{'hub@global':wait,'direct@global':wait}});
 assert.equal((await failed.ask()).status,429);assert.ok(notBefore()>Date.now()+25_000);
});

test('a cancelled answer says nothing about its route, a cancellation between two attempts stops the switching, and a stream whose result is rejected is not left unhandled',async t=>{
 let ending=Promise.resolve({stopReason:'aborted'});
 const stream=setup(t,{streaming:pending=>({result:()=>pending.then(()=>ending)})});
 await stream.ask().result();await new Promise(resolve=>setImmediate(resolve));
 assert.equal(stream.routeBook.snapshot().models[M],undefined);
 ending=Promise.reject(Error('stream object broke'));ending.catch(()=>{});
 await assert.rejects(stream.ask().result(),/stream object broke/);await new Promise(resolve=>setImmediate(resolve));
 const controller=new AbortController();
 const between=setup(t,{answers:{'hub@global':()=>{controller.abort();return 524;}}});
 await assert.rejects(between.ask({signal:controller.signal}),{name:'AbortError'});assert.deepEqual(between.ids(),['hub@global']);
});

test('switching works from any request region, and after the skip limit the routes of the request region are still tried',async t=>{
 const fromEu=setup(t,{config:{locations:['global'],maxAttempts:3},answers:{'hub@eu':503}});
 assert.equal((await fromEu.ask({url:routeTarget(GLOBAL,'eu')})).status,200);
 assert.deepEqual(fromEu.ids(),['hub@eu','hub@global']);
 assert.deepEqual({host:fromEu.sent[1].host,path:fromEu.sent[1].path},{host:'aiplatform.googleapis.com',path:'/v1/projects/private-project/locations/global/publishers/google/models/gemini-4-carbon:streamGenerateContent'});
 const locations=['us-central1','us-east1','us-east4','us-east5','us-south1','us-west1','us-west4'];
 const skipping=setup(t,{config:{locations,maxAttempts:3},answers:{'hub@global':429,...Object.fromEntries(locations.map(location=>[`hub@${location}`,404]))}});
 assert.equal((await skipping.ask()).status,200);
 assert.deepEqual(skipping.ids(),['hub@global',...locations.slice(0,MAX_SKIPS).map(location=>`hub@${location}`),'direct@global']);
});

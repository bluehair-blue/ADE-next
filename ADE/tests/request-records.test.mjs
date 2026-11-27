// 요청 감사 기록: 대화가 길어질수록 요청 본문이 커지고 앞의 메시지가 매번 다시 들어간다.
// 통째로 저장하면 같은 메시지와 이미지가 요청 수만큼 쌓이므로, 큰 조각은 한 번만 저장하고 읽을 때 원래 모양으로 되돌린다.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {ModelRuntime} from '@earendil-works/pi-coding-agent';
import {InMemoryCredentialStore,createAssistantMessageEventStream} from '@earendil-works/pi-ai';
import {createApp} from '../src/server.mjs';
import {connectPiMonitor} from '../src/pi-monitor-client.mjs';
import {createPiHost} from '../src/pi-host.mjs';
import {runClaude} from '../src/claude-runtime.mjs';
import {writeRequestRecord,readRequestRecord,debugRequestRecord,compactRequestFolder,PART_KEY} from '../src/request-records.mjs';
import {fixtureProjects} from './fixtures/workspace.mjs';

const temp=t=>{const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-request-records-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));return root;};
const folderBytes=dir=>fs.readdirSync(dir,{withFileTypes:true}).reduce((sum,entry)=>sum+(entry.isDirectory()?folderBytes(path.join(dir,entry.name)):fs.statSync(path.join(dir,entry.name)).size),0);
// 이미지 한 장(약 300KB의 base64)이 든 도구 결과와 그 앞뒤의 메시지.
const image=seed=>Buffer.alloc(220000,seed).toString('base64');
const turn=n=>[{role:'user',parts:[{text:`Instruction ${n}. `+'read the screenshot and describe it. '.repeat(30)}]},{role:'model',parts:[{functionCall:{name:'read',args:{path:`shot-${n}.png`}}}]},{role:'user',parts:[{functionResponse:{name:'read',response:{output:'image'},parts:[{inlineData:{mimeType:'image/png',data:image(n)}}]}}]}];
const request=(id,turns)=>({id,at:'2026-11-13T00:00:0'+turns+'.000Z',workerId:'w1',transport:'pi-tui',systemPrompt:'SYSTEM '+'policy line. '.repeat(400),payload:{model:'gemini-4-argon',contents:Array.from({length:turns},(_,i)=>turn(i+1)).flat(),config:{systemInstruction:'SYSTEM '+'policy line. '.repeat(400),tools:[{functionDeclarations:Array.from({length:12},(_,i)=>({name:'tool'+i,description:'Does a thing. '.repeat(20)}))}]}}});

test('a growing conversation is stored once: each request adds only its new messages and reads back unchanged',t=>{
 const dir=temp(t),sizes=[];
 for(let turns=1;turns<=6;turns++){
  const record=request('r'+turns,turns),written=writeRequestRecord(dir,record.id,record);
  assert.equal(written.format,'parts');assert.equal(written.bytes,Buffer.byteLength(JSON.stringify(record)));
  // 읽으면 통째로 저장했을 때와 같은 값이다.
  assert.deepEqual(readRequestRecord(written.file),record);
  sizes.push({logical:written.bytes,stored:written.storedBytes,newParts:written.newParts,reused:written.reusedParts});
 }
 // 첫 요청: 시스템 프롬프트(기록과 본문에 같은 글이라 한 번), 도구 목록, 지시 글, 이미지가 든 도구 결과. 짧은 도구 호출은 기록 안에 그대로 둔다.
 assert.equal(sizes[0].newParts,4);
  // 그 뒤로는 새 지시 글과 새 이미지만 더해진다.
 for(const size of sizes.slice(1)){assert.equal(size.newParts,2);assert.ok(size.stored<400000,'one new image, not the whole conversation: '+size.stored);}
 assert.equal(sizes[5].reused,13);
 const logical=sizes.reduce((sum,size)=>sum+size.logical,0),stored=folderBytes(dir);
 // 통째로 쓰면 이미지 21장 분량, 조각으로 쓰면 6장 분량.
 assert.ok(logical>6000000);assert.ok(stored<logical/3,`stored ${stored} of ${logical}`);
 // 기록 파일 자체는 참조만 담아 작다.
 for(const name of fs.readdirSync(dir).filter(name=>name.endsWith('.json')))assert.ok(fs.statSync(path.join(dir,name)).size<8000,name);
});

test('a record that cannot use references, or a writer told not to, is written whole and still reads back',t=>{
 const dir=temp(t),record=request('plain',2);
 const plain=writeRequestRecord(dir,'plain',record,{parts:false});
 assert.equal(plain.format,'plain');assert.equal(fs.existsSync(path.join(dir,'parts')),false);assert.deepEqual(JSON.parse(fs.readFileSync(plain.file,'utf8')),record);assert.deepEqual(readRequestRecord(plain.file),record);
 // 본문에 참조와 같은 이름의 키가 들어 있으면 되돌릴 때 구분할 수 없으므로 통째로 쓴다.
 const tricky={id:'tricky',payload:{messages:[{role:'user',content:[{[PART_KEY]:'a'.repeat(64)}],padding:'x'.repeat(5000)}]}};
 const written=writeRequestRecord(dir,'tricky',tricky);assert.equal(written.format,'plain');assert.deepEqual(readRequestRecord(written.file),tricky);
 // 예전에 통째로 쓴 기록에 partsFormat이라는 값이 없으면 그대로 돌려준다.
 fs.writeFileSync(path.join(dir,'old.json'),JSON.stringify({id:'old',payload:{user:'full preserved request'}}));assert.equal(readRequestRecord(path.join(dir,'old.json')).payload.user,'full preserved request');
});

test('a missing or forged part is reported instead of returning a partial request',t=>{
 const dir=temp(t),record=request('r1',1),written=writeRequestRecord(dir,'r1',record);
 const parts=path.join(dir,'parts'),victim=fs.readdirSync(parts)[0];fs.renameSync(path.join(parts,victim),path.join(dir,'moved.tmp'));
 assert.throws(()=>readRequestRecord(written.file),/part is missing/);
 fs.writeFileSync(path.join(dir,'forged.json'),JSON.stringify({id:'forged',partsFormat:1,payload:{[PART_KEY]:'../../secret'}}));
 assert.throws(()=>readRequestRecord(path.join(dir,'forged.json')),/Invalid request audit part reference/);
});

test('the debug log keeps small requests whole and points to the audit file for large ones',t=>{
 const dir=temp(t),small={id:'s',at:'now',workerId:'w1',payload:{user:'Mock only'}},large=request('l',2);
 assert.equal(debugRequestRecord(small,writeRequestRecord(dir,'s',small)),small);
 const written=writeRequestRecord(dir,'l',large),slim=debugRequestRecord(large,written);
 assert.deepEqual(slim,{id:'l',at:large.at,workerId:'w1',transport:'pi-tui',payload:{omitted:'request body is stored once in the request audit',auditFile:written.file,bytes:written.bytes,format:'parts'}});
 assert.ok(JSON.stringify(slim).length<1000);
});

async function piFixture(t,{serverReadsParts=true}={}){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-request-records-'));fs.mkdirSync(path.join(root,'projects','fixture'),{recursive:true});const runtimeDir=path.join(root,'runtime');let app,monitor,host;const payloads=[];
 t.after(async()=>{await host?.runtime.session.abort();await host?.runtime.dispose();await host?.close();await monitor?.close();await app?.close();fs.rmSync(root,{recursive:true,force:true,maxRetries:8,retryDelay:100});});
 app=await createApp({projects:fixtureProjects(root),runtime:runtimeDir,port:0});
 monitor=await connectPiMonitor({runtimeDir,server:app.url,projectId:app.library.list()[0].id,provider:'gemini',model:'gemini-4-argon',onCommand:message=>host?.command(message)});
 assert.equal(monitor.capabilities.requestParts,1,'the server says it can read request parts');
 if(!serverReadsParts)monitor.capabilities={triad:1};
 const modelRuntime=await ModelRuntime.create({credentials:new InMemoryCredentialStore(),modelsPath:null,refreshOnCreate:false,allowModelNetwork:false});modelRuntime.hasConfiguredAuth=()=>true;modelRuntime.getAuth=async()=>({auth:{apiKey:'mock'}});
 // 실제 공급자 어댑터처럼, 지금까지의 대화 전체를 본문으로 만들어 요청 직전 훅에 넘긴다.
 modelRuntime.streamSimple=(model,context,options)=>{const stream=createAssistantMessageEventStream();queueMicrotask(async()=>{const payload={model:model.id,contents:context.messages.map(message=>({role:message.role,parts:[{text:typeof message.content==='string'?message.content:JSON.stringify(message.content)}]}))};await options.onPayload?.(payload,model);payloads.push(structuredClone(payload));const message={role:'assistant',content:[{type:'text',text:'Done'}],api:model.api,provider:model.provider,model:model.id,usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'stop',timestamp:Date.now()};stream.push({type:'done',reason:'stop',message});stream.end();});return stream;};
 host=await createPiHost({monitor,runtimeDir,modelRuntimeFactory:async()=>({modelRuntime,getModel:()=>modelRuntime.getModel('google-vertex','gemini-4-argon')})});await host.runtime.session.bindExtensions({});
 // 지시마다 약 300KB의 글을 넣는다(예전에는 디버그 기록이 256KB를 넘는 요청을 payloads 폴더에 한 번 더 저장했다).
 for(const label of ['FIRST','SECOND','THIRD'])await host.runtime.session.prompt(label+' '+'attached screenshot data. '.repeat(12000));
 await monitor.flush();
 const requests=path.join(runtimeDir,'workers',monitor.workerId,'requests'),day=path.join(runtimeDir,'debug',new Date().toISOString().slice(0,10));
 const debugLines=fs.readdirSync(day).filter(name=>name.endsWith('.jsonl')).flatMap(name=>fs.readFileSync(path.join(day,name),'utf8').trim().split('\n').filter(Boolean).map(line=>JSON.parse(line)));
 return {app,monitor,payloads,requests,day,debugLines};
}

test('Pi main stores each message once, the server returns the full request, and the debug log does not repeat the body',async t=>{
 const {app,monitor,payloads,requests,day,debugLines}=await piFixture(t);
 const files=fs.readdirSync(requests).filter(name=>name.endsWith('.json'));assert.equal(files.length,3);
 for(const name of files){assert.ok(fs.statSync(path.join(requests,name)).size<20000,name+' holds references only');assert.equal(JSON.parse(fs.readFileSync(path.join(requests,name),'utf8')).partsFormat,1);}
 // 세 요청의 본문을 통째로 쓰면 지시 글이 1+2+3=6번 들어간다. 조각으로는 3번이다.
 const logical=payloads.reduce((sum,payload)=>sum+JSON.stringify(payload).length,0);assert.ok(logical>1700000);assert.ok(folderBytes(requests)<logical*0.62,`stored ${folderBytes(requests)} of ${logical}`);
 // 화면이 쓰는 조회 경로는 공급자에 보낸 본문을 그대로 돌려준다.
 const list=await (await fetch(`${app.url}/api/requests?workerId=${monitor.workerId}&summary=1`)).json();assert.equal(list.length,3);
 const bodies=await Promise.all(list.map(async item=>(await (await fetch(`${app.url}/api/requests?workerId=${monitor.workerId}&id=${item.id}`)).json())));
 assert.deepEqual(bodies.map(body=>body.payload).sort((a,b)=>a.contents.length-b.contents.length),payloads);
 for(const body of bodies){assert.equal(body.partsFormat,undefined);assert.match(body.systemPrompt,/Project entries/);}
 // 디버그 기록에는 본문 대신 요청 기록의 위치가 남고, payloads 폴더에 같은 본문이 다시 쌓이지 않는다.
 const logged=debugLines.filter(line=>line.event==='provider.request');assert.equal(logged.length,3);
 for(const line of logged){assert.equal(line.data.payload.omitted,'request body is stored once in the request audit');assert.ok(fs.existsSync(line.data.payload.auditFile));assert.ok(line.data.payload.bytes>300000);}
 const sidecars=fs.existsSync(path.join(day,'payloads'))?fs.readdirSync(path.join(day,'payloads')).filter(name=>fs.readFileSync(path.join(day,'payloads',name),'utf8').includes('provider.request')):[];
 assert.deepEqual(sidecars,[]);
});

test('a Pi console attached to a server that cannot read parts keeps writing whole requests',async t=>{
 const {payloads,requests,debugLines}=await piFixture(t,{serverReadsParts:false});
 assert.equal(fs.existsSync(path.join(requests,'parts')),false);
 const bodies=fs.readdirSync(requests).filter(name=>name.endsWith('.json')).map(name=>JSON.parse(fs.readFileSync(path.join(requests,name),'utf8')));
 assert.deepEqual(bodies.map(body=>body.payload).sort((a,b)=>a.contents.length-b.contents.length),payloads);
 // 디버그 기록은 어느 서버에서든 본문을 다시 저장하지 않는다.
 for(const line of debugLines.filter(line=>line.event==='provider.request'))assert.equal(line.data.payload.format,'plain');
});

test('delegated workers are told the server reads parts, and the Claude CLI path stores its request the same way',async t=>{
 assert.match(fs.readFileSync(new URL('../src/workers.mjs',import.meta.url),'utf8'),/type:'init',config:\{[^}]*requestParts:true/);
 assert.match(fs.readFileSync(new URL('../src/worker.mjs',import.meta.url),'utf8'),/writeRequestRecord\(path\.join\(dir,'requests'\),id,record,\{parts:!!config\.requestParts\}\)/);
 const root=temp(t),sessionId='33333333-3333-3333-3333-333333333333',promptText='Fixture system prompt. '+'policy line. '.repeat(400);
 const spawnProcess=()=>{const child=new EventEmitter();Object.assign(child,{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),exitCode:0,killed:false});queueMicrotask(()=>{child.stdout.write(JSON.stringify({type:'system',subtype:'init',session_id:sessionId})+'\n');child.stdout.write(JSON.stringify({type:'result',session_id:sessionId,result:'Done',usage:{input_tokens:1}})+'\n');});return child;};
 for(const [id,requestParts] of [['parts',true],['whole',false]]){
  await runClaude({worker:{id,model:'claude-opus-5-5'},project:{path:root},promptText,message:'Mock only',runtimeDir:root,spawnProcess,requestParts});
  const dir=path.join(root,'workers',id,'requests'),file=path.join(dir,fs.readdirSync(dir).find(name=>name.endsWith('.json')));
  assert.equal(fs.existsSync(path.join(dir,'parts')),requestParts);
  const record=readRequestRecord(file);assert.equal(record.systemPrompt,promptText);assert.equal(record.payload.user,'Mock only');assert.equal(record.partsFormat,undefined);
 }
});

test('records written whole in the past are converted in place, verified, and keep their time; a dry run changes nothing',t=>{
 const dir=temp(t),originals=new Map(),old=new Date('2026-11-05T08:00:00Z');
 for(let turns=1;turns<=5;turns++){const record=request('r'+turns,turns),file=writeRequestRecord(dir,record.id,record,{parts:false}).file,at=new Date(old.getTime()+turns*60000);fs.utimesSync(file,at,at);originals.set(record.id,{record,at});}
 // 방금 쓰인 기록은 쓰는 중일 수 있어 건너뛴다.
 writeRequestRecord(dir,'fresh',request('fresh',2),{parts:false});
 const before=folderBytes(dir),listing=()=>fs.readdirSync(dir).sort().map(name=>name+':'+fs.statSync(path.join(dir,name)).size).join('|'),snapshot=listing();
 const plan=compactRequestFolder(dir);
 assert.equal(listing(),snapshot,'a dry run leaves every file as it was');
 assert.deepEqual({files:plan.files,converted:plan.converted,recent:plan.recent,failed:plan.failed},{files:6,converted:5,recent:1,failed:0});
 assert.equal(plan.bytesBefore,before);assert.ok(plan.bytesAfter<before*0.6,`planned ${plan.bytesAfter} of ${before}`);
 const done=compactRequestFolder(dir,{apply:true});
 assert.deepEqual({converted:done.converted,recent:done.recent,failed:done.failed},{converted:5,recent:1,failed:0});
 // 모의 측정이 말한 크기와 실제로 남은 크기가 같다.
 assert.equal(done.bytesAfter,plan.bytesAfter);assert.equal(folderBytes(dir),done.bytesAfter);
 for(const [id,{record,at}] of originals){const file=path.join(dir,id+'.json');assert.deepEqual(readRequestRecord(file),record);assert.equal(JSON.parse(fs.readFileSync(file,'utf8')).partsFormat,1);assert.equal(fs.statSync(file).mtimeMs,at.getTime());}
 assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'fresh.json'),'utf8')).partsFormat,undefined);
 assert.deepEqual(fs.readdirSync(dir).filter(name=>name.endsWith('.tmp')),[]);
 // 다시 돌려도 더 바뀌는 것이 없다.
 const again=compactRequestFolder(dir,{apply:true});assert.deepEqual({converted:again.converted,alreadyParts:again.alreadyParts,recent:again.recent},{converted:0,alreadyParts:5,recent:1});assert.equal(folderBytes(dir),done.bytesAfter);
});

test('a record that does not read back identically is left untouched',t=>{
 const dir=temp(t),record=request('r1',2),file=writeRequestRecord(dir,'r1',record,{parts:false}).file,at=new Date('2026-11-05T08:00:00Z');fs.utimesSync(file,at,at);
 const original=fs.readFileSync(file,'utf8');
 // 조각 폴더 자리에 파일이 있어 조각을 쓸 수 없는 경우.
 fs.writeFileSync(path.join(dir,'parts'),'not a folder');
 const result=compactRequestFolder(dir,{apply:true});
 assert.equal(result.failed,1);assert.equal(result.converted,0);assert.equal(fs.readFileSync(file,'utf8'),original);assert.equal(fs.existsSync(file+'.compact.tmp'),false);
});

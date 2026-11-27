import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Store} from './fixtures/closing-store.mjs';
import {Library} from '../src/library.mjs';
import {Intake} from '../src/intake.mjs';
import {createApp} from '../src/server.mjs';
import {fixtureProjects} from './fixtures/workspace.mjs';
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function fixture(t,resolve){const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-intake-'));fs.mkdirSync(path.join(root,'projects','existing'),{recursive:true});const runtime=path.join(root,'runtime'),store=new Store(runtime),library=new Library(fixtureProjects(root),store);const project=library.list()[0],externalBridge={get:id=>{if(id!=='connection')throw Error('No connection');return {worker:{id:'worker'},project};}};const intake=new Intake({runtime,store,library,externalBridge,resolve});t.after(async()=>{await intake.close();fs.rmSync(root,{recursive:true,force:true});});return {intake,store,library,project,runtime,root,externalBridge};}

test('thinking level is immutable and retained across failure, retry, clarification and legacy records',async t=>{
 const levels=[];const f=fixture(t,async input=>{levels.push(input.thinkingLevel);if(levels.length===1)throw Error('unavailable');return levels.length===2?{type:'clarify',question:'Which project?'}:{type:'existing',projectId:f.project.id};});
 assert.equal((await f.intake.submit({id:'level',instruction:'task',thinkingLevel:'off'})).thinkingLevel,'off');
 assert.throws(()=>f.intake.submit({id:'level',thinkingLevel:'high',retry:true}),{status:409});
 assert.equal((await f.intake.submit({id:'level',retry:true})).status,'clarification');
 const restored=new Intake({...f,resolve:f.intake.resolve});await restored.submit({id:'level',answer:'existing',revision:0});await restored.close();
 assert.deepEqual(levels,['off','off','off']);assert.equal(f.intake.read('level').thinkingLevel,'off');
 f.intake.save({id:'legacy',instruction:'old task',provider:'gpt',status:'failed',revision:0,answers:[]});
 assert.throws(()=>f.intake.submit({id:'legacy',thinkingLevel:'high',retry:true}),{status:409});
 await f.intake.submit({id:'legacy',thinkingLevel:'medium',retry:true});assert.equal(levels.at(-1),'medium');
 const fresh=await f.intake.submit({id:'default',instruction:'new task'});assert.equal(fresh.thinkingLevel,'medium');
 for(const thinkingLevel of ['invalid','',null,1])assert.throws(()=>f.intake.submit({id:'invalid',instruction:'task',thinkingLevel}),{status:400});
 assert.equal(fs.existsSync(f.intake.file('invalid')),false);
});

test('one original instruction routes once, survives restart and has exactly one dispatch grant',async t=>{
 let calls=0,release;const f=fixture(t,async()=>{calls++;await new Promise(resolve=>release=resolve);return {type:'existing',projectId:f.project.id,reason:'same purpose'};});const instruction='  실제 작업 지시\n원문 그대로  ';
 const first=f.intake.submit({id:'first',instruction,provider:'',model:''}),duplicate=f.intake.submit({id:'first',instruction,provider:'',model:''});await tick();assert.equal(calls,1);assert.equal(f.intake.get('first').status,'routing');release();assert.equal((await first).project.id,f.project.id);assert.deepEqual(await duplicate,await first);
 assert.equal(f.intake.get('first').instruction,instruction);assert.throws(()=>f.intake.submit({id:'first',instruction:'changed'}),/변경/);
 const args={workerId:'worker',connectionId:'connection'};assert.equal(f.intake.claim('first',args).dispatch,true);assert.equal(f.intake.claim('first',args).dispatch,false);
 const restored=new Intake({...f,resolve:()=>{throw Error('must not replay');}});assert.equal(restored.claim('first',args).dispatch,false);assert.equal((await restored.submit({id:'first',instruction,retry:true})).status,'claimed');
 const delivered=restored.delivered('first',{...args,sessionFile:'original.jsonl'});assert.equal(delivered.status,'delivered');assert.equal(restored.delivered('first',args).delivery.sessionFile,'original.jsonl');assert.equal(calls,1);await restored.close();
});

test('ambiguous purpose asks one question and retains original plus deduplicated clarification',async t=>{
 const inputs=[];const f=fixture(t,async input=>{inputs.push(input.instruction);return inputs.length===1?{type:'clarify',question:'어느 제품의 로그인 화면인가요?'}:{type:'existing',projectId:f.project.id};});
 const first=await f.intake.submit({id:'ambiguous',instruction:'로그인 화면을 고쳐줘'});assert.equal(first.status,'clarification');assert.equal(first.revision,0);
 const answer={id:'ambiguous',instruction:first.instruction,answer:'기존 앱',revision:0};const second=await f.intake.submit(answer);assert.equal(second.status,'routed');assert.equal(second.instruction,'로그인 화면을 고쳐줘');assert.match(inputs[1],/기존 앱/);
 await f.intake.submit(answer);assert.equal(inputs.length,2);assert.equal(second.answers.length,1);assert.throws(()=>f.intake.submit({...answer,answer:'다른 앱'}),/변경/);
});

test('new purpose creates only a library project and replays saved decision without classifying again',async t=>{
 let calls=0;const f=fixture(t,async()=>{calls++;return {type:'new',newProject:{name:'새 작업',slug:'new-work'},reason:'new purpose'};});
 const record=await f.intake.submit({id:'new',instruction:'새로운 앱을 만들어줘'});assert.equal(record.project.path,path.join(f.root,'projects','new-work'));assert.equal(fs.existsSync(record.project.path),true);assert.equal(f.library.list().length,2);await f.intake.submit({id:'new'});assert.equal(calls,1);
 const saved={...record,status:'routing'};delete saved.project;f.intake.save(saved);assert.equal(f.intake.get('new').status,'interrupted');const recovered=await f.intake.submit({id:'new'});assert.equal(recovered.project.id,record.project.id);assert.equal(calls,1);assert.equal(f.library.list().length,2);
});

test('unknown routing outcome never silently retries and failed routing requires deliberate retry',async t=>{
 let calls=0;const f=fixture(t,async()=>{calls++;if(calls===1)throw Error('provider unavailable');return {type:'existing',projectId:f.project.id};});
 assert.equal((await f.intake.submit({id:'retry',instruction:'작업'})).status,'failed');await f.intake.submit({id:'retry'});assert.equal(calls,1);assert.equal((await f.intake.submit({id:'retry',retry:true})).status,'routed');assert.equal(calls,2);
 f.intake.save({id:'uncertain',instruction:'다른 작업',provider:'gpt',status:'routing',answers:[],revision:0});assert.equal((await f.intake.submit({id:'uncertain'})).status,'interrupted');assert.equal(calls,2);
 assert.throws(()=>f.intake.claim('uncertain',{workerId:'worker',connectionId:'connection'}),/일치|분류/);
});

test('invalid saved decision can be reclassified and notification failure cannot undo a durable route or claim',async t=>{
 let calls=0;const f=fixture(t,async()=>{calls++;return {type:'existing',projectId:f.project.id};});
 f.intake.save({id:'stale',instruction:'원문',provider:'gpt',status:'routing',answers:[],revision:0,decision:{type:'existing',projectId:'removed-project'}});
 assert.equal((await f.intake.submit({id:'stale'})).status,'failed');assert.equal(f.intake.get('stale').decision,undefined);assert.equal(calls,0);
 f.store.event=()=>{throw Error('notification unavailable');};f.store.debug={write:()=>{throw Error('debug unavailable');}};assert.equal((await f.intake.submit({id:'stale',retry:true})).status,'routed');assert.equal(calls,1);
 const args={workerId:'worker',connectionId:'connection'};assert.equal(f.intake.claim('stale',args).dispatch,true);assert.equal(f.intake.get('stale').status,'claimed');assert.equal(f.intake.claim('stale',args).dispatch,false);
});

test('real HTTP intake stores first instruction before attaching Pi and blocks service stop during classification',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-intake-http-'));fs.mkdirSync(path.join(root,'projects','example'),{recursive:true});let release;const app=await createApp({projects:fixtureProjects(root),runtime:path.join(root,'runtime'),port:0,resolveProjectIntent:async({library})=>{await new Promise(resolve=>release=resolve);return {type:'existing',projectId:library.list()[0].id};}});t.after(async()=>{await app.close();fs.rmSync(root,{recursive:true,force:true});});
 const post=(route,body)=>fetch(app.url+route,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});const pending=post('/api/intake',{id:'http',instruction:'원하는 작업'});while(!release)await tick();
 assert.equal((await (await fetch(app.url+'/api/intake/http')).json()).status,'routing');assert.equal((await post('/api/service/stop',{})).status,409);release();const result=await (await pending).json();assert.equal(result.status,'routed');assert.equal(result.instruction,'원하는 작업');assert.equal(app.store.state.workers.length,0);assert.equal(app.externalBridge.connections.size,0);
});


test('intake surface identity is immutable and claim cannot cross surfaces',async t=>{
 const f=fixture(t,async()=>({type:'existing',projectId:f.project.id}));
 const record=await f.intake.submit({id:'surface-intake',instruction:'task',surfaceId:'left'});
 assert.equal(record.surfaceId,'left');
 for(const surfaceId of [undefined,'right'])assert.throws(()=>f.intake.submit({id:record.id,surfaceId}),{status:409});
 assert.throws(()=>f.intake.claim(record.id,{workerId:'worker',connectionId:'connection'}),{status:409});
 f.externalBridge.get=()=>({worker:{id:'worker'},project:f.project,surfaceId:'left'});
 assert.equal(f.intake.claim(record.id,{workerId:'worker',connectionId:'connection'}).dispatch,true);
 assert.equal(f.intake.delivered(record.id,{workerId:'worker',connectionId:'connection'}).surfaceId,'left');
});

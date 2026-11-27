import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {routePiInstruction,intakePrompt,claimPiInstruction,saveIntakeDraft} from '../src/pi-cli.mjs';
test('instruction-first routing preserves whitespace and only asks clarification on demand',async()=>{
 const values=['다른 설명\n그대로'],calls=[],statuses=[];
 const result=await routePiInstruction({id:'fixed',instruction:'  원문 지시  ',ask:async()=>values.shift(),onStatus:status=>statuses.push(status),request:async(route,body)=>{calls.push({route,body});return calls.length===1?{id:'fixed',status:'clarification',revision:2,question:'대상은?'}:{id:'fixed',status:'routed',instruction:'  원문 지시  ',answers:[{text:'다른 설명\n그대로'}],project:{id:'p'}};}});
 assert.equal(calls.length,2);assert.equal(calls[0].body.instruction,'  원문 지시  ');assert.deepEqual(calls[1].body,{id:'fixed',instruction:'  원문 지시  ',answer:'다른 설명\n그대로',revision:2});assert.equal(intakePrompt(result),'  원문 지시  \n\n[사용자 추가 설명]\n다른 설명\n그대로');assert.ok(statuses.includes('needs_clarification'));
 assert.deepEqual(values,[],'the only question asked was the clarification');
});
test('an empty instruction is refused before anything is sent',async()=>{
 const calls=[];
 for(const instruction of ['','   \n',undefined])await assert.rejects(routePiInstruction({instruction,ask:async()=>'',request:async()=>calls.push('request'),onDraft:()=>calls.push('draft')}),/지시가 입력되지 않았습니다/);
 assert.deepEqual(calls,[]);
});
test('uncertain route response queries durable id before any repeat POST',async()=>{
 const calls=[];const result=await routePiInstruction({id:'fixed',instruction:'do it',ask:async()=>assert.fail('nothing to ask'),request:async(route,body)=>{calls.push({route,body});if(body)throw Error('response lost');return {id:'fixed',status:'routed',instruction:'do it',project:{id:'p'}};}});assert.equal(result.project.id,'p');assert.deepEqual(calls.map(c=>c.route),['/api/intake','/api/intake/fixed']);
});
test('only explicit retry repeats failed readonly routing with same id and original text',async()=>{
 const answers=['r'],bodies=[];await routePiInstruction({id:'fixed',instruction:'  instruction  ',ask:async()=>answers.shift(),request:async(route,body)=>{bodies.push(body);return bodies.length===1?{status:'failed',error:'retry later'}:{status:'routed',project:{id:'p'}};}});assert.equal(bodies[1].retry,true);assert.equal(bodies[1].id,'fixed');assert.equal(bodies[1].instruction,'  instruction  ');
});
test('a multi-line instruction keeps its blank lines and whitespace',async()=>{
 let original;await routePiInstruction({instruction:'one  \n\n two',ask:async()=>assert.fail('nothing to ask'),request:async(route,body)=>{original=body.instruction;return {status:'routed',project:{id:'p'}};}});assert.equal(original,'one  \n\n two');
});
test('unknown claim cannot replay, and already claimed returns no dispatch',async()=>{
 const calls=[],record={id:'i'},monitor={workerId:'w',connectionId:'c'};await assert.rejects(claimPiInstruction({record,monitor,request:async(route,body)=>{calls.push({route,body});if(body)throw Error('lost response');return {status:'claimed'};}}),/다시 전송하지 않았습니다/);assert.equal(calls.length,2);assert.equal(calls.filter(c=>c.body).length,1);
 assert.equal((await claimPiInstruction({record,monitor,request:async()=>({dispatch:false,status:'claimed'})})).dispatch,false);
});

test('retry after failed clarification does not resubmit the already persisted answer revision',async()=>{
 const answers=['clarification','r'],bodies=[];await routePiInstruction({id:'fixed',instruction:'original',ask:async()=>answers.shift(),request:async(route,body)=>{bodies.push(body);return bodies.length===1?{status:'clarification',question:'which?',revision:0}:bodies.length===2?{status:'failed',error:'classification failed'}:{status:'routed',project:{id:'p'}};}});assert.deepEqual(bodies[2],{id:'fixed',instruction:'original',retry:true});
});

test('raw instruction is atomically saved before first network call and survives uncertain failure',async t=>{
 const runtime=fs.mkdtempSync(path.join(os.tmpdir(),'ade-intake-draft-'));t.after(()=>fs.rmSync(runtime,{recursive:true,force:true}));const answers=[''];let file;
 await assert.rejects(routePiInstruction({id:'draft-fixture',instruction:' original \nexact ',ask:async()=>answers.shift(),onDraft:draft=>{file=saveIntakeDraft(runtime,draft);},request:async()=>{assert.equal(JSON.parse(fs.readFileSync(file,'utf8')).instruction,' original \nexact ');throw Error('offline');}}),/접수 ID/);
 const saved=JSON.parse(fs.readFileSync(file,'utf8'));assert.equal(saved.status,'unconfirmed');assert.equal(saved.instruction,' original \nexact ');assert.equal(saved.id,'draft-fixture');
});

test('surface identity survives instruction clarification and retry bodies',async()=>{
 const bodies=[];let n=0;
 const result=await routePiInstruction({surfaceId:'left',id:'named',instruction:'original',ask:async()=>++n===1?'detail':'r',request:async(_route,body)=>{bodies.push(body);return bodies.length===1?{status:'clarification',revision:0}:bodies.length===2?{status:'failed'}:{status:'routed',project:{id:'p'}};}});
 assert.equal(result.status,'routed');assert.ok(bodies.every(body=>body.surfaceId==='left'));
});

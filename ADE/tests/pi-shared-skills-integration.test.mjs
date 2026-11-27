// 실제 ADE 서버와 실제 Pi SDK 세션으로, Pi 메인이 공용 스킬 폴더의 스킬만 싣는지 본다. 모델 응답은 대본이다.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {ModelRuntime} from '@earendil-works/pi-coding-agent';
import {InMemoryCredentialStore,createAssistantMessageEventStream} from '@earendil-works/pi-ai';
import {createApp} from '../src/server.mjs';
import {connectPiMonitor} from '../src/pi-monitor-client.mjs';
import {createPiHost,sharedSkillPaths} from '../src/pi-host.mjs';
import {fixtureProjects} from './fixtures/workspace.mjs';

// 공용 스킬 폴더에 둘 시험용 스킬. 실제 intent 스킬과 같은 꼴이다(이름, 설명, 본문의 '이어가기' 절).
const skillText=['---','name: intent','description: 큰 작업의 완료 기준과 하지 않는 것을 확정해 의도 파일로 저장한다. 시험할 때 쓴다.','---','','# 의도 확정','','## 이어가기','','앞서 저장한 의도 파일을 읽고 이어서 묻는다.',''].join('\n');

async function fixture(t,{withSkill}){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-skills-host-'));fs.mkdirSync(path.join(root,'projects','fixture'),{recursive:true});
 if(withSkill){const dir=path.join(root,'tools','shared-settings','skills','intent');fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,'SKILL.md'),skillText);}
 // 프로젝트 안의 스킬은 실리지 않아야 한다.
 for(const base of ['.agents','.pi']){const dir=path.join(root,'projects','fixture',base,'skills','local-only');fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,'SKILL.md'),['---','name: local-only','description: 프로젝트 안에만 있는 스킬. 시험할 때 쓴다.','---','','본문',''].join('\n'));}
 const runtimeDir=path.join(root,'runtime');let app,monitor,host;const payloads=[];
 t.after(async()=>{await host?.runtime.session.abort();await host?.runtime.dispose();await host?.close();await monitor?.close();await app?.close();fs.rmSync(root,{recursive:true,force:true});});
 app=await createApp({projects:fixtureProjects(root),runtime:runtimeDir,port:0});
 app.workers.providers=[{id:'gpt',label:'GPT',name:'GPT',available:true,reason:'',model:'gpt-6-astra'}];app.workers.refresh=async()=>app.workers.providers;
 const modelRuntime=await ModelRuntime.create({credentials:new InMemoryCredentialStore(),modelsPath:null,refreshOnCreate:false,allowModelNetwork:false});modelRuntime.hasConfiguredAuth=()=>true;modelRuntime.getAuth=async()=>({auth:{apiKey:'mock'}});
 modelRuntime.streamSimple=(model,context)=>{const stream=createAssistantMessageEventStream();queueMicrotask(()=>{payloads.push(context);const message={role:'assistant',content:[{type:'text',text:'확인'}],api:model.api,provider:model.provider,model:model.id,usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'stop',timestamp:Date.now()};stream.push({type:'done',reason:'stop',message});stream.end(message);});return stream;};
 monitor=await connectPiMonitor({runtimeDir,server:app.url,projectId:app.library.list()[0].id,provider:'gpt',model:'gpt-6-astra',onCommand:message=>host?.command(message)});
 host=await createPiHost({monitor,runtimeDir,skillsDir:path.join(root,'tools','shared-settings','skills'),triad:'off',modelRuntimeFactory:async()=>({modelRuntime,getModel:()=>modelRuntime.getModel('openai-codex','gpt-6-astra')})});await host.runtime.session.bindExtensions({});
 const type=async text=>{await host.runtime.session.prompt(text);await monitor.flush();};
 return {root,payloads,type,system:()=>host.runtime.session.systemPrompt};
}
const userText=context=>context.messages.filter(m=>m.role==='user').map(m=>typeof m.content==='string'?m.content:m.content.map(part=>part.text??'').join('')).join('\n');

test('공용 스킬 폴더가 있으면 그 경로만 돌려주고 없으면 비운다',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-skills-path-'));
 try{
  const dir=path.join(root,'skills');
  assert.deepEqual(sharedSkillPaths(null),[]);
  assert.deepEqual(sharedSkillPaths(dir),[]);
  fs.mkdirSync(dir,{recursive:true});
  assert.deepEqual(sharedSkillPaths(dir),[dir]);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('Pi 메인의 시스템 프롬프트에 intent 스킬의 이름과 설명이 실리고 /skill:intent가 본문을 불러온다',async t=>{
 const f=await fixture(t,{withSkill:true});
 await f.type('안녕');
 const system=f.system();
 assert.match(system,/<name>intent<\/name>/);
 assert.match(system,/의도 파일로 저장/);
 assert.ok(system.includes(path.join(f.root,'tools','shared-settings','skills','intent','SKILL.md')),'스킬 파일 경로가 프롬프트에 없다');
 assert.doesNotMatch(system,/local-only/);
 await f.type('/skill:intent 이어가기 세션 창 배치');
 const sent=userText(f.payloads.at(-1));
 assert.match(sent,/## 이어가기/);
 assert.match(sent,/이어가기 세션 창 배치/);
 assert.equal(f.system(),system,'지시 사이에 시스템 프롬프트가 달라졌다');
});

test('공용 스킬 폴더가 없으면 스킬 절이 프롬프트에 없다',async t=>{
 const f=await fixture(t,{withSkill:false});
 await f.type('안녕');
 assert.match(f.system(),/Working directory:/);
 assert.doesNotMatch(f.system(),/<available_skills>/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {resolveProjectIntent,projectIntentCatalog} from '../src/project-router.mjs';

function fixture(t){const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-route-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));const projects=[{id:'editor',name:'Text Studio',path:path.join(root,'editor'),description:'Edit documents and text'},{id:'garden',name:'Garden Planner',path:path.join(root,'garden'),description:'Plan planting and watering'}];for(const project of projects){fs.mkdirSync(project.path);fs.writeFileSync(path.join(project.path,'README.md'),project.description+'\n'+('metadata '.repeat(10000)));}return {root,projects,library:{list:()=>projects}};}

test('exact name/path selects existing project without generation; negation and generic intent use semantics',async t=>{
 const {library,projects}=fixture(t);let calls=0;
 const classify=async input=>{calls++;assert.match(input.instruction,/instead|watering/);assert.equal(input.catalog.length,2);assert.ok(input.catalog[1].readme.includes('planting'));return {projectId:'garden',reason:'Planting project matches the task'};};
 assert.equal((await resolveProjectIntent({library,instruction:projects[0].path,classify})).projectId,'editor');assert.equal((await resolveProjectIntent({library,instruction:'Text Studio',classify})).projectId,'editor');assert.equal(calls,0);
 assert.equal((await resolveProjectIntent({library,instruction:'Use Garden Planner instead of Text Studio',classify})).projectId,'garden');assert.equal((await resolveProjectIntent({library,instruction:'Add watering reminders for the plants',classify})).projectId,'garden');assert.equal(calls,2);
});

test('new and ambiguous results are proposals only and preserve library/files',async t=>{
 const {root,projects,library}=fixture(t),before=JSON.stringify(projects),files=fs.readdirSync(root);
 const result=await resolveProjectIntent({library,instruction:'Create a new astronomy project',classify:async()=>({newProject:{name:'Star Atlas',slug:'star-atlas'},reason:'New domain'})});assert.equal(result.type,'new');assert.equal(result.newProject.slug,'star-atlas');
 const ambiguous=await resolveProjectIntent({library,instruction:'Continue that project',classify:async()=>JSON.stringify({clarify:'문서 편집기와 정원 중 어느 작업을 이어갈까요?'})});assert.equal(ambiguous.type,'clarify');assert.match(ambiguous.question,/어느/);assert.equal(JSON.stringify(projects),before);assert.deepEqual(fs.readdirSync(root),files);
});

test('invalid classification never guesses, creates, or hides provider failure',async t=>{
 const {library}=fixture(t);for(const value of ['not JSON','```json\n{"projectId":"editor"}\n```',{projectId:'foreign'},{projectId:'editor',newProject:{name:'x',slug:'x'}},{newProject:{name:'x',slug:'../unsafe'}},{newProject:{name:'x',slug:'CON'}},{clarify:''},null])await assert.rejects(resolveProjectIntent({library,instruction:'Some task',classify:async()=>value}),error=>error.code?.startsWith('PROJECT_ROUTE_'));
 await assert.rejects(resolveProjectIntent({library,instruction:'Some task',classify:async()=>{throw Error('Synthetic provider failure');}}),/Synthetic provider failure/);
 const controller=new AbortController();controller.abort();let called=false;await assert.rejects(resolveProjectIntent({library,instruction:'Some task',signal:controller.signal,classify:async()=>{called=true;}}),{name:'AbortError'});assert.equal(called,false);
});

test('catalog contains every project with bounded metadata rather than histories or credentials',t=>{
 const {projects}=fixture(t);const extended=Array.from({length:200},(_,i)=>({...projects[i%2],id:String(i),name:'Project '+i,description:'"'.repeat(5000),history:'HISTORY_SENTINEL',apiKey:'CREDENTIAL_SENTINEL'}));const catalog=projectIntentCatalog(extended),serialized=JSON.stringify(catalog);assert.equal(catalog.length,200);assert.ok(serialized.length<180000);assert.doesNotMatch(serialized,/HISTORY_SENTINEL|CREDENTIAL_SENTINEL/);assert.ok(catalog.every(project=>project.description.length+project.readme.length<=1536));
});

test('routing passes selected thinking level to classifiers and real stream options',async t=>{
 const {library}=fixture(t);
 for(const level of [undefined,'off','minimal','low','medium','high','xhigh','max']){
  const expected=level??'medium';let options,closed=false;
  await resolveProjectIntent({library,instruction:'Route this task',thinkingLevel:level,classify:async input=>{assert.equal(input.thinkingLevel,expected);return {projectId:'editor'};}});
  await resolveProjectIntent({library,instruction:'Route this task',thinkingLevel:level,createRuntimeImpl:async()=>({providers:[],getModel:()=>({provider:'test',id:'model'}),close:()=>{closed=true;},modelRuntime:{streamSimple:(_model,_request,value)=>{options=value;return {result:async()=>({stopReason:'stop',content:[{type:'text',text:'{"projectId":"editor"}'}]})};}}})});
  assert.equal(options.reasoning,expected==='off'?undefined:expected);assert.equal(options.maxRetries,0);assert.equal(closed,true);
 }
 let called=false;await assert.rejects(resolveProjectIntent({library,instruction:'Text Studio',thinkingLevel:'invalid',classify:async()=>{called=true;}}),{code:'PROJECT_ROUTE_INVALID'});assert.equal(called,false);
});

test('a first-line "<name or alias>:" prefix that names one project is decided without the model',async t=>{
 const {library,projects}=fixture(t);projects[0].aliases=['TS','Shared'];projects[1].aliases=['shared','https','c','std'];let calls=0;
 const classify=async()=>{calls++;return {projectId:'garden',reason:'semantic'};};
 const route=instruction=>resolveProjectIntent({library,instruction,classify});
 assert.deepEqual(await route('  ts: 표 머리말 고치기'),{type:'existing',projectId:'editor',reason:'Project name or alias prefix'});
 assert.equal((await route('Garden Planner: 물 주기 알림 넣기\n둘째 줄')).projectId,'garden');assert.equal((await route('c:')).projectId,'garden');assert.equal(calls,0);
 // 둘 이상에 맞는 접두, 접두 없음, 어느 것과도 안 맞는 접두, 문장 안의 이름, 둘째 줄의 접두는 모델이 가른다.
 // 쌍점 뒤에 빈칸이나 줄 끝이 없으면 접두가 아니다: 주소, 드라이브 경로, 코드 표기.
 for(const instruction of ['Shared: 공용 설정','Text Studio 말고 정원 쪽을 해 줘','Unknown: 무언가','오늘 할 일\nTS: 무언가','https://example.com 열어 보기','C:\\work\\a.txt 고치기','std::vector 설명'])await route(instruction);
 assert.equal(calls,7);
});

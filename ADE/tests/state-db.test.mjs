import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {Store} from './fixtures/closing-store.mjs';
import {Team} from '../src/team.mjs';
import {Workers} from '../src/workers.mjs';
import {createApp} from '../src/server.mjs';
import {DB_FILE,LEGACY_BACKUP,conversationKey} from '../src/state-db.mjs';
import {fixtureProjects} from './fixtures/workspace.mjs';

const temp=t=>{const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-state-db-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:8,retryDelay:100}));return root;};
// 서버를 먼저 닫아야 Windows에서 임시 폴더를 지울 수 있다. 정리를 한 훅에 묶는다.
async function serve(t,prepare){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-state-db-')),runtime=path.join(root,'runtime');fs.mkdirSync(runtime,{recursive:true});prepare?.({root,runtime});
 const original=Workers.prototype.refresh;Workers.prototype.refresh=async function(){this.providers=[];return [];};
 let app;try{app=await createApp({projects:fixtureProjects(root),runtime,port:0});}finally{Workers.prototype.refresh=original;}
 t.after(async()=>{await app.close();fs.rmSync(root,{recursive:true,force:true,maxRetries:8,retryDelay:100});});
 return {root,runtime,app};
}
const task=i=>({id:'t'+i,ownerId:'owner',projectId:'p',workerId:'w',status:'completed',title:'task '+i,instruction:'원래 지시 '+i,output:('원문 결과 '+i+' ').repeat(2000),files:['original.txt'],interventions:[{text:'수정 맥락 '+i}],createdAt:new Date(1700000000000+i).toISOString()});
const backup=(root,name)=>path.join(root,LEGACY_BACKUP,name);
function legacyArchive(root,tasks=[],messages=[]){
 const db=new DatabaseSync(path.join(root,'history.sqlite'));
 db.exec('CREATE TABLE archive_identity(id TEXT PRIMARY KEY);CREATE TABLE tasks(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE NOT NULL,owner TEXT,project TEXT,worker TEXT,status TEXT,meta TEXT NOT NULL,body TEXT NOT NULL);CREATE TABLE messages(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE NOT NULL,project TEXT,worker TEXT,body TEXT NOT NULL);');
 db.prepare('INSERT INTO archive_identity(id) VALUES(?)').run('archive-1');
 for(const t of tasks)db.prepare('INSERT INTO tasks(id,owner,project,worker,status,meta,body) VALUES(?,?,?,?,?,?,?)').run(t.id,t.ownerId,t.projectId,t.workerId,t.status,'{}',JSON.stringify(t));
 for(const m of messages)db.prepare('INSERT INTO messages(id,project,worker,body) VALUES(?,?,?,?)').run(m.id,m.projectId??null,m.workerId??null,JSON.stringify(m));
 db.close();
}

test('migration keeps exact originals, moves the old files aside and restarts with a bounded working set',t=>{
 const root=temp(t),tasks=Array.from({length:160},(_,i)=>task(i)),messages=tasks.map(item=>({id:'m'+item.id,projectId:'p',workerId:'w',text:item.instruction}));
 const original=JSON.stringify({workers:[{id:'w',provider:'gemini'}],projects:[],artifacts:[],tasks,messages});fs.writeFileSync(path.join(root,'state.json'),original);
 const store=new Store(root);
 assert.ok(store.state.tasks.length<=50);assert.ok(Buffer.byteLength(JSON.stringify(store.state.tasks))<=2*1024*1024);assert.ok(store.state.messages.length<=50);
 assert.deepEqual(store.db.getTask('t0'),tasks[0]);assert.equal(store.db.stats().tasks,160);assert.equal(store.db.stats().messages,160);
 assert.equal(fs.existsSync(path.join(root,'state.json')),false);assert.equal(fs.readFileSync(backup(root,'state.json'),'utf8'),original);
 const restarted=new Store(root);assert.ok(restarted.state.tasks.length<=50);assert.deepEqual(restarted.task('t0'),tasks[0]);
 const team=new Team({store:restarted,workers:{get:()=>({provider:'gemini'})},library:{}});t.after(()=>team.close());
 const full=team.status('owner',{taskIds:['t0'],includeOutput:true});assert.equal(full.tasks[0].output,tasks[0].output);assert.deepEqual(full.tasks[0].interventions,tasks[0].interventions);
 const ids=[];let before;do{const page=team.status('owner',{limit:37,before});ids.push(...page.tasks.map(item=>item.id));before=page.nextBefore;}while(before);
 assert.equal(ids.length,160);assert.equal(new Set(ids).size,160);assert.equal(ids.at(-1),'t0');
});

test('a run is tied to the conversation file its own events name, and to nothing when no event names one',t=>{
 const root=temp(t),file=path.join(root,'pi','main','sessions','a.jsonl');fs.mkdirSync(path.dirname(file),{recursive:true});
 fs.writeFileSync(file,JSON.stringify({type:'session',id:'conversation-a',cwd:root,timestamp:'2026-11-01T00:00:00.000Z'})+'\n'+JSON.stringify({type:'message',message:{role:'user',content:'첫 지시'}})+'\n');
 const rows=[{seq:1,type:'session_ready',workerId:'main',sessionFile:file},{seq:2,type:'run_started',workerId:'main',runId:'r1'},{seq:3,type:'artifact',workerId:'main',artifact:{id:'a1'}},{seq:4,type:'run_finished',workerId:'main',runId:'r1',sessionFile:file},{seq:5,type:'run_started',workerId:'other',runId:'r2'}];
 fs.writeFileSync(path.join(root,'events.jsonl'),rows.map(row=>JSON.stringify(row)).join('\n')+'\n{"incomplete');
 fs.writeFileSync(path.join(root,'state.json'),JSON.stringify({workers:[{id:'main',projectId:'p'}],projects:[],artifacts:[{id:'a1',projectId:'p',path:'a.txt'}]}));
 fs.writeFileSync(path.join(root,'sessions.json'),JSON.stringify({version:2,display:{endedSeconds:25,keepEnded:false,keepSince:null},sessions:[{id:'run:main:r1',kind:'instruction',workerId:'main',runId:'r1',status:'completed',startedAt:'2026-11-01T00:00:01.000Z',openedAt:'2026-11-01T00:00:03.000Z'},{id:'run:other:r2',kind:'instruction',workerId:'other',runId:'r2',status:'completed',startedAt:'2026-11-01T00:00:02.000Z'}]}));
 fs.writeFileSync(path.join(root,'session-seen.json'),JSON.stringify({version:1,since:1000,seen:{['x']:2000}}));
 const store=new Store(root);
 assert.equal(store.db.getRun('run:main:r1').conversationId,conversationKey(file));assert.equal(store.db.getRun('run:other:r2').conversationId,undefined);
 assert.equal(store.state.artifacts[0].runId,'r1');assert.equal(store.seq,5,'a broken last line is skipped and the sequence continues');assert.equal(store.event('next').seq,6);
 assert.equal(store.db.setting('seen_since'),1000);assert.equal(store.db.readMark('x').opened_at,2000);
 assert.equal(store.db.readMark('run:main:r1').opened_at,Date.parse('2026-11-01T00:00:03.000Z'));
 assert.equal(conversationKey(file),crypto.createHash('sha256').update('pi/main/a.jsonl').digest('hex'));
});

test('a repeated event number keeps the first line and does not stop the server from starting',t=>{
 const root=temp(t),rows=[{seq:1,type:'first'},{seq:2,type:'kept'},{seq:2,type:'repeated'},{seq:3,type:'last'}];
 fs.writeFileSync(path.join(root,'events.jsonl'),rows.map(row=>JSON.stringify(row)).join('\n')+'\n');
 const store=new Store(root);assert.deepEqual(store.history().map(event=>event.type),['first','kept','last']);assert.equal(store.seq,3);
 assert.match(fs.readFileSync(backup(root,'events.jsonl'),'utf8'),/repeated/,'the original line stays in the backup');
});

test('a run that never finished takes its conversation from the worker status it logged',t=>{
 const root=temp(t),file=path.join(root,'pi','main','sessions','a.jsonl');fs.mkdirSync(path.dirname(file),{recursive:true});
 fs.writeFileSync(file,JSON.stringify({type:'session',id:'conversation-a',cwd:root})+'\n');
 fs.writeFileSync(path.join(root,'events.jsonl'),JSON.stringify({seq:1,type:'worker_status',workerId:'main',worker:{id:'main',runId:'r1',sessionFile:file}})+'\n');
 fs.writeFileSync(path.join(root,'sessions.json'),JSON.stringify({version:2,sessions:[{id:'run:main:r1',kind:'instruction',workerId:'main',runId:'r1',status:'failed'}]}));
 const store=new Store(root);assert.equal(store.db.getRun('run:main:r1').conversationId,conversationKey(file));
});

test('a restart brings back running work and its parents beyond the recent window',t=>{
 const root=temp(t);let store=new Store(root);const at=i=>new Date(1700000000000+i*1000).toISOString();
 store.db.putRun({id:'task:bad',kind:'task',status:'failed',startedAt:at(0),endedAt:at(0)});
 store.db.putRun({id:'run:w:parent',kind:'instruction',status:'completed',startedAt:at(0),endedAt:at(0)});store.db.putRun({id:'task:live',kind:'task',parentId:'run:w:parent',status:'running',startedAt:at(1)});
 for(let i=0;i<120;i++)store.db.putRun({id:'run:w:'+i,kind:'instruction',status:'completed',startedAt:at(10+i),endedAt:at(10+i)});
 store.close();store=new Store(root);const ids=new Set(store.sessions.map(session=>session.id));
 for(const id of ['run:w:parent','task:live'])assert.ok(ids.has(id),id);assert.equal(ids.has('task:bad'),false,'an old failure is not kept in memory');assert.equal(store.sessions.length,102);
});

test('a failed migration leaves every original in place and no partial database',t=>{
 const root=temp(t),state=JSON.stringify({historyStorage:{version:1,file:'history.sqlite',archiveId:'archive-1'},workers:[],projects:[],artifacts:[]});fs.writeFileSync(path.join(root,'state.json'),state);
 assert.throws(()=>new Store(root),/archive is missing/);
 assert.equal(fs.readFileSync(path.join(root,'state.json'),'utf8'),state);assert.equal(fs.existsSync(path.join(root,DB_FILE)),false);assert.equal(fs.existsSync(path.join(root,DB_FILE+'.migrating')),false);
 legacyArchive(root);fs.writeFileSync(path.join(root,'state.json'),JSON.stringify({historyStorage:{version:1,file:'history.sqlite',archiveId:'another'},workers:[],projects:[],artifacts:[]}));
 assert.throws(()=>new Store(root),/identity differs/);assert.equal(fs.existsSync(path.join(root,'history.sqlite')),true);
});

test('a state file that disagrees with the archive stops the migration instead of overwriting either',t=>{
 const root=temp(t),item=task(1);legacyArchive(root,[item]);
 const legacy=JSON.stringify({workers:[],projects:[],artifacts:[],tasks:[{...item,output:'obsolete overwrite'}],messages:[]});fs.writeFileSync(path.join(root,'state.json'),legacy);
 assert.throws(()=>new Store(root),/Legacy state conflicts/);assert.equal(fs.readFileSync(path.join(root,'state.json'),'utf8'),legacy);assert.equal(fs.existsSync(path.join(root,DB_FILE)),false);
});

test('active identity, late completion and huge outputs survive the working-set trim',t=>{
 const root=temp(t),store=new Store(root),active={...task(1),status:'running'};store.state.tasks.push(active);store.save();assert.equal(store.task(active.id),active);
 const team=new Team({store,workers:{get:()=>({provider:'gemini'})},library:{}});t.after(()=>team.close());assert.equal(active.status,'interrupted');
 team.update(active,{status:'completed',output:'Z'.repeat(3*1024*1024)});assert.equal(store.state.tasks.includes(active),false);assert.equal(team.result(team.get(active.id)).output.length,3*1024*1024);
 const reference=team.get(active.id);team.update(reference,{error:'saved after eviction'});assert.equal(store.db.getTask(active.id).error,'saved after eviction');
});

test('the recent message cache favors the newest bytes',t=>{
 const root=temp(t),store=new Store(root);store.state.messages=Array.from({length:4},(_,i)=>({id:'message'+i,text:String(i).repeat(900000)}));store.save();
 assert.deepEqual(store.state.messages.map(item=>item.id),['message2','message3']);assert.deepEqual(new Store(root).state.messages.map(item=>item.id),['message2','message3']);assert.equal(store.db.stats().messages,4);
});

test('task pages return bounded tails, exact detail restores evicted originals and history downloads in order',async t=>{
 const {root,runtime,app}=await serve(t);
 app.store.state.workers.push({id:'w',provider:'gemini',status:'completed'});app.store.state.tasks.push(...Array.from({length:70},(_,i)=>task(i)));app.store.save();
 const page=await (await fetch(app.url+'/api/tasks?projectId=p&limit=13')).json();assert.equal(page.tasks.length,13);assert.equal(page.hasMore,true);assert.equal(page.tasks[0].id,'t69');assert.ok(page.tasks.every(item=>item.output.length<=16000));
 assert.deepEqual(await (await fetch(app.url+'/api/tasks/t0')).json(),task(0));
 const state=await (await fetch(app.url+'/api/state')).json();assert.equal(state.taskHistory.total,70);assert.ok(state.tasks.length<=50);assert.equal(state.taskHistory.paged,true);
 assert.equal((await fetch(app.url+'/api/tasks?limit=10000')).status,400);
 for(let i=0;i<1203;i++)app.store.event('fixture',{index:i});
 const lines=(await (await fetch(app.url+'/api/history?download=1')).text()).trim().split('\n').map(line=>JSON.parse(line)).filter(event=>event.type==='fixture');
 assert.deepEqual(lines.map(event=>event.index),Array.from({length:1203},(_,i)=>i));
});

test('threads list instructions in place, gather their helpers and open by run, participant or conversation key',async t=>{
 let file,alone;
 const {app}=await serve(t,({root,runtime})=>{
  const project=path.join(root,'projects','sample');fs.mkdirSync(project,{recursive:true});
  file=path.join(runtime,'pi','main','sessions','a.jsonl');alone=path.join(runtime,'pi','main','sessions','old.jsonl');fs.mkdirSync(path.dirname(file),{recursive:true});
  for(const [target,id,text] of [[file,'conversation-a','지시 대화'],[alone,'conversation-old','지시 기록이 없는 옛 대화']])fs.writeFileSync(target,JSON.stringify({type:'session',id,cwd:project,timestamp:'2026-11-01T00:00:00.000Z'})+'\n'+JSON.stringify({type:'message',message:{role:'user',content:text}})+'\n');
 });
 const projectId=app.library.list()[0].id,key=conversationKey(file),at=value=>`2026-11-0${value}T00:00:00.000Z`;
 for(const session of [{id:'run:main:r1',kind:'instruction',projectId,workerId:'main',runId:'r1',conversationId:key,purpose:'첫 번째 지시',status:'completed',startedAt:at(1),endedAt:at(2)},{id:'run:main:r2',kind:'instruction',projectId,workerId:'main',runId:'r2',conversationId:key,purpose:'두 번째 지시',status:'running',startedAt:at(3)},{id:'task:t1',kind:'opinion',projectId,workerId:'h1',runId:'h1r',taskId:'t1',parentId:'run:main:r2',purpose:'의견을 낸다',status:'completed',startedAt:at(4),endedAt:at(5)},{id:'task:t2',kind:'task',projectId,workerId:'h2',runId:'h2r',taskId:'t2',parentId:'run:main:r2',purpose:'검증을 맡는다',status:'failed',error:'검사 실패',startedAt:at(4),endedAt:at(5)}])app.store.db.putRun(session);
 app.store.state.artifacts.push({id:'art',projectId,runId:'h1r',workerId:'h1',path:'보고서.md',name:'보고서.md',kind:'text',version:1});app.store.save();
 const read=async query=>(await fetch(app.url+'/api/threads'+query)).json();
 const all=await read('');assert.deepEqual(all.threads.map(item=>item.id),['run:main:r2','run:main:r1',alone&&conversationKey(alone)].sort((a,b)=>all.threads.findIndex(x=>x.id===a)-all.threads.findIndex(x=>x.id===b)));
 assert.deepEqual(all.counts,{all:3,running:1,failed:1,uncopied:0});
 const lead=all.threads[0];assert.equal(lead.id,'run:main:r2');assert.deepEqual([lead.opinions,lead.tasks,lead.artifacts,lead.hasFailure],[1,1,1,true]);assert.deepEqual(lead.children.map(child=>child.id).sort(),['task:t1','task:t2']);
 assert.equal(all.threads.find(item=>item.id===conversationKey(alone)).kind,'conversation');
 assert.deepEqual((await read('?status=failed')).threads.map(item=>item.id),['run:main:r2']);assert.deepEqual((await read('?q=보고서')).threads.map(item=>item.id),['run:main:r2']);
 const first=await read('?limit=1');assert.equal(first.threads.length,1);const second=await read('?limit=1&cursor='+encodeURIComponent(first.nextCursor));assert.notEqual(second.threads[0].id,first.threads[0].id);
 assert.equal((await read('/'+encodeURIComponent(key))).thread.id,'run:main:r2','a conversation key opens its latest instruction');
 const byChild=await read('/task%3At2');assert.equal(byChild.thread.id,'run:main:r2');assert.deepEqual(byChild.participants.map(item=>item.role).sort(),['director','opinion','task']);assert.equal(byChild.artifacts[0].name,'보고서.md');
 assert.equal((await fetch(app.url+'/api/threads/none')).status,404);
 assert.equal(all.threads.find(item=>item.id==='run:main:r1').unread,false,'ended before the baseline');
 const marked=await (await fetch(app.url+'/api/threads/run%3Amain%3Ar2/read',{method:'POST',headers:{'content-type':'application/json'},body:'{}'})).json();assert.deepEqual(marked.read.sort(),['run:main:r2','task:t1','task:t2']);
});

test('migration backfills evicted instructions and archived tasks into threads without hiding old Pi conversations',async t=>{
 let currentPi,oldPi;
 const {app}=await serve(t,({root,runtime})=>{
  const project=path.join(root,'projects','sample');fs.mkdirSync(project,{recursive:true});
  currentPi=path.join(runtime,'pi','main','sessions','current.jsonl');oldPi=path.join(runtime,'pi','main','sessions','old.jsonl');fs.mkdirSync(path.dirname(currentPi),{recursive:true});
  fs.writeFileSync(currentPi,JSON.stringify({type:'session',id:'conv-current',cwd:project,timestamp:'2026-11-01T00:00:00.000Z'})+'\n'+JSON.stringify({type:'message',message:{role:'user',content:'현재 대화 첫 지시'}})+'\n');
  fs.writeFileSync(oldPi,JSON.stringify({type:'session',id:'conv-old',cwd:project,timestamp:'2026-07-01T00:00:00.000Z'})+'\n'+JSON.stringify({type:'message',timestamp:'2026-07-01T00:00:01.000Z',message:{role:'user',content:'옛 대화 질문'}})+'\n'+JSON.stringify({type:'message',timestamp:'2026-07-01T00:00:02.000Z',message:{role:'assistant',content:[{type:'text',text:'옛 대화 답변'}]}})+'\n');
  const oldDate=new Date('2026-07-01T00:00:02.000Z');fs.utimesSync(oldPi,oldDate,oldDate);
  legacyArchive(runtime,[
   {id:'under-evicted',ownerId:'main',projectId:'p-legacy',workerId:'w1',parentRunId:'r-evicted',parentSession:'current.jsonl',kind:'opinion',triad:{id:'tr1',round:1,seat:1},title:'밀려난 지시의 의견',instruction:'설계 검토 지시',output:'검토 의견 원문',status:'completed',createdAt:'2026-11-01T01:00:02.000Z',finishedAt:'2026-11-01T01:00:05.000Z'},
   {id:'under-old-pi',ownerId:'main',projectId:'p-legacy',workerId:'w1',parentSession:'old.jsonl',kind:'task',title:'옛 대화의 보조 작업',instruction:'옛 보조 지시',output:'옛 보조 결과',files:['a.mjs'],status:'completed',createdAt:'2026-10-01T00:01:00.000Z',finishedAt:'2026-10-01T00:02:00.000Z'},
   {id:'standalone-old',ownerId:'gone',projectId:'p-legacy',workerId:'w1',kind:'task',title:'단독 보관 작업',instruction:'단독 지시',output:'단독 결과',status:'completed',createdAt:'2026-09-01T00:00:00.000Z',finishedAt:'2026-09-01T00:01:00.000Z'},
  ]);
  const events=[
   {seq:1,at:'2026-11-01T01:00:00.000Z',type:'user_message',workerId:'main',projectId:'p-legacy',runId:'r-evicted',text:'밀려난 지시 원문. 세부 설명.'},
   {seq:2,at:'2026-11-01T01:00:01.000Z',type:'run_started',workerId:'main',projectId:'p-legacy',runId:'r-evicted',sessionFile:currentPi},
   {seq:3,at:'2026-11-01T01:00:10.000Z',type:'run_finished',workerId:'main',projectId:'p-legacy',runId:'r-evicted',sessionFile:currentPi,text:'밀려난 지시 완료 응답'},
  ];
  fs.writeFileSync(path.join(runtime,'events.jsonl'),events.map(e=>JSON.stringify(e)).join('\n')+'\n');
  fs.writeFileSync(path.join(runtime,'state.json'),JSON.stringify({historyStorage:{version:1,file:'history.sqlite',archiveId:'archive-1'},projects:[{id:'p-legacy',name:'sample',path:project}],workers:[{id:'main',projectId:'p-legacy',role:'main',provider:'gpt'},{id:'w1',projectId:'p-legacy',role:'worker',provider:'gemini'}],artifacts:[]}));
  fs.writeFileSync(path.join(runtime,'sessions.json'),JSON.stringify({version:2,sessions:[{id:'run:main:r-recent',kind:'instruction',projectId:'p-legacy',workerId:'main',runId:'r-recent',conversationId:conversationKey(currentPi),purpose:'최근 지시',status:'completed',startedAt:'2026-11-02T00:00:00.000Z',endedAt:'2026-11-02T00:01:00.000Z',openedAt:'2026-11-02T00:01:00.000Z'}]}));
  fs.writeFileSync(path.join(runtime,'session-seen.json'),JSON.stringify({version:1,since:Date.parse('2026-08-01T00:00:00.000Z'),seen:{}}));
 });
 const {threads}=await (await fetch(app.url+'/api/threads')).json();
 const ids=threads.map(item=>item.id),oldKey=conversationKey(oldPi);
 assert.deepEqual(ids,['run:main:r-recent','run:main:r-evicted','task:standalone-old',oldKey]);
 assert.ok(threads.every(item=>item.unread===false),'archived completed work is not resurrected as unread');
 const evicted=threads.find(item=>item.id==='run:main:r-evicted');
 assert.equal(evicted.children.length,1);assert.equal(evicted.children[0].id,'task:under-evicted');
 const oldConv=threads.find(item=>item.id===oldKey);
 assert.equal(oldConv.kind,'conversation');assert.deepEqual(oldConv.children.map(c=>c.id),['task:under-old-pi']);
 const detailEvicted=await (await fetch(app.url+'/api/threads/run%3Amain%3Ar-evicted')).json();
 assert.equal(detailEvicted.participants[0].instruction,'밀려난 지시 원문. 세부 설명.');
 assert.equal(detailEvicted.participants[0].output,'밀려난 지시 완료 응답');
 assert.equal(detailEvicted.participants[1].output,'검토 의견 원문');
 const detailOldChild=await (await fetch(app.url+'/api/threads/task%3Aunder-old-pi')).json();
 assert.equal(detailOldChild.thread.id,oldKey);assert.equal(detailOldChild.participants[0].instruction,'옛 보조 지시');assert.equal(detailOldChild.participants[0].output,'옛 보조 결과');
 assert.deepEqual(detailOldChild.messages.map(m=>m.text),['옛 대화 질문','옛 대화 답변']);
});

test('thread detail returns full bodies, tool events and conversation metadata without re-statting cold files',async t=>{
 let mainFile,coldFile;
 const {app}=await serve(t,({root,runtime})=>{
  const project=path.join(root,'projects','sample');fs.mkdirSync(project,{recursive:true});
  mainFile=path.join(runtime,'pi','main','sessions','live.jsonl');coldFile=path.join(runtime,'pi','main','sessions','cold.jsonl');fs.mkdirSync(path.dirname(mainFile),{recursive:true});
  for(const [target,id,title] of [[mainFile,'conv-live','활성 대화'],[coldFile,'conv-cold','식어 있는 대화']])fs.writeFileSync(target,JSON.stringify({type:'session',id,cwd:project,timestamp:'2026-11-05T00:00:00.000Z'})+'\n'+JSON.stringify({type:'message',message:{role:'user',content:title}})+'\n');
 });
 const projectId=app.library.list()[0].id;
 app.store.state.workers.push({id:'main',projectId,role:'main',provider:'gpt',model:'gpt-6-astra',status:'idle',sessionFile:mainFile},{id:'helper',projectId,role:'worker',provider:'claude',model:'claude-opus-5-5',status:'completed'});
 app.store.save();
 const worker=app.workers.get('main'),state={transport:{send(){},isAlive:()=>true,forceStop(){},close:async()=>{}},external:true,teamControllers:new Map(),resolve(){},reject(){}};
 worker.runId='r-live';
 app.workers.applyExecutionEvent(worker,state,{type:'user_message',runId:'r-live',text:'상세 탭 본문 확인 지시'});
 app.workers.applyExecutionEvent(worker,state,{type:'run_started',runId:'r-live',provider:'gpt',model:'gpt-6-astra'});
 app.workers.applyExecutionEvent(worker,state,{type:'tool_start',runId:'r-live',toolCallId:'tc1',name:'read',args:{path:'README.md'}});
 app.workers.applyExecutionEvent(worker,state,{type:'output',runId:'r-live',delta:'조각 1 + '});
 app.workers.applyExecutionEvent(worker,state,{type:'output',runId:'r-live',delta:'조각 2'});
 app.workers.applyExecutionEvent(worker,state,{type:'tool_end',runId:'r-live',toolCallId:'tc1',name:'read'});
 // 60개의 끝난 보조 작업을 넣어 첫 작업(t-evicted)이 메모리 working set(50개) 밖으로 밀려나도 상세에서 원문이 복원되는지 본다.
 for(let i=0;i<60;i++){
  const id=i===0?'t-evicted':'t-fill-'+i;
  const item={id,projectId,ownerId:'main',workerId:'helper',parentRunId:i===0?'r-live':null,kind:i===0?'opinion':'task',title:'보조 '+i,instruction:'보조 지시 '+i,output:'보조 응답 '+i,files:['src/a.mjs'],status:'completed',createdAt:new Date(1700000100000+i*1000).toISOString(),finishedAt:new Date(1700000100500+i*1000).toISOString()};
  app.store.state.tasks.push(item);app.team.update(item,{});
 }
 assert.equal(app.store.state.tasks.some(item=>item.id==='t-evicted'),false,'evicted from memory');
 // 초기 1회 스캔을 마친 뒤에는 식어 있는 대화 파일(cold.jsonl)에 statSync를 다시 치지 않아야 한다.
 await fetch(app.url+'/api/threads?project='+encodeURIComponent(projectId));
 const realStat=fs.statSync;let coldStats=0;
 fs.statSync=function(target,...rest){if(String(target)===coldFile)coldStats++;return realStat.call(this,target,...rest);};
 t.after(()=>{fs.statSync=realStat;});
 await fetch(app.url+'/api/threads?project='+encodeURIComponent(projectId));
 const detail=await (await fetch(app.url+'/api/threads/run%3Amain%3Ar-live')).json();
 assert.equal(coldStats,0,'cold conversation JSONL was not statSync-ed during list or detail');
 assert.equal(detail.conversation.title,'활성 대화');
 const director=detail.participants.find(p=>p.role==='director'),opinion=detail.participants.find(p=>p.id==='task:t-evicted');
 assert.equal(director.instruction,'상세 탭 본문 확인 지시');assert.equal(director.output,'조각 1 + 조각 2');assert.equal(director.toolCount,1);
 assert.equal(director.events.some(e=>e.type==='output'),false);assert.equal(director.events.some(e=>e.type==='tool_start'),true);
 assert.equal(opinion.instruction,'보조 지시 0');assert.equal(opinion.output,'보조 응답 0');assert.deepEqual(opinion.files,['src/a.mjs']);
 const byRun=await (await fetch(app.url+'/api/history?runId=r-live&limit=50')).json();
 assert.ok(byRun.events.length>=4&&byRun.events.every(e=>(e.runId??e.worker?.runId)==='r-live'));
 // 빈 문자열("") 출력도 옛 요약으로 덮이지 않고, Pi 세션 폴더에 새로 생긴 파일은 즉시 목록에 나타난다.
 worker.output='';worker.runId='r-empty';
 app.store.db.putRun({id:'run:main:r-empty',kind:'instruction',projectId,workerId:'main',runId:'r-empty',purpose:'빈 출력 확인',status:'running',lastResponse:'옛 요약',startedAt:'2026-11-06T00:00:00.000Z'});
 const emptyDetail=await (await fetch(app.url+'/api/threads/run%3Amain%3Ar-empty')).json();
 assert.equal(emptyDetail.participants[0].output,'');
 const brandNewFile=path.join(path.dirname(mainFile),'added-later.jsonl');
 fs.writeFileSync(brandNewFile,JSON.stringify({type:'session',id:'conv-added',cwd:app.library.list()[0].path,timestamp:'2026-11-07T00:00:00.000Z'})+'\n'+JSON.stringify({type:'message',message:{role:'user',content:'나중에 추가된 대화'}})+'\n');
 const halfWrittenFile=path.join(path.dirname(mainFile),'half-written.jsonl');
 fs.writeFileSync(halfWrittenFile,'');
 const refreshedList=await (await fetch(app.url+'/api/threads?project='+encodeURIComponent(projectId))).json();
 assert.ok(refreshedList.threads.some(item=>item.id===conversationKey(brandNewFile)),'newly created Pi conversation file is picked up');
 fs.writeFileSync(halfWrittenFile,JSON.stringify({type:'session',id:'conv-half',cwd:app.library.list()[0].path,timestamp:'2026-11-08T00:00:00.000Z'})+'\n'+JSON.stringify({type:'message',message:{role:'user',content:'뒤늦게 헤더가 쓰인 대화'}})+'\n');
 const retriedList=await (await fetch(app.url+'/api/threads?project='+encodeURIComponent(projectId))).json();
 assert.ok(retriedList.threads.some(item=>item.id===conversationKey(halfWrittenFile)),'empty-at-discovery conversation file is retried until header arrives');
});

test('execution events commit atomically, isolate post-commit errors and protect existing artifact ownership',async t=>{
 const root=temp(t),projectDir=path.join(root,'proj'),runtime=path.join(root,'runtime');fs.mkdirSync(projectDir,{recursive:true});fs.mkdirSync(runtime,{recursive:true});
 let store=new Store(runtime);
 store.state.projects.push({id:'p',name:'proj',path:projectDir});
 const workerRef={id:'main',projectId:'p',role:'main',provider:'gpt',status:'idle',runId:null};
 store.state.workers.push(workerRef);
 store.save();
 let committedFrames=0;
 store.on('event',()=>{store.afterCommit(()=>{throw Error('sse listener boom');});store.afterCommit(()=>committedFrames++);});
 workerRef.output='스트리밍 도중 누적된 응답';
 const seqBefore=store.seq;
 assert.throws(()=>store.transaction(()=>{
  workerRef.status='running';workerRef.runId='r-atomic';store.save({worker:workerRef});
  store.event('run_started',{workerId:'main',projectId:'p',runId:'r-atomic'});
  throw Error('simulated mid-event failure');
 }),/simulated mid-event failure/);
 assert.equal(store.seq,seqBefore);assert.equal(committedFrames,0);assert.equal(store.db.getRun('run:main:r-atomic'),undefined);
 assert.equal(workerRef.status,'idle','in-memory worker reference is restored on rollback');assert.equal(workerRef.runId,null);
 assert.equal(workerRef.output,'스트리밍 도중 누적된 응답','unpersisted streaming output survives rollback');
 // 중첩 트랜잭션 실패를 잡으면 안쪽 메모리·DB 변경만 savepoint로 되돌아가고, 바깥 커밋과 나머지 postCommit 콜백은 정상 유지된다.
 store.transaction(()=>{
  store.event('outer_ok',{workerId:'main',projectId:'p'});
  try{store.transaction(()=>{
   store.state.artifacts.unshift({id:'ghost-art',projectId:'p',name:'ghost.md',path:'ghost.md',kind:'markdown',updatedAt:'2026-11-01T00:00:00.000Z'});
   store.event('inner_bad',{workerId:'main',projectId:'p'});
   throw Error('abort inner');
  });}catch{}
 });
 assert.equal(store.seq,seqBefore+1);assert.equal(store.db.lastEventSeq(),store.seq);assert.equal(committedFrames,1);
 assert.equal(store.state.artifacts.some(a=>a.id==='ghost-art'),false,'nested savepoint rollback restores in-memory state');
 // v1으로만 이관된 기존 DB도 다시 열면 과거 지시와 작업 역보충이 멱등으로 수행된다.
 const v1InstPayload=JSON.stringify({seq:999,id:'ev-v1-1',at:'2026-10-04T00:00:00.000Z',type:'user_message',projectId:'p',workerId:'main',runId:'v1-inst',text:'v1 과거 지시 복원'});
 const v1FinPayload=JSON.stringify({seq:1000,id:'ev-v1-2',at:'2026-10-04T00:01:00.000Z',type:'run_finished',projectId:'p',workerId:'main',runId:'v1-inst',text:'v1 과거 응답'});
 store.db.sql('INSERT INTO events(seq,project_id,run_id,worker_id,type,timestamp,payload_json) VALUES(?,?,?,?,?,?,?)').run(999,'p','v1-inst','main','user_message','2026-10-04T00:00:00.000Z',v1InstPayload);
 store.db.sql('INSERT INTO events(seq,project_id,run_id,worker_id,type,timestamp,payload_json) VALUES(?,?,?,?,?,?,?)').run(1000,'p','v1-inst','main','run_finished','2026-10-04T00:01:00.000Z',v1FinPayload);
 store.db.sql('INSERT INTO tasks(id,project_id,worker_id,kind,title,status,created_at,finished_at,body_json) VALUES(?,?,?,?,?,?,?,?,?)').run('v1-only','p','main','task','v1 보충 작업','completed','2026-10-05T00:00:00.000Z','2026-10-05T00:01:00.000Z',JSON.stringify({id:'v1-only',projectId:'p',workerId:'main',kind:'task',title:'v1 보충 작업',status:'completed',createdAt:'2026-10-05T00:00:00.000Z',finishedAt:'2026-10-05T00:01:00.000Z'}));
 store.db.sql("DELETE FROM schema_meta WHERE key='migration_v2_threads_backfill'").run();
 store.close();
 store=new Store(runtime);
 assert.equal(store.db.getRun('task:v1-only')?.title,'v1 보충 작업');
 assert.equal(store.db.getRun('run:main:v1-inst')?.purpose,'v1 과거 지시 복원');
 store.close();

 const {app}=await serve(t,({root:r,runtime:rt})=>{fs.mkdirSync(path.join(r,'projects','p1'),{recursive:true});});
 const project=app.library.list()[0];
 app.store.state.workers.push({id:'main',projectId:project.id,role:'main',provider:'gpt',status:'running',runId:'r-watch'},{id:'w2',projectId:project.id,role:'worker',provider:'gemini',status:'running',runId:'r-other'});app.store.save();
 fs.writeFileSync(path.join(project.path,'generated.md'),'# 산출물\n');
 app.artifacts.register(project.id,'generated.md','main','r-watch');
 const saved=app.store.db.artifactsOf(['r-watch']);
 assert.equal(saved.length,1);assert.equal(saved[0].name,'generated.md');assert.equal(saved[0].runId,'r-watch');
 app.artifacts.restore();
 assert.equal(app.store.state.artifacts.find(a=>a.name==='generated.md')?.runId,'r-watch');
 // 사용자가 화면에서 연 파일이 밖에서 바뀌어 다시 등록돼도 만든 실행은 그대로다. 도구가 등록할 때만 바뀐다.
 fs.writeFileSync(path.join(project.path,'generated.md'),'# 수동 편집\n');
 app.artifacts.open(project.id,'generated.md');
 assert.equal(app.store.state.artifacts.find(a=>a.name==='generated.md')?.runId,'r-watch');
 app.artifacts.register(project.id,'generated.md','main','r-next');
 assert.equal(app.store.state.artifacts.find(a=>a.name==='generated.md')?.runId,'r-next');
 // 같은 보조 워커가 후속 작업에서 만든 결과물이 앞선 작업 결과에 섞이지 않는다.
 fs.writeFileSync(path.join(project.path,'first.md'),'# 1\n');fs.writeFileSync(path.join(project.path,'second.md'),'# 2\n');
 app.artifacts.register(project.id,'first.md','w2','r-task-1');
 app.artifacts.register(project.id,'second.md','w2','r-task-2');
 const t1={id:'t1',projectId:project.id,ownerId:'main',workerId:'w2',runId:'r-task-1',runIds:['r-task-1'],title:'첫 작업',status:'completed',output:'끝',createdAt:'2026-01-01T00:00:00.000Z',finishedAt:'2026-01-01T00:01:00.000Z'};
 assert.deepEqual(app.team.result(t1).artifacts.map(a=>a.path),['first.md']);
});

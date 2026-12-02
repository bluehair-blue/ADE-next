import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {Sessions,conversationLibrary,purposeFrom,sessionStatus} from '../src/threads.mjs';
import {createApp} from '../src/server.mjs';
import {fixtureProjects} from './fixtures/workspace.mjs';

// 실행 기록 저장소를 흉내 낸다. 이벤트 순번과 세션 저장 횟수만 센다.
class MemoryStore extends EventEmitter{
 constructor({workers=[],tasks=[],sessions=[]}={}){super();this.state={workers,tasks};this.sessions=sessions;this.events=[];this.saves=0;this.seq=0;}
 event(type,data={}){const event={seq:++this.seq,type,...data};this.events.push(event);this.emit('event',event);return event;}
 saveSessions(){this.saves++;this.saved=structuredClone(this.sessions);}
 task(id){return this.state.tasks.find(task=>task.id===id);}
}
const director={id:'main',projectId:'p',role:'main',provider:'gpt',model:'gpt-6-astra',thinkingLevel:'high',status:'running',runId:'r1'};
const helper=(id,extra={})=>({id,projectId:'p',role:'worker',provider:'gemini',model:'gemini-4-argon',thinkingLevel:'medium',status:'running',...extra});
function setup(t,options={}){const store=new MemoryStore({workers:[structuredClone(director)],...options}),sessions=new Sessions({store,...options.sessionOptions});t.after(()=>sessions.close());
 const emitted=()=>store.events.filter(event=>event.type==='session');
 const task=(id,extra={})=>{const value={id,projectId:'p',ownerId:'main',workerId:'w-'+id,parentRunId:'r1',kind:'task',title:'작업 '+id,attention:'normal',provider:'gemini',model:'gemini-4-argon',thinkingLevel:'medium',status:'queued',createdAt:'2026-11-11T00:00:00.000Z',...extra};const index=store.state.tasks.findIndex(item=>item.id===id);if(index<0)store.state.tasks.push(value);else store.state.tasks[index]=value;if(!store.state.workers.some(worker=>worker.id===value.workerId))store.state.workers.push(helper(value.workerId,{taskId:id,runId:value.runId}));store.event('task_status',{projectId:'p',workerId:value.workerId,ownerId:'main',task:{...value}});return value;};
 const main=(type,data={})=>store.event(type,{workerId:'main',projectId:'p',runId:'r1',...data});
 return {store,sessions,emitted,task,main};
}

test('the temporary purpose is the first sentence of the instruction, without the added explanation',()=>{
 assert.equal(purposeFrom('캐시 구조를 정해 줘. 그리고 구현까지.\n둘째 줄'),'캐시 구조를 정해 줘.');
 assert.equal(purposeFrom('\n\n  README를   고쳐 줘  \n자세한 내용'),'README를 고쳐 줘');
 assert.equal(purposeFrom('버전 1.2로 올려 줘'),'버전 1.2로 올려 줘','a dot inside a number does not end the sentence');
 assert.equal(purposeFrom('원래 지시\n\n[사용자 추가 설명]\n덧붙인 말'),'원래 지시');
 assert.equal([...purposeFrom('가'.repeat(300))].length,120);assert.ok(purposeFrom('가'.repeat(300)).endsWith('…'));
 assert.equal(purposeFrom(undefined),'');
 assert.deepEqual(['queued','starting','running','intervening','cancelling','completed','failed','interrupted','cancelled'].map(status=>sessionStatus(status)),['running','running','running','running','running','completed','failed','failed','cancelled']);
 assert.equal(sessionStatus('running',{waiting:true}),'waiting');
});

test('an instruction becomes a session at once, and the purpose set by the director replaces the temporary one',t=>{
 const {store,sessions,emitted,main}=setup(t);
 main('run_started',{model:'gpt-6-astra',provider:'gpt'});
 let [session]=sessions.list();assert.equal(session.id,'run:main:r1');assert.equal(session.kind,'instruction');assert.equal(session.status,'running');assert.equal(session.purpose,'');assert.equal(session.parentId,null);
 main('user_message',{text:'캐시 구조를 정해 줘. 구현까지.'});
 [session]=sessions.list();assert.equal(session.purpose,'캐시 구조를 정해 줘.');assert.equal(session.purposeSource,'instruction');
 main('purpose',{purpose:'캐시 저장 위치를 정한다'});
 [session]=sessions.list();assert.equal(session.purpose,'캐시 저장 위치를 정한다');assert.equal(session.purposeSource,'director');
 // 임시 목적은 디렉터가 정한 목적을 다시 덮지 않는다.
 main('user_message',{text:'다른 문장'});assert.equal(sessions.list()[0].purpose,'캐시 저장 위치를 정한다');
 main('triad',{phase:'agenda',triadId:'t1',agenda:'메모리냐 디스크냐'});main('triad',{phase:'round_started',triadId:'t1',round:1});
 main('triad',{phase:'round_finished',triadId:'t1',round:1,opinions:[{status:'completed'},{status:'failed'}]});main('triad',{phase:'decided',triadId:'t1',decision:'디스크'});
 assert.deepEqual(sessions.list()[0].consultation,{id:'t1',round:1,opinions:1,decided:true,phase:'decided',agenda:'메모리냐 디스크냐',decision:'디스크'});
 main('run_finished',{text:'디스크 캐시로 결정했습니다.'});
 [session]=sessions.list();assert.equal(session.status,'completed');assert.equal(session.lastResponse,'디스크 캐시로 결정했습니다.');assert.ok(session.endedAt);assert.deepEqual([session.provider,session.model,session.thinkingLevel],['gpt','gpt-6-astra','high']);
 // 바뀔 때마다 이벤트가 나가고, 같은 값은 다시 보내지 않는다.
 const events=emitted();assert.deepEqual([events[0].change,events.at(-1).change],['created','ended']);assert.ok(events.slice(1,-1).every(event=>event.change==='updated'));
 assert.deepEqual(events.map(event=>event.session.seq),events.map((_,index)=>index+1));assert.equal(store.saves,events.length);
 assert.ok(events.every(event=>event.projectId==='p'&&event.workerId===undefined&&event.runId===undefined),'session events are not read as part of a run');
 const count=events.length;main('run_finished',{text:'디스크 캐시로 결정했습니다.'});assert.equal(emitted().length,count);
});

test('opinions and delegated tasks become child sessions with purpose, parent instruction, attention and the model actually used',t=>{
 const {sessions,emitted,task,main}=setup(t);
 main('run_started');main('user_message',{text:'설계를 검토해 줘'});main('triad',{phase:'agenda',triadId:'t1',agenda:'안 A와 안 B 가운데 무엇을 고를지'});
 task('o1',{kind:'opinion',title:'의견 1-1 · 안 A와 안 B',attention:'high',model:'gemini-3.8-flash',thinkingLevel:'high',triad:{id:'t1',round:1,seat:1}});
 task('d1',{title:'로그 정리',attention:'low'});
 const [opinion,work]=['task:o1','task:d1'].map(id=>sessions.get(id));
 assert.deepEqual([opinion.kind,opinion.parentId,opinion.attention,opinion.status,opinion.purpose,opinion.purposeSource],['opinion','run:main:r1','high','running','안 A와 안 B 가운데 무엇을 고를지','agenda']);
 assert.deepEqual([opinion.provider,opinion.model,opinion.thinkingLevel,opinion.taskId,opinion.title],['gemini','gemini-3.8-flash','high','o1','의견 1-1 · 안 A와 안 B']);assert.deepEqual(opinion.triad,{id:'t1',round:1,seat:1});
 assert.deepEqual([work.kind,work.parentId,work.attention,work.purpose,work.purposeSource],['task','run:main:r1','low','로그 정리','title']);
 // 디렉터가 진행 중에 바꾼 주목도가 세션에 반영된다.
 task('d1',{title:'로그 정리',attention:'high',status:'running',runId:'wr1'});assert.deepEqual([sessions.get('task:d1').attention,sessions.get('task:d1').runId],['high','wr1']);
 task('o1',{kind:'opinion',title:'의견 1-1 · 안 A와 안 B',attention:'high',status:'failed',error:'429 Too Many Requests',finishedAt:'2026-11-11T00:01:00.000Z'});
 task('d1',{title:'로그 정리',attention:'high',status:'completed',output:'정리했습니다',finishedAt:'2026-11-11T00:02:00.000Z'});
 assert.deepEqual([sessions.get('task:o1').status,sessions.get('task:o1').error,sessions.get('task:o1').endedAt],['failed','429 Too Many Requests','2026-11-11T00:01:00.000Z']);
 assert.deepEqual([sessions.get('task:d1').status,sessions.get('task:d1').lastResponse,sessions.get('task:d1').summary],['completed','정리했습니다','정리했습니다']);
 // 끝난 세션의 한 줄 미리보기는 응답의 첫 줄이다(제목과 목록 기호는 뗀다).
 task('d2',{title:'요약',status:'completed',output:'\n## 결과 요약\n- 첫 항목\n본문'});assert.equal(sessions.get('task:d2').summary,'결과 요약');
 assert.equal(emitted().filter(event=>event.change==='created').length,4);assert.equal(emitted().filter(event=>event.change==='ended').length,2);
 assert.equal(sessions.list({active:true}).length,1,'only the instruction is still running');assert.equal(sessions.list({projectId:'other'}).length,0);
});

test('the route a delegated run was answered by is kept on its session and belongs to that run only',t=>{
 const {store,sessions,task,main}=setup(t);main('run_started');main('user_message',{text:'지시'});
 task('a1',{status:'running',runId:'wr1'});
 const route=(runId,label)=>store.event('route',{workerId:'w-a1',projectId:'p',runId,via:'agy',label});
 route('wr1','AGY 구독 · gemini-4-neon-medium');assert.equal(sessions.get('task:a1').route,'AGY 구독 · gemini-4-neon-medium');
 route('another-run','AGY 한도 소진');route('wr1','  ');assert.equal(sessions.get('task:a1').route,'AGY 구독 · gemini-4-neon-medium','a route for another run or an empty one changes nothing');
 task('a1',{status:'completed',runId:'wr1',output:'끝',finishedAt:'2026-11-11T00:01:00.000Z'});assert.equal(sessions.get('task:a1').route,'AGY 구독 · gemini-4-neon-medium');
 // 추가 지시로 새 실행이 시작되면 앞 실행의 길은 지워지고, 새 실행이 알려 온 길이 들어간다.
 task('a1',{status:'starting',runId:'wr2'});assert.equal(sessions.get('task:a1').route,null);
 route('wr2','AGY 한도 소진 · 기존 연결 사용 → Gemini 연결');assert.equal(sessions.get('task:a1').route,'AGY 한도 소진 · 기존 연결 사용 → Gemini 연결');
 assert.equal(sessions.get('run:main:r1').route,undefined);
});

test('an agenda that reaches the server after the opinions still becomes their purpose',t=>{
 const {sessions,task,main}=setup(t);main('run_started');main('user_message',{text:'설계를 검토해 줘'});
 task('o1',{kind:'opinion',title:'의견 1-1 · 안 A와 안 B',triad:{id:'t1',round:1,seat:1}});task('o2',{kind:'opinion',title:'의견 1-2 · 안 A와 안 B',status:'completed',output:'A',triad:{id:'t1',round:1,seat:2}});task('d1',{title:'로그 정리'});
 assert.deepEqual([sessions.get('task:o1').purpose,sessions.get('task:o1').purposeSource],['의견 1-1 · 안 A와 안 B','title'],'until the agenda arrives the task title stands in');
 main('triad',{phase:'agenda',triadId:'t1',agenda:'안 A와 안 B 가운데 무엇을 고를지'});
 for(const id of ['task:o1','task:o2'])assert.deepEqual([sessions.get(id).purpose,sessions.get(id).purposeSource],['안 A와 안 B 가운데 무엇을 고를지','agenda']);
 assert.deepEqual([sessions.get('task:o2').status,sessions.get('task:o2').lastResponse],['completed','A'],'a finished opinion keeps its result');
 assert.equal(sessions.get('task:d1').purpose,'로그 정리','a delegated task keeps its own title');
 // 다른 협의의 의견은 건드리지 않는다.
 task('other',{kind:'opinion',title:'의견 1-1 · 다른 협의',triad:{id:'t0',round:1,seat:1}});main('triad',{phase:'agenda',triadId:'t1',agenda:'안 A와 안 B 가운데 무엇을 고를지'});
 assert.equal(sessions.get('task:other').purposeSource,'title');
});

test('ten sessions created at once are all listed once, each with purpose, parent and attention',t=>{
 const {sessions,emitted,task,main}=setup(t);main('run_started');main('user_message',{text:'열 가지를 나눠서 해 줘'});
 for(let i=0;i<10;i++)task('t'+i,{title:'작업 '+i,attention:['high','normal','low'][i%3]});
 for(let i=0;i<10;i++)task('t'+i,{title:'작업 '+i,attention:['high','normal','low'][i%3],status:'running',runId:'run-'+i});
 const children=sessions.list().filter(session=>session.kind==='task');
 assert.equal(children.length,10);assert.equal(new Set(children.map(session=>session.id)).size,10);
 assert.ok(children.every(session=>session.purpose&&session.parentId==='run:main:r1'&&['high','normal','low'].includes(session.attention)&&session.status==='running'));
 const created=emitted().filter(event=>event.change==='created'&&event.session.kind==='task');
 assert.equal(created.length,10,'one creation event per session');assert.equal(new Set(created.map(event=>event.session.id)).size,10);
});

test('a worker waiting for a retry shows as waiting, and an interrupted director ends as failed',t=>{
 const {store,sessions,task,main}=setup(t);main('run_started');main('user_message',{text:'지시'});task('w',{status:'running',runId:'wr'});
 const worker=store.state.workers.find(item=>item.id==='w-w');Object.assign(worker,{runId:'wr',retry:{status:'waiting',nextAttemptAt:'2026-11-11T00:00:30.000Z'}});
 store.event('worker_status',{workerId:worker.id,projectId:'p',worker:{...worker}});
 assert.deepEqual([sessions.get('task:w').status,sessions.get('task:w').waitUntil],['waiting','2026-11-11T00:00:30.000Z']);
 worker.retry=null;store.event('worker_status',{workerId:worker.id,projectId:'p',worker:{...worker}});
 assert.equal(sessions.get('task:w').status,'running');assert.equal('waitUntil' in sessions.get('task:w'),false);
 // 위임받은 워커의 실행 이벤트는 세션을 따로 만들지 않는다.
 store.event('run_started',{workerId:worker.id,projectId:'p',runId:'wr'});store.event('run_finished',{workerId:worker.id,projectId:'p',runId:'wr',text:'끝'});
 assert.equal(sessions.list().length,2);
 const main0=store.state.workers[0];Object.assign(main0,{status:'interrupted',error:'Pi 지시 창 연결이 종료되었습니다.'});store.event('worker_status',{workerId:'main',projectId:'p',worker:{...main0}});
 assert.deepEqual([sessions.get('run:main:r1').status,sessions.get('run:main:r1').error],['failed','Pi 지시 창 연결이 종료되었습니다.']);
});

test('past tasks without a recorded parent stay listed with no parent, and a run started by hand is its own session',t=>{
 const {store,sessions,task}=setup(t);
 task('old',{parentRunId:undefined,title:'상위 지시가 기록되지 않은 과거 작업'});
 assert.deepEqual([sessions.get('task:old').parentId,sessions.get('task:old').purpose],[null,'상위 지시가 기록되지 않은 과거 작업']);
 // 이미 끝나 정리된 지시를 가리키는 작업은 그 ID를 그대로 갖고, 지시를 다시 만들지 않는다.
 task('late',{parentRunId:'gone'});assert.equal(sessions.get('task:late').parentId,'run:main:gone');assert.equal(sessions.get('run:main:gone'),undefined);
 store.state.workers.push(helper('manual',{runId:'m1'}));store.event('user_message',{workerId:'manual',projectId:'p',runId:'m1',text:'작업실에서 직접 시작'});
 assert.deepEqual([sessions.get('run:manual:m1').kind,sessions.get('run:manual:m1').parentId,sessions.get('run:manual:m1').purpose],['task',null,'작업실에서 직접 시작']);
});

test('after a server restart finished sessions are kept as they were and running ones follow what really happened',t=>{
 const saved=[
  {id:'run:main:r1',kind:'instruction',projectId:'p',workerId:'main',runId:'r1',parentId:null,purpose:'지시',attention:'normal',status:'running',seq:4},
  {id:'task:done',kind:'task',projectId:'p',workerId:'w1',taskId:'done',parentId:'run:main:r1',purpose:'끝난 작업',attention:'high',status:'completed',lastResponse:'결과',endedAt:'2026-11-11T00:01:00.000Z',seq:3},
  {id:'task:cut',kind:'opinion',projectId:'p',workerId:'w2',taskId:'cut',parentId:'run:main:r1',purpose:'끊긴 의견',attention:'normal',status:'waiting',waitUntil:'2026-11-11T00:00:30.000Z',seq:2},
  {id:'task:finished-meanwhile',kind:'task',projectId:'p',workerId:'w3',taskId:'fin',parentId:'run:main:r1',purpose:'기록은 끝난 작업',attention:'low',status:'running',seq:2},
 ];
 const store=new MemoryStore({workers:[{...director,status:'interrupted',error:'이전 앱 실행이 종료되었습니다.'}],tasks:[{id:'cut',status:'interrupted',error:'앱 실행이 중단되었습니다. 기존 결과는 보존되며 자동 재전송하지 않습니다.'},{id:'fin',status:'completed',finishedAt:'2026-11-11T00:03:00.000Z'}],sessions:structuredClone(saved)});
 const sessions=new Sessions({store});t.after(()=>sessions.close());
 assert.deepEqual(sessions.get('task:done'),saved[1],'a finished session is unchanged');
 assert.deepEqual([sessions.get('run:main:r1').status,sessions.get('run:main:r1').error],['failed','이전 앱 실행이 종료되었습니다.']);
 assert.deepEqual([sessions.get('task:cut').status,sessions.get('task:cut').error.slice(0,14),'waitUntil' in sessions.get('task:cut')],['failed','앱 실행이 중단되었습니다.',false]);
 assert.deepEqual([sessions.get('task:finished-meanwhile').status,sessions.get('task:finished-meanwhile').endedAt,sessions.get('task:finished-meanwhile').error],['completed','2026-11-11T00:03:00.000Z',undefined]);
 assert.equal(store.events.length,0,'nothing is re-run or re-announced on restart');assert.equal(store.saves,3,'only the three cut-off sessions are written');assert.equal(sessions.list().length,4);
});

test('only recent finished sessions are kept, and an instruction with a running child is never dropped',t=>{
 const {sessions,task,main}=setup(t,{sessionOptions:{keepEnded:3}});main('run_started');main('user_message',{text:'지시'});
 for(let i=0;i<6;i++){task('e'+i,{status:'completed',finishedAt:`2026-11-11T00:0${i}:00.000Z`});}
 task('live',{status:'running'});main('run_finished',{text:'끝'});
 const ids=sessions.list().map(session=>session.id);
 assert.deepEqual(ids.filter(id=>id.startsWith('task:e')).sort(),['task:e4','task:e5'],'the oldest finished sessions are dropped first');
 assert.ok(ids.includes('run:main:r1')&&ids.includes('task:live'));assert.equal(sessions.get('task:e0'),undefined);
});

// ── 실제 서버: 조회 경로, 이벤트 스트림, 재시작 ─────────────────────────────

async function server(t,root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-sessions-'))){
 fs.mkdirSync(path.join(root,'projects','fixture'),{recursive:true});const app=await createApp({projects:fixtureProjects(root),runtime:path.join(root,'runtime'),port:0});
 app.workers.providers=['gpt','gemini','claude'].map(id=>({id,label:id.toUpperCase(),name:id.toUpperCase(),available:true,model:id+'-default'}));app.workers.refresh=async()=>app.workers.providers;
 const runs=[];app.workers.run=async(id,message,{runId,taskId}={})=>{const w=app.workers.get(id);runs.push({id,runId,taskId});app.workers.update(w,{status:'starting',output:'',error:null,runId,taskId,systemPrompt:'시스템 프롬프트'});app.store.event('user_message',{workerId:w.id,projectId:w.projectId,runId,taskId,text:message});app.workers.applyExecutionEvent(w,{},{type:'run_started',runId});return w;};
 const finish=(run,text='결과')=>app.workers.applyExecutionEvent(app.workers.get(run.id),{},{type:'run_finished',runId:run.runId,text});
 const read=filter=>({sessions:app.sessions.list(filter)});
 return {app,root,runs,finish,read,projectId:app.library.list()[0].id};
}

test('thread detail carries the seq of the last event it contains, so a screen appends only what came after',async t=>{
 const s=await server(t);t.after(async()=>{await s.app.close().catch(()=>{});fs.rmSync(s.root,{recursive:true,force:true});});
 const main=await s.app.team.main(s.projectId,'gpt'),state={reject(){},resolve(){}},id='run:'+main.id+':r-seq';
 s.app.workers.update(main,{status:'starting',output:'',error:null,runId:'r-seq'});s.app.store.event('user_message',{workerId:main.id,projectId:s.projectId,runId:'r-seq',text:'길게 답해 줘.'});
 s.app.workers.applyExecutionEvent(main,state,{type:'run_started',runId:'r-seq'});s.app.workers.applyExecutionEvent(main,state,{type:'output',runId:'r-seq',delta:'앞 '});
 const library=conversationLibrary(path.join(s.root,'runtime'),s.app.store.db),options={projects:s.app.library.list(),workers:s.app.store.state.workers,getTask:taskId=>s.app.store.task(taskId),seq:()=>s.app.store.seq};
 // 상세를 부른 직후, 그 응답을 기다리기 전에 온 조각은 상세에 들어 있지 않고 번호가 seq보다 크다.
 const pending=library.threadDetail(id,options);s.app.workers.applyExecutionEvent(main,state,{type:'output',runId:'r-seq',delta:'뒤'});const late=s.app.store.seq,detail=await pending;
 assert.equal(detail.participants[0].output,'앞 ');assert.equal(detail.seq,late-1);
 const viaHttp=await (await fetch(s.app.url+'/api/threads/'+encodeURIComponent(id))).json();assert.equal(viaHttp.seq,s.app.store.seq);assert.equal(viaHttp.participants[0].output,'앞 뒤');
});

test('thread detail shows, for each delegated participant, the route its run was answered by',async t=>{
 const s=await server(t);t.after(async()=>{await s.app.close().catch(()=>{});fs.rmSync(s.root,{recursive:true,force:true});});
 const main=await s.app.team.main(s.projectId,'gpt');s.app.workers.update(main,{status:'running',runId:'director-1'});
 s.app.store.event('run_started',{workerId:main.id,projectId:s.projectId,runId:'director-1'});s.app.store.event('user_message',{workerId:main.id,projectId:s.projectId,runId:'director-1',text:'둘에게 맡겨 줘.'});
 const pending=s.app.team.request(main.id,'delegate_tasks',{tasks:[{provider:'gemini',instruction:'조사',title:'조사'},{provider:'gemini',instruction:'정리',title:'정리'}]});
 for(let i=0;i<50&&s.runs.length<2;i++)await new Promise(resolve=>setImmediate(resolve));assert.equal(s.runs.length,2);
 const [served,handed]=s.runs;
 s.app.workers.applyExecutionEvent(s.app.workers.get(served.id),{},{type:'route',runId:served.runId,via:'agy',label:'AGY 구독 · gemini-default-medium'});
 s.app.workers.applyExecutionEvent(s.app.workers.get(handed.id),{},{type:'route',runId:handed.runId,via:'connection',label:'AGY 한도 소진 · 기존 연결 사용 → GEMINI 연결',reason:'RESOURCE_EXHAUSTED'});
 s.finish(served,'조사 결과');s.finish(handed,'정리 결과');await pending;
 const detail=await (await fetch(s.app.url+'/api/threads/'+encodeURIComponent('run:'+main.id+':director-1'))).json();
 assert.deepEqual(detail.participants.map(participant=>[participant.role,participant.title,participant.route??null]),[['director','둘에게 맡겨 줘.',null],['task','조사','AGY 구독 · gemini-default-medium'],['task','정리','AGY 한도 소진 · 기존 연결 사용 → GEMINI 연결']]);
 // 메시지 단위 응답은 지시에만 싣는다. 위임 작업의 응답은 돌려준 결과 하나다.
 assert.deepEqual(detail.participants.map(participant=>Array.isArray(participant.responses)),[true,false,false]);
});

test('thread detail gives every message the director wrote in a run, not only the last one',async t=>{
 const s=await server(t);t.after(async()=>{await s.app.close().catch(()=>{});fs.rmSync(s.root,{recursive:true,force:true});});
 const main=await s.app.team.main(s.projectId,'gpt');
 const event=(runId,type,data={})=>s.app.store.event(type,{workerId:main.id,projectId:s.projectId,runId,...data});
 const director=async runId=>(await (await fetch(s.app.url+'/api/threads/'+encodeURIComponent('run:'+main.id+':'+runId))).json()).participants[0];
 const shape=participant=>participant.responses.map(response=>[response.text,!!response.open]);
 event('r-many','run_started');event('r-many','user_message',{text:'고치고 검토까지 받아 줘.'});
 // 글 없이 도구만 부른 메시지는 응답이 아니다. AGY는 둘째 메시지부터 앞에 공백을 붙여 보낸다.
 event('r-many','usage');
 event('r-many','output',{delta:'먼저 '});event('r-many','output',{delta:'읽겠습니다.'});event('r-many','usage');
 event('r-many','output',{delta:' 최종 보고입니다.\n'});event('r-many','usage');
 event('r-many','output',{delta:' 도착한 검토를 '});
 assert.deepEqual(shape(await director('r-many')),[['먼저 읽겠습니다.',false],['최종 보고입니다.',false],['도착한 검토를 ',true]]);
 event('r-many','output',{delta:'반영했습니다.'});event('r-many','usage');event('r-many','run_finished',{text:'도착한 검토를 반영했습니다.'});
 const done=await director('r-many');
 assert.deepEqual(shape(done),[['먼저 읽겠습니다.',false],['최종 보고입니다.',false],['도착한 검토를 반영했습니다.',false]]);
 assert.equal(done.output,'먼저 읽겠습니다.\n\n최종 보고입니다.\n\n도착한 검토를 반영했습니다.');
 assert.ok(done.responses.every(response=>Number.isFinite(Date.parse(response.at))));
 // 흘러나오지 않고 끝에만 실린 글(명령 차단 안내)은 앞 메시지 뒤에 붙는다.
 event('r-blocked','run_started');event('r-blocked','user_message',{text:'지워 줘.'});
 event('r-blocked','output',{delta:'확인하겠습니다.'});event('r-blocked','usage');event('r-blocked','run_finished',{text:'명령이 차단되었습니다.'});
 assert.deepEqual(shape(await director('r-blocked')),[['확인하겠습니다.',false],['명령이 차단되었습니다.',false]]);
 // 출력 기록이 없는 실행은 끝에 실린 글 하나가 응답이다.
 event('r-plain','run_started');event('r-plain','user_message',{text:'한 줄로.'});event('r-plain','run_finished',{text:'네.'});
 assert.deepEqual(shape(await director('r-plain')),[['네.',false]]);
});

test('the server streams every session change in order and keeps sessions across a restart',async t=>{
 let s=await server(t);t.after(async()=>{await s.app.close().catch(()=>{});fs.rmSync(s.root,{recursive:true,force:true});});
 const main=await s.app.team.main(s.projectId,'gpt');s.app.workers.update(main,{status:'running',runId:'director-1'});
 s.app.store.event('run_started',{workerId:main.id,projectId:s.projectId,runId:'director-1'});s.app.store.event('user_message',{workerId:main.id,projectId:s.projectId,runId:'director-1',text:'열 가지를 동시에 처리해 줘. 결과를 모아 줘.'});
 s.app.store.event('purpose',{workerId:main.id,projectId:s.projectId,runId:'director-1',purpose:'열 가지 점검을 한 번에 끝낸다'});
 const watching=new AbortController(),stream=await fetch(s.app.url+'/api/events?after='+s.app.store.seq,{signal:watching.signal}),received=[],decoder=new TextDecoder();t.after(()=>watching.abort());
 const reading=(async()=>{let buffer='';for await(const chunk of stream.body){buffer+=decoder.decode(chunk,{stream:true});let cut;while((cut=buffer.indexOf('\n\n'))>=0){const frame=buffer.slice(0,cut);buffer=buffer.slice(cut+2);const data=frame.split('\n').find(line=>line.startsWith('data:'));if(data)received.push(JSON.parse(data.slice(5)));}}})().catch(()=>{});
 const started=Date.now(),pending=s.app.team.request(main.id,'delegate_tasks',{tasks:Array.from({length:10},(_,i)=>({provider:['gemini','claude'][i%2],instruction:'점검 '+i,title:'점검 '+i,attention:['high','normal','low'][i%3]}))});
 const until=async check=>{for(let i=0;i<200;i++){if(check())return;await new Promise(resolve=>setTimeout(resolve,10));}assert.fail('timed out');};
 await until(()=>received.filter(event=>event.type==='session'&&event.change==='created'&&event.session.kind==='task').length===10);
 assert.ok(Date.now()-started<2000,'new sessions reach an open screen within two seconds');
 const live=s.read({projectId:s.projectId});
 const children=live.sessions.filter(session=>session.kind==='task'),instruction=live.sessions.find(session=>session.kind==='instruction');
 assert.equal(children.length,10);assert.equal(new Set(children.map(session=>session.id)).size,10);assert.equal(live.sessions.length,11);
 assert.deepEqual([instruction.purpose,instruction.purposeSource,instruction.status],['열 가지 점검을 한 번에 끝낸다','director','running']);
 assert.ok(children.every(session=>session.parentId===instruction.id&&session.purpose.startsWith('점검 ')&&['high','normal','low'].includes(session.attention)&&session.model&&session.thinkingLevel==='medium'),'every session has purpose, parent, attention and model');
 // 이벤트 스트림으로 받은 것만으로도 서버의 목록과 같은 결과가 된다(누락·중복 없음).
 const byStream=new Map();for(const event of received.filter(event=>event.type==='session'))if((byStream.get(event.session.id)?.seq||0)<event.session.seq)byStream.set(event.session.id,event.session);
 assert.deepEqual([...byStream.keys()].filter(id=>id.startsWith('task:')).sort(),children.map(session=>session.id).sort());
 for(const run of s.runs.slice(0,9))s.finish(run,'점검 결과');
 await until(()=>s.app.sessions.list({active:true}).length===2);await until(()=>received.filter(event=>event.type==='run_finished').length===9);
 // 화면은 앞서 받은 번호(seq)보다 작은 이벤트를 버린다. 번호 순서대로 와야 하고, 상태 이벤트에는 본문이 없어야 한다.
 assert.deepEqual(received.map(event=>event.seq),received.map(event=>event.seq).sort((a,b)=>a-b),'events arrive in seq order');
 assert.ok(received.some(event=>event.type==='worker_status')&&received.some(event=>event.type==='task_status'));
 assert.ok(received.filter(event=>event.type==='worker_status').every(event=>event.worker.status&&event.worker.output===undefined&&event.worker.systemPrompt===undefined),'worker_status carries state only');
 assert.ok(received.filter(event=>event.type==='task_status').every(event=>event.task.status&&event.task.instruction===undefined&&event.task.output===undefined),'task_status carries state only');
 assert.equal(s.read({active:true}).sessions.length,2,'the instruction and the one unfinished task');
 assert.equal(s.read({projectId:'none'}).sessions.length,0);
 const before=s.read().sessions,unfinished=before.find(session=>session.kind==='task'&&session.status==='running');assert.ok(unfinished);
 assert.ok(fs.existsSync(path.join(s.root,'runtime','ade.sqlite')));
 // 서버를 끄고 같은 런타임으로 다시 켠다.
 pending.catch(()=>{});watching.abort();await reading;await s.app.close();
 const root=s.root;s=await server(t,root);
 const after=s.read().sessions;assert.equal(after.length,11);
 for(const session of before.filter(item=>item.status==='completed'))assert.deepEqual(after.find(item=>item.id===session.id),session,'finished sessions come back unchanged');
 assert.deepEqual(after.filter(item=>item.status==='failed').map(item=>item.id).sort(),[instruction.id,unfinished.id].sort(),'what was running when the server stopped ends as failed, with the reason');
 assert.match(after.find(item=>item.id===unfinished.id).error,/중단/);assert.equal(s.runs.length,0,'nothing is re-run');
 assert.equal(after.find(item=>item.id===instruction.id).purpose,'열 가지 점검을 한 번에 끝낸다');
 const state=await (await fetch(s.app.url+'/api/state')).json();assert.equal(state.capabilities.workSessions,undefined);assert.equal((await fetch(s.app.url+'/api/work-sessions')).status,404);
});

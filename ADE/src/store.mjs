import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {EventEmitter} from 'node:events';
import {StateDb,activeTaskStates} from './state-db.mjs';

export function atomicJson(file,data){fs.mkdirSync(path.dirname(file),{recursive:true});const tmp=file+'.'+crypto.randomUUID()+'.tmp';fs.writeFileSync(tmp,JSON.stringify(data,null,2));fs.renameSync(tmp,file);}

const WORKING_TASKS=50,WORKING_BYTES=2*1024*1024,RECENT_EVENTS=2500,RECENT_EVENT_BYTES=8*1024*1024;

function captureArray(items){return items.map(item=>({ref:item,data:structuredClone(item)}));}
function restoreCaptured(current,captured){
 for(const {ref,data} of captured){for(const key of Object.keys(ref))if(!(key in data))delete ref[key];Object.assign(ref,data);}
 current.splice(0,current.length,...captured.map(entry=>entry.ref));
}

// 화면과 워커가 함께 고치는 객체(state)는 메모리에 두고, 바뀐 행만 ade.sqlite에 쓴다.
export class Store extends EventEmitter{
 constructor(root,{debug}={}){
  super();Object.assign(this,{root,debug,txDepth:0,postCommit:[]});fs.mkdirSync(root,{recursive:true});
  this.db=new StateDb(root,{debug});
  this.state={projects:this.db.rows('projects'),workers:this.db.rows('workers'),artifacts:this.db.rows('artifacts'),tasks:this.db.workingTasks(),messages:this.db.recentMessages()};
  this.seq=this.db.lastEventSeq();
  for(const w of this.state.workers)if(['running','starting','cancelling','waiting_tool'].includes(w.status)){w.status='interrupted';w.error='이전 앱 실행이 종료되었습니다. 대화 기록을 이어서 다시 지시할 수 있습니다.';}
  this.sessions=this.db.workingSessions();
  this.save();debug?.write('store.loaded',{projects:this.state.projects.length,workers:this.state.workers.length,lastSeq:this.seq,interruptedWorkers:this.state.workers.filter(w=>w.status==='interrupted').map(w=>w.id)});
 }
 captureState(){
  return {
   seq:this.seq,
   projects:captureArray(this.state.projects),
   workers:captureArray(this.state.workers),
   artifacts:captureArray(this.state.artifacts),
   tasks:captureArray(this.state.tasks),
   messages:captureArray(this.state.messages),
   sessions:captureArray(this.sessions??[]),
  };
 }
 restoreState(snap){
  restoreCaptured(this.state.projects,snap.projects);
  restoreCaptured(this.state.workers,snap.workers);
  restoreCaptured(this.state.artifacts,snap.artifacts);
  restoreCaptured(this.state.tasks,snap.tasks);
  restoreCaptured(this.state.messages,snap.messages);
  restoreCaptured(this.sessions??=[],snap.sessions);
  this.seq=snap.seq;
  this.emit('rollback');
 }
 /** 여러 테이블 갱신과 이벤트 기록을 하나의 SQLite 트랜잭션으로 묶고, 커밋 뒤에 외부 알림을 내보낸다. */
 transaction(work){
  const snap=this.captureState();
  if(this.txDepth){
   const mark=this.postCommit.length;this.txDepth++;
   try{return this.db.transaction(work);}catch(error){this.postCommit.length=mark;this.restoreState(snap);throw error;}finally{this.txDepth--;}
  }
  this.txDepth=1;this.postCommit=[];let callbacks=[];
  try{const result=this.db.transaction(work);callbacks=this.postCommit;return result;}
  catch(error){this.restoreState(snap);throw error;}
  finally{this.postCommit=[];this.txDepth=0;for(const fn of callbacks){try{fn();}catch(error){this.debug?.write('store.post_commit_failed',{error},{level:'error'});}}}
 }
 afterCommit(fn){if(this.txDepth)this.postCommit.push(fn);else{try{fn();}catch(error){this.debug?.write('store.post_commit_failed',{error},{level:'error'});}}}
 /** 인자가 없으면 메모리 전체를, {worker}·{task}·{tasks}·{project}·{artifact}·{message}를 주면 그 행만 쓴다. */
 save(changed){try{
  if(changed)this.db.saveChanged(changed);else this.db.saveAll(this.state);
  if(!changed||changed.task||changed.tasks)this.trimTasks();
  if(!changed||changed.message)this.trimMessages();
 }catch(error){this.debug?.write('store.save_failed',{error,file:this.db?.file},{level:'error'});throw error;}}
 // 진행 중인 작업의 객체는 그대로 둔다(Team이 참조를 들고 기다린다). 끝난 본문은 기록된 뒤에만 메모리에서 뺀다.
 trimTasks(){let bytes=0,count=0;const keep=new Set();for(const t of [...this.state.tasks].reverse()){if(activeTaskStates.includes(t.status)){keep.add(t);continue;}const size=Buffer.byteLength(JSON.stringify(t));if(count<WORKING_TASKS&&bytes+size<=WORKING_BYTES){keep.add(t);bytes+=size;count++;}}this.state.tasks=this.state.tasks.filter(t=>keep.has(t));}
 trimMessages(){let bytes=0;this.state.messages=this.state.messages.slice(-50).reverse().filter(m=>{const size=Buffer.byteLength(JSON.stringify(m));if(bytes+size>WORKING_BYTES)return false;bytes+=size;return true;}).reverse();}
 saveSessions(session){this.db.putRun(session);}
 task(id){return this.state.tasks.find(t=>t.id===id)||this.db.getTask(id);}
 event(type,data={}){
  return this.transaction(()=>{
   const e={seq:++this.seq,id:crypto.randomUUID(),at:new Date().toISOString(),type,...data},line=JSON.stringify(e);
   this.debug?.write('event.'+type,e,{level:/failed|error/.test(type)?'error':'info',context:{workerId:e.workerId,projectId:e.projectId,runId:e.runId,taskId:e.taskId,toolCallId:e.toolCallId,eventId:e.id,eventSeq:e.seq}});
   this.db.appendEvent(e,line);
   const snapshot=JSON.parse(line);this.emit('event',snapshot);return snapshot;
  });
 }
 historyPage(options={}){return this.db.eventsPage(options);}
 /** 재접속한 화면에 보낼 이벤트. 끊긴 동안 쌓인 것 중 최근 것부터 정해진 양까지만 보낸다. */
 history({workerId,projectId,after=0}={}){return this.db.eventsPage({workerId,projectId,after,limit:RECENT_EVENTS,maxBytes:RECENT_EVENT_BYTES}).events;}
 close(){this.db?.close();}
}

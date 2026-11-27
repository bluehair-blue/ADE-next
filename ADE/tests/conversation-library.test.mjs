import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {conversationLibrary} from '../src/threads.mjs';
import {StateDb} from '../src/state-db.mjs';

const open=async t=>{const root=await fs.mkdtemp(path.join(os.tmpdir(),'ade-session-')),db=new StateDb(root);t.after(async()=>{db.close();await fs.rm(root,{recursive:true,force:true,maxRetries:8,retryDelay:100});});return {root,db};};

test('saved conversations stay distinct across owners, projects and pages',async t=>{
 const {root,db}=await open(t);
 const lib=conversationLibrary(root,db),projects=['past','now'].map(id=>({id,path:path.join(root,id)})),workers=[{id:'owner',projectId:'now'}];
 const get=query=>lib.handle(new URL('http://localhost/api/sessions?'+query),projects,workers);
 async function save(store,name,cwd,count){
  const dir=path.join(root,store,'owner','sessions');await fs.mkdir(dir,{recursive:true});
  const rows=[{type:'session',id:name,cwd},...Array.from({length:count},(_,i)=>({type:'message',message:{role:i?'assistant':'user',content:[{type:'text',text:name+' 한글 '+i}]}}))];
  await fs.writeFile(path.join(dir,name+'.jsonl'),rows.map(x=>JSON.stringify(x)).join('\n')+'\n{"type":');
 }
 await save('pi','first',projects[0].path,33);await save('pi','second',projects[1].path,1);await save('workers','first',projects[1].path,1);
 const {sessions}=await get('');assert.equal(sessions.length,3);assert.equal(new Set(sessions.map(s=>s.key)).size,3);
 const older=sessions.find(s=>s.projectId==='past');assert.equal(older.sessionId,'first');assert.equal(older.matchedProjectId,'past');assert.notEqual(older.sessionId,older.key);assert.equal(older.title,'first 한글 0');assert.equal(older.source,'Pi');assert.equal('file' in older,false);
 const first=await get('key='+older.key),second=await get('key='+older.key+'&offset='+first.next);
 assert.deepEqual([...first.messages,...second.messages].map(m=>m.text),Array.from({length:33},(_,i)=>'first 한글 '+i));assert.equal(second.next,null);
 await assert.rejects(get('key=../../state.json'),{status:404});
 // 등록되기 전에 생긴 대화도 키로 직접 열면 찾는다.
 await save('pi','late-file',projects[1].path,1);const key=crypto.createHash('sha256').update('pi/owner/late-file.jsonl').digest('hex');assert.equal((await get('key='+key)).messages[0].text,'late-file 한글 0');
});

test('main conversations carry the helper tasks they sent out, and reading marks them as seen',async t=>{
 const {root,db}=await open(t);
 const project={id:'p',path:path.join(root,'p')},at=offset=>new Date(Date.now()+offset).toISOString();
 async function save(store,owner,name,started,lines=1){
  const dir=path.join(root,store,owner,'sessions'),file=path.join(dir,name+'.jsonl');await fs.mkdir(dir,{recursive:true});
  await fs.writeFile(file,[{type:'session',id:name,cwd:project.path,timestamp:started},...Array.from({length:lines},(_,i)=>({type:'message',message:{role:'user',content:name+' 지시 '+i}}))].map(x=>JSON.stringify(x)).join('\n')+'\n');
  return file;
 }
 // 기준 시각(since)을 먼저 만든다. 그 전에 쓰인 파일은 확인한 것으로 본다.
 const lib=conversationLibrary(root,db);await lib.handle(new URL('http://localhost/api/sessions'),[project],[]);
 const since=db.setting('seen_since'),old=new Date(since-60000);
 const early=await save('pi','main','early',at(-7200000)),late=await save('pi','main','late',at(-3600000));lib.note(early);lib.note(late);
 await fs.utimes(early,old,old);await new Promise(resolve=>setTimeout(resolve,20));await fs.appendFile(late,'\n');
 lib.note(await save('workers','helper','shared',at(-7000000)));lib.note(await save('workers','alone','check',at(-7000000)));
 const workers=[{id:'main',projectId:'p',status:'idle',sessionFile:late},{id:'helper',projectId:'p',provider:'gemini',status:'completed'},{id:'alone',projectId:'p',status:'completed'}];
 const tasks=[
  {id:'t1',ownerId:'main',workerId:'helper',projectId:'p',kind:'task',title:'이른 작업',status:'completed',parentSession:'early.jsonl',createdAt:at(-7100000),finishedAt:new Date(since-30000).toISOString()},
  {id:'t2',ownerId:'main',workerId:'helper',projectId:'p',kind:'opinion',title:'늦은 의견',status:'completed',parentRunId:'r2',parentSession:'late.jsonl',createdAt:at(-3500000),finishedAt:at(0)},
  {id:'t3',ownerId:'main',workerId:'helper',projectId:'p',kind:'task',title:'도는 작업',status:'running',parentRunId:'r2',parentSession:'late.jsonl',createdAt:at(-100)},
  {id:'t4',ownerId:'gone',workerId:'alone',projectId:'p',kind:'task',title:'메인이 지워진 작업',status:'completed',createdAt:at(-100)},
  {id:'t7',ownerId:'main',workerId:'alone',projectId:'p',kind:'task',title:'대화를 적지 않은 옛 작업',status:'completed',createdAt:at(-3500000)}];
 const lateKey=(await lib.handle(new URL('http://localhost/api/sessions'),[project],workers)).sessions.find(item=>item.sessionId==='late').key,work=[{id:'run:main:r2',kind:'instruction',workerId:'main',runId:'r2',conversationId:lateKey,purpose:'늦은 지시의 목적',startedAt:at(-3550000)}];
 const list=async()=>Object.fromEntries((await lib.handle(new URL('http://localhost/api/sessions'),[project],workers,work,{tasks:()=>tasks})).sessions.map(s=>[s.sessionId,s]));
 let s=await list();
 assert.deepEqual([s.early.role,s.late.role,s.shared.role,s.check.role],['main','main','sub','sub']);
 assert.deepEqual(s.early.children.map(c=>c.id),['t1']);assert.deepEqual(s.late.children.map(c=>[c.id,c.kind,c.provider,c.purpose,c.unread]),[['t2','opinion','gemini','늦은 지시의 목적',true],['t3','task','gemini','늦은 지시의 목적',false]]);
 assert.deepEqual(s.late.purposes.map(p=>p.purpose),['늦은 지시의 목적']);assert.equal(s.early.children[0].unread,false,'ended before the baseline');
 assert.deepEqual([s.shared.orphan,s.check.orphan],[false,true]);assert.equal([...s.early.children,...s.late.children].some(c=>c.id==='t7'),false,'a task without a recorded conversation is not guessed into one');
 assert.deepEqual([s.early.unread,s.late.unread],[false,true],'only what changed after the baseline is unread');
 // 열어 본 뒤에는 확인으로 바뀌고, 내용이 더 쌓이면 다시 미확인이 된다.
 db.markRead([s.late.key,'task:t2']);s=await list();
 assert.deepEqual([s.late.unread,s.late.children[0].unread],[false,false]);
 await new Promise(resolve=>setTimeout(resolve,20));await fs.appendFile(late,JSON.stringify({type:'message',message:{role:'assistant',content:'더'}})+'\n');s=await list();
 assert.equal(s.late.unread,true);
 // 지금 돌고 있는 대화는 미확인이 아니라 진행 중이다.
 workers[0].status='running';s=await list();
 assert.deepEqual([s.late.live,s.late.unread,s.early.live],[true,false,false]);
 // 작업은 적혀 있는 메인의 대화 파일 이름으로 잇는다.
 tasks.push({id:'t6',ownerId:'main',workerId:'helper',kind:'task',title:'이름으로 이은 작업',status:'completed',parentSession:'early.jsonl',createdAt:at(0),finishedAt:at(0)});s=await list();
 assert.equal(s.early.children.some(c=>c.id==='t6'),true);assert.equal(s.late.children.some(c=>c.id==='t6'),false);
});

test('an unreadable seen file does not stop the migration, and a helper without a current file is live only in its latest conversation',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'ade-session-'));
 await fs.writeFile(path.join(root,'session-seen.json'),'{"since":');
 const db=new StateDb(root);t.after(async()=>{db.close();await fs.rm(root,{recursive:true,force:true,maxRetries:8,retryDelay:100});});
 const lib=conversationLibrary(root,db),project={id:'p',path:path.join(root,'p')},dir=path.join(root,'workers','helper','sessions');
 assert.ok(db.setting('seen_since')>0);
 await fs.mkdir(dir,{recursive:true});
 for(const name of ['old','new']){await fs.writeFile(path.join(dir,name+'.jsonl'),JSON.stringify({type:'session',id:name,cwd:project.path})+'\n'+JSON.stringify({type:'message',message:{role:'user',content:name}})+'\n');}
 const past=new Date(Date.now()-3600000);await fs.utimes(path.join(dir,'old.jsonl'),past,past);
 const {sessions}=await lib.handle(new URL('http://localhost/api/sessions'),[project],[{id:'helper',projectId:'p',status:'running'}]);
 assert.deepEqual(Object.fromEntries(sessions.map(s=>[s.sessionId,s.live])),{new:true,old:false});
});

test('listThreads exposes waitUntil and threadDetail includes conversation messages for instruction threads',async t=>{
 const {root,db}=await open(t);
 const project={id:'p',path:path.join(root,'p')},dir=path.join(root,'pi','main','sessions');
 await fs.mkdir(dir,{recursive:true});
 const file=path.join(dir,'inst.jsonl');
 await fs.writeFile(file,[
  {type:'session',id:'s-inst',cwd:project.path,timestamp:'2026-11-24T00:00:00.000Z'},
  {type:'message',timestamp:'2026-11-24T00:00:01.000Z',message:{role:'user',content:'대화 탭 확인 질문'}},
  {type:'message',timestamp:'2026-11-24T00:00:02.000Z',message:{role:'assistant',content:[{type:'text',text:'대화 탭 확인 답변'}]}},
 ].map(x=>JSON.stringify(x)).join('\n')+'\n');
 const key=crypto.createHash('sha256').update('pi/main/inst.jsonl').digest('hex');
 const lib=conversationLibrary(root,db);
 lib.note(file);
 const waitIso='2026-11-24T00:01:00.000Z';
 db.putRun({id:'run:main:r1',kind:'instruction',projectId:'p',workerId:'main',runId:'r1',conversationId:key,purpose:'대화 탭 확인 질문',status:'waiting',waitUntil:waitIso,startedAt:'2026-11-24T00:00:01.000Z'});
 const listed=lib.listThreads({projects:[project],workers:[{id:'main',projectId:'p'}]});
 assert.equal(listed.threads[0].waitUntil,waitIso);
 const detail=await lib.threadDetail('run:main:r1',{projects:[project],workers:[{id:'main',projectId:'p'}]});
 assert.equal(detail.thread.waitUntil,waitIso);
 assert.deepEqual(detail.messages.map(m=>[m.role,m.text]),[['user','대화 탭 확인 질문'],['assistant','대화 탭 확인 답변']]);

 const longFile=path.join(dir,'long-conv.jsonl');
 const longRows=[{type:'session',id:'s-long',cwd:project.path,timestamp:'2026-11-24T01:00:00.000Z'}];
 for(let i=0;i<130;i++){
  longRows.push(
   {type:'message',timestamp:`2026-11-24T01:${String(Math.floor(i/60)).padStart(2,'0')}:${String(i%60).padStart(2,'0')}.000Z`,message:{role:'user',content:'질문 '+i}},
   {type:'message',timestamp:`2026-11-24T02:${String(Math.floor(i/60)).padStart(2,'0')}:${String(i%60).padStart(2,'0')}.000Z`,message:{role:'assistant',content:[{type:'text',text:i===129?'마지막응답표식':'답 '+i}]}}
  );
 }
 await fs.writeFile(longFile,longRows.map(x=>JSON.stringify(x)).join('\n')+'\n');
 const longKey=crypto.createHash('sha256').update('pi/main/long-conv.jsonl').digest('hex');
 lib.note(longFile);
 const longDetail=await lib.threadDetail(longKey,{projects:[project],workers:[{id:'main',projectId:'p'}]});
 assert.equal(longDetail.totalMessages,260);
 assert.equal(longDetail.truncatedMessages,false);
 assert.equal(longDetail.messages.length,260);
 assert.equal(longDetail.messages.at(-1).text,'마지막응답표식');

 // 2,000건이나 100만 자를 넘으면 앞을 버리고 끝을 남긴다. 마지막 한 건은 아무리 길어도 남긴다.
 const row=(role,text,i)=>({type:'message',timestamp:new Date(Date.UTC(2026,10,24,3,0,i)).toISOString(),message:{role,content:text}});
 const save=async(name,rows)=>{const file=path.join(dir,name);await fs.writeFile(file,[{type:'session',id:name,cwd:project.path,timestamp:'2026-11-24T03:00:00.000Z'},...rows].map(x=>JSON.stringify(x)).join('\n')+'\n');lib.note(file);return lib.threadDetail(crypto.createHash('sha256').update('pi/main/'+name).digest('hex'),{projects:[project],workers:[{id:'main',projectId:'p'}]});};
 const many=await save('many-conv.jsonl',Array.from({length:2003},(_,i)=>row(i%2?'assistant':'user','글 '+i,i)));
 assert.equal(many.totalMessages,2003);assert.equal(many.truncatedMessages,true);assert.equal(many.messages.length,2000);
 assert.equal(many.messages[0].text,'글 3');assert.equal(many.messages.at(-1).text,'글 2002');
 const huge=await save('huge-conv.jsonl',[row('user','짧은 질문',0),row('assistant','가'.repeat(1200000),1)]);
 assert.equal(huge.totalMessages,2);assert.equal(huge.truncatedMessages,true);assert.equal(huge.messages.length,1);assert.equal(huge.messages[0].text.length,1200000);
});

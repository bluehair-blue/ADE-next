import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {ModelRuntime} from '@earendil-works/pi-coding-agent';
import {InMemoryCredentialStore} from '@earendil-works/pi-ai';
import {loadResumeProjects,validateResumeSession} from '../src/pi-resume-guard.mjs';
import {createApp} from '../src/server.mjs';
import {connectPiMonitor} from '../src/pi-monitor-client.mjs';
import {createPiHost} from '../src/pi-host.mjs';
import {fixtureProjects} from './fixtures/workspace.mjs';

function saved(runtimeDir,project,worker,id='s1',time='2026-11-01T00:00:00.000Z'){
 const dir=path.join(runtimeDir,'pi',worker,'sessions');fs.mkdirSync(dir,{recursive:true});
 const file=path.join(dir,id+'.jsonl');fs.writeFileSync(file,[{type:'session',version:3,id,cwd:project.path,timestamp:time},{type:'message',id:'m1',parentId:null,timestamp:time,message:{role:'user',content:[{type:'text',text:'이전 지시 '+id}],timestamp:Date.parse(time)}},{type:'message',id:'m2',parentId:'m1',timestamp:time,message:{role:'assistant',content:[{type:'text',text:'저장된 응답'}],api:'openai-responses',provider:'openai-codex',model:'gpt-6-astra',stopReason:'stop',usage:{input:1,output:1,totalTokens:2,cost:{input:0,output:0,total:0}},timestamp:Date.parse(time)}}].map(entry=>JSON.stringify(entry)).join('\n')+'\n');return file;
}
function fixture(t){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-resume-')),runtimeDir=path.join(root,'runtime');t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const projects=['one','two'].map((id,i)=>{const dir=path.join(root,id);fs.mkdirSync(dir);return {id,name:'프로젝트 '+i,path:dir,resumeWorkers:[{id:'w'+i,role:'main',projectId:id,status:'idle'}]};});
 const first=saved(runtimeDir,projects[0],'w0'),second=saved(runtimeDir,projects[1],'w1','s2');
 return {root,runtimeDir,projects,first,second};
}
test('a saved conversation of this project opens, and deleted, changed, cross-project and escaped paths do not',async t=>{
 const f=fixture(t),args={runtimeDir:f.runtimeDir,project:f.projects[0],sessionFile:f.first,sessionId:'s1'};
 assert.equal(validateResumeSession(args),fs.realpathSync(f.first));
 assert.equal(validateResumeSession({...args,sessionId:undefined}),fs.realpathSync(f.first),'the session ID is optional');
 assert.throws(()=>validateResumeSession({...args,sessionFile:f.second}),/선택한 프로젝트의 Pi 대화가 아닙니다/);assert.throws(()=>validateResumeSession({...args,sessionId:'replaced'}));
 const outside=path.join(f.root,'outside.jsonl');fs.copyFileSync(f.first,outside);assert.throws(()=>validateResumeSession({...args,sessionFile:outside}),/ADE에 저장된 Pi 대화만/);
 fs.unlinkSync(f.first);assert.throws(()=>validateResumeSession(args));
});
test('a conversation another Pi window is using is refused, and the window that owns it may reopen it',async t=>{
 const f=fixture(t),args={runtimeDir:f.runtimeDir,project:f.projects[0],sessionFile:f.first};
 Object.assign(f.projects[0].resumeWorkers[0],{externalConnected:true,sessionFile:f.first});
 assert.throws(()=>validateResumeSession(args),error=>error.code==='SESSION_ACTIVE');
 assert.equal(validateResumeSession({...args,ownWorkerId:'w0'}),fs.realpathSync(f.first));
 Object.assign(f.projects[0].resumeWorkers[0],{externalConnected:false,status:'idle'});
 assert.equal(validateResumeSession(args),fs.realpathSync(f.first),'a closed window no longer holds the conversation');
});
test('catalog includes registered projects and main workers only',async t=>{
 const f=fixture(t),projects=await loadResumeProjects(async route=>{assert.equal(route,'/api/state');return {projects:f.projects,workers:[{id:'../../escape',projectId:'one',role:'main'},{id:'sub',projectId:'one',role:'worker'},...f.projects.flatMap(p=>p.resumeWorkers)]};});assert.deepEqual(projects[0].resumeWorkers.map(w=>w.id),['w0']);
});
test('session directory junction cannot escape runtime',async t=>{
 const f=fixture(t),outside=path.join(f.root,'elsewhere');fs.mkdirSync(outside);fs.copyFileSync(f.first,path.join(outside,'escaped.jsonl'));
 fs.mkdirSync(path.join(f.runtimeDir,'pi','linked'));fs.symlinkSync(outside,path.join(f.runtimeDir,'pi','linked','sessions'),process.platform==='win32'?'junction':'dir');
 f.projects[0].resumeWorkers.push({id:'linked'});assert.throws(()=>validateResumeSession({runtimeDir:f.runtimeDir,project:f.projects[0],sessionFile:path.join(f.runtimeDir,'pi','linked','sessions','escaped.jsonl')}));
});
async function hostFixture(t,name,options={}){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),name)),runtimeDir=path.join(root,'runtime');fs.mkdirSync(path.join(root,'projects','fixture'),{recursive:true});const f={root,runtimeDir};
 f.app=await createApp({projects:fixtureProjects(root),runtime:runtimeDir,port:0});t.after(async()=>{await f.host?.runtime.dispose();await f.host?.close();await f.monitor?.close();await f.app.close();fs.rmSync(root,{recursive:true,force:true});});
 f.project=f.app.library.list()[0];f.monitor=await connectPiMonitor({runtimeDir,server:f.app.url,projectId:f.project.id});f.monitor.sessionFile=saved(runtimeDir,f.project,f.monitor.workerId,'restore-host');
 const modelRuntime=await ModelRuntime.create({credentials:new InMemoryCredentialStore(),modelsPath:null,refreshOnCreate:false,allowModelNetwork:false});f.calls=0;modelRuntime.streamSimple=()=>{f.calls++;throw Error('No inference allowed during resume');};
 f.host=await createPiHost({monitor:f.monitor,runtimeDir,freshSession:false,modelRuntimeFactory:async()=>({modelRuntime,getModel:()=>modelRuntime.getModel('openai-codex','gpt-6-astra')}),...options});
 return f;
}
test('real host restores messages and session identity without model requests',async t=>{
 const f=await hostFixture(t,'ade-resume-host-'),{host,monitor,app}=f;await host.runtime.session.bindExtensions({});await monitor.flush();
 assert.equal(host.runtime.session.sessionManager.getSessionId(),'restore-host');assert.equal(host.runtime.session.messages.filter(m=>m.role==='user').length,1);assert.equal(host.runtime.session.messages.filter(m=>m.role==='assistant').length,1);assert.equal(f.calls,0);assert.equal(app.workers.get(monitor.workerId).sessionFile,monitor.sessionFile);assert.equal(app.store.history({workerId:monitor.workerId}).filter(e=>e.type==='run_started').length,0);
});
test('the /resume of a running Pi asks the guard first: a refused conversation is not opened and an allowed one is',async t=>{
 const asked=[],notices=[];let refuse=true;
 const f=await hostFixture(t,'ade-resume-switch-',{validateResume:async file=>{asked.push(file);if(refuse)throw Error('다른 Pi 창에서 사용 중인 대화입니다.');}});
 const {host,runtimeDir,project,monitor}=f,other=saved(runtimeDir,project,monitor.workerId,'other-session','2026-11-02T00:00:00.000Z');
 await host.runtime.session.bindExtensions({uiContext:{notify:(text,level)=>notices.push([text,level]),setStatus(){},select:async()=>undefined,confirm:async()=>false,input:async()=>undefined,setEditorText(){},getEditorText:()=>''}});
 assert.deepEqual(await host.runtime.switchSession(other),{cancelled:true});
 assert.deepEqual(asked,[other]);assert.equal(host.runtime.session.sessionManager.getSessionId(),'restore-host','the open conversation stays');
 assert.ok(notices.some(([text,level])=>/대화를 열 수 없습니다: 다른 Pi 창에서 사용 중인 대화입니다/.test(text)&&level==='error'));
 refuse=false;
 assert.deepEqual(await host.runtime.switchSession(other),{cancelled:false});
 assert.equal(host.runtime.session.sessionManager.getSessionId(),'other-session');assert.equal(f.calls,0);
});

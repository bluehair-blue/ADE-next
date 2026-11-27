import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createApp} from '../src/server.mjs';
import {connectPiMonitor} from '../src/pi-monitor-client.mjs';
import {launchPi,lastUsedProject,piMonitorUrl} from '../src/pi-cli.mjs';
import {AdePiTerminal} from '../src/pi-terminal.mjs';
import {fixtureProjects} from './fixtures/workspace.mjs';

// Pi는 시작 화면 없이 편집기로 바로 들어간다. 프로젝트를 지정하지 않았으면 마지막에 쓴 프로젝트에 붙고 첫 지시가 프로젝트를 정한다.
for(const scenario of [
 {name:'a console opened without a project attaches to the last used project and waits to route the first instruction',explicit:false,pending:false,fresh:true,armed:true},
 {name:'a stale pending flag does not change a console opened without a project',explicit:false,pending:true,fresh:true,armed:true},
 {name:'explicit project restores pending /new as a fresh armed conversation',explicit:true,pending:true,fresh:true,armed:true},
 {name:'named surface without a project pins its monitor URL',surfaceId:'left_1',explicit:false,pending:false,fresh:true,armed:true},
 {name:'ordinary explicit project retains resume behavior',explicit:true,pending:false,fresh:false,armed:false},
 {name:'queued startup command rejection is reported without rejecting launch',explicit:true,pending:false,fresh:false,armed:false,rejectCommand:true},
])test(scenario.name,async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-launch-route-')),runtimeDir=path.join(root,'runtime'),surfaceState=path.join(runtimeDir,'surface.json');
 for(const name of ['first','fixture'])fs.mkdirSync(path.join(root,'projects',name),{recursive:true});fs.mkdirSync(runtimeDir,{recursive:true});
 fs.writeFileSync(surfaceState,JSON.stringify({awaitingNewInstruction:scenario.pending}));
 const classifications=[],hosts=[],commands=[],runs=[],connections=[],notifications=[];let hostClosed=0;
 const app=await createApp({projects:fixtureProjects(root),runtime:runtimeDir,port:0,resolveProjectIntent:async({library,instruction})=>{classifications.push(instruction);return {type:'existing',projectId:library.list()[0].id};}});
 t.after(async()=>{for(const connection of connections)await connection.close();await app.close();fs.rmSync(root,{recursive:true,force:true});});
 // 목록의 첫 프로젝트가 아닌 쪽을 마지막에 쓴 프로젝트로 만든다.
 const project=app.library.list().find(item=>item.name==='fixture');assert.notEqual(app.library.list()[0].id,project.id);
 await app.team.main(project.id,'gpt');
 const options={surfaceId:scenario.surfaceId,server:app.url,runtimeDir,surfaceState,provider:'gpt',model:'gpt-6-astra',thinkingLevel:'medium',...(scenario.explicit?{projectId:project.id}:{})};
 await launchPi(options,{
  isTTY:()=>true,
  connectMonitor:async args=>{
   // A command can arrive before connect returns and before the host exists.
   args.onCommand({type:'context',peers:[],marker:'early'});
   const connection=await connectPiMonitor(args);connections.push(connection);return connection;
  },
  hostFactory:async args=>{
   hosts.push(args);
   const runtime={session:{model:{id:'gpt-6-astra'},thinkingLevel:'medium'},setRebindSession(){},setBeforeSessionInvalidate(){}};
   return {runtime,command:async message=>{commands.push(message);if(scenario.rejectCommand)throw Error('queued command fixture failed');},notify:(...args)=>notifications.push(args),setMonitorStatus(){},close:async()=>{hostClosed++;},run:async settings=>{
    runs.push(settings);assert.ok(settings.terminal instanceof AdePiTerminal);assert.equal(settings.terminal.projectName,project.name);
    assert.equal(settings.runtime.session,runtime.session);assert.equal(typeof settings.runtime.replace,'function');
    assert.equal(commands.filter(message=>message.marker==='early').length,1);
   }};
  },
 });
 assert.equal(hosts.length,1);assert.equal(hosts[0].monitor.project.id,project.id);assert.equal(hosts[0].freshSession,scenario.fresh);assert.equal(hosts[0].awaitingInstruction,scenario.armed);
 assert.equal(typeof hosts[0].onNewInstruction,'function');assert.equal(typeof hosts[0].validateResume,'function');assert.equal(hosts[0].initialMessage,undefined);assert.equal(runs.length,1);
 assert.equal(hostClosed,1);assert.equal(commands.filter(message=>message.marker==='early').length,1);
 assert.deepEqual(classifications,[],'nothing is classified before the user types the first instruction');assert.equal(fs.existsSync(path.join(runtimeDir,'intake-drafts')),false);
 const state=JSON.parse(fs.readFileSync(surfaceState,'utf8'));assert.equal(state.status,'ready');assert.equal(state.projectId,scenario.explicit?project.id:null,'a console opened without a project records none until the first instruction decides it');assert.equal(state.awaitingNewInstruction,scenario.armed,'the state file says whether the first instruction will be routed');
 assert.equal(state.monitorUrl,scenario.surfaceId?app.url+'/monitor.html?surface='+scenario.surfaceId+'&follow=pi&project='+encodeURIComponent(project.id):app.url+'/monitor.html?project='+encodeURIComponent(project.id)+(scenario.explicit?'':'&follow=pi'));
 assert.equal(app.externalBridge.connections.size,0);
 if(scenario.rejectCommand)assert.ok(notifications.some(([message,level])=>message==='queued command fixture failed'&&level==='error'));
});

// Start-PiSurface.ps1은 지정한 프로젝트가 준비 상태 파일의 projectId와 같을 때 첫 지시 대기를 넘겨받는다. 지정하지 않고 연 창이 잠시 붙은 프로젝트를 적으면 그 프로젝트를 지정해 다시 열 때 이전 대화가 이어지지 않는다.
for(const target of ['first','fixture'])test('a console opened without a project records a project only after the first instruction is routed to '+(target==='fixture'?'the project it is attached to':'another project'),async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-launch-assign-')),runtimeDir=path.join(root,'runtime'),surfaceState=path.join(runtimeDir,'surface.json');
 for(const name of ['first','fixture'])fs.mkdirSync(path.join(root,'projects',name),{recursive:true});fs.mkdirSync(runtimeDir,{recursive:true});
 const connections=[],seen={};let fail=true;
 const app=await createApp({projects:fixtureProjects(root),runtime:runtimeDir,port:0,resolveProjectIntent:async({library})=>{if(fail)throw Error('classification fixture failed');return {type:'existing',projectId:library.list().find(item=>item.name===target).id};}});
 t.after(async()=>{for(const connection of connections)await connection.close().catch(()=>{});await app.close();fs.rmSync(root,{recursive:true,force:true});});
 const attached=app.library.list().find(item=>item.name==='fixture'),routed=app.library.list().find(item=>item.name===target);await app.team.main(attached.id,'gpt');
 const read=()=>JSON.parse(fs.readFileSync(surfaceState,'utf8')),ctx={ui:{input:async()=>'',notify(){},setEditorText(){},getEditorText:()=>''}};
 await launchPi({server:app.url,runtimeDir,surfaceState,provider:'gpt',model:'gpt-6-astra',thinkingLevel:'medium'},{
  isTTY:()=>true,
  connectMonitor:async args=>{const connection=await connectPiMonitor(args);connections.push(connection);return connection;},
  hostFactory:async args=>({runtime:{session:{model:{id:'gpt-6-astra'},thinkingLevel:'medium'},setRebindSession(){},setBeforeSessionInvalidate(){}},command:async()=>{},notify(){},setMonitorStatus(){},close:async()=>{},run:async()=>{
   seen.ready=read();
   await assert.rejects(args.onNewInstruction({text:'분류에 실패하는 지시',ctx}));seen.failed=read();
   fail=false;await args.onNewInstruction({text:'분류되는 지시',ctx});seen.routed=read();
  }}),
 });
 assert.equal(seen.ready.projectId,null);assert.equal(seen.ready.awaitingNewInstruction,true);assert.ok(seen.ready.monitorUrl.includes(encodeURIComponent(attached.id)),'the monitor URL still names the project the console is attached to');
 assert.equal(seen.failed.projectId,null,'a failed classification leaves the console unassigned');assert.equal(seen.failed.awaitingNewInstruction,true);assert.ok(seen.failed.routingError);
 assert.equal(seen.routed.projectId,routed.id);assert.equal(seen.routed.awaitingNewInstruction,false);
});

test('the /resume guard a console gets asks the server, and without the server opens only conversations of its own window',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-launch-resume-')),runtimeDir=path.join(root,'runtime'),surfaceState=path.join(runtimeDir,'surface.json');
 for(const name of ['one','two'])fs.mkdirSync(path.join(root,'projects',name),{recursive:true});fs.mkdirSync(runtimeDir,{recursive:true});
 let app=await createApp({projects:fixtureProjects(root),runtime:runtimeDir,port:0});t.after(async()=>{await app?.close();fs.rmSync(root,{recursive:true,force:true});});
 const [one,two]=['one','two'].map(name=>app.library.list().find(item=>item.name===name)),otherMain=await app.team.main(two.id,'gpt');
 const saved=(worker,project,id)=>{const dir=path.join(runtimeDir,'pi',worker,'sessions');fs.mkdirSync(dir,{recursive:true});const file=path.join(dir,id+'.jsonl');fs.writeFileSync(file,JSON.stringify({type:'session',version:3,id,cwd:project.path,timestamp:'2026-11-01T00:00:00.000Z'})+'\n');return file;};
 let checked=false;
 await launchPi({server:app.url,runtimeDir,surfaceState,projectId:one.id},{isTTY:()=>true,connectMonitor:connectPiMonitor,hostFactory:async args=>({
  runtime:{session:{model:{id:'gpt-6-astra'},thinkingLevel:'medium'},setRebindSession(){},setBeforeSessionInvalidate(){}},command:async()=>{},notify(){},setMonitorStatus(){},close:async()=>{},
  run:async()=>{
   const own=saved(args.monitor.workerId,one,'own'),sibling=await app.workers.create({projectId:one.id,provider:'gpt',role:'main',name:'다른 메인'}),peer=saved(sibling.id,one,'peer'),foreign=saved(otherMain.id,two,'foreign');
   await args.validateResume(own);await args.validateResume(peer);
   await assert.rejects(args.validateResume(foreign),/선택한 프로젝트의 Pi 대화가 아닙니다/);
   // 서버가 답하지 않으면 이 창이 쓰던 대화만 연다.
   await app.close();app=undefined;
   await args.validateResume(own);
   await assert.rejects(args.validateResume(peer),/선택한 프로젝트의 Pi 대화가 아닙니다/);
   checked=true;
  }})});
 assert.ok(checked);
});

test('the last used project is the one whose main worker moved most recently, preferring the same console',()=>{
 const projects=[{id:'a'},{id:'b'},{id:'c'}];
 const workers=[
  {id:'w-a',role:'main',projectId:'a',updatedAt:'2026-11-01T00:00:00.000Z'},
  {id:'w-b',role:'main',projectId:'b',updatedAt:'2026-11-03T00:00:00.000Z'},
  {id:'w-left',role:'main',projectId:'c',surfaceId:'left',updatedAt:'2026-11-02T00:00:00.000Z'},
  {id:'helper',role:'worker',projectId:'c',updatedAt:'2026-11-09T00:00:00.000Z'},
  {id:'gone',role:'main',projectId:'removed',updatedAt:'2026-11-10T00:00:00.000Z'},
 ];
 assert.equal(lastUsedProject({projects,workers}).id,'b','the main console ignores helpers, split consoles and removed projects');
 assert.equal(lastUsedProject({projects,workers},'left').id,'c','a split console returns to its own project');
 assert.equal(lastUsedProject({projects,workers},'right').id,'b','a new split console takes the most recent of any console');
 assert.equal(lastUsedProject({projects,workers:[]}).id,'a','with no history the first registered project is used');
 assert.throws(()=>lastUsedProject({projects:[],workers}),/등록된 프로젝트가 없습니다/);
});

test('monitor URL pins named initial and routed projects while preserving legacy URLs',()=>{
 assert.equal(piMonitorUrl('http://localhost:123/','p',{surfaceId:'left'}),'http://localhost:123/monitor.html?surface=left&follow=pi&project=p');
 assert.equal(piMonitorUrl('http://localhost:123','next',{surfaceId:'left',follow:true}),'http://localhost:123/monitor.html?surface=left&follow=pi&project=next');
 assert.equal(piMonitorUrl('http://localhost:123','p'),'http://localhost:123/monitor.html?project=p');
 assert.equal(piMonitorUrl('http://localhost:123','p',{follow:true}),'http://localhost:123/monitor.html?project=p&follow=pi');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {ModelRuntime} from '@earendil-works/pi-coding-agent';
import {InMemoryCredentialStore,createAssistantMessageEventStream} from '@earendil-works/pi-ai';
import {createPiHost} from '../src/pi-host.mjs';
import {parsePiArgs,updateSurfaceState} from '../src/pi-cli.mjs';
import {connectPiMonitor} from '../src/pi-monitor-client.mjs';
import {createApp} from '../src/server.mjs';
import {AdePiTerminal} from '../src/pi-terminal.mjs';
import {fixtureProjects} from './fixtures/workspace.mjs';

test('online telemetry coalesces checkpoints but explicit flush and terminal events commit offsets',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-pi-online-'));let client,writes=0;const originalRename=fs.renameSync;
 const fetchImpl=async(url,options)=>{const route=new URL(url).pathname;if(route.endsWith('/connect'))return new Response(JSON.stringify({workerId:'online',connectionId:'online',libraryRoot:root}));if(route.endsWith('/events'))return new Response(new ReadableStream({start(controller){options.signal.addEventListener('abort',()=>controller.close(),{once:true});controller.enqueue(new TextEncoder().encode(': ready\n\n'));}}));return new Response('{}');};
 t.after(async()=>{fs.renameSync=originalRename;await client?.close();fs.rmSync(root,{recursive:true,force:true});});
 client=await connectPiMonitor({runtimeDir:path.join(root,'runtime'),server:'http://127.0.0.1:1234',fetchImpl});const checkpoint=client.retention().spool;
 fs.renameSync=function(from,to){if(to===checkpoint)writes++;return originalRename.apply(this,arguments);};
 const started=Date.now();for(let i=0;i<1000;i++)await client.event({type:'output',delta:String(i)});await client.flush();const elapsed=Date.now()-started;
 assert.ok(writes<=Math.ceil(elapsed/100)+3,`checkpoint writes ${writes} should track elapsed time ${elapsed}ms, not event count`);assert.ok(writes<100);
 const committed=JSON.parse(fs.readFileSync(checkpoint));assert.equal(committed.pendingEvents,0);assert.equal(committed.readOffset,committed.writeOffset);
 await client.event({type:'run_finished'});assert.equal(JSON.parse(fs.readFileSync(checkpoint)).writeOffset,fs.statSync(client.retention().journal).size);
});

test('offline telemetry keeps twelve thousand ordered events on disk with no memory backlog',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-pi-stress-'));let online=false,sent=0,client;
 t.after(async()=>{await client?.close();fs.rmSync(root,{recursive:true,force:true});});
 const fetchImpl=async(url,options)=>{const route=new URL(url).pathname;if(route.endsWith('/connect'))return new Response(JSON.stringify({workerId:'stress',connectionId:'stress',libraryRoot:root}));if(route.endsWith('/events'))return new Response(new ReadableStream({start(controller){options.signal.addEventListener('abort',()=>controller.close(),{once:true});controller.enqueue(new TextEncoder().encode(': ready\n\n'));}}));if(route.endsWith('/event')){if(!online)throw Error('offline fixture');const event=JSON.parse(options.body).event;assert.equal(event.delta,String(sent++));}return new Response('{}');};
 client=await connectPiMonitor({runtimeDir:path.join(root,'runtime'),server:'http://127.0.0.1:1234',fetchImpl});
 await client.event({type:'output',delta:'0'});for(let i=1;i<12000;i++)await client.event({type:'output',delta:String(i)});
 const queued=client.retention();assert.equal(queued.pendingEvents,12000);assert.equal(queued.inMemoryEvents,0);assert.ok(fs.statSync(queued.spool).size<1000);assert.equal(fs.readFileSync(queued.journal,'utf8').trim().split('\n').length,12000);
 online=true;await client.flush();assert.equal(sent,12000);assert.equal(client.retention().pendingEvents,0);assert.equal(client.retention().pendingBytes,0);
});

test('Pi launcher parses explicit project and preserves existing terminal lease metadata',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-pi-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));const file=path.join(root,'surface.json');fs.writeFileSync(file,JSON.stringify({pid:123,startedAt:'fixture'}));const options=parsePiArgs(['--project','p','--surface-state',file]);assert.equal(options.projectId,'p');updateSurfaceState(file,{projectId:'p',status:'ready'});assert.deepEqual(JSON.parse(fs.readFileSync(file)),{pid:123,startedAt:'fixture',projectId:'p',status:'ready'});
});

test('real Pi SDK host exposes team tools, excludes context discovery and streams normalized run events without network generation',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-pi-host-'));fs.writeFileSync(path.join(root,'AGENTS.md'),'UNWANTED_SENTINEL');const events=[];
 const modelRuntime=await ModelRuntime.create({credentials:new InMemoryCredentialStore(),modelsPath:null,refreshOnCreate:false});modelRuntime.hasConfiguredAuth=()=>true;modelRuntime.getAuth=async()=>({auth:{apiKey:'mock'}});
 modelRuntime.streamSimple=(model,context,options)=>{const stream=createAssistantMessageEventStream();queueMicrotask(async()=>{await options.onPayload?.({model:model.id,messages:context.messages},model);const message={role:'assistant',content:[{type:'text',text:'Fixture complete'}],api:model.api,provider:model.provider,model:model.id,usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'stop',timestamp:Date.now()};stream.push({type:'done',reason:'stop',message});stream.end(message);});return stream;};
 const monitor={workerId:'main-fixture',worker:{provider:'gpt',model:'gpt-6-astra',name:'Main'},project:{id:'project',path:root,name:'Fixture'},libraryRoot:root,peers:[],event:async e=>events.push(e),request:async()=>({tasks:[]}),close:async()=>{}};
 let receipt;const host=await createPiHost({monitor,initialMessage:'Mock only',intakeId:'intake-fixture',onInitialAccepted:async value=>{receipt=value;},runtimeDir:path.join(root,'runtime'),modelRuntimeFactory:async()=>({modelRuntime,getModel:()=>modelRuntime.getModel('openai-codex','gpt-6-astra')})});t.after(async()=>{await host.runtime.dispose();await host.close();fs.rmSync(root,{recursive:true,force:true});});await host.runtime.session.bindExtensions({});assert.ok(host.runtime.session.getActiveToolNames().includes('delegate_tasks'));assert.deepEqual(host.runtime.services.resourceLoader.getAgentsFiles().agentsFiles,[]);await host.command({type:'run',runId:'run-fixture',message:'Mock only'});await new Promise(resolve=>setImmediate(resolve));assert.ok(receipt?.sessionFile);assert.ok(receipt?.sessionId);assert.ok(events.some(e=>e.type==='user_message'&&e.intakeId==='intake-fixture'));assert.ok(events.some(e=>e.type==='run_started'&&e.runId==='run-fixture'));assert.ok(events.some(e=>e.type==='run_finished'&&e.text==='Fixture complete'));const auditDir=path.join(root,'runtime','workers','main-fixture','requests');assert.doesNotMatch(fs.readFileSync(path.join(auditDir,fs.readdirSync(auditDir)[0]),'utf8'),/UNWANTED_SENTINEL/);
 if(process.platform==='win32')assert.equal(host.runtime.session.settingsManager.getTuiMode(),'regular','Windows Terminal must own the transcript scrollback');
});

test('monitor client does not start SSE before project selection and forbids remote server',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-pi-chooser-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 let calls=0;const choice=await connectPiMonitor({runtimeDir:path.join(root,'runtime'),server:'http://127.0.0.1:1234',fetchImpl:async()=>{calls++;return new Response(JSON.stringify({requiresProject:true,projects:[]}));}});assert.equal(choice.requiresProject,true);assert.equal(calls,1);await assert.rejects(connectPiMonitor({runtimeDir:path.join(root,'runtime'),server:'https://remote.example'}),/local ADE/);
});

test('monitor command stream remains responsive while a run awaits delegated task progress',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-pi-stream-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 let channel,releaseRun,receivedProgress;const progress=new Promise(resolve=>receivedProgress=resolve);const running=new Promise(resolve=>releaseRun=resolve);let requestId;const server=http.createServer(async(req,res)=>{let raw='';for await(const chunk of req)raw+=chunk;const body=raw?JSON.parse(raw):{};if(req.url==='/api/external/connect'){res.end(JSON.stringify({workerId:'w',connectionId:'c'}));return;}if(req.url.endsWith('/events')){channel=res;res.writeHead(200,{'Content-Type':'text/event-stream'});res.write(': connected\n\n');return;}if(req.url.endsWith('/request')){requestId=body.id;channel.write('id: 2\ndata: '+JSON.stringify({type:'team_progress',id:requestId,result:{finished:1}})+'\n\n');setTimeout(()=>res.end(JSON.stringify({tasks:[{output:'complete'}]})),25);return;}res.end('{}');});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>{server.closeAllConnections();server.close();});let commandStarted;const started=new Promise(resolve=>commandStarted=resolve);const client=await connectPiMonitor({runtimeDir:path.join(root,'runtime'),server:`http://127.0.0.1:${server.address().port}`,onCommand:()=>{commandStarted();return running;}});t.after(()=>client.close());while(!channel)await new Promise(resolve=>setTimeout(resolve,5));channel.write('id: 1\ndata: {"type":"run","message":"fixture"}\n\n');await started;const result=await client.request('delegate_tasks',{tasks:[]},{onUpdate:receivedProgress});assert.equal(result.tasks[0].output,'complete');assert.deepEqual(await progress,{finished:1});releaseRun();await client.close();
});

test('actual disposable ADE backend receives native Pi turns, consumes idle inbox and returns parallel team results',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-pi-integrated-'));fs.mkdirSync(path.join(root,'projects','fixture'),{recursive:true});const runtime=path.join(root,'runtime');const app=await createApp({projects:fixtureProjects(root),runtime,port:0});let host,monitor;t.after(async()=>{await host?.runtime.dispose();await host?.close();await monitor?.close();await app.close();fs.rmSync(root,{recursive:true,force:true});});
 app.workers.providers=['gpt','gemini'].map(id=>({id,label:id,available:true,model:id==='gpt'?'gpt-6-astra':'gemini-4-argon'}));app.workers.refresh=async()=>app.workers.providers;
 app.workers.run=async(id,message,{runId}={})=>{const worker=app.workers.get(id);worker.status='running';worker.runId=runId;app.store.event('run_started',{workerId:id,projectId:worker.projectId,runId});setImmediate(()=>{worker.status='completed';worker.output='Subtask result '+worker.provider;app.store.event('run_finished',{workerId:id,projectId:worker.projectId,runId,text:worker.output});});return worker;};
 monitor=await connectPiMonitor({runtimeDir:path.join(root,'runtime'),server:app.url,projectId:app.library.list()[0].id,onCommand:message=>host?.command(message)});
 const modelRuntime=await ModelRuntime.create({credentials:new InMemoryCredentialStore(),modelsPath:null,refreshOnCreate:false});modelRuntime.hasConfiguredAuth=()=>true;modelRuntime.getAuth=async()=>({auth:{apiKey:'mock'}});let calls=0,observed=[];
 modelRuntime.streamSimple=(model,context,options)=>{observed.push(JSON.stringify(context));const stream=createAssistantMessageEventStream(),first=++calls===1;queueMicrotask(async()=>{await options.onPayload?.({model:model.id,messages:context.messages},model);const content=first?[{type:'toolCall',id:'delegate-fixture',name:'delegate_tasks',arguments:{tasks:[{provider:'gpt',instruction:'Inspect A'},{provider:'gemini',instruction:'Inspect B'}]}}]:[{type:'text',text:'Combined fixture result'}];const message={role:'assistant',content,api:model.api,provider:model.provider,model:model.id,usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:first?'toolUse':'stop',timestamp:Date.now()};stream.push({type:'start',partial:message});if(!first)stream.push({type:'text_delta',contentIndex:0,delta:'Combined fixture result',partial:message});stream.push({type:'done',reason:message.stopReason,message});stream.end(message);});return stream;};
 host=await createPiHost({monitor,runtimeDir:runtime,modelRuntimeFactory:async()=>({modelRuntime,getModel:()=>modelRuntime.getModel('openai-codex','gpt-6-astra')})});await host.runtime.session.bindExtensions({});app.workers.message({to:monitor.workerId,text:'queued explicit user instruction'});await host.runtime.session.prompt('Native terminal instruction');await monitor.flush();
 const events=app.store.history({workerId:monitor.workerId,persisted:true});assert.equal(events.filter(e=>e.type==='user_message'&&e.text==='Native terminal instruction').length,1);assert.equal(events.filter(e=>e.type==='run_finished').length,1);assert.ok(events.some(e=>e.type==='output'&&e.delta==='Combined fixture result'));assert.ok(events.some(e=>e.type==='session_ready'));assert.equal(app.workers.get(monitor.workerId).inbox.length,0);assert.equal(app.store.state.tasks.length,2);assert.ok(app.store.state.tasks.every(x=>x.status==='completed'));assert.match(observed[0],/queued explicit user instruction/);assert.match(observed[1],/Subtask result gpt/);assert.match(observed[1],/Subtask result gemini/);assert.ok(events.filter(e=>['run_started','run_finished','output'].includes(e.type)).every(e=>e.runId===events.find(e=>e.type==='run_started').runId));
});

test('public Pi Terminal setTitle keeps unique launcher focus prefix across Pi title updates',()=>{
 const values=[],terminal=new AdePiTerminal({projectName:'Project',pid:123,titleWriter:value=>values.push(value)});terminal.setTitle('Pi - fixture');terminal.setTitle('Pi - renamed session');assert.equal(values.length,2);assert.ok(values.every(value=>value.startsWith('ADE Pi [123] · Project · Pi - ')));
});

test('failed telemetry stays durably queued and retries with the same idempotency identifier',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-pi-outbox-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));let attempts=0;const ids=[],statuses=[];
 const fetchImpl=async(url,options)=>{const route=new URL(url).pathname;if(route.endsWith('/connect'))return new Response(JSON.stringify({workerId:'w',connectionId:'c',libraryRoot:root}));if(route.endsWith('/events'))return new Response(new ReadableStream({start(controller){options.signal.addEventListener('abort',()=>controller.close(),{once:true});controller.enqueue(new TextEncoder().encode(': ready\n\n'));}}));if(route.endsWith('/event')){ids.push(JSON.parse(options.body).event.sourceEventId);if(++attempts===1)throw Error('Response lost');}return new Response('{}');};
 const client=await connectPiMonitor({runtimeDir:path.join(root,'runtime'),server:'http://127.0.0.1:1234',fetchImpl,onStatus:value=>statuses.push(value)});t.after(()=>client.close());await client.event({type:'output',delta:'once'});const spool=path.join(root,'runtime/pi/w/telemetry-c.json');assert.equal(JSON.parse(fs.readFileSync(spool)).pendingEvents,1);assert.equal(client.connectionStatus.connected,false);assert.equal(client.connectionStatus.receivingCommands,true);await client.flush();assert.equal(statuses.at(-1).connected,true);assert.equal(statuses.at(-1).pendingEvents,0);assert.equal(attempts,2);assert.equal(ids[0],ids[1]);assert.equal(JSON.parse(fs.readFileSync(spool)).pendingEvents,0);await client.close();
});

test('delivery recovery waits for the command stream before reporting a healthy connection', async t => {
 const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ade-pi-channels-'));
 t.after(() => fs.rmSync(root, {recursive:true, force:true}));
 let stream, failDelivery = true;
 const offline = Promise.withResolvers();
 const fetchImpl = async (url, options) => {
  const route = new URL(url).pathname;
  if (route.endsWith('/connect')) return Response.json({workerId:'w',connectionId:'c',libraryRoot:root});
  if (route.endsWith('/events')) return new Response(new ReadableStream({
   start(controller) {
    stream = controller;
    options.signal.addEventListener('abort', () => {if(controller.desiredSize !== null) controller.error(Error('closed'));}, {once:true});
   }
  }));
  if (route.endsWith('/event') && failDelivery) throw Error('timeout');
  return Response.json({});
 };
 const client = await connectPiMonitor({server:'http://localhost',runtimeDir:root,fetchImpl,onStatus(value) {
  if (!value.receivingCommands && !value.sendingEvents) offline.resolve();
 }});
 t.after(() => client.close());
 await client.event({type:'output',delta:'saved'});
 stream.close();
 await offline.promise;
 failDelivery = false;
 await client.flush();
 assert.equal(client.connectionStatus.connected, false);
 assert.equal(client.connectionStatus.sendingEvents, true);
 assert.equal(client.connectionStatus.receivingCommands, false);
});

test('invalid telemetry heads are quarantined once and valid following output proceeds',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-pi-rejected-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));const sent=[];
 const fetchImpl=async(url,options)=>{const route=new URL(url).pathname;if(route.endsWith('/connect'))return new Response(JSON.stringify({workerId:'w',connectionId:'c',libraryRoot:root}));if(route.endsWith('/events'))return new Response(new ReadableStream({start(controller){options.signal.addEventListener('abort',()=>controller.close(),{once:true});controller.enqueue(new TextEncoder().encode(': ready\n\n'));}}));if(route.endsWith('/event')){const event=JSON.parse(options.body).event;sent.push(event);if(event.type==='invalid')return new Response(JSON.stringify({error:'Bad schema'}),{status:400});if(event.type==='stale')return new Response(JSON.stringify({error:'Stale run'}),{status:409});}return new Response('{}');};
 const client=await connectPiMonitor({runtimeDir:path.join(root,'runtime'),server:'http://127.0.0.1:1234',fetchImpl});t.after(()=>client.close());await Promise.all([client.event({type:'invalid'}),client.event({type:'stale'}),client.event({type:'output',delta:'valid once'})]);await client.flush();assert.deepEqual(sent.map(x=>x.type),['invalid','stale','output']);const dir=path.join(root,'runtime/pi/w');const rejected=fs.readFileSync(path.join(dir,'telemetry-c.rejected.jsonl'),'utf8').trim().split('\n').map(JSON.parse);assert.deepEqual(rejected.map(x=>x.status),[400,409]);assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'telemetry-c.json'))).pendingEvents,0);await client.close();
});

test('gone monitor connection preserves events and stops automatic sends until Pi is reopened',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-pi-gone-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));let attempts=0;const statuses=[];
 const fetchImpl=async(url,options)=>{const route=new URL(url).pathname;if(route.endsWith('/connect'))return new Response(JSON.stringify({workerId:'w',connectionId:'c',libraryRoot:root}));if(route.endsWith('/events'))return new Response(new ReadableStream({start(controller){options.signal.addEventListener('abort',()=>controller.close(),{once:true});controller.enqueue(new TextEncoder().encode(': ready\n\n'));}}));if(route.endsWith('/event')){attempts++;return new Response(JSON.stringify({error:'Unknown connection'}),{status:404});}return new Response('{}');};
 const client=await connectPiMonitor({runtimeDir:path.join(root,'runtime'),server:'http://127.0.0.1:1234',fetchImpl,onStatus:s=>statuses.push(s)});t.after(()=>client.close());await client.event({type:'output',delta:'preserved'});await client.event({type:'run_finished'});await client.flush();await client.flush();await assert.rejects(client.request('delegate_tasks',{tasks:[]}),{status:404});assert.equal(attempts,1);assert.ok(statuses.some(s=>s.reconnectRequired));const spool=path.join(root,'runtime/pi/w/telemetry-c.json');assert.equal(JSON.parse(fs.readFileSync(spool)).pendingEvents,2);await client.close();
});


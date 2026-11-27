import {longOperationFetch} from './long-operation-http.mjs';
import path from 'node:path';
import {runtimeDir as defaultRuntimeDir,port} from './config.mjs';
import {loadEnvFile} from './env-file.mjs';
import {createDebugLogger} from './debug-log.mjs';
import fs from 'node:fs';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {connectPiMonitor} from './pi-monitor-client.mjs';
import {watchTerminalClose} from './pi-console-channel.mjs';
import {createPiHost} from './pi-host.mjs';
import {AdePiTerminal,piWindowTitlePrefix} from './pi-terminal.mjs';
import {validateResumeSession,loadResumeProjects} from './pi-resume-guard.mjs';
import {createPiRuntimeSwitch} from './pi-runtime-switch.mjs';
import {createProjectRouter,createPendingRouteStore} from './pi-project-router.mjs';
export function parsePiArgs(args){const options={server:process.env.ADE_SERVER_URL||'http://127.0.0.1:'+port};for(let i=0;i<args.length;i++){const key={'--server':'server','--project':'projectId','--provider':'provider','--model':'model','--thinking':'thinkingLevel','--runtime':'runtimeDir','--surface-state':'surfaceState','--surface-id':'surfaceId'}[args[i]];if(!key||!args[i+1])throw Error(`Unknown or incomplete Pi option: ${args[i]}`);options[key]=args[++i];}if(options.surfaceId!==undefined&&!/^[a-zA-Z0-9_-]{1,64}$/.test(options.surfaceId))throw Error('Invalid surface id');return options;}
export function piMonitorUrl(server,projectId,{surfaceId,follow=false}={}){const base=server.replace(/\/$/,'')+'/monitor.html?';return base+(surfaceId?'surface='+encodeURIComponent(surfaceId)+'&follow=pi&project='+encodeURIComponent(projectId):'project='+encodeURIComponent(projectId)+(follow?'&follow=pi':''));}
export function updateSurfaceState(file,changes){if(!file)return;let previous={};try{previous=JSON.parse(fs.readFileSync(file,'utf8'));}catch{}fs.mkdirSync(path.dirname(path.resolve(file)),{recursive:true});const temp=file+'.'+crypto.randomUUID()+'.tmp';fs.writeFileSync(temp,JSON.stringify({...previous,...changes},null,2));fs.renameSync(temp,file);}
export function saveIntakeDraft(runtimeDir,draft){if(!/^[a-zA-Z0-9_-]{1,100}$/.test(draft.id))throw Error('Invalid intake draft ID');const file=path.join(runtimeDir,'intake-drafts',draft.id+'.json');updateSurfaceState(file,{...draft,updatedAt:new Date().toISOString()});return file;}
// 프로젝트를 지정하지 않고 연 Pi가 처음 붙을 곳: 같은 창(없으면 아무 창)의 메인이 마지막으로 움직인 프로젝트.
// 첫 지시가 프로젝트를 다시 정하므로 여기서 고른 곳은 편집기를 바로 띄우기 위한 자리다.
export function lastUsedProject({projects=[],workers=[]}={},surfaceId){
 const mains=workers.filter(worker=>worker.role==='main'&&projects.some(project=>project.id===worker.projectId));
 const latest=list=>[...list].sort((a,b)=>String(b.updatedAt||b.createdAt||'').localeCompare(String(a.updatedAt||a.createdAt||'')))[0];
 const worker=latest(mains.filter(item=>(item.surfaceId||undefined)===surfaceId))||latest(mains);
 const project=projects.find(item=>item.id===worker?.projectId)||projects[0];
 if(!project)throw Error('등록된 프로젝트가 없습니다. ADE 관제 화면에서 프로젝트를 추가한 뒤 다시 여세요.');
 return project;
}
// 지시 한 건이 갈 프로젝트를 서버에 물어 정한다. 서버의 되묻는 질문과 다시 시도 여부는 ask로 받는다.
export async function routePiInstruction({request,ask,write=()=>{},onStatus=()=>{},onDraft=()=>{},instruction,confirmQuit=async()=>true,surfaceId,id=crypto.randomUUID()}){
 if(typeof instruction!=='string'||!instruction.trim())throw Error('지시가 입력되지 않았습니다.');
 let body={id,instruction,...(surfaceId?{surfaceId}:{})},record;const answers=[];
 while(true){
  if(body.answer!==undefined&&!answers.some(answer=>answer.revision===body.revision))answers.push({text:body.answer,revision:body.revision});
  await onDraft({id,instruction,surfaceId,answers,status:'routing'});onStatus('routing',{intakeId:id});
  try{record=await request('/api/intake',body);}catch(error){write('분류 응답을 확인하지 못했습니다: '+error.message);try{record=await request('/api/intake/'+encodeURIComponent(id));}catch{record=null;}}
  while(record?.status==='routing'){onStatus('routing',{intakeId:id});const choice=await ask('프로젝트를 확인하고 있습니다. Enter로 상태 확인, /quit으로 종료: ');if(choice==='/quit'&&await confirmQuit())throw Error('지시는 ADE에 보존됩니다. 접수 ID: '+id);try{record=await request('/api/intake/'+encodeURIComponent(id));}catch(error){write('상태를 확인하지 못했습니다: '+error.message);record=null;}}
  await onDraft({id,instruction,surfaceId,answers,status:record?.status||'unconfirmed',...(record?.project?{project:record.project}:{}),...(record?.error?{error:record.error}:{})});
  if(record?.status==='routed')return record;
  if(['claimed','delivered'].includes(record?.status))throw Error('이미 전달을 시작한 지시입니다. 자동으로 다시 보내지 않습니다. 접수 ID: '+id);
  if(record?.status==='clarification'){
   onStatus('needs_clarification',{intakeId:id});write(record.question||'작업 대상을 조금 더 알려주세요.');if(record.choices?.length)write(record.choices.map(choice=>typeof choice==='string'?choice:choice.label||choice.name||JSON.stringify(choice)).join('\n'));
   const answer=await ask('› ');if(!answer.trim())throw Error('추가 설명은 아직 전송되지 않았습니다. 접수 ID: '+id);body={id,instruction,...(surfaceId?{surfaceId}:{}),answer,revision:record.revision};continue;
  }
  onStatus('awaiting_instruction',{intakeId:id,error:record?.error||'분류 응답 확인 필요'});write(record?.error||'지시 원문은 유지됩니다.');
  if((await ask('같은 지시로 분류를 다시 시도하려면 r, 종료하려면 Enter: ')).toLowerCase()!=='r')throw Error('지시 접수 ID: '+id+' · 작업 실행은 시작하지 않았습니다.');
  body=['failed','interrupted'].includes(record?.status)?{id,instruction,...(surfaceId?{surfaceId}:{}),retry:true}:body;
 }
}
export function intakePrompt(record){const answers=(record.answers||[]).map(answer=>answer.text).filter(text=>typeof text==='string'&&text.length);return record.instruction+(answers.length?'\n\n[사용자 추가 설명]\n'+answers.join('\n\n'):'');}
export async function claimPiInstruction({record,monitor,request}){
 const route='/api/intake/'+encodeURIComponent(record.id);try{return await request(route+'/claim',{workerId:monitor.workerId,connectionId:monitor.connectionId,...(monitor.surfaceId?{surfaceId:monitor.surfaceId}:{})});}catch(error){let known;try{known=await request(route);}catch{}throw Error('첫 지시 전달 권한을 확인하지 못했습니다. 다시 전송하지 않았습니다. 접수 ID: '+record.id+' · 상태: '+(known?.status||'확인 불가')+' · '+error.message);}
}
export async function launchPi(options,{connectMonitor=connectPiMonitor,hostFactory=createPiHost,isTTY=()=>process.stdin.isTTY&&process.stdout.isTTY}={}){
 const debugContext={projectId:options.projectId},debug=createDebugLogger({runtimeDir:options.runtimeDir||(options.surfaceState?path.dirname(path.resolve(options.surfaceState)):defaultRuntimeDir),component:'pi-cli',context:debugContext});debug.write('launch.start',options);const fatal=(error,origin)=>debug.emergency('process.fatal',{error,origin},{level:'error'});process.on('uncaughtExceptionMonitor',fatal);let host,monitor,mode;
 const getCloseReason=()=>host?.closeReason?.() || (!mode?'Pi가 지시를 준비하는 중입니다.':'');
 const stopWatching=watchTerminalClose({reason:getCloseReason,quit:async()=>{if(mode)return mode.shutdown({confirmed:true});await host?.close();await monitor?.close?.();process.exit(0);}});
 // 프로젝트를 지정하지 않고 연 창은 첫 지시가 프로젝트를 정할 때까지 준비 상태 파일에 프로젝트를 적지 않는다. 적어 두면 같은 프로젝트를 지정해 다시 열 때 Start-PiSurface.ps1이 첫 지시 대기를 넘겨받아 이전 대화를 잇지 않는다.
 let assigned=!!options.projectId;
 const surface=(status,changes={})=>{debug.write('surface.status',{status,...changes});updateSurfaceState(options.surfaceState,{surfaceId:options.surfaceId,hostPid:process.pid,windowTitlePrefix:piWindowTitlePrefix(process.pid),status,...changes,...(assigned?{}:{projectId:null})});};
 const base=new URL(options.server);
 const request=async(route,body,signal)=>{const response=await longOperationFetch(new URL(route,base),body===undefined?{signal}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...body,...(route==='/api/intake'?{surfaceId:options.surfaceId,provider:body.provider??options.provider,model:body.model??options.model,thinkingLevel:body.thinkingLevel??options.thinkingLevel}:{})})});const result=await response.json();if(!response.ok)throw Error(result.error?.message||result.error||'ADE '+response.status);return result;};
 try{
  if(!['127.0.0.1','localhost','[::1]'].includes(base.hostname))throw Error('Pi monitor must use a local ADE server.');
  if(!isTTY())throw Error('실제 터미널에서 Pi를 실행하세요. 표준 입출력을 파이프로 연결하지 마세요.');
  // 프로젝트를 지정하지 않았으면 마지막에 쓴 프로젝트에 붙어 편집기를 바로 띄우고, 첫 지시로 프로젝트를 정한다(/new 다음의 첫 지시와 같은 길).
  const unassigned=!options.projectId;
  if(unassigned)debugContext.projectId=options.projectId=lastUsedProject(await request('/api/state'),options.surfaceId).id;
  let projectRouter;const transitionCommands=[];
  const connect=async selection=>{let connection;const early=[];const deliver=message=>{if(!connection){early.push(message);return;}if(connection===monitor&&host&&!projectRouter?.busy)void host.command(message).catch(error=>host.notify(error.message,'error'));else transitionCommands.push({monitor:connection,message});};connection=await connectMonitor({...options,...selection,onCommand:deliver,onStatus:status=>{if(connection===monitor)host?.setMonitorStatus(status);}});for(const message of early)deliver(message);return connection;};
  monitor=await connect({});if(monitor.requiresProject)throw Error('지정한 프로젝트에 연결하지 못했습니다.');
  process.stdout.write(`\x1b]0;ADE Pi · ${monitor.project.name.replace(/[\x00-\x1f\x7f]/g,'')}\x07`);
  const runtimeDir=options.runtimeDir||monitor.runtimeDir||defaultRuntimeDir;
  // Pi의 /resume이 고른 대화가 이 프로젝트의 것이고 다른 Pi 창이 쓰고 있지 않은지 본다.
  // 서버가 5초 안에 답하지 않으면 이 창이 쓰던 대화만 연다(ADE가 끊겨도 Pi는 계속 쓴다).
  const resumeCheck=target=>async sessionFile=>{
   let projects;try{projects=await loadResumeProjects(route=>request(route,undefined,AbortSignal.timeout(5000)));}catch{}
   const current=projects?projects.find(project=>project.id===target.project.id):{resumeWorkers:[{id:target.workerId}]};
   if(!current)throw Error('이 프로젝트가 더 이상 등록되어 있지 않습니다.');
   validateResumeSession({runtimeDir,project:{...current,path:target.project.path},sessionFile,ownWorkerId:target.workerId});
  };
  const routingOptions={onNewInstruction:e=>projectRouter.route(e).finally(()=>{setImmediate(()=>{for(const queued of transitionCommands.splice(0))if(queued.monitor===monitor)void host.command(queued.message).catch(error=>host.notify(error.message,'error'));});}),isRouting:()=>!!projectRouter?.busy,onRoutingArmed:armed=>{if(!projectRouter?.busy)surface('ready',{awaitingNewInstruction:armed});}};
  let awaitingInstruction=unassigned;if(!unassigned)try{awaitingInstruction=JSON.parse(fs.readFileSync(options.surfaceState,'utf8')).awaitingNewInstruction===true;}catch{}
  host=await hostFactory({monitor,runtimeDir,...routingOptions,validateResume:resumeCheck(monitor),awaitingInstruction,freshSession:awaitingInstruction});
  const facade=createPiRuntimeSwitch(host.runtime),terminal=new AdePiTerminal({projectName:monitor.project.name});
  projectRouter=createProjectRouter({getCurrent:()=>({host,monitor}),setCurrent:next=>{host=next.host;monitor=next.monitor;assigned=true;debugContext.projectId=monitor.project.id;},facade,request,routeInstruction:routePiInstruction,claimInstruction:claimPiInstruction,intakePrompt,saveDraft:draft=>saveIntakeDraft(runtimeDir,draft),terminal,attemptStore:createPendingRouteStore(runtimeDir,options.surfaceId),
   surface:(status,changes)=>surface(status,{...changes,...(changes.projectId?{monitorUrl:options.surfaceId?piMonitorUrl(options.server,changes.projectId,{surfaceId:options.surfaceId}):options.server.replace(/\/$/,'')+'/monitor.html?follow=pi&project='+encodeURIComponent(changes.projectId)}:{})}),
   connect,
   createHost:args=>hostFactory({...args,runtimeDir,...routingOptions,validateResume:resumeCheck(args.monitor)})});
  surface('ready',{provider:monitor.worker.provider,model:host.runtime.session.model?.id,thinkingLevel:host.runtime.session.thinkingLevel,projectId:monitor.project.id,monitorUrl:piMonitorUrl(options.server,monitor.project.id,{surfaceId:options.surfaceId,follow:unassigned}),workerId:monitor.workerId,awaitingNewInstruction:awaitingInstruction});for(const queued of transitionCommands.splice(0))if(queued.monitor===monitor)void host.command(queued.message).catch(error=>host.notify(error.message,'error'));await host.run({runtime:facade,terminal,getCloseReason,onMode:value=>{mode=value;}});
 }catch(error){debug.write('launch.error',{error},{level:'error'});surface('error',{error:error.message});throw error;}finally{stopWatching();await host?.close();await monitor?.close?.();debug.write('launch.closed');process.removeListener('uncaughtExceptionMonitor',fatal);await debug.close();}
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){loadEnvFile();let options;try{options=parsePiArgs(process.argv.slice(2));}catch(error){console.error(error.message);process.exitCode=1;}if(options)launchPi(options).catch(error=>{console.error(error.message);process.exitCode=1;});}

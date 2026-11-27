import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {workerSelection} from './model-runtime.mjs';

export function createPendingRouteStore(runtimeDir,surfaceId){
 if(surfaceId!==undefined&&(typeof surfaceId!=='string'||!/^[a-zA-Z0-9_-]{1,64}$/.test(surfaceId)))throw Error('Invalid surface id');
 if(surfaceId)runtimeDir=path.join(runtimeDir,'pi-surfaces',surfaceId);
 const file=path.join(runtimeDir,'pending-project-routes.json');
 const read=()=>{try{return JSON.parse(fs.readFileSync(file,'utf8'));}catch(error){if(error.code==='ENOENT')return {};throw error;}};
 const write=value=>{fs.mkdirSync(runtimeDir,{recursive:true});const temp=file+'.'+crypto.randomUUID()+'.tmp';fs.writeFileSync(temp,JSON.stringify(value));fs.renameSync(temp,file);};
 return {get:key=>read()[key],set(key,value){const rows=read();rows[key]=value;write(rows);},delete(key){const rows=read();delete rows[key];write(rows);}};
}

// Prepare the destination before replacing the live UI. Intake claim ownership
// is durable; an unknown/previous claim is never automatically dispatched again.
export function createProjectRouter({getCurrent,setCurrent,facade,connect,createHost,request,routeInstruction,claimInstruction,intakePrompt,saveDraft,surface,terminal,attemptStore=new Map()}){
 let busy=false;
 const route=async({text,images,ctx})=>{
  if(busy)throw Error('프로젝트 전환이 이미 진행 중입니다.');
  const previous=getCurrent();let nextMonitor,nextHost,installed=false,rebound=false,claimed=false,record,targetResume;
  const {provider,model}=ctx.model?workerSelection(ctx.model,previous.monitor.worker.provider):previous.monitor.worker;
  const selection={surfaceId:previous.monitor.surfaceId,provider,model,thinkingLevel:previous.host.runtime.session.thinkingLevel};
  const key=crypto.createHash('sha256').update(JSON.stringify({text,images,surfaceId:selection.surfaceId,projectId:previous.monitor.project.id})).digest('hex');
  const attempt=attemptStore.get(key)||{id:crypto.randomUUID()};attemptStore.set(key,attempt);busy=true;
  const id=attempt.id;let draftFile;
  const save=draft=>{draftFile=saveDraft({...draft,images,sourceSessionFile:previous.host.runtime.session.sessionFile,sourceProjectId:previous.monitor.project.id,...selection});};
  const selectedRequest=(path,body)=>request(path,body===undefined?undefined:{...body,...(path==='/api/intake'?selection:{})});
  try{
   save({id,instruction:text,status:'routing'});surface('routing',{surfaceId:selection.surfaceId,intakeId:id,awaitingNewInstruction:true});
   record=await routeInstruction({id,surfaceId:selection.surfaceId,request:selectedRequest,instruction:text,ask:async prompt=>{const answer=await ctx.ui.input(prompt);if(answer===undefined)throw Error('프로젝트 선택을 취소했습니다. 지시 원문은 초안에 보존됩니다.');return answer;},write:message=>ctx.ui.notify(message,'info'),onDraft:save,onStatus:status=>surface(status,{surfaceId:selection.surfaceId,intakeId:id,awaitingNewInstruction:true})});
   const same=record.project.id===previous.monitor.project.id;
   nextMonitor=same?previous.monitor:await connect({...selection,projectId:record.project.id});
   targetResume=nextMonitor.sessionFile;
   const message=intakePrompt(record);
   nextHost=await createHost({monitor:nextMonitor,freshSession:true,deferReady:true,initialMessage:message,intakeId:id,onInitialAccepted:async receipt=>{
    await selectedRequest('/api/intake/'+encodeURIComponent(id)+'/delivered',{workerId:nextMonitor.workerId,connectionId:nextMonitor.connectionId,surfaceId:nextMonitor.surfaceId,...receipt});
    save({...record,status:'delivered',...receipt});
   },selection});
   const ownership=await claimInstruction({record,monitor:nextMonitor,request:selectedRequest});
   if(!ownership.dispatch)throw Error('이미 전달을 시작한 지시입니다. 자동 재전송하지 않았습니다. 접수 ID: '+id);
   claimed=true;save({...record,status:'claimed',workerId:nextMonitor.workerId,connectionId:nextMonitor.connectionId});
   await previous.monitor.flush();
   await facade.replace(nextHost.runtime);
   rebound=true;
   await nextHost.activate?.();
   installed=true;setCurrent({host:nextHost,monitor:nextMonitor});
   const cleanupErrors=[];
   try{terminal.projectName=record.project.name.replace(/[\x00-\x1f\x7f]/g,'');terminal.setTitle(record.project.name);}catch(error){cleanupErrors.push(error.message);}
   try{surface('ready',{...selection,projectId:record.project.id,workerId:nextMonitor.workerId,intakeId:id,awaitingNewInstruction:false});}catch(error){cleanupErrors.push(error.message);}
   // Closing first makes the old runtime's quit hook inert, and preserves a
   // shared same-project monitor connection used by the replacement host.
   try{await previous.host.close({disconnect:!same});}catch(error){cleanupErrors.push(error.message);}
   if(!same)try{await previous.monitor.close();}catch(error){cleanupErrors.push(error.message);}
   try{await previous.host.runtime.dispose();}catch(error){cleanupErrors.push(error.message);}
   busy=false;attemptStore.delete(key);
   try{nextHost.notify('작업 프로젝트: '+record.project.name);if(cleanupErrors.length)nextHost.notify('전환 후 정리 확인: '+cleanupErrors.join(' · '),'warning');}catch{}
   await nextHost.runtime.session.prompt(message,{images});
  }catch(error){
   if(installed){nextHost.notify('전환 후 작업 오류: '+error.message+' · 자동 재전송하지 않았습니다.','error');return;}
   if(rebound)try{await facade.replace(previous.host.runtime);}catch(rollbackError){error.message+=' · 화면 복원 오류: '+rollbackError.message;}
   if(rebound&&targetResume)try{await nextMonitor.event({type:'session_ready',sessionFile:targetResume});nextMonitor.sessionFile=targetResume;}catch{}
   if(nextHost){await nextHost.close({disconnect:nextMonitor!==previous.monitor}).catch(()=>{});await nextHost.runtime.dispose().catch(()=>{});}
   else if(nextMonitor&&nextMonitor!==previous.monitor)await nextMonitor.close().catch(()=>{});
   if(claimed){save({...record,status:'definitely_not_dispatched',error:error.message});attemptStore.delete(key);}
   surface('ready',{surfaceId:selection.surfaceId,projectId:previous.monitor.project.id,workerId:previous.monitor.workerId,awaitingNewInstruction:true,routingError:error.message});
   throw Error(error.message+(claimed?' · 작업 미전송 확인. 같은 지시를 다시 입력할 수 있습니다.':'')+(draftFile?' · 지시 보관: '+draftFile:''));
  }finally{busy=false;}
 };
 return {route,get busy(){return busy;}};
}

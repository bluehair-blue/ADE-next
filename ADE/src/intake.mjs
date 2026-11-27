import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {resolveProjectIntent} from './project-router.mjs';
import {requireSelection} from './connections.mjs';

const problem=(message,status=409)=>Object.assign(Error(message),{status});
const validId=id=>typeof id==='string'&&/^[a-zA-Z0-9_-]{1,100}$/.test(id);
const terminal=new Set(['routed','claimed','delivered']);
export class Intake {
 constructor({runtime,library,store,externalBridge,resolve=resolveProjectIntent}){Object.assign(this,{library,store,externalBridge,resolve});this.directory=path.join(runtime,'intakes');fs.mkdirSync(this.directory,{recursive:true});this.active=new Map();this.controllers=new Map();this.closed=false;}
 // 연결을 고르지 않은 첫 지시의 연결: 설정의 defaults.main, 없으면 첫 번째 켜진 연결.
 defaultMain(){return requireSelection('main',this.externalBridge?.workers?.providers);}
 defaultProvider(){return this.defaultMain().connection;}
 file(id){if(!validId(id))throw problem('Invalid intake id',400);return path.join(this.directory,id+'.json');}
 read(id){const file=this.file(id);if(!fs.existsSync(file))throw problem('지시 기록을 찾을 수 없습니다.',404);return JSON.parse(fs.readFileSync(file,'utf8'));}
 get(id){const record=this.read(id);if(record.status==='routing'&&!this.active.has(id))return {...record,status:'interrupted',error:'프로젝트 분류가 중단되었습니다. 원문은 보존되어 있습니다.'};return record;}
 save(record){record.updatedAt=new Date().toISOString();const file=this.file(record.id),temp=file+'.'+crypto.randomUUID()+'.tmp';fs.writeFileSync(temp,JSON.stringify(record,null,2));fs.renameSync(temp,file);return record;}
 emit(type,data){try{this.store.event(type,data);}catch(error){try{this.store.debug?.write('intake.notification_failed',{type,error},{level:'error',context:{intakeId:data.intakeId}});}catch{}}}
 fail(record,error){record.status=error.name==='AbortError'?'interrupted':'failed';record.error=error.message;if(record.decision){record.failedDecision=record.decision;delete record.decision;}this.save(record);this.emit('intake_failed',{intakeId:record.id,surfaceId:record.surfaceId,error:error.message});return record;}
 submit(input){
  if(this.closed)throw problem('ADE is closing');const {id,instruction,surfaceId,provider,model,thinkingLevel,answer,revision,retry}=input;const file=this.file(id);let record;
  if(surfaceId!==undefined&&(typeof surfaceId!=='string'||!/^[a-zA-Z0-9_-]{1,64}$/.test(surfaceId)))throw problem('Invalid surface id',400);
  if(thinkingLevel!==undefined&&!['off','minimal','low','medium','high','xhigh','max'].includes(thinkingLevel))throw problem('Invalid thinking level',400);
  if(fs.existsSync(file)){
   record=this.read(id);
   if(surfaceId!==record.surfaceId)throw problem('Cannot change intake surfaceId');
   if(instruction!==undefined&&instruction!==record.instruction||provider!==undefined&&(provider||this.defaultProvider())!==record.provider||model!==undefined&&(model||undefined)!==record.model||thinkingLevel!==undefined&&thinkingLevel!==(record.thinkingLevel??'medium'))throw problem('같은 지시 ID의 원문, 모델 또는 추론 수준을 변경할 수 없습니다.');
   if(answer!==undefined){
    if(typeof answer!=='string'||!answer.trim())throw problem('추가 설명을 입력하세요.',400);
    const prior=record.answers.find(a=>a.revision===revision);if(prior){if(prior.text!==answer)throw problem('이미 처리된 추가 설명을 변경할 수 없습니다.');return this.active.get(id)||Promise.resolve(this.get(id));}
    if(record.status!=='clarification'||revision!==record.revision)throw problem('추가 설명 상태가 바뀌었습니다. 최신 기록을 확인하세요.');
    record.answers.push({revision,text:answer,at:new Date().toISOString()});record.revision++;
   }else{
    if(this.active.has(id))return this.active.get(id);
    if(terminal.has(record.status)||record.status==='clarification')return Promise.resolve(record);
    // A persisted decision can be materialized without a new model request.
    if(record.decision){try{return Promise.resolve(this.materialize(record));}catch(error){return Promise.resolve(this.fail(record,error));}}
    if(!retry)return Promise.resolve(this.get(id));
   }
  }else{
   if(typeof instruction!=='string'||!instruction.trim())throw problem('작업 지시를 입력하세요.',400);
   if(answer!==undefined)throw problem('처음에는 작업 지시를 입력하세요.',400);
   const spec=provider?null:this.defaultMain(),chosenModel=model||spec?.model;record={id,instruction,surfaceId,provider:provider||spec.connection,...(chosenModel?{model:chosenModel}:{}),thinkingLevel:thinkingLevel??spec?.thinkingLevel??'medium',status:'received',revision:0,answers:[],createdAt:new Date().toISOString()};
  }
  record.status='routing';delete record.error;this.save(record);this.emit('intake_received',{intakeId:id,surfaceId:record.surfaceId,status:'routing'});
  const controller=new AbortController();this.controllers.set(id,controller);
  const operation=Promise.resolve().then(async()=>{
   const clarification=record.answers.map(a=>a.text).join('\n\n');
   const decision=await this.resolve({library:this.library,instruction:record.instruction+(clarification?'\n\n사용자 추가 설명:\n'+clarification:''),provider:record.provider,model:record.model,thinkingLevel:record.thinkingLevel??'medium',signal:controller.signal,onEvent:event=>this.store.debug?.write('intake.routing',event,{context:{intakeId:id}})});
   if(controller.signal.aborted)throw Object.assign(Error('분류가 중단되었습니다.'),{name:'AbortError'});
   record.decision=decision;this.save(record);return this.materialize(record);
  }).catch(error=>this.fail(record,error)).finally(()=>{this.active.delete(id);this.controllers.delete(id);});
  this.active.set(id,operation);return operation;
 }
 materialize(record){
  const decision=record.decision;
  if(decision?.type==='clarify'){if(typeof decision.question!=='string'||!decision.question.trim())throw problem('분류 결과에 질문이 없습니다.',400);record.status='clarification';record.question=decision.question;record.reason=decision.reason;delete record.decision;this.save(record);this.emit('intake_clarification',{intakeId:record.id,surfaceId:record.surfaceId,question:record.question});return record;}
  let project;
  if(decision?.type==='existing')project=this.library.get(decision.projectId);
  else if(decision?.type==='new'){
   const name=decision.newProject?.name,slug=decision.newProject?.slug;
   if(typeof name!=='string'||!name.trim()||typeof slug!=='string'||!/^[a-z0-9][a-z0-9-]{0,79}$/.test(slug)||/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(slug))throw problem('새 프로젝트 이름 또는 폴더 이름이 올바르지 않습니다.',400);
   if(!record.plannedProject){let relative;try{relative=this.library.plannedPath(slug,record.id.slice(0,12));}catch(error){throw problem(error.message,400);}record.plannedProject={name:name.trim(),relative};this.save(record);}
   project=this.library.add(record.plannedProject);
  }else throw problem('프로젝트 분류 결과가 올바르지 않습니다.',400);
  record.project={id:project.id,name:project.name,path:project.path};record.status='routed';record.reason=decision.reason||'';delete record.question;delete record.error;this.save(record);
  this.emit('intake_routed',{intakeId:record.id,surfaceId:record.surfaceId,projectId:project.id,project:record.project,reason:record.reason});return record;
 }
 connection(record,{workerId,connectionId,surfaceId}){const connection=this.externalBridge.get(connectionId);if(connection.worker.id!==workerId||connection.project.id!==record.project?.id||connection.surfaceId!==record.surfaceId||surfaceId!==undefined&&surfaceId!==record.surfaceId)throw problem('지시와 Pi 프로젝트 연결이 일치하지 않습니다.');return connection;}
 claim(id,args){if(this.closed)throw problem('ADE is closing');const record=this.read(id);if(!['routed','claimed','delivered'].includes(record.status))throw problem('먼저 프로젝트 분류를 마쳐야 합니다.');this.connection(record,args);if(['claimed','delivered'].includes(record.status))return {...record,dispatch:false};if(record.status!=='routed')throw problem('먼저 프로젝트 분류를 마쳐야 합니다.');record.status='claimed';record.claim={workerId:args.workerId,connectionId:args.connectionId,at:new Date().toISOString()};this.save(record);this.emit('intake_claimed',{intakeId:id,surfaceId:record.surfaceId,projectId:record.project.id,workerId:args.workerId});return {...record,dispatch:true};}
 delivered(id,args){if(this.closed)throw problem('ADE is closing');const record=this.read(id);this.connection(record,args);if(!['claimed','delivered'].includes(record.status)||record.claim.workerId!==args.workerId||record.claim.connectionId!==args.connectionId)throw problem('처음 지시의 전달 권한이 일치하지 않습니다.');if(record.status==='delivered')return record;record.status='delivered';record.delivery={sessionFile:args.sessionFile,sessionId:args.sessionId,at:new Date().toISOString()};this.save(record);this.emit('intake_delivered',{intakeId:id,surfaceId:record.surfaceId,projectId:record.project.id,workerId:args.workerId});return record;}
 get busy(){return this.active.size>0;}
 async close(){this.closed=true;for(const c of this.controllers.values())c.abort();await Promise.allSettled(this.active.values());}
}

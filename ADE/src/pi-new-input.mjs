// Intercept before Pi persists input or starts a provider request. Never let a
// routing error fall through: Pi treats a thrown input handler as 'continue'.
// setStatus: 프로젝트를 정하는 중이라는 문구를 상태줄에 쓰는 함수.
export function installNewSessionRouting(pi,{onInstruction,isRouting=()=>false,onArmed=()=>{},initiallyArmed=false,setStatus=()=>{}}={}){
 if(!onInstruction)return {armed:false,pending:undefined};
 let armed=initiallyArmed,pending;
 pi.on('session_before_switch',(_e,ctx)=>{if(pending||isRouting()){try{ctx.ui.notify('프로젝트 전환 중입니다. 현재 지시는 보존되어 있습니다.','warning');}catch{}return {cancel:true};}});
 pi.on('session_start',async(e,ctx)=>{
  if(e.reason==='new')armed=true;
  else if(e.reason==='resume')armed=false;
  await onArmed(armed);
  setStatus(armed?'새 작업 · 첫 지시로 프로젝트 자동 선택':undefined);
 });
 pi.on('input',(e,ctx)=>{
  if(!onInstruction)return {action:'continue'};
  if(pending||isRouting()){try{ctx.ui.notify('프로젝트 전환 중입니다. 추가 입력은 전송하지 않았습니다.','warning');ctx.ui.setEditorText(e.text);}catch{}return {action:'handled'};}
  if(!armed)return {action:'continue'};
  pending=new Promise(resolve=>setImmediate(resolve)).then(()=>{setStatus('프로젝트 판단 및 연결 중 · 지시 원문 보존');return onInstruction({...e,ctx});}).then(()=>{armed=false;}).catch(error=>{
   try{ctx.ui.notify('프로젝트 전환 실패: '+error.message,'error');setStatus('프로젝트 전환 실패 · 기존 프로젝트에서 실행하지 않음');if(!ctx.ui.getEditorText?.())ctx.ui.setEditorText(e.text);}catch{}
  }).finally(()=>{pending=undefined;});
  return {action:'handled'};
 });
 return {get armed(){return armed;},get pending(){return pending;}};
}

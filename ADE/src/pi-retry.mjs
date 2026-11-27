export const RETRY_HINT='요청 실패 · /retry 로 현재 대화에서 이어서 재시도';
export const RETRY_UNCERTAIN_HINT='재시도 전달 결과 확인 필요 · 현재 대화와 실행 기록을 확인하세요';
export const RETRY_INSTRUCTION='직전 오류로 중단된 작업을 현재 대화에서 이어서 진행하세요. 완료된 도구 작업은 반복하지 말고, 실행 결과가 불명확한 작업은 상태를 먼저 확인하세요.';

// SDK 1.4 has no public session continuation method. A visible custom message is
// necessary to trigger the full session lifecycle without resending the user task.
// setStatus: 재시도 안내 문구를 상태줄에 쓰는 함수.
export function installRetryCommand(pi,{getSession,setStatus=()=>{}}){
 let running=false;const attempted=new WeakSet();
 const failed=session=>{const last=session?.messages?.at(-1);return last?.role==='assistant'&&last.stopReason==='error'?last:undefined;};
 const hint=session=>{const last=failed(session);return last?(attempted.has(last)?RETRY_UNCERTAIN_HINT:RETRY_HINT):undefined;};
 pi.registerCommand('retry',{
  description:'실패한 요청을 현재 대화에서 재시도',
  handler:async(args,ctx)=>{
   const notify=text=>ctx?.ui?.notify?.(text,'warning');
   if(args?.trim()){notify('/retry 는 인수 없이 사용하세요.');return;}
   const session=getSession();
   if(running||!session||!session.isIdle){notify('현재 작업이 끝난 뒤 /retry 를 사용하세요.');return;}
   const last=failed(session);
   if(!last){notify('재시도할 실패한 요청이 없습니다.');return;}
   if(attempted.has(last)){notify('이 실패에 대한 재시도는 이미 접수되었습니다.');return;}
   running=true;attempted.add(last);setStatus(undefined);
   try{
    await session.sendCustomMessage({customType:'ade_retry',content:RETRY_INSTRUCTION,display:true,details:{manual:true}},{triggerTurn:true});
   }catch(error){
    // An exception may occur after dispatch: never silently send a second request.
    notify(`재시도 처리 실패: ${error.message}. 현재 대화와 실행 상태를 확인하세요.`);
   }finally{running=false;setStatus(hint(session));}
  },
 });
 pi.on('agent_start',()=>setStatus(undefined));
 pi.on('agent_settled',()=>setStatus(hint(getSession())));
 pi.on('session_start',()=>setStatus(hint(getSession())));
}

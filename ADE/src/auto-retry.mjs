import {isGeminiProvider,providerOf} from './connections.mjs';
// Pi owns continuation, backoff, cancellation, and durable recovery history.
// Keep provider retries disabled so one visible attempt is one provider request.
export const AUTO_RETRY_SETTINGS = Object.freeze({
  enabled:true, maxRetries:3, baseDelayMs:2000, maxAgentDelayMs:8000,
  provider:Object.freeze({maxRetries:0}),
});

// Allow a longer recovery window for transient Vertex failures without delaying
// successful work. Randomized bases separate retries from independent workers.
export function retrySettingsFor(provider,{random=Math.random}={}) {
  if(!isGeminiProvider(providerOf(provider)))return AUTO_RETRY_SETTINGS;
  const baseDelayMs=30000+Math.floor(Math.max(0,Math.min(1,random()))*5000);
  return {...AUTO_RETRY_SETTINGS,baseDelayMs,maxAgentDelayMs:baseDelayMs*4};
}

export function createRetryReporter({emit,now=Date.now}) {
  let current;
  const publish=patch=>{
    if(!current)return;
    current={...current,...patch};
    emit({phase:'retry',retry:{...current}});
  };
  const finish=({status,errorMessage}={})=>{
    if(!current||!['waiting','requesting'].includes(current.status))return;
    if(!['succeeded','exhausted','cancelled'].includes(status))return;
    publish({status,nextAttemptAt:null,...(errorMessage!==undefined?{errorMessage}:{})});
  };
  const requestStarted=()=>{
    if(current?.status==='waiting')publish({status:'requesting',nextAttemptAt:null});
  };
  const handle=event=>{
    if(event.type==='auto_retry_start'||event.type==='summarization_retry_scheduled'){
      current={status:'waiting',attempt:event.attempt,maxAttempts:event.maxAttempts,
        delayMs:event.delayMs,nextAttemptAt:new Date(Number(now())+event.delayMs).toISOString(),
        errorMessage:event.errorMessage,source:event.type==='auto_retry_start'?'agent':'summarization'};
      publish({});
    }else if(event.type==='auto_retry_end'){
      finish({status:event.success?'succeeded':/cancelled|aborted/i.test(event.finalError??'')?'cancelled':'exhausted',errorMessage:event.finalError});
    }else if(event.type==='summarization_retry_attempt_start'){
      if(current)current.source=event.source??'summarization';
      requestStarted();
    }else if(event.type==='summarization_retry_finished'){
      // The SDK event carries no outcome; compaction_end or the caller's finish
      // supplies it. Do not falsely announce success after a failed summary.
    }else if(event.type==='compaction_end'&&current&&current.source!=='agent'){
      finish({status:event.aborted?'cancelled':event.errorMessage?'exhausted':'succeeded',errorMessage:event.errorMessage});
    }else if(event.type==='agent_settled'&&event.aborted){
      finish({status:'cancelled'});
    }
  };
  return {handle,requestStarted,finish,reset(){current=undefined;}};
}

import {AsyncLocalStorage} from 'node:async_hooks';
import {randomUUID} from 'node:crypto';
import {longOperationFetch} from './long-operation-http.mjs';
import {hubRequest} from './egress-hub.mjs';
import {candidateRoutes,routeTarget,routeFailure,regionalRefusal,troubleScope,brokenStream,createRouteBook,MAX_ATTEMPTS,MAX_SKIPS} from './vertex-routes.mjs';

const scope=new AsyncLocalStorage();let users=0,previousFetch,router;
export function settledProviderRun(last,data={}){
 if(last?.stopReason==='aborted')return {type:'cancelled',data};
 if(last?.stopReason==='error'||last?.stopReason==='length')return {type:'run_failed',data:{...data,error:last.stopReason==='length'?'Provider output limit reached; partial output and original session are preserved.':last.errorMessage||'Provider returned an error'}};
 return {type:'run_finished',data};
}
function vertexGeneration(input){try{const url=new URL(typeof input==='string'||input instanceof URL?input:input.url);return (url.hostname==='aiplatform.googleapis.com'||/^aiplatform\.(us|eu)\.rep\.googleapis\.com$/.test(url.hostname)||url.hostname.endsWith('.aiplatform.googleapis.com')||url.hostname.endsWith('-aiplatform.googleapis.com'))&&url.pathname.endsWith(':streamGenerateContent');}catch{return false;}}
// Vertex rejects custom-fetch options. Route only its scoped generation calls;
// auth, discovery, other processes and global dispatcher settings remain unchanged.
export function retryAfterDeadline(value,now=Date.now()){
 if(!value)return 0;
 const seconds=Number(value);
 if(Number.isFinite(seconds)&&seconds<0)return 0;
 const deadline=Number.isFinite(seconds)?now+seconds*1000:Date.parse(value);
 return Number.isFinite(deadline)&&deadline>now?deadline:0;
}
// 조직 범위 Anthropic API 키는 요청마다 쓸 워크스페이스를 헤더로 알려야 한다. Pi는 API 키 요청에 이 헤더를 붙이지 않으므로
// 키와 ANTHROPIC_WORKSPACE_ID가 둘 다 있을 때만 더한다. 워크스페이스에 묶인 키는 ID 없이 그대로 쓴다.
export function anthropicWorkspaceHeaders(env=process.env){
 const id=env.ANTHROPIC_API_KEY?String(env.ANTHROPIC_WORKSPACE_ID??'').trim():'';
 return id?{'anthropic-workspace-id':id}:undefined;
}
// 오류로 끝난 응답은 공급자가 마지막에 보낸 스트림 이벤트를 남겨야 원인이 보인다(종료 사유 없이 끝난 Copilot의 Gemini 응답). 모델 출력 조각이 들어 있어 긴 문자열은 자른다.
const TAIL_EVENTS=5,TAIL_TEXT=400;
const clipped=events=>JSON.parse(JSON.stringify(events,(_key,value)=>typeof value==='string'&&value.length>TAIL_TEXT?`${value.slice(0,TAIL_TEXT)}…(+${value.length-TAIL_TEXT}자)`:value));
const discard=response=>{try{response?.body?.cancel?.()?.catch?.(()=>{});}catch{}};
// 실패한 응답의 본문을 읽어 두고 연결을 놓는다. 다른 경로의 응답을 몇 분 기다리는 동안 소켓을 붙들지 않기 위해서다. 오류 본문은 작고 곧바로 온다.
// 읽기가 늦거나 호출이 취소되면 그때까지 읽은 만큼만 두고 닫는다. 읽는 중인 스트림은 reader로만 닫을 수 있다.
const DETACH_MS=5000,DETACH_BYTES=262_144;
async function detached(response,signal){
 const reader=response?.body?.getReader?.();
 if(!reader)return response;
 const chunks=[],close=()=>{reader.cancel().catch(()=>{});},timer=setTimeout(close,DETACH_MS);let size=0;
 signal?.addEventListener?.('abort',close,{once:true});
 try{for(;;){const {done,value}=await reader.read();if(done)break;chunks.push(value);size+=value.byteLength;if(size>DETACH_BYTES){close();break;}}}
 catch{}
 finally{clearTimeout(timer);signal?.removeEventListener?.('abort',close);}
 const headers=new Headers(response.headers);headers.delete('content-encoding');headers.delete('content-length');
 return new Response(Buffer.concat(chunks),{status:response.status,statusText:response.statusText,headers});
}
// hub(): 경유 설정을 돌려주는 함수(없으면 null). routes(): Vertex 경로 전환 설정(없으면 null). 요청마다 불러서, 설정 파일을 바꾸면 다음 요청부터 따른다.
// routeBook: 경로별 시간대 기록부. 넘기지 않으면 이 정책이 살아 있는 동안만 메모리에 둔다.
export function applyProviderOperationPolicy(runtime,{fetchImpl=longOperationFetch,onTransport=()=>{},pacer,env=process.env,hub=()=>null,routes=()=>null,routeBook=createRouteBook()}={}){
 if(users++===0){previousFetch=globalThis.fetch;router=function(input,options){const selected=scope.getStore();return selected&&vertexGeneration(input)?selected(input,options):previousFetch(input,options);};globalThis.fetch=router;}
 const original=runtime.streamSimple,cooldowns=new Map();let closed=false;
 const hubFor=provider=>{const value=hub();return value?.providers.includes(provider)?value:null;};
 // call: 이 호출에 응답한 경로를 스트림이 끝날 때까지 기억하는 자리.
 const send=function(model,context,options,call){
  if(model.provider==='google-vertex')return scope.run(async(input,init)=>{
   const url=new URL(typeof input==='string'||input instanceof URL?input:input.url);
   const key=model.provider+'/'+model.id;
   const signal=options.signal??init?.signal??input?.signal;
   const relay=hubFor(model.provider),config=routes();
   // Request 객체로 온 요청은 본문을 한 번만 읽을 수 있어 기본 경로 하나로만 보낸다. Vertex SDK는 주소 문자열과 JSON 문자열 본문으로 부른다.
   const all=input instanceof Request?candidateRoutes(url,{hub:relay}).slice(0,1):candidateRoutes(url,{hub:relay,config});
   // choosing: 고를 경로가 둘 이상일 때만 기록부를 읽고 쓴다. 경로가 하나면 경로 전환이 없던 때와 똑같이 한 번 보내고 끝난다.
   const primary=all[0],base=primary.location,choosing=all.length>1,limit=config?.maxAttempts??MAX_ATTEMPTS;
   const aborted=()=>!!signal?.aborted||!!init?.signal?.aborted;
   const argsFor=route=>{
    const target=route.location===base?input:routeTarget(url,route.location);
    const through=route.via==='direct'?null:route.via==='hub'?relay:{...relay,origin:relay.alternates.find(alternate=>'hub:'+alternate.name===route.via).origin};
    return {host:new URL(route.location===base?url:target).hostname,args:through?hubRequest(target,init,through):[target,init]};
   };
   // 모델 단위 대기(Retry-After)는 호출자에게 돌려주는 응답에만 건다. 다른 경로가 받아 준 요청은 기다릴 까닭이 없다.
   const settle=(response,retryAfter)=>{
    if(response?.status===429||response?.status===503){const until=retryAfterDeadline(retryAfter);if(until)cooldowns.set(key,Math.max(cooldowns.get(key)||0,until));}
    if((cooldowns.get(key)||0)<=Date.now())cooldowns.delete(key);
    return response;
   };
   const tried=new Set(),troubled=new Map();
   // last: 가장 최근의 혼잡 실패. 모든 경로가 실패하면 이것을 돌려줘 Pi가 지금처럼 재시도한다.
   let last=null,previous=null,attempts=0,skips=0;
   for(;;){
    // 없는 리전을 한도만큼 건너뛴 뒤에는 기본 리전의 경로만 남긴다. 기본 리전은 모델이 없다는 판정을 받지 않으므로 반드시 응답이나 혼잡 실패로 끝난다.
    const open=all.filter(candidate=>!tried.has(candidate.id)&&(skips<MAX_SKIPS||candidate.location===base));
    const route=!choosing?(tried.size?undefined:primary):attempts>=limit?undefined:routeBook.rank(model.id,open,{primary:tried.size?undefined:primary.id,base,troubled})[0];
    if(!route)break;
    if(last?.live){if(aborted())discard(last.response);else last.response=await detached(last.response,signal);last.live=false;}
    // 사용자가 정한 호출 간격은 바꿔 보내는 시도에도 지킨다.
    await pacer?.beforeRequest({provider:model.provider,model:model.id,signal,notBefore:()=>cooldowns.get(key)||0});
    signal?.throwIfAborted();init?.signal?.throwIfAborted?.();
    tried.add(route.id);
    const {host,args}=argsFor(route),started=Date.now(),atBase=route.location===base;
    // Never record headers, query strings, credentials, project IDs or request bodies.
    const endpoint={requestId:randomUUID(),provider:model.provider,model:model.id,host,location:route.location,global:route.location==='global'||(!route.location&&host==='aiplatform.googleapis.com'),via:route.via,...(choosing?{route:route.id,attempt:tried.size,...(route.id===primary.id?{}:{switched:true})}:{})};
    const log=data=>{try{onTransport({...endpoint,...data});}catch{}};
    if(previous)log({phase:'route_switch',from:previous.route,reason:previous.kind,status:previous.status??null});
    log({phase:'request'});
    let response;
    try{response=await fetchImpl(...args);}
    catch(error){
     log({phase:'transport_error',errorType:error?.name??typeof error,elapsedMs:Date.now()-started});
     if(error?.name==='AbortError'||aborted())throw error;
     if(choosing)routeBook.record(model.id,route,{kind:'transport'});
     attempts++;troubled.set(route.location,troubled.get(route.location)==='all'?'all':troubleScope('transport',route.via));
     last={error};previous={route:route.id,kind:'transport'};
     continue;
    }
    const status=response?.status,retryAfter=response?.headers?.get?.('retry-after')||null,kind=typeof status==='number'?routeFailure(status,{atBase}):null;
    log({phase:'response',status,retryAfter,...(route.via==='direct'?{}:{placement:response?.headers?.get?.('cf-placement')||null}),elapsedMs:Date.now()-started});
    if(!kind){
     if(choosing&&response?.ok){
      // 스트림이 있는 호출은 끝까지 받은 뒤에 성공으로 센다(도중에 끊기면 실패다). 첫 응답 시간은 지금 잰 값을 쓴다.
      call.served={route,ms:Date.now()-started};
      if(!call.deferred)routeBook.record(model.id,route,{ok:true,ms:call.served.ms});
     }else if(choosing&&regionalRefusal(status,{atBase}))routeBook.record(model.id,route,{kind:'refused'});
     return settle(response,retryAfter);
    }
    if(choosing)routeBook.record(model.id,route,{kind,...(kind==='capacity'?{holdMs:Math.max(0,retryAfterDeadline(retryAfter)-Date.now())}:{})});
    previous={route:route.id,kind,status};
    if(kind==='missing'){skips++;discard(response);continue;}
    attempts++;troubled.set(route.location,troubled.get(route.location)==='all'?'all':troubleScope(kind,route.via));
    last={response,retryAfter,live:true};
   }
   if('error' in last)throw last.error;
   return settle(last.response,last.retryAfter);
  // Vertex SDK가 스스로 다시 보내지 않게 한다(재시도는 Pi가 눈에 보이게 한다). 고른 모델이 Gemini여도 요청은 Copilot으로 갈 수 있으므로, 실제로 Vertex로 가는 요청에만 여기서 붙인다.
  },()=>original.call(this,model,context,{...options,onPayload:async(payload,current)=>{const next=(await options.onPayload?.(payload,current))??payload;next.config={...next.config,httpOptions:{...next.config?.httpOptions,retryOptions:{attempts:1}}};return next;}}));
  if(model.provider==='openai-codex')return original.call(this,model,context,{...options,fetch:fetchImpl,timeoutMs:0});
  if(model.provider==='anthropic'){const workspace=anthropicWorkspaceHeaders(env);return original.call(this,model,context,{...options,...(workspace?{headers:{...workspace,...options.headers}}:{}),fetch:fetchImpl,timeoutMs:2147483647});}
  const via=model.provider==='github-copilot'?hubFor(model.provider):null;
  if(via){
   const send=options.fetch??globalThis.fetch;
   return original.call(this,model,context,{...options,fetch:async(input,init)=>{
    const url=new URL(typeof input==='string'||input instanceof URL?input:input.url),started=Date.now(),endpoint={requestId:randomUUID(),provider:model.provider,model:model.id,host:url.hostname,via:'hub'};
    const log=data=>{try{onTransport({...endpoint,...data});}catch{}};
    log({phase:'request'});
    try{const response=await send(...hubRequest(input,init,via));log({phase:'response',status:response.status,placement:response.headers?.get?.('cf-placement')||null,elapsedMs:Date.now()-started});return response;}
    catch(error){log({phase:'transport_error',errorType:error.name,elapsedMs:Date.now()-started});throw error;}
   }});
  }
  return original.call(this,model,context,options);
 };
 runtime.streamSimple=function(model,context,options={}){
  const tail=[],call={served:null,deferred:false};let events=0;
  const stream=send.call(this,model,context,{...options,onProviderStreamEvent:async(data,current)=>{events++;tail.push(data);if(tail.length>TAIL_EVENTS)tail.shift();await options.onProviderStreamEvent?.(data,current);}},call);
  // 검사의 가짜 런타임은 스트림이 아닌 값을 돌려주기도 한다. 그때는 응답 머리가 온 시점에 바로 센다.
  call.deferred=typeof stream?.result==='function';
  stream?.result?.().then(last=>{
   // 취소된 호출은 경로가 좋았는지 나빴는지 말해 주지 않아 세지 않는다.
   if(call.served&&last?.stopReason!=='aborted'&&!options.signal?.aborted){
    // 응답하던 경로가 도중에 끊겼으면 그 경로를 미뤄, Pi의 재시도가 다른 경로로 나가게 한다. 모델이나 내용 때문에 끝난 오류는 경로 탓이 아니다.
    const broken=last?.stopReason==='error'&&brokenStream(last.errorMessage);
    routeBook.record(model.id,call.served.route,broken?{kind:'stream'}:{ok:true,ms:call.served.ms});
    if(broken)try{onTransport({provider:model.provider,model:model.id,phase:'route_held',route:call.served.route.id,reason:'stream'});}catch{}
   }
   // 응답이 오기 전에 난 오류(429 등)는 스트림이 없으니 남기지 않는다.
   if(last?.stopReason!=='error'||!events)return;
   try{onTransport({provider:model.provider,model:model.id,phase:'stream_tail',errorMessage:last.errorMessage,events,tail:clipped(tail)});}catch{}
  }).catch(()=>{});
  return stream;
 };
 return ()=>{if(closed)return;closed=true;cooldowns.clear();runtime.streamSimple=original;if(--users===0&&globalThis.fetch===router)globalThis.fetch=previousFetch;};
}

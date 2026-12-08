// AGY(Antigravity) CLI를 비대화 모드로 한 번 실행해 구독 로그인의 할당량으로 Gemini를 쓴다.
// 답을 받지 못하면 사유만 돌려준다. 다른 연결(Copilot, Vertex)로 넘기는 일은 부르는 쪽이 한다.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';

// AGY의 모델 이름은 '모델-추론수준'이고 수준은 이 넷이다(agy models, 1.5.20). 없는 조합은 AGY가 바로 거절한다.
const AGY_LEVELS=['low','medium','high','xhigh'];
export const agyModelId=(model,thinking)=>/^gemini-/.test(model??'')&&AGY_LEVELS.includes(thinking)?`${model}-${thinking}`:null;
const baseModel=id=>id.replace(/-(?:low|medium|high|xhigh)$/,'');
// AGY로 먼저 보내는 연결은 Google의 연결과 Copilot이다. 다른 게이트웨이로 고른 Gemini는 그 연결의 것으로 둔다.
const AGY_FIRST_PROVIDERS=['google-vertex','google','github-copilot'];

const isFile=file=>fs.statSync(file,{throwIfNoEntry:false})?.isFile()===true;
// AGY 실행 파일. 환경변수, 설정의 agyExe, 설치기가 두는 자리, PATH 순서로 찾는다.
// 직접 적은 경로가 없으면 PATH로 넘어가지 않고 없음으로 본다. 적은 것과 다른 프로그램이 조용히 실행되지 않게.
export function agyExecutable({env=process.env,configured}={}){
 const explicit=env.ADE_AGY_EXE||configured;
 if(explicit)return isFile(explicit)?explicit:null;
 const name=process.platform==='win32'?'agy.exe':'agy';
 const installed=env.LOCALAPPDATA&&path.join(env.LOCALAPPDATA,'agy','bin',name);
 if(installed&&isFile(installed))return installed;
 for(const dir of String(env.PATH??env.Path??'').split(path.delimiter).filter(Boolean)){const candidate=path.join(dir,name);if(isFile(candidate))return candidate;}
 return null;
}

// AGY는 구독 로그인이 없으면 Google 기본 자격(서비스 계정)으로 넘어가 Vertex 요금으로 돈다(2026-11-24·26 로그의 "authenticated via adc").
// ADE의 .env가 실은 그 자격과 다른 공급자의 키를 빼고 띄워, 로그인이 풀렸을 때는 실패해서 다음 연결로 넘어가게 한다.
// gcloud가 사용자 폴더에 둔 기본 자격 파일은 이것으로 막지 못한다(doctor가 알린다).
const WITHHELD=/^(?:GOOGLE_|GCLOUD_|CLOUDSDK_|GEMINI_API_KEY$|ANTHROPIC_|OPENAI_|ADE_MCP_TOOL_)/i;
export const agyEnvironment=(base=process.env)=>Object.fromEntries(Object.entries(base).filter(([name])=>!WITHHELD.test(name)));

// 한도 소진은 "transport error (ResourceExhausted, HTTP 429): Resource has been exhausted (e.g. check quota).: RESOURCE_EXHAUSTED (code 429)" 꼴이다(2026-11-26 구독 로그인 세션의 로그).
// 비대화 모드의 결과에 같은 글이 실리는지는 실제 소진으로 확인하지 못했다. 숫자 429나 quota 같은 낱말은 다른 오류에도 나와서 상태 이름만 본다.
const EXHAUSTED=/RESOURCE_EXHAUSTED|ResourceExhausted/;
const UNSUPPORTED=/invalid model selection/i;
const LOGGED_OUT=/not logged in/i;
const TIMED_OUT=/timed? ?out|deadline exceeded/i;

/** AGY의 stream-json 출력과 종료 코드를 읽는다. {status:'ok',text,usage,durationMs,conversationId} 또는 {status:사유,message}. */
export function readAgyResult(stdout,stderr='',code=0){
 let result;
 for(const line of stdout.split('\n')){if(!line.trim())continue;try{const event=JSON.parse(line);if(event.event==='result')result=event.result;}catch{}}
 const succeeded=result?.status==='SUCCESS',denied=(result?.denied_actions??[]).map(action=>action.display_name||action.action);
 if(succeeded&&result.response?.trim())return {status:'ok',text:result.response,usage:result.usage,durationMs:Math.round((result.duration_seconds??0)*1000),conversationId:result.conversation_id,...(denied.length?{deniedActions:denied}:{})};
 // 비대화 모드는 허가를 물을 수 없어 허가가 필요한 도구를 거절하고, 모델이 그 뒤에 답을 내지 않으면 SUCCESS에 빈 답으로 끝난다.
 if(succeeded&&denied.length)return {status:'denied',message:`허가가 필요한 도구(${denied.join(', ')})를 쓰려다 거절돼 답을 내지 못했습니다.`};
 if(succeeded)return {status:'empty',message:'빈 답을 냈습니다.'};
 const message=String(result?.error||stderr.trim()||`결과 없이 끝났습니다(종료 코드 ${code}).`).slice(0,2000);
 return {status:UNSUPPORTED.test(message)?'unsupported':LOGGED_OUT.test(message)?'logged_out':EXHAUSTED.test(message)?'exhausted':TIMED_OUT.test(message)?'timeout':'failed',message};
}

export const AGY_TIMEOUT_MS=480_000;
// AGY의 자체 시간 제한(--print-timeout)이 듣지 않을 때 바깥에서 끊기까지 더 기다리는 시간.
const KILL_GRACE_MS=15_000;
// 끊은 뒤 프로세스가 실제로 끝나기를 기다리는 시간. 부르는 쪽이 곧바로 같은 폴더에서 다음 일을 시작하기 때문이다.
const EXIT_WAIT_MS=5_000;

/**
 * AGY에 지시 하나를 보내고 답을 받는다. 지시는 명령줄 길이 제한이 없는 표준 입력(stream-json)으로 보낸다.
 * cwd를 주지 않으면 넘긴 글만 보고 답하는 호출로 보고, 빈 임시 폴더에서 폴더 밖 접근과 슬래시 명령 해석을 끄고 돌린다.
 * onStep은 진행 중에 나오는 단계(step_update)를 하나씩 받는다.
 * 실패도 값으로 돌려주며 거절(reject)하지 않는다.
 */
export function runAgyTurn({exe,model,prompt,cwd,onStep,timeoutMs=AGY_TIMEOUT_MS,graceMs=KILL_GRACE_MS,exitWaitMs=EXIT_WAIT_MS,env=process.env,signal,spawnImpl=spawn}){
 return new Promise(resolve=>{
  if(signal?.aborted)return resolve({status:'failed',message:'취소했습니다.'});
  let isolated,child,done=false,stopped,stdout='',stderr='',unread='',timer;
  const readSteps=chunk=>{
   const lines=(unread+chunk).split('\n');unread=lines.pop();
   for(const line of lines){if(!line.trim())continue;let event;try{event=JSON.parse(line);}catch{continue;}if(event.event==='step_update'&&event.step_update)try{onStep(event.step_update);}catch{}}
  };
  const finish=value=>{
   if(done)return;done=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);
   if(!isolated)return resolve(value);
   // 막 끝낸 프로세스가 폴더를 놓기 전에는 Windows가 삭제를 거절한다. 몇 번 다시 해 보고, 그래도 안 되면 임시 폴더에 남긴다.
   fs.rm(isolated,{recursive:true,force:true,maxRetries:5,retryDelay:200},()=>resolve(value));
  };
  // AGY는 언어 서버를 자식으로 띄우므로 Windows에서는 프로세스 트리째 끝낸다.
  const stop=()=>{
   if(process.platform!=='win32'||!child?.pid)return child?.kill();
   try{spawnImpl('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'}).on?.('error',()=>child.kill());}catch{child.kill();}
  };
  // 취소와 시간 제한: 프로세스 트리를 끊고, 끝난 것을 확인하거나 exitWaitMs가 지나면 정해 둔 값으로 끝낸다.
  const stopWith=value=>{if(done||stopped)return;stopped=value;clearTimeout(timer);stop();timer=setTimeout(()=>finish(value),exitWaitMs);};
  const abort=()=>stopWith({status:'failed',message:'취소했습니다.'});
  try{
   isolated=cwd?null:fs.mkdtempSync(path.join(os.tmpdir(),'ade-agy-'));
   const args=['--model',model,'--input-format','stream-json','--output-format','stream-json','--print-timeout',`${Math.ceil(timeoutMs/1000)}s`,
    ...(isolated?['--disable-slash-commands','--settings',JSON.stringify({allowNonWorkspaceAccess:false})]:[]),'--print',''];
   child=spawnImpl(exe,args,{cwd:cwd??isolated,env:agyEnvironment(env),windowsHide:true});
  }catch(error){return finish({status:'failed',message:error.message});}
  signal?.addEventListener('abort',abort,{once:true});
  timer=setTimeout(()=>stopWith({status:'timeout',message:`${Math.round(timeoutMs/1000)}초 안에 답하지 않았습니다.`}),timeoutMs+graceMs);
  child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');
  child.stdout.on('data',chunk=>{stdout+=chunk;if(onStep&&!done&&!stopped)readSteps(chunk);});child.stderr.on('data',chunk=>{stderr+=chunk;});
  child.on('error',error=>finish(stopped??{status:'failed',message:error.message}));
  child.on('close',code=>finish(stopped??readAgyResult(stdout,stderr,code)));
  child.stdin.on('error',()=>{});
  child.stdin.end(JSON.stringify({event:'user',message:{content:prompt}})+'\n');
 });
}

// RESOURCE_EXHAUSTED는 잠깐의 요청 제한과 구독 한도를 가리지 않는다. 처음에는 5분 뒤에 실제 요청 하나로 다시 확인하고,
// 그 확인도 막히면 구독 한도로 보고 한 시간씩 건너뛴다. 답을 받으면 기록을 지운다. AGY는 풀리는 시각을 알려 주지 않는다.
// 주간 잔여 한도(_weekly)는 `agy -p /usage --output-format json`으로 실측해 reserveRatio(기본 0.2) 미만이면 reset_time까지 인계한다.
export const AGY_RETRY_MS=300_000,AGY_RECHECK_MS=3_600_000,AGY_USAGE_TTL_MS=300_000,DEFAULT_RESERVE_RATIO=0.2;
const quotaFile=runtimeDir=>path.join(runtimeDir,'agy-quota.json');
function readQuota(runtimeDir){
 try{const value=JSON.parse(fs.readFileSync(quotaFile(runtimeDir),'utf8'));return value&&typeof value==='object'&&!Array.isArray(value)?value:{};}catch{return {};}
}
// 검토 비서와 워커가 함께 쓰는 파일이라, 읽는 쪽이 쓰다 만 내용을 보지 않도록 임시 파일에 쓰고 바꿔치기한다.
function writeQuota(runtimeDir,quota){
 fs.mkdirSync(runtimeDir,{recursive:true});
 const file=quotaFile(runtimeDir),draft=`${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
 fs.writeFileSync(draft,JSON.stringify(quota,null,1));
 try{fs.renameSync(draft,file);}catch(error){fs.rmSync(draft,{force:true});throw error;}
}
export function parseAgyUsage(stdout){
 let data;
 try{data=JSON.parse(String(stdout??''));}catch{return null;}
 const groups=data?.command?.data?.groups;
 if(!Array.isArray(groups))return null;
 const gemini=groups.find(group=>/gemini/i.test(group?.name??'')||group?.buckets?.some(bucket=>bucket?.id==='gemini-weekly'));
 const buckets=Array.isArray(gemini?.buckets)?gemini.buckets:[];
 const pick=matcher=>{
  const bucket=buckets.find(matcher);
  if(!bucket||typeof bucket.remaining_fraction!=='number'||!Number.isFinite(bucket.remaining_fraction))return null;
  const resetAt=bucket.reset_time?Date.parse(bucket.reset_time):NaN;
  return {remaining:Math.max(0,Math.min(1,bucket.remaining_fraction)),resetAt:Number.isFinite(resetAt)&&resetAt>0?resetAt:null,resetTime:bucket.reset_time||null};
 };
 const weekly=pick(bucket=>bucket?.window==='weekly'||bucket?.id==='gemini-weekly');
 const fiveHour=pick(bucket=>bucket?.window==='5h'||bucket?.id==='gemini-5h');
 if(!weekly&&!fiveHour)return null;
 return {weekly,fiveHour};
}
export function probeAgyUsage({exe,env=process.env,timeoutMs=60_000,spawnImpl=spawn}){
 return new Promise(resolve=>{
  if(!exe)return resolve({ok:false,reason:'missing',message:'AGY 실행 파일이 없습니다.'});
  let child,stdout='',stderr='',done=false,timer;
  const finish=value=>{if(done)return;done=true;clearTimeout(timer);resolve(value);};
  const stop=()=>{
   if(process.platform!=='win32'||!child?.pid)return child?.kill();
   try{spawnImpl('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'}).on?.('error',()=>child.kill());}catch{child.kill();}
  };
  try{child=spawnImpl(exe,['-p','/usage','--output-format','json'],{env:agyEnvironment(env),windowsHide:true});}
  catch(error){return finish({ok:false,reason:error?.code==='ENOENT'?'missing':'failed',message:error.message});}
  timer=setTimeout(()=>{stop();finish({ok:false,reason:'timeout',message:'AGY /usage 조회 시간 초과'});},timeoutMs);
  child.stdout?.setEncoding('utf8');child.stderr?.setEncoding('utf8');
  child.stdout?.on('data',chunk=>{stdout+=chunk;});child.stderr?.on('data',chunk=>{stderr+=chunk;});
  child.on('error',error=>finish({ok:false,reason:error?.code==='ENOENT'?'missing':'failed',message:error.message}));
  child.on('close',code=>{
   const usage=parseAgyUsage(stdout);
   if(usage)return finish({ok:true,usage});
   let jsonError='';
   try{const parsed=JSON.parse(String(stdout??''));const raw=parsed?.error||parsed?.result?.error;if(typeof raw==='string')jsonError=raw.trim();}catch{}
   const stderrText=stderr.trim();
   const rawMessage=String(jsonError||stderrText||`AGY /usage 파싱 실패(종료 코드 ${code})`);
   const reason=(LOGGED_OUT.test(jsonError)||LOGGED_OUT.test(stderrText))?'logged_out':'failed';
   finish({ok:false,reason,message:rawMessage.slice(0,500)});
  });
  child.stdin?.end?.();
 });
}
export function recordAgyUsage(runtimeDir,usage,{now=Date.now(),reserveRatio=DEFAULT_RESERVE_RATIO}={}){
 if(!usage?.weekly)return null;
 const quota=readQuota(runtimeDir);
 const belowReserve=reserveRatio>0&&usage.weekly.remaining<reserveRatio;
 const recheckAt=belowReserve?(usage.weekly.resetAt&&usage.weekly.resetAt>now?usage.weekly.resetAt:now+AGY_RECHECK_MS):null;
 const entry={
  remaining:usage.weekly.remaining,
  fiveHourRemaining:usage.fiveHour?.remaining??null,
  resetAt:usage.weekly.resetAt??null,
  checkedAt:now,
  reserveRatio,
  belowReserve,
  ...(recheckAt?{recheckAt}:{}),
 };
 quota._weekly=entry;
 writeQuota(runtimeDir,quota);
 return entry;
}
export function readAgyWeeklyQuota(runtimeDir,{now=Date.now(),reserveRatio=DEFAULT_RESERVE_RATIO}={}){
 const entry=readQuota(runtimeDir)._weekly;
 if(!entry||typeof entry!=='object'||typeof entry.remaining!=='number')return {known:false,blocked:false,stale:true};
 const below=reserveRatio>0&&entry.remaining<reserveRatio;
 const recheckAt=entry.recheckAt||(below?(entry.resetAt&&entry.resetAt>now?entry.resetAt:entry.checkedAt+AGY_RECHECK_MS):null);
 const blocked=below&&recheckAt>now;
 const expired=below&&recheckAt<=now;
 const stale=expired||!entry.checkedAt||(now-entry.checkedAt>=AGY_USAGE_TTL_MS);
 return {known:true,blocked,stale,remaining:entry.remaining,fiveHourRemaining:entry.fiveHourRemaining??null,resetAt:entry.resetAt??null,checkedAt:entry.checkedAt??0,recheckAt:blocked?recheckAt:null};
}
export function agyWeeklyReserveBlock(runtimeDir,{now=Date.now(),reserveRatio=DEFAULT_RESERVE_RATIO}={}){
 const state=readAgyWeeklyQuota(runtimeDir,{now,reserveRatio});
 return state.blocked?{status:'reserve_low',remaining:state.remaining,recheckAt:state.recheckAt}:null;
}
const usageInFlight=new Map();
export function refreshAgyUsageInBackground({exe,runtimeDir,env=process.env,reserveRatio=DEFAULT_RESERVE_RATIO,minIntervalMs=AGY_USAGE_TTL_MS,force=false,now=Date.now,probe=probeAgyUsage}={}){
 if(!exe||!runtimeDir)return null;
 const key=path.resolve(runtimeDir);
 if(usageInFlight.has(key))return usageInFlight.get(key);
 if(!force){
  const current=readAgyWeeklyQuota(runtimeDir,{now:now(),reserveRatio});
  if(current.known&&!current.stale&&now()-current.checkedAt<minIntervalMs)return null;
 }
 const task=Promise.resolve().then(async()=>{
  const res=await probe({exe,env});
  if(res?.ok&&res.usage)try{return recordAgyUsage(runtimeDir,res.usage,{now:now(),reserveRatio});}catch{return null;}
  return null;
 }).catch(()=>null).finally(()=>{usageInFlight.delete(key);});
 usageInFlight.set(key,task);
 return task;
}
export function agyBlockedUntil(runtimeDir,model,now=Date.now(),reserveRatio=DEFAULT_RESERVE_RATIO){
 const quota=readQuota(runtimeDir);
 const modelUntil=quota[baseModel(model)]?.recheckAt;
 const weekly=agyWeeklyReserveBlock(runtimeDir,{now,reserveRatio});
 const until=Math.max(modelUntil>now?modelUntil:0,weekly?.recheckAt>now?weekly.recheckAt:0);
 return until>now?until:null;
}
export function rememberAgyExhausted(runtimeDir,model,{now=Date.now(),message}={}){
 const quota=readQuota(runtimeDir),key=baseModel(model),strikes=(quota[key]?.strikes??0)+1,recheckAt=now+(strikes>1?AGY_RECHECK_MS:AGY_RETRY_MS);
 quota[key]={recheckAt,strikes,at:new Date(now).toISOString(),...(message?{message}:{})};
 writeQuota(runtimeDir,quota);
 return recheckAt;
}
export function forgetAgyExhausted(runtimeDir,model){
 const quota=readQuota(runtimeDir),key=baseModel(model);
 if(key in quota){delete quota[key];writeQuota(runtimeDir,quota);}
}

/**
 * 설정이 켜져 있고 AGY가 가질 수 있는 Gemini 모델이면 AGY로 먼저 보낸다. provider는 고른 연결의 Pi 공급자 ID다.
 * 'ok'가 아니면 부르는 쪽이 기존 연결로 보낸다. 'skipped'는 AGY 대상이 아니라는 뜻이고 알릴 것이 없다.
 */
export async function tryAgyFirst({enabled,exe,runtimeDir,provider,model,thinking,prompt,cwd,onStep,timeoutMs,signal,reserveRatio=DEFAULT_RESERVE_RATIO,now=Date.now,run=runAgyTurn}){
 const id=agyModelId(model,thinking);
 if(!enabled||!id||!AGY_FIRST_PROVIDERS.includes(provider))return {status:'skipped'};
 if(!exe)return {status:'missing',model:id,message:'실행 파일을 찾지 못했습니다.'};
 try{
  const reserve=agyWeeklyReserveBlock(runtimeDir,{now:now(),reserveRatio});
  if(reserve)return {...reserve,model:id};
  const modelUntil=readQuota(runtimeDir)[baseModel(id)]?.recheckAt;
  if(modelUntil>now())return {status:'exhausted',model:id,recheckAt:modelUntil};
  const result=await run({exe,model:id,prompt,cwd,timeoutMs,signal,...(onStep?{onStep}:{})});
  // 한도 기록을 적지 못해도 이번 답이나 넘김은 그대로 간다.
  try{if(result.status==='exhausted')result.recheckAt=rememberAgyExhausted(runtimeDir,id,{now:now(),message:result.message});else if(result.status==='ok')forgetAgyExhausted(runtimeDir,id);}catch{}
  return {...result,model:id};
 }catch(error){return {status:'failed',model:id,message:error.message};}
}

const REASON={exhausted:'AGY 한도 소진',reserve_low:'AGY 주간 잔여 20% 미만',unsupported:'AGY에 없는 모델',logged_out:'AGY 로그인 없음',denied:'AGY 도구 거절',empty:'AGY 빈 응답',timeout:'AGY 응답 지연',missing:'AGY 실행 파일 없음',handback:'AGY가 넘김'};
const recheckText=recheckAt=>{
 const d=new Date(recheckAt),sameDay=d.toDateString()===new Date().toDateString();
 return sameDay?d.toLocaleTimeString('ko-KR',{hour:'2-digit',minute:'2-digit'}):d.toLocaleString('ko-KR',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});
};
/** AGY로 답을 받지 못해 기존 연결로 넘길 때 보이는 글. */
export const agyFallbackLabel=result=>{
 const head=result.status==='reserve_low'&&typeof result.remaining==='number'?`AGY 주간 잔여 ${Math.round(result.remaining*100)}%`:(REASON[result.status]??'AGY 오류');
 return `${head} · 기존 연결 사용${result.recheckAt?` · ${recheckText(result.recheckAt)}에 다시 확인`:''}`;
};

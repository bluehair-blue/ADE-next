import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {agyModelId,agyEnvironment,agyExecutable,readAgyResult,runAgyTurn,tryAgyFirst,agyBlockedUntil,agyFallbackLabel,AGY_RETRY_MS,AGY_RECHECK_MS,parseAgyUsage,probeAgyUsage,recordAgyUsage,readAgyWeeklyQuota,agyWeeklyReserveBlock,refreshAgyUsageInBackground} from '../src/agy-cli.mjs';
import {buildAgyUsageReceipt,readAgyUsageToFile,EXIT_OK,EXIT_ERROR,EXIT_NEEDS_LOGIN,EXIT_MISSING} from '../../cli-usage/read-agy.mjs';

function tempDir(t){const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-agy-test-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));return root;}
const resultLine=result=>JSON.stringify({event:'result',result})+'\n';
const usage={input_tokens:12471,output_tokens:31,thinking_tokens:29,cache_read_tokens:0,total_tokens:12502};
// 아래 출력은 AGY 1.5.20이 실제로 낸 것에서 옮겼다(2026-12-01).
const INIT='{"event":"init","conversation_id":"c1","init":{"model":"gemini-4-hydrogen-low","cwd":"C:\\\\tmp","tools":["view_file"],"permission_mode":"request-review"}}\n';
const ANSWERED=INIT+'{"event":"step_update","step_update":{"conversation_id":"c1","step_index":1,"state":"ACTIVE","step_type":"agent_response","text_delta":"결론: 문제 없음"}}\n'+resultLine({conversation_id:'c1',status:'SUCCESS',response:'결론: 문제 없음\n',duration_seconds:2.6375082,num_turns:1,usage});
const UNKNOWN_MODEL=resultLine({conversation_id:'',status:'ERROR',response:'',error:'invalid model selection (--model "gemini-4-carbon-xhigh" --effort ""): model gemini-4-carbon-xhigh is not recognized as a known model or custom model in settings\nAvailable models:\n  Gemini 4 Neon (High)',duration_seconds:0,num_turns:0,finished_reason:'error'});
const DENIED=resultLine({conversation_id:'c2',status:'SUCCESS',response:'',duration_seconds:3.1,num_turns:1,usage,denied_actions:[{action:'read_file',display_name:'ReadFile'}]});
// 구독 로그인 세션의 로그에 남은 한도 소진 글. 비대화 모드의 결과에 실리는 모양은 실제 소진으로 확인하지 못했다.
const EXHAUSTED_TEXT='generating and executing: transport error (ResourceExhausted, HTTP 429): Resource has been exhausted (e.g. check quota).: RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).';

// stdin이 닫히면 정해 둔 출력을 내고 끝나는 가짜 AGY. hang이면 끝나지 않는다.
function fakeAgy({stdout='',stderr='',code=0,hang=false}={}){
 const calls=[],kills=[],children=[];
 const spawnImpl=(exe,args,options)=>{
  if(exe==='taskkill.exe'){kills.push(args);return new EventEmitter();}
  const child=Object.assign(new EventEmitter(),{pid:4242,stdout:new PassThrough(),stderr:new PassThrough(),stdin:new PassThrough(),kill:()=>{kills.push('kill');}});
  const call={exe,args,options,input:'',cwdEntries:fs.readdirSync(options.cwd)};calls.push(call);children.push(child);
  child.stdin.setEncoding('utf8');child.stdin.on('data',chunk=>{call.input+=chunk;});
  child.stdin.on('end',()=>{if(hang)return;child.stderr.end(stderr);child.stdout.on('end',()=>setImmediate(()=>child.emit('close',code)));child.stdout.end(stdout);});
  return child;
 };
 return {spawnImpl,calls,kills,children};
}

test('only Gemini models at the four levels AGY sells become an AGY model id',()=>{
 assert.equal(agyModelId('gemini-4-neon','high'),'gemini-4-neon-high');assert.equal(agyModelId('gemini-4-hydrogen','xhigh'),'gemini-4-hydrogen-xhigh');
 for(const [model,thinking] of [['claude-fable-5-2','high'],['gemini-4-neon','off'],['gemini-4-neon','minimal'],['gemini-4-neon','max'],[undefined,'high'],['gemini-4-neon',undefined]])assert.equal(agyModelId(model,thinking),null,`${model} ${thinking}`);
});

test('the AGY process does not inherit Google credentials or other providers\' keys',()=>{
 const kept=agyEnvironment({GOOGLE_APPLICATION_CREDENTIALS:'key.json',GOOGLE_CLOUD_PROJECT:'p',google_cloud_location:'global',CLOUDSDK_CONFIG:'c',GEMINI_API_KEY:'k',ANTHROPIC_API_KEY:'a',ANTHROPIC_WORKSPACE_ID:'w',OPENAI_API_KEY:'o',PATH:'bin',USERPROFILE:'home',GEMINI_PROMPT_PRIMARYWORKFLOWS:'x'});
 assert.deepEqual(kept,{PATH:'bin',USERPROFILE:'home',GEMINI_PROMPT_PRIMARYWORKFLOWS:'x'});
});

test('the executable is found from the environment, the setting, the installer folder, then PATH',t=>{
 const root=tempDir(t),name=process.platform==='win32'?'agy.exe':'agy',make=(...parts)=>{const file=path.join(root,...parts);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,'');return file;};
 const chosen=make('chosen',name),installed=make('local','agy','bin',name),onPath=make('pathdir',name);
 assert.equal(agyExecutable({env:{ADE_AGY_EXE:chosen,LOCALAPPDATA:path.join(root,'local')}}),chosen);
 assert.equal(agyExecutable({env:{LOCALAPPDATA:path.join(root,'local')},configured:chosen}),chosen);
 assert.equal(agyExecutable({env:{LOCALAPPDATA:path.join(root,'local'),PATH:path.join(root,'pathdir')}}),installed);
 assert.equal(agyExecutable({env:{PATH:['nowhere',path.join(root,'pathdir')].join(path.delimiter)}}),onPath);
 assert.equal(agyExecutable({env:{PATH:path.join(root,'pathdir')},configured:path.join(root,'missing',name)}),null,'a written path that is missing does not fall through to PATH');
 fs.mkdirSync(path.join(root,'folder','agy','bin',name),{recursive:true});assert.equal(agyExecutable({env:{LOCALAPPDATA:path.join(root,'folder')}}),null,'a folder with the same name is not an executable');
 assert.equal(agyExecutable({env:{}}),null);
});

test('results are read from the stream: answer, unknown model, denied tool, empty answer, exhaustion, logged out',()=>{
 assert.deepEqual(readAgyResult(ANSWERED),{status:'ok',text:'결론: 문제 없음\n',usage,durationMs:2638,conversationId:'c1'});
 assert.equal(readAgyResult(UNKNOWN_MODEL,'',1).status,'unsupported');
 const denied=readAgyResult(DENIED);assert.equal(denied.status,'denied');assert.match(denied.message,/ReadFile/);
 assert.equal(readAgyResult(resultLine({status:'SUCCESS',response:' \n'})).status,'empty');
 const exhausted=readAgyResult(resultLine({status:'ERROR',response:'',error:EXHAUSTED_TEXT}),'',1);assert.equal(exhausted.status,'exhausted');assert.equal(exhausted.message,EXHAUSTED_TEXT);
 assert.equal(readAgyResult('',`error: ${EXHAUSTED_TEXT}`,1).status,'exhausted','the error is read from stderr when no result line came');
 assert.equal(readAgyResult(resultLine({status:'ERROR',error:'error getting token source: You are not logged into Antigravity.'}),'',1).status,'logged_out');
 assert.equal(readAgyResult(resultLine({status:'ERROR',error:'print timed out after 480s'}),'',1).status,'timeout');
 const crashed=readAgyResult('not json\n','',3);assert.equal(crashed.status,'failed');assert.match(crashed.message,/종료 코드 3/);
 for(const noise of ['unrelated port 4290 is busy','disk quota exceeded while writing agy-quota.json at line 429','rate limit hint'])assert.equal(readAgyResult(resultLine({status:'ERROR',error:noise}),'',1).status,'failed',noise);
 assert.equal(readAgyResult(resultLine({status:'ERROR',error:EXHAUSTED_TEXT,denied_actions:[{action:'read_file'}]}),'',1).status,'exhausted','a denied tool does not hide the error that ended the turn');
 assert.equal(readAgyResult(resultLine({status:'ERROR',error:`You are not logged into Antigravity. ${EXHAUSTED_TEXT}`}),'',1).status,'logged_out');
 assert.deepEqual(readAgyResult(resultLine({status:'SUCCESS',response:'답',denied_actions:[{action:'read_file',display_name:'ReadFile'}]})).deniedActions,['ReadFile'],'an answer given after a denied tool is kept and the tool is named');
});

test('a material-only turn runs in an empty folder with outside access and slash commands off, and the prompt goes through stdin',async()=>{
 const agy=fakeAgy({stdout:ANSWERED}),prompt='지침\n\n검토 요청:\n'+'가'.repeat(70_000);
 const result=await runAgyTurn({exe:'agy.exe',model:'gemini-4-neon-high',prompt,timeoutMs:480_000,env:{PATH:'bin',GOOGLE_APPLICATION_CREDENTIALS:'key.json'},spawnImpl:agy.spawnImpl});
 assert.equal(result.status,'ok');assert.equal(result.text,'결론: 문제 없음\n');
 const [call]=agy.calls;
 assert.deepEqual(call.args,['--model','gemini-4-neon-high','--input-format','stream-json','--output-format','stream-json','--print-timeout','480s','--disable-slash-commands','--settings','{"allowNonWorkspaceAccess":false}','--print','']);
 assert.deepEqual(JSON.parse(call.input),{event:'user',message:{content:prompt}});assert.ok(call.input.endsWith('\n'));
 assert.deepEqual(call.cwdEntries,[]);assert.ok(call.options.cwd.startsWith(os.tmpdir()));assert.equal(fs.existsSync(call.options.cwd),false,'the empty folder is removed afterwards');
 assert.deepEqual(call.options.env,{PATH:'bin'});
});

test('a turn given a working folder runs there without the isolation flags and leaves the folder alone',async t=>{
 const cwd=tempDir(t),agy=fakeAgy({stdout:ANSWERED});
 assert.equal((await runAgyTurn({exe:'agy.exe',model:'gemini-4-neon-medium',prompt:'작업',cwd,timeoutMs:60_000,env:{},spawnImpl:agy.spawnImpl})).status,'ok');
 assert.deepEqual(agy.calls[0].args,['--model','gemini-4-neon-medium','--input-format','stream-json','--output-format','stream-json','--print-timeout','60s','--print','']);
 assert.equal(agy.calls[0].options.cwd,cwd);assert.equal(fs.existsSync(cwd),true);
});

test('steps are handed over one by one as they arrive, whole lines only, and a listener that throws does not stop the turn',async()=>{
 const step=(index,extra)=>JSON.stringify({event:'step_update',step_update:{conversation_id:'c1',step_index:index,...extra}});
 const lines=[INIT.trim(),step(1,{state:'ACTIVE',step_type:'tool',tool_name:'read_file'}),'not json',step(1,{state:'DONE',step_type:'tool',tool_name:'read_file'}),step(2,{state:'ACTIVE',step_type:'agent_response',text_delta:'답'}),resultLine({conversation_id:'c1',status:'SUCCESS',response:'답\n',duration_seconds:1,usage}).trim()];
 const stdout=lines.join('\n')+'\n',seen=[];
 // 줄 중간에서 끊긴 조각으로 온다.
 const spawnImpl=()=>{const child=Object.assign(new EventEmitter(),{pid:1,stdout:new PassThrough(),stderr:new PassThrough(),stdin:new PassThrough(),kill(){}});child.stdin.on('end',async()=>{for(let at=0;at<stdout.length;at+=37){child.stdout.write(stdout.slice(at,at+37));await new Promise(resolve=>setImmediate(resolve));}child.stderr.end();child.stdout.on('end',()=>setImmediate(()=>child.emit('close',0)));child.stdout.end();});child.stdin.resume();return child;};
 const result=await runAgyTurn({exe:'agy.exe',model:'gemini-4-neon-medium',prompt:'작업',cwd:os.tmpdir(),env:{},spawnImpl,onStep:value=>{seen.push([value.step_index,value.state,value.step_type]);if(seen.length===1)throw new Error('listener failed');}});
 assert.equal(result.status,'ok');assert.equal(result.text,'답\n');
 assert.deepEqual(seen,[[1,'ACTIVE','tool'],[1,'DONE','tool'],[2,'ACTIVE','agent_response']]);
});

test('a turn that never ends is stopped at the limit, and a cancelled one is stopped at once',async()=>{
 const stuck=fakeAgy({hang:true});
 const late=await runAgyTurn({exe:'agy.exe',model:'gemini-4-neon-high',prompt:'x',timeoutMs:20,graceMs:0,exitWaitMs:10,env:{},spawnImpl:stuck.spawnImpl});
 assert.equal(late.status,'timeout');assert.equal(stuck.kills.length,1);assert.equal(fs.existsSync(stuck.calls[0].options.cwd),false);
 const cancelled=fakeAgy({hang:true}),controller=new AbortController();
 const pending=runAgyTurn({exe:'agy.exe',model:'gemini-4-neon-high',prompt:'x',exitWaitMs:10,env:{},signal:controller.signal,spawnImpl:cancelled.spawnImpl});
 controller.abort();assert.equal((await pending).status,'failed');assert.equal(cancelled.kills.length,1);
 // 끊은 프로세스가 끝나면 그때 답한다. 끊긴 뒤에 나온 단계는 넘기지 않는다.
 const order=[],dying=fakeAgy({hang:true}),stopping=new AbortController(),seen=[];
 const spawnImpl=(exe,args,options)=>{if(exe!=='taskkill.exe')return dying.spawnImpl(exe,args,options);const child=dying.children.at(-1);setTimeout(()=>{child.stdout.write(JSON.stringify({event:'step_update',step_update:{step_index:9,state:'ACTIVE',step_type:'tool'}})+'\n');setImmediate(()=>{order.push('closed');child.emit('close',1);});},20);return new EventEmitter();};
 const killed=runAgyTurn({exe:'agy.exe',model:'gemini-4-neon-high',prompt:'x',cwd:os.tmpdir(),exitWaitMs:5_000,env:{},signal:stopping.signal,spawnImpl,onStep:step=>seen.push(step.step_index)}).then(result=>{order.push('answered');return result;});
 stopping.abort();assert.deepEqual(await killed,{status:'failed',message:'취소했습니다.'});assert.deepEqual(order,['closed','answered']);assert.deepEqual(seen,[]);
 const refused=await runAgyTurn({exe:'agy.exe',model:'gemini-4-neon-high',prompt:'x',env:{},spawnImpl:()=>{throw new Error('spawn ENOENT');}});
 assert.deepEqual(refused,{status:'failed',message:'spawn ENOENT'});
 const already=new AbortController();already.abort();let spawned=0;
 assert.equal((await runAgyTurn({exe:'agy.exe',model:'gemini-4-neon-high',prompt:'x',env:{},signal:already.signal,spawnImpl:()=>{spawned++;}})).status,'failed');assert.equal(spawned,0,'a turn cancelled before it starts runs nothing');
});

test('AGY goes first only when it is on, the connection is Google\'s or Copilot\'s, and it can serve the model',async t=>{
 const runtimeDir=tempDir(t),calls=[];
 const run=async input=>{calls.push(input);return {status:'ok',text:'답',usage};};
 const base={enabled:true,exe:'agy.exe',runtimeDir,provider:'google-vertex',model:'gemini-4-neon',thinking:'high',prompt:'p',run};
 for(const change of [{enabled:false},{model:'claude-fable-5-2'},{thinking:'max'},{provider:'openrouter'},{provider:undefined}])assert.deepEqual(await tryAgyFirst({...base,...change}),{status:'skipped'},JSON.stringify(change));
 assert.equal((await tryAgyFirst({...base,exe:null})).status,'missing');
 assert.equal(calls.length,0);
 assert.deepEqual(await tryAgyFirst(base),{status:'ok',text:'답',usage,model:'gemini-4-neon-high'});assert.equal(calls[0].model,'gemini-4-neon-high');assert.equal(calls[0].exe,'agy.exe');
 assert.equal((await tryAgyFirst({...base,provider:'github-copilot',model:'gemini-4-carbon',thinking:'medium'})).model,'gemini-4-carbon-medium');
 assert.deepEqual(await tryAgyFirst({...base,run:()=>{throw new Error('boom');}}),{status:'failed',model:'gemini-4-neon-high',message:'boom'});
});

test('exhaustion is rechecked after five minutes, then hourly while it lasts, and forgotten once AGY answers',async t=>{
 const runtimeDir=tempDir(t),file=path.join(runtimeDir,'agy-quota.json'),calls=[];let clock=1_000_000,next;
 const run=async input=>{calls.push(input);return {...next};};
 const base={enabled:true,exe:'agy.exe',runtimeDir,provider:'google-vertex',model:'gemini-4-neon',thinking:'high',prompt:'p',now:()=>clock,run};
 next={status:'failed',message:'boom'};assert.equal((await tryAgyFirst(base)).status,'failed');assert.equal(fs.existsSync(file),false,'other failures are not remembered');
 next={status:'exhausted',message:EXHAUSTED_TEXT};
 const first=await tryAgyFirst(base);assert.equal(first.status,'exhausted');assert.equal(first.recheckAt,clock+AGY_RETRY_MS);
 // 같은 모델은 추론 수준이 달라도 한도를 함께 쓴다고 보고 건너뛴다. 다른 모델은 따로 본다.
 const before=calls.length;
 assert.deepEqual(await tryAgyFirst({...base,thinking:'medium'}),{status:'exhausted',model:'gemini-4-neon-medium',recheckAt:clock+AGY_RETRY_MS});assert.equal(calls.length,before);
 next={status:'ok',text:'답',usage};assert.equal((await tryAgyFirst({...base,model:'gemini-4-carbon',thinking:'medium'})).status,'ok');
 next={status:'exhausted',message:EXHAUSTED_TEXT};clock+=AGY_RETRY_MS+1;
 const second=await tryAgyFirst(base);assert.equal(second.recheckAt,clock+AGY_RECHECK_MS,'a recheck that is refused again waits an hour');assert.equal(calls.length,before+2);
 assert.equal(agyBlockedUntil(runtimeDir,'gemini-4-neon-xhigh',clock),clock+AGY_RECHECK_MS);
 next={status:'ok',text:'답',usage};clock+=AGY_RECHECK_MS+1;
 assert.equal((await tryAgyFirst(base)).status,'ok');assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),{},'the record is removed once AGY answers');
 assert.deepEqual(fs.readdirSync(runtimeDir),['agy-quota.json'],'no draft files are left behind');
 assert.match(agyFallbackLabel(second),/^AGY 한도 소진 · 기존 연결 사용 · .+에 다시 확인$/);assert.equal(agyFallbackLabel({status:'denied'}),'AGY 도구 거절 · 기존 연결 사용');assert.equal(agyFallbackLabel({status:'failed'}),'AGY 오류 · 기존 연결 사용');
});

test('a broken or unwritable quota record never stops the request',async t=>{
 const runtimeDir=tempDir(t),file=path.join(runtimeDir,'agy-quota.json');
 const base={enabled:true,exe:'agy.exe',runtimeDir,provider:'google-vertex',model:'gemini-4-neon',thinking:'high',prompt:'p',run:async()=>({status:'ok',text:'답',usage})};
 for(const broken of ['null','[1]','{"gemini-4-neon":','"text"']){fs.writeFileSync(file,broken);assert.equal(agyBlockedUntil(runtimeDir,'gemini-4-neon-high'),null,broken);assert.equal((await tryAgyFirst(base)).status,'ok',broken);}
 // 런타임 폴더 자리에 파일이 있어 기록을 쓸 수 없는 경우.
 const blocked=path.join(runtimeDir,'not-a-folder');fs.writeFileSync(blocked,'');
 const result=await tryAgyFirst({...base,runtimeDir:blocked,run:async()=>({status:'exhausted',message:EXHAUSTED_TEXT})});
 assert.equal(result.status,'exhausted');assert.equal(result.recheckAt,undefined);
});


test('AGY weekly quota parser and 20% reserve guard ignore 5h drops and block only when gemini-weekly < 20% until reset_time',async t=>{
 const runtimeDir=tempDir(t);
 const now=Date.parse('2026-12-01T05:00:00Z');
 const weeklyReset='2026-12-07T04:23:35Z';
 const sample=JSON.stringify({
  status:'SUCCESS',
  command:{name:'usage',data:{groups:[
   {name:'Gemini Models',buckets:[
    {id:'gemini-weekly',window:'weekly',remaining_fraction:0.18,reset_time:weeklyReset},
    {id:'gemini-5h',window:'5h',remaining_fraction:0.95,reset_time:'2026-12-01T06:24:32Z'},
   ]},
  ]}},
 });
 const parsed=parseAgyUsage(sample);
 assert.equal(parsed.weekly.remaining,0.18);
 assert.equal(parsed.weekly.resetAt,Date.parse(weeklyReset));
 assert.equal(parsed.fiveHour.remaining,0.95);

 // 5시간 한도가 10% 남아도 주간이 75%면 차단하지 않는다.
 recordAgyUsage(runtimeDir,{weekly:{remaining:0.75,resetAt:Date.parse(weeklyReset)},fiveHour:{remaining:0.10,resetAt:now+3_600_000}},{now,reserveRatio:0.2});
 assert.equal(agyWeeklyReserveBlock(runtimeDir,{now,reserveRatio:0.2}),null);
 assert.equal(readAgyWeeklyQuota(runtimeDir,{now,reserveRatio:0.2}).remaining,0.75);

 // 주간이 18%로 떨어지면 tryAgyFirst가 실행 없이 reserve_low로 인계한다.
 recordAgyUsage(runtimeDir,parsed,{now,reserveRatio:0.2});
 let ran=0;
 const blocked=await tryAgyFirst({enabled:true,exe:'agy.exe',runtimeDir,provider:'google-vertex',model:'gemini-4-neon',thinking:'high',prompt:'p',reserveRatio:0.2,now:()=>now,run:async()=>{ran++;return {status:'ok',text:'x'};}});
 assert.equal(blocked.status,'reserve_low');
 assert.equal(blocked.remaining,0.18);
 assert.equal(blocked.recheckAt,Date.parse(weeklyReset));
 assert.equal(ran,0);
 assert.match(agyFallbackLabel(blocked),/^AGY 주간 잔여 18% · 기존 연결 사용/);

 // 리셋 시각이 지나면 다시 AGY를 시도한다.
 const afterReset=await tryAgyFirst({enabled:true,exe:'agy.exe',runtimeDir,provider:'google-vertex',model:'gemini-4-neon',thinking:'high',prompt:'p',reserveRatio:0.2,now:()=>Date.parse(weeklyReset)+1,run:async()=>{ran++;return {status:'ok',text:'답',usage};}});
 assert.equal(afterReset.status,'ok');
 assert.equal(ran,1);

 // 백그라운드 갱신은 TTL 안에서는 중복 호출하지 않는다.
 let probes=0;
 await refreshAgyUsageInBackground({exe:'agy.exe',runtimeDir,reserveRatio:0.2,force:true,now:()=>now,probe:async()=>{probes++;return {ok:true,usage:parsed};}});
 await refreshAgyUsageInBackground({exe:'agy.exe',runtimeDir,reserveRatio:0.2,now:()=>now+10_000,probe:async()=>{probes++;return {ok:true,usage:parsed};}});
 assert.equal(probes,1);
});

test('probeAgyUsage classifies success, missing executable, timeout, logged-out stderr/stdout JSON, and parse failure',async()=>{
 const makeProbeSpawn=({stdout='',stderr='',code=0,hang=false,throwError=null,emitError=null}={})=>{
  const kills=[];
  const spawnImpl=(exe,args)=>{
   if(exe==='taskkill.exe'){kills.push(args);return new EventEmitter();}
   if(throwError)throw throwError;
   const child=Object.assign(new EventEmitter(),{pid:4343,stdout:new PassThrough(),stderr:new PassThrough(),stdin:new PassThrough(),kill:()=>{kills.push('kill');}});
   child.stdin.on('finish',()=>{
    if(emitError){setImmediate(()=>child.emit('error',emitError));return;}
    if(hang)return;child.stderr.end(stderr);child.stdout.on('end',()=>setImmediate(()=>child.emit('close',code)));child.stdout.end(stdout);
   });
   return child;
  };
  return {spawnImpl,kills};
 };
 assert.deepEqual(await probeAgyUsage({exe:null}),{ok:false,reason:'missing',message:'AGY 실행 파일이 없습니다.'});
 const okPayload=JSON.stringify({status:'SUCCESS',command:{name:'usage',data:{groups:[{name:'Gemini Models',buckets:[
  {id:'gemini-weekly',window:'weekly',remaining_fraction:0.8706,reset_time:'2026-12-12T23:26:55Z'},
  {id:'gemini-5h',window:'5h',remaining_fraction:0.8328,reset_time:'2026-12-07T05:40:12Z'},
 ]}]}}});
 const okRes=await probeAgyUsage({exe:'agy.exe',spawnImpl:makeProbeSpawn({stdout:okPayload}).spawnImpl});
 assert.equal(okRes.ok,true);
 assert.equal(okRes.usage.weekly.remaining,0.8706);
 assert.equal(okRes.usage.fiveHour.remaining,0.8328);

 const loggedOutStderr=await probeAgyUsage({exe:'agy.exe',spawnImpl:makeProbeSpawn({stderr:'Error: user is not logged in. Run agy login.',code:1}).spawnImpl});
 assert.equal(loggedOutStderr.ok,false);assert.equal(loggedOutStderr.reason,'logged_out');

 const loggedOutJson=await probeAgyUsage({exe:'agy.exe',spawnImpl:makeProbeSpawn({stdout:JSON.stringify({status:'ERROR',error:'Not logged in to Antigravity'}),code:1}).spawnImpl});
 assert.equal(loggedOutJson.ok,false);assert.equal(loggedOutJson.reason,'logged_out');

 const loggedOutNested=await probeAgyUsage({exe:'agy.exe',spawnImpl:makeProbeSpawn({stdout:JSON.stringify({result:{error:'Not logged in'}}),code:1}).spawnImpl});
 assert.equal(loggedOutNested.ok,false);assert.equal(loggedOutNested.reason,'logged_out');

 const loggedOutMixed=await probeAgyUsage({exe:'agy.exe',spawnImpl:makeProbeSpawn({stdout:JSON.stringify({error:'command failed'}),stderr:'Not logged in',code:1}).spawnImpl});
 assert.equal(loggedOutMixed.ok,false);assert.equal(loggedOutMixed.reason,'logged_out');

 const badRes=await probeAgyUsage({exe:'agy.exe',spawnImpl:makeProbeSpawn({stdout:'not-json',stderr:'network error',code:1}).spawnImpl});
 assert.equal(badRes.ok,false);assert.equal(badRes.reason,'failed');assert.match(badRes.message,/network error/);

 const enoent=Object.assign(new Error('spawn ENOENT'),{code:'ENOENT'});
 const missingRes=await probeAgyUsage({exe:'agy.exe',spawnImpl:makeProbeSpawn({throwError:enoent}).spawnImpl});
 assert.equal(missingRes.ok,false);assert.equal(missingRes.reason,'missing');
 const asyncMissingRes=await probeAgyUsage({exe:'agy.exe',spawnImpl:makeProbeSpawn({emitError:enoent}).spawnImpl});
 assert.equal(asyncMissingRes.ok,false);assert.equal(asyncMissingRes.reason,'missing');

 const hanging=makeProbeSpawn({hang:true});
 const timedOut=await probeAgyUsage({exe:'agy.exe',timeoutMs:40,spawnImpl:hanging.spawnImpl});
 assert.equal(timedOut.ok,false);assert.equal(timedOut.reason,'timeout');assert.ok(hanging.kills.length>0);
});

test('read-agy builds widget usage receipts for 5h/weekly, epoch 0, missing reset, partial windows, and maps failure exit codes',async t=>{
 const dir=tempDir(t);
 const fixedNow=new Date('2026-12-07T03:00:00.000Z');
 const full=buildAgyUsageReceipt({
  fiveHour:{remaining:0.832836,resetAt:Date.parse('2026-12-07T05:40:12Z'),resetTime:'2026-12-07T05:40:12Z'},
  weekly:{remaining:0.870655,resetAt:Date.parse('2026-12-12T23:26:55Z'),resetTime:'2026-12-12T23:26:55Z'},
 },{now:fixedNow});
 assert.deepEqual(full,{
  schemaVersion:1,provider:'agy',kind:'subscription',status:'ok',observedAt:'2026-12-07T03:00:00.000Z',
  windows:[
   {label:'5시간',usedPercent:17,resetAt:'2026-12-07T05:40:12.000Z',resetLabel:null},
   {label:'주간',usedPercent:13,resetAt:'2026-12-12T23:26:55.000Z',resetLabel:null},
  ],
  detail:'5시간 17% · 주간 13%',source:'agy_cli_usage',
 });

 // epoch 0(1970-01-01)은 '첫 사용부터 시작', reset_time 누락은 resetLabel=null, 단일 창은 partial.
 const partial=buildAgyUsageReceipt({
  fiveHour:{remaining:1,resetAt:null,resetTime:'1970-01-01T00:00:00Z'},
  weekly:null,
 },{now:fixedNow});
 assert.equal(partial.status,'partial');
 assert.equal(partial.detail,'5시간 0%');
 assert.deepEqual(partial.windows,[{label:'5시간',usedPercent:0,resetAt:null,resetLabel:'첫 사용부터 시작'}]);

 const noReset=buildAgyUsageReceipt({
  fiveHour:{remaining:0.5,resetAt:null,resetTime:null},
  weekly:{remaining:0.2,resetAt:null,resetTime:'invalid'},
 },{now:fixedNow});
 assert.equal(noReset.status,'ok');
 assert.equal(noReset.windows[0].resetLabel,null);
 assert.equal(noReset.windows[1].resetLabel,null);

 const dest=path.join(dir,'usage-agy.json');
 const wrote=await readAgyUsageToFile(dest,{exe:'agy.exe',now:()=>fixedNow,probe:async()=>({ok:true,usage:{
  fiveHour:{remaining:0.832836,resetAt:Date.parse('2026-12-07T05:40:12Z'),resetTime:'2026-12-07T05:40:12Z'},
  weekly:{remaining:0.870655,resetAt:Date.parse('2026-12-12T23:26:55Z'),resetTime:'2026-12-12T23:26:55Z'},
 }})});
 assert.equal(wrote.ok,true);assert.equal(wrote.exitCode,EXIT_OK);
 assert.deepEqual(JSON.parse(fs.readFileSync(dest,'utf8')),full);
 assert.deepEqual(fs.readdirSync(dir),['usage-agy.json'],'no temp files left behind');

 assert.equal((await readAgyUsageToFile(dest,{exe:null})).exitCode,EXIT_MISSING);
 assert.equal((await readAgyUsageToFile(dest,{exe:'agy.exe',probe:async()=>({ok:false,reason:'logged_out',message:'not logged in'})})).exitCode,EXIT_NEEDS_LOGIN);
 assert.equal((await readAgyUsageToFile(dest,{exe:'agy.exe',probe:async()=>({ok:false,reason:'failed',message:'boom'})})).exitCode,EXIT_ERROR);
 await assert.rejects(()=>readAgyUsageToFile('relative.json',{exe:'agy.exe'}));

 // CLI 진입점(isMain) 실행 시 ADE_AGY_EXE가 없는 경로면 실제 agy.exe로 넘어가지 않고 EXIT_MISSING(3)으로 끝난다.
 const script=path.resolve(import.meta.dirname,'..','..','cli-usage','read-agy.mjs');
 const missingExe=path.join(dir,'no-such-agy.exe');
 const cliOut=path.join(dir,'cli-out.json');
 await assert.rejects(
  promisify(execFile)(process.execPath,[script,cliOut],{env:{...process.env,ADE_AGY_EXE:missingExe},windowsHide:true}),
  error=>error.code===EXIT_MISSING&&/AGY usage unavailable/.test(error.stderr)
 );
 assert.equal(fs.existsSync(cliOut),false);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {AGY_PREFACE,AGY_TASK_TIMEOUT_MS,HANDBACK_MARK,settleAgyRun,createAgyStepReader,handoffMessage,agyRouteLabel,createAgyFirst} from '../src/agy-worker.mjs';

const usage={input_tokens:2562,output_tokens:258,thinking_tokens:37,cache_read_tokens:11412,total_tokens:2820};
const answered=(text,extra={})=>({status:'ok',text,usage,durationMs:2000,conversationId:'c1',model:'gemini-4-neon-medium',...extra});
// 아래 단계의 모양(도구 이름, Path와 CommandLine, 상태, 단계별 usage)은 AGY 1.5.20이 실제로 낸 것에서 옮겼다(2026-12-01).
const tool=(index,state,name,parameters,output)=>({conversation_id:'c1',step_index:index,state,step_type:'tool',tool_name:name,tool_info:{name,parameters,...(output===undefined?{}:{output})}});
const says=(index,text,extra={})=>({conversation_id:'c1',step_index:index,state:'ACTIVE',step_type:'agent_response',text_delta:text,...extra});
function collect(){const events=[];return {events,emit:(type,data)=>events.push({type,...data}),of:type=>events.filter(event=>event.type===type)};}

test('an answer is handed back when AGY says so on its first or last line, or when a tool was refused',()=>{
 const ok=answered('결과입니다.\n');assert.equal(settleAgyRun(ok),ok);
 assert.deepEqual(settleAgyRun(answered(`\n ${HANDBACK_MARK} 외부 MCP가 필요합니다\n`)),{status:'handback',model:'gemini-4-neon-medium',message:'외부 MCP가 필요합니다'});
 assert.equal(settleAgyRun(answered(`확인해 보니 도구가 없습니다.\n\n${HANDBACK_MARK} preview가 필요합니다`)).status,'handback');
 assert.equal(settleAgyRun(answered(HANDBACK_MARK)).message,'이유를 적지 않았습니다.');
 // 따옴표, 백틱, 강조로 감싼 표시도 알아본다.
 for(const wrapped of ['"ADE_HANDBACK: preview가 필요합니다"','``ADE_HANDBACK: preview가 필요합니다``','**ADE_HANDBACK: preview가 필요합니다**'])assert.deepEqual(settleAgyRun(answered(wrapped)),{status:'handback',model:'gemini-4-neon-medium',message:'preview가 필요합니다'},wrapped);
 // 본문 중간에 인용된 표시는 넘김이 아니다(이 저장소의 소스를 다루는 답).
 assert.equal(settleAgyRun(answered(`안내문은 이렇습니다.\n${HANDBACK_MARK} <reason>\n위 줄을 그대로 답하라는 뜻입니다.`)).status,'ok');
 const denied=settleAgyRun(answered('읽지 못했습니다.',{deniedActions:['ReadFile']}));
 assert.deepEqual([denied.status,denied.text,denied.model],['denied','읽지 못했습니다.','gemini-4-neon-medium']);assert.match(denied.message,/ReadFile/);
 for(const status of ['exhausted','timeout','skipped','failed']){const result={status,message:'x'};assert.equal(settleAgyRun(result),result);}
 assert.match(AGY_PREFACE,new RegExp(HANDBACK_MARK));assert.equal(AGY_TASK_TIMEOUT_MS,20*60*1000);
});

test('AGY steps become worker events: answer text, tools under ADE names with their file path, changed files, usage',()=>{
 const seen=collect(),reader=createAgyStepReader({runId:'r1',emit:seen.emit});
 reader.step({conversation_id:'c1',step_index:0,state:'DONE',step_type:'user_input'});
 reader.step({conversation_id:'c1',step_index:1,state:'DONE',step_type:'agent_response',usage});
 reader.step(tool(2,'ACTIVE','run_command',{CommandLine:'node --version'}));
 reader.step(tool(2,'ACTIVE','run_command',{CommandLine:'node --version'}));
 reader.step(tool(2,'DONE','run_command',{CommandLine:'node --version'},'Command exited with code 0.\n\nv24.22.1'));
 reader.step(tool(2,'DONE','run_command',{CommandLine:'node --version'},'again'));
 reader.step(tool(3,'ACTIVE','read_file',{Path:'C:\\p\\자료\\점검 기록.md'}));reader.step(tool(3,'DONE','read_file',{Path:'C:\\p\\자료\\점검 기록.md'},'4 lines, 42 bytes'));
 reader.step(tool(4,'ACTIVE','write_file',{Path:'C:\\p\\확인 결과.txt'}));reader.step(tool(4,'DONE','write_file',{Path:'C:\\p\\확인 결과.txt'}));
 // 시작 없이 끝만 온 단계도 한 쌍으로 만든다.
 reader.step(tool(5,'DONE','edit_file',{Path:'C:\\p\\확인 결과.txt'}));
 reader.step(tool(6,'ACTIVE','grep_search',{Query:'확인코드'}));reader.step(tool(6,'ERROR','grep_search',{Query:'확인코드'},'failed'));
 reader.step({conversation_id:'c1',step_index:1,state:'DONE',step_type:'agent_response',usage});
 reader.step(says(7,'파일을 '));reader.step(says(7,'만들었습니다.'));reader.step({...says(7,'\n'),state:'DONE',usage});
 assert.equal(reader.toolSteps,5);assert.equal(reader.wrote,true);
 assert.deepEqual(seen.of('tool_start').map(event=>[event.toolCallId,event.name,event.args.path??event.args.command??null]),[['agy-r1-2','run_command','node --version'],['agy-r1-3','read','C:\\p\\자료\\점검 기록.md'],['agy-r1-4','write','C:\\p\\확인 결과.txt'],['agy-r1-5','edit','C:\\p\\확인 결과.txt'],['agy-r1-6','grep',null]]);
 assert.deepEqual(seen.of('tool_end').map(event=>[event.toolCallId,event.name,event.isError,event.result.content[0].text]),[['agy-r1-2','run_command',false,'Command exited with code 0.\n\nv24.22.1'],['agy-r1-3','read',false,'4 lines, 42 bytes'],['agy-r1-4','write',false,''],['agy-r1-5','edit',false,''],['agy-r1-6','grep',true,'failed']]);
 assert.equal(seen.of('files_changed').length,2,'one per finished write or edit');
 assert.equal(seen.of('output').map(event=>event.delta).join(''),'파일을 만들었습니다.\n');
 assert.deepEqual(seen.of('usage').map(event=>event.usage),[usage,usage]);
 // 시작과 끝의 순서: 쓰기 도구는 tool_start, tool_end, files_changed 순이다.
 const order=seen.events.filter(event=>event.toolCallId==='agy-r1-4'||event.type==='files_changed').map(event=>event.type);assert.deepEqual(order.slice(0,3),['tool_start','tool_end','files_changed']);
});

test('text written between tools is kept apart from the final answer, and a tool left running is closed when the run stops',()=>{
 const seen=collect(),reader=createAgyStepReader({runId:'r2',emit:seen.emit});
 reader.step(says(1,'먼저 파일을 찾겠습니다.'));
 reader.step(tool(2,'ACTIVE','write_file',{Path:'C:\\p\\a.txt'}));
 reader.step(says(3,'끝났'));reader.step(says(3,'습니다.'));
 assert.equal(seen.of('output').map(event=>event.delta).join(''),'먼저 파일을 찾겠습니다.\n\n끝났습니다.');
 reader.close();
 assert.deepEqual(seen.of('tool_end').map(event=>[event.toolCallId,event.isError]),[['agy-r2-2',true]]);assert.equal(seen.of('files_changed').length,0);
 reader.close();assert.equal(seen.of('tool_end').length,1,'closing twice adds nothing');
 // 인자가 null이거나 모르는 상태로 온 단계도 시작으로 읽고, 끝났다고 보지 않는다.
 const odd=collect(),other=createAgyStepReader({runId:'r9',emit:odd.emit});
 other.step({step_index:1,state:'PENDING',step_type:'tool',tool_name:'list_dir',tool_info:{name:'list_dir',parameters:null}});other.step({step_index:1,state:'ACTIVE',step_type:'tool',tool_name:'list_dir',tool_info:null});
 assert.deepEqual(odd.events,[{type:'tool_start',toolCallId:'agy-r9-1',name:'ls',args:{}}]);
 other.step({step_index:1,state:'DONE',step_type:'tool',tool_name:'list_dir'});assert.deepEqual(odd.of('tool_end').map(event=>event.isError),[false]);
});

test('an answer that starts with the hand-back mark never reaches the screen, however it is split',()=>{
 const pieces=text=>{const seen=collect(),reader=createAgyStepReader({runId:'r3',emit:seen.emit});for(const piece of text)reader.step(says(1,piece));reader.close();return {text:seen.of('output').map(event=>event.delta).join(''),wrote:reader.wrote};};
 assert.deepEqual(pieces(['\n','ADE_','HANDBACK',': MCP가 ','필요합니다']),{text:'',wrote:false});
 assert.deepEqual(pieces(['ADE_HANDBACK: 이유']),{text:'',wrote:false});
 // 표시처럼 시작했다가 아닌 글은 붙들어 둔 것까지 그대로 나온다.
 assert.deepEqual(pieces(['ADE','_는 ','접두사입니다.']),{text:'ADE_는 접두사입니다.',wrote:true});
 assert.deepEqual(pieces(['A','B']),{text:'AB',wrote:true});
 assert.deepEqual(pieces(['A']),{text:'A',wrote:true},'a short answer that only looked like the start of the mark is shown when the run ends');
 assert.deepEqual(pieces(['"','ADE_HANDBACK: 이유"']),{text:'',wrote:false});assert.deepEqual(pieces(['``ADE_HANDBACK: 이유``']),{text:'',wrote:false});
 assert.deepEqual(pieces(['"인용으로 ','시작하는 답"']),{text:'"인용으로 시작하는 답"',wrote:true});
 // 붙들어 둔 글은 다음 답 단계가 시작될 때도 나온다.
 const seen=collect(),reader=createAgyStepReader({runId:'r4',emit:seen.emit});reader.step(says(1,'AD'));reader.step(says(3,'끝'));reader.close();
 assert.equal(seen.of('output').map(event=>event.delta).join(''),'AD\n\n끝');
});

test('the instruction handed to the Pi session carries what it could not see',()=>{
 assert.equal(handoffMessage('작업 지시'),'작업 지시');
 assert.equal(handoffMessage('작업 지시',{attempt:{result:{status:'exhausted',message:'한도'},toolSteps:0}}),'작업 지시','an attempt that did nothing adds no note');
 const partial=handoffMessage('작업 지시',{attempt:{result:{status:'timeout',message:'1200초 안에\n답하지 않았습니다.'},toolSteps:3}});
 assert.match(partial,/stopped before it was finished \(1200초 안에 답하지 않았습니다\.\)/);assert.match(partial,/Check the current state first/);assert.ok(partial.endsWith('Instruction:\n작업 지시'));
 const denied=handoffMessage('작업 지시',{attempt:{result:{status:'denied',message:'거절',text:'커밋은 하지 못했습니다.'},toolSteps:0}});
 assert.match(denied,/Its last answer was:\n커밋은 하지 못했습니다\./);
 const caughtUp=handoffMessage('이어서 해 주세요',{missed:[{instruction:'초안 작성',answer:'초안입니다.'},{instruction:'둘째',answer:'가'.repeat(20_000)}]});
 assert.match(caughtUp,/Its instruction was:\n초안 작성\n\nIts final answer was:\n초안입니다\./);assert.match(caughtUp,/\[truncated\]/);assert.ok(caughtUp.length<20_000);assert.ok(caughtUp.endsWith('Instruction:\n이어서 해 주세요'));
});

test('the route line names the subscription, or the reason and the connection that took over',()=>{
 assert.equal(agyRouteLabel(answered('답')),'AGY 구독 · gemini-4-neon-medium');
 assert.equal(agyRouteLabel({status:'handback',message:'x'},'Gemini 연결'),'AGY가 넘김 · 기존 연결 사용 → Gemini 연결');
 assert.match(agyRouteLabel({status:'exhausted',recheckAt:Date.now()+300_000},'Copilot 경유'),/^AGY 한도 소진 · 기존 연결 사용 · .+에 다시 확인 → Copilot 경유$/);
 assert.equal(agyRouteLabel({status:'timeout'}),'AGY 응답 지연 · 기존 연결 사용');
});

// tryAgyFirst 자리에 넣는 가짜. 정해 둔 결과를 차례로 돌려주고, 넘겨받은 값을 적어 둔다.
function harness(results,{enabled=true}={}){
 const seen=collect(),calls=[],records=[];let cancelled=false,step=0;
 const tryFirst=async input=>{calls.push(input);const next=results[Math.min(step++,results.length-1)];return typeof next==='function'?next(input):next;};
 const agy=createAgyFirst({enabled,exe:()=>'agy.exe',runtimeDir:'runtime',provider:'google-vertex',model:'gemini-4-neon',thinking:'medium',cwd:'C:\\p',connectionLabel:'Gemini 연결',emit:seen.emit,isCancelled:()=>cancelled,record:input=>records.push(input),tryFirst,refreshUsage:()=>{}});
 return {agy,seen,calls,records,cancel(){cancelled=true;}};
}

test('a delegated run answered by AGY finishes there and shows the subscription as its route',async()=>{
 const h=harness([input=>{input.onStep(says(1,'결과입니다.'));return answered('결과입니다.\n');}]);
 const outcome=await h.agy.run({runId:'r1',taskId:'t1',message:'작업 지시'});
 assert.deepEqual(outcome,{completion:{type:'run_finished',data:{text:'결과입니다.\n'}}});
 const [call]=h.calls;assert.deepEqual([call.enabled,call.exe,call.runtimeDir,call.provider,call.model,call.thinking,call.cwd,call.timeoutMs],[true,'agy.exe','runtime','google-vertex','gemini-4-neon','medium','C:\\p',AGY_TASK_TIMEOUT_MS]);
 assert.equal(call.prompt,AGY_PREFACE+'\n\n작업 지시');assert.ok(call.signal instanceof AbortSignal);
 assert.deepEqual(h.seen.events,[{type:'output',delta:'결과입니다.'},{type:'route',via:'agy',label:'AGY 구독 · gemini-4-neon-medium'}]);
 assert.equal(h.agy.active,false);
});

test('runs that are not delegated, or that lean on the worker\'s earlier conversation, never go to AGY',async()=>{
 const h=harness([answered('답')]);
 assert.deepEqual(await h.agy.run({runId:'r1',message:'손으로 시작한 실행'}),{message:'손으로 시작한 실행'});
 assert.deepEqual(await h.agy.run({runId:'r2',taskId:'t1',continuation:true,message:'이어서'}),{message:'이어서'});
 assert.equal(h.calls.length,0);assert.deepEqual(h.seen.events,[]);
 // 대상이 아닌 연결이나 꺼진 설정은 tryAgyFirst가 건너뛴다. 그때도 표시 없이 Pi 세션으로 간다.
 const skipped=harness([{status:'skipped'}]);
 assert.deepEqual(await skipped.agy.run({runId:'r3',taskId:'t2',message:'작업'}),{message:'작업'});assert.deepEqual(skipped.seen.events,[]);
});

test('when AGY cannot answer, the same instruction goes on to the Pi session with the reason and the connection shown',async()=>{
 for(const [result,label] of [[{status:'exhausted',model:'gemini-4-neon-medium',message:'RESOURCE_EXHAUSTED'},/^AGY 한도 소진 · 기존 연결 사용 → Gemini 연결$/],[{status:'logged_out',message:'not logged in'},/^AGY 로그인 없음/],[{status:'unsupported',message:'invalid model selection'},/^AGY에 없는 모델/],[{status:'empty',message:'빈 답'},/^AGY 빈 응답/],[{status:'timeout',message:'지연'},/^AGY 응답 지연/],[{status:'missing',message:'없음'},/^AGY 실행 파일 없음/],[answered(`${HANDBACK_MARK} MCP 필요`),/^AGY가 넘김/],[answered('읽지 못함',{deniedActions:['ReadFile']}),/^AGY 도구 거절/]]){
  const h=harness([result]),outcome=await h.agy.run({runId:'r1',taskId:'t1',message:'작업 지시'});
  assert.equal(outcome.completion,undefined,result.status);assert.ok(outcome.message.endsWith('작업 지시'),result.status);
  const routes=h.seen.of('route');assert.equal(routes.length,1);assert.match(routes[0].label,label);assert.equal(routes[0].via,'connection');
 }
 // tryAgyFirst가 던져도 실행은 Pi 세션으로 이어진다.
 const thrown=harness([()=>{throw new Error('boom');}]);
 assert.deepEqual(await thrown.agy.run({runId:'r1',taskId:'t1',message:'작업'}),{message:'작업'});assert.equal(thrown.seen.of('route')[0].label,'AGY 오류 · 기존 연결 사용 → Gemini 연결');
});

test('work AGY had already started is closed off, marked on the screen and mentioned to the Pi session, whose own route replaces the connection name',async()=>{
 const h=harness([input=>{input.onStep(says(1,'파일을 고치는 중입니다.'));input.onStep(tool(2,'ACTIVE','write_file',{Path:'C:\\p\\a.txt'}));return {status:'timeout',model:'gemini-4-neon-medium',message:'1200초 안에 답하지 않았습니다.'};}]);
 const outcome=await h.agy.run({runId:'r1',taskId:'t1',message:'작업 지시'});
 assert.match(outcome.message,/stopped before it was finished \(1200초 안에 답하지 않았습니다\.\)/);
 assert.deepEqual(h.seen.events.map(event=>event.type),['output','tool_start','tool_end','route','output']);
 assert.equal(h.seen.of('tool_end')[0].isError,true);assert.match(h.seen.of('output')[1].delta,/^\n\n---\nAGY 응답 지연 · 기존 연결 사용 → Gemini 연결\n\n$/);
 h.agy.servedBy('Copilot 경유');h.agy.servedBy('Copilot 경유');h.agy.servedBy('Copilot 응답 지연 · 이 요청만 기존 연결 사용');
 assert.deepEqual(h.seen.of('route').map(event=>event.label),['AGY 응답 지연 · 기존 연결 사용 → Gemini 연결','AGY 응답 지연 · 기존 연결 사용 → Copilot 경유','AGY 응답 지연 · 기존 연결 사용 → Copilot 응답 지연 · 이 요청만 기존 연결 사용']);
 // 다음 실행이 AGY로 끝나면 넘겨받은 사유는 남지 않는다.
 const next=harness([{status:'failed',message:'x'},answered('답')]);await next.agy.run({runId:'r1',taskId:'t1',message:'하나'});await next.agy.run({runId:'r2',taskId:'t2',message:'둘'});
 const before=next.seen.of('route').length;next.agy.servedBy('Copilot 경유');assert.equal(next.seen.of('route').length,before);
});

test('the Pi session is told about the runs AGY answered before it, once, the next time it takes a run',async()=>{
 const h=harness([answered('초안입니다.'),answered('둘째 답입니다.')]);
 await h.agy.run({runId:'r1',taskId:'t1',message:'초안 작성'});await h.agy.run({runId:'r2',taskId:'t2',message:'둘째 작업'});
 const followUp=await h.agy.run({runId:'r3',taskId:'t2',continuation:true,message:'[user] 표를 더해 주세요\n\nContinue the assigned task'});
 assert.match(followUp.message,/Its instruction was:\n초안 작성\n\nIts final answer was:\n초안입니다\./);assert.match(followUp.message,/Its instruction was:\n둘째 작업\n\nIts final answer was:\n둘째 답입니다\./);assert.ok(followUp.message.endsWith('Instruction:\n[user] 표를 더해 주세요\n\nContinue the assigned task'));
 assert.equal(h.calls.length,2,'the follow-up itself did not go to AGY');assert.equal(h.seen.of('route').length,2);
 // Pi 세션이 그 지시를 받기 전에 실패했으면 다음 지시에 다시 붙는다. 받은 뒤에는 붙지 않는다.
 assert.match((await h.agy.run({runId:'r4',message:'다시'})).message,/Its instruction was:\n초안 작성/);
 h.agy.delivered();
 assert.deepEqual(await h.agy.run({runId:'r5',message:'손으로 한 번 더'}),{message:'손으로 한 번 더'},'already told');
});

test('a cancelled run ends as cancelled and is not handed on, and the request is recorded only when AGY is really started',async()=>{
 let release;const h=harness([input=>new Promise(resolve=>{input.signal.addEventListener('abort',()=>resolve({status:'failed',message:'취소했습니다.'}));release=resolve;})]);
 const pending=h.agy.run({runId:'r1',taskId:'t1',message:'작업'});
 await new Promise(resolve=>setImmediate(resolve));assert.equal(h.agy.active,true);
 h.cancel();await h.agy.abort();
 assert.deepEqual(await pending,{completion:{type:'cancelled',data:{}}});assert.equal(h.agy.active,false);assert.deepEqual(h.seen.of('route'),[]);assert.ok(release);
 await h.agy.abort();
 // 가짜 tryAgyFirst는 run을 부르지 않았으므로 요청 기록도 없다. run을 부르면 그때 한 번 남는다.
 assert.equal(h.records.length,0);
 const started=[],seen=collect();
 const agy=createAgyFirst({enabled:true,exe:()=>'agy.exe',runtimeDir:'runtime',provider:'google-vertex',model:'gemini-4-neon',thinking:'medium',cwd:'C:\\p',connectionLabel:'Gemini 연결',emit:seen.emit,record:input=>started.push(input),tryFirst:async input=>input.run({exe:input.exe,model:'gemini-4-neon-medium',prompt:input.prompt,cwd:input.cwd}),runTurn:async()=>answered('답'),refreshUsage:()=>{}});
 assert.equal((await agy.run({runId:'r1',taskId:'t1',message:'작업'})).completion.type,'run_finished');
 assert.deepEqual(started.map(input=>[input.model,input.prompt]),[['gemini-4-neon-medium',AGY_PREFACE+'\n\n작업']]);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {Workers} from '../src/workers.mjs';

function fixture(t){
 const worker={id:'worker',projectId:'project',role:'main',runId:'current',status:'running',output:'current output',editingFile:'current.txt',retry:{status:'waiting',attempt:1,runId:'current'}};
 const events=[],sent=[],rejections=[];let saves=0;
 const store={state:{workers:[worker]},save(){saves++;},event(type,data){events.push({type,...structuredClone(data)});}};
 const workers=new Workers({store,library:{},artifacts:{register(){throw Error('Unexpected artifact registration');}},runtimeDir:'.'});
 const state={external:true,transport:{send(message){sent.push(message);}},reject:error=>rejections.push(error),toolPaths:new Map([['active-tool','current.txt']]),cancelTimer:setTimeout(()=>{},10000)};
 state.cancelTimer.unref();t.after(()=>clearTimeout(state.cancelTimer));workers.children.set(worker.id,state);
 return {worker,workers,state,events,sent,rejections,get saves(){return saves;}};
}

for(const type of ['run_finished','run_failed','cancelled','run_started','output','usage','progress','tool_end']){
 test(`stale ${type} cannot mutate current worker, retry, tools or cancel timer`,t=>{
  const f=fixture(t),before=structuredClone(f.worker),timer=f.state.cancelTimer;
  f.workers.applyExecutionEvent(f.worker,f.state,{type,runId:'previous',text:'old text',delta:'old delta',error:'old error',toolCallId:'active-tool',phase:'retry',retry:{status:'exhausted'},usage:{input:99}});
  assert.deepEqual(f.worker,before);assert.equal(f.state.cancelTimer,timer);assert.equal(timer._destroyed,false);assert.equal(f.state.toolPaths.get('active-tool'),'current.txt');assert.equal(f.rejections.length,0);assert.equal(f.saves,0);
  assert.equal(f.events.length,1);assert.equal(f.events[0].type,'stale_worker_event');
 });
}

test('standalone summary retry persists without borrowing completed run and clears without changing completion',t=>{
 const f=fixture(t);Object.assign(f.worker,{status:'completed',retry:null,finishedAt:'2026-11-03T00:00:00Z'});
 const before={status:f.worker.status,runId:f.worker.runId,output:f.worker.output,finishedAt:f.worker.finishedAt};
 const retry={operationId:'summary-1',source:'compaction',status:'waiting',attempt:1,maxAttempts:3,delayMs:2000,nextAttemptAt:'2026-11-03T00:00:02Z',errorMessage:'429'};
 f.workers.applyExecutionEvent(f.worker,f.state,{type:'progress',phase:'retry',standalone:true,retry});
 assert.equal(f.worker.retry.operationId,'summary-1');assert.equal(f.worker.retry.standalone,true);assert.equal(f.worker.retry.runId,undefined);assert.ok(f.saves>0);
 f.workers.applyExecutionEvent(f.worker,f.state,{type:'progress',phase:'retry',standalone:true,retry:{...retry,status:'requesting'}});assert.equal(f.worker.retry.status,'requesting');
 f.workers.applyExecutionEvent(f.worker,f.state,{type:'progress',phase:'retry',standalone:true,retry:{...retry,status:'cancelled',nextAttemptAt:null}});assert.equal(f.worker.retry,null);
 for(const [key,value]of Object.entries(before))assert.equal(f.worker[key],value);
});

test('standalone cancellation rejects old operation ID and forwards current retry identity',async t=>{
 const f=fixture(t);Object.assign(f.worker,{status:'completed',retry:{standalone:true,operationId:'summary-new',status:'waiting'}});
 await assert.rejects(f.workers.cancel(f.worker.id,{retryId:'summary-old'}),error=>error.status===409);assert.equal(f.sent.length,0);assert.equal(f.worker.status,'completed');
 await f.workers.cancel(f.worker.id,{retryId:'summary-new'});assert.equal(f.sent.length,1);assert.equal(f.sent[0].type,'cancel');assert.equal(f.sent[0].retryId,'summary-new');assert.equal(f.sent[0].runId,undefined);
});

for(const status of ['succeeded','cancelled','exhausted']){
 test(`terminal standalone ${status} cannot be cancelled using expired operation ID`,async t=>{
  const f=fixture(t);f.worker.retry={standalone:true,operationId:'summary-old',status};
  await assert.rejects(f.workers.cancel(f.worker.id,{retryId:'summary-old'}),error=>error.status===409);assert.equal(f.sent.length,0);
 });
}

test('ordinary cancellation rejects stale run and forwards matching run ID without sticking external stopping state',async t=>{
 const f=fixture(t);await assert.rejects(f.workers.cancel(f.worker.id,{runId:'previous'}),error=>error.status===409);assert.equal(f.sent.length,0);
 await f.workers.cancel(f.worker.id,{runId:'current'});assert.equal(f.sent[0].runId,'current');assert.equal(f.sent[0].retryId,undefined);
 assert.equal(f.state.stopping,undefined,'external Pi connection must not retain stopping=true');
 // 포크된 자식 워커라도 단독 압축(retryId) 취소는 프로세스 종료용 stopping을 켜지 않고, 본 실행 취소에서만 켠다.
 const forked=fixture(t);forked.state.external=false;forked.state.transport.forceStop=()=>{};
 Object.assign(forked.worker,{status:'completed',retry:{standalone:true,operationId:'compact-only',status:'waiting'}});
 await forked.workers.cancel(forked.worker.id,{retryId:'compact-only'});
 assert.equal(forked.state.stopping,undefined);
 Object.assign(forked.worker,{status:'running',retry:null});
 await forked.workers.cancel(forked.worker.id,{runId:'current'});
 assert.equal(forked.state.stopping,true);clearTimeout(forked.state.cancelTimer);
});

test('pacing cancellation uses standalone identity and rejects stale progress without reviving old run',async t=>{
 const f=fixture(t);Object.assign(f.worker,{status:'completed',retry:null,pacing:null});
 const pacing={status:'waiting',operationId:'compact-2',nextAttemptAt:new Date(Date.now()+2000).toISOString()};
 const event={type:'progress',phase:'pacing',standalone:true,pacing};
 f.workers.applyExecutionEvent(f.worker,f.state,event);
 assert.equal(f.worker.status,'completed');assert.equal(f.worker.pacing.runId,undefined);
 await assert.rejects(f.workers.cancel(f.worker.id,{retryId:'compact-1'}),error=>error.status===409);
 f.workers.applyExecutionEvent(f.worker,f.state,{...event,pacing:{...pacing,operationId:'compact-1',status:'cancelled'}});
 assert.equal(f.worker.pacing.operationId,'compact-2');
 await f.workers.cancel(f.worker.id,{retryId:'compact-2'});
 assert.deepEqual(f.sent,[{type:'cancel',retryId:'compact-2'}]);assert.equal(f.worker.status,'completed');
 f.workers.applyExecutionEvent(f.worker,f.state,{...event,pacing:{...pacing,status:'cancelled'}});
 assert.equal(f.worker.pacing,null);
 f.workers.applyExecutionEvent(f.worker,f.state,event);
 assert.equal(f.worker.pacing,null);
 await assert.rejects(f.workers.cancel(f.worker.id,{retryId:'compact-2'}),error=>error.status===409);
});
test('normal pacing guards stale runs, clears on run start and termination',t=>{
 const f=fixture(t),pacing={status:'waiting',delayMs:1000};
 f.workers.applyExecutionEvent(f.worker,f.state,{type:'progress',phase:'pacing',runId:'previous',pacing});assert.equal(f.worker.pacing,undefined);
 f.workers.applyExecutionEvent(f.worker,f.state,{type:'progress',phase:'pacing',runId:'current',pacing});assert.equal(f.worker.pacing.runId,'current');
 f.workers.applyExecutionEvent(f.worker,f.state,{type:'run_started',runId:'current'});assert.equal(f.worker.pacing,null);
 f.workers.applyExecutionEvent(f.worker,f.state,{type:'progress',phase:'pacing',runId:'current',pacing});
 f.workers.applyExecutionEvent(f.worker,f.state,{type:'run_finished',runId:'current'});assert.equal(f.worker.pacing,null);
 f.workers.applyExecutionEvent(f.worker,f.state,{type:'progress',phase:'pacing',runId:'current',pacing});assert.equal(f.worker.pacing,null);
});

test('finished standalone pacing clears without changing completed run',t=>{
 const f=fixture(t);Object.assign(f.worker,{status:'completed',retry:null,pacing:null});
 const pacing={status:'waiting',operationId:'compact-success'};
 f.workers.applyExecutionEvent(f.worker,f.state,{type:'progress',phase:'pacing',standalone:true,pacing});
 f.workers.applyExecutionEvent(f.worker,f.state,{type:'progress',phase:'pacing',standalone:true,pacing:{...pacing,status:'finished'}});
 assert.equal(f.worker.pacing,null);assert.equal(f.worker.status,'completed');assert.equal(f.worker.runId,'current');
});

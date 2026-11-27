import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {Store} from './fixtures/closing-store.mjs';
import {buildPrompt} from '../src/prompt.mjs';

test('history replay stays within its byte limit and pages the complete UTF-8 archive without gaps',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-history-perf-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const store=new Store(root);const expected=[];
 for(let i=0;i<3000;i++){const event=store.event('output',{workerId:i%2?'worker-a':'worker-b',projectId:'project',text:'한글🧪'.repeat(40)+i});if(i%2)expected.push(event.seq);}
 const recovered=new Store(root);assert.equal(recovered.seq,3000);assert.equal(recovered.history().length,2500);
 let beforeSeq=Infinity,found=[];do{const page=recovered.historyPage({workerId:'worker-a',beforeSeq,limit:37,maxBytes:8192});assert.ok(page.events.length<=37);assert.ok(page.bytes<=8192);found.unshift(...page.events.map(e=>e.seq));beforeSeq=page.nextBeforeSeq;if(!page.hasMore)break;}while(true);
 assert.deepEqual(found,expected);assert.equal(store.db.stats().events,3000);
});
test('cached worker events retain historical snapshots instead of a growing live worker object',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-history-snapshot-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));const store=new Store(root),worker={id:'w',output:'first'};
 store.event('worker_status',{worker});worker.output='new output';const [saved]=store.history();assert.equal(saved.worker.output,'first');assert.notEqual(saved.worker,worker);
});
test('debug logs and runtime file proliferation never change the model folder-index prompt',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-log-context-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));fs.writeFileSync(path.join(root,'project.txt'),'task');const options={libraryRoot:root,project:{name:'Task',path:root},worker:{id:'w',name:'Main',role:'main'},peers:[],indexSkip:['runtime-records']};
 const before=buildPrompt(options),dir=path.join(root,'runtime-records','debug');fs.mkdirSync(dir,{recursive:true});for(let i=0;i<1500;i++)fs.writeFileSync(path.join(dir,i+'.jsonl'),'LOG_SENTINEL_NEVER_MODEL_INPUT');
 assert.equal(buildPrompt(options),before);
});

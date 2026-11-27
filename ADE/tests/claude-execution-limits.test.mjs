import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {runClaude,nativeExecutionEnvironment} from '../src/claude-runtime.mjs';
import {longOperationFetch} from '../src/long-operation-http.mjs';

test('native Claude disables MCP idle cutoff and a cancelled bridge request stops only that tool',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-claude-duration-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 let child,config,startTool,stopTool;const started=new Promise(resolve=>startTool=resolve),stopped=new Promise(resolve=>stopTool=resolve);
 const tool={name:'slow_operation',description:'Fixture',parameters:{type:'object',properties:{}},execute:(_id,_args,signal)=>new Promise((_resolve,reject)=>{startTool();signal.addEventListener('abort',()=>{stopTool();reject(Object.assign(Error('Cancelled'),{name:'AbortError'}));},{once:true});})};
 const spawnProcess=(_exe,args,options)=>{config=options;assert.ok(!args.includes('--max-turns'));assert.ok(!args.includes('--max-budget-usd'));child=new EventEmitter();Object.assign(child,{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),exitCode:0,killed:false});return child;};
 const running=runClaude({worker:{id:'fixture',model:'claude-opus-5-5'},project:{path:root},runtimeDir:root,promptText:'fixture',message:'fixture',tools:[tool],spawnProcess});
 while(!config)await new Promise(resolve=>setImmediate(resolve));assert.equal(config.env.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT,'0');
 const controller=new AbortController(),headers={authorization:'Bearer '+config.env.ADE_CLAUDE_TOOL_TOKEN,'content-type':'application/json'};const request=longOperationFetch(config.env.ADE_CLAUDE_TOOL_URL,{method:'POST',headers,body:JSON.stringify({id:'call-1',method:'tools/call',params:{name:'slow_operation',arguments:{}}}),signal:controller.signal});
 const rejected=assert.rejects(request,{name:'AbortError'});await started;controller.abort();await rejected;
 await (await longOperationFetch(config.env.ADE_CLAUDE_TOOL_URL,{method:'POST',headers,body:JSON.stringify({method:'notifications/cancelled',params:{requestId:'call-1'}})})).json();await stopped;
 child.stdout.write(JSON.stringify({type:'result',is_error:false,result:'native session continues',session_id:'33333333-3333-3333-3333-333333333333'})+'\n');
 assert.equal((await running).text,'native session continues');
});

test('native policy uses model output capacity and disables supported idle watchdogs',()=>{
 const env=nativeExecutionEnvironment({model:'claude-opus-5-5'},{});assert.equal(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS,'128000');
 for(const name of ['CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT','API_FORCE_IDLE_TIMEOUT','CLAUDE_ENABLE_BYTE_WATCHDOG','CLAUDE_ENABLE_STREAM_WATCHDOG'])assert.equal(env[name],'0');
 assert.equal(env.API_TIMEOUT_MS,'2147483647');assert.equal(env.MCP_TOOL_TIMEOUT,'2147483647');assert.equal(env.CLAUDE_CODE_MAX_TURNS,undefined);
});

test('native output limit never becomes successful completion and partial stream remains recorded',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-claude-length-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));const events=[];
 const spawnProcess=()=>{const child=new EventEmitter();Object.assign(child,{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),exitCode:0,killed:false});queueMicrotask(()=>{for(const event of [{type:'stream_event',event:{delta:{type:'text_delta',text:'preserved partial'}}},{type:'stream_event',event:{delta:{stop_reason:'max_tokens'}}},{type:'result',is_error:false,result:'preserved partial',session_id:'33333333-3333-3333-3333-333333333333'}])child.stdout.write(JSON.stringify(event)+'\n');});return child;};
 await assert.rejects(runClaude({worker:{id:'fixture',model:'claude-opus-5-5'},project:{path:root},runtimeDir:root,promptText:'fixture',message:'fixture',spawnProcess,onEvent:e=>events.push(e)}),/output limit reached/);
 assert.ok(events.some(e=>e.type==='output'&&e.delta==='preserved partial'));assert.ok(events.some(e=>e.type==='usage'&&e.stopReason==='length'));
});

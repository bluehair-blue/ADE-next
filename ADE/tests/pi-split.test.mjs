import test from 'node:test';
import assert from 'node:assert/strict';
import {installSplitCommand} from '../src/pi-split.mjs';

test('split forwards live selection without old conversation or project, prevents concurrent duplicate launch',async()=>{
 let command,release;const calls=[],notes=[];
 installSplitCommand({registerCommand:(name,c)=>{assert.equal(name,'split');command=c;}},{getSession:()=>({thinkingLevel:'high'}),openSplit:async spec=>{calls.push(spec);await new Promise(r=>release=r);return {status:'ready'};}});
 const ctx={model:{provider:'google-vertex',id:'gemini-4-argon'},ui:{notify:(...args)=>notes.push(args)}};
 assert.deepEqual(command.getArgumentCompletions('d').map(i=>i.value),['down']);
 const launching=command.handler('down',ctx);await command.handler('right',ctx);assert.equal(calls.length,1);release();await launching;
 assert.equal(calls[0].provider,'gemini');assert.equal(calls[0].model,'gemini-4-argon');assert.equal(calls[0].thinkingLevel,'high');assert.equal(calls[0].layout,'down');assert.equal(calls[0].projectId,undefined);assert.equal(calls[0].instruction,undefined);assert.ok(notes.some(([n])=>n.includes('중복')));
});

test('split selector cancellation, invalid argument and uncertain launch never retry',async()=>{
 let command,calls=0;const notes=[];
 installSplitCommand({registerCommand:(_,c)=>command=c},{getSession:()=>({}),openSplit:async()=>{calls++;throw Error('network');}});
 const ctx={ui:{select:async()=>undefined,notify:text=>notes.push(text)}};
 await command.handler('',ctx);await command.handler('wrong',ctx);assert.equal(calls,0);await command.handler('tab',ctx);assert.equal(calls,1);assert.match(notes.at(-1),/자동 재실행하지 않았습니다/);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import {ModelRuntime} from '@earendil-works/pi-coding-agent';
import {InMemoryCredentialStore} from '@earendil-works/pi-ai';
import {subscriptionProviders,terminalInteraction,MANUAL_CODE_HELP} from '../src/login.mjs';

test('subscription login lists the Pi providers that take a subscription login',async()=>{
 const modelRuntime=await ModelRuntime.create({credentials:new InMemoryCredentialStore(),modelsPath:null,refreshOnCreate:false,allowModelNetwork:false});
 const ids=subscriptionProviders(modelRuntime).map(choice=>choice.id);
 for(const id of ['anthropic','openai-codex','github-copilot'])assert.ok(ids.includes(id),id);
 assert.equal(ids.includes('groq'),false,'API-key-only providers are left to settings/.env');
});

test('the terminal answers Pi prompts: a select returns the option id, text returns the trimmed line, and events are shown',async()=>{
 const answers=['9','2','  code-123  '],shown=[];
 const rl={question:async()=>answers.shift()};
 const interaction=terminalInteraction(rl,text=>shown.push(text));
 assert.equal(await interaction.prompt({type:'select',message:'Plan',options:[{id:'pro',label:'Pro'},{id:'max',label:'Max'}]}),'max');
 assert.ok(shown.includes('목록의 번호를 입력하세요.'));
 assert.equal(await interaction.prompt({type:'manual_code',message:'Code'}),'code-123');
 interaction.notify({type:'auth_url',url:'https://example.test/login'});interaction.notify({type:'device_code',userCode:'AB-12',verificationUri:'https://example.test/device'});
 assert.ok(shown.some(line=>line.includes('https://example.test/login')));assert.ok(shown.some(line=>line.includes('AB-12')));
});

test('when Pi falls back to a pasted address the terminal says how to paste it, and Pi can withdraw the question',async()=>{
 const shown=[],seen=[];
 const rl={question:async(query,options)=>{seen.push(options);return 'http://localhost:1455/auth/callback?code=c&state=s';}};
 const withdraw=new AbortController();
 assert.equal(await terminalInteraction(rl,text=>shown.push(text)).prompt({type:'manual_code',message:'Paste',placeholder:'http://localhost:1455/auth/callback',signal:withdraw.signal}),'http://localhost:1455/auth/callback?code=c&state=s');
 assert.deepEqual(shown,[MANUAL_CODE_HELP]);assert.match(MANUAL_CODE_HELP,/주소창의 주소 전체/);
 assert.equal(seen[0].signal.aborted,false);withdraw.abort();assert.equal(seen[0].signal.aborted,true);
});

test('a real readline question ends when Pi aborts it after the browser finished the login',async()=>{
 const {PassThrough}=await import('node:stream'),readline=await import('node:readline/promises');
 const input=new PassThrough(),output=new PassThrough(),rl=readline.createInterface({input,output});
 const controller=new AbortController(),asked=terminalInteraction(rl,()=>{}).prompt({type:'manual_code',message:'Paste',signal:controller.signal});
 controller.abort();
 await assert.rejects(asked,{name:'AbortError'});rl.close();
});

test('closing the terminal ends a pending question even when Pi has not withdrawn it',async()=>{
 const {PassThrough}=await import('node:stream'),readline=await import('node:readline/promises');
 const rl=readline.createInterface({input:new PassThrough(),output:new PassThrough()}),stop=new AbortController();
 rl.once('close',()=>stop.abort());
 const asked=terminalInteraction(rl,()=>{},stop.signal).prompt({type:'manual_code',message:'Paste',signal:new AbortController().signal});
 rl.close();
 await assert.rejects(asked,{name:'AbortError'});
});

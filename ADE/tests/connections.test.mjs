import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {defaultSelection,requireSelection,NO_CONNECTION,consultSeats,claudeExecutable,providerOf,transportOf} from '../src/connections.mjs';
import {discoverProviders,piDefaultModels,autoModel} from '../src/model-runtime.mjs';
import {retrySettingsFor,AUTO_RETRY_SETTINGS} from '../src/auto-retry.mjs';

// 검사 설정(tests/fixtures/settings)의 연결: gpt, gemini, claude, copilot. defaults.main은 gpt, worker는 gpt·medium, consult는 gpt, gemini, claude.

test('the connection list in the settings is what discovery reports, in its order and with its labels',async t=>{
 const runtimeDir=fs.mkdtempSync(path.join(os.tmpdir(),'ade-connections-'));t.after(()=>fs.rmSync(runtimeDir,{recursive:true,force:true}));
 const connections=[{id:'local',label:'Local',provider:'ollama',model:'qwen',transport:'pi'},{id:'cli',label:'Claude Code',provider:'anthropic',model:null,transport:'claude-cli'}];
 const found=await discoverProviders({runtimeDir,connections});
 assert.deepEqual(found.map(({id,label,provider,model,transport})=>({id,label,provider,model,transport})),[{id:'local',label:'Local',provider:'ollama',model:'qwen',transport:'pi-provider-api'},{id:'cli',label:'Claude Code',provider:'anthropic',model:null,transport:'official-claude-cli'}]);
 assert.equal(found[0].available,false);assert.equal(found[0].status,'missing_auth');
});

test('with an empty connection list a key alone makes a connection with the chat model Pi picks for that provider',async t=>{
 const runtimeDir=fs.mkdtempSync(path.join(os.tmpdir(),'ade-auto-'));const before=process.env.GEMINI_API_KEY;
 t.after(()=>{fs.rmSync(runtimeDir,{recursive:true,force:true});if(before===undefined)delete process.env.GEMINI_API_KEY;else process.env.GEMINI_API_KEY=before;});
 process.env.GEMINI_API_KEY='fixture-key-not-real';
 const google=(await discoverProviders({runtimeDir,connections:[]})).find(found=>found.provider==='google');
 assert.equal(google.available,true);
 assert.equal(google.model,(await piDefaultModels()).google,'not the newest-looking ID such as a deep-research model');
 assert.ok(google.model);
 // 목록에 적었지만 model을 뺀 연결도 같은 모델로 채운다.
 const named=(await discoverProviders({runtimeDir,connections:[{id:'studio',label:'Studio',provider:'google'}]}))[0];
 assert.equal(named.model,google.model);
 const models=[{id:'chat-2'},{id:'special-9'}];
 assert.equal(autoModel('p',models,{p:'chat-2'}),'chat-2');assert.equal(autoModel('p',models,{p:'gone'}),'special-9');assert.equal(autoModel('q',models),'special-9');
});

test('defaults come from the settings while that connection exists, otherwise from the first connected one',()=>{
 const listed=[{id:'gpt',available:false},{id:'gemini',available:true}];
 assert.deepEqual(defaultSelection('worker',listed),{connection:'gpt',thinkingLevel:'medium'});
 assert.deepEqual(defaultSelection('worker',[{id:'other',available:false},{id:'second',available:true}]),{connection:'second'});
 assert.deepEqual(defaultSelection('main',[{id:'only',available:false}]),{connection:'only'});
 assert.equal(defaultSelection('main',[]),null);
 assert.deepEqual(defaultSelection('main'),{connection:'gpt'});
});

test('consultation seats follow defaults.consult and never include the director',()=>{
 const ids=(director,providers)=>consultSeats(director,providers).map(seat=>seat.connection);
 assert.deepEqual(ids('gpt'),['gemini','claude']);
 assert.deepEqual(ids('gemini'),['gpt','claude']);
 assert.deepEqual(ids('claude'),['gpt','gemini']);
 assert.deepEqual(ids('copilot'),['gpt','gemini']);
 assert.deepEqual(ids('gpt',[{id:'gpt'},{id:'claude'}]),['claude']);
});

test('provider rules follow the Pi provider of a connection, not its name',()=>{
 assert.equal(providerOf('gemini'),'google-vertex');assert.equal(providerOf('google'),'google');
 assert.notEqual(retrySettingsFor('gemini'),AUTO_RETRY_SETTINGS);assert.notEqual(retrySettingsFor('google'),AUTO_RETRY_SETTINGS);
 assert.equal(retrySettingsFor('gpt'),AUTO_RETRY_SETTINGS);
 assert.equal(transportOf({transport:'claude-cli'}),'official-claude-cli');assert.equal(transportOf({transport:'pi'}),'pi-provider-api');
});

test('Claude Code is found from the variable, the settings, the installer folder or PATH',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ade-claude-exe-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const name=process.platform==='win32'?'claude.exe':'claude';fs.writeFileSync(path.join(dir,name),'');
 assert.equal(claudeExecutable({env:{ADE_CLAUDE_EXE:path.join(dir,name),PATH:''}}),path.join(dir,name));
 assert.equal(claudeExecutable({env:{PATH:''},configured:path.join(dir,name)}),path.join(dir,name));
 // 적어 둔 경로가 없으면 PATH에 Claude가 있어도 없음이다.
 assert.equal(claudeExecutable({env:{ADE_CLAUDE_EXE:path.join(dir,'missing.exe'),PATH:dir}}),null);
 assert.equal(claudeExecutable({env:{PATH:dir},configured:path.join(dir,'missing.exe')}),null);
 assert.equal(claudeExecutable({env:{PATH:dir},configured:dir}),null,'a folder is not the program');
 const fromPath=claudeExecutable({env:{PATH:dir},configured:''});
 assert.ok(fromPath===path.join(dir,name)||fromPath===path.join(os.homedir(),'.local','bin',name),fromPath);
});

test('with no connection the things that need one stop and say what is missing',()=>{
 assert.equal(defaultSelection('main',[]),null);
 assert.throws(()=>requireSelection('main',[]),error=>error.message===NO_CONNECTION&&error.status===409);
 assert.deepEqual(requireSelection('worker',[{id:'one',available:true}]),{connection:'one'});
});

test('Pi main never falls back to a connection that runs Claude Code',()=>{
 const listed=[{id:'cli',available:true,transport:'official-claude-cli'},{id:'api',available:false,transport:'pi-provider-api'}];
 assert.deepEqual(defaultSelection('main',listed),{connection:'api'});
 assert.deepEqual(defaultSelection('worker',[{id:'cli',available:true,transport:'official-claude-cli'}]),{connection:'cli'});
});

test('consultation seats skip duplicates and the director and fill a missing seat from the list',()=>{
 assert.deepEqual(consultSeats('gpt',[{id:'gpt'},{id:'gemini'},{id:'copilot'}]).map(seat=>seat.connection),['gemini','copilot']);
 assert.deepEqual(consultSeats('gemini',[{id:'gemini'}]),[]);
});

// 환경변수의 API 키만 있는 연결도 Pi가 인증을 찾으므로 켜짐이다. 설정에 연결 목록이 없으면 그 공급자가 연결로 나온다.
test('a connection made only from an API key in the environment is connected, and an empty list shows what Pi found',async t=>{
 const runtimeDir=fs.mkdtempSync(path.join(os.tmpdir(),'ade-connections-env-'));t.after(()=>fs.rmSync(runtimeDir,{recursive:true,force:true}));
 const prior=process.env.GROQ_API_KEY;process.env.GROQ_API_KEY='fixture-key-not-real';t.after(()=>{if(prior===undefined)delete process.env.GROQ_API_KEY;else process.env.GROQ_API_KEY=prior;});
 const [listed]=await discoverProviders({runtimeDir,connections:[{id:'fast',label:'Fast',provider:'groq',model:null,transport:'pi'}]});
 assert.equal(listed.available,true);assert.equal(listed.status,'configured');assert.equal(listed.authSource,'pi_configured');
 const found=await discoverProviders({runtimeDir,connections:[]});
 const groq=found.find(connection=>connection.id==='groq');
 assert.ok(groq,'groq appears as a connection');assert.equal(groq.provider,'groq');assert.equal(groq.available,true);assert.equal(typeof groq.model,'string');
});

test('connection files are read from settings/ first and from the runtime otherwise',async t=>{
 const {execFile}=await import('node:child_process'),{promisify}=await import('node:util');
 const settings=fs.mkdtempSync(path.join(os.tmpdir(),'ade-conn-files-')),runtime=path.join(settings,'rt');t.after(()=>fs.rmSync(settings,{recursive:true,force:true}));
 fs.mkdirSync(runtime);fs.writeFileSync(path.join(runtime,'vertex-endpoint.json'),'{"location":"us-east5"}');
 const code="const {readVertexLocation}=await import('./src/vertex-location.mjs');const {egressHubFile}=await import('./src/egress-hub.mjs');const {routesFile}=await import('./src/vertex-routes.mjs');process.stdout.write(JSON.stringify({location:readVertexLocation({runtimeDir:process.argv[1]}),hub:egressHubFile(process.argv[1]),routes:routesFile(process.argv[1]),other:egressHubFile(process.argv[1]+'-other')}))";
 const read=async()=>JSON.parse((await promisify(execFile)(process.execPath,['--input-type=module','-e',code,runtime],{cwd:path.resolve(import.meta.dirname,'..'),env:{...process.env,CODEXNEXT_SETTINGS_DIR:settings,ADE_RUNTIME_DIR:runtime,GOOGLE_CLOUD_LOCATION:''},windowsHide:true})).stdout);
 assert.deepEqual(await read(),{location:'us-east5',hub:path.join(runtime,'egress-hub.json'),routes:path.join(runtime,'vertex-routes.json'),other:path.join(runtime+'-other','egress-hub.json')});
 fs.writeFileSync(path.join(settings,'vertex-endpoint.json'),'{"location":"europe-west4"}');fs.writeFileSync(path.join(settings,'egress-hub.json'),'{}');fs.writeFileSync(path.join(settings,'vertex-routes.json'),'{}');
 // 다른 런타임을 넘기면(검사의 임시 런타임 등) settings/를 보지 않는다.
 assert.deepEqual(await read(),{location:'europe-west4',hub:path.join(settings,'egress-hub.json'),routes:path.join(settings,'vertex-routes.json'),other:path.join(runtime+'-other','egress-hub.json')});
});

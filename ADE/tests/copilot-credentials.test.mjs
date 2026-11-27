// GitHub Copilot 연결: Pi의 /login이 받은 자격증명을 ADE가 런타임 폴더에 두고, Copilot 모델을 고른 선택이 서버를 오가도 같은 공급자로 풀리는지.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {SharedCredentialStore,createRuntime,discoverProviders,listProviderModels,ownedAuthFile,workerSelection} from '../src/model-runtime.mjs';
import {createApp} from '../src/server.mjs';
import {connectPiMonitor} from '../src/pi-monitor-client.mjs';
import {createPiHost} from '../src/pi-host.mjs';
import {fixtureProjects} from './fixtures/workspace.mjs';

const tempRuntime=t=>{const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ade-copilot-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;};
// 실제 토큰이 아니다. Pi는 access의 proxy-ep로 요청 주소를 정하고, availableModelIds로 계정에서 열린 모델만 남긴다.
const login=(models=['gpt-6-sol','claude-opus-5.5'])=>({type:'oauth',refresh:'fake-github-token',access:'tid=fake;exp=1;proxy-ep=proxy.individual.githubcopilot.com',expires:Date.now()+3600_000,availableModelIds:models});

test('a Copilot login is saved in the runtime folder, read back by another store, and removed on logout',async t=>{
 const root=tempRuntime(t),store=new SharedCredentialStore({runtimeDir:root});
 assert.equal(await store.read('github-copilot'),undefined);
 assert.ok(!fs.existsSync(ownedAuthFile(root)),'reading does not create the file');
 const saved=login();
 assert.deepEqual(await store.modify('github-copilot',async current=>{assert.equal(current,undefined);return saved;}),saved);
 assert.equal(JSON.parse(fs.readFileSync(ownedAuthFile(root),'utf8'))['github-copilot'].refresh,'fake-github-token');
 // 서버, Pi 콘솔, 워커는 서로 다른 프로세스에서 같은 파일을 읽는다.
 const other=new SharedCredentialStore({runtimeDir:root});
 assert.equal((await other.read('github-copilot')).access,login().access);
 assert.ok((await other.list()).some(row=>row.providerId==='github-copilot'&&row.type==='oauth'));
 // 갱신할 것이 없다고 답하면(undefined) 저장된 값을 그대로 둔다.
 assert.equal((await other.modify('github-copilot',async()=>undefined)).refresh,'fake-github-token');
 await store.delete('github-copilot');
 assert.equal(await other.read('github-copilot'),undefined);
 assert.deepEqual(fs.readdirSync(root),['pi-auth.json'],'no temp file is left behind');
});

test('overlapping writes run one after another, each seeing the previous result',async t=>{
 const store=new SharedCredentialStore({runtimeDir:tempRuntime(t)}),seen=[];
 await Promise.all([1,2,3].map(step=>store.modify('github-copilot',async current=>{seen.push(current?.step);await new Promise(resolve=>setTimeout(resolve,5));return {...login(),step};})));
 assert.deepEqual(seen,[undefined,1,2]);
 assert.equal((await store.read('github-copilot')).step,3);
});

// Pi의 /login이 받은 로그인은 공급자를 가리지 않고 ADE가 런타임의 pi-auth.json에 두고 갱신하며 지운다.
test('every login made through Pi is kept, refreshed and removed by ADE in the runtime',async t=>{
 const root=tempRuntime(t),store=new SharedCredentialStore({runtimeDir:root});
 for(const provider of ['openai-codex','anthropic','google-vertex'])await store.modify(provider,async()=>login());
 assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(ownedAuthFile(root),'utf8'))).sort(),['anthropic','google-vertex','openai-codex']);
 for(const provider of ['openai-codex','anthropic'])assert.equal(store.ownsLogin(provider),true);
 await store.delete('anthropic');
 assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(ownedAuthFile(root),'utf8'))).sort(),['google-vertex','openai-codex']);
});

test('with a saved login Pi offers the Copilot models the account has, and requests go to the account endpoint',async t=>{
 const root=tempRuntime(t);
 const before=await createRuntime({runtimeDir:root});
 try{assert.equal((await before.modelRuntime.getAvailable()).filter(model=>model.provider==='github-copilot').length,0);}finally{before.close();}
 await new SharedCredentialStore({runtimeDir:root}).modify('github-copilot',async()=>login());
 const runtime=await createRuntime({runtimeDir:root});
 try{
  const offered=(await runtime.modelRuntime.getAvailable()).filter(model=>model.provider==='github-copilot').map(model=>model.id).sort();
  assert.deepEqual(offered,['claude-opus-5.5','gpt-6-sol']);
  const resolved=await runtime.modelRuntime.getAuth(runtime.getModel('github-copilot','gpt-6-sol'));
  assert.equal(resolved.source,'OAuth');assert.equal(resolved.auth.baseUrl,'https://api.individual.githubcopilot.com');assert.equal(resolved.auth.apiKey,login().access);
 }finally{runtime.close();}
});

test('Pi /login for Copilot completes against a scripted GitHub and the login survives into a new runtime; /logout removes it',async t=>{
 const root=tempRuntime(t),realFetch=globalThis.fetch,called=[];t.after(()=>{globalThis.fetch=realFetch;});
 const replies={
  'POST https://github.com/login/device/code':{device_code:'device',user_code:'ABCD-1234',verification_uri:'https://github.com/login/device',interval:1,expires_in:60},
  'POST https://github.com/login/oauth/access_token':{access_token:'fake-github-token'},
  'GET https://api.github.com/copilot_internal/v2/token':{token:'tid=fake;proxy-ep=proxy.individual.githubcopilot.com',expires_at:Math.floor(Date.now()/1000)+3600},
  'GET https://api.individual.githubcopilot.com/models':{data:['gpt-6-sol','claude-opus-5.5'].map(id=>({id,model_picker_enabled:true,policy:{state:'enabled'},capabilities:{supports:{tool_calls:true}}}))},
 };
 // 대본에 없는 주소는 실패시켜 실제 GitHub로 나가는 요청이 없음을 보장한다.
 globalThis.fetch=async(input,init={})=>{const key=(init.method||'GET')+' '+String(input?.url??input);called.push(key);if(!replies[key])throw Error('unexpected request: '+key);return new Response(JSON.stringify(replies[key]),{status:200,headers:{'content-type':'application/json'}});};
 const runtime=await createRuntime({runtimeDir:root}),shown=[];
 try{
  await runtime.modelRuntime.login('github-copilot','oauth',{prompt:async()=>'',notify:event=>shown.push(event)});
  assert.equal(shown.find(event=>event.type==='device_code')?.userCode,'ABCD-1234');
  assert.deepEqual((await runtime.modelRuntime.getAvailable()).filter(model=>model.provider==='github-copilot').map(model=>model.id).sort(),['claude-opus-5.5','gpt-6-sol']);
 }finally{runtime.close();}
 assert.deepEqual([...new Set(called)].sort(),Object.keys(replies).sort());
 const stored=JSON.parse(fs.readFileSync(ownedAuthFile(root),'utf8'))['github-copilot'];
 assert.deepEqual({type:stored.type,refresh:stored.refresh,models:stored.availableModelIds},{type:'oauth',refresh:'fake-github-token',models:['gpt-6-sol','claude-opus-5.5']});
 const reopened=await createRuntime({runtimeDir:root});
 try{
  assert.equal((await reopened.modelRuntime.getAvailable()).filter(model=>model.provider==='github-copilot').length,2);
  await reopened.modelRuntime.logout('github-copilot');
  assert.equal((await reopened.modelRuntime.getAvailable()).filter(model=>model.provider==='github-copilot').length,0);
 }finally{reopened.close();}
 assert.equal(await new SharedCredentialStore({runtimeDir:root}).read('github-copilot'),undefined);
});

test('an expired Copilot token is renewed with the saved GitHub token and the new one is written back',async t=>{
 const root=tempRuntime(t),realFetch=globalThis.fetch;t.after(()=>{globalThis.fetch=realFetch;});
 await new SharedCredentialStore({runtimeDir:root}).modify('github-copilot',async()=>({...login(),access:'tid=old;proxy-ep=proxy.individual.githubcopilot.com',expires:Date.now()-1000}));
 const replies={
  'https://api.github.com/copilot_internal/v2/token':{token:'tid=new;proxy-ep=proxy.individual.githubcopilot.com',expires_at:Math.floor(Date.now()/1000)+3600},
  'https://api.individual.githubcopilot.com/models':{data:[{id:'gpt-6-sol',model_picker_enabled:true,policy:{state:'enabled'}}]},
 };
 globalThis.fetch=async(input,init={})=>{const url=String(input?.url??input);if(!replies[url])throw Error('unexpected request: '+url);if(url.includes('copilot_internal'))assert.equal(new Headers(init.headers).get('authorization'),'Bearer fake-github-token');return new Response(JSON.stringify(replies[url]),{status:200});};
 const runtime=await createRuntime({runtimeDir:root});
 try{assert.equal((await runtime.modelRuntime.getAuth(runtime.getModel('github-copilot','gpt-6-sol'))).auth.apiKey,replies['https://api.github.com/copilot_internal/v2/token'].token);}finally{runtime.close();}
 const stored=JSON.parse(fs.readFileSync(ownedAuthFile(root),'utf8'))['github-copilot'];
 assert.deepEqual({access:stored.access,refresh:stored.refresh,models:stored.availableModelIds},{access:'tid=new;proxy-ep=proxy.individual.githubcopilot.com',refresh:'fake-github-token',models:['gpt-6-sol']});
 assert.ok(stored.expires>Date.now());
});

test('a Pi console that switched to a Copilot model keeps it across /new and when the console is opened again',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-copilot-host-'));fs.mkdirSync(path.join(root,'projects','fixture'),{recursive:true});
 const runtime=path.join(root,'runtime');let app,monitor,host;
 const closeHost=async()=>{await host?.runtime.dispose();await host?.close();await monitor?.close();host=monitor=undefined;};
 t.after(async()=>{await closeHost();await app?.close();fs.rmSync(root,{recursive:true,force:true});});
 app=await createApp({projects:fixtureProjects(root),runtime,port:0});app.workers.providers=[{id:'gpt',label:'GPT',available:true,model:'gpt-6-astra'},{id:'copilot',label:'Copilot',available:true,model:'gpt-6.1-sol'}];app.workers.refresh=async()=>app.workers.providers;
 await new SharedCredentialStore({runtimeDir:runtime}).modify('github-copilot',async()=>login());
 const options={runtimeDir:runtime,server:app.url,projectId:app.library.list()[0].id,provider:'gpt'};
 const noGeneration=async args=>{const model=await createRuntime(args);model.modelRuntime.streamSimple=()=>{throw Error('No generation expected');};return model;};
 monitor=await connectPiMonitor(options);host=await createPiHost({monitor,runtimeDir:runtime,modelRuntimeFactory:noGeneration});
 assert.equal(host.runtime.session.model.provider,'openai-codex');
 const copilot=host.runtime.session.modelRuntime.getModel('github-copilot','claude-opus-5.5');
 await host.runtime.session.setModel(copilot);
 await host.runtime.newSession();
 assert.deepEqual([host.runtime.session.model.provider,host.runtime.session.model.id],['github-copilot','claude-opus-5.5']);
 // 프로젝트 전환과 다음 실행은 서버의 워커 기록(계열과 모델 ID)으로 모델을 다시 고른다.
 await closeHost();
 monitor=await connectPiMonitor({...options,provider:'copilot',model:'claude-opus-5.5'});
 assert.deepEqual([monitor.worker.provider,monitor.worker.model],['copilot','claude-opus-5.5']);
 host=await createPiHost({monitor,runtimeDir:runtime,modelRuntimeFactory:noGeneration});
 assert.deepEqual([host.runtime.session.model.provider,host.runtime.session.model.id],['github-copilot','claude-opus-5.5']);
});

test('a model keeps its provider through the worker record: by family for the four families, and written as provider/model for any other provider',async t=>{
 const runtime=await createRuntime({runtimeDir:tempRuntime(t)});
 try{
  const copilot=runtime.modelRuntime.getModel('github-copilot','claude-opus-5.5'),codex=runtime.modelRuntime.getModel('openai-codex','gpt-6-sol'),other=runtime.modelRuntime.getModels('openai')[0];
  assert.deepEqual(workerSelection(copilot,'gpt'),{provider:'copilot',model:'claude-opus-5.5'});
  assert.deepEqual(workerSelection(other,'gpt'),{provider:'gpt',model:'openai/'+other.id});
  assert.equal(runtime.getModel('gpt','openai/'+other.id).provider,'openai');
  assert.deepEqual(workerSelection(codex,'gemini'),{provider:'gpt',model:'gpt-6-sol'});
  // 같은 ID가 두 공급자에 있어도(gpt-6-sol) 적힌 공급자의 모델로 풀린다.
  const sol=workerSelection(runtime.modelRuntime.getModel('github-copilot','gpt-6-sol'),'gpt');
  assert.equal(runtime.getModel(sol.provider,sol.model).provider,'github-copilot');
  assert.equal(runtime.getModel('copilot','claude-opus-5.5').provider,'github-copilot');assert.equal(runtime.getModel('copilot').id,'gpt-6.1-sol');
  assert.equal(runtime.getModel('gpt','gpt-6-sol').provider,'openai-codex');
  assert.throws(()=>runtime.getModel('gpt','github-copilot/no-such-model'),/MODEL_NOT_IN_CATALOG/);
  assert.throws(()=>runtime.getModel('gpt','no-such-provider/gpt-6-sol'),/MODEL_NOT_IN_CATALOG/);
 }finally{runtime.close();}
});

test('Copilot is the fourth family: missing without a login, connected with one even after the short-lived token expired, and it lists only the models the account has',async t=>{
 const root=tempRuntime(t),copilotOf=async()=>(await discoverProviders({runtimeDir:root})).find(provider=>provider.id==='copilot');
 const listed=async()=>(await listProviderModels({runtimeFactory:()=>createRuntime({runtimeDir:root})})).find(provider=>provider.id==='copilot');
 assert.deepEqual({available:(await copilotOf()).available,status:(await copilotOf()).status},{available:false,status:'missing_auth'});
 assert.deepEqual((await listed()).models,[]);
 // Copilot 토큰은 30분쯤마다 만료되고 요청할 때 ADE가 갱신한다. 만료 시각으로 연결이 끊겼다고 보지 않는다.
 await new SharedCredentialStore({runtimeDir:root}).modify('github-copilot',async()=>({...login(['grok-4.7','claude-opus-5.5']),expires:Date.now()-1000}));
 const connected=await copilotOf();
 assert.deepEqual({provider:connected.provider,available:connected.available,status:connected.status,transport:connected.transport,authSource:connected.authSource},{provider:'github-copilot',available:true,status:'configured',transport:'pi-provider-api',authSource:'ade_pi_login'});
 const group=await listed();
 assert.deepEqual({label:group.label,available:group.available,models:group.models.map(model=>model.id).sort()},{label:'Copilot',available:true,models:['claude-opus-5.5','grok-4.7']});
 assert.ok(group.models.every(model=>model.thinkingLevels.length>0));
});

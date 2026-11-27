import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {buildPrompt} from '../src/prompt.mjs';
import {folderPolicy} from '../src/folder-policy.mjs';
import {execFile,fork} from 'node:child_process';
import {fileURLToPath} from 'node:url';

test('Pi and delegated worker prompts reload only the explicit folder policy',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-policy-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const file=path.join(root,'AGENTS.md');
 const options={libraryRoot:root,project:{name:'Fixture',path:root},folderPolicyFile:file};
 const write=text=>fs.writeFileSync(file,`UNRELATED_PRIVATE_INSTRUCTION\n<!-- BEGIN HUMAN FOLDER ORGANIZATION -->\n${text}\n<!-- END HUMAN FOLDER ORGANIZATION -->\nUNRELATED_TRAILER`);
 for(const role of ['main','worker']){
  const prompt=()=>buildPrompt({...options,worker:{id:'fixture',name:'Fixture',role}});
  write('Read INDEX.md for timestamps');assert.match(prompt(),/Read INDEX\.md for timestamps/);
  assert.doesNotMatch(prompt(),/UNRELATED_PRIVATE_INSTRUCTION|UNRELATED_TRAILER/);
  write('Updated folder policy');assert.match(prompt(),/Updated folder policy/);
  assert.doesNotMatch(prompt(),/Read INDEX\.md for timestamps/);
  write('Canonical current artifact; commit required; preserve refs/archive/tasks before squash');
  assert.match(prompt(),/Canonical current artifact; commit required; preserve refs\/archive\/tasks before squash/);
 }
});

test('an existing Claude worker refuses the next task after policy removal before CLI dispatch',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-policy-worker-'));
 const file=path.join(root,'AGENTS.md');
 fs.writeFileSync(file,'<!-- BEGIN HUMAN FOLDER ORGANIZATION -->Required policy<!-- END HUMAN FOLDER ORGANIZATION -->');
 const env={...process.env};delete env.ANTHROPIC_API_KEY;
 const child=fork(fileURLToPath(new URL('../src/worker.mjs',import.meta.url)),[],{env,stdio:['ignore','ignore','pipe','ipc']});
 const messages=[];child.on('message',message=>messages.push(message));
 const next=predicate=>new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>{child.off('message',onMessage);reject(Error('worker reply missing'));},10000);
  const onMessage=message=>{if(predicate(message)){clearTimeout(timer);child.off('message',onMessage);resolve(message);}};
  child.on('message',onMessage);
 });
 t.after(async()=>{if(child.exitCode===null){const exited=new Promise(resolve=>child.once('exit',resolve));child.disconnect();await exited;}fs.rmSync(root,{recursive:true,force:true});});
 const ready=next(message=>message.type==='ready');
 child.send({type:'init',config:{libraryRoot:root,project:{id:'fixture',name:'Fixture',path:root},runtimeDir:path.join(root,'runtime'),folderPolicyFile:file,worker:{id:'fixture',name:'Fixture',provider:'claude',role:'worker',model:'claude-opus-5-5'}}});
 await ready;
 fs.unlinkSync(file);
 const rejected=next(message=>message.event?.type==='run_failed');
 child.send({type:'run',runId:'policy-check',message:'Must not reach a provider'});
 const failure=(await rejected).event;
 assert.match(failure.error,/Required agent policy unavailable/);
 assert.equal(failure.runId,'policy-check');
 assert.equal(messages.some(message=>['run_started','request','native_session'].includes(message.event?.type)),false);
});

test('missing, empty or malformed policy prevents a task from starting',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-policy-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const file=path.join(root,'AGENTS.md');
 const options={libraryRoot:root,project:{name:'Fixture',path:root},worker:{id:'fixture',name:'Fixture'},folderPolicyFile:file};
 assert.throws(()=>buildPrompt(options),/Required agent policy unavailable/);
 fs.writeFileSync(file,'UNRELATED_PRIVATE_INSTRUCTION');
 assert.throws(()=>buildPrompt(options),/Required agent policy malformed/);
 for(const body of ['', 'x<!-- BEGIN HUMAN FOLDER ORGANIZATION -->']){
  fs.writeFileSync(file,`<!-- BEGIN HUMAN FOLDER ORGANIZATION -->${body}<!-- END HUMAN FOLDER ORGANIZATION -->`);
  assert.throws(()=>buildPrompt(options),/Required agent policy malformed/);
 }
 fs.writeFileSync(file,'<!-- END HUMAN FOLDER ORGANIZATION -->\n<!-- BEGIN HUMAN FOLDER ORGANIZATION -->x<!-- END HUMAN FOLDER ORGANIZATION -->');
 assert.throws(()=>buildPrompt(options),/Required agent policy malformed/);
});

test('without a policy file in the settings the prompt starts at the workspace and no policy block is added',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-policy-none-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 assert.equal(folderPolicy(),'');assert.equal(folderPolicy(null),'');
 const prompt=buildPrompt({libraryRoot:root,project:{name:'Fixture',path:root},worker:{id:'fixture',name:'Fixture',role:'worker'}});
 assert.ok(prompt.startsWith(`Workspace root: ${root}\n\n`));
 assert.doesNotMatch(prompt,/HUMAN FOLDER ORGANIZATION/);
});

// 운영과 같은 길: 설정의 policyFile을 config.mjs가 읽고 folderPolicy의 기본값이 된다.
test('the policyFile in settings.json reaches the prompt and a broken one stops it',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-policy-settings-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const policy=path.join(root,'AGENTS.md'),settings=path.join(root,'settings');fs.mkdirSync(settings);
 fs.writeFileSync(path.join(settings,'settings.json'),JSON.stringify({policyFile:policy}));
 const code=`import('./src/prompt.mjs').then(({buildPrompt})=>{try{process.stdout.write(buildPrompt({libraryRoot:${JSON.stringify(root)},project:{name:'Fixture',path:${JSON.stringify(root)}},worker:{id:'w',name:'W',role:'worker'}}));}catch(error){process.stdout.write('ERROR '+error.message);}})`;
 const run=()=>new Promise((resolve,reject)=>execFile(process.execPath,['-e',code],{cwd:path.resolve(import.meta.dirname,'..'),env:{...process.env,CODEXNEXT_SETTINGS_DIR:settings},windowsHide:true},(error,stdout)=>error?reject(error):resolve(stdout)));
 fs.writeFileSync(policy,'<!-- BEGIN HUMAN FOLDER ORGANIZATION -->\nSettings policy text\n<!-- END HUMAN FOLDER ORGANIZATION -->');
 assert.ok((await run()).startsWith('<!-- BEGIN HUMAN FOLDER ORGANIZATION -->\nSettings policy text\n<!-- END HUMAN FOLDER ORGANIZATION -->\n\nWorkspace root:'));
 fs.writeFileSync(policy,'no markers');
 assert.match(await run(),/^ERROR Required agent policy malformed/);
 fs.rmSync(policy);
 assert.match(await run(),/^ERROR Required agent policy unavailable/);
});

test('the workspace and notes paragraphs appear only when set, each as its own paragraph',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-policy-paragraphs-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 for(const name of ['node_modules','.git','.pi','kept','archives'])fs.mkdirSync(path.join(root,name));
 const base={project:{name:'Fixture',path:root},worker:{id:'w',name:'W',role:'worker'},notes:null,indexSkip:[]};
 const bare=buildPrompt(base);
 assert.ok(bare.startsWith(`Project: Fixture\nWorking directory: ${root}\n\nProject entries:\narchives/\nkept/\n\n`),bare.slice(0,200));
 const full=buildPrompt({...base,libraryRoot:root,notes:'Workspace notes.',indexSkip:['archives']});
 assert.ok(full.startsWith(`Workspace root: ${root}\n\nWorkspace notes.\n\nProject: Fixture\nWorking directory: ${root}\n\nProject entries:\nkept/\n\n`),full.slice(0,200));
});

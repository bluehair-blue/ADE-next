import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {defaultEnvFile,envFiles,loadEnvFile} from '../src/env-file.mjs';

const appRoot=path.resolve(import.meta.dirname,'..');
const fixtureKey='fixture-key-not-a-real-secret';
// 임시 폴더를 만든다. 서버를 띄우는 검사는 서버가 끝난 뒤에 지워야 하므로 before에 서버 종료를 넘긴다.
function tempRoot(t,before=async()=>{}){
 const tmp=fs.realpathSync(os.tmpdir()),root=fs.mkdtempSync(path.join(tmp,'ade-env-'));
 t.after(async()=>{await before();if(path.dirname(root)===tmp&&path.basename(root).startsWith('ade-env-'))fs.rmSync(root,{recursive:true,force:true,maxRetries:20,retryDelay:100});});
 return root;
}

test('the env file adds its values and reports names only',t=>{
 const file=path.join(tempRoot(t),'.env');
 fs.writeFileSync(file,'﻿# comment\r\nANTHROPIC_API_KEY='+fixtureKey+'  \r\nQUOTED="two words"\r\nEMPTY=\r\nKEPT=from-file\r\n');
 const env={KEPT:'from-environment'},result=loadEnvFile({files:[file],env});
 assert.deepEqual(env,{KEPT:'from-environment',ANTHROPIC_API_KEY:fixtureKey,QUOTED:'two words'});
 assert.deepEqual(result,{files:[file],loaded:['ANTHROPIC_API_KEY','QUOTED']});
 assert.equal(JSON.stringify(result).includes(fixtureKey),false);
});

test('an empty environment value is filled from the file and a missing file changes nothing',t=>{
 const root=tempRoot(t),file=path.join(root,'.env');
 fs.writeFileSync(file,'ANTHROPIC_API_KEY='+fixtureKey+'\n');
 const env={ANTHROPIC_API_KEY:''};loadEnvFile({files:[file],env});assert.equal(env.ANTHROPIC_API_KEY,fixtureKey);
 const untouched={};assert.deepEqual(loadEnvFile({files:[path.join(root,'missing.env')],env:untouched}).loaded,[]);assert.deepEqual(untouched,{});
});

test('tests never read the real .env unless a file is named',t=>{
 assert.equal(path.basename(defaultEnvFile),'.env');assert.equal(path.dirname(defaultEnvFile),appRoot);
 assert.deepEqual(envFiles({NODE_TEST_CONTEXT:'child-v8'}),[]);assert.deepEqual(loadEnvFile({env:{NODE_TEST_CONTEXT:'child-v8'}}),{files:[],loaded:[]});
 const file=path.join(tempRoot(t),'named.env');fs.writeFileSync(file,'ANTHROPIC_API_KEY='+fixtureKey+'\n');
 const env={NODE_TEST_CONTEXT:'child-v8',ADE_ENV_FILE:file};
 assert.deepEqual(loadEnvFile({env}).loaded,['ANTHROPIC_API_KEY']);assert.equal(env.ANTHROPIC_API_KEY,fixtureKey);
});

test('settings/.env and the ADE .env are both read and settings/ wins on the same name',t=>{
 const dir=tempRoot(t);fs.writeFileSync(path.join(dir,'.env'),'SHARED=from-settings\nONLY_SETTINGS=yes\n');
 const env={CODEXNEXT_SETTINGS_DIR:dir,KEPT:'from-environment'};
 assert.deepEqual(envFiles(env),[path.join(dir,'.env'),defaultEnvFile]);
 assert.deepEqual(envFiles({...env,NODE_TEST_CONTEXT:'child-v8'}),[path.join(dir,'.env')]);
 const ade=path.join(tempRoot(t),'.env');fs.writeFileSync(ade,'SHARED=from-ade\nONLY_ADE=yes\nKEPT=from-file\n');
 // 실제 ADE/.env 대신 임시 파일을 envFiles의 순서대로 한 번에 읽힌다. 앞의 없는 파일은 건너뛴다.
 const result=loadEnvFile({files:[path.join(dir,'missing.env'),path.join(dir,'.env'),ade],env});
 assert.deepEqual(result.files,[path.join(dir,'.env'),ade]);assert.deepEqual(result.loaded.toSorted(),['ONLY_ADE','ONLY_SETTINGS','SHARED']);
 assert.deepEqual(env,{CODEXNEXT_SETTINGS_DIR:dir,KEPT:'from-environment',SHARED:'from-settings',ONLY_SETTINGS:'yes',ONLY_ADE:'yes'});
});

// 서버를 운영과 같은 방식(node src/server.mjs)으로 띄워 Claude 공급자가 어느 경로로 잡히는지 본다. 모델은 호출하지 않는다.
async function claudeProvider(t,envFile,extraEnv={}){
 let child,closed=Promise.resolve();
 const root=tempRoot(t,async()=>{child?.kill();await closed;}),env={...process.env,ADE_PORT:'0',ADE_LIBRARY_ROOT:root,ADE_RUNTIME_DIR:path.join(root,'runtime')};
 delete env.ANTHROPIC_API_KEY;delete env.ADE_ENV_FILE;if(envFile)env.ADE_ENV_FILE=envFile;Object.assign(env,extraEnv);
 child=spawn(process.execPath,[path.join(appRoot,'src','server.mjs')],{cwd:appRoot,env,windowsHide:true,stdio:['ignore','pipe','pipe']});
 closed=new Promise(resolve=>child.once('close',resolve));
 let output='',errors='';child.stderr.on('data',chunk=>{errors+=chunk;});
 const url=await new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>reject(Error('server did not start: '+errors)),30000);
  child.stdout.on('data',chunk=>{output+=chunk;const found=output.match(/ADE_URL=(\S+)/);if(found){clearTimeout(timer);resolve(found[1]);}});
  child.once('exit',code=>{clearTimeout(timer);reject(Error('server exited '+code+': '+errors));});
 });
 const response=await fetch(url+'/api/providers/refresh',{method:'POST',headers:{'content-type':'application/json'},body:'{}',signal:AbortSignal.timeout(30000)}),body=await response.text();
 assert.equal(response.status,200,body);assert.equal(body.includes(fixtureKey),false);
 return JSON.parse(body).find(provider=>provider.id==='claude');
}

test('a server started with a key in the env file routes Claude through the Pi provider API',async t=>{
 const file=path.join(tempRoot(t),'.env');fs.writeFileSync(file,'ANTHROPIC_API_KEY='+fixtureKey+'\r\n');
 const claude=await claudeProvider(t,file);
 assert.equal(claude.transport,'pi-provider-api');assert.equal(claude.authSource,'environment_api_key');assert.equal(claude.available,true);
});

// Claude Code를 실행하는 연결은 설정의 transport로만 정한다. 키가 없다고 저절로 바뀌지 않는다.
test('a connection set to claude-cli runs the installed Claude Code without a key',async t=>{
 const settings=tempRoot(t);
 fs.writeFileSync(path.join(settings,'settings.json'),JSON.stringify({connections:[{id:'claude',provider:'anthropic',model:'claude-opus-5-5',transport:'claude-cli'}]}));
 const claude=await claudeProvider(t,undefined,{CODEXNEXT_SETTINGS_DIR:settings,ADE_CLAUDE_EXE:process.execPath});
 assert.equal(claude.transport,'official-claude-cli');assert.equal(claude.authSource,'official_claude_cli_login');assert.equal(claude.available,true);
});

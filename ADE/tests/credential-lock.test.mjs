import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {pathToFileURL} from 'node:url';
import {SharedCredentialStore,ownedAuthFile} from '../src/model-runtime.mjs';

const storeUrl=pathToFileURL(path.resolve(import.meta.dirname,'..','src','model-runtime.mjs')).href;
// 자식 프로세스 하나: 같은 로그인을 갱신하고(잠금 안에서 받은 값에 1을 더한다), 자기 공급자를 하나 적는다.
const childCode=`const {SharedCredentialStore}=await import(${JSON.stringify(storeUrl)});
const [runtimeDir,tag]=process.argv.slice(1),store=new SharedCredentialStore({runtimeDir});
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
await store.modify('shared-login',async current=>{const n=(current?.n??0)+1;await wait(300);return {type:'oauth',access:tag+'-'+n,refresh:'r-'+n,expires:Date.now()+3600000,n};});
await store.modify('own-'+tag,async()=>({type:'api_key',key:'k-'+tag}));`;
const runChild=(runtimeDir,tag)=>new Promise((resolve,reject)=>{const child=spawn(process.execPath,['--input-type=module','-e',childCode,runtimeDir,tag],{windowsHide:true,stdio:['ignore','ignore','pipe']});let errors='';child.stderr.on('data',chunk=>{errors+=chunk;});child.once('exit',code=>code===0?resolve():reject(Error(`child ${tag} exited ${code}: ${errors}`)));});

test('two processes refreshing the same login both see a valid value and keep every other provider',async t=>{
 const runtimeDir=fs.mkdtempSync(path.join(os.tmpdir(),'ade-auth-lock-'));t.after(()=>fs.rmSync(runtimeDir,{recursive:true,force:true}));
 fs.writeFileSync(ownedAuthFile(runtimeDir),JSON.stringify({'github-copilot':{type:'oauth',access:'keep',refresh:'keep',expires:1}}));
 await Promise.all([runChild(runtimeDir,'a'),runChild(runtimeDir,'b')]);
 const saved=JSON.parse(fs.readFileSync(ownedAuthFile(runtimeDir),'utf8'));
 // 잠금이 없으면 둘 다 n=1을 읽고 같은 값을 써서 n이 1로 남거나 한쪽 공급자가 사라진다.
 assert.equal(saved['shared-login'].n,2);
 assert.deepEqual(Object.keys(saved).sort(),['github-copilot','own-a','own-b','shared-login']);
 assert.equal(saved['github-copilot'].access,'keep');
 assert.equal(fs.existsSync(ownedAuthFile(runtimeDir)+'.lock'),false,'the lock is released');
});

test('a modification that returns nothing keeps the stored value, and delete removes only that provider',async t=>{
 const runtimeDir=fs.mkdtempSync(path.join(os.tmpdir(),'ade-auth-keep-'));t.after(()=>fs.rmSync(runtimeDir,{recursive:true,force:true}));
 const store=new SharedCredentialStore({runtimeDir});
 await store.modify('one',async()=>({type:'api_key',key:'1'}));await store.modify('two',async()=>({type:'api_key',key:'2'}));
 assert.deepEqual(await store.modify('one',async()=>undefined),{type:'api_key',key:'1'});
 await store.delete('one');
 assert.equal(await store.read('one'),undefined);assert.deepEqual(await store.read('two'),{type:'api_key',key:'2'});
 assert.equal(store.ownsLogin('two'),true);
});

test('an unreadable login file stops the change instead of saving over the other logins',async t=>{
 const runtimeDir=fs.mkdtempSync(path.join(os.tmpdir(),'ade-auth-broken-'));t.after(()=>fs.rmSync(runtimeDir,{recursive:true,force:true}));
 fs.writeFileSync(ownedAuthFile(runtimeDir),'{"github-copilot":{"type":"oauth"');
 const store=new SharedCredentialStore({runtimeDir});
 await assert.rejects(()=>store.modify('anthropic',async()=>({type:'api_key',key:'x'})));
 assert.equal(fs.readFileSync(ownedAuthFile(runtimeDir),'utf8'),'{"github-copilot":{"type":"oauth"');
});

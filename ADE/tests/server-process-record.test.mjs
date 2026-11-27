import assert from 'node:assert/strict';
import {spawn,execFile} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {promisify} from 'node:util';

const appRoot=path.resolve(import.meta.dirname,'..'),execute=promisify(execFile);
// 운영과 같은 방식(node src/server.mjs)으로 임시 런타임에 서버를 띄운다. 끝나면 서버를 끈 뒤 폴더를 지운다.
async function startServer(t){
 const tmp=fs.realpathSync(os.tmpdir()),root=fs.mkdtempSync(path.join(tmp,'ade-record-')),runtime=path.join(root,'runtime');
 const env={...process.env,ADE_PORT:'0',ADE_LIBRARY_ROOT:root,ADE_RUNTIME_DIR:runtime};delete env.ADE_ENV_FILE;
 const child=spawn(process.execPath,[path.join(appRoot,'src','server.mjs')],{cwd:appRoot,env,windowsHide:true,stdio:['ignore','pipe','pipe']}),closed=new Promise(resolve=>child.once('close',resolve));
 t.after(async()=>{child.kill();await closed;fs.rmSync(root,{recursive:true,force:true,maxRetries:20,retryDelay:100});});
 let output='',errors='';child.stderr.on('data',chunk=>{errors+=chunk;});
 const url=await new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>reject(Error('server did not start: '+errors)),30000);
  child.stdout.on('data',chunk=>{output+=chunk;const found=output.match(/ADE_URL=(\S+)/);if(found){clearTimeout(timer);resolve(found[1]);}});
  child.once('exit',code=>{clearTimeout(timer);reject(Error('server exited '+code+': '+errors));});
 });
 return {child,runtime,url};
}

test('a listening server records its own process in server-process.json',async t=>{
 const {child,runtime,url}=await startServer(t),record=JSON.parse(fs.readFileSync(path.join(runtime,'server-process.json'),'utf8'));
 assert.equal(record.pid,child.pid);assert.equal(record.root,appRoot);assert.equal(record.url,url);
 assert.ok(Math.abs(Date.parse(record.startedAt)-Date.now())<60000,record.startedAt);
 assert.deepEqual(fs.readdirSync(runtime).filter(name=>name.endsWith('.tmp')),[]);
});

test('Restart-Ade.ps1 without -Apply accepts the record of a server it did not start',{skip:process.platform!=='win32'},async t=>{
 const {child,runtime,url}=await startServer(t),port=new URL(url).port;
 // 스크립트는 PATH의 node.exe 경로와 서버 프로세스 경로를 비교하므로 테스트를 돌리는 node를 앞에 둔다.
 const env={...process.env,ADE_RUNTIME_DIR:runtime,ADE_PORT:port,Path:path.dirname(process.execPath)+path.delimiter+(process.env.Path||process.env.PATH)};delete env.PATH;
 const {stdout}=await execute(path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),['-NoLogo','-NoProfile','-ExecutionPolicy','Bypass','-File',path.join(appRoot,'scripts','Restart-Ade.ps1')],{env,windowsHide:true,timeout:60000});
 const result=JSON.parse(stdout);
 assert.equal(result.apply,false);assert.equal(result.processId,child.pid);assert.equal(result.url,'http://127.0.0.1:'+port);assert.equal(child.exitCode,null);
});

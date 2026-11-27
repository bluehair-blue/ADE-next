import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';

const probe=String.raw`
import cp from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import http from 'node:http';
import {once,EventEmitter} from 'node:events';
const calls=[],realSpawn=cp.spawn;
cp.spawn=(command,args,...rest)=>{
  if(command!=='explorer.exe')return realSpawn(command,args,...rest);
  calls.push(args);return Object.assign(new EventEmitter(),{unref(){}});
};
syncBuiltinESMExports();
let running;
if(process.env.EXISTING==='1'){
  running=http.createServer((req,res)=>res.end(JSON.stringify({service:'project-ade'})));
  running.listen(0,'127.0.0.1');await once(running,'listening');
  process.env.ADE_PORT=String(running.address().port);
}
await import('./src/start.mjs');
console.log('BROWSER_CALLS='+JSON.stringify(calls));
if(running)await new Promise(resolve=>running.close(resolve));
else process.emit('SIGTERM');
`;
for(const existing of [false,true])for(const open of [false,true]){
  test('ADE '+(existing?'existing':'fresh')+' server, open='+open,t=>{
    const tmp=fs.realpathSync(os.tmpdir()),root=fs.mkdtempSync(path.join(tmp,'ade-start-'));
    t.after(()=>{if(path.dirname(root)===tmp && path.basename(root).startsWith('ade-start-'))fs.rmSync(root,{recursive:true,force:true});});
    const result=spawnSync(process.execPath,['--input-type=module','-e',probe,'--',...(open?['--open-browser']:[])],{
      cwd:path.resolve(import.meta.dirname,'..'),encoding:'utf8',timeout:30000,windowsHide:true,
      env:{...process.env,ADE_PORT:'0',ADE_LIBRARY_ROOT:root,ADE_RUNTIME_DIR:path.join(root,'runtime'),EXISTING:existing?'1':'0'}
    });
    assert.equal(result.status,0,result.error?.message??result.stderr);
    const url=result.stdout.match(/(?:ADE_URL=|already running: )(\S+)/)?.[1];
    assert.ok(url && new URL(url).port!=='0');
    const calls=JSON.parse(result.stdout.match(/BROWSER_CALLS=(.*)/)[1]);
    assert.deepEqual(calls,open && process.platform==='win32'?[[url]]:[]);
  });
}

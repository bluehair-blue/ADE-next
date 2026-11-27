import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {activePiWork,withCloseGuard,keepPi,stopPi} from '../src/pi-close-guard.mjs';
import {connect,endpoint,send} from '../src/pi-console-channel.mjs';
import {spawn} from 'node:child_process';

test('only explicit stop may dispose a busy session; repeated keys share one question',async()=>{
 const mode=new (withCloseGuard(class{shutdown(){this.exits=(this.exits||0)+1;}}))();
 mode.getCloseReason=()=>activePiWork({isCompacting:true});
 let reply,dialogs=0;
 mode.showExtensionSelector=(title,items)=>{dialogs++;assert.match(title,/요약/);assert.deepEqual(items,[keepPi,stopPi]);return new Promise(r=>reply=r);};
 let first=mode.shutdown();await mode.shutdown();assert.equal(dialogs,1);reply(undefined);await first;assert.ok(!mode.exits);
 first=mode.shutdown();reply(keepPi);await first;assert.ok(!mode.exits);
 first=mode.shutdown();reply(stopPi);await first;assert.equal(mode.exits,1);
 mode.getCloseReason=()=>'';await mode.shutdown();assert.equal(mode.exits,2);assert.equal(dialogs,3);
 for(const state of [{isRetrying:true},{isBashRunning:true},{pendingMessageCount:1},{isIdle:false},{isStreaming:true}])assert.ok(activePiWork(state));
 for(const k of ['team','triad','routing','running'])assert.ok(activePiWork({},{[k]:true}));
 assert.match(activePiWork({},{triad:true,team:1}),/협의/,'a running consultation is named ahead of a plain delegation');
});

test('closing and reattaching a real Windows ConPTY keeps the same running child; idle and confirmed stop exit', {skip:process.platform!=='win32',timeout:25000}, async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ade close test '));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const fixture=path.join(dir,'agent.mjs'),pidFile=path.join(dir,'pid');
 fs.writeFileSync(fixture,`import fs from 'node:fs';import {watchTerminalClose} from ${JSON.stringify(new URL('../src/pi-console-channel.mjs',import.meta.url).href)};
 const file=process.argv[2];fs.appendFileSync(file,String(process.pid)+'\\n');let busy=true;
 watchTerminalClose({reason:()=>busy?'TEST BUSY':'',quit:()=>setTimeout(()=>process.exit(0),50)});
 process.stdin.setRawMode(true);process.stdin.on('data',x=>{if(x.toString().includes('i'))busy=false; console.log('ALIVE:'+process.pid+':'+busy);});
 console.log('START:'+process.pid+'\\x1b]8;;https://example.org/test\\x07link\\x1b]8;;\\x07');setTimeout(()=>process.exit(9),15000);`);
 for(const final of ['idle','approved']){
  const id=crypto.randomUUID().replaceAll('-',''),{key}=endpoint(id);fs.mkdirSync(path.dirname(key),{recursive:true});fs.writeFileSync(key,'test-'+id);
  let output='',questions=0,restores=0,answer=false,view;
  const wait=async fn=>{for(let i=0;i<200;i++){if(fn())return;await delay(25);}assert.fail('Timed out: '+fn+' output='+JSON.stringify(output.slice(-260)));};
  const brokerScript=`import {serve} from ${JSON.stringify(new URL('../src/pi-console.mjs',import.meta.url).href)};
    const [id,file,pids]=process.argv.slice(1);process.exit(await serve(id,process.execPath,[file,pids],{
     confirm:text=>new Promise(resolve=>{process.once('message',resolve);process.send({text});}), restore:async()=>process.send({restore:true})}));`;
  const child=spawn(process.execPath,['--input-type=module','-e',brokerScript,id,fixture,pidFile],{stdio:['ignore','ignore','inherit','ipc'],windowsHide:true});
  t.after(()=>{if(child.exitCode===null)child.kill();});
  child.on('message',msg=>{if(msg.restore)restores++;else{assert.equal(msg.text,'TEST BUSY');questions++;child.send(answer);}});
  const broker=new Promise(resolve=>child.on('exit',resolve));
  const attach=()=>{output='';view=connect(id,'viewer',m=>{if(m.kind==='ready')send(view,{kind:'size',cols:85,rows:20});if(m.kind==='output')output+=m.data;});};
  await wait(()=>fs.existsSync(endpoint(id).pipe));attach();await wait(()=>output.includes('START:'));
  const pid=Number(fs.readFileSync(pidFile,'utf8').trim().split(/\s+/).at(-1));assert.ok(output.includes('https://example.org/test'),'OSC 8 file links must survive the relay');
  await delay(150);view.destroy();await wait(()=>restores===1);assert.equal(questions,1);process.kill(pid,0);
  attach();await wait(()=>output.includes('START:'));send(view,{kind:'input',data:final==='idle'?'i':'x'});await wait(()=>output.includes('ALIVE:'+pid+':'+(final!=='idle')));
  answer=true;view.destroy();assert.equal(await broker,0);assert.equal(questions,final==='idle'?1:2);assert.equal(restores,1);assert.ok(!fs.existsSync(key));
 }
 assert.equal(fs.readFileSync(pidFile,'utf8').trim().split(/\s+/).length,2);
});

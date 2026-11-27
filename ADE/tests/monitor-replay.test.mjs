import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {createApp} from '../src/server.mjs';
import {fixtureProjects} from './fixtures/workspace.mjs';

// 임시 서버와, 서버가 "느린 창"으로 끊을 때마다 그때 밀려 있던 바이트를 모으는 cuts.
async function openApp(t){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-replay-'));fs.mkdirSync(path.join(root,'projects','p'),{recursive:true});
 const app=await createApp({projects:fixtureProjects(root),runtime:path.join(root,'runtime'),port:0});
 t.after(async()=>{await app.close();fs.rmSync(root,{recursive:true,force:true,maxRetries:8,retryDelay:150});});
 const cuts=[],write=app.debug.write.bind(app.debug);
 app.debug.write=(event,data,...rest)=>{if(event==='monitor.slow_client')cuts.push(data.bufferedBytes);return write(event,data,...rest);};
 return {app,cuts,emit:()=>app.store.event('output',{workerId:'w',projectId:'p',runId:'r',delta:'가'.repeat(1500)})};
}
const range=(from,to)=>Array.from({length:to-from+1},(_,index)=>from+index);
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));

// 읽는 속도를 검사가 정하는 연결. 처음에는 읽지 않는다(resume을 불러야 읽는다).
function rawStream(t,app,route,headers={}){
 const socket=net.connect(Number(new URL(app.url).port),'127.0.0.1');t.after(()=>socket.destroy());socket.on('error',()=>{});socket.pause();
 let text='';socket.on('data',chunk=>{text+=chunk.toString('latin1');});
 socket.write(`GET ${route} HTTP/1.1\r\nHost: ${new URL(app.url).host}\r\n${Object.entries(headers).map(([key,value])=>`${key}: ${value}\r\n`).join('')}\r\n`);
 const ids=()=>[...text.matchAll(/(?:^|\n)id: (\d+)\n/g)].map(match=>Number(match[1]));
 return {socket,ids,async until(id){for(let i=0;i<300&&ids().at(-1)!==id;i++)await wait(50);return ids();}};
}

// 오래 떠 있던 관제 창이 다시 이어질 때 지난 이벤트가 1MB를 넘으면 서버가 "느린 창"으로 보고 끊었다. 브라우저는 같은 주소로 3초마다 다시 붙으므로 끊고 붙기가 끝없이 되풀이됐다.
test('a monitor that reconnects far behind receives the replay and later events, and resumes from the last event it received',{timeout:90000},async t=>{
 const {app,cuts,emit}=await openApp(t);
 const start=app.store.seq;for(let i=0;i<1300;i++)emit();
 const end=app.store.seq;assert.equal(end-start,1300);

 // 지난 이벤트(약 6MB)를 쓴 바로 다음에 새 이벤트가 와도 끊지 않는다.
 const history=app.store.history.bind(app.store);
 app.store.history=options=>{const events=history(options);app.store.history=history;queueMicrotask(emit);return events;};
 const behind=rawStream(t,app,`/api/events?after=${start}`),last=end+1;behind.socket.resume();
 assert.deepEqual(await behind.until(last),range(start+1,last),'the whole replay and the event after it arrive once each, in order');
 assert.deepEqual(cuts,[],'the replay itself and the event right after it do not count as a slow monitor');
 behind.socket.destroy();

 // 다시 이어진 연결은 마지막으로 받은 번호부터 받는다. 주소의 after는 처음 열 때의 번호다.
 const from=async headers=>{const stream=rawStream(t,app,`/api/events?after=${start}`,headers);stream.socket.resume();const ids=await stream.until(last);stream.socket.destroy();return ids;};
 assert.deepEqual(await from({'Last-Event-ID':String(last-2)}),[last-1,last]);
 // 번호가 아닌 값은 없는 것으로 친다.
 assert.deepEqual(await from({'Last-Event-ID':'abc'}),range(start+1,last));
 // 번호를 하나도 주지 않으면(빈 값 포함) 지난 이벤트를 보내지 않고 새 이벤트부터 보낸다.
 for(const route of ['/api/events','/api/events?after=']){
  const fresh=rawStream(t,app,route);fresh.socket.resume();await wait(200);
  emit();assert.deepEqual(await fresh.until(app.store.seq),[app.store.seq],route);fresh.socket.destroy();
 }
});

// 지난 이벤트를 받은 뒤에 읽기를 멈춘 창은 전과 같이 1MB에서 끊긴다.
test('a monitor that stops reading after the replay is cut at the usual limit',{timeout:60000},async t=>{
 const {app,cuts,emit}=await openApp(t);
 const start=app.store.seq;for(let i=0;i<600;i++)emit();
 const end=app.store.seq,stream=rawStream(t,app,`/api/events?after=${start}`);
 stream.socket.resume();await stream.until(end);await wait(200);
 stream.socket.pause();
 for(let i=0;i<12000&&!cuts.length;i++){emit();if(i%100===0)await new Promise(resolve=>setImmediate(resolve));}
 assert.equal(cuts.length,1,'the stalled monitor is cut');
 assert.ok(cuts[0]<2*1024*1024,`cut near 1MB, not 1MB plus the replay: ${cuts[0]}`);
});

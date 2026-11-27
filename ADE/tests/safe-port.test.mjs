// 임의 포트로 서버를 열 때 브라우저와 fetch가 막는 포트를 피하는지 검사한다.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import {listenOnSafePort,UNSAFE_PORTS} from '../src/safe-port.mjs';

const close=server=>new Promise(resolve=>server.close(resolve));

test('a random port that browsers and fetch refuse is given back and another one is taken',async t=>{
 const server=http.createServer((req,res)=>res.end('ok'));t.after(()=>close(server));
 const refused=[],port=await listenOnSafePort(server,0,'127.0.0.1',{blocked:value=>{if(refused.length<3){refused.push(value);return true;}return false;}});
 assert.equal(refused.length,3,'the first three ports were refused');assert.equal(port,server.address().port);assert.equal(server.listening,true);
 assert.equal(await (await fetch('http://127.0.0.1:'+port)).text(),'ok','the server answers on the port it ended up with');
 // 다시 여는 동안 오류 감시가 쌓이지 않는다.
 assert.equal(server.listenerCount('error'),0);
});

test('with the real list an ordinary random port is used as it is, and the list holds the ports above 1023 that fetch refuses',async t=>{
 const server=http.createServer((req,res)=>res.end('ok'));t.after(()=>close(server));
 const port=await listenOnSafePort(server);assert.equal(UNSAFE_PORTS.has(port),false);assert.equal(server.address().address,'127.0.0.1');
 for(const bad of [6000,6667,10080]){assert.equal(UNSAFE_PORTS.has(bad),true);await assert.rejects(fetch('http://127.0.0.1:'+bad),error=>/bad port/.test(error.cause?.message||error.message),'fetch refuses '+bad);}
 assert.ok([...UNSAFE_PORTS].every(value=>value>1023));
});

test('a port asked for by number is never swapped, and its errors are passed on',async t=>{
 const first=net.createServer(),second=http.createServer();t.after(async()=>{await close(first);if(second.listening)await close(second);});
 const taken=await listenOnSafePort(first,0,'127.0.0.1',{blocked:()=>false});
 // 지정한 포트가 금지 목록에 있어도 그대로 연다.
 const fixed=http.createServer();const free=await listenOnSafePort(fixed,0,'127.0.0.1',{blocked:()=>false});await close(fixed);
 assert.equal(await listenOnSafePort(fixed,free,'127.0.0.1',{blocked:()=>true}),free);await close(fixed);
 await assert.rejects(listenOnSafePort(second,taken,'127.0.0.1'),error=>error.code==='EADDRINUSE');assert.equal(second.listening,false);
});

test('when every port is refused it stops after the given number of tries and leaves the server closed',async()=>{
 const server=http.createServer();let asked=0;
 await assert.rejects(listenOnSafePort(server,0,'127.0.0.1',{blocked:()=>{asked++;return true;},attempts:4}),/쓸 수 있는 임의 포트를 얻지 못했습니다/);
 assert.equal(asked,4);assert.equal(server.listening,false);
});

test('every server that opens a random port for a browser or fetch goes through the safe listen',()=>{
 for(const file of ['src/server.mjs','src/claude-runtime.mjs','src/platform/ade-broker.mjs','src/platform/preview-server.mjs']){
  const source=fs.readFileSync(new URL('../'+file,import.meta.url),'utf8');
  assert.match(source,/listenOnSafePort\(/,file);assert.equal(/\.listen\((0|port),'127\.0\.0\.1'/.test(source),false,file+' opens a TCP port directly');
 }
});

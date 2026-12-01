import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {connectPiMonitor} from '../src/pi-monitor-client.mjs';

async function fixture(t,handler){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-request-lifecycle-'));
 const calls=[];const server=http.createServer(async(req,res)=>{let text='';for await(const chunk of req)text+=chunk;const body=text?JSON.parse(text):{};calls.push({url:req.url,body});
 if(req.url==='/api/external/connect'){res.end(JSON.stringify({workerId:'w',connectionId:'c'}));return;}
 if(req.url.endsWith('/events')){res.writeHead(200,{'content-type':'text/event-stream'});res.write(': connected\n\n');return;}
 if(req.url.endsWith('/request')){handler(req,res,body);return;}res.end('{}');});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const monitor=await connectPiMonitor({server:`http://127.0.0.1:${server.address().port}`,runtimeDir:root});
 t.after(async()=>{await monitor.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));fs.rmSync(root,{recursive:true,force:true});});return {monitor,calls};
}
test('HTTP success headers with a broken body reject as incomplete, never empty success or redispatch',async t=>{
 const {monitor,calls}=await fixture(t,(_req,res)=>{res.writeHead(200,{'content-type':'application/json'});res.write('{"tasks":');setTimeout(()=>res.destroy(),10);});
 await assert.rejects(monitor.request('delegate_tasks',{tasks:[]}),{code:'RESPONSE_INCOMPLETE'});assert.equal(calls.filter(c=>c.url.endsWith('/request')).length,1);
});
test('closing monitor releases pending local wait without cancelling or repeating delegated work',async t=>{
 let accept;const received=new Promise(resolve=>accept=resolve);const {monitor,calls}=await fixture(t,()=>accept());
 const waiting=monitor.request('delegate_tasks',{tasks:[]}),rejected=assert.rejects(waiting,{name:'AbortError'});await received;await monitor.close();await rejected;
 assert.equal(calls.filter(c=>c.url.endsWith('/request')).length,1);assert.equal(calls.filter(c=>c.url.endsWith('/cancel')).length,0);
});

test('connectPiMonitor sends a thinking level only when one was chosen, so the server can apply defaults.main',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-connect-thinking-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const bodies=[],fetchImpl=async(url,init)=>{bodies.push(JSON.parse(init.body));throw Error('stop after connect');};
 for(const thinkingLevel of [undefined,'low'])await assert.rejects(connectPiMonitor({server:'http://127.0.0.1:1',projectId:'p',runtimeDir:root,thinkingLevel,fetchImpl}),/stop after connect/);
 assert.deepEqual(bodies.map(body=>'thinkingLevel' in body?body.thinkingLevel:'(없음)'),['(없음)','low']);
});

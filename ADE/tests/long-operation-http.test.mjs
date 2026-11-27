import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {Client} from 'undici';
import {createLongOperationTransport} from '../src/long-operation-http.mjs';

test('long operation transport disables header/body deadlines and preserves a delayed full result',async t=>{
 let requests=0,options;const server=http.createServer((_req,res)=>{requests++;setTimeout(()=>{res.writeHead(200,{'content-type':'application/json'});res.write('{"text":"');setTimeout(()=>res.end('full result"}'),30);},30);});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const transport=createLongOperationTransport({factory:(origin,opts)=>{options=opts;return new Client(origin,opts);}});
 t.after(async()=>{await transport.close();await new Promise(resolve=>server.close(resolve));});
 const response=await transport.fetch(`http://127.0.0.1:${server.address().port}`);
 assert.deepEqual(await response.json(),{text:'full result'});assert.equal(options.headersTimeout,0);assert.equal(options.bodyTimeout,0);assert.equal(requests,1);
});

test('long operation transport honours explicit cancellation without redispatch',async t=>{
 let accepted,disconnected;const received=new Promise(resolve=>accepted=resolve),closed=new Promise(resolve=>disconnected=resolve);let requests=0;
 const server=http.createServer((_req,res)=>{requests++;res.on('close',disconnected);accepted();});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const transport=createLongOperationTransport();t.after(async()=>{await transport.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
 const controller=new AbortController(),pending=transport.fetch(`http://127.0.0.1:${server.address().port}`,{method:'POST',body:'one instruction',signal:controller.signal});
 const rejected=assert.rejects(pending,{name:'AbortError'});await received;controller.abort();await rejected;await closed;assert.equal(requests,1);
});

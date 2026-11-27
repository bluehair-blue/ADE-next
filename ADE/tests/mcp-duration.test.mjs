import test from 'node:test';
import assert from 'node:assert/strict';
import {Server} from '@modelcontextprotocol/sdk/server/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {CallToolRequestSchema,ListToolsRequestSchema,ReadResourceRequestSchema} from '@modelcontextprotocol/sdk/types.js';
import {AdeConnections,AdeMcpClient} from '../src/platform/ade-connections.mjs';
const tick=()=>new Promise(resolve=>setImmediate(resolve));
async function fixture(t,config={}){
 const server=new Server({name:'fixture',version:'1'},{capabilities:{tools:{},resources:{}}});
 let resolveTool,resolveRead,calls=0;
 server.setRequestHandler(ListToolsRequestSchema,async()=>({tools:[{name:'long',inputSchema:{type:'object'}}]}));
 server.setRequestHandler(CallToolRequestSchema,async()=>{calls++;return new Promise(resolve=>resolveTool=resolve);});
 server.setRequestHandler(ReadResourceRequestSchema,async()=>new Promise(resolve=>resolveRead=resolve));
 const client=new AdeMcpClient({name:'test',version:'1'},{capabilities:{}}),[a,b]=InMemoryTransport.createLinkedPair();
 await server.connect(b);await client.connect(a,{timeout:1000});
 const connections=new AdeConnections({config:()=>({fixture:{command:'unused',...config}})});connections.clients.set('fixture',Promise.resolve(client));connections.transports.set('fixture',a);
 await connections.inspect({action:'tools',server:'fixture'});t.after(async()=>{await connections.close();await server.close();});
 return {connections,client,finish:()=>resolveTool({content:[{type:'text',text:'finished'}]}),finishRead:()=>resolveRead({contents:[{uri:'test://resource',text:'read finished'}]}),calls:()=>calls};
}
test('real MCP SDK allows silent tool and resource requests past old deadlines without redispatch',async t=>{
 const f=await fixture(t);t.mock.timers.enable({apis:['setTimeout','Date']});let settled=false;
 const result=f.connections.call({server:'fixture',tool:'long',argumentsJson:'{}'}).finally(()=>settled=true);const read=f.connections.inspect({action:'read',server:'fixture',uri:'test://resource'});await tick();
 t.mock.timers.tick(7*24*60*60*1000);await tick();assert.equal(settled,false);assert.equal(f.calls(),1);assert.equal(f.client._timeoutInfo.size,0);
 f.finish();f.finishRead();assert.equal((await result).content[0].text,'finished');assert.equal((await read).contents[0].text,'read finished');assert.equal(f.client._responseHandlers.size,0);
});
test('explicit MCP deadline still expires once without retry',async t=>{
 const f=await fixture(t,{tool_timeout_sec:2});t.mock.timers.enable({apis:['setTimeout']});const result=f.connections.call({server:'fixture',tool:'long',argumentsJson:'{}'});const rejected=assert.rejects(result,/timed out/);await tick();t.mock.timers.tick(2001);await rejected;assert.equal(f.calls(),1);assert.equal(f.client._timeoutInfo.size,0);f.finish();
});
test('unbounded MCP requests still honor user cancellation and connection closure',async t=>{
 const f=await fixture(t),controller=new AbortController();const first=f.connections.call({server:'fixture',tool:'long',argumentsJson:'{}'},controller.signal);const rejected=assert.rejects(first,/stop requested/);await tick();controller.abort('stop requested');await rejected;f.finish();
 const second=f.connections.call({server:'fixture',tool:'long',argumentsJson:'{}'});const disconnected=assert.rejects(second,/closed/);await tick();await f.connections.close();await disconnected;f.finish();assert.equal(f.calls(),2);assert.equal(f.client._responseHandlers.size,0);
});
test('MCP startup handshake retains its finite deadline',async t=>{
 const client=new AdeMcpClient({name:'test',version:'1'},{capabilities:{}}),[a,b]=InMemoryTransport.createLinkedPair();t.after(()=>client.close());t.mock.timers.enable({apis:['setTimeout']});await b.start();
 const connected=client.connect(a,{timeout:1200});const rejected=assert.rejects(connected,/timed out/);await tick();t.mock.timers.tick(1201);await rejected;
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createAdeBroker} from '../src/platform/ade-broker.mjs';
import {AdeConnections} from '../src/platform/ade-connections.mjs';

const hub={output(){},save(){}};
test('browser close is lazy and fresh contexts require fresh observation; stop clears computer discovery',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ade-cache-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 let launches=0,contexts=0,closes=0,clicks=0;
 const broker=await createAdeBroker(hub,{connections:()=>({list:()=>[],close:async()=>{}}),desktop:async()=>({windows:[{window:'w',pid:1}]}),launchBrowser:async()=>{launches++;return {close:async()=>{},newContext:async()=>{contexts++;return {close:async()=>{closes++;},route:async()=>{},newPage:async()=>({setDefaultTimeout(){},isClosed:()=>false,locator:()=>({ariaSnapshot:async()=>'observed',click:async()=>{clicks++;}}),screenshot:async()=>Buffer.from('fixture'),title:async()=>'fixture',url:()=> 'https://example.test'})};}};}});
 t.after(()=>broker.close());const s={key:'s',id:'s',cwd:dir,outputDir:dir,state:'running',generation:1};
 await broker.call(s,'browser',{action:'close'});assert.equal(launches,0);
 await broker.call(s,'browser',{action:'snapshot'});await broker.call(s,'browser',{action:'close'});
 const result=await broker.call(s,'browser',{action:'click',selector:'button'});assert.equal(result.isError,true);assert.equal(clicks,0);assert.equal(contexts,2);
 await broker.call(s,'computer',{action:'windows'});await broker.stop(s);broker.resume(s);
 const capture=await broker.call(s,'computer',{action:'capture',window:'w'});assert.equal(capture.isError,true);assert.match(capture.content[0].text,/windows/);assert.equal(closes,2);
 await broker.close();assert.throws(()=>broker.resume(s),/closed/);
});

test('MCP discovery refresh replaces stale schema names, paging accumulates, close clears all metadata',async()=>{
 const c=new AdeConnections({config:()=>({fixture:{command:'unused'}})});let tools=[{name:'old'}];
 c.clients.set('fixture',Promise.resolve({listTools:async()=>({tools}),getInstructions:()=>''}));c.status.set('fixture','connected');
 await c.inspect({action:'tools',server:'fixture'});tools=[{name:'new'}];await c.inspect({action:'tools',server:'fixture'});assert.deepEqual([...c.discovered.get('fixture')],['new']);
 tools=[{name:'page2'}];await c.inspect({action:'tools',server:'fixture',cursor:'next'});assert.deepEqual([...c.discovered.get('fixture')],['new','page2']);
 await c.close();for(const name of ['clients','transports','discovered','status'])assert.equal(c[name].size,0);
 await assert.rejects(c.client('fixture'),/closed/);
});

test('MCP discovery finishing after close cannot resurrect caches',async()=>{
 const c=new AdeConnections({config:()=>({fixture:{command:'unused'}})});let release;
 c.clients.set('fixture',Promise.resolve({listTools:()=>new Promise(resolve=>{release=resolve;}),getInstructions:()=>''}));
 const pending=c.inspect({action:'tools',server:'fixture'});await new Promise(resolve=>setImmediate(resolve));await c.close();release({tools:[{name:'late'}]});await assert.rejects(pending,/closed/);assert.equal(c.discovered.size,0);
});

test('detached bridge releases incidental caches while late progress and receipts remain durable',async t=>{
 const {ExternalBridge}=await import('../src/external-bridge.mjs');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ade-detach-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));fs.mkdirSync(path.join(dir,'commands'));
 const workers={children:new Map(),update:(w,patch)=>Object.assign(w,patch)};
 const bridge=new ExternalBridge({workers,store:{},library:{},team:{}});t.after(()=>bridge.close());
 const c={id:'fixture',directory:dir,worker:{id:'w',status:'idle'},project:{id:'p'},seq:0,events:new Set(['event']),requests:new Map(),state:{}};
 bridge.connections.set(c.id,c);workers.children.set('w',c.state);
 bridge.enqueue(c,{type:'team_progress',result:'before'});await bridge.disconnect(c.id);
 assert.equal(c.events.size,0);
 bridge.enqueue(c,{type:'team_progress',result:'after'});
 assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'commands','2.json'))).message.result,'after');
});

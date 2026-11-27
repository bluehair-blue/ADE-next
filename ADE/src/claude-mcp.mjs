import readline from 'node:readline';
import {longOperationFetch as fetch} from './long-operation-http.mjs';
const url=process.env.ADE_CLAUDE_TOOL_URL,token=process.env.ADE_CLAUDE_TOOL_TOKEN;
if(!url||!token)throw Error('Missing private tool bridge configuration');
async function call(method,params,signal,id){const response=await fetch(url,{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify({method,params,id}),signal});if(!response.ok)throw Error('Tool bridge request failed');return response.json();}
const active=new Map();
const lines=readline.createInterface({input:process.stdin});
lines.on('close',()=>{for(const controller of active.values())controller.abort();});
lines.on('line',async line=>{let r,controller;try{r=JSON.parse(line);if(r.method==='notifications/cancelled'){try{await call(r.method,r.params,AbortSignal.timeout(5000));}catch(error){process.stderr.write('ADE cancellation delivery unconfirmed: '+error.message+'\n');}finally{active.get(r.params?.requestId)?.abort();}return;}if(r.id===undefined)return;if(active.has(r.id))throw Error('Request id is already active');controller=new AbortController();active.set(r.id,controller);let result;
 if(r.method==='initialize')result={protocolVersion:r.params?.protocolVersion??'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'ade-tools',version:'1.0.0'}};
 else if(r.method==='ping')result={};
 else if(r.method==='tools/list'||r.method==='tools/call')result=await call(r.method,r.params,controller.signal,r.id);
 else {process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,error:{code:-32601,message:'Method not found'}})+'\n');return;}
 process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,result})+'\n');
 }catch(error){if(r?.id!==undefined)process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,error:{code:-32603,message:error.message}})+'\n');}finally{if(controller&&active.get(r?.id)===controller)active.delete(r.id);}});

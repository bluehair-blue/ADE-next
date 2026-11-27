import fs from 'node:fs';import path from 'node:path';
import {longOperationFetch} from '../long-operation-http.mjs';
import {mcpConfigPath} from '../config.mjs';
import {parse} from 'smol-toml';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport,getDefaultEnvironment} from '@modelcontextprotocol/sdk/client/stdio.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
export function connectionConfig(file=mcpConfigPath){
 if(!fs.existsSync(file))return {};
 const all=parse(fs.readFileSync(file,'utf8')).mcp_servers??{};
 return Object.fromEntries(Object.entries(all).filter(([name,c])=>name!=='ade_platform'&&c.enabled!==false&&(c.command||c.url)));
}
// Pinned MCP SDK 1.32.2 always schedules a timer, even for 0/Infinity.
// Skip only the explicitly unbounded deadline; SDK response/abort/close cleanup
// remains unchanged. Finite startup and user-selected deadlines use SDK timers.
export class AdeMcpClient extends Client {
 _setupTimeout(messageId,timeout,...rest){if(timeout===Infinity)return;return super._setupTimeout(messageId,timeout,...rest);}
}
const operationOptions=(config,signal)=>({signal,timeout:config.tool_timeout_sec>0?config.tool_timeout_sec*1000:Infinity});
// 도구 입력은 JSON 객체 문자열 하나로 받는다. 모양이 선언되지 않은 객체(arguments)로 받던 때에는 Vertex의 Gemini 4 Neon이 긴 세션에서
// 배열 안의 객체를 null로 돌려줬다(2026-11-22~23, 실제 호출 9건과 그 대화를 다시 보낸 재현 모두). 문자열은 같은 대화에서 그대로 왔다.
export function toolArguments(argumentsJson){
 if(typeof argumentsJson!=='string')throw Error('argumentsJson에 도구 입력을 JSON 객체 문자열 하나로 넣어 주세요. 입력이 없는 도구는 {}입니다.');
 let parsed;try{parsed=JSON.parse(argumentsJson);}catch(error){throw Error('argumentsJson이 올바른 JSON이 아닙니다: '+error.message);}
 if(parsed===null||typeof parsed!=='object'||Array.isArray(parsed))throw Error('argumentsJson은 JSON 객체 하나여야 합니다.');
 return parsed;
}
export class AdeConnections{
 constructor({config=connectionConfig}={}){this.config=config;this.closed=false;this.clients=new Map();this.discovered=new Map();this.status=new Map();this.transports=new Map();}
 list(){return Object.entries(this.config()).map(([name,c])=>({name,transport:c.command?'stdio':'http',status:this.status.get(name)??'configured'}));}
 async client(name){
  if(this.closed)throw Error('MCP connections are closed');
  if(this.clients.has(name))return this.clients.get(name);
  const c=this.config()[name];if(!c)throw Error('등록된 MCP 연결을 선택해 주세요.');
  const promise=(async()=>{
   const client=new AdeMcpClient({name:'ade-platform',version:'1.0.0'},{capabilities:{}});
   let transport;
   if(c.command){const env={...getDefaultEnvironment(),...Object.fromEntries((c.env_vars??[]).filter(k=>process.env[k]!=null).map(k=>[k,process.env[k]])),...c.env,ADE_CONTROL_CHILD:'1'};delete env.ADE_BROKER_TOKEN;delete env.ADE_BROKER_URL;transport=new StdioClientTransport({command:c.command,args:c.args??[],env,stderr:'pipe'});}
   else{const headers={...c.http_headers};if(c.bearer_token_env_var&&process.env[c.bearer_token_env_var])headers.Authorization='Bearer '+process.env[c.bearer_token_env_var];for(const [header,key]of Object.entries(c.env_http_headers??{}))if(process.env[key])headers[header]=process.env[key];transport=new StreamableHTTPClientTransport(new URL(c.url),{requestInit:{headers},fetch:longOperationFetch});}
   this.transports.set(name,transport);
   try{await client.connect(transport,{timeout:(c.startup_timeout_sec??60)*1000});transport.stderr?.resume();if(this.closed){await transport.close();throw Error('MCP connections are closed');}this.status.set(name,'connected');return client;}
   catch(error){await transport.close().catch(()=>{});this.clients.delete(name);if(this.transports.get(name)===transport)this.transports.delete(name);if(!this.closed)this.status.set(name,/401|403|auth/i.test(error.message)?'needs-auth':'unavailable');throw Error(name+': '+(this.closed?'closed':this.status.get(name)));}
  })();this.clients.set(name,promise);return promise;
 }
 async inspect(args,signal){
  if(args.action==='list')return {servers:this.list()};const client=await this.client(args.server),options=operationOptions(this.config()[args.server]??{},signal);
  if(args.action==='tools'){const result=await client.listTools(args.cursor?{cursor:args.cursor}:{},options);if(this.closed)throw Error('MCP connections are closed');const names=args.cursor?(this.discovered.get(args.server)??new Set()):new Set();for(const t of result.tools)names.add(t.name);this.discovered.set(args.server,names);const c=this.config()[args.server];return {...result,tools:result.tools.filter(t=>(!c.enabled_tools||c.enabled_tools.includes(t.name))&&!c.disabled_tools?.includes(t.name)),instructions:client.getInstructions()??''};}
  if(args.action==='resources')return {resources:await client.listResources(args.cursor?{cursor:args.cursor}:{},options),templates:await client.listResourceTemplates({},options),instructions:client.getInstructions()??''};
  if(args.action==='read')return client.readResource({uri:args.uri},options);throw Error('지원하지 않는 조회입니다.');
 }
 async call({server,tool,argumentsJson,...extra},signal){
  const c=this.config()[server];if(!c||c.disabled_tools?.includes(tool)||(c.enabled_tools&&!c.enabled_tools.includes(tool)))throw Error('설정에서 허용된 도구가 아닙니다.');
  if(!this.discovered.get(server)?.has(tool))throw Error('먼저 connections tools로 실제 스키마와 지침을 읽으세요.');
  // 스키마를 검사하지 않는 길(네이티브 세션의 ade-mcp)로 예전 arguments 객체가 함께 오면, 그것을 버리고 빈 입력으로 실행하지 않는다.
  if(Object.keys(extra).length)throw Error('받지 않는 인자입니다: '+Object.keys(extra).join(', ')+'. 도구 입력 전체를 argumentsJson 하나에 JSON 객체 문자열로 넣어 주세요.');
  const args=toolArguments(argumentsJson);
  return (await this.client(server)).callTool({name:tool,arguments:args},undefined,operationOptions(c,signal));
 }
 async close(){this.closed=true;await Promise.allSettled([...this.transports.values()].map(t=>t.close()));this.transports.clear();this.clients.clear();this.discovered.clear();this.status.clear();}
}

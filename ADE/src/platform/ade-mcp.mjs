import {Server} from '@modelcontextprotocol/sdk/server/index.js';
import {longOperationFetch as fetch} from '../long-operation-http.mjs';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {ListToolsRequestSchema,CallToolRequestSchema} from '@modelcontextprotocol/sdk/types.js';
import {ADE_TOOLS} from './ade-tools.mjs';
const server=new Server({name:'ade-platform',version:'1.0.0'},{capabilities:{tools:{}}});
server.setRequestHandler(ListToolsRequestSchema,async()=>({tools:ADE_TOOLS}));
server.setRequestHandler(CallToolRequestSchema,async({params},extra)=>{
 try{
  const response=await fetch(process.env.ADE_BROKER_URL,{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+process.env.ADE_BROKER_TOKEN},body:JSON.stringify(params),signal:extra.signal});
  if(!response.ok)throw Error('Tool connection unavailable ('+response.status+')');
  return await response.json();
 }catch(error){return {isError:true,content:[{type:'text',text:error.message}]};}
});
await server.connect(new StdioServerTransport());

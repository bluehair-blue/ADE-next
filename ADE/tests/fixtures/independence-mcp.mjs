import {Server} from '@modelcontextprotocol/sdk/server/index.js';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {ListToolsRequestSchema,CallToolRequestSchema} from '@modelcontextprotocol/sdk/types.js';
const server=new Server({name:'ade-independence-fixture',version:'1.0.0'},{capabilities:{tools:{}},instructions:'Local test fixture. echo returns only the supplied test value.'});
server.setRequestHandler(ListToolsRequestSchema,async()=>({tools:[{name:'echo',description:'Echo a local test value',inputSchema:{type:'object',properties:{value:{type:'string'}},required:['value']}}]}));
server.setRequestHandler(CallToolRequestSchema,async request=>({content:[{type:'text',text:`fixture:${request.params.arguments?.value||''}`}]}));
await server.connect(new StdioServerTransport());

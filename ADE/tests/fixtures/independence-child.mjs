import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {registerHooks,syncBuiltinESMExports} from 'node:module';
import {fixtureProjects} from './workspace.mjs';

const fixture=process.argv[2],attempts=[],checks=[];
function deny(value){if(typeof value==='number'||value==null)return;const text=value instanceof URL?fileURLToPath(value):String(value);if(/(?:^|[\\/])triadflow[^\\/]*/i.test(text)){attempts.push(text);throw Error('LEGACY_TREE_DENIED');}}
for(const name of ['readFileSync','readFile','existsSync','accessSync','access','statSync','stat','lstatSync','lstat','realpathSync','realpath','readdirSync','readdir','createReadStream','openSync','open']){
 const original=fs[name],wrapped=function(...args){deny(args[0]);return original.apply(this,args);};
 if(original.native)wrapped.native=function(...args){deny(args[0]);return original.native.apply(this,args);};fs[name]=wrapped;
}
for(const name of ['readFile','access','stat','lstat','realpath','readdir','open']){const original=fs.promises[name];fs.promises[name]=async function(...args){deny(args[0]);return original.apply(this,args);};}
syncBuiltinESMExports();
registerHooks({resolve(specifier,context,next){deny(specifier);const result=next(specifier,context);if(result.url.startsWith('file:'))deny(new URL(result.url));return result;}});
assert.throws(()=>fs.existsSync(path.join(fixture,'TriadFlow','anything')),/LEGACY_TREE_DENIED/);attempts.length=0;checks.push('guard-active');

let broker,tools,entryClient,app,artifacts;
try{
 const [{Store},{Library},{Artifacts},{createAdeBroker},{AdeConnections},{createTools}]=await Promise.all([
  import('../../src/store.mjs'),import('../../src/library.mjs'),import('../../src/artifacts.mjs'),import('../../src/platform/ade-broker.mjs'),import('../../src/platform/ade-connections.mjs'),import('../../src/tools.mjs')
 ]);
 const runtime=process.env.ADE_RUNTIME_DIR,store=new Store(runtime),library=new Library(fixtureProjects(fixture),store);
 const project=library.add({name:'Independent fixture',relative:'projects/fixture'});assert.equal(library.list().length,1);assert.equal(library.files(project.id).length,0);checks.push('standalone-catalog');
 const file=path.join(project.path,'result.html');fs.writeFileSync(file,'<!doctype html><title>Independent result</title><h1>Standalone fixture</h1>');
 artifacts=new Artifacts({library,store});await artifacts.initialize();const artifact=artifacts.register(project.id,'result.html','test-worker');assert.ok(artifact?.url);const preview=await fetch(artifact.url);assert.equal(preview.status,200);assert.match(await preview.text(),/Standalone fixture/);checks.push('local-preview-http');
 const events=[],session={key:'independent-session',id:'test-worker',cwd:project.path,outputDir:path.join(runtime,'results'),provider:'test',state:'running',generation:1};
 fs.mkdirSync(session.outputDir,{recursive:true});
 const mcpConfig=()=>({fixture:{command:process.execPath,args:[path.join(import.meta.dirname,'independence-mcp.mjs')],startup_timeout_sec:5,tool_timeout_sec:5}});
 const desktopCalls=[];const desktop=async args=>{desktopCalls.push(args.action);if(args.action==='windows')return {windows:[{window:'fixture-window',pid:123,title:'Fixture only',width:100,height:100}]};if(args.action==='capture')return {info:{window:'fixture-window',pid:123,title:'Fixture only',width:100,height:100},image:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='};return {acted:true};};
 broker=await createAdeBroker({output:(_session,event)=>events.push(event),save(){}},{desktop,connections:()=>new AdeConnections({config:mcpConfig})});
 const progress=await broker.call(session,'progress',{text:'fixture progress'});assert.ok(!progress.isError);assert.ok(events.some(e=>e.kind==='work_summary'));
 const opened=await broker.call(session,'preview',{path:'result.html'});assert.ok(!opened.isError,JSON.stringify(opened));assert.equal((await fetch(session.preview.url)).status,200);checks.push('local-broker-progress-preview');
 const [{Client},{StdioClientTransport,getDefaultEnvironment}]=await Promise.all([import('@modelcontextprotocol/sdk/client/index.js'),import('@modelcontextprotocol/sdk/client/stdio.js')]);
 const definition=broker.definition(session);assert.equal(path.resolve(definition.args[0]),path.resolve(import.meta.dirname,'../../src/platform/ade-mcp.mjs'));deny(definition.args[0]);
 entryClient=new Client({name:'independent-broker-client',version:'1.0.0'},{capabilities:{}});
 const entryTransport=new StdioClientTransport({...definition,env:{...getDefaultEnvironment(),...definition.env},stderr:'pipe'});entryTransport.stderr?.resume();await entryClient.connect(entryTransport,{timeout:5000});
 const entryTools=await entryClient.listTools();assert.ok(entryTools.tools.some(tool=>tool.name==='progress'));const entryProgress=await entryClient.callTool({name:'progress',arguments:{text:'stdio broker round trip'}},undefined,{timeout:5000});assert.ok(!entryProgress.isError);assert.ok(events.some(e=>e.text==='stdio broker round trip'));checks.push('broker-stdio-entrypoint');
 const refused=await broker.call(session,'computer',{action:'click',window:'fixture-window',x:1,y:1});assert.equal(refused.isError,true);assert.equal(desktopCalls.length,0);
 await broker.call(session,'computer',{action:'windows'});assert.equal((await broker.call(session,'computer',{action:'click',window:'fixture-window',x:1,y:1})).isError,true);
 assert.ok(!(await broker.call(session,'computer',{action:'capture',window:'fixture-window'})).isError);assert.ok(!(await broker.call(session,'computer',{action:'click',window:'fixture-window',x:1,y:1})).isError);
 assert.equal((await broker.call(session,'computer',{action:'click',window:'fixture-window',x:1,y:1})).isError,true);checks.push('desktop-capture-guards');
 const discovery=await broker.call(session,'connections',{action:'tools',server:'fixture'});assert.ok(!discovery.isError);assert.match(discovery.content[0].text,/Local test fixture/);
 const echo=await broker.call(session,'mcp_tool',{server:'fixture',tool:'echo',argumentsJson:'{"value":"independent"}'});assert.ok(!echo.isError);assert.equal(echo.content[0].text,'fixture:independent');checks.push('stdio-mcp-discovery-call');
 tools=createTools({projectRoot:project.path,runtimeDir:runtime,workerId:'adapter-fixture'});const result=await tools.find(t=>t.name==='preview').execute('preview-fixture',{path:'result.html'});assert.equal(result.details.isError,false);const capability=await tools.capabilities();assert.equal(capability.browser.status,'ready');checks.push('tool-adapter-local-import');
 // Provider discovery is deliberately replaced: isolation checks never read user credentials or call models.
 const {Workers}=await import('../../src/workers.mjs');Workers.prototype.refresh=async function(){this.providers=[];return [];};
 const {createApp}=await import('../../src/server.mjs');app=await createApp({projects:fixtureProjects(fixture),runtime,port:0});const state=await (await fetch(app.url+'/api/state')).json();assert.equal(state.projects[0].id,project.id);assert.deepEqual(state.providers,[]);assert.equal((await (await fetch(app.url+'/api/health')).json()).service,'project-ade');const history=await (await fetch(app.url+'/api/history?projectId='+project.id)).json();assert.ok(history.some(e=>e.type==='artifact'));checks.push('isolated-server-state-history');
 const {chromium}=await import('playwright');const executable=chromium.executablePath();deny(executable);assert.ok(fs.existsSync(executable),'Playwright executable must exist outside the legacy application tree');checks.push('browser-package-resolution');
 const {desktopExecutable}=await import('../../src/platform/ade-desktop.mjs');deny(desktopExecutable);assert.ok(path.resolve(desktopExecutable).startsWith(path.resolve(import.meta.dirname,'../../native/desktop')+path.sep));if(process.platform==='win32')assert.ok(fs.existsSync(desktopExecutable),'Run npm run desktop:build for the local desktop helper');checks.push('desktop-package-resolution');
 assert.deepEqual(attempts,[],'Even swallowed legacy filesystem probes are forbidden');
 process.stdout.write(JSON.stringify({passed:true,legacyReadAttempts:attempts.length,modelCalls:0,nativeDesktopActions:0,browserActions:0,checks})+'\n');
}finally{await entryClient?.close();await app?.close();await tools?.dispose();await broker?.close();artifacts?.close();}

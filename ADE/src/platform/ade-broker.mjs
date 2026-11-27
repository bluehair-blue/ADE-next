import http from 'node:http';import crypto from 'node:crypto';import fs from 'node:fs';import path from 'node:path';
import {ADE_TOOLS} from './ade-tools.mjs';
import {listenOnSafePort} from '../safe-port.mjs';
import {createPreviewServer,devPreviewUrl,controlUrl} from './preview-server.mjs';
import {AdeConnections} from './ade-connections.mjs';
import {desktopCall,desktopExecutable} from './ade-desktop.mjs';
const text=value=>({content:[{type:'text',text:typeof value==='string'?value:JSON.stringify(value)}]});
const image=(bytes,extra)=>({content:[{type:'text',text:JSON.stringify(extra)},{type:'image',data:Buffer.from(bytes).toString('base64'),mimeType:'image/png'}]});
export async function createAdeBroker(hub,{desktop=desktopCall,connections=()=>new AdeConnections(),launchBrowser=()=>import('playwright').then(({chromium})=>chromium.launch({headless:true}))}={}){
 const previewServer=await createPreviewServer({debug:hub.debug}),actors=new Map(),tokens=new Map();let desktopQueue=Promise.resolve(),browser,closed=false;
 const actor=s=>{if(closed)throw Error('Tool broker is closed');let a=actors.get(s.key);if(!a){a={session:s,token:crypto.randomBytes(32).toString('hex'),connections:connections(),windows:new Map(),capture:null,operations:new Set(),queue:Promise.resolve()};actors.set(s.key,a);tokens.set(a.token,a);}return a;};
 const emit=(s,kind,value,id)=>hub.output(s,{id:id??crypto.randomUUID(),kind,text:value});
 async function publish(s,args){
  let value;
  if(args.url){const url=devPreviewUrl(args.url);if(controlUrl(url))throw Error('ADE 제어 화면은 프리뷰 대상이 아닙니다.');value={url,kind:'web',sourceUrl:url};}
  else {const file=path.resolve(s.cwd,args.path??'');const opened=previewServer.publish(file,[s.outputDir,s.cwd]);value={...opened,path:file,kind:/\.(png|jpe?g|gif|webp|svg)$/i.test(file)?'image':'web'};s.workspaceArtifacts??=[];if(!s.workspaceArtifacts.includes(file))s.workspaceArtifacts.push(file);}
  if(s.preview?.id)previewServer.revoke(s.preview.id);
  s.preview={...value,title:String(args.title||path.basename(args.path??'')||'라이브 프리뷰'),provider:s.provider,updatedAt:new Date().toISOString()};hub.save(s);return s.preview;
 }
 async function page(a){if(!a.page||a.page.isClosed()){
  await a.context?.close().catch(()=>{});a.context=null;a.observed=false;
  browser??=launchBrowser().catch(error=>{browser=undefined;throw error;});
  const launched=await browser;if(closed||a.stopping)throw Error('Tool session is closed');
  a.context=await launched.newContext({viewport:{width:1440,height:1000},acceptDownloads:false,serviceWorkers:'block'});
  if(closed||a.stopping){await a.context.close();a.context=null;throw Error('Tool session is closed');}
  await a.context.route('**/*',route=>{if(controlUrl(route.request().url()))return route.abort('blockedbyclient');return route.continue();});
  a.page=await a.context.newPage();a.page.setDefaultTimeout(15000);
 }return a.page;}
 async function captureBrowser(a,p){
  const bytes=await p.screenshot(),s=a.session,dir=s.outputDir??path.join(s.cwd,'outputs');fs.mkdirSync(dir,{recursive:true});const file=path.join(dir,'browser-'+s.id+'.png');fs.writeFileSync(file,bytes);await publish(s,{path:file,title:'브라우저 · '+await p.title()});return bytes;
 }
 async function useBrowser(a,args){
  if(args.action==='close'){await a.context?.close();a.context=null;a.page=null;a.observed=false;return text({closed:true});}
  const p=await page(a);
  if(args.action==='open'){const url=new URL(args.url);if(!['http:','https:'].includes(url.protocol)||url.username||url.password)throw Error('HTTP 또는 HTTPS 주소를 사용해 주세요.');if(controlUrl(url.href))throw Error('제어 앱 자체는 조작하지 않습니다.');await p.goto(url.href,{waitUntil:'domcontentloaded'});}
  else if(['click','fill','press'].includes(args.action)){
   if(!a.observed)throw Error('먼저 browser snapshot으로 현재 화면을 확인하세요.');
   const locator=args.role?p.getByRole(args.role,{name:args.name,exact:true}):args.selector?p.locator(args.selector):p.locator('body');
   if(args.action==='click')await locator.click();if(args.action==='fill')await locator.fill(args.text??'');if(args.action==='press')await locator.press(args.key??'Enter');
  }
  const snapshot=await p.locator('body').ariaSnapshot();a.observed=true;const bytes=await captureBrowser(a,p);
  return args.action==='screenshot'?image(bytes,{url:p.url(),title:await p.title()}):text({url:p.url(),title:await p.title(),snapshot});
 }
 async function useComputer(a,args,signal){
  const run=async()=>{
   if(signal.aborted)throw Error('작업을 중지했습니다.');
   if(args.action==='windows'){const result=await desktop(args,{signal});a.windows=new Map(result.windows.map(w=>[w.window,w]));return text(result);}
   if(!a.windows.has(args.window))throw Error('먼저 computer windows에서 대상 창을 확인하세요.');
   const prior=a.windows.get(args.window);
   if(args.action!=='capture'&&(!a.capture||a.capture.window!==args.window||Date.now()-a.capture.at>60000))throw Error('먼저 대상 창을 다시 캡처하세요.');
   const current=await desktop({action:'windows'},{signal}),found=current.windows.find(w=>w.window===args.window&&w.pid===prior.pid);
   if(!found)throw Error('대상 창이 바뀌었습니다. 다시 조회하세요.');
   if(args.action!=='capture'&&(found.width!==a.capture.width||found.height!==a.capture.height))throw Error('창 크기가 바뀌었습니다. 다시 캡처하세요.');
   const result=await desktop(args,{signal});a.capture=null;
   if(args.action==='capture'){
    a.capture={...result.info,at:Date.now()};const s=a.session,dir=s.outputDir??path.join(s.cwd,'outputs');fs.mkdirSync(dir,{recursive:true});const file=path.join(dir,'desktop-'+s.id+'.png');fs.writeFileSync(file,Buffer.from(result.image,'base64'));await publish(s,{path:file,title:'컴퓨터 · '+result.info.title});return image(Buffer.from(result.image,'base64'),result.info);
   }return text(result);
  };const pending=desktopQueue.then(run,run);desktopQueue=pending.then(()=>{},()=>{});return pending;
 }
 async function call(a,name,args){
  const s=a.session;if(a.stopping||!['running','permission'].includes(s.state)||s.stopRequested)throw Error('이 세션은 작업 중이 아닙니다.');
  if(!ADE_TOOLS.some(t=>t.name===name))throw Error('등록되지 않은 도구입니다.');
  const generation=s.generation,controller=new AbortController();a.operations.add(controller);const id=crypto.randomUUID();
  emit(s,'tool',name+' · '+(args.action??args.tool??args.title??'실행'),id+':start');
  try{
   let result;
   if(name==='progress'){if(typeof args.text!=='string'||!args.text.trim())throw Error('진행 설명이 비었습니다.');emit(s,'work_summary',args.text,id+':progress');result=text({published:true});}
   if(name==='preview')result=text(await publish(s,args));
   if(name==='browser'){const pending=a.queue.then(()=>{if(controller.signal.aborted||s.generation!==generation)throw Error('작업을 중지했습니다.');return useBrowser(a,args);});a.queue=pending.then(()=>{},()=>{});result=await pending;}
   if(name==='computer')result=await useComputer(a,args,controller.signal);
   if(name==='connections')result=text(await a.connections.inspect(args,controller.signal));
   if(name==='mcp_tool')result=await a.connections.call(args,controller.signal);
   if(controller.signal.aborted||s.generation!==generation)throw Error('작업 방향이 바뀌어 이전 호출을 종료했습니다.');
   if(!result.isError&&s.environment){const server=s.environment.mcpServers?.find(x=>x.name==='ade_platform');if(server)server.status='connected';s.environment.tools=[...new Set([...(s.environment.tools??[]),'ade_platform.'+name])];}
   emit(s,'tool_output',name+(result.isError?' · 실패':' · 완료'),id+':end');return result;
  }catch(error){const message=String(error.message).replace(/Bearer\s+[^\s]+|(?:sk-|AIza)[A-Za-z0-9_-]+/g,'[비공개]');emit(s,'tool_output',name+' · '+message,id+':end');return {...text(message),isError:true};}
  finally{a.operations.delete(controller);}
 }
 const server=http.createServer(async(req,res)=>{
  const reply=(status,value)=>{res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(value));};
  if(req.headers.host!==`127.0.0.1:${server.address().port}`||req.method!=='POST'||req.url!=='/call'||req.headers.origin)return reply(403,{error:'Not allowed'});
  const a=tokens.get((req.headers.authorization??'').replace(/^Bearer /,''));if(!a)return reply(403,{error:'Unknown session'});
  try{let size=0,chunks=[];for await(const chunk of req){size+=chunk.length;if(size>1024*1024)return reply(413,{error:'Request too large'});chunks.push(chunk);}const input=JSON.parse(Buffer.concat(chunks));reply(200,await call(a,input.name,input.arguments??{}));}catch(error){reply(400,{isError:true,content:[{type:'text',text:error.message}]});}
 });
 await listenOnSafePort(server,0,'127.0.0.1');server.unref();const url='http://127.0.0.1:'+server.address().port+'/call';
 return {
  environment(s){return {ADE_BROKER_URL:url,ADE_BROKER_TOKEN:actor(s).token};},
  definition(s){return {command:process.execPath,args:[path.join(import.meta.dirname,'ade-mcp.mjs')],env:this.environment(s)};},
  publish,call:(s,name,args)=>call(actor(s),name,args),resume(s){actor(s).stopping=false;},
  preview(s){if(s.preview?.path&&!s.preview.url?.startsWith(previewServer.origin+'/')){try{const opened=previewServer.publish(s.preview.path,[s.outputDir,s.cwd]);s.preview={...s.preview,...opened};}catch{return null;}}else if(s.preview?.sourceUrl&&!s.preview.path){try{const url=devPreviewUrl(s.preview.sourceUrl);if(controlUrl(url))return null;s.preview.url=url;}catch{return null;}}return s.preview??null;},
  capabilities(s){return {browser:{status:'ready'},computer:{status:fs.existsSync(desktopExecutable)?'ready':'unavailable'},mcp:actor(s).connections.list(),summaryPolicy:'provider_public_summaries_and_agent_progress'};},
  async stop(s){const a=actors.get(s.key);if(!a)return;a.stopping=true;for(const c of a.operations)c.abort();await a.context?.close().catch(()=>{});a.page=null;a.context=null;a.observed=false;a.capture=null;a.windows.clear();const old=a.connections;a.connections=connections();await old.close();},
  async close(){if(closed)return;closed=true;for(const a of actors.values())await this.stop(a.session);await (await browser?.catch(()=>null))?.close();previewServer.close();server.close();server.closeAllConnections();tokens.clear();actors.clear();}
 };
}

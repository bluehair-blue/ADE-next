// 실제 ADE 서버와 실제 Pi SDK 세션으로, 읽은 이미지가 줄어서 실리고 모델에는 최근 10장만 나가는지 본다. 모델 응답은 대본이다.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {createRequire} from 'node:module';
import {ModelRuntime} from '@earendil-works/pi-coding-agent';
import {InMemoryCredentialStore,createAssistantMessageEventStream} from '@earendil-works/pi-ai';
import {createApp} from '../src/server.mjs';
import {connectPiMonitor} from '../src/pi-monitor-client.mjs';
import {createPiHost} from '../src/pi-host.mjs';
import {DETAIL_LIMITS,IMAGE_GUIDE,IMAGE_LIMITS} from '../src/image-context.mjs';
import {fixtureProjects} from './fixtures/workspace.mjs';

const photon=createRequire(import.meta.resolve('@earendil-works/pi-coding-agent'))('@silvia-odwyer/photon-node');
function gradient(width,height,hue){
 const pixels=new Uint8Array(width*height*4);
 for(let y=0;y<height;y++)for(let x=0;x<width;x++)pixels.set([(x*255/width+hue)&255,(y*255/height)&255,(hue*3)&255,255],(y*width+x)*4);
 const image=new photon.PhotonImage(pixels,width,height);try{return Buffer.from(image.get_bytes());}finally{image.free();}
}
const usage={input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}};
const hashes=dir=>Object.fromEntries(fs.readdirSync(dir).sort().map(name=>[name,crypto.createHash('sha256').update(fs.readFileSync(path.join(dir,name))).digest('hex')]));

test('이미지 12장을 읽으면 줄인 사본이 실리고 다음 요청에는 최근 10장만 나간다',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-image-host-')),project=path.join(root,'projects','fixture'),cuts=path.join(project,'cuts');fs.mkdirSync(cuts,{recursive:true});
 for(let i=1;i<=12;i++)fs.writeFileSync(path.join(cuts,`cut${i}.png`),gradient(1700,900,i*20));
 const before=hashes(cuts),runtimeDir=path.join(root,'runtime');let app,monitor,host;const contexts=[];
 t.after(async()=>{await host?.runtime.session.abort();await host?.runtime.dispose();await host?.close();await monitor?.close();await app?.close();fs.rmSync(root,{recursive:true,force:true});});
 app=await createApp({projects:fixtureProjects(root),runtime:runtimeDir,port:0});
 app.workers.providers=[{id:'gpt',label:'GPT',name:'GPT',available:true,reason:'',model:'gpt-6-astra'}];app.workers.refresh=async()=>app.workers.providers;
 const modelRuntime=await ModelRuntime.create({credentials:new InMemoryCredentialStore(),modelsPath:null,refreshOnCreate:false,allowModelNetwork:false});modelRuntime.hasConfiguredAuth=()=>true;modelRuntime.getAuth=async()=>({auth:{apiKey:'mock'}});
 // 첫 응답은 12장을 한꺼번에 읽으라는 도구 호출이고, 둘째 응답은 글이다.
 modelRuntime.streamSimple=(model,context)=>{const stream=createAssistantMessageEventStream();queueMicrotask(()=>{contexts.push(context);const first=contexts.length===1;
  const message={role:'assistant',content:first?Array.from({length:12},(_,i)=>({type:'toolCall',id:'call'+(i+1),name:'read',arguments:{path:`cuts/cut${i+1}.png`}})):[{type:'text',text:'확인'}],api:model.api,provider:model.provider,model:model.id,usage,stopReason:first?'toolUse':'stop',timestamp:Date.now()};
  stream.push({type:'done',reason:message.stopReason,message});stream.end(message);});return stream;};
 monitor=await connectPiMonitor({runtimeDir,server:app.url,projectId:app.library.list()[0].id,provider:'gpt',model:'gpt-6-astra',onCommand:message=>host?.command(message)});
 host=await createPiHost({monitor,runtimeDir,triad:'off',modelRuntimeFactory:async()=>({modelRuntime,getModel:()=>modelRuntime.getModel('openai-codex','gpt-6-astra')})});await host.runtime.session.bindExtensions({});
 await host.runtime.session.prompt('컷을 모두 비교해 줘');await monitor.flush();

 assert.equal(contexts.length,2);
 assert.ok(host.runtime.session.systemPrompt.includes(IMAGE_GUIDE),'모델이 10장 한도를 안다');
 for(const name of ['image_info','image_region'])assert.ok(host.runtime.session.agent.state.tools.some(tool=>tool.name===name),name+' 도구가 모델에 보인다');
 const results=contexts[1].messages.filter(message=>message.role==='toolResult'),text=message=>message.content.filter(block=>block.type==='text').map(block=>block.text).join('\n'),image=message=>message.content.find(block=>block.type==='image');
 assert.equal(results.length,12);
 const byCall=Object.fromEntries(results.map(message=>[message.toolCallId,message]));
 for(const id of ['call1','call2']){assert.equal(image(byCall[id]),undefined);assert.match(text(byCall[id]),new RegExp(`Image removed from context: the conversation keeps only the most recent images \\(at most 10\\)\\. To see it again, read cuts/cut${id.slice(4)}\\.png\\.`));}
 for(let i=3;i<=12;i++){
  const message=byCall['call'+i],block=image(message);
  assert.equal(block.mimeType,'image/jpeg');assert.ok(block.data.length<=Math.ceil(IMAGE_LIMITS.maxImageBytes/3)*4);
  assert.match(text(message),/original 1700x900, \d+KB at /);assert.ok(text(message).includes(path.join(cuts,`cut${i}.png`)));
  assert.match(text(message),/shown as a 1568x830 JPEG copy\. Multiply coordinates by 1\.08 /);
 }
 // 세션 기록에는 12장 모두 줄인 사본으로 남는다. 빼는 것은 모델에 보내는 요청에서만이다.
 const stored=host.runtime.session.sessionManager.getBranch().filter(entry=>entry.message?.role==='toolResult').map(entry=>image(entry.message));
 assert.equal(stored.length,12);assert.ok(stored.every(block=>block?.mimeType==='image/jpeg'));
 assert.deepEqual(hashes(cuts),before,'원본 파일은 그대로다');
});

test('image_region의 세부본은 큰 본문이 허용되는 연결에서 바로 다음 요청에만 실리고, 그 뒤 요청에는 줄인 사본이 실린다',async t=>{
 let seed=11;const noise=()=>{seed=(seed*1103515245+12345)&0x7fffffff;return seed>>16&255;};
 const pixels=new Uint8Array(900*900*4).map((_,i)=>i%4===3?255:noise()),image=new photon.PhotonImage(pixels,900,900),sheet=Buffer.from(image.get_bytes());image.free();
 const cap=Math.ceil(IMAGE_LIMITS.maxImageBytes/3)*4,regionBlock=context=>context.messages.find(message=>message.role==='toolResult').content.find(block=>block.type==='image');
 for(const allowed of [true,false]){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-image-detail-')),project=path.join(root,'projects','fixture');fs.mkdirSync(project,{recursive:true});fs.writeFileSync(path.join(project,'sheet.png'),sheet);
  const runtimeDir=path.join(root,'runtime');let app,monitor,host;const contexts=[],asked=[],sizes=[];
  t.after(async()=>{await host?.runtime.session.abort();await host?.runtime.dispose();await host?.close();await monitor?.close();await app?.close();fs.rmSync(root,{recursive:true,force:true});});
  app=await createApp({projects:fixtureProjects(root),runtime:runtimeDir,port:0});
  app.workers.providers=[{id:'gpt',label:'GPT',name:'GPT',available:true,reason:'',model:'gpt-6-astra'}];app.workers.refresh=async()=>app.workers.providers;
  const modelRuntime=await ModelRuntime.create({credentials:new InMemoryCredentialStore(),modelsPath:null,refreshOnCreate:false,allowModelNetwork:false});modelRuntime.hasConfiguredAuth=()=>true;modelRuntime.getAuth=async()=>({auth:{apiKey:'mock'}});
  modelRuntime.streamSimple=(model,context)=>{const stream=createAssistantMessageEventStream();queueMicrotask(()=>{contexts.push(context);const first=contexts.length===1;
   const message={role:'assistant',content:first?[{type:'toolCall',id:'region1',name:'image_region',arguments:{path:'sheet.png',x:0,y:0,width:900,height:900}}]:[{type:'text',text:'읽었다'}],api:model.api,provider:model.provider,model:model.id,usage,stopReason:first?'toolUse':'stop',timestamp:Date.now()};
   stream.push({type:'done',reason:message.stopReason,message});stream.end(message);});return stream;};
  monitor=await connectPiMonitor({runtimeDir,server:app.url,projectId:app.library.list()[0].id,provider:'gpt',model:'gpt-6-astra',onCommand:message=>host?.command(message)});
  host=await createPiHost({monitor,runtimeDir,triad:'off',modelRuntimeFactory:async()=>({modelRuntime,getModel:()=>modelRuntime.getModel('openai-codex','gpt-6-astra'),acceptsLargeBody:async(model,context)=>{asked.push(model.id);sizes.push(context.messages.flatMap(message=>Array.isArray(message.content)?message.content:[]).filter(block=>block.type==='image').map(block=>block.data.length));return allowed;}})});await host.runtime.session.bindExtensions({});
  await host.runtime.session.prompt('시트의 글자를 읽어 줘');await host.runtime.session.prompt('다음 일');await monitor.flush();
  assert.equal(contexts.length,3);assert.ok(asked.length>=3&&asked.every(id=>id==='gpt-6-astra'),'요청마다 그 모델로 갈 수 있는지 묻는다');
  assert.ok(sizes.flat().every(size=>size<=cap),'창에 드는지는 줄인 뒤의 메시지로 묻는다');
  const next=regionBlock(contexts[1]),later=regionBlock(contexts[2]);
  if(allowed){assert.ok(next.data.length>cap&&next.data.length<=Math.ceil(DETAIL_LIMITS.maxImageBytes/3)*4,'바로 다음 요청에는 세부본이 실린다');}
  else assert.ok(next.data.length<=cap,'큰 본문이 허용되지 않으면 처음부터 줄인 사본이다');
  assert.equal(later.mimeType,'image/jpeg');assert.ok(later.data.length<=cap,'모델이 답한 뒤에는 줄인 사본이 실린다');
 }
});

// Vertex 경로 전환의 현황을 보고, 리전별 모델 제공 여부와 나가는 길을 실제 호출로 확인한다.
// 사용: node scripts/vertex-routes.mjs show [--model 모델]
//       node scripts/vertex-routes.mjs probe --model 모델[,모델] [--locations 리전,리전] [--write-config]
//       node scripts/vertex-routes.mjs check --model 모델 [--location 리전]
// probe와 check는 출력 16토큰짜리 요청을 실제로 보내므로 사용량이 든다. 프로젝트 ID, 토큰, Worker 주소, 오류 본문은 출력하지 않는다.
import fs from 'node:fs';
import path from 'node:path';
import {parseArgs} from 'node:util';
import {pathToFileURL} from 'node:url';
import {runtimeDir as defaultRuntimeDir} from '../src/config.mjs';
import {SharedCredentialStore} from '../src/model-runtime.mjs';
import {readEgressHub,hubRequest} from '../src/egress-hub.mjs';
import {readVertexLocation,VERTEX_LOCATION} from '../src/vertex-location.mjs';
import {readVertexRoutes,routesFile,routeStatsFile,createRouteBook,vertexHost,DEFAULT_LOCATIONS,MAX_ATTEMPTS} from '../src/vertex-routes.mjs';

export const USAGE='사용법: node scripts/vertex-routes.mjs show [--model 모델] | probe --model 모델[,모델] [--locations 리전,리전] [--write-config] | check --model 모델 [--location 리전]';
const BODY=JSON.stringify({contents:[{role:'user',parts:[{text:'Reply with the single word OK.'}]}],generationConfig:{maxOutputTokens:16}});
const PARALLEL=6,TIMEOUT_MS=150_000;

/**
 * 탐색 응답이 말해 주는 것: present(모델이 있다), missing(없거나 그 리전이 받지 않는다), unknown(혼잡이나 오류라 알 수 없다).
 * 400·403은 기본 리전이 같은 요청에 200을 줬을 때만 그 리전의 거절로 본다. 자격이나 요청이 잘못됐을 때 모든 리전을 없다고 적지 않기 위해서다.
 */
export const probeVerdict=(status,{baseWorks=false}={})=>status>=200&&status<300?'present':status===404||(baseWorks&&(status===400||status===403))?'missing':'unknown';
// 오류 본문의 메시지에는 프로젝트 ID가 들어갈 수 있어 Google의 상태 이름(NOT_FOUND 등)만 꺼낸다.
const errorName=text=>{try{const parsed=JSON.parse(text);return (Array.isArray(parsed)?parsed[0]:parsed)?.error?.status??null;}catch{return null;}};
const seconds=ms=>ms==null?'-':(ms/1000).toFixed(1)+'s';

async function vertexAccess(runtimeDir){
 const credential=await new SharedCredentialStore({runtimeDir}).read('google-vertex');
 if(!credential?.env?.GOOGLE_CLOUD_PROJECT)throw Error('Vertex 자격증명이나 프로젝트를 찾지 못했습니다.');
 const {GoogleAuth}=await import('google-auth-library');
 const client=await new GoogleAuth({keyFilename:credential.env.GOOGLE_APPLICATION_CREDENTIALS,scopes:['https://www.googleapis.com/auth/cloud-platform']}).getClient();
 return {project:credential.env.GOOGLE_CLOUD_PROJECT,token:async()=>(await client.getAccessToken()).token};
}

/** 짧은 요청 하나. through: 거칠 허브 설정(없으면 직접). 돌려주는 값에는 상태, 걸린 시간, 오류 상태 이름만 있다. */
export async function sendTiny({model,location,access,through=null,fetchImpl=fetch}){
 const url=`https://${vertexHost(location)}/v1/projects/${access.project}/locations/${location}/publishers/google/models/${model}:streamGenerateContent?alt=sse`;
 const init={method:'POST',headers:{authorization:`Bearer ${await access.token()}`,'content-type':'application/json'},body:BODY,signal:AbortSignal.timeout(TIMEOUT_MS)};
 const started=Date.now();
 try{
  const response=await fetchImpl(...(through?hubRequest(url,init,through):[url,init])),firstByteMs=Date.now()-started,text=await response.text();
  return {status:response.status,firstByteMs,totalMs:Date.now()-started,placement:response.headers.get('cf-placement'),error:response.ok?null:errorName(text)};
 }catch(error){return {status:null,firstByteMs:null,totalMs:Date.now()-started,placement:null,error:error.name};}
}

async function pooled(items,work){
 const results=new Array(items.length);let next=0;
 await Promise.all(Array.from({length:Math.min(PARALLEL,items.length)},async()=>{for(;;){const index=next++;if(index>=items.length)return;results[index]=await work(items[index]);}}));
 return results;
}

function show({runtimeDir,model,out}){
 const snapshot=createRouteBook({file:routeStatsFile(runtimeDir)}).snapshot(),config=readVertexRoutes({runtimeDir}),hub=readEgressHub({runtimeDir});
 out(`지금 ${String(snapshot.hour).padStart(2,'0')}시대 · 기본 리전 ${readVertexLocation({runtimeDir})} · 경로 전환 설정 ${config?`켜짐(후보 리전 ${config.locations.length}곳, 시도 한도 ${config.maxAttempts})`:'없음(기본 리전 안에서 Worker와 직접만)'} · Worker ${hub?.providers.includes('google-vertex')?`켜짐${hub.alternates.length?` + ${hub.alternates.map(a=>a.name).join(', ')}`:''}`:'꺼짐'}`);
 const models=Object.entries(snapshot.models).filter(([id])=>!model||id===model);
 if(!models.length)out('기록이 없습니다.');
 for(const [id,entry] of models){
  out(`\n${id}`);
  if(entry.missing.length)out(`  모델이 없는 리전: ${entry.missing.join(', ')}`);
  for(const row of entry.routes)out(`  ${row.id.padEnd(34)} 점수 ${row.score.toFixed(2)} · 이 시간대 성공 ${row.ok.toFixed(1)} 실패 ${row.fail.toFixed(1)} · 첫 응답 ${seconds(row.firstByteMs)}${row.heldUntil?` · ${new Date(row.heldUntil).toLocaleTimeString('ko-KR',{hour:'2-digit',minute:'2-digit'})}까지 미룸(${row.failure})`:''}`);
 }
}

async function probe({runtimeDir,models,locations,writeConfig,out,fetchImpl,access}){
 access??=await vertexAccess(runtimeDir);
 const book=createRouteBook({file:routeStatsFile(runtimeDir)}),base=readVertexLocation({runtimeDir}),present=new Set();
 const targets=[...new Set([base,...locations])];
 for(const model of models){
  const results=await pooled(targets,async location=>({location,...await sendTiny({model,location,access,fetchImpl})}));
  const baseWorks=probeVerdict(results.find(result=>result.location===base)?.status)==='present';
  out(`\n${model}`);
  for(const {location,status,firstByteMs,error} of results){
   const verdict=probeVerdict(status,{baseWorks});
   // 기본 리전은 없다고 적지 않는다(경로 순서도 기본 리전의 그 표시는 보지 않는다).
   if(verdict==='present'){book.mark(model,location,true);present.add(location);}else if(verdict==='missing'&&location!==base)book.mark(model,location,false);
   out(`  ${location.padEnd(26)} ${String(status??'연결 실패').padEnd(6)} ${verdict==='present'?'있음':verdict==='missing'?'없음':'알 수 없음'} ${seconds(firstByteMs)}${error?` (${error})`:''}`);
  }
 }
 if(writeConfig){
  const found=targets.filter(location=>location!==base&&present.has(location)),file=routesFile(runtimeDir);
  let previous={};try{previous=JSON.parse(fs.readFileSync(file,'utf8').replace(/^﻿/,''));}catch(error){if(error.code!=='ENOENT')throw error;}
  const next={enabled:true,maxAttempts:MAX_ATTEMPTS,...previous,locations:found};
  fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,JSON.stringify(next,null,2)+'\n');
  out(`\nvertex-routes.json에 후보 리전 ${found.length}곳을 적었습니다: ${found.join(', ')||'(없음)'}${next.enabled===false?' · enabled가 false라 경로 전환은 꺼져 있습니다':''}`);
 }
}

async function check({runtimeDir,model,location,out,fetchImpl,access}){
 access??=await vertexAccess(runtimeDir);
 const hub=readEgressHub({runtimeDir}),relay=hub?.providers.includes('google-vertex')?hub:null;
 const ways=[...(relay?[['hub',relay],...relay.alternates.map(alternate=>['hub:'+alternate.name,{...relay,origin:alternate.origin}])]:[]),['direct',null]];
 out(`${model} · ${location}`);
 for(const [via,through] of ways){
  const {status,firstByteMs,totalMs,placement,error}=await sendTiny({model,location,access,through,fetchImpl});
  out(`  ${via.padEnd(12)} ${String(status??'연결 실패').padEnd(6)} 첫 응답 ${seconds(firstByteMs)} · 전체 ${seconds(totalMs)}${placement?` · ${placement}`:''}${error?` (${error})`:''}`);
 }
}

// access: 검사가 넣는 가짜 자격({project, token()}). 없으면 ADE가 쓰는 Vertex 자격증명을 읽는다.
export async function main(argv,{out=console.log,fetchImpl=fetch,runtimeDir=defaultRuntimeDir,access}={}){
 const {values,positionals}=parseArgs({args:argv,allowPositionals:true,options:{model:{type:'string'},locations:{type:'string'},location:{type:'string'},'write-config':{type:'boolean'}}});
 const command=positionals[0],models=(values.model??'').split(',').map(text=>text.trim()).filter(Boolean);
 const listed=(values.locations?values.locations.split(',').map(text=>text.trim()).filter(Boolean):null);
 for(const location of [...(listed??[]),...(values.location?[values.location]:[])])if(!VERTEX_LOCATION.test(location))throw Error(`리전 이름이 아닙니다: ${location}`);
 if(command==='show')return show({runtimeDir,model:models[0],out});
 if(command==='probe'&&models.length)return probe({runtimeDir,models,locations:listed??readVertexRoutes({runtimeDir})?.locations??DEFAULT_LOCATIONS,writeConfig:!!values['write-config'],out,fetchImpl,access});
 if(command==='check'&&models.length===1)return check({runtimeDir,model:models[0],location:values.location??readVertexLocation({runtimeDir}),out,fetchImpl,access});
 throw Error(USAGE);
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)main(process.argv.slice(2)).catch(error=>{console.error(error.message);process.exitCode=1;});

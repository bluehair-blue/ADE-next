import fs from 'node:fs';
import path from 'node:path';
import {listDebugFiles,iterateDebugFiles,sanitizeDebug} from './debug-log.mjs';
import {resolveInside} from './library.mjs';

// The reader is bounded; downloads retain the complete files, including sidecars.
export async function debugInventory(runtimeDir){return listDebugFiles({runtimeDir});}
export function debugFile(runtimeDir,relative){
 if(!relative||path.isAbsolute(relative)||!['.json','.jsonl'].includes(path.extname(relative)))throw Object.assign(Error('Invalid debug file'),{status:400});
 const directory=path.join(runtimeDir,'debug');if(fs.lstatSync(directory).isSymbolicLink())throw Object.assign(Error('Debug root is a symbolic link'),{status:400});
 const file=resolveInside(directory,relative);
 if(!fs.statSync(file).isFile())throw Object.assign(Error('Debug file not found'),{status:404});
 return file;
}
export async function debugRecords(runtimeDir,params){
 const limit=Math.min(1000,Math.max(1,Number(params.get('limit'))||200)),q=(params.get('q')||'').toLowerCase(),component=params.get('component'),level=params.get('level'),event=params.get('event');
 const requested=params.get('file');let inventory;
 if(requested){const file=debugFile(runtimeDir,requested),stat=await fs.promises.stat(file);inventory={files:[{path:requested,bytes:stat.size,modifiedAt:stat.mtime.toISOString()}],totalFiles:1,filesTruncated:false,error:null};}
 else inventory=await listDebugFiles({runtimeDir,eventsOnly:true,component,limit:200});
 const files=inventory.files.filter(f=>f.path.endsWith('.jsonl'));
 const newer=(a,b)=>a.loggerId&&a.loggerId===b.loggerId?(b.seq||0)-(a.seq||0):String(b.at).localeCompare(String(a.at))||(b.elapsedMs||0)-(a.elapsedMs||0);
 let remaining=8*1024*1024,truncated=inventory.filesTruncated,matched=0,peakRetainedRecords=0;const records=[],scanned=[];
 function retain(record,file){matched++;const value={...record,_file:file};let low=0,high=records.length;while(low<high){const middle=(low+high)>>>1;if(newer(records[middle],value)<=0)low=middle+1;else high=middle;}if(low<limit){records.splice(low,0,value);if(records.length>limit)records.pop();}peakRetainedRecords=Math.max(peakRetainedRecords,records.length);}
 for(const file of files){
  if(remaining<=0){truncated=true;break;}
  const actual=debugFile(runtimeDir,file.path),size=(await fs.promises.stat(actual)).size,length=Math.min(size,remaining,2*1024*1024),start=size-length;
  if(!length){scanned.push(file.path);continue;}
  let carry='',skipPartial=start>0;if(skipPartial)truncated=true;
  const consume=line=>{if(!line)return;if(q&&!line.toLowerCase().includes(q))return;try{const record=JSON.parse(line);if(component&&record.component!==component||level&&record.level!==level||event&&record.event!==event)return;retain(record,file.path);}catch{truncated=true;}};
  for await(const chunk of fs.createReadStream(actual,{start,end:size-1,highWaterMark:64*1024,encoding:'utf8'})){
   remaining-=Buffer.byteLength(chunk);carry+=chunk;let position;
   while((position=carry.indexOf('\n'))>=0){const line=carry.slice(0,position);carry=carry.slice(position+1);if(skipPartial){skipPartial=false;continue;}consume(line);}
  }
  if(carry&&!skipPartial)consume(carry);
  scanned.push(file.path);
 }
 return {records,files:inventory.files,totalFiles:inventory.totalFiles,filesTruncated:inventory.filesTruncated,truncated:truncated||matched>limit,scanned,scannedBytes:8*1024*1024-remaining,peakRetainedRecords,matched,limit,error:inventory.error};
}

async function send(res,value){if(res.destroyed)throw Error('Download disconnected');if(!res.write(value))await new Promise((resolve,reject)=>{const cleanup=()=>{res.off('drain',drain);res.off('close',close);res.off('error',error);};const drain=()=>{cleanup();resolve();},close=()=>{cleanup();reject(Error('Download disconnected'));},error=e=>{cleanup();reject(e);};res.once('drain',drain);res.once('close',close);res.once('error',error);});}
export async function debugBundle(res,{runtimeDir,snapshot,logger}){
 await logger.flush();const iterator=iterateDebugFiles({runtimeDir});
 try{let next=await iterator.next();
 // Each file's size is captured as it is enumerated; the complete inventory is never retained.
 res.writeHead(200,{'content-type':'application/json; charset=utf-8','content-disposition':'attachment; filename="ade-debug-'+new Date().toISOString().replace(/[:.]/g,'-')+'.json"','cache-control':'no-store','x-content-type-options':'nosniff'});
 await send(res,JSON.stringify({format:'ade-debug-bundle-v1',generatedAt:new Date().toISOString(),note:'Complete files enumerated during export; each file size is captured before reading it. Concurrent final JSONL lines can be partial. Binary bodies are metadata. State is sanitized; credentials and MCP configuration are excluded.',runtime:{node:process.version,platform:process.platform,arch:process.arch,pid:process.pid},logger:logger.status(),snapshot:sanitizeDebug(snapshot)}).slice(0,-1)+',"files":[');
 let first=true;
 while(!next.done){const entry=next.value;
  const file=debugFile(runtimeDir,entry.path);
  if(!first)await send(res,',');first=false;
  await send(res,JSON.stringify({path:entry.path,bytes:entry.bytes,modifiedAt:entry.modifiedAt}).slice(0,-1)+',"content":"');
  if(entry.bytes)for await(const chunk of fs.createReadStream(file,{encoding:'utf8',start:0,end:entry.bytes-1})){await send(res,JSON.stringify(chunk).slice(1,-1));}
  await send(res,'"}');
  next=await iterator.next();
 }
 await send(res,']}');res.end();
 }finally{await iterator.return();}
}

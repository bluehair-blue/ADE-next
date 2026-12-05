import fs from 'node:fs';
import path from 'node:path';
import {conversationKey} from './state-db.mjs';
import {sameFilePath} from './pi-resume-guard.mjs';

const UNTITLED='제목 없는 세션';
const CONTROL_SEQUENCES=/\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-9;?]*[ -/]*[@-~]|[@-Z\\-_])|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;

export function stripTerminalControl(text){
 return String(text??'').replace(CONTROL_SEQUENCES,'');
}

function flatLine(text){
 return stripTerminalControl(text).replace(/\s+/g,' ').trim();
}

function cutChars(text,limit){
 const chars=[...String(text??'')];
 return chars.length>limit?chars.slice(0,Math.max(1,limit-1)).join('')+'…':String(text??'');
}

function extractMessageParts(message){
 const content=message?.content;
 if(typeof content==='string'){
  return {text:content.trim(),images:0,tools:0};
 }
 if(!Array.isArray(content))return {text:'',images:0,tools:0};
 const texts=[];let images=0,tools=0;
 for(const part of content){
  if(!part||typeof part!=='object')continue;
  if(part.type==='text'&&typeof part.text==='string')texts.push(part.text);
  else if(part.type==='image')images++;
  else if(part.type==='toolCall'||part.type==='tool_use')tools++;
 }
 return {text:texts.join('\n').trim(),images,tools};
}

function shortenBody(text,{maxLines=3,maxChars=160}={}){
 const rawLines=stripTerminalControl(text).replace(/\r\n/g,'\n').split('\n').map(l=>l.trimEnd()).filter((l,i,arr)=>l.trim()!==''||(i>0&&arr[i-1].trim()!==''));
 if(!rawLines.length)return {lines:[],truncated:false};
 const lines=[];let used=0,truncated=false;
 for(let i=0;i<rawLines.length;i++){
  const line=rawLines[i].trim();
  if(!line)continue;
  if(lines.length>=maxLines){truncated=true;break;}
  const remaining=maxChars-used;
  if(remaining<=1){truncated=true;break;}
  const chars=[...line];
  if(chars.length>remaining){
   lines.push(chars.slice(0,remaining-1).join('')+'…');
   truncated=true;
   break;
  }
  lines.push(line);
  used+=chars.length;
  if(i<rawLines.length-1&&lines.length===maxLines){
   if(rawLines.slice(i+1).some(rest=>rest.trim())){
    lines[lines.length-1]=cutChars(lines[lines.length-1],Math.max(2,remaining));
    if(!lines[lines.length-1].endsWith('…'))lines[lines.length-1]+='…';
    truncated=true;
   }
   break;
  }
 }
 return {lines,truncated};
}

function* readJsonlLines(file){
 const fd=fs.openSync(file,'r'),chunk=Buffer.allocUnsafe(65536);let carry=[];
 try{
  for(let read=fs.readSync(fd,chunk,0,chunk.length,null);read>0;read=fs.readSync(fd,chunk,0,chunk.length,null)){
   let start=0;
   for(let idx=chunk.indexOf(10,start);idx>=0&&idx<read;idx=chunk.indexOf(10,start)){
    const part=chunk.subarray(start,idx);
    yield (carry.length?Buffer.concat([...carry,part]):part).toString('utf8');
    carry=[];start=idx+1;
   }
   if(start<read)carry.push(Buffer.from(chunk.subarray(start,read)));
  }
  if(carry.length)yield Buffer.concat(carry).toString('utf8');
 }finally{fs.closeSync(fd);}
}

// JSONL 대화 파일에서 TUI 미리보기용 짧막한 턴 요약 목록을 만든다.
export function summarizeSessionFile(file,{maxCharsPerTurn=160,maxLinesPerTurn=3,headTurns=3,tailTurns=30}={}){
 let sessionId='',cwd='',sessionName='',firstUser='',startedAt=0;
 const turns=[];
 for(const raw of readJsonlLines(file)){
  if(!raw.trim())continue;
  let row;try{row=JSON.parse(raw);}catch{continue;}
  if(row.type==='session'&&!sessionId){
   sessionId=row.id||'';cwd=row.cwd||'';startedAt=Date.parse(row.timestamp)||0;continue;
  }
  if(row.type==='session_info'&&typeof row.name==='string'&&row.name.trim()){
   sessionName=row.name.trim();continue;
  }
  if(row.type==='compaction'){
   turns.push({kind:'compaction',at:row.timestamp||null});continue;
  }
  if(row.type==='message'&&['user','assistant'].includes(row.message?.role)){
   const {text,images,tools}=extractMessageParts(row.message);
   if(!text&&!images&&!tools)continue;
   if(row.message.role==='user'&&!firstUser&&text)firstUser=cutChars(flatLine(text),140);
   const badges=[];
   if(images>0)badges.push(`이미지 ${images}장`);
   if(tools>0)badges.push(`도구 ${tools}건`);
   const {lines,truncated}=shortenBody(text,{maxLines:maxLinesPerTurn,maxChars:maxCharsPerTurn});
   turns.push({kind:'turn',role:row.message.role,at:row.timestamp||row.message.timestamp||null,lines,badges,truncated});
  }
 }
 const messageTurns=turns.filter(t=>t.kind==='turn');
 const totalTurns=messageTurns.length;
 let items=turns;
 if(turns.length>headTurns+tailTurns+3){
  const omitted=turns.length-headTurns-tailTurns;
  items=[...turns.slice(0,headTurns),{kind:'omitted',count:omitted},...turns.slice(-tailTurns)];
 }
 const stat=fs.statSync(file);
 return {
  sessionId,
  cwd,
  title:cutChars(flatLine(sessionName||firstUser||UNTITLED),140)||UNTITLED,
  startedAt:startedAt||stat.birthtimeMs||stat.mtimeMs,
  updatedAt:stat.mtimeMs,
  totalTurns,
  shownTurns:items.filter(t=>t.kind==='turn').length,
  items,
 };
}

// ADE 서버가 끊겼을 때 로컬 runtimeDir에서 현재 프로젝트의 Pi 세션만 읽어 폴백 카탈로그를 만든다.
export function loadLocalProjectSessions({runtimeDir,project,workerId}){
 if(!runtimeDir||!project?.path||!workerId)return {projects:[]};
 const dir=path.join(runtimeDir,'pi',workerId,'sessions');
 let entries;try{entries=fs.readdirSync(dir,{withFileTypes:true});}catch{return {projects:[{id:project.id,name:project.name,path:project.path,sessionCount:0,lastUpdatedAt:0,sessions:[]}]};}
 const sessions=[];
 for(const entry of entries){
  if(!entry.isFile()||!entry.name.endsWith('.jsonl'))continue;
  const file=path.join(dir,entry.name);
  try{
   const summary=summarizeSessionFile(file,{maxCharsPerTurn:120,maxLinesPerTurn:1,headTurns:1,tailTurns:1});
   if(!summary.sessionId||!summary.cwd||!sameFilePath(summary.cwd,project.path))continue;
   const key=conversationKey(file);
   if(!key)continue;
   sessions.push({
    key,sessionId:summary.sessionId,file,owner:workerId,projectId:project.id,
    title:summary.title,startedAt:summary.startedAt,updatedAt:summary.updatedAt,
    messageCount:summary.totalTurns,active:false,activeWorkerId:null,activeSurfaceId:null,
   });
  }catch{}
 }
 sessions.sort((a,b)=>b.updatedAt-a.updatedAt||a.key.localeCompare(b.key));
 return {
  offline:true,
  projects:[{id:project.id,name:project.name,path:project.path,sessionCount:sessions.length,lastUpdatedAt:sessions[0]?.updatedAt??0,sessions}],
 };
}

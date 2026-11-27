// 공급자에 보낸 요청의 감사 기록(workers/<워커>/requests/<요청>.json)을 쓰고 읽는다.
//
// 대화가 길어지면 요청마다 그때까지의 대화 전체가 본문에 다시 들어간다. 요청을 통째로 저장하면 같은 메시지와 이미지가
// 요청 수만큼 쌓여서, 이미지 146장이 든 세션 하나가 요청 기록 20GB를 만들었다.
// 그래서 큰 조각(배열의 항목, 긴 문자열)은 내용의 해시를 이름으로 한 번만 저장하고(requests/parts/<해시>.json),
// 기록에는 그 참조만 남긴다. 읽을 때 원래 모양으로 되돌리므로 조회 결과는 통째로 저장했을 때와 같다.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const PART_KEY='$adePart';
export const PARTS_FORMAT=1;
// 이보다 작은 조각은 참조(해시 64자)로 바꿔도 줄어드는 것이 없다.
const ITEM_BYTES=512,STRING_CHARS=2048;
const HASH=/^[a-f0-9]{64}$/;

// 기록을 쓴다. parts가 false이면 예전처럼 통째로 쓴다(이 형식을 읽지 못하는 예전 서버가 떠 있을 때).
// 돌려주는 값: file(쓴 파일), bytes(통째로 썼다면 차지했을 크기), storedBytes(이번에 실제로 더해진 크기), newParts, reusedParts.
export function writeRequestRecord(dir,id,record,{parts=true}={}){
 fs.mkdirSync(dir,{recursive:true});
 const file=path.join(dir,id+'.json'),whole=JSON.stringify(record),bytes=Buffer.byteLength(whole);
 // 본문에 참조와 같은 이름의 키가 이미 있으면 되돌릴 때 구분할 수 없으므로 통째로 쓴다.
 if(!parts||whole.includes('"'+PART_KEY+'"')){const text=JSON.stringify(record,null,2);fs.writeFileSync(file,text);return {file,bytes,storedBytes:Buffer.byteLength(text),newParts:0,reusedParts:0,format:'plain'};}
 const partsDir=path.join(dir,'parts'),result={file,bytes,storedBytes:0,newParts:0,reusedParts:0,format:'parts'};let ready=false;
 const text=splitRecord(record,(hash,body)=>{
  if(!ready){fs.mkdirSync(partsDir,{recursive:true});ready=true;}
  // 같은 내용은 이미 있으므로 다시 쓰지 않는다. 다른 프로세스가 동시에 써도 내용이 같아 문제가 없다.
  try{fs.writeFileSync(path.join(partsDir,hash+'.json'),body,{flag:'wx'});result.newParts++;result.storedBytes+=Buffer.byteLength(body);}
  catch(error){if(error.code!=='EEXIST')throw error;result.reusedParts++;}
 });
 fs.writeFileSync(file,text);result.storedBytes+=Buffer.byteLength(text);
 return result;
}

// 기록에서 큰 조각을 떼어 keep(해시, 조각 글)에 넘기고, 참조만 남은 기록의 글을 돌려준다.
// 조각은 한 단계만 뗀다(조각 안에 다시 참조를 두지 않는다). 읽는 쪽이 단순해지고, 메시지 하나가 조각 하나가 된다.
function splitRecord(record,keep){
 const put=body=>{const hash=crypto.createHash('sha256').update(body).digest('hex');keep(hash,body);return {[PART_KEY]:hash};};
 const walk=value=>{
  if(typeof value==='string')return value.length>=STRING_CHARS?put(JSON.stringify(value)):value;
  if(Array.isArray(value))return value.map(item=>{if(item&&typeof item==='object'){const body=JSON.stringify(item);if(body.length>=ITEM_BYTES)return put(body);}return walk(item);});
  if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([key,item])=>[key,walk(item)]));
  return value;
 };
 return JSON.stringify({...walk(record),partsFormat:PARTS_FORMAT},null,2);
}

// 예전에 통째로 쓴 기록을 그 폴더 안에서 조각 형식으로 바꾼다. apply가 false이면 얼마나 줄어드는지만 센다(파일을 건드리지 않는다).
// 바꿀 때는 새 기록을 옆에 쓰고, 되돌려 읽은 값이 원본과 글자까지 같은지 확인한 뒤에만 원본을 대신한다.
// 수정 시각은 원본 것을 밀리초 단위까지 그대로 둔다(요청 목록의 시각이 그것이다). 방금 쓰인 파일은 쓰는 중일 수 있어 건너뛴다.
export function compactRequestFolder(dir,{apply=false,minAgeMs=10*60_000,now=Date.now()}={}){
 const totals={files:0,converted:0,alreadyParts:0,recent:0,keptWhole:0,failed:0,bytesBefore:0,bytesAfter:0,errors:[]};
 if(!fs.existsSync(dir))return totals;
 const partsDir=path.join(dir,'parts'),known=new Set();
 // 조각 폴더를 읽지 못하면 아는 조각이 없는 것으로 보고 나아간다. 쓸 수 없는 폴더라면 아래에서 기록마다 실패로 남고 원본은 그대로다.
 try{for(const name of fs.readdirSync(partsDir))if(name.endsWith('.json'))known.add(name.slice(0,-5));}catch{/* 아직 없거나 폴더가 아니다. */}
 for(const name of fs.readdirSync(dir).filter(name=>name.endsWith('.json')).sort()){
  const file=path.join(dir,name),temporary=file+'.compact.tmp';let stat;
  try{stat=fs.lstatSync(file);}catch{continue;}
  if(!stat.isFile()||stat.isSymbolicLink())continue;
  totals.files++;totals.bytesBefore+=stat.size;
  try{
   if(now-stat.mtimeMs<minAgeMs){totals.recent++;totals.bytesAfter+=stat.size;continue;}
   const record=JSON.parse(fs.readFileSync(file,'utf8'));
   if(record?.partsFormat===PARTS_FORMAT){totals.alreadyParts++;totals.bytesAfter+=stat.size;continue;}
   const whole=JSON.stringify(record);
   if(!record||typeof record!=='object'||Array.isArray(record)||whole.includes('"'+PART_KEY+'"')){totals.keptWhole++;totals.bytesAfter+=stat.size;continue;}
   const fresh=new Map(),text=splitRecord(record,(hash,body)=>{if(!known.has(hash)&&!fresh.has(hash))fresh.set(hash,body);});
   let after=Buffer.byteLength(text);for(const body of fresh.values())after+=Buffer.byteLength(body);
   if(apply){
    fs.mkdirSync(partsDir,{recursive:true});
    for(const [hash,body] of fresh){try{fs.writeFileSync(path.join(partsDir,hash+'.json'),body,{flag:'wx'});}catch(error){if(error.code!=='EEXIST')throw error;}}
    fs.writeFileSync(temporary,text);
    if(JSON.stringify(readRequestRecord(temporary))!==whole)throw Error('converted record does not read back identically');
    fs.utimesSync(temporary,stat.atime,stat.mtime);
    fs.renameSync(temporary,file);
   }
   for(const hash of fresh.keys())known.add(hash);
   totals.converted++;totals.bytesAfter+=after;
  }catch(error){
   totals.failed++;totals.bytesAfter+=stat.size;if(totals.errors.length<20)totals.errors.push({file:name,error:error.message});
   try{fs.rmSync(temporary,{force:true});}catch{/* 원본은 그대로 있다. */}
  }
 }
 return totals;
}

function ownedFile(file){const stat=fs.lstatSync(file);if(!stat.isFile()||stat.isSymbolicLink())throw Error('Request audit must be an owned regular file');return file;}

// 기록을 읽어 원래 모양으로 되돌린다. 통째로 쓴 예전 기록은 그대로 돌려준다.
export function readRequestRecord(file){
 const record=JSON.parse(fs.readFileSync(ownedFile(file),'utf8'));
 if(!record||typeof record!=='object'||record.partsFormat!==PARTS_FORMAT)return record;
 const partsDir=path.join(path.dirname(file),'parts'),loaded=new Map();
 const part=hash=>{
  if(!HASH.test(hash))throw Error('Invalid request audit part reference');
  if(!loaded.has(hash)){let text;try{text=fs.readFileSync(ownedFile(path.join(partsDir,hash+'.json')),'utf8');}catch(error){if(error.code==='ENOENT')throw Error('Request audit part is missing: '+hash);throw error;}loaded.set(hash,text);}
  // 같은 조각이 여러 자리에 있어도 서로 다른 값이 되도록 자리마다 새로 푼다.
  return JSON.parse(loaded.get(hash));
 };
 const restore=value=>{
  if(Array.isArray(value))return value.map(restore);
  if(value&&typeof value==='object'){const keys=Object.keys(value);if(keys.length===1&&keys[0]===PART_KEY&&typeof value[PART_KEY]==='string')return part(value[PART_KEY]);return Object.fromEntries(keys.map(key=>[key,restore(value[key])]));}
  return value;
 };
 const {partsFormat,...rest}=record;
 return restore(rest);
}

// 디버그 기록에 남길 모양. 큰 요청 본문은 요청 기록에 이미 있으므로 다시 넣지 않고 위치와 크기만 남긴다.
// (전에는 같은 본문이 debug/<날짜>/payloads에 한 번 더 저장돼 요청 기록만큼의 용량을 또 썼다.)
export const DEBUG_INLINE_BYTES=64*1024;
export function debugRequestRecord(record,written,{limit=DEBUG_INLINE_BYTES}={}){
 if(written.bytes<=limit)return record;
 const {payload,systemPrompt,context,actual,...rest}=record;
 return {...rest,payload:{omitted:'request body is stored once in the request audit',auditFile:written.file,bytes:written.bytes,format:written.format}};
}

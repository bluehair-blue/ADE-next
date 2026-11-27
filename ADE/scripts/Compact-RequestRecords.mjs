// 이미 쌓인 요청 감사 기록을 조각 형식으로 바꾸고, 같은 본문을 한 번 더 담은 디버그 payload 파일을 찾는다.
//
// 기본은 모의 측정이다. 아무 파일도 바꾸지 않고 얼마나 줄어드는지만 센다.
//   node scripts/Compact-RequestRecords.mjs
//   node --max-old-space-size=8192 scripts/Compact-RequestRecords.mjs --apply
//   node scripts/Compact-RequestRecords.mjs --delete-debug-payloads
//
// --runtime <폴더>           ADE 런타임 폴더. 생략하면 ADE가 쓰는 기본 런타임.
// --apply                    요청 기록을 실제로 바꾼다. 기록마다 되돌려 읽은 값이 원본과 같은지 확인한 뒤에만 원본을 대신한다.
// --delete-debug-payloads    요청 본문을 다시 담은 디버그 payload 파일을 지운다. 같은 요청의 감사 기록이 남아 있는 것만 지운다.
// --min-age-minutes <분>     이보다 최근에 쓰인 파일은 건너뛴다(기본 10분, 쓰는 중일 수 있어서).
//
// 조각 형식의 기록은 그것을 읽을 줄 아는 서버(src/request-records.mjs가 들어간 뒤의 서버)에서만 화면에 원문이 보인다.
// 떠 있는 서버가 그 전의 것이면 서버를 다시 켠 뒤에 --apply를 쓴다.
import fs from 'node:fs';
import path from 'node:path';
import {runtimeDir as defaultRuntimeDir} from '../src/config.mjs';
import {compactRequestFolder} from '../src/request-records.mjs';

const args=process.argv.slice(2),flag=name=>args.includes(name),value=name=>{const index=args.indexOf(name);return index>=0?args[index+1]:undefined;};
const runtime=path.resolve(value('--runtime')||defaultRuntimeDir),apply=flag('--apply'),removePayloads=flag('--delete-debug-payloads');
const minAgeMs=Number(value('--min-age-minutes')??10)*60_000;
if(!Number.isFinite(minAgeMs)||minAgeMs<0){console.error('--min-age-minutes는 0 이상의 숫자여야 합니다.');process.exit(2);}
const gb=bytes=>(bytes/1073741824).toFixed(2)+'GB';

console.log(`런타임: ${runtime}`);
console.log(apply?'요청 기록: 실제로 바꿉니다.':'요청 기록: 모의 측정(파일을 바꾸지 않음).');
const workersDir=path.join(runtime,'workers'),sum={files:0,converted:0,alreadyParts:0,recent:0,keptWhole:0,failed:0,bytesBefore:0,bytesAfter:0};
for(const id of fs.existsSync(workersDir)?fs.readdirSync(workersDir):[]){
 const dir=path.join(workersDir,id,'requests');if(!fs.existsSync(dir))continue;
 const started=Date.now(),totals=compactRequestFolder(dir,{apply,minAgeMs});
 for(const key of Object.keys(sum))sum[key]+=totals[key];
 console.log(`${id.slice(0,8)}  기록 ${String(totals.files).padStart(4)}개  ${gb(totals.bytesBefore)} -> ${gb(totals.bytesAfter)}  바꿈 ${totals.converted} · 이미 조각 ${totals.alreadyParts} · 최근 ${totals.recent} · 그대로 ${totals.keptWhole} · 실패 ${totals.failed}  (${Math.round((Date.now()-started)/1000)}초)`);
 for(const error of totals.errors)console.log(`   실패: ${error.file} · ${error.error}`);
}
console.log(`요청 기록 합계: ${sum.files}개  ${gb(sum.bytesBefore)} -> ${gb(sum.bytesAfter)}  (${sum.bytesBefore?(100*sum.bytesAfter/sum.bytesBefore).toFixed(1):'0'}%)  바꿈 ${sum.converted} · 실패 ${sum.failed}`);

// 디버그 payload: 큰 디버그 기록 하나를 통째로 옮겨 둔 파일이다. 그중 공급자 요청(provider.request 등)은 요청 감사 기록과 같은 본문이다.
// 파일 머리의 사건 이름과 워커·요청 ID만 읽어, 같은 요청의 감사 기록이 남아 있는지 확인한다.
const debugDir=path.join(runtime,'debug'),events=new Set(['provider.request','provider.audit','provider.compaction_request']);
const duplicate={files:0,bytes:0,removed:0,removedBytes:0,noAudit:0,noAuditBytes:0,recent:0,other:0,otherBytes:0};
for(const day of fs.existsSync(debugDir)?fs.readdirSync(debugDir):[]){
 const folder=path.join(debugDir,day,'payloads');if(!fs.existsSync(folder))continue;
 for(const name of fs.readdirSync(folder)){
  const file=path.join(folder,name);let stat;try{stat=fs.lstatSync(file);}catch{continue;}
  if(!stat.isFile()||stat.isSymbolicLink()||!name.endsWith('.payload.json'))continue;
  const fd=fs.openSync(file,'r'),buffer=Buffer.alloc(4096),read=fs.readSync(fd,buffer,0,buffer.length,0);fs.closeSync(fd);
  const head=buffer.toString('utf8',0,read),event=head.match(/"event":"([^"]+)"/)?.[1],workerId=head.match(/"workerId":"([a-zA-Z0-9_-]+)"/)?.[1];
  // 요청 ID는 Pi 경로에서는 머리의 requestId, 워커 경로에서는 data.id에 있다.
  const requestId=head.match(/"requestId":"([a-zA-Z0-9_-]+)"/)?.[1]||head.match(/"data":\{"id":"([a-zA-Z0-9_-]+)"/)?.[1];
  if(!events.has(event)){duplicate.other++;duplicate.otherBytes+=stat.size;continue;}
  const audit=workerId&&requestId?path.join(workersDir,workerId,'requests',requestId+'.json'):null;
  if(!audit||!fs.existsSync(audit)){duplicate.noAudit++;duplicate.noAuditBytes+=stat.size;continue;}
  if(Date.now()-stat.mtimeMs<minAgeMs){duplicate.recent++;continue;}
  duplicate.files++;duplicate.bytes+=stat.size;
  if(removePayloads){fs.rmSync(file);duplicate.removed++;duplicate.removedBytes+=stat.size;}
 }
}
console.log(`디버그 payload: 요청 본문을 다시 담은 파일 ${duplicate.files}개 ${gb(duplicate.bytes)}`+(removePayloads?` · 지움 ${duplicate.removed}개 ${gb(duplicate.removedBytes)}`:' · 지우지 않음(--delete-debug-payloads로 지움)'));
console.log(`  감사 기록이 없어 남겨 둔 것 ${duplicate.noAudit}개 ${gb(duplicate.noAuditBytes)} · 요청이 아닌 것 ${duplicate.other}개 ${gb(duplicate.otherBytes)} · 최근 것 ${duplicate.recent}개`);
if(removePayloads&&duplicate.removed)console.log('  지운 파일을 가리키던 디버그 기록 줄(payload.path)은 그대로 남습니다. 본문은 요청 감사 기록에서 봅니다.');

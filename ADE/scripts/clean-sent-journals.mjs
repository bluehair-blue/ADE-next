// 런타임의 Pi 워커 폴더에서 전송이 끝난 저널(telemetry-*.jsonl)과 그 체크포인트(.json)를 찾는다.
// 기본은 목록만 보인다. --recycle을 주면 휴지통으로 보낸다(Windows). 덜 보낸 저널과 .rejected.jsonl은 건드리지 않는다.
// 새 연결은 자기 워커 폴더를 스스로 정리하므로, 이 스크립트는 다시 열지 않을 옛 워커의 폴더에 쌓인 것을 한 번 치울 때 쓴다.
// 사용: node scripts/clean-sent-journals.mjs [런타임 폴더] [--recycle] [--no-live-consoles]
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {sentJournals} from '../src/pi-monitor-client.mjs';
import {runtimeDir,port} from '../src/config.mjs';

const args=process.argv.slice(2),recycle=args.includes('--recycle'),runtime=path.resolve(args.find(arg=>!arg.startsWith('--'))??runtimeDir);
const piDir=path.join(runtime,'pi');
// 켜져 있는 Pi 콘솔은 지금 저널을 쓰고 있으므로 그 워커 폴더는 건너뛴다. 연결 목록은 이 런타임을 쓰는 ADE 서버에게 묻는다.
// 서버가 답하지 않거나 다른 런타임을 가리키면 연결을 알 수 없으므로, 휴지통으로 보내려면 Pi 콘솔을 모두 닫았다는 --no-live-consoles가 필요하다.
let live=new Set(),known=false;
if(path.resolve(runtimeDir)===runtime)try{
 const response=await fetch(`http://127.0.0.1:${port}/api/state`,{signal:AbortSignal.timeout(3000)}),state=response.ok?await response.json():null;
 if(Array.isArray(state?.workers)){live=new Set(state.workers.filter(worker=>worker.externalConnected).map(worker=>worker.id));known=true;console.log(`ADE 서버가 켜져 있다. 연결된 Pi 콘솔 ${live.size}개의 폴더는 건너뛴다.`);}
}catch{}
if(!known)console.log(`이 런타임의 ADE 서버(포트 ${port})에게 연결된 Pi 콘솔을 묻지 못했다.`);
if(recycle&&!known&&!args.includes('--no-live-consoles')){console.log('Pi 콘솔이 켜져 있으면 쓰고 있는 저널을 지울 수 있어 멈춘다. ADE 서버를 켜고 다시 실행하거나, Pi 콘솔을 모두 닫았다면 --no-live-consoles를 붙인다.');process.exit(2);}
const found=fs.existsSync(piDir)?fs.readdirSync(piDir,{withFileTypes:true}).filter(entry=>entry.isDirectory()&&!live.has(entry.name)).flatMap(entry=>sentJournals(path.join(piDir,entry.name))):[];
const bytes=found.reduce((sum,item)=>sum+item.bytes,0);
console.log(`${piDir}: 전송이 끝난 저널 ${found.length}개, ${(bytes/1048576).toFixed(1)}MB`);
if(!recycle||!found.length){if(found.length)console.log('휴지통으로 보내려면 --recycle을 붙여 다시 실행한다.');process.exit(0);}
// 경로는 파일로 넘겨 PowerShell 인용 문제를 피한다.
const list=path.join(runtime,'clean-sent-journals.txt');
fs.writeFileSync(list,found.flatMap(item=>[item.journal,item.checkpoint]).join('\n'),'utf8');
const script="Add-Type -AssemblyName Microsoft.VisualBasic; foreach($p in Get-Content -LiteralPath $env:ADE_CLEAN_LIST -Encoding utf8){ if(Test-Path -LiteralPath $p){ [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p,'OnlyErrorDialogs','SendToRecycleBin') } }";
const result=spawnSync('powershell.exe',['-NoProfile','-Command',script],{env:{...process.env,ADE_CLEAN_LIST:list},stdio:'inherit',windowsHide:true});
fs.rmSync(list,{force:true});
const left=found.filter(item=>fs.existsSync(item.journal)||fs.existsSync(item.checkpoint)).length;
console.log(result.status===0&&!left?`휴지통으로 보냈다: ${found.length}개`:`일부를 보내지 못했다(남은 것 ${left}개, 종료 코드 ${result.status}).`);
process.exit(result.status===0&&!left?0:1);

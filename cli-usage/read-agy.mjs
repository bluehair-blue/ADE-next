import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {agyExecutable,probeAgyUsage} from '../ADE/src/agy-cli.mjs';
import {resolveSettings} from '../ADE/src/settings.mjs';

export const EXIT_OK=0;
export const EXIT_ERROR=1;
export const EXIT_NEEDS_LOGIN=2;
export const EXIT_MISSING=3;

const isEpochZero=resetTime=>typeof resetTime==='string'&&resetTime.length>0&&Date.parse(resetTime)===0;

export function buildAgyUsageReceipt(usage,{now=new Date()}={}){
    if(!usage||typeof usage!=='object') throw new Error('AGY usage payload unavailable');
    const windows=[];
    for(const [key,label] of [['fiveHour','5시간'],['weekly','주간']]){
        const w=usage[key];
        if(!w||typeof w.remaining!=='number'||!Number.isFinite(w.remaining)) continue;
        const clamped=Math.max(0,Math.min(1,w.remaining));
        const usedPercent=100-Math.round(clamped*100);
        const resetAt=typeof w.resetAt==='number'&&Number.isFinite(w.resetAt)&&w.resetAt>0?new Date(w.resetAt).toISOString():null;
        const resetLabel=resetAt?null:(isEpochZero(w.resetTime)?'첫 사용부터 시작':null);
        windows.push({label,usedPercent,resetAt,resetLabel});
    }
    if(!windows.length) throw new Error('No AGY Gemini limit windows');
    const observedAt=now instanceof Date?now.toISOString():new Date(now).toISOString();
    return {
        schemaVersion:1,
        provider:'agy',
        kind:'subscription',
        status:windows.length===2?'ok':'partial',
        observedAt,
        windows,
        detail:windows.map(w=>`${w.label} ${w.usedPercent}%`).join(' · '),
        source:'agy_cli_usage',
    };
}

export async function readAgyUsageToFile(destination,{env=process.env,probe=probeAgyUsage,now=()=>new Date(),exe}={}){
    if(!destination||!path.isAbsolute(destination)) throw new Error('Absolute output path required');
    let resolvedExe=exe;
    if(resolvedExe===undefined){
        const settings=resolveSettings({env});
        resolvedExe=agyExecutable({env,configured:settings.agyExe});
    }
    if(!resolvedExe) return {ok:false,exitCode:EXIT_MISSING,message:'AGY 실행 파일이 없습니다.'};
    const res=await probe({exe:resolvedExe,env});
    if(!res?.ok||!res.usage){
        const exitCode=res?.reason==='logged_out'?EXIT_NEEDS_LOGIN:res?.reason==='missing'?EXIT_MISSING:EXIT_ERROR;
        return {ok:false,exitCode,message:res?.message||'AGY /usage 조회 실패'};
    }
    const receipt=buildAgyUsageReceipt(res.usage,{now:now()});
    fs.mkdirSync(path.dirname(destination),{recursive:true});
    const temp=`${destination}.${process.pid}.tmp`;
    fs.writeFileSync(temp,JSON.stringify(receipt,null,2)+'\n');
    try{fs.renameSync(temp,destination);}catch(error){fs.rmSync(temp,{force:true});throw error;}
    return {ok:true,exitCode:EXIT_OK,receipt};
}

const isMain=import.meta.main??Boolean(process.argv[1]&&(() => {
    try{return fs.realpathSync(process.argv[1])===fs.realpathSync(fileURLToPath(import.meta.url));}
    catch{return path.resolve(process.argv[1])===path.resolve(fileURLToPath(import.meta.url));}
})());
if(isMain){
    try{
        const result=await readAgyUsageToFile(process.argv[2]);
        if(result.ok){
            console.log(JSON.stringify({source:'official_agy_cli',observedAt:result.receipt.observedAt,status:result.receipt.status,windows:result.receipt.windows,modelCalls:0}));
        }else{
            console.error('AGY usage unavailable: '+result.message);
            process.exitCode=result.exitCode;
        }
    }catch(error){
        console.error('AGY usage unavailable: '+error.message);
        process.exitCode=EXIT_ERROR;
    }
}

import {query} from '@anthropic-ai/claude-agent-sdk';
import fs from 'node:fs';
import path from 'node:path';
import {claudeExecutable} from '../ADE/src/connections.mjs';

const destination=process.argv[2];
if(!destination || !path.isAbsolute(destination)) throw new Error('Absolute output path required');
let release;
async function* input(){await new Promise(resolve=>release=resolve);}
const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^CLAUDECODE$|API_KEY|AUTH_TOKEN|ACCESS_TOKEN|SECRET|PASSWORD|CREDENTIAL/i.test(key)));
const session=query({prompt:input(),options:{cwd:import.meta.dirname,
    pathToClaudeCodeExecutable:claudeExecutable()??'claude',env,
    tools:[],mcpServers:{},strictMcpConfig:true,permissionMode:'dontAsk',settingSources:[],persistSession:false,
    extraArgs:{'safe-mode':null,'restricted':null,'no-chrome':null},settings:{disableAllHooks:true}}});
const timer=setTimeout(()=>{session.close();release?.();},30000);
try{
    // shortcut: Anthropic marks this official CLI/SDK usage method experimental; pin the SDK and preserve old values on schema changes.
    const value=await session.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({skipBehaviors:true});
    // 구독(Pro, Max, Team 등)이면 한도 창을 읽는다. API 키로만 쓰면 구독 한도가 없다.
    if(!value.subscription_type || !value.rate_limits_available || !value.rate_limits) throw new Error('Claude subscription limits unavailable');
    const windows=[];
    for(const [key,label] of [['five_hour','5시간'],['seven_day','주간'],['seven_day_sonnet','Sonnet 주간'],['seven_day_opus','Opus 주간']]){
        const w=value.rate_limits[key];if(w?.utilization==null) continue;
        if(!Number.isFinite(w.utilization) || w.utilization<0 || w.utilization>100 || (w.resets_at && !Number.isFinite(Date.parse(w.resets_at)))) throw new Error('Invalid CLI limit window');
        windows.push({label,usedPercent:w.utilization,resetAt:w.resets_at??null,resetLabel:w.resets_at?null:'첫 사용부터 시작'});
    }
    if(!windows.length) throw new Error('No CLI limit windows');
    const receipt={schemaVersion:1,provider:'claude',kind:'subscription',status:'ok',observedAt:new Date().toISOString(),windows,
        creditBalance:null,currency:null,cost:null,costPeriod:null,detail:windows.map(w=>`${w.label} ${w.usedPercent}%`).join(' · '),source:'claude_cli_usage'};
    fs.mkdirSync(path.dirname(destination),{recursive:true});
    const temp=destination+'.'+process.pid+'.tmp';fs.writeFileSync(temp,JSON.stringify(receipt,null,2)+'\n');fs.renameSync(temp,destination);
    console.log(JSON.stringify({source:'official_claude_cli_sdk',observedAt:receipt.observedAt,subscriptionType:value.subscription_type,windows,modelCalls:0,
        cliSessionCostUsd:value.session.total_cost_usd,cliSessionModelCount:Object.keys(value.session.model_usage).length,localTranscriptScan:false,sdkVersion:'0.3.296',experimental:true}));
}catch(error){console.error('Claude usage unavailable: '+error.message);process.exitCode=1;}
finally{clearTimeout(timer);session.close();release?.();}

// 설정의 연결 목록을 읽는 곳. 연결은 계열 이름(gpt, gemini …)이 아니라 사람이 지은 id로 가리키고,
// 공급자에 따른 처리는 연결의 provider(Pi의 공급자 ID)로 가른다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {connections as configured,connectionDefaults,claudeExe} from './config.mjs';

export const PI_TRANSPORT='pi-provider-api';
export const CLAUDE_CLI_TRANSPORT='official-claude-cli';
export const transportOf=connection=>connection?.transport==='claude-cli'||connection?.transport===CLAUDE_CLI_TRANSPORT?CLAUDE_CLI_TRANSPORT:PI_TRANSPORT;
export const isGeminiProvider=provider=>provider==='google-vertex'||provider==='google';

export const configuredConnections=()=>configured;
export const findConnection=(id,list=configured)=>list.find(connection=>connection.id===id);
// 연결 id나 Pi의 공급자 ID 가운데 무엇을 받든 공급자 ID로 바꾼다.
export const providerOf=(idOrProvider,list=configured)=>findConnection(idOrProvider,list)?.provider??idOrProvider;

// 기본으로 쓸 연결. 설정에 적은 것이 목록에 있으면 그것, 없으면 첫 번째 켜진 연결, 그것도 없으면 첫 번째 연결.
// Pi 메인(main)에는 Claude Code를 실행하는 연결을 고르지 않는다(그 연결은 위임 워커만 쓴다).
// providers는 서버가 찾은 연결 목록(available 포함)이다. 주지 않으면 설정의 연결 목록으로 고른다.
export function defaultSelection(kind,providers=configured){
 const spec=connectionDefaults[kind];
 if(spec&&providers.some(provider=>provider.id===spec.connection))return spec;
 const fits=provider=>kind!=='main'||transportOf(provider)!==CLAUDE_CLI_TRANSPORT;
 const first=providers.find(provider=>provider.available&&fits(provider))??providers.find(fits);
 return first?{connection:first.id}:null;
}
export const defaultConnectionId=(kind,providers)=>defaultSelection(kind,providers)?.connection;
export const NO_CONNECTION='쓸 수 있는 연결이 없습니다. 셋 가운데 하나를 하세요: ADE 폴더에서 npm run login으로 구독에 로그인하기, settings/.env에 API 키 넣기(예: ANTHROPIC_API_KEY=…), settings/models.json에 로컬 모델 서버 적기(.env와 models.json은 ADE 서버를 다시 켜야 읽힌다). 그다음 settings/settings.json의 connections에 연결을 적으면 이름과 기본 모델을 정할 수 있습니다.';
// 연결 없이 켜진 ADE에서 연결을 써야 하는 일을 부르면 무엇이 빠졌는지 알리고 멈춘다.
export function requireSelection(kind,providers){
 const selection=defaultSelection(kind,providers);
 if(!selection)throw Object.assign(new Error(NO_CONNECTION),{status:409});
 return selection;
}

// 협의의 기본 두 자리. defaults.consult의 순서(비었으면 켜진 연결부터 연결 목록 순서)에서 디렉터가 아니고 겹치지 않는 앞의 둘이며, 모자라면 연결 목록으로 채운다.
export function consultSeats(director,providers=configured){
 const others=providers.filter(provider=>provider.id!==director),picked=[];
 const push=spec=>{if(others.some(provider=>provider.id===spec.connection)&&!picked.some(seat=>seat.connection===spec.connection))picked.push(spec);};
 for(const spec of connectionDefaults.consult)push(spec);
 if(!connectionDefaults.consult.length)for(const provider of others.filter(provider=>provider.available!==false))push({connection:provider.id});
 for(const provider of others)push({connection:provider.id});
 return picked.slice(0,2);
}

// Claude Code 실행 파일. 환경변수, 설정의 claudeExe, 설치기가 두는 자리, PATH 순서로 찾는다.
// 직접 적은 경로가 없으면 PATH로 넘어가지 않고 없음으로 본다. 적은 것과 다른 프로그램이 조용히 실행되지 않게.
export function claudeExecutable({env=process.env,configured=claudeExe}={}){
 const explicit=env.ADE_CLAUDE_EXE||configured;
 if(explicit)return fs.statSync(explicit,{throwIfNoEntry:false})?.isFile()?explicit:null;
 const installed=path.join(os.homedir(),'.local','bin',process.platform==='win32'?'claude.exe':'claude');
 if(fs.existsSync(installed))return installed;
 for(const dir of String(env.PATH??env.Path??'').split(path.delimiter).filter(Boolean))for(const name of process.platform==='win32'?['claude.exe','claude.cmd']:['claude']){const candidate=path.join(dir,name);if(fs.existsSync(candidate))return candidate;}
 return null;
}

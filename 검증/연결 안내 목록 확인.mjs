// 연결 안내(안내/연결)의 설정 예가 ADE 목록에 켜짐으로 뜨는지 본다. 가짜 값, 임시 설정 폴더, 모델 호출 없음.
import {execFile} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';

const appRoot=path.resolve(import.meta.dirname,'..','ADE');
const base={};for(const key of ['PATH','Path','SystemRoot','SYSTEMROOT','WINDIR','COMSPEC','TEMP','TMP','PATHEXT','PROGRAMFILES','ProgramFiles','ProgramData'])if(process.env[key])base[key]=process.env[key];
const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-conn-cases-'));
const home=path.join(root,'home');fs.mkdirSync(home);
const key=path.join(root,'sa.json');fs.writeFileSync(key,JSON.stringify({type:'service_account',project_id:'fixture'}));
const cases=[
 ['키 하나, 목록 비움(GEMINI_API_KEY)',{env:{GEMINI_API_KEY:'fake'}}],
 ['키 하나, 목록 비움(OPENAI_API_KEY)',{env:{OPENAI_API_KEY:'fake'}}],
 ['OpenRouter 키를 연결로',{env:{OPENROUTER_API_KEY:'fake'},settings:{connections:[{id:'router',label:'OpenRouter',provider:'openrouter',model:'anthropic/claude-sonnet-4.5'}]}}],
 ['Vertex 서비스 계정 키 + 프로젝트',{env:{GOOGLE_APPLICATION_CREDENTIALS:key,GOOGLE_CLOUD_PROJECT:'fixture'}}],
 ['Vertex API 키',{env:{GOOGLE_CLOUD_API_KEY:'fake',GOOGLE_CLOUD_PROJECT:'fixture',GOOGLE_CLOUD_LOCATION:'global'}}],
 ['Bedrock IAM 키',{env:{AWS_ACCESS_KEY_ID:'AKIAFAKE',AWS_SECRET_ACCESS_KEY:'fake',AWS_REGION:'us-west-2'}}],
 ['Azure OpenAI',{env:{AZURE_OPENAI_API_KEY:'fake',AZURE_OPENAI_RESOURCE_NAME:'fixture'}}],
 ['Cloudflare AI Gateway',{env:{CLOUDFLARE_API_KEY:'fake',CLOUDFLARE_ACCOUNT_ID:'a',CLOUDFLARE_GATEWAY_ID:'g'}}],
 ['Vercel AI Gateway',{env:{AI_GATEWAY_API_KEY:'fake'}}],
 ['Ollama(models.json)',{models:{providers:{ollama:{baseUrl:'http://localhost:11434/v1',api:'openai-completions',apiKey:'ollama',models:[{id:'qwen2.5-coder:7b'}]}}},settings:{connections:[{id:'local',label:'Ollama',provider:'ollama',model:'qwen2.5-coder:7b'}]}}],
 ['llama.cpp(models.json)',{models:{providers:{'llama-local':{baseUrl:'http://127.0.0.1:8080/v1',api:'openai-completions',apiKey:'none',models:[{id:'gemma-3-4b-it'}]}}},settings:{connections:[{id:'llama',label:'llama.cpp',provider:'llama-local',model:'gemma-3-4b-it'}]}}],
 ['Claude Code 실행 방식(없는 실행 파일)',{settings:{connections:[{id:'cc',label:'Claude Code',provider:'anthropic',model:'claude-opus-5-5',transport:'claude-cli'}],claudeExe:path.join(root,'no-claude.exe')}}],
];
for(const [name,{env={},settings={},models}] of cases){
 const dir=fs.mkdtempSync(path.join(root,'s-'));
 fs.writeFileSync(path.join(dir,'settings.json'),JSON.stringify({runtimeDir:path.join(dir,'runtime'),port:47999,...settings}));
 if(models)fs.writeFileSync(path.join(dir,'models.json'),JSON.stringify(models));
 const result=await promisify(execFile)(process.execPath,['src/doctor.mjs'],{cwd:appRoot,env:{...base,USERPROFILE:home,HOME:home,APPDATA:path.join(home,'AppData','Roaming'),LOCALAPPDATA:path.join(home,'AppData','Local'),CODEXNEXT_SETTINGS_DIR:dir,ADE_ENV_FILE:path.join(root,'none.env'),...env},windowsHide:true,timeout:120000}).catch(error=>error);
 const lines=String(result.stdout||'').split('\n').filter(line=>/연결/.test(line));
 console.log(`## ${name}\n${lines.join('\n')}\n`);
}
fs.rmSync(root,{recursive:true,force:true});

// 저장소 루트 settings/의 사람이 고치는 값을 읽는다. 읽는 순서는 환경변수 → settings/settings.json → 기본값이다.
// 같은 규칙을 루트의 Settings.ps1이 PowerShell로 따른다. 한쪽을 고치면 다른 쪽도 고친다(tests/settings.test.mjs가 비교한다).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const repoRoot=path.resolve(import.meta.dirname,'..','..');
export const defaults=Object.freeze({runtimeDir:'runtime',port:47950});

function home(env){return env.USERPROFILE||env.HOME||os.homedir();}

// ~와 %이름%을 풀고 상대 경로는 저장소 루트에서 푼다. 없는 %이름%은 Windows처럼 그대로 둔다.
export function expandPath(value,env=process.env){
 let text=String(value).replace(/%([^%]+)%/g,(match,name)=>env[name]??match);
 if(text==='~'||/^~[\\/]/.test(text))text=home(env)+text.slice(1);
 return path.resolve(repoRoot,text);
}

// node --test로 도는 검사와 그 자식 프로세스는 ADE_SETTINGS_DIR을 받지 않으면 사용자의 설정을 읽지 않는다.
export function settingsDir(env=process.env){
 if(env.ADE_SETTINGS_DIR)return expandPath(env.ADE_SETTINGS_DIR,env);
 return env.NODE_TEST_CONTEXT?null:path.join(repoRoot,'settings');
}

export function readSettingsFile(dir){
 if(!dir)return {};
 const file=path.join(dir,'settings.json');
 let text;
 try{text=fs.readFileSync(file,'utf8');}catch(error){if(error.code==='ENOENT')return {};throw error;}
 let data;
 try{data=JSON.parse(text.replace(/^\uFEFF/,''));}catch(error){throw Error(`${file}: ${error.message}`);}
 if(!data||typeof data!=='object'||Array.isArray(data))throw Error(`${file}: 최상위는 객체여야 합니다.`);
 return data;
}

const filled=value=>value!==undefined&&value!==null&&value!=='';

function parsePort(value,source){
 const port=/^\d+$/.test(String(value))?Number(value):NaN;
 if(!(port<=65535))throw Error(`${source}: 포트는 0~65535의 정수여야 합니다.`);
 return port;
}

export function resolveSettings({env=process.env}={}){
 const dir=settingsDir(env),file=readSettingsFile(dir);
 const pick=(envName,value,fallback)=>filled(env[envName])?env[envName]:filled(value)?value:fallback;
 const runtimeDir=expandPath(pick('ADE_RUNTIME_DIR',file.runtimeDir,defaults.runtimeDir),env);
 const port=filled(env.ADE_PORT)?parsePort(env.ADE_PORT,'ADE_PORT'):filled(file.port)?parsePort(file.port,'settings.json port'):defaults.port;
 const ownMcp=dir&&path.join(dir,'mcp-config.toml');
 const mcpConfigPath=filled(env.ADE_MCP_CONFIG)?expandPath(env.ADE_MCP_CONFIG,env):ownMcp&&fs.existsSync(ownMcp)?ownMcp:path.join(runtimeDir,'mcp-config.toml');
 // 워커 프롬프트 맨 앞에 넣는 개인 지침. 비우면 지침 없이 간다.
 const policyFile=filled(file.policyFile)?expandPath(file.policyFile,env):null;
 const skillsDir=filled(file.skillsDir)?expandPath(file.skillsDir,env):null;
 const connections=resolveConnections(file.connections);
 // Pi의 models.json 형식. 로컬·오픈 웨이트 모델과 호환 엔드포인트, Pi가 아직 모르는 모델을 더한다.
 const ownModels=dir&&path.join(dir,'models.json'),modelsFile=ownModels&&fs.existsSync(ownModels)?ownModels:null;
 return {settingsDir:dir,runtimeDir,port,mcpConfigPath,policyFile,skillsDir,projects:resolveProjects(file.projects,env),
  connections,modelsFile,defaults:resolveDefaults(file.defaults,connections),routing:resolveRouting(file.routing),claudeExe:filled(file.claudeExe)?expandPath(file.claudeExe,env):null,agyExe:filled(file.agyExe)?expandPath(file.agyExe,env):null};
}

const CONNECTION_ID=/^[a-zA-Z0-9_-]{1,40}$/;
const THINKING=['off','minimal','low','medium','high','xhigh','max'];
const TRANSPORTS=['pi','claude-cli'];
const plainObject=(value,name)=>{if(!value||typeof value!=='object'||Array.isArray(value))throw Error(`settings.json ${name}: 객체여야 합니다.`);return value;};

// 연결 목록. provider는 Pi의 공급자 ID나 models.json에 적은 공급자 이름이다. transport가 claude-cli면 이 PC의 Claude Code를 그 사람의 로그인으로 실행한다.
function resolveConnections(value){
 const seen=new Set();
 return list(value,'connections',(entry,name)=>{
  plainObject(entry,name);
  const id=text(entry.id,name+'.id');
  if(!CONNECTION_ID.test(id))throw Error(`settings.json ${name}.id: 영문, 숫자, -, _로 40자까지 씁니다.`);
  if(seen.has(id))throw Error(`settings.json ${name}.id: ${id}가 두 번 있습니다.`);seen.add(id);
  const transport=filled(entry.transport)?text(entry.transport,name+'.transport'):'pi';
  if(!TRANSPORTS.includes(transport))throw Error(`settings.json ${name}.transport: ${TRANSPORTS.join(' 또는 ')}입니다.`);
  return {id,label:filled(entry.label)?text(entry.label,name+'.label'):id,provider:text(entry.provider,name+'.provider'),model:filled(entry.model)?text(entry.model,name+'.model'):null,transport};
 });
}
// 기본으로 쓸 연결. 연결 ID 글자 하나나 {connection, model, thinkingLevel}.
function selection(value,name,ids){
 const spec=typeof value==='string'?{connection:value}:plainObject(value,name);
 const connection=text(spec.connection,name+'.connection');
 if(ids.length&&!ids.includes(connection))throw Error(`settings.json ${name}.connection: 연결 목록에 ${connection}가 없습니다.`);
 const thinkingLevel=filled(spec.thinkingLevel)?text(spec.thinkingLevel,name+'.thinkingLevel'):undefined;
 if(thinkingLevel!==undefined&&!THINKING.includes(thinkingLevel))throw Error(`settings.json ${name}.thinkingLevel: ${THINKING.join(', ')} 가운데 하나입니다.`);
 return {connection,...(filled(spec.model)?{model:text(spec.model,name+'.model')}:{}),...(thinkingLevel?{thinkingLevel}:{})};
}
// main: Pi 메인을 처음 열 때, worker: 위임에서 연결을 고르지 않았을 때, consult: 협의 자리의 우선순위(디렉터와 다른 앞의 둘을 쓴다).
function resolveDefaults(value={},connections){
 plainObject(value,'defaults');
 const ids=connections.map(connection=>connection.id);
 const main=filled(value.main)?selection(value.main,'defaults.main',ids):null;
 if(main&&connections.find(connection=>connection.id===main.connection)?.transport==='claude-cli')throw Error('settings.json defaults.main: Claude Code를 실행하는 연결은 Pi 메인이 될 수 없습니다.');
 return {main,worker:filled(value.worker)?selection(value.worker,'defaults.worker',ids):null,consult:list(value.consult,'defaults.consult',(entry,name)=>selection(entry,name,ids))};
}
export const DEFAULT_QUOTA_RESERVE_RATIO=0.2;
function resolveRouting(value={}){
 plainObject(value,'routing');
 for(const key of ['copilotFirst','agyFirst','claudeCliFirst'])if(filled(value[key])&&typeof value[key]!=='boolean')throw Error(`settings.json routing.${key}: true나 false입니다.`);
 if(filled(value.claudeChrome)&&typeof value.claudeChrome!=='boolean'&&value.claudeChrome!=='read')throw Error('settings.json routing.claudeChrome: false, "read", true 중 하나입니다.');
 let quotaReserveRatio=DEFAULT_QUOTA_RESERVE_RATIO;
 if(filled(value.quotaReserveRatio)){
  if(typeof value.quotaReserveRatio!=='number'||!Number.isFinite(value.quotaReserveRatio)||value.quotaReserveRatio<0||value.quotaReserveRatio>=1)throw Error('settings.json routing.quotaReserveRatio: 0 이상 1 미만의 숫자입니다.');
  quotaReserveRatio=value.quotaReserveRatio;
 }
 return {copilotFirst:value.copilotFirst===true,agyFirst:value.agyFirst===true,claudeCliFirst:value.claudeCliFirst===true,claudeChrome:value.claudeChrome===true||value.claudeChrome==='read'?value.claudeChrome:false,quotaReserveRatio};
}

function list(value,name,item){
 if(!filled(value))return [];
 if(!Array.isArray(value))throw Error(`settings.json ${name}: 배열이어야 합니다.`);
 return value.map((entry,index)=>item(entry,`${name}[${index}]`));
}
function text(value,name){
 if(typeof value!=='string'||!value.trim())throw Error(`settings.json ${name}: 비어 있지 않은 글자여야 합니다.`);
 return value;
}

// 프로젝트를 찾는 자리. 폴더 목록(roots)은 바로 아래 폴더를, nested에 적은 하위 폴더는 한 단계 더 들어가 그 아래 폴더를 프로젝트로 본다.
function resolveProjects(projects={},env){
 if(typeof projects!=='object'||Array.isArray(projects)||projects===null)throw Error('settings.json projects: 객체여야 합니다.');
 const workspace=filled(env.ADE_LIBRARY_ROOT)?env.ADE_LIBRARY_ROOT:projects.workspaceRoot;
 const roots=list(projects.roots,'projects.roots',(entry,name)=>{
  const root=typeof entry==='string'?{path:entry}:entry;
  if(!root||typeof root!=='object'||Array.isArray(root))throw Error(`settings.json ${name}: 경로 글자나 {path, category, nested} 객체여야 합니다.`);
  const full=expandPath(text(root.path,name+'.path'),env);
  return {path:full,category:filled(root.category)?text(root.category,name+'.category'):path.basename(full)||full,nested:list(root.nested,name+'.nested',text)};
 });
 const newProjectDir=filled(projects.newProjectDir)?expandPath(text(projects.newProjectDir,'projects.newProjectDir'),env):roots[0]?.path??null;
 return {
  workspaceRoot:filled(workspace)?expandPath(workspace,env):null,
  roots,
  paths:list(projects.paths,'projects.paths',(entry,name)=>expandPath(text(entry,name),env)),
  newProjectDir,
  notes:filled(projects.notes)?text(projects.notes,'projects.notes'):null,
  indexSkip:list(projects.indexSkip,'projects.indexSkip',text)
 };
}

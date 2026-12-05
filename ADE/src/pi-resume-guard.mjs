import fs from 'node:fs';
import path from 'node:path';

const inside=(root,file)=>{const relative=path.relative(root,file);return relative!==''&&!relative.startsWith('..'+path.sep)&&relative!=='..'&&!path.isAbsolute(relative);};
const canonical=file=>{try{return fs.realpathSync(file);}catch{return path.resolve(file);}};
const workerId=id=>typeof id==='string'&&/^[a-zA-Z0-9_-]+$/.test(id);
const busyStates=new Set(['running','starting','waiting_tool','cancelling']);

// 두 경로가 같은 파일을 가리키는지 비교한다. 아직 디스크에 쓰이지 않은 새 세션 파일이어도 예외를 내지 않는다.
export function sameFilePath(a,b){
 if(!a||!b)return false;
 const left=canonical(a),right=canonical(b);
 return process.platform==='win32'?left.toLowerCase()===right.toLowerCase():left===right;
}

// 파일 경로가 어느 프로젝트의 허용된 Pi 세션인지(경로 탈출·프로젝트 일치)만 확인한다.
export function validateResumeFile({runtimeDir,project,sessionFile,sessionId}){
 const root=fs.realpathSync(path.join(runtimeDir,'pi')),file=fs.realpathSync(sessionFile);
 if(!inside(root,file)||path.extname(file)!=='.jsonl')throw Error('ADE에 저장된 Pi 대화만 다시 열 수 있습니다.');
 const relative=path.relative(root,file).split(path.sep);
 if(relative.length!==3||relative[1]!=='sessions'||!project.resumeWorkers?.some(w=>w.id===relative[0]))throw Error('선택한 프로젝트의 Pi 대화가 아닙니다.');
 const fd=fs.openSync(file,'r');let header;
 try{const buffer=Buffer.alloc(65536),size=fs.readSync(fd,buffer,0,buffer.length,0),text=buffer.subarray(0,size).toString('utf8'),newline=text.indexOf('\n');if(newline<0)throw Error('대화 헤더를 읽을 수 없습니다.');header=JSON.parse(text.slice(0,newline));}finally{fs.closeSync(fd);}
 if(header.type!=='session'||!header.id||!header.cwd||!sameFilePath(header.cwd,project.path)||sessionId&&sessionId!==header.id)throw Error('대화의 프로젝트 또는 식별자가 선택 내용과 다릅니다.');
 return {file,owner:relative[0],header};
}

// 현재 다른 Pi 창(연결되었거나 실행 중인 메인 워커)이 이 대화 파일을 쓰고 있는지 찾는다.
export function findSessionOccupant(workers=[],sessionFile,{ownWorkerId}={}){
 if(!sessionFile)return null;
 for(const worker of workers){
  if(!worker||worker.id===ownWorkerId)continue;
  if(!worker.externalConnected&&!busyStates.has(worker.status))continue;
  if(worker.sessionFile&&sameFilePath(worker.sessionFile,sessionFile))return worker;
 }
 return null;
}

// Pi의 /resume이 고른 대화를 열어도 되는지 본다. 대화 파일의 원래 머리줄로 판정한다(SDK에 넘긴 cwd가 아니다).
// 다른 프로젝트의 대화, ADE 저장소 밖의 파일, 다른 Pi 창이 쓰고 있는 대화는 열지 않는다.
export function validateResumeSession({runtimeDir,project,sessionFile,sessionId,ownWorkerId}){
 const {file}=validateResumeFile({runtimeDir,project,sessionFile,sessionId});
 const occupant=findSessionOccupant(project.resumeWorkers,file,{ownWorkerId});
 if(occupant)throw Object.assign(Error('다른 Pi 창에서 사용 중인 대화입니다. 해당 창에서 이어서 진행하세요.'),{code:'SESSION_ACTIVE',occupant});
 return file;
}

// 프로젝트마다 그 프로젝트의 Pi 메인(대화를 가진 워커)을 붙여 돌려준다.
export function attachResumeWorkers(projects=[],workers=[]){
 return projects.map(project=>({...project,resumeWorkers:workers.filter(worker=>worker.projectId===project.id&&worker.role==='main'&&workerId(worker.id))}));
}

export async function loadResumeProjects(request){
 const state=await request('/api/state');
 return attachResumeWorkers(state.projects||[],state.workers||[]);
}

import fs from 'node:fs';
import path from 'node:path';

const inside=(root,file)=>{const relative=path.relative(root,file);return relative!==''&&!relative.startsWith('..'+path.sep)&&relative!=='..'&&!path.isAbsolute(relative);};
const samePath=(a,b)=>path.relative(fs.realpathSync(a),fs.realpathSync(b))==='';
const workerId=id=>typeof id==='string'&&/^[a-zA-Z0-9_-]+$/.test(id);

// Pi의 /resume이 고른 대화를 열어도 되는지 본다. 대화 파일의 원래 머리줄로 판정한다(SDK에 넘긴 cwd가 아니다).
// 다른 프로젝트의 대화, ADE 저장소 밖의 파일, 다른 Pi 창이 쓰고 있는 대화는 열지 않는다.
export function validateResumeSession({runtimeDir,project,sessionFile,sessionId,ownWorkerId}){
 const root=fs.realpathSync(path.join(runtimeDir,'pi')),file=fs.realpathSync(sessionFile);
 if(!inside(root,file)||path.extname(file)!=='.jsonl')throw Error('ADE에 저장된 Pi 대화만 다시 열 수 있습니다.');
 const relative=path.relative(root,file).split(path.sep);
 if(relative.length!==3||relative[1]!=='sessions'||!project.resumeWorkers?.some(w=>w.id===relative[0]))throw Error('선택한 프로젝트의 Pi 대화가 아닙니다.');
 const fd=fs.openSync(file,'r');let header;
 try{const buffer=Buffer.alloc(65536),size=fs.readSync(fd,buffer,0,buffer.length,0),text=buffer.subarray(0,size).toString('utf8'),newline=text.indexOf('\n');if(newline<0)throw Error('대화 헤더를 읽을 수 없습니다.');header=JSON.parse(text.slice(0,newline));}finally{fs.closeSync(fd);}
 if(header.type!=='session'||!header.id||!header.cwd||!samePath(header.cwd,project.path)||sessionId&&sessionId!==header.id)throw Error('대화의 프로젝트 또는 식별자가 선택 내용과 다릅니다.');
 for(const worker of project.resumeWorkers){if(worker.id===ownWorkerId||!worker.externalConnected&&!['running','starting','waiting_tool','cancelling'].includes(worker.status))continue;if(worker.sessionFile&&fs.existsSync(worker.sessionFile)&&samePath(worker.sessionFile,file))throw Object.assign(Error('다른 Pi 창에서 사용 중인 대화입니다. 해당 창에서 이어서 진행하세요.'),{code:'SESSION_ACTIVE'});}
 return file;
}

// 프로젝트마다 그 프로젝트의 Pi 메인(대화를 가진 워커)을 붙여 돌려준다.
export async function loadResumeProjects(request){
 const state=await request('/api/state');
 return (state.projects||[]).map(project=>({...project,resumeWorkers:(state.workers||[]).filter(worker=>worker.projectId===project.id&&worker.role==='main'&&workerId(worker.id))}));
}

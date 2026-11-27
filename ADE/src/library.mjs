import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
export const inside=(root,file)=>{const r=path.relative(root,file);return r===''||r!=='..'&&!r.startsWith('..'+path.sep)&&!path.isAbsolute(r);};
export function resolveInside(root,relative='.'){
 const file=path.resolve(root,relative);if(!inside(root,file))throw new Error('라이브러리 안의 경로를 선택하세요.');
 let existing=file;while(!fs.existsSync(existing)){const parent=path.dirname(existing);if(parent===existing)break;existing=parent;}
 if(!inside(fs.realpathSync(root),fs.realpathSync(existing)))throw new Error('외부로 연결된 경로는 지원하지 않습니다.');return file;
}
// 연결을 푼 실제 경로. 아직 없는 경로는 있는 가장 가까운 상위를 풀고 나머지를 잇는다.
// 대상이 사라진 연결 폴더도 '있는 것'으로 보고(lstat) 풀다가 실패하면 거절한다. 그냥 지나치면 그 안에 만든 폴더가 연결 대상으로 간다.
function realOf(file){
 let existing=file;const rest=[];
 for(;;){try{fs.lstatSync(existing);break;}catch{const parent=path.dirname(existing);if(parent===existing)return file;rest.unshift(path.basename(existing));existing=parent;}}
 let real;try{real=fs.realpathSync(existing);}catch{throw new Error('대상이 없는 연결 폴더는 지원하지 않습니다.');}
 return path.join(real,...rest);
}
// 등록된 폴더(bounds) 가운데 하나의 안이어야 하고, 연결 폴더를 풀어도 등록된 폴더의 안이어야 한다.
export function resolveWithin(bounds,file){
 if(!bounds.some(bound=>inside(bound,file)))throw new Error('등록된 프로젝트 폴더 안의 경로를 선택하세요.');
 const real=realOf(file);
 if(!bounds.some(bound=>inside(realOf(bound),real)))throw new Error('외부로 연결된 경로는 지원하지 않습니다.');
 return file;
}
// 새 프로젝트 폴더 이름으로 쓸 수 없는 것: 경로 구분자, Windows 금지 문자, 점만 있는 이름, 예약어.
const badFolderName=name=>/[\\/:*?"<>|\x00-\x1f]/.test(name)||/^\.+$/.test(name)||/[. ]$/.test(name)||/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(name);
const idFor=x=>crypto.createHash('sha256').update(x.toLowerCase()).digest('hex').slice(0,20);
const hiddenName=/^[_\.]/;
const samePath=(a,b)=>path.resolve(a).toLowerCase()===path.resolve(b).toLowerCase();
export class Library{
 // workspaceRoot: 상대 경로를 푸는 기준이자 통째로 허용하는 폴더(선택). roots: 바로 아래 폴더를 프로젝트로 보는 폴더 목록. paths: 낱개 프로젝트.
 constructor({workspaceRoot=null,roots=[],paths=[],newProjectDir=null}={},store){
  // 있는 폴더는 연결을 풀어 둔다. 프로젝트 ID가 경로의 해시라 같은 폴더는 늘 같은 글자로 적어야 한다.
  const real=p=>fs.existsSync(p)?fs.realpathSync(p):path.resolve(p);
  if(workspaceRoot&&!fs.existsSync(workspaceRoot))throw new Error(`작업 공간 폴더(projects.workspaceRoot)가 없습니다: ${workspaceRoot}`);
  this.root=workspaceRoot?fs.realpathSync(workspaceRoot):null;
  this.roots=roots.map(root=>({category:path.basename(root.path),nested:[],...root,path:real(root.path)}));
  this.paths=paths.map(real);
  this.newProjectDir=newProjectDir?real(newProjectDir):this.roots[0]?.path??null;
  this.store=store;this.refresh();
 }
 get bounds(){return [this.root,...this.roots.map(root=>root.path),...this.paths,this.newProjectDir].filter(Boolean);}
 resolve(relative,base=this.root??this.newProjectDir){
  if(!path.isAbsolute(relative)&&!base)throw new Error('작업 공간(projects.workspaceRoot)을 정하지 않아 상대 경로를 풀 수 없습니다.');
  return resolveWithin(this.bounds,path.resolve(base??'',relative));
 }
 refresh(){const entries=new Map();const add=p=>{try{const full=this.resolve(p.path);if(!fs.statSync(full).isDirectory())return;const prior=entries.get(full.toLowerCase());const base=this.root??this.bounds.find(bound=>inside(bound,full));entries.set(full.toLowerCase(),{...p,id:prior?.id||p.id||idFor(full),name:p.name||path.basename(full),category:p.category||'projects',...prior,path:full,relative:path.relative(base,full)});}catch{}};
  for(const p of this.store.state.projects)add(p);
  try{for(const p of JSON.parse(fs.readFileSync(path.join(this.store.root,'catalog.json'),'utf8')).projects)add(p);}catch{}
  for(const root of this.roots){if(!fs.existsSync(root.path))continue;for(const x of fs.readdirSync(root.path,{withFileTypes:true})){if(!x.isDirectory()||hiddenName.test(x.name))continue;const dir2=path.join(root.path,x.name);if(this.newProjectDir&&samePath(dir2,this.newProjectDir))continue;const known=[...entries.values()].some(p=>inside(dir2,p.path));if(known)continue;if(root.nested.includes(x.name)){for(const sub of fs.readdirSync(dir2,{withFileTypes:true}))if(sub.isDirectory()&&!hiddenName.test(sub.name))add({path:path.join(dir2,sub.name),category:x.name});}else add({path:dir2,category:root.category});}}
  for(const p of this.paths)if(![...entries.values()].some(entry=>samePath(entry.path,p)))add({path:p});
  this.store.state.projects=[...entries.values()].filter(p=>fs.existsSync(p.path)).sort((a,b)=>a.name.localeCompare(b.name,'ko'));this.store.save();return this.list();
 }
 list(){return this.store.state.projects;}
 get(id){const p=this.list().find(x=>x.id===id);if(!p)throw new Error('프로젝트를 찾을 수 없습니다.');this.resolve(p.path);return p;}
 // 새 프로젝트 폴더의 절대 경로. 같은 이름이 있으면 suffix를 붙인다.
 plannedPath(slug,suffix){if(!this.newProjectDir)throw new Error('새 프로젝트를 만들 폴더(projects.newProjectDir)가 설정에 없습니다.');const full=path.join(this.newProjectDir,slug);return fs.existsSync(full)?path.join(this.newProjectDir,slug+'-'+suffix):full;}
 add({name,relative}){if(typeof name!=='string'||!name.trim())throw new Error('프로젝트 이름을 입력하세요.');relative=typeof relative==='string'?relative.trim():relative;if(!relative&&badFolderName(name.trim()))throw new Error('프로젝트 이름을 폴더 이름으로 쓸 수 없습니다. 폴더를 따로 적어 주세요.');if(!relative&&!this.newProjectDir)throw new Error('새 프로젝트를 만들 폴더(projects.newProjectDir)가 설정에 없습니다.');const full=this.resolve(relative||path.join(this.newProjectDir,name.trim()));if(this.bounds.some(bound=>samePath(bound,full)))throw new Error('프로젝트 하위 폴더를 선택하세요.');fs.mkdirSync(full,{recursive:true});const existing=this.list().find(x=>x.path.toLowerCase()===full.toLowerCase());if(existing)return existing;const base=this.root??this.bounds.find(bound=>inside(bound,full));const p={id:idFor(full),name:name.trim(),path:full,relative:path.relative(base,full),category:this.roots.find(root=>inside(root.path,full))?.category??'projects'};this.store.state.projects.push(p);this.store.save();this.store.event('project_added',{projectId:p.id,project:p});return p;}
 files(id,relative=''){const p=this.get(id),dir=resolveInside(p.path,relative);return fs.readdirSync(dir,{withFileTypes:true}).filter(x=>!['node_modules','.git','.env'].includes(x.name)&&!x.isSymbolicLink()).map(x=>({name:x.name,path:path.relative(p.path,path.join(dir,x.name)),directory:x.isDirectory()})).sort((a,b)=>Number(b.directory)-Number(a.directory)||a.name.localeCompare(b.name));}
}

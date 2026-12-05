import {Container,Input,Key,Spacer,matchesKey,truncateToWidth,visibleWidth} from '@earendil-works/pi-tui';
import {DynamicBorder} from '@earendil-works/pi-coding-agent';
import {sameFilePath} from './pi-resume-guard.mjs';
import {stripTerminalControl} from './pi-resume-preview.mjs';
const safeText=text=>stripTerminalControl(text).replace(/[\r\n\t]+/g,' ').trim();

const ANSI={
 reset:'\x1b[0m',
 bold:'\x1b[1m',
 dim:'\x1b[2m',
 accent:'\x1b[36m',
 ok:'\x1b[32m',
 warn:'\x1b[33m',
 err:'\x1b[31m',
};
const paint=(code,text)=>code+String(text??'')+ANSI.reset;
const bold=text=>paint(ANSI.bold,text);
const muted=text=>paint(ANSI.dim,text);
const accent=text=>paint(ANSI.accent,text);
const ok=text=>paint(ANSI.ok,text);
const warn=text=>paint(ANSI.warn,text);
const err=text=>paint(ANSI.err,text);

export function formatRelativeTime(timestamp,now=Date.now()){
 const at=typeof timestamp==='number'?timestamp:Date.parse(timestamp);
 if(!Number.isFinite(at)||at<=0)return '';
 const diffMs=Math.max(0,now-at),mins=Math.floor(diffMs/60000);
 if(mins<1)return '방금';
 if(mins<60)return `${mins}분 전`;
 const hours=Math.floor(diffMs/3600000);
 if(hours<24)return `${hours}시간 전`;
 const days=Math.floor(diffMs/86400000);
 if(days<7)return `${days}일 전`;
 if(days<30)return `${Math.floor(days/7)}주 전`;
 if(days<365)return `${Math.floor(days/30)}개월 전`;
 return `${Math.floor(days/365)}년 전`;
}

function formatClock(timestamp){
 const at=typeof timestamp==='number'?timestamp:Date.parse(timestamp);
 if(!Number.isFinite(at)||at<=0)return '';
 return new Date(at).toLocaleString('ko-KR',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false});
}

function padSplit(left,right,width){
 const rightStr=truncateToWidth(right,Math.max(0,Math.floor(width*0.45)),'');
 const availLeft=Math.max(0,width-visibleWidth(rightStr)-2);
 const leftStr=truncateToWidth(left,availLeft,'…');
 const gap=Math.max(1,width-visibleWidth(leftStr)-visibleWidth(rightStr));
 return leftStr+' '.repeat(gap)+rightStr;
}

// Pi 콘솔 /resume 전용 3단계 탐색 컴포넌트: 프로젝트 목록 → 세션 목록 → 짧막한 로그 미리보기.
export class PiResumeSelector extends Container {
 constructor({
  loadCatalog,
  loadPreview,
  currentProjectId,
  currentSessionFile,
  onSelect,
  onCancel,
  onOpenInAde,
  requestRender=()=>{},
 }){
  super();
  this.loadCatalog=loadCatalog;
  this.loadPreview=loadPreview;
  this.currentProjectId=currentProjectId||null;
  this.currentSessionFile=currentSessionFile||null;
  this.onSelect=onSelect;
  this.onCancel=onCancel;
  this.onOpenInAde=onOpenInAde;
  this.requestRender=requestRender;

  this.view='projects'; // 'projects' | 'sessions' | 'preview'
  this.loading=true;
  this.offline=false;
  this.errorMessage='';
  this.statusMessage='';
  this.projects=[];
  this.filteredProjects=[];
  this.projectIndex=0;
  this.selectedProject=null;

  this.filteredSessions=[];
  this.sessionIndex=0;
  this.selectedSession=null;

  this.previewLoading=false;
  this.previewData=null;
  this.previewLines=[];
  this.previewScroll=0;
  this.previewTicket=0;
  this.maxListRows=10;
  this.maxPreviewRows=14;

  this.searchInput=new Input();
  this.searchInput.onSubmit=()=>{};
  this.searchInput.onEscape=()=>{};

  this.topBorder=new DynamicBorder(s=>muted(s));
  this.bottomBorder=new DynamicBorder(s=>muted(s));
  this.addChild(this.topBorder);
  this.addChild(new Spacer(1));
  this.addChild({render:width=>this.renderBody(width),invalidate(){}});
  this.addChild(new Spacer(1));
  this.addChild(this.bottomBorder);

  void this.refreshCatalog();
 }

 set focused(value){
  this._focused=value;
  this.searchInput.focused=value&&this.view!=='preview';
 }
 get focused(){return !!this._focused;}

 async refreshCatalog(){
  this.loading=true;this.errorMessage='';this.statusMessage='';
  this.requestRender();
  try{
   const result=await this.loadCatalog();
   this.projects=Array.isArray(result?.projects)?result.projects:[];
   this.offline=Boolean(result?.offline);
   this.applyProjectFilter();
   const currentIdx=this.filteredProjects.findIndex(p=>p.id===this.currentProjectId);
   if(currentIdx>=0)this.projectIndex=currentIdx;
  }catch(error){
   this.errorMessage=error?.message||'세션 목록을 불러오지 못했습니다.';
   this.projects=[];this.filteredProjects=[];
  }finally{
   this.loading=false;
   this.requestRender();
  }
 }

 applyProjectFilter(){
  const q=this.searchInput.getValue().trim().toLowerCase();
  this.filteredProjects=!q?this.projects:this.projects.filter(p=>[p.name,p.path].some(v=>String(v||'').toLowerCase().includes(q)));
  this.projectIndex=Math.min(this.projectIndex,Math.max(0,this.filteredProjects.length-1));
 }

 applySessionFilter(){
  const all=this.selectedProject?.sessions||[];
  const q=this.searchInput.getValue().trim().toLowerCase();
  this.filteredSessions=!q?all:all.filter(s=>String(s.title||'').toLowerCase().includes(q));
  this.sessionIndex=Math.min(this.sessionIndex,Math.max(0,this.filteredSessions.length-1));
 }

 isCurrentSession(session){
  return Boolean(session?.file&&this.currentSessionFile&&sameFilePath(session.file,this.currentSessionFile));
 }

 enterProject(project){
  if(!project)return;
  if(!project.sessions?.length){
   this.statusMessage=`${project.name}: 저장된 Pi 세션이 없습니다.`;
   this.requestRender();
   return;
  }
  this.selectedProject=project;
  this.view='sessions';
  this.statusMessage='';
  this.searchInput.setValue('');
  this.applySessionFilter();
  const curIdx=this.filteredSessions.findIndex(s=>this.isCurrentSession(s));
  this.sessionIndex=curIdx>=0?curIdx:0;
  this.searchInput.focused=this.focused;
  this.requestRender();
 }

 backToProjects(){
  const prevId=this.selectedProject?.id;
  this.view='projects';
  this.selectedSession=null;
  this.previewData=null;
  this.previewLines=[];
  this.statusMessage='';
  this.searchInput.setValue('');
  this.applyProjectFilter();
  const idx=this.filteredProjects.findIndex(p=>p.id===prevId);
  if(idx>=0)this.projectIndex=idx;
  this.searchInput.focused=this.focused;
  this.requestRender();
 }

 async openPreview(session){
  if(!session)return;
  this.selectedSession=session;
  this.view='preview';
  this.statusMessage='';
  this.previewLoading=true;
  this.previewData=null;
  this.previewLines=[];
  this.previewScroll=0;
  this.searchInput.focused=false;
  const ticket=++this.previewTicket;
  this.requestRender();
  try{
   const summary=await this.loadPreview(session.file);
   if(ticket!==this.previewTicket)return;
   this.previewData=summary;
  }catch(error){
   if(ticket!==this.previewTicket)return;
   this.statusMessage='로그를 읽지 못했습니다: '+(error?.message||error);
  }finally{
   if(ticket===this.previewTicket){
    this.previewLoading=false;
    this.requestRender();
   }
  }
 }

 backToSessions(){
  this.previewTicket++;
  this.view='sessions';
  this.statusMessage='';
  this.searchInput.focused=this.focused;
  this.requestRender();
 }

 confirmSession(session){
  if(!session||!this.selectedProject)return;
  if(this.isCurrentSession(session)){
   this.statusMessage='이미 열려 있는 현재 세션입니다.';
   this.onCancel?.('이미 열려 있는 현재 세션입니다.');
   return;
  }
  if(session.active){
   this.statusMessage='다른 Pi 창에서 사용 중인 대화입니다. 해당 창에서 이어서 진행하세요.';
   this.requestRender();
   return;
  }
  this.onSelect?.({project:this.selectedProject,session});
 }

 triggerOpenInAde(session){
  if(!session||!this.selectedProject||!this.onOpenInAde)return;
  try{
   this.onOpenInAde({project:this.selectedProject,session});
   this.statusMessage='ADE 관제 화면에서 전체 대화를 열었습니다.';
  }catch(error){
   this.statusMessage='ADE 화면 열기 실패: '+(error?.message||error);
  }
  this.requestRender();
 }

 handleInput(data){
  if(matchesKey(data,Key.ctrl('c'))){this.onCancel?.();return;}
  if(this.view==='preview'){
   if(matchesKey(data,Key.escape)||matchesKey(data,Key.left)){this.backToSessions();return;}
   if(matchesKey(data,Key.enter)){this.confirmSession(this.selectedSession);return;}
   if(matchesKey(data,Key.ctrl('o'))||data==='o'||data==='O'){this.triggerOpenInAde(this.selectedSession);return;}
   const maxScroll=Math.max(0,this.previewLines.length-this.maxPreviewRows);
   if(matchesKey(data,Key.up)||data==='k'){this.previewScroll=Math.max(0,this.previewScroll-1);this.requestRender();return;}
   if(matchesKey(data,Key.down)||data==='j'){this.previewScroll=Math.min(maxScroll,this.previewScroll+1);this.requestRender();return;}
   if(matchesKey(data,Key.pageUp)){this.previewScroll=Math.max(0,this.previewScroll-this.maxPreviewRows);this.requestRender();return;}
   if(matchesKey(data,Key.pageDown)){this.previewScroll=Math.min(maxScroll,this.previewScroll+this.maxPreviewRows);this.requestRender();return;}
   if(matchesKey(data,Key.home)||data==='g'){this.previewScroll=0;this.requestRender();return;}
   if(matchesKey(data,Key.end)||data==='G'){this.previewScroll=maxScroll;this.requestRender();return;}
   return;
  }

  if(this.view==='projects'){
   if(matchesKey(data,Key.escape)){this.onCancel?.();return;}
   if(matchesKey(data,Key.up)){this.projectIndex=Math.max(0,this.projectIndex-1);this.statusMessage='';this.requestRender();return;}
   if(matchesKey(data,Key.down)){this.projectIndex=Math.min(Math.max(0,this.filteredProjects.length-1),this.projectIndex+1);this.statusMessage='';this.requestRender();return;}
   if(matchesKey(data,Key.pageUp)){this.projectIndex=Math.max(0,this.projectIndex-this.maxListRows);this.statusMessage='';this.requestRender();return;}
   if(matchesKey(data,Key.pageDown)){this.projectIndex=Math.min(Math.max(0,this.filteredProjects.length-1),this.projectIndex+this.maxListRows);this.statusMessage='';this.requestRender();return;}
   if(matchesKey(data,Key.enter)){this.enterProject(this.filteredProjects[this.projectIndex]);return;}
   this.searchInput.handleInput(data);
   this.applyProjectFilter();
   this.statusMessage='';
   this.requestRender();
   return;
  }

  // this.view === 'sessions'
  if(matchesKey(data,Key.escape)){this.backToProjects();return;}
  if(matchesKey(data,Key.up)){this.sessionIndex=Math.max(0,this.sessionIndex-1);this.statusMessage='';this.requestRender();return;}
  if(matchesKey(data,Key.down)){this.sessionIndex=Math.min(Math.max(0,this.filteredSessions.length-1),this.sessionIndex+1);this.statusMessage='';this.requestRender();return;}
  if(matchesKey(data,Key.pageUp)){this.sessionIndex=Math.max(0,this.sessionIndex-this.maxListRows);this.statusMessage='';this.requestRender();return;}
  if(matchesKey(data,Key.pageDown)){this.sessionIndex=Math.min(Math.max(0,this.filteredSessions.length-1),this.sessionIndex+this.maxListRows);this.statusMessage='';this.requestRender();return;}
  if(matchesKey(data,Key.enter)){this.confirmSession(this.filteredSessions[this.sessionIndex]);return;}
  if(matchesKey(data,Key.tab)){void this.openPreview(this.filteredSessions[this.sessionIndex]);return;}
  if(matchesKey(data,Key.ctrl('o'))){this.triggerOpenInAde(this.filteredSessions[this.sessionIndex]);return;}
  this.searchInput.handleInput(data);
  this.applySessionFilter();
  this.statusMessage='';
  this.requestRender();
 }

 buildPreviewLines(width){
  if(!this.previewData)return [];
  const lines=[];
  const items=this.previewData.items||[];
  if(!items.length){
   lines.push(muted('표시할 대화 메시지가 없습니다.'));
   return lines;
  }
  for(const item of items){
   if(item.kind==='omitted'){
    lines.push(muted(`  ⋯ 중간 ${item.count}턴 생략 (o 키로 ADE에서 전체 보기) ⋯`));
    lines.push('');
    continue;
   }
   if(item.kind==='compaction'){
    const when=formatClock(item.at);
    lines.push(warn(`── 이전 대화 요약(압축)${when?' · '+when:''} ──`));
    lines.push('');
    continue;
   }
   const who=item.role==='user'?accent('사용자'):ok('어시스턴트');
   const when=formatClock(item.at);
   const badge=item.badges?.length?muted(' · ['+item.badges.join(', ')+']'):'';
   lines.push(truncateToWidth(`${bold('──')} ${who}${when?muted(' ('+when+')'):''}${badge}`,width,'…'));
   if(item.lines?.length){
    for(const bodyLine of item.lines){
     lines.push(truncateToWidth('  '+safeText(bodyLine),width,'…'));
    }
   }else{
    lines.push(muted('  (텍스트 없음)'));
   }
   lines.push('');
  }
  if(lines.at(-1)==='')lines.pop();
  return lines;
 }

 renderBody(width){
  const safeWidth=Math.max(20,width);
  const out=[];
  if(this.view==='projects'){
   const title=bold('작업 이어가기 · 프로젝트 선택')+(this.offline?warn(' (오프라인: 현재 프로젝트만 표시)'):'');
   out.push(truncateToWidth(title,safeWidth,'…'));
   out.push(truncateToWidth(muted('↑↓ 이동 · Enter 세션 목록 · Esc 닫기 · 타이핑으로 검색'),safeWidth,'…'));
   out.push('');
   out.push(...this.searchInput.render(safeWidth));
   out.push('');
   if(this.loading){
    out.push(muted('프로젝트와 세션 목록을 불러오는 중입니다...'));
   }else if(this.errorMessage){
    out.push(err(truncateToWidth(this.errorMessage,safeWidth,'…')));
   }else if(!this.filteredProjects.length){
    out.push(muted('일치하는 프로젝트가 없습니다.'));
   }else{
    const start=Math.max(0,Math.min(this.projectIndex-Math.floor(this.maxListRows/2),Math.max(0,this.filteredProjects.length-this.maxListRows)));
    const end=Math.min(this.filteredProjects.length,start+this.maxListRows);
    for(let i=start;i<end;i++){
     const p=this.filteredProjects[i],selected=i===this.projectIndex,isCurrent=p.id===this.currentProjectId;
     const cursor=selected?accent('▸ '):'  ';
     const cleanName=safeText(p.name);
     const name=selected?bold(accent(cleanName)):cleanName;
     const badge=isCurrent?ok(' (현재)'):'';
     const right=p.sessionCount?muted(`${p.sessionCount}개 세션 · ${formatRelativeTime(p.lastUpdatedAt)}`):muted('세션 없음');
     out.push(padSplit(cursor+name+badge,right,safeWidth));
    }
    if(this.filteredProjects.length>this.maxListRows){
     out.push(muted(`  (${this.projectIndex+1}/${this.filteredProjects.length})`));
    }
   }
  }else if(this.view==='sessions'){
   const projName=safeText(this.selectedProject?.name||'');
   out.push(truncateToWidth(bold(`세션 선택 · ${projName}`),safeWidth,'…'));
   out.push(truncateToWidth(muted('↑↓ 이동 · Enter 이어가기 · Tab 로그 미리보기 · Ctrl+O ADE 열기 · Esc 프로젝트로'),safeWidth,'…'));
   out.push('');
   out.push(...this.searchInput.render(safeWidth));
   out.push('');
   if(!this.filteredSessions.length){
    out.push(muted('일치하는 Pi 세션이 없습니다.'));
   }else{
    const start=Math.max(0,Math.min(this.sessionIndex-Math.floor(this.maxListRows/2),Math.max(0,this.filteredSessions.length-this.maxListRows)));
    const end=Math.min(this.filteredSessions.length,start+this.maxListRows);
    for(let i=start;i<end;i++){
     const s=this.filteredSessions[i],selected=i===this.sessionIndex,isCurrent=this.isCurrentSession(s);
     const cursor=selected?accent('▸ '):'  ';
     const cleanTitle=safeText(s.title)||'제목 없는 세션';
     const title=selected?bold(accent(cleanTitle)):cleanTitle;
     const badge=isCurrent?ok(' (현재)'):s.active?warn(' (다른 창 사용 중)'):'';
     const metaParts=[];
     if(Number.isFinite(s.messageCount))metaParts.push(`${s.messageCount}메시지`);
     const rel=formatRelativeTime(s.updatedAt);
     if(rel)metaParts.push(rel);
     out.push(padSplit(cursor+title+badge,muted(metaParts.join(' · ')),safeWidth));
    }
    if(this.filteredSessions.length>this.maxListRows){
     out.push(muted(`  (${this.sessionIndex+1}/${this.filteredSessions.length})`));
    }
   }
  }else{
   // preview
   const projName=safeText(this.selectedProject?.name||''),title=safeText(this.previewData?.title||this.selectedSession?.title)||'세션 미리보기';
   out.push(truncateToWidth(bold(`로그 미리보기 · ${projName} › ${title}`),safeWidth,'…'));
   const meta=[];
   if(this.previewData){
    meta.push(`총 ${this.previewData.totalTurns}턴 중 ${this.previewData.shownTurns}턴 요약`);
    const clock=formatClock(this.previewData.updatedAt);
    if(clock)meta.push('최근 '+clock);
   }
   const hint='↑↓/PgUp/PgDn 스크롤 · Enter 이어가기 · o ADE 전체 보기 · Esc/← 목록으로';
   if(meta.length)out.push(truncateToWidth(muted(meta.join(' · ')),safeWidth,'…'));
   out.push(truncateToWidth(muted(hint),safeWidth,'…'));
   out.push('');
   if(this.previewLoading){
    out.push(muted('대화 로그 요약을 읽는 중입니다...'));
   }else{
    this.previewLines=this.buildPreviewLines(safeWidth);
    const maxScroll=Math.max(0,this.previewLines.length-this.maxPreviewRows);
    if(this.previewScroll>maxScroll)this.previewScroll=maxScroll;
    const slice=this.previewLines.slice(this.previewScroll,this.previewScroll+this.maxPreviewRows);
    out.push(...slice);
    if(this.previewLines.length>this.maxPreviewRows){
     out.push(muted(`  (${this.previewScroll+1}-${Math.min(this.previewLines.length,this.previewScroll+this.maxPreviewRows)}/${this.previewLines.length}줄)`));
    }
   }
  }
  if(this.statusMessage){
   out.push('');
   out.push(truncateToWidth(warn(this.statusMessage),safeWidth,'…'));
  }
  return out;
 }
}

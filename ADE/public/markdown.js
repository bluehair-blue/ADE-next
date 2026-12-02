import {Marked} from './vendor/marked.js';
import DOMPurify from './vendor/purify.js';
import TurndownService from './vendor/turndown.js';
import {gfm} from './vendor/turndown-gfm.js';
import {patchHTML} from './ui-interaction.js';
import {setIcon} from './monitor-icons.js';
import highlight from './vendor/highlight.js';
import powershell from './vendor/highlight-powershell.js';
highlight.registerLanguage('powershell',powershell);

const escape=text=>String(text??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const parser=new Marked({gfm:true,breaks:false,renderer:{
 html:token=>escape(token.text),
 // Documents may contain remote tracking images; show their link without fetching it.
 image:token=>`<a href="${escape(token.href)}">${escape(token.text||'이미지')}</a>`,
}});
// Agent prose often attaches a Korean particle directly after punctuation in bold.
// CommonMark rejects that closing delimiter; recognize it without altering source copy.
parser.use({extensions:[{name:'koreanStrong',level:'inline',start:source=>source.indexOf('**'),tokenizer(source){
 const match=/^\*\*((?:`+[^`]*`+|\\.|[^\n*`]|\*(?!\*))+?)\*\*(?=[가-힣])/u.exec(source);
 if(match&&/^\S[\s\S]*\S$/.test(match[1]))return{type:'koreanStrong',raw:match[0],tokens:this.lexer.inlineTokens(match[1])};
},renderer(token){return `<strong>${this.parser.parseInline(token.tokens)}</strong>`;}}]});
const converter=new TurndownService({headingStyle:'atx',codeBlockStyle:'fenced',bulletListMarker:'-',emDelimiter:'*'});converter.use(gfm);
converter.addRule('escapedTableCell',{filter:['th','td'],replacement:(content,node)=>
 `${node.previousElementSibling?' ':'| '}${content.replace(/\|/g,'\\|').replace(/\n+/g,' ')} |`
});
converter.addRule('fencedCode',{filter:'pre',replacement:(_,node)=>{
 const code=node.querySelector('code'),text=(code||node).textContent.replace(/\n$/,''),language=code?.className.match(/language-([^\s]+)/)?.[1]||'';
 const fence='`'.repeat(Math.max(3,...[...text.matchAll(/`+/g)].map(m=>m[0].length+1)));
 return `\n\n${fence}${language}\n${text}\n${fence}\n\n`;
}});
converter.addRule('fileLink',{filter:node=>node.nodeName==='A'&&node.hasAttribute('data-file-link'),replacement:(content,node)=>content?`[${content}](${node.getAttribute('data-file-link')})`:''});
const sources=new WeakMap();
// 로컬 파일을 가리키는 주소: file: 주소, 드라이브 문자로 시작하는 경로, 스킴이 없는 경로(README.md:10처럼 쌍점 뒤가 줄 번호뿐인 것 포함).
// 문서 안 위치(#…)와 호스트로 시작하는 주소(//…)는 아니다. 서버의 localFileReference(src/pi-file-links.mjs)와 같은 기준이다.
const isFileLink=href=>!/^(?:#|\/\/|\\\\)/.test(href)&&(/^file:/i.test(href)||/^[a-z]:[\\/]/i.test(href)||!/^[a-z][\w+.-]*:(?!\d+(?::\d+)?$)/i.test(href));
// interactive:false는 누를 것이 없는 서식이다. 그 자체가 버튼인 곳(관제 화면의 세션 창) 안에 그릴 때 쓴다:
// 링크는 주소 없이 글만 남고, 코드 블록에 복사 버튼이 없고, 표 영역이 키보드 초점을 받지 않는다.
// 파일 링크는 주소를 data-file-link에 둔다. 브라우저는 file: 주소를 열지 않으므로 화면이 그 값을 서버에 넘겨 미리보기로 연다.
export function markdownHTML(source,{baseURL=location.href,interactive=true}={}){
 const fragment=DOMPurify.sanitize(parser.parse(String(source??'').replace(/^\uFEFF/,'')),{
  ALLOWED_TAGS:['p','br','hr','h1','h2','h3','h4','h5','h6','ul','ol','li','blockquote','pre','code','strong','em','del','table','thead','tbody','tr','th','td','a','input'],
  ALLOWED_ATTR:['href','title','class','align','start','type','checked','disabled'],RETURN_DOM_FRAGMENT:true,
  // 기본 규칙은 file: 주소와 드라이브 경로의 href를 지워 파일 링크를 알아볼 수 없게 한다. 주소 검사는 아래에서 한다:
  // href를 모두 걷고 http·https·mailto만 다시 달며, 파일 주소는 실행되지 않는 data-file-link로만 옮긴다.
  ALLOWED_URI_REGEXP:/^/,ALLOW_DATA_ATTR:false,
 });
 for(const a of fragment.querySelectorAll('a')){
  const href=(a.getAttribute('href')||'').trim();a.removeAttribute('href');
  if(!interactive)continue;
  if(href&&isFileLink(href)){a.dataset.fileLink=href;a.setAttribute('role','link');a.tabIndex=0;continue;}
  // 열 수 없는 링크(문서 안 위치, 그 밖의 스킴)는 글만 남긴다.
  try{if(!/^(?:https?:|mailto:|\/\/)/i.test(href))throw 0;const url=new URL(href,baseURL);if(!['http:','https:','mailto:'].includes(url.protocol))throw 0;a.href=url.href;a.target='_blank';a.rel='noopener noreferrer';}catch{a.replaceWith(...a.childNodes);}
 }
 for(const input of fragment.querySelectorAll('input')){if(input.type!=='checkbox')input.remove();else input.disabled=true;}
 for(const pre of fragment.querySelectorAll('pre')){
  const code=pre.querySelector('code');if(!code)continue;
  const language=code.className.match(/\blanguage-([^\s]+)/)?.[1]?.toLowerCase()||'';
  if(language&&highlight.getLanguage(language)){
   try{code.innerHTML=DOMPurify.sanitize(highlight.highlight(code.textContent,{language,ignoreIllegals:true}).value,{ALLOWED_TAGS:['span'],ALLOWED_ATTR:['class']});}catch{/* Unfinished or unsupported grammar output stays readable as code. */}
  }
  const block=document.createElement('div');block.className='markdown-code';
  const toolbar=document.createElement('div');toolbar.className='code-toolbar';
  const label=document.createElement('span');label.className='code-language';label.textContent=language||'텍스트';label.title=language||'언어가 지정되지 않은 코드';
  const button=document.createElement('button');button.type='button';button.dataset.codeCopy='';setIcon(button,'copy','코드만 복사');
  toolbar.append(label);if(interactive)toolbar.append(button);pre.replaceWith(block);block.append(toolbar,pre);
 }
 for(const table of fragment.querySelectorAll('table')){const wrap=document.createElement('div');wrap.className='markdown-table';if(interactive)wrap.tabIndex=0;wrap.setAttribute('role','region');wrap.setAttribute('aria-label','표 · 좌우로 스크롤');table.replaceWith(wrap);wrap.append(table);}
 const box=document.createElement('div');box.append(fragment);return box.innerHTML;
}
export function markdownText(source){const box=document.createElement('div');box.innerHTML=markdownHTML(source);box.querySelectorAll('.code-toolbar').forEach(el=>el.remove());return box.textContent.replace(/\s+/g,' ').trim();}
export function setMarkdown(element,source,{copySource=source,baseURL=location.href,interactive=true}={}){
 source=String(source??'');copySource=String(copySource??'');const old=sources.get(element);
 if(old?.source===source&&old.baseURL===baseURL&&old.interactive===interactive&&element.classList.contains('markdown-body')){old.copySource=copySource;return;}
 const selection=getSelection();
 if(old&&selection&&!selection.isCollapsed&&element.contains(selection.anchorNode)){
  old.pending={source,options:{copySource,baseURL,interactive}};return;
 }
 element.classList.add('markdown-body');patchHTML(element,markdownHTML(source,{baseURL,interactive}));sources.set(element,{source,copySource,baseURL,interactive});
}
export function addMarkdownCopy(host,readSource,label='마크다운 원문 복사'){
 host.removeAttribute('role');
 let button=host.querySelector(':scope > [data-markdown-copy]');
 if(!button){button=document.createElement('button');button.type='button';button.dataset.markdownCopy='';setIcon(button,'copy',label);host.append(button);}
 button.onclick=async()=>{try{await navigator.clipboard.writeText(String(readSource()??''));button.title='마크다운 복사됨';}catch{button.title='복사하지 못했습니다. 본문을 선택해 Ctrl+C를 사용하세요.';}};return button;
}
export function showMarkdownPreview(box,source,baseURL){
 const shell=document.createElement('article');shell.className='markdown-preview';const bar=document.createElement('div');bar.className='markdown-toolbar';
 const body=document.createElement('div');shell.append(bar,body);setMarkdown(body,source,{baseURL});addMarkdownCopy(bar,()=>source,'문서 마크다운 원문 복사');box.replaceChildren(shell);
}
export function isMarkdownArtifact(artifact,response){return /\.(md|markdown|mdown|mkd)(?:[?#]|$)/i.test(artifact.path||artifact.name||artifact.url||'')||artifact.kind==='markdown'||/\b(?:text\/(?:x-)?markdown)\b/i.test(response?.headers.get('content-type')||'');}

export function selectedMarkdown(selection=getSelection()){
 if(!selection||selection.isCollapsed||!selection.rangeCount)return null;
 const range=selection.getRangeAt(0),start=range.startContainer.nodeType===1?range.startContainer:range.startContainer.parentElement;
 const body=start.closest('.markdown-body');
 if(!body&&!Array.from(document.querySelectorAll('.markdown-body')).some(el=>range.intersectsNode(el)))return null;
 let fragment=range.cloneContents();
 if(body&&body.contains(range.endContainer)){
  // Selecting a whole body preserves the exact stored source, including link definitions.
  const content=document.createRange();content.selectNodeContents(body);
  if(range.toString()===content.toString()&&sources.has(body))return sources.get(body).source;
  let ancestor=range.commonAncestorContainer;if(ancestor.nodeType===3)ancestor=ancestor.parentElement;
  const cell=start.closest('td,th'),singleCell=cell?.contains(range.endContainer);
  while(ancestor&&ancestor!==body&&!(singleCell&&ancestor===cell)){const wrapper=ancestor.cloneNode(false);wrapper.append(fragment);fragment=wrapper;ancestor=ancestor.parentElement;}
 }
 const box=document.createElement('div');box.append(fragment);box.querySelectorAll('.code-toolbar,button,[data-markdown-copy],[data-copy-skip]').forEach(el=>el.remove());
 // A selection of body rows still needs a header separator to be a valid GFM table.
 for(const table of box.querySelectorAll('table'))if(!table.querySelector('th')&&table.rows.length){const columns=table.rows[0].cells.length,head=table.createTHead().insertRow();for(let i=0;i<columns;i++)head.append(document.createElement('th'));}
 return converter.turndown(box);
}
document.addEventListener('copy',event=>{
 if(event.defaultPrevented||event.target.closest?.('input,textarea,[contenteditable=true]'))return;
 const text=selectedMarkdown();if(text===null||!event.clipboardData)return;
 event.preventDefault();event.clipboardData.setData('text/plain',text);event.clipboardData.setData('text/markdown',text);
});
document.addEventListener('click',async event=>{
 const button=event.target.closest?.('[data-code-copy]');if(!button)return;
 const code=button.closest('.markdown-code')?.querySelector('pre code');if(!code)return;
 try{await navigator.clipboard.writeText(code.textContent);button.title='코드 복사됨';}catch{button.title='복사하지 못했습니다. 코드를 선택해 복사하세요.';}
});
document.addEventListener('selectionchange',()=>{if(!getSelection()?.isCollapsed)return;for(const el of document.querySelectorAll('.markdown-body')){const old=sources.get(el);if(old?.pending){const pending=old.pending;delete old.pending;setMarkdown(el,pending.source,pending.options);}}});

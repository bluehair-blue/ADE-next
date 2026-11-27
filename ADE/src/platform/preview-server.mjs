import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {listenOnSafePort} from '../safe-port.mjs';
import {port} from '../config.mjs';
export const previewTypes={'.html':'text/html','.htm':'text/html','.js':'text/javascript','.mjs':'text/javascript','.css':'text/css','.json':'application/json','.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp','.gif':'image/gif','.svg':'image/svg+xml','.avif':'image/avif','.pdf':'application/pdf','.woff':'font/woff','.woff2':'font/woff2','.ico':'image/x-icon','.mp4':'video/mp4','.webm':'video/webm','.mp3':'audio/mpeg','.wav':'audio/wav'};
export function inside(file,root){const rel=path.relative(root,file);return rel===''||(!rel.startsWith('..'+path.sep)&&rel!=='..'&&!path.isAbsolute(rel));}
export function previewFile(file,roots){
 const real=fs.realpathSync(file),root=roots.filter(Boolean).map(r=>fs.realpathSync(r)).filter(r=>inside(real,r)).sort((a,b)=>b.length-a.length)[0];
 if(!root)throw Error('프로젝트 밖의 파일은 프리뷰로 열 수 없습니다.');
 if(path.relative(root,real).split(/[\\/]/).some(p=>p.startsWith('.')||/^(?:node_modules|credentials|secrets)$/i.test(p)))throw Error('비공개 파일은 프리뷰로 열 수 없습니다.');
 if(!previewTypes[path.extname(real).toLowerCase()]||!fs.statSync(real).isFile())throw Error('지원하는 시각 파일을 선택해 주세요.');
 return {real,root};
}
export async function createPreviewServer({debug}={}){
 const mounts=new Map();
 const server=http.createServer((req,res)=>{
  const started=performance.now(),previewRequestId=crypto.randomUUID();debug?.write('preview.http_begin',{method:req.method,url:req.url},{context:{previewRequestId}});res.once('finish',()=>debug?.write('preview.http_end',{method:req.method,url:req.url,status:res.statusCode,durationMs:performance.now()-started},{context:{previewRequestId}}));
  const host=`127.0.0.1:${server.address().port}`;
  const finish=(status,text)=>{res.writeHead(status,{'content-type':'text/plain; charset=utf-8','cache-control':'no-store'});res.end(text);};
  if(req.headers.host!==host||!['GET','HEAD'].includes(req.method))return finish(403,'Not allowed');
  try{
   const u=new URL(req.url,'http://'+host),match=u.pathname.match(/^\/p\/([a-f0-9]{48})\/(.*)$/),mount=match&&mounts.get(match[1]);
   if(!mount)return finish(404,'Preview not found');
   const name=decodeURIComponent(match[2]),file=previewFile(path.resolve(mount.root,name||mount.entry),[mount.root]);
   if(!inside(file.real,mount.root))return finish(403,'Outside project');
   res.writeHead(200,{'content-type':previewTypes[path.extname(file.real).toLowerCase()],'cache-control':'no-store','x-content-type-options':'nosniff','referrer-policy':'no-referrer','content-security-policy':"default-src 'self' data: blob:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; object-src 'none'; base-uri 'self'"});
   if(req.method==='HEAD')return res.end();fs.createReadStream(file.real).on('error',error=>{debug?.write('preview.read_error',{error},{level:'error',context:{previewRequestId}});res.destroy();}).pipe(res);
  }catch(error){debug?.write('preview.http_error',{error},{level:'warn',context:{previewRequestId}});return finish(403,'Preview resource not allowed');}
 });
 await listenOnSafePort(server,0,'127.0.0.1');server.unref();
 const origin='http://127.0.0.1:'+server.address().port;
 return {origin,publish(file,roots){const {real,root}=previewFile(file,roots),id=crypto.randomBytes(24).toString('hex'),entry=path.relative(root,real);mounts.set(id,{root,entry});return {url:origin+'/p/'+id+'/'+entry.split(path.sep).map(encodeURIComponent).join('/'),id};},revoke:id=>mounts.delete(id),close:()=>{server.close();server.closeAllConnections();mounts.clear();}};
}
export function devPreviewUrl(value){
 const u=new URL(value);if(!['http:','https:'].includes(u.protocol)||!['127.0.0.1','localhost','[::1]'].includes(u.hostname)||u.username||u.password)throw Error('로컬 개발 서버 주소를 사용해 주세요.');
 // Chromium rejects IPv6 literals in CSP host sources. localhost also resolves ::1.
 if(u.hostname==='[::1]')u.hostname='localhost';return u.href;
}
export function controlUrl(value){
 const u=new URL(value),ports=new Set([String(port),...(process.env.ADE_CONTROL_PORTS||'').split(',').filter(Boolean)]);
 return ['localhost','127.0.0.1','[::1]'].includes(u.hostname)&&ports.has(u.port);
}

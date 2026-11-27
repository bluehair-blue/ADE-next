// The window owns a viewer. The broker owns the ConPTY, so closing a pane
// cannot kill the running agent before it has answered the close request.
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import {endpoint,connect,frames,send} from './pi-console-channel.mjs';
import {ProcessTerminal} from '@earendil-works/pi-tui';
import {closeWarning} from './pi-close-guard.mjs';

const script=fileURLToPath(import.meta.url), execute=promisify(execFile);
const powershell=()=>path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe');
async function ask(reason,title) {
 const code="$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Windows.Forms;$r=[Windows.Forms.MessageBox]::Show($env:ADE_CLOSE_TEXT,$env:ADE_CLOSE_TITLE,'YesNo','Warning','Button2','DefaultDesktopOnly');if($r -eq 'Yes'){exit 42}";
 try {await execute(powershell(),['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(code,'utf16le').toString('base64')],{windowsHide:true,env:{...process.env,ADE_CLOSE_TITLE:title+' · Pi 종료',ADE_CLOSE_TEXT:closeWarning(reason)+'\n\nPi를 종료할까요? 아니요를 선택하면 같은 작업 창을 다시 엽니다.'}});}
 catch(error){return error.code===42;}
 return false;
}
async function reopen(id,windowName) {
 const args=[script,'attach',id];
 // 숨김 옵션을 주면 Windows Terminal이 그 상태를 물려받아 창을 숨긴 채 연다. 그러면 뷰어는 붙어 있는데 창이 보이지 않아 다시 열 수도 없다.
 try {await execute('wt.exe',['-w',windowName||'new','new-tab','--title','ADE Pi',process.execPath,...args],{windowsHide:false});}
 catch {
  // Start-Process creates a real console when Windows Terminal is absent.
  const code=`Start-Process -FilePath $env:ADE_VIEW_NODE -WindowStyle Normal -ArgumentList @(('"' + $env:ADE_VIEW_SCRIPT + '"'),'attach',$env:ADE_VIEW_ID)`;
  await execute(powershell(),['-NoProfile','-NonInteractive','-Command',code],{windowsHide:true,env:{...process.env,ADE_VIEW_NODE:process.execPath,ADE_VIEW_SCRIPT:script,ADE_VIEW_ID:id}});
 }
}

export async function serve(id,command,args,{confirm=ask,restore=reopen}={}) {
 const {pipe,key}=endpoint(id), token=fs.readFileSync(key,'utf8');
 const [{default:pty},{default:xterm},{default:serializer}]=await Promise.all([import('node-pty'),import('@xterm/headless'),import('@xterm/addon-serialize')]);
 const screen=new xterm.Terminal({allowProposedApi:true,scrollback:500}),snapshot=new serializer.SerializeAddon();
 screen.loadAddon(snapshot);
 let title='ADE Pi', viewer,control,terminal,seq=0,epoch=0,ended=false,decision, cols=80,rows=24;
 screen.onTitleChange(value=>{title=value.replace(/[\x00-\x1f\x7f]/g,'');});
 const sockets=new Set();
 const readyTimeout=setTimeout(()=>{if(!terminal)finish(1);},30000);
 let resolveDone;
 const done=new Promise(resolve=>{resolveDone=resolve;});
 function finish(code) {
  if(ended)return;ended=true;clearTimeout(readyTimeout);decision?.(null);
  send(viewer,{kind:'exit',code});
  for(const s of sockets)s.end();
  server.close();screen.dispose();fs.rmSync(key,{force:true});resolveDone(code);
 }
 function check(confirmed) {
  if(!control)return Promise.resolve(null);
  const n=++seq;
  return new Promise(resolve=>{
   const timer=setTimeout(()=>settle(null),2500);
   const settle=result=>{clearTimeout(timer);if(decision===settle)decision=undefined;resolve(result);};
   decision=settle;send(control,{kind:'close',seq:n,confirmed});
  });
 }
 async function disconnected(version) {
  const current=()=>!ended&&!viewer&&epoch===version;
  const answer=await check(false);
  if(!current()||answer?.closing)return;
  // Unknown or unresponsive agents stay alive. No timeout ever kills a job.
  if(answer?.reason && await confirm(answer.reason,title) && current()){
   if((await check(true))?.closing)return;
  }
  if(current())await restore(id,process.env.ADE_PI_WINDOW_NAME);
 }
 function resize(c,r) {
  if(!Number.isInteger(c)||!Number.isInteger(r)||c<2||r<2||c>1000||r>1000)return;
  cols=c;rows=r;screen.resize(c,r);terminal?.resize(c,r);
 }
 function start() {
  clearTimeout(readyTimeout);
  terminal=pty.spawn(command,args,{cols,rows,cwd:process.cwd(),env:{...process.env,ADE_PI_CONSOLE_ID:id},useConpty:true});
  terminal.onData(data=>{screen.write(data,()=>send(viewer,{kind:'output',data}));});
  terminal.onExit(({exitCode})=>finish(exitCode));
 }
 const server=net.createServer(socket=>{
  sockets.add(socket);let role;
  frames(socket,msg=>{
   if(!role){
    if(msg.token!==token||!['viewer','control'].includes(msg.role)){socket.destroy();return;}
    role=msg.role;
    if(role==='control'){if(control && !control.destroyed){socket.destroy();return;}control=socket;return;}
    if(viewer && !viewer.destroyed){send(socket,{kind:'occupied'});socket.end();return;}
    viewer=socket;epoch++;send(socket,{kind:'ready'});
    if(terminal){send(viewer,{kind:'output',data:'\x1b[2J\x1b[H'+snapshot.serialize()+'\x1b]0;'+title+'\x07'});}
    return;
   }
   if(role==='viewer'&&viewer===socket){
    if(msg.kind==='size'){resize(msg.cols,msg.rows);if(!terminal)start();}
    else if(msg.kind==='input'&&typeof msg.data==='string')terminal?.write(msg.data);
   } else if(socket===control){
    if(msg.kind==='decision'&&msg.seq===seq)decision?.(msg);
    if(msg.kind==='failed'&&!viewer&&!ended)void restore(id,process.env.ADE_PI_WINDOW_NAME);
   }
  });
  socket.on('close',()=>{
   sockets.delete(socket);
   if(control===socket){control=undefined;decision?.(null);}
   if(viewer===socket){viewer=undefined;if(terminal&&!ended)void disconnected(++epoch).catch(()=>{});}
  });
 });
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(pipe,resolve);});
 return done;
}

async function attach(id) {
 if(!process.stdin.isTTY||!process.stdout.isTTY)throw Error('Pi 터미널 창이 필요합니다.');
 for(let i=0;i<80;i++){
  let ready=false;
  const result=await new Promise((resolve,reject)=>{
   const socket=connect(id,'viewer',msg=>{
    if(msg.kind==='ready'){
     ready=true;process.stdin.setRawMode(true);new ProcessTerminal().enableWindowsVTInput();process.stdin.setEncoding('utf8');process.stdin.on('data',input);process.stdout.on('resize',size);size();
    }else if(msg.kind==='output')process.stdout.write(msg.data);
    else if(msg.kind==='occupied'){resolve(0);socket.end();}
    else if(msg.kind==='exit'){resolve(msg.code);socket.end();}
   });
   const input=data=>send(socket,{kind:'input',data});
   const size=()=>send(socket,{kind:'size',cols:process.stdout.columns||80,rows:process.stdout.rows||24});
   socket.on('close',()=>{process.stdin.off('data',input);process.stdout.off('resize',size);if(ready){process.stdin.setRawMode(false);process.stdin.pause();reject(Error('Pi 터미널 연결이 끊어졌습니다.'));}else resolve(null);});
  });
  if(result!==null)return result;
  await delay(100);
 }
 throw Error('Pi 작업 창에 연결할 수 없습니다.');
}

if(process.argv[1]&&path.resolve(process.argv[1])===script){
 const [action,...args]=process.argv.slice(2);
 try {
  if(action==='serve')process.exit(await serve(args[0],args[1],args.slice(2)));
  else if(action==='attach')process.exitCode=await attach(args[0]);
  else if(action==='start'){
   const id=crypto.randomUUID().replaceAll('-',''),{key}=endpoint(id);
   fs.mkdirSync(path.dirname(key),{recursive:true});fs.writeFileSync(key,crypto.randomBytes(32).toString('hex'),{flag:'wx',mode:0o600});
   const broker=spawn(process.execPath,[script,'serve',id,...args],{detached:true,windowsHide:true,stdio:'ignore'});
   broker.unref();process.exitCode=await attach(id);
  }else throw Error('Unknown Pi console command');
 }catch(error){console.error(error.message);process.exitCode=1;}
}

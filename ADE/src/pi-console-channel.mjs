import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

export function endpoint(id) {
 if (!/^[a-f0-9]{32}$/.test(id)) throw Error('Invalid Pi terminal identity');
 return {pipe:'\\\\.\\pipe\\ade-pi-'+id, key:path.join(process.env.LOCALAPPDATA,'ADE Workspace','Pi terminals',id+'.key')};
}
export const send = (socket, msg) => { if(socket && !socket.destroyed) socket.write(JSON.stringify(msg)+'\n'); };
export function frames(socket, callback) {
 const lines=readline.createInterface({input:socket,crlfDelay:Infinity});
 lines.on('error',()=>socket.destroy());
 lines.on('line',line=>{try{callback(JSON.parse(line));}catch{socket.destroy();}});
 socket.on('close',()=>lines.close());
 socket.on('error',()=>socket.destroy());
}
export function connect(id,role,onFrame) {
 const {pipe,key}=endpoint(id);
 const token=fs.readFileSync(key,'utf8');
 const socket=net.connect(pipe,()=>send(socket,{role,token}));
 frames(socket,onFrame);
 return socket;
}
// A busy verdict never sends a cancel/abort. Check and commit an idle
// shutdown in this process in one turn; the broker cannot guess from stale logs.
export function watchTerminalClose({id=process.env.ADE_PI_CONSOLE_ID,reason,quit}) {
 if(!id)return ()=>{};
 let stopped=false, closing=false, timer, socket;
 const open=()=>{
  try {socket=connect(id,'control',msg=>{
   if(msg.kind!=='close'||closing)return;
   const current=reason();
   if(current&&!msg.confirmed){send(socket,{kind:'decision',seq:msg.seq,reason:current});return;}
   closing=true;send(socket,{kind:'decision',seq:msg.seq,closing:true});
   void Promise.resolve().then(quit).catch(()=>{closing=false;send(socket,{kind:'failed'});});
  });socket.on('close',retry);}
  catch{retry();}
 };
 const retry=()=>{if(!stopped)timer=setTimeout(open,400).unref();};
 open();
 return ()=>{stopped=true;clearTimeout(timer);socket?.destroy();};
}

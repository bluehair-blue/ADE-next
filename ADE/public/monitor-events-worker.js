// No instructions or model calls live here. Only fan out server events; each
// monitor applies its own surface/session scope and reads persisted history.
// clients: 창(port)마다 마지막 소식 시각(at)과 그 창이 이미 본 이벤트 번호(seen).
const clients=new Map();let source=null,lastSeq=0;
function send(port,value){try{port.postMessage(value);}catch{clients.delete(port);}}
function broadcast(value){for(const port of clients.keys())send(port,value);}
function open(after){
 let reopened=false;
 source=new EventSource(`/api/events?after=${after}`);
 // 이 연결은 after 다음부터 받는다. 그보다 앞까지만 본 창은 사이의 이벤트를 받지 못하므로 다시 맞추게 한다. 끊겼다 다시 이어지면 모든 창이 다시 맞춘다.
 source.onopen=()=>{for(const [port,client] of clients)send(port,{type:'open',reconcile:reopened||client.seen<after});reopened=true;};
 source.onerror=()=>broadcast({type:'error'});
 source.onmessage=event=>{lastSeq=Math.max(lastSeq,Number(event.lastEventId)||0);broadcast({type:'event',data:event.data,id:event.lastEventId});};
}
function leave(port,dispose=true){clients.delete(port);if(dispose)port.close();if(!clients.size){source?.close();source=null;}}
onconnect=event=>{
 const port=event.ports[0];port.start();
 port.onmessage=({data})=>{
  const requested=Number.isSafeInteger(data.after)&&data.after>=0?data.after:0;
  if(data.type==='join'||data.type==='resume'){
   const known=clients.get(port);
   // 듣고 있던 창이 다시 보인 것뿐이면 놓친 것이 없다.
   if(known&&data.type==='resume'){known.at=Date.now();return;}
   // 떨어졌다 돌아온 창(resume)은 얼마나 놓쳤는지 모른다. 연결을 새로 열어도 서버가 다시 보내 주는 이벤트 수에는 한도가 있다.
   clients.set(port,{at:Date.now(),seen:data.type==='join'?requested:-1});
   if(!source)open(Math.max(lastSeq,requested));
   else if(source.readyState===1)send(port,{type:'open',reconcile:lastSeq>requested});
  }else if(data.type==='ping'&&clients.has(port))clients.get(port).at=Date.now();
  else if(data.type==='leave')leave(port);
 };
};
setInterval(()=>{for(const [port,client] of clients)if(Date.now()-client.at>90000)leave(port,false);},30000);

// One SSE connection for all same-origin monitor tabs/panes. A dedicated
// EventSource remains available where SharedWorker is unsupported.
export function monitorEvents(after=0){
 if(typeof SharedWorker==='undefined')return new EventSource(`/api/events?after=${after}`);
 let worker;
 try{worker=new SharedWorker('/monitor-events-worker.js',{name:'ade-monitor-events-v1'});}catch{return new EventSource(`/api/events?after=${after}`);}
 let closed=false,latestSeq=after;
 const resume=()=>{if(!closed&&document.visibilityState==='visible')worker.port.postMessage({type:'resume',after:latestSeq});};
 const connection={readyState:0,onopen:null,onerror:null,onmessage:null,close(){if(closed)return;closed=true;clearInterval(ping);document.removeEventListener('visibilitychange',resume);worker.port.postMessage({type:'leave'});worker.port.close();connection.readyState=2;}};
 const ping=setInterval(()=>{if(!closed)worker.port.postMessage({type:'ping'});},20000);
 worker.port.onmessage=({data})=>{
  if(closed)return;
  if(data.type==='open'){connection.readyState=1;connection.onopen?.({reconcile:Boolean(data.reconcile)});}
  if(data.type==='error'){connection.readyState=0;connection.onerror?.({});}
  if(data.type==='event'){latestSeq=Math.max(latestSeq,Number(data.id)||0);connection.onmessage?.({data:data.data,lastEventId:data.id});}
 };
 worker.onerror=()=>{connection.readyState=0;connection.onerror?.({});};
 document.addEventListener('visibilitychange',resume);worker.port.start();worker.port.postMessage({type:'join',after});return connection;
}

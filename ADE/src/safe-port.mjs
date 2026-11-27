// 임의 포트(0)로 서버를 열 때, 운영체제가 브라우저와 fetch가 막는 포트(예: 10080)를 주면 닫고 다시 받는다.
// 그런 포트로 열린 서버는 브라우저가 ERR_UNSAFE_PORT로, Node의 fetch가 "bad port"로 거부해 아무도 쓸 수 없다.
// 포트를 지정해서 열 때는 그 포트를 그대로 쓴다.
// 1024 미만은 운영체제가 임의 포트로 주지 않으므로 그 위의 금지 포트만 적는다 (WHATWG Fetch의 bad port 목록).
export const UNSAFE_PORTS=new Set([1719,1720,1723,2049,3659,4045,4190,5060,5061,6000,6566,6665,6666,6667,6668,6669,6679,6697,10080]);

/** server.listen(port, host)를 하고 실제로 열린 포트를 돌려준다. blocked(포트)가 참이면 임의 포트를 다시 받는다. */
export async function listenOnSafePort(server,port=0,host='127.0.0.1',{blocked=value=>UNSAFE_PORTS.has(value),attempts=20}={}){
 const listen=()=>new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,host,()=>{server.off('error',reject);resolve();});});
 await listen();
 for(let attempt=1;!Number(port)&&blocked(server.address().port);attempt++){
  if(attempt>=attempts){await new Promise(resolve=>server.close(resolve));throw Error('쓸 수 있는 임의 포트를 얻지 못했습니다.');}
  await new Promise(resolve=>server.close(resolve));await listen();
 }
 return server.address().port;
}

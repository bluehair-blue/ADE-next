// 브라우저 검사용 서버를 임의 포트로 연다. 운영체제가 준 포트가 브라우저가 막는 포트(예: 10080)면 다시 연다.
// 막힌 포트로 열리면 page.goto가 ERR_UNSAFE_PORT로 실패해 검사 내용과 무관하게 떨어진다. 실제 서버와 같은 코드를 쓴다.
import {listenOnSafePort,UNSAFE_PORTS} from '../../src/safe-port.mjs';
export const listenSafe=(server,host='127.0.0.1')=>listenOnSafePort(server,0,host);
export const isBlockedPort=port=>UNSAFE_PORTS.has(Number(port));

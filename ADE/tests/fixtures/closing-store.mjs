// 열린 SQLite 연결이 있으면 Windows에서 임시 폴더를 지우지 못한다. 검사가 만든 Store를 정리 훅보다 먼저 닫는다.
import {afterEach} from 'node:test';
import {Store as RealStore} from '../../src/store.mjs';

const open=new Set();
export class Store extends RealStore{
 constructor(...args){super(...args);open.add(this);}
 close(){open.delete(this);super.close();}
}
afterEach(()=>{for(const store of [...open])store.close();});

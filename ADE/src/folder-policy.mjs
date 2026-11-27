import fs from 'node:fs';
import {policyFile as configuredPolicyFile} from './config.mjs';

// 설정의 policyFile에서 표식 구간을 읽어 새 작업마다 프롬프트 맨 앞에 넣는다. 파일을 정하지 않았으면 빈 문자열이다.
// 정한 파일이 없거나 표식이 깨졌으면 지시를 보내지 않고 멈춘다. 지침 없이 조용히 도는 일을 막는다.
export function folderPolicy(file=configuredPolicyFile){
 if(!file)return '';
 let contents;
 try{contents=fs.readFileSync(file,'utf8');}catch(error){throw new Error(`Required agent policy unavailable: ${file}`,{cause:error});}
 const start='<!-- BEGIN HUMAN FOLDER ORGANIZATION -->',end='<!-- END HUMAN FOLDER ORGANIZATION -->';
 const from=contents.indexOf(start),to=contents.indexOf(end,from+start.length);
 if(from<0||to<=from||contents.indexOf(end)!==to||contents.indexOf(start,from+start.length)>=0||contents.indexOf(end,to+end.length)>=0||!contents.slice(from+start.length,to).trim())throw new Error(`Required agent policy malformed: ${file}`);
 return contents.slice(from,to+end.length).replace(/\r\n/g,'\n');
}

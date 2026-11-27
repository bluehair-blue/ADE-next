// 구독 로그인. Pi 콘솔의 /login과 같은 Pi의 흐름으로 로그인해 런타임의 pi-auth.json에 둔다. 연결이 하나도 없어 Pi 콘솔을 열 수 없을 때도 쓴다.
// 사용: npm run login            (공급자를 고른다)
//       npm run login -- anthropic
// API 키는 여기서 받지 않는다. settings/.env에 Pi가 아는 환경변수 이름으로 적는다.
import readline from 'node:readline/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {loadEnvFile} from './env-file.mjs';

export function subscriptionProviders(modelRuntime){
 return modelRuntime.getProviders().filter(provider=>provider.auth?.oauth).map(provider=>({id:provider.id,name:provider.auth.oauth.name||provider.name||provider.id}));
}

// Pi는 로그인 포트를 열지 못하면 아무 말 없이 붙여넣기로 넘어간다. Windows의 임시 포트 범위가 낮으면 다른 프로그램이 그 포트를 잡고 있기도 하다.
export const MANUAL_CODE_HELP='브라우저에서 로그인을 마치면 여기서 저절로 이어집니다.\n브라우저가 localhost 주소에서 연결 거부나 액세스 거부 페이지를 보이면, 그 페이지 주소창의 주소 전체(http://localhost:…?code=…)를 복사해 아래에 붙여 넣고 Enter를 누르세요. 다른 프로그램이 로그인 포트를 쓰고 있을 때 생기는 일이며, 붙여 넣으면 로그인이 끝납니다.';

// Pi가 묻는 것(글자, 비밀, 고르기, 받은 코드)을 터미널에서 받는다. signal은 터미널을 닫거나 Ctrl+C를 눌렀을 때 로그인 전체를 멈춘다.
export function terminalInteraction(rl,write=text=>process.stdout.write(text+'\n'),signal){
 // 브라우저 쪽으로 로그인이 끝나면 Pi가 prompt.signal로 붙여넣기 질문을 거둔다.
 const ask=(query,promptSignal)=>{const signals=[signal,promptSignal].filter(Boolean);return rl.question(query,signals.length?{signal:AbortSignal.any(signals)}:undefined);};
 return {
  signal,
  async prompt(prompt){
   if(prompt.type==='select'){
    prompt.options.forEach((option,index)=>write(`  ${index+1}. ${option.label}${option.description?' — '+option.description:''}`));
    for(;;){const answer=(await ask(prompt.message+' 번호: ',prompt.signal)).trim();const chosen=prompt.options[Number(answer)-1];if(chosen)return chosen.id;write('목록의 번호를 입력하세요.');}
   }
   if(prompt.type==='manual_code')write(MANUAL_CODE_HELP);
   return (await ask(prompt.message+(prompt.placeholder?` (${prompt.placeholder})`:'')+': ',prompt.signal)).trim();
  },
  notify(event){
   if(event.type==='auth_url')write(`브라우저에서 여세요: ${event.url}${event.instructions?'\n'+event.instructions:''}`);
   else if(event.type==='device_code')write(`${event.verificationUri} 에서 코드 ${event.userCode} 를 입력하세요.`);
   else if(event.message)write(event.message+(event.links?.length?' '+event.links.map(link=>link.url).join(' '):''));
  },
 };
}

async function main(args){
 // .env를 먼저 읽어야 설정을 풀 때 그 값이 들어간다(config.mjs는 불러올 때 설정을 읽는다).
 loadEnvFile();
 const [{runtimeDir},{SharedCredentialStore,extraModelsPath},{ModelRuntime}]=await Promise.all([import('./config.mjs'),import('./model-runtime.mjs'),import('@earendil-works/pi-coding-agent')]);
 const modelRuntime=await ModelRuntime.create({credentials:new SharedCredentialStore({runtimeDir}),modelsPath:extraModelsPath,refreshOnCreate:false,allowModelNetwork:false,modelsStorePath:path.join(runtimeDir,'model-catalog.json')});
 const choices=subscriptionProviders(modelRuntime);
 const rl=readline.createInterface({input:process.stdin,output:process.stdout}),stop=new AbortController();
 rl.once('close',()=>stop.abort());rl.on('SIGINT',()=>rl.close());
 const interaction=terminalInteraction(rl,undefined,stop.signal);
 try{
  let provider=args.find(arg=>!arg.startsWith('-'));
  if(!provider){
   console.log('구독으로 로그인할 공급자:');choices.forEach((choice,index)=>console.log(`  ${index+1}. ${choice.name} (${choice.id})`));
   const answer=(await rl.question('번호: ',{signal:stop.signal})).trim();provider=choices[Number(answer)-1]?.id;
  }
  if(!choices.some(choice=>choice.id===provider)){console.error(`구독 로그인을 받는 공급자가 아닙니다: ${provider??'(없음)'}. API 키로 쓰는 공급자는 settings/.env에 키를 적으세요.`);return 1;}
  await modelRuntime.login(provider,'oauth',interaction);
  console.log(`${provider}에 로그인했습니다. 자격은 ${path.join(runtimeDir,'pi-auth.json')}에 있습니다. 관제 화면의 연결 목록에서 새로 고침을 누르세요.`);
  return 0;
 }catch(error){console.error(stop.signal.aborted?'입력이 끊겨 로그인을 그만뒀습니다. 다시 하려면 같은 명령을 실행하세요.':`로그인하지 못했습니다: ${error.message}`);return 1;}
 finally{rl.close();}
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))process.exitCode=await main(process.argv.slice(2));

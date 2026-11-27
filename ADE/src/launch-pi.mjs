import {createDebugLogger} from './debug-log.mjs';
import {spawn} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {appRoot,runtimeDir,port} from './config.mjs';

export function launchOptions(args){
 const result={server:'http://127.0.0.1:'+port,runtime:runtimeDir};
 for(let i=0;i<args.length;i++){
  const key=args[i];
  if(key==='--check'){result.check=true;continue;}
  if(!['--project','--provider','--model','--thinking','--server','--runtime'].includes(key)||!args[i+1]||args[i+1].startsWith('--'))throw Error('Usage: start-pi.cmd [--project ID] [--provider 연결ID] [--model ID] [--thinking off|minimal|low|medium|high|xhigh|max] [--server URL] [--check]');
  result[key.slice(2)]=args[++i];
 }
 if(result.project&&!/^[a-zA-Z0-9_-]+$/.test(result.project))throw Error('Invalid project ID.');
 if(result.provider&&!/^[a-zA-Z0-9_-]{1,40}$/.test(result.provider))throw Error('Invalid connection id.');
 if(result.thinking&&!['off','minimal','low','medium','high','xhigh','max'].includes(result.thinking))throw Error('Invalid thinking level.');
 const url=new URL(result.server);
 if(url.protocol!=='http:'||url.hostname!=='127.0.0.1'||url.username||url.password||url.pathname!=='/'||url.search||url.hash)throw Error('Server must be a local http://127.0.0.1:PORT origin.');
 result.server=url.origin;result.runtime=path.resolve(result.runtime);
 return result;
}
export function powershellArguments(options){
 const args=['-NoLogo','-NoProfile','-File',path.join(appRoot,'scripts','Start-PiSurface.ps1'),'-AppRoot',appRoot,'-Runtime',options.runtime,'-Server',options.server,'-Node',process.execPath];
 for(const key of ['project','provider','model','thinking'])if(options[key])args.push('-'+key,options[key]);
 if(options.check)args.push('-Check');
 return args;
}
export async function launchWidget(options,{spawnProcess=spawn}={}){
 const debug=createDebugLogger({runtimeDir:options.runtime,component:'pi-widget-launcher',context:{projectId:options.project}});
 const fatal=(error,origin)=>debug.emergency('process.fatal',{error,origin},{level:'error'});
 process.on('uncaughtExceptionMonitor',fatal);
 try{
  const executable=path.join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe'),args=powershellArguments(options);
  debug.write('launcher.start',{executable,args});
  return await new Promise((resolve,reject)=>{
   const child=spawnProcess(executable,args,{windowsHide:true,stdio:'inherit'});
   debug.write('launcher.spawn',{pid:child.pid});
   child.once('error',error=>{debug.write('launcher.error',{error},{level:'error'});reject(error);});
   child.once('exit',(code,signal)=>{debug.write('launcher.exit',{pid:child.pid,code,signal});resolve(code??1);});
  });
 }catch(error){debug.write('launcher.failed',{error},{level:'error'});throw error;}
 finally{process.removeListener('uncaughtExceptionMonitor',fatal);await debug.close();}
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 try{
  if(process.platform!=='win32')throw Error('This widget launcher requires Windows. Run node src/pi-cli.mjs directly on other platforms.');
  process.exitCode=await launchWidget(launchOptions(process.argv.slice(2)));
 }catch(error){console.error(error.message);process.exitCode=1;}
}

import {spawn} from 'node:child_process';
import {createApp} from './server.mjs';
import {loadEnvFile} from './env-file.mjs';
import {port} from './config.mjs';
let url='http://127.0.0.1:'+port;
let existing=false;
try{existing=(await(await fetch(url+'/api/health',{signal:AbortSignal.timeout(1200)})).json()).service==='project-ade';}catch{}
if(existing){console.log('ADE is already running: '+url);}
else{const envFile=loadEnvFile();const app=await createApp();app.debug.write('service.env-file',{files:envFile.files,names:envFile.loaded});url=app.url;console.log('ADE_URL='+url);let closing=false;const stop=async()=>{if(closing)return;closing=true;await app.close();process.exit(0);};process.on('SIGINT',stop);process.on('SIGTERM',stop);}
if(process.argv.includes('--open-browser') && process.platform==='win32'){const opener=spawn('explorer.exe',[url],{windowsHide:true,stdio:'ignore'});opener.on('error',()=>console.log('Open '+url+' in your browser.'));opener.unref();}

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';

test('ADE starts and serves real local tools with all legacy application reads denied', {timeout:30000}, async t=>{
 const fixture=fs.mkdtempSync(path.join(os.tmpdir(),'ade-independent-'));
 t.after(()=>fs.rmSync(fixture,{recursive:true,force:true}));
 const home=path.join(fixture,'home');fs.mkdirSync(home,{recursive:true});
 // Inherit only ordinary OS execution settings; never pass account credentials to this test.
 const env={};for(const key of ['PATH','Path','SystemRoot','SYSTEMROOT','WINDIR','COMSPEC','TEMP','TMP','LOCALAPPDATA','PLAYWRIGHT_BROWSERS_PATH'])if(process.env[key])env[key]=process.env[key];
 Object.assign(env,{HOME:home,USERPROFILE:home,ADE_LIBRARY_ROOT:fixture,ADE_RUNTIME_DIR:path.join(fixture,'runtime-records','ade'),ADE_MCP_CONFIG:path.join(fixture,'missing-mcp.toml'),ADE_TRIADFLOW_APP:path.join(fixture,'forbidden','TriadFlow','app'),TRIADFLOW_SHARED_CODEX_HOME:path.join(fixture,'forbidden','TriadFlow','home')});
 const child=spawn(process.execPath,[path.join(import.meta.dirname,'fixtures','independence-child.mjs'),fixture],{env,windowsHide:true,stdio:['ignore','pipe','pipe']});
 let stdout='',stderr='';child.stdout.on('data',chunk=>stdout+=chunk);child.stderr.on('data',chunk=>stderr+=chunk);
 const timeout=setTimeout(()=>child.kill(),25000);t.after(()=>clearTimeout(timeout));
 const code=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);});
 assert.equal(code,0,stderr||stdout);
 const result=JSON.parse(stdout.trim());assert.equal(result.passed,true);assert.equal(result.legacyReadAttempts,0);assert.equal(result.modelCalls,0);assert.equal(result.nativeDesktopActions,0);assert.equal(result.browserActions,0);
 assert.deepEqual(result.checks,['guard-active','standalone-catalog','local-preview-http','local-broker-progress-preview','broker-stdio-entrypoint','desktop-capture-guards','stdio-mcp-discovery-call','tool-adapter-local-import','isolated-server-state-history','browser-package-resolution','desktop-package-resolution']);
});

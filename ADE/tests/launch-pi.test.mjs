import test from 'node:test';
import assert from 'node:assert/strict';
import {launchOptions,powershellArguments,launchWidget} from '../src/launch-pi.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {spawnSync} from 'node:child_process';

test('widget arguments survive spaces without shell interpolation',()=>{
 const options=launchOptions(['--project','abc123','--runtime','E:/AI Project Library/runtime','--server','http://127.0.0.1:47950/']);
 assert.equal(options.server,'http://127.0.0.1:47950');
 const args=powershellArguments(options);assert.equal(args[args.indexOf('-project')+1],'abc123');assert.equal(args[args.indexOf('-Runtime')+1],options.runtime);
});
test('widget mock lifecycle flushes persistent diagnostics and removes crash monitor',async t=>{
 const runtime=fs.mkdtempSync(path.join(os.tmpdir(),'ade-widget-log-'));t.after(()=>fs.rmSync(runtime,{recursive:true,force:true}));
 const listeners=process.listenerCount('uncaughtExceptionMonitor');let calls=0;
 const spawnProcess=()=>{calls++;const child=new EventEmitter();child.pid=123;queueMicrotask(()=>child.emit('exit',0,null));return child;};
 assert.equal(await launchWidget(launchOptions(['--runtime',runtime,'--project','fixture']),{spawnProcess}),0);
 assert.equal(calls,1);assert.equal(process.listenerCount('uncaughtExceptionMonitor'),listeners);
 const folder=path.join(runtime,'debug',new Date().toISOString().slice(0,10));const records=fs.readdirSync(folder).filter(f=>f.endsWith('.jsonl')).flatMap(f=>fs.readFileSync(path.join(folder,f),'utf8').trim().split('\n').map(JSON.parse));
 assert.deepEqual(records.map(r=>r.event),['launcher.start','launcher.spawn','launcher.exit']);assert.equal(records.at(-1).data.code,0);
 await assert.rejects(launchWidget(launchOptions(['--runtime',runtime]),{spawnProcess:()=>{throw Error('mock spawn failed');}}),/mock spawn failed/);
 assert.equal(process.listenerCount('uncaughtExceptionMonitor'),listeners);
});
test('invalid project, remote origin and unsupported main provider fail before spawning',()=>{
 for(const args of [['--project','abc & whoami'],['--server','https://example.com'],['--server','http://127.0.0.1:47950/api'],['--provider','bad id!'],['--project'],['--mystery']])assert.throws(()=>launchOptions(args));
 assert.equal(launchOptions(['--check']).check,true);
});

test('model and thinking options validate and reach the launcher process',async t=>{
 const runtime=fs.mkdtempSync(path.join(os.tmpdir(),'ade-launch-options-'));t.after(()=>fs.rmSync(runtime,{recursive:true,force:true}));
 const options=launchOptions(['--runtime',runtime,'--project','existing','--provider','gemini','--model','gemini-4-argon','--thinking','high']);
 let actual;
 await launchWidget(options,{spawnProcess:(_file,args)=>{actual=args;const child=new EventEmitter();queueMicrotask(()=>child.emit('exit',0,null));return child;}});
 for(const key of ['project','provider','model','thinking'])assert.equal(actual[actual.indexOf('-'+key)+1],options[key]);
 for(const level of ['off','minimal','low','medium','high','xhigh','max'])assert.equal(launchOptions(['--thinking',level]).thinking,level);
 for(const args of [['--thinking','unknown'],['--thinking'],['--model']])assert.throws(()=>launchOptions(args));
 const defaults=powershellArguments(launchOptions([]));assert.ok(!defaults.includes('-model'));assert.ok(!defaults.includes('-thinking'));
});

test('Windows PowerShell 5 roundtrips outer launch options into terminal host arguments',{skip:process.platform!=='win32'},t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade launch roundtrip '));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const source=fs.readFileSync(new URL('../scripts/Start-PiSurface.ps1',import.meta.url),'utf8');
 const parameters=source.slice(0,source.indexOf("$ErrorActionPreference"));
 const quote=source.split(/\r?\n/).find(line=>line.startsWith('function Quote-Argument'));
 const host=source.slice(source.indexOf('  $hostArguments ='),source.indexOf('  Set-Location -LiteralPath $AppRoot'));
 const terminal=source.slice(source.indexOf(' $terminalArguments ='),source.indexOf(' $terminalProcess =')).replace('$PSCommandPath','$fixturePath');
 const fixture=path.join(root,'terminal fixture.ps1'),outer=path.join(root,'outer fixture.ps1'),output=path.join(root,'args.json'),errors=path.join(root,'errors.txt');
 const literal=value=>"'"+value.replaceAll("'","''")+"'";
 fs.writeFileSync(fixture,parameters+'\n'+host+'\nConvertTo-Json -InputObject @($hostArguments) -Compress\n');
 fs.writeFileSync(outer,parameters+`\n$ErrorActionPreference='Stop'\n${quote}\n$fixturePath=${literal(fixture)}\n${terminal}\n$child=Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -ArgumentList $terminalArguments -WindowStyle Hidden -Wait -PassThru -RedirectStandardOutput ${literal(output)} -RedirectStandardError ${literal(errors)}\nexit $child.ExitCode\n`);
 const options=launchOptions(['--project','existing','--provider','gemini','--model','gemini-4-argon','--thinking','high','--runtime',path.join(root,'runtime with spaces')]);
 const args=powershellArguments(options);args[args.indexOf('-File')+1]=outer;
 const result=spawnSync(path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),args,{encoding:'utf8',windowsHide:true,timeout:20000});
 assert.equal(result.status,0,result.error?.message||result.stderr||fs.readFileSync(errors,'utf8'));
 const actual=JSON.parse(fs.readFileSync(output,'utf8').replace(/^\uFEFF/,''));
 for(const key of ['project','provider','model','thinking','runtime','server'])assert.equal(actual[actual.indexOf('--'+key)+1],options[key]);
 const invalid=[...args];invalid[invalid.indexOf('-thinking')+1]='invalid';
 assert.notEqual(spawnSync(path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),invalid,{encoding:'utf8',windowsHide:true,timeout:20000}).status,0);
});

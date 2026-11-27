// 구버전 TriadFlow 연결이 ADE에 남아 있지 않다 (Pi 중심 협의 통합 8단계).
// ADE는 구버전 채팅 서버(47839)와 모니터(47831)를 켜지도, 읽지도, 부르지도 않는다.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createApp} from '../src/server.mjs';
import {fixtureProjects} from './fixtures/workspace.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const walk=dir=>fs.readdirSync(dir,{withFileTypes:true}).flatMap(entry=>entry.isDirectory()?(entry.name==='vendor'?[]:walk(path.join(dir,entry.name))):[path.join(dir,entry.name)]);

test('the old connection modules are gone and nothing in the server or the screens refers to the old services',()=>{
 for(const gone of ['src/triad-workspace.mjs','src/triad-catalog.mjs','src/triad-start.mjs','tests/triad-workspace.test.mjs','tests/fixtures/triad-mcp.mjs'])
  assert.equal(fs.existsSync(path.join(root,gone)),false,gone);
 const old=/47839|47831|triad-(workspace|catalog|start)|TriadFlow[\\/](runtime|chat|start|mcp-server)|control-room\.json|triadflow-(chat|monitor)/;
 for(const file of [...walk(path.join(root,'src')),...walk(path.join(root,'public'))].filter(file=>/\.(mjs|js|html|css)$/.test(file)))
  assert.equal(old.test(fs.readFileSync(file,'utf8')),false,path.relative(root,file));
 // 서버를 직접 켜는 두 진입점은 구버전 서비스를 함께 켜지 않는다.
 for(const entry of ['src/server.mjs','src/start.mjs'])assert.equal(/startIntegratedServices|ensureServices/.test(fs.readFileSync(path.join(root,entry),'utf8')),false,entry);
});

test('the server lists only saved Pi and ADE conversations and refuses the old consultation routes',async t=>{
 const base=fs.mkdtempSync(path.join(os.tmpdir(),'ade-retired-'));
 const app=await createApp({projects:fixtureProjects(base),runtime:path.join(base,'runtime'),port:0});
 t.after(async()=>{await app.close();fs.rmSync(base,{recursive:true,force:true,maxRetries:20,retryDelay:100});});
 // 예전에는 triad=1을 붙이면 구버전 작업방이 목록에 섞였다.
 const list=await(await fetch(app.url+'/api/sessions?triad=1')).json();
 assert.deepEqual(Object.keys(list),['sessions']);assert.deepEqual(list.sessions,[]);
 for(const route of ['/api/triad/workspace','/api/triad/consult','/api/triad/status'])assert.equal((await fetch(app.url+route)).status,410,route);
});

test('the retired registration tools are gone and no entry point still offers them',()=>{
 for(const gone of ['scripts/triad-registration.mjs','scripts/Replace-McpConfig.ps1','scripts/import-legacy.mjs'])assert.equal(fs.existsSync(path.join(root,gone)),false,gone);
 // Deploy-AdeIntegration.ps1은 개발 저장소에만 있다(내보낸 한 벌에는 없다). 있을 때만 본다.
 for(const file of ['scripts/Apply-PiWidget.ps1','../Deploy-AdeIntegration.ps1']){
  if(file.startsWith('../')&&!fs.existsSync(path.join(root,file)))continue;
  const source=fs.readFileSync(path.join(root,file),'utf8');
  assert.equal(/McpRegistration|triad-registration|api\/triad\//.test(source),false,file);
 }
});

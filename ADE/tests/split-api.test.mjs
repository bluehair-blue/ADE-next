import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createApp} from '../src/server.mjs';
import {fixtureProjects} from './fixtures/workspace.mjs';

// 분할 작업 공간은 7단계에서 없앴다. 새 Pi 콘솔을 여는 경로(/split 명령이 쓴다)는 남아 있다.
test('opening a new Pi console starts only once per id, rejects foreign origin and keeps the legacy record; the retired static pages are gone',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'ade-split-api-')),runtime=path.join(root,'runtime');
 await fs.mkdir(path.join(root,'projects','sample'),{recursive:true});await fs.mkdir(runtime);
 const legacy=JSON.stringify({pid:123,startedAt:'old',status:'ready',workerId:'legacy-worker'});await fs.writeFile(path.join(runtime,'pi-surface.json'),legacy);
 let launches=0;const app=await createApp({projects:fixtureProjects(root),runtime,port:0,surfaceOptions:{isAlive:async r=>Boolean(r.pid),launch:async()=>{launches++;}}});
 t.after(async()=>{await app.close();await fs.rm(root,{recursive:true,force:true});});
 const post=(body,origin)=>fetch(app.url+'/api/pi/surfaces',{method:'POST',headers:{'Content-Type':'application/json',...(origin?{Origin:origin}:{})},body:JSON.stringify(body)});
 const body={id:'new-surface',layout:'right',projectId:app.library.list()[0].id};
 const responses=await Promise.all([post(body),post(body)]);assert.deepEqual(responses.map(r=>r.status),[200,200]);assert.equal(launches,1);
 assert.equal((await post({...body,id:'foreign'},'https://example.com')).status,403);assert.equal((await post({...body,id:'../../escape'})).status,400);assert.equal((await post({...body,id:'unknown-project',projectId:'missing'})).status,400);assert.equal(launches,1);
 const {surfaces}=await (await fetch(app.url+'/api/pi/surfaces')).json();assert.deepEqual(surfaces.map(s=>s.id),['main','new-surface']);assert.equal(await fs.readFile(path.join(runtime,'pi-surface.json'),'utf8'),legacy);
 const health=await (await fetch(app.url+'/api/health')).json();assert.equal(health.splitWorkspace,undefined);assert.equal(health.readOnly,1);
 for(const gone of ['/split.html','/workbench.html','/coordinator-result.html','/split.js','/split.css','/triad-workspace.js','/triad-workspace.css'])assert.equal((await fetch(app.url+gone)).status,404,gone);
});

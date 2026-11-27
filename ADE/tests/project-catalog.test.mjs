import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Store} from './fixtures/closing-store.mjs';
import {Library} from '../src/library.mjs';
import {fixtureProjects} from './fixtures/workspace.mjs';
test('the runtime catalog keeps project ids and names',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-catalog-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const runtime=path.join(root,'state'),projectPath=path.join(root,'loose-files','kept');fs.mkdirSync(projectPath,{recursive:true});
 fs.mkdirSync(runtime,{recursive:true});fs.writeFileSync(path.join(runtime,'catalog.json'),JSON.stringify({projects:[{id:'keep-id',name:'기존 프로젝트',path:projectPath,category:'custom'}]}));
 const store=new Store(runtime),library=new Library(fixtureProjects(root),store);assert.equal(library.get('keep-id').name,'기존 프로젝트');assert.equal(library.get('keep-id').path,projectPath);
});

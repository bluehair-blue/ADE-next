import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {Store} from '../src/store.mjs';
import {Library} from '../src/library.mjs';

function box(t){
 const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'ade-folders-'));
 const stores=[];t.after(()=>{for(const store of stores)store.close?.();fs.rmSync(root,{recursive:true,force:true,maxRetries:20,retryDelay:100});});
 const dir=(...parts)=>{const full=path.join(root,...parts);fs.mkdirSync(full,{recursive:true});return full;};
 const open=config=>{const store=new Store(dir('runtime-'+stores.length));stores.push(store);return new Library(config,store);};
 return {root,dir,open};
}
const byPath=library=>Object.fromEntries(library.list().map(p=>[p.path,p.category]));

test('no project folders in the settings means no projects and no workspace',t=>{
 const {open}=box(t),library=open({});
 assert.equal(library.root,null);assert.deepEqual(library.list(),[]);
 assert.throws(()=>library.add({name:'new'}),/newProjectDir/);
});

test('two folder lists on different paths, a nested group and a single project are found with their categories',t=>{
 const {dir,open}=box(t);
 const first=dir('drive-a','work'),second=dir('drive-b','apps');
 const plain=dir('drive-a','work','alpha'),grouped=dir('drive-a','work','group','beta'),app=dir('drive-b','apps','gamma'),single=dir('elsewhere','solo');
 dir('drive-a','work','_hidden');dir('drive-a','work','.dot');
 const library=open({roots:[{path:first,category:'work',nested:['group']},{path:second}],paths:[single]});
 assert.deepEqual(byPath(library),{[plain]:'work',[grouped]:'group',[app]:'apps',[single]:'projects'});
});

test('relative project paths resolve from the workspace root, which is allowed as a whole',t=>{
 const {root,dir,open}=box(t);
 const loose=dir('notes','loose');
 const library=open({workspaceRoot:root,roots:[{path:dir('projects')}]});
 assert.equal(library.root,root);
 assert.equal(library.resolve(path.join('notes','loose')),loose);
 const added=library.add({name:'Loose',relative:path.join('notes','loose')});
 assert.equal(added.path,loose);assert.equal(added.relative,path.join('notes','loose'));
 assert.equal(library.get(added.id).path,loose);
});

test('paths outside the registered folders and links that point outside are refused',t=>{
 const {root,dir,open}=box(t);
 const projects=dir('projects'),outside=dir('outside','secret');
 const library=open({roots:[{path:projects}]});
 assert.throws(()=>library.resolve(outside),/등록된 프로젝트 폴더/);
 assert.throws(()=>library.add({name:'x',relative:outside}),/등록된 프로젝트 폴더/);
 fs.symlinkSync(outside,path.join(projects,'link'),'junction');
 assert.throws(()=>library.resolve(path.join(projects,'link','file.txt')),/외부로 연결된/);
 library.refresh();assert.equal(library.list().some(p=>p.path.startsWith(path.join(projects,'link'))),false);
 assert.equal(fs.existsSync(path.join(root,'outside','secret')),true);
});

test('without a workspace root a relative path resolves inside the new project folder',t=>{
 const {dir,open}=box(t);
 const projects=dir('projects');
 const library=open({roots:[{path:projects}]});
 assert.equal(library.resolve('child'),path.join(projects,'child'));
 const libraryWithoutNew=open({paths:[dir('single')]});
 assert.throws(()=>libraryWithoutNew.resolve('child'),/workspaceRoot/);
});

test('a new project is made in newProjectDir and takes the category of its folder list',t=>{
 const {dir,open}=box(t);
 const work=dir('work'),tools=dir('tools'),incoming=dir('work','incoming');
 const library=open({roots:[{path:work,category:'work'},{path:tools,category:'tools'}],newProjectDir:incoming});
 const made=library.add({name:'Fresh'});
 assert.equal(made.path,path.join(incoming,'Fresh'));assert.equal(fs.statSync(made.path).isDirectory(),true);assert.equal(made.category,'work');
 const tool=library.add({name:'Tool',relative:path.join(tools,'tool')});assert.equal(tool.category,'tools');
 assert.throws(()=>library.add({name:'Root',relative:work}),/하위 폴더/);
 assert.equal(library.plannedPath('fresh-two','abc'),path.join(incoming,'fresh-two'));
 fs.mkdirSync(path.join(incoming,'fresh-two'));assert.equal(library.plannedPath('fresh-two','abc'),path.join(incoming,'fresh-two-abc'));
 const defaultNew=open({roots:[{path:dir('first')},{path:dir('second')}]});
 assert.equal(defaultNew.add({name:'Default'}).path,path.join(dir('first'),'Default'));
});

test('a link whose target is gone is refused instead of being walked past',t=>{
 const {dir,open}=box(t);
 const projects=dir('projects'),gone=dir('gone-target');
 fs.symlinkSync(gone,path.join(projects,'dangling'),'junction');fs.rmSync(gone,{recursive:true});
 const library=open({roots:[{path:projects}]});
 assert.throws(()=>library.add({name:'x',relative:path.join(projects,'dangling','inside')}),/대상이 없는 연결 폴더/);
 assert.equal(fs.existsSync(gone),false);
});

test('folders not made yet still accept projects inside them, and a missing workspace root is named',t=>{
 const {root,open}=box(t);
 const later=path.join(root,'later','projects');
 const library=open({roots:[{path:later}]});
 assert.deepEqual(library.list(),[]);
 assert.equal(library.add({name:'First'}).path,path.join(later,'First'));
 assert.throws(()=>open({workspaceRoot:path.join(root,'no-such-workspace')}),/projects\.workspaceRoot/);
});

test('a new project folder outside the folder lists works and is not listed as a project itself',t=>{
 const {dir,open}=box(t);
 const work=dir('work'),incoming=dir('work','incoming'),outsideNew=dir('elsewhere','new');
 assert.deepEqual(open({roots:[{path:work}],newProjectDir:incoming}).list(),[]);
 const library=open({roots:[{path:work}],newProjectDir:outsideNew});
 assert.equal(library.add({name:'Made'}).path,path.join(outsideNew,'Made'));
});

test('a project name that is not a plain folder name needs an explicit folder',t=>{
 const {dir,open}=box(t);
 const library=open({roots:[{path:dir('projects')}]});
 for(const name of ['../escape','a/b','a\b','..','con','name.','what?'])assert.throws(()=>library.add({name}),/폴더 이름으로 쓸 수 없습니다/,name);
 assert.equal(library.add({name:'한글 이름',relative:'   '}).path,path.join(dir('projects'),'한글 이름'));
});

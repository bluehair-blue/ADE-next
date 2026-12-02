import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {execFileSync} from 'node:child_process';
import {Markdown,setCapabilityOverrides,getOsc8LinkAtColumn,stripTerminalSequences} from '@earendil-works/pi-tui';
import {createPiFileLinks,piFileTarget} from '../src/pi-file-links.mjs';

test('Pi renders clickable labels for Windows project files without changing message or code examples',t=>{
 const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'ade file links '));
 t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
 const folder=path.join(cwd,'결과.md');
 fs.mkdirSync(folder);
 const doc=path.join(folder,'작업 #1.md');
 fs.writeFileSync(doc,'# 문서');
 const pdf=path.join(cwd,'검토.pdf');fs.writeFileSync(pdf,'');
 const png=path.join(cwd,'비교.png');fs.writeFileSync(png,'');
 const source='[문서](<결과.md/작업%20%231.md:7:3>)\n\n[폴더](결과.md)\n\n[PDF][p]\n\n`비교.png`\n\n[p]: 검토.pdf\n\n~~~md\n[폴더](결과.md)\n~~~\n\n[공식](https://example.org/a)';
 const transform=createPiFileLinks(cwd);
 const rendered=transform(source,{messageType:'assistant'});
 const codeURL='vscode://file'+pathToFileURL(doc).pathname;
 assert.equal(transform(source,{messageType:'user'}),source);
 assert.ok(rendered.includes('~~~md\n[폴더](결과.md)\n~~~'));
 assert.ok(rendered.includes('[공식](https://example.org/a)'));
 assert.equal(piFileTarget(pathToFileURL(doc).href+'#L7',cwd),codeURL+':7');
 assert.equal(piFileTarget(doc+':7:3',cwd,{literal:true}),codeURL+':7:3');
 assert.equal(piFileTarget('file://remote/share/file.md',cwd),undefined);
 assert.equal(piFileTarget('missing.md',cwd),undefined);
 // 쌍점 뒤가 줄 번호뿐인 이름은 스킴으로 보지 않는다.
 const notes=path.join(cwd,'notes.md');fs.writeFileSync(notes,'');
 assert.equal(piFileTarget('notes.md:10',cwd),'vscode://file'+pathToFileURL(notes).pathname+':10');
 assert.equal(piFileTarget('mailto:someone@example.org',cwd),undefined);
 const identity=s=>s, theme=new Proxy({}, {get:(_,key)=>key==='highlightCode'||key==='codeBlockIndent'?undefined:identity});
 setCapabilityOverrides({hyperlinks:true});
 t.after(()=>setCapabilityOverrides({}));
 const component=new Markdown(source,0,0,theme,undefined,{transform:s=>transform(s,{messageType:'assistant'})});
 const rows=component.render(60);
 const shellURL=file=>'file:///'+file.replaceAll('\\','/').replaceAll(' ','%20');
 for(const [label,url] of [['문서',codeURL+':7:3'],['폴더',shellURL(folder)],['PDF',shellURL(pdf)],['비교.png',shellURL(png)],['공식','https://example.org/a']]){
  const row=rows.find(row=>stripTerminalSequences(row).trim()===label);
  assert.ok(row,label);
  assert.equal(getOsc8LinkAtColumn(row,0),url);
 }
});

test('Windows resolves file links with Korean names to the original path',{skip:process.platform!=='win32'},t=>{
 const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'ade 파일 링크 '));
 t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
 const folder=path.join(cwd,'개인 자료');fs.mkdirSync(folder);
 const image=path.join(folder,'사진 100% #2.png');fs.writeFileSync(image,'');
 const tool=path.join(folder,'실행.exe');fs.writeFileSync(tool,'');
 const links=[[piFileTarget('개인 자료',cwd),folder],[piFileTarget(pathToFileURL(image).href,cwd),image],[piFileTarget(tool,cwd,{literal:true}),folder]];
 // The same conversion ShellExecute applies when Windows Terminal opens a file: link.
 const script=`[Console]::OutputEncoding=[Text.Encoding]::UTF8
Add-Type -Namespace Ade -Name Shell -MemberDefinition '[DllImport("shlwapi.dll",CharSet=CharSet.Unicode)] public static extern int PathCreateFromUrlW(string url,System.Text.StringBuilder path,ref uint size,uint flags);'
foreach($url in $env:ADE_LINKS -split [char]10){$path=New-Object System.Text.StringBuilder 4096;$size=[uint32]4096;[void][Ade.Shell]::PathCreateFromUrlW($url,$path,[ref]$size,0);$path.ToString()}`;
 const resolved=execFileSync('powershell.exe',['-NoProfile','-Command',script],{encoding:'utf8',env:{...process.env,ADE_LINKS:links.map(([url])=>url).join('\n')}}).trim().split(/\r?\n/);
 assert.deepEqual(resolved,links.map(([,file])=>file));
});

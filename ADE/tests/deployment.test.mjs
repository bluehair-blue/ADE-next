import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
test('deployment rejects queued tasks even when all workers are idle',{skip:process.platform!=='win32'},()=>{
 const result=spawnSync('powershell.exe',['-NoLogo','-NoProfile','-File',fileURLToPath(new URL('./deployment-idle.test.ps1',import.meta.url))],{encoding:'utf8',windowsHide:true});
 assert.equal(result.status,0,result.stderr||result.stdout);
 assert.match(result.stdout,/guards passed/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {readVertexLocation} from '../src/vertex-location.mjs';
import {SharedCredentialStore,createRuntime} from '../src/model-runtime.mjs';

test('Vertex location defaults to global, accepts region/multi-region and explicit environment wins',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-region-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const file=path.join(root,'vertex-endpoint.json');
 assert.equal(readVertexLocation({runtimeDir:root,env:{}}),'global');
 for(const location of ['global','us','eu','us-central1','asia-southeast1','asia-northeast3']){
  fs.writeFileSync(file,'\uFEFF'+JSON.stringify({location}));
  assert.equal(readVertexLocation({runtimeDir:root,env:{}}),location);
  assert.equal(readVertexLocation({runtimeDir:root,env:{GOOGLE_CLOUD_LOCATION:'eu'}}),'eu');
 }
 for(const location of ['https://evil.test','',42,'../global']){
  fs.writeFileSync(file,JSON.stringify({location}));
  assert.throws(()=>readVertexLocation({runtimeDir:root,env:{}}),/Invalid Vertex location/);
 }
 fs.writeFileSync(file,'broken');assert.throws(()=>readVertexLocation({runtimeDir:root,env:{}}),SyntaxError);
});

test('Pi credentials reread shared ADE location without changing authentication, project or other providers',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-region-auth-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const envKeys=['GOOGLE_APPLICATION_CREDENTIALS','GOOGLE_CLOUD_PROJECT','GOOGLE_CLOUD_LOCATION'];const before=Object.fromEntries(envKeys.map(k=>[k,process.env[k]]));
 t.after(()=>{for(const key of envKeys){if(before[key]===undefined)delete process.env[key];else process.env[key]=before[key];}});
 // Vertex의 자격은 settings/.env의 GOOGLE_APPLICATION_CREDENTIALS(서비스 계정 키 파일)에서 온다. 프로젝트는 키 파일에서 읽는다.
 const credentialFile=path.join(root,'fixture.json');
 fs.writeFileSync(credentialFile,JSON.stringify({project_id:'fixture-project'}));
 process.env.GOOGLE_APPLICATION_CREDENTIALS=credentialFile;delete process.env.GOOGLE_CLOUD_PROJECT;delete process.env.GOOGLE_CLOUD_LOCATION;
 const store=new SharedCredentialStore({runtimeDir:root}),original=fs.readFileSync(credentialFile,'utf8');
 fs.writeFileSync(path.join(root,'vertex-endpoint.json'),JSON.stringify({location:'asia-southeast1'}));
 const auth=await store.read('google-vertex');assert.equal(auth.env.GOOGLE_CLOUD_LOCATION,'asia-southeast1');assert.equal(auth.env.GOOGLE_CLOUD_PROJECT,'fixture-project');assert.equal(auth.env.GOOGLE_APPLICATION_CREDENTIALS,credentialFile);
 const runtime=await createRuntime({runtimeDir:path.join(root,'worker'),pacingRoot:root});t.after(()=>runtime.close());assert.equal(runtime.getVertexLocation(),'asia-southeast1');
 fs.writeFileSync(path.join(root,'vertex-endpoint.json'),JSON.stringify({location:'us'}));
 assert.equal((await store.read('google-vertex')).env.GOOGLE_CLOUD_LOCATION,'us');assert.equal(runtime.getVertexLocation(),'us');
 assert.equal(fs.readFileSync(credentialFile,'utf8'),original);
});

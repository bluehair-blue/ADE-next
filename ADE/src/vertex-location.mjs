import fs from 'node:fs';
import path from 'node:path';
import {runtimeDir as defaultRuntimeDir,connectionFile} from './config.mjs';

export const VERTEX_LOCATION=/^(global|us|eu|[a-z]+-[a-z]+[0-9]+)$/;
// ADE-scoped settings preserve shared credentials and other applications.
export function readVertexLocation({runtimeDir=defaultRuntimeDir,env=process.env}={}) {
 let location=env.GOOGLE_CLOUD_LOCATION;
 if(!location){
  try{location=JSON.parse(fs.readFileSync(connectionFile('vertex-endpoint.json',runtimeDir),'utf8').replace(/^\uFEFF/, '')).location;}
  catch(error){if(error.code!=='ENOENT')throw error;}
 }
 location=location??'global';
 if(typeof location!=='string'||!VERTEX_LOCATION.test(location))throw Error('Invalid Vertex location in GOOGLE_CLOUD_LOCATION or vertex-endpoint.json');
 return location;
}

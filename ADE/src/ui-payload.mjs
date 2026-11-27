// Images remain in the model's tool result. The monitor uses the published file URL.
export function uiPayload(value,preview){
 const encoded=JSON.stringify(value,(_key,v)=>v?.type==='image'&&typeof v.data==='string'?{type:'image',mimeType:v.mimeType,byteLength:Buffer.byteLength(v.data,'base64'),previewUrl:preview?.url,localPath:preview?.path}:v);
 return encoded===undefined?undefined:JSON.parse(encoded);
}

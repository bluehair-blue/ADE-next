import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import crypto from 'node:crypto';

// Native Pi compaction appends a checkpoint; original session entries stay intact.
// No provider cache settings, compaction thresholds, or retry policies are overridden.
export function createSessionRecall({getSessionFile,allowedRoot}) {
 return {name:'session_recall',label:'Recall original conversation',description:'Read or search original conversation text preserved before compaction. Uses only this worker’s session. Page with nextLine/nextOffset; summaries can omit details, so recall original instructions or decisions when needed. maxChars bounds the serialized JSON response including escaping and cursor metadata. Binary blocks are not injected.',parameters:{type:'object',properties:{query:{type:'string'},line:{type:'integer',minimum:1},offset:{type:'integer',minimum:0},maxChars:{type:'integer',minimum:256,maximum:20000}},additionalProperties:false},
 async execute(_id,{query='',line=1,offset=0,maxChars=12000}={},signal){
  if(typeof query!=='string'||!Number.isInteger(line)||line<1||!Number.isInteger(offset)||offset<0||!Number.isInteger(maxChars)||maxChars<256||maxChars>20000)throw Error('Invalid session recall page.');
  const file=getSessionFile();if(!file||!fs.existsSync(file))return result({entries:[],message:'This session has no persisted conversation yet.'});
  const root=fs.realpathSync(allowedRoot),real=fs.realpathSync(file),relative=path.relative(root,real);
  if(relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative)||!real.endsWith('.jsonl'))throw Error('Session recall is restricted to this worker’s preserved session.');
  const input=fs.createReadStream(real,{encoding:'utf8',signal}),reader=readline.createInterface({input,crlfDelay:Infinity});let number=0;const entries=[];
  const page=(nextLine,nextOffset)=>({entries,nextLine,nextOffset});
  const finish=(nextLine,nextOffset)=>result(page(nextLine,nextOffset),{sessionFile:real});
  try{for await(const raw of reader){number++;if(number<line)continue;if(signal?.aborted)throw Object.assign(Error('Recall cancelled'),{name:'AbortError'});let entry;try{entry=JSON.parse(raw);}catch{continue;}
   if(!entry||typeof entry!=='object')continue;
   const text=entry.type==='compaction'&&typeof entry.summary==='string'?entry.summary:conversationText(entry.message?.content);
   if(!text||query&&!text.toLocaleLowerCase().includes(query.toLocaleLowerCase()))continue;
   const start=number===line?offset:0;if(start>=text.length)continue;
   const candidate={line:number,offset:start,text:''};
   const fits=end=>{candidate.text=text.slice(start,end);return JSON.stringify({entries:[...entries,candidate],nextLine:end<text.length?number:number+1,nextOffset:end<text.length?end:0}).length<=maxChars;};
   let low=start,high=text.length;while(low<high){const middle=Math.ceil((low+high)/2);if(fits(middle))low=middle;else high=middle-1;}
   if(low===start)return finish(number,start);
   candidate.text=text.slice(start,low);entries.push(candidate);
   if(low<text.length)return finish(number,low);
  }return finish(null,0);}finally{reader.close();input.destroy();}

 }};
}
function result(value,metadata={}){return {content:[{type:'text',text:JSON.stringify(value)}],details:{source:'preserved_session',...metadata}};}
function conversationText(content,depth=0){
 if(typeof content==='string')return content;
 if(!Array.isArray(content)||depth>8)return '';
 return content.map(block=>{if(!block||typeof block!=='object')return '';if(block.type==='text')return typeof block.text==='string'?block.text:'';if(block.type==='toolCall'||block.type==='tool_use')return JSON.stringify({name:block.name,arguments:block.arguments??block.input});if(block.type==='tool_result')return conversationText(block.content,depth+1);return '';}).filter(Boolean).join('\n');
}

// Summarization calls bypass normal before_provider_request hooks in Pi 1.4.
// Observe the public runtime stream without changing routing/cache/retry choices.
export function auditCompactionRequests(runtime,{isCompacting,onRequest}){
 const original=runtime.streamSimple;
 runtime.streamSimple=function(model,context,options){
  if(!isCompacting())return original.call(this,model,context,options);
  const id='compaction-'+crypto.randomUUID(),base={id,at:new Date().toISOString(),model:model.id,provider:model.provider,purpose:'native-compaction',context};
  onRequest({...base,auditScope:'SDK summarization model context; authentication options excluded.'});
  return original.call(this,model,context,{...options,onPayload:async(payload,currentModel)=>{onRequest({...base,payload,auditScope:'SDK summarization serialized provider body; authentication headers excluded.'});return options?.onPayload?.(payload,currentModel);}});
 };
 return ()=>{runtime.streamSimple=original;};
}

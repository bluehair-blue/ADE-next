import {test} from 'node:test';
import assert from 'node:assert/strict';
import {uiPayload} from '../src/ui-payload.mjs';
test('image events reference the direct preview without retransmitting bytes or mutating model tool results',()=>{
 const result={content:[{type:'image',mimeType:'image/png',data:Buffer.alloc(1024).toString('base64')},{type:'text',text:'captured'}]};
 const view=uiPayload(result,{url:'http://127.0.0.1:1234/image.png',path:'local.png'});
 assert.equal(result.content[0].data.length,1368);assert.equal(view.content[0].data,undefined);
 assert.equal(view.content[0].byteLength,1024);assert.equal(view.content[0].previewUrl,'http://127.0.0.1:1234/image.png');assert.equal(view.content[1].text,'captured');
});

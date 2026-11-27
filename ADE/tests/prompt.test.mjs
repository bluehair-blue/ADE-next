import {test} from 'node:test';
import assert from 'node:assert/strict';
import {redact} from '../src/prompt.mjs';
test('audit preserves repeated tool schemas, removes secrets, and handles genuine cycles',()=>{
 const schema={type:'string'},value={properties:{path:schema,text:schema},authorization:'private',api_key:'private'};value.loop=value;
 assert.deepEqual(redact(value),{properties:{path:{type:'string'},text:{type:'string'}},authorization:'[redacted]',api_key:'[redacted]',loop:'[circular]'});
 assert.equal(redact(undefined),undefined);
 // MCP 도구 입력은 문자열 안에 있어도 같은 키 규칙으로 가린다. 깨진 JSON은 그대로 두되 문자열 규칙은 탄다.
 assert.deepEqual(redact({args:{server:'s',tool:'t',argumentsJson:'{"login":{"password":"private","user":"u"},"items":[{"api_key":"private"}]}'}}),{args:{server:'s',tool:'t',argumentsJson:'{"login":{"password":"[redacted]","user":"u"},"items":[{"api_key":"[redacted]"}]}'}});
 assert.deepEqual(redact({argumentsJson:'{"broken": Bearer abc.def'}),{argumentsJson:'{"broken": Bearer [redacted]'});
});

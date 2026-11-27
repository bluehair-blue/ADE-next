import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { connectionConfig, AdeConnections } from '../src/platform/ade-connections.mjs';
import { createPreviewServer, previewFile, devPreviewUrl, controlUrl } from '../src/platform/preview-server.mjs';

function fixture(t) { const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ade-platform-')); t.after(() => fs.rmSync(root, { recursive: true, force: true })); return root; }

test('ADE MCP config is explicit, filters disabled/self entries and has no foreign fallback', t => {
  const root = fixture(t), file = path.join(root, 'mcp-config.toml');
  assert.deepEqual(connectionConfig(file), {});
  fs.writeFileSync(file, '[mcp_servers.local]\ncommand="node"\nargs=["server.mjs"]\n[mcp_servers.remote]\nurl="http://127.0.0.1:55555/mcp"\n[mcp_servers.disabled]\ncommand="node"\nenabled=false\n[mcp_servers.ade_platform]\ncommand="node"\n');
  assert.deepEqual(Object.keys(connectionConfig(file)), ['local', 'remote']);
  const connections = new AdeConnections({ config: () => connectionConfig(file) });
  assert.deepEqual(connections.list(), [{ name: 'local', transport: 'stdio', status: 'configured' }, { name: 'remote', transport: 'http', status: 'configured' }]);
});

test('MCP discovery and allowlists still gate calls and expose server instructions', async () => {
  const config = () => ({ mock: { command: 'node', enabled_tools: ['read'], disabled_tools: ['delete'] } });
  const connections = new AdeConnections({ config });
  let calls = 0;
  connections.client = async () => ({ listTools: async () => ({ tools: [{ name: 'read' }, { name: 'delete' }] }), getInstructions: () => 'Required server guide', callTool: async request => { calls++; return { content: [{ type: 'text', text: request.arguments.value }] }; } });
  await assert.rejects(connections.call({ server: 'mock', tool: 'read', argumentsJson: '{}' }), /스키마/);
  const found = await connections.inspect({ action: 'tools', server: 'mock' });
  assert.deepEqual(found.tools.map(t => t.name), ['read']); assert.equal(found.instructions, 'Required server guide');
  await assert.rejects(connections.call({ server: 'mock', tool: 'delete', argumentsJson: '{}' }), /허용/);
  const result = await connections.call({ server: 'mock', tool: 'read', argumentsJson: '{"value":"real result"}' });
  assert.equal(result.content[0].text, 'real result'); assert.equal(calls, 1);
  await connections.close();
});

test('mcp_tool input is one JSON object string and reaches the server exactly as written', async () => {
  const connections = new AdeConnections({ config: () => ({ mock: { command: 'node' } }) });
  const sent = [];
  connections.client = async () => ({ listTools: async () => ({ tools: [{ name: 'patch' }] }), getInstructions: () => '', callTool: async request => { sent.push(request.arguments); return { content: [] }; } });
  await connections.inspect({ action: 'tools', server: 'mock' });
  // 배열 안의 객체, 줄바꿈과 따옴표가 든 문자열, 배열의 null이 적힌 그대로 간다.
  const input = { input: { presetId: 'p', changes: [{ sceneId: 'a', prompts: { base: 'line one,\nline "two"' } }, { sceneId: 'b' }], ids: [null, 'a'] }, detail: 'summary' };
  await connections.call({ server: 'mock', tool: 'patch', argumentsJson: JSON.stringify(input) });
  await connections.call({ server: 'mock', tool: 'patch', argumentsJson: '{}' });
  assert.deepEqual(sent, [input, {}]);
  // 서버에 보내기 전에 거절하고, 어떻게 보내야 하는지 알린다. 예전 모양(arguments 객체)도 여기서 걸린다.
  await assert.rejects(connections.call({ server: 'mock', tool: 'patch', argumentsJson: '{"changes":[' }), /올바른 JSON/);
  await assert.rejects(connections.call({ server: 'mock', tool: 'patch', argumentsJson: '[1,2]' }), /객체 하나/);
  await assert.rejects(connections.call({ server: 'mock', tool: 'patch', arguments: { changes: [{ sceneId: 'a' }] } }), /argumentsJson/);
  // 새 인자와 예전 인자를 함께 보낸 호출을 빈 입력으로 실행하지 않는다.
  await assert.rejects(connections.call({ server: 'mock', tool: 'patch', argumentsJson: '{}', arguments: { changes: [{ sceneId: 'a' }] } }), /받지 않는 인자입니다: arguments/);
  for (const notAnObject of ['null', '123', '"text"', '']) await assert.rejects(connections.call({ server: 'mock', tool: 'patch', argumentsJson: notAnObject }), /argumentsJson/);
  await assert.rejects(connections.call({ server: 'mock', tool: 'patch', argumentsJson: { changes: [] } }), /문자열/);
  assert.equal(sent.length, 2);
  await connections.close();
});

test('standalone preview enforces realpath containment, hidden-file rules and MIME types', async t => {
  const root = fixture(t), outside = path.join(root, 'outside'), project = path.join(root, 'project');
  fs.mkdirSync(outside); fs.mkdirSync(project);
  fs.writeFileSync(path.join(outside, 'private.html'), 'private');
  fs.symlinkSync(outside, path.join(project, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  fs.mkdirSync(path.join(project, '.private')); fs.writeFileSync(path.join(project, '.private', 'index.html'), 'hidden');
  assert.throws(() => previewFile(path.join(project, 'escape', 'private.html'), [project]), /프로젝트/);
  assert.throws(() => previewFile(path.join(project, '.private', 'index.html'), [project]), /비공개/);
  const preview = await createPreviewServer();
  try {
    for (const [extension, mime] of [['html','text/html'], ['avif','image/avif'], ['mp3','audio/mpeg'], ['wav','audio/wav'], ['mp4','video/mp4']]) {
      const file = path.join(project, 'example.' + extension); fs.writeFileSync(file, 'transport data');
      const published = preview.publish(file, [project]);
      const response = await fetch(published.url); assert.equal(response.status, 200); assert.equal(response.headers.get('content-type'), mime); await response.text();
      preview.revoke(published.id); assert.equal((await fetch(published.url)).status, 404);
    }
    const wrongHost = await new Promise((resolve, reject) => { const req = http.get(preview.origin, { headers: { Host: 'foreign.example' } }, res => { res.resume(); resolve(res.statusCode); }); req.on('error', reject); });
    assert.equal(wrongHost, 403);
  } finally { preview.close(); }
});

test('development previews remain local and control app URLs stay blocked', () => {
  assert.equal(devPreviewUrl('http://127.0.0.1:4000/demo'), 'http://127.0.0.1:4000/demo');
  assert.throws(() => devPreviewUrl('https://example.com/'));
  assert.throws(() => devPreviewUrl('http://user:password@localhost:4000/'));
  assert.equal(controlUrl('http://127.0.0.1:47950/monitor.html'), true);
  assert.equal(controlUrl('http://localhost:4000/demo'), false);
});

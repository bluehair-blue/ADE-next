// AGY ACP(및 외부 CLI)가 stdio MCP 서버로 띄우는 얇은 브리지.
// ADE 내부의 로컬 HTTP 도구 브리지로 tools/list·tools/call·취소를 넘긴다.
import readline from 'node:readline';
import { longOperationFetch as fetch } from './long-operation-http.mjs';

const url = process.env.ADE_MCP_TOOL_URL;
const token = process.env.ADE_MCP_TOOL_TOKEN;
const activeBridge = Boolean(url && token);

async function call(method, params, signal, id) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ method, params, id }),
    signal,
  });
  if (!response.ok) throw Error(`Tool bridge request failed (${response.status})`);
  return response.json();
}

const active = new Map();
const lines = readline.createInterface({ input: process.stdin });
lines.on('close', () => {
  for (const controller of active.values()) controller.abort();
});
lines.on('line', async line => {
  if (!line.trim()) return;
  let r, controller;
  try {
    r = JSON.parse(line);
    if (r.method === 'notifications/cancelled') {
      try { if (activeBridge) await call(r.method, r.params, AbortSignal.timeout(5000)); } catch {}
      finally { active.get(r.params?.requestId)?.abort(); }
      return;
    }
    if (r.id === undefined) return;
    if (active.has(r.id)) throw Error('Request id is already active');
    controller = new AbortController();
    active.set(r.id, controller);
    let result;
    if (r.method === 'initialize') {
      result = {
        protocolVersion: r.params?.protocolVersion ?? '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'ade', version: '1.0.0' },
      };
    } else if (r.method === 'ping') {
      result = {};
    } else if (r.method === 'tools/list') {
      result = activeBridge ? await call(r.method, r.params, controller.signal, r.id) : { tools: [] };
    } else if (r.method === 'tools/call') {
      if (!activeBridge) {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: r.id, error: { code: -32602, message: 'ADE MCP tool bridge is not active in this session' } }) + '\n');
        return;
      }
      result = await call(r.method, r.params, controller.signal, r.id);
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: r.id, error: { code: -32601, message: 'Method not found' } }) + '\n');
      return;
    }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: r.id, result }) + '\n');
  } catch (error) {
    if (r?.id !== undefined) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: r.id, error: { code: -32603, message: error.message } }) + '\n');
    }
  } finally {
    if (controller && active.get(r?.id) === controller) active.delete(r.id);
  }
});

// AGY 전역 mcp_config.json에 ADE MCP 서버를 timeoutSeconds: -1(도구 호출 3분 제한 해제)로 등록·확인하는 도우미.
// 사용: node scripts/configure-agy-mcp.mjs [--check | --apply] [--config <경로>]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const DEFAULT_AGY_MCP_CONFIG = path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json');
export const DEFAULT_ADE_MCP_SCRIPT = path.resolve(import.meta.dirname, '..', 'src', 'ade-mcp.mjs');
export const EAGER_ADE_TOOLS = Object.freeze([
  'delegate_tasks',
  'wait_for_ade_task',
  'team_status',
  'set_task_attention',
  'consult_models',
  'conclude_consultation',
  'send_message',
  'preview',
  'progress',
  'connections',
  'mcp_tool',
  'browser',
  'computer',
  'session_recall',
  'image_info',
  'image_region',
]);

export function adeMcpEntry({ nodePath = process.execPath, scriptPath = DEFAULT_ADE_MCP_SCRIPT, timeoutSeconds = -1 } = {}) {
  return {
    command: nodePath,
    args: [path.resolve(scriptPath)],
    timeoutSeconds,
    tools: Object.fromEntries(EAGER_ADE_TOOLS.map(name => [name, { eager: true }])),
  };
}

export function planAgyMcpConfig({
  configFile = DEFAULT_AGY_MCP_CONFIG,
  nodePath = process.execPath,
  scriptPath = DEFAULT_ADE_MCP_SCRIPT,
  timeoutSeconds = -1,
} = {}) {
  const exists = fs.existsSync(configFile);
  let current = {};
  if (exists) {
    const raw = fs.readFileSync(configFile, 'utf8').replace(/^\uFEFF/, '');
    if (raw.trim()) {
      current = JSON.parse(raw);
      if (!current || typeof current !== 'object' || Array.isArray(current)) {
        throw Error(`${configFile}의 최상위가 JSON 객체가 아닙니다.`);
      }
    }
  }
  if (current.mcpServers !== undefined && (!current.mcpServers || typeof current.mcpServers !== 'object' || Array.isArray(current.mcpServers))) {
    throw Error(`${configFile}의 mcpServers가 객체가 아닙니다.`);
  }
  const existingServers = current.mcpServers ?? {};
  const prevAde = existingServers.ade && typeof existingServers.ade === 'object' && !Array.isArray(existingServers.ade)
    ? existingServers.ade
    : {};
  const desired = { ...prevAde, ...adeMcpEntry({ nodePath, scriptPath, timeoutSeconds }) };
  delete desired.disabled;
  const next = {
    ...current,
    mcpServers: {
      ...existingServers,
      ade: desired,
    },
  };
  const changed = JSON.stringify(existingServers.ade ?? null) !== JSON.stringify(desired);
  return { configFile, exists, changed, current, next, desired };
}

export function applyAgyMcpConfig(options = {}) {
  const plan = planAgyMcpConfig(options);
  if (!plan.changed && plan.exists) return { ...plan, applied: false, backupFile: null };
  fs.mkdirSync(path.dirname(plan.configFile), { recursive: true });
  let backupFile = null;
  if (plan.exists) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    backupFile = `${plan.configFile}.bak.${stamp}`;
    fs.copyFileSync(plan.configFile, backupFile);
  }
  const temp = `${plan.configFile}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(plan.next, null, 2) + '\n', 'utf8');
    fs.renameSync(temp, plan.configFile);
  } catch (error) {
    try { fs.rmSync(temp, { force: true }); } catch {}
    throw error;
  }
  return { ...plan, applied: true, backupFile };
}

export function main(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      check: { type: 'boolean', default: false },
      apply: { type: 'boolean', default: false },
      config: { type: 'string' },
    },
    strict: true,
  });
  const configFile = values.config ? path.resolve(values.config) : DEFAULT_AGY_MCP_CONFIG;
  if (values.apply) {
    const result = applyAgyMcpConfig({ configFile });
    if (!result.applied) {
      console.log(`이미 적용되어 있습니다: ${result.configFile}`);
      return 0;
    }
    console.log(`적용 완료: ${result.configFile}`);
    if (result.backupFile) console.log(`기존 백업: ${result.backupFile}`);
    console.log(`등록 항목: ade (timeoutSeconds=${result.desired.timeoutSeconds}, script=${result.desired.args[0]})`);
    return 0;
  }
  const plan = planAgyMcpConfig({ configFile });
  console.log(`설정 파일: ${plan.configFile} (${plan.exists ? '존재' : '없음'})`);
  console.log(`상태: ${plan.changed ? '미적용(또는 갱신 필요)' : '적용됨 (timeoutSeconds=-1)'}`);
  if (plan.changed) {
    console.log('적용하려면 다음 명령을 실행하세요:');
    console.log(`node "${fileURLToPath(import.meta.url)}" --apply`);
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(); }
  catch (error) { console.error(`실패: ${error.message}`); process.exitCode = 1; }
}

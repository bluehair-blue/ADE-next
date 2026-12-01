import fs from 'node:fs';
import path from 'node:path';
import {resolveSettings} from './settings.mjs';
const settings=resolveSettings();
export const runtimeDir=settings.runtimeDir;
export const port=settings.port;
export const appRoot=path.resolve(import.meta.dirname,'..');
export const mcpConfigPath=settings.mcpConfigPath;
export const policyFile=settings.policyFile;
export const skillsDir=settings.skillsDir;
// Library가 받는 값: 작업 공간, 폴더 목록, 낱개 프로젝트, 새 프로젝트 폴더.
export const projectsConfig={workspaceRoot:settings.projects.workspaceRoot,roots:settings.projects.roots,paths:settings.projects.paths,newProjectDir:settings.projects.newProjectDir};
export const projectNotes=settings.projects.notes;
export const indexSkip=settings.projects.indexSkip;
// 연결 목록과 기본 연결, 내 계정에 맞춘 경로(Copilot 먼저, AGY 먼저), Claude Code와 AGY 실행 파일.
export const connections=settings.connections;
export const connectionDefaults=settings.defaults;
export const routing=settings.routing;
export const claudeExe=settings.claudeExe;
export const agyExe=settings.agyExe;
export const modelsFile=settings.modelsFile;
// 연결에 딸린 설정 파일(egress-hub.json, vertex-routes.json, vertex-endpoint.json): settings/에 있으면 그것, 없으면 런타임의 것.
export const settingsDir=settings.settingsDir;
// 검사처럼 다른 런타임을 넘기면 그 런타임의 것만 본다.
export function connectionFile(name,runtime=runtimeDir){const own=settingsDir&&path.resolve(runtime)===path.resolve(runtimeDir)&&path.join(settingsDir,name);return own&&fs.existsSync(own)?own:path.join(runtime,name);}
export const now=()=>new Date().toISOString();

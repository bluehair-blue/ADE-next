import path from 'node:path';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';

export const desktopExecutable = path.resolve(import.meta.dirname, '../../native/desktop/bin/Release/net10.0-windows/AdeDesktop.exe');

export function desktopCall(args, { signal } = {}) {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'win32') return reject(new Error('Windows 컴퓨터 도구는 Windows에서 사용할 수 있습니다.'));
    if (!existsSync(desktopExecutable)) return reject(new Error('ADE 데스크톱 도우미가 없습니다. ADE 폴더에서 npm run desktop:build를 실행하세요.'));
    const child = spawn(desktopExecutable, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], signal });
    let out = '', err = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('error', reject);
    child.on('close', code => {
      try {
        const value = JSON.parse(out.replace(/^\uFEFF/, ''));
        if (value.error) reject(new Error(value.error));
        else if (code !== 0) reject(new Error(`ADE 데스크톱 도우미 종료 코드: ${code}`));
        else resolve(value);
      } catch { reject(new Error(err || 'ADE 컴퓨터 도구 응답을 읽지 못했습니다. npm run desktop:build와 Windows Desktop Runtime 10 설치를 확인하세요.')); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(args) + '\n');
  });
}

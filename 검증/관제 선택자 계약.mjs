// 위젯(src/MonitorSelectors.cs)이 찾는 DOM 선택자가 ADE/public 화면에 살아 있는지 확인한다 (7단계 자동화).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const repo = path.resolve(import.meta.dirname, '..');
const selectorsFile = path.join(repo, 'src', 'MonitorSelectors.cs');
const publicDir = path.join(repo, 'ADE', 'public');

function readConstants(source) {
  const map = {};
  for (const match of source.matchAll(/internal const string (\w+)\s*=\s*"([^"]+)"\s*;/g)) {
    map[match[1]] = match[2];
  }
  return map;
}

function verifyContract(constants, corpus) {
  const missing = [];
  const projectId = constants.ProjectName?.replace(/^#/, '');
  if (!projectId || !new RegExp(`id\\s*=\\s*["']${projectId}["']`).test(corpus)) {
    missing.push(`id="${projectId}" (ProjectName=${constants.ProjectName})`);
  }
  const readerClass = constants.SessionReaderOpen?.match(/\.([a-zA-Z0-9_-]+)/)?.[1];
  if (!readerClass || !corpus.includes(readerClass)) {
    missing.push(`.${readerClass} (SessionReaderOpen=${constants.SessionReaderOpen})`);
  }
  const loadedKey = constants.SessionLoadedKey;
  const kebabKey = loadedKey ? 'data-' + loadedKey.replace(/[A-Z]/g, ch => '-' + ch.toLowerCase()) : '';
  if (!loadedKey || (!corpus.includes(`dataset.${loadedKey}`) && !corpus.includes(kebabKey))) {
    missing.push(`dataset.${loadedKey} / ${kebabKey}`);
  }
  const dialogTag = constants.OpenDialog?.match(/^([a-zA-Z0-9_-]+)/)?.[1];
  if (!dialogTag || (!corpus.includes(`<${dialogTag}`) && !corpus.includes(`createElement('${dialogTag}')`) && !corpus.includes(`createElement("${dialogTag}")`))) {
    missing.push(`<${dialogTag}> (OpenDialog=${constants.OpenDialog})`);
  }
  return missing;
}

function readPublicCorpus() {
  const files = fs.readdirSync(publicDir).filter(name => /\.(html|js)$/i.test(name));
  return files.map(name => fs.readFileSync(path.join(publicDir, name), 'utf8')).join('\n');
}

test('MonitorSelectors.cs의 선택자 계약이 ADE/public에 모두 존재한다', () => {
  const constants = readConstants(fs.readFileSync(selectorsFile, 'utf8'));
  assert.ok(constants.ProjectName && constants.SessionReaderOpen && constants.SessionLoadedKey && constants.OpenDialog,
    'MonitorSelectors.cs에서 네 계약 상수를 읽어야 한다');
  const corpus = readPublicCorpus();
  const missing = verifyContract(constants, corpus);
  assert.deepEqual(missing, [], `ADE/public에서 누락된 위젯 계약 요소: ${missing.join(', ')}`);
});

test('관제 화면에서 project-name id를 바꾸면 계약 검사가 실패한다', () => {
  const constants = readConstants(fs.readFileSync(selectorsFile, 'utf8'));
  const mutated = readPublicCorpus().replaceAll('id="project-name"', 'id="project-title-renamed"');
  const missing = verifyContract(constants, mutated);
  assert.ok(missing.some(item => item.includes('project-name')), '이름 변경 시 실패해야 한다');
});

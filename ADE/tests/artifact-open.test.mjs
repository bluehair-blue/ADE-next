import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Artifacts } from '../src/artifacts.mjs';

// 프로젝트 폴더 전체는 지켜보지 않는다. 사용자가 화면에서 마지막으로 연 파일 하나만 지켜본다.
function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ade-open-')));
  const events = [];
  const store = { state: { artifacts: [] }, save() {}, event(type, data) { if (type === 'artifact') events.push(data.artifact); } };
  // 'inner'는 프로젝트 폴더 안에 든 또 하나의 프로젝트다.
  const projects = [{ id: 'p', path: dir }, { id: 'inner', path: path.join(dir, 'inner') }];
  const artifacts = new Artifacts({ library: { get: id => projects.find(project => project.id === id) || projects[0], list: () => projects }, store, settle: 50 });
  t.after(() => { artifacts.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  let stamp = 1_700_000_000;
  // 저장할 때마다 수정 시각이 달라지게 한다(등록은 수정 시각이 바뀐 것만 알린다).
  const touch = file => fs.utimesSync(file, ++stamp, stamp);
  const save = (name, text) => { const file = path.join(dir, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); touch(file); };
  const named = name => events.filter(a => a.name === name);
  const until = async check => { const end = Date.now() + 5000; while (Date.now() < end && !check()) await new Promise(resolve => setTimeout(resolve, 20)); return check(); };
  const quiet = () => new Promise(resolve => setTimeout(resolve, 400));
  return { dir, artifacts, save, touch, named, until, quiet };
}

test('an opened file is announced again when it changes outside, and files nobody opened are not', async t => {
  const { artifacts, save, named, until, quiet } = fixture(t);
  save('report.md', 'v1');
  assert.equal(artifacts.open('p', 'report.md').name, 'report.md');
  assert.equal(named('report.md').length, 1, 'opening registers the file');
  save('scratch.md', 'another program wrote this'); await quiet();
  assert.equal(named('scratch.md').length, 0, 'a new file in the same folder is not a result');
  assert.equal(named('report.md').length, 1);
  save('report.md', 'v2');
  assert.ok(await until(() => named('report.md').length === 2), 'the opened file is announced after it changed');
  assert.equal(named('report.md').at(-1).size, 2);
});

test('several saves in a row are announced once, and a save through a temporary file is seen', async t => {
  const { dir, artifacts, save, touch, named, until, quiet } = fixture(t);
  save('page.txt', 'v1'); artifacts.open('p', 'page.txt');
  for (const text of ['v2', 'v3', 'final']) save('page.txt', text);
  assert.ok(await until(() => named('page.txt').length === 2)); await quiet();
  assert.equal(named('page.txt').length, 2, 'three saves inside the settle time are one announcement');
  assert.equal(named('page.txt').at(-1).size, 5, 'the announced version is the last one');
  const temporary = path.join(dir, 'page.txt.tmp');
  fs.writeFileSync(temporary, 'renamed in'); touch(temporary); fs.renameSync(temporary, path.join(dir, 'page.txt'));
  assert.ok(await until(() => named('page.txt').length === 3), 'an editor that saves by renaming is seen');
});

test('only the last opened file is followed, in its own folder', async t => {
  const { artifacts, save, named, until, quiet } = fixture(t);
  save('first.md', '1'); save('out/second.md', '2'); save('second.md', 'same name, other folder');
  artifacts.open('p', 'first.md'); artifacts.open('p', 'out/second.md');
  save('first.md', 'changed'); save('second.md', 'changed'); await quiet();
  assert.equal(named('first.md').length, 1, 'the file opened before is no longer followed');
  assert.equal(named('second.md').length, 1, 'a file with the same name in another folder is not the opened one');
  save('out/second.md', 'changed');
  assert.ok(await until(() => named('second.md').length === 2));
  artifacts.close(); save('out/second.md', 'after close'); await quiet();
  assert.equal(named('second.md').length, 2, 'nothing is announced after close');
});

test('a file link opens from its project or its document, in the project that holds the file', t => {
  const { dir, artifacts, save } = fixture(t);
  save('docs/guide.md', 'g'); save('docs/part/detail.md', 'd'); save('inner/note.md', 'n'); save('src/app.rs', 'fn main() {}');
  const opened = (...args) => { const a = artifacts.openLink(...args); return [a.projectId, a.path]; };
  assert.deepEqual(opened('p', 'docs/guide.md'), ['p', path.join('docs', 'guide.md')]);
  assert.deepEqual(opened('p', pathToFileURL(path.join(dir, 'docs', 'guide.md')).href + '#L3-L9'), ['p', path.join('docs', 'guide.md')], 'a file: address with a line range');
  assert.deepEqual(opened('p', 'part/detail.md', 'docs/guide.md'), ['p', path.join('docs', 'part', 'detail.md')], 'a link inside a document starts from that document');
  assert.deepEqual(opened('p', '../guide.md', 'docs/part/detail.md'), ['p', path.join('docs', 'guide.md')]);
  assert.deepEqual(opened('p', 'inner/note.md'), ['inner', 'note.md'], 'the innermost project that holds the file owns it');
  assert.deepEqual(opened('p', 'src/app.rs:12'), ['p', path.join('src', 'app.rs')], 'source text opens, and a line suffix is not part of the name');
  assert.throws(() => artifacts.openLink('p', 'missing.md'), /파일이 없습니다/);
  assert.throws(() => artifacts.openLink('p', 'docs'), /폴더는 미리보기로 열 수 없습니다/);
  assert.throws(() => artifacts.openLink('p', pathToFileURL(path.join(os.tmpdir(), 'elsewhere.md')).href), /등록된 프로젝트 폴더 밖/);
  assert.throws(() => artifacts.openLink('p', 'https://example.org/a.md'), /파일을 가리키는 링크가 아닙니다/);
  assert.throws(() => artifacts.openLink('p', 'guide.md', '../../outside/doc.md'), /라이브러리 안의 경로/);
  save('.env', 'SECRET=1');
  assert.equal(artifacts.openLink('p', '.env'), null, 'a hidden file stays closed');
});

test('a file that cannot be previewed is not opened', t => {
  const { artifacts, save } = fixture(t);
  save('archive.zip', 'x'); save('.env', 'SECRET=1');
  assert.equal(artifacts.open('p', 'archive.zip'), null);
  assert.equal(artifacts.open('p', '.env'), null);
  assert.equal(artifacts.opened, null, 'nothing is followed');
});

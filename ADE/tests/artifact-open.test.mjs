import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Artifacts } from '../src/artifacts.mjs';

// 프로젝트 폴더 전체는 지켜보지 않는다. 사용자가 화면에서 마지막으로 연 파일 하나만 지켜본다.
function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ade-open-')));
  const events = [];
  const store = { state: { artifacts: [] }, save() {}, event(type, data) { if (type === 'artifact') events.push(data.artifact); } };
  const artifacts = new Artifacts({ library: { get: () => ({ path: dir }) }, store, settle: 50 });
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

test('a file that cannot be previewed is not opened', t => {
  const { artifacts, save } = fixture(t);
  save('archive.zip', 'x'); save('.env', 'SECRET=1');
  assert.equal(artifacts.open('p', 'archive.zip'), null);
  assert.equal(artifacts.open('p', '.env'), null);
  assert.equal(artifacts.opened, null, 'nothing is followed');
});

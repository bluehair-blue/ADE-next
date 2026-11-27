import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { changedFile } from '../src/changed-file.mjs';

test('a settings file is parsed again only after it changed, and a missing or broken one is not remembered', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ade-changed-file-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'settings.json');
  let parsed = 0, stamp = 1_700_000_000;
  const save = text => { fs.writeFileSync(file, text); fs.utimesSync(file, ++stamp, stamp); };
  const read = changedFile(file, text => { parsed++; return text === null ? 'absent' : JSON.parse(text).value; });

  assert.equal(read(), 'absent');
  save('{"value":1}');
  assert.equal(read(), 1); assert.equal(read(), 1); assert.equal(read(), 1);
  assert.equal(parsed, 2, 'three reads of an unchanged file parse it once');
  save('{"value":2}');
  assert.equal(read(), 2, 'a same-sized file with a newer time is read again');
  save('{broken');
  assert.throws(read, SyntaxError); assert.throws(read, SyntaxError, 'a broken file fails on every read until it is fixed');
  save('{"value":3}');
  assert.equal(read(), 3);
  fs.unlinkSync(file);
  assert.equal(read(), 'absent');
  save('{"value":3}');
  assert.equal(read(), 3, 'a file that came back is read even when its text is the same as before');
  // 임시 파일을 쓴 뒤 이름을 바꿔 저장하면(/pace가 이렇게 쓴다) 크기와 시각이 같아도 다른 파일이다.
  const temporary = file + '.tmp', time = fs.statSync(file).mtime;
  fs.writeFileSync(temporary, '{"value":4}'); fs.utimesSync(temporary, time, time); fs.renameSync(temporary, file);
  assert.equal(fs.statSync(file).mtimeMs, time.getTime()); assert.equal(read(), 4, 'a replaced file of the same size and time is read again');
});

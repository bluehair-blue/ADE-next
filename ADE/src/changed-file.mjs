import fs from 'node:fs';

// 설정 파일을 읽을 때마다 여는 대신 파일이 달라졌을 때만 다시 읽는다. 파일이 없으면 parse(null)을 부른다.
// 달라졌는지는 수정 시각, 크기, 파일 번호로 본다(임시 파일을 쓴 뒤 이름을 바꿔 저장하면 파일 번호가 바뀐다).
// parse가 던지면 기억하지 않으므로 깨진 파일은 고칠 때까지 읽을 때마다 오류가 난다.
export function changedFile(file, parse) {
  let stamp, value;
  const absent = error => { if (error.code !== 'ENOENT') throw error; stamp = undefined; return parse(null); };
  return () => {
    let stat, text;
    try { stat = fs.statSync(file); } catch (error) { return absent(error); }
    const next = `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}:${stat.ino}`;
    if (next === stamp) return value;
    // 확인한 직후에 지워진 파일도 없는 파일이다.
    try { text = fs.readFileSync(file, 'utf8'); } catch (error) { return absent(error); }
    value = parse(text); stamp = next;
    return value;
  };
}

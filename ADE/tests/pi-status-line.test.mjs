import test from 'node:test';
import assert from 'node:assert/strict';
import { createStatusLine } from '../src/pi-status-line.mjs';

const screen = () => { const slots = new Map(); return { slots, setStatus(key, text) { if (text === undefined) slots.delete(key); else slots.set(key, text); } }; };

test('the status line uses three slots, joins what happens at once in a fixed order and hides an empty slot', () => {
  const status = createStatusLine(), ui = screen();
  status.session(ui);
  assert.deepEqual([...ui.slots], [], 'a healthy idle console shows nothing');
  status.progress('vertex', 'Vertex us-east5'); status.progress('retry', '요청 실패 · /retry'); status.progress('pacing', '호출 간격 조절 · 5초 대기'); status.progress('route', 'Copilot');
  assert.deepEqual([...ui.slots], [['ade-progress', '호출 간격 조절 · 5초 대기 · 요청 실패 · /retry · Copilot · Vertex us-east5']]);
  status.link('inbox', '추가 지시 확인 대기'); status.link('monitor', 'ADE 연결 끊김 · 로컬 Pi 유지'); status.triad('협의 켜짐');
  assert.equal(ui.slots.get('ade-link'), 'ADE 연결 끊김 · 로컬 Pi 유지 · 추가 지시 확인 대기');
  assert.equal(ui.slots.get('ade-triad'), '협의 켜짐');
  assert.deepEqual([...ui.slots.keys()].sort(), ['ade-link', 'ade-progress', 'ade-triad']);
  status.link('monitor', undefined); status.link('inbox', undefined); status.progress('pacing', undefined); status.progress('retry', undefined);
  assert.equal(ui.slots.has('ade-link'), false, 'the link slot disappears when the connection is fine again');
  assert.equal(ui.slots.get('ade-progress'), 'Copilot · Vertex us-east5');
  assert.throws(() => status.progress('unknown', 'x'), /Unknown status part/);
});

test('a session change starts from an empty line, and only what the new session sets is drawn on its screen', () => {
  const status = createStatusLine(), first = screen();
  status.session(first);
  status.progress('route', 'Copilot'); status.link('intake', '전달 확인 응답 대기'); status.triad('협의 켜짐');
  assert.equal(first.slots.size, 3);
  // Pi는 세션을 바꿀 때 확장의 상태줄을 스스로 지운다. 새 화면은 빈 채로 시작한다.
  const second = screen(); status.session(second);
  status.progress('routing', '새 작업 · 첫 지시로 프로젝트 자동 선택');
  assert.deepEqual([...second.slots], [['ade-progress', '새 작업 · 첫 지시로 프로젝트 자동 선택']], 'the previous session\'s route, intake and consultation text did not come along');
  status.triad('협의 꺼짐');
  assert.equal(second.slots.get('ade-triad'), '협의 꺼짐');
});

// Pi 상태줄에 ADE가 쓰는 칸은 셋이다: 연결 이상(ade-link), 지금 진행 중인 일(ade-progress), 협의(ade-triad).
// 한 칸에 여러 사정이 겹치면 정해 둔 순서로 이어 붙인다. 문구가 없는 칸은 보이지 않는다.
const LINK = ['monitor', 'inbox', 'intake'];
const PROGRESS = ['routing', 'pacing', 'retry', 'route', 'connection', 'vertex'];

export function createStatusLine() {
  const parts = { link: new Map(), progress: new Map() };
  let ui, triad;
  const joined = (name, order) => order.map(key => parts[name].get(key)).filter(Boolean).join(' · ') || undefined;
  const render = () => {
    ui?.setStatus('ade-link', joined('link', LINK));
    ui?.setStatus('ade-progress', joined('progress', PROGRESS));
    ui?.setStatus('ade-triad', triad);
  };
  const setter = (name, order) => (key, text) => {
    if (!order.includes(key)) throw Error('Unknown status part: ' + key);
    if (text) parts[name].set(key, text); else parts[name].delete(key);
    render();
  };
  return {
    // 세션이 바뀔 때 부른다. Pi가 확장의 상태줄을 지우므로 여기 문구도 비우고, 그 세션이 다시 쓰는 것만 보이게 한다.
    session(next) { parts.link.clear(); parts.progress.clear(); triad = undefined; ui = next; },
    link: setter('link', LINK),
    progress: setter('progress', PROGRESS),
    triad(text) { triad = text || undefined; render(); },
  };
}

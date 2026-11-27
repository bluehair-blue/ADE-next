// 실시간 갱신 중에도 DOM 노드·스크롤·선택 상태를 보존하고 이미지 확대·드래그를 처리한다.
const keys = ['id', 'data-ui-key', 'data-project', 'data-artifact', 'data-event', 'value'];

function key(node) {
  if (node.nodeType !== 1) return null;
  for (const name of keys) {
    if (node.hasAttribute(name)) return node.tagName + ':' + name + ':' + node.getAttribute(name);
  }
  return null;
}

function compatible(a, b) {
  return a?.nodeType === b.nodeType && a.nodeName === b.nodeName && key(a) === key(b);
}

function patch(parent, source) {
  const existing = [...parent.childNodes];
  const keyed = new Map(existing.map(n => [key(n), n]).filter(([k]) => k));
  let cursor = parent.firstChild;
  for (const incoming of [...source.childNodes]) {
    const id = key(incoming);
    let node = id ? keyed.get(id) : compatible(cursor, incoming) ? cursor : null;
    if (!node || !compatible(node, incoming)) {
      node = incoming.cloneNode(true);
      parent.insertBefore(node, cursor);
    } else {
      if (node !== cursor) parent.insertBefore(node, cursor);
      if (node.nodeType === 1) {
        for (const attr of [...node.attributes]) {
          if (!incoming.hasAttribute(attr.name) && !(node.tagName === 'DETAILS' && attr.name === 'open')) node.removeAttribute(attr.name);
        }
        for (const attr of incoming.attributes) {
          if (node.getAttribute(attr.name) !== attr.value && !(node.tagName === 'DETAILS' && attr.name === 'open')) node.setAttribute(attr.name, attr.value);
        }
        patch(node, incoming);
      } else if (node.nodeValue !== incoming.nodeValue) {
        node.nodeValue = incoming.nodeValue;
      }
    }
    cursor = node.nextSibling;
  }
  while (cursor) {
    const next = cursor.nextSibling;
    cursor.remove();
    cursor = next;
  }
}

export function patchHTML(element, html) {
  const template = document.createElement('template');
  template.innerHTML = html;
  patch(element, template.content);
}

// Alt+Tab, 구분선 제거, iframe 경계에서도 모든 드래그 리스너를 안전하게 해제한다.
export function captureDrag(handle, event, { move, end }) {
  const id = event.pointerId;
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) handle.removeEventListener(name, finish);
    handle.removeEventListener('pointermove', move);
    window.removeEventListener('blur', finish);
    window.removeEventListener('pagehide', finish);
    if (handle.hasPointerCapture(id)) handle.releasePointerCapture(id);
    end();
  };
  for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) handle.addEventListener(name, finish);
  handle.addEventListener('pointermove', move);
  window.addEventListener('blur', finish);
  window.addEventListener('pagehide', finish);
  try { handle.setPointerCapture(id); } catch { finish(); }
  return finish;
}

export function showImagePreview(host, image) {
  const view = document.createElement('div');
  view.className = 'image-preview-viewport';
  view.title = 'Ctrl + 휠: 확대·축소 · 왼쪽 드래그: 이동 · 두 번 클릭: 화면에 맞춤';
  view.append(image);
  host.replaceChildren(view);
  function updatePanCursor() {
    const canPan = view.scrollWidth > view.clientWidth || view.scrollHeight > view.clientHeight;
    return view.classList.toggle('can-pan', canPan);
  }
  image.addEventListener('pointerenter', updatePanCursor);
  image.addEventListener('pointerdown', event => {
    if (event.pointerType !== 'mouse' || event.button !== 0 || !updatePanCursor()) return;
    event.preventDefault();
    const startX = event.clientX, startY = event.clientY;
    const startLeft = view.scrollLeft, startTop = view.scrollTop;
    view.classList.add('panning');
    captureDrag(image, event, {
      move(pointer) {
        if (pointer.pointerId !== event.pointerId) return;
        view.scrollTo(startLeft + startX - pointer.clientX, startTop + startY - pointer.clientY);
      },
      end() { view.classList.remove('panning'); },
    });
  });
  const fit = () => {
    image.style.removeProperty('width');
    view.classList.remove('zoomed', 'can-pan');
    view.scrollTo(0, 0);
  };
  view.addEventListener('dblclick', fit);
  view.addEventListener('wheel', event => {
    if (!event.ctrlKey || !event.deltaY) return;
    event.preventDefault();
    if (!image.naturalWidth || !image.naturalHeight) return;
    const before = image.getBoundingClientRect();
    if (!before.width || !before.height) return;
    const fitWidth = Math.min(image.naturalWidth, view.offsetWidth, view.offsetHeight * image.naturalWidth / image.naturalHeight);
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? view.clientHeight : 1;
    const delta = Math.max(-240, Math.min(240, event.deltaY * unit));
    const width = Math.max(1, fitWidth / 8, Math.min(Math.max(fitWidth * 8, image.naturalWidth), before.width * Math.exp(-delta / 500)));
    const fraction = (point, start, size) => Math.max(0, Math.min(1, (point - start) / size));
    const x = fraction(event.clientX, before.left, before.width), y = fraction(event.clientY, before.top, before.height);
    if (Math.abs(width - fitWidth) < 0.05) { fit(); return; }
    view.classList.add('zoomed');
    image.style.width = width + 'px';
    const after = image.getBoundingClientRect();
    view.scrollBy(after.left + x * after.width - event.clientX, after.top + y * after.height - event.clientY);
    updatePanCursor();
  }, { passive: false });
}

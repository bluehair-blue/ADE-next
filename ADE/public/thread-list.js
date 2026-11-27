// 왼쪽 탐색 열(.master-pane): 날짜 구획별 지시 목록(Map 행 재사용), 하위 참여 펼침, [파일] 모드 폴더 트리.
import { statusMark } from './monitor-icons.js';
import { artifactIcon, artifactLabel } from './artifact-icons.js';
import { THREAD_ERAS, threadEra, threadRowTime, sessionWait, threadSummaryParts } from './monitor-data.js';

const live = new Set(['running', 'waiting']);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const stamp = v => { const t = Date.parse(v); return Number.isFinite(t) ? t : 0; };

function setText(el, value) {
  const text = String(value ?? '');
  if (el && el.textContent !== text) el.textContent = text;
}

function glyphClass(status) {
  if (status === 'running') return 'status-glyph glyph-run';
  if (status === 'waiting') return 'status-glyph glyph-wait';
  if (status === 'failed') return 'status-glyph glyph-err';
  return 'status-glyph glyph-ok';
}

export function isThreadRunning(thread) {
  return live.has(thread?.status) || (thread?.children || []).some(c => live.has(c.status));
}

export function isThreadFailed(thread) {
  return Boolean(thread?.hasFailure || thread?.status === 'failed' || (thread?.children || []).some(c => c.status === 'failed'));
}

export function createThreadList({
  listEl,
  filePaneEl,
  fileListEl,
  filePathEl,
  fileUpBtn,
  countAllEl,
  countRunningEl,
  countFailedEl,
  onSelectThread,
  onSelectParticipant,
  onLoadMore,
  onNavigateFolder,
  onOpenFile,
}) {
  const itemNodes = new Map();
  const eraNodes = new Map(THREAD_ERAS.map(([id, label]) => {
    const div = document.createElement('div');
    div.className = 'era-label';
    div.dataset.era = id;
    div.textContent = label;
    return [id, div];
  }));
  const emptyEl = document.createElement('p');
  emptyEl.className = 'empty';
  const moreBtn = document.createElement('button');
  moreBtn.type = 'button';
  moreBtn.className = 'list-more-btn';
  moreBtn.textContent = '이전 지시 더 보기';
  moreBtn.onclick = () => onLoadMore?.();

  listEl.addEventListener('click', event => {
    const sub = event.target.closest('.sub-row[data-thread-id]');
    if (sub) {
      onSelectParticipant?.(sub.dataset.threadId, sub.dataset.participantId);
      return;
    }
    const row = event.target.closest('.thread-row[data-thread-id]');
    if (row) {
      onSelectThread?.(row.dataset.threadId);
    }
  });

  fileListEl.addEventListener('click', event => {
    const row = event.target.closest('.file-row');
    if (!row) return;
    if (row.dataset.projectPick) {
      onNavigateFolder?.(row.dataset.projectPick, '');
      return;
    }
    if (row.dataset.directory === 'yes') {
      onNavigateFolder?.(row.dataset.projectId, row.dataset.file);
      return;
    }
    onOpenFile?.(row.dataset.projectId, row.dataset.file);
  });

  fileUpBtn.addEventListener('click', () => {
    const currentProj = fileUpBtn.dataset.projectId || '';
    const currentPath = fileUpBtn.dataset.path || '';
    const canReturnProjects = fileUpBtn.dataset.rootProjects === '1';
    if (!currentPath) {
      if (canReturnProjects) onNavigateFolder?.('', '');
      return;
    }
    const parent = currentPath.replace(/\\/g, '/').split('/').slice(0, -1).join('/');
    onNavigateFolder?.(currentProj, parent);
  });

  function ensureItemNode(id) {
    let node = itemNodes.get(id);
    if (node) return node;
    node = document.createElement('div');
    node.className = 'thread-item';
    node.dataset.threadId = id;
    node.innerHTML = `
      <button type="button" class="thread-row" data-thread-id="${esc(id)}">
        <div class="row-top">
          <span class="status-glyph"></span>
          <span class="row-title"></span>
          <span class="row-time"></span>
        </div>
        <div class="row-meta"></div>
        <div class="row-live" hidden></div>
        <div class="row-err" hidden></div>
      </button>
      <div class="sub-list" hidden></div>
    `;
    itemNodes.set(id, node);
    return node;
  }

  function workerOf(workers, workerId) {
    return workers.find(w => w.id === workerId);
  }

  function effectiveStatus(thread) {
    if (thread.status === 'waiting') return 'waiting';
    if (live.has(thread.status)) return 'running';
    const waitingChild = (thread.children || []).find(c => c.status === 'waiting');
    if (waitingChild) return 'waiting';
    if ((thread.children || []).some(c => live.has(c.status))) return 'running';
    if (thread.status === 'failed' || thread.hasFailure) return 'failed';
    return thread.status || 'completed';
  }

  function liveLineText(thread, { workers, activities, now }) {
    const selfWait = sessionWait(thread, workerOf(workers, thread.workerId), now);
    if (selfWait) {
      return `↳ ${selfWait.kind === 'pacing' ? '호출 간격 대기' : '다시 시도 대기'} · ${selfWait.seconds}초`;
    }
    for (const child of thread.children || []) {
      const wait = sessionWait(child, workerOf(workers, child.workerId), now);
      if (wait) {
        return `↳ ${wait.kind === 'pacing' ? '호출 간격 대기' : '다시 시도 대기'} · ${wait.seconds}초`;
      }
    }
    const keys = [
      thread.workerId && thread.runId ? `${thread.workerId}\0${thread.runId}` : null,
      ...(thread.children || []).map(c => c.workerId && c.runId ? `${c.workerId}\0${c.runId}` : null),
    ].filter(Boolean);
    for (const k of keys.reverse()) {
      const act = activities.get(k);
      if (act) return act;
    }
    if (isThreadRunning(thread)) return '↳ 응답 생성 중';
    return '';
  }

  function errorLineText(thread) {
    if (thread.status === 'failed' && thread.error) return String(thread.error).replace(/\s+/g, ' ').trim();
    const failedChild = (thread.children || []).find(c => c.status === 'failed');
    if (failedChild) return String(failedChild.error || `${failedChild.title || '하위 작업'} 실패`).replace(/\s+/g, ' ').trim();
    if (thread.status === 'failed') return '실행 실패';
    return '';
  }

  function updateItemNode(node, thread, ctx) {
    const { selectedId, participantId, projectId, projects, workers, providerLabel, activities, now } = ctx;
    const selected = thread.id === selectedId;
    const running = isThreadRunning(thread);
    const status = effectiveStatus(thread);
    const targetWorker = status === 'waiting'
      ? workerOf(workers, thread.status === 'waiting' ? thread.workerId : (thread.children || []).find(c => c.status === 'waiting')?.workerId)
      : null;
    const waitSource = thread.status === 'waiting' ? thread : (thread.children || []).find(c => c.status === 'waiting') || thread;
    const wait = status === 'waiting' ? sessionWait(waitSource, targetWorker, now) : null;

    node.classList.toggle('selected', selected);
    node.classList.toggle('unread', Boolean(thread.unread && !running));
    node.dataset.status = status;
    node.dataset.kind = thread.kind || 'instruction';

    const rowBtn = node.querySelector('.thread-row');
    rowBtn.setAttribute('aria-current', selected ? 'true' : 'false');

    const glyph = node.querySelector('.status-glyph');
    glyph.className = glyphClass(status);
    const markHtml = statusMark(status, { remaining: wait?.fraction });
    if (glyph._markHtml !== markHtml) {
      glyph._markHtml = markHtml;
      glyph.innerHTML = markHtml;
    }

    const titleText = thread.title || (thread.kind === 'conversation' ? '이전 대화' : '지시 준비 중');
    const titleEl = node.querySelector('.row-title');
    setText(titleEl, titleText);
    titleEl.title = titleText;

    setText(node.querySelector('.row-time'), threadRowTime(thread, now));

    const projName = !projectId && thread.projectId
      ? (projects.find(p => p.id === thread.projectId)?.name || '')
      : '';
    const metaText = threadSummaryParts(thread, { providerLabel, projectName: projName }).join(' · ');
    setText(node.querySelector('.row-meta'), metaText);

    const liveEl = node.querySelector('.row-live');
    const errEl = node.querySelector('.row-err');
    if (running) {
      const text = liveLineText(thread, { workers, activities, now });
      setText(liveEl, text);
      liveEl.hidden = !text;
      errEl.hidden = true;
    } else if (isThreadFailed(thread)) {
      const err = errorLineText(thread);
      setText(errEl, err);
      errEl.hidden = !err;
      liveEl.hidden = true;
    } else {
      liveEl.hidden = true;
      errEl.hidden = true;
    }

    const subList = node.querySelector('.sub-list');
    const kids = thread.children || [];
    const showSubs = kids.length > 0 && (running || selected);
    subList.hidden = !showSubs;
    if (showSubs) {
      let opinionIdx = 0;
      const entries = [];
      if (thread.kind !== 'conversation') {
        entries.push({
          id: thread.id,
          status: thread.status || 'completed',
          workerId: thread.workerId,
          waitUntil: thread.waitUntil,
          label: '디렉터 · 메인 응답',
          tag: thread.model || providerLabel(thread.provider) || '',
        });
      }
      for (const kid of kids) {
        const isOp = kid.kind === 'opinion';
        if (isOp) opinionIdx++;
        const prefix = isOp ? `의견 ${opinionIdx}` : '보조';
        const kidWait = kid.status === 'waiting' ? sessionWait(kid, workerOf(workers, kid.workerId), now) : null;
        const tag = kid.status === 'failed'
          ? '실패'
          : kidWait
            ? `${kidWait.seconds}초`
            : (kid.model || providerLabel(kid.provider) || '');
        entries.push({
          id: kid.id,
          status: kid.status || 'running',
          workerId: kid.workerId,
          waitUntil: kid.waitUntil,
          label: `${prefix}${kid.title ? ' · ' + kid.title : ''}`,
          tag,
        });
      }
      const activePid = selected ? (participantId || entries[0]?.id) : null;
      const html = entries.map(entry => {
        const w = entry.status === 'waiting' ? sessionWait(entry, workerOf(workers, entry.workerId), now) : null;
        const active = selected && activePid === entry.id;
        return `<button type="button" class="sub-row${active ? ' active' : ''}${entry.status === 'failed' ? ' failed' : ''}" data-thread-id="${esc(thread.id)}" data-participant-id="${esc(entry.id)}">`
          + `<span class="${glyphClass(entry.status)}">${statusMark(entry.status, { remaining: w?.fraction })}</span>`
          + `<span class="sub-title">${esc(entry.label)}</span>`
          + `<span class="sub-tag">${esc(entry.tag)}</span>`
          + `</button>`;
      }).join('');
      if (subList._html !== html) {
        subList._html = html;
        subList.innerHTML = html;
      }
    }
  }

  function matchesQuery(thread, q, { projects, artifactNamesByRun }) {
    if (!q) return true;
    const projName = projects.find(p => p.id === thread.projectId)?.name || '';
    const runArtifacts = [thread, ...(thread.children || [])]
      .flatMap(item => artifactNamesByRun.get(item.runId) || []);
    return [
      thread.title,
      thread.error,
      projName,
      ...(thread.children || []).flatMap(c => [c.title, c.error]),
      ...runArtifacts,
    ].some(v => String(v || '').toLocaleLowerCase().includes(q));
  }

  function renderThreads(ctx) {
    const {
      threads,
      projectId,
      filter,
      query,
      nextCursor,
      counts,
      countsQuery,
      projects,
      artifacts,
    } = ctx;
    const now = ctx.now || Date.now();
    const q = String(query || '').trim().toLocaleLowerCase();
    const artifactNamesByRun = new Map();
    for (const a of artifacts || []) {
      if (!a.runId) continue;
      if (!artifactNamesByRun.has(a.runId)) artifactNamesByRun.set(a.runId, []);
      artifactNamesByRun.get(a.runId).push(`${a.name || ''} ${a.path || ''}`);
    }

    const sorted = [...threads.values()]
      .filter(t => !projectId || t.projectId === projectId)
      .filter(t => matchesQuery(t, q, { projects, artifactNamesByRun }))
      .sort((a, b) => stamp(b.startedAt) - stamp(a.startedAt) || String(a.id).localeCompare(String(b.id)));

    const useServerCounts = counts && countsQuery === q;
    const allCount = useServerCounts ? counts.all : sorted.length;
    const runningCount = useServerCounts ? counts.running : sorted.filter(isThreadRunning).length;
    const failedCount = useServerCounts ? counts.failed : sorted.filter(isThreadFailed).length;
    setText(countAllEl, allCount);
    setText(countRunningEl, runningCount);
    setText(countFailedEl, failedCount);

    const visible = filter === 'running'
      ? sorted.filter(isThreadRunning)
      : filter === 'failed'
        ? sorted.filter(isThreadFailed)
        : sorted;

    listEl.dataset.sessions = String(allCount);
    listEl.dataset.liveSessions = String(runningCount);

    const desired = [];
    const seenIds = new Set();
    if (!visible.length) {
      emptyEl.textContent = q
        ? '일치하는 지시나 대화가 없습니다'
        : filter === 'running'
          ? '진행 중인 지시가 없습니다'
          : filter === 'failed'
            ? '실패한 지시가 없습니다'
            : 'Pi 콘솔에 지시하면 여기에 나타납니다';
      desired.push(emptyEl);
    } else {
      for (const [eraId] of THREAD_ERAS) {
        const group = visible.filter(t => threadEra(t.startedAt, now) === eraId);
        if (!group.length) continue;
        desired.push(eraNodes.get(eraId));
        for (const thread of group) {
          seenIds.add(thread.id);
          const node = ensureItemNode(thread.id);
          updateItemNode(node, thread, { ...ctx, now });
          desired.push(node);
        }
      }
      if (nextCursor) {
        desired.push(moreBtn);
      }
    }

    for (const [id, node] of itemNodes) {
      if (!seenIds.has(id)) {
        node.remove();
        itemNodes.delete(id);
      }
    }

    let cursor = listEl.firstChild;
    for (const target of desired) {
      if (target !== cursor) listEl.insertBefore(target, cursor);
      else cursor = cursor.nextSibling;
    }
    while (cursor) {
      const next = cursor.nextSibling;
      cursor.remove();
      cursor = next;
    }
  }

  function renderFiles({ projects, activeProjectId, browseProjectId, filePath, entries, loading }) {
    const targetProject = activeProjectId || browseProjectId || '';
    const rootProjects = !activeProjectId && !!browseProjectId;
    fileUpBtn.dataset.projectId = targetProject;
    fileUpBtn.dataset.path = filePath || '';
    fileUpBtn.dataset.rootProjects = rootProjects ? '1' : '0';

    if (!targetProject) {
      setText(filePathEl, '모든 프로젝트');
      fileUpBtn.disabled = true;
      fileListEl.innerHTML = projects.map(p => (
        `<button type="button" class="file-row" data-project-pick="${esc(p.id)}" title="${esc(p.path || p.name)}">`
        + `${artifactIcon({ directory: true })}`
        + `<span class="file-name">${esc(p.name)}</span>`
        + `</button>`
      )).join('') || '<p class="empty">등록된 프로젝트가 없습니다.</p>';
      return;
    }

    const proj = projects.find(p => p.id === targetProject);
    const displayPath = (!activeProjectId && proj ? `${proj.name}/` : '/') + (filePath || '');
    setText(filePathEl, displayPath);
    fileUpBtn.disabled = !filePath && !rootProjects;

    if (loading) {
      fileListEl.innerHTML = '<p class="empty">폴더를 읽는 중입니다.</p>';
      return;
    }

    fileListEl.innerHTML = (entries || []).map(entry => {
      const dir = Boolean(entry.directory || entry.isDirectory || entry.type === 'directory');
      const rel = entry.path || [filePath, entry.name].filter(Boolean).join('/');
      const label = artifactLabel({ ...entry, directory: dir });
      return `<button type="button" class="file-row" data-project-id="${esc(targetProject)}" data-file="${esc(rel)}" data-directory="${dir ? 'yes' : 'no'}" title="${esc(label + ' · ' + entry.name)}">`
        + `${artifactIcon({ ...entry, directory: dir })}`
        + `<span class="file-name">${esc(entry.name)}</span>`
        + `<span class="sr-only">${esc(label)}</span>`
        + `</button>`;
    }).join('') || '<p class="empty">빈 폴더입니다.</p>';
  }

  return {
    render(ctx) {
      const isFiles = ctx.mode === 'files';
      listEl.hidden = isFiles;
      filePaneEl.hidden = !isFiles;
      if (isFiles) renderFiles(ctx.fileState);
      else renderThreads(ctx);
    },
    tick(ctx) {
      if (ctx.mode === 'files') return;
      const now = Date.now();
      for (const [id, node] of itemNodes) {
        const thread = ctx.threads.get(id);
        if (thread && isThreadRunning(thread)) {
          updateItemNode(node, thread, { ...ctx, now });
        }
      }
    },
  };
}

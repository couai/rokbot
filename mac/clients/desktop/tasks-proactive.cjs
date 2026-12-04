// Muse-style Bot Task Progress (sidebar badges, header dynamic progress capsule +
// frosted floating popover) and Proactive Interaction settings page, shared by
// Desktop (macOS, Windows, Linux) and Web.
// Pure helpers (formatDuration, archetypeMeta, statusLabel, formatProgressChip) have no DOM dependency.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  if (root && typeof root === 'object') root.RokBotTasksProactive = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const CAPSULE_CLASS = 'rokbot-task-capsule';
  const CAPSULE_CAPTION_CLASS = 'rokbot-task-capsule__caption';
  const POPOVER_CLASS = 'rokbot-task-popover';
  const ROW_BADGE_CLASS = 'rokbot-row-progress';
  const NAV_ATTR = 'data-rokbot-proactive-nav';
  const PANE_ATTR = 'data-rokbot-settings-pane';
  const SVG_NS = 'http://www.w3.org/2000/svg';

  function isZhLocale(lang) {
    return /^zh\b/i.test(String(lang || ''));
  }

  function t(isZh, zh, en) {
    return isZh ? zh : en;
  }

  function formatDuration(ms, isZh = true) {
    const sec = Math.max(0, Math.round(Number(ms || 0) / 1000));
    if (sec < 60) return isZh ? `${sec}秒` : `${sec}s`;
    const min = Math.floor(sec / 60);
    if (min < 60) return isZh ? `${min}分${sec % 60 ? `${sec % 60}秒` : ''}` : `${min}m ${sec % 60}s`;
    const hr = Math.floor(min / 60);
    return isZh ? `${hr}小时${min % 60}分` : `${hr}h ${min % 60}m`;
  }

  const ARCHETYPES = {
    executive: {
      zh: '执行助理', en: 'Executive Assistant',
      toneZh: '务实高效、聚焦交付与拍板', toneEn: 'Action-focused deliverables & clear decisions',
    },
    companion: {
      zh: '温暖伙伴', en: 'Warm Companion',
      toneZh: '自然温暖、带生活记忆与轻快互动', toneEn: 'Warm, memory-grounded natural check-ins',
    },
    coach: {
      zh: '督促教练', en: 'Accountability Coach',
      toneZh: '温和督促、打卡推进与小步建议', toneEn: 'Encouraging habit & goal check-ins',
    },
    researcher: {
      zh: '情报研究', en: 'Research Analyst',
      toneZh: '高信噪比简报与新洞察推送', toneEn: 'High-signal briefs & fresh insights',
    },
    concise: {
      zh: '极简克制', en: 'Minimal & Quiet',
      toneZh: '仅在阻塞或完成时简短同步', toneEn: 'Quiet unless blocked or completed',
    },
  };

  function archetypeMeta(archetype, isZh = true) {
    const entry = ARCHETYPES[archetype] || ARCHETYPES.executive;
    return {
      archetype: ARCHETYPES[archetype] ? archetype : 'executive',
      label: isZh ? entry.zh : entry.en,
      tone: isZh ? entry.toneZh : entry.toneEn,
    };
  }

  function statusLabel(status, isZh = true) {
    const map = {
      queued: isZh ? '排队中' : 'Queued',
      in_progress: isZh ? '进行中' : 'In Progress',
      for_review: isZh ? '待确认' : 'Needs Review',
      done: isZh ? '已完成' : 'Done',
      canceled: isZh ? '已取消' : 'Canceled',
    };
    return map[status] || String(status || '');
  }

  function formatProgressChip(activeProgress, isZh = true) {
    if (!activeProgress || typeof activeProgress !== 'object') return null;
    const ratio = activeProgress.total > 0 ? `${activeProgress.done ?? 0}/${activeProgress.total}` : '';
    const text = String(activeProgress.summary || '').trim()
      || (activeProgress.phase === 'blocked'
        ? t(isZh, '等待确认', 'Needs input')
        : activeProgress.phase === 'working'
          ? t(isZh, '进行中', 'Working')
          : ratio);
    if (!text) return null;
    return {
      text: ratio && !text.includes(ratio) ? `${ratio} · ${text}` : text,
      phase: activeProgress.phase || 'idle',
      ratio,
    };
  }

  function isOwnNode(node) {
    if (!node || typeof node.closest !== 'function') return false;
    return Boolean(node.closest(
      `.${CAPSULE_CLASS}, .${POPOVER_CLASS}, .${ROW_BADGE_CLASS}, [${NAV_ATTR}], [${PANE_ATTR}="proactive-interaction"]`,
    ));
  }

  function createSvgEl(doc, tag, attrs = {}) {
    const el = doc.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v !== undefined && v !== null) el.setAttribute(k, String(v));
    }
    return el;
  }

  function createToolbarIconSvg(doc, kind) {
    const svg = createSvgEl(doc, 'svg', {
      width: 14,
      height: 14,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': 1.8,
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    });
    if (kind === 'ping') {
      svg.append(
        createSvgEl(doc, 'path', { d: 'M8 2.2v1.2M4.3 6.8a3.7 3.7 0 0 1 7.4 0c0 2.5.9 3.6 1.5 4.2H2.8c.6-.6 1.5-1.7 1.5-4.2Z' }),
        createSvgEl(doc, 'path', { d: 'M6.6 12.6a1.5 1.5 0 0 0 2.8 0' }),
      );
      return svg;
    }
    if (kind === 'resume') {
      svg.append(createSvgEl(doc, 'path', {
        d: 'M5.2 3.6L12.2 8l-7 4.4V3.6Z',
        fill: 'currentColor',
        stroke: 'none',
      }));
      return svg;
    }
    if (kind === 'computer') {
      svg.append(
        createSvgEl(doc, 'rect', { x: 2.2, y: 3, width: 11.6, height: 7.8, rx: 1.5 }),
        createSvgEl(doc, 'path', { d: 'M5.6 13.2h4.8M8 10.8v2.4' }),
      );
      return svg;
    }
    if (kind === 'refresh') {
      svg.append(
        createSvgEl(doc, 'path', { d: 'M13.2 7.6A5.2 5.2 0 1 1 11.7 4.3' }),
        createSvgEl(doc, 'path', { d: 'M12.5 2.4v2.4h-2.4' }),
      );
      return svg;
    }
    if (kind === 'plus') {
      svg.append(createSvgEl(doc, 'path', { d: 'M8 3.2v9.6M3.2 8h9.6' }));
      return svg;
    }
    // stop
    svg.append(createSvgEl(doc, 'rect', {
      x: 4.5,
      y: 4.5,
      width: 7,
      height: 7,
      rx: 1.4,
      fill: 'currentColor',
      stroke: 'none',
    }));
    return svg;
  }

  function createTaskStatusIconSvg(doc, status) {
    const svg = createSvgEl(doc, 'svg', {
      class: 'rokbot-status-icon',
      width: 18,
      height: 18,
      viewBox: '0 0 20 20',
      fill: 'none',
      'aria-hidden': 'true',
      'data-status': status,
    });
    if (status === 'done') {
      svg.append(
        createSvgEl(doc, 'circle', { class: 'rokbot-status-icon__done-bg', cx: 10, cy: 10, r: 8.5 }),
        createSvgEl(doc, 'path', {
          class: 'rokbot-status-icon__done-mark',
          d: 'M6.6 10.3l2.3 2.3 4.6-4.8',
          'stroke-width': 1.9,
          'stroke-linecap': 'round',
          'stroke-linejoin': 'round',
        }),
      );
      return svg;
    }
    if (status === 'for_review') {
      svg.append(
        createSvgEl(doc, 'circle', {
          class: 'rokbot-status-icon__review-bg',
          cx: 10,
          cy: 10,
          r: 8,
          'stroke-width': 1.5,
        }),
        createSvgEl(doc, 'path', {
          class: 'rokbot-status-icon__review-mark',
          d: 'M10 6.2v4.6',
          'stroke-width': 1.9,
          'stroke-linecap': 'round',
        }),
        createSvgEl(doc, 'circle', {
          class: 'rokbot-status-icon__review-dot',
          cx: 10,
          cy: 13.7,
          r: 1.05,
        }),
      );
      return svg;
    }
    if (status === 'in_progress') {
      const r = 7.4;
      const c = (2 * Math.PI * r).toFixed(2);
      svg.append(
        createSvgEl(doc, 'circle', {
          class: 'rokbot-status-icon__track',
          cx: 10,
          cy: 10,
          r,
          'stroke-width': 1.8,
        }),
        createSvgEl(doc, 'circle', {
          class: 'rokbot-status-icon__spin',
          cx: 10,
          cy: 10,
          r,
          'stroke-width': 1.9,
          'stroke-linecap': 'round',
          'stroke-dasharray': `${(Number(c) * 0.34).toFixed(2)} ${(Number(c) * 0.66).toFixed(2)}`,
        }),
      );
      return svg;
    }
    if (status === 'canceled') {
      svg.append(
        createSvgEl(doc, 'circle', {
          class: 'rokbot-status-icon__muted-ring',
          cx: 10,
          cy: 10,
          r: 7.5,
          'stroke-width': 1.4,
        }),
        createSvgEl(doc, 'path', {
          class: 'rokbot-status-icon__muted-x',
          d: 'M7.4 7.4l5.2 5.2M12.6 7.4l-5.2 5.2',
          'stroke-width': 1.5,
          'stroke-linecap': 'round',
        }),
      );
      return svg;
    }
    // queued / default
    svg.append(
      createSvgEl(doc, 'circle', {
        class: 'rokbot-status-icon__queued-ring',
        cx: 10,
        cy: 10,
        r: 7.4,
        'stroke-width': 1.5,
        'stroke-dasharray': '2.4 2.4',
      }),
    );
    return svg;
  }

  function createProgressRingSvg(doc, pct, phase, activeSweep, size = 18) {
    const svg = doc.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'rokbot-task-ring');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');

    const r = 8.5;
    const c = 2 * Math.PI * r;

    const track = doc.createElementNS(SVG_NS, 'circle');
    track.setAttribute('class', 'rokbot-task-ring__track');
    track.setAttribute('cx', '12');
    track.setAttribute('cy', '12');
    track.setAttribute('r', String(r));
    track.setAttribute('fill', 'none');
    track.setAttribute('stroke-width', '2.5');
    svg.append(track);

    const arc = doc.createElementNS(SVG_NS, 'circle');
    arc.setAttribute('class', 'rokbot-task-ring__arc');
    arc.setAttribute('cx', '12');
    arc.setAttribute('cy', '12');
    arc.setAttribute('r', String(r));
    arc.setAttribute('fill', 'none');
    arc.setAttribute('stroke-width', '2.5');
    arc.setAttribute('stroke-linecap', 'round');
    const clampedPct = Math.max(phase === 'working' && pct === 0 ? 22 : 0, Math.min(100, pct));
    const dashOffset = c * (1 - clampedPct / 100);
    arc.setAttribute('stroke-dasharray', c.toFixed(2));
    arc.setAttribute('stroke-dashoffset', dashOffset.toFixed(2));
    arc.setAttribute('transform', 'rotate(-90 12 12)');
    svg.append(arc);

    if (activeSweep) {
      const orbit = doc.createElementNS(SVG_NS, 'circle');
      orbit.setAttribute('class', 'rokbot-task-ring__orbit');
      orbit.setAttribute('cx', '12');
      orbit.setAttribute('cy', '12');
      orbit.setAttribute('r', String(r));
      orbit.setAttribute('fill', 'none');
      orbit.setAttribute('stroke-width', '2.5');
      orbit.setAttribute('stroke-linecap', 'round');
      orbit.setAttribute('stroke-dasharray', `${(c * 0.28).toFixed(2)} ${(c * 0.72).toFixed(2)}`);
      svg.append(orbit);
    }

    if (phase === 'done') {
      const check = doc.createElementNS(SVG_NS, 'path');
      check.setAttribute('class', 'rokbot-task-ring__check');
      check.setAttribute('d', 'M8.5 12.2l2.3 2.3 4.7-4.8');
      check.setAttribute('fill', 'none');
      check.setAttribute('stroke-width', '2');
      check.setAttribute('stroke-linecap', 'round');
      check.setAttribute('stroke-linejoin', 'round');
      svg.append(check);
    }
    return svg;
  }

  function installTasksProactive({
    document: doc = globalThis.document,
    window: win = globalThis.window,
    locale = '',
    getViewingAgentId = () => '',
    listOverview,
    getSnapshot,
    mutateTask,
    nudgeTask,
    getProactiveSettings,
    saveProactiveSettings,
    getProactiveHistory,
    triggerProactive,
    onTaskProgress,
    openComputer,
  } = {}) {
    if (!doc) return { openDrawer() {}, closeDrawer() {}, refresh() {}, setLocale() {}, destroy() {} };

    let currentLocale = locale || doc.documentElement?.lang || 'zh';
    const isZh = () => isZhLocale(doc.documentElement?.lang || currentLocale);

    let overviewMap = new Map();
    const snapshotMap = new Map();
    let popoverOpen = false;
    let forcedOpenAgentId = '';
    let proactiveSettingsState = null;
    let proactiveHistoryState = [];
    let settingsOpen = false;
    let settingsNavBtn = null;
    let settingsPane = null;
    let swappedNav = null;
    let capsuleEl = null;
    let popoverEl = null;
    let addRowOpen = false;
    let observer = null;
    let pollTimer = null;
    let closeTimer = null;
    let syncing = false;
    let destroyed = false;

    function activeAgentId() {
      const id = typeof getViewingAgentId === 'function' ? String(getViewingAgentId() || '').trim() : '';
      return id || forcedOpenAgentId || '';
    }

    function findCapsuleMountPoint() {
      const row = doc.querySelector('.sand-chat-header__identity-row');
      if (row) {
        const identity = row.querySelector('.sand-chat-header__identity');
        return { parent: row, after: identity };
      }
      const header = doc.querySelector('.sand-chat-header');
      if (header) {
        const identity = header.querySelector('.sand-chat-header__identity');
        return { parent: header, after: identity };
      }
      const main = doc.querySelector('.sand-chat-main, [data-testid="chat-pane"], main');
      if (main) return { parent: main, after: null };
      return null;
    }

    function ensureCapsule() {
      const mount = findCapsuleMountPoint();
      if (!mount) {
        if (capsuleEl?.isConnected) capsuleEl.remove();
        return null;
      }
      if (!capsuleEl) {
        capsuleEl = doc.createElement('button');
        capsuleEl.type = 'button';
        capsuleEl.className = CAPSULE_CLASS;
      }
      if (mount.after && mount.after.parentElement === mount.parent) {
        if (capsuleEl.previousElementSibling !== mount.after || capsuleEl.parentElement !== mount.parent) {
          mount.after.after(capsuleEl);
        }
      } else if (capsuleEl.parentElement !== mount.parent) {
        mount.parent.prepend(capsuleEl);
      }
      return capsuleEl;
    }

    function positionPopover() {
      if (!popoverEl || !capsuleEl?.isConnected) return;
      const vw = win?.innerWidth || 1280;
      const vh = win?.innerHeight || 800;
      const rect = capsuleEl.getBoundingClientRect();
      const targetW = vw <= 640
        ? Math.min(282, Math.max(240, vw - 88))
        : Math.min(308, vw - 32);
      popoverEl.style.width = `${targetW}px`;

      const capCenter = rect.left + rect.width / 2;
      let left = Math.round(capCenter - targetW / 2);
      left = Math.max(14, Math.min(vw - targetW - 14, left));
      const top = Math.min(vh - 160, Math.max(54, Math.round(rect.bottom + 8)));
      const originX = Math.max(24, Math.min(targetW - 24, Math.round(capCenter - left)));
      popoverEl.style.left = `${left}px`;
      popoverEl.style.top = `${top}px`;
      popoverEl.style.transformOrigin = `${originX}px top`;
    }

    function hidePopover() {
      if (!popoverOpen && (!popoverEl || popoverEl.hidden)) return;
      popoverOpen = false;
      capsuleEl?.setAttribute('aria-expanded', 'false');
      capsuleEl?.classList.remove('is-open');
      if (popoverEl) popoverEl.dataset.open = 'false';
      if (closeTimer) clearTimeout(closeTimer);
      closeTimer = setTimeout(() => {
        if (!popoverOpen && popoverEl) {
          popoverEl.hidden = true;
        }
      }, 220);
      closeTimer.unref?.();
    }

    function ensurePopoverPortal() {
      if (!doc.body) return null;
      if (!popoverEl) {
        popoverEl = doc.createElement('div');
        popoverEl.className = POPOVER_CLASS;
        popoverEl.setAttribute('role', 'dialog');
        popoverEl.hidden = true;
      }
      if (!popoverEl.isConnected) doc.body.append(popoverEl);
      return popoverEl;
    }

    function renderPopoverContent(agentId, snap, summary) {
      const pop = ensurePopoverPortal();
      if (!pop) return;
      const zh = isZh();
      const tasks = snap?.tasks ?? [];
      const workers = snap?.workers ?? [];
      const activity = snap?.activity ?? [];
      const done = summary?.done ?? tasks.filter((item) => item.status === 'done').length;
      const total = summary?.total ?? tasks.filter((item) => item.status !== 'canceled').length;
      const pct = total > 0 ? Math.max(0, Math.min(100, Math.round((done / total) * 100))) : 0;
      const phase = summary?.phase || (tasks.some((item) => item.status === 'for_review') ? 'blocked' : 'working');
      const activeSweep = phase === 'working' || workers.some((w) => w.status === 'running');
      const titleText = summary?.summary || (tasks.length ? t(zh, '任务进度清单', 'Task Progress') : t(zh, '任务与后台进度', 'Task Progress'));

      pop.dataset.phase = phase;
      pop.replaceChildren();

      // Compact 1-line header
      const head = doc.createElement('div');
      head.className = 'rokbot-task-popover__head';
      head.append(createProgressRingSvg(doc, pct, phase, activeSweep, 18));

      const headTitle = doc.createElement('div');
      headTitle.className = 'rokbot-task-popover__title';
      headTitle.textContent = titleText;

      const closeBtn = doc.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'rokbot-task-popover__close';
      closeBtn.setAttribute('aria-label', t(zh, '收起', 'Close'));
      closeBtn.textContent = '×';
      closeBtn.addEventListener('click', () => hidePopover());
      head.append(headTitle, closeBtn);
      pop.append(head);

      // Thin progress track
      const track = doc.createElement('div');
      track.className = 'rokbot-task-popover__track';
      const fill = doc.createElement('div');
      fill.className = 'rokbot-task-popover__fill';
      fill.style.width = `${total > 0 ? pct : (activeSweep ? 38 : 0)}%`;
      track.append(fill);
      pop.append(track);

      // Compact scrollable body
      const body = doc.createElement('div');
      body.className = 'rokbot-task-popover__body';

      const tasksSec = doc.createElement('div');
      tasksSec.className = 'rokbot-task-drawer__section';
      if (tasks.length === 0) {
        const emptyEl = doc.createElement('div');
        emptyEl.className = 'rokbot-task-drawer__empty';
        emptyEl.textContent = t(zh, '暂无步骤记录', 'No tracked steps yet');
        tasksSec.append(emptyEl);
      } else {
        for (const task of tasks) {
          const item = doc.createElement('div');
          item.className = 'rokbot-task-drawer__item';
          item.dataset.status = task.status;

          const check = doc.createElement('button');
          check.type = 'button';
          check.className = 'rokbot-task-drawer__check';
          check.setAttribute('aria-label', statusLabel(task.status, zh));
          check.title = statusLabel(task.status, zh);
          check.replaceChildren(createTaskStatusIconSvg(doc, task.status));
          check.addEventListener('click', () => {
            if (typeof mutateTask !== 'function') return;
            const nextStatus = task.status === 'done' ? 'in_progress' : 'done';
            void mutateTask(agentId, { op: 'update', key: task.key, status: nextStatus }).then((res) => {
              if (res?.snapshot) snapshotMap.set(agentId, res.snapshot);
              renderCapsuleAndPopover();
            }).catch(() => {});
          });

          const copy = doc.createElement('div');
          copy.className = 'rokbot-task-drawer__copy';
          const titleLine = doc.createElement('div');
          titleLine.className = 'rokbot-task-drawer__title';
          titleLine.textContent = task.title || task.key;
          copy.append(titleLine);
          if (task.notes && (task.status === 'for_review' || task.status === 'in_progress')) {
            const notesLine = doc.createElement('div');
            notesLine.className = 'rokbot-task-drawer__note';
            notesLine.textContent = task.notes;
            copy.append(notesLine);
          }

          item.append(check, copy);
          tasksSec.append(item);
        }
      }

      if (typeof mutateTask === 'function' && addRowOpen) {
        const addForm = doc.createElement('form');
        addForm.className = 'rokbot-task-drawer__add';
        const input = doc.createElement('input');
        input.type = 'text';
        input.className = 'rokbot-task-drawer__input';
        input.placeholder = t(zh, '+ 添加待办步骤…', '+ Add step…');
        const addSubmit = doc.createElement('button');
        addSubmit.type = 'submit';
        addSubmit.className = 'rokbot-task-btn';
        addSubmit.textContent = t(zh, '添加', 'Add');
        addForm.append(input, addSubmit);
        addForm.addEventListener('submit', (ev) => {
          ev.preventDefault();
          const title = input.value.trim();
          if (!title) return;
          void mutateTask(agentId, { op: 'create', title, status: 'queued' }).then((res) => {
            input.value = '';
            addRowOpen = false;
            if (res?.snapshot) snapshotMap.set(agentId, res.snapshot);
            renderCapsuleAndPopover();
          }).catch(() => {});
        });
        tasksSec.append(addForm);
      }
      body.append(tasksSec);

      // Compact Live Background Workers
      if (workers.length > 0) {
        const workersSec = doc.createElement('div');
        workersSec.className = 'rokbot-task-drawer__section';
        for (const w of workers) {
          const wRow = doc.createElement('div');
          wRow.className = 'rokbot-task-drawer__worker';
          const pulseDot = doc.createElement('span');
          pulseDot.className = 'rokbot-worker-pulse';
          const wCopy = doc.createElement('div');
          wCopy.className = 'rokbot-task-drawer__copy';
          const wName = doc.createElement('div');
          wName.className = 'rokbot-task-drawer__title';
          wName.textContent = `[${w.kind}] ${w.title || w.workId}`;
          const wMeta = doc.createElement('div');
          wMeta.className = 'rokbot-task-drawer__note';
          wMeta.textContent = [
            formatDuration(w.elapsedMs, zh),
            t(zh, `${w.toolCallCount ?? 0} 次调用`, `${w.toolCallCount ?? 0} calls`),
            w.stalled ? t(zh, '停滞', 'Stalled') : '',
          ].filter(Boolean).join(' · ');
          wCopy.append(wName, wMeta);
          wRow.append(pulseDot, wCopy);
          if (w.status === 'running' && typeof nudgeTask === 'function') {
            const abortBtn = doc.createElement('button');
            abortBtn.type = 'button';
            abortBtn.className = 'rokbot-task-icon-btn rokbot-task-icon-btn--danger';
            abortBtn.title = t(zh, '中止任务', 'Abort');
            abortBtn.setAttribute('aria-label', t(zh, '中止任务', 'Abort'));
            abortBtn.append(createToolbarIconSvg(doc, 'stop'));
            abortBtn.addEventListener('click', () => {
              void nudgeTask(agentId, { kind: 'cancel_worker', workId: w.workId }).then((res) => {
                if (res?.snapshot) snapshotMap.set(agentId, res.snapshot);
                renderCapsuleAndPopover();
              }).catch(() => {});
            });
            wRow.append(abortBtn);
          }
          workersSec.append(wRow);
        }
        body.append(workersSec);
      }

      pop.append(body);

      // Simplified icon-only footer toolbar
      const addIconBtn = (kind, label, cls, onClick) => {
        const b = doc.createElement('button');
        b.type = 'button';
        b.className = `rokbot-task-icon-btn ${cls || ''}`.trim();
        b.title = label;
        b.setAttribute('aria-label', label);
        b.append(createToolbarIconSvg(doc, kind));
        b.addEventListener('click', onClick);
        return b;
      };
      const footer = doc.createElement('div');
      footer.className = 'rokbot-task-popover__footer';
      if (typeof nudgeTask === 'function') {
        footer.append(
          addIconBtn('ping', t(zh, '催看进度', 'Ask update'), 'rokbot-task-icon-btn--primary', () => {
            void nudgeTask(agentId, { kind: 'status' }).then((res) => {
              if (res?.snapshot) snapshotMap.set(agentId, res.snapshot);
              renderCapsuleAndPopover();
            }).catch(() => {});
          }),
          addIconBtn('resume', t(zh, '继续推进', 'Resume'), '', () => {
            void nudgeTask(agentId, { kind: 'resume' }).then((res) => {
              if (res?.snapshot) snapshotMap.set(agentId, res.snapshot);
              renderCapsuleAndPopover();
            }).catch(() => {});
          }),
        );
      }
      if (typeof openComputer === 'function') {
        footer.append(addIconBtn('computer', t(zh, '电脑', 'Computer'), '', () => {
          hidePopover();
          openComputer(agentId);
        }));
      }
      footer.append(addIconBtn('refresh', t(zh, '刷新', 'Refresh'), '', () => {
        if (typeof getSnapshot === 'function') {
          void getSnapshot(agentId).then((res) => {
            if (res?.snapshot) snapshotMap.set(agentId, res.snapshot);
            renderCapsuleAndPopover();
          }).catch(() => {});
        }
      }));
      if (typeof mutateTask === 'function') {
        footer.append(addIconBtn('plus', t(zh, '添加步骤', 'Add step'), addRowOpen ? 'is-active' : '', () => {
          addRowOpen = !addRowOpen;
          renderCapsuleAndPopover();
        }));
      }
      const pctNote = doc.createElement('span');
      pctNote.className = 'rokbot-task-popover__pct';
      pctNote.textContent = `${pct}%`;
      footer.append(pctNote);
      pop.append(footer);
    }

    function showPopover(agentId, snap, summary) {
      if (closeTimer) {
        clearTimeout(closeTimer);
        closeTimer = null;
      }
      popoverOpen = true;
      renderPopoverContent(agentId, snap, summary);
      if (popoverEl) popoverEl.hidden = false;
      positionPopover();
      capsuleEl?.setAttribute('aria-expanded', 'true');
      capsuleEl?.classList.add('is-open');
      const raf = typeof win?.requestAnimationFrame === 'function' ? win.requestAnimationFrame.bind(win) : (fn) => setTimeout(fn, 16);
      raf(() => {
        if (!popoverOpen) return;
        if (popoverEl) popoverEl.dataset.open = 'true';
      });
    }

    function renderCapsuleAndPopover() {
      const agentId = activeAgentId();
      const snap = agentId ? snapshotMap.get(agentId) : null;
      const summary = snap?.activeProgress ?? (agentId ? overviewMap.get(agentId)?.activeProgress : null);
      const hasContent = Boolean(
        snap && ((snap.tasks?.length ?? 0) > 0 || (snap.workers?.length ?? 0) > 0 || summary),
      ) || Boolean(summary) || (forcedOpenAgentId && forcedOpenAgentId === agentId);

      if (!agentId || !hasContent) {
        if (capsuleEl?.isConnected) capsuleEl.hidden = true;
        hidePopover();
        return;
      }

      const cap = ensureCapsule();
      if (!cap) return;
      cap.hidden = false;
      cap.style.order = '';
      const zh = isZh();
      const tasks = snap?.tasks ?? [];
      const workers = snap?.workers ?? [];
      const done = summary?.done ?? tasks.filter((item) => item.status === 'done').length;
      const total = summary?.total ?? tasks.filter((item) => item.status !== 'canceled').length;
      const pct = total > 0 ? Math.max(0, Math.min(100, Math.round((done / total) * 100))) : 0;
      const phase = summary?.phase || (tasks.some((item) => item.status === 'for_review') ? 'blocked' : 'working');
      const hasStalled = workers.some((w) => w.stalled);
      const captionPhase = hasStalled ? 'stalled' : phase;
      const activeSweep = phase === 'working' || workers.some((w) => w.status === 'running');

      cap.dataset.phase = phase;
      cap.setAttribute('aria-expanded', String(popoverOpen));
      cap.setAttribute('aria-label', summary?.summary || t(zh, '查看任务进度', 'Task Progress'));
      cap.classList.toggle('is-open', popoverOpen);

      cap.replaceChildren();
      cap.append(createProgressRingSvg(doc, pct, phase, activeSweep, 19));

      const stack = doc.createElement('span');
      stack.className = 'rokbot-task-capsule__stack';

      const openTaskTitle = tasks.find((item) => item.status !== 'done' && item.status !== 'canceled')?.title || '';
      const headlineText = String(summary?.summary || '').trim()
        || openTaskTitle
        || t(zh, '任务进度', 'Task Progress');

      const stateText = captionPhase === 'stalled'
        ? t(zh, '疑似停滞', 'Stalled')
        : captionPhase === 'blocked'
          ? t(zh, '待确认', 'Needs input')
          : captionPhase === 'done'
            ? t(zh, '已完成', 'Done')
            : workers.some((w) => w.status === 'running')
              ? t(zh, '后台运行中', 'Running')
              : t(zh, '推进中', 'Working');

      const headline = doc.createElement('span');
      headline.className = 'rokbot-task-capsule__headline';
      headline.textContent = headlineText;

      const capLine = doc.createElement('span');
      capLine.className = CAPSULE_CAPTION_CLASS;
      capLine.dataset.phase = captionPhase;
      const indicator = doc.createElement('span');
      indicator.className = captionPhase === 'done'
        ? 'rokbot-task-capsule__check'
        : 'rokbot-task-capsule__dot';
      indicator.setAttribute('aria-hidden', 'true');
      if (captionPhase === 'done') indicator.textContent = '✓';
      const capTxt = doc.createElement('span');
      capTxt.className = 'rokbot-task-capsule__caption-text';
      capTxt.textContent = stateText;
      capLine.append(indicator, capTxt);

      stack.append(headline, capLine);
      cap.append(stack);

      const chev = doc.createElementNS(SVG_NS, 'svg');
      chev.setAttribute('class', 'rokbot-task-capsule__chev');
      chev.setAttribute('width', '12');
      chev.setAttribute('height', '12');
      chev.setAttribute('viewBox', '0 0 16 16');
      chev.setAttribute('fill', 'none');
      chev.setAttribute('aria-hidden', 'true');
      const chevPath = doc.createElementNS(SVG_NS, 'path');
      chevPath.setAttribute('d', 'M4.2 6.2L8 10l3.8-3.8');
      chevPath.setAttribute('stroke', 'currentColor');
      chevPath.setAttribute('stroke-width', '1.8');
      chevPath.setAttribute('stroke-linecap', 'round');
      chevPath.setAttribute('stroke-linejoin', 'round');
      chev.append(chevPath);
      cap.append(chev);

      if (!cap.dataset.rokbotBound) {
        cap.dataset.rokbotBound = '1';
        cap.addEventListener('click', (ev) => {
          ev.stopPropagation();
          const curId = activeAgentId();
          if (popoverOpen) {
            hidePopover();
            return;
          }
          const curSnap = curId ? snapshotMap.get(curId) : null;
          const curSum = curSnap?.activeProgress ?? (curId ? overviewMap.get(curId)?.activeProgress : null);
          showPopover(curId, curSnap, curSum);
          if (curId && typeof getSnapshot === 'function') {
            void getSnapshot(curId).then((res) => {
              if (res?.snapshot) snapshotMap.set(curId, res.snapshot);
              if (popoverOpen) renderCapsuleAndPopover();
            }).catch(() => {});
          }
        });
      }

      if (popoverOpen) {
        renderPopoverContent(agentId, snap, summary);
        positionPopover();
      }
    }

    // Layer 1: Sidebar row progress badges
    function badgeHostForRow(row) {
      const explicit = row.querySelector('.sand-agent-item__body, .sand-agent-item__content, .sand-agent-item__main, .sand-agent-item__copy, .sand-agent-item__info');
      if (explicit) return explicit;
      const nameEl = row.querySelector('.sand-agent-item__name, .sand-agent-item__title, [class*="name"], [class*="title"]');
      if (nameEl?.parentElement && nameEl.parentElement !== row) return nameEl.parentElement;
      const nonAvatarChild = [...(row.children || [])].find(
        (el) => !el.classList?.contains(ROW_BADGE_CLASS) && !/avatar|icon|dot/i.test(String(el.className || '')),
      );
      return nonAvatarChild || row;
    }

    function syncSidebarBadges() {
      const zh = isZh();
      const rows = doc.querySelectorAll('[data-agent-id], [data-testid^="agent-row-"], a[href*="/chat/"]');
      for (const row of rows) {
        const id = row.getAttribute('data-agent-id')
          || (row.getAttribute('data-testid')?.startsWith('agent-row-') ? row.getAttribute('data-testid').slice(10) : '')
          || (/\/chat\/([A-Za-z0-9_-]+)/.exec(row.getAttribute('href') || '')?.[1] ?? '');
        if (!id) continue;
        const item = overviewMap.get(id);
        const chip = formatProgressChip(item?.activeProgress, zh);
        let badge = row.querySelector(`.${ROW_BADGE_CLASS}`);
        if (!chip) {
          if (badge) badge.remove();
          continue;
        }
        const host = badgeHostForRow(row);
        if (!badge) {
          badge = doc.createElement('div');
          badge.className = ROW_BADGE_CLASS;
          host.append(badge);
        } else if (badge.parentElement !== host) {
          host.append(badge);
        }
        badge.dataset.phase = chip.phase;
        if (badge.textContent !== chip.text) badge.textContent = chip.text;
      }
    }

    // Settings page integration ("主动互动 / Proactive") inside .sand-settings-layout
    function buildProactiveSettingsNavBtn(nav) {
      const items = [...nav.querySelectorAll(':scope > .sand-settings-nav__item')].filter((el) => el !== settingsNavBtn);
      const template = items.find((el) => el.getAttribute('aria-current') !== 'page') ?? items[0];
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = template?.className || 'sand-settings-nav__item';
      btn.setAttribute(NAV_ATTR, '1');
      const iconWrap = doc.createElement('span');
      iconWrap.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v3M12 18v3M4.93 4.93l2.12 2.12M16.95 16.95l2.12 2.12M3 12h3M18 12h3M4.93 19.07l2.12-2.12M16.95 7.05l2.12-2.12"/></svg>';
      const templateIcon = template?.querySelector('svg');
      if (templateIcon?.getAttribute('class') && iconWrap.firstChild) {
        iconWrap.firstChild.setAttribute('class', templateIcon.getAttribute('class'));
      }
      const label = doc.createElement('span');
      label.textContent = t(isZh(), '主动互动', 'Proactive');
      if (iconWrap.firstChild) btn.append(iconWrap.firstChild);
      btn.append(label);
      btn.addEventListener('click', () => openProactiveSettingsPage());
      return btn;
    }

    function renderProactiveSettingsPane() {
      if (!settingsPane) return;
      const zh = isZh();
      const d = proactiveSettingsState?.defaults ?? {
        enabled: true, mode: 'full', personaAdapt: true,
        quietHours: { enabled: true, start: '22:30', end: '08:00' },
        maxDailyPerBot: 3, checkInIntervalMinutes: 120, milestoneReportMinutes: 5, backoffAfterUnanswered: 2,
      };
      settingsPane.replaceChildren();
      const title = doc.createElement('h3');
      title.className = 'rokbot-proactive-pane__title';
      title.textContent = t(zh, '主动互动与进度汇报', 'Proactive Interactions');
      settingsPane.append(title);

      const desc = doc.createElement('p');
      desc.className = 'rokbot-proactive-pane__desc';
      desc.textContent = t(zh,
        '让 Bot 在长任务推进时自动报进度，并在空闲时根据各自人设决定是否主动发消息互动。具体人设可在每个 Bot 的详情页微调。',
        'Allow Bots to report progress on long tasks and check in proactively based on their persona. Fine-tune per Bot inside Bot Details.');
      settingsPane.append(desc);

      const mkToggle = (labelText, checked, onChange) => {
        const row = doc.createElement('div');
        row.className = 'rokbot-proactive-pane__row';
        const lbl = doc.createElement('span');
        lbl.textContent = labelText;
        const sw = doc.createElement('button');
        sw.type = 'button';
        sw.className = 'rokbot-sug-settings__switch';
        sw.setAttribute('role', 'switch');
        sw.setAttribute('aria-checked', String(Boolean(checked)));
        const thumb = doc.createElement('span');
        thumb.className = 'rokbot-sug-settings__switch-thumb';
        sw.append(thumb);
        sw.addEventListener('click', () => onChange(!checked));
        row.append(lbl, sw);
        return row;
      };

      const savePatch = async (nextDefaults) => {
        if (typeof saveProactiveSettings !== 'function') return;
        const payload = {
          defaults: { ...d, ...nextDefaults },
          bots: proactiveSettingsState?.bots ?? {},
        };
        const res = await saveProactiveSettings(payload).catch(() => null);
        if (res?.settings) {
          proactiveSettingsState = res.settings;
          renderProactiveSettingsPane();
        }
      };

      settingsPane.append(
        mkToggle(t(zh, '启用全局主动互动', 'Enable Proactive Interactions'), d.enabled !== false, (val) => void savePatch({ enabled: val })),
        mkToggle(t(zh, '根据 Bot 人设自动适配风格', 'Adapt Style to Bot Persona'), d.personaAdapt !== false, (val) => void savePatch({ personaAdapt: val })),
        mkToggle(t(zh, `夜间免打扰 (${d.quietHours?.start || '22:30'}–${d.quietHours?.end || '08:00'})`, `Quiet Hours (${d.quietHours?.start || '22:30'}–${d.quietHours?.end || '08:00'})`),
          d.quietHours?.enabled !== false,
          (val) => void savePatch({ quietHours: { ...(d.quietHours ?? {}), enabled: val } })),
      );

      if (proactiveHistoryState.length > 0) {
        const hTitle = doc.createElement('div');
        hTitle.className = 'rokbot-task-drawer__heading';
        hTitle.textContent = t(zh, '最近主动互动记录', 'Recent Proactive Check-ins');
        settingsPane.append(hTitle);
        for (const item of proactiveHistoryState.slice(0, 8)) {
          const hRow = doc.createElement('div');
          hRow.className = 'rokbot-proactive-pane__history-item';
          const meta = archetypeMeta(item.archetype, zh);
          const status = item.decision === 'sent' ? t(zh, '已发送', 'Sent') : t(zh, '静默', 'Silent');
          hRow.textContent = `${item.botName || item.agentId} · ${meta.label} · ${status}${item.preview ? ` — ${item.preview}` : ''}`;
          settingsPane.append(hRow);
        }
      }
    }

    function openProactiveSettingsPage() {
      const layout = settingsNavBtn?.closest('.sand-settings-layout');
      const panel = layout?.querySelector('.sand-settings-panel');
      if (!layout || !panel) return;
      settingsOpen = true;
      const nav = settingsNavBtn.parentElement;
      const items = [...nav.querySelectorAll(':scope > .sand-settings-nav__item')].filter((el) => el !== settingsNavBtn);
      const active = items.find((el) => el.getAttribute('aria-current') === 'page' || el.getAttribute('data-active') === 'true');
      if (active && !swappedNav) {
        swappedNav = {
          el: active,
          className: active.className,
          ariaCurrent: active.getAttribute('aria-current'),
          dataActive: active.getAttribute('data-active'),
        };
        active.removeAttribute('aria-current');
        active.removeAttribute('data-active');
      }
      settingsNavBtn.setAttribute('aria-current', 'page');
      settingsNavBtn.setAttribute('data-active', 'true');
      for (const child of [...panel.children]) {
        if (child !== settingsPane) child.hidden = true;
      }
      if (!settingsPane) {
        settingsPane = doc.createElement('div');
        settingsPane.className = 'rokbot-proactive-pane';
        settingsPane.setAttribute(PANE_ATTR, 'proactive-interaction');
      }
      settingsPane.hidden = false;
      if (settingsPane.parentElement !== panel) panel.append(settingsPane);
      renderProactiveSettingsPane();
      if (typeof getProactiveSettings === 'function') {
        void Promise.all([
          getProactiveSettings().catch(() => null),
          typeof getProactiveHistory === 'function' ? getProactiveHistory({ limit: 15 }).catch(() => null) : Promise.resolve(null),
        ]).then(([sRes, hRes]) => {
          if (sRes?.settings) proactiveSettingsState = sRes.settings;
          if (Array.isArray(hRes?.items)) proactiveHistoryState = hRes.items;
          renderProactiveSettingsPane();
        });
      }
    }

    function closeProactiveSettingsPage() {
      if (!settingsOpen) return;
      settingsOpen = false;
      if (swappedNav?.el?.isConnected) {
        if (swappedNav.ariaCurrent !== null) swappedNav.el.setAttribute('aria-current', swappedNav.ariaCurrent);
        if (swappedNav.dataActive !== null) swappedNav.el.setAttribute('data-active', swappedNav.dataActive);
      }
      swappedNav = null;
      settingsNavBtn?.removeAttribute('aria-current');
      settingsNavBtn?.removeAttribute('data-active');
      if (settingsPane) settingsPane.hidden = true;
      const panel = settingsNavBtn?.closest('.sand-settings-layout')?.querySelector('.sand-settings-panel');
      if (panel) {
        for (const child of [...panel.children]) {
          if (!child.hasAttribute(PANE_ATTR)) child.hidden = false;
        }
      }
    }

    function syncSettingsNav() {
      const nav = doc.querySelector('.sand-settings-layout .sand-settings-nav');
      if (!nav) {
        settingsNavBtn = null;
        settingsPane = null;
        settingsOpen = false;
        swappedNav = null;
        return;
      }
      if (!settingsNavBtn || !settingsNavBtn.isConnected) {
        settingsNavBtn = buildProactiveSettingsNavBtn(nav);
        nav.append(settingsNavBtn);
        for (const item of nav.querySelectorAll(':scope > .sand-settings-nav__item')) {
          if (item !== settingsNavBtn && !item.dataset.rokbotProactiveWatched) {
            item.dataset.rokbotProactiveWatched = '1';
            item.addEventListener('click', () => closeProactiveSettingsPage());
          }
        }
      }
    }

    function syncDom() {
      if (destroyed || syncing) return;
      syncing = true;
      try {
        renderCapsuleAndPopover();
        syncSidebarBadges();
        syncSettingsNav();
      } finally {
        observer?.takeRecords?.();
        syncing = false;
      }
    }

    async function refresh() {
      if (destroyed) return;
      const id = activeAgentId();
      try {
        if (typeof listOverview === 'function') {
          const ov = await listOverview();
          const next = new Map();
          for (const item of ov?.items ?? []) {
            if (item?.agentId) next.set(item.agentId, item);
          }
          overviewMap = next;
        }
        if (id && typeof getSnapshot === 'function') {
          const res = await getSnapshot(id);
          if (res?.snapshot) snapshotMap.set(id, res.snapshot);
        }
      } catch {}
      syncDom();
    }

    function openDrawer(agentId) {
      if (agentId) forcedOpenAgentId = agentId;
      popoverOpen = true;
      void refresh();
    }

    function closeDrawer() {
      hidePopover();
    }

    const onKeyDown = (ev) => {
      if (ev.key === 'Escape' && popoverOpen) hidePopover();
    };
    const onResize = () => {
      if (popoverOpen) positionPopover();
    };
    const onPointerDown = (ev) => {
      if (!popoverOpen) return;
      const tgt = ev.target;
      if (popoverEl?.contains?.(tgt) || capsuleEl?.contains?.(tgt)) return;
      hidePopover();
    };
    win?.addEventListener?.('keydown', onKeyDown);
    win?.addEventListener?.('resize', onResize);
    doc?.addEventListener?.('pointerdown', onPointerDown, true);

    let unsubProgress = null;
    if (typeof onTaskProgress === 'function') {
      unsubProgress = onTaskProgress((payload) => {
        if (!payload?.agentId) return;
        if (payload.snapshot) snapshotMap.set(payload.agentId, payload.snapshot);
        const existing = overviewMap.get(payload.agentId) ?? { agentId: payload.agentId };
        overviewMap.set(payload.agentId, { ...existing, activeProgress: payload.activeProgress ?? null });
        syncDom();
      });
    }

    if (typeof MutationObserver === 'function' && doc.documentElement) {
      observer = new MutationObserver((mutations) => {
        if (mutations.every((m) => isOwnNode(m.target))) return;
        syncDom();
      });
      observer.observe(doc.documentElement, { childList: true, subtree: true });
    }

    const schedulePoll = () => {
      if (destroyed) return;
      const anyActive = [...overviewMap.values()].some((item) => item.isRunning || item.runningWorkerCount > 0 || item.openTaskCount > 0);
      pollTimer = setTimeout(() => {
        void refresh().finally(schedulePoll);
      }, anyActive ? 8_000 : 25_000);
      pollTimer.unref?.();
    };
    void refresh().finally(schedulePoll);

    return {
      openDrawer,
      closeDrawer,
      refresh,
      setLocale(next) {
        currentLocale = next || currentLocale;
        syncDom();
        if (settingsOpen) renderProactiveSettingsPane();
      },
      destroy() {
        destroyed = true;
        if (pollTimer) clearTimeout(pollTimer);
        if (closeTimer) clearTimeout(closeTimer);
        pollTimer = null;
        closeTimer = null;
        try { unsubProgress?.(); } catch {}
        observer?.disconnect?.();
        win?.removeEventListener?.('keydown', onKeyDown);
        win?.removeEventListener?.('resize', onResize);
        doc?.removeEventListener?.('pointerdown', onPointerDown, true);
        capsuleEl?.remove?.();
        popoverEl?.remove?.();
      },
    };
  }

  return {
    isZhLocale,
    formatDuration,
    archetypeMeta,
    statusLabel,
    formatProgressChip,
    installTasksProactive,
  };
});

/**
 * Orca-style Source Control, Unified / Side-by-Side Diff Viewer,
 * and Line-by-Line Review Comment System.
 */

const REVIEW_COMMENTS = new Map(); // sessionId -> Array<{ id, path, side, oldLine, newLine, lineText, text, createdAt }>

function createDiffIcon(kind, size = 12) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.6');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const add = (tag, attrs) => {
    const el = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    svg.appendChild(el);
  };
  if (kind === 'plus') {
    add('line', { x1: 8, y1: 3.5, x2: 8, y2: 12.5 });
    add('line', { x1: 3.5, y1: 8, x2: 12.5, y2: 8 });
  } else if (kind === 'minus') {
    add('line', { x1: 3.5, y1: 8, x2: 12.5, y2: 8 });
  } else if (kind === 'rotate-ccw') {
    add('path', { d: 'M3.2 7.5A5 5 0 1 1 5 11.8' });
    add('polyline', { points: '3 4 3 7.5 6.5 7.5' });
  } else if (kind === 'alert') {
    add('circle', { cx: 8, cy: 8, r: 5.5 });
    add('line', { x1: 8, y1: 5, x2: 8, y2: 8.5 });
    add('line', { x1: 8, y1: 11, x2: 8.01, y2: 11 });
  }
  return svg;
}

export function getReviewNotes(sessionId) {
  return REVIEW_COMMENTS.get(sessionId) || [];
}

export function clearReviewNotes(sessionId) {
  REVIEW_COMMENTS.delete(sessionId);
}

export function removeReviewNote(sessionId, noteId) {
  const list = getReviewNotes(sessionId).filter(item => item.id !== noteId);
  REVIEW_COMMENTS.set(sessionId, list);
}

export function formatReviewNotesPrompt(notes) {
  if (!Array.isArray(notes) || notes.length === 0) return '';
  const header = 'Please review and address the following code review comments:\n';
  const lines = notes.map((n, idx) => {
    const lineNum = n.newLine ?? n.oldLine ?? '?';
    const ref = `${n.path}:${lineNum}`;
    const snippet = n.lineText ? `\n  > \`${n.lineText.trim().slice(0, 140)}\`` : '';
    return `${idx + 1}. **${ref}**: ${n.text}${snippet}`;
  });
  return `${header}\n${lines.join('\n\n')}`;
}

/**
 * Parse a unified diff string for one file into structured hunk rows with real line numbers.
 */
export function parseDiffRows(diffText) {
  if (!diffText || !String(diffText).trim()) return [];
  const rawLines = String(diffText).split('\n');
  const rows = [];
  let oldNum = 0;
  let newNum = 0;
  let inHunk = false;

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    if (i === rawLines.length - 1 && line === '') break;

    if (
      line.startsWith('diff --git ')
      || line.startsWith('index ')
      || line.startsWith('new file mode')
      || line.startsWith('deleted file mode')
      || line.startsWith('rename ')
      || line.startsWith('Binary files ')
      || line.startsWith('--- ')
      || line.startsWith('+++ ')
    ) {
      inHunk = false;
      rows.push({ kind: 'meta', oldLine: null, newLine: null, sign: '', text: line });
      continue;
    }

    const hunkMatch = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line);
    if (hunkMatch) {
      inHunk = true;
      oldNum = Number.parseInt(hunkMatch[1], 10);
      newNum = Number.parseInt(hunkMatch[2], 10);
      rows.push({ kind: 'hunk', oldLine: null, newLine: null, sign: '@@', text: line });
      continue;
    }

    if (!inHunk) {
      rows.push({ kind: 'meta', oldLine: null, newLine: null, sign: '', text: line });
      continue;
    }

    if (line.startsWith('+')) {
      rows.push({ kind: 'add', oldLine: null, newLine: newNum, sign: '+', text: line.slice(1) });
      newNum += 1;
    } else if (line.startsWith('-')) {
      rows.push({ kind: 'del', oldLine: oldNum, newLine: null, sign: '-', text: line.slice(1) });
      oldNum += 1;
    } else if (line.startsWith('\\')) {
      rows.push({ kind: 'meta', oldLine: null, newLine: null, sign: '', text: line });
    } else {
      const content = line.startsWith(' ') ? line.slice(1) : line;
      rows.push({ kind: 'ctx', oldLine: oldNum, newLine: newNum, sign: ' ', text: content });
      oldNum += 1;
      newNum += 1;
    }
  }
  return rows;
}

function buildSplitPairs(rows) {
  const pairs = [];
  let i = 0;
  while (i < rows.length) {
    const row = rows[i];
    if (row.kind === 'meta' || row.kind === 'hunk') {
      pairs.push({ banner: row });
      i += 1;
      continue;
    }
    if (row.kind === 'ctx') {
      pairs.push({ left: row, right: row });
      i += 1;
      continue;
    }
    const dels = [];
    const adds = [];
    while (i < rows.length && (rows[i].kind === 'del' || rows[i].kind === 'add')) {
      if (rows[i].kind === 'del') dels.push(rows[i]);
      else adds.push(rows[i]);
      i += 1;
    }
    const maxLen = Math.max(dels.length, adds.length);
    for (let j = 0; j < maxLen; j += 1) {
      pairs.push({ left: dels[j] || null, right: adds[j] || null });
    }
  }
  return pairs;
}

function noteMatchesRow(note, filePath, row) {
  if (!row || note.path !== filePath) return false;
  if (row.kind === 'del') return note.side === 'del' && note.oldLine === row.oldLine;
  if (row.kind === 'add') return note.side === 'add' && note.newLine === row.newLine;
  return note.side === 'ctx' && note.newLine === row.newLine && note.oldLine === row.oldLine;
}

export function renderDiffPanel(container, ctx) {
  const {
    session,
    diffData,
    selectedFile,
    diffFilter,
    diffMode,
    mobileView,
    confirmDiscardFile,
    confirmDeleteSessionId,
    commits,
    commitsOpen,
    commitBusy,
    commitDraft,
    stageAllOnCommit,
    t,
    onSelectFile,
    onSetDiffFilter,
    onSetDiffMode,
    onRefreshDiff,
    onGitAction,
    onToggleCommits,
    onUpdateCommitDraft,
    onUpdateStageAll,
    onDeleteSession,
    onSendReviewNotes,
    onCommentChanged,
  } = ctx;

  const files = Array.isArray(diffData?.files) ? diffData.files : [];
  const nextSessionId = session?.id || '';
  const diffSig = `${nextSessionId}:${selectedFile || ''}:${diffFilter}:${diffMode}:${files.length}:${Boolean(commitsOpen)}`;
  const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
  if (
    activeEl
    && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA')
    && container.contains(activeEl)
    && container.dataset?.renderedSessionId === nextSessionId
    && container.dataset?.diffRenderSig === diffSig
  ) {
    return;
  }
  if (container.dataset) {
    container.dataset.renderedSessionId = nextSessionId;
    container.dataset.diffRenderSig = diffSig;
  }

  container.replaceChildren();

  if (!session) {
    const empty = document.createElement('div');
    empty.className = 'orca-panel-empty';
    empty.textContent = t('diffEmpty');
    container.appendChild(empty);
    return;
  }

  const notes = getReviewNotes(session.id);
  const stats = diffData?.stats || {
    files: files.length,
    additions: files.reduce((a, f) => a + (Number(f.additions) || 0), 0),
    deletions: files.reduce((a, f) => a + (Number(f.deletions) || 0), 0),
  };

  // 1. Source Control Top Toolbar
  const toolbar = document.createElement('div');
  toolbar.className = 'orca-diff-toolbar';

  const toolLeft = document.createElement('div');
  toolLeft.className = 'orca-diff-tool-group';

  const filterSeg = document.createElement('div');
  filterSeg.className = 'orca-segmented';
  for (const [val, label] of [
    ['all', `${t('diffFilterAll')} (${files.length})`],
    ['staged', t('diffFilterStaged')],
    ['unstaged', t('diffFilterUnstaged')],
  ]) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `orca-seg-btn${diffFilter === val ? ' is-active' : ''}`;
    b.textContent = label;
    b.addEventListener('click', () => onSetDiffFilter(val));
    filterSeg.appendChild(b);
  }
  toolLeft.appendChild(filterSeg);

  if (stats.additions > 0 || stats.deletions > 0) {
    const statBadge = document.createElement('span');
    statBadge.className = 'orca-stat-pair mono';
    const addSpan = document.createElement('span');
    addSpan.className = 'is-add';
    addSpan.textContent = `+${stats.additions}`;
    const delSpan = document.createElement('span');
    delSpan.className = 'is-del';
    delSpan.textContent = `-${stats.deletions}`;
    statBadge.append(addSpan, delSpan);
    toolLeft.appendChild(statBadge);
  }

  const toolRight = document.createElement('div');
  toolRight.className = 'orca-diff-tool-group';

  if (!mobileView) {
    const modeSeg = document.createElement('div');
    modeSeg.className = 'orca-segmented';
    for (const [modeVal, label] of [['unified', t('diffUnified')], ['split', t('diffSplit')]]) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `orca-seg-btn${diffMode === modeVal ? ' is-active' : ''}`;
      b.textContent = label;
      b.addEventListener('click', () => onSetDiffMode(modeVal));
      modeSeg.appendChild(b);
    }
    toolRight.appendChild(modeSeg);
  }

  if (files.length > 0 && diffData?.isGit !== false) {
    const btnStageAll = document.createElement('button');
    btnStageAll.type = 'button';
    btnStageAll.className = 'orca-btn orca-btn-secondary orca-btn-xs';
    btnStageAll.textContent = t('stageAll');
    btnStageAll.addEventListener('click', () => onGitAction('git.stage', {}));

    const btnUnstageAll = document.createElement('button');
    btnUnstageAll.type = 'button';
    btnUnstageAll.className = 'orca-btn orca-btn-ghost orca-btn-xs';
    btnUnstageAll.textContent = t('unstageAll');
    btnUnstageAll.addEventListener('click', () => onGitAction('git.unstage', {}));

    toolRight.append(btnStageAll, btnUnstageAll);
  }

  const btnRefresh = document.createElement('button');
  btnRefresh.type = 'button';
  btnRefresh.className = 'orca-btn orca-btn-secondary orca-btn-xs';
  btnRefresh.textContent = t('refreshDiff');
  btnRefresh.addEventListener('click', () => onRefreshDiff());
  toolRight.appendChild(btnRefresh);

  toolbar.append(toolLeft, toolRight);
  container.appendChild(toolbar);

  // Review Notes Action Banner (Orca's signature send-review-feedback loop)
  if (notes.length > 0) {
    const reviewBanner = document.createElement('div');
    reviewBanner.className = 'orca-review-banner';
    const noteText = document.createElement('span');
    noteText.textContent = t('reviewNotesBanner', { n: notes.length });
    const noteActions = document.createElement('div');
    noteActions.className = 'orca-diff-tool-group';

    const btnClear = document.createElement('button');
    btnClear.type = 'button';
    btnClear.className = 'orca-btn orca-btn-ghost orca-btn-xs';
    btnClear.textContent = t('clear');
    btnClear.addEventListener('click', () => {
      clearReviewNotes(session.id);
      onCommentChanged();
    });

    const btnSend = document.createElement('button');
    btnSend.type = 'button';
    btnSend.className = 'orca-btn orca-btn-accent orca-btn-xs';
    btnSend.textContent = t('sendReviewNotes', { n: notes.length });
    btnSend.addEventListener('click', () => onSendReviewNotes(notes));

    noteActions.append(btnClear, btnSend);
    reviewBanner.append(noteText, noteActions);
    container.appendChild(reviewBanner);
  }

  // 2. Changed Files List
  const visibleFiles = files.filter(f => {
    if (diffFilter === 'staged') return Boolean(f.staged);
    if (diffFilter === 'unstaged') return f.unstaged !== false;
    return true;
  });

  if (visibleFiles.length > 0) {
    const filesList = document.createElement('div');
    filesList.className = 'orca-diff-files';

    for (const f of visibleFiles) {
      const row = document.createElement('div');
      row.className = `orca-diff-file-row${selectedFile === f.path ? ' is-active' : ''}`;

      const selectBtn = document.createElement('button');
      selectBtn.type = 'button';
      selectBtn.className = 'orca-diff-file-btn';
      selectBtn.addEventListener('click', () => onSelectFile(selectedFile === f.path ? null : f.path));

      const st = document.createElement('span');
      const stChar = String(f.status || 'M').slice(0, 1).toUpperCase();
      st.className = 'orca-diff-status';
      st.dataset.st = stChar;
      st.textContent = stChar === 'U' ? '?' : stChar;

      if (f.staged) {
        const stagedDot = document.createElement('span');
        stagedDot.className = 'orca-staged-dot';
        stagedDot.title = 'Staged';
        selectBtn.appendChild(stagedDot);
      }

      const pathEl = document.createElement('span');
      pathEl.className = 'orca-diff-path mono';
      pathEl.textContent = f.path || '';
      pathEl.title = f.path || '';
      selectBtn.append(st, pathEl);

      if (typeof f.additions === 'number' && f.additions > 0) {
        const a = document.createElement('span');
        a.className = 'orca-stat-add mono';
        a.textContent = `+${f.additions}`;
        selectBtn.appendChild(a);
      }
      if (typeof f.deletions === 'number' && f.deletions > 0) {
        const d = document.createElement('span');
        d.className = 'orca-stat-del mono';
        d.textContent = `-${f.deletions}`;
        selectBtn.appendChild(d);
      }

      const fileActions = document.createElement('div');
      fileActions.className = 'orca-diff-file-actions';
      if (f.staged) {
        const btnUnstage = document.createElement('button');
        btnUnstage.type = 'button';
        btnUnstage.className = 'orca-mini-btn';
        btnUnstage.title = t('unstageFile');
        btnUnstage.appendChild(createDiffIcon('minus', 12));
        btnUnstage.addEventListener('click', e => {
          e.stopPropagation();
          onGitAction('git.unstage', { paths: [f.path] });
        });
        fileActions.appendChild(btnUnstage);
      }
      if (f.unstaged !== false) {
        const btnStage = document.createElement('button');
        btnStage.type = 'button';
        btnStage.className = 'orca-mini-btn';
        btnStage.title = t('stageFile');
        btnStage.appendChild(createDiffIcon('plus', 12));
        btnStage.addEventListener('click', e => {
          e.stopPropagation();
          onGitAction('git.stage', { paths: [f.path] });
        });
        fileActions.appendChild(btnStage);
      }
      const isConfirming = confirmDiscardFile === f.path;
      const btnDiscard = document.createElement('button');
      btnDiscard.type = 'button';
      btnDiscard.className = `orca-mini-btn${isConfirming ? ' is-danger' : ''}`;
      btnDiscard.title = isConfirming ? t('confirmDiscard') : t('discardFile');
      btnDiscard.appendChild(createDiffIcon(isConfirming ? 'alert' : 'rotate-ccw', 12));
      btnDiscard.addEventListener('click', e => {
        e.stopPropagation();
        onGitAction('git.discard', { filePath: f.path });
      });
      fileActions.appendChild(btnDiscard);

      row.append(selectBtn, fileActions);
      filesList.appendChild(row);
    }
    container.appendChild(filesList);
  }

  // 3. Diff Scroll Area
  const viewer = document.createElement('div');
  viewer.className = 'orca-diff-viewer';

  const filesToRender = selectedFile
    ? visibleFiles.filter(f => f.path === selectedFile)
    : visibleFiles;

  if (filesToRender.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'orca-panel-empty';
    empty.textContent = diffData?.isGit === false ? t('notGitRepo') : t('noDiff');
    viewer.appendChild(empty);
  } else {
    const useSplit = !mobileView && diffMode === 'split';
    for (const fileObj of filesToRender) {
      const card = document.createElement('div');
      card.className = 'orca-diff-file-card';

      const cardHead = document.createElement('div');
      cardHead.className = 'orca-diff-card-head';
      const title = document.createElement('span');
      title.className = 'mono';
      title.textContent = fileObj.path;
      const meta = document.createElement('span');
      meta.className = 'orca-stat-pair mono';
      meta.textContent = `+${fileObj.additions ?? 0} -${fileObj.deletions ?? 0}`;
      cardHead.append(title, meta);
      card.appendChild(cardHead);

      const scrollWrap = document.createElement('div');
      scrollWrap.className = 'orca-diff-scroll';

      const rows = parseDiffRows(fileObj.diff || '');
      if (useSplit) {
        renderSplitTable(scrollWrap, fileObj.path, rows, notes, session.id, t, onCommentChanged);
      } else {
        renderUnifiedTable(scrollWrap, fileObj.path, rows, notes, session.id, t, onCommentChanged);
      }

      card.appendChild(scrollWrap);
      viewer.appendChild(card);
    }
  }
  container.appendChild(viewer);

  // 4. Git Commit, Push, Recent Commits & Worktree Delete Footer
  const footer = document.createElement('div');
  footer.className = 'orca-git-footer';

  if (diffData?.isGit !== false) {
    const commitRow = document.createElement('div');
    commitRow.className = 'orca-commit-row';

    const msgInput = document.createElement('input');
    msgInput.type = 'text';
    msgInput.className = 'orca-input-sm';
    msgInput.placeholder = t('commitPlaceholder');
    msgInput.value = commitDraft || '';
    msgInput.addEventListener('input', () => onUpdateCommitDraft(msgInput.value));
    msgInput.addEventListener('keydown', e => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && msgInput.value.trim() && !commitBusy) {
        e.preventDefault();
        onGitAction('git.commit', { message: msgInput.value, stageAll: stageAllOnCommit });
      }
    });

    const btnCommit = document.createElement('button');
    btnCommit.type = 'button';
    btnCommit.className = 'orca-btn orca-btn-primary orca-btn-xs';
    btnCommit.textContent = commitBusy ? '...' : t('commit');
    btnCommit.disabled = Boolean(commitBusy) || !String(commitDraft || '').trim();
    btnCommit.addEventListener('click', () => {
      onGitAction('git.commit', { message: msgInput.value, stageAll: stageAllOnCommit });
    });

    msgInput.addEventListener('input', () => {
      btnCommit.disabled = Boolean(commitBusy) || !msgInput.value.trim();
    });

    const btnPush = document.createElement('button');
    btnPush.type = 'button';
    btnPush.className = 'orca-btn orca-btn-secondary orca-btn-xs';
    const ahead = Number(diffData?.ahead) || 0;
    btnPush.textContent = ahead > 0 ? `${t('push')} (${ahead}↑)` : t('push');
    btnPush.disabled = Boolean(commitBusy);
    btnPush.addEventListener('click', () => onGitAction('git.push', {}));

    commitRow.append(msgInput, btnCommit, btnPush);

    const optRow = document.createElement('div');
    optRow.className = 'orca-git-footer-meta';

    const stageLabel = document.createElement('label');
    stageLabel.className = 'orca-checkbox-inline';
    const chkStageAll = document.createElement('input');
    chkStageAll.type = 'checkbox';
    chkStageAll.checked = Boolean(stageAllOnCommit);
    chkStageAll.addEventListener('change', () => onUpdateStageAll(chkStageAll.checked));
    const stageText = document.createElement('span');
    stageText.textContent = t('stageAllOnCommit');
    stageLabel.append(chkStageAll, stageText);

    const btnLog = document.createElement('button');
    btnLog.type = 'button';
    btnLog.className = 'orca-link-btn';
    btnLog.textContent = commitsOpen ? t('hideHistory') : t('gitHistory');
    btnLog.addEventListener('click', () => onToggleCommits());

    optRow.append(stageLabel, btnLog);
    footer.append(commitRow, optRow);

    if (commitsOpen) {
      const logBox = document.createElement('div');
      logBox.className = 'orca-git-log';
      if (!Array.isArray(commits) || commits.length === 0) {
        const none = document.createElement('div');
        none.className = 'orca-git-log-empty';
        none.textContent = t('noCommits');
        logBox.appendChild(none);
      } else {
        for (const c of commits) {
          const item = document.createElement('div');
          item.className = 'orca-git-log-item';
          const sha = document.createElement('span');
          sha.className = 'orca-git-sha mono';
          sha.textContent = c.shortSha || '';
          const subj = document.createElement('span');
          subj.className = 'orca-git-subj';
          subj.textContent = c.subject || '';
          const rel = document.createElement('span');
          rel.className = 'orca-git-rel';
          rel.textContent = c.relativeTime || '';
          item.append(sha, subj, rel);
          logBox.appendChild(item);
        }
      }
      footer.appendChild(logBox);
    }
  }

  // Delete session / worktree control
  const dangerRow = document.createElement('div');
  dangerRow.className = 'orca-danger-row';
  const hasWorktree = Boolean(session.worktree?.enabled || session.worktreePath || session.worktreeBranch);
  let removeWtCheckbox = null;
  if (hasWorktree) {
    const wtLbl = document.createElement('label');
    wtLbl.className = 'orca-checkbox-inline';
    removeWtCheckbox = document.createElement('input');
    removeWtCheckbox.type = 'checkbox';
    removeWtCheckbox.checked = true;
    const wtTxt = document.createElement('span');
    wtTxt.textContent = t('removeWorktree');
    wtLbl.append(removeWtCheckbox, wtTxt);
    dangerRow.appendChild(wtLbl);
  }
  const btnDel = document.createElement('button');
  btnDel.type = 'button';
  btnDel.className = 'orca-btn orca-btn-danger-soft orca-btn-xs';
  btnDel.textContent = confirmDeleteSessionId === session.id ? t('confirmDeleteSession') : t('deleteSession');
  btnDel.addEventListener('click', () => onDeleteSession(removeWtCheckbox ? removeWtCheckbox.checked : true));
  dangerRow.appendChild(btnDel);
  footer.appendChild(dangerRow);

  container.appendChild(footer);
}

function attachInlineCommentComposer({ table, afterRow, filePath, rowData, sessionId, t, onCommentChanged }) {
  const existing = table.querySelector('.orca-inline-comment-editor');
  if (existing) existing.remove();

  const tr = document.createElement('tr');
  tr.className = 'orca-inline-comment-editor';
  const td = document.createElement('td');
  td.colSpan = 4;

  const box = document.createElement('div');
  box.className = 'orca-comment-editor-box';
  const refLine = rowData.newLine ?? rowData.oldLine ?? '';
  const head = document.createElement('div');
  head.className = 'orca-comment-editor-head mono';
  head.textContent = `${filePath}:${refLine}`;

  const textarea = document.createElement('textarea');
  textarea.className = 'orca-textarea';
  textarea.rows = 2;
  textarea.placeholder = t('commentPlaceholder');

  const actions = document.createElement('div');
  actions.className = 'orca-comment-editor-actions';

  const btnCancel = document.createElement('button');
  btnCancel.type = 'button';
  btnCancel.className = 'orca-btn orca-btn-ghost orca-btn-xs';
  btnCancel.textContent = t('cancel');
  btnCancel.addEventListener('click', () => tr.remove());

  const save = () => {
    const text = textarea.value.trim();
    if (!text) return;
    const side = rowData.kind === 'del' ? 'del' : (rowData.kind === 'add' ? 'add' : 'ctx');
    const prev = getReviewNotes(sessionId);
    REVIEW_COMMENTS.set(sessionId, [
      ...prev,
      {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        path: filePath,
        side,
        oldLine: rowData.oldLine,
        newLine: rowData.newLine,
        lineText: rowData.text,
        text,
        createdAt: Date.now(),
      },
    ]);
    onCommentChanged();
  };

  const btnSave = document.createElement('button');
  btnSave.type = 'button';
  btnSave.className = 'orca-btn orca-btn-primary orca-btn-xs';
  btnSave.textContent = t('addReviewNote');
  btnSave.addEventListener('click', save);

  textarea.addEventListener('keydown', e => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      save();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      tr.remove();
    }
  });

  actions.append(btnCancel, btnSave);
  box.append(head, textarea, actions);
  td.appendChild(box);
  tr.appendChild(td);
  afterRow.after(tr);
  textarea.focus();
}

function renderSavedCommentRow(note, sessionId, t, onCommentChanged, colSpan = 4) {
  const tr = document.createElement('tr');
  tr.className = 'orca-diff-comment-row';
  const td = document.createElement('td');
  td.colSpan = colSpan;

  const card = document.createElement('div');
  card.className = 'orca-diff-comment-card';
  const textEl = document.createElement('div');
  textEl.className = 'orca-diff-comment-text';
  textEl.textContent = note.text;
  const delBtn = document.createElement('button');
  delBtn.type = 'button';
  delBtn.className = 'orca-link-btn';
  delBtn.textContent = t('remove');
  delBtn.addEventListener('click', () => {
    removeReviewNote(sessionId, note.id);
    onCommentChanged();
  });
  card.append(textEl, delBtn);
  td.appendChild(card);
  tr.appendChild(td);
  return tr;
}

function renderUnifiedTable(scrollWrap, filePath, rows, notes, sessionId, t, onCommentChanged) {
  const table = document.createElement('table');
  table.className = 'orca-diff-table';

  for (const row of rows) {
    if (row.kind === 'meta' || row.kind === 'hunk') {
      const tr = document.createElement('tr');
      tr.className = `orca-diff-tr is-${row.kind}`;
      const td = document.createElement('td');
      td.colSpan = 4;
      td.className = 'orca-diff-code-cell mono';
      td.textContent = row.text;
      tr.appendChild(td);
      table.appendChild(tr);
      continue;
    }

    const tr = document.createElement('tr');
    tr.className = `orca-diff-tr is-${row.kind}`;

    const tdAddComment = document.createElement('td');
    tdAddComment.className = 'orca-diff-act';
    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'orca-diff-comment-btn';
    addBtn.title = t('addReviewNote');
    addBtn.textContent = '+';
    addBtn.addEventListener('click', () => {
      attachInlineCommentComposer({ table, afterRow: tr, filePath, rowData: row, sessionId, t, onCommentChanged });
    });
    tdAddComment.appendChild(addBtn);

    const tdOld = document.createElement('td');
    tdOld.className = 'orca-diff-ln mono';
    tdOld.textContent = row.oldLine ?? '';

    const tdNew = document.createElement('td');
    tdNew.className = 'orca-diff-ln mono';
    tdNew.textContent = row.newLine ?? '';

    const tdCode = document.createElement('td');
    tdCode.className = 'orca-diff-code-cell mono';
    tdCode.textContent = `${row.sign}${row.text}`;

    tr.append(tdAddComment, tdOld, tdNew, tdCode);
    table.appendChild(tr);

    for (const note of notes) {
      if (noteMatchesRow(note, filePath, row)) {
        table.appendChild(renderSavedCommentRow(note, sessionId, t, onCommentChanged, 4));
      }
    }
  }

  scrollWrap.appendChild(table);
}

function renderSplitTable(scrollWrap, filePath, rows, notes, sessionId, t, onCommentChanged) {
  const table = document.createElement('table');
  table.className = 'orca-diff-table is-split';
  const pairs = buildSplitPairs(rows);

  for (const pair of pairs) {
    if (pair.banner) {
      const tr = document.createElement('tr');
      tr.className = `orca-diff-tr is-${pair.banner.kind}`;
      const td = document.createElement('td');
      td.colSpan = 5;
      td.className = 'orca-diff-code-cell mono';
      td.textContent = pair.banner.text;
      tr.appendChild(td);
      table.appendChild(tr);
      continue;
    }

    const tr = document.createElement('tr');
    tr.className = 'orca-diff-tr';

    const left = pair.left;
    const right = pair.right;

    const tdLeftLn = document.createElement('td');
    tdLeftLn.className = `orca-diff-ln mono${left ? ` is-${left.kind}` : ' is-empty'}`;
    tdLeftLn.textContent = left?.oldLine ?? '';

    const tdLeftCode = document.createElement('td');
    tdLeftCode.className = `orca-diff-code-cell orca-split-half mono${left ? ` is-${left.kind}` : ' is-empty'}`;
    tdLeftCode.textContent = left ? `${left.sign}${left.text}` : '';

    const tdAct = document.createElement('td');
    tdAct.className = 'orca-diff-act';
    const targetRow = right || left;
    if (targetRow) {
      const addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.className = 'orca-diff-comment-btn';
      addBtn.title = t('addReviewNote');
      addBtn.textContent = '+';
      addBtn.addEventListener('click', () => {
        attachInlineCommentComposer({ table, afterRow: tr, filePath, rowData: targetRow, sessionId, t, onCommentChanged });
      });
      tdAct.appendChild(addBtn);
    }

    const tdRightLn = document.createElement('td');
    tdRightLn.className = `orca-diff-ln mono${right ? ` is-${right.kind}` : ' is-empty'}`;
    tdRightLn.textContent = right?.newLine ?? '';

    const tdRightCode = document.createElement('td');
    tdRightCode.className = `orca-diff-code-cell orca-split-half mono${right ? ` is-${right.kind}` : ' is-empty'}`;
    tdRightCode.textContent = right ? `${right.sign}${right.text}` : '';

    tr.append(tdLeftLn, tdLeftCode, tdAct, tdRightLn, tdRightCode);
    table.appendChild(tr);

    for (const note of notes) {
      if ((left && noteMatchesRow(note, filePath, left)) || (right && right !== left && noteMatchesRow(note, filePath, right))) {
        table.appendChild(renderSavedCommentRow(note, sessionId, t, onCommentChanged, 5));
      }
    }
  }

  scrollWrap.appendChild(table);
}

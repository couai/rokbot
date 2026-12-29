export const DIFF_ACTIONS_JS: string = `
  // Diff pane interactions + inline review comments
  $('btnDiffToggle').onclick = () => { state.diffOpen = !state.diffOpen; renderDiff(); if (state.diffOpen) void refreshDiff(); };
  $('btnDiffClose').onclick = () => { state.diffOpen = false; renderDiff(); };
  $('btnDiffRefresh').onclick = () => void refreshDiff();
  $('btnDiffMode').onclick = () => { state.diffMode = state.diffMode === 'split' ? 'unified' : 'split'; applyI18n(); renderDiff(); };
  $('diffFiles').onclick = async (e) => {
    const disc = e.target.closest('[data-discard]');
    if (disc && activeThread()) {
      e.stopPropagation();
      if (!confirm(T('放弃该文件的未提交改动？', 'Discard uncommitted changes for this file?'))) return;
      try {
        await req('/api/threads/' + encodeURIComponent(activeThread().id) + '/discard', { method: 'POST', body: JSON.stringify({ filePath: disc.dataset.discard }) });
        await refreshDiff();
      } catch (err) { toast(err.message, true); }
      return;
    }
    const row = e.target.closest('[data-df]');
    if (row) { state.selectedDiffPath = row.dataset.df; state.selRange = null; renderDiff(); }
  };
  $('diffBody').onclick = (e) => {
    const lineEl = e.target.closest('[data-ln]');
    if (!lineEl) return;
    const ln = parseInt(lineEl.dataset.ln, 10);
    const side = lineEl.dataset.side || 'new';
    const raw = lineEl.dataset.raw || '';
    if (!Number.isFinite(ln)) return;
    if (e.shiftKey && state.selRange && state.selRange.filePath === state.selectedDiffPath && state.selRange.side === side) {
      state.selRange.startLine = Math.min(state.selRange.startLine, ln);
      state.selRange.endLine = Math.max(state.selRange.endLine, ln);
      state.selRange.excerpt += '\\n' + raw;
    } else {
      state.selRange = { filePath: state.selectedDiffPath, startLine: ln, endLine: ln, side, excerpt: raw };
    }
    renderDiff();
    $('reviewCommentInput').focus();
  };
  $('btnReviewCancel').onclick = () => { state.selRange = null; renderDiff(); };
  $('btnReviewSend').onclick = async () => {
    const t = activeThread();
    const sr = state.selRange;
    const comment = $('reviewCommentInput').value.trim();
    if (!t || !sr || !comment) return;
    try {
      await req('/api/threads/' + encodeURIComponent(t.id) + '/review-comment', {
        method: 'POST',
        body: JSON.stringify({
          filePath: sr.filePath, startLine: sr.startLine, endLine: sr.endLine, side: sr.side,
          codeExcerpt: sr.excerpt, comment, engine: $('selEngine').value, model: chosenModel() || undefined,
          effort: $('selEffort').value || undefined, permissionMode: $('selMode').value,
        }),
      });
      $('reviewCommentInput').value = '';
      state.selRange = null;
      renderDiff();
      toast(T('已将行级批注发送给 Agent', 'Review comment sent to agent'));
    } catch (err) { toast(err.message, true); }
  };
  $('btnCommit').onclick = async () => {
    const t = activeThread();
    const msg = $('commitMsg').value.trim();
    if (!t || !msg) return;
    try {
      const r = await req('/api/threads/' + encodeURIComponent(t.id) + '/commit', { method: 'POST', body: JSON.stringify({ message: msg }) });
      $('commitMsg').value = '';
      await refreshDiff();
      toast(T('已提交 ', 'Committed ') + (r.commit || ''));
    } catch (err) { toast(err.message, true); }
  };
  $('btnPush').onclick = async () => {
    const t = activeThread();
    if (!t) return;
    try {
      const r = await req('/api/threads/' + encodeURIComponent(t.id) + '/push', { method: 'POST', body: JSON.stringify({ setUpstream: true }) });
      await refreshDiff();
      toast('Pushed ' + (r.branch || ''));
    } catch (err) { toast(err.message, true); }
  };
  $('btnPr').onclick = () => {
    const t = activeThread();
    if (!t) return;
    openModal(T('创建 Pull Request', 'Create Pull Request'),
      '<div class="field"><label>Title</label><input id="prTitle" class="inp" style="height:32px" value="' + esc(t.title) + '" /></div>' +
      '<div class="field"><label>Body</label><textarea id="prBody" class="ta" rows="4"></textarea></div>' +
      '<div class="field"><label>Base branch (optional)</label><input id="prBase" class="inp" style="height:30px;font-family:var(--mono)" placeholder="main" /></div>' +
      '<label style="display:flex;align-items:center;gap:6px"><input type="checkbox" id="prDraft" /> Draft PR</label>',
      '<button class="btn" id="prCancel">' + esc(T('取消', 'Cancel')) + '</button><button class="btn btn-primary" id="prSubmit">Create PR</button>',
      () => {
        $('prCancel').onclick = closeModal;
        $('prSubmit').onclick = async () => {
          try {
            const r = await req('/api/threads/' + encodeURIComponent(t.id) + '/pr', {
              method: 'POST',
              body: JSON.stringify({ title: $('prTitle').value.trim(), body: $('prBody').value, base: $('prBase').value.trim() || undefined, draft: $('prDraft').checked }),
            });
            closeModal();
            toast(r.url ? ('PR: ' + r.url) : 'PR created');
          } catch (err) { toast(err.message, true); }
        };
      });
  };
`;

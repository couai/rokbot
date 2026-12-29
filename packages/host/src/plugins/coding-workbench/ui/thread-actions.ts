export const THREAD_ACTIONS_JS: string = `
  // Sidebar delegation
  $('projList').onclick = (e) => {
    const newBtn = e.target.closest('[data-new-thr]');
    if (newBtn) { e.stopPropagation(); void openNewThreadModal(newBtn.dataset.newThr); return; }
    const delBtn = e.target.closest('[data-del-thr]');
    if (delBtn) {
      e.stopPropagation();
      const tid = delBtn.dataset.delThr;
      const thr = state.threads.find((x) => x.id === tid);
      const hasWt = Boolean(thr && thr.worktreePath);
      openModal(T('删除编码线程', 'Delete Thread'),
        '<div>' + esc(T('确认删除「', 'Delete "') + (thr ? thr.title : tid) + T('」？', '"?')) + '</div>' +
        (hasWt ? '<label style="display:flex;align-items:center;gap:6px;margin-top:8px"><input type="checkbox" id="delWt" checked /> ' + esc(T('同时清理 Git Worktree 目录', 'Also remove Git worktree')) + '</label>' : ''),
        '<button class="btn" id="delCancel">' + esc(T('取消', 'Cancel')) + '</button><button class="btn btn-danger" id="delOk">' + esc(T('删除', 'Delete')) + '</button>',
        () => {
          $('delCancel').onclick = closeModal;
          $('delOk').onclick = async () => {
            try {
              const clean = $('delWt') ? $('delWt').checked : false;
              await req('/api/threads/' + encodeURIComponent(tid) + '?cleanupWorktree=' + (clean ? '1' : '0'), { method: 'DELETE' });
              closeModal();
              if (state.activeThreadId === tid) state.activeThreadId = '';
              await refreshSnapshot();
            } catch (err) { toast(err.message, true); }
          };
        });
      return;
    }
    const row = e.target.closest('[data-thr]');
    if (row) selectThread(row.dataset.thr);
  };

  // Transcript delegation (approvals, user_input, revert checkpoint)
  $('transcript').onclick = async (e) => {
    const optBtn = e.target.closest('[data-qid]');
    if (optBtn) {
      const key = optBtn.dataset.aid + '::' + optBtn.dataset.qid;
      const inp = document.querySelector('[data-qinput="' + key + '"]');
      if (inp) inp.value = optBtn.dataset.val;
      optBtn.parentElement.querySelectorAll('.q-opt').forEach((b) => b.classList.remove('sel'));
      optBtn.classList.add('sel');
      return;
    }
    const submitUi = e.target.closest('[data-submit-ui]');
    if (submitUi) {
      const aid = submitUi.dataset.submitUi;
      const answers = {};
      document.querySelectorAll('[data-qinput^="' + aid + '::"]').forEach((inp) => {
        const qid = inp.dataset.qinput.split('::')[1];
        if (inp.value.trim()) answers[qid] = inp.value.trim();
      });
      try {
        await req('/api/approvals/' + encodeURIComponent(aid), { method: 'POST', body: JSON.stringify({ decision: 'accept', answers }) });
      } catch (err) { toast(err.message, true); }
      return;
    }
    const appBtn = e.target.closest('[data-app]');
    if (appBtn) {
      try {
        await req('/api/approvals/' + encodeURIComponent(appBtn.dataset.app), { method: 'POST', body: JSON.stringify({ decision: appBtn.dataset.dec }) });
      } catch (err) { toast(err.message, true); }
      return;
    }
    const cpBtn = e.target.closest('[data-revert-cp]');
    if (cpBtn) {
      const t = activeThread();
      if (!t) return;
      if (!confirm(T('将工作区文件回滚到此轮发送前的快照？（不会删除 .gitignore 忽略文件）', 'Revert workspace files to snapshot before this turn? (.gitignored files are preserved)'))) return;
      try {
        await req('/api/threads/' + encodeURIComponent(t.id) + '/checkpoints/' + encodeURIComponent(cpBtn.dataset.revertCp) + '/revert', { method: 'POST' });
        await refreshSnapshot();
        await refreshDiff();
        toast(T('已回滚检查点', 'Reverted to checkpoint'));
      } catch (err) { toast(err.message, true); }
    }
  };

  // Checkpoints popover
  $('btnCheckpoints').onclick = () => {
    const t = activeThread();
    if (!t || !t.checkpoints || !t.checkpoints.length) return;
    const html = [...t.checkpoints].reverse().map((cp) =>
      '<div class="list-row"><div style="min-width:0;flex:1"><div style="font-weight:600">#' + cp.turnIndex + ' · ' + esc(cp.label) + '</div>' +
      '<div style="font-size:10.5px;color:var(--muted);font-family:var(--mono)">' + esc(new Date(cp.createdAt).toLocaleString()) + ' · ' + esc(cp.treeHash.slice(0, 8)) + '</div></div>' +
      '<button class="btn btn-sm" data-m-cp="' + esc(cp.id) + '">' + esc(T('回滚', 'Revert')) + '</button></div>'
    ).join('');
    openModal(T('检查点历史', 'Checkpoints'), html, '', (mb) => {
      mb.querySelectorAll('[data-m-cp]').forEach((b) => {
        b.onclick = async () => {
          try {
            await req('/api/threads/' + encodeURIComponent(t.id) + '/checkpoints/' + encodeURIComponent(b.dataset.mCp) + '/revert', { method: 'POST' });
            closeModal();
            await refreshSnapshot();
            await refreshDiff();
            toast(T('已回滚检查点', 'Reverted to checkpoint'));
          } catch (err) { toast(err.message, true); }
        };
      });
    });
  };

  // Open in app dropdown
  $('btnOpenIn').onclick = (e) => { e.stopPropagation(); $('openInMenu').classList.toggle('open'); };
  document.addEventListener('click', () => $('openInMenu').classList.remove('open'));
  $('openInMenu').onclick = async (e) => {
    const b = e.target.closest('[data-open]');
    if (!b || !activeThread()) return;
    try {
      await req('/api/threads/' + encodeURIComponent(activeThread().id) + '/open-in', { method: 'POST', body: JSON.stringify({ target: b.dataset.open }) });
      toast(T('已在外部应用打开', 'Opened in ' + b.dataset.open));
    } catch (err) { toast(err.message, true); }
  };
`;

export const THREAD_SYNC_JS: string = `
  async function refreshSnapshot(){
    try {
      const snap = await req('/api/snapshot');
      state.engines = snap.engines || [];
      state.customPaths = snap.customPaths || {};
      state.projects = snap.projects || [];
      state.threads = snap.threads || [];
      if (!state.activeThreadId || !state.threads.some((t) => t.id === state.activeThreadId)) {
        state.activeThreadId = state.threads[0] ? state.threads[0].id : '';
      }
      syncComposerFromThread();
      renderAll();
      if (state.activeThreadId) void refreshDiff();
    } catch (e) {
      toast(e.message, true);
    }
  }

  function syncComposerFromThread(){
    const t = activeThread();
    if (!t) return;
    $('selEngine').value = t.engine || 'codex';
    $('selEffort').value = t.effort || '';
    $('selMode').value = t.permissionMode || 'acceptEdits';
    renderModelSelect();
    if (t.model) {
      if ([...$('selModel').options].some((o) => o.value === t.model)) {
        $('selModel').value = t.model;
        $('inpCustomModel').style.display = 'none';
      } else {
        $('selModel').value = '__custom__';
        $('inpCustomModel').style.display = 'inline-block';
        $('inpCustomModel').value = t.model;
      }
    }
  }

  async function refreshDiff(){
    const t = activeThread();
    if (!t) return;
    try {
      state.diffSummary = await req('/api/threads/' + encodeURIComponent(t.id) + '/diff');
      renderDiff();
    } catch {}
  }

  function selectThread(id){
    state.activeThreadId = id;
    state.selRange = null;
    $('sidebar').classList.remove('open');
    $('backdrop').classList.remove('open');
    syncComposerFromThread();
    renderAll();
    void refreshDiff();
    if (state.termOpen) connectTerminal();
  }

  // SSE live updates
  function startSse(){
    const es = new EventSource(apiUrl('/api/events'));
    es.onmessage = (ev) => {
      let d;
      try { d = JSON.parse(ev.data); } catch { return; }
      if (d.type === 'engines_updated' && d.engines) {
        state.engines = d.engines;
        renderSidebar();
        renderModelSelect();
        return;
      }
      const t = state.threads.find((x) => x.id === d.threadId);
      if (!t) {
        if (d.type === 'thread_updated') void refreshSnapshot();
        return;
      }
      if (d.type === 'thread_updated' && d.thread) Object.assign(t, d.thread);
      else if (d.type === 'item_upsert' && d.item) {
        const idx = t.items.findIndex((i) => i.id === d.item.id);
        if (idx >= 0) t.items[idx] = { ...t.items[idx], ...d.item };
        else t.items.push(d.item);
      } else if (d.type === 'item_delta' && d.itemId && d.delta) {
        let ex = t.items.find((i) => i.id === d.itemId);
        if (!ex) {
          ex = { id: d.itemId, kind: d.itemId.startsWith('reason-') ? 'reasoning' : 'assistant', text: '', status: 'streaming', createdAt: Date.now() };
          t.items.push(ex);
        }
        ex.text += d.delta;
      } else if (d.type === 'approval_requested' && d.approval) {
        if (!t.pendingApprovals.some((a) => a.id === d.approval.id)) t.pendingApprovals.push(d.approval);
        t.status = 'awaiting_approval';
      } else if (d.type === 'approval_resolved' && d.approvalId) {
        t.pendingApprovals = t.pendingApprovals.filter((a) => a.id !== d.approvalId);
        if (!t.pendingApprovals.length && t.status === 'awaiting_approval') t.status = 'running';
      } else if (d.type === 'turn_completed') {
        t.status = d.status || 'completed';
        t.pendingApprovals = [];
        if (d.threadId === state.activeThreadId) void refreshDiff();
      }
      renderSidebar();
      if (d.threadId === state.activeThreadId) renderTranscript();
    };
  }
`;

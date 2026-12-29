export const DIALOGS_JS: string = `
  // Modal helper
  function openModal(title, bodyHtml, footHtml, onMount){
    $('modalTitle').textContent = title;
    $('modalBody').innerHTML = bodyHtml;
    $('modalFoot').innerHTML = footHtml || '';
    $('modalBg').classList.add('open');
    if (onMount) onMount($('modalBody'), $('modalFoot'));
  }
  function closeModal(){ $('modalBg').classList.remove('open'); }
  $('modalClose').onclick = closeModal;
  $('modalBg').onclick = (e) => { if (e.target === $('modalBg')) closeModal(); };

  // Add Project (try native picker first, fall back to folder browser)
  async function openFolderBrowser(startPath){
    let cur = startPath || '';
    const loadDir = async (p) => {
      const data = await req('/api/fs/list' + (p ? '?path=' + encodeURIComponent(p) : ''));
      cur = data.current;
      const body = '<div style="display:flex;gap:6px;align-items:center">' +
        (data.parent ? '<button class="btn btn-sm" id="fbUp">↑</button>' : '') +
        '<input id="fbPath" class="inp" style="flex:1;font-family:var(--mono)" value="' + esc(data.current) + '" />' +
        '<button class="btn btn-sm" id="fbGo">' + esc(T('前往', 'Go')) + '</button></div>' +
        '<div style="display:flex;flex-direction:column;gap:4px;max-height:300px;overflow-y:auto">' +
        data.entries.map((e) => '<div class="list-row" data-fb-dir="' + esc(e.path) + '"><span style="font-family:var(--mono);font-size:12px">📁 ' + esc(e.name) + '</span>' + (e.isGitRepo ? '<span class="badge">git</span>' : '') + '</div>').join('') +
        '</div>';
      const foot = '<button class="btn" id="fbCancel">' + esc(T('取消', 'Cancel')) + '</button><button class="btn btn-primary" id="fbAdd">' + esc(T('添加当前目录', 'Add This Folder')) + '</button>';
      openModal(T('选择本地项目目录', 'Select Local Project Folder'), body, foot, (mb, mf) => {
        if ($('fbUp')) $('fbUp').onclick = () => void loadDir(data.parent);
        $('fbGo').onclick = () => void loadDir($('fbPath').value.trim());
        mb.querySelectorAll('[data-fb-dir]').forEach((el) => {
          el.onclick = () => void loadDir(el.dataset.fbDir);
        });
        $('fbCancel').onclick = closeModal;
        $('fbAdd').onclick = async () => {
          try {
            await req('/api/projects', { method: 'POST', body: JSON.stringify({ path: cur }) });
            closeModal();
            await refreshSnapshot();
          } catch (e) { toast(e.message, true); }
        };
      });
    };
    try { await loadDir(cur); } catch (e) { toast(e.message, true); }
  }

  $('btnAddProj').onclick = async () => {
    const isRemoteOrMobile =
      location.pathname.startsWith('/plugins/coding-workbench') || window.innerWidth <= 860;
    if (isRemoteOrMobile) {
      void openFolderBrowser('');
      return;
    }
    try {
      const res = await req('/api/projects/pick', { method: 'POST' });
      if (res && res.project) { await refreshSnapshot(); return; }
      if (res && res.cancelled) return;
    } catch {}
    void openFolderBrowser('');
  };

  // Import Local Codex Sessions
  $('btnImport').onclick = async () => {
    try {
      const res = await req('/api/sessions/local');
      const sessions = res.sessions || [];
      if (!sessions.length) { toast(T('未找到本机 ~/.codex 会话', 'No local ~/.codex sessions found')); return; }
      const html = sessions.map((s) =>
        '<div class="list-row" data-imp="' + esc(s.id) + '">' +
          '<div style="min-width:0;flex:1"><div style="font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(s.title) + '</div>' +
          '<div style="font-size:10.5px;color:var(--muted);font-family:var(--mono);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(s.cwd || '') + (s.branch ? ' · ' + s.branch : '') + '</div></div>' +
          '<button class="btn btn-sm btn-primary">' + esc(T('导入', 'Import')) + '</button>' +
        '</div>'
      ).join('');
      openModal(T('导入本机 Codex 会话', 'Import Local Codex Session'), html, '', (mb) => {
        mb.querySelectorAll('[data-imp]').forEach((el) => {
          el.onclick = async () => {
            try {
              const r = await req('/api/sessions/import', { method: 'POST', body: JSON.stringify({ sessionId: el.dataset.imp }) });
              closeModal();
              await refreshSnapshot();
              if (r && r.thread) selectThread(r.thread.id);
              toast(T('已导入会话', 'Session imported'));
            } catch (e) { toast(e.message, true); }
          };
        });
      });
    } catch (e) { toast(e.message, true); }
  };

  // Re-detect & Custom CLI Paths
  $('btnRedetect').onclick = async () => {
    try {
      const r = await req('/api/engines/detect', { method: 'POST', body: JSON.stringify({ force: true }) });
      state.engines = r.engines || [];
      renderSidebar();
      renderModelSelect();
      toast(T('已完成引擎重新检测', 'Engines re-detected'));
    } catch (e) { toast(e.message, true); }
  };

  $('btnCliPaths').onclick = () => {
    const html = '<div class="field"><label>Codex CLI ' + esc(T('路径（留空自动探测）', 'Path (blank = auto)')) + '</label>' +
      '<input id="cpCodex" class="inp" style="height:32px;font-family:var(--mono)" value="' + esc(state.customPaths.codexPath || '') + '" placeholder="/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex" /></div>' +
      '<div class="field"><label>Claude Code CLI ' + esc(T('路径（留空自动探测）', 'Path (blank = auto)')) + '</label>' +
      '<input id="cpClaude" class="inp" style="height:32px;font-family:var(--mono)" value="' + esc(state.customPaths.claudePath || '') + '" placeholder="/Users/.../.nvm/.../bin/claude" /></div>' +
      '<div class="field"><label>Antigravity CLI (agy) ' + esc(T('路径（留空自动探测）', 'Path (blank = auto)')) + '</label>' +
      '<input id="cpAgy" class="inp" style="height:32px;font-family:var(--mono)" value="' + esc(state.customPaths.agyPath || '') + '" placeholder="~/.local/bin/agy" /></div>' +
      '<div class="field"><label>ACP Agent ' + esc(T('启动命令（可选，留空自动探测）', 'Command (optional, blank = auto)')) + '</label>' +
      '<input id="cpAcp" class="inp" style="height:32px;font-family:var(--mono)" value="' + esc(state.customPaths.acpCommand || '') + '" placeholder="gemini --experimental-acp" /></div>';
    openModal(T('CLI 路径配置', 'CLI Path Settings'), html,
      '<button class="btn" id="cpCancel">' + esc(T('取消', 'Cancel')) + '</button><button class="btn btn-primary" id="cpSave">' + esc(T('保存并检测', 'Save & Detect')) + '</button>',
      () => {
        $('cpCancel').onclick = closeModal;
        $('cpSave').onclick = async () => {
          try {
            const r = await req('/api/engines/paths', { method: 'POST', body: JSON.stringify({ codexPath: $('cpCodex').value.trim(), claudePath: $('cpClaude').value.trim(), agyPath: $('cpAgy').value.trim(), acpCommand: $('cpAcp').value.trim() }) });
            state.engines = r.engines || [];
            state.customPaths = r.customPaths || {};
            closeModal();
            renderSidebar();
            renderModelSelect();
            toast(T('已保存并重新检测', 'Saved & re-detected'));
          } catch (e) { toast(e.message, true); }
        };
      });
  };

  // New Thread Modal
  async function openNewThreadModal(projectId){
    const proj = state.projects.find((p) => p.id === projectId);
    if (!proj) return;
    let branches = [];
    let current = proj.branch || '';
    if (proj.isGitRepo) {
      try {
        const b = await req('/api/projects/' + encodeURIComponent(projectId) + '/branches');
        branches = b.branches || [];
        current = b.current || current;
      } catch {}
    }
    const bOpts = branches.map((b) => '<option value="' + esc(b) + '"' + (b === current ? ' selected' : '') + '>' + esc(b) + '</option>').join('');
    const html = '<div class="field"><label>' + esc(T('标题（可选）', 'Title (optional)')) + '</label><input id="ntTitle" class="inp" style="height:32px" placeholder="' + esc(proj.name) + '" /></div>' +
      '<div class="field"><label>' + esc(T('编码引擎', 'Engine')) + '</label><select id="ntEngine" class="sel" style="height:32px"><option value="codex">Codex</option><option value="claude">Claude Code</option><option value="agy">Antigravity (ACP)</option><option value="acp">ACP Agent</option></select></div>' +
      (proj.isGitRepo ? '<label style="display:flex;align-items:center;gap:6px;cursor:pointer"><input type="checkbox" id="ntWt" /> ' + esc(T('创建独立 Git Worktree 隔离分支', 'Isolate in new Git Worktree')) + '</label>' +
      '<div class="field"><label>' + esc(T('基准分支', 'Base branch')) + '</label><select id="ntBase" class="sel" style="height:32px">' + bOpts + '</select></div>' +
      '<div class="field"><label>' + esc(T('新分支名（可选）', 'New branch name (optional)')) + '</label><input id="ntBranch" class="inp" style="height:32px;font-family:var(--mono)" placeholder="rokbot/feat-..." /></div>' : '');
    openModal(T('新建编码线程 · ', 'New Thread · ') + proj.name, html,
      '<button class="btn" id="ntCancel">' + esc(T('取消', 'Cancel')) + '</button><button class="btn btn-primary" id="ntCreate">' + esc(T('创建', 'Create')) + '</button>',
      () => {
        $('ntCancel').onclick = closeModal;
        $('ntCreate').onclick = async () => {
          try {
            const r = await req('/api/threads', {
              method: 'POST',
              body: JSON.stringify({
                projectId,
                title: $('ntTitle').value.trim() || undefined,
                engine: $('ntEngine').value,
                useWorktree: $('ntWt') ? $('ntWt').checked : false,
                baseBranch: $('ntBase') ? $('ntBase').value : undefined,
                branch: $('ntBranch') ? $('ntBranch').value.trim() || undefined : undefined,
              }),
            });
            closeModal();
            await refreshSnapshot();
            if (r && r.thread) selectThread(r.thread.id);
          } catch (e) { toast(e.message, true); }
        };
      });
  }
`;

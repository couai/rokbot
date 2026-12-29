export const RENDER_JS: string = `
  function renderMd(raw){
    const s = String(raw || '');
    const parts = s.split(/(^\`\`\`[\\s\\S]*?^\`\`\`)/gm);
    return parts.map((part) => {
      if (/^\`\`\`/.test(part)) {
        const lines = part.split(/\\r?\\n/);
        lines.shift();
        if (lines.length && /^\`\`\`/.test(lines[lines.length - 1])) lines.pop();
        return '<pre><code>' + esc(lines.join('\\n')) + '</code></pre>';
      }
      let h = esc(part);
      h = h.replace(/\`([^\`\\n]+)\`/g, '<code>$1</code>');
      h = h.replace(/\\*\\*([^\\*\\n]+)\\*\\*/g, '<strong>$1</strong>');
      h = h.replace(/^### (.+)$/gm, '<h4 style="margin:8px 0 4px">$1</h4>');
      h = h.replace(/^## (.+)$/gm, '<h3 style="margin:10px 0 4px">$1</h3>');
      h = h.replace(/\\n/g, '<br>');
      return h;
    }).join('');
  }

  function highlightLine(raw){
    let s = esc(raw);
    if (/^\\s*(\\/\\/|#)/.test(raw)) return '<span class="tk-cmt">' + s + '</span>';
    s = s.replace(/(&quot;[^&]*?&quot;|&#39;[^&]*?&#39;|\`[^\`]*?\`)/g, '<span class="tk-str">$1</span>');
    s = s.replace(/\\b(const|let|var|function|return|if|else|for|while|async|await|import|export|from|type|interface|class|new|try|catch|throw|def|fn|pub|struct|enum)\\b/g, '<span class="tk-kw">$1</span>');
    s = s.replace(/\\b(\\d+(?:\\.\\d+)?)\\b/g, '<span class="tk-num">$1</span>');
    return s;
  }

  function renderSidebar(){
    const box = $('projList');
    if (!state.projects.length) {
      box.innerHTML = '<div style="padding:20px 10px;text-align:center;color:var(--muted);font-size:12px">' + esc(T('点击上方「添加项目」开始使用', 'Click "Add Project" to get started')) + '</div>';
    } else {
      box.innerHTML = state.projects.map((p) => {
        const list = state.threads.filter((t) => t.projectId === p.id);
        return '<div class="proj-group">' +
          '<div class="proj-head">' +
            '<div class="proj-meta">' +
              '<div class="proj-name" title="' + esc(p.path) + '">' + esc(p.name) + '</div>' +
              (p.branch ? '<div class="proj-branch">⎇ ' + esc(p.branch) + '</div>' : '') +
            '</div>' +
            '<button class="btn btn-sm btn-icon" data-new-thr="' + esc(p.id) + '" title="' + esc(T('新建线程', 'New Thread')) + '">+</button>' +
          '</div>' +
          list.map((t) => {
            const act = t.id === state.activeThreadId ? ' active' : '';
            return '<div class="thr-item' + act + '" data-thr="' + esc(t.id) + '">' +
              '<span class="dot ' + esc(t.status) + '"></span>' +
              '<span class="thr-title" title="' + esc(t.title) + '">' + esc(t.title) + '</span>' +
              '<button class="thr-del" data-del-thr="' + esc(t.id) + '" title="' + esc(T('删除', 'Delete')) + '">×</button>' +
            '</div>';
          }).join('') +
        '</div>';
      }).join('');
    }
    $('engineFoot').innerHTML = state.engines.map((e) =>
      '<div class="eng-row"><span>' + esc(e.name) + (e.version ? ' <span style="color:var(--dim)">' + esc(e.version.replace(/^codex-cli\\s*/i,'')) + '</span>' : '') + '</span>' +
      '<span class="' + (e.available ? 'eng-ok' : 'eng-miss') + '" title="' + esc(e.executable || '') + '">' + (e.available ? T('就绪', 'Ready') : T('未安装', 'Missing')) + '</span></div>'
    ).join('');
  }

  function renderModelSelect(){
    const engId = $('selEngine').value;
    const eng = state.engines.find((e) => e.id === engId);
    const models = (eng && eng.models) || [];
    const cur = $('selModel').value || (activeThread() && activeThread().model) || '';
    let html = '<option value="">' + esc(T('CLI 默认模型', 'CLI Default')) + '</option>';
    for (const m of models) {
      html += '<option value="' + esc(m.id) + '">' + esc(m.name || m.id) + '</option>';
    }
    html += '<option value="__custom__">' + esc(T('自定义…', 'Custom…')) + '</option>';
    $('selModel').innerHTML = html;
    if (cur && [...$('selModel').options].some((o) => o.value === cur)) {
      $('selModel').value = cur;
      $('inpCustomModel').style.display = 'none';
    } else if (cur && cur !== '__custom__') {
      $('selModel').value = '__custom__';
      $('inpCustomModel').style.display = 'inline-block';
      $('inpCustomModel').value = cur;
    } else {
      $('selModel').value = '';
      $('inpCustomModel').style.display = 'none';
    }
    $('selEffort').style.display = engId === 'codex' ? 'inline-block' : 'none';
  }

  function renderTranscript(){
    const t = activeThread();
    const wrap = $('transcript');
    if (!t) {
      $('statusDot').className = 'dot';
      $('threadTitle').textContent = T('编码工作台', 'Coding Workbench');
      $('branchPill').style.display = 'none';
      $('btnOpenIn').style.display = 'none';
      $('btnCheckpoints').style.display = 'none';
      $('composerWrap').style.display = 'none';
      wrap.innerHTML = '<div class="empty"><div style="font-size:28px;margin-bottom:8px">⌘</div><div style="font-weight:600;margin-bottom:4px">' + esc(T('选择或新建一个编码线程', 'Select or create a coding thread')) + '</div><div>' + esc(T('并行驱动本机 Codex / Claude Code，支持 Worktree 隔离、交互审批、高亮 Diff 审查与内置终端。', 'Drive local Codex / Claude Code with Git worktrees, approvals, diff review, and PTY terminal.')) + '</div></div>';
      return;
    }
    $('statusDot').className = 'dot ' + t.status;
    $('threadTitle').textContent = t.title;
    if (t.branch) { $('branchPill').style.display = 'inline-block'; $('branchPill').textContent = '⎇ ' + t.branch; }
    else { $('branchPill').style.display = 'none'; }
    $('btnOpenIn').style.display = 'inline-flex';
    $('btnCheckpoints').style.display = (t.checkpoints && t.checkpoints.length) ? 'inline-flex' : 'none';
    $('composerWrap').style.display = 'flex';
    const isRun = t.status === 'running' || t.status === 'awaiting_approval';
    $('btnSend').style.display = isRun ? 'none' : 'inline-flex';
    $('btnStop').style.display = isRun ? 'inline-flex' : 'none';

    if (!t.items.length) {
      wrap.innerHTML = '<div class="empty">' + esc(T('在下方输入任务指令，或粘贴截图让 Codex / Claude 帮你修复。', 'Enter a task below or paste screenshots to start coding.')) + '</div>';
      return;
    }
    const nearBottom = wrap.scrollHeight - wrap.scrollTop - wrap.clientHeight < 140;
    wrap.innerHTML = t.items.map((it) => {
      if (it.kind === 'user') {
        const imgs = (it.images || []).map((im) => im.url ? '<img src="' + esc(apiUrl(im.url)) + '" alt="" />' : '').join('');
        const cpBtn = it.checkpointId ? '<button class="cp-revert-link" data-revert-cp="' + esc(it.checkpointId) + '" title="' + esc(T('回滚到此轮之前', 'Revert before this turn')) + '">↶</button>' : '';
        return '<div class="msg-user-row">' + cpBtn + '<div class="msg-user">' + esc(it.text) + (imgs ? '<div class="msg-user-imgs">' + imgs + '</div>' : '') + '</div></div>';
      }
      if (it.kind === 'assistant') {
        return '<div class="msg-asst">' + renderMd(it.text) + '</div>';
      }
      if (it.kind === 'reasoning') {
        return '<details class="reason-box"><summary>' + esc(T('思考过程', 'Reasoning')) + '</summary><pre>' + esc(it.text) + '</pre></details>';
      }
      if (it.kind === 'command') {
        const badge = it.exitCode !== undefined ? 'exit ' + it.exitCode : (it.status || '');
        return '<div class="card-box"><div class="card-head"><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(it.title || it.command || 'cmd') + '</span><span style="color:var(--dim);flex-shrink:0">' + esc(badge) + '</span></div>' + (it.text ? '<pre class="card-body">' + esc(it.text) + '</pre>' : '') + '</div>';
      }
      if (it.kind === 'file_change') {
        return '<div class="file-box"><div class="fh">' + esc(it.title || T('文件变更', 'File changes')) + '</div><div class="fb">' + esc(it.text) + '</div></div>';
      }
      if (it.kind === 'approval') {
        const pending = it.status === 'pending' && it.approvalId;
        if (it.approvalKind === 'user_input' && Array.isArray(it.questions) && it.questions.length) {
          const qs = it.questions.map((q) => {
            const opts = Array.isArray(q.options) ? q.options.map((o) => '<button type="button" class="q-opt" data-qid="' + esc(q.id) + '" data-aid="' + esc(it.approvalId) + '" data-val="' + esc(o.label) + '">' + esc(o.label) + '</button>').join('') : '';
            return '<div class="q-block"><div style="font-weight:600;font-size:12px">' + esc(q.header ? '[' + q.header + '] ' : '') + esc(q.question) + '</div>' + (opts ? '<div class="q-opts">' + opts + '</div>' : '') + (pending ? '<input class="inp" data-qinput="' + esc(it.approvalId + '::' + q.id) + '" placeholder="' + esc(T('输入回答…', 'Type answer…')) + '" />' : '<div style="font-size:11px;color:var(--muted)">' + esc((it.answers && it.answers[q.id]) || '') + '</div>') + '</div>';
          }).join('');
          return '<div class="approval-box"><div class="approval-title">❓ ' + esc(it.title || T('需要回答', 'Input needed')) + '</div>' + qs +
            (pending ? '<div style="display:flex;gap:6px"><button class="btn btn-sm btn-green" data-submit-ui="' + esc(it.approvalId) + '">' + esc(T('提交回答', 'Submit')) + '</button><button class="btn btn-sm btn-danger" data-app="' + esc(it.approvalId) + '" data-dec="decline">' + esc(T('跳过', 'Skip')) + '</button></div>' : '') + '</div>';
        }
        return '<div class="approval-box"><div class="approval-title">⚠ ' + esc(it.title || T('需要审批', 'Approval required')) + '</div><pre class="approval-detail">' + esc(it.text) + '</pre>' +
          (pending ? '<div style="display:flex;gap:6px;flex-wrap:wrap"><button class="btn btn-sm btn-green" data-app="' + esc(it.approvalId) + '" data-dec="accept">' + esc(T('允许一次', 'Allow once')) + '</button><button class="btn btn-sm" data-app="' + esc(it.approvalId) + '" data-dec="acceptForSession">' + esc(T('本会话允许', 'Allow session')) + '</button><button class="btn btn-sm btn-danger" data-app="' + esc(it.approvalId) + '" data-dec="decline">' + esc(T('拒绝', 'Decline')) + '</button></div>' : '<div style="font-size:11px;color:var(--muted)">' + esc(it.approvalDecision === 'decline' ? T('已拒绝', 'Declined') : T('已允许', 'Approved')) + '</div>') + '</div>';
      }
      if (it.kind === 'system') {
        return '<div class="sys-box">' + esc(it.text) + '</div>';
      }
      return '<div class="err-box">' + esc(it.text) + '</div>';
    }).join('');
    if (nearBottom) wrap.scrollTop = wrap.scrollHeight;
  }

  function parsePatchLines(patch){
    const lines = String(patch || '').split(/\\r?\\n/);
    let oldL = 0, newL = 0;
    const out = [];
    for (const raw of lines) {
      if (raw.startsWith('@@')) {
        const m = /@@ -(\\d+)(?:,\\d+)? \\+(\\d+)(?:,\\d+)? @@/.exec(raw);
        if (m) { oldL = parseInt(m[1], 10); newL = parseInt(m[2], 10); }
        out.push({ kind: 'hunk', raw });
      } else if (raw.startsWith('diff ') || raw.startsWith('index ') || raw.startsWith('---') || raw.startsWith('+++')) {
        out.push({ kind: 'meta', raw });
      } else if (raw.startsWith('+')) {
        out.push({ kind: 'add', raw: raw.slice(1), oldL: null, newL: newL++ });
      } else if (raw.startsWith('-')) {
        out.push({ kind: 'del', raw: raw.slice(1), oldL: oldL++, newL: null });
      } else {
        out.push({ kind: 'ctx', raw: raw.startsWith(' ') ? raw.slice(1) : raw, oldL: oldL++, newL: newL++ });
      }
    }
    return out;
  }

  function renderDiff(){
    const pane = $('diffPane');
    const t = activeThread();
    pane.classList.toggle('hidden', !state.diffOpen || !t);
    if (!state.diffOpen || !t) return;
    const files = state.diffSummary.files || [];
    const ab = $('aheadPill');
    if (state.diffSummary.ahead || state.diffSummary.behind) {
      ab.style.display = 'inline-block';
      ab.textContent = '↑' + state.diffSummary.ahead + ' ↓' + state.diffSummary.behind;
    } else { ab.style.display = 'none'; }
    $('btnDiffToggle').textContent = 'Diff (' + files.length + ')';

    const fl = $('diffFiles');
    if (!files.length) {
      fl.innerHTML = '<div style="padding:14px;text-align:center;color:var(--muted);font-size:11.5px">' + esc(T('暂无未提交变更', 'No uncommitted changes')) + '</div>';
      $('diffBody').innerHTML = '';
      return;
    }
    if (!state.selectedDiffPath || !files.some((f) => f.path === state.selectedDiffPath)) {
      state.selectedDiffPath = files[0].path;
    }
    fl.innerHTML = files.map((f) =>
      '<div class="df-item' + (f.path === state.selectedDiffPath ? ' active' : '') + '" data-df="' + esc(f.path) + '">' +
        '<span class="pill" style="padding:0 4px">' + esc(f.status) + '</span>' +
        '<span class="df-path" title="' + esc(f.path) + '">' + esc(f.path) + '</span>' +
        '<span class="df-add">+' + f.additions + '</span>' +
        '<span class="df-del">-' + f.deletions + '</span>' +
        '<button class="thr-del" style="opacity:.7" data-discard="' + esc(f.path) + '" title="' + esc(T('放弃改动', 'Discard')) + '">↶</button>' +
      '</div>'
    ).join('');

    const file = files.find((f) => f.path === state.selectedDiffPath);
    const parsed = parsePatchLines(file ? file.patch : '');
    const sr = state.selRange;
    const isSel = (lineNo, side) => sr && sr.filePath === state.selectedDiffPath && sr.side === side && lineNo >= sr.startLine && lineNo <= sr.endLine;

    if (state.diffMode === 'split') {
      let html = '<div class="split-grid">';
      for (const l of parsed) {
        if (l.kind === 'hunk') html += '<div class="split-cell hunk">' + esc(l.raw) + '</div>';
        else if (l.kind === 'meta') continue;
        else if (l.kind === 'del') {
          html += '<div class="split-cell del' + (isSel(l.oldL, 'old') ? ' sel' : '') + '" data-ln="' + l.oldL + '" data-side="old" data-raw="' + esc(l.raw) + '"><span class="dln">' + l.oldL + '</span><span class="dtxt">' + highlightLine(l.raw) + '</span></div><div class="split-cell empty"></div>';
        } else if (l.kind === 'add') {
          html += '<div class="split-cell empty"></div><div class="split-cell add' + (isSel(l.newL, 'new') ? ' sel' : '') + '" data-ln="' + l.newL + '" data-side="new" data-raw="' + esc(l.raw) + '"><span class="dln">' + l.newL + '</span><span class="dtxt">' + highlightLine(l.raw) + '</span></div>';
        } else {
          html += '<div class="split-cell" data-ln="' + l.oldL + '" data-side="old" data-raw="' + esc(l.raw) + '"><span class="dln">' + l.oldL + '</span><span class="dtxt">' + highlightLine(l.raw) + '</span></div>' +
            '<div class="split-cell' + (isSel(l.newL, 'new') ? ' sel' : '') + '" data-ln="' + l.newL + '" data-side="new" data-raw="' + esc(l.raw) + '"><span class="dln">' + l.newL + '</span><span class="dtxt">' + highlightLine(l.raw) + '</span></div>';
        }
      }
      html += '</div>';
      $('diffBody').innerHTML = html;
    } else {
      $('diffBody').innerHTML = parsed.map((l) => {
        if (l.kind === 'hunk') return '<div class="dline hunk"><span class="dln"></span><span class="dtxt">' + esc(l.raw) + '</span></div>';
        if (l.kind === 'meta') return '<div class="dline meta"><span class="dln"></span><span class="dtxt">' + esc(l.raw) + '</span></div>';
        const side = l.kind === 'del' ? 'old' : 'new';
        const ln = l.kind === 'del' ? l.oldL : l.newL;
        return '<div class="dline ' + l.kind + (isSel(ln, side) ? ' sel' : '') + '" data-ln="' + ln + '" data-side="' + side + '" data-raw="' + esc(l.raw) + '">' +
          '<span class="dln">' + (l.oldL ?? '') + '</span><span class="dln">' + (l.newL ?? '') + '</span><span class="dtxt">' + highlightLine(l.raw) + '</span></div>';
      }).join('');
    }
    const rp = $('reviewPop');
    if (sr && sr.filePath === state.selectedDiffPath) {
      rp.style.display = 'flex';
      const lbl = sr.endLine > sr.startLine ? 'L' + sr.startLine + '-L' + sr.endLine : 'L' + sr.startLine;
      $('reviewLabel').textContent = T('批注 ', 'Comment ') + sr.filePath + ' ' + lbl;
    } else {
      rp.style.display = 'none';
    }
  }

  function renderImages(){
    $('imgPreview').innerHTML = state.pendingImages.map((im, i) =>
      '<div class="img-chip"><img src="' + esc(im.previewUrl) + '" alt="" /><button data-rm-img="' + i + '">×</button></div>'
    ).join('');
  }

  function renderAll(){
    renderSidebar();
    renderTranscript();
    renderDiff();
    renderImages();
  }
`;

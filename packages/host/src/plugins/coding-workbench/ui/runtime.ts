export const RUNTIME_JS: string = `
  const params = new URLSearchParams(location.search);
  const MACHINE = params.get('machine') || '';
  const INITIAL_PROMPT = params.get('prompt') || '';
  let lang = params.get('lang') === 'en' ? 'en' : (params.get('lang') === 'zh' ? 'zh' : DEFAULT_LANG);
  let theme = params.get('theme') || params.get('hostTheme') || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');

  // Compute mount base so fetch / EventSource / WebSocket work on '/' AND '/plugins/coding-workbench[/c/:id]'
  function detectBase(){
    const p = location.pathname.replace(/\\/+$/, '');
    const cIdx = p.search(/\\/(?:c|t)\\/[^/]+$/);
    const trimmed = cIdx >= 0 ? p.slice(0, cIdx) : p;
    return trimmed || '';
  }
  const BASE = detectBase();
  function apiUrl(sub){
    const sep = sub.includes('?') ? '&' : '?';
    const m = MACHINE ? sep + 'machine=' + encodeURIComponent(MACHINE) : '';
    return BASE + sub + m;
  }
  function wsUrl(sub){
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    return proto + '//' + location.host + apiUrl(sub);
  }
  function applyTheme(t){
    theme = t === 'dark' ? 'dark' : 'light';
    document.documentElement.dataset.theme = theme;
    document.documentElement.classList.toggle('dark', theme === 'dark');
  }
  applyTheme(theme);
  window.addEventListener('message', (ev) => {
    const d = ev && ev.data;
    if (!d) return;
    if (d.type === 'rokbot:theme') {
      if (d.theme === 'dark' || d.theme === 'light') applyTheme(d.theme);
      if (d.lang === 'en' || d.lang === 'zh') { lang = d.lang; applyI18n(); renderAll(); }
      return;
    }
    if (d.type === 'rokbot:prefill-prompt' && typeof d.prompt === 'string' && d.prompt.trim()) {
      const inp = $('promptInput');
      if (inp) {
        inp.value = d.prompt;
        inp.focus();
        toast(T('已带入 RokBot 上下文' + (d.handoffId ? ' (' + d.handoffId + ')' : ''), 'Loaded RokBot handoff context'));
      }
    }
  });

  const T = (zh, en) => lang === 'en' ? en : zh;
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const toastEl = document.getElementById('toast');
  let toastTimer = null;
  function toast(msg, err){
    toastEl.textContent = msg;
    toastEl.className = 'toast show' + (err ? ' err' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2800);
  }

  async function req(sub, init){
    const res = await fetch(apiUrl(sub), {
      ...init,
      headers: { 'Content-Type': 'application/json', ...(init && init.headers || {}) },
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    if (!res.ok) throw new Error((json && json.error) || text || ('HTTP ' + res.status));
    return json;
  }

  const state = {
    engines: [], customPaths: {}, projects: [], threads: [],
    activeThreadId: INITIAL_THREAD_ID || '',
    diffOpen: window.innerWidth > 900,
    diffMode: 'unified',
    diffSummary: { branch: '', ahead: 0, behind: 0, files: [] },
    selectedDiffPath: '',
    selRange: null, // { filePath, startLine, endLine, side, excerpt }
    pendingImages: [], // { name, mimeType, dataBase64, previewUrl }
    termOpen: false,
    termWs: null,
    termRawBuf: '',
  };

  // Strip ?ticket= from address bar cleanly
  if (params.has('ticket')) {
    const cleanUrl = new URL(location.href);
    cleanUrl.searchParams.delete('ticket');
    history.replaceState(history.state, '', cleanUrl.pathname + cleanUrl.search + cleanUrl.hash);
  }

  const $ = (id) => document.getElementById(id);

  function applyI18n(){
    $('btnAddProj').textContent = '+ ' + T('添加项目', 'Add Project');
    $('btnImport').textContent = T('导入', 'Import');
    $('btnRedetect').textContent = '↻ ' + T('重新检测', 'Re-detect');
    $('btnCliPaths').textContent = T('路径', 'Paths');
    $('btnOpenIn').textContent = T('打开 ▾', 'Open ▾');
    $('btnCheckpoints').textContent = T('检查点', 'History');
    $('btnTermToggle').textContent = T('终端', 'Terminal');
    $('btnDiffToggle').textContent = 'Diff';
    $('btnTermReconnect').textContent = T('重连', 'Reconnect');
    $('termTitle').textContent = T('交互式终端', 'Terminal');
    $('promptInput').placeholder = T('描述编码任务，⌘/Ctrl + Enter 发送，可粘贴图片…', 'Describe coding task, ⌘/Ctrl + Enter to send, paste images…');
    $('btnSend').textContent = T('发送', 'Send');
    $('btnStop').textContent = T('停止', 'Stop');
    $('diffTitle').textContent = T('变更审查', 'Diff Review');
    $('btnDiffMode').textContent = state.diffMode === 'split' ? T('分栏', 'Split') : T('行内', 'Unified');
    $('commitMsg').placeholder = T('提交信息…', 'Commit message…');
    $('btnCommit').textContent = T('提交', 'Commit');
    $('btnPush').textContent = 'Push';
    $('btnPr').textContent = 'PR';
    $('btnReviewSend').textContent = T('发送批注给 Agent', 'Send to Agent');
    const modeOpts = $('selMode').options;
    modeOpts[0].text = T('严格审批', 'Ask');
    modeOpts[1].text = T('自动编辑', 'Accept Edits');
    modeOpts[2].text = T('只读规划', 'Plan');
    modeOpts[3].text = T('完全访问', 'Full Access');
  }

  function activeThread(){ return state.threads.find((t) => t.id === state.activeThreadId) || null; }
`;

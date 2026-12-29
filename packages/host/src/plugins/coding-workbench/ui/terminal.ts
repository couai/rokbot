export const TERMINAL_JS: string = `
  // Interactive PTY Terminal (with ANSI color parser)
  const ANSI_16 = ['#1e1e1e','#cd3131','#0dbc79','#e5e510','#2472c8','#bc3fbc','#11a8cd','#e5e5e5','#666','#f14c4c','#23d18b','#f5f543','#3b8eea','#d670d6','#29b8db','#fff'];
  function ansiToHtml(input){
    let s = String(input || '').replace(/\\x1b\\][\\s\\S]*?(?:\\x07|\\x1b\\\\)/g, '').replace(/\\x1b\\[[0-9;?]*[A-HJKSTfmsu]/g, (m) => m.endsWith('m') ? m : '');
    let out = '', fg = '', bg = '', bold = false;
    const re = /\\x1b\\[([0-9;]*)m/g;
    let last = 0, match;
    const wrap = (txt) => {
      if (!txt) return '';
      let st = '';
      if (fg) st += 'color:' + fg + ';';
      if (bg) st += 'background:' + bg + ';';
      if (bold) st += 'font-weight:700;';
      return st ? '<span style="' + st + '">' + esc(txt) + '</span>' : esc(txt);
    };
    while ((match = re.exec(s)) !== null) {
      out += wrap(s.slice(last, match.index));
      last = re.lastIndex;
      const codes = match[1] ? match[1].split(';').map((n) => parseInt(n, 10)) : [0];
      for (let i = 0; i < codes.length; i++) {
        const c = codes[i];
        if (c === 0) { fg = ''; bg = ''; bold = false; }
        else if (c === 1) bold = true;
        else if (c === 22) bold = false;
        else if (c >= 30 && c <= 37) fg = ANSI_16[c - 30];
        else if (c >= 90 && c <= 97) fg = ANSI_16[c - 90 + 8];
        else if (c === 39) fg = '';
        else if (c >= 40 && c <= 47) bg = ANSI_16[c - 40];
        else if (c >= 100 && c <= 107) bg = ANSI_16[c - 100 + 8];
        else if (c === 49) bg = '';
        else if (c === 38 && codes[i+1] === 2) { fg = 'rgb(' + codes[i+2] + ',' + codes[i+3] + ',' + codes[i+4] + ')'; i += 4; }
        else if (c === 48 && codes[i+1] === 2) { bg = 'rgb(' + codes[i+2] + ',' + codes[i+3] + ',' + codes[i+4] + ')'; i += 4; }
      }
    }
    out += wrap(s.slice(last));
    return out;
  }
  function termDims(){
    const scr = $('termScreen');
    const cols = Math.max(40, Math.floor((scr.clientWidth - 20) / 7.2) || 80);
    const rows = Math.max(8, Math.floor((scr.clientHeight - 16) / 16.5) || 14);
    return { cols, rows };
  }
  function connectTerminal(){
    const t = activeThread();
    if (!t) return;
    if (state.termWs) { try { state.termWs.close(); } catch {} state.termWs = null; }
    state.termRawBuf = '';
    $('termScreen').innerHTML = '';
    $('termStatus').textContent = '…';
    const { cols, rows } = termDims();
    const ws = new WebSocket(wsUrl('/api/terminal?threadId=' + encodeURIComponent(t.id) + '&cols=' + cols + '&rows=' + rows));
    state.termWs = ws;
    ws.onopen = () => { $('termStatus').textContent = '● live'; $('termScreen').focus(); };
    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === 'data') {
        state.termRawBuf = (state.termRawBuf + msg.data).slice(-60000);
        const scr = $('termScreen');
        scr.innerHTML = ansiToHtml(state.termRawBuf);
        scr.scrollTop = scr.scrollHeight;
      } else if (msg.type === 'exit') {
        $('termStatus').textContent = '(exited ' + (msg.code ?? 0) + ')';
      }
    };
    ws.onclose = () => { if (state.termWs === ws) $('termStatus').textContent = '(closed)'; };
  }
  function sendTerm(data){ if (state.termWs && state.termWs.readyState === 1) state.termWs.send(JSON.stringify({ type: 'input', data })); }
  $('btnTermToggle').onclick = () => {
    state.termOpen = !state.termOpen;
    $('termPanel').classList.toggle('open', state.termOpen);
    $('btnTermToggle').classList.toggle('active', state.termOpen);
    if (state.termOpen) connectTerminal();
  };
  $('btnTermClose').onclick = () => { state.termOpen = false; $('termPanel').classList.remove('open'); $('btnTermToggle').classList.remove('active'); };
  $('btnTermReconnect').onclick = () => connectTerminal();
  $('btnTermClear').onclick = () => { state.termRawBuf = ''; $('termScreen').innerHTML = ''; };
  $('termScreen').onkeydown = (e) => {
    if (!state.termWs || state.termWs.readyState !== 1) return;
    if (e.metaKey) return;
    if (e.ctrlKey && e.key.length === 1) {
      e.preventDefault();
      const code = e.key.toUpperCase().charCodeAt(0) - 64;
      if (code >= 1 && code <= 26) sendTerm(String.fromCharCode(code));
      return;
    }
    const map = { Enter: '\\r', Backspace: '\\x7f', Tab: '\\t', Escape: '\\x1b', ArrowUp: '\\x1b[A', ArrowDown: '\\x1b[B', ArrowRight: '\\x1b[C', ArrowLeft: '\\x1b[D' };
    if (map[e.key]) { e.preventDefault(); sendTerm(map[e.key]); return; }
    if (e.key.length === 1) { e.preventDefault(); sendTerm(e.key); }
  };
  $('termScreen').onpaste = (e) => {
    const txt = e.clipboardData && e.clipboardData.getData('text');
    if (txt) { e.preventDefault(); sendTerm(txt); }
  };
  document.querySelectorAll('.term-keys .tkey').forEach((b) => {
    b.onclick = () => {
      const m = { ctrlc: '\\x03', ctrld: '\\x04', tab: '\\t', esc: '\\x1b', up: '\\x1b[A', down: '\\x1b[B', enter: '\\r' };
      sendTerm(m[b.dataset.k] || '');
      $('termScreen').focus();
    };
  });
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(() => {
      if (state.termOpen && state.termWs && state.termWs.readyState === 1) {
        const d = termDims();
        state.termWs.send(JSON.stringify({ type: 'resize', cols: d.cols, rows: d.rows }));
      }
    }).observe($('termScreen'));
  }
`;

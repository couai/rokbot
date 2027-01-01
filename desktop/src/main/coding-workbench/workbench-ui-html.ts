export const WORKBENCH_THREAD_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
export const WORKBENCH_APP_SCRIPT_MARKER = '/* ROKBOT_WORKBENCH_APP_SCRIPT */';

export function isValidWorkbenchThreadId(raw: string | undefined | null): raw is string {
  return typeof raw === 'string' && WORKBENCH_THREAD_ID_RE.test(raw);
}

export function serializeInlineJson(value: unknown): string {
  const json = JSON.stringify(value) ?? 'null';
  return json
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\//g, '\\u002f')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Self-contained, zero-CDN, responsive T3 Code-style Web UI for RokBot Coding Workbench.
 * Works identically on loopback (`/`), behind Host reverse proxy (`/plugins/coding-workbench/`),
 * inside Desktop/Web iframes, and inside iOS/Android WebViews.
 */
export function buildWorkbenchUiHtml(opts?: {
  initialThreadId?: string;
  defaultLang?: 'zh' | 'en';
}): string {
  const safeInitialThreadId = isValidWorkbenchThreadId(opts?.initialThreadId)
    ? opts.initialThreadId
    : '';
  const initThread = serializeInlineJson(safeInitialThreadId);
  const defLang = serializeInlineJson(opts?.defaultLang === 'en' ? 'en' : 'zh');
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,viewport-fit=cover" />
<title>RokBot Coding Workbench</title>
<style>
:root{
  --bg:#f8f8f7;--card:#ffffff;--paper:#fdfdfc;--surf:#efefec;--surf2:#e5e5e0;
  --text:#171717;--muted:#6c6c67;--dim:#92928c;--border:#e2e2dd;--border2:#d1d1cb;
  --accent:#111111;--accent-text:#ffffff;--blue:#2563eb;--green:#10b981;--amber:#d97706;--red:#dc2626;
  --add-bg:rgba(16,185,129,.13);--add-fg:#065f46;--del-bg:rgba(220,38,38,.12);--del-fg:#991b1b;
  --hunk-bg:rgba(37,99,235,.08);--hunk-fg:#1d4ed8;--code-bg:#f2f2ef;--term-bg:#111318;--term-fg:#e6edf3;
  --mono:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,"Liberation Mono",monospace;
  --sans:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Noto Sans CJK SC",sans-serif;
}
html[data-theme="dark"],html.dark{
  --bg:#0f0f11;--card:#17171a;--paper:#121215;--surf:#222227;--surf2:#2c2c33;
  --text:#f3f3f1;--muted:#a0a09a;--dim:#74746f;--border:#2a2a31;--border2:#393943;
  --accent:#f3f3f1;--accent-text:#111111;--blue:#60a5fa;--green:#34d399;--amber:#fbbf24;--red:#f87171;
  --add-bg:rgba(16,185,129,.18);--add-fg:#6ee7b7;--del-bg:rgba(248,113,113,.17);--del-fg:#fca5a5;
  --hunk-bg:rgba(96,165,250,.13);--hunk-fg:#93c5fd;--code-bg:#1d1d22;--term-bg:#0a0b0e;--term-fg:#e6edf3;
}
*{box-sizing:border-box}
html,body{margin:0;padding:0;height:100%;background:var(--bg);color:var(--text);font-family:var(--sans);font-size:13px;overflow:hidden;-webkit-font-smoothing:antialiased}
button,input,select,textarea{font-family:inherit;color:inherit}
.app{display:flex;height:100%;width:100%;position:relative;overflow:hidden}
/* Left Sidebar */
.sidebar{width:252px;min-width:252px;background:var(--card);border-right:1px solid var(--border);display:flex;flex-direction:column;height:100%;z-index:20}
.sb-top{padding:10px;border-bottom:1px solid var(--border);display:flex;flex-direction:column;gap:6px}
.sb-row{display:flex;gap:6px}
.btn{height:30px;padding:0 10px;border-radius:8px;border:1px solid var(--border);background:var(--card);cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:5px;font-size:12px;font-weight:500;white-space:nowrap;transition:background .12s,border-color .12s}
.btn:hover:not(:disabled){background:var(--surf)}
.btn:disabled{opacity:.45;cursor:default}
.btn-primary{background:var(--accent);color:var(--accent-text);border-color:var(--accent);font-weight:600}
.btn-primary:hover:not(:disabled){opacity:.9;background:var(--accent)}
.btn-danger{color:var(--red);border-color:rgba(220,38,38,.3);background:rgba(220,38,38,.06)}
.btn-green{background:var(--green);color:#fff;border-color:var(--green);font-weight:600}
.btn-sm{height:26px;padding:0 8px;font-size:11.5px;border-radius:7px}
.btn-icon{width:28px;padding:0}
.btn.active{background:var(--surf2);border-color:var(--border2)}
.sb-list{flex:1;overflow-y:auto;padding:8px}
.proj-group{margin-bottom:12px}
.proj-head{display:flex;align-items:center;justify-content:space-between;padding:2px 6px;gap:4px}
.proj-meta{min-width:0;flex:1}
.proj-name{font-size:12px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.proj-branch{font-size:10px;font-family:var(--mono);color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.thr-item{display:flex;align-items:center;gap:6px;padding:6px 8px;border-radius:8px;cursor:pointer;font-size:12px;color:var(--muted);margin-top:2px}
.thr-item:hover{background:var(--surf);color:var(--text)}
.thr-item.active{background:var(--surf2);color:var(--text);font-weight:600}
.thr-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.thr-del{opacity:0;border:0;background:transparent;color:var(--muted);cursor:pointer;padding:2px;font-size:13px;line-height:1}
.thr-item:hover .thr-del,.thr-item.active .thr-del{opacity:.75}
.thr-del:hover{color:var(--red);opacity:1}
.dot{width:7px;height:7px;border-radius:50%;flex-shrink:0;background:var(--dim)}
.dot.running{background:var(--blue);animation:pulse 1.1s infinite}
.dot.awaiting_approval{background:var(--amber);animation:pulse 1s infinite}
.dot.completed{background:var(--green)}
.dot.failed{background:var(--red)}
@keyframes pulse{0%,100%{opacity:1}50%{opacity:.35}}
.sb-foot{padding:8px 10px;border-top:1px solid var(--border);display:flex;flex-direction:column;gap:4px;font-size:11px;background:var(--card)}
.eng-row{display:flex;align-items:center;justify-content:space-between;gap:6px}
.eng-ok{color:var(--green);font-weight:600}
.eng-miss{color:var(--dim)}
/* Center */
.center{flex:1;min-width:0;display:flex;flex-direction:column;height:100%;background:var(--paper);overflow:hidden}
.topbar{height:44px;min-height:44px;border-bottom:1px solid var(--border);background:var(--card);display:flex;align-items:center;justify-content:space-between;padding:0 10px;gap:8px}
.tb-left{display:flex;align-items:center;gap:6px;min-width:0;flex:1}
.tb-title{font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pill{font-size:10.5px;font-family:var(--mono);padding:2px 6px;border-radius:6px;background:var(--surf);color:var(--muted);white-space:nowrap}
.tb-right{display:flex;align-items:center;gap:4px;flex-shrink:0}
.transcript-wrap{flex:1;min-height:0;overflow-y:auto;padding:14px 16px;display:flex;flex-direction:column;gap:12px}
.empty{margin:auto;text-align:center;color:var(--muted);max-width:340px;padding:24px}
.msg-user-row{display:flex;justify-content:flex-end;align-items:flex-end;gap:6px}
.msg-user{max-width:82%;background:var(--accent);color:var(--accent-text);padding:9px 13px;border-radius:16px 16px 4px 16px;white-space:pre-wrap;word-break:break-word;line-height:1.5}
.msg-user-imgs{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px}
.msg-user-imgs img{max-width:140px;max-height:110px;border-radius:8px;object-fit:cover;border:1px solid rgba(255,255,255,.2)}
.cp-revert-link{border:0;background:transparent;color:var(--dim);font-size:11px;cursor:pointer;padding:2px 4px;border-radius:5px;white-space:nowrap}
.cp-revert-link:hover{background:var(--surf);color:var(--text)}
.msg-asst{max-width:94%;line-height:1.62;word-break:break-word}
.msg-asst p{margin:0 0 8px}
.msg-asst p:last-child{margin-bottom:0}
.msg-asst pre{background:var(--code-bg);border:1px solid var(--border);border-radius:10px;padding:10px 12px;overflow-x:auto;font-family:var(--mono);font-size:12px;line-height:1.5;margin:8px 0}
.msg-asst code{font-family:var(--mono);font-size:12px;background:var(--code-bg);padding:1px 4px;border-radius:4px}
.msg-asst pre code{background:transparent;padding:0}
.msg-asst ul,.msg-asst ol{margin:4px 0 8px 20px;padding:0}
.card-box{border:1px solid var(--border);background:var(--card);border-radius:10px;overflow:hidden;font-size:12px}
.card-head{padding:6px 10px;background:var(--surf);display:flex;align-items:center;justify-content:space-between;gap:8px;font-family:var(--mono);font-size:11.5px}
.card-body{padding:8px 10px;margin:0;white-space:pre-wrap;word-break:break-word;font-family:var(--mono);font-size:11px;max-height:220px;overflow:auto;color:var(--muted)}
details.reason-box{border:1px solid var(--border);background:var(--card);border-radius:10px;padding:6px 10px;font-size:11.5px;color:var(--muted)}
details.reason-box summary{cursor:pointer;font-weight:500}
details.reason-box pre{margin:6px 0 0;white-space:pre-wrap;font-family:var(--mono);font-size:11px}
.file-box{border:1px solid rgba(16,185,129,.3);background:rgba(16,185,129,.06);border-radius:10px;padding:8px 10px;font-size:12px}
.file-box .fh{font-weight:600;color:var(--add-fg);margin-bottom:3px}
.file-box .fb{font-family:var(--mono);font-size:11px;white-space:pre-wrap;color:var(--muted)}
.err-box{border:1px solid rgba(220,38,38,.35);background:rgba(220,38,38,.08);color:var(--red);border-radius:10px;padding:8px 12px;font-size:12px;white-space:pre-wrap;word-break:break-word}
.sys-box{text-align:center;font-size:11.5px;color:var(--muted);padding:4px 10px;border-radius:8px;background:var(--surf);align-self:center}
.approval-box{border:1px solid rgba(217,119,6,.45);background:rgba(217,119,6,.08);border-radius:12px;padding:10px 12px;display:flex;flex-direction:column;gap:8px}
.approval-title{font-weight:600;color:var(--amber);font-size:12.5px}
.approval-detail{margin:0;padding:8px;background:var(--card);border-radius:8px;border:1px solid var(--border);font-family:var(--mono);font-size:11px;white-space:pre-wrap;word-break:break-all;max-height:180px;overflow:auto}
.q-block{display:flex;flex-direction:column;gap:4px;background:var(--card);padding:8px;border-radius:8px;border:1px solid var(--border)}
.q-opts{display:flex;flex-wrap:wrap;gap:5px}
.q-opt{border:1px solid var(--border);background:var(--paper);border-radius:7px;padding:4px 8px;font-size:11.5px;cursor:pointer}
.q-opt.sel{background:var(--accent);color:var(--accent-text);border-color:var(--accent)}
/* Terminal Drawer */
.term-panel{height:220px;min-height:120px;border-top:1px solid var(--border);background:var(--term-bg);color:var(--term-fg);display:none;flex-direction:column}
.term-panel.open{display:flex}
.term-bar{height:28px;min-height:28px;background:rgba(255,255,255,.06);border-bottom:1px solid rgba(255,255,255,.08);padding:0 8px;display:flex;align-items:center;justify-content:space-between;font-size:11px;gap:6px}
.term-screen{flex:1;overflow-y:auto;padding:8px 10px;font-family:var(--mono);font-size:12px;line-height:1.38;white-space:pre-wrap;word-break:break-all;outline:none;cursor:text}
.term-screen:focus{box-shadow:inset 0 0 0 1px rgba(96,165,250,.4)}
.term-keys{display:flex;gap:4px;padding:4px 6px;background:rgba(255,255,255,.04);border-top:1px solid rgba(255,255,255,.08);overflow-x:auto}
.tkey{background:rgba(255,255,255,.1);color:#e6edf3;border:0;border-radius:5px;padding:3px 7px;font-size:11px;font-family:var(--mono);cursor:pointer;white-space:nowrap}
.tkey:hover{background:rgba(255,255,255,.2)}
/* Composer */
.composer{border-top:1px solid var(--border);background:var(--card);padding:8px 10px;display:flex;flex-direction:column;gap:6px}
.comp-controls{display:flex;align-items:center;gap:5px;flex-wrap:wrap}
.sel,.inp{height:26px;padding:0 7px;border-radius:7px;border:1px solid var(--border);background:var(--paper);font-size:11.5px;outline:none}
.sel:focus,.inp:focus,.ta:focus{border-color:var(--blue)}
.comp-imgs{display:flex;gap:6px;flex-wrap:wrap}
.img-chip{position:relative;width:54px;height:54px;border-radius:8px;overflow:hidden;border:1px solid var(--border)}
.img-chip img{width:100%;height:100%;object-fit:cover}
.img-chip button{position:absolute;top:2px;right:2px;width:16px;height:16px;border-radius:50%;border:0;background:rgba(0,0,0,.7);color:#fff;font-size:10px;cursor:pointer;line-height:1;padding:0}
.comp-row{display:flex;gap:6px;align-items:flex-end}
.ta{flex:1;min-height:42px;max-height:160px;padding:8px 10px;border-radius:10px;border:1px solid var(--border);background:var(--paper);font-size:13px;resize:vertical;outline:none;line-height:1.4}
/* Right Diff Pane */
.resizer{width:4px;cursor:col-resize;background:transparent;transition:background .15s;flex-shrink:0}
.resizer:hover{background:var(--blue)}
.diff-pane{width:380px;min-width:260px;max-width:65vw;border-left:1px solid var(--border);background:var(--card);display:flex;flex-direction:column;height:100%}
.diff-pane.hidden{display:none}
.diff-head{height:44px;min-height:44px;border-bottom:1px solid var(--border);padding:0 10px;display:flex;align-items:center;justify-content:space-between;gap:6px}
.diff-files{max-height:170px;overflow-y:auto;border-bottom:1px solid var(--border);padding:5px}
.df-item{display:flex;align-items:center;gap:5px;padding:5px 7px;border-radius:7px;font-family:var(--mono);font-size:11px;cursor:pointer;color:var(--muted)}
.df-item:hover{background:var(--surf);color:var(--text)}
.df-item.active{background:var(--surf2);color:var(--text);font-weight:600}
.df-path{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.df-add{color:var(--green);font-size:10.5px}
.df-del{color:var(--red);font-size:10.5px}
.diff-body{flex:1;overflow:auto;background:var(--paper);font-family:var(--mono);font-size:11px;line-height:1.45;position:relative}
.dline{display:flex;padding:0 6px;min-width:max-content;cursor:pointer;border-left:2px solid transparent}
.dline:hover{filter:brightness(.97);border-left-color:var(--blue)}
.dline.sel{outline:1px solid var(--blue);background:rgba(37,99,235,.12)!important}
.dline.add{background:var(--add-bg);color:var(--add-fg)}
.dline.del{background:var(--del-bg);color:var(--del-fg)}
.dline.hunk{background:var(--hunk-bg);color:var(--hunk-fg);cursor:default}
.dline.meta{color:var(--dim);cursor:default}
.dln{width:34px;min-width:34px;text-align:right;padding-right:6px;color:var(--dim);user-select:none;font-size:10px}
.dtxt{white-space:pre;flex:1}
.split-grid{display:grid;grid-template-columns:1fr 1fr;min-width:max-content}
.split-cell{display:flex;padding:0 5px;border-right:1px solid var(--border);cursor:pointer;min-height:16px}
.split-cell.add{background:var(--add-bg);color:var(--add-fg)}
.split-cell.del{background:var(--del-bg);color:var(--del-fg)}
.split-cell.empty{background:var(--surf);opacity:.45;cursor:default}
.split-cell.hunk{background:var(--hunk-bg);color:var(--hunk-fg);grid-column:1 / -1;cursor:default}
.tk-kw{color:#cf222e}html[data-theme="dark"] .tk-kw{color:#ff7b72}
.tk-str{color:#0a3069}html[data-theme="dark"] .tk-str{color:#a5d6ff}
.tk-cmt{color:#6e7781;font-style:italic}
.tk-num{color:#0550ae}html[data-theme="dark"] .tk-num{color:#79c0ff}
.review-pop{padding:8px;border-top:1px solid var(--blue);background:var(--card);display:flex;flex-direction:column;gap:5px}
.diff-foot{padding:8px;border-top:1px solid var(--border);display:flex;flex-direction:column;gap:6px;background:var(--card)}
.git-actions{display:flex;gap:5px}
/* Modals */
.modal-bg{position:fixed;inset:0;background:rgba(0,0,0,.45);display:none;align-items:center;justify-content:center;z-index:100;padding:16px}
.modal-bg.open{display:flex}
.modal{background:var(--card);border:1px solid var(--border);border-radius:14px;width:100%;max-width:480px;max-height:85vh;display:flex;flex-direction:column;overflow:hidden;box-shadow:0 20px 60px rgba(0,0,0,.28)}
.modal-h{padding:12px 14px;border-bottom:1px solid var(--border);display:flex;align-items:center;justify-content:space-between;font-weight:600}
.modal-b{padding:12px 14px;overflow-y:auto;display:flex;flex-direction:column;gap:10px}
.modal-f{padding:10px 14px;border-top:1px solid var(--border);display:flex;justify-content:flex-end;gap:6px}
.field{display:flex;flex-direction:column;gap:4px}
.field label{font-size:11.5px;font-weight:500;color:var(--muted)}
.list-row{display:flex;align-items:center;justify-content:space-between;padding:7px 9px;border:1px solid var(--border);border-radius:9px;gap:8px;cursor:pointer}
.list-row:hover{background:var(--surf)}
.badge{font-size:10px;padding:1px 5px;border-radius:5px;background:rgba(16,185,129,.15);color:var(--green);font-weight:600}
.toast{position:fixed;bottom:16px;left:50%;transform:translateX(-50%);background:var(--accent);color:var(--accent-text);padding:7px 14px;border-radius:999px;font-size:12px;font-weight:500;z-index:200;opacity:0;pointer-events:none;transition:opacity .18s}
.toast.show{opacity:1}
.toast.err{background:var(--red);color:#fff}
.mobile-only{display:none}
.backdrop{display:none;position:fixed;inset:0;background:rgba(0,0,0,.4);z-index:15}
.dropdown{position:relative}
.dd-menu{position:absolute;right:0;top:34px;min-width:150px;background:var(--card);border:1px solid var(--border);border-radius:10px;box-shadow:0 10px 30px rgba(0,0,0,.18);padding:4px;z-index:40;display:none;flex-direction:column}
.dd-menu.open{display:flex}
.dd-item{border:0;background:transparent;text-align:left;padding:6px 10px;border-radius:7px;font-size:12px;cursor:pointer}
.dd-item:hover{background:var(--surf)}
@media (max-width:900px){
  .mobile-only{display:inline-flex}
  .sidebar{position:fixed;left:0;top:0;bottom:0;transform:translateX(-100%);transition:transform .2s}
  .sidebar.open{transform:translateX(0)}
  .backdrop.open{display:block}
  .resizer{display:none}
  .diff-pane{position:fixed;inset:0;width:100%;max-width:100%;z-index:30;border-left:0}
  .diff-pane.hidden{display:none}
  .pill-hide-sm{display:none}
}
</style>
</head>
<body>
<div class="app">
  <div id="backdrop" class="backdrop"></div>
  <aside id="sidebar" class="sidebar">
    <div class="sb-top">
      <div class="sb-row">
        <button id="btnAddProj" class="btn btn-primary" style="flex:1"></button>
        <button id="btnImport" class="btn" title="Import"></button>
      </div>
    </div>
    <div id="projList" class="sb-list"></div>
    <div class="sb-foot">
      <div id="engineFoot"></div>
      <div class="sb-row" style="margin-top:3px">
        <button id="btnRedetect" class="btn btn-sm" style="flex:1"></button>
        <button id="btnCliPaths" class="btn btn-sm"></button>
      </div>
    </div>
  </aside>

  <main class="center">
    <header class="topbar">
      <div class="tb-left">
        <button id="btnMenu" class="btn btn-icon mobile-only" aria-label="Menu">☰</button>
        <span id="statusDot" class="dot"></span>
        <span id="threadTitle" class="tb-title"></span>
        <span id="branchPill" class="pill pill-hide-sm" style="display:none"></span>
      </div>
      <div class="tb-right">
        <div class="dropdown">
          <button id="btnOpenIn" class="btn btn-sm" style="display:none"></button>
          <div id="openInMenu" class="dd-menu">
            <button class="dd-item" data-open="cursor">Cursor</button>
            <button class="dd-item" data-open="vscode">VS Code</button>
            <button class="dd-item" data-open="finder">Finder / Files</button>
            <button class="dd-item" data-open="terminal">Terminal</button>
          </div>
        </div>
        <button id="btnCheckpoints" class="btn btn-sm" style="display:none"></button>
        <button id="btnTermToggle" class="btn btn-sm"></button>
        <button id="btnDiffToggle" class="btn btn-sm"></button>
      </div>
    </header>

    <div id="transcript" class="transcript-wrap"></div>

    <section id="termPanel" class="term-panel">
      <div class="term-bar">
        <span><strong id="termTitle">Terminal</strong> <span id="termStatus" style="opacity:.7"></span></span>
        <div style="display:flex;gap:4px">
          <button id="btnTermReconnect" class="tkey"></button>
          <button id="btnTermClear" class="tkey">Clear</button>
          <button id="btnTermClose" class="tkey">✕</button>
        </div>
      </div>
      <div id="termScreen" class="term-screen" tabindex="0"></div>
      <div class="term-keys">
        <button class="tkey" data-k="ctrlc">Ctrl+C</button>
        <button class="tkey" data-k="ctrld">Ctrl+D</button>
        <button class="tkey" data-k="tab">Tab</button>
        <button class="tkey" data-k="esc">Esc</button>
        <button class="tkey" data-k="up">↑</button>
        <button class="tkey" data-k="down">↓</button>
        <button class="tkey" data-k="enter">Enter</button>
      </div>
    </section>

    <div id="composerWrap" class="composer" style="display:none">
      <div class="comp-controls">
        <select id="selEngine" class="sel">
          <option value="codex">Codex</option>
          <option value="claude">Claude Code</option>
          <option value="agy">Antigravity (ACP)</option>
          <option value="acp">ACP Agent</option>
        </select>
        <select id="selModel" class="sel" style="max-width:190px"></select>
        <input id="inpCustomModel" class="inp" style="width:120px;display:none" placeholder="model id" />
        <select id="selEffort" class="sel">
          <option value="">effort: auto</option>
          <option value="minimal">minimal</option>
          <option value="low">low</option>
          <option value="medium">medium</option>
          <option value="high">high</option>
          <option value="xhigh">xhigh</option>
        </select>
        <select id="selMode" class="sel">
          <option value="default"></option>
          <option value="acceptEdits"></option>
          <option value="plan"></option>
          <option value="fullAccess"></option>
        </select>
        <label class="btn btn-sm" style="cursor:pointer;margin-left:auto">
          <span>📎</span>
          <input id="imgFileInput" type="file" accept="image/*" multiple style="display:none" />
        </label>
      </div>
      <div id="imgPreview" class="comp-imgs"></div>
      <div class="comp-row">
        <textarea id="promptInput" class="ta" rows="2"></textarea>
        <button id="btnSend" class="btn btn-primary" style="height:42px;padding:0 14px"></button>
        <button id="btnStop" class="btn btn-danger" style="height:42px;padding:0 14px;display:none"></button>
      </div>
    </div>
  </main>

  <div id="resizer" class="resizer"></div>

  <aside id="diffPane" class="diff-pane hidden">
    <div class="diff-head">
      <div style="display:flex;align-items:center;gap:6px;min-width:0">
        <strong id="diffTitle" style="font-size:12px"></strong>
        <span id="aheadPill" class="pill" style="display:none"></span>
      </div>
      <div style="display:flex;gap:4px">
        <button id="btnDiffMode" class="btn btn-sm"></button>
        <button id="btnDiffRefresh" class="btn btn-sm btn-icon" title="Refresh">↻</button>
        <button id="btnDiffClose" class="btn btn-sm btn-icon mobile-only">✕</button>
      </div>
    </div>
    <div id="diffFiles" class="diff-files"></div>
    <div id="diffBody" class="diff-body"></div>
    <div id="reviewPop" class="review-pop" style="display:none">
      <div style="display:flex;justify-content:space-between;align-items:center;font-size:11px">
        <strong id="reviewLabel"></strong>
        <button id="btnReviewCancel" class="btn btn-sm btn-icon">✕</button>
      </div>
      <textarea id="reviewCommentInput" class="ta" rows="2" style="min-height:48px;font-size:12px"></textarea>
      <div style="display:flex;justify-content:flex-end;gap:5px">
        <button id="btnReviewSend" class="btn btn-sm btn-primary"></button>
      </div>
    </div>
    <div class="diff-foot">
      <input id="commitMsg" class="inp" style="width:100%;height:30px" />
      <div class="git-actions">
        <button id="btnCommit" class="btn btn-primary btn-sm" style="flex:1"></button>
        <button id="btnPush" class="btn btn-sm"></button>
        <button id="btnPr" class="btn btn-sm"></button>
      </div>
    </div>
  </aside>
</div>

<!-- Modals -->
<div id="modalBg" class="modal-bg">
  <div class="modal">
    <div class="modal-h">
      <span id="modalTitle"></span>
      <button id="modalClose" class="btn btn-sm btn-icon">✕</button>
    </div>
    <div id="modalBody" class="modal-b"></div>
    <div id="modalFoot" class="modal-f"></div>
  </div>
</div>
<div id="toast" class="toast"></div>

<script>
${WORKBENCH_APP_SCRIPT_MARKER}
(function(){
  const INITIAL_THREAD_ID = ${initThread};
  const DEFAULT_LANG = ${defLang};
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
    if (ev.source !== window.parent || ev.origin !== window.location.origin) return;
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
    es: null,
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
    const text = String(raw ?? '');
    if (/^\\s*(\\/\\/|#)/.test(text)) return '<span class="tk-cmt">' + esc(text) + '</span>';
    const tokenRe = /("(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|\`(?:\\\\.|[^\`\\\\])*\`)|\\b(const|let|var|function|return|if|else|for|while|async|await|import|export|from|type|interface|class|new|try|catch|throw|def|fn|pub|struct|enum)\\b|\\b(\\d+(?:\\.\\d+)?)\\b/g;
    let out = '';
    let last = 0;
    let m;
    while ((m = tokenRe.exec(text)) !== null) {
      if (m.index > last) out += esc(text.slice(last, m.index));
      if (m[1] !== undefined) out += '<span class="tk-str">' + esc(m[1]) + '</span>';
      else if (m[2] !== undefined) out += '<span class="tk-kw">' + esc(m[2]) + '</span>';
      else if (m[3] !== undefined) out += '<span class="tk-num">' + esc(m[3]) + '</span>';
      last = tokenRe.lastIndex;
    }
    if (last < text.length) out += esc(text.slice(last));
    return out;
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

  function renderTranscriptItemHtml(it){
    const itemAttr = ' data-item-id="' + esc(it.id || '') + '"';
    if (it.kind === 'user') {
      const imgs = (it.images || []).map((im) => im.url ? '<img src="' + esc(apiUrl(im.url)) + '" alt="" />' : '').join('');
      const cpBtn = it.checkpointId ? '<button class="cp-revert-link" data-revert-cp="' + esc(it.checkpointId) + '" title="' + esc(T('回滚到此轮之前', 'Revert before this turn')) + '">↶</button>' : '';
      return '<div class="msg-user-row"' + itemAttr + '>' + cpBtn + '<div class="msg-user">' + esc(it.text) + (imgs ? '<div class="msg-user-imgs">' + imgs + '</div>' : '') + '</div></div>';
    }
    if (it.kind === 'assistant') {
      return '<div class="msg-asst"' + itemAttr + '>' + renderMd(it.text) + '</div>';
    }
    if (it.kind === 'reasoning') {
      return '<details class="reason-box"' + itemAttr + '><summary>' + esc(T('思考过程', 'Reasoning')) + '</summary><pre>' + esc(it.text) + '</pre></details>';
    }
    if (it.kind === 'command') {
      const badge = it.exitCode !== undefined ? 'exit ' + it.exitCode : (it.status || '');
      return '<div class="card-box"' + itemAttr + '><div class="card-head"><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(it.title || it.command || 'cmd') + '</span><span style="color:var(--dim);flex-shrink:0">' + esc(badge) + '</span></div>' + (it.text ? '<pre class="card-body">' + esc(it.text) + '</pre>' : '') + '</div>';
    }
    if (it.kind === 'file_change') {
      return '<div class="file-box"' + itemAttr + '><div class="fh">' + esc(it.title || T('文件变更', 'File changes')) + '</div><div class="fb">' + esc(it.text) + '</div></div>';
    }
    if (it.kind === 'approval') {
      const pending = it.status === 'pending' && it.approvalId;
      if (it.approvalKind === 'user_input' && Array.isArray(it.questions) && it.questions.length) {
        const qs = it.questions.map((q) => {
          const opts = Array.isArray(q.options) ? q.options.map((o) => '<button type="button" class="q-opt" data-qid="' + esc(q.id) + '" data-aid="' + esc(it.approvalId) + '" data-val="' + esc(o.label) + '">' + esc(o.label) + '</button>').join('') : '';
          return '<div class="q-block"><div style="font-weight:600;font-size:12px">' + esc(q.header ? '[' + q.header + '] ' : '') + esc(q.question) + '</div>' + (opts ? '<div class="q-opts">' + opts + '</div>' : '') + (pending ? '<input class="inp" data-qinput="' + esc(it.approvalId + '::' + q.id) + '" placeholder="' + esc(T('输入回答…', 'Type answer…')) + '" />' : '<div style="font-size:11px;color:var(--muted)">' + esc((it.answers && it.answers[q.id]) || '') + '</div>') + '</div>';
        }).join('');
        return '<div class="approval-box"' + itemAttr + '><div class="approval-title">❓ ' + esc(it.title || T('需要回答', 'Input needed')) + '</div>' + qs +
          (pending ? '<div style="display:flex;gap:6px"><button class="btn btn-sm btn-green" data-submit-ui="' + esc(it.approvalId) + '">' + esc(T('提交回答', 'Submit')) + '</button><button class="btn btn-sm btn-danger" data-app="' + esc(it.approvalId) + '" data-dec="decline">' + esc(T('跳过', 'Skip')) + '</button></div>' : '') + '</div>';
      }
      return '<div class="approval-box"' + itemAttr + '><div class="approval-title">⚠ ' + esc(it.title || T('需要审批', 'Approval required')) + '</div><pre class="approval-detail">' + esc(it.text) + '</pre>' +
        (pending ? '<div style="display:flex;gap:6px;flex-wrap:wrap"><button class="btn btn-sm btn-green" data-app="' + esc(it.approvalId) + '" data-dec="accept">' + esc(T('允许一次', 'Allow once')) + '</button><button class="btn btn-sm" data-app="' + esc(it.approvalId) + '" data-dec="acceptForSession">' + esc(T('本会话允许', 'Allow session')) + '</button><button class="btn btn-sm btn-danger" data-app="' + esc(it.approvalId) + '" data-dec="decline">' + esc(T('拒绝', 'Decline')) + '</button></div>' : '<div style="font-size:11px;color:var(--muted)">' + esc(it.approvalDecision === 'decline' ? T('已拒绝', 'Declined') : T('已允许', 'Approved')) + '</div>') + '</div>';
    }
    if (it.kind === 'system') {
      return '<div class="sys-box"' + itemAttr + '>' + esc(it.text) + '</div>';
    }
    return '<div class="err-box"' + itemAttr + '>' + esc(it.text) + '</div>';
  }

  const pendingDeltaItems = new Map();
  let deltaFlushScheduled = false;

  function findTranscriptItemNode(wrap, itemId){
    const children = wrap.children;
    for (let i = children.length - 1; i >= 0; i -= 1) {
      if (children[i].getAttribute && children[i].getAttribute('data-item-id') === itemId) {
        return children[i];
      }
    }
    return null;
  }

  function patchStreamingItem(threadId, itemId){
    if (threadId !== state.activeThreadId) return;
    const t = activeThread();
    if (!t) return;
    const it = t.items.find((i) => i.id === itemId);
    if (!it) return;
    const wrap = $('transcript');
    if (wrap.querySelector('.empty')) {
      renderTranscript();
      return;
    }
    const nearBottom = wrap.scrollHeight - wrap.scrollTop - wrap.clientHeight < 140;
    const existing = findTranscriptItemNode(wrap, itemId);
    if (!existing) {
      const tmp = document.createElement('div');
      tmp.innerHTML = renderTranscriptItemHtml(it);
      if (tmp.firstElementChild) wrap.appendChild(tmp.firstElementChild);
    } else if (it.kind === 'assistant') {
      existing.innerHTML = renderMd(it.text);
    } else if (it.kind === 'reasoning') {
      const pre = existing.querySelector('pre');
      if (pre) pre.textContent = it.text || '';
      else existing.innerHTML = '<summary>' + esc(T('思考过程', 'Reasoning')) + '</summary><pre>' + esc(it.text) + '</pre>';
    } else {
      const tmp = document.createElement('div');
      tmp.innerHTML = renderTranscriptItemHtml(it);
      if (tmp.firstElementChild) existing.replaceWith(tmp.firstElementChild);
    }
    if (nearBottom) wrap.scrollTop = wrap.scrollHeight;
  }

  function scheduleDeltaPatch(threadId, itemId){
    pendingDeltaItems.set(threadId + ':' + itemId, { threadId, itemId });
    if (deltaFlushScheduled) return;
    deltaFlushScheduled = true;
    const flush = () => {
      deltaFlushScheduled = false;
      const batch = [...pendingDeltaItems.values()];
      pendingDeltaItems.clear();
      for (const entry of batch) {
        patchStreamingItem(entry.threadId, entry.itemId);
      }
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(flush);
    else setTimeout(flush, 16);
  }

  function renderTranscript(){
    pendingDeltaItems.clear();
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
    wrap.innerHTML = t.items.map(renderTranscriptItemHtml).join('');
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

  const MAX_UI_THREAD_ITEMS = 500;
  function trimThreadItems(t){
    if (t && Array.isArray(t.items) && t.items.length > MAX_UI_THREAD_ITEMS) {
      t.items.splice(0, t.items.length - MAX_UI_THREAD_ITEMS);
    }
  }

  // SSE live updates
  function startSse(){
    if (state.es) { try { state.es.close(); } catch {} state.es = null; }
    const es = new EventSource(apiUrl('/api/events'));
    state.es = es;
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
      if (d.type === 'thread_updated' && d.thread) {
        Object.assign(t, d.thread);
        trimThreadItems(t);
      } else if (d.type === 'item_upsert' && d.item) {
        const idx = t.items.findIndex((i) => i.id === d.item.id);
        if (idx >= 0) t.items[idx] = { ...t.items[idx], ...d.item };
        else { t.items.push(d.item); trimThreadItems(t); }
      } else if (d.type === 'item_delta' && d.itemId && d.delta) {
        let ex = t.items.find((i) => i.id === d.itemId);
        if (!ex) {
          ex = { id: d.itemId, kind: d.itemId.startsWith('reason-') ? 'reasoning' : 'assistant', text: '', status: 'streaming', createdAt: Date.now() };
          t.items.push(ex);
          trimThreadItems(t);
        }
        ex.text += d.delta;
        if (d.threadId === state.activeThreadId) scheduleDeltaPatch(d.threadId, d.itemId);
        return;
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
      const inp = document.querySelector('[data-qinput="' + CSS.escape(key) + '"]');
      if (inp) inp.value = optBtn.dataset.val;
      optBtn.parentElement.querySelectorAll('.q-opt').forEach((b) => b.classList.remove('sel'));
      optBtn.classList.add('sel');
      return;
    }
    const submitUi = e.target.closest('[data-submit-ui]');
    if (submitUi) {
      const aid = submitUi.dataset.submitUi;
      const answers = {};
      document.querySelectorAll('[data-qinput^="' + CSS.escape(aid) + '::"]').forEach((inp) => {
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

  // Composer & Images
  $('selEngine').onchange = () => renderModelSelect();
  $('selModel').onchange = () => { $('inpCustomModel').style.display = $('selModel').value === '__custom__' ? 'inline-block' : 'none'; };
  function chosenModel(){
    const v = $('selModel').value;
    return v === '__custom__' ? $('inpCustomModel').value.trim() : v;
  }
  function addImageFile(file){
    if (!file || !file.type.startsWith('image/')) return;
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      state.pendingImages.push({ name: file.name, mimeType: file.type, dataBase64: dataUrl, previewUrl: dataUrl });
      renderImages();
    };
    reader.readAsDataURL(file);
  }
  $('imgFileInput').onchange = (e) => { for (const f of e.target.files || []) addImageFile(f); e.target.value = ''; };
  $('promptInput').onpaste = (e) => {
    const items = e.clipboardData && e.clipboardData.items;
    if (!items) return;
    for (const it of items) { if (it.type.startsWith('image/')) addImageFile(it.getAsFile()); }
  };
  $('imgPreview').onclick = (e) => {
    const rm = e.target.closest('[data-rm-img]');
    if (rm) { state.pendingImages.splice(parseInt(rm.dataset.rmImg, 10), 1); renderImages(); }
  };

  async function sendTurn(){
    const t = activeThread();
    if (!t) return;
    const prompt = $('promptInput').value.trim();
    const images = state.pendingImages.map((i) => ({ name: i.name, mimeType: i.mimeType, dataBase64: i.dataBase64 }));
    if (!prompt && !images.length) return;
    $('promptInput').value = '';
    state.pendingImages = [];
    renderImages();
    try {
      await req('/api/threads/' + encodeURIComponent(t.id) + '/turns', {
        method: 'POST',
        body: JSON.stringify({
          prompt,
          images,
          engine: $('selEngine').value,
          model: chosenModel() || undefined,
          effort: $('selEffort').value || undefined,
          permissionMode: $('selMode').value,
        }),
      });
    } catch (err) {
      $('promptInput').value = prompt;
      toast(err.message, true);
    }
  }
  $('btnSend').onclick = () => void sendTurn();
  $('promptInput').onkeydown = (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void sendTurn(); } };
  $('btnStop').onclick = async () => {
    if (!activeThread()) return;
    try { await req('/api/threads/' + encodeURIComponent(activeThread().id) + '/interrupt', { method: 'POST' }); } catch (err) { toast(err.message, true); }
  };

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
        else if (c === 38 && codes[i+1] === 2 && i + 4 < codes.length) {
          const clampRgb = (v) => Math.max(0, Math.min(255, Number.isFinite(v) ? Math.trunc(v) : 0));
          fg = 'rgb(' + clampRgb(codes[i+2]) + ',' + clampRgb(codes[i+3]) + ',' + clampRgb(codes[i+4]) + ')';
          i += 4;
        } else if (c === 48 && codes[i+1] === 2 && i + 4 < codes.length) {
          const clampRgb = (v) => Math.max(0, Math.min(255, Number.isFinite(v) ? Math.trunc(v) : 0));
          bg = 'rgb(' + clampRgb(codes[i+2]) + ',' + clampRgb(codes[i+3]) + ',' + clampRgb(codes[i+4]) + ')';
          i += 4;
        }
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
  $('btnTermClose').onclick = () => {
    state.termOpen = false;
    $('termPanel').classList.remove('open');
    $('btnTermToggle').classList.remove('active');
    if (state.termWs) { try { state.termWs.close(); } catch {} state.termWs = null; }
  };
  window.addEventListener('pagehide', () => {
    if (state.es) { try { state.es.close(); } catch {} state.es = null; }
    if (state.termWs) { try { state.termWs.close(); } catch {} state.termWs = null; }
  });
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

  // Mobile sidebar drawer & Diff resizer
  $('btnMenu').onclick = () => { $('sidebar').classList.add('open'); $('backdrop').classList.add('open'); };
  $('backdrop').onclick = () => { $('sidebar').classList.remove('open'); $('backdrop').classList.remove('open'); };
  let resizing = false;
  $('resizer').onmousedown = () => { resizing = true; };
  window.addEventListener('mousemove', (e) => {
    if (!resizing) return;
    const w = Math.max(260, Math.min(window.innerWidth * 0.65, window.innerWidth - e.clientX));
    $('diffPane').style.width = w + 'px';
  });
  window.addEventListener('mouseup', () => { resizing = false; });

  applyI18n();
  if (INITIAL_PROMPT) $('promptInput').value = INITIAL_PROMPT;
  void refreshSnapshot();
  startSse();
})();
</script>
</body>
</html>`;
}

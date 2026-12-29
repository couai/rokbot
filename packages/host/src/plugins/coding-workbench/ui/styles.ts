export const WORKBENCH_CSS: string = `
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
`;

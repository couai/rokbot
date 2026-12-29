export const WORKBENCH_BODY: string = `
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
`;

export const LAYOUT_JS: string = `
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
`;

import test from 'node:test';
import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const codingEntry = require('../clients/desktop/coding-workbench-entry.cjs');
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function makeDom() {
  function makeEl(tag) {
    const classSet = new Set();
    const el = {
      tagName: String(tag).toUpperCase(),
      id: '',
      attrs: new Map(),
      children: [],
      value: '',
      listeners: new Map(),
      parentNode: null,
      parentElement: null,
      style: {},
      hidden: false,
      _text: '',
      get className() { return [...classSet].join(' '); },
      set className(val) {
        classSet.clear();
        for (const t of String(val || '').split(/\s+/).filter(Boolean)) classSet.add(t);
        this.attrs.set('class', [...classSet].join(' '));
      },
      classList: {
        contains: cls => classSet.has(cls),
        add: (...names) => {
          for (const n of names) if (n) classSet.add(n);
          el.attrs.set('class', [...classSet].join(' '));
        },
      },
      get previousElementSibling() {
        if (!this.parentNode) return null;
        const idx = this.parentNode.children.indexOf(this);
        return idx > 0 ? this.parentNode.children[idx - 1] : null;
      },
      get nextElementSibling() {
        if (!this.parentNode) return null;
        const idx = this.parentNode.children.indexOf(this);
        return idx >= 0 && idx + 1 < this.parentNode.children.length ? this.parentNode.children[idx + 1] : null;
      },
      get nextSibling() { return this.nextElementSibling; },
      setAttribute(k, v) {
        this.attrs.set(k, String(v));
        if (k === 'class') this.className = String(v);
        if (k === 'id') this.id = String(v);
      },
      getAttribute(k) { return this.attrs.get(k) ?? null; },
      hasAttribute(k) { return this.attrs.has(k); },
      removeAttribute(k) { this.attrs.delete(k); },
      append(...nodes) {
        for (const n of nodes) {
          if (n.parentNode) n.remove();
          n.parentNode = this;
          n.parentElement = this;
          this.children.push(n);
        }
      },
      appendChild(n) {
        if (n.parentNode) n.remove();
        n.parentNode = this;
        n.parentElement = this;
        this.children.push(n);
        return n;
      },
      replaceChildren(...nodes) {
        for (const c of this.children) { c.parentNode = null; c.parentElement = null; }
        this.children = [];
        this.append(...nodes);
      },
      insertBefore(node, ref) {
        if (node.parentNode) node.remove();
        node.parentNode = this;
        node.parentElement = this;
        if (!ref) {
          this.children.push(node);
          return node;
        }
        const idx = this.children.indexOf(ref);
        if (idx < 0) this.children.push(node);
        else this.children.splice(idx, 0, node);
        return node;
      },
      after(node) {
        if (!this.parentNode) return;
        const next = this.nextElementSibling;
        this.parentNode.insertBefore(node, next);
      },
      focus() {},
      remove() {
        if (!this.parentNode) return;
        this.parentNode.children = this.parentNode.children.filter(c => c !== this);
        this.parentNode = null;
        this.parentElement = null;
      },
      matches(sel) {
        return String(sel).split(',').some(branch => {
          const s = branch.trim();
          if (!s) return false;
          if (/^button\[aria-label="([^"]+)"\]$/.test(s)) {
            const m = /^button\[aria-label="([^"]+)"\]$/.exec(s);
            return this.tagName === 'BUTTON' && this.getAttribute('aria-label') === m[1];
          }
          if (s.startsWith('a[')) {
            const attrMatch = /^a\[([^\]]+)\]$/.exec(s);
            if (!attrMatch) return false;
            const [k, v] = attrMatch[1].split('=');
            if (this.tagName !== 'A') return false;
            return v ? this.getAttribute(k) === v.replaceAll('"', '') : this.hasAttribute(k);
          }
          if (s.startsWith('button[')) {
            const attrMatch = /^button\[([^\]]+)\]$/.exec(s);
            if (!attrMatch || this.tagName !== 'BUTTON') return false;
            return this.hasAttribute(attrMatch[1]);
          }
          const combined = /^\[([^\]]+)\]\[([^\]=]+)="([^"]+)"\]$/.exec(s);
          if (combined) {
            return this.hasAttribute(combined[1]) && this.getAttribute(combined[2]) === combined[3];
          }
          const attrMatch = /^\[([^\]=]+)(?:="([^"]*)")?\]$/.exec(s);
          if (attrMatch) {
            if (!attrMatch[2]) return this.hasAttribute(attrMatch[1]);
            return this.getAttribute(attrMatch[1]) === attrMatch[2];
          }
          if (s.startsWith('.')) return classSet.has(s.slice(1));
          if (s.startsWith('#')) return this.id === s.slice(1);
          return this.tagName === s.toUpperCase();
        });
      },
      closest(sel) {
        let cur = this;
        while (cur) {
          if (cur.matches(sel)) return cur;
          cur = cur.parentNode;
        }
        return null;
      },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
      querySelectorAll(sel) {
        const parts = sel.split(',').map(s => s.trim()).filter(Boolean);
        const out = [];
        const walk = node => {
          for (const child of node.children) {
            if (parts.some(p => child.matches(p))) out.push(child);
            walk(child);
          }
        };
        walk(this);
        return out;
      },
      addEventListener(type, fn) {
        const list = this.listeners.get(type) || [];
        list.push(fn);
        this.listeners.set(type, list);
      },
      click() {
        let prevented = false;
        let stopped = false;
        const ev = {
          target: this,
          preventDefault() { prevented = true; },
          stopPropagation() { stopped = true; },
          get defaultPrevented() { return prevented; },
        };
        for (const fn of this.listeners.get('click') || []) fn(ev);
        if (!stopped && this.parentNode) {
          let cur = this.parentNode;
          while (cur && !stopped) {
            for (const fn of cur.listeners.get('click') || []) fn(ev);
            cur = cur.parentNode;
          }
        }
      },
      dispatchEvent(ev) {
        for (const fn of this.listeners.get(ev?.type) || []) fn(ev);
      },
      get textContent() { return this.children.length ? this.children.map(c => c.textContent).join('') : this._text; },
      set textContent(v) { this.children = []; this._text = String(v ?? ''); },
      set innerHTML(v) {
        this.children = [];
        if (String(v).includes('<svg')) this.appendChild(makeEl('svg'));
      },
      get href() { return this.getAttribute('href') || ''; },
      set href(v) { this.setAttribute('href', String(v)); },
    };
    return el;
  }

  const rootDoc = makeEl('html');
  const head = makeEl('head');
  const body = makeEl('body');
  const sidebarActions = makeEl('div');
  sidebarActions.className = 'sand-agents-sidebar__new-actions';
  const newBotBtn = makeEl('button');
  newBotBtn.className = 'sand-icon-btn';
  newBotBtn.setAttribute('aria-label', '新建 Bot');
  const groupBtn = makeEl('button');
  groupBtn.className = 'sand-icon-btn';
  groupBtn.setAttribute('data-rokbot-group-create', '1');
  sidebarActions.append(newBotBtn, groupBtn);

  const transcript = makeEl('div');
  transcript.className = 'sand-virtual-transcript';
  body.append(sidebarActions, transcript);
  rootDoc.append(head, body);

  return {
    rootDoc,
    sidebarActions,
    newBotBtn,
    groupBtn,
    transcript,
    makeEl,
    doc: {
      documentElement: rootDoc,
      head,
      body,
      createElement: tag => makeEl(tag),
      getElementById: id => rootDoc.querySelector(`#${id}`),
      querySelector: sel => rootDoc.querySelector(sel),
      querySelectorAll: sel => rootDoc.querySelectorAll(sel),
    },
  };
}

test('parseCodingWorkbenchUrl parses valid coding-agents workbench URLs and rejects invalid ones', () => {
  const ok = codingEntry.parseCodingWorkbenchUrl('https://prokbot.cosfoc.com/plugin-ui/coding-agents/?session=s-1&machine=mac-1&engine=claude');
  assert.deepEqual(ok, {
    pluginId: 'coding-agents',
    sessionId: 's-1',
    machineId: 'mac-1',
    engine: 'claude',
    href: 'https://prokbot.cosfoc.com/plugin-ui/coding-agents/?session=s-1&machine=mac-1&engine=claude',
  });

  const rel = codingEntry.parseCodingWorkbenchUrl('/plugin-ui/coding-agents/?session=s-2', 'http://127.0.0.1:18080');
  assert.equal(rel.sessionId, 's-2');
  assert.equal(codingEntry.parseCodingWorkbenchUrl('https://evil.example/other'), null);
  assert.equal(codingEntry.parseCodingWorkbenchUrl('javascript:alert(1)'), null);
  assert.equal(codingEntry.parseCodingWorkbenchUrl('https://user:pass@prokbot.cosfoc.com/plugin-ui/coding-agents/'), null);
});

test('coding-workbench-entry leaves sidebar toolbar untouched and renders interactive hydrated chat task cards', async () => {
  const { sidebarActions, newBotBtn, groupBtn, transcript, makeEl, doc } = makeDom();
  const opened = [];
  let statusCb = null;
  let hydratedStatus = 'needs_approval';

  const ui = codingEntry.installCodingWorkbenchEntry({
    document: doc,
    window: { location: { origin: 'https://prokbot.cosfoc.com' } },
    locale: 'zh-CN',
    openWorkbench: opts => { opened.push(opts); },
    getPlugins: async () => ({
      plugins: [{ id: 'coding-agents', enabled: true, status: { activeSessionCount: 1, needsApprovalCount: 1 } }],
    }),
    getSession: async ({ machineId, sessionId }) => ({
      session: {
        id: sessionId,
        machineId,
        engine: 'claude',
        status: hydratedStatus,
        title: 'Refactor auth middleware',
        cwd: '/Users/alice/repo',
        worktreeBranch: 'feat/auth-cleanup',
        pendingApproval: hydratedStatus === 'needs_approval' ? { title: 'Run npm test' } : null,
      },
    }),
    onPluginsChanged: cb => { statusCb = cb; return () => {}; },
  });

  await new Promise(resolve => setImmediate(resolve));

  // Sidebar ordering remains strictly [New Bot, New Group] with zero extra coding button
  assert.equal(sidebarActions.children.length, 2);
  assert.equal(groupBtn.previousElementSibling, newBotBtn);
  assert.equal(sidebarActions.querySelector('[data-rokbot-coding-entry]'), null);

  // Add a message containing a deep link + duplicate link inside React's markdown wrapper
  const msgRow = makeEl('div');
  msgRow.className = 'sand-transcript-row';
  const mdWrapper = makeEl('div');
  mdWrapper.className = 'sand-markdown';
  const p1 = makeEl('p');
  const link1 = makeEl('a');
  link1.setAttribute('href', 'https://prokbot.cosfoc.com/plugin-ui/coding-agents/?session=sess-42&machine=mac-9&engine=claude');
  link1.textContent = '打开编码工作台';
  p1.append(link1);
  const p2 = makeEl('p');
  const link2 = makeEl('a');
  link2.setAttribute('href', 'https://prokbot.cosfoc.com/plugin-ui/coding-agents/?session=sess-42&machine=mac-9&engine=claude');
  link2.textContent = '再次打开';
  p2.append(link2);
  mdWrapper.append(p1, p2);
  msgRow.append(mdWrapper);
  transcript.append(msgRow);

  ui.sync();
  await new Promise(resolve => setImmediate(resolve));

  // React's markdown wrapper children remain strictly untouched; tray sits at tail of msgRow
  assert.equal(mdWrapper.children.length, 2);
  const tray = msgRow.querySelector('[data-rokbot-coding-cards="1"]');
  assert.ok(tray, 'private card tray should mount at tail of message row');
  assert.equal(tray.parentElement, msgRow);
  const cards = tray.querySelectorAll('[data-rokbot-coding-card="1"]');
  assert.equal(cards.length, 1, 'duplicate session links in same message render one task card');
  const card = cards[0];
  assert.ok(card.textContent.includes('Claude Code'));
  assert.ok(card.textContent.includes('待审批'));
  assert.ok(card.textContent.includes('Refactor auth middleware'));
  assert.ok(card.textContent.includes('feat/auth-cleanup'));
  assert.ok(card.textContent.includes('Run npm test'));
  assert.ok(card.textContent.includes('立即审批'));

  // Clicking the card CTA or original link opens the specific session
  card.querySelector('.rokbot-coding-card__cta').click();
  link1.click();
  assert.deepEqual(opened.slice(-2), [
    { sessionId: 'sess-42', machineId: 'mac-9' },
    { sessionId: 'sess-42', machineId: 'mac-9' },
  ]);

  // Live plugin push invalidates session cache and refreshes card state
  hydratedStatus = 'completed';
  statusCb?.({
    plugins: [{ id: 'coding-agents', enabled: true, status: { activeSessionCount: 0, needsApprovalCount: 0 } }],
  });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(card.textContent.includes('已完成'));

  // Orphan cleanup when all workbench links in message row are removed
  p1.remove();
  ui.sync();
  assert.equal(msgRow.querySelectorAll('[data-rokbot-coding-card="1"]').length, 1);
  p2.remove();
  ui.sync();
  assert.equal(msgRow.querySelector('[data-rokbot-coding-cards="1"]'), null);
  assert.equal(msgRow.querySelectorAll('[data-rokbot-coding-card="1"]').length, 0);

  ui.destroy();
  assert.equal(sidebarActions.children.length, 2);
});

test('coding-workbench-entry-loader wires context-isolated IPC channels directly', async () => {
  const invoked = [];
  const listeners = new Map();
  let capturedOpts = null;

  const fakeElectron = {
    ipcRenderer: {
      sendSync: channel => (channel === 'rokbot-local:locale' ? 'zh-CN' : ''),
      invoke: (channel, payload) => {
        invoked.push([channel, payload]);
        return Promise.resolve({ ok: true });
      },
      on: (channel, fn) => { listeners.set(channel, fn); },
      removeListener: (channel, fn) => {
        if (listeners.get(channel) === fn) listeners.delete(channel);
      },
    },
  };
  const fakeEntryMod = {
    installCodingWorkbenchEntry: opts => {
      capturedOpts = opts;
      return { setLocale() {}, destroy() {} };
    },
  };

  const origLoad = Module._load;
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const loaderPath = require.resolve(path.join(repoRoot, 'mac/clients/desktop/coding-workbench-entry-loader.cjs'));
  delete require.cache[loaderPath];

  globalThis.document = { readyState: 'complete' };
  globalThis.window = { top: null };
  globalThis.window.top = globalThis.window;

  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return fakeElectron;
    if (request === './coding-workbench-entry.cjs') return fakeEntryMod;
    return origLoad.call(this, request, parent, isMain);
  };
  try {
    require(loaderPath);
  } finally {
    Module._load = origLoad;
    delete require.cache[loaderPath];
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
  }

  assert.ok(capturedOpts);
  await capturedOpts.openWorkbench({ sessionId: 's-9', machineId: 'mac-2' });
  await capturedOpts.getPlugins();
  await capturedOpts.getSession({ machineId: 'mac-2', sessionId: 's-9' });
  await capturedOpts.sendCommand({ machineId: 'mac-2', command: 'sessions.approve', args: { sessionId: 's-9', decision: 'allow' } });

  let pushed = null;
  const off = capturedOpts.onPluginsChanged(s => { pushed = s; });
  listeners.get('rokbot-local:plugins-changed')?.(null, { plugins: [{ id: 'coding-agents' }] });
  assert.deepEqual(pushed, { plugins: [{ id: 'coding-agents' }] });
  off();

  assert.deepEqual(invoked, [
    ['rokbot-local:plugin-open-ui', { pluginId: 'coding-agents', sessionId: 's-9', machineId: 'mac-2' }],
    ['rokbot-local:plugins-list', undefined],
    ['rokbot-local:plugin-command', { machineId: 'mac-2', pluginId: 'coding-agents', command: 'sessions.get', args: { sessionId: 's-9' } }],
    ['rokbot-local:plugin-command', { machineId: 'mac-2', pluginId: 'coding-agents', command: 'sessions.approve', args: { sessionId: 's-9', decision: 'allow' } }],
  ]);
});

test('coding-workbench-entry expands in-page floating session drawer when sendCommand is wired without leaving chat', async () => {
  const { transcript, makeEl, doc } = makeDom();
  const openedExternal = [];
  const commands = [];

  const mockSession = {
    id: 'sess-drawer-1',
    machineId: 'mac-1',
    engine: 'claude',
    status: 'needs_approval',
    title: 'Polish Orca drawer UX',
    cwd: '/Users/alice/workspace/rokbot',
    repoName: 'rokbot',
    worktreeBranch: 'feat/inpage-drawer',
    diffSummary: { additions: 5, deletions: 1 },
    pendingApproval: { id: 'appr-1', title: 'Run npm test', command: 'npm test' },
    timeline: [
      { id: 'u1', type: 'user_message', text: 'Inspect chat card drawer' },
      { id: 't1', type: 'tool_call', toolName: 'Read', title: 'coding-workbench-entry.cjs', status: 'completed', input: { path: 'coding-workbench-entry.cjs' } },
      { id: 'a1', type: 'assistant_message', engine: 'claude', text: 'Ready to inspect changes.' },
    ],
  };

  const mockDiff = {
    isGit: true,
    files: [
      {
        path: 'src/math.mjs',
        status: 'M',
        staged: false,
        unstaged: true,
        additions: 5,
        deletions: 1,
        diff: '@@ -1,2 +1,3 @@\n export const a = 1;\n+export const b = 2;\n',
      },
    ],
  };

  const mockTerm = {
    running: false,
    entries: [{ kind: 'command', text: 'git status' }, { kind: 'stdout', text: 'On branch feat/inpage-drawer\n' }],
    history: ['git status'],
  };

  const ui = codingEntry.installCodingWorkbenchEntry({
    document: doc,
    window: { location: { origin: 'https://prokbot.cosfoc.com' } },
    locale: 'zh-CN',
    openWorkbench: opts => { openedExternal.push(opts); },
    getSession: async () => ({ session: mockSession, diff: mockDiff }),
    sendCommand: async ({ machineId, command, args }) => {
      commands.push({ machineId, command, args });
      if (command === 'sessions.get') return { session: mockSession, diff: mockDiff };
      if (command === 'sessions.diff') return mockDiff;
      if (command === 'terminal.state' || command === 'terminal.exec') return mockTerm;
      if (command === 'sessions.approve') {
        mockSession.status = 'completed';
        mockSession.pendingApproval = null;
        return { session: mockSession };
      }
      if (command === 'sessions.send') return { session: mockSession };
      return {};
    },
  });

  const msgRow = makeEl('div');
  msgRow.className = 'sand-transcript-row';
  const link = makeEl('a');
  link.setAttribute('href', 'https://prokbot.cosfoc.com/plugin-ui/coding-agents/?session=sess-drawer-1&machine=mac-1');
  link.textContent = '查看工作台';
  msgRow.append(link);
  transcript.append(msgRow);

  try {
    ui.sync();
    await new Promise(resolve => setImmediate(resolve));

    const card = msgRow.querySelector('[data-rokbot-coding-card="1"]');
    assert.ok(card);
    card.click();
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));

    // Should open drawer in-page WITHOUT leaving main chat or invoking openWorkbench
    assert.equal(openedExternal.length, 0);
    const backdrop = doc.querySelector('[data-rokbot-coding-drawer="1"]');
    assert.ok(backdrop && !backdrop.hidden);
    const dialog = backdrop.querySelector('[role="dialog"]');
    assert.ok(dialog);
    assert.ok(dialog.textContent.includes('Polish Orca drawer UX'));
    assert.ok(dialog.textContent.includes('Inspect chat card drawer'));
    assert.ok(dialog.textContent.includes('Run npm test'));

    // Approve pending action inline inside drawer
    const approveBtn = dialog.querySelectorAll('button').find(b => b.textContent === '批准一次');
    assert.ok(approveBtn);
    approveBtn.click();
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(commands.some(c => c.command === 'sessions.approve' && c.args.decision === 'allow'));

    // Submit follow-up prompt inline inside drawer composer
    const ta = dialog.querySelector('textarea');
    ta.value = 'Please add one more edge test';
    ta.dispatchEvent({ type: 'input' });
    const composerForm = dialog.querySelector('form');
    composerForm.dispatchEvent({ type: 'submit', preventDefault() {} });
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(commands.some(c => c.command === 'sessions.send' && c.args.prompt === 'Please add one more edge test'));

    // Switch to Diff tab, add an inline review note, and verify UI switches cleanly
    const diffTab = dialog.querySelector('[data-drawer-tab="diff"]');
    diffTab.click();
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(dialog.textContent.includes('src/math.mjs'));
    const plusBtn = dialog.querySelector('.rokbot-cdrawer__cmt-btn');
    assert.ok(plusBtn);
    plusBtn.click();
    const cmtEditor = dialog.querySelector('.rokbot-cdrawer__cmt-editor');
    const cmtTa = cmtEditor?.querySelector('textarea');
    assert.ok(cmtTa);
    cmtTa.value = 'Keep exported symbol clean';
    const saveCmtBtn = cmtEditor.querySelectorAll('button').find(b => b.textContent === '保存批注');
    saveCmtBtn.click();
    assert.ok(dialog.textContent.includes('已有 1 条行级批注待发送'));

    // Switch to Terminal tab
    const termTab = dialog.querySelector('[data-drawer-tab="terminal"]');
    termTab.click();
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(dialog.textContent.includes('On branch feat/inpage-drawer'));

    // Optional pop-out still delegates to openWorkbench if explicitly clicked
    const popoutBtn = dialog.querySelector('button[aria-label="在独立工作台窗口打开"]');
    popoutBtn.click();
    assert.deepEqual(openedExternal, [{ sessionId: 'sess-drawer-1', machineId: 'mac-1' }]);

    // Closing drawer hides it cleanly
    const closeBtn = dialog.querySelector('button[aria-label="关闭"]');
    closeBtn.click();
    assert.equal(backdrop.hidden, true);
  } finally {
    ui.destroy();
  }
});


test('coding-workbench-entry drawer uses custom pickers with zero <select> elements', async () => {
  const { transcript, makeEl, doc } = makeDom();
  const mockSession = {
    id: 'sess-noselect',
    machineId: 'mac-1',
    engine: 'antigravity',
    status: 'idle',
    title: 'Zero Native Select Check',
    cwd: '/tmp/proj',
    timeline: [],
  };
  const ui = codingEntry.installCodingWorkbenchEntry({
    document: doc,
    window: { location: { origin: 'https://prokbot.cosfoc.com' } },
    locale: 'zh-CN',
    openWorkbench: () => {},
    getSession: async () => ({ session: mockSession, diff: { files: [] } }),
    sendCommand: async () => ({ session: mockSession, files: [] }),
  });
  try {
    const msgRow = makeEl('div');
    msgRow.className = 'sand-transcript-row';
    const link = makeEl('a');
    link.setAttribute('href', 'https://prokbot.cosfoc.com/plugin-ui/coding-agents/?session=sess-noselect&machine=mac-1');
    link.textContent = '查看工作台';
    msgRow.appendChild(link);
    transcript.appendChild(msgRow);
    ui.sync();
    await new Promise(resolve => setImmediate(resolve));
    const card = msgRow.querySelector('[data-rokbot-coding-card="1"]');
    assert.ok(card);
    card.click();
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    const dialog = doc.body.querySelector('[role="dialog"]');
    assert.ok(dialog);
    assert.equal(dialog.querySelectorAll('select').length, 0, 'Drawer must contain zero native <select> elements');
  } finally {
    ui.destroy();
  }
});


test('coding-workbench-entry leaves chat composer "+" native and provides @ plugin mention popup with atomic delete', async () => {
  const { makeEl, doc } = makeDom();
  const captureClickListeners = [];
  doc.addEventListener = (type, fn, capture) => {
    if (type === 'click' && capture) captureClickListeners.push(fn);
  };
  doc.removeEventListener = (type, fn, capture) => {
    if (type === 'click' && capture) {
      const idx = captureClickListeners.indexOf(fn);
      if (idx >= 0) captureClickListeners.splice(idx, 1);
    }
  };

  const form = makeEl('form');
  form.className = 'sand-prompt-form';
  const attachBtn = makeEl('button');
  attachBtn.className = 'sand-prompt-attach';
  attachBtn.setAttribute('aria-label', '添加附件');
  let nativePickerOpens = 0;
  attachBtn.click = () => {
    const ev = {
      target: attachBtn,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() {},
      stopImmediatePropagation() {},
    };
    for (const fn of [...captureClickListeners]) fn(ev);
    if (!ev.defaultPrevented) nativePickerOpens += 1;
  };
  const composerTa = makeEl('textarea');
  composerTa.value = 'Check ';
  composerTa.selectionStart = composerTa.value.length;
  composerTa.selectionEnd = composerTa.value.length;
  composerTa.setSelectionRange = (s, e) => {
    composerTa.selectionStart = s;
    composerTa.selectionEnd = e;
  };
  form.append(attachBtn, composerTa);
  doc.body.appendChild(form);

  for (const node of [form, attachBtn, composerTa]) {
    const prevMatches = node.matches.bind(node);
    node.matches = sel => {
      for (const s of String(sel).split(',').map(x => x.trim())) {
        if (s === '.sand-prompt-form' && node.classList.contains('sand-prompt-form')) return true;
        if (s === '.sand-prompt-attach' && node.classList.contains('sand-prompt-attach')) return true;
        if (s === 'textarea' && node.tagName === 'TEXTAREA') return true;
        if (s === 'button' && node.tagName === 'BUTTON') return true;
      }
      return prevMatches(sel);
    };
  }

  const findButtons = root => {
    const out = [];
    const walk = n => {
      if (!n) return;
      if (n.tagName === 'BUTTON') out.push(n);
      for (const c of n.children || []) walk(c);
    };
    walk(root);
    return out;
  };

  const openedUi = [];
  const ui = codingEntry.installCodingWorkbenchEntry({
    document: doc,
    window: { location: { origin: 'https://prokbot.cosfoc.com' } },
    locale: 'zh-CN',
    openWorkbench: opts => openedUi.push(['workbench', opts]),
    openPluginUi: (id, opts) => openedUi.push([id, opts]),
    getPlugins: async () => ({
      machines: [{
        machineId: 'mac-plus-1',
        plugins: [
          { id: 'coding-agents', name: 'Coding Agents', enabled: true, hasUi: true },
          { id: 'hello-world', name: { zh: 'Hello 示例插件', en: 'Hello' }, description: 'Starter', enabled: true, hasUi: true },
        ],
      }],
    }),
    listAgents: async () => [
      { id: 'bot-1', name: '反重力', avatarColor: '#22c55e' },
      { id: 'grp-1', name: 'DevGroup', kind: 'group' },
    ],
  });
  await new Promise(resolve => setImmediate(resolve));

  try {
    // 1. Clicking "+" passes straight through to native Sand UI (zero interception / zero injected plus menu)
    attachBtn.click();
    assert.equal(nativePickerOpens, 1);
    assert.equal(doc.body.querySelector('[data-rokbot-composer-plus-menu="1"]'), null);
    assert.equal(doc.body.querySelector('[data-rokbot-native-plus-plugins="1"]'), null);

    // 2. Typing "@" opens floating mention picker showing BOTH Bots and Plugins WITHOUT Marketplace/attach rows
    composerTa.value = 'Check @';
    composerTa.setSelectionRange(composerTa.value.length, composerTa.value.length);
    composerTa.dispatchEvent({ type: 'input', bubbles: true });
    await new Promise(resolve => setImmediate(resolve));
    const menu = doc.body.querySelector('[data-rokbot-mention-menu="1"]');
    assert.ok(menu, '@ mention picker must open when typing @');
    assert.ok(menu.textContent.includes('机器人'));
    assert.ok(menu.textContent.includes('反重力'));
    assert.ok(!menu.textContent.includes('DevGroup'), 'Group chats must not appear in @ bot list');
    assert.ok(menu.textContent.includes('插件'));
    assert.ok(menu.textContent.includes('编码工作台'));
    assert.ok(menu.textContent.includes('Hello 示例插件'));
    assert.ok(!menu.textContent.includes('插件市场'), '@ menu must NOT contain Marketplace');
    assert.ok(!menu.textContent.includes('照片或文件'), '@ menu must NOT contain attachment items');

    // 2a. Filtering "@反重力" narrows to Bot row and inserts plain @反重力 (no plugin pill strip)
    composerTa.value = 'Ask @反';
    composerTa.setSelectionRange(composerTa.value.length, composerTa.value.length);
    composerTa.dispatchEvent({ type: 'input', bubbles: true });
    const botMenu = doc.body.querySelector('[data-rokbot-mention-menu="1"]');
    assert.ok(botMenu);
    const botBtn = findButtons(botMenu).find(b => b.textContent.includes('反重力') && b.getAttribute('role') === 'option');
    assert.ok(botBtn);
    botBtn.click();
    assert.equal(composerTa.value, 'Ask @反重力 ');
    assert.equal(form.querySelector('[data-rokbot-composer-mentions="1"]'), null);

    // Reset back to "Check " before testing @plugin selection & atomic backspace
    composerTa.value = 'Check @hello';
    composerTa.setSelectionRange(composerTa.value.length, composerTa.value.length);
    composerTa.dispatchEvent({ type: 'input', bubbles: true });
    const menuFiltered = doc.body.querySelector('[data-rokbot-mention-menu="1"]');
    assert.ok(menuFiltered);
    assert.ok(!menuFiltered.textContent.includes('编码工作台'));
    const helloOpt = findButtons(menuFiltered).find(b => b.textContent.includes('Hello 示例插件') && b.getAttribute('role') === 'option');
    assert.ok(helloOpt);
    helloOpt.click();
    assert.equal(composerTa.value, 'Check @Hello 示例插件 ');
    assert.ok(!composerTa.value.includes('[@'), 'Must never insert raw [@...] code into composer');
    assert.equal(doc.body.querySelector('[data-rokbot-mention-menu="1"]'), null);

    // 3. Clicking the @plugin hyperlink opens plugin detail card
    const mentionStrip = form.querySelector('[data-rokbot-composer-mentions="1"]');
    assert.ok(mentionStrip, 'Must render composer mention strip');
    const mentionPill = mentionStrip.querySelector('[data-rokbot-plugin-mention="hello-world"]');
    assert.ok(mentionPill, 'Must render clickable @plugin hyperlink in composer');
    mentionPill.click();
    const detailCard = doc.body.querySelector('[data-rokbot-plugin-detail-card="1"]');
    assert.ok(detailCard, 'Clicking @plugin hyperlink must open plugin detail card');
    assert.ok(detailCard.textContent.includes('Starter'));
    detailCard.querySelector('[data-rokbot-pdetail-close="1"]')?.click();
    assert.equal(doc.body.querySelector('[data-rokbot-plugin-detail-card="1"]'), null);

    // 4. Single Backspace after "@Hello 示例插件 " atomically removes the entire mention block
    let bsPrevented = false;
    composerTa.setSelectionRange(composerTa.value.length, composerTa.value.length);
    composerTa.dispatchEvent({
      type: 'keydown',
      key: 'Backspace',
      preventDefault() { bsPrevented = true; },
    });
    assert.equal(bsPrevented, true, 'Backspace right after @plugin must trigger atomic whole-block deletion');
    assert.equal(composerTa.value, 'Check ');
    assert.equal(form.querySelector('[data-rokbot-composer-mentions="1"]'), null);

    // 5. Re-open @ picker and click "工作台" pill for coding-agents
    composerTa.value = '@';
    composerTa.setSelectionRange(1, 1);
    composerTa.dispatchEvent({ type: 'input', bubbles: true });
    const menu2 = doc.body.querySelector('[data-rokbot-mention-menu="1"]');
    const wbPill = findButtons(menu2).find(b => b.textContent === '工作台');
    assert.ok(wbPill);
    wbPill.click();
    assert.equal(openedUi[0][0], 'workbench');
  } finally {
    ui.destroy();
  }
});

test('coding-workbench-entry leaves native @ picker untouched when zero plugins are enabled', async () => {
  const { makeEl, doc } = makeDom();
  const form = makeEl('form');
  form.className = 'sand-prompt-form';
  const composerTa = makeEl('textarea');
  composerTa.value = '@';
  composerTa.selectionStart = 1;
  composerTa.selectionEnd = 1;
  form.append(composerTa);
  doc.body.appendChild(form);
  for (const node of [form, composerTa]) {
    const prevMatches = node.matches.bind(node);
    node.matches = sel => {
      for (const s of String(sel).split(',').map(x => x.trim())) {
        if (s === '.sand-prompt-form' && node.classList.contains('sand-prompt-form')) return true;
        if (s === 'textarea' && node.tagName === 'TEXTAREA') return true;
      }
      return prevMatches(sel);
    };
  }

  const ui = codingEntry.installCodingWorkbenchEntry({
    document: doc,
    window: { location: { origin: 'https://prokbot.cosfoc.com' } },
    locale: 'zh-CN',
    openWorkbench: () => {},
    getPlugins: async () => ({
      machines: [{
        machineId: 'mac-plus-1',
        plugins: [
          { id: 'coding-agents', name: 'Coding Agents', enabled: false, hasUi: true },
        ],
      }],
    }),
    listAgents: async () => [{ id: 'bot-1', name: '反重力' }],
  });
  await new Promise(resolve => setImmediate(resolve));
  try {
    composerTa.dispatchEvent({ type: 'input', bubbles: true });
    assert.equal(doc.body.querySelector('[data-rokbot-mention-menu="1"]'), null, 'Must stay closed so native @bot picker handles @');
  } finally {
    ui.destroy();
  }
});

test('coding-workbench-entry scopes group @ mentions with @everyone and derives varied bot colors', async () => {
  const { makeEl, doc } = makeDom();
  const form = makeEl('form');
  form.className = 'sand-prompt-form';
  const composerTa = makeEl('textarea');
  composerTa.placeholder = '向群聊提问';
  composerTa.value = '@';
  composerTa.selectionStart = 1;
  composerTa.selectionEnd = 1;
  composerTa.getBoundingClientRect = () => ({ left: 40, top: 600, right: 500, bottom: 644, width: 460, height: 44 });
  form.append(composerTa);
  doc.body.appendChild(form);
  for (const node of [form, composerTa]) {
    const prevMatches = node.matches.bind(node);
    node.matches = sel => {
      for (const s of String(sel).split(',').map(x => x.trim())) {
        if (s === '.sand-prompt-form' && node.classList.contains('sand-prompt-form')) return true;
        if (s === 'textarea' && node.tagName === 'TEXTAREA') return true;
      }
      return prevMatches(sel);
    };
  }

  const walk = (root, pred) => {
    const res = [];
    const visit = n => {
      if (!n || typeof n !== 'object') return;
      if (pred(n)) res.push(n);
      for (const c of n.children || []) visit(c);
    };
    visit(root);
    return res;
  };

  const ui = codingEntry.installCodingWorkbenchEntry({
    document: doc,
    window: { location: { origin: 'https://prokbot.cosfoc.com', pathname: '/agents/grp-1', hash: '' } },
    locale: 'zh-CN',
    openWorkbench: () => {},
    getPlugins: async () => ({
      machines: [{
        machineId: 'mac-plus-1',
        plugins: [
          { id: 'coding-agents', name: 'Coding Agents', enabled: true, hasUi: true },
        ],
      }],
    }),
    listAgents: async () => [
      { id: 'grp-1', name: '赚钱小组', isGroup: true, memberAgentIds: ['bot-a', 'bot-b'] },
      { id: 'bot-a', name: '赚米', avatarUrl: '/avatars/bot-a?v=2' },
      { id: 'bot-b', name: '选题雷达' },
      { id: 'bot-other', name: '无关Bot' },
    ],
  });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  try {
    composerTa.dispatchEvent({ type: 'input', bubbles: true });
    const menu = doc.body.querySelector('[data-rokbot-mention-menu="1"]');
    assert.ok(menu, 'group mention menu renders');
    const rowEveryone = walk(menu, n => n.getAttribute?.('data-rokbot-mention-bot') === 'everyone')[0];
    const rowA = walk(menu, n => n.getAttribute?.('data-rokbot-mention-bot') === 'bot-a')[0];
    const rowB = walk(menu, n => n.getAttribute?.('data-rokbot-mention-bot') === 'bot-b')[0];
    const rowOther = walk(menu, n => n.getAttribute?.('data-rokbot-mention-bot') === 'bot-other')[0];
    assert.ok(rowEveryone, 'group mention menu includes everyone');
    assert.ok(rowA, 'includes group member bot-a');
    assert.ok(rowB, 'includes group member bot-b');
    assert.equal(rowOther, undefined, 'excludes non-member bot-other');
    const avatarImg = walk(rowA, n => n.tagName === 'IMG')[0];
    assert.ok(avatarImg && String(avatarImg.src).endsWith('/avatars/bot-a?v=2'), 'renders slim /avatars/:id image');
    const dotB = walk(rowB, n => String(n.className || '').includes('rokbot-cplus-menu__dot'))[0];
    assert.ok(dotB && dotB.style?.backgroundColor && dotB.style.backgroundColor !== '#3b82f6', 'derives RokBot hue instead of flat #3b82f6');
  } finally {
    ui.destroy();
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import Module, { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const pluginSettings = require('../clients/desktop/plugin-settings.cjs');
const settingsNav = require('../clients/desktop/settings-nav.cjs');
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function makeFakeDom() {
  function makeEl(tag) {
    const classSet = new Set();
    const el = {
      tagName: String(tag).toUpperCase(),
      id: '',
      attrs: new Map(),
      children: [],
      listeners: new Map(),
      parentNode: null,
      parentElement: null,
      style: {},
      dataset: {},
      hidden: false,
      _text: '',
      checked: false,
      disabled: false,
      type: '',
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
        remove: (...names) => {
          for (const n of names) classSet.delete(n);
          el.attrs.set('class', [...classSet].join(' '));
        },
      },
      get firstElementChild() { return this.children[0] || null; },
      get isConnected() {
        let cur = this;
        while (cur) {
          if (cur === rootDoc) return true;
          cur = cur.parentNode;
        }
        return false;
      },
      setAttribute(k, v) {
        this.attrs.set(k, String(v));
        if (k === 'class') this.className = String(v);
        if (k === 'id') this.id = String(v);
      },
      getAttribute(k) { return this.attrs.get(k) ?? null; },
      hasAttribute(k) { return this.attrs.has(k); },
      removeAttribute(k) {
        this.attrs.delete(k);
        if (k === 'class') classSet.clear();
      },
      cloneNode(deep = true) {
        const copy = makeEl(this.tagName);
        copy.className = this.className;
        for (const [k, v] of this.attrs.entries()) {
          if (k !== 'id') copy.attrs.set(k, v);
        }
        if (deep) {
          for (const child of this.children) copy.appendChild(child.cloneNode(true));
          copy._text = this._text;
        }
        return copy;
      },
      prepend(...nodes) {
        for (const n of [...nodes].reverse()) {
          if (n.parentNode) n.remove();
          n.parentNode = this;
          n.parentElement = this;
          this.children.unshift(n);
        }
      },
      after(...nodes) {
        if (!this.parentNode) return;
        const idx = this.parentNode.children.indexOf(this);
        if (idx < 0) return;
        const arr = [...nodes];
        for (const n of arr) {
          if (n.parentNode) n.remove();
          n.parentNode = this.parentNode;
          n.parentElement = this.parentNode;
        }
        this.parentNode.children.splice(idx + 1, 0, ...arr);
      },
      append(...nodes) {
        for (const n of nodes) {
          if (n.parentNode) n.remove();
          n.parentNode = this;
          n.parentElement = this;
          this.children.push(n);
        }
      },
      replaceChildren(...nodes) {
        for (const c of this.children) { c.parentNode = null; c.parentElement = null; }
        this.children = [];
        this.append(...nodes);
      },
      appendChild(n) {
        if (n.parentNode) n.remove();
        n.parentNode = this;
        n.parentElement = this;
        this.children.push(n);
        return n;
      },
      remove() {
        if (!this.parentNode) return;
        this.parentNode.children = this.parentNode.children.filter(c => c !== this);
        this.parentNode = null;
        this.parentElement = null;
      },
      contains(target) {
        if (target === this) return true;
        return this.children.some(c => c.contains(target));
      },
      matches(sel) {
        return String(sel).split(',').some(branch => {
          const s = branch.trim();
          if (!s) return false;
          if (s.startsWith('.')) return classSet.has(s.slice(1));
          if (s.startsWith('#')) return this.id === s.slice(1);
          const attrMatch = /^\[([^\]=]+)(?:="([^"]*)")?\]$/.exec(s);
          if (attrMatch) {
            if (!attrMatch[2]) return this.hasAttribute(attrMatch[1]);
            return this.getAttribute(attrMatch[1]) === attrMatch[2];
          }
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
        for (const fn of this.listeners.get('click') || []) fn({ target: this });
        let cur = this;
        while (cur) {
          for (const fn of cur.listeners.get('click') || []) {
            if (cur !== this) fn({ target: this });
          }
          cur = cur.parentNode;
        }
        for (const fn of docListeners.get('click') || []) fn({ target: this });
      },
      get textContent() { return this.children.length ? this.children.map(c => c.textContent).join('') : this._text; },
      set textContent(v) { this.children = []; this._text = String(v ?? ''); },
      set innerHTML(v) {
        this.children = [];
        if (String(v).includes('<svg')) {
          this.appendChild(makeEl('svg'));
        }
      },
      get firstChild() { return this.children[0] || null; },
    };
    return el;
  }

  const docListeners = new Map();
  const rootDoc = makeEl('html');
  const head = makeEl('head');
  const layout = makeEl('div');
  layout.className = 'sand-settings-layout';
  const nav = makeEl('nav');
  nav.className = 'sand-settings-nav';

  const generalBtn = makeEl('button');
  generalBtn.className = 'sand-settings-nav__item';
  generalBtn.setAttribute('aria-controls', 'sand-settings-panel-general');
  generalBtn.textContent = 'General';

  const computerBtn = makeEl('button');
  computerBtn.className = 'sand-settings-nav__item';
  computerBtn.setAttribute('aria-controls', 'sand-settings-panel-computer');
  computerBtn.setAttribute('aria-current', 'page');
  computerBtn.setAttribute('data-active', 'true');
  computerBtn.textContent = 'Computer';

  nav.append(generalBtn, computerBtn);

  const panel = makeEl('div');
  panel.className = 'sand-settings-panel';
  const headerWrap = makeEl('div');
  headerWrap.className = 'sand-settings-pane-header';
  const header = makeEl('h2');
  header.textContent = 'Computer';
  headerWrap.append(header);
  const body = makeEl('div');
  body.className = 'sand-settings-panel__body';
  const pane = makeEl('div');
  pane.className = 'sand-settings-pane';
  const existingSec = makeEl('section');
  existingSec.id = 'sand-setting-computer';
  pane.append(existingSec);
  body.append(pane);
  panel.append(headerWrap, body);
  layout.append(nav, panel);
  rootDoc.append(head, layout);

  return {
    layout,
    nav,
    generalBtn,
    computerBtn,
    panel,
    pane,
    doc: {
      documentElement: rootDoc,
      head,
      createElement: tag => makeEl(tag),
      getElementById: id => rootDoc.querySelector(`#${id}`),
      querySelector: sel => rootDoc.querySelector(sel),
      querySelectorAll: sel => rootDoc.querySelectorAll(sel),
      addEventListener: (type, fn) => {
        const list = docListeners.get(type) || [];
        list.push(fn);
        docListeners.set(type, list);
      },
      removeEventListener: (type, fn) => {
        docListeners.set(type, (docListeners.get(type) || []).filter(f => f !== fn));
      },
    },
  };
}

test('plugin-settings adds standalone Plugins tab & virtual page outside Computer pane and wires Workbench/toggle/action handlers', async () => {
  const { nav, computerBtn, panel, pane, doc } = makeFakeDom();
  let toggled = null;
  let openedUi = null;
  let ranAction = null;

  const snapshot = {
    platform: 'darwin',
    plugins: [
      {
        id: 'coding-agents',
        name: 'Coding Agents',
        icon: 'terminal',
        experimental: true,
        enabled: true,
        available: true,
        status: {
          engines: {
            antigravity: { available: true },
            claude: { available: true },
            codex: { available: false },
          },
        },
        ui: { path: '/plugin-ui/coding-agents/' },
        actions: [{ id: 'refresh-engines', label: 'Detect CLIs' }],
      },
      {
        id: 'cua-driver',
        name: 'Cua Driver',
        iconDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
        enabled: true,
        available: false,
        status: { installed: false },
        actions: [{ id: 'install', label: 'Install Cua Driver' }],
      },
    ],
  };

  const win = {
    localBot: {
      getPlugins: async () => snapshot,
      togglePlugin: async (id, enabled) => { toggled = { id, enabled }; return snapshot; },
      openPluginUi: async id => { openedUi = id; return { ok: true }; },
      runPluginAction: async (id, actionId) => { ranAction = { id, actionId }; return {}; },
      onPluginsChanged: () => () => {},
    },
  };

  const ui = pluginSettings.installPluginSettings({ document: doc, window: win, locale: 'zh-CN' });
  await new Promise(resolve => setImmediate(resolve));

  // Not mounted inside Computer pane
  assert.equal(pane.querySelector('[data-rokbot-plugin-settings]'), null);

  // Standalone nav item injected into .sand-settings-nav
  const pluginsNavBtn = nav.querySelector('[data-rokbot-plugins-nav="1"]');
  assert.ok(pluginsNavBtn, 'Plugins nav item should be injected');
  assert.ok(pluginsNavBtn.textContent.includes('插件'));

  // Clicking the Plugins nav item opens the standalone Plugins virtual page
  pluginsNavBtn.click();
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(panel.classList.contains('rokbot-plugins-page-open'), true);
  assert.equal(pluginsNavBtn.getAttribute('aria-current'), 'page');
  assert.equal(computerBtn.getAttribute('aria-current'), null);

  const page = panel.querySelector('[data-rokbot-plugins-page="1"]');
  assert.ok(page, 'Plugins standalone page should mount');
  assert.equal(page.querySelector('[data-rokbot-plugins-title="1"]').textContent, '插件');

  const section = page.querySelector('[data-rokbot-plugin-settings]');
  assert.ok(section, 'plugin settings section should mount inside Plugins page');
  assert.ok(section.querySelector('[data-rokbot-plugin-hero="1"]'), 'marketplace hero banner should render');
  const codingCard = section.querySelector('[data-rokbot-plugin-id="coding-agents"]');
  const codingIcon = codingCard?.querySelector('.rokbot-plugin-settings__icon');
  assert.equal(codingIcon?.getAttribute('data-icon-preset'), 'terminal');
  assert.ok(codingIcon?.querySelector('svg'), 'preset plugin icon renders inline SVG');
  const cuaImg = section.querySelector('[data-rokbot-plugin-id="cua-driver"]')?.querySelector('.rokbot-plugin-settings__icon-img');
  assert.equal(cuaImg?.src, 'data:image/png;base64,iVBORw0KGgo=');
  assert.ok(section.textContent.includes('Antigravity: 已检测'));
  assert.ok(section.textContent.includes('Claude Code: 已检测'));
  assert.ok(section.textContent.includes('Codex: 未安装'));

  const buttons = section.querySelectorAll('button');
  const openBtn = buttons.find(b => b.textContent === '打开编码工作台');
  assert.ok(openBtn, 'Open Coding Workbench button should exist');
  openBtn.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(openedUi, 'coding-agents');

  const detectBtn = buttons.find(b => b.textContent === '重新检测 CLI');
  assert.ok(detectBtn);
  detectBtn.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(ranAction, { id: 'coding-agents', actionId: 'refresh-engines' });

  const toggles = section.querySelectorAll('input');
  assert.equal(toggles.length, 2);
  toggles[0].checked = false;
  toggles[0].listeners.get('change')?.[0]?.();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(toggled, { id: 'coding-agents', enabled: false });

  ui.setLocale('en');
  assert.equal(page.querySelector('[data-rokbot-plugins-title="1"]').textContent, 'Plugins');
  assert.ok(section.textContent.includes('Open Coding Workbench'));
  assert.ok(pluginsNavBtn.textContent.includes('Manage plugins'));

  // Switching back to an official tab closes the Plugins page
  computerBtn.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(panel.classList.contains('rokbot-plugins-page-open'), false);
  assert.equal(panel.querySelector('[data-rokbot-plugins-page="1"]'), null);

  ui.destroy();
  assert.equal(nav.querySelector('[data-rokbot-plugins-nav="1"]'), null);
});

test('settings-nav places plugins into its own standalone Plugins group separate from Computer', () => {
  const groups = settingsNav.catalog([
    { key: 'general', text: '通用' },
    { key: 'computer', text: '电脑' },
    { key: 'plugins', text: '插件管理' },
    { key: 'updates', text: '更新' },
  ], { label: 'zh-CN' });

  assert.deepEqual(groups.map(g => g.group), ['general', 'computer', 'plugins', 'about']);
  assert.deepEqual(groups.find(g => g.group === 'plugins'), {
    group: 'plugins',
    label: '插件',
    rows: ['plugins'],
  });
  assert.equal(settingsNav.groupOf('plugins'), 'plugins');
  assert.equal(settingsNav.groupOf('cua-driver'), 'plugins');
  assert.equal(settingsNav.groupOf('coding-agents'), 'plugins');
});

test('desktop preload and web native expose plugin APIs and plugin-ui URL rewriting', async () => {
  const preloadSrc = await readFile(path.join(repoRoot, 'mac/clients/desktop/preload.cjs'), 'utf8');
  for (const key of ['plugin-settings-loader.cjs', 'coding-workbench-entry-loader.cjs', 'getPlugins', 'togglePlugin', 'updatePluginConfig', 'runPluginAction', 'openPluginUi', 'pluginCommand', 'onPluginsChanged']) {
    assert.ok(preloadSrc.includes(key), `preload.cjs missing ${key}`);
  }

  const { localPluginUiUrl } = await import('../../web/client/native.js');
  assert.equal(
    localPluginUiUrl('http://127.0.0.1:18080/plugin-ui/coding-agents/?session=abc', 'https://web.example.com:8443'),
    'https://web.example.com:8443/plugin-ui/coding-agents/?session=abc',
  );
  assert.equal(localPluginUiUrl('https://evil.example.com/other', 'https://web.example.com'), null);
});

test('plugin-settings-loader wires IPC channels directly for contextIsolated preload without window.localBot', async () => {
  const invoked = [];
  const listeners = new Map();
  let capturedOptions = null;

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
  const fakePluginSettings = {
    installPluginSettings: opts => {
      capturedOptions = opts;
      return { setLocale() {}, destroy() {} };
    },
  };

  const origLoad = Module._load;
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const loaderPath = require.resolve(path.join(repoRoot, 'mac/clients/desktop/plugin-settings-loader.cjs'));
  delete require.cache[loaderPath];

  globalThis.document = { readyState: 'complete' };
  globalThis.window = { top: null };
  globalThis.window.top = globalThis.window;

  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return fakeElectron;
    if (request === './plugin-settings.cjs') return fakePluginSettings;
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

  assert.ok(capturedOptions?.api, 'plugin-settings-loader must pass explicit api object');
  assert.equal(capturedOptions.locale, 'zh-CN');

  await capturedOptions.api.getPlugins();
  await capturedOptions.api.togglePlugin('cua-driver', true);
  await capturedOptions.api.updatePluginConfig('cua-driver', { computerBackendMode: 'cua' });
  await capturedOptions.api.runPluginAction('cua-driver', 'reload', {});
  await capturedOptions.api.openPluginUi('coding-agents', { sessionId: 's1' });

  let pushed = null;
  const off = capturedOptions.api.onPluginsChanged(snap => { pushed = snap; });
  listeners.get('rokbot-local:plugins-changed')?.(null, { plugins: [] });
  assert.deepEqual(pushed, { plugins: [] });
  off();
  assert.equal(listeners.has('rokbot-local:plugins-changed'), false);

  assert.deepEqual(invoked, [
    ['rokbot-local:plugins-list', undefined],
    ['rokbot-local:plugin-toggle', { pluginId: 'cua-driver', enabled: true }],
    ['rokbot-local:plugin-config', { pluginId: 'cua-driver', patch: { computerBackendMode: 'cua' } }],
    ['rokbot-local:plugin-action', { pluginId: 'cua-driver', actionId: 'reload', payload: {} }],
    ['rokbot-local:plugin-open-ui', { pluginId: 'coding-agents', sessionId: 's1' }],
  ]);
});


test('plugin-settings switches to Marketplace tab, filters catalog, adds registry, and installs/uninstalls', async () => {
  const { nav, panel, doc } = makeFakeDom();
  const actions = [];
  const win = {
    localBot: {
      getPlugins: async () => ({ platform: 'darwin', plugins: [] }),
      getMarketplace: async ({ q = '', category = 'all' } = {}) => ({
        items: [
          {
            id: 'hello-world',
            name: { zh: 'Hello 示例插件', en: 'Hello Starter' },
            description: { zh: '示例', en: 'Starter plugin' },
            version: '1.0.0',
            category: 'utilities',
            icon: 'puzzle',
            installed: false,
            thirdParty: true,
          },
          {
            id: 'git-helper',
            name: { zh: 'Git 助手', en: 'Git Helper' },
            description: { zh: 'Git 工具', en: 'Git utility' },
            version: '1.0.0',
            category: 'development',
            icon: 'terminal',
            installed: true,
            thirdParty: true,
          },
        ].filter(it => (category === 'all' || it.category === category) && (!q || it.id.includes(q))),
        categories: ['all', 'development', 'automation', 'productivity', 'utilities'],
        registries: [{ id: 'official', name: 'Official', url: 'builtin://index.json', builtin: true }],
      }),
      installPlugin: async payload => { actions.push(['install', payload]); return { ok: true }; },
      uninstallPlugin: async payload => { actions.push(['uninstall', payload]); return { ok: true }; },
      onPluginsChanged: () => () => {},
    },
  };

  const ui = pluginSettings.installPluginSettings({ document: doc, window: win, locale: 'zh-CN' });
  await new Promise(resolve => setImmediate(resolve));
  const navBtn = nav.querySelector('[data-rokbot-plugins-nav="1"]');
  navBtn.click();
  await new Promise(resolve => setImmediate(resolve));

  const section = panel.querySelector('[data-rokbot-plugin-settings]');
  // Default Installed tab keeps <= 2 checkbox inputs
  assert.ok(section.querySelectorAll('input').length <= 2);

  // Switch to Marketplace tab
  const tabsWrap = section.querySelector('[data-rokbot-plugin-tabs="1"]');
  const mktTabBtn = tabsWrap.querySelectorAll('button').find(b => b.textContent.includes('插件市场'));
  assert.ok(mktTabBtn);
  mktTabBtn.click();
  await new Promise(resolve => setImmediate(resolve));

  const searchInput = section.querySelector('[data-marketplace-search="1"]');
  assert.ok(searchInput, 'Marketplace tab must render search input');
  assert.ok(section.querySelector('[data-marketplace-plugin-id="hello-world"]'));

  const installBtn = section.querySelector('[data-marketplace-plugin-id="hello-world"]')
    .querySelectorAll('button')
    .find(b => b.textContent.includes('安装'));
  assert.ok(installBtn);
  installBtn.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(actions.some(a => a[0] === 'install' && a[1].pluginId === 'hello-world'), true);

  ui.destroy();
});

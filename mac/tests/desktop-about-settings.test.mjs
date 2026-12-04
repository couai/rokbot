import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module, { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');
const DESKTOP = path.resolve(HERE, '../clients/desktop');

const aboutSettings = require(path.join(DESKTOP, 'about-settings.cjs'));
const brandText = require(path.join(DESKTOP, 'brand-text.cjs'));
const settingsNav = require(path.join(DESKTOP, 'settings-nav.cjs'));

function createDomStub() {
  class StubNode {
    constructor(nodeType, tagName = null) {
      this.nodeType = nodeType;
      this.tagName = tagName ? tagName.toUpperCase() : null;
      this.childNodes = [];
      this.parentNode = null;
      this.parentElement = null;
      this.attrs = new Map();
      this.dataset = {};
      this.style = {};
      this.listeners = new Map();
      this._text = '';
      this.classList = {
        _set: new Set(),
        add: (...names) => {
          for (const n of names) if (n) this.classList._set.add(n);
          this.className = [...this.classList._set].join(' ');
        },
        remove: (...names) => {
          for (const n of names) this.classList._set.delete(n);
          this.className = [...this.classList._set].join(' ');
        },
        contains: n => this.classList._set.has(n),
      };
      this._className = '';
    }
    get className() { return this._className; }
    set className(val) {
      this._className = String(val || '');
      this.classList._set = new Set(this._className.split(/\s+/).filter(Boolean));
      this.attrs.set('class', this._className);
    }
    get children() { return this.childNodes.filter(c => c.nodeType === 1); }
    get firstChild() { return this.childNodes[0] || null; }
    get firstElementChild() { return this.children[0] || null; }
    get previousElementSibling() {
      if (!this.parentElement) return null;
      const sibs = this.parentElement.children;
      const idx = sibs.indexOf(this);
      return idx > 0 ? sibs[idx - 1] : null;
    }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === doc.documentElement) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    get textContent() {
      if (this.nodeType === 3) return this.nodeValue ?? '';
      if (this.childNodes.length === 0) return this._text;
      return this.childNodes.map(c => c.textContent).join('');
    }
    set textContent(v) {
      this.childNodes = [];
      this._text = String(v ?? '');
    }
    appendChild(child) {
      if (child.parentNode) child.remove?.();
      child.parentNode = this;
      if (this.nodeType === 1) child.parentElement = this;
      this.childNodes.push(child);
      return child;
    }
    append(...nodes) {
      for (const n of nodes) this.appendChild(typeof n === 'string' ? doc.createTextNode(n) : n);
    }
    prepend(...nodes) {
      for (let i = nodes.length - 1; i >= 0; i--) {
        const n = typeof nodes[i] === 'string' ? doc.createTextNode(nodes[i]) : nodes[i];
        n.parentNode = this;
        if (this.nodeType === 1) n.parentElement = this;
        this.childNodes.unshift(n);
      }
    }
    after(...nodes) {
      if (!this.parentNode) return;
      const idx = this.parentNode.childNodes.indexOf(this);
      for (let i = 0; i < nodes.length; i++) {
        const n = typeof nodes[i] === 'string' ? doc.createTextNode(nodes[i]) : nodes[i];
        n.parentNode = this.parentNode;
        if (this.parentNode.nodeType === 1) n.parentElement = this.parentNode;
        this.parentNode.childNodes.splice(idx + 1 + i, 0, n);
      }
    }
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.childNodes.indexOf(this);
      if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
      this.parentNode = null;
      this.parentElement = null;
    }
    setAttribute(name, value) {
      const str = String(value);
      this.attrs.set(name, str);
      if (name === 'class') this.className = str;
      if (name === 'id') this.id = str;
      if (name === 'href') this.href = str;
      if (name === 'target') this.target = str;
      if (name === 'rel') this.rel = str;
      if (name.startsWith('data-')) {
        const camel = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[camel] = str;
      }
    }
    getAttribute(name) {
      return this.attrs.has(name) ? this.attrs.get(name) : null;
    }
    hasAttribute(name) {
      return this.attrs.has(name);
    }
    removeAttribute(name) {
      this.attrs.delete(name);
      if (name === 'id') this.id = '';
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    click() {
      for (const fn of doc.listeners.get('click') || []) {
        fn({ target: this, preventDefault() {}, stopPropagation() {} });
      }
      for (const fn of this.listeners.get('click') || []) {
        fn({ target: this, preventDefault() {}, stopPropagation() {} });
      }
    }
    set innerHTML(html) {
      this.childNodes = [];
      this._text = '';
      if (String(html).includes('<svg')) {
        const svg = doc.createElement('svg');
        svg._raw = String(html);
        this.appendChild(svg);
      }
    }
    cloneNode(deep = false) {
      const copy = new StubNode(this.nodeType, this.tagName);
      for (const [k, v] of this.attrs.entries()) copy.setAttribute(k, v);
      copy._text = this._text;
      if (deep) {
        for (const c of this.childNodes) copy.appendChild(c.cloneNode(true));
      }
      return copy;
    }
    matchesSingle(sel) {
      if (sel.startsWith(':scope > ')) sel = sel.slice(9);
      if (sel.startsWith('.')) return this.classList.contains(sel.slice(1));
      if (sel.startsWith('#')) return this.id === sel.slice(1);
      if (sel.startsWith('[')) {
        const inner = sel.slice(1, -1);
        const eq = inner.indexOf('=');
        if (eq >= 0) {
          const k = inner.slice(0, eq);
          const v = inner.slice(eq + 1).replace(/^"|"$/g, '');
          return this.getAttribute(k) === v;
        }
        return this.hasAttribute(inner);
      }
      return this.tagName === sel.toUpperCase();
    }
    matches(selectorList) {
      return selectorList.split(',').map(s => s.trim()).filter(Boolean).some(part => {
        if (part.includes('.')) {
          const segs = part.split('.').filter(Boolean);
          if (!part.startsWith('.') && this.tagName !== segs[0].toUpperCase()) return false;
          const classes = part.startsWith('.') ? segs : segs.slice(1);
          return classes.every(c => this.classList.contains(c));
        }
        return this.matchesSingle(part);
      });
    }
    closest(selectorList) {
      let cur = this;
      while (cur && cur.nodeType === 1) {
        if (cur.matches(selectorList)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelectorAll(selectorList) {
      const selectors = selectorList.split(',').map(s => s.trim()).filter(Boolean);
      const out = [];
      const walk = (node, directOnly) => {
        for (const c of node.children) {
          if (selectors.some(s => {
            if (s.startsWith(':scope > ')) return directOnly && c.matches(s.slice(9));
            return c.matches(s);
          })) {
            out.push(c);
          }
          walk(c, false);
        }
      };
      walk(this, true);
      return out;
    }
    querySelector(selectorList) {
      return this.querySelectorAll(selectorList)[0] || null;
    }
  }

  const doc = {
    listeners: new Map(),
    createElement(tag) { return new StubNode(1, tag); },
    createTextNode(val) {
      const n = new StubNode(3);
      n.nodeValue = String(val ?? '');
      return n;
    },
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = this.listeners.get(type) || [];
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
    querySelector(sel) { return this.documentElement.querySelector(sel); },
    querySelectorAll(sel) { return this.documentElement.querySelectorAll(sel); },
    getElementById(id) {
      const find = n => {
        if (n.nodeType === 1 && n.id === id) return n;
        for (const c of n.children || []) {
          const hit = find(c);
          if (hit) return hit;
        }
        return null;
      };
      return find(this.documentElement);
    },
  };
  doc.documentElement = new StubNode(1, 'html');
  doc.body = new StubNode(1, 'body');
  doc.head = new StubNode(1, 'head');
  doc.documentElement.append(doc.head, doc.body);
  return doc;
}

test('about-settings.cjs runs in a pure browser VM and exposes our own GitHub/project links and disclaimer', () => {
  const src = readFileSync(path.join(DESKTOP, 'about-settings.cjs'), 'utf8');
  assert.doesNotMatch(src, /\bprocess\.env\b/);
  assert.doesNotMatch(src, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u, 'no emoji');
  for (const upstream of ['ferretgeek', 'prokbot', 'ahaduoduoduo', 'cursor.com', 'grok.com']) {
    assert.ok(!src.toLowerCase().includes(upstream), `must not reference ${upstream}`);
  }

  const sandbox = {};
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  vm.runInNewContext(src, sandbox);
  assert.ok(sandbox.RokBotAboutSettings);
  const links = sandbox.RokBotAboutSettings.ABOUT_LINKS;
  assert.equal(links.find(l => l.id === 'github')?.url, 'https://github.com/hongfaqiu/rokbot');
  assert.equal(links.find(l => l.id === 'issues')?.url, 'https://github.com/hongfaqiu/rokbot/issues');
  assert.equal(links.find(l => l.id === 'website')?.url, 'https://rokbot.cosfoc.com');
  assert.equal(links.find(l => l.id === 'license')?.url, 'https://github.com/hongfaqiu/rokbot/blob/main/LICENSE');
  assert.equal(links.find(l => l.id === 'security')?.url, 'https://github.com/hongfaqiu/rokbot/blob/main/SECURITY.md');
});

test('buildAboutContent marks data-rokbot-preserve-brand="1" so brand-text.cjs preserves disclaimer copy', () => {
  const doc = createDomStub();
  const block = aboutSettings.buildAboutContent({ document: doc, locale: 'zh-CN', version: '1.3.0' });
  assert.equal(block.getAttribute('data-rokbot-preserve-brand'), '1');
  const before = block.textContent;
  assert.match(before, /Grok Bot/);
  assert.match(before, /github\.com\/hongfaqiu\/rokbot/);
  const changed = brandText.rebrandSubtree(block);
  assert.equal(changed, 0);
  assert.equal(block.textContent, before);
});

test('installAboutSettings mounts inside official Updates tab and removes when switching tabs', () => {
  const doc = createDomStub();
  const layout = doc.createElement('div');
  layout.className = 'sand-settings-layout';
  const nav = doc.createElement('nav');
  nav.className = 'sand-settings-nav';
  const genBtn = doc.createElement('button');
  genBtn.className = 'sand-settings-nav__item';
  genBtn.setAttribute('aria-controls', 'sand-settings-panel-general');
  genBtn.setAttribute('aria-current', 'page');
  genBtn.textContent = '通用';
  const updBtn = doc.createElement('button');
  updBtn.className = 'sand-settings-nav__item';
  updBtn.setAttribute('aria-controls', 'sand-settings-panel-updates');
  updBtn.textContent = '应用更新';
  nav.append(genBtn, updBtn);

  const panel = doc.createElement('div');
  panel.className = 'sand-settings-panel';
  const body = doc.createElement('div');
  body.className = 'sand-settings-panel__body';
  const pane = doc.createElement('div');
  pane.className = 'sand-settings-pane';
  body.appendChild(pane);
  panel.appendChild(body);
  layout.append(nav, panel);
  doc.body.appendChild(layout);

  const ui = aboutSettings.installAboutSettings({ document: doc, window: {}, locale: 'zh-CN' });
  assert.equal(pane.querySelector('[data-rokbot-about-settings="1"]'), null, 'hidden on General tab');

  genBtn.removeAttribute('aria-current');
  updBtn.setAttribute('aria-current', 'page');
  ui.sync();

  const mounted = pane.querySelector('[data-rokbot-about-settings="1"]');
  assert.ok(mounted, 'mounted when Updates tab is active');
  const links = mounted.querySelectorAll('a.rokbot-about-link');
  assert.equal(links.length, 5);
  assert.equal(links[0].getAttribute('href'), 'https://github.com/hongfaqiu/rokbot');
  assert.match(mounted.textContent, /免责声明/);

  ui.setLocale('en-US');
  const mountedEn = pane.querySelector('[data-rokbot-about-settings="1"]');
  assert.match(mountedEn.textContent, /About RokBot/);
  assert.match(mountedEn.textContent, /Disclaimer/);

  updBtn.removeAttribute('aria-current');
  genBtn.setAttribute('aria-current', 'page');
  ui.sync();
  assert.equal(pane.querySelector('[data-rokbot-about-settings="1"]'), null, 'unmounted when switching back to General');
  ui.destroy();
});

test('installAboutSettings injects standalone About tab and integrates with settings-nav when no official Updates tab exists', () => {
  const doc = createDomStub();
  const layout = doc.createElement('div');
  layout.className = 'sand-settings-layout';
  const nav = doc.createElement('nav');
  nav.className = 'sand-settings-nav';
  const genBtn = doc.createElement('button');
  genBtn.className = 'sand-settings-nav__item';
  genBtn.setAttribute('aria-controls', 'sand-settings-panel-general');
  genBtn.setAttribute('aria-current', 'page');
  genBtn.textContent = '通用';
  nav.appendChild(genBtn);

  const panel = doc.createElement('div');
  panel.className = 'sand-settings-panel';
  const header = doc.createElement('div');
  header.className = 'sand-settings-pane-header';
  const h2 = doc.createElement('h2');
  h2.textContent = '通用';
  header.appendChild(h2);
  const body = doc.createElement('div');
  body.className = 'sand-settings-panel__body';
  const pane = doc.createElement('div');
  pane.className = 'sand-settings-pane';
  body.appendChild(pane);
  panel.append(header, body);
  layout.append(nav, panel);
  doc.body.appendChild(layout);

  const aboutUi = aboutSettings.installAboutSettings({ document: doc, window: {}, locale: 'zh-CN', version: '1.3.0' });
  const navUi = settingsNav.installSettingsNav({ document: doc, locale: 'zh-CN' });
  navUi.sync();

  const injectedBtn = nav.querySelector('[data-rokbot-about-nav="1"]');
  assert.ok(injectedBtn, 'standalone About nav button injected');
  const aboutGroup = navUi.groups.find(g => g.group === 'about');
  assert.ok(aboutGroup, 'settings-nav includes the about group');
  assert.equal(aboutGroup.rows[0].key, 'about');

  const aboutRow = doc.querySelector('[data-rokbot-settings-row="about"]');
  assert.ok(aboutRow);
  aboutRow.click();
  navUi.sync();

  assert.equal(panel.classList.contains('rokbot-about-page-open'), true);
  const page = panel.querySelector('[data-rokbot-about-page="1"]');
  assert.ok(page);
  assert.match(page.textContent, /RokBot 1\.3\.0/);
  assert.match(page.textContent, /github\.com\/hongfaqiu\/rokbot/);
  assert.equal(aboutRow.getAttribute('aria-current'), 'page');

  genBtn.click();
  assert.equal(panel.classList.contains('rokbot-about-page-open'), false);
  assert.equal(panel.querySelector('[data-rokbot-about-page="1"]'), null);

  navUi.destroy();
  aboutUi.destroy();
});

test('about-settings-loader.cjs wires desktop preload IPC and preload.cjs loads it', () => {
  const preload = readFileSync(path.join(DESKTOP, 'preload.cjs'), 'utf8');
  assert.match(preload, /require\('\.\/about-settings-loader\.cjs'\)/);

  const loaderSrc = readFileSync(path.join(DESKTOP, 'about-settings-loader.cjs'), 'utf8');
  assert.doesNotMatch(loaderSrc, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
  assert.doesNotMatch(loaderSrc, /\bgrok\b/i);

  let captured = null;
  const listeners = new Map();
  const fakeElectron = {
    ipcRenderer: {
      sendSync: ch => (ch === 'rokbot-local:locale' ? 'zh-CN' : ''),
      on: (ch, fn) => { listeners.set(ch, fn); },
    },
  };
  let localeNow = '';
  const fakeAbout = {
    installAboutSettings: opts => {
      captured = opts;
      localeNow = opts.locale;
      return { setLocale(next) { localeNow = next; } };
    },
  };
  const origLoad = Module._load;
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const loaderPath = require.resolve(path.join(DESKTOP, 'about-settings-loader.cjs'));
  delete require.cache[loaderPath];
  globalThis.document = { readyState: 'complete' };
  globalThis.window = { top: null };
  globalThis.window.top = globalThis.window;
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return fakeElectron;
    if (request === './about-settings.cjs') return fakeAbout;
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
  assert.ok(captured);
  assert.equal(localeNow, 'zh-CN');
  listeners.get('rokbot-local:locale')?.(null, 'en-US');
  assert.equal(localeNow, 'en-US');
});

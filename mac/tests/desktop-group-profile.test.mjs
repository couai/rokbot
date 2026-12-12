import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module, { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../clients/desktop');
const botProfile = require(path.join(DESKTOP, 'bot-profile.cjs'));

class FakeElement {
  constructor(tagName, ownerDocument) {
    this.tagName = String(tagName || 'div').toUpperCase();
    this.ownerDocument = ownerDocument;
    this.children = [];
    this.parentElement = null;
    this.attributes = new Map();
    this.listeners = new Map();
    this.dataset = {};
    this.style = {};
    this.classList = {
      tokens: new Set(),
      add: (...cls) => cls.forEach(c => this.classList.tokens.add(c)),
      remove: (...cls) => cls.forEach(c => this.classList.tokens.delete(c)),
      toggle: (cls, force) => {
        if (force === undefined) {
          if (this.classList.tokens.has(cls)) { this.classList.tokens.delete(cls); return false; }
          this.classList.tokens.add(cls); return true;
        }
        if (force) this.classList.tokens.add(cls);
        else this.classList.tokens.delete(cls);
        return Boolean(force);
      },
      contains: cls => this.classList.tokens.has(cls),
    };
    this._hidden = false;
    this.disabled = false;
    this.value = '';
    this._textContent = '';
    this._innerHTML = '';
  }

  set className(val) {
    this.attributes.set('class', String(val || ''));
    this.classList.tokens = new Set(String(val || '').split(/\s+/).filter(Boolean));
  }

  get className() {
    return [...this.classList.tokens].join(' ');
  }

  set hidden(val) { this._hidden = Boolean(val); }
  get hidden() { return this._hidden; }

  set textContent(val) { this._textContent = String(val ?? ''); }
  get textContent() {
    return this._textContent + this.children.map(c => c.textContent).join('');
  }

  setAttribute(name, value) {
    const str = String(value);
    if (name === 'hidden') this._hidden = true;
    if (name === 'class') this.className = str;
    this.attributes.set(name, str);
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  matches(selector) {
    for (const part of String(selector).split(',').map(s => s.trim()).filter(Boolean)) {
      let ok = true;
      let rest = part;
      const clsMatches = [...rest.matchAll(/\.([A-Za-z0-9_-]+)/g)];
      rest = rest.replace(/\.[A-Za-z0-9_-]+/g, '');
      const attrMatches = [...rest.matchAll(/\[([^=\]]+)(?:="([^"]*)")?\]/g)];
      for (const [, cls] of clsMatches) {
        if (!this.classList.contains(cls)) { ok = false; break; }
      }
      if (!ok) continue;
      for (const [, attr, expected] of attrMatches) {
        if (attr === 'data-open' && !this.attributes.has(attr)) { ok = false; break; }
        if (expected !== undefined) {
          if (this.getAttribute(attr) !== expected) { ok = false; break; }
        } else if (!this.attributes.has(attr)) {
          ok = false; break;
        }
      }
      if (ok) return true;
    }
    return false;
  }

  append(...nodes) {
    for (const node of nodes) {
      if (!node || typeof node === 'string') continue;
      node.parentElement = this;
      this.children.push(node);
    }
  }

  appendChild(node) {
    this.append(node);
    return node;
  }

  replaceChildren(...nodes) {
    this.children = [];
    this.append(...nodes);
  }

  remove() {
    if (!this.parentElement) return;
    this.parentElement.children = this.parentElement.children.filter(c => c !== this);
    this.parentElement = null;
  }

  closest() { return null; }

  focus() {}

  addEventListener(type, fn) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  click() {
    for (const fn of (this.listeners.get('click') ?? [])) fn({ target: this, stopPropagation() {} });
  }

  _walk(out = []) {
    for (const c of this.children) {
      out.push(c);
      c._walk(out);
    }
    return out;
  }

  querySelectorAll(selector) {
    return this._walk([]).filter(el => el.matches(selector));
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  set innerHTML(html) {
    this._innerHTML = String(html);
    this.children = [];
    // Parse attribute-bearing tags used by bot-profile template().
    const tagRe = /<(div|button|span|input|h2|h3|p|label)([^>]*)>|<\/(div|button|span|h2|h3|p|label)>/gi;
    const stack = [this];
    let m;
    while ((m = tagRe.exec(this._innerHTML))) {
      if (m[3]) {
        if (stack.length > 1) stack.pop();
        continue;
      }
      const tag = m[1].toLowerCase();
      const attrs = m[2] || '';
      const selfClose = /\/\s*$/.test(attrs) || tag === 'input';
      const el = new FakeElement(tag, this.ownerDocument);
      for (const [, name, val] of attrs.matchAll(/([a-zA-Z0-9_-]+)="([^"]*)"/g)) {
        el.setAttribute(name, val);
      }
      if (/\bhidden\b/.test(attrs)) el.hidden = true;
      stack[stack.length - 1].append(el);
      if (!selfClose) stack.push(el);
    }
  }

  get innerHTML() {
    return this._innerHTML;
  }
}

function createFakeDom(groupId, identityEl) {
  const doc = {
    body: null,
    head: null,
    documentElement: null,
    createElement(tag) { return new FakeElement(tag, doc); },
    getElementById(id) { return doc._byId.get(id) ?? null; },
    addEventListener() {},
    removeEventListener() {},
    querySelector(sel) {
      if (sel === '.sand-chat-header__identity') return identityEl;
      return doc.body.querySelector(sel);
    },
    querySelectorAll(sel) { return doc.body.querySelectorAll(sel); },
    _byId: new Map(),
  };
  doc.documentElement = new FakeElement('html', doc);
  doc.head = new FakeElement('head', doc);
  doc.body = new FakeElement('body', doc);
  const pane = new FakeElement('div', doc);
  pane.className = 'sand-info-pane';
  pane.setAttribute('data-open', 'true');
  const inner = new FakeElement('div', doc);
  inner.className = 'sand-info-pane__inner';
  pane.append(inner);
  doc.body.append(pane);
  return { doc, pane, inner };
}

test('bot-profile helper exports deduplicate, exclude groups/hidden/team, and filter case-insensitively', () => {
  assert.equal(botProfile.MAX_GROUP_BOTS, 6);
  const roster = [
    { id: 'grp-1', name: 'Room', isGroup: true },
    { id: 'hid-1', name: 'Hidden', isHiddenFromSidebar: true },
    { id: 'team-1', name: 'Team', visibility: 'team' },
    { id: 'a', name: 'Alpha', title: 'Planner' },
    { id: 'b', name: 'Beta', description: 'Reviewer' },
    { id: 'b', name: 'Duplicate Beta' },
  ];
  assert.deepEqual(
    botProfile.eligibleGroupCandidates(roster, ['a']).map(x => x.id),
    ['b'],
  );
  assert.deepEqual(
    botProfile.filterGroupCandidates(botProfile.eligibleGroupCandidates(roster, []), 'review').map(x => x.id),
    ['b'],
  );
  assert.deepEqual(
    botProfile.resolveGroupMembers(roster, ['a', 'missing', 'a']).map(x => [x.id, x.name]),
    [['a', 'Alpha'], ['missing', 'missing']],
  );
});

test('desktop/main.mjs, preload.cjs, and bot-profile-loader.cjs wire group-members-set and group profile callbacks', async () => {
  const mainSrc = fs.readFileSync(path.join(DESKTOP, 'main.mjs'), 'utf8');
  const handlerIdx = mainSrc.indexOf("ipcMain.handle('rokbot-local:group-members-set'");
  assert.ok(handlerIdx > 0, 'main.mjs registers rokbot-local:group-members-set');
  const block = mainSrc.slice(handlerIdx, handlerIdx + 800);
  assert.ok(block.includes('trusted(event, mainWindow)'));
  assert.ok(block.includes("gateway.command('setGroupMembers'"));

  const preloadSrc = fs.readFileSync(path.join(DESKTOP, 'preload.cjs'), 'utf8');
  assert.ok(preloadSrc.includes("ipcRenderer.invoke('rokbot-local:group-members-set'"));

  const invoked = [];
  const sent = [];
  let captured = null;
  const loaderPath = require.resolve(path.join(DESKTOP, 'bot-profile-loader.cjs'));
  const originalLoad = Module._load;
  const saved = { document: globalThis.document, window: globalThis.window };
  globalThis.document = { readyState: 'complete' };
  globalThis.window = { addEventListener() {} };
  globalThis.window.top = globalThis.window;
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') {
      return {
        ipcRenderer: {
          invoke: (ch, p) => { invoked.push([ch, p]); return Promise.resolve({ ch, p }); },
          send: (ch, p) => { sent.push([ch, p]); },
          sendSync: ch => (ch === 'rokbot-local:locale' ? 'zh-CN' : ''),
        },
      };
    }
    if (request === './bot-profile.cjs') {
      return { installBotProfile: opts => { captured = opts; return { open() {}, close() {}, setLocale() {} }; } };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    delete require.cache[loaderPath];
    require(loaderPath);
  } finally {
    Module._load = originalLoad;
    globalThis.document = saved.document;
    globalThis.window = saved.window;
    delete require.cache[loaderPath];
  }
  assert.ok(captured);
  await captured.listAgents();
  await captured.setGroupMembers('grp-1', ['a', 'b']);
  captured.openAgent('a');
  assert.deepEqual(invoked, [
    ['rokbot-local:group-list-agents', undefined],
    ['rokbot-local:group-members-set', { id: 'grp-1', memberAgentIds: ['a', 'b'] }],
  ]);
  assert.deepEqual(sent, [['rokbot-local:open-agent', 'a']]);
});

test('installBotProfile renders Group Members, adds a new Bot, and toggles Group Notifications', async () => {
  const identityEl = { getAttribute: () => 'Launch Room', querySelector: () => null };
  const { doc, inner } = createFakeDom('grp-1', identityEl);
  const win = {
    matchMedia: () => ({ matches: true, addEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame: fn => setImmediate(fn),
  };
  let groupAgent = {
    id: 'grp-1',
    name: 'Launch Room',
    isGroup: true,
    memberIds: ['bot-a'],
    notifyOnUpdatesEnabled: true,
  };
  const memberCalls = [];
  const notifyCalls = [];
  const openedAgents = [];
  const ui = botProfile.installBotProfile({
    document: doc,
    window: win,
    locale: 'zh-CN',
    getViewingAgentId: () => 'grp-1',
    getAgent: async () => ({ agent: groupAgent }),
    listAgents: async () => [
      groupAgent,
      { id: 'bot-a', name: 'Alpha', title: 'Planner' },
      { id: 'bot-b', name: 'Beta', title: 'Builder' },
    ],
    setGroupMembers: async (id, memberAgentIds) => {
      memberCalls.push([id, memberAgentIds]);
      groupAgent = { ...groupAgent, memberIds: memberAgentIds };
      return { agent: groupAgent };
    },
    setNotify: async (id, isEnabled) => {
      notifyCalls.push([id, isEnabled]);
      groupAgent = { ...groupAgent, notifyOnUpdatesEnabled: isEnabled };
      return { notifyOnUpdatesEnabled: isEnabled };
    },
    openAgent: id => openedAgents.push(id),
    usage: async () => ({ ok: false }),
    modelConfig: async () => ({}),
  });

  assert.equal(ui.open(), true);
  await new Promise(resolve => setTimeout(resolve, 20));
  const root = inner.querySelector('.rokbot-bot-details');
  assert.ok(root);
  assert.equal(root.querySelector('[data-bot-section="members"]').hidden, false);
  assert.equal(root.querySelector('[data-bot-section="status"]').hidden, true);
  assert.equal(root.querySelector('[data-bot-section="settings"]').hidden, true);
  // Single remaining member cannot be removed.
  assert.equal(root.querySelector('[data-bot-group-remove="bot-a"]').disabled, true);

  // Open "+ Add Bot" candidate picker and add Beta.
  root.querySelector('[data-bot-group="add-toggle"]').click();
  assert.equal(root.querySelector('[data-bot-group="picker"]').hidden, false);
  const betaCand = root.querySelector('[data-bot-group-add="bot-b"]');
  assert.ok(betaCand, 'Beta appears as an eligible candidate');
  betaCand.click();
  await new Promise(resolve => setTimeout(resolve, 20));

  assert.deepEqual(memberCalls, [['grp-1', ['bot-a', 'bot-b']]]);
  assert.ok(root.querySelector('[data-bot-group-remove="bot-b"]'));
  assert.equal(root.querySelector('[data-bot-group-remove="bot-a"]').disabled, false);

  // Toggle group notifications off.
  const notifySwitch = root.querySelector('[data-bot-toggle="notify"]');
  assert.equal(notifySwitch.getAttribute('aria-checked'), 'true');
  notifySwitch.click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(notifyCalls, [['grp-1', false]]);
  assert.equal(notifySwitch.getAttribute('aria-checked'), 'false');
});

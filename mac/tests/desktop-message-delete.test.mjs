import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(import.meta.dirname, '../..');
const msgDel = require(path.join(repoRoot, 'mac/clients/desktop/message-delete.cjs'));

test('Desktop message-delete pure helpers resolve row keys, text matches, and bilingual confirmation', () => {
  const normalized = msgDel.normalizeMessages([
    { id: 'entry-1', kind: 'message', role: 'user', text: 'First hello message', timestampMs: 1000 },
    { id: 'entry-2', kind: 'send-message', role: 'assistant', text: 'Second assistant reply here', timestampMs: 2000 },
    { id: 'null', role: 'user', text: 'skip' },
    null,
  ]);
  assert.equal(normalized.length, 2);
  assert.equal(normalized[1].id, 'entry-2');

  assert.equal(msgDel.resolveMessageIdFromRow({ rowKey: 'entry-2', text: '' }, normalized)?.id, 'entry-2');
  assert.equal(msgDel.resolveMessageIdFromRow({ rowKey: 'send-message:entry-2', text: '' }, normalized)?.id, 'entry-2');
  assert.equal(msgDel.resolveMessageIdFromRow({ rowKey: 'virt-99', text: 'First hello message' }, normalized)?.id, 'entry-1');

  const withMedia = msgDel.normalizeMessages([
    { id: 'img-1', kind: 'user-attachment', role: 'user', text: '[图片]', timestampMs: 1000 },
    { id: 'vid-1', kind: 'send-message', role: 'assistant', text: '[视频]', timestampMs: 2000 },
  ]);
  assert.equal(msgDel.resolveMessageIdFromRow({ rowKey: '', text: '', role: 'user', hasMedia: true }, withMedia)?.id, 'img-1');
  assert.equal(msgDel.resolveMessageIdFromRow({ rowKey: '', text: '', role: 'assistant', hasMedia: true }, withMedia)?.id, 'vid-1');

  const zhSingle = msgDel.formatDeleteConfirmText({ count: 1, preview: '测试文本', isZh: true });
  assert.equal(zhSingle.title, '删除这条消息？');
  assert.ok(zhSingle.body.includes('测试文本'));
  const enMulti = msgDel.formatDeleteConfirmText({ count: 3, isZh: false });
  assert.equal(enMulti.title, 'Delete 3 selected messages?');
  assert.equal(enMulti.confirm, 'Delete (3)');
});

test('Desktop main.mjs, preload.cjs, and message-delete-loader.cjs wire message deletion cleanly', () => {
  const mainSrc = fs.readFileSync(path.join(repoRoot, 'mac/clients/desktop/main.mjs'), 'utf8');
  const preloadSrc = fs.readFileSync(path.join(repoRoot, 'mac/clients/desktop/preload.cjs'), 'utf8');
  const loaderSrc = fs.readFileSync(path.join(repoRoot, 'mac/clients/desktop/message-delete-loader.cjs'), 'utf8');
  assert.ok(mainSrc.includes("'rokbot-local:list-messages'"));
  assert.ok(mainSrc.includes("'rokbot-local:delete-messages'"));
  assert.ok(mainSrc.includes("'/local/messages/list'"));
  assert.ok(mainSrc.includes("'/local/messages/delete'"));
  assert.ok(preloadSrc.includes("require('./message-delete-loader.cjs')"));
  assert.ok(preloadSrc.includes('listMessages:'));
  assert.ok(preloadSrc.includes('deleteMessages:'));
  assert.ok(loaderSrc.includes("require('./message-delete.cjs')"));
  assert.ok(loaderSrc.includes("ipcRenderer.invoke('rokbot-local:delete-messages'"));

  const sharedSrc = fs.readFileSync(path.join(repoRoot, 'mac/clients/desktop/message-delete.cjs'), 'utf8');
  assert.ok(sharedSrc.includes('[data-component="menu-list"]'), 'must inject items inside official Sand menu-list');
  assert.ok(sharedSrc.includes('sand-message-hover-actions'), 'must wire hover More actions button');
  assert.ok(sharedSrc.includes('quick-reaction-row-more'), 'must skip emoji quick-reaction strip');
  assert.ok(sharedSrc.includes('data-rokbot-msg-injected'), 'must mark injected menu items safely');
  assert.ok(!/onContextMenu[\s\S]{0,220}preventDefault/.test(sharedSrc), 'onContextMenu must not hijack official Sand menu');
  assert.ok(sharedSrc.includes('base-alert-dialog-popup'), 'confirm dialog must align with Sand base-alert-dialog-popup');
  assert.ok(sharedSrc.includes('padding-left: 44px'), 'inline multi-select must indent rows for left-side checkboxes');
});

test('Desktop/Web DOM installMessageDelete hooks hover More menu, clones Sand menu-row, and confirms via alertdialog', async () => {
  class MiniNode {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.attributes = new Map();
      this.children = [];
      this.parentNode = null;
      this.dataset = {};
      this._className = '';
      this._textContent = '';
      this._innerHTML = '';
      this.style = {};
      this.listeners = new Map();
      this.disabled = false;
      this.type = '';
      const self = this;
      this.classList = {
        _set: new Set(),
        add(...names) { names.filter(Boolean).forEach(n => this._set.add(n)); self._className = [...this._set].join(' '); },
        remove(...names) { names.forEach(n => this._set.delete(n)); self._className = [...this._set].join(' '); },
        toggle(n, force) {
          const on = force !== undefined ? Boolean(force) : !this._set.has(n);
          if (on) this._set.add(n); else this._set.delete(n);
          self._className = [...this._set].join(' ');
          return on;
        },
        contains(n) { return this._set.has(n); },
      };
    }
    get className() { return this._className; }
    set className(v) {
      this._className = String(v || '');
      this.classList._set = new Set(this._className.split(/\s+/).filter(Boolean));
    }
    get textContent() {
      if (this.children.length === 0) return this._textContent;
      return this._textContent + this.children.map(c => c.textContent).join('');
    }
    set textContent(v) { this._textContent = String(v ?? ''); this.children = []; }
    get innerText() { return this.textContent; }
    set innerHTML(v) { this._innerHTML = String(v ?? ''); }
    get innerHTML() { return this._innerHTML; }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[camel] = String(v);
      }
    }
    getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
    hasAttribute(k) { return this.attributes.has(k); }
    removeAttribute(k) { this.attributes.delete(k); }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    append(...nodes) { nodes.forEach(n => this.appendChild(n)); }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) { this.children.splice(idx, 1); child.parentNode = null; }
    }
    remove() { if (this.parentNode) this.parentNode.removeChild(this); }
    cloneNode(deep) {
      const copy = new MiniNode(this.tagName);
      copy.className = this.className;
      copy.dataset = { ...this.dataset };
      this.attributes.forEach((v, k) => copy.attributes.set(k, v));
      copy._textContent = this._textContent;
      copy._innerHTML = this._innerHTML;
      if (deep) this.children.forEach(c => copy.appendChild(c.cloneNode(true)));
      return copy;
    }
    addEventListener(t, fn) {
      if (!this.listeners.has(t)) this.listeners.set(t, []);
      this.listeners.get(t).push(fn);
    }
    dispatchEvent(ev) {
      ev.target = ev.target || this;
      ev.preventDefault = ev.preventDefault || (() => {});
      ev.stopPropagation = ev.stopPropagation || (() => {});
      const list = this.listeners.get(ev.type) || [];
      list.forEach(fn => fn(ev));
      return true;
    }
    matches(sel) {
      return sel.split(',').map(s => s.trim()).some(part => {
        if (part.includes(':not(')) {
          const base = part.split(':not(')[0];
          return base ? this.matches(base) : true;
        }
        const mAttr = part.match(/\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/);
        if (mAttr) {
          const has = this.hasAttribute(mAttr[1]) && (mAttr[2] === undefined || this.getAttribute(mAttr[1]) === mAttr[2]);
          const cls = part.match(/\.([a-zA-Z0-9_-]+)/g);
          if (!has) return false;
          if (!cls) return true;
          return cls.every(c => this.classList.contains(c.slice(1)));
        }
        const mCls = part.match(/^\.([a-zA-Z0-9_-]+)(?:\s+([a-zA-Z0-9_-]+))?$/);
        if (mCls) {
          if (mCls[2]) return this.tagName === mCls[2].toUpperCase() && this.parentNode?.matches(`.${mCls[1]}`);
          return this.classList.contains(mCls[1]);
        }
        return false;
      });
    }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (cur.matches(sel)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = n => {
        for (const c of n.children) {
          if (c.matches(sel)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  }

  const docListeners = new Map();
  const root = new MiniNode('html');
  const head = new MiniNode('head');
  const body = new MiniNode('body');
  root.append(head, body);
  const doc = {
    documentElement: root,
    head,
    body,
    createElement: tag => new MiniNode(tag),
    querySelector: sel => root.querySelector(sel),
    querySelectorAll: sel => root.querySelectorAll(sel),
    addEventListener: (t, fn) => {
      if (!docListeners.has(t)) docListeners.set(t, []);
      docListeners.get(t).push(fn);
    },
    removeEventListener: () => {},
    dispatchEvent: () => {},
  };
  const win = {
    navigator: { language: 'zh-CN' },
    requestAnimationFrame: fn => fn(),
    setTimeout,
    clearTimeout,
    KeyboardEvent: class { constructor(type, init) { this.type = type; Object.assign(this, init); } },
  };

  const transcript = new MiniNode('div');
  transcript.className = 'sand-virtual-transcript';
  const row = new MiniNode('div');
  row.className = 'sand-transcript-row';
  row.setAttribute('data-row-key', 'message:m1');
  row.setAttribute('data-role', 'user');
  const textNode = new MiniNode('div');
  textNode.textContent = 'Hello Sand Hover Menu';
  const hoverTray = new MiniNode('div');
  hoverTray.className = 'sand-message-hover-actions';
  const moreBtn = new MiniNode('button');
  moreBtn.className = 'sand-message-hover-actions__button';
  hoverTray.appendChild(moreBtn);
  row.append(textNode, hoverTray);
  transcript.appendChild(row);
  body.appendChild(transcript);

  const deletedCalls = [];
  const ctrl = msgDel.installMessageDelete({
    document: doc,
    window: win,
    locale: 'zh-CN',
    getViewingAgentId: () => 'agent-1',
    listMessages: async () => [{ id: 'm1', role: 'user', text: 'Hello Sand Hover Menu', timestampMs: 100 }],
    deleteMessages: async req => { deletedCalls.push(req); return { deletedIds: req.ids }; },
  });

  // Simulate clicking hover ··· button, then Sand opening emoji strip + More menu-list
  (docListeners.get('pointerdown') || []).forEach(fn => fn({ target: moreBtn, button: 0, clientX: 10, clientY: 10 }));
  const emojiList = new MiniNode('div');
  emojiList.setAttribute('data-component', 'menu-list');
  const reactionMore = new MiniNode('button');
  reactionMore.setAttribute('role', 'menuitem');
  reactionMore.setAttribute('data-component', 'quick-reaction-row-more');
  emojiList.appendChild(reactionMore);

  const officialList = new MiniNode('div');
  officialList.setAttribute('data-component', 'menu-list');
  const copyRow = new MiniNode('div');
  copyRow.setAttribute('role', 'menuitem');
  copyRow.className = 'sand-menu-row-sample';
  const copyLeft = new MiniNode('span');
  copyLeft.setAttribute('data-component', 'menu-item-left');
  const copyLabel = new MiniNode('span');
  copyLabel.setAttribute('data-component', 'menu-item-label');
  copyLabel.textContent = '复制';
  copyRow.append(copyLeft, copyLabel);
  officialList.appendChild(copyRow);
  body.append(emojiList, officialList);

  (docListeners.get('pointerdown') || []).forEach(fn => fn({ target: moreBtn, button: 0, clientX: 10, clientY: 10 }));
  assert.equal(emojiList.querySelectorAll('[data-rokbot-msg-injected="1"]').length, 0, 'must not pollute emoji strip');
  const injected = officialList.querySelectorAll('[data-rokbot-msg-injected="1"]');
  assert.equal(injected.length, 3, 'must inject separator, Select, and Delete items into cloned menu-list');
  assert.equal(injected[1].className, 'sand-menu-row-sample', 'Select row must clone native menu-row classes');
  assert.ok(injected[2].classList.contains('rokbot-msg-menu__item--danger'), 'Delete row must add danger styling');

  // Trigger Delete -> confirm in Sand alertdialog
  injected[2].dispatchEvent({ type: 'click' });
  await new Promise(r => setTimeout(r, 20));
  const dlg = body.querySelector('[data-component="base-alert-dialog-popup"][role="alertdialog"]');
  assert.ok(dlg, 'must open centered base-alert-dialog-popup');
  dlg.querySelector('.rokbot-msg-btn--danger').dispatchEvent({ type: 'click' });
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(deletedCalls, [{ agentId: 'agent-1', ids: ['m1'] }]);
  ctrl.destroy();
});

test('Desktop right-click Nm menu containing quick-reaction-row-more receives injected Select/Delete inside official menu instead of opening a separate popup', async () => {
  class MiniNode {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.attributes = new Map();
      this.children = [];
      this.parentNode = null;
      this.dataset = {};
      this._className = '';
      this._textContent = '';
      this._innerHTML = '';
      this.style = {};
      this.listeners = new Map();
      this.disabled = false;
      this.type = '';
      const self = this;
      this.classList = {
        _set: new Set(),
        add(...names) { names.filter(Boolean).forEach(n => this._set.add(n)); self._className = [...this._set].join(' '); },
        remove(...names) { names.forEach(n => this._set.delete(n)); self._className = [...this._set].join(' '); },
        toggle(n, force) {
          const on = force !== undefined ? Boolean(force) : !this._set.has(n);
          if (on) this._set.add(n); else this._set.delete(n);
          self._className = [...this._set].join(' ');
          return on;
        },
        contains(n) { return this._set.has(n); },
      };
    }
    get className() { return this._className; }
    set className(v) {
      this._className = String(v || '');
      this.classList._set = new Set(this._className.split(/\s+/).filter(Boolean));
    }
    get textContent() {
      if (this.children.length === 0) return this._textContent;
      return this._textContent + this.children.map(c => c.textContent).join('');
    }
    set textContent(v) { this._textContent = String(v ?? ''); this.children = []; }
    get innerText() { return this.textContent; }
    set innerHTML(v) { this._innerHTML = String(v ?? ''); }
    get innerHTML() { return this._innerHTML; }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[camel] = String(v);
      }
    }
    getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
    hasAttribute(k) { return this.attributes.has(k); }
    removeAttribute(k) { this.attributes.delete(k); }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    append(...nodes) { nodes.forEach(n => this.appendChild(n)); }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) { this.children.splice(idx, 1); child.parentNode = null; }
    }
    remove() { if (this.parentNode) this.parentNode.removeChild(this); }
    cloneNode(deep) {
      const copy = new MiniNode(this.tagName);
      copy.className = this.className;
      copy.dataset = { ...this.dataset };
      this.attributes.forEach((v, k) => copy.attributes.set(k, v));
      copy._textContent = this._textContent;
      copy._innerHTML = this._innerHTML;
      if (deep) this.children.forEach(c => copy.appendChild(c.cloneNode(true)));
      return copy;
    }
    addEventListener(t, fn) {
      if (!this.listeners.has(t)) this.listeners.set(t, []);
      this.listeners.get(t).push(fn);
    }
    dispatchEvent(ev) {
      ev.target = ev.target || this;
      ev.preventDefault = ev.preventDefault || (() => {});
      ev.stopPropagation = ev.stopPropagation || (() => {});
      const list = this.listeners.get(ev.type) || [];
      list.forEach(fn => fn(ev));
      return true;
    }
    matches(sel) {
      return sel.split(',').map(s => s.trim()).some(part => {
        if (part.includes(':not(')) {
          const base = part.split(':not(')[0];
          return base ? this.matches(base) : true;
        }
        const mAttr = part.match(/\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/);
        if (mAttr) {
          return this.hasAttribute(mAttr[1]) && (mAttr[2] === undefined || this.getAttribute(mAttr[1]) === mAttr[2]);
        }
        const mCls = part.match(/^\.([a-zA-Z0-9_-]+)$/);
        return mCls ? this.classList.contains(mCls[1]) : false;
      });
    }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (cur.matches(sel)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = n => {
        for (const c of n.children) {
          if (c.matches(sel)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  }

  const docListeners = new Map();
  let observerCb = null;
  const root = new MiniNode('html');
  const head = new MiniNode('head');
  const body = new MiniNode('body');
  root.append(head, body);
  const doc = {
    documentElement: root,
    head,
    body,
    createElement: tag => new MiniNode(tag),
    querySelector: sel => root.querySelector(sel),
    querySelectorAll: sel => root.querySelectorAll(sel),
    addEventListener: (t, fn) => {
      if (!docListeners.has(t)) docListeners.set(t, []);
      docListeners.get(t).push(fn);
    },
    removeEventListener: () => {},
    dispatchEvent: () => {},
  };
  const win = {
    navigator: { language: 'zh-CN' },
    requestAnimationFrame: fn => setTimeout(fn, 10),
    setTimeout,
    clearTimeout,
    KeyboardEvent: class { constructor(type, init) { this.type = type; Object.assign(this, init); } },
    MutationObserver: class {
      constructor(cb) { observerCb = cb; }
      observe() {}
      disconnect() {}
    },
  };

  const transcript = new MiniNode('div');
  transcript.className = 'sand-virtual-transcript';
  const row = new MiniNode('div');
  row.className = 'sand-transcript-row';
  row.setAttribute('data-row-key', 'send-message:m2');
  row.setAttribute('data-role', 'assistant');
  const bubble = new MiniNode('div');
  bubble.textContent = 'Assistant reply with reactions';
  row.appendChild(bubble);
  transcript.appendChild(row);
  body.appendChild(transcript);

  const ctrl = msgDel.installMessageDelete({
    document: doc,
    window: win,
    locale: 'zh-CN',
    getViewingAgentId: () => 'agent-1',
    listMessages: async () => [{ id: 'm2', role: 'assistant', text: 'Assistant reply with reactions', timestampMs: 200 }],
    deleteMessages: async req => ({ deletedIds: req.ids }),
  });

  // Fire right-click contextmenu inside the message row
  (docListeners.get('contextmenu') || []).forEach(fn => fn({ target: bubble, clientX: 120, clientY: 220 }));

  // Simulate official Sand <Nm.Content> mounting BOTH quick reactions + action section inside one menu-list
  const popup = new MiniNode('div');
  popup.setAttribute('data-component', 'menu-popup');
  popup.setAttribute('data-open', '');
  const listEl = new MiniNode('div');
  listEl.setAttribute('data-component', 'menu-list');

  const reactionSection = new MiniNode('div');
  reactionSection.setAttribute('data-menu-section', 'true');
  reactionSection.className = 'sand-menu-section-cls';
  const moreEmojiBtn = new MiniNode('button');
  moreEmojiBtn.setAttribute('role', 'menuitem');
  moreEmojiBtn.setAttribute('data-component', 'quick-reaction-row-more');
  reactionSection.appendChild(moreEmojiBtn);

  const officialSep = new MiniNode('div');
  officialSep.setAttribute('role', 'separator');
  officialSep.setAttribute('data-component', 'menu-separator');
  officialSep.setAttribute('data-menu-section-divider', 'true');
  officialSep.className = 'sand-sep-cls';

  const actionSection = new MiniNode('div');
  actionSection.setAttribute('data-menu-section', 'true');
  actionSection.className = 'sand-menu-section-cls';
  const replyRow = new MiniNode('div');
  replyRow.setAttribute('role', 'menuitem');
  replyRow.setAttribute('data-component', 'menu-row');
  replyRow.className = 'sand-menu-row-cls';
  const replyLeft = new MiniNode('span');
  replyLeft.setAttribute('data-component', 'menu-item-left');
  const replyLabel = new MiniNode('span');
  replyLabel.setAttribute('data-component', 'menu-item-label');
  replyLabel.textContent = '回复';
  replyRow.append(replyLeft, replyLabel);
  actionSection.appendChild(replyRow);

  listEl.append(reactionSection, officialSep, actionSection);
  popup.appendChild(listEl);
  body.appendChild(popup);
  observerCb?.();

  // Wait past the fallback timer to confirm no separate fallback menu is spawned
  await new Promise(r => setTimeout(r, 230));
  assert.equal(body.querySelectorAll('[data-rokbot-msg-menu]').length, 0, 'must NOT open separate fallback right-click menu');
  const injected = listEl.querySelectorAll('[data-rokbot-msg-injected="1"]');
  assert.equal(injected.length, 3, 'must inject separator, Select, and Delete directly into official Nm menu');
  assert.equal(injected[0].className, 'sand-sep-cls', 'must clone native menu-separator styling');
  assert.equal(injected[1].className, 'sand-menu-row-cls', 'must clone native menu-row (NOT quick-reaction-row-more!)');
  assert.ok(injected[2].classList.contains('rokbot-msg-menu__item--danger'), 'must style Delete item as danger');
  const injectedSection = listEl.querySelector('[data-rokbot-msg-injected-section="1"]');
  assert.ok(injectedSection, 'must wrap Select/Delete in a cloned [data-menu-section]');
  assert.equal(injectedSection.className, 'sand-menu-section-cls');
  ctrl.destroy();
});

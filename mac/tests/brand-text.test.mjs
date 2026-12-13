import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import brandText from '../clients/desktop/brand-text.cjs';

const {
  rebrandUiText,
  shouldSkipElement,
  rebrandSubtree,
  rebrandDocumentTitle,
  installBrandTextRebrand,
} = brandText;

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function createDomStub(title = 'Grok Bot') {
  class StubNode {
    constructor(nodeType, tagName = null) {
      this.nodeType = nodeType;
      this.tagName = tagName ? tagName.toUpperCase() : null;
      this.childNodes = [];
      this.parentNode = null;
      this.parentElement = null;
      this.attrs = new Map();
      this.classNames = new Set();
      this.isContentEditable = false;
      this.id = '';
    }
    appendChild(child) {
      child.parentNode = this;
      if (this.nodeType === 1) child.parentElement = this;
      this.childNodes.push(child);
      return child;
    }
    setAttribute(name, value) {
      const str = String(value);
      this.attrs.set(name, str);
      if (name === 'id') this.id = str;
      if (name === 'class') this.classNames = new Set(str.split(/\s+/).filter(Boolean));
      if (name === 'contenteditable') this.isContentEditable = str.toLowerCase() !== 'false';
    }
    getAttribute(name) {
      return this.attrs.has(name) ? this.attrs.get(name) : null;
    }
    matchesSingle(sel) {
      if (sel.startsWith('#')) return this.id === sel.slice(1);
      if (sel.startsWith('.')) return this.classNames.has(sel.slice(1));
      if (sel.startsWith('[') && sel.endsWith(']')) {
        const inner = sel.slice(1, -1);
        const eq = inner.indexOf('=');
        if (eq >= 0) {
          const key = inner.slice(0, eq);
          const expected = inner.slice(eq + 1).replace(/^"|"$/g, '');
          return this.getAttribute(key) === expected;
        }
        return this.attrs.has(inner);
      }
      return this.tagName === sel.toUpperCase();
    }
    closest(selectorList) {
      const selectors = selectorList.split(',').map(s => s.trim()).filter(Boolean);
      let cur = this;
      while (cur && cur.nodeType === 1) {
        if (selectors.some(sel => cur.matchesSingle(sel))) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
  }

  const el = (tag, attrs = {}, children = []) => {
    const node = new StubNode(1, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    for (const c of children) node.appendChild(typeof c === 'string' ? text(c) : c);
    return node;
  };
  const text = value => {
    const node = new StubNode(3);
    node.nodeValue = value;
    return node;
  };

  const documentElement = el('html', {}, [el('body')]);
  const doc = {
    title,
    documentElement,
    body: documentElement.childNodes[0],
    getElementById(id) {
      const find = n => {
        if (n.nodeType === 1 && n.id === id) return n;
        for (const c of n.childNodes) {
          const hit = find(c);
          if (hit) return hit;
        }
        return null;
      };
      return find(documentElement);
    },
  };
  return { doc, el, text };
}

test('rebrandUiText rewrites Grok Bot / GrokBot UI copy while preserving migration and protocol strings', () => {
  assert.equal(rebrandUiText('Grok Bot'), 'RokBot');
  assert.equal(rebrandUiText('About Grok Bot'), 'About RokBot');
  assert.equal(rebrandUiText('GrokBot Settings'), 'RokBot Settings');
  assert.equal(rebrandUiText("Grok Bot's computer"), "RokBot's computer");

  // Migration wizard phrases must stay intact.
  for (const preserved of [
    '从 Grok Bot 迁移',
    'Migrate from Grok Bot',
    '把迁移 prompt 发给 Grok Bot 即可',
    '读取 ~/Library/Application Support/Grok Bot 数据目录',
    'Grok Bot Local（旧版本地客户端）',
    'Grok Bot 聊天记录.md',
    'Read the local Grok Bot data, or copy a migration prompt so Grok Bot exports memories.',
  ]) {
    assert.equal(rebrandUiText(preserved), preserved);
  }

  // Protocol / model / technical tokens must stay intact.
  for (const technical of [
    'grokbot://app/v1/chat?id=agent-1',
    'grok-4-fast',
    'GROK_BOT_TOOL_NAMES',
    'SuperGrok',
  ]) {
    assert.equal(rebrandUiText(technical), technical);
  }
});

test('rebrandSubtree and installBrandTextRebrand rewrite UI chrome and skip messages, code, inputs and migration UI', () => {
  const { doc, el, text } = createDomStub('Chat — Grok Bot');
  const titleHeading = el('h2', { title: 'About Grok Bot' }, ['About Grok Bot']);
  const navBtn = el('button', { 'aria-label': 'GrokBot Settings' }, ['Grok Bot']);
  const searchInput = el('input', { placeholder: 'Search Grok Bot' });
  const chatMsg = el('div', { class: 'sand-message' }, ['User asked about Grok Bot']);
  const markdown = el('div', { class: 'sand-markdown' }, [el('p', {}, ['Grok Bot in markdown'])]);
  const code = el('pre', {}, [el('code', {}, ['const x = "Grok Bot";'])]);
  const editable = el('div', { contenteditable: 'true' }, ['Editing Grok Bot']);
  const migrateSection = el('section', { 'data-rokbot-migrate-settings': '1' }, [
    el('div', {}, ['从 Grok Bot 迁移']),
  ]);
  const preserved = el('span', { 'data-rokbot-preserve-brand': '1' }, ['Grok Bot']);
  const textArea = el('textarea', {}, ['Grok Bot draft']);

  doc.body.appendChild(titleHeading);
  doc.body.appendChild(navBtn);
  doc.body.appendChild(searchInput);
  doc.body.appendChild(chatMsg);
  doc.body.appendChild(markdown);
  doc.body.appendChild(code);
  doc.body.appendChild(editable);
  doc.body.appendChild(migrateSection);
  doc.body.appendChild(preserved);
  doc.body.appendChild(textArea);

  assert.equal(shouldSkipElement(titleHeading), false);
  assert.equal(shouldSkipElement(chatMsg), true);
  assert.equal(shouldSkipElement(textArea), true);
  assert.equal(shouldSkipElement(migrateSection), true);

  let observerCb = null;
  let takeRecordsCalls = 0;
  let disconnected = false;
  class FakeMutationObserver {
    constructor(cb) { observerCb = cb; }
    observe() {}
    takeRecords() { takeRecordsCalls++; return []; }
    disconnect() { disconnected = true; }
  }

  const handle = installBrandTextRebrand({ document: doc, MutationObserver: FakeMutationObserver });
  assert.equal(doc.title, 'Chat — RokBot');
  assert.equal(titleHeading.childNodes[0].nodeValue, 'About RokBot');
  assert.equal(titleHeading.getAttribute('title'), 'About RokBot');
  assert.equal(navBtn.childNodes[0].nodeValue, 'RokBot');
  assert.equal(navBtn.getAttribute('aria-label'), 'RokBot Settings');

  // Protected regions are untouched.
  assert.equal(searchInput.getAttribute('placeholder'), 'Search Grok Bot');
  assert.equal(chatMsg.childNodes[0].nodeValue, 'User asked about Grok Bot');
  assert.equal(markdown.childNodes[0].childNodes[0].nodeValue, 'Grok Bot in markdown');
  assert.equal(code.childNodes[0].childNodes[0].nodeValue, 'const x = "Grok Bot";');
  assert.equal(editable.childNodes[0].nodeValue, 'Editing Grok Bot');
  assert.equal(migrateSection.childNodes[0].childNodes[0].nodeValue, '从 Grok Bot 迁移');
  assert.equal(preserved.childNodes[0].nodeValue, 'Grok Bot');
  assert.equal(textArea.childNodes[0].nodeValue, 'Grok Bot draft');
  assert.equal(takeRecordsCalls, 1);

  // Subsequent DOM mutations trigger normalization and drain takeRecords without recursion.
  const added = el('span', {}, ['Connect to Grok Bot']);
  doc.body.appendChild(added);
  observerCb([{ type: 'childList', addedNodes: [added] }]);
  assert.equal(added.childNodes[0].nodeValue, 'Connect to RokBot');
  assert.equal(takeRecordsCalls, 2);

  // Migration root documents are skipped completely.
  const { doc: migDoc, el: migEl } = createDomStub('Migrate from Grok Bot');
  migDoc.body.appendChild(migEl('div', { id: 'migrate-root' }, ['Grok Bot']));
  const migHandle = installBrandTextRebrand({ document: migDoc, MutationObserver: FakeMutationObserver });
  assert.equal(migDoc.title, 'Migrate from Grok Bot');
  assert.equal(migHandle.sync(), 0);
  assert.equal(rebrandDocumentTitle(doc), false);
  assert.equal(rebrandSubtree(null), 0);

  handle.disconnect();
  assert.equal(disconnected, true);
});

test('desktop preload and web patcher/bridge wire brand-text rebranding cleanly', async () => {
  const preload = await readFile(path.join(repoRoot, 'mac/clients/desktop/preload.cjs'), 'utf8');
  const loader = await readFile(path.join(repoRoot, 'mac/clients/desktop/brand-text-loader.cjs'), 'utf8');
  const webPatch = await readFile(path.join(repoRoot, 'web/patchers/patch.mjs'), 'utf8');
  const webBridge = await readFile(path.join(repoRoot, 'web/client/bridge.js'), 'utf8');

  assert.match(preload, /require\(['"]\.\/brand-text-loader\.cjs['"]\)/);
  assert.match(loader, /require\(['"]\.\/brand-text\.cjs['"]\)/);
  assert.match(webPatch, /['"]brand-text\.cjs['"]/);
  assert.match(webBridge, /import\s+['"]\.\/desktop\/brand-text\.js['"]/);
  assert.match(webBridge, /RokBotBrandText\?\.installBrandTextRebrand/);
});

test('rebrandUiText preserves real installer paths: app bundle and executable names', () => {
  // A path that names the real install location must survive verbatim, or the migration wizard
  // and the "open the old app" hints would point at a directory that does not exist.
  const preserved = [
    'Grok Bot.app',
    'Grok Bot.exe',
    'Grok Bot.app / Application Support',
    '/Applications/Grok Bot.app',
    'C:\\Users\\a\\AppData\\Local\\Programs\\Grok Bot.exe',
  ];
  for (const text of preserved) assert.equal(rebrandUiText(text), text, `expected to preserve: ${text}`);

  // The same words used as UI copy (no path shape) still get rebranded.
  assert.equal(rebrandUiText('Open Grok Bot'), 'Open RokBot');
  assert.equal(rebrandUiText('Grok Bot is ready'), 'RokBot is ready');
});

test('rebrandUiText strips Grok Build, SpaceX/SpaceXSI, and product-brand Cursor while sparing generic CSS/text cursor', () => {
  assert.equal(rebrandUiText('Linking your Grok Build and SpaceXSI accounts.'), 'Linking your RokBot accounts.');
  assert.equal(rebrandUiText('Grok Build 和 SpaceXSI 账号已连接'), 'RokBot 账号已连接');
  assert.equal(rebrandUiText('Upgrade to Grok Build'), 'Upgrade to RokBot');
  assert.equal(rebrandUiText('SpaceXAI plan ready'), 'RokBot plan ready');
  assert.equal(rebrandUiText("Cursor's device can't reach anything"), "RokBot's device can't reach anything");
  assert.equal(rebrandUiText('Cursor needs admin approval'), 'RokBot needs admin approval');
  assert.equal(rebrandUiText('Cursor 团队已连接此工作区'), 'RokBot 团队已连接此工作区');

  // Negative cases: generic cursor noun/CSS property stays untouched.
  assert.equal(rebrandUiText('cursor: pointer'), 'cursor: pointer');
  assert.equal(rebrandUiText('Move cursor to line 10'), 'Move cursor to line 10');
});

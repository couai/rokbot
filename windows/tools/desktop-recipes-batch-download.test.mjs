import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { buildZipStore, crc32, uniqueEntryName } from '../../mac/clients/desktop/zip-store.mjs';
import { createAttachmentHandlers } from '../../mac/clients/desktop/attachments.mjs';
import { readZip, entryBytes } from '../../android/patchers/signing.mjs';

const extSource = await readFile(new URL('./desktop-recipes/extensions/batch-image-download.js', import.meta.url), 'utf8');
const specSource = await readFile(new URL('./desktop-recipes/spec.mjs', import.meta.url), 'utf8');

test('zip-store builds valid ZIP STORE archives with UTF-8 names and deduplication', () => {
  const taken = new Set();
  assert.equal(uniqueEntryName('/dir/photo.png', taken), 'photo.png');
  assert.equal(uniqueEntryName('photo.png', taken), 'photo (1).png');
  assert.equal(uniqueEntryName('PHOTO.PNG', taken), 'PHOTO (2).PNG');
  assert.equal(uniqueEntryName('../evil:name?.jpg', taken), 'evil_name_.jpg');

  const files = [
    { name: '图表.png', data: Buffer.from('PNG-BYTES-ONE') },
    { name: '图表.png', data: Buffer.from('PNG-BYTES-TWO') },
    { name: 'photo.jpg', data: Buffer.from('JPG-BYTES') },
  ];
  const zip = Buffer.from(buildZipStore(files));
  const parsed = readZip(zip);
  assert.deepEqual(parsed.entries.map(e => e.name), ['图表.png', '图表 (1).png', 'photo.jpg']);
  assert.equal(entryBytes(parsed.entries[0]).toString(), 'PNG-BYTES-ONE');
  assert.equal(entryBytes(parsed.entries[1]).toString(), 'PNG-BYTES-TWO');
  assert.equal(entryBytes(parsed.entries[2]).toString(), 'JPG-BYTES');
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
});

test('desktop attachment handlers support downloadAttachments (folder) and downloadAttachmentsZip', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'rokbot-batch-dl-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const outFolder = path.join(tmp, 'saved');
  await mkdir(outFolder, { recursive: true });
  const zipDest = path.join(tmp, 'bundle.zip');

  const remoteFiles = new Map([
    ['/host/a.png', Buffer.from('IMG-ALPHA')],
    ['/host/b.png', Buffer.from('IMG-BETA-DATA')],
  ]);
  let errorShown = 0;
  const handlers = createAttachmentHandlers({
    command: async (method, args) => {
      assert.equal(method, 'readAttachmentChunk');
      const data = remoteFiles.get(args.path);
      if (!data) return null;
      const slice = data.subarray(args.offset, args.offset + args.length);
      return { totalSize: data.length, bytesBase64: slice.toString('base64'), resolvedName: path.basename(args.path) };
    },
    chooseDestination: async () => zipDest,
    chooseDirectory: async () => outFolder,
    showDownloadError: async () => { errorShown++; },
  });

  const okFolder = await handlers.downloadAttachments({
    downloads: [
      { path: '/host/a.png', suggestedName: 'pic.png' },
      { path: '/host/b.png', suggestedName: 'pic.png' },
    ],
  });
  assert.equal(okFolder, true);
  assert.equal(errorShown, 0);
  const savedNames = (await readdir(outFolder)).sort();
  assert.deepEqual(savedNames, ['pic (1).png', 'pic.png']);
  assert.equal(await readFile(path.join(outFolder, 'pic.png'), 'utf8'), 'IMG-ALPHA');
  assert.equal(await readFile(path.join(outFolder, 'pic (1).png'), 'utf8'), 'IMG-BETA-DATA');

  const okZip = await handlers.downloadAttachmentsZip({
    downloads: [
      { path: '/host/a.png', suggestedName: 'one.png' },
      { path: '/host/b.png', suggestedName: 'two.png' },
    ],
    suggestedName: 'bundle.zip',
  });
  assert.equal(okZip, true);
  const parsed = readZip(await readFile(zipDest));
  assert.deepEqual(parsed.entries.map(e => e.name), ['one.png', 'two.png']);
  assert.equal(entryBytes(parsed.entries[0]).toString(), 'IMG-ALPHA');
  assert.equal(entryBytes(parsed.entries[1]).toString(), 'IMG-BETA-DATA');
});

test('batch-image-download.js tracks images per conversation and renders Media Viewer button + multi-select modal', async () => {
  const jsx = (type, props, key) => ({ type, props, key });
  const listeners = new Map();
  const win = {
    desktop: { main: { downloadAttachments: async () => true, resolveAttachmentMedia: async () => null } },
    localBot: { downloadAttachmentsZip: async () => true },
    addEventListener: (type, fn) => listeners.set(type, [...(listeners.get(type) ?? []), fn]),
    removeEventListener: () => {},
    dispatchEvent: ev => { for (const fn of listeners.get(ev.type) ?? []) fn(ev); },
  };
  const ctx = vm.createContext({
    window: win,
    document: { body: null },
    Event: class Event { constructor(type) { this.type = type; } },
    grokText: (zh) => zh,
    Z: { jsx, jsxs: jsx, Fragment: 'Fragment' },
    X: {
      useMemo: fn => fn(),
      useState: init => [typeof init === 'function' ? init() : init, () => {}],
      useEffect: () => {},
      useRef: v => ({ current: v }),
      useSyncExternalStore: (_sub, snap) => snap(),
    },
    BS: {},
    Yt: () => null,
    IC: 'IconButton',
    le: 'Tooltip',
  });
  ctx.globalThis = ctx;
  vm.runInContext(extSource, ctx);

  // Per-conversation image tracking
  ctx.rokSetActiveAgentId('bot-1');
  await ctx.rokTrackResolvedMedia({ source: '/a/1.png' }, Promise.resolve({ kind: 'image', src: 'data:image/png;base64,AAA', width: 100, height: 100 }));
  await ctx.rokTrackResolvedMedia({ source: '/a/2.jpg' }, Promise.resolve({ kind: 'image', src: 'data:image/jpeg;base64,BBB', width: 100, height: 100 }));
  await ctx.rokTrackResolvedMedia({ source: '/a/video.mp4' }, Promise.resolve({ kind: 'video', src: 'blob:1' }));
  assert.equal(ctx.rokBatchImageStore().getSnapshot().items.length, 2);

  // Switching conversation isolates tracked images
  ctx.rokSetActiveAgentId('bot-2');
  assert.equal(ctx.rokBatchImageStore().getSnapshot().items.length, 0);
  ctx.rokSetActiveAgentId('bot-1');
  assert.equal(ctx.rokBatchImageStore().getSnapshot().items.length, 2);

  // Media viewer button hides for 1 image and renders for 2+ images
  assert.equal(ctx.RokMediaViewerBatchButton({ sources: ['/a/1.png'], captions: [], embedded: false }), null);
  const mvBtn = ctx.RokMediaViewerBatchButton({ sources: ['/a/1.png', '/a/2.jpg', '/a/video.mp4'], captions: ['One', 'Two'], embedded: false });
  assert.equal(mvBtn.type, 'button');
  assert.equal(mvBtn.props['data-rokbot-batch-download'], 'media-viewer');

  // Chat header entry: hidden below 2 images or for another conversation, otherwise an icon button with tooltip
  ctx.rokSetActiveAgentId('bot-2');
  assert.equal(ctx.RokChatHeaderBatchButton({ agentId: 'bot-1' }), null);
  assert.equal(ctx.RokChatHeaderBatchButton({ agentId: 'bot-2' }), null);
  ctx.rokSetActiveAgentId('bot-1');
  assert.equal(ctx.RokChatHeaderBatchButton({ agentId: 'bot-2' }), null);
  const header = ctx.RokChatHeaderBatchButton({ agentId: 'bot-1' });
  assert.equal(header.type, 'Tooltip');
  assert.equal(header.props.content, '批量下载图片（2）');
  assert.equal(header.props.children.type, 'IconButton');
  assert.equal(header.props.children.props['data-rokbot-batch-download'], 'chat-header');
  assert.equal(typeof header.props.children.props.onClick, 'function');

  // No always-visible floating button any more; the header control is wired into the chat header
  assert.doesNotMatch(extSource, /rok-batch-fab/);
  assert.match(specSource, /\(0,Z\.jsx\)\(RokChatHeaderBatchButton,\{agentId:n\.id\}\)/);

  // Verify no emoji characters anywhere in the extension UI
  assert.doesNotMatch(extSource, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
});

// A small DOM stand-in for the right-click menu and the lightbox (portal-less render).
function fakeDom() {
  const made = [];
  const listeners = new Map();
  const node = (tag) => {
    const el = {
      tagName: String(tag).toUpperCase(), style: {}, dataset: {}, children: [], parentNode: null, textContent: '',
      className: '', type: '', attrs: {}, _closest: null, _focus: false,
      setAttribute(k, v) { this.attrs[k] = v; },
      getAttribute(k) { return this.attrs[k] ?? null; },
      appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
      append() { for (const c of arguments) this.children.push(c); },
      remove() { const p = this.parentNode; if (p) p.children = p.children.filter(c => c !== this); this.parentNode = null; return el; },
      addEventListener(type, fn) { el._on = el._on || {}; (el._on[type] ||= []).push(fn); },
      removeEventListener() {},
      contains(other) { let n = other; while (n) { if (n === el) return true; n = n.parentNode; } return false; },
      getBoundingClientRect() { return { width: 200, height: 80 }; },
      closest() { return el._closest; },
      focus() { el._focus = true; },
      set innerHTML(v) { el._inner = v; }, get innerHTML() { return el._inner || ''; },
      dispatch(type, ev) { for (const fn of (el._on?.[type] || [])) fn(ev); },
    };
    made.push(el);
    return el;
  };
  const doc = {
    body: node('body'),
    createElement: tag => (tag === 'style' ? Object.assign(node('style'), { textContent: '' }) : node(tag)),
    createTextNode: text => ({ nodeType: 3, textContent: text }),
    addEventListener: (type, fn) => listeners.set(type, [...(listeners.get(type) ?? []), fn]),
    removeEventListener: () => {},
    dispatch: (type, ev) => { for (const fn of (listeners.get(type) ?? [])) fn(ev); },
  };
  return { doc, node, made, listeners };
}

function menuContext(dom, main) {
  const jsx = (type, props, key) => ({ type, props, key });
  const win = {
    desktop: { main: main || {} },
    innerWidth: 1200, innerHeight: 800,
    addEventListener: () => {}, removeEventListener: () => {},
  };
  const ctx = vm.createContext({
    window: win, document: dom.doc, Event: class Event { constructor(type) { this.type = type; } },
    setTimeout: fn => { fn(); return 0; }, clearTimeout: () => {},
    grokText: zh => zh, Z: { jsx, jsxs: jsx, Fragment: 'Fragment' },
    X: {
      useMemo: fn => fn(), useState: init => [typeof init === 'function' ? init() : init, () => {}],
      useEffect: fn => { ctx.__effects.push(fn); }, useRef: v => ({ current: v }),
      useSyncExternalStore: (_s, snap) => snap(),
    },
    BS: {}, Yt: () => null, IC: 'IconButton', le: 'Tooltip',
  });
  ctx.globalThis = ctx; ctx.__effects = [];
  vm.runInContext(extSource, ctx);
  return ctx;
}

test('a right-clicked data: image opens a menu with Copy and Save-as that call the main process', async () => {
  const dom = fakeDom();
  const copied = [], saved = [];
  const main = {
    copyAttachmentImage: async arg => (copied.push(arg), true),
    downloadAttachment: async arg => (saved.push(arg), true),
  };
  const ctx = menuContext(dom, main);
  ctx.rokSetActiveAgentId('bot-1');
  ctx.rokBatchImageStore().record({ source: '/a/1.png', src: 'data:image/png;base64,AAA' });

  const img = dom.node('img');
  img.className = 'sand-media-viewer__image';
  img.attrs.src = 'data:image/png;base64,AAA';
  img.attrs.alt = '';
  const target = ctx.rokBatchImageTarget(img);
  assert.equal(target.source, '/a/1.png');
  assert.equal(target.src, 'data:image/png;base64,AAA');

  const opened = ctx.rokBatchOpenImageMenu(10, 10, target);
  assert.equal(opened, true);
  const menu = dom.doc.body.children.find(c => c.className === 'rok-imgmenu');
  assert.ok(menu, 'menu host is mounted');
  const labels = menu.children.filter(c => c.className === 'rok-imgmenu-item').map(b => b.children.at(-1).textContent);
  assert.deepEqual(labels, ['复制图片', '图片另存为…']);

  const [copyBtn, saveBtn] = menu.children.filter(c => c.className === 'rok-imgmenu-item');
  copyBtn.dispatch('click', { preventDefault() {}, stopPropagation() {} });
  await Promise.resolve(); await Promise.resolve();
  saveBtn.dispatch('click', { preventDefault() {}, stopPropagation() {} });
  await Promise.resolve(); await Promise.resolve();
  assert.equal(copied.length, 1);
  assert.equal(copied[0].path, '/a/1.png');
  assert.equal(saved.length, 1);
  assert.equal(saved[0].path, '/a/1.png');
});

test('a non-data: image and a viewer without desktop.main yield no menu', () => {
  const dom = fakeDom();
  const ctx = menuContext(dom, {});
  const img = dom.node('img'); img.attrs.src = 'https://example.com/a.png';
  assert.equal(ctx.rokBatchImageTarget(img), null);
  const data = dom.node('img'); data.attrs.src = 'data:image/png;base64,AAA';
  assert.equal(ctx.rokBatchOpenImageMenu(0, 0, ctx.rokBatchImageTarget(data)), false, 'no main: no menu');
});

test('the viewer draws a stage image and a copy button when the current image is drawn', () => {
  const jsx = (type, props, key) => ({ type, props, key });
  const dom = fakeDom();
  const ctx = menuContext(dom, { copyAttachmentImage: async () => true });
  ctx.rokSetActiveAgentId('bot-1');
  const items = [
    { source: '/a/1.png', src: 'data:image/png;base64,AAA', suggestedName: '1.png' },
    { source: '/a/2.png', src: 'data:image/png;base64,BBB', suggestedName: '2.png' },
  ];
  const tree = ctx.RokBatchImageModal({ items, onClose: () => {} });
  const json = JSON.stringify(tree);
  assert.match(json, /rok-batch-stage-img/);
  assert.match(json, /data-rokbot-batch-shot/);
  assert.match(json, /复制图片/);
  assert.match(json, /rok-batch-strip/);
});

// No emoji anywhere in the merged extension, including the menu helpers.
test('the merged extension has no emoji', () => {
  assert.doesNotMatch(extSource, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
});

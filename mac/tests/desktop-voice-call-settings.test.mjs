// The gear in the call bar: voice-call-settings.cjs fills the original [data-voice-call-settings]
// tray with the Host's voices and a speed, keeps the choice per Bot and sends it to the Host.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(import.meta.url);
const settings = require('../clients/desktop/voice-call-settings.cjs');
const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8');

// Just enough DOM for the module: elements, attributes, dataset, events and the two selectors it uses.
class FakeElement {
  constructor(document, tag) {
    Object.assign(this, { ownerDocument: document, tagName: tag.toUpperCase(), children: [], parentNode: null,
      attributes: new Map(), dataset: {}, listeners: new Map(), className: '', textContent: '', id: '', disabled: false });
  }
  get isConnected() { let node = this; while (node.parentNode) node = node.parentNode; return node === this.ownerDocument.documentElement; }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  removeAttribute(name) { this.attributes.delete(name); }
  hasAttribute(name) { return this.attributes.has(name); }
  append(...nodes) { for (const node of nodes) { node.parentNode = this; this.children.push(node); } this.ownerDocument.changed(); }
  replaceChildren(...nodes) { for (const node of this.children) node.parentNode = null; this.children = []; this.append(...nodes); }
  remove() { if (this.parentNode) { this.parentNode.children = this.parentNode.children.filter(node => node !== this); this.parentNode = null; } }
  addEventListener(type, listener) { this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]); }
  dispatch(type) { for (const listener of this.listeners.get(type) ?? []) listener({ type, target: this }); }
  click() { if (!this.disabled) this.dispatch('click'); }
  *walk() { for (const node of this.children) { yield node; yield* node.walk(); } }
  get innerText() { return [this.textContent, ...this.children.map(node => node.innerText)].filter(Boolean).join('\n'); }
  matches(selector) {
    const attr = /^\[([a-z-]+)\]$/.exec(selector);
    if (attr) return this.hasAttribute(attr[1]);
    const cls = /^\.([\w-]+)$/.exec(selector);
    return Boolean(cls) && this.className.split(/\s+/).includes(cls[1]);
  }
  querySelectorAll(selector) { return [...this.walk()].filter(node => node.matches(selector)); }
  querySelector(selector) {
    const scoped = /^:scope > (.+)$/.exec(selector);
    if (scoped) return this.children.find(node => node.matches(scoped[1])) ?? null;
    return this.querySelectorAll(selector)[0] ?? null;
  }
}
class FakeDocument {
  constructor() { this.observers = new Set(); this.documentElement = new FakeElement(this, 'html'); }
  createElement(tag) { return new FakeElement(this, tag); }
  querySelectorAll(selector) { return this.documentElement.querySelectorAll(selector); }
  changed() { for (const observer of this.observers) observer.notify(); }
}
function fakeWindow(document) {
  class MutationObserver {
    constructor(callback) { this.callback = callback; }
    observe() { document.observers.add(this); }
    disconnect() { document.observers.delete(this); }
    notify() { this.callback([]); }
  }
  return { MutationObserver };
}
const settle = () => new Promise(resolve => setTimeout(resolve, 0));
function tray(document) {
  const element = document.createElement('div');
  element.setAttribute('data-voice-call-settings', 'true');
  const original = document.createElement('div');
  original.className = 'official-speed-row';
  element.append(original);
  document.documentElement.append(element);
  return element;
}

test('preferences are normalized, kept per Bot, bounded and sent only when they differ from the Host default', () => {
  assert.deepEqual(settings.normalizePreference(null), { id: '', speed: null });
  assert.deepEqual(settings.normalizePreference({ id: 'warm', speed: 1.234 }), { id: 'warm', speed: 1.23 });
  assert.deepEqual(settings.normalizePreference({ id: '../x', speed: 9 }), { id: '', speed: null });
  assert.deepEqual(settings.normalizePreference({ id: 'warm', speed: '1.2' }), { id: 'warm', speed: null });

  let store = settings.writePreference(undefined, 'bot-a', { id: 'warm', speed: null });
  store = settings.writePreference(store, 'bot-b', { id: '', speed: 1.5 });
  assert.deepEqual(settings.readPreference(store, 'bot-a'), { id: 'warm', speed: null });
  assert.deepEqual(settings.readPreference(store, 'bot-b'), { id: '', speed: 1.5 });
  assert.deepEqual(settings.readPreference(store, 'bot-c'), { id: '', speed: null });
  assert.deepEqual(settings.readPreference(store, '__proto__'), { id: '', speed: null });
  // Choosing the default again forgets the Bot.
  store = settings.writePreference(store, 'bot-a', { id: '', speed: null });
  assert.deepEqual(Object.keys(store.agents), ['bot-b']);
  for (let index = 0; index < 120; index += 1) store = settings.writePreference(store, `bot-${index}`, { id: 'warm' });
  assert.equal(Object.keys(store.agents).length, 100);
  assert.equal(settings.readPreference(store, 'bot-119').id, 'warm');
  assert.equal(settings.readPreference(store, 'bot-0').id, '');

  assert.equal(settings.requestVoice({ id: '', speed: null }), undefined);
  assert.deepEqual(settings.requestVoice({ id: 'warm', speed: 0.8 }), { id: 'warm', speed: 0.8 });
});

test('the gear tray lists the Host voices, saves a choice for the call Bot and reports when it applies', async () => {
  const document = new FakeDocument();
  const saved = [];
  let loads = 0;
  const controller = settings.installVoiceCallSettings({
    document, window: fakeWindow(document), locale: 'zh-CN',
    load: async () => {
      loads += 1;
      return { agentId: 'bot-1', preference: { id: 'gone', speed: null },
        options: { enabled: true, automatic: true, speed: { min: 0.5, max: 2, default: 1 },
          voices: [{ id: 'warm', name: '温柔女声' }, { id: 'calm', name: '沉稳男声' }, { id: 'bad id', name: 'x' }] } };
    },
    save: async (agentId, preference) => { saved.push([agentId, preference]); return { applied: true }; },
  });
  assert.ok(controller);
  const element = tray(document);
  await settle(); await settle();
  assert.equal(element.hasAttribute('data-rokbot-voice-settings'), true);
  const panel = element.querySelector(':scope > .rokbot-voice-settings');
  assert.ok(panel, 'panel added to the tray');
  assert.equal(loads, 1);
  const voices = panel.querySelectorAll('.rokbot-voice-settings__voice');
  assert.deepEqual(voices.map(button => button.textContent), ['自动（按 Bot 匹配）', '温柔女声', '沉稳男声']);
  // A voice the administrator removed shows as the automatic choice.
  assert.deepEqual(voices.map(button => button.getAttribute('aria-checked')), ['true', 'false', 'false']);
  assert.match(panel.innerText, /通话设置[\s\S]*音色[\s\S]*语速/);

  voices[1].click();
  await settle(); await settle();
  assert.deepEqual(saved, [['bot-1', { id: 'warm', speed: null }]]);
  assert.match(panel.innerText, /已应用，将从下一句回复开始生效/);
  assert.equal(panel.querySelectorAll('.rokbot-voice-settings__voice')[1].getAttribute('aria-checked'), 'true');

  const range = panel.querySelector('.rokbot-voice-settings__range');
  range.value = '1.3';
  range.dispatch('change');
  await settle(); await settle();
  assert.deepEqual(saved.at(-1), ['bot-1', { id: 'warm', speed: 1.3 }]);
  assert.equal(panel.querySelector('.rokbot-voice-settings__value').textContent, '1.3×');
  panel.querySelector('.rokbot-voice-settings__reset').click();
  await settle(); await settle();
  assert.deepEqual(saved.at(-1), ['bot-1', { id: 'warm', speed: null }]);

  // The tray is filled once; a new tray (reopened gear) loads again.
  document.changed(); await settle();
  assert.equal(element.querySelectorAll('.rokbot-voice-settings').length, 1);
  tray(document);
  await settle(); await settle();
  assert.equal(loads, 2);
  controller.dispose();
});

test('a failed save keeps the previous choice; no voices and load errors explain themselves', async () => {
  const document = new FakeDocument();
  let fail = true;
  settings.installVoiceCallSettings({
    document, window: fakeWindow(document), locale: 'zh-CN',
    load: async () => {
      if (fail) throw new Error('offline');
      return { agentId: 'bot-1', preference: null, options: { enabled: true, automatic: false, speed: { min: 0.5, max: 2, default: 1 }, voices: [] } };
    },
    save: async () => { throw new Error('nope'); },
  });
  const first = tray(document);
  await settle(); await settle();
  assert.match(first.innerText, /无法读取语音设置/);
  fail = false;
  const second = tray(document);
  await settle(); await settle();
  assert.match(second.innerText, /默认音色/);
  assert.match(second.innerText, /管理员尚未在管理页「语音」中添加可选音色/);
  const range = second.querySelector('.rokbot-voice-settings__range');
  range.value = '1.5';
  range.dispatch('change');
  await settle(); await settle();
  assert.match(second.innerText, /保存失败，请重试/);
  assert.equal(second.querySelector('.rokbot-voice-settings__value').textContent, '1.0×');
});

test('Desktop preload, main process, Web bridge, patcher and CSS wire the call settings', () => {
  assert.ok(read('mac/clients/desktop/preload.cjs').includes("require('./voice-call-settings-loader.cjs')"));
  const loader = read('mac/clients/desktop/voice-call-settings-loader.cjs');
  assert.ok(loader.includes("'rokbot-local:voice-call-settings'") && loader.includes("'rokbot-local:voice-call-preference'"));
  const main = read('mac/clients/desktop/main.mjs');
  assert.ok(main.includes("ipcMain.handle('rokbot-local:voice-call-settings'") && main.includes("'/local/voice/options'"));
  assert.ok(main.includes("'/local/voice/preference'") && main.includes('voiceCallSettings.requestVoice('));
  assert.ok(read('mac/clients/desktop/voice.mjs').includes('...(voice ? { voice } : {})'));
  assert.ok(read('web/client/services.js').includes('...(voice ? { voice } : {})'));
  const bridge = read('web/client/bridge.js');
  assert.ok(bridge.includes("import './desktop/voice-call-settings.js'") && bridge.includes('installVoiceCallSettings'));
  assert.ok(bridge.includes("'/local/voice/options'") && bridge.includes("'/local/voice/preference'"));
  assert.ok(read('web/patchers/patch.mjs').includes("'voice-call-settings.cjs'"));
  assert.match(read('host/server/web-routes.mjs'), /voice\\\/\(status\|session\|options\|preference\)/);
  const css = read('mac/clients/desktop/workspace.css');
  assert.match(css, /\[data-voice-call-settings\]\[data-rokbot-voice-settings\] > :not\(\.rokbot-voice-settings\)\s*\{[^}]*display:\s*none/);
});

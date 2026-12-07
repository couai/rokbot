import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CUA_INSTALL_URLS,
  MACOS_PERMISSION_URLS,
  checkCuaPermissions,
  clearStaleCuaInstallLock,
  installCuaDriver,
  openDesktopPermissionSettings,
} from '../clients/desktop/plugins/cua/installer.mjs';
import { createPluginHost } from '../clients/desktop/plugins/plugin-host.mjs';
import { createNativeComputerPlugin } from '../clients/desktop/plugins/native-computer-plugin.mjs';
import { createCuaPlugin } from '../clients/desktop/plugins/cua/index.mjs';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_DIR = path.resolve(HERE, '../clients/desktop');
const pluginSettings = require(path.join(DESKTOP_DIR, 'plugin-settings.cjs'));

function fakeSpawn({ exitCode = 0, stdout = '', stderr = '', emitError = null, onSpawn } = {}) {
  return (command, args, options) => {
    const child = new EventEmitter();
    child.pid = 42424;
    child.stdout = new EventEmitter();
    child.stdout.setEncoding = () => {};
    child.stderr = new EventEmitter();
    child.stderr.setEncoding = () => {};
    child.kill = () => {};
    onSpawn?.({ command, args, options, child });
    queueMicrotask(() => {
      if (emitError) {
        child.emit('error', emitError);
        return;
      }
      if (stdout) child.stdout.emit('data', stdout);
      if (stderr) child.stderr.emit('data', stderr);
      child.emit('exit', exitCode);
    });
    return child;
  };
}

test('installCuaDriver downloads and executes installer safely on Unix and Windows and cleans temp scripts', async t => {
  const profile = await mkdtemp(path.join(tmpdir(), 'rokbot-cua-install-'));
  t.after(() => rm(profile, { recursive: true, force: true }));

  const unixStages = [];
  let unixSpawned = null;
  let scriptSeenDuringRun = false;
  const unixResult = await installCuaDriver({
    profile,
    platform: 'darwin',
    onProgress: p => unixStages.push(p.stage),
    fetchImpl: async url => {
      assert.equal(url, CUA_INSTALL_URLS.unix);
      return { ok: true, status: 200, url, text: async () => '#!/bin/bash\necho installed\n' };
    },
    spawnImpl: fakeSpawn({
      stdout: 'installed ok\n',
      onSpawn: ({ command, args, options }) => {
        unixSpawned = { command, args, options };
        scriptSeenDuringRun = existsSync(args[0]);
      },
    }),
  });
  assert.equal(unixResult.ok, true);
  assert.deepEqual(unixStages, ['downloading', 'installing']);
  assert.equal(unixSpawned.command, '/bin/bash');
  assert.deepEqual(unixSpawned.args.slice(1), ['--no-connect', '--no-test']);
  assert.equal(unixSpawned.options.env.CUA_DRIVER_NO_CONNECT, '1');
  assert.equal(unixSpawned.options.env.CUA_DRIVER_NO_TEST, '1');
  assert.equal(unixSpawned.options.shell, false);
  assert.equal(scriptSeenDuringRun, true);
  assert.equal(existsSync(unixSpawned.args[0]), false, 'temp .sh file must be cleaned up');

  let winSpawned = null;
  await installCuaDriver({
    profile,
    platform: 'win32',
    fetchImpl: async url => {
      assert.equal(url, CUA_INSTALL_URLS.win32);
      return { ok: true, status: 200, url, text: async () => 'Write-Output "ok"\n' };
    },
    spawnImpl: fakeSpawn({
      stdout: 'ok\n',
      onSpawn: ({ command, args, options }) => {
        winSpawned = { command, args, options };
      },
    }),
  });
  assert.equal(winSpawned.command, 'powershell.exe');
  assert.deepEqual(winSpawned.args.slice(0, 5), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File']);
  assert.ok(winSpawned.args[5].endsWith('.ps1'));
  assert.equal(winSpawned.args[6], '-NoConnect');
  assert.equal(winSpawned.options.shell, false);
  assert.equal(winSpawned.options.windowsHide, true);
  assert.equal(existsSync(winSpawned.args[5]), false, 'temp .ps1 file must be cleaned up');
});

test('installCuaDriver rejects unsafe downloads and propagates installer errors cleanly', async t => {
  const profile = await mkdtemp(path.join(tmpdir(), 'rokbot-cua-install-err-'));
  t.after(() => rm(profile, { recursive: true, force: true }));

  await assert.rejects(
    () => installCuaDriver({
      profile,
      platform: 'darwin',
      fetchImpl: async () => ({ ok: true, status: 200, url: 'http://insecure.example/install.sh', text: async () => 'echo hi' }),
    }),
    /non-HTTPS/i,
  );

  await assert.rejects(
    () => installCuaDriver({
      profile,
      platform: 'darwin',
      fetchImpl: async () => ({ ok: true, status: 200, url: CUA_INSTALL_URLS.unix, text: async () => '<!DOCTYPE html><html>error</html>' }),
    }),
    /HTML/i,
  );

  let failedScriptPath = '';
  await assert.rejects(
    () => installCuaDriver({
      profile,
      platform: 'linux',
      fetchImpl: async () => ({ ok: true, status: 200, url: CUA_INSTALL_URLS.unix, text: async () => '#!/bin/bash\nexit 1\n' }),
      spawnImpl: fakeSpawn({
        exitCode: 1,
        stderr: 'curl: (7) Failed to connect\n',
        onSpawn: ({ args }) => { failedScriptPath = args[0]; },
      }),
    }),
    /Failed to connect/,
  );
  assert.equal(existsSync(failedScriptPath), false, 'temp script must be removed even on error');
});

test('openDesktopPermissionSettings opens macOS privacy URLs and reports unsupported on other OSes', async () => {
  const opened = [];
  const resAx = await openDesktopPermissionSettings({
    target: 'accessibility',
    platform: 'darwin',
    openExternal: async url => opened.push(url),
  });
  const resSr = await openDesktopPermissionSettings({
    target: 'screenRecording',
    platform: 'darwin',
    openExternal: async url => opened.push(url),
  });
  assert.deepEqual(resAx, { ok: true, url: MACOS_PERMISSION_URLS.accessibility });
  assert.deepEqual(resSr, { ok: true, url: MACOS_PERMISSION_URLS.screenRecording });
  assert.deepEqual(opened, [MACOS_PERMISSION_URLS.accessibility, MACOS_PERMISSION_URLS.screenRecording]);

  const winRes = await openDesktopPermissionSettings({
    target: 'accessibility',
    platform: 'win32',
    openExternal: async () => { throw new Error('should not be called'); },
  });
  assert.deepEqual(winRes, { ok: false, unsupported: true });
});

test('checkCuaPermissions and clearStaleCuaInstallLock handle macOS TCC output and dead installer locks', async t => {
  const off = await checkCuaPermissions({
    executable: '/usr/local/bin/cua-driver',
    platform: 'darwin',
    execFileImpl: (_exe, _args, _opts, cb) => cb(null, 'Accessibility: ❌ off\nScreen Recording: ✅ on\n', ''),
  });
  assert.equal(off, true);

  const on = await checkCuaPermissions({
    executable: '/usr/local/bin/cua-driver',
    platform: 'darwin',
    execFileImpl: (_exe, _args, _opts, cb) => cb(null, 'Accessibility: ✅ on\nScreen Recording: ✅ on\n', ''),
  });
  assert.equal(on, false);

  const cuaHome = await mkdtemp(path.join(tmpdir(), 'rokbot-cua-lock-'));
  t.after(() => rm(cuaHome, { recursive: true, force: true }));
  const lockDir = path.join(cuaHome, 'packages', '.install.lock.d');
  mkdirSync(lockDir, { recursive: true });
  writeFileSync(path.join(lockDir, 'info'), 'pid=99999999\n');
  const clearedDead = await clearStaleCuaInstallLock({ env: { CUA_DRIVER_RS_HOME: cuaHome }, platform: 'darwin' });
  assert.equal(clearedDead, true);
  assert.equal(existsSync(lockDir), false);

  mkdirSync(lockDir, { recursive: true });
  writeFileSync(path.join(lockDir, 'info'), `pid=${process.pid}\n`);
  const keptLive = await clearStaleCuaInstallLock({ env: { CUA_DRIVER_RS_HOME: cuaHome }, platform: 'darwin' });
  assert.equal(keptLive, false);
  assert.equal(existsSync(lockDir), true);
});

test('PluginHost + CuaPlugin hot-reloads from native fallback to CUA after single-flight install', async t => {
  const profile = await mkdtemp(path.join(tmpdir(), 'rokbot-cua-plugin-host-'));
  t.after(() => rm(profile, { recursive: true, force: true }));

  let installed = false;
  let callMode = 'needs_permission';
  const statusEvents = [];
  let installCalls = 0;
  let catalogReloads = 0;

  const host = createPluginHost({
    backend: 'auto',
    profile,
    config: { server: 'http://127.0.0.1:8000', token: 'tok' },
    root: '/tmp/root',
    platform: 'darwin',
    isEnabled: () => true,
    onStatusChanged: s => statusEvents.push(s),
    onCatalogChanged: () => { catalogReloads += 1; },
    plugins: [
      createNativeComputerPlugin({
        createNative: async () => ({
          tools: [{ name: 'computer_screenshot' }],
          async call() { return { status: 'done', outputJson: '{}' }; },
          close() {},
        }),
      }),
      createCuaPlugin({
        findDriver: async () => (installed ? '/Users/alice/.local/bin/cua-driver' : null),
        checkPermissions: async () => false,
        createCua: async () => {
          if (!installed) {
            return { backend: 'cua', executable: null, available: false, tools: [], stop() {}, close() {} };
          }
          return {
            backend: 'cua',
            executable: '/Users/alice/.local/bin/cua-driver',
            available: true,
            tools: [{ name: 'cua_get_window_state' }, { name: 'cua_click' }],
            async call() {
              if (callMode === 'needs_permission') return { status: 'needs_permission' };
              return { status: 'done', outputJson: '{"content":[{"type":"text","text":"ok"}]}' };
            },
            stop() {},
            close() {},
          };
        },
        installDriver: async ({ onProgress }) => {
          installCalls += 1;
          onProgress({ stage: 'downloading' });
          await new Promise(resolve => setTimeout(resolve, 15));
          onProgress({ stage: 'installing' });
          installed = true;
          return { ok: true, output: 'done' };
        },
      }),
    ],
  });

  const initial = await host.reload();
  assert.equal(initial.activeBackend, 'native');
  assert.equal(host.getPluginStatus('cua-driver').installed, false);
  assert.equal(host.getPluginStatus('cua-driver').available, false);

  // Trigger concurrent installs -> single-flight lock guarantees only 1 installDriver execution
  const [r1, r2] = await Promise.all([
    host.runPluginAction('cua-driver', 'install'),
    host.runPluginAction('cua-driver', 'install'),
  ]);
  assert.equal(installCalls, 1);
  assert.equal(r1.available, true);
  assert.equal(r1.toolCount, 2);
  assert.equal(r1.stage, 'ready');
  assert.deepEqual(r1, r2);
  assert.equal(host.getSnapshot().activeBackend, 'cua');
  assert.ok(catalogReloads >= 2);

  // Check needs_permission status propagation and clearing on done
  const permOutcome = await host.computer.call({ toolId: 'cua_get_window_state' });
  assert.equal(permOutcome.status, 'needs_permission');
  assert.equal(host.getPluginStatus('cua-driver').needsPermission, true);

  callMode = 'ok';
  const okOutcome = await host.computer.call({ toolId: 'cua_get_window_state' });
  assert.equal(okOutcome.status, 'done');
  assert.equal(host.getPluginStatus('cua-driver').needsPermission, false);

  assert.ok(statusEvents.length >= 2);
  host.close();
});

test('plugin-settings renders CUA card, installs driver, opens permissions, and preload exposes plugin APIs', async () => {
  const preloadSrc = readFileSync(path.join(DESKTOP_DIR, 'preload.cjs'), 'utf8');
  assert.match(preloadSrc, /require\('\.\/plugin-settings-loader\.cjs'\)/);
  assert.doesNotMatch(preloadSrc, /cua-settings-loader\.cjs/);
  for (const api of ['getPlugins', 'togglePlugin', 'updatePluginConfig', 'runPluginAction', 'openPluginUi', 'onPluginsChanged']) {
    assert.ok(preloadSrc.includes(`${api}:`), `preload.cjs must expose window.localBot.${api}`);
  }

  // Lightweight DOM stub to test installPluginSettings mounting and click interactions for CUA
  function makeEl(tag) {
    const classSet = new Set();
    const el = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      children: [],
      attrs: new Map(),
      listeners: new Map(),
      style: {},
      _text: '',
      get className() { return [...classSet].join(' '); },
      set className(val) {
        classSet.clear();
        for (const t of String(val || '').split(/\s+/).filter(Boolean)) classSet.add(t);
        this.attrs.set('class', [...classSet].join(' '));
      },
      classList: {
        add(...names) { for (const n of names) if (n) classSet.add(n); el.attrs.set('class', [...classSet].join(' ')); },
        remove(...names) { for (const n of names) classSet.delete(n); el.attrs.set('class', [...classSet].join(' ')); },
        contains(n) { return classSet.has(n); },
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
      setAttribute(k, v) { this.attrs.set(k, String(v)); if (k === 'id') this.id = String(v); if (k === 'class') this.className = String(v); },
      getAttribute(k) { return this.attrs.get(k) ?? null; },
      hasAttribute(k) { return this.attrs.has(k); },
      removeAttribute(k) { this.attrs.delete(k); if (k === 'class') classSet.clear(); },
      prepend(...nodes) {
        for (const n of [...nodes].reverse()) {
          if (n.parentNode) n.remove();
          n.parentNode = this;
          n.parentElement = this;
          this.children.unshift(n);
        }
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
      addEventListener(type, fn) { this.listeners.set(type, fn); },
      click() { this.listeners.get('click')?.({ target: this }); },
      get textContent() { return this.children.length ? this.children.map(c => c.textContent).join('') : this._text; },
      set textContent(v) { this.children = []; this._text = String(v ?? ''); },
      set innerHTML(v) { if (v === '') this.children = []; else if (String(v).includes('<svg')) this.appendChild(makeEl('svg')); },
      get firstChild() { return this.children[0] || null; },
    };
    return el;
  }

  const rootDoc = makeEl('html');
  const head = makeEl('head');
  const layout = makeEl('div');
  layout.className = 'sand-settings-layout';
  const nav = makeEl('nav');
  nav.className = 'sand-settings-nav';
  const computerBtn = makeEl('button');
  computerBtn.className = 'sand-settings-nav__item';
  computerBtn.setAttribute('aria-current', 'page');
  computerBtn.textContent = 'Computer';
  nav.append(computerBtn);

  const panel = makeEl('div');
  panel.className = 'sand-settings-panel';
  const body = makeEl('div');
  body.className = 'sand-settings-panel__body';
  const pane = makeEl('div');
  pane.className = 'sand-settings-pane';
  const header = makeEl('h2');
  header.textContent = 'Computer';
  const existingSec = makeEl('section');
  existingSec.id = 'sand-setting-computer';
  pane.append(header, existingSec);
  body.append(pane);
  panel.append(body);
  layout.append(nav, panel);
  rootDoc.append(head, layout);

  const fakeDoc = {
    documentElement: rootDoc,
    head,
    createElement: tag => makeEl(tag),
    getElementById: id => rootDoc.querySelector(`#${id}`),
    querySelector: sel => rootDoc.querySelector(sel),
  };

  let installClicked = 0;
  let installed = false;
  const permsOpened = [];
  let statusCb = null;
  const makeSnapshot = (overrides = {}) => ({
    platform: 'darwin',
    computerBackendMode: 'auto',
    plugins: [
      {
        id: 'cua-driver',
        name: 'Cua Driver',
        enabled: true,
        available: installed,
        status: {
          installed,
          available: installed,
          toolCount: installed ? 15 : 0,
          installing: false,
          stage: installed ? 'ready' : 'idle',
          executable: installed ? '/usr/local/bin/cua-driver' : null,
          needsPermission: false,
          ...overrides,
        },
        actions: [
          { id: 'install', label: 'Install Cua Driver' },
          { id: 'reload', label: 'Reload Cua Driver' },
          { id: 'open-permissions', label: 'Open Permission Settings', platforms: ['darwin'] },
        ],
      },
    ],
  });

  const fakeWin = {
    localBot: {
      getPlugins: async () => makeSnapshot(),
      togglePlugin: async () => makeSnapshot(),
      updatePluginConfig: async () => makeSnapshot(),
      runPluginAction: async (id, actionId, payload) => {
        assert.equal(id, 'cua-driver');
        if (actionId === 'install') {
          installClicked += 1;
          installed = true;
          return { available: true, toolCount: 15 };
        }
        if (actionId === 'open-permissions') {
          permsOpened.push(payload?.target);
          return { opened: true };
        }
        return {};
      },
      onPluginsChanged: cb => { statusCb = cb; return () => {}; },
    },
  };

  const ui = pluginSettings.installPluginSettings({ document: fakeDoc, window: fakeWin, locale: 'en' });
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(pane.querySelector('[data-rokbot-plugin-settings]'), null);
  const pluginsNavBtn = nav.querySelector('[data-rokbot-plugins-nav="1"]');
  assert.ok(pluginsNavBtn, 'Plugins nav item must be injected');
  pluginsNavBtn.click();
  await new Promise(resolve => setImmediate(resolve));

  const section = panel.querySelector('[data-rokbot-plugin-settings]');
  assert.ok(section, 'Plugin section must mount inside standalone Plugins page');
  const installBtn = section.querySelector('[data-cua-action="install"]');
  assert.ok(installBtn);
  installBtn.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(installClicked, 1);
  assert.ok(section.textContent.includes('Active · 15 tools'));

  const axBtn = section.querySelector('[data-cua-action="perm-ax"]');
  assert.ok(axBtn);
  axBtn.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(permsOpened, ['accessibility']);

  statusCb?.(makeSnapshot({ toolCount: 18, needsPermission: true }));
  assert.ok(section.textContent.includes('Needs Permission'));

  ui.destroy();
  assert.equal(panel.querySelector('[data-rokbot-plugin-settings]'), null);
  assert.equal(nav.querySelector('[data-rokbot-plugins-nav="1"]'), null);
});

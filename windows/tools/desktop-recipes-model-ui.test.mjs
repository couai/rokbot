import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import test from 'node:test';
import vm from 'node:vm';
import { publicModelRouting, validateModelRouting } from '../../host/runtime/model-routing.mjs';
import { usageCharts } from './desktop-recipes/spec.mjs';

const extDir = new URL('./desktop-recipes/extensions/', import.meta.url);

/** Minimal authentic React + hooks + JSX + portal runtime for executing extension modules in node:vm. */
function createReactTestHarness({ onSetState } = {}) {
  const Fragment = Symbol('Fragment');
  const listeners = new Map();
  const timers = new Map();
  let nextTimerId = 1;
  const scheduledEffects = [];

  function createElement(type, props = {}, ...children) {
    const flat = children.length ? children : props?.children;
    return { type, props: { ...props, children: flat } };
  }

  let currentInstance = null;
  let hookIndex = 0;

  function renderTree(vnode, parentPath = 'root') {
    if (vnode === null || vnode === undefined || typeof vnode === 'boolean') return null;
    if (typeof vnode === 'string' || typeof vnode === 'number') return String(vnode);
    if (Array.isArray(vnode)) return vnode.map((c, i) => renderTree(c, `${parentPath}[${i}]`));
    if (typeof vnode.type === 'function') {
      const compName = vnode.type.name || 'Anonymous';
      const key = `${parentPath}/${compName}`;
      let inst = instances.get(key);
      if (!inst || inst.type !== vnode.type) {
        inst = { type: vnode.type, hooks: [], effects: [], path: key };
        instances.set(key, inst);
      }
      const prevInst = currentInstance;
      const prevIdx = hookIndex;
      currentInstance = inst;
      hookIndex = 0;
      let output;
      try {
        output = vnode.type(vnode.props ?? {});
      } finally {
        currentInstance = prevInst;
        hookIndex = prevIdx;
      }
      return { component: compName, props: vnode.props ?? {}, rendered: renderTree(output, key) };
    }
    if (vnode.type === Fragment) {
      return { fragment: true, children: renderTree(vnode.props?.children, `${parentPath}/F`) };
    }
    if (vnode.type && typeof vnode.type === 'object' && vnode.type.$$portal) {
      return { portal: true, target: vnode.type.target, rendered: renderTree(vnode.props?.children, `${parentPath}/Portal`) };
    }
    if (vnode.type && typeof vnode.type === 'object' && vnode.type.$$lazy) {
      const loaded = vnode.type.resolved;
      if (!loaded) return null;
      return renderTree({ type: loaded, props: vnode.props }, `${parentPath}/Lazy`);
    }
    const children = renderTree(vnode.props?.children, `${parentPath}/${String(vnode.type)}`);
    return { tag: String(vnode.type), props: vnode.props ?? {}, children };
  }

  const instances = new Map();
  let rootVnode = null;
  let lastTree = null;

  function flushEffects() {
    while (scheduledEffects.length) {
      const { inst, idx, fn } = scheduledEffects.shift();
      if (typeof inst.effects[idx]?.cleanup === 'function') {
        try { inst.effects[idx].cleanup(); } catch {}
      }
      const cleanup = fn();
      inst.effects[idx] = { ...inst.effects[idx], cleanup };
    }
  }

  function rerender() {
    if (!rootVnode) return null;
    lastTree = renderTree(rootVnode, 'root');
    flushEffects();
    lastTree = renderTree(rootVnode, 'root');
    flushEffects();
    return lastTree;
  }

  function mount(vnode) {
    rootVnode = vnode;
    return rerender();
  }

  function unmount() {
    for (const inst of instances.values()) {
      for (const eff of inst.effects) {
        if (typeof eff?.cleanup === 'function') eff.cleanup();
      }
    }
    instances.clear();
    rootVnode = null;
    lastTree = null;
  }

  const React = {
    useState(init) {
      const inst = currentInstance;
      const idx = hookIndex++;
      if (!(idx in inst.hooks)) {
        inst.hooks[idx] = typeof init === 'function' ? init() : init;
      }
      const setter = next => {
        onSetState?.(inst, idx);
        const value = typeof next === 'function' ? next(inst.hooks[idx]) : next;
        if (!Object.is(inst.hooks[idx], value)) {
          inst.hooks[idx] = value;
        }
      };
      return [inst.hooks[idx], setter];
    },
    useRef(init) {
      const inst = currentInstance;
      const idx = hookIndex++;
      if (!(idx in inst.hooks)) inst.hooks[idx] = { current: init };
      return inst.hooks[idx];
    },
    useCallback(fn, deps) {
      const inst = currentInstance;
      const idx = hookIndex++;
      const prev = inst.hooks[idx];
      if (!prev || !deps || deps.some((d, i) => !Object.is(d, prev.deps[i]))) {
        inst.hooks[idx] = { fn, deps };
      }
      return inst.hooks[idx].fn;
    },
    useEffect(fn, deps) {
      const inst = currentInstance;
      const idx = hookIndex++;
      const prev = inst.effects[idx];
      const changed = !prev || !deps || !prev.deps || deps.some((d, i) => !Object.is(d, prev.deps[i]));
      if (changed) {
        inst.effects[idx] = { deps, cleanup: prev?.cleanup };
        scheduledEffects.push({ inst, idx, fn });
      }
    },
    lazy(loader) {
      const box = { $$lazy: true, resolved: null };
      void Promise.resolve().then(loader).then(mod => {
        box.resolved = mod.default;
      });
      return box;
    },
    Suspense({ children }) { return children; },
  };

  const JSX = {
    Fragment,
    jsx(type, props) { return createElement(type, props); },
    jsxs(type, props) { return createElement(type, props); },
  };

  const ReactDOM = {
    createPortal(children, target) {
      return { type: { $$portal: true, target }, props: { children } };
    },
  };

  const win = {
    navigator: { language: 'en-US' },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      for (const fn of [...(listeners.get(event.type) ?? [])]) fn(event);
      return true;
    },
  };

  const setTimeoutTracked = (fn, ms) => {
    const id = nextTimerId++;
    timers.set(id, { fn, ms, interval: false });
    return id;
  };
  const clearTimeoutTracked = id => { timers.delete(id); };
  const setIntervalTracked = (fn, ms) => {
    const id = nextTimerId++;
    timers.set(id, { fn, ms, interval: true });
    return id;
  };
  const clearIntervalTracked = id => { timers.delete(id); };

  async function flushMicrotasks(rounds = 8) {
    for (let i = 0; i < rounds; i++) await new Promise(resolve => setImmediate(resolve));
    rerender();
  }

  async function waitFor(predicate, timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      rerender();
      const hit = predicate(lastTree);
      if (hit) return hit;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    rerender();
    return predicate(lastTree);
  }

  async function runNextTimer() {
    const first = timers.entries().next().value;
    if (!first) return false;
    const [id, entry] = first;
    if (!entry.interval) timers.delete(id);
    await entry.fn();
    await flushMicrotasks();
    return true;
  }

  return {
    React, JSX, ReactDOM, window: win, timers,
    mount, rerender, unmount, flushMicrotasks, waitFor, runNextTimer,
    getTree: () => lastTree,
    setTimeout: setTimeoutTracked,
    clearTimeout: clearTimeoutTracked,
    setInterval: setIntervalTracked,
    clearInterval: clearIntervalTracked,
  };
}

function findNodes(tree, predicate, out = []) {
  if (!tree) return out;
  if (Array.isArray(tree)) { for (const item of tree) findNodes(item, predicate, out); return out; }
  if (typeof tree === 'object') {
    if (predicate(tree)) out.push(tree);
    if (tree.rendered) findNodes(tree.rendered, predicate, out);
    if (tree.children) findNodes(tree.children, predicate, out);
  }
  return out;
}

function collectText(tree) {
  if (!tree) return '';
  if (typeof tree === 'string') return tree;
  if (Array.isArray(tree)) return tree.map(collectText).join(' ');
  if (typeof tree === 'object') {
    return [collectText(tree.rendered), collectText(tree.children), typeof tree.props?.title === 'string' ? tree.props.title : collectText(tree.props?.title), typeof tree.props?.body === 'string' ? tree.props.body : collectText(tree.props?.body), typeof tree.props?.label === 'string' ? tree.props.label : '', typeof tree.props?.description === 'string' ? tree.props.description : ''].filter(Boolean).join(' ');
  }
  return '';
}

async function startModelTestServer() {
  let routing = { version: 1, providers: [], profiles: [], defaultRoute: null, botRoutes: {} };
  let configured = false;
  let needsModel = true;
  let canConfigureModel = true;
  let forceStatus = null; // null | 401 | 403
  let reload = { revision: null, status: 'none', error: null, updatedAt: null };
  let lastPutPayload = null;

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const body = rawBody ? JSON.parse(rawBody) : {};

    const send = (code, data) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };

    if (forceStatus === 401) return send(401, { error: 'Unauthorized device' });
    if (req.url === '/local/status' && req.method === 'GET') {
      return send(200, {
        ok: true, brand: 'RokBot', initialized: true, configured, needsModel,
        canConfigureModel, hostVersion: '1.2.3', defaultMachineId: 'machine-1', reload,
      });
    }
    if (forceStatus === 403 || !canConfigureModel) {
      return send(403, { error: 'Device not authorized to configure models', canConfigureModel: false });
    }
    if (req.url === '/local/model' && req.method === 'GET') {
      return send(200, {
        ok: true, config: publicModelRouting(routing), configured, needsModel,
        routingMigrated: false, reload, canConfigureModel: true,
      });
    }
    if (req.url === '/local/model' && req.method === 'PUT') {
      lastPutPayload = body;
      try {
        routing = validateModelRouting(body, { previous: routing });
        configured = true;
        needsModel = false;
        reload = { revision: 'rev-1', status: 'waiting', error: null, updatedAt: new Date().toISOString() };
        return send(200, {
          ok: true, config: publicModelRouting(routing), configured, needsModel,
          routingMigrated: false, reload, canConfigureModel: true,
        });
      } catch (err) {
        return send(400, { error: err.message });
      }
    }
    if (req.url === '/local/model/catalog' && req.method === 'POST') {
      const provider = body.provider ?? routing.providers.find(p => p.id === body.providerId);
      if (!provider?.baseUrl) return send(400, { error: 'Missing provider' });
      return send(200, {
        ok: true,
        models: [
          { id: 'gpt-4o', efforts: ['low', 'medium', 'high'], source: 'provider', contextWindowTokens: 128000, summaryThresholdTokens: 96000, contextSource: 'provider' },
          { id: 'gpt-5', efforts: ['minimal', 'low', 'medium', 'high'], source: 'provider', contextWindowTokens: 400000, summaryThresholdTokens: 300000, contextSource: 'provider' },
        ],
      });
    }
    if (req.url === '/local/model/test' && req.method === 'POST') {
      try {
        const candidate = validateModelRouting(body, { previous: routing });
        const profile = candidate.profiles.find(p => p.id === body.profileId);
        if (!profile) return send(400, { error: 'Unknown profileId' });
        return send(200, { ok: true, profileId: profile.id, model: profile.model, reply: 'OK', latencyMs: 42, message: `Connected: ${profile.model} (42 ms) — OK` });
      } catch (err) {
        return send(400, { error: err.message });
      }
    }
    if (req.url === '/local/model/reload/force' && req.method === 'POST') {
      if (reload?.status !== 'waiting') {
        return send(409, { error: 'No model configuration is waiting to be applied.', code: 'reload-not-waiting' });
      }
      reload = { ...reload, forceRequestedAt: new Date().toISOString() };
      return send(202, { ok: true, reload });
    }
    return send(404, { error: 'Not found' });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const httpLocalBot = {
    locale: 'en-US',
    openManagementCalls: 0,
    openManagement() { this.openManagementCalls++; },
    connectionStatus: async () => ({ paired: true, connected: true, server: baseUrl, state: 'online', profile: { hostName: 'Test Host' } }),
    onConnectionChanged: () => () => {},
    getVoicePreference: async () => false,
    setVoicePreference: async v => v,
    onVoicePreferenceChanged: () => () => {},
    async _req(path, method = 'GET', body) {
      const r = await fetch(`${baseUrl}${path}`, {
        method,
        headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const json = await r.json().catch(() => ({}));
      if (!r.ok) return { ok: false, status: r.status, error: json.error || `HTTP ${r.status}`, ...json };
      return json;
    },
    getLocalStatus: () => httpLocalBot._req('/local/status'),
    getModelConfig: () => httpLocalBot._req('/local/model'),
    updateModelConfig: payload => httpLocalBot._req('/local/model', 'PUT', payload),
    fetchModelCatalog: payload => httpLocalBot._req('/local/model/catalog', 'POST', payload),
    testModelConfig: payload => httpLocalBot._req('/local/model/test', 'POST', payload),
    forceReloadModel: payload => httpLocalBot._req('/local/model/reload/force', 'POST', payload ?? {}),
  };

  return {
    httpLocalBot,
    getState: () => ({ routing, configured, needsModel, canConfigureModel, forceStatus, reload, lastPutPayload }),
    setState: patch => {
      if ('needsModel' in patch) needsModel = patch.needsModel;
      if ('canConfigureModel' in patch) canConfigureModel = patch.canConfigureModel;
      if ('forceStatus' in patch) forceStatus = patch.forceStatus;
      if ('reload' in patch) reload = patch.reload;
    },
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

async function loadExtensionsInVm(harness, localBot, dashboard = {}) {
  const moduleUrlLiteral = JSON.stringify(new URL('./desktop-recipes/extensions/module.js', import.meta.url).href);
  const i18nSrc = (await readFile(new URL('grok-local-i18n.js', extDir), 'utf8')).replace(/export /g, '');
  const gpSrc = (await readFile(new URL('general-pane.js', extDir), 'utf8')).replace(/export \{[^}]+\};?/g, '').replaceAll('import.meta.url', moduleUrlLiteral);
  const asSrc = (await readFile(new URL('account-section.js', extDir), 'utf8')).replace(/export \{[^}]+\};?/g, '').replaceAll('import.meta.url', moduleUrlLiteral);
  const eaSrc = (await readFile(new URL('eager-app.js', extDir), 'utf8')).replaceAll('import.meta.url', moduleUrlLiteral);
  const uvSrc = (await readFile(new URL('update-view.js', extDir), 'utf8')).replaceAll('import.meta.url', moduleUrlLiteral);
  const libSrc = (await readFile(new URL('library.js', extDir), 'utf8')).replace(/export \{[^}]+\};?/g, '');
  const compSrc = (await readFile(new URL('computer-view.js', extDir), 'utf8'));
  // rok-usage-format.js in the renderer is the admin page's formatter (spec.mjs), imported under rok* names.
  const usageFormatSrc = (await readFile(new URL('../../host/server/public/usage-format.js', import.meta.url), 'utf8')).replace(/^export /gm, '')
    + '\nvar rokFormatCount = formatCount, rokFormatExactCount = formatExactCount, rokWithRequestUnit = withRequestUnit;\n';
  // rok-usage-charts.js as spec.mjs ships it (usage-charts.js + the CSS), in its own scope.
  const chartsSrc = usageCharts().replace(/^import .*$/m, '').replace(/^export /gm, '');
  const usageChartsSrc = `var rokUsageCharts = (() => {\n${chartsSrc}\nreturn { usageView, attachUsageTooltip, ROK_USAGE_CHART_CSS };\n})();\n`
    + 'var rokUsageView = rokUsageCharts.usageView, rokAttachUsageTooltip = rokUsageCharts.attachUsageTooltip, ROK_USAGE_CHART_CSS = rokUsageCharts.ROK_USAGE_CHART_CSS;\n';

  const Dialog = {
    Root: ({ children, open }) => open ? harness.JSX.jsx('div', { role: 'dialog', children }) : null,
    CloseButton: () => harness.JSX.jsx('button', { type: 'button', 'aria-label': 'Close' }),
    Title: ({ children }) => harness.JSX.jsx('h2', { children }),
    Header: ({ children }) => harness.JSX.jsx('header', { children }),
    Body: ({ children }) => harness.JSX.jsx('div', { children }),
    Action: ({ children, ...p }) => harness.JSX.jsx('button', { ...p, children }),
  };
  const Section = ({ children, title, anchorId, titleAccessory, footer }) => harness.JSX.jsxs('section', { 'data-anchor': anchorId, children: [title ? harness.JSX.jsx('h3', { children: title }) : null, titleAccessory ?? null, children, footer ?? null] });
  const Row = ({ children, label, description }) => harness.JSX.jsxs('div', { 'data-row': label, children: [label, description, children] });
  const Button = ({ children, ...p }) => harness.JSX.jsx('button', { type: 'button', ...p, children });
  const Toggle = ({ isChecked, onToggle, label }) => harness.JSX.jsx('input', { type: 'checkbox', checked: isChecked, 'aria-label': label, onChange: onToggle });
  const Select = ({ options = [], value, onValueChange, placeholder, disabled, 'aria-label': ariaLabel }) => harness.JSX.jsxs('div', {
    'data-sand-select': '1',
    role: 'combobox',
    'aria-label': ariaLabel,
    'aria-disabled': disabled ? 'true' : undefined,
    value,
    options,
    onValueChange,
    children: [
      harness.JSX.jsx('span', { children: (options.find(o => o.value === value)?.label) || placeholder || '' }),
      ...options.map(o => harness.JSX.jsx('span', { 'data-option': o.value, children: o.label }, o.value)),
    ],
  });
  const Text = ({ children, ...p }) => harness.JSX.jsx('span', { ...p, children });
  const lD = ({ title, body, actions, sentiment, dismiss }) => harness.JSX.jsxs('div', {
    'data-sand-banner': sentiment,
    children: [title, body, actions, dismiss?.kind === 'close' ? harness.JSX.jsx('button', { type: 'button', onClick: dismiss.onDismiss, children: dismiss.label }) : null],
  });
  const uD = ({ children, onClick, kind }) => harness.JSX.jsx('button', { type: 'button', 'data-kind': kind, onClick, children });

  const win = Object.assign(harness.window, { localBot });
  const doc = { body: { nodeType: 1, tagName: 'BODY' } };
  const EventCtor = class Event { constructor(type) { this.type = type; } };

  const sharedGlobals = {
    window: win,
    document: doc,
    Event: EventCtor,
    URL,
    setTimeout: harness.setTimeout,
    clearTimeout: harness.clearTimeout,
    setInterval: harness.setInterval,
    clearInterval: harness.clearInterval,
  };
  const i18nCtx = vm.createContext({ ...sharedGlobals });
  i18nCtx.globalThis = i18nCtx;
  vm.runInContext(i18nSrc, i18nCtx);

  const gpExports = {};
  const gpCtx = vm.createContext({
    ...sharedGlobals,
    grokText: i18nCtx.grokText,
    Q: harness.JSX, Z: harness.React, d: Button, W: Toggle, g: Dialog,
    J: Section, Y: Row, v: Select, se: Text, K: { body2: {}, sm: {} },
    // rok-usage-dashboard.js draws into a real element; here a stub that calls `dashboard.mount`.
    rokMountUsageDashboard: (element, options) => { dashboard.mounted = { element, options }; dashboard.mount?.(options); return { refresh() {}, destroy() { dashboard.destroyed = true; } }; },
    ROK_USAGE_DASHBOARD_CSS: '.rud{display:grid}',
    __out: gpExports,
  });
  gpCtx.globalThis = gpCtx;
  vm.runInContext(`${usageFormatSrc}\n${usageChartsSrc}\n${gpSrc}\n__out.RokModelConfigModal = RokModelConfigModal;__out.RokModelSettings = RokModelSettings;__out.RokUsageSettings = RokUsageSettings;`, gpCtx);

  const acctExports = {};
  const acctCtx = vm.createContext({
    ...sharedGlobals,
    grokText: i18nCtx.grokText,
    $: harness.JSX, Q: harness.React, l: Button, RokAccountToggle: Toggle, f: Dialog,
    __out: acctExports,
  });
  acctCtx.globalThis = acctCtx;
  vm.runInContext(`${asSrc}\n__out.GrokAccountHost = GrokAccountHost;__out.GrokHostConnection = GrokHostConnection;`, acctCtx);

  const eaExports = {};
  const eaReact = {
    ...harness.React,
    lazy(fn) {
      if (String(fn).includes('RokModelConfigModal')) {
        return harness.React.lazy(async () => ({ default: gpExports.RokModelConfigModal }));
      }
      return harness.React.lazy(async () => ({ default: () => null }));
    },
  };
  const eaCtx = vm.createContext({
    ...sharedGlobals,
    grokText: i18nCtx.grokText,
    Z: eaReact, $: harness.JSX, yh: harness.ReactDOM, Hf: () => doc.body,
    wm: lD, Rc: uD, i1n: { passThrough: {} }, HVt: () => null, LY: () => null, ts: Dialog,
    __out: eaExports,
  });
  eaCtx.globalThis = eaCtx;
  vm.runInContext(`${eaSrc}\n__out.RokNeedsModelBanner = RokNeedsModelBanner;__out.RokModelConfigHost = RokModelConfigHost;`, eaCtx);

  const uvExports = {};
  const uvCtx = vm.createContext({
    ...sharedGlobals,
    grokText: i18nCtx.grokText,
    Q: harness.JSX, J: Section, Y: Row, d: Button, se: Text, K: { body2: {}, sm: {} },
    __out: uvExports,
  });
  uvCtx.globalThis = uvCtx;
  vm.runInContext(`${uvSrc}\n__out.GrokLocalVersion = GrokLocalVersion;__out.GrokLocalUpdateStatus = GrokLocalUpdateStatus;`, uvCtx);

  const libExports = {};
  const libCtx = vm.createContext({
    ...sharedGlobals,
    grokText: i18nCtx.grokText,
    j: harness.React, B: harness.JSX, GrokButton: Button, fe: () => null,
    __out: libExports,
  });
  libCtx.globalThis = libCtx;
  vm.runInContext(`${libSrc}\n__out.GrokLibraryUpload = GrokLibraryUpload;`, libCtx);

  const compExports = {};
  const compCtx = vm.createContext({
    ...sharedGlobals,
    grokText: i18nCtx.grokText,
    h: harness.JSX, d: Section, RokRemoteRow: Row, RokRemoteButton: Button, RokRemoteTypeStyles: { body2: {}, sm: {} },
    __out: compExports,
  });
  compCtx.globalThis = compCtx;
  vm.runInContext(`${compSrc}\n__out.GrokRemoteDesktop = GrokRemoteDesktop;`, compCtx);

  return { ...gpExports, ...acctExports, ...eaExports, ...uvExports, ...libExports, ...compExports, lD, uD, Dialog, win };
}

test('needsModel banner opens RokModelConfigModal directly without Settings, performs CRUD + catalog + test + key preservation + waiting->applied polling', async t => {
  const srv = await startModelTestServer();
  t.after(() => srv.close());
  const harness = createReactTestHarness();
  t.after(() => harness.unmount());
  const { RokNeedsModelBanner, RokModelConfigHost, RokModelConfigModal, uD, lD, Dialog, win } = await loadExtensionsInVm(harness, srv.httpLocalBot);

  function Shell() {
    return harness.JSX.jsxs(harness.JSX.Fragment, {
      children: [harness.JSX.jsx(RokNeedsModelBanner, {}), harness.JSX.jsx(RokModelConfigHost, {})],
    });
  }

  harness.mount(harness.JSX.jsx(Shell, {}));
  const banners = await harness.waitFor(t => {
    const hits = findNodes(t, n => n.component === 'lD');
    return hits.length ? hits : null;
  });

  assert.equal(win.__rokModelModalHostMounted, true);
  assert.equal(banners.length, 1, 'needsModel banner must render when Host needsModel=true');
  assert.equal(banners[0].props.sentiment, 'warning');
  assert.equal(banners[0].props.actions.type, uD, 'lD actions prop must be a React element (<uD>), not an object array');

  // Click banner button WITHOUT Settings ever having mounted!
  banners[0].props.actions.props.onClick();
  const addProviderBtn = await harness.waitFor(t => findNodes(t, n => n.tag === 'button' && n.props.children === 'Add provider')[0]);
  assert.ok(addProviderBtn, `Expected Add provider button in tree: ${collectText(harness.getTree())}`);

  const modals = findNodes(harness.getTree(), n => n.component === 'RokModelConfigModal');
  assert.equal(modals.length, 1, 'Clicking banner button must open RokModelConfigModal directly');
  const dialogs = findNodes(harness.getTree(), n => n.component === 'Root');
  assert.equal(dialogs.length, 1);

  // Add a provider via UI form
  addProviderBtn.props.onClick();
  harness.rerender();

  const pNameInput = findNodes(harness.getTree(), n => n.tag === 'input' && n.props.placeholder === 'OpenAI / Anthropic / DeepSeek')[0];
  pNameInput.props.onChange({ currentTarget: { value: 'OpenAI Main' } });
  harness.rerender();
  const pKeyInput = findNodes(harness.getTree(), n => n.tag === 'input' && n.props.type === 'password')[0];
  pKeyInput.props.onChange({ currentTarget: { value: 'sk-real-secret-key' } });
  harness.rerender();
  const pForm = findNodes(harness.getTree(), n => n.tag === 'form' && collectText(n).includes('Apply provider'))[0];
  pForm.props.onSubmit({ preventDefault() {} });
  harness.rerender();
  assert.match(collectText(harness.getTree()), /OpenAI Main/);

  // Add a profile, fetch catalog from real HTTP server, and pick model
  const addProfileBtn = findNodes(harness.getTree(), n => n.tag === 'button' && n.props.children === 'Add profile')[0];
  addProfileBtn.props.onClick();
  harness.rerender();

  const profNameInput = findNodes(harness.getTree(), n => n.tag === 'input' && n.props.placeholder === 'GPT-5 / Claude Sonnet')[0];
  profNameInput.props.onChange({ currentTarget: { value: 'Primary GPT' } });
  harness.rerender();

  const fetchBtn = findNodes(harness.getTree(), n => n.tag === 'button' && n.props.children === 'Fetch catalog')[0];
  fetchBtn.props.onClick();
  const catalogSelect = await harness.waitFor(t => findNodes(t, n => n.props?.['data-sand-select'] === '1' && collectText(n).includes('gpt-4o'))[0]);
  assert.match(collectText(harness.getTree()), /Fetched 2 models/);

  catalogSelect.props.onValueChange('gpt-4o');
  harness.rerender();

  const profForm = findNodes(harness.getTree(), n => n.tag === 'form' && collectText(n).includes('Apply profile'))[0];
  profForm.props.onSubmit({ preventDefault() {} });
  harness.rerender();
  assert.match(collectText(harness.getTree()), /Primary GPT · gpt-4o/);

  // Test connection via real HTTP /local/model/test
  const testBtn = findNodes(harness.getTree(), n => n.tag === 'button' && n.props.children === 'Test')[0];
  testBtn.props.onClick();
  await harness.waitFor(t => /Connected: gpt-4o/.test(collectText(t)));
  assert.match(collectText(harness.getTree()), /Connected: gpt-4o \(42 ms\) — OK/);

  // Add a Bot route override
  const addBotBtn = findNodes(harness.getTree(), n => n.tag === 'button' && n.props.children === 'Add bot route')[0];
  addBotBtn.props.onClick();
  harness.rerender();
  const botInput = findNodes(harness.getTree(), n => n.tag === 'input' && n.props.placeholder === 'bot-alpha')[0];
  botInput.props.onChange({ currentTarget: { value: 'bot-alpha' } });
  harness.rerender();
  const botForm = findNodes(harness.getTree(), n => n.tag === 'form' && collectText(n).includes('Apply route'))[0];
  botForm.props.onSubmit({ preventDefault() {} });
  harness.rerender();
  assert.match(collectText(harness.getTree()), /bot-alpha/);

  // Save configuration -> server returns reload.status === 'waiting' -> starts 2s polling
  const saveBtn = findNodes(harness.getTree(), n => n.tag === 'button' && n.props.children === 'Save configuration')[0];
  saveBtn.props.onClick();
  await harness.waitFor(t => /Waiting for Host to apply configuration/.test(collectText(t)));
  assert.match(collectText(harness.getTree()), /Waiting for Host to apply configuration/);
  assert.ok(harness.timers.size >= 1, 'must schedule polling timer while reload.status === waiting');

  // Server transitions to applied -> poll picks it up, clears banner!
  srv.setState({ reload: { revision: 'rev-1', status: 'applied', error: null, updatedAt: new Date().toISOString() } });
  await harness.runNextTimer();
  await harness.waitFor(t => /Configuration applied to Host/.test(collectText(t)) && findNodes(t, n => n.component === 'lD').length === 0);
  assert.match(collectText(harness.getTree()), /Configuration applied to Host/);
  assert.equal(findNodes(harness.getTree(), n => n.component === 'lD').length, 0, 'needsModel banner must hide once applied');

  // Re-open modal -> blank apiKey on provider edit preserves stored key on Host!
  const editProvBtn = findNodes(harness.getTree(), n => n.tag === 'button' && n.props.children === 'Edit')[0];
  editProvBtn.props.onClick();
  harness.rerender();
  const editNameInput = findNodes(harness.getTree(), n => n.tag === 'input' && n.props.placeholder === 'OpenAI / Anthropic / DeepSeek')[0];
  editNameInput.props.onChange({ currentTarget: { value: 'OpenAI Renamed' } });
  harness.rerender();
  const editPForm = findNodes(harness.getTree(), n => n.tag === 'form' && collectText(n).includes('Apply provider'))[0];
  editPForm.props.onSubmit({ preventDefault() {} });
  harness.rerender();

  const saveAgainBtn = findNodes(harness.getTree(), n => n.tag === 'button' && n.props.children === 'Save configuration')[0];
  saveAgainBtn.props.onClick();
  await harness.waitFor(() => srv.getState().lastPutPayload?.providers?.[0]?.name === 'OpenAI Renamed');
  assert.equal(srv.getState().lastPutPayload.providers[0].apiKey, '', 'UI must send blank apiKey when unchanged');
  assert.equal(srv.getState().routing.providers[0].apiKey, 'sk-real-secret-key', 'Host validateModelRouting must preserve stored apiKey');
  assert.equal(srv.getState().routing.providers[0].name, 'OpenAI Renamed');
});

test('handles reload error polling, timer cleanup on close, canConfigureModel=false, 403 and 401 cleanly', async t => {
  const srv = await startModelTestServer();
  t.after(() => srv.close());
  const harness = createReactTestHarness();
  t.after(() => harness.unmount());
  const { RokNeedsModelBanner, RokModelConfigHost, RokModelConfigModal, win } = await loadExtensionsInVm(harness, srv.httpLocalBot);

  // 1) canConfigureModel === false -> banner opens Host Admin, modal disables mutations
  srv.setState({ canConfigureModel: false, needsModel: true });
  harness.mount(harness.JSX.jsx(RokNeedsModelBanner, {}));
  const banners = await harness.waitFor(t => {
    const hits = findNodes(t, n => n.component === 'lD');
    return hits.length ? hits : null;
  });
  assert.equal(banners.length, 1);
  assert.equal(banners[0].props.actions.props.children, 'Open Host Admin');
  banners[0].props.actions.props.onClick();
  assert.equal(srv.httpLocalBot.openManagementCalls, 1);

  harness.unmount();

  // 2) Modal with 403 -> shows permission error and disables Save
  harness.mount(harness.JSX.jsx(RokModelConfigModal, { open: true, onOpenChange() {}, onSaved() {} }));
  await harness.waitFor(t => /not authorized|cannot modify/i.test(collectText(t)));
  assert.match(collectText(harness.getTree()), /not authorized|cannot modify/i);
  const saveDisabled = findNodes(harness.getTree(), n => n.tag === 'button' && n.props.children === 'Save configuration')[0];
  assert.equal(saveDisabled.props.disabled, true);
  harness.unmount();

  // 3) Modal with 401 -> shows re-pair error cleanly
  srv.setState({ forceStatus: 401, canConfigureModel: true });
  harness.mount(harness.JSX.jsx(RokModelConfigModal, { open: true, onOpenChange() {}, onSaved() {} }));
  await harness.waitFor(t => /Device credentials expired/.test(collectText(t)));
  assert.match(collectText(harness.getTree()), /Device credentials expired/);
  harness.unmount();

  // 4) Waiting -> error stops polling; unmount cancels active poll timer
  srv.setState({
    forceStatus: null,
    canConfigureModel: true,
    reload: { revision: 'r2', status: 'waiting', error: null },
  });
  harness.mount(harness.JSX.jsx(RokModelConfigModal, { open: true, onOpenChange() {}, onSaved() {} }));
  await harness.waitFor(() => harness.timers.size >= 1);
  assert.ok(harness.timers.size >= 1);
  srv.setState({ reload: { revision: 'r2', status: 'error', error: 'Invalid model env' } });
  await harness.runNextTimer();
  await harness.waitFor(t => /Invalid model env/.test(collectText(t)));
  assert.match(collectText(harness.getTree()), /Invalid model env/);
  assert.equal(harness.timers.size, 0, 'error status must stop polling');

  // Start waiting again and unmount -> timer must be cleared
  srv.setState({ reload: { revision: 'r3', status: 'waiting', error: null } });
  harness.unmount();
  harness.mount(harness.JSX.jsx(RokModelConfigModal, { open: true, onOpenChange() {}, onSaved() {} }));
  await harness.waitFor(() => harness.timers.size >= 1);
  assert.ok(harness.timers.size >= 1);
  harness.unmount();
  assert.equal(harness.timers.size, 0, 'unmount must clean up pending poll timer');
  assert.equal(Boolean(win.__rokModelModalHostMounted), false);
});

test('update-view.js renders RokBot 1.11.1 and non-blocking inline update states without alert/confirm', async () => {
  const harness = createReactTestHarness();
  let alertCalled = false;
  const origAlert = globalThis.alert;
  const origConfirm = globalThis.confirm;
  globalThis.alert = () => { alertCalled = true; };
  globalThis.confirm = () => { alertCalled = true; return false; };
  try {
    const { GrokLocalVersion } = await loadExtensionsInVm(harness, { locale: 'en-US' });
    let checked = 0, installed = '';
    const states = [
      { state: { type: 'checking' } },
      { state: { type: 'downloading', version: '1.3.1', progress: 0.5 } },
      { state: { type: 'downloading', version: '1.3.1', progress: 1 } },
      { state: { type: 'downloading', version: '1.3.1', progress: 75 } },
      { state: { type: 'downloading', version: '1.3.1', progress: Number.NaN } },
      { state: { type: 'downloading', version: '1.3.1', progress: Number.POSITIVE_INFINITY } },
      { state: { type: 'ready', version: '1.3.1' } },
      { state: { type: 'idle', lastCheck: { result: 'error', errorMessage: 'Signature mismatch', message: 'Fallback error' } } },
      { state: { type: 'idle', lastCheck: { result: 'error', message: 'Network timeout' } } },
    ];
    for (const status of states) {
      harness.mount(harness.JSX.jsx(GrokLocalVersion, {
        status,
        onCheck: () => { checked++; },
        onInstall: v => { installed = v; },
      }));
      const txt = collectText(harness.getTree());
      assert.match(txt, /RokBot/);
      assert.match(txt, /1\.11\.1/);
      if (status.state.type === 'downloading') {
        assert.doesNotMatch(txt, /NaN%|Infinity%/);
        if (status.state.progress === 0.5) assert.match(txt, /50%/);
        else if (status.state.progress === 1) assert.match(txt, /100%/);
        else if (status.state.progress === 75) assert.match(txt, /75%/);
        else assert.match(txt, /Downloading update…/);
      }
      if (status.state.type === 'ready') {
        const restartBtn = findNodes(harness.getTree(), n => n.tag === 'button' && n.props.children === 'Restart to update')[0];
        restartBtn.props.onClick();
        assert.equal(installed, '1.3.1');
      }
      if (status.state.lastCheck?.result === 'error') {
        assert.match(txt, new RegExp(status.state.lastCheck.errorMessage ?? status.state.lastCheck.message));
        const retryBtn = findNodes(harness.getTree(), n => n.tag === 'button' && n.props.children === 'Check for updates')[0];
        retryBtn.props.onClick();
      }
    }
    assert.equal(checked, 2);
    // Safe image onError hides broken image on Web without throwing
    const img = findNodes(harness.getTree(), n => n.tag === 'img')[0];
    const fakeImg = { currentTarget: { style: { display: '' } } };
    img.props.onError(fakeImg);
    assert.equal(fakeImg.currentTarget.style.display, 'none');
    assert.equal(alertCalled, false);
  } finally {
    globalThis.alert = origAlert;
    globalThis.confirm = origConfirm;
  }
});

test('RokModelSettings, library.js (GrokLibraryUpload) and computer-view.js (GrokRemoteDesktop) execute cleanly', async t => {
  const srv = await startModelTestServer();
  t.after(() => srv.close());
  const harness = createReactTestHarness();
  t.after(() => harness.unmount());
  const { RokModelSettings, GrokLibraryUpload, GrokRemoteDesktop, win } = await loadExtensionsInVm(harness, srv.httpLocalBot);

  // 1) RokModelSettings renders RokModelConfigView inline (no modal-on-modal) and handles model-focus-request
  srv.httpLocalBot.listAgents = async () => ({ ok: true, agents: [{ id: 'bot-focus', name: 'Focus Bot' }] });
  harness.mount(harness.JSX.jsx(RokModelSettings, {}));
  await harness.waitFor(t => /No default model route configured/.test(collectText(t)));
  assert.ok(findNodes(harness.getTree(), n => n.props?.['data-rokbot-section'] === 'model').length === 1);
  assert.ok(findNodes(harness.getTree(), n => n.tag === 'button' && n.props.children === 'Add provider').length === 1);
  assert.equal(findNodes(harness.getTree(), n => n.component === 'RokModelConfigModal').length, 0);

  // Dispatching rokbot-local:model-focus-request scrolls/stores focus target safely
  win.dispatchEvent({ type: 'rokbot-local:model-focus-request', detail: { agentId: 'bot-focus', agentName: 'Focus Bot' } });
  harness.rerender();
  assert.equal(findNodes(harness.getTree(), n => n.component === 'RokModelConfigModal').length, 0);
  harness.unmount();

  // 2) GrokLibraryUpload uses k.useRef + V.jsx and ingests selected files
  const ingested = [];
  harness.mount(harness.JSX.jsx(GrokLibraryUpload, { upload: { isUploading: false, ingest: files => ingested.push(...files) }, disabled: false }));
  const fileInput = findNodes(harness.getTree(), n => n.tag === 'input' && n.props.type === 'file')[0];
  const fakeEvent = { currentTarget: { files: [{ name: 'doc.pdf' }], value: 'C:\\fakepath\\doc.pdf' } };
  fileInput.props.onChange(fakeEvent);
  assert.equal(ingested.length, 1);
  assert.equal(fakeEvent.currentTarget.value, '');

  // 3) GrokRemoteDesktop calls window.localBot.openManagement()
  harness.mount(harness.JSX.jsx(GrokRemoteDesktop, {}));
  const manageBtn = findNodes(harness.getTree(), n => n.tag === 'button' && n.props.children === 'Manage')[0];
  manageBtn.props.onClick();
  assert.equal(srv.httpLocalBot.openManagementCalls, 1);
});

test('controlled RokModelConfigModal open: true -> false without unmount cancels in-flight poll and prevents post-close setState or timer leak', async t => {
  let trackSetState = false;
  let postCloseSetStateCalls = 0;
  const harness = createReactTestHarness({
    onSetState(inst) {
      if (trackSetState && inst.type?.name === 'RokModelConfigModal') postCloseSetStateCalls++;
    },
  });
  t.after(() => harness.unmount());

  let resolvePendingPoll;
  let pollInFlight = false;
  let onSavedCalls = 0;
  const waitingPayload = () => ({
    ok: true,
    config: { version: 1, providers: [], profiles: [], defaultRoute: null, botRoutes: {} },
    configured: false,
    needsModel: true,
    routingMigrated: false,
    reload: { revision: 'rev-ctrl', status: 'waiting', error: null },
    canConfigureModel: true,
  });

  const localBot = {
    locale: 'en-US',
    getLocalStatus: async () => ({ ok: true, needsModel: true, canConfigureModel: true }),
    getModelConfig: async () => {
      if (pollInFlight) {
        return new Promise(resolve => { resolvePendingPoll = resolve; });
      }
      return waitingPayload();
    },
  };

  const { RokModelConfigModal } = await loadExtensionsInVm(harness, localBot);

  let isOpen = true;
  function ControlledHost() {
    return harness.JSX.jsx(RokModelConfigModal, {
      open: isOpen,
      onOpenChange: next => { isOpen = Boolean(next); },
      onSaved: () => { onSavedCalls++; },
    });
  }

  harness.mount(harness.JSX.jsx(ControlledHost, {}));
  await harness.waitFor(() => harness.timers.size === 1);
  assert.equal(harness.timers.size, 1);

  // Fire the scheduled poll timer so getModelConfig() is in flight and unresolved
  pollInFlight = true;
  const [timerId, entry] = harness.timers.entries().next().value;
  harness.timers.delete(timerId);
  const inFlightPromise = entry.fn();
  assert.equal(typeof resolvePendingPoll, 'function', 'poll getModelConfig() must be in flight');

  // Close the controlled modal via open=false WITHOUT unmounting
  isOpen = false;
  harness.rerender();
  assert.equal(findNodes(harness.getTree(), n => n.tag === 'div' && n.props.role === 'dialog').length, 0);

  // Resolve the stale in-flight poll promise after open=false
  trackSetState = true;
  resolvePendingPoll(waitingPayload());
  await inFlightPromise;
  await harness.flushMicrotasks();
  trackSetState = false;

  assert.equal(harness.timers.size, 0, 'controlled open: true -> false during in-flight poll must NOT leak a poll timer');
  assert.equal(postCloseSetStateCalls, 0, 'in-flight poll resolving after open=false must NOT call setState');
  assert.equal(onSavedCalls, 0);

  // Also test rapid open: true -> false -> true: stale session poll resolving with 'applied' must be ignored
  pollInFlight = false;
  isOpen = true;
  harness.rerender();
  await harness.waitFor(() => harness.timers.size === 1);

  pollInFlight = true;
  const [timerId2, entry2] = harness.timers.entries().next().value;
  harness.timers.delete(timerId2);
  const stalePromise = entry2.fn();
  const resolveStale = resolvePendingPoll;

  isOpen = false;
  harness.rerender();
  pollInFlight = false;
  isOpen = true;
  harness.rerender();
  await harness.waitFor(() => harness.timers.size === 1);

  // Stale 'applied' response from first session must NOT clear the active poll or trigger onSaved
  resolveStale({
    ...waitingPayload(),
    reload: { revision: 'rev-ctrl', status: 'applied', error: null },
  });
  await stalePromise;
  await harness.flushMicrotasks();

  assert.equal(onSavedCalls, 0, 'stale poll from prior open session must NOT trigger onSaved after reopen');
  assert.equal(harness.timers.size, 1, 'new open session poll timer must remain active');

  // Clean close
  isOpen = false;
  harness.rerender();
  assert.equal(harness.timers.size, 0);
});

test('controlled RokModelConfigModal open: true -> false -> true resets busy/testBusyId/catalogBusy locks and saveAll stops prior load poll', async t => {
  const harness = createReactTestHarness();
  t.after(() => harness.unmount());

  const baseConfig = {
    version: 1,
    providers: [{ id: 'p1', name: 'OpenAI', apiFormat: 'openai', baseUrl: 'https://api.openai.com/v1', hasApiKey: true }],
    profiles: [{ id: 'prof1', name: 'Main GPT', providerId: 'p1', model: 'gpt-4o', efforts: [], contextWindowTokens: 0, summaryThresholdTokens: 0 }],
    defaultRoute: { profileId: 'prof1', effort: 'default', fallbacks: [] },
    botRoutes: {},
  };

  let loadReload = { revision: null, status: 'none', error: null };
  let deferSave = false;
  let resolveSave;
  let deferTest = false;
  let resolveTest;
  let deferCatalog = false;
  let resolveCatalog;
  let onSavedCalls = 0;

  const localBot = {
    locale: 'en-US',
    getLocalStatus: async () => ({ ok: true, needsModel: false, canConfigureModel: true }),
    getModelConfig: async () => ({
      ok: true,
      config: structuredClone(baseConfig),
      configured: true,
      needsModel: false,
      routingMigrated: false,
      reload: loadReload,
      canConfigureModel: true,
    }),
    updateModelConfig: async () => {
      if (deferSave) return new Promise(r => { resolveSave = r; });
      return {
        ok: true,
        config: structuredClone(baseConfig),
        configured: true,
        needsModel: false,
        routingMigrated: false,
        reload: { revision: 'r-save', status: 'applied', error: null },
        canConfigureModel: true,
      };
    },
    testModelConfig: async () => {
      if (deferTest) return new Promise(r => { resolveTest = r; });
      return { ok: true, model: 'gpt-4o', latencyMs: 12, reply: 'OK' };
    },
    fetchModelCatalog: async () => {
      if (deferCatalog) return new Promise(r => { resolveCatalog = r; });
      return { ok: true, models: [{ id: 'gpt-4o' }] };
    },
  };

  const { RokModelConfigModal } = await loadExtensionsInVm(harness, localBot);

  let isOpen = true;
  function ControlledHost() {
    return harness.JSX.jsx(RokModelConfigModal, {
      open: isOpen,
      onOpenChange: next => { isOpen = Boolean(next); },
      onSaved: () => { onSavedCalls++; },
    });
  }

  harness.mount(harness.JSX.jsx(ControlledHost, {}));
  await harness.waitFor(t => findNodes(t, n => n.tag === 'button' && n.props.children === 'Save configuration')[0]);

  // 1) saveAll() in-flight -> open: true -> false -> true -> resolve stale save
  deferSave = true;
  findNodes(harness.getTree(), n => n.tag === 'button' && n.props.children === 'Save configuration')[0].props.onClick();
  harness.rerender();
  const savingBtn = findNodes(harness.getTree(), n => n.tag === 'button' && n.props.children === 'Saving…')[0];
  assert.ok(savingBtn && savingBtn.props.disabled === true);
  assert.equal(typeof resolveSave, 'function');

  isOpen = false;
  harness.rerender();
  deferSave = false;
  isOpen = true;
  harness.rerender();
  const reopenedSaveBtn = await harness.waitFor(t => findNodes(t, n => n.tag === 'button' && n.props.children === 'Save configuration')[0]);
  assert.equal(reopenedSaveBtn.props.disabled, false, 'Save configuration must be enabled immediately on reopen');

  resolveSave({
    ok: true,
    config: structuredClone(baseConfig),
    configured: true,
    needsModel: false,
    reload: { revision: 'r-stale', status: 'applied', error: null },
  });
  await harness.flushMicrotasks();
  assert.equal(onSavedCalls, 0, 'stale save must not trigger onSaved after reopen');
  const saveAfterStale = findNodes(harness.getTree(), n => n.tag === 'button' && n.props.children === 'Save configuration')[0];
  assert.ok(saveAfterStale, 'Save configuration button must not be stuck at Saving…');
  assert.equal(saveAfterStale.props.disabled, false);

  // 2) runProfileTest() in-flight -> open: true -> false -> true -> resolve stale test
  deferTest = true;
  findNodes(harness.getTree(), n => n.tag === 'button' && n.props.children === 'Test')[0].props.onClick();
  harness.rerender();
  const testingBtn = findNodes(harness.getTree(), n => n.tag === 'button' && n.props.children === 'Testing…')[0];
  assert.ok(testingBtn && testingBtn.props.disabled === true);
  assert.equal(typeof resolveTest, 'function');

  isOpen = false;
  harness.rerender();
  deferTest = false;
  isOpen = true;
  harness.rerender();
  const reopenedTestBtn = await harness.waitFor(t => findNodes(t, n => n.tag === 'button' && n.props.children === 'Test')[0]);
  assert.equal(reopenedTestBtn.props.disabled, false, 'Test button must be enabled immediately on reopen');

  resolveTest({ ok: false, status: 401, error: 'Stale test 401' });
  await harness.flushMicrotasks();
  const testAfterStale = findNodes(harness.getTree(), n => n.tag === 'button' && n.props.children === 'Test')[0];
  assert.ok(testAfterStale, 'Test button must not be stuck at Testing…');
  assert.equal(testAfterStale.props.disabled, false);

  // 3) fetchCatalog() in-flight -> open: true -> false -> true -> resolve stale catalog
  findNodes(harness.getTree(), n => n.tag === 'button' && n.props.children === 'Add profile')[0].props.onClick();
  harness.rerender();
  deferCatalog = true;
  findNodes(harness.getTree(), n => n.tag === 'button' && n.props.children === 'Fetch catalog')[0].props.onClick();
  harness.rerender();
  const fetchingBtn = findNodes(harness.getTree(), n => n.tag === 'button' && n.props.children === 'Fetching…')[0];
  assert.ok(fetchingBtn && fetchingBtn.props.disabled === true);
  assert.equal(typeof resolveCatalog, 'function');

  isOpen = false;
  harness.rerender();
  deferCatalog = false;
  isOpen = true;
  harness.rerender();
  const addProfReopened = await harness.waitFor(t => findNodes(t, n => n.tag === 'button' && n.props.children === 'Add profile')[0]);
  addProfReopened.props.onClick();
  harness.rerender();

  const reopenedFetchBtn = findNodes(harness.getTree(), n => n.tag === 'button' && n.props.children === 'Fetch catalog')[0];
  assert.ok(reopenedFetchBtn, 'Fetch catalog button must appear in reopened profile form');
  assert.equal(reopenedFetchBtn.props.disabled, false, 'Fetch catalog must be enabled immediately on reopen');

  resolveCatalog({ ok: false, status: 403, error: 'Stale catalog 403' });
  await harness.flushMicrotasks();
  const fetchAfterStale = findNodes(harness.getTree(), n => n.tag === 'button' && n.props.children === 'Fetch catalog')[0];
  assert.ok(fetchAfterStale, 'Fetch catalog button must not be stuck at Fetching…');
  assert.equal(fetchAfterStale.props.disabled, false);

  // 4) saveAll() returning synchronous 'applied' must stop prior load() poll timer
  isOpen = false;
  harness.rerender();
  loadReload = { revision: 'r-load', status: 'waiting', error: null };
  isOpen = true;
  harness.rerender();
  await harness.waitFor(() => harness.timers.size === 1);
  assert.equal(harness.timers.size, 1);

  findNodes(harness.getTree(), n => n.tag === 'button' && n.props.children === 'Save configuration')[0].props.onClick();
  await harness.waitFor(t => /Configuration applied to Host/.test(collectText(t)));
  assert.equal(harness.timers.size, 0, 'saveAll() applied response must stop prior load() poll timer');
  assert.equal(onSavedCalls, 1);
});

const USAGE_FIXTURE = (() => {
  const gpt = { model: 'gpt-5', input: 320000000, output: 0, total: 320000000, cached: 0, cacheWrite: 0, reasoning: 0, requests: 1 };
  const claude = { model: 'claude-opus', input: 12000, output: 345, total: 12345, cached: 9000, cacheWrite: 120, reasoning: 0, requests: 2 };
  const sum = models => Object.fromEntries(['input', 'output', 'total', 'cached', 'cacheWrite', 'reasoning', 'requests']
    .map(key => [key, models.reduce((value, item) => value + item[key], 0)]));
  const day = (start, models) => ({ start, ...sum(models), models });
  const hours = Array.from({ length: 24 }, (_, hour) => day(`2026-11-25T${String(hour).padStart(2, '0')}`, hour === 9 ? [claude] : []));
  const today = { id: 'today', days: 1, from: '2026-11-25', to: '2026-11-25', ...sum([claude]), models: [claude], unit: 'hour', buckets: hours };
  const days = Array.from({ length: 30 }, (_, index) => {
    const date = new Date(Date.UTC(2026, 9, 27 + index)).toISOString().slice(0, 10);
    return day(date, date === '2026-11-24' ? [gpt] : date === '2026-11-25' ? [claude] : []);
  });
  const month = { id: '30d', days: 30, from: '2026-10-27', to: '2026-11-25', ...sum([gpt, claude]), models: [gpt, claude], unit: 'day', buckets: days };
  return { ok: true, date: '2026-11-25', timeZone: 'Asia/Shanghai', ...sum([claude]), models: [claude],
    periods: [today, { ...month, id: '7d', days: 7, from: '2026-11-19', buckets: days.slice(-7) }, month] };
})();

// The pane's element refs point at an element, as React's do after mounting.
function withElementRefs(harness) {
  const useRef = harness.React.useRef;
  harness.React.useRef = init => useRef(init === null || init === undefined ? { nodeType: 1, tagName: 'DIV' } : init);
}

test('RokUsageSettings mounts the usage dashboard and maps its requests to getUsage({ report })', async t => {
  const harness = createReactTestHarness();
  t.after(() => harness.unmount());
  withElementRefs(harness);
  const calls = [], dashboard = {};
  let reply = { ok: true, version: 2 };
  const localBot = { locale: 'zh-CN', onConnectionChanged: () => () => {}, getUsage: async payload => { calls.push(payload); return reply; } };
  const { RokUsageSettings } = await loadExtensionsInVm(harness, localBot, dashboard);
  harness.mount(harness.JSX.jsx(RokUsageSettings, {}));
  await harness.waitFor(() => Boolean(dashboard.mounted));
  const tree = harness.getTree();
  assert.ok(collectText(tree).includes('用量'));
  const style = findNodes(tree, node => node.tag === 'style')[0];
  assert.ok(style.children.includes('.rok-usage-view {') && style.children.endsWith('.rud{display:grid}'));
  const { options } = dashboard.mounted;
  assert.equal(options.locale, 'zh-CN');
  assert.deepEqual(await options.load({ timeZone: 'Asia/Shanghai', range: 'custom', from: '2026-11-01', to: '2026-11-07', filters: { agent: 'bot-1' }, offset: 20, limit: 20 }), reply);
  const plain = value => JSON.parse(JSON.stringify(value));
  assert.deepEqual(plain(calls.at(-1)), { timeZone: 'Asia/Shanghai', report: { range: 'custom', from: '2026-11-01', to: '2026-11-07', agent: 'bot-1', offset: 20, limit: 20 } });
  await options.exportCsv({ timeZone: 'UTC', range: '7d', filters: {}, offset: 0, limit: 20, exportCsv: true });
  assert.deepEqual(plain(calls.at(-1)), { timeZone: 'UTC', report: { range: '7d', offset: 0, limit: 20, export: 'csv' } });
  // Bridge failures reject with the status, so a 404 (an older Host) falls back to the summary.
  reply = { ok: false, status: 404, error: 'Not found' };
  await assert.rejects(options.load({ range: '7d', filters: {} }), error => error.status === 404 && error.message === 'Not found');
  harness.unmount();
  assert.equal(dashboard.destroyed, true);
});

test('RokUsageSettings draws cards, columns, shares and a table per period, with exact counts on hover and long press', async t => {
  for (const [locale, expected] of [
    ['en-US', { title: 'Usage', cards: ['Total tokens', 'Requests', 'Input', 'Output', 'Cache hit rate'], today: ['12.3K', '9K', '75%', 'Tokens per hour'],
      month: ['320M', '12.3K', 'Tokens per day', '100%'], tabs: ['Today', '7 days', '30 days'] }],
    ['zh-CN', { title: '用量', cards: ['总 Token', '请求数', '输入', '输出', '缓存命中率'], today: ['1.23 万', '9,000', '75%', '每小时 Token', '1.2 万'],
      month: ['3.2 亿', '1.23 万', '每日 Token', '100%'], tabs: ['今天', '近 7 天', '近 30 天'] }],
  ]) {
    const harness = createReactTestHarness();
    t.after(() => harness.unmount());
    const calls = [];
    const localBot = { locale, onConnectionChanged: () => () => {}, getUsage: async payload => { calls.push(payload); return USAGE_FIXTURE; } };
    // An older Host without the usage report: the dashboard gives up and the original summary shows.
    withElementRefs(harness);
    const { RokUsageSettings } = await loadExtensionsInVm(harness, localBot, { mount: options => options.onUnsupported() });
    harness.mount(harness.JSX.jsx(RokUsageSettings, {}));
    await harness.waitFor(tree => collectText(tree).includes(expected.cards[0]));
    assert.equal(typeof calls[0].timeZone, 'string');
    const tree = harness.getTree(), text = collectText(tree);
    assert.ok(text.includes(expected.title), locale);
    for (const part of [...expected.cards, ...expected.today]) assert.ok(text.includes(part), `${locale}: ${part} in ${text}`);
    assert.ok(text.includes('claude-opus') && !text.includes('gpt-5'), locale);
    // The chart CSS ships with the section; the tree's class names become className.
    const style = findNodes(tree, node => node.tag === 'style')[0];
    assert.ok(style.children.includes('.rok-usage-periods') && style.children.includes('.rok-usage-view {') && style.children.includes('cursor-dark'));
    const svg = findNodes(tree, node => node.tag === 'svg')[0];
    assert.equal(svg.props.className, 'rok-usage-svg');
    assert.equal(svg.props.tabIndex, 0);
    assert.equal(svg.props.width, 568);
    const columns = () => findNodes(harness.getTree(), node => node.tag === 'g' && node.props.className === 'rok-usage-col');
    assert.equal(columns().length, 24);
    assert.equal(findNodes(columns()[9], node => node.tag === 'path').length, 1);
    const tabs = findNodes(tree, node => node.tag === 'button' && node.props.role === 'radio');
    assert.deepEqual(tabs.map(node => node.props.children), expected.tabs);
    assert.deepEqual(tabs.map(node => node.props['aria-checked']), ['true', 'false', 'false']);
    // Every count carries its exact value for hover.
    const counts = () => findNodes(harness.getTree(), node => node.component === 'RokUsageCount');
    const totalCount = counts().find(node => node.props.value === 12345);
    assert.equal(totalCount.rendered.props.title, '12,345');
    // The last 30 days: one column a day, both models, the larger first.
    tabs[2].props.onClick();
    harness.rerender();
    const month = collectText(harness.getTree());
    for (const part of expected.month) assert.ok(month.includes(part), `${locale}: ${part} in ${month}`);
    assert.ok(month.indexOf('gpt-5') < month.indexOf('claude-opus'), locale);
    assert.equal(columns().length, 30);
    // gpt-5 keeps series 1 and claude-opus series 2 in every period.
    const swatches = findNodes(harness.getTree(), node => node.tag === 'i' && /rok-usage-swatch/.test(node.props.className ?? '')).map(node => node.props.className);
    assert.deepEqual(swatches.slice(0, 2), ['rok-usage-swatch rok-usage-s1', 'rok-usage-swatch rok-usage-s2']);
    // A long press on a touch screen shows the exact number; a mouse press does not.
    const big = () => counts().find(node => node.props.value === 320000000).rendered;
    big().props.onPointerDown({ pointerType: 'mouse' });
    assert.equal(harness.timers.size, 0);
    big().props.onPointerDown({ pointerType: 'touch' });
    await harness.runNextTimer();
    assert.equal(big().children, '320,000,000');
    assert.equal(big().props.title, '320,000,000');
    big().props.onKeyDown({ key: 'Enter', preventDefault() {} });
    harness.rerender();
    assert.equal(big().children, expected.month[0]);
    harness.unmount();
  }
});

test('RokUsageSettings reports a failed read and stays hidden without the bridge method', async t => {
  const harness = createReactTestHarness();
  t.after(() => harness.unmount());
  withElementRefs(harness);
  const { RokUsageSettings } = await loadExtensionsInVm(harness, { locale: 'en-US', onConnectionChanged: () => () => {}, getUsage: async () => ({ ok: false, status: 503 }) },
    { mount: options => options.onUnsupported() });
  harness.mount(harness.JSX.jsx(RokUsageSettings, {}));
  assert.ok(await harness.waitFor(tree => collectText(tree).includes('Could not load usage')));
  harness.unmount();
  const older = createReactTestHarness();
  t.after(() => older.unmount());
  const { RokUsageSettings: WithoutBridge } = await loadExtensionsInVm(older, { locale: 'en-US', onConnectionChanged: () => () => {} });
  older.mount(older.JSX.jsx(WithoutBridge, {}));
  assert.equal(collectText(older.getTree()), '');
});

test('RokModelSettings and RokModelConfigModal render read-only inherited view for members and editable view for admins', async t => {
  const memberHarness = createReactTestHarness();
  t.after(() => memberHarness.unmount());
  let modelConfigCalls = 0;
  const memberLocalBot = {
    locale: 'en-US',
    onConnectionChanged: () => () => {},
    getLocalStatus: async () => ({
      ok: true,
      role: 'member',
      isAdmin: false,
      hostConfigReadOnly: true,
      canConfigureModel: false,
      needsModel: false,
    }),
    getModelConfig: async () => {
      modelConfigCalls += 1;
      return { ok: false, status: 403 };
    },
    openManagement: () => {},
  };
  const { RokModelSettings: MemberSettings } = await loadExtensionsInVm(memberHarness, memberLocalBot);
  memberHarness.mount(memberHarness.JSX.jsx(MemberSettings, {}));
  assert.ok(await memberHarness.waitFor(tree => findNodes(tree, n => n.props?.['data-inherited-readonly'] === 'true').length > 0));
  assert.match(collectText(memberHarness.getTree()), /Read-only inherited Host configuration/);
  assert.equal(modelConfigCalls, 0, 'member view must not call getModelConfig');
  memberHarness.unmount();

  const modalHarness = createReactTestHarness();
  t.after(() => modalHarness.unmount());
  const { RokModelConfigModal: MemberModalOnly } = await loadExtensionsInVm(modalHarness, memberLocalBot);
  modalHarness.mount(modalHarness.JSX.jsx(MemberModalOnly, { open: true, onOpenChange: () => {} }));
  assert.ok(await modalHarness.waitFor(tree => findNodes(tree, n => n.props?.['data-inherited-readonly'] === 'true').length > 0));
  const modalText = collectText(modalHarness.getTree());
  assert.match(modalText, /Read-only inherited Host configuration/);
  assert.equal(modalText.includes('Open Host Admin'), false, 'members must not be shown Open Host Admin');
  assert.equal(modalText.includes('Add provider'), false, 'members must not see editable provider controls');
});

test('GrokAccountHost and GrokHostConnection render unified user/connection summary and multi-account sign-in/switch/remove', async t => {
  const harness = createReactTestHarness();
  t.after(() => harness.unmount());
  const pairCalls = [];
  const switchedIds = [];
  const removedIds = [];
  let accounts = [
    { id: 'acc-1', deviceId: 'acc-1', server: 'https://bot.example.com', active: true, user: { id: 'default', username: 'admin', displayName: 'Admin User', role: 'admin' } },
    { id: 'acc-2', deviceId: 'acc-2', server: 'https://bot.example.com', active: false, user: { id: 'u_alice', username: 'alice', displayName: 'Alice', role: 'member' } },
  ];
  const localBot = {
    locale: 'en-US',
    connectionStatus: async () => ({
      paired: true,
      connected: true,
      server: 'https://bot.example.com',
      state: 'online',
      role: 'admin',
      profile: { displayName: 'Host Display', hostName: 'Studio Host' },
    }),
    onConnectionChanged: () => () => {},
    getLocalStatus: async () => ({ ok: true, role: 'admin' }),
    listAccounts: async () => ({ ok: true, accounts }),
    switchAccount: async id => { switchedIds.push(id); return { ok: true, accountId: id }; },
    removeAccount: async id => {
      removedIds.push(id);
      accounts = accounts.filter(a => a.id !== id);
      return { ok: true, removed: true, wasActive: false };
    },
    pair: async args => { pairCalls.push(args); return { ok: true }; },
    disconnect: async () => ({ ok: true }),
    changePassword: async () => ({ ok: true }),
  };

  const { GrokAccountHost, GrokHostConnection } = await loadExtensionsInVm(harness, localBot);
  harness.mount(harness.JSX.jsxs(harness.JSX.Fragment, {
    children: [harness.JSX.jsx(GrokAccountHost, {}), harness.JSX.jsx(GrokHostConnection, {})],
  }));

  await harness.waitFor(tree => collectText(tree).includes('2 accounts'));
  const summaryText = collectText(harness.getTree());
  assert.match(summaryText, /Connected/);
  assert.match(summaryText, /Studio Host/);
  assert.match(summaryText, /Admin/);
  assert.match(summaryText, /2 accounts/);

  // Open the Account & connection dialog
  const openBtn = findNodes(harness.getTree(), n => n.tag === 'button' && n.props.children === 'Account & connection')[0];
  assert.ok(openBtn, 'button label must be Account & connection');
  openBtn.props.onClick();
  await harness.waitFor(tree => collectText(tree).includes('@admin') && collectText(tree).includes('Alice'));

  // Remove inactive Alice account
  const removeBtn = findNodes(harness.getTree(), n => n.tag === 'button' && n.props.children === 'Remove')[0];
  removeBtn.props.onClick();
  await harness.waitFor(tree => !collectText(tree).includes('Alice'));
  assert.deepEqual(removedIds, ['acc-2']);

  // Click "Sign in another account" -> opens password mode by default with keepPrevious: true
  const addBtn = findNodes(harness.getTree(), n => n.tag === 'button' && n.props.children === 'Sign in another account')[0];
  assert.ok(addBtn);
  addBtn.props.onClick();
  harness.rerender();

  const userInput = findNodes(harness.getTree(), n => n.tag === 'input' && n.props['aria-label'] === 'Username')[0];
  const passInput = findNodes(harness.getTree(), n => n.tag === 'input' && n.props['aria-label'] === 'Password')[0];
  assert.ok(userInput && passInput, 'default add-account form shows username + password inputs');
  userInput.props.onChange({ currentTarget: { value: 'bob' } });
  passInput.props.onChange({ currentTarget: { value: 'secret-1234' } });
  harness.rerender();

  const form = findNodes(harness.getTree(), n => n.tag === 'form')[0];
  form.props.onSubmit({ preventDefault() {} });
  await harness.waitFor(() => pairCalls.length === 1);
  assert.deepStrictEqual({ ...pairCalls[0] }, {
    server: 'https://bot.example.com',
    mode: 'password',
    username: 'bob',
    password: 'secret-1234',
    key: '',
    tailcat: false,
    edit: false,
    keepPrevious: true,
  });

  // Re-open, enter add-account form, switch to pairing code mode, and test Back button
  openBtn.props.onClick();
  await harness.waitFor(tree => findNodes(tree, n => n.tag === 'button' && n.props.children === 'Sign in another account').length > 0);
  findNodes(harness.getTree(), n => n.tag === 'button' && n.props.children === 'Sign in another account')[0].props.onClick();
  harness.rerender();
  findNodes(harness.getTree(), n => n.tag === 'button' && n.props.children === 'Pairing code')[0].props.onClick();
  harness.rerender();
  assert.ok(findNodes(harness.getTree(), n => n.tag === 'input' && n.props['aria-label'] === 'Pairing code')[0]);
  findNodes(harness.getTree(), n => n.tag === 'button' && n.props.children === 'Back')[0].props.onClick();
  harness.rerender();
  assert.ok(collectText(harness.getTree()).includes('Admin User'), 'Back returns to unified overview');
});

test('RokModelSettings renders Bot names via listAgents, scenarioRoutes round-trip, clean 1M token labels, and high-contrast primary buttons', async t => {
  const srv = await startModelTestServer();
  t.after(() => srv.close());
  const harness = createReactTestHarness();
  t.after(() => harness.unmount());

  const initialRouting = {
    version: 1,
    providers: [{ id: 'p1', name: 'DeepSeek', apiFormat: 'openai', baseUrl: 'https://api.deepseek.com/v1', hasApiKey: true }],
    profiles: [
      { id: 'prof-ds', name: 'ds', providerId: 'p1', model: 'deepseek-v4.1-flash', efforts: ['none', 'low'], contextWindowTokens: 1048576, summaryThresholdTokens: 524288 },
      { id: 'prof-sonnet', name: 'sonnet', providerId: 'p1', model: 'claude-sonnet-5-5', efforts: ['low', 'high'], contextWindowTokens: 1000000, summaryThresholdTokens: 0 },
    ],
    defaultRoute: { profileId: 'prof-sonnet', effort: 'default', fallbacks: [] },
    botRoutes: { '1979689f-uuid': { profileId: 'prof-ds', effort: 'default', fallbacks: [] } },
    scenarioRoutes: { suggestions: { profileId: 'prof-ds', effort: 'low' } },
  };
  const baseGet = srv.httpLocalBot.getModelConfig.bind(srv.httpLocalBot);
  let putBody = null;
  const customBot = {
    ...srv.httpLocalBot,
    getLocalStatus: async () => ({ ok: true, needsModel: false, canConfigureModel: true, isAdmin: true }),
    getModelConfig: async () => ({ ok: true, config: initialRouting, configured: true, needsModel: false, reload: { status: 'applied' }, canConfigureModel: true }),
    updateModelConfig: async payload => { putBody = payload; return { ok: true, config: payload, configured: true, needsModel: false, reload: { status: 'applied' }, canConfigureModel: true }; },
    listAgents: async () => ({ ok: true, agents: [{ id: '1979689f-uuid', name: '通用 bot' }] }),
  };
  void baseGet;

  const gpSrc = await readFile(new URL('./desktop-recipes/extensions/general-pane.js', import.meta.url), 'utf8');
  assert.doesNotMatch(gpSrc, /Q\.jsxs?\('select',/);
  assert.doesNotMatch(gpSrc, /type:\s*'checkbox'/);
  assert.doesNotMatch(gpSrc, /\.rok-model-btn-primary\b/);
  assert.match(gpSrc, /function RokOfficialSelect\(/);
  assert.match(gpSrc, /Q\.jsx\(v,\s*\{/);
  assert.match(gpSrc, /Q\.jsx\(d,\s*\{[^}]*variant:\s*'primary'/);
  assert.match(gpSrc, /\.rok-avatar-settings\{display:grid;gap:12px;padding:8px 16px 12px\}/);

  const { RokModelSettings, win } = await loadExtensionsInVm(harness, customBot);
  win.__rokbotPendingModelTarget = { agentId: '1979689f-uuid', agentName: '通用 bot' };
  harness.mount(harness.JSX.jsx(RokModelSettings, {}));
  await harness.waitFor(tree => /通用 bot/.test(collectText(tree)));
  const txt = collectText(harness.getTree());
  assert.match(txt, /通用 bot/);
  assert.match(txt, /Context 1M/);
  assert.doesNotMatch(txt, /1\.048576M/);

  // Update a scenario route and save
  const autoReviewRow = findNodes(harness.getTree(), n => n.props?.['data-scenario'] === 'autoReview')[0];
  assert.ok(autoReviewRow, 'scenarioRoutes row must render');
  const scenarioSelect = findNodes(autoReviewRow, n => n.props?.['data-sand-select'] === '1')[0];
  scenarioSelect.props.onValueChange('prof-ds');
  harness.rerender();

  const saveBtn = findNodes(harness.getTree(), n => n.tag === 'button' && n.props.children === 'Save configuration')[0];
  saveBtn.props.onClick();
  await harness.waitFor(() => Boolean(putBody));
  assert.deepEqual(JSON.parse(JSON.stringify(putBody.scenarioRoutes)), {
    suggestions: { profileId: 'prof-ds', effort: 'low' },
    autoReview: { profileId: 'prof-ds', effort: 'default' },
  });
});

test('RokModelConfigModal renders runningTurns waiting copy, bilingual Force apply button with confirm, and continues polling to applied', async t => {
  const harness = createReactTestHarness();
  t.after(() => harness.unmount());

  let locale = 'zh-CN';
  let reloadState = {
    revision: 'rev-wait-1',
    status: 'waiting',
    runningTurns: 2,
    forceable: true,
    forceRequestedAt: null,
  };
  let forceCalls = 0;
  let confirmCalls = [];
  let confirmResult = false;
  harness.window.confirm = msg => {
    confirmCalls.push(msg);
    return confirmResult;
  };

  const localBot = {
    get locale() { return locale; },
    getLocalStatus: async () => ({ ok: true, role: 'admin', needsModel: false, canConfigureModel: true }),
    getModelConfig: async () => ({
      ok: true,
      config: { version: 1, providers: [], profiles: [], defaultRoute: null, botRoutes: {} },
      configured: true,
      needsModel: false,
      routingMigrated: false,
      reload: reloadState,
      canConfigureModel: true,
    }),
    forceReloadModel: async () => {
      forceCalls++;
      reloadState = { ...reloadState, forceRequestedAt: '2026-12-04T09:00:00.000Z' };
      return { ok: true, reload: reloadState };
    },
  };

  const { RokModelConfigModal } = await loadExtensionsInVm(harness, localBot);

  // 1) Chinese waiting with runningTurns: 2 + forceable: true
  harness.mount(harness.JSX.jsx(RokModelConfigModal, { open: true, onOpenChange: () => {} }));
  await harness.waitFor(tree => /当前有 2 个会话在运行/.test(collectText(tree)));
  assert.match(collectText(harness.getTree()), /已保存。当前有 2 个会话在运行，空闲后自动应用。/);

  const forceBtnZh = findNodes(harness.getTree(), n => n.tag === 'button' && n.props['data-rokbot-force-reload'] === 'true')[0];
  assert.ok(forceBtnZh, 'force apply button must render when waiting && forceable');
  assert.equal(forceBtnZh.props.children, '立即强制应用');

  // Cancelling confirm does not call forceReloadModel
  confirmResult = false;
  forceBtnZh.props.onClick();
  await harness.flushMicrotasks();
  assert.equal(confirmCalls.length, 1);
  assert.match(confirmCalls[0], /这会中断当前正在运行的任务并重启 Host，被中断的会话会自动恢复。确定立即应用吗？/);
  assert.equal(forceCalls, 0);

  // Confirming calls forceReloadModel and updates notice + disables button
  confirmResult = true;
  forceBtnZh.props.onClick();
  await harness.waitFor(() => forceCalls === 1);
  await harness.waitFor(tree => /已请求强制应用/.test(collectText(tree)));
  const disabledBtn = findNodes(harness.getTree(), n => n.tag === 'button' && n.props['data-rokbot-force-reload'] === 'true')[0];
  assert.equal(disabledBtn.props.disabled, true);

  // Poll transitions to applied and removes force button
  reloadState = { revision: 'rev-wait-1', status: 'applied', runningTurns: 0, forceable: false, forceRequestedAt: null };
  await harness.runNextTimer();
  await harness.waitFor(tree => /配置已应用到 Host/.test(collectText(tree)));
  assert.equal(findNodes(harness.getTree(), n => n.tag === 'button' && n.props['data-rokbot-force-reload'] === 'true').length, 0);

  // 2) English waiting with runningTurns: null & forceable: false hides button and shows generic waiting copy
  locale = 'en-US';
  reloadState = { revision: 'rev-wait-2', status: 'waiting', runningTurns: null, forceable: false, forceRequestedAt: null };
  harness.unmount();
  harness.mount(harness.JSX.jsx(RokModelConfigModal, { open: true, onOpenChange: () => {} }));
  await harness.waitFor(tree => /Saved\. Waiting for Host to apply configuration/.test(collectText(tree)));
  assert.equal(findNodes(harness.getTree(), n => n.tag === 'button' && n.props['data-rokbot-force-reload'] === 'true').length, 0);

  // 3) English waiting with forceable: true & runningTurns: 1 shows Force apply now and English confirm copy
  reloadState = { revision: 'rev-wait-3', status: 'waiting', runningTurns: 1, forceable: true, forceRequestedAt: null };
  await harness.runNextTimer();
  await harness.waitFor(tree => /1 session is currently running/.test(collectText(tree)));
  const forceBtnEn = findNodes(harness.getTree(), n => n.tag === 'button' && n.props['data-rokbot-force-reload'] === 'true')[0];
  assert.ok(forceBtnEn);
  assert.equal(forceBtnEn.props.children, 'Force apply now');
  confirmResult = false;
  forceBtnEn.props.onClick();
  await harness.flushMicrotasks();
  assert.match(confirmCalls.at(-1), /interrupt currently running tasks and restart the Host/i);
});

test('RokModelSettings allows member with allowModelSwitch (modelScope=member) to edit userDefaultRoute and own botRoutes', async t => {
  const harness = createReactTestHarness();
  t.after(() => harness.unmount());
  const BOT_ID = '11111111-1111-4111-8111-111111111111';
  let savedPayload = null;
  const memberSwitchLocalBot = {
    locale: 'en-US',
    onConnectionChanged: () => () => {},
    listAgents: async () => ({ ok: true, agents: [{ id: BOT_ID, name: 'Bob Helper' }] }),
    getLocalStatus: async () => ({
      ok: true,
      role: 'member',
      isAdmin: false,
      hostConfigReadOnly: true,
      canConfigureModel: true,
      modelConfigScope: 'member',
      permissions: { allowModelSwitch: true },
      needsModel: false,
    }),
    getModelConfig: async () => ({
      ok: true,
      scope: 'member',
      canConfigureModel: true,
      hasProviders: true,
      providers: [],
      profiles: [
        { id: 'pa', name: 'Model A', providerId: 'p1', model: 'model-a', efforts: ['low', 'high'], contextWindowTokens: 64_000 },
        { id: 'pb', name: 'Model B', providerId: 'p1', model: 'model-b', efforts: ['medium'], contextWindowTokens: 128_000 },
      ],
      hostDefaultRoute: { profileId: 'pa', effort: 'low' },
      userModelPolicy: { profileId: 'pb', effort: 'medium', allowedProfileIds: ['pa', 'pb'] },
      config: {
        version: 1,
        providers: [],
        profiles: [
          { id: 'pa', name: 'Model A', providerId: 'p1', model: 'model-a', efforts: ['low', 'high'], contextWindowTokens: 64_000 },
          { id: 'pb', name: 'Model B', providerId: 'p1', model: 'model-b', efforts: ['medium'], contextWindowTokens: 128_000 },
        ],
        defaultRoute: { profileId: 'pa', effort: 'low' },
        scenarioRoutes: {},
        botRoutes: { [BOT_ID]: { profileId: 'pa', effort: 'high' } },
      },
      reload: { status: 'applied', runningTurns: 0, forceable: false },
    }),
    updateModelConfig: async payload => {
      savedPayload = payload;
      return {
        ok: true,
        scope: 'member',
        canConfigureModel: true,
        hasProviders: true,
        hostDefaultRoute: { profileId: 'pa', effort: 'low' },
        userModelPolicy: {
          profileId: payload.userDefaultRoute?.profileId ?? null,
          effort: payload.userDefaultRoute?.effort ?? 'default',
          allowedProfileIds: ['pa', 'pb'],
        },
        config: {
          version: 1,
          providers: [],
          profiles: [
            { id: 'pa', name: 'Model A', providerId: 'p1', model: 'model-a', efforts: ['low', 'high'], contextWindowTokens: 64_000 },
            { id: 'pb', name: 'Model B', providerId: 'p1', model: 'model-b', efforts: ['medium'], contextWindowTokens: 128_000 },
          ],
          defaultRoute: { profileId: 'pa', effort: 'low' },
          scenarioRoutes: {},
          botRoutes: payload.botRoutes ?? {},
        },
        reload: { status: 'applied', runningTurns: 0, forceable: false },
      };
    },
  };

  const { RokModelSettings } = await loadExtensionsInVm(harness, memberSwitchLocalBot);
  harness.mount(harness.JSX.jsx(RokModelSettings, {}));
  await harness.waitFor(tree => collectText(tree).includes('Account default model'));

  assert.equal(findNodes(harness.getTree(), n => n.props?.['data-inherited-readonly'] === 'true').length, 0);
  const text = collectText(harness.getTree());
  assert.match(text, /Account default model/);
  assert.match(text, /Available model profiles/);
  assert.match(text, /Bot route overrides/);
  assert.match(text, /Bob Helper/);
  assert.equal(text.includes('Add provider'), false, 'member model view must not expose host provider creation');

  const saveBtn = findNodes(harness.getTree(), n => n.tag === 'button' && /Save configuration/i.test(collectText(n)))[0];
  assert.ok(saveBtn, `Save button must render in member model settings: ${text}`);
  saveBtn.props.onClick();
  await harness.waitFor(() => savedPayload !== null);
  assert.deepEqual(JSON.parse(JSON.stringify(savedPayload.userDefaultRoute)), { profileId: 'pb', effort: 'medium' });
  assert.deepEqual(JSON.parse(JSON.stringify(savedPayload.botRoutes)), { [BOT_ID]: { profileId: 'pa', effort: 'high', fallbacks: [] } });
});

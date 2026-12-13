import { randomUUID } from 'node:crypto';
import { bearer, check, equal, jsonBody, sendJson } from './security.mjs';
import { sanitizeToolHints } from '../runtime/tool-hints.mjs';
import { PRIMARY_USER_ID } from './tenants.mjs';

const prefix = '/desktop-capabilities';
const internalPrefix = '/internal/desktop-capabilities';
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const validId = value => typeof value === 'string' && value.length > 0 && value.length <= 160;
const pluginIdRe = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const maxResultBytes = 24 * 1024 * 1024;
const maxToolsPerProvider = 192;
const maxCatalogBytes = 2 * 1024 * 1024;
const maxPluginsPerProvider = 32;
const maxPluginCatalogBytes = 512 * 1024;
const maxPluginEventBytes = 512 * 1024;
const maxEventHistory = 200;
// Paired desktop clients announce their OS; machine IDs keep the original mac- form on macOS.
const desktopPlatforms = { darwin: 'mac', win32: 'win', linux: 'linux' };
const computerTool = /^(computer_(screenshot|click|move|drag|type|key|scroll|wait|check_permissions|apps|resolve_app|app_state|set_value|app_action)|codex_(start|status|continue|cancel|list)|cua_[a-z][a-z0-9_]{1,63}|coding_[a-z][a-z0-9_]{1,63}|plg_[a-z][a-z0-9_]{1,63})$/;

function normalizeDisplayText(value, maxLen, label) {
  if (typeof value === 'string') {
    check(value.length <= maxLen, 400, label);
    return value;
  }
  if (object(value)) {
    const picked = typeof value.zh === 'string' ? value.zh : (typeof value.en === 'string' ? value.en : null);
    check(picked !== null && picked.length <= maxLen, 400, label);
    return picked;
  }
  check(false, 400, label);
}

function sanitizePluginDescriptor(plugin) {
  check(object(plugin), 400, 'Invalid plugin descriptor');
  check(typeof plugin.id === 'string' && pluginIdRe.test(plugin.id), 400, 'Invalid plugin id');
  const name = normalizeDisplayText(plugin.name, 160, 'Invalid plugin name');
  check(name.length > 0, 400, 'Invalid plugin name');
  const description = normalizeDisplayText(plugin.description ?? '', 1000, 'Invalid plugin description');
  check(typeof plugin.slot === 'string' && plugin.slot.length > 0 && plugin.slot.length <= 64, 400, 'Invalid plugin slot');
  check(typeof plugin.enabled === 'boolean', 400, 'Invalid plugin enabled flag');
  check(typeof plugin.available === 'boolean', 400, 'Invalid plugin available flag');
  check(object(plugin.status), 400, 'Invalid plugin status');

  let ui;
  if (plugin.ui !== undefined && plugin.ui !== null) {
    check(object(plugin.ui), 400, 'Invalid plugin ui');
    ui = {};
    if (plugin.ui.path !== undefined) {
      check(typeof plugin.ui.path === 'string' && plugin.ui.path.length > 0 && plugin.ui.path.length <= 256, 400, 'Invalid plugin ui');
      ui.path = plugin.ui.path;
    }
    if (plugin.ui.title !== undefined) {
      ui.title = normalizeDisplayText(plugin.ui.title, 128, 'Invalid plugin ui title');
    }
    if (plugin.ui.section !== undefined) {
      check(typeof plugin.ui.section === 'string' && plugin.ui.section.length <= 64, 400, 'Invalid plugin ui');
      ui.section = plugin.ui.section;
    }
    if (plugin.ui.badge !== undefined) {
      check(typeof plugin.ui.badge === 'string' && plugin.ui.badge.length <= 64, 400, 'Invalid plugin ui');
      ui.badge = plugin.ui.badge;
    }
  }

  let actions;
  if (plugin.actions !== undefined && plugin.actions !== null) {
    check(Array.isArray(plugin.actions) && plugin.actions.length <= 64 && plugin.actions.every(a => object(a) || typeof a === 'string'), 400, 'Invalid plugin actions');
    actions = plugin.actions;
  }

  let settingsSchema;
  if (plugin.settingsSchema !== undefined && plugin.settingsSchema !== null) {
    check(object(plugin.settingsSchema) || (Array.isArray(plugin.settingsSchema) && plugin.settingsSchema.length <= 64), 400, 'Invalid plugin settingsSchema');
    settingsSchema = plugin.settingsSchema;
  }

  let icon;
  if (plugin.icon !== undefined && plugin.icon !== null) {
    check(typeof plugin.icon === 'string' && plugin.icon.length <= 2048, 400, 'Invalid plugin icon');
    icon = plugin.icon;
  }

  let iconDataUrl;
  if (plugin.iconDataUrl !== undefined && plugin.iconDataUrl !== null) {
    check(typeof plugin.iconDataUrl === 'string' && plugin.iconDataUrl.length <= 262144, 400, 'Invalid plugin iconDataUrl');
    iconDataUrl = plugin.iconDataUrl;
  }

  let category;
  if (plugin.category !== undefined && plugin.category !== null) {
    check(typeof plugin.category === 'string' && plugin.category.length <= 32, 400, 'Invalid plugin category');
    category = plugin.category;
  }

  let tags;
  if (plugin.tags !== undefined && plugin.tags !== null) {
    check(Array.isArray(plugin.tags) && plugin.tags.length <= 16 && plugin.tags.every(t => typeof t === 'string' && t.length <= 32), 400, 'Invalid plugin tags');
    tags = plugin.tags;
  }

  let version;
  if (plugin.version !== undefined && plugin.version !== null) {
    check(typeof plugin.version === 'string' && plugin.version.length <= 64, 400, 'Invalid plugin version');
    version = plugin.version;
  }

  let author;
  if (plugin.author !== undefined && plugin.author !== null) {
    check(typeof plugin.author === 'string' && plugin.author.length <= 120, 400, 'Invalid plugin author');
    author = plugin.author;
  }

  return {
    id: plugin.id,
    name,
    description,
    slot: plugin.slot,
    enabled: plugin.enabled,
    available: plugin.available,
    status: plugin.status,
    ...(icon !== undefined ? { icon } : {}),
    ...(iconDataUrl !== undefined ? { iconDataUrl } : {}),
    ...(category !== undefined ? { category } : {}),
    ...(tags !== undefined ? { tags } : {}),
    ...(version !== undefined ? { version } : {}),
    ...(author !== undefined ? { author } : {}),
    ...(typeof plugin.experimental === 'boolean' ? { experimental: plugin.experimental } : {}),
    ...(typeof plugin.thirdParty === 'boolean' ? { thirdParty: plugin.thirdParty } : {}),
    ...(typeof plugin.removable === 'boolean' ? { removable: plugin.removable } : {}),
    ...(typeof plugin.homepage === 'string' && plugin.homepage.length <= 512 ? { homepage: plugin.homepage } : {}),
    ...(ui ? { ui } : {}),
    ...(actions !== undefined ? { actions } : {}),
    ...(settingsSchema !== undefined ? { settingsSchema } : {}),
  };
}

function settlePendingEntry(map, id, error, result) {
  const pending = map.get(id);
  if (!pending) return;
  map.delete(id);
  clearTimeout(pending.timer);
  pending.removeAbort();
  error ? pending.reject(error) : pending.resolve(result);
}

/** Outbound device channels. A request is never retried after its provider leaves. */
export class DesktopCapabilities {
  constructor({ authenticate, internalToken, connections, enabled = () => true, requestTimeoutMs = 360000, ownerOfAgent = null }) {
    Object.assign(this, { authenticate, internalToken, connections, enabled, requestTimeoutMs, ownerOfAgent });
    this.providers = new Map();
    this.pending = new Map();
    this.pluginPending = new Map();
    this.eventListeners = new Set();
    this.eventHistory = new Map();
    this.recentEvents = [];
    this.timer = setInterval(() => {
      for (const provider of this.providers.values()) {
        if (!this.enabled() || Date.now() - provider.lastSeen > 35000) provider.response.destroy();
        else provider.response.write(': heartbeat\n\n');
      }
    }, 10000);
    this.timer.unref();
  }
  matchesUser(providerUserId, requestedUserId) {
    if (!requestedUserId) return true;
    return (providerUserId ?? PRIMARY_USER_ID) === requestedUserId;
  }
  list({ userId = null } = {}) {
    if (!this.enabled()) return [];
    return [...this.providers.values()].filter(p => p.tools && Date.now() - p.lastSeen <= 35000 && this.matchesUser(p.userId, userId))
      .map(p => ({ machineId: p.machineId, label: p.label, platform: p.platform, tools: p.tools, plugins: p.plugins ?? [] }));
  }
  listPlugins({ userId = null } = {}) {
    if (!this.enabled()) return [];
    return [...this.providers.values()].filter(p => (p.tools || p.plugins) && Date.now() - p.lastSeen <= 35000 && this.matchesUser(p.userId, userId))
      .map(p => ({ machineId: p.machineId, label: p.label, platform: p.platform, plugins: p.plugins ?? [] }));
  }
  send(provider, value) {
    check(!provider.response.destroyed, 409, 'Computer disconnected');
    provider.response.write(`data: ${JSON.stringify(value)}\n\n`);
  }
  settle(id, error, result) {
    settlePendingEntry(this.pending, id, error, result);
  }
  settlePlugin(id, error, result) {
    settlePendingEntry(this.pluginPending, id, error, result);
  }
  notifyPluginListeners(entry) {
    const { userId: ownerUserId, ...pub } = entry;
    for (const sub of this.eventListeners) {
      if (!this.matchesUser(ownerUserId, sub.userId)) continue;
      try { sub.listener(pub); } catch {}
    }
  }
  recordPluginEvent(entry) {
    const key = `${entry.machineId}:${entry.pluginId}`;
    let history = this.eventHistory.get(key);
    if (!history) {
      history = [];
      this.eventHistory.set(key, history);
    }
    history.push(entry);
    if (history.length > maxEventHistory) history.splice(0, history.length - maxEventHistory);

    this.recentEvents.push(entry);
    if (this.recentEvents.length > maxEventHistory) {
      this.recentEvents.splice(0, this.recentEvents.length - maxEventHistory);
    }
    this.notifyPluginListeners(entry);
  }
  subscribePluginEvents(listener, { userId = null } = {}) {
    if (typeof listener !== 'function') throw new TypeError('Plugin event listener must be a function');
    const sub = { listener, userId };
    this.eventListeners.add(sub);
    return () => {
      this.eventListeners.delete(sub);
    };
  }
  recentPluginEvents({ machineId, pluginId, limit = 50, userId = null } = {}) {
    const parsedLimit = Number(limit);
    const max = Number.isFinite(parsedLimit) ? Math.max(0, Math.min(maxEventHistory, Math.floor(parsedLimit))) : 50;
    if (max === 0) return [];
    let items;
    if (machineId && pluginId) {
      items = (this.eventHistory.get(`${machineId}:${pluginId}`) ?? [])
        .filter(entry => this.matchesUser(entry.userId, userId));
    } else {
      items = this.recentEvents.filter(entry => this.matchesUser(entry.userId, userId));
      if (machineId) items = items.filter(entry => entry.machineId === machineId);
      if (pluginId) items = items.filter(entry => entry.pluginId === pluginId);
    }
    return items.slice(-max).map(({ userId: _uid, ...pub }) => pub);
  }
  async call(args, signal) {
    check(this.enabled(), 409, 'Computer control is disabled');
    check(object(args) && validId(args.machineId) && validId(args.conversationId) && computerTool.test(args.toolId), 400, 'Invalid computer call');
    check(object(args.arguments ?? {}) && (!args.approvalId || validId(args.approvalId)) &&
      (!args.authorizedApp || validId(args.authorizedApp)), 400, 'Invalid computer arguments');
    check(Buffer.byteLength(JSON.stringify(args)) <= 512 * 1024, 413, 'Computer arguments too large');
    const callerUserId = typeof this.ownerOfAgent === 'function' && typeof args?.conversationId === 'string' && args.conversationId
      ? this.ownerOfAgent(args.conversationId)
      : null;
    const provider = [...this.providers.values()].find(
      p => p.machineId === args.machineId && p.tools?.some(tool => tool.name === args.toolId) && this.matchesUser(p.userId, callerUserId),
    );
    check(provider && Date.now() - provider.lastSeen <= 35000, 409, 'Computer disconnected');
    signal?.throwIfAborted();
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const cancel = reason => { try { this.send(provider, { kind: 'cancel', requestId }); } catch {} this.settle(requestId, reason); };
      const abort = () => cancel(new Error('Computer call cancelled'));
      const timer = setTimeout(() => cancel(new Error('Computer call timed out')), this.requestTimeoutMs);
      this.pending.set(requestId, { providerId: provider.id, resolve, reject, timer,
        removeAbort: () => signal?.removeEventListener('abort', abort) });
      signal?.addEventListener('abort', abort, { once: true });
      try { this.send(provider, { kind: 'call', requestId, machineId: args.machineId,
        conversationId: args.conversationId, toolId: args.toolId, arguments: args.arguments ?? {},
        approvalId: args.approvalId, authorizedApp: args.authorizedApp }); }
      catch (error) { this.settle(requestId, error); }
    });
  }
  async sendPluginCommand({ machineId, pluginId, command, args = {}, timeoutMs = 30000, userId = null } = {}, signal) {
    check(this.enabled(), 409, 'Computer control is disabled');
    check(validId(machineId), 400, 'Invalid machineId');
    const isHostControl = pluginId === '__host__';
    check(typeof pluginId === 'string' && (isHostControl || pluginIdRe.test(pluginId)), 400, 'Invalid pluginId');
    check(typeof command === 'string' && command.length > 0 && command.length <= 128, 400, 'Invalid plugin command');
    const commandArgs = args ?? {};
    check(object(commandArgs), 400, 'Invalid plugin command args');
    const maxBytes = isHostControl || pluginId === 'coding-agents' ? 2 * 1024 * 1024 : 512 * 1024;
    check(Buffer.byteLength(JSON.stringify({ pluginId, command, args: commandArgs })) <= maxBytes, 413, 'Plugin command payload too large');

    const provider = [...this.providers.values()].find(p => p.machineId === machineId && this.matchesUser(p.userId, userId));
    check(provider && Date.now() - provider.lastSeen <= 35000, 409, 'Computer disconnected');
    if (!isHostControl && Array.isArray(provider.plugins)) {
      check(provider.plugins.some(plugin => plugin.id === pluginId), 404, 'Plugin not found');
    }

    signal?.throwIfAborted();
    const timeout = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 30000;
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const abort = () => this.settlePlugin(requestId, new Error('Plugin command cancelled'));
      const timer = setTimeout(() => this.settlePlugin(requestId, new Error('Plugin command timed out')), timeout);
      this.pluginPending.set(requestId, {
        providerId: provider.id,
        resolve,
        reject,
        timer,
        removeAbort: () => signal?.removeEventListener('abort', abort),
      });
      signal?.addEventListener('abort', abort, { once: true });
      try {
        this.send(provider, { kind: 'plugin_command', requestId, pluginId, command, args: commandArgs });
      } catch (error) {
        this.settlePlugin(requestId, error);
      }
    });
  }
  disconnect(provider) {
    if (this.providers.get(provider.deviceId) !== provider) return;
    this.providers.delete(provider.deviceId);
    for (const [id, call] of this.pending) if (call.providerId === provider.id)
      this.settle(id, new Error('Computer disconnected during execution; check its state before retrying'));
    for (const [id, call] of this.pluginPending) if (call.providerId === provider.id)
      this.settlePlugin(id, new Error('Computer disconnected during plugin command execution'));
    this.notifyPluginListeners({
      machineId: provider.machineId,
      label: provider.label,
      pluginId: '*',
      event: 'machine.disconnected',
      data: {},
      ts: Date.now(),
      userId: provider.userId ?? PRIMARY_USER_ID,
    });
  }
  async route(request, response, pathname) {
    if (pathname.startsWith(`${internalPrefix}/`)) {
      check(request.headers.origin === undefined && this.internalToken && equal(bearer(request), this.internalToken), 401, 'Unauthorized');
      check(request.method === 'POST', 405, 'POST required');
      const args = await jsonBody(request, 512 * 1024);
      if (pathname === `${internalPrefix}/tools`) {
        const userId = (typeof args?.userId === 'string' && args.userId)
          ? args.userId
          : (typeof this.ownerOfAgent === 'function' && typeof args?.agentId === 'string' && args.agentId
            ? this.ownerOfAgent(args.agentId)
            : null);
        sendJson(response, 200, { computers: this.list({ userId }) });
      }
      else if (pathname === `${internalPrefix}/call`) {
        const abort = new AbortController();
        response.once('close', () => abort.abort());
        sendJson(response, 200, await this.call(args, abort.signal));
      } else check(false, 404, 'Unknown native desktop method');
      return true;
    }
    if (![`${prefix}/requests`, `${prefix}/responses`].includes(pathname)) return false;
    check(request.headers.origin === undefined, 403, 'Desktop providers cannot run in a browser');
    const device = this.authenticate(request);
    check(device.platform === 'desktop', 403, 'Desktop device required');
    if (pathname.endsWith('/requests')) {
      check(request.method === 'GET', 405, 'GET required');
      const previous = this.providers.get(device.id);
      if (previous) { this.disconnect(previous); previous.response.destroy(); }
      const requested = new URL(request.url, 'http://local').searchParams.get('platform') ?? 'darwin';
      check(Object.hasOwn(desktopPlatforms, requested), 400, 'Unsupported desktop platform');
      const provider = { id: randomUUID(), deviceId: device.id, userId: device.userId ?? null, platform: requested,
        machineId: `${desktopPlatforms[requested]}-${device.id}`, response, lastSeen: Date.now() };
      this.providers.set(device.id, provider);
      this.connections?.track(device.id, response);
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
      response.once('close', () => this.disconnect(provider));
      this.send(provider, { kind: 'welcome', providerId: provider.id, machineId: provider.machineId });
    } else {
      check(request.method === 'POST', 405, 'POST required');
      const batch = await jsonBody(request, maxResultBytes);
      const provider = this.providers.get(device.id);
      check(provider && batch.providerId === provider.id, 409, 'Provider session expired');
      check(Array.isArray(batch.frames) && batch.frames.length <= 32, 400, 'Invalid frames');
      for (const frame of batch.frames) {
        check(object(frame), 400, 'Invalid frame');
        if (frame.kind === 'hello') {
          check(typeof frame.label === 'string' && frame.label.length <= 200 && Array.isArray(frame.tools) && frame.tools.length <= maxToolsPerProvider, 400, 'Invalid computer catalog');
          check(frame.tools.every(tool => object(tool) && computerTool.test(tool.name) && object(tool.inputSchema) && typeof tool.description === 'string'), 400, 'Invalid computer tool');
          check(Buffer.byteLength(JSON.stringify(frame.tools)) <= maxCatalogBytes, 413, 'Computer catalog too large');
          let sanitizedPlugins;
          if (frame.plugins !== undefined) {
            check(Array.isArray(frame.plugins) && frame.plugins.length <= maxPluginsPerProvider, 400, 'Invalid plugin catalog');
            check(Buffer.byteLength(JSON.stringify(frame.plugins)) <= maxPluginCatalogBytes, 413, 'Plugin catalog too large');
            sanitizedPlugins = frame.plugins.map(sanitizePluginDescriptor);
          }
          provider.tools = frame.tools.map(tool => {
            const hints = sanitizeToolHints(tool.hints);
            return {
              name: tool.name,
              description: tool.description,
              inputSchema: tool.inputSchema,
              ...(hints ? { hints } : {}),
            };
          });
          provider.label = frame.label;
          if (sanitizedPlugins !== undefined) provider.plugins = sanitizedPlugins;
        } else if (frame.kind === 'result') {
          const pending = this.pending.get(frame.requestId);
          check(!pending || pending.providerId === provider.id, 403, 'Result belongs to another computer');
          check(object(frame.outcome) && ['done', 'ask', 'failed', 'needs_permission'].includes(frame.outcome.status), 400, 'Invalid computer outcome');
          if (frame.outcome.status === 'done') check(typeof frame.outcome.outputJson === 'string', 400, 'Invalid tool output');
          if (frame.outcome.status === 'ask') check(validId(frame.outcome.app?.bundleId), 400, 'Invalid app permission request');
          this.settle(frame.requestId, null, frame.outcome);
        } else if (frame.kind === 'plugin_event') {
          check(typeof frame.pluginId === 'string' && pluginIdRe.test(frame.pluginId), 400, 'Invalid pluginId');
          check(typeof frame.event === 'string' && frame.event.length > 0 && frame.event.length <= 128, 400, 'Invalid plugin event');
          check(frame.ts === undefined || (typeof frame.ts === 'number' && Number.isFinite(frame.ts) && frame.ts >= 0), 400, 'Invalid plugin event timestamp');
          const data = frame.data ?? {};
          check(Buffer.byteLength(JSON.stringify(data)) <= maxPluginEventBytes, 413, 'Plugin event data too large');
          this.recordPluginEvent({
            machineId: provider.machineId,
            label: provider.label,
            pluginId: frame.pluginId,
            event: frame.event,
            data,
            ts: typeof frame.ts === 'number' ? frame.ts : Date.now(),
            userId: provider.userId ?? PRIMARY_USER_ID,
          });
        } else if (frame.kind === 'plugin_command_result') {
          check(validId(frame.requestId), 400, 'Invalid plugin command requestId');
          const pending = this.pluginPending.get(frame.requestId);
          check(!pending || pending.providerId === provider.id, 403, 'Result belongs to another computer');
          check(typeof frame.ok === 'boolean', 400, 'Invalid plugin command result');
          if (frame.ok) {
            this.settlePlugin(frame.requestId, null, frame.data);
          } else {
            const message = typeof frame.error === 'string' && frame.error ? frame.error : 'Plugin command failed';
            this.settlePlugin(frame.requestId, new Error(message));
          }
        } else check(['ping', 'progress'].includes(frame.kind), 400, 'Unknown provider frame');
      }
      provider.lastSeen = Date.now();
      sendJson(response, 200, { ok: true });
    }
    return true;
  }
  close() {
    clearInterval(this.timer);
    for (const provider of this.providers.values()) { this.disconnect(provider); provider.response.destroy(); }
    for (const id of [...this.pluginPending.keys()]) {
      this.settlePlugin(id, new Error('Desktop capabilities closed'));
    }
    this.pluginPending.clear();
    this.eventListeners.clear();
  }
}

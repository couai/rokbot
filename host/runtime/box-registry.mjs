/**
 * Multi-box registry & per-bot box binding store.
 *
 * Manages N registered execution boxes (`local`, `remote`, `instabox`, or any custom backend
 * registered via `registerBoxProviderKind`) in `<dataDir>/boxes.json`, plus per-bot bindings
 * (`executionBoxId`: `<boxId>` | `'default'` | `'none'`) stored alongside each bot's own profile
 * in `<agentsRootDir>/<botId>/box-settings.json`.
 *
 * Security invariants:
 * - No plaintext token, edgeCookie, or API key (`ibk_`, `ibp_`, `Bearer ...`) ever appears in
 *   `list()`, `get()`, `resolveForBot()`, or any public response.
 * - Instabox API keys (`ibk_...`) are NEVER persisted to disk; if passed, they remain memory-only.
 * - Explicit bot bindings (`<boxId>` or `'none'`) NEVER silently fall back to another box.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import net from 'node:net';
import { join, resolve, sep } from 'node:path';
import { JsonStore, readJson, writePrivate } from '../server/storage.mjs';
import { tailcatLink } from '../clients/shared/tailcat-process.mjs';
import {
  BOX_PROVIDER_CODES,
  BoxProviderError,
  boxErrorSummary,
  createBoxProviderForEntry,
  getBoxProviderFactory,
  listBoxProviderKinds,
  parsePositiveSeconds,
  redactBoxSecrets,
} from './box-provider.mjs';

export const RESERVED_BOX_IDS = Object.freeze(new Set(['default', 'none']));
export const BOX_REGISTRY_STATUSES = Object.freeze([
  'running',
  'starting',
  'suspended',
  'stopped',
  'disabled',
  'unavailable',
  'unknown',
]);
const UNAVAILABLE_STATUSES = new Set(['disabled', 'stopped', 'unavailable']);
// `unknown` means no health check has ever succeeded. A normal deployment keeps trusting it (a box may be
// registered before it is up), but an image deployment that runs beside its own box must not let an
// unprobed remote box take over the process-wide target and shadow the built-in box (issue #268).
const UNPROBED_STATUSES = new Set(['unknown']);
const SECRET_KEYS = new Set([
  'token',
  'authToken',
  'edgeCookie',
  'cookie',
  'apiKey',
  'api_key',
  'secret',
  'password',
  'accessToken',
  'authorization',
]);

function invalid(message) {
  return new BoxProviderError(BOX_PROVIDER_CODES.INVALID_CONFIG, message, { status: 400 });
}

function notFound(message) {
  return new BoxProviderError(BOX_PROVIDER_CODES.BOX_NOT_FOUND, message, { status: 404 });
}

function assertValidBoxId(raw, { allowReserved = false } = {}) {
  const value = String(raw ?? '').trim();
  if (!value || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value)) {
    throw invalid('Box ID must be 1–64 letters, digits, dots, underscores, or hyphens');
  }
  if (!allowReserved && RESERVED_BOX_IDS.has(value.toLowerCase())) {
    throw invalid(`Box ID "${value}" is reserved`);
  }
  return value;
}

export function assertValidBotId(raw) {
  const value = String(raw ?? '').trim();
  if (!value || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value) || value.includes('..')) {
    throw invalid('Invalid bot ID');
  }
  return value;
}

function slugifyBoxId(name, kind) {
  const base = String(name ?? kind ?? 'box')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || String(kind || 'box');
  return `${base}-${randomBytes(3).toString('hex')}`;
}

function assertNoPersistedApiKey(value, path = 'config') {
  if (value === null || value === undefined) return;
  if (typeof value === 'string') {
    if (/\bibk_[A-Za-z0-9_-]{8,}/.test(value)) {
      throw invalid(`API keys (ibk_...) must never be persisted in ${path}`);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) assertNoPersistedApiKey(value[i], `${path}[${i}]`);
    return;
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (k.toLowerCase() === 'apikey' || k.toLowerCase() === 'api_key') {
        throw invalid(`API key field "${k}" must never be persisted in ${path}`);
      }
      assertNoPersistedApiKey(v, `${path}.${k}`);
    }
  }
}

function redactObject(value, secrets = []) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactBoxSecrets(value, secrets);
  if (Array.isArray(value)) return value.map(item => redactObject(item, secrets));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEYS.has(k)) continue;
      out[k] = redactObject(v, secrets);
    }
    return out;
  }
  return value;
}

function validateUrl(raw, privateNetwork) {
  let address = String(raw ?? '').trim().replace(/\/+$/, '');
  if (!address) return '';
  if (address.startsWith('tailcat:')) return tailcatLink(address);
  let url;
  try {
    url = new URL(address);
  } catch {
    throw invalid('Invalid box endpoint URL');
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    /%2f|%5c|%2e/i.test(url.pathname)
  ) {
    throw invalid('Invalid box endpoint URL');
  }
  if (url.protocol !== 'https:' && !privateNetwork) {
    throw invalid('Use HTTPS or enable privateNetwork for HTTP box endpoints');
  }
  return url.href.replace(/\/+$/, '');
}

function validatePort(raw, fallback, fieldName) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw invalid(`Invalid ${fieldName} port`);
  }
  return port;
}

function normalizeStatus(raw, enabled) {
  if (enabled === false) return 'disabled';
  const value = String(raw ?? '').trim().toLowerCase();
  if (!value) return 'unknown';
  if (BOX_REGISTRY_STATUSES.includes(value)) return value;
  return 'unknown';
}

function normalizeKind(raw) {
  const kind = String(raw ?? '').trim().toLowerCase();
  return kind === 'compose' ? 'local' : kind;
}

function validateBoxEndpoint(kind, inputEndpoint, previousEndpoint = {}) {
  const src = inputEndpoint && typeof inputEndpoint === 'object' && !Array.isArray(inputEndpoint)
    ? inputEndpoint
    : {};
  const prev = previousEndpoint && typeof previousEndpoint === 'object' ? previousEndpoint : {};
  const privateNetwork = Boolean(src.privateNetwork ?? prev.privateNetwork ?? (kind === 'local'));
  const rawUrl = src.url !== undefined ? src.url : (prev.url ?? '');
  const url = rawUrl ? validateUrl(rawUrl, privateNetwork) : '';
  const urlChanged = url !== (prev.url ?? '');

  const rawHost = src.host !== undefined ? String(src.host ?? '').trim() : (prev.host ?? '');
  let host = rawHost;
  if (!host && url && !url.startsWith('tailcat:')) {
    try { host = new URL(url).hostname; } catch {}
  }
  if (host && !/^[A-Za-z0-9.-]+$/.test(host) && !/^\[[0-9a-f:]+\]$/i.test(host)) {
    throw invalid('Box host must be a valid hostname or IP address');
  }

  const execPort = validatePort(src.execPort ?? prev.execPort, 1337, 'execPort');
  const windowPort = validatePort(src.windowPort ?? prev.windowPort, 1339, 'windowPort');
  const vncPort = validatePort(src.vncPort ?? prev.vncPort, 6081, 'vncPort');

  const rawToken = typeof src.token === 'string' ? src.token.trim() : '';
  const token = rawToken || (urlChanged || src.clearToken ? '' : (prev.token ?? (kind === 'local' ? 'local' : '')));
  if (kind !== 'local' && token && !/^[A-Za-z0-9_-]{32,256}$/.test(token)) {
    throw invalid('Box execution key must contain 32–256 letters, digits, underscores, or hyphens');
  }

  const rawCookie = typeof src.edgeCookie === 'string' ? src.edgeCookie.trim() : '';
  const edgeCookie = rawCookie || (urlChanged || src.clearEdgeCookie ? '' : (prev.edgeCookie ?? ''));
  if (edgeCookie && !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}=[^;\r\n\0\s]{1,512}$/.test(edgeCookie)) {
    throw invalid('Box edgeCookie must be a single name=value pair');
  }

  if (kind === 'local' && !host && !url) {
    host = '127.0.0.1';
  }
  if ((kind === 'remote' || kind === 'instabox') && !url) {
    throw invalid(`Box of kind "${kind}" requires endpoint.url`);
  }

  assertNoPersistedApiKey({ url, host, token, edgeCookie }, 'endpoint');

  return {
    ...(url ? { url } : {}),
    ...(host ? { host } : {}),
    execPort,
    windowPort,
    vncPort,
    privateNetwork,
    ...(token ? { token } : {}),
    ...(edgeCookie ? { edgeCookie } : {}),
  };
}

function validateProviderConfig(raw, previous = {}) {
  if (raw === undefined) return { ...(previous ?? {}) };
  if (raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw invalid('providerConfig must be a plain object');
  }
  assertNoPersistedApiKey(raw, 'providerConfig');
  return structuredClone(raw);
}

/** Produce a strictly redacted, HTTP-safe representation of a BoxRegistry entry. */
export function publicBoxRecord(entry, { hasEphemeralCredentials = false } = {}) {
  if (!entry || typeof entry !== 'object') return null;
  const endpoint = entry.endpoint ?? {};
  const secrets = [endpoint.token, endpoint.edgeCookie].filter(Boolean);
  const publicEndpoint = {
    ...(endpoint.url ? { url: redactBoxSecrets(endpoint.url, secrets) } : {}),
    ...(endpoint.host ? { host: redactBoxSecrets(endpoint.host, secrets) } : {}),
    ...(endpoint.execPort !== undefined ? { execPort: endpoint.execPort } : {}),
    ...(endpoint.windowPort !== undefined ? { windowPort: endpoint.windowPort } : {}),
    ...(endpoint.vncPort !== undefined ? { vncPort: endpoint.vncPort } : {}),
    privateNetwork: Boolean(endpoint.privateNetwork),
    hasToken: Boolean(endpoint.token),
    hasEdgeCookie: Boolean(endpoint.edgeCookie),
  };
  return {
    id: entry.id,
    name: redactBoxSecrets(entry.name, secrets),
    kind: entry.kind,
    enabled: entry.enabled !== false,
    isDefault: entry.isDefault === true,
    hasDesktop: entry.hasDesktop !== false,
    status: entry.enabled === false ? 'disabled' : (entry.status ?? 'unknown'),
    endpoint: publicEndpoint,
    providerConfig: redactObject(entry.providerConfig ?? {}, secrets),
    hasToken: Boolean(endpoint.token),
    hasEdgeCookie: Boolean(endpoint.edgeCookie),
    hasEphemeralCredentials: Boolean(hasEphemeralCredentials),
    ...(entry.createdAt ? { createdAt: entry.createdAt } : {}),
    ...(entry.updatedAt ? { updatedAt: entry.updatedAt } : {}),
    ...(entry.lastCheckedAt ? { lastCheckedAt: entry.lastCheckedAt } : {}),
    ...(entry.lastError ? { lastError: redactBoxSecrets(entry.lastError, secrets) } : {}),
    ...(entry.synthetic ? { synthetic: true } : {}),
  };
}

function entryToConnection(entry) {
  const endpoint = entry.endpoint ?? {};
  const url = endpoint.url ? String(endpoint.url).replace(/\/+$/, '') : '';
  let host = endpoint.host ?? '';
  if (!host && url && !url.startsWith('tailcat:')) {
    try { host = new URL(url).hostname; } catch {}
  }
  return {
    boxId: entry.id,
    name: entry.name,
    kind: entry.kind,
    host: host || '127.0.0.1',
    execPort: endpoint.execPort ?? 1337,
    windowPort: endpoint.windowPort ?? 1339,
    vncPort: endpoint.vncPort ?? 6081,
    executionUrl: url || null,
    token: endpoint.token ?? (entry.kind === 'local' ? 'local' : ''),
    edgeCookie: endpoint.edgeCookie ?? '',
    privateNetwork: Boolean(endpoint.privateNetwork),
    hasDesktop: entry.hasDesktop !== false,
    providerConfig: entry.providerConfig ?? {},
  };
}

function tcpProbe(host, port, timeoutMs = 1500) {
  return new Promise(resolveProbe => {
    const socket = net.connect({ host, port });
    const done = ok => { socket.destroy(); resolveProbe(ok); };
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.setTimeout(timeoutMs, () => done(false));
  });
}

/**
 * Synchronous probe, the blocking twin of `test()`.
 *
 * The default-box resolver is synchronous and `getRemoteBoxAvailable()` must stay synchronous, so an
 * unverified default cannot be checked with `await`. A worker thread is not usable here (a blocked main
 * thread also stalls worker startup), so the probe runs in a short-lived child process. This only ever
 * runs while a default box still has status `unknown`, i.e. between registration and the first
 * successful health check, and it is hard-bounded by `timeoutMs`.
 */
function probeEntrySync(entry, timeoutMs = 4000) {
  const endpoint = entry?.endpoint ?? {};
  const target = entry?.kind === 'local' && !endpoint.url
    ? { kind: 'tcp', host: endpoint.host || '127.0.0.1', port: endpoint.execPort ?? 1337 }
    : endpoint.url
      ? {
        kind: 'http',
        url: `${String(endpoint.url).replace(/\/+$/, '')}/health`,
        headers: {
          ...(endpoint.token ? { authorization: `Bearer ${endpoint.token}` } : {}),
          ...(endpoint.edgeCookie ? { cookie: endpoint.edgeCookie } : {}),
        },
      }
      : null;
  if (!target) return { ok: false, status: 'unavailable', error: 'Default box has no endpoint to probe' };
  const script = `
    const { kind, url, headers, host, port, timeoutMs } = JSON.parse(process.argv[1]);
    const reply = payload => process.stdout.write(JSON.stringify(payload));
    if (kind === 'tcp') {
      const net = require('node:net');
      const socket = net.connect({ host, port });
      const done = ok => { socket.destroy(); reply(ok
        ? { ok: true, status: 'running' }
        : { ok: false, status: 'unavailable', error: 'Unable to connect to ' + host + ':' + port }); };
      socket.once('connect', () => done(true));
      socket.once('error', () => done(false));
      socket.setTimeout(timeoutMs, () => done(false));
    } else {
      const client = url.startsWith('https:') ? require('node:https') : require('node:http');
      const request = client.get(url, { headers, signal: AbortSignal.timeout(timeoutMs) }, response => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', chunk => { body += chunk; });
        response.on('end', () => {
          let parsed = null;
          try { parsed = JSON.parse(body); } catch { parsed = null; }
          if (response.statusCode < 200 || response.statusCode >= 300) {
            return reply({ ok: false, status: 'unavailable', error: 'HTTP ' + response.statusCode });
          }
          if (parsed?.protocol !== 'rokbot-execution/v1') {
            return reply({ ok: false, status: 'unavailable', error: 'Unexpected box protocol' });
          }
          if (parsed?.ready !== true) return reply({ ok: false, status: 'starting' });
          reply({ ok: true, status: 'running' });
        });
      });
      request.on('error', error => reply({ ok: false, status: 'unavailable', error: String(error?.message ?? error) }));
    }
  `;
  try {
    const { execFileSync } = process.getBuiltinModule('node:child_process');
    const output = execFileSync(process.execPath, ['-e', script, JSON.stringify({ ...target, timeoutMs })], {
      timeout: timeoutMs + 2000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const parsed = JSON.parse(output || '{}');
    return { ok: parsed.ok === true, status: parsed.status ?? 'unavailable', error: parsed.error ?? null };
  } catch (error) {
    const timedOut = error?.code === 'ETIMEDOUT' || /timed? ?out/i.test(error?.message ?? '');
    return {
      ok: false,
      status: 'unavailable',
      error: redactBoxSecrets(timedOut
        ? `Box health check timed out after ${timeoutMs}ms`
        : String(error?.message ?? 'Box health check failed')),
    };
  }
}

export class BoxRegistry {
  constructor(dataDir, { agentsRootDir = null, env = process.env, fetchImpl = globalThis.fetch, network = null } = {}) {
    this.dataDir = dataDir;
    this.agentsRootDir = agentsRootDir ? resolve(agentsRootDir) : null;
    this.env = env ?? process.env;
    this.fetch = fetchImpl;
    this.network = network;
    // JsonStore exposes the file as `filename`; keep the path here so reload()/reloadSync() never
    // depend on a property the store does not have.
    this.boxesFile = join(dataDir, 'boxes.json');
    this.store = new JsonStore(this.boxesFile, {
      version: 1,
      revision: '',
      boxes: [],
      botBindings: {},
    });
    // Memory-only credentials (e.g. Instabox apiKey) keyed by boxId — never written to disk.
    this.ephemeralCredentials = new Map();
    this.loaded = false;
  }

  async load() {
    await this.store.load();
    if (!Array.isArray(this.store.value.boxes)) this.store.value.boxes = [];
    if (!this.store.value.botBindings || typeof this.store.value.botBindings !== 'object') {
      this.store.value.botBindings = {};
    }
    // Backward-compatible bootstrap from legacy execution-node.json if boxes.json is still empty.
    if (this.store.value.boxes.length === 0) {
      const legacy = await readJson(join(this.dataDir, 'execution-node.json'), null);
      if (legacy?.config?.enabled && legacy.config.url) {
        await this.syncFromExecutionNode(legacy.config, { id: 'default-execution-node', isDefault: true });
      }
    }
    this.loaded = true;
    return this;
  }

  /** Reload boxes.json from disk so a running Host sees updates written by the Self-Host server. */
  async reload() {
    const fresh = await readJson(this.boxesFile, null);
    if (fresh && typeof fresh === 'object') {
      this.store.value = {
        version: fresh.version ?? 1,
        revision: fresh.revision ?? '',
        boxes: Array.isArray(fresh.boxes) ? fresh.boxes : [],
        botBindings: fresh.botBindings && typeof fresh.botBindings === 'object' ? fresh.botBindings : {},
      };
    }
    return this;
  }

  /** Synchronously refresh boxes.json from disk when available (for sync routing decisions). */
  reloadSync() {
    try {
      const raw = readFileSync(this.boxesFile, 'utf8');
      const fresh = JSON.parse(raw);
      if (fresh && typeof fresh === 'object') {
        this.store.value = {
          version: fresh.version ?? 1,
          revision: fresh.revision ?? '',
          boxes: Array.isArray(fresh.boxes) ? fresh.boxes : [],
          botBindings: fresh.botBindings && typeof fresh.botBindings === 'object' ? fresh.botBindings : {},
        };
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    return this;
  }

  revision() {
    return this.store.value.revision || '';
  }

  _findInternal(id) {
    return this.store.value.boxes.find(item => item.id === id) ?? null;
  }

  /** Internal full record (includes token/edgeCookie). NEVER return directly from HTTP routes. */
  getInternalBox(id) {
    const entry = this._findInternal(id);
    return entry ? structuredClone(entry) : null;
  }

  /**
   * The built-in box of this deployment (ROKBOT_BOX_HOST / ROKBOT_EXECUTION_URL), as a redacted record.
   * It is not written to boxes.json, so it is merged into list()/get() to be selectable like any other
   * box. `isDefault` is only true when no registered box is flagged default and the built-in box is
   * what a bot with binding "default" actually resolves to.
   */
  builtinBox() {
    const entry = this._builtinBox();
    if (!entry) return null;
    const noExplicitDefault = !this.store.value.boxes.some(item => item.isDefault === true);
    const record = publicBoxRecord(
      { ...entry, isDefault: entry.isDefault === true && noExplicitDefault },
      { hasEphemeralCredentials: false },
    );
    return { ...record, builtin: true };
  }

  /** Redacted list of selectable boxes: registered boxes first, then the built-in box of this deployment. */
  list() {
    const registered = this.store.value.boxes.map(entry =>
      publicBoxRecord(entry, { hasEphemeralCredentials: this.ephemeralCredentials.has(entry.id) }));
    const builtin = this.builtinBox();
    return builtin ? [...registered, builtin] : registered;
  }

  /** Redacted view of a single selectable box (registered or built-in), or null if absent. */
  get(id) {
    const entry = this._findInternal(id);
    if (entry) return publicBoxRecord(entry, { hasEphemeralCredentials: this.ephemeralCredentials.has(entry.id) });
    const builtin = this.builtinBox();
    return builtin && builtin.id === id ? builtin : null;
  }

  /** True when `id` names the built-in box of this deployment rather than a registered entry. */
  isBuiltinBox(id) {
    const builtin = this._builtinBox();
    return Boolean(builtin && builtin.id === id);
  }

  /** Register a new box backend entry. */
  async add(input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw invalid('Invalid box payload');
    }
    const kind = normalizeKind(input.kind ?? 'remote');
    if (!getBoxProviderFactory(kind)) {
      throw new BoxProviderError(
        BOX_PROVIDER_CODES.UNSUPPORTED,
        `Unknown box provider kind "${input.kind ?? ''}". Registered kinds: ${listBoxProviderKinds().join(', ')}`,
        { status: 400 },
      );
    }
    const name = String(input.name ?? '').trim();
    if (!name || name.length > 100 || /[\r\n\0]/.test(name)) {
      throw invalid('Box name is required and must be 1–100 single-line characters');
    }
    const id = input.id !== undefined && String(input.id).trim() !== ''
      ? assertValidBoxId(input.id)
      : slugifyBoxId(name, kind);

    if (this._findInternal(id)) {
      throw new BoxProviderError(BOX_PROVIDER_CODES.INVALID_CONFIG, `Box "${id}" already exists`, { status: 409 });
    }

    const enabled = input.enabled !== undefined ? Boolean(input.enabled) : true;
    const hasDesktop = input.hasDesktop !== undefined ? Boolean(input.hasDesktop) : true;

    // Normalize flat convenience fields (url, host, token, edgeCookie, privateNetwork, execPort, vncPort)
    // alongside nested `endpoint`.
    const endpointInput = {
      ...(input.url !== undefined ? { url: input.url } : {}),
      ...(input.host !== undefined ? { host: input.host } : {}),
      ...(input.execPort !== undefined ? { execPort: input.execPort } : {}),
      ...(input.windowPort !== undefined ? { windowPort: input.windowPort } : {}),
      ...(input.vncPort !== undefined ? { vncPort: input.vncPort } : {}),
      ...(input.privateNetwork !== undefined ? { privateNetwork: input.privateNetwork } : {}),
      ...(input.token !== undefined ? { token: input.token } : {}),
      ...(input.edgeCookie !== undefined ? { edgeCookie: input.edgeCookie } : {}),
      ...(input.endpoint && typeof input.endpoint === 'object' ? input.endpoint : {}),
    };
    const endpoint = validateBoxEndpoint(kind, endpointInput, {});
    const providerConfig = validateProviderConfig(input.providerConfig ?? {}, {});

    // Extract ephemeral memory-only credentials if supplied (NEVER written to disk).
    const ephemeralApiKey = typeof input.apiKey === 'string' && input.apiKey.trim()
      ? input.apiKey.trim()
      : (typeof input.credentials?.apiKey === 'string' && input.credentials.apiKey.trim() ? input.credentials.apiKey.trim() : '');

    const now = new Date().toISOString();
    const shouldBeDefault = input.isDefault === true ||
      (input.isDefault !== false && this.store.value.boxes.length === 0);

    const record = {
      id,
      name,
      kind,
      enabled,
      isDefault: shouldBeDefault,
      hasDesktop,
      status: enabled && this._builtinDeployment()
        ? await this._initialStatus({ id, kind, enabled, endpoint }, input.status)
        : normalizeStatus(input.status, enabled),
      endpoint,
      providerConfig,
      createdAt: now,
      updatedAt: now,
    };

    await this.store.mutate(state => {
      if (record.isDefault) {
        for (const existing of state.boxes) existing.isDefault = false;
      }
      state.boxes.push(record);
      state.revision = randomUUID();
    });

    if (ephemeralApiKey) {
      this.ephemeralCredentials.set(id, { apiKey: ephemeralApiKey });
    }

    return this.get(id);
  }

  /**
   * The status a newly registered box starts with.
   *
   * A fresh entry used to be written as `unknown`, which means "no health check has ever succeeded".
   * Registering a default box and leaving it `unknown` is what let a box nobody had ever reached become
   * the process-wide default and shadow the built-in box (issue #268), so the first observation is taken
   * right here: `running` when the endpoint answers, `unavailable` when it does not. An explicit status
   * from the caller still wins, and a box that is simply not up yet still ends up `unknown` after a real
   * attempt, so a later health check can promote it.
   */
  async _initialStatus(entry, requested) {
    if (requested !== undefined && requested !== null && requested !== '') {
      return normalizeStatus(requested, entry.enabled !== false);
    }
    const probe = this._probeEntrySync({ ...entry, status: 'unknown' });
    return probe.ok ? 'running' : (probe.status === 'starting' ? 'starting' : 'unavailable');
  }

  /** Update an existing box entry (preserves existing secrets unless cleared or URL changed). */
  async update(id, patch = {}) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw invalid('Invalid box update payload');
    }
    const existing = this._findInternal(id);
    if (!existing) throw notFound(`Box "${id}" not found`);

    const kind = patch.kind !== undefined ? normalizeKind(patch.kind) : existing.kind;
    if (!getBoxProviderFactory(kind)) {
      throw new BoxProviderError(BOX_PROVIDER_CODES.UNSUPPORTED, `Unknown box provider kind "${patch.kind}"`, { status: 400 });
    }
    const name = patch.name !== undefined ? String(patch.name).trim() : existing.name;
    if (!name || name.length > 100 || /[\r\n\0]/.test(name)) {
      throw invalid('Box name must be 1–100 single-line characters');
    }
    const enabled = patch.enabled !== undefined ? Boolean(patch.enabled) : existing.enabled;
    const hasDesktop = patch.hasDesktop !== undefined ? Boolean(patch.hasDesktop) : existing.hasDesktop !== false;

    const endpointPatch = {
      ...(patch.url !== undefined ? { url: patch.url } : {}),
      ...(patch.host !== undefined ? { host: patch.host } : {}),
      ...(patch.execPort !== undefined ? { execPort: patch.execPort } : {}),
      ...(patch.windowPort !== undefined ? { windowPort: patch.windowPort } : {}),
      ...(patch.vncPort !== undefined ? { vncPort: patch.vncPort } : {}),
      ...(patch.privateNetwork !== undefined ? { privateNetwork: patch.privateNetwork } : {}),
      ...(patch.token !== undefined ? { token: patch.token } : {}),
      ...(patch.edgeCookie !== undefined ? { edgeCookie: patch.edgeCookie } : {}),
      ...(patch.clearToken ? { clearToken: true } : {}),
      ...(patch.clearEdgeCookie ? { clearEdgeCookie: true } : {}),
      ...(patch.endpoint && typeof patch.endpoint === 'object' ? patch.endpoint : {}),
    };
    const endpoint = validateBoxEndpoint(kind, endpointPatch, existing.endpoint);
    const providerConfig = patch.providerConfig !== undefined
      ? validateProviderConfig(patch.providerConfig, existing.providerConfig)
      : existing.providerConfig;

    const status = patch.status !== undefined
      ? normalizeStatus(patch.status, enabled)
      : (enabled === false ? 'disabled' : (existing.status === 'disabled' ? 'unknown' : existing.status));

    if (typeof patch.apiKey === 'string') {
      const key = patch.apiKey.trim();
      if (key) this.ephemeralCredentials.set(id, { apiKey: key });
      else this.ephemeralCredentials.delete(id);
    }

    await this.store.mutate(state => {
      const target = state.boxes.find(item => item.id === id);
      if (!target) throw notFound(`Box "${id}" not found`);
      if (patch.isDefault === true) {
        for (const item of state.boxes) item.isDefault = false;
        target.isDefault = true;
      } else if (patch.isDefault === false) {
        target.isDefault = false;
      }
      target.name = name;
      target.kind = kind;
      target.enabled = enabled;
      target.hasDesktop = hasDesktop;
      target.status = status;
      target.endpoint = endpoint;
      target.providerConfig = providerConfig;
      target.updatedAt = new Date().toISOString();
      state.revision = randomUUID();
    });

    return this.get(id);
  }

  /** Remove a box. Bots explicitly bound to this box are NOT silently rebound. */
  async remove(id) {
    const existing = this._findInternal(id);
    if (!existing) throw notFound(`Box "${id}" not found`);
    this.ephemeralCredentials.delete(id);
    await this.store.mutate(state => {
      const idx = state.boxes.findIndex(item => item.id === id);
      if (idx < 0) throw notFound(`Box "${id}" not found`);
      state.boxes.splice(idx, 1);
      state.revision = randomUUID();
    });
    return { removed: true, id };
  }

  async setDefault(id) {
    const existing = this._findInternal(id);
    if (!existing) {
      // The built-in box is not a registry entry: it becomes the default by leaving no registered box
      // flagged default, which is exactly the fallback order _resolveInternalForBot() applies.
      if (this.isBuiltinBox(id)) {
        await this.store.mutate(state => {
          for (const item of state.boxes) item.isDefault = false;
          state.revision = randomUUID();
        });
        return this.get(id);
      }
      throw notFound(`Box "${id}" not found`);
    }
    return this.update(id, { isDefault: true });
  }

  /** Synchronize a legacy ExecutionNode save or Instabox onboarding into the multi-box registry. */
  async syncFromExecutionNode(config, { id = 'default-execution-node', kind = 'remote', providerConfig = null, isDefault = true } = {}) {
    if (!config || typeof config !== 'object') return null;
    const existing = this._findInternal(id);
    if (!config.url) {
      if (existing) {
        return this.update(id, { enabled: false, status: 'disabled', name: config.name ?? existing.name });
      }
      return null;
    }
    const payload = {
      id,
      name: config.name || 'Bot computer',
      kind,
      enabled: config.enabled !== false,
      isDefault,
      status: config.enabled !== false && this._builtinDeployment()
        ? await this._initialStatus({ id, kind, enabled: true, endpoint: { url: config.url, privateNetwork: Boolean(config.privateNetwork), token: config.token || '', edgeCookie: config.edgeCookie || '' } }, undefined)
        : (config.enabled !== false ? 'unknown' : 'disabled'),
      endpoint: {
        url: config.url,
        privateNetwork: Boolean(config.privateNetwork),
        token: config.token || '',
        edgeCookie: config.edgeCookie || '',
        clearToken: !config.token,
        clearEdgeCookie: !config.edgeCookie,
      },
      ...(providerConfig ? { providerConfig } : {}),
    };
    if (existing) {
      return this.update(id, payload);
    }
    return this.add(payload);
  }

  /** Path to the per-bot box settings file alongside profile.json in the bot's own directory. */
  botSettingsPath(botId) {
    if (!this.agentsRootDir) return null;
    const cleanId = assertValidBotId(botId);
    const agentDir = resolve(this.agentsRootDir, cleanId);
    if (!agentDir.startsWith(`${this.agentsRootDir}${sep}`)) {
      throw invalid('Invalid bot ID path');
    }
    return join(agentDir, 'box-settings.json');
  }

  /** Read a bot's executionBoxId ('default' | 'none' | '<boxId>'). */
  getBotBinding(botId) {
    const cleanId = assertValidBotId(botId);
    const settingsPath = this.botSettingsPath(cleanId);
    if (settingsPath && existsSync(settingsPath)) {
      try {
        const parsed = JSON.parse(readFileSync(settingsPath, 'utf8'));
        if (typeof parsed?.executionBoxId === 'string' && parsed.executionBoxId.trim()) {
          return parsed.executionBoxId.trim();
        }
      } catch {}
    }
    const fromRegistry = this.store.value.botBindings?.[cleanId];
    if (typeof fromRegistry === 'string' && fromRegistry.trim()) {
      return fromRegistry.trim();
    }
    return 'default';
  }

  /** Bind a bot to a specific box ID, 'default', or 'none' (no-box mode). */
  async setBotBinding(botId, executionBoxId) {
    const cleanBotId = assertValidBotId(botId);
    const target = executionBoxId === undefined || executionBoxId === null || String(executionBoxId).trim() === ''
      ? 'default'
      : String(executionBoxId).trim();

    if (target !== 'default' && target !== 'none') {
      assertValidBoxId(target, { allowReserved: false });
      if (!this._findInternal(target) && !this.isBuiltinBox(target)) {
        throw notFound(`Cannot bind bot "${cleanBotId}" to unknown box "${target}"`);
      }
    }

    const settingsPath = this.botSettingsPath(cleanBotId);
    if (settingsPath) {
      if (target === 'default') {
        await writePrivate(settingsPath, JSON.stringify({ executionBoxId: 'default', updatedAt: new Date().toISOString() }, null, 2) + '\n');
      } else {
        await mkdir(resolve(settingsPath, '..'), { recursive: true, mode: 0o700 });
        await writePrivate(settingsPath, JSON.stringify({ executionBoxId: target, updatedAt: new Date().toISOString() }, null, 2) + '\n');
      }
    }

    await this.store.mutate(state => {
      if (!state.botBindings || typeof state.botBindings !== 'object') state.botBindings = {};
      if (target === 'default') {
        delete state.botBindings[cleanBotId];
      } else {
        state.botBindings[cleanBotId] = target;
      }
      state.revision = randomUUID();
    });

    return {
      botId: cleanBotId,
      executionBoxId: target,
      ...(settingsPath ? { settingsPath } : {}),
    };
  }

  async clearBotBinding(botId) {
    const cleanBotId = assertValidBotId(botId);
    const settingsPath = this.botSettingsPath(cleanBotId);
    if (settingsPath) {
      await rm(settingsPath, { force: true }).catch(() => {});
    }
    await this.store.mutate(state => {
      if (state.botBindings) delete state.botBindings[cleanBotId];
      state.revision = randomUUID();
    });
    return { botId: cleanBotId, executionBoxId: 'default' };
  }

  listBotBindings() {
    return { ...(this.store.value.botBindings ?? {}) };
  }

  /** True when this Host runs beside its own box (`ROKBOT_BOX_BUILTIN=1`, set by both image compose files). */
  _builtinDeployment() {
    return /^(1|true|yes|on)$/i.test(String(this.env?.ROKBOT_BOX_BUILTIN ?? ''));
  }

  _builtinBox() {
    // An image deployment (`ROKBOT_BOX_BUILTIN=1`) always runs beside its own local box. A leftover
    // `ROKBOT_EXECUTION_URL` in the environment must not re-identify that box as `env-execution-node`:
    // that made every Bot explicitly bound to `env-local-box` resolve as unavailable and lose all box
    // tools (issue #268). The URL is honoured only for a Host that is not a built-in-box deployment.
    const execUrl = this._builtinDeployment()
      ? ''
      : String(this.env?.ROKBOT_EXECUTION_URL ?? this.env?.GROKBOT_EXECUTION_URL ?? '').trim().replace(/\/+$/, '');
    const boxHost = String(this.env?.ROKBOT_BOX_HOST ?? this.env?.GROKBOT_BOX_HOST ?? '').trim();
    if (!execUrl && !boxHost) return null;
    const token = String(this.env?.ROKBOT_BOX_TOKEN ?? this.env?.GROKBOT_BOX_TOKEN ?? (execUrl ? '' : 'local')).trim();
    const edgeCookie = String(this.env?.ROKBOT_EXECUTION_COOKIE ?? this.env?.GROKBOT_EXECUTION_COOKIE ?? '').trim();
    const execPort = validatePort(this.env?.ROKBOT_BOX_EXEC_PORT, 1337, 'execPort');
    return {
      id: execUrl ? 'env-execution-node' : 'env-local-box',
      name: execUrl ? 'Environment execution node' : 'Local box (env)',
      kind: execUrl ? 'remote' : 'local',
      enabled: true,
      isDefault: true,
      hasDesktop: true,
      status: 'running',
      synthetic: true,
      builtin: true,
      endpoint: {
        ...(execUrl ? { url: execUrl } : {}),
        ...(boxHost ? { host: boxHost } : {}),
        execPort,
        windowPort: 1339,
        vncPort: 6081,
        privateNetwork: true,
        ...(token ? { token } : {}),
        ...(edgeCookie ? { edgeCookie } : {}),
      },
      providerConfig: {},
    };
  }

  _resolveInternalForBot(botId) {
    const cleanBotId = botId ? assertValidBotId(botId) : null;
    const binding = cleanBotId ? this.getBotBinding(cleanBotId) : 'default';

    // 1. Explicit no-box mode — NEVER fall back to any box!
    if (binding === 'none') {
      return {
        mode: 'none',
        botId: cleanBotId,
        binding: 'none',
        entry: null,
        available: false,
        code: BOX_PROVIDER_CODES.NO_BOX,
        reason: `Bot "${cleanBotId}" is in no-box mode (executionBoxId="none"). Bind a box to use desktop, browser, or box execution capabilities.`,
      };
    }

    // 2. Explicit box ID — NEVER silently fall back to default or another box!
    if (binding !== 'default') {
      const builtin = this._builtinBox();
      const entry = this._findInternal(binding) ?? (builtin && builtin.id === binding ? builtin : null);
      if (!entry) {
        return {
          mode: 'unavailable',
          botId: cleanBotId,
          binding,
          entry: null,
          available: false,
          code: BOX_PROVIDER_CODES.BOX_UNAVAILABLE,
          reason: `Bound box "${binding}" for bot "${cleanBotId}" is not available (removed or not registered). Refusing to fall back to another box.`,
        };
      }
      if (entry.enabled === false || UNAVAILABLE_STATUSES.has(entry.status)) {
        const effectiveStatus = entry.enabled === false ? 'disabled' : entry.status;
        return {
          mode: 'unavailable',
          botId: cleanBotId,
          binding,
          entry,
          available: false,
          code: BOX_PROVIDER_CODES.BOX_UNAVAILABLE,
          reason: `Bound box "${entry.name}" (${entry.id}) for bot "${cleanBotId}" is unavailable (status: ${effectiveStatus}). Refusing to fall back to another box.`,
        };
      }
      return {
        mode: 'box',
        botId: cleanBotId,
        binding,
        entry,
        available: true,
      };
    }

    // 3. Default resolution: check explicitly flagged default box first.
    const defaultEntry = this.store.value.boxes.find(item => item.isDefault === true) ?? null;
    if (defaultEntry) {
      // `starting` is a real observation (the endpoint answered but was not ready yet), so it is trusted
      // the way it always was. `unknown` is not: it means no health check has ever succeeded, so it must
      // not be handed to every Bot as the process-wide execution target. It is probed first — and only
      // then judged — because an unprobed default that is actually healthy must keep working.
      const probe = defaultEntry.enabled !== false && this._builtinDeployment() && UNPROBED_STATUSES.has(defaultEntry.status)
        ? this._probeEntrySync(defaultEntry)
        : null;
      if (probe) this._recordProbeResult(defaultEntry.id, probe).catch(() => {});
      const effective = probe?.entry ?? defaultEntry;
      const unavailable = effective.enabled === false || UNAVAILABLE_STATUSES.has(effective.status)
        || (probe !== null && !probe.ok);
      if (unavailable) {
        const effectiveStatus = effective.enabled === false ? 'disabled' : effective.status;
        return {
          mode: 'unavailable',
          botId: cleanBotId,
          binding: 'default',
          entry: effective,
          available: false,
          code: BOX_PROVIDER_CODES.BOX_UNAVAILABLE,
          reason: probe
            ? `Default box "${effective.name}" (${effective.id}) is unreachable (status: ${effectiveStatus}${probe.error ? `: ${probe.error}` : ''}).`
            : `Default box "${effective.name}" (${effective.id}) is unavailable (status: ${effectiveStatus}).`,
        };
      }
      return {
        mode: 'box',
        botId: cleanBotId,
        binding: 'default',
        entry: defaultEntry,
        available: true,
      };
    }

    // A default binding with no box flagged default reaches the built-in box of this deployment first:
    // that is the box the deployment runs beside, and it is what the env fallback used to resolve to.
    const builtinEntry = this._builtinBox();
    if (builtinEntry && !this.store.value.boxes.some(item => item.isDefault === true)) {
      return {
        mode: 'box',
        botId: cleanBotId,
        binding: 'default',
        entry: builtinEntry,
        available: true,
      };
    }

    // Otherwise, first available enabled registered box.
    if (this.store.value.boxes.length > 0) {
      const firstEnabled = this.store.value.boxes.find(
        item => item.enabled !== false && !UNAVAILABLE_STATUSES.has(item.status),
      );
      if (firstEnabled) {
        return {
          mode: 'box',
          botId: cleanBotId,
          binding: 'default',
          entry: firstEnabled,
          available: true,
        };
      }
      const first = this.store.value.boxes[0];
      const effectiveStatus = first.enabled === false ? 'disabled' : first.status;
      return {
        mode: 'unavailable',
        botId: cleanBotId,
        binding: 'default',
        entry: first,
        available: false,
        code: BOX_PROVIDER_CODES.BOX_UNAVAILABLE,
        reason: `No enabled default box is available (first box "${first.name}" (${first.id}) is ${effectiveStatus}).`,
      };
    }

    // Fallback to environment-configured box (backward compatibility with single-box compose/env deployments).
    const synthetic = this._builtinBox();
    if (synthetic) {
      return {
        mode: 'box',
        botId: cleanBotId,
        binding: 'default',
        entry: synthetic,
        available: true,
      };
    }

    return {
      mode: 'none',
      botId: cleanBotId,
      binding: 'default',
      entry: null,
      available: false,
      code: BOX_PROVIDER_CODES.NO_BOX,
      reason: 'No execution box is registered or configured.',
    };
  }

  /**
   * Verify a default box whose stored status is `unknown` (no health check has ever succeeded) before it
   * is trusted. Deliberately synchronous: every caller of `resolveForBot()` / `resolveConnectionForBot()`
   * is synchronous, and `getRemoteBoxAvailable()` must stay so. The probe is bounded and only issued when
   * the status says "nobody has ever checked", so a steady state costs nothing.
   */
  _probeEntrySync(entry) {
    const result = probeEntrySync(entry);
    return {
      ok: result.ok,
      error: result.error ?? null,
      entry: { ...entry, status: result.ok ? 'running' : result.status, ...(result.error ? { lastError: result.error } : {}) },
    };
  }

  /** Persist a synchronous probe result the way `test()` does, without making the resolver async. */
  async _recordProbeResult(id, probe) {
    try {
      await this.store.mutate(state => {
        const target = state.boxes.find(item => item.id === id);
        if (!target) return;
        target.status = target.enabled === false ? 'disabled' : probe.entry.status;
        target.lastCheckedAt = new Date().toISOString();
        if (probe.error) target.lastError = probe.error;
        else delete target.lastError;
      });
    } catch { /* the resolution result stands even if the refresh could not be written back */ }
  }

  /**
   * Public (strictly redacted) box resolution for a bot. Safe to return from HTTP endpoints.
   */
  resolveForBot(botId) {
    const resolved = this._resolveInternalForBot(botId);
    return {
      mode: resolved.mode,
      botId: resolved.botId,
      binding: resolved.binding,
      available: resolved.available,
      box: resolved.entry
        ? publicBoxRecord(resolved.entry, { hasEphemeralCredentials: this.ephemeralCredentials.has(resolved.entry.id) })
        : null,
      ...(resolved.code ? { code: resolved.code } : {}),
      ...(resolved.reason ? { reason: resolved.reason } : {}),
    };
  }

  /**
   * Internal runtime box resolution (includes connection credentials for execution transport).
   * NEVER serialize the return value to HTTP responses or logs.
   */
  resolveConnectionForBot(botId) {
    const resolved = this._resolveInternalForBot(botId);
    return {
      mode: resolved.mode,
      botId: resolved.botId,
      binding: resolved.binding,
      available: resolved.available,
      box: resolved.entry
        ? publicBoxRecord(resolved.entry, { hasEphemeralCredentials: this.ephemeralCredentials.has(resolved.entry.id) })
        : null,
      connection: resolved.mode === 'box' && resolved.entry ? entryToConnection(resolved.entry) : null,
      entry: resolved.entry ? structuredClone(resolved.entry) : null,
      ...(resolved.code ? { code: resolved.code } : {}),
      ...(resolved.reason ? { reason: resolved.reason } : {}),
    };
  }

  /** Instantiate the pluggable provider for a registered box ID. */
  async createProvider(id, { env = this.env, deps = {} } = {}) {
    const entry = this._findInternal(id);
    if (!entry) throw notFound(`Box "${id}" not found`);
    const credentials = this.ephemeralCredentials.get(id) ?? null;
    return await createBoxProviderForEntry(entry, {
      env,
      deps: { fetchImpl: this.fetch, ...deps },
      credentials,
    });
  }

  /** Probe a registered (or built-in) box's health and update its recorded status. */
  async test(id) {
    const builtin = this._builtinBox();
    if (builtin && builtin.id === id) {
      // The built-in box is the container beside this Host; there is no snapshot record to update.
      try {
        const connection = entryToConnection(builtin);
        if (connection.executionUrl) {
          const response = await this.fetch(`${connection.executionUrl.replace(/\/+$/, '')}/health`, {
            headers: {
              ...(connection.token ? { authorization: `Bearer ${connection.token}` } : {}),
              ...(connection.edgeCookie ? { cookie: connection.edgeCookie } : {}),
            },
            signal: AbortSignal.timeout(15_000),
            redirect: 'error',
          });
          const body = await response.json().catch(() => ({}));
          const ok = response.ok && body?.ready !== false;
          return { ok, id, status: ok ? 'running' : 'unavailable', builtin: true, protocol: body?.protocol, services: body?.services };
        }
        return { ok: true, id, status: 'running', builtin: true, host: connection.host, execPort: connection.execPort };
      } catch (error) {
        return { ok: false, id, status: 'unavailable', builtin: true, error: redactBoxSecrets(error?.message ?? 'Built-in box is unreachable') };
      }
    }
    const entry = this._findInternal(id);
    if (!entry) throw notFound(`Box "${id}" not found`);
    if (entry.enabled === false) {
      return { ok: false, id: entry.id, status: 'disabled', error: `Box "${entry.name}" (${entry.id}) is disabled` };
    }
    const secrets = [entry.endpoint?.token, entry.endpoint?.edgeCookie, this.ephemeralCredentials.get(id)?.apiKey].filter(Boolean);
    let ok = false;
    let status = 'unavailable';
    let detail = {};
    let lastError = null;
    try {
      const endpoint = entry.endpoint ?? {};
      if (endpoint.url) {
        const resolvedUrl = this.network ? await this.network.resolve(endpoint.url) : endpoint.url;
        const headers = {
          ...(endpoint.token ? { authorization: `Bearer ${endpoint.token}` } : {}),
          ...(endpoint.edgeCookie ? { cookie: endpoint.edgeCookie } : {}),
        };
        const response = await this.fetch(`${resolvedUrl.replace(/\/+$/, '')}/health`, {
          headers,
          signal: AbortSignal.timeout(15_000),
          redirect: 'error',
        });
        if (response.ok) {
          const body = await response.json().catch(() => ({}));
          ok = body?.protocol === 'rokbot-execution/v1' && body?.ready === true;
          status = ok ? 'running' : 'starting';
          detail = { protocol: body?.protocol ?? null, services: body?.services ?? null };
        } else {
          status = 'unavailable';
          lastError = `HTTP ${response.status}`;
          detail = { httpStatus: response.status };
        }
      } else if (entry.kind === 'local') {
        const host = endpoint.host || '127.0.0.1';
        const port = endpoint.execPort ?? 1337;
        ok = await tcpProbe(host, port, 1500);
        status = ok ? 'running' : 'unavailable';
        detail = { host, execPort: port };
        if (!ok) lastError = `Unable to connect to ${host}:${port}`;
      } else {
        try {
          const provider = await this.createProvider(id);
          const result = await provider.status();
          status = result?.state ?? 'unknown';
          ok = status === 'running';
          detail = { state: status };
        } catch (error) {
          ok = false;
          status = 'unavailable';
          const now = Date.now();
          // The same rule `boxErrorSummary` applies, so the list's wording and this detail never disagree.
          const retryAfterSeconds = parsePositiveSeconds(error?.detail?.retryAfterSeconds);
          const retryAt = retryAfterSeconds !== null ? new Date(now + retryAfterSeconds * 1000).toISOString() : null;
          lastError = redactBoxSecrets(boxErrorSummary(error, { now }), secrets);
          detail = {
            code: error?.code ?? null,
            retryAfterSeconds,
            retryAt,
          };
        }
      }
    } catch (error) {
      ok = false;
      status = 'unavailable';
      lastError = redactBoxSecrets(error?.message ?? 'Box health check failed', secrets);
    }

    await this.store.mutate(state => {
      const target = state.boxes.find(item => item.id === id);
      if (!target) return;
      target.status = target.enabled === false ? 'disabled' : status;
      target.lastCheckedAt = new Date().toISOString();
      if (lastError) target.lastError = lastError;
      else delete target.lastError;
    });

    return {
      ok,
      id: entry.id,
      status,
      ...detail,
      ...(lastError ? { error: lastError } : {}),
      box: this.get(id),
    };
  }

  /** Collect hostnames for all registered boxes (for installHostNetworkBoundary). */
  allowedHosts() {
    const hosts = new Set();
    for (const entry of this.store.value.boxes) {
      if (entry.enabled === false) continue;
      if (entry.endpoint?.host) hosts.add(entry.endpoint.host);
      if (entry.endpoint?.url && !entry.endpoint.url.startsWith('tailcat:')) {
        try { hosts.add(new URL(entry.endpoint.url).hostname); } catch {}
      }
    }
    return [...hosts];
  }

  /** Collect `{ origin, cookie }` pairs for all boxes with edgeCookie (for installHostNetworkBoundary). */
  executionCookies() {
    const cookies = [];
    for (const entry of this.store.value.boxes) {
      if (entry.enabled === false) continue;
      if (entry.endpoint?.url && entry.endpoint?.edgeCookie && !entry.endpoint.url.startsWith('tailcat:')) {
        try {
          cookies.push({ origin: new URL(entry.endpoint.url).origin, cookie: entry.endpoint.edgeCookie });
        } catch {}
      }
    }
    return cookies;
  }
}

export async function loadBoxRegistry(dataDir, options = {}) {
  return await new BoxRegistry(dataDir, options).load();
}

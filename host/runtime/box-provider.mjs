/**
 * Box provider contract.
 *
 * A "box" is the computer the Host executes on. Today it is the sibling container declared in
 * release/compose.yaml, so nothing ever creates or stops it: compose does. A cloud box (Instabox)
 * is a machine outside that deployment, and the Host has to ask for it to be up, keep it, and let
 * it go. This module is the seam: the Host keeps talking the same Exec/window/noVNC protocol, and
 * a provider is responsible only for making the endpoint behind that protocol exist.
 *
 * The default provider (`local`) preserves today's behaviour exactly: the box is managed by
 * compose, health checks still happen where they always did, and every lifecycle verb is refused.
 */

/** @typedef {'running'|'starting'|'suspended'|'stopped'|'unknown'} BoxState */

export const BOX_STATES = Object.freeze(['running', 'starting', 'suspended', 'stopped', 'unknown']);

/** The single state vocabulary a provider maps its own lifecycle words onto. */
export function normalizeBoxState(raw) {
  const value = String(raw ?? '').trim().toLowerCase();
  if (value === 'running' || value === 'ready') return 'running';
  if (value === 'suspended' || value === 'paused' || value === 'sleeping') return 'suspended';
  if (value === 'stopped' || value === 'terminated' || value === 'archived') return 'stopped';
  if (['starting', 'creating', 'resuming', 'restoring', 'pending', 'waking', 'stopping'].includes(value)) return 'starting';
  return 'unknown';
}

export class BoxProviderError extends Error {
  constructor(code, message, { status, retryable = false, cause, detail } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'BoxProviderError';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
    if (detail !== undefined) this.detail = detail;
  }
}

export const BOX_PROVIDER_CODES = Object.freeze({
  API_KEY_MISSING: 'E_INSTABOX_API_KEY_MISSING',
  UNAUTHORIZED: 'E_INSTABOX_UNAUTHORIZED',
  MACHINE_NOT_FOUND: 'E_MACHINE_NOT_FOUND',
  MACHINE_BUSY: 'E_MACHINE_BUSY',
  MACHINE_COOLDOWN: 'E_INSTABOX_MACHINE_COOLDOWN',
  TIMEOUT: 'E_TIMEOUT',
  NETWORK: 'E_NETWORK',
  REMOTE_EXIT: 'E_REMOTE_EXIT',
  IMAGE_PULL: 'E_IMAGE_PULL',
  UNSUPPORTED: 'E_UNSUPPORTED',
  BAD_RESPONSE: 'E_BAD_RESPONSE',
  NO_BOX: 'E_NO_BOX',
  BOX_UNAVAILABLE: 'E_BOX_UNAVAILABLE',
  BOX_NOT_FOUND: 'E_BOX_NOT_FOUND',
  INVALID_CONFIG: 'E_INVALID_CONFIG',
});

/** Replace tokens/cookies/keys before any value can enter a log line, HTTP response, or error message. */
export function redactBoxSecrets(value, secrets = []) {
  let out = String(value ?? '')
    .replace(/\b(ibk|ibp)_[A-Za-z0-9_-]{8,}/g, '$1_<redacted>')
    .replace(/\bBearer\s+[A-Za-z0-9._-]{8,}/gi, 'Bearer <redacted>')
    .replace(/__Host-instabox_port_auth=[^\s;,'"]+/g, '__Host-instabox_port_auth=<redacted>')
    .replace(/\bROKBOT_NODE_TOKEN=[^\s'"]+/g, 'ROKBOT_NODE_TOKEN=<redacted>')
    .replace(/([?&]_token=)[^\s&'"]+/g, '$1<redacted>');
  for (const secret of secrets ?? []) {
    const token = String(secret ?? '');
    if (token.length >= 8) out = out.replaceAll(token, '<redacted>');
  }
  return out;
}

/**
 * A positive number of seconds from a provider's `retryAfterSeconds` (a number or numeric string),
 * or null for anything else. One definition, because `boxErrorSummary` and the registry's structured
 * `detail` must always agree on what counts as a real cooldown.
 */
export function parsePositiveSeconds(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Short Chinese summary of a box provider error for admin box lists and diagnostics. */
export function boxErrorSummary(error, { now = Date.now(), zone = 'Asia/Shanghai' } = {}) {
  const code = error?.code;
  if (code === BOX_PROVIDER_CODES.MACHINE_COOLDOWN) {
    const retryAfterSeconds = parsePositiveSeconds(error?.detail?.retryAfterSeconds ?? error?.retryAfterSeconds);
    if (retryAfterSeconds !== null) {
      const hhmm = new Intl.DateTimeFormat('zh-CN', {
        timeZone: zone,
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).format(new Date(now + retryAfterSeconds * 1000));
      return `Instabox 免费机冷却中，约 ${hhmm} 后可 resume`;
    }
    return 'Instabox 免费机冷却中，请稍后再试';
  }
  if (code === BOX_PROVIDER_CODES.NETWORK) {
    return 'Instabox 连不上：网络或代理不可用（E_NETWORK）';
  }
  if (code === BOX_PROVIDER_CODES.TIMEOUT) {
    return 'Instabox 连接超时（E_TIMEOUT）';
  }
  if (code === BOX_PROVIDER_CODES.MACHINE_BUSY) {
    const detailCode = typeof error?.detail?.code === 'string' && error.detail.code.trim()
      ? error.detail.code.trim()
      : 'operation_conflict';
    return `Instabox 机器忙（${detailCode}）`;
  }
  if (code === BOX_PROVIDER_CODES.UNAUTHORIZED) {
    return 'Instabox 密钥被拒绝（E_INSTABOX_UNAUTHORIZED）';
  }
  const raw = String(error?.message ?? 'Box health check failed').trim() || 'Box health check failed';
  return raw.length > 40 ? raw.slice(0, 40) : raw;
}

function unsupported(verb, kind = 'local') {
  return new BoxProviderError(BOX_PROVIDER_CODES.UNSUPPORTED,
    `The ${kind} box provider does not support ${verb}`);
}

/**
 * The box this deployment has always had: a compose service beside the Host. Every lifecycle
 * mutation is a no-op or a refusal, so enabling the provider layer changes nothing unless a
 * cloud or remote provider is selected explicitly.
 */
export class LocalBoxProvider {
  constructor(env = process.env, config = null) {
    this.env = env ?? process.env;
    this.config = config ?? {};
    const endpoint = this.config.endpoint ?? {};
    this.boxId = this.config.id ?? 'local';
    this.name = this.config.name ?? 'Local box';
    this.url = String(endpoint.url ?? this.config.url ?? '').trim().replace(/\/+$/, '');
    this.host = String(
      endpoint.host ??
      this.config.host ??
      (this.url ? new URL(this.url).hostname : '') ??
      '',
    ).trim() || (this.env.ROKBOT_BOX_HOST ?? this.env.GROKBOT_BOX_HOST ?? '').trim();
    this.execPort = Number(endpoint.execPort ?? this.config.execPort ?? this.env.ROKBOT_BOX_EXEC_PORT ?? 1337);
    this.windowPort = Number(endpoint.windowPort ?? this.config.windowPort ?? 1339);
    this.vncPort = Number(endpoint.vncPort ?? this.config.vncPort ?? 6081);
    this.token = String(endpoint.token ?? this.config.token ?? this.env.ROKBOT_BOX_TOKEN ?? this.env.GROKBOT_BOX_TOKEN ?? 'local').trim();
  }
  id() { return this.boxId; }
  describe() {
    return {
      kind: 'local',
      host: this.host || null,
      execPort: this.execPort,
      ...(this.url ? { url: this.url } : {}),
    };
  }
  connectionConfig() {
    return {
      kind: 'local',
      host: this.host || '127.0.0.1',
      execPort: this.execPort,
      windowPort: this.windowPort,
      vncPort: this.vncPort,
      executionUrl: this.url || null,
      token: this.token || 'local',
      edgeCookie: '',
      hasDesktop: this.config.hasDesktop !== false,
    };
  }
  async status() { return { state: this.host ? 'running' : 'unknown', endpoint: this.url || null }; }
  async ensureRunning() {
    return {
      state: this.host ? 'running' : 'unknown',
      endpoint: this.url || null,
      boxToken: this.token || this.env.ROKBOT_BOX_TOKEN || null,
      managed: 'compose',
    };
  }
  async ensureBox() { throw unsupported('ensureBox', 'local'); }
  async exec() { throw unsupported('exec', 'local'); }
  async suspend() { throw unsupported('suspend', 'local'); }
  async destroy() { throw unsupported('destroy', 'local'); }
  async close() {}
}

/**
 * Remote execution-node box provider (reachable over RokBot execution gateway HTTP/HTTPS + optional edge cookie).
 */
export class RemoteBoxProvider {
  constructor(config = {}, { fetchImpl = globalThis.fetch } = {}) {
    const endpoint = config.endpoint ?? {};
    this.boxId = config.id ?? 'remote';
    this.name = config.name ?? 'Remote box';
    this.url = String(endpoint.url ?? config.url ?? '').trim().replace(/\/+$/, '');
    this.token = String(endpoint.token ?? config.token ?? '').trim();
    this.edgeCookie = String(endpoint.edgeCookie ?? config.edgeCookie ?? '').trim();
    this.privateNetwork = Boolean(endpoint.privateNetwork ?? config.privateNetwork ?? false);
    this.hasDesktop = config.hasDesktop !== false;
    this.fetch = fetchImpl;
  }
  id() { return this.boxId; }
  describe() {
    return {
      kind: 'remote',
      url: this.url || null,
      privateNetwork: this.privateNetwork,
      hasToken: Boolean(this.token),
      hasEdgeCookie: Boolean(this.edgeCookie),
    };
  }
  connectionConfig() {
    if (!this.url) {
      throw new BoxProviderError(BOX_PROVIDER_CODES.INVALID_CONFIG, `Remote box "${this.name}" (${this.boxId}) has no endpoint URL`);
    }
    const parsed = new URL(this.url);
    return {
      kind: 'remote',
      host: parsed.hostname,
      execPort: Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80)),
      windowPort: 1339,
      vncPort: 6081,
      executionUrl: this.url,
      token: this.token,
      edgeCookie: this.edgeCookie,
      privateNetwork: this.privateNetwork,
      hasDesktop: this.hasDesktop,
    };
  }
  authHeaders() {
    return {
      ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
      ...(this.edgeCookie ? { cookie: this.edgeCookie } : {}),
    };
  }
  async status(signal) {
    if (!this.url) return { state: 'unknown', endpoint: null };
    try {
      const response = await this.fetch(`${this.url}/health`, {
        headers: this.authHeaders(),
        signal: signal ?? AbortSignal.timeout(10_000),
        redirect: 'error',
      });
      if (!response.ok) return { state: 'stopped', endpoint: this.url, httpStatus: response.status };
      const body = await response.json().catch(() => ({}));
      const ready = body?.protocol === 'rokbot-execution/v1' && body?.ready === true;
      return { state: ready ? 'running' : 'starting', endpoint: this.url, services: body?.services ?? null };
    } catch {
      return { state: 'stopped', endpoint: this.url };
    }
  }
  async ensureRunning({ signal } = {}) {
    const current = await this.status(signal);
    return { ...current, managed: 'remote' };
  }
  async ensureBox() { throw unsupported('ensureBox', 'remote'); }
  async exec() { throw unsupported('exec', 'remote'); }
  async suspend() { throw unsupported('suspend', 'remote'); }
  async destroy() { throw unsupported('destroy', 'remote'); }
  async close() {}
}

/**
 * Pluggable box provider registry. Adding a new box backend only requires calling
 * `registerBoxProviderKind(kind, factory)` — Host main flow never needs to change.
 */
const providerFactories = new Map();

function normalizeKind(kind) {
  return String(kind ?? '').trim().toLowerCase();
}

export function registerBoxProviderKind(kind, factory, { overwrite = false } = {}) {
  const normalized = normalizeKind(kind);
  if (!normalized || !/^[a-z][a-z0-9_-]{0,31}$/.test(normalized)) {
    throw new BoxProviderError(BOX_PROVIDER_CODES.INVALID_CONFIG, `Invalid box provider kind: ${kind}`);
  }
  if (typeof factory !== 'function') {
    throw new BoxProviderError(BOX_PROVIDER_CODES.INVALID_CONFIG, `Box provider factory for "${normalized}" must be a function`);
  }
  if (!overwrite && providerFactories.has(normalized)) {
    throw new BoxProviderError(BOX_PROVIDER_CODES.INVALID_CONFIG, `Box provider kind "${normalized}" is already registered`);
  }
  providerFactories.set(normalized, factory);
  return normalized;
}

export function unregisterBoxProviderKind(kind) {
  const normalized = normalizeKind(kind);
  return providerFactories.delete(normalized);
}

export function getBoxProviderFactory(kind) {
  return providerFactories.get(normalizeKind(kind)) ?? null;
}

export function listBoxProviderKinds() {
  return [...providerFactories.keys()].sort();
}

// Built-in providers registered through the exact same pluggable interface as third-party backends.
registerBoxProviderKind('local', ({ env = process.env, entry = null } = {}) => new LocalBoxProvider(env, entry));
registerBoxProviderKind('remote', ({ entry = null, deps = {} } = {}) => new RemoteBoxProvider(entry ?? {}, deps));
registerBoxProviderKind('instabox', ({ env = process.env, entry = null, deps = {}, credentials = null } = {}) => {
  const mergedEnv = {
    ...env,
    ...(entry?.providerConfig?.machineId ? { INSTABOX_MACHINE_ID: String(entry.providerConfig.machineId) } : {}),
    ...(entry?.providerConfig?.gatewayPort ? { INSTABOX_GATEWAY_PORT: String(entry.providerConfig.gatewayPort) } : {}),
    ...(entry?.providerConfig?.baseUrl ? { INSTABOX_BASE_URL: String(entry.providerConfig.baseUrl) } : {}),
    ...(credentials?.apiKey ? { INSTABOX_API_KEY: String(credentials.apiKey) } : {}),
  };
  if (deps.instabox) return deps.instabox(mergedEnv, entry);
  // If an Instabox entry already has a published execution gateway endpoint and no API key is in env,
  // allow routing through its execution gateway without requiring INSTABOX_API_KEY at runtime.
  if (entry?.endpoint?.url && !String(mergedEnv.INSTABOX_API_KEY ?? '').trim()) {
    return new RemoteBoxProvider(entry, deps);
  }
  // Imported lazily so a deployment that never selects Instabox does not load its module.
  return import('./instabox-provider.mjs').then(module => module.createInstaboxProvider(mergedEnv));
});

/**
 * Instantiate the provider for a registered BoxRegistry entry.
 * Unknown kinds fail closed instead of silently falling back to local.
 */
export function createBoxProviderForEntry(entry, { env = process.env, deps = {}, credentials = null } = {}) {
  const rawKind = normalizeKind(entry?.kind);
  const kind = rawKind === 'compose' ? 'local' : rawKind;
  const factory = getBoxProviderFactory(kind);
  if (!factory) {
    throw new BoxProviderError(BOX_PROVIDER_CODES.UNSUPPORTED, `Unknown box provider kind: ${entry?.kind ?? ''}`);
  }
  return factory({ env, entry, deps, credentials });
}

/**
 * Pick the default provider the deployment asks for (backward compatible with ROKBOT_BOX_PROVIDER).
 * Unknown values fail closed instead of silently falling back to the local box, because a typo must
 * not quietly run someone's work on the wrong machine.
 */
export function createBoxProvider(env = process.env, deps = {}) {
  const requested = normalizeKind(env.ROKBOT_BOX_PROVIDER ?? env.GROKBOT_BOX_PROVIDER ?? 'local');
  const kind = requested === '' || requested === 'compose' ? 'local' : requested;
  const factory = getBoxProviderFactory(kind);
  if (!factory) {
    throw new BoxProviderError(BOX_PROVIDER_CODES.UNSUPPORTED, `Unknown ROKBOT_BOX_PROVIDER: ${requested}`);
  }
  return factory({ env, entry: null, deps });
}

/** Resolve to the provider either way: a sync local provider or a lazily imported cloud one. */
export async function resolveBoxProvider(env = process.env, deps = {}) {
  return await createBoxProvider(env, deps);
}

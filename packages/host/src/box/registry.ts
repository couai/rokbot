import { randomBytes } from 'node:crypto';
import type { BoxMode } from '@rokbot/protocol';
import { HttpError } from '../util/http.js';

export type RegisteredBoxKind = 'local' | 'remote' | 'instabox';
export type RegisteredBoxStatus =
  | 'running'
  | 'starting'
  | 'suspended'
  | 'stopped'
  | 'disabled'
  | 'unavailable'
  | 'unknown';
export type TenantBoxPolicyMode = 'shared' | 'per-user' | 'advanced';
export type BoxQuotaPresetId = 'standard' | 'high';

export const BOX_QUOTA_PRESETS: Record<
  BoxQuotaPresetId,
  { id: BoxQuotaPresetId; label: string; cpus: number; memoryMb: number }
> = {
  standard: { id: 'standard', label: '2核 4G', cpus: 2, memoryMb: 4096 },
  high: { id: 'high', label: '4核 8G', cpus: 4, memoryMb: 8192 },
};

export const RESERVED_BOX_IDS = new Set(['default', 'none', 'host']);
export const REGISTERED_BOX_KINDS: readonly RegisteredBoxKind[] = ['local', 'remote', 'instabox'];
export const REGISTERED_BOX_STATUSES: readonly RegisteredBoxStatus[] = [
  'running',
  'starting',
  'suspended',
  'stopped',
  'disabled',
  'unavailable',
  'unknown',
];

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

export interface RegisteredBoxEndpoint {
  url?: string;
  execUrl?: string;
  windowUrl?: string;
  vncUrl?: string;
  desktopVncUrl?: string;
  host?: string;
  execPort?: number;
  windowPort?: number;
  vncPort?: number;
  desktopVncPort?: number;
  privateNetwork?: boolean;
  token?: string;
  edgeCookie?: string;
}

export interface PublicRegisteredBoxEndpoint {
  url?: string;
  execUrl?: string;
  windowUrl?: string;
  vncUrl?: string;
  desktopVncUrl?: string;
  host?: string;
  execPort?: number;
  windowPort?: number;
  vncPort?: number;
  desktopVncPort?: number;
  privateNetwork: boolean;
  hasToken: boolean;
  hasEdgeCookie: boolean;
}

export interface RegisteredBoxRecord {
  id: string;
  name: string;
  kind: RegisteredBoxKind;
  builtin?: boolean;
  enabled: boolean;
  isDefault: boolean;
  hasDesktop: boolean;
  status: RegisteredBoxStatus;
  endpoint: RegisteredBoxEndpoint;
  providerConfig?: Record<string, unknown>;
  createdAtMs: number;
  updatedAtMs: number;
  lastCheckedAtMs?: number;
  lastError?: string | null;
}

export interface PublicRegisteredBoxRecord {
  id: string;
  name: string;
  kind: RegisteredBoxKind;
  builtin: boolean;
  enabled: boolean;
  isDefault: boolean;
  hasDesktop: boolean;
  status: RegisteredBoxStatus;
  endpoint: PublicRegisteredBoxEndpoint;
  providerConfig: Record<string, unknown>;
  hasToken: boolean;
  hasEdgeCookie: boolean;
  createdAtMs: number;
  updatedAtMs: number;
  lastCheckedAtMs?: number;
  lastError?: string | null;
}

export interface UserBoxConfig {
  executionBoxId?: string;
  preset: BoxQuotaPresetId;
  idleStopMinutes: number;
  enabled: boolean;
  dedicatedHost?: string | null;
  updatedAtMs: number;
}

export interface TenantBoxPerUserOverride {
  preset?: BoxQuotaPresetId;
  dedicatedHost?: string;
  executionBoxId?: string;
}

export interface TenantBoxPolicy {
  mode: TenantBoxPolicyMode;
  shared: {
    image: string;
    cpuLimit: number;
    memoryMb: number;
    idleStopMinutes: number;
  };
  perUser: {
    defaultPreset: BoxQuotaPresetId;
    maxRunning: number;
  };
  advanced: {
    provider: 'local-docker' | 'external';
    externalUrl: string | null;
    pool: {
      maxContainers: number;
      defaultPreset: BoxQuotaPresetId;
    };
    perUserOverrides: Record<string, TenantBoxPerUserOverride>;
  };
}

export interface BoxRegistryState {
  boxes: RegisteredBoxRecord[];
  botBindings: Record<string, string>;
  botWorkspaceDirs: Record<string, string>;
  /** Per-bot extra folders allowed in addition to the bot workspaceDir. */
  botAllowedRoots: Record<string, string[]>;
  userBoxes: Record<string, UserBoxConfig>;
  tenantBoxPolicy: TenantBoxPolicy;
}

export interface DerivedBoxEndpoint {
  execBaseUrl: string;
  windowBaseUrl: string;
  vncBaseUrl?: string;
  desktopVncBaseUrl?: string;
  token: string;
  edgeCookie?: string;
}

/** Replace tokens/cookies/keys before any value enters logs, DB errors, or HTTP responses. */
export function redactBoxSecrets(value: unknown, secrets: Array<string | undefined | null> = []): string {
  let out = String(value ?? '')
    .replace(/\b(ibk|ibp)_[A-Za-z0-9_-]{8,}/g, '$1_<redacted>')
    .replace(/\bBearer\s+[A-Za-z0-9._-]{8,}/gi, 'Bearer <redacted>')
    .replace(/__Host-instabox_port_auth=[^\s;,'"]+/g, '__Host-instabox_port_auth=<redacted>')
    .replace(/\bROKBOT_NODE_TOKEN=[^\s'"]+/g, 'ROKBOT_NODE_TOKEN=<redacted>')
    .replace(/([?&]_token=)[^\s&'"]+/g, '$1<redacted>');
  for (const secret of secrets) {
    const token = String(secret ?? '');
    if (token.length >= 8) {
      out = out.split(token).join('<redacted>');
    }
  }
  return out;
}

/** Recursively forbid persisting Instabox API keys (`ibk_...` or `apiKey`/`api_key` fields). */
export function assertNoPersistedApiKey(value: unknown, fieldPath = 'config'): void {
  if (value === null || value === undefined) return;
  if (typeof value === 'string') {
    if (/\bibk_[A-Za-z0-9_-]{8,}/.test(value)) {
      throw new HttpError(400, `API keys (ibk_...) must never be persisted in ${fieldPath}`);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertNoPersistedApiKey(value[i], `${fieldPath}[${i}]`);
    }
    return;
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const lk = k.toLowerCase();
      if (lk === 'apikey' || lk === 'api_key') {
        throw new HttpError(400, `API key field "${k}" must never be persisted in ${fieldPath}`);
      }
      assertNoPersistedApiKey(v, `${fieldPath}.${k}`);
    }
  }
}

export function redactProviderConfig(value: unknown, secrets: string[] = []): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactBoxSecrets(value, secrets);
  if (Array.isArray(value)) return value.map((item) => redactProviderConfig(item, secrets));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEYS.has(k)) continue;
      out[k] = redactProviderConfig(v, secrets);
    }
    return out;
  }
  return value;
}

export function publicBoxRecord(entry: RegisteredBoxRecord): PublicRegisteredBoxRecord {
  const ep = entry.endpoint ?? {};
  const secrets = [ep.token, ep.edgeCookie].filter((s): s is string => Boolean(s));
  const publicEndpoint: PublicRegisteredBoxEndpoint = {
    ...(ep.url ? { url: redactBoxSecrets(ep.url, secrets) } : {}),
    ...(ep.execUrl ? { execUrl: redactBoxSecrets(ep.execUrl, secrets) } : {}),
    ...(ep.windowUrl ? { windowUrl: redactBoxSecrets(ep.windowUrl, secrets) } : {}),
    ...(ep.vncUrl ? { vncUrl: redactBoxSecrets(ep.vncUrl, secrets) } : {}),
    ...(ep.desktopVncUrl ? { desktopVncUrl: redactBoxSecrets(ep.desktopVncUrl, secrets) } : {}),
    ...(ep.host ? { host: redactBoxSecrets(ep.host, secrets) } : {}),
    ...(ep.execPort !== undefined ? { execPort: ep.execPort } : {}),
    ...(ep.windowPort !== undefined ? { windowPort: ep.windowPort } : {}),
    ...(ep.vncPort !== undefined ? { vncPort: ep.vncPort } : {}),
    ...(ep.desktopVncPort !== undefined ? { desktopVncPort: ep.desktopVncPort } : {}),
    privateNetwork: Boolean(ep.privateNetwork),
    hasToken: Boolean(ep.token),
    hasEdgeCookie: Boolean(ep.edgeCookie),
  };
  return {
    id: entry.id,
    name: redactBoxSecrets(entry.name, secrets),
    kind: entry.kind,
    builtin: entry.builtin === true,
    enabled: entry.enabled !== false,
    isDefault: entry.isDefault === true,
    hasDesktop: entry.hasDesktop !== false,
    status: entry.enabled === false ? 'disabled' : (entry.status ?? 'unknown'),
    endpoint: publicEndpoint,
    providerConfig: (redactProviderConfig(entry.providerConfig ?? {}, secrets) as Record<string, unknown>) ?? {},
    hasToken: Boolean(ep.token),
    hasEdgeCookie: Boolean(ep.edgeCookie),
    createdAtMs: entry.createdAtMs,
    updatedAtMs: entry.updatedAtMs,
    ...(entry.lastCheckedAtMs !== undefined ? { lastCheckedAtMs: entry.lastCheckedAtMs } : {}),
    ...(entry.lastError ? { lastError: redactBoxSecrets(entry.lastError, secrets) } : {}),
  };
}

export function isLocalHostUrl(rawUrl: string | undefined | null): boolean {
  const s = String(rawUrl ?? '').trim();
  if (!s) return false;
  try {
    const u = new URL(s);
    const h = u.hostname.toLowerCase();
    return (
      h === 'box-native' ||
      h === 'box' ||
      h === 'rokbot-box' ||
      h === 'rokbot-box-native' ||
      h === 'localhost' ||
      h === '127.0.0.1' ||
      h === '::1' ||
      h === '[::1]' ||
      h === 'host.docker.internal'
    );
  } catch {
    return false;
  }
}

export function validateBoxId(raw: unknown, opts: { allowReserved?: boolean } = {}): string {
  const value = String(raw ?? '').trim();
  if (!value || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value)) {
    throw new HttpError(400, 'Box ID must be 1-64 letters, digits, dots, underscores, or hyphens');
  }
  if (!opts.allowReserved && RESERVED_BOX_IDS.has(value.toLowerCase())) {
    throw new HttpError(400, `Box ID "${value}" is reserved`);
  }
  return value;
}

export function validateBotId(raw: unknown): string {
  const value = String(raw ?? '').trim();
  if (!value || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value) || value.includes('..')) {
    throw new HttpError(400, 'Invalid bot ID');
  }
  return value;
}

export function slugifyBoxId(name: string, kind: RegisteredBoxKind): string {
  const base =
    String(name || kind || 'box')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || kind;
  return `${base}-${randomBytes(3).toString('hex')}`;
}

export function validateEdgeCookie(raw: unknown): string {
  const cookie = String(raw ?? '').trim();
  if (!cookie) return '';
  if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}=[^;\r\n\0\s]{1,512}$/.test(cookie)) {
    throw new HttpError(400, 'Box edgeCookie must be a single name=value pair');
  }
  return cookie;
}

function validateHttpUrl(raw: unknown, label: string, allowEmpty = true): string {
  const value = String(raw ?? '').trim().replace(/\/+$/, '');
  if (!value) {
    if (allowEmpty) return '';
    throw new HttpError(400, `${label} is required`);
  }
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    throw new HttpError(400, `Invalid ${label}`);
  }
  if (
    (u.protocol !== 'http:' && u.protocol !== 'https:') ||
    u.username ||
    u.password ||
    u.hash
  ) {
    throw new HttpError(400, `Invalid ${label} (must be http/https without credentials)`);
  }
  return u.href.replace(/\/+$/, '');
}

function validatePort(raw: unknown, fallback: number, label: string): number {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new HttpError(400, `Invalid ${label}`);
  }
  return n;
}

export function validateBoxKind(raw: unknown): RegisteredBoxKind {
  const k = String(raw ?? '').trim().toLowerCase();
  if (k === 'local' || k === 'compose' || k === 'builtin') return 'local';
  if (k === 'remote') return 'remote';
  if (k === 'instabox') return 'instabox';
  throw new HttpError(400, `Unsupported box kind "${raw}" (expected local, remote, or instabox)`);
}

export function validateBoxEndpoint(
  kind: RegisteredBoxKind,
  input: Record<string, unknown> | undefined,
  prev: RegisteredBoxEndpoint = {},
): RegisteredBoxEndpoint {
  const src = input && typeof input === 'object' ? input : {};
  assertNoPersistedApiKey(src, 'endpoint');

  const url =
    src.url !== undefined ? validateHttpUrl(src.url, 'endpoint.url') : (prev.url ?? '');
  const execUrl =
    src.execUrl !== undefined
      ? validateHttpUrl(src.execUrl, 'endpoint.execUrl')
      : (prev.execUrl ?? '');
  const windowUrl =
    src.windowUrl !== undefined
      ? validateHttpUrl(src.windowUrl, 'endpoint.windowUrl')
      : (prev.windowUrl ?? '');
  const vncUrl =
    src.vncUrl !== undefined
      ? validateHttpUrl(src.vncUrl, 'endpoint.vncUrl')
      : (prev.vncUrl ?? '');
  const desktopVncUrl =
    src.desktopVncUrl !== undefined
      ? validateHttpUrl(src.desktopVncUrl, 'endpoint.desktopVncUrl')
      : (prev.desktopVncUrl ?? '');

  const primaryUrl = execUrl || url;
  const urlChanged =
    (src.url !== undefined && url !== (prev.url ?? '')) ||
    (src.execUrl !== undefined && execUrl !== (prev.execUrl ?? ''));

  let host = src.host !== undefined ? String(src.host ?? '').trim() : (prev.host ?? '');
  if (!host && primaryUrl) {
    try {
      host = new URL(primaryUrl).hostname;
    } catch {
      // ignore
    }
  }
  if (host && !/^[A-Za-z0-9._-]+$/.test(host) && !/^\[[0-9a-f:]+\]$/i.test(host)) {
    throw new HttpError(400, 'Invalid endpoint.host');
  }

  const execPort = validatePort(src.execPort ?? prev.execPort, 1337, 'endpoint.execPort');
  const windowPort = validatePort(src.windowPort ?? prev.windowPort, 1339, 'endpoint.windowPort');
  const vncPort = validatePort(src.vncPort ?? prev.vncPort, 6081, 'endpoint.vncPort');
  const desktopVncPort = validatePort(
    src.desktopVncPort ?? prev.desktopVncPort,
    6080,
    'endpoint.desktopVncPort',
  );

  const privateNetwork = Boolean(
    src.privateNetwork ??
      prev.privateNetwork ??
      (kind === 'local' || isLocalHostUrl(primaryUrl)),
  );

  const rawToken = typeof src.token === 'string' ? src.token.trim() : '';
  const clearToken = src.clearToken === true;
  const keepToken = rawToken === '' || rawToken === '••••••••';
  const token = clearToken
    ? ''
    : keepToken
      ? urlChanged && !rawToken
        ? ''
        : (prev.token ?? '')
      : rawToken;

  const rawCookie = typeof src.edgeCookie === 'string' ? src.edgeCookie.trim() : '';
  const clearCookie = src.clearEdgeCookie === true;
  const keepCookie = rawCookie === '' || rawCookie === '••••••••';
  const edgeCookie = clearCookie
    ? ''
    : keepCookie
      ? urlChanged && !rawCookie
        ? ''
        : (prev.edgeCookie ?? '')
      : validateEdgeCookie(rawCookie);

  if ((kind === 'remote' || kind === 'instabox') && !primaryUrl) {
    throw new HttpError(400, `Box of kind "${kind}" requires endpoint.url or endpoint.execUrl`);
  }
  if (kind === 'local' && !primaryUrl && !host) {
    host = '127.0.0.1';
  }

  return {
    ...(url ? { url } : {}),
    ...(execUrl ? { execUrl } : {}),
    ...(windowUrl ? { windowUrl } : {}),
    ...(vncUrl ? { vncUrl } : {}),
    ...(desktopVncUrl ? { desktopVncUrl } : {}),
    ...(host ? { host } : {}),
    execPort,
    windowPort,
    vncPort,
    desktopVncPort,
    privateNetwork,
    ...(token ? { token } : {}),
    ...(edgeCookie ? { edgeCookie } : {}),
  };
}

export function deriveEndpointsFromBox(
  entry: RegisteredBoxRecord,
  fallbackToken = '',
): DerivedBoxEndpoint | null {
  const ep = entry.endpoint ?? {};
  const rawBase = (ep.execUrl || ep.url || '').trim().replace(/\/+$/, '');
  const execBaseUrl =
    rawBase || (ep.host ? `http://${ep.host}:${ep.execPort ?? 1337}` : '');
  if (!execBaseUrl) return null;

  const isSinglePortGateway = Boolean(
    ep.url &&
      !ep.execUrl &&
      !/:1337(\/|$)/.test(ep.url) &&
      !(entry.kind !== 'instabox' && /:13370(\/|$)/.test(ep.url)),
  );
  const replacePort = (baseUrl: string, port: number): string => {
    try {
      const u = new URL(baseUrl);
      u.port = String(port);
      return u.toString().replace(/\/+$/, '');
    } catch {
      return baseUrl;
    }
  };
  const derivedWindow =
    ep.windowUrl ||
    (isSinglePortGateway
      ? ep.url!.replace(/\/+$/, '')
      : ep.windowPort
        ? replacePort(execBaseUrl, ep.windowPort)
        : /:1337(\/|$)/.test(execBaseUrl)
          ? execBaseUrl.replace(/:1337(\/|$)/, ':1339$1')
          : /:13370(\/|$)/.test(execBaseUrl)
            ? execBaseUrl.replace(/:13370(\/|$)/, ':13390$1')
            : execBaseUrl);

  const derivedVnc =
    ep.vncUrl ||
    (isSinglePortGateway
      ? `${ep.url!.replace(/\/+$/, '')}/vnc/fork`
      : ep.vncPort
        ? replacePort(execBaseUrl, ep.vncPort)
        : /:1337(\/|$)/.test(execBaseUrl)
          ? execBaseUrl.replace(/:1337(\/|$)/, ':6081$1')
          : /:13370(\/|$)/.test(execBaseUrl)
            ? execBaseUrl.replace(/:13370(\/|$)/, ':16081$1')
            : '');

  const derivedDesktopVnc =
    ep.desktopVncUrl ||
    (isSinglePortGateway
      ? `${ep.url!.replace(/\/+$/, '')}/vnc/desktop`
      : ep.vncUrl
        ? ''
        : ep.desktopVncPort
          ? replacePort(execBaseUrl, ep.desktopVncPort)
          : /:1337(\/|$)/.test(execBaseUrl)
            ? execBaseUrl.replace(/:1337(\/|$)/, ':6080$1')
            : /:13370(\/|$)/.test(execBaseUrl)
              ? execBaseUrl.replace(/:13370(\/|$)/, ':16080$1')
              : '');

  return {
    execBaseUrl,
    windowBaseUrl: derivedWindow,
    ...(derivedVnc ? { vncBaseUrl: derivedVnc } : {}),
    ...(derivedDesktopVnc ? { desktopVncBaseUrl: derivedDesktopVnc } : {}),
    token: ep.token || fallbackToken || '',
    ...(ep.edgeCookie ? { edgeCookie: ep.edgeCookie } : {}),
  };
}

export function defaultTenantBoxPolicy(): TenantBoxPolicy {
  return {
    mode: 'shared',
    shared: {
      image: process.env.ROKBOT_BOX_IMAGE || 'rokbot/box-native:local',
      cpuLimit: 4,
      memoryMb: 8192,
      idleStopMinutes: 60,
    },
    perUser: {
      defaultPreset: 'standard',
      maxRunning: 8,
    },
    advanced: {
      provider: 'local-docker',
      externalUrl: null,
      pool: {
        maxContainers: 8,
        defaultPreset: 'standard',
      },
      perUserOverrides: {},
    },
  };
}

export function normalizeTenantBoxPolicy(raw: unknown): TenantBoxPolicy {
  const def = defaultTenantBoxPolicy();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return def;
  const o = raw as Record<string, unknown>;
  const mode: TenantBoxPolicyMode =
    o.mode === 'shared' || o.mode === 'per-user' || o.mode === 'advanced' ? o.mode : def.mode;

  const sh = o.shared && typeof o.shared === 'object' ? (o.shared as Record<string, unknown>) : {};
  const pu = o.perUser && typeof o.perUser === 'object' ? (o.perUser as Record<string, unknown>) : {};
  const adv = o.advanced && typeof o.advanced === 'object' ? (o.advanced as Record<string, unknown>) : {};
  const pool = adv.pool && typeof adv.pool === 'object' ? (adv.pool as Record<string, unknown>) : {};

  const num = (v: unknown, min: number, max: number, fallback: number): number => {
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  };
  const presetOf = (v: unknown, fallback: BoxQuotaPresetId): BoxQuotaPresetId =>
    v === 'high' || v === 'standard' ? v : fallback;

  const perUserOverrides: Record<string, TenantBoxPerUserOverride> = {};
  if (adv.perUserOverrides && typeof adv.perUserOverrides === 'object' && !Array.isArray(adv.perUserOverrides)) {
    for (const [uid, val] of Object.entries(adv.perUserOverrides as Record<string, unknown>)) {
      if (!uid.trim()) continue;
      if (val === 'standard' || val === 'high') {
        perUserOverrides[uid] = { preset: val };
      } else if (val && typeof val === 'object' && !Array.isArray(val)) {
        const entry = val as Record<string, unknown>;
        const out: TenantBoxPerUserOverride = {};
        if (entry.preset === 'standard' || entry.preset === 'high') out.preset = entry.preset;
        if (typeof entry.dedicatedHost === 'string' && entry.dedicatedHost.trim()) {
          out.dedicatedHost = entry.dedicatedHost.trim().replace(/\/+$/, '');
        }
        if (typeof entry.executionBoxId === 'string' && entry.executionBoxId.trim()) {
          out.executionBoxId = entry.executionBoxId.trim();
        }
        if (Object.keys(out).length > 0) perUserOverrides[uid] = out;
      }
    }
  }

  return {
    mode,
    shared: {
      image: typeof sh.image === 'string' && sh.image.trim() ? sh.image.trim() : def.shared.image,
      cpuLimit: num(sh.cpuLimit, 0.5, 64, def.shared.cpuLimit),
      memoryMb: Math.round(num(sh.memoryMb, 512, 131072, def.shared.memoryMb)),
      idleStopMinutes: Math.round(num(sh.idleStopMinutes, 5, 1440, def.shared.idleStopMinutes)),
    },
    perUser: {
      defaultPreset: presetOf(pu.defaultPreset, def.perUser.defaultPreset),
      maxRunning: Math.round(num(pu.maxRunning, 1, 256, def.perUser.maxRunning)),
    },
    advanced: {
      provider: adv.provider === 'external' ? 'external' : 'local-docker',
      externalUrl:
        typeof adv.externalUrl === 'string' && adv.externalUrl.trim()
          ? validateHttpUrl(adv.externalUrl, 'advanced.externalUrl')
          : null,
      pool: {
        maxContainers: Math.round(num(pool.maxContainers, 1, 256, def.advanced.pool.maxContainers)),
        defaultPreset: presetOf(pool.defaultPreset, def.advanced.pool.defaultPreset),
      },
      perUserOverrides,
    },
  };
}

export function validateTenantBoxPolicy(
  patch: unknown,
  current: TenantBoxPolicy,
): TenantBoxPolicy {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new HttpError(400, 'Invalid tenant box policy payload');
  }
  assertNoPersistedApiKey(patch, 'tenantBoxPolicy');
  const p = patch as Record<string, unknown>;
  if (
    p.mode !== undefined &&
    p.mode !== 'shared' &&
    p.mode !== 'per-user' &&
    p.mode !== 'advanced'
  ) {
    throw new HttpError(400, 'Tenant box policy mode must be shared, per-user, or advanced');
  }
  const merged = {
    mode: p.mode ?? current.mode,
    shared: {
      ...current.shared,
      ...(p.shared && typeof p.shared === 'object' ? (p.shared as Record<string, unknown>) : {}),
    },
    perUser: {
      ...current.perUser,
      ...(p.perUser && typeof p.perUser === 'object' ? (p.perUser as Record<string, unknown>) : {}),
    },
    advanced: {
      ...current.advanced,
      ...(p.advanced && typeof p.advanced === 'object' ? (p.advanced as Record<string, unknown>) : {}),
      pool: {
        ...current.advanced.pool,
        ...(p.advanced &&
        typeof p.advanced === 'object' &&
        (p.advanced as Record<string, unknown>).pool &&
        typeof (p.advanced as Record<string, unknown>).pool === 'object'
          ? ((p.advanced as Record<string, unknown>).pool as Record<string, unknown>)
          : {}),
      },
      perUserOverrides:
        p.advanced &&
        typeof p.advanced === 'object' &&
        (p.advanced as Record<string, unknown>).perUserOverrides !== undefined
          ? (p.advanced as Record<string, unknown>).perUserOverrides
          : current.advanced.perUserOverrides,
    },
  };
  return normalizeTenantBoxPolicy(merged);
}

export function validateUserBoxConfig(
  patch: Record<string, unknown>,
  previous?: UserBoxConfig | null,
  defaultPreset: BoxQuotaPresetId = 'standard',
): UserBoxConfig {
  assertNoPersistedApiKey(patch, 'userBoxConfig');
  const base: UserBoxConfig = previous ?? {
    preset: defaultPreset,
    idleStopMinutes: 30,
    enabled: true,
    dedicatedHost: null,
    updatedAtMs: Date.now(),
  };

  let executionBoxId = base.executionBoxId;
  if (patch.executionBoxId !== undefined) {
    const raw = String(patch.executionBoxId ?? '').trim();
    if (!raw || raw.toLowerCase() === 'default') {
      executionBoxId = undefined;
    } else if (raw.toLowerCase() === 'none') {
      executionBoxId = 'none';
    } else if (raw.toLowerCase() === 'host') {
      executionBoxId = 'host';
    } else {
      executionBoxId = validateBoxId(raw);
    }
  }

  let preset: BoxQuotaPresetId = base.preset;
  if (patch.preset !== undefined) {
    if (patch.preset !== 'standard' && patch.preset !== 'high') {
      throw new HttpError(400, 'Box quota preset must be standard or high');
    }
    preset = patch.preset;
  }

  let idleStopMinutes = base.idleStopMinutes;
  if (patch.idleStopMinutes !== undefined) {
    const mins = Number(patch.idleStopMinutes);
    if (!Number.isInteger(mins) || mins < 5 || mins > 1440) {
      throw new HttpError(400, 'idleStopMinutes must be an integer between 5 and 1440');
    }
    idleStopMinutes = mins;
  }

  let enabled = base.enabled;
  if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== 'boolean') {
      throw new HttpError(400, 'enabled must be a boolean');
    }
    enabled = patch.enabled;
  }

  let dedicatedHost: string | null = base.dedicatedHost ?? null;
  if (patch.dedicatedHost !== undefined) {
    const cleaned = validateHttpUrl(patch.dedicatedHost, 'dedicatedHost', true);
    dedicatedHost = cleaned || null;
  }

  return {
    ...(executionBoxId ? { executionBoxId } : {}),
    preset,
    idleStopMinutes,
    enabled,
    dedicatedHost,
    updatedAtMs: Date.now(),
  };
}

export function normalizeBoxRegistryState(raw: unknown): BoxRegistryState {
  const empty: BoxRegistryState = {
    boxes: [],
    botBindings: {},
    botWorkspaceDirs: {},
    botAllowedRoots: {},
    userBoxes: {},
    tenantBoxPolicy: defaultTenantBoxPolicy(),
  };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return empty;
  const o = raw as Record<string, unknown>;
  const boxes = Array.isArray(o.boxes)
    ? (o.boxes.filter((b) => b && typeof b === 'object' && typeof (b as RegisteredBoxRecord).id === 'string') as RegisteredBoxRecord[])
    : [];
  const botBindings: Record<string, string> = {};
  if (o.botBindings && typeof o.botBindings === 'object' && !Array.isArray(o.botBindings)) {
    for (const [k, v] of Object.entries(o.botBindings as Record<string, unknown>)) {
      if (k && typeof v === 'string' && v.trim()) {
        botBindings[k] = v.trim();
      }
    }
  }
  const botWorkspaceDirs: Record<string, string> = {};
  if (o.botWorkspaceDirs && typeof o.botWorkspaceDirs === 'object' && !Array.isArray(o.botWorkspaceDirs)) {
    for (const [k, v] of Object.entries(o.botWorkspaceDirs as Record<string, unknown>)) {
      if (k && typeof v === 'string' && v.trim()) {
        botWorkspaceDirs[k] = v.trim();
      }
    }
  }
  const botAllowedRoots: Record<string, string[]> = {};
  if (o.botAllowedRoots && typeof o.botAllowedRoots === 'object' && !Array.isArray(o.botAllowedRoots)) {
    for (const [k, v] of Object.entries(o.botAllowedRoots as Record<string, unknown>)) {
      if (!k || !Array.isArray(v)) continue;
      const list = v.filter((p): p is string => typeof p === 'string' && p.trim().length > 0).map((p) => p.trim());
      if (list.length > 0) botAllowedRoots[k] = [...new Set(list)];
    }
  }
  const userBoxes: Record<string, UserBoxConfig> = {};
  if (o.userBoxes && typeof o.userBoxes === 'object' && !Array.isArray(o.userBoxes)) {
    for (const [uid, val] of Object.entries(o.userBoxes as Record<string, unknown>)) {
      if (!uid || !val || typeof val !== 'object' || Array.isArray(val)) continue;
      const v = val as Record<string, unknown>;
      userBoxes[uid] = {
        ...(typeof v.executionBoxId === 'string' && v.executionBoxId.trim()
          ? { executionBoxId: v.executionBoxId.trim() }
          : {}),
        preset: v.preset === 'high' ? 'high' : 'standard',
        idleStopMinutes:
          typeof v.idleStopMinutes === 'number' && Number.isFinite(v.idleStopMinutes)
            ? Math.min(1440, Math.max(5, Math.round(v.idleStopMinutes)))
            : 30,
        enabled: v.enabled !== false,
        dedicatedHost: typeof v.dedicatedHost === 'string' && v.dedicatedHost.trim() ? v.dedicatedHost.trim() : null,
        updatedAtMs: typeof v.updatedAtMs === 'number' ? v.updatedAtMs : Date.now(),
      };
    }
  }
  return {
    boxes,
    botBindings,
    botWorkspaceDirs,
    botAllowedRoots,
    userBoxes,
    tenantBoxPolicy: normalizeTenantBoxPolicy(o.tenantBoxPolicy),
  };
}

export function resolveModeLabel(mode: BoxMode): string {
  if (mode === 'local') return '本机 Box';
  if (mode === 'host') return '宿主模式';
  if (mode === 'none') return '无 Box';
  return '远程执行节点';
}

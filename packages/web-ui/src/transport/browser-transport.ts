import {
  ConnectPairResponseSchema,
  HostSseEnvelopeSchema,
  SseReplayCursor,
  SseStreamClient,
  type HostSseEnvelope,
  type NotificationItem,
} from '@rokbot/protocol';
import { WEB_UI_VERSION } from '@/lib/app-version';
import { getSafeHttpUrl } from '@/lib/url-safety';
import { parseTolerantNotificationItem } from './tolerant-notification';
import {
  computeHostId,
  generateAccountClientDeviceId,
  loadBrowserAccounts,
  loadLastAccountId,
  saveBrowserAccounts,
  saveLastAccountId,
  type StoredBrowserAccount,
} from '@/storage/local-cache';
import type { HostConnectionState, Unsub } from './desktop-bridge';
import {
  extractApiError,
  TransportError,
  type PairParams,
  type RokBotTransport,
  type TransportAccount,
  type TransportRequestOptions,
  type TransportResponse,
} from './transport';

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

function defaultPageOrigin(): string {
  if (typeof window !== 'undefined' && window.location.origin.startsWith('http')) {
    return stripTrailingSlash(window.location.origin);
  }
  return '';
}

function isSameOriginUrl(gatewayUrl: string, pageOrigin = defaultPageOrigin()): boolean {
  if (!pageOrigin) return true;
  if (!gatewayUrl) return true;
  try {
    return new URL(gatewayUrl, pageOrigin).origin === new URL(pageOrigin).origin;
  } catch {
    return false;
  }
}

function isPrivateOrLoopbackIpv4(octets: readonly [number, number, number, number]): boolean {
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function parseIpv4Octets(raw: string): [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(raw);
  if (!m) return null;
  const nums = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])] as const;
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return [nums[0], nums[1], nums[2], nums[3]];
}

export function isPrivateOrLoopbackUrl(raw: string): boolean {
  try {
    const rawHost = new URL(raw).hostname.toLowerCase();
    const h = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
    if (!h) return false;
    if (
      h === 'localhost' ||
      h.endsWith('.localhost') ||
      h === '::1' ||
      h === '0.0.0.0' ||
      h === '::' ||
      h.endsWith('.local') ||
      h.endsWith('.internal') ||
      h.endsWith('.lan')
    ) {
      return true;
    }
    const ipv4 = parseIpv4Octets(h);
    if (ipv4) return isPrivateOrLoopbackIpv4(ipv4);
    if (h.startsWith('::ffff:')) {
      const tail = h.slice('::ffff:'.length);
      const mappedV4 = parseIpv4Octets(tail);
      if (mappedV4) return isPrivateOrLoopbackIpv4(mappedV4);
      const hexPair = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
      if (hexPair) {
        const hi = parseInt(hexPair[1]!, 16);
        const lo = parseInt(hexPair[2]!, 16);
        return isPrivateOrLoopbackIpv4([(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff]);
      }
    }
    if (h.includes(':')) {
      if (/^f[cd][0-9a-f]{0,2}:/.test(h)) return true;
      if (/^fe[89ab][0-9a-f]?:/.test(h)) return true;
      return false;
    }
    // Single-label internal hostnames (e.g. Docker service name `http://rokbot:18990`).
    if (!h.includes('.')) return true;
    return false;
  } catch {
    return false;
  }
}

export function resolveCanonicalBrowserGatewayUrl(
  requestedGatewayUrl: string,
  pairedGatewayUrl?: string | null,
  pageOrigin = defaultPageOrigin(),
): string {
  const requested = stripTrailingSlash(requestedGatewayUrl);
  const paired = pairedGatewayUrl ? stripTrailingSlash(pairedGatewayUrl) : '';
  if (!paired) return requested;
  try {
    const reqUrl = new URL(requested);
    const pairedUrl = new URL(paired);
    if (
      (reqUrl.protocol !== 'http:' && reqUrl.protocol !== 'https:') ||
      (pairedUrl.protocol !== 'http:' && pairedUrl.protocol !== 'https:')
    ) {
      return requested;
    }
    if (pageOrigin) {
      const page = new URL(pageOrigin);
      if (reqUrl.origin === page.origin && pairedUrl.origin !== page.origin) {
        return requested;
      }
    }
    if (isPrivateOrLoopbackUrl(paired) && !isPrivateOrLoopbackUrl(requested)) {
      return requested;
    }
    if (reqUrl.protocol === 'https:' && pairedUrl.protocol === 'http:') {
      return requested;
    }
    return paired;
  } catch {
    return requested;
  }
}

function base64ToUint8(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

const SAFE_DATA_ASSET_MIME_RE =
  /^(?:image\/(?!svg\+xml\b)[a-z0-9.+-]+|audio\/[a-z0-9.+-]+|video\/[a-z0-9.+-]+|application\/(?:pdf|octet-stream))$/i;

export function isSafeDataAssetUrl(raw: string): boolean {
  const commaIdx = raw.indexOf(',');
  if (commaIdx < 0) return false;
  const meta = raw.slice('data:'.length, commaIdx).trim();
  const mime = (meta.split(';')[0] ?? '').trim().toLowerCase();
  if (!mime) return false;
  if (
    mime.includes('svg') ||
    mime.includes('html') ||
    mime.includes('xml') ||
    mime.includes('script')
  ) {
    return false;
  }
  return SAFE_DATA_ASSET_MIME_RE.test(mime);
}

export type SafeAssetClassification =
  | { kind: 'reject' }
  | { kind: 'direct'; url: string }
  | { kind: 'relative'; path: string };

export function classifySafeAssetPath(
  rawPath: string,
  opts?: { allowRokbotScheme?: boolean },
): SafeAssetClassification {
  if (typeof rawPath !== 'string') return { kind: 'reject' };
  const trimmed = rawPath.trim();
  if (!trimmed) return { kind: 'reject' };
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return { kind: 'reject' };
  // Reject protocol-relative paths (`//evil.com`, `/\evil.com`, `\evil.com`).
  if (trimmed.startsWith('//') || trimmed.startsWith('/\\') || trimmed.startsWith('\\')) {
    return { kind: 'reject' };
  }

  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(trimmed);
  if (schemeMatch) {
    const scheme = schemeMatch[1]!.toLowerCase();
    if (scheme === 'http' || scheme === 'https') {
      const safe = getSafeHttpUrl(trimmed);
      return safe ? { kind: 'direct', url: safe } : { kind: 'reject' };
    }
    if (scheme === 'blob') {
      try {
        const parsed = new URL(trimmed);
        return parsed.protocol === 'blob:' ? { kind: 'direct', url: trimmed } : { kind: 'reject' };
      } catch {
        return { kind: 'reject' };
      }
    }
    if (scheme === 'data') {
      return isSafeDataAssetUrl(trimmed) ? { kind: 'direct', url: trimmed } : { kind: 'reject' };
    }
    if (opts?.allowRokbotScheme && scheme.startsWith('rokbot-')) {
      return { kind: 'direct', url: trimmed };
    }
    return { kind: 'reject' };
  }

  const norm = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  if (norm.startsWith('//') || norm.startsWith('/\\')) {
    return { kind: 'reject' };
  }
  return { kind: 'relative', path: norm };
}

export class BrowserTransport implements RokBotTransport {
  readonly mode = 'browser' as const;
  private accounts: StoredBrowserAccount[] = [];
  private activeAccount: StoredBrowserAccount | null = null;
  private adminPassword: string | undefined;
  private eventsCursor?: SseReplayCursor;
  private notificationsCursor?: SseReplayCursor;
  private _routeType: 'direct' | 'relay' | null = null;
  private readonly pageOriginProvider: () => string;

  constructor(
    private readonly fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis),
    opts?: { getPageOrigin?: () => string },
  ) {
    this.pageOriginProvider = opts?.getPageOrigin ?? defaultPageOrigin;
  }

  private getPageOrigin(): string {
    return stripTrailingSlash(this.pageOriginProvider() || '');
  }

  get lastEventId(): string | undefined {
    return this.eventsCursor?.lastEventId;
  }

  private setActiveAccount(account: StoredBrowserAccount | null, reset = false): void {
    if (reset || account?.id !== this.activeAccount?.id || account?.gatewayUrl !== this.activeAccount?.gatewayUrl) {
      this.eventsCursor = undefined;
      this.notificationsCursor = undefined;
    }
    this.activeAccount = account;
  }

  get routeType(): 'direct' | 'relay' | null {
    return this._routeType;
  }

  setAdminPassword(password: string | undefined): void {
    this.adminPassword = password;
  }

  getActiveBaseUrl(): string {
    return this.getBaseUrl();
  }

  private getBaseUrl(overrideUrl?: string): string {
    if (overrideUrl) return stripTrailingSlash(overrideUrl);
    if (this.activeAccount?.gatewayUrl) return stripTrailingSlash(this.activeAccount.gatewayUrl);
    const pageOrigin = this.getPageOrigin();
    if (pageOrigin) return pageOrigin;
    return 'http://127.0.0.1:18990';
  }

  private resolveUrl(path: string, baseOverride?: string): string {
    if (/^https?:\/\//i.test(path)) return path;
    const base = this.getBaseUrl(baseOverride);
    const normPath = path.startsWith('/') ? path : `/${path}`;
    return `${base}${normPath}`;
  }

  async init(): Promise<TransportAccount | null> {
    this.accounts = loadBrowserAccounts();
    const lastId = loadLastAccountId();
    const matched = lastId ? this.accounts.find((a) => a.id === lastId) : undefined;
    this.setActiveAccount(matched ?? this.accounts[0] ?? null);

    const pageOrigin = this.getPageOrigin();
    // Self-heal cached accounts poisoned with a loopback/private LAN IP when opened from a public origin.
    if (
      this.activeAccount &&
      pageOrigin &&
      !isSameOriginUrl(this.activeAccount.gatewayUrl, pageOrigin) &&
      isPrivateOrLoopbackUrl(this.activeAccount.gatewayUrl) &&
      !isPrivateOrLoopbackUrl(pageOrigin)
    ) {
      const stale = this.activeAccount;
      try {
        const probeHeaders: Record<string, string> = {
          Accept: 'application/json',
          'x-rokbot-web': '1',
          'x-rokbot-client': `rokbot-web/${WEB_UI_VERSION}`,
        };
        if (stale.token) {
          probeHeaders.Authorization = `Bearer ${stale.token}`;
        }
        const probeRes = await this.fetchImpl(`${pageOrigin}/web/api/session`, {
          method: 'GET',
          credentials: 'include',
          headers: probeHeaders,
          signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(5000) : undefined,
        });
        if (probeRes.ok) {
          const sessionData = (await probeRes.json().catch(() => null)) as {
            authenticated?: boolean;
            deviceId?: string | null;
            user?: { id: string; username: string; displayName: string; role: 'admin' | 'member' } | null;
          } | null;
          if (
            sessionData?.authenticated &&
            (!stale.deviceId ||
              sessionData.deviceId === stale.deviceId ||
              Boolean(sessionData.user?.id && sessionData.user.id === stale.user?.id))
          ) {
            const repaired: StoredBrowserAccount = {
              ...stale,
              gatewayUrl: pageOrigin,
              user: sessionData.user ?? stale.user,
            };
            this.accounts = this.accounts.map((a) => (a.id === stale.id ? repaired : a));
            this.setActiveAccount(repaired);
            saveBrowserAccounts(this.accounts);
            return repaired;
          }
        }
      } catch {
        // Keep cached account untouched if the public origin probe fails.
      }
    }

    const origin = this.getBaseUrl();
    const probeSameOrigin = isSameOriginUrl(origin, pageOrigin);
    if (!probeSameOrigin) {
      return this.activeAccount;
    }

    const syncSession = async (): Promise<TransportAccount | null> => {
      // Check cookie-authenticated same-origin session (`/web/api/session`) per host-native #23
      try {
        const res = await this.request<{
          authenticated?: boolean;
          deviceId?: string;
          user?: { id: string; username: string; displayName: string; role: 'admin' | 'member' } | null;
        }>({
          method: 'GET',
          path: '/web/api/session',
          timeoutMs: 5000,
        });
        if (res.data?.authenticated && res.data.deviceId) {
          const hostId = computeHostId(origin, res.data.deviceId);
          const existing = this.accounts.find(
            (a) =>
              a.id === hostId ||
              (a.gatewayUrl === origin &&
                (a.deviceId === res.data.deviceId ||
                  (res.data.user?.id && a.user?.id === res.data.user.id))),
          );
          if (existing) {
            existing.user = res.data.user ?? existing.user;
            this.setActiveAccount(existing);
            saveBrowserAccounts(this.accounts);
            saveLastAccountId(existing.id);
            return existing;
          }
          const created: StoredBrowserAccount = {
            id: hostId,
            gatewayUrl: origin,
            deviceId: res.data.deviceId,
            label: res.data.user?.displayName || new URL(origin).host || 'RokBot Host',
            user: res.data.user ?? null,
            pairedAt: Date.now(),
          };
          this.accounts = [created, ...this.accounts];
          this.setActiveAccount(created);
          saveBrowserAccounts(this.accounts);
          saveLastAccountId(created.id);
          return created;
        }
      } catch {
        // Fall back to stored account list (supports offline cold start + bearer multi-account)
      }
      return this.activeAccount;
    };

    // If we already have a cached account, return immediately for instant cold start and refresh in background.
    if (this.activeAccount) {
      void syncSession();
      return this.activeAccount;
    }

    return syncSession();
  }

  async listAccounts(): Promise<TransportAccount[]> {
    return [...this.accounts];
  }

  async getActiveAccount(): Promise<TransportAccount | null> {
    return this.activeAccount;
  }

  async pair(params: PairParams): Promise<TransportAccount> {
    const rawGateway = (params.gatewayUrl || '').trim();
    if (/^tailcat:\/\/connect\//i.test(rawGateway) || /^tc[A-Za-z0-9_-]{30,16384}$/.test(rawGateway)) {
      throw new TransportError(
        '纯浏览器模式暂不支持直接建立 Tailcat 隧道，请使用 RokBot 桌面端/移动端，或填写 HTTP/HTTPS Host 地址。 / Browser mode cannot open a Tailcat tunnel directly. Use RokBot Desktop/Mobile or an HTTP(S) Host URL.',
        400,
      );
    }
    const gatewayUrl = stripTrailingSlash(rawGateway || this.getBaseUrl());
    if (!getSafeHttpUrl(gatewayUrl)) {
      throw new TransportError(
        'Invalid gateway URL: only http:// and https:// are supported.',
        400,
      );
    }
    // Reuse existing clientDeviceId for the same Host + username so re-logging in from the same
    // browser does not pile up duplicate device rows; different accounts still get distinct IDs.
    const desiredUser = (params.username ?? '').trim().toLowerCase();
    const reusableAccount = !params.pairingKey?.trim()
      ? this.accounts.find(
          (a) =>
            stripTrailingSlash(a.gatewayUrl) === gatewayUrl &&
            Boolean(a.clientDeviceId) &&
            (!desiredUser || (a.user?.username ?? '').trim().toLowerCase() === desiredUser),
        )
      : undefined;
    const clientDeviceId = reusableAccount?.clientDeviceId || generateAccountClientDeviceId();
    const deviceName =
      params.deviceName?.trim() ||
      (typeof navigator !== 'undefined' ? `RokBot Web (${navigator.platform || 'Browser'})` : 'RokBot Web');

    const isPairingKey = Boolean(params.pairingKey?.trim());
    const body: Record<string, unknown> = {
      deviceName,
      platform: isPairingKey ? 'desktop' : 'web',
      clientKind: 'web',
      clientDeviceId,
      bundleId: 'dev.rokbot.web',
      ...(isPairingKey
        ? { pairingKey: params.pairingKey!.trim() }
        : {
            password: params.password ?? '',
            ...(params.username?.trim() ? { username: params.username.trim() } : {}),
          }),
    };

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'x-rokbot-web': '1',
      'x-rokbot-client': `rokbot-web/${WEB_UI_VERSION}`,
    };

    const primaryPath = isPairingKey ? '/connect/pair' : '/connect/login';
    let res = await this.fetchImpl(this.resolveUrl(primaryPath, gatewayUrl), {
      method: 'POST',
      credentials: 'include',
      headers,
      body: JSON.stringify(body),
    });

    if (res.status === 404 && !isPairingKey) {
      res = await this.fetchImpl(this.resolveUrl('/connect/pair', gatewayUrl), {
        method: 'POST',
        credentials: 'include',
        headers,
        body: JSON.stringify({ ...body, platform: 'desktop' }),
      });
    }

    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }

    if (!res.ok) {
      const err = extractApiError(parsed, res.status);
      throw new TransportError(err.message, res.status, { code: err.code, body: parsed });
    }

    const paired = ConnectPairResponseSchema.parse(parsed);
    if (!getSafeHttpUrl(paired.gatewayUrl)) {
      throw new TransportError(
        'Invalid paired gatewayUrl: only http: and https: are supported.',
        502,
      );
    }
    const canonicalGateway = resolveCanonicalBrowserGatewayUrl(
      gatewayUrl,
      paired.gatewayUrl,
      this.getPageOrigin(),
    );
    const identityKey = paired.user?.id || paired.user?.username || paired.deviceId;
    const id = computeHostId(canonicalGateway, `${identityKey}:${paired.deviceId}`);
    let hostname = canonicalGateway;
    try {
      hostname = new URL(canonicalGateway).host;
    } catch {
      // ignore
    }

    const account: StoredBrowserAccount = {
      id,
      gatewayUrl: canonicalGateway,
      deviceId: paired.deviceId,
      clientDeviceId,
      token: paired.token,
      label: paired.user?.displayName || hostname,
      user: paired.user ?? null,
      adminTrusted: paired.user?.role === 'admin',
      pairedAt: Date.now(),
    };

    // Deduplicate by same canonical gateway + user identity, exact id, or stale same-device entry
    // (e.g. replacing a previously cached LAN-IP entry) while preserving other users on same Host
    this.accounts = [
      account,
      ...this.accounts.filter((a) => {
        if (a.id === id) return false;
        if (
          a.gatewayUrl === canonicalGateway &&
          paired.user?.id &&
          a.user?.id &&
          a.user.id === paired.user.id
        ) {
          return false;
        }
        if (
          a.deviceId === paired.deviceId &&
          (!paired.user?.id || !a.user?.id || a.user.id === paired.user.id)
        ) {
          return false;
        }
        return true;
      }),
    ];
    this.setActiveAccount(account, true);
    saveBrowserAccounts(this.accounts);
    saveLastAccountId(id);
    return account;
  }

  async switchAccount(id: string): Promise<TransportAccount> {
    const found = this.accounts.find((a) => a.id === id);
    if (!found) throw new TransportError('Account not found', 404);
    this.setActiveAccount(found, true);
    saveLastAccountId(found.id);
    return found;
  }

  async removeAccount(id: string): Promise<void> {
    this.accounts = this.accounts.filter((a) => a.id !== id);
    if (this.activeAccount?.id === id) {
      this.setActiveAccount(this.accounts[0] ?? null);
      saveLastAccountId(this.activeAccount?.id ?? null);
    }
    saveBrowserAccounts(this.accounts);
  }

  async request<T = unknown>(opts: TransportRequestOptions): Promise<TransportResponse<T>> {
    const headers: Record<string, string> = {
      Accept: opts.responseType === 'text' ? 'text/plain' : 'application/json',
      'x-rokbot-web': '1',
      'x-rokbot-client': `rokbot-web/${WEB_UI_VERSION}`,
      'x-sand-slim-avatars': '1',
      ...(opts.headers ?? {}),
    };

    if (opts.auth !== false && this.activeAccount?.token) {
      headers.Authorization = `Bearer ${this.activeAccount.token}`;
    }
    if (this.adminPassword) {
      headers['x-rokbot-admin-password'] = this.adminPassword;
    }

    let bodyEncoding: string | undefined;
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === 'x-rokbot-body-encoding') {
        bodyEncoding = headers[key]?.toLowerCase();
        delete headers[key];
      }
    }
    const hasContentType = Object.keys(headers).some((k) => k.toLowerCase() === 'content-type');

    let body: BodyInit | undefined;
    if (opts.body !== undefined) {
      if (bodyEncoding === 'base64' && typeof opts.body === 'string') {
        body = base64ToUint8(opts.body) as BodyInit;
      } else if (opts.body instanceof Uint8Array || opts.body instanceof ArrayBuffer) {
        if (!hasContentType) headers['Content-Type'] = 'application/octet-stream';
        body = opts.body as BodyInit;
      } else if (typeof opts.body === 'string') {
        if (!hasContentType) headers['Content-Type'] = 'application/json';
        body = opts.body;
      } else {
        if (!hasContentType) headers['Content-Type'] = 'application/json';
        body = JSON.stringify(opts.body);
      }
    }

    const timeoutMs = opts.timeoutMs ?? 30_000;
    const timeoutSignal = timeoutMs > 0 && typeof AbortSignal?.timeout === 'function'
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
    const signal =
      opts.signal && timeoutSignal && typeof AbortSignal.any === 'function'
        ? AbortSignal.any([opts.signal, timeoutSignal])
        : opts.signal ?? timeoutSignal;

    const res = await this.fetchImpl(this.resolveUrl(opts.path), {
      method: opts.method,
      credentials: 'include',
      headers,
      body,
      signal,
    });

    const headerMap: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      headerMap[k.toLowerCase()] = v;
    });
    const routeHeader = headerMap['x-rokbot-route'];
    if (routeHeader === 'direct' || routeHeader === 'relay') {
      this._routeType = routeHeader;
    }

    if (opts.responseType === 'base64') {
      const buf = new Uint8Array(await res.arrayBuffer());
      if (!res.ok) {
        throw new TransportError(`HTTP ${res.status}`, res.status);
      }
      return { status: res.status, headers: headerMap, data: uint8ToBase64(buf) as T };
    }

    const text = await res.text();
    let parsed: unknown = null;
    if (opts.responseType === 'text') {
      parsed = text;
    } else if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }

    if (!res.ok) {
      const err = extractApiError(parsed, res.status);
      throw new TransportError(err.message, res.status, { code: err.code, body: parsed });
    }

    return { status: res.status, headers: headerMap, data: parsed as T };
  }

  async rpc<T = unknown>(
    method: string,
    args: unknown = {},
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<T> {
    const res = await this.request<T>({
      method: 'POST',
      path: `/api/${method}`,
      body: args ?? {},
      timeoutMs: opts?.timeoutMs,
      signal: opts?.signal,
    });
    return res.data;
  }

  subscribeEvents(
    handlers: {
      onEvent: (env: HostSseEnvelope, id?: string) => void;
      onNotification?: (n: NotificationItem, id?: string) => void;
      onConnection?: (s: HostConnectionState) => void;
      onAuthError?: (status: number) => void;
    },
    opts?: { channels?: string[]; foreground?: boolean },
  ): Unsub {
    const base = this.getBaseUrl();
    const token = this.activeAccount?.token;

    const commonHeaders: Record<string, string> = {
      'x-rokbot-web': '1',
      'x-rokbot-client': `rokbot-web/${WEB_UI_VERSION}`,
      'x-sand-slim-avatars': '1',
    };

    const cookieFetch: typeof fetch = (input, init) =>
      this.fetchImpl(input, { ...init, credentials: 'include' });

    const handleStreamError = (
      stream: 'events' | 'notifications',
      err: unknown,
      nextDelayMs: number,
    ) => {
      const status = (err as { status?: number })?.status;
      if (status === 401 || status === 403) {
        handlers.onConnection?.({ stream, state: 'closed' });
        handlers.onAuthError?.(status);
        return;
      }
      handlers.onConnection?.({ stream, state: 'connecting', retryInMs: nextDelayMs });
    };

    // Copy the resume windows so a closing or parallel subscription cannot
    // consume IDs for this listener or mutate another account's cursors.
    this.eventsCursor = new SseReplayCursor(this.eventsCursor);
    this.notificationsCursor = new SseReplayCursor(this.notificationsCursor);
    handlers.onConnection?.({ stream: 'events', state: 'connecting' });
    const eventsClient = new SseStreamClient({
      url: `${base}/events`,
      token,
      channels: opts?.channels,
      headers: commonHeaders,
      replayCursor: this.eventsCursor,
      fetchImpl: cookieFetch,
      stopOnAuthError: true,
      onOpen: () => {
        handlers.onConnection?.({ stream: 'events', state: 'open' });
      },
      onEvent: (env, frame) => {
        handlers.onEvent(env, frame.id);
      },
      onError: (err, _attempt, nextDelayMs) => {
        handleStreamError('events', err, nextDelayMs);
      },
      onClose: () => {
        handlers.onConnection?.({ stream: 'events', state: 'closed' });
      },
    });

    const isTabForeground = () =>
      opts?.foreground !== false &&
      (typeof document === 'undefined' || document.visibilityState !== 'hidden');
    let lastForeground = isTabForeground();
    let notifStreamForeground = lastForeground;

    const notifClient = new SseStreamClient({
      url: `${base}/notifications/events`,
      token,
      replayCursor: this.notificationsCursor,
      headers: {
        ...commonHeaders,
        'x-rokbot-foreground': lastForeground ? '1' : '0',
      },
      fetchImpl: cookieFetch,
      stopOnAuthError: true,
      onOpen: () => {
        handlers.onConnection?.({ stream: 'notifications', state: 'open' });
      },
      onFrame: (frame) => {
        if (!handlers.onNotification) return;
        try {
          const parsed = parseTolerantNotificationItem(JSON.parse(frame.data), frame.event);
          if (parsed) {
            handlers.onNotification(parsed, frame.id);
          }
        } catch {
          // ignore malformed notification frame
        }
      },
      onEvent: (env, frame) => {
        // Fallback if Host wraps notification in envelope
        const parsed = HostSseEnvelopeSchema.safeParse(env);
        if (parsed.success) handlers.onEvent(parsed.data, frame.id);
      },
      onError: (err, _attempt, nextDelayMs) => {
        handleStreamError('notifications', err, nextDelayMs);
      },
      onClose: () => {
        handlers.onConnection?.({ stream: 'notifications', state: 'closed' });
      },
    });

    const VISIBILITY_RECONNECT_THRESHOLD_MS = 5_000;
    const STALE_STREAM_MS = 20_000;
    let hiddenAtMs = lastForeground ? 0 : Date.now();
    let notifHiddenTimer: ReturnType<typeof setTimeout> | null = null;
    let disposed = false;

    const clearNotifHiddenTimer = () => {
      if (notifHiddenTimer) {
        clearTimeout(notifHiddenTimer);
        notifHiddenTimer = null;
      }
    };

    const shouldReconnectStream = (client: SseStreamClient, hiddenDuration: number) =>
      !client.isConnected ||
      hiddenDuration >= VISIBILITY_RECONNECT_THRESHOLD_MS ||
      client.lastActivityAt === 0 ||
      Date.now() - client.lastActivityAt >= STALE_STREAM_MS;

    const onOnline = () => {
      clearNotifHiddenTimer();
      notifStreamForeground = lastForeground;
      eventsClient.triggerReconnect();
      notifClient.triggerReconnect();
    };
    const onVisibilityChange = () => {
      const nextFg = isTabForeground();
      if (nextFg === lastForeground) return;
      lastForeground = nextFg;
      // Update foreground header for the next connection attempt
      notifClient.setHeaders({
        ...commonHeaders,
        'x-rokbot-foreground': nextFg ? '1' : '0',
      });
      if (!nextFg) {
        hiddenAtMs = Date.now();
        clearNotifHiddenTimer();
        notifHiddenTimer = setTimeout(() => {
          notifHiddenTimer = null;
          if (disposed || lastForeground) return;
          notifStreamForeground = false;
          notifClient.triggerReconnect();
        }, VISIBILITY_RECONNECT_THRESHOLD_MS);
        return;
      }
      clearNotifHiddenTimer();
      const hiddenDuration = hiddenAtMs > 0 ? Date.now() - hiddenAtMs : 0;
      hiddenAtMs = 0;
      if (shouldReconnectStream(eventsClient, hiddenDuration)) {
        eventsClient.triggerReconnect();
      }
      if (notifStreamForeground !== true || shouldReconnectStream(notifClient, hiddenDuration)) {
        notifStreamForeground = true;
        notifClient.triggerReconnect();
      }
    };
    const onPageShow = (ev: Event) => {
      const persisted = Boolean((ev as PageTransitionEvent).persisted);
      if (persisted) {
        clearNotifHiddenTimer();
        notifStreamForeground = lastForeground;
        eventsClient.triggerReconnect();
        notifClient.triggerReconnect();
        return;
      }
      eventsClient.triggerReconnectIfStale(STALE_STREAM_MS);
      if (notifClient.triggerReconnectIfStale(STALE_STREAM_MS)) {
        clearNotifHiddenTimer();
        notifStreamForeground = lastForeground;
      }
    };
    const onWindowFocus = () => {
      eventsClient.triggerReconnectIfStale(STALE_STREAM_MS);
      if (notifClient.triggerReconnectIfStale(STALE_STREAM_MS)) {
        clearNotifHiddenTimer();
        notifStreamForeground = lastForeground;
      }
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('online', onOnline);
      window.addEventListener('pageshow', onPageShow);
      window.addEventListener('focus', onWindowFocus);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    void eventsClient.start();
    void notifClient.start();

    return () => {
      disposed = true;
      clearNotifHiddenTimer();
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', onOnline);
        window.removeEventListener('pageshow', onPageShow);
        window.removeEventListener('focus', onWindowFocus);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      eventsClient.stop();
      notifClient.stop();
    };
  }

  assetUrl(path: string): string {
    const classified = classifySafeAssetPath(path);
    if (classified.kind === 'reject') return '';
    if (classified.kind === 'direct') return classified.url;
    const base = this.getBaseUrl();
    if (isSameOriginUrl(base, this.getPageOrigin())) return classified.path;
    return `${base}${classified.path}`;
  }

  resolveVncUrl(path: string): Promise<string> {
    if (!path) return Promise.resolve('');
    try {
      const parsed = new URL(path);
      if (parsed.pathname.startsWith('/vnc/')) {
        return Promise.resolve(this.assetUrl(`${parsed.pathname}${parsed.search}${parsed.hash}`));
      }
    } catch {
      // relative path
    }
    return Promise.resolve(this.assetUrl(path));
  }

  async saveFile(defaultName: string, data: Uint8Array, mimeType = 'application/octet-stream'): Promise<string | null> {
    if (typeof document === 'undefined' || typeof URL.createObjectURL !== 'function') {
      return null;
    }
    const blob = new Blob([data.slice()], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = defaultName;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      URL.revokeObjectURL(url);
      a.remove();
    }, 1000);
    return defaultName;
  }

  async saveFiles(
    files: Array<{ defaultName: string; data: Uint8Array; mimeType?: string }>,
  ): Promise<{ count: number; dirPath?: string } | null> {
    if (files.length === 0) return { count: 0 };
    if (typeof document === 'undefined' || typeof URL.createObjectURL !== 'function') {
      return null;
    }
    const used = new Set<string>();
    let count = 0;
    const isTestEnv = typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent || '');
    const staggerMs = isTestEnv ? 0 : 160;
    for (let i = 0; i < files.length; i += 1) {
      const f = files[i]!;
      const rawName = (f.defaultName || `image-${i + 1}.png`).trim();
      const dotIdx = rawName.lastIndexOf('.');
      const stem = dotIdx > 0 ? rawName.slice(0, dotIdx) : rawName;
      const ext = dotIdx > 0 ? rawName.slice(dotIdx) : '';
      let unique = rawName;
      let suffix = 2;
      while (used.has(unique.toLowerCase())) {
        unique = `${stem}-${suffix}${ext}`;
        suffix += 1;
      }
      used.add(unique.toLowerCase());
      const saved = await this.saveFile(unique, f.data, f.mimeType || 'application/octet-stream');
      if (saved) count += 1;
      if (staggerMs > 0 && i < files.length - 1) {
        await new Promise((r) => setTimeout(r, staggerMs));
      }
    }
    return { count };
  }
}

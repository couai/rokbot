import { parseHostSseEnvelope, type HostSseEnvelope, type NotificationItem } from '@rokbot/protocol';
import { classifySafeAssetPath } from './browser-transport';
import { parseTolerantNotificationItem } from './tolerant-notification';
import type { HostConnectionState, HostRpcError, RokBotDesktopBridge, Unsub } from './desktop-bridge';
import {
  extractApiError,
  fromDesktopAccount,
  TransportError,
  type PairParams,
  type RokBotTransport,
  type TransportAccount,
  type TransportRequestOptions,
  type TransportResponse,
} from './transport';

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export class DesktopTransport implements RokBotTransport {
  readonly mode = 'desktop' as const;
  private adminPassword: string | undefined;
  private _lastEventId: string | undefined;
  private _routeType: 'direct' | 'relay' | null = null;
  private _activeAccountId: string | null = null;

  constructor(private readonly bridge: RokBotDesktopBridge) {}

  get lastEventId(): string | undefined {
    return this._lastEventId;
  }

  get routeType(): 'direct' | 'relay' | null {
    return this._routeType;
  }

  setAdminPassword(password: string | undefined): void {
    this.adminPassword = password;
  }

  async init(): Promise<TransportAccount | null> {
    const active = await this.bridge.accounts.active();
    this._activeAccountId = active?.id ?? null;
    return active ? fromDesktopAccount(active) : null;
  }

  async listAccounts(): Promise<TransportAccount[]> {
    const list = await this.bridge.accounts.list();
    return list.map(fromDesktopAccount);
  }

  async getActiveAccount(): Promise<TransportAccount | null> {
    const active = await this.bridge.accounts.active();
    this._activeAccountId = active?.id ?? null;
    return active ? fromDesktopAccount(active) : null;
  }

  async pair(params: PairParams): Promise<TransportAccount> {
    try {
      const account = await this.bridge.accounts.pair({
        gatewayUrl: params.gatewayUrl.replace(/\/+$/, ''),
        ...(params.password ? { password: params.password } : {}),
        ...(params.pairingKey ? { pairingKey: params.pairingKey } : {}),
        ...(params.username ? { username: params.username } : {}),
        ...(params.deviceName ? { deviceName: params.deviceName } : {}),
        ...(params.keepPrevious !== undefined ? { keepPrevious: params.keepPrevious } : {}),
        ...(params.tailcatLink ? { tailcatLink: params.tailcatLink } : {}),
        ...(params.publicServer ? { publicServer: params.publicServer } : {}),
        ...(params.preferTailcat !== undefined ? { preferTailcat: params.preferTailcat } : {}),
      });
      this._activeAccountId = account.id;
      return fromDesktopAccount(account);
    } catch (err) {
      const rpcErr = err as HostRpcError;
      throw new TransportError(
        rpcErr?.message ?? (err instanceof Error ? err.message : 'Pairing failed'),
        rpcErr?.status ?? 500,
        { body: rpcErr?.body },
      );
    }
  }

  async switchAccount(id: string): Promise<TransportAccount> {
    const account = await this.bridge.accounts.switchTo(id);
    this._activeAccountId = account.id;
    return fromDesktopAccount(account);
  }

  async removeAccount(id: string): Promise<void> {
    await this.bridge.accounts.remove(id);
    if (this._activeAccountId === id) {
      this._activeAccountId = null;
    }
  }

  async request<T = unknown>(opts: TransportRequestOptions): Promise<TransportResponse<T>> {
    const headers: Record<string, string> = {
      ...(opts.headers ?? {}),
    };
    if (this.adminPassword) {
      headers['x-rokbot-admin-password'] = this.adminPassword;
    }

    const requestId =
      opts.signal && typeof this.bridge.host.abort === 'function'
        ? `req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
        : undefined;
    let onAbort: (() => void) | undefined;
    if (requestId && opts.signal) {
      if (opts.signal.aborted) {
        throw new TransportError('Request aborted', 499);
      }
      onAbort = () => {
        void this.bridge.host.abort?.(requestId);
      };
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }

    let res;
    try {
      res = await this.bridge.host.request({
        ...(requestId ? { requestId } : {}),
        method: opts.method,
        path: opts.path,
        body: opts.body,
        headers,
        timeoutMs: opts.timeoutMs,
        responseType: opts.responseType ?? 'auto',
      });
    } finally {
      if (onAbort && opts.signal) {
        opts.signal.removeEventListener('abort', onAbort);
      }
    }

    const lowerHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(res.headers ?? {})) {
      lowerHeaders[k.toLowerCase()] = v;
    }
    const routeHeader = lowerHeaders['x-rokbot-route'];
    if (routeHeader === 'direct' || routeHeader === 'relay') {
      this._routeType = routeHeader;
    }

    if (res.status < 200 || res.status >= 300) {
      const err = extractApiError(res.body, res.status);
      throw new TransportError(err.message, res.status, { code: err.code, body: res.body });
    }

    return {
      status: res.status,
      headers: lowerHeaders,
      data: res.body as T,
    };
  }

  async rpc<T = unknown>(method: string, args: unknown = {}): Promise<T> {
    try {
      return await this.bridge.host.rpc<T>(method, args ?? {});
    } catch (err) {
      const rpcErr = err as HostRpcError;
      const rawMessage = rpcErr?.message ?? (err instanceof Error ? err.message : 'RPC failed');
      const cleanedMessage = rawMessage.replace(
        /^Error invoking remote method '[^']+': (?:HostBridgeError: |Error: )?/,
        '',
      );
      throw new TransportError(
        cleanedMessage || 'RPC failed',
        rpcErr?.status ?? 500,
        { body: rpcErr?.body },
      );
    }
  }

  subscribeEvents(
    handlers: {
      onEvent: (env: HostSseEnvelope, id?: string) => void;
      onNotification?: (n: NotificationItem, id?: string) => void;
      onConnection?: (s: HostConnectionState) => void;
      onAuthError?: (status: number) => void;
    },
    opts?: { channels?: string[] },
  ): Unsub {
    const unsubConn = this.bridge.host.onConnection((s) => {
      handlers.onConnection?.(s);
    });

    const unsubEvents = this.bridge.host.events(
      'events',
      (e) => {
        if (e.id) this._lastEventId = e.id;
        const channel = e.channel || (e.event && e.event !== 'message' ? e.event : undefined);
        if (channel) {
          const envelope = parseHostSseEnvelope({ channel, payload: e.payload }, channel);
          if (envelope) {
            handlers.onEvent(envelope, e.id);
          }
        }
      },
      opts?.channels ? { channels: opts.channels } : undefined,
    );

    const unsubNotif = this.bridge.host.events('notifications', (e) => {
      if (!handlers.onNotification) return;
      const parsed = parseTolerantNotificationItem(e.payload, e.event);
      if (parsed) {
        handlers.onNotification(parsed, e.id);
      }
    });

    const unsubAuth =
      typeof this.bridge.host.onAuthInvalid === 'function'
        ? this.bridge.host.onAuthInvalid(
            (
              info:
                | { accountId?: string; status?: number; stream?: string; message?: string }
                | string
                | null
                | undefined,
            ) => {
              const eventAccountId =
                typeof info === 'string'
                  ? info.trim()
                  : typeof info === 'object' && info !== null && typeof info.accountId === 'string'
                    ? info.accountId.trim()
                    : '';
              if (this._activeAccountId && eventAccountId && eventAccountId !== this._activeAccountId) {
                return;
              }
              const status =
                typeof info === 'object' && info !== null && typeof info.status === 'number'
                  ? info.status || 401
                  : 401;
              handlers.onAuthError?.(status);
            },
          )
        : () => {};

    return () => {
      unsubEvents();
      unsubNotif();
      unsubConn();
      unsubAuth();
    };
  }

  assetUrl(path: string): string {
    const classified = classifySafeAssetPath(path, { allowRokbotScheme: true });
    if (classified.kind === 'reject') return '';
    if (classified.kind === 'direct') return classified.url;
    const resolved = this.bridge.host.assetUrl(classified.path);
    if (!resolved || typeof resolved !== 'string') return '';
    const recheck = classifySafeAssetPath(resolved, { allowRokbotScheme: true });
    return recheck.kind === 'reject' ? '' : resolved;
  }

  async resolveVncUrl(path: string): Promise<string> {
    const classified = classifySafeAssetPath(path, { allowRokbotScheme: true });
    if (classified.kind === 'reject') return '';
    if (classified.kind === 'direct') return classified.url;
    if (typeof this.bridge.host.resolveVncUrl === 'function') {
      return this.bridge.host.resolveVncUrl(classified.path);
    }
    return this.assetUrl(classified.path);
  }

  async resolvePluginUiUrl(path: string): Promise<string> {
    const classified = classifySafeAssetPath(path, { allowRokbotScheme: true });
    if (classified.kind === 'reject') return '';
    if (classified.kind === 'direct' && !/^https?:/i.test(classified.url)) {
      return classified.url;
    }
    const target = classified.kind === 'direct' ? classified.url : classified.path;
    if (typeof this.bridge.host.resolvePluginUiUrl === 'function') {
      return this.bridge.host.resolvePluginUiUrl(target);
    }
    return this.assetUrl(target);
  }

  async saveFile(defaultName: string, data: Uint8Array): Promise<string | null> {
    const ext = defaultName.includes('.') ? defaultName.split('.').pop()! : '';
    return this.bridge.files.save({
      defaultName,
      dataBase64: uint8ToBase64(data),
      ...(ext ? { filters: [{ name: ext.toUpperCase(), extensions: [ext] }] } : {}),
    });
  }

  async saveFiles(
    files: Array<{ defaultName: string; data: Uint8Array; mimeType?: string }>,
  ): Promise<{ count: number; dirPath?: string } | null> {
    if (files.length === 0) return { count: 0 };
    if (typeof this.bridge.files.saveBatch === 'function') {
      const res = await this.bridge.files.saveBatch({
        files: files.map((f) => ({
          defaultName: f.defaultName,
          dataBase64: uint8ToBase64(f.data),
        })),
      });
      if (!res) return null;
      return { count: res.count, dirPath: res.dirPath };
    }
    let count = 0;
    for (const f of files) {
      const saved = await this.saveFile(f.defaultName, f.data);
      if (saved) count += 1;
    }
    return count > 0 ? { count } : null;
  }
}

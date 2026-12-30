import type { HostSseEnvelope, NotificationItem } from '@rokbot/protocol';
import type { DesktopAccount, HostConnectionState, Unsub } from './desktop-bridge';

export class TransportError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly body?: unknown;

  constructor(message: string, status: number, options?: { code?: string; body?: unknown }) {
    super(message);
    this.name = 'TransportError';
    this.status = status;
    this.code = options?.code;
    this.body = options?.body;
  }
}

export interface TransportAccount {
  id: string;
  gatewayUrl: string;
  deviceId: string;
  clientDeviceId?: string;
  label: string;
  user?: { id: string; username: string; displayName: string; role: 'admin' | 'member' } | null;
  adminTrusted?: boolean;
  tailcatLink?: string;
  publicServer?: string;
  preferTailcat?: boolean;
  pairedAt: number;
  /** Token is only present in browser mode when paired to non-same-origin or explicit bearer storage; never present in desktop renderer. */
  token?: string;
}

export interface PairParams {
  gatewayUrl: string;
  username?: string;
  password?: string;
  pairingKey?: string;
  deviceName?: string;
  keepPrevious?: boolean;
  tailcatLink?: string;
  publicServer?: string;
  preferTailcat?: boolean;
}

export interface TransportRequestOptions {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  body?: unknown;
  headers?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
  auth?: boolean;
  responseType?: 'auto' | 'json' | 'text' | 'base64';
}

export interface TransportResponse<T = unknown> {
  status: number;
  headers: Record<string, string>;
  data: T;
}

export interface RokBotTransport {
  readonly mode: 'browser' | 'desktop';
  readonly lastEventId: string | undefined;
  readonly routeType: 'direct' | 'relay' | null;

  init(): Promise<TransportAccount | null>;
  listAccounts(): Promise<TransportAccount[]>;
  getActiveAccount(): Promise<TransportAccount | null>;
  pair(params: PairParams): Promise<TransportAccount>;
  switchAccount(id: string): Promise<TransportAccount>;
  removeAccount(id: string): Promise<void>;
  setAdminPassword(password: string | undefined): void;

  request<T = unknown>(opts: TransportRequestOptions): Promise<TransportResponse<T>>;
  rpc<T = unknown>(method: string, args?: unknown, opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<T>;

  subscribeEvents(
    handlers: {
      onEvent: (env: HostSseEnvelope, id?: string) => void;
      onNotification?: (n: NotificationItem, id?: string) => void;
      onConnection?: (s: HostConnectionState) => void;
      onAuthError?: (status: number) => void;
    },
    opts?: { channels?: string[]; foreground?: boolean },
  ): Unsub;

  assetUrl(path: string): string;
  getActiveBaseUrl?(): string;
  resolveVncUrl?(path: string): Promise<string>;
  resolvePluginUiUrl?(path: string): Promise<string>;
  saveFile(defaultName: string, data: Uint8Array, mimeType?: string): Promise<string | null>;
  saveFiles?(
    files: Array<{ defaultName: string; data: Uint8Array; mimeType?: string }>,
  ): Promise<{ count: number; dirPath?: string } | null>;
}

export function extractApiError(parsed: unknown, status: number): { message: string; code?: string } {
  if (parsed && typeof parsed === 'object') {
    const rec = parsed as Record<string, unknown>;
    const code = typeof rec.code === 'string' ? rec.code : undefined;
    if (typeof rec.error === 'string' && rec.error.trim()) {
      return { message: rec.error, code };
    }
    if (rec.error && typeof rec.error === 'object') {
      const nested = (rec.error as Record<string, unknown>).error;
      if (typeof nested === 'string' && nested.trim()) {
        return { message: nested, code };
      }
    }
    if (typeof rec.message === 'string' && rec.message.trim()) {
      return { message: rec.message, code };
    }
  }
  if (status === 401) return { message: 'Authentication required or expired' };
  if (status === 403) return { message: 'Permission denied' };
  if (status === 404) return { message: 'Not found' };
  if (status === 413) return { message: 'Payload too large' };
  if (status === 429) return { message: 'Too many requests, please retry shortly' };
  return { message: `Request failed (HTTP ${status})` };
}

export function fromDesktopAccount(a: DesktopAccount): TransportAccount {
  return {
    id: a.id,
    gatewayUrl: a.gatewayUrl,
    deviceId: a.deviceId,
    ...(a.clientDeviceId ? { clientDeviceId: a.clientDeviceId } : {}),
    label: a.label,
    user: a.user,
    adminTrusted: a.adminTrusted,
    ...(a.tailcatLink ? { tailcatLink: a.tailcatLink } : {}),
    ...(a.publicServer ? { publicServer: a.publicServer } : {}),
    ...(typeof a.preferTailcat === 'boolean' ? { preferTailcat: a.preferTailcat } : {}),
    pairedAt: a.pairedAt,
  };
}

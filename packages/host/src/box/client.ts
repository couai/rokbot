import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BoxMode } from '@rokbot/protocol';
import type { HostDatabase } from '../storage/db.js';
import { HttpError } from '../util/http.js';
import { fetchWithTransientRetry } from '../util/fetch-retry.js';
import { newToken, sha256Hex, uuid } from '../util/ids.js';
import {
  assertNotProtectedHostPath,
  detectHostGuiCapabilities,
  HostLocalBoxClient,
  isSubPathOrSame,
  resolveLongestExistingRealPath,
  type BoxClientLike,
  type HostIsolatedParentGuard,
} from './host-local-box.js';
import type { HostSandboxMode } from './os-sandbox.js';
import { createCooperativeToolSignal } from '../kernel/engine/tool-timeout-policy.js';
import {
  BOX_QUOTA_PRESETS,
  assertNoPersistedApiKey,
  deriveEndpointsFromBox,
  isLocalHostUrl,
  normalizeBoxRegistryState,
  publicBoxRecord,
  redactBoxSecrets,
  slugifyBoxId,
  validateBotId,
  validateBoxEndpoint,
  validateBoxId,
  validateBoxKind,
  validateTenantBoxPolicy,
  validateUserBoxConfig,
  type BoxRegistryState,
  type DerivedBoxEndpoint,
  type PublicRegisteredBoxRecord,
  type RegisteredBoxKind,
  type RegisteredBoxRecord,
  type RegisteredBoxStatus,
  type TenantBoxPolicy,
  type UserBoxConfig,
} from './registry.js';

export type { BoxMode, BoxClientLike };
export type {
  PublicRegisteredBoxRecord,
  RegisteredBoxKind,
  RegisteredBoxRecord,
  RegisteredBoxStatus,
  TenantBoxPolicy,
  UserBoxConfig,
};
export { BOX_QUOTA_PRESETS };

const DOCKER_INTERNAL_BOX_HOSTS = new Set(['box', 'rokbot-box']);

export function isDockerInternalBoxUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return DOCKER_INTERNAL_BOX_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function resolveStoredOrEnvBoxUrl(
  storedVal: unknown,
  optVal: unknown,
  envVal: unknown,
  runningInDocker = fs.existsSync('/.dockerenv'),
): string {
  const nonEmpty = (v: unknown): string | undefined =>
    typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
  const stored = nonEmpty(storedVal);
  const opt = nonEmpty(optVal);
  const env = nonEmpty(envVal);
  if (!runningInDocker && stored && isDockerInternalBoxUrl(stored)) {
    const reachableFallback =
      (opt && !isDockerInternalBoxUrl(opt) ? opt : undefined) ??
      (env && !isDockerInternalBoxUrl(env) ? env : undefined);
    if (reachableFallback) return reachableFallback;
  }
  return stored ?? opt ?? env ?? '';
}

export type HostWorkspaceIsolationMode = 'shared' | 'isolated';

export interface ResolvedHostWorkspace {
  isolationMode: HostWorkspaceIsolationMode;
  scoped: boolean;
  workspaceRoot: string;
  allowedRoots: string[];
  agentHomeDir: string;
  explicitOverride: string | null;
  sharedRoot: string;
}

export interface BoxRuntimeConfig {
  mode: BoxMode;
  remoteExecUrl: string;
  remoteWindowUrl: string;
  remoteVncUrl: string;
  remoteDesktopVncUrl: string;
  remoteToken: string;
  hostWorkspaceDir: string;
  hostWorkspaceIsolation: HostWorkspaceIsolationMode;
  hostAllowedRoots: string[];
  hostFullFs: boolean;
  hostGuiEnabled: boolean;
  hostVncUrl: string;
  hostVncUsername: string;
  hostVncPassword: string;
}

export interface PublicBoxRuntimeConfig extends Omit<BoxRuntimeConfig, 'remoteToken' | 'hostVncPassword'> {
  hasRemoteToken: boolean;
  hasHostVncPassword: boolean;
}

export interface ResolvedExecutionCapabilities {
  resolved: ResolvedAgentBox;
  boxMode: BoxMode;
  boxAvailable: boolean;
  hasContainerBox: boolean;
  hasShellAndFiles: boolean;
  hasBoxBrowser: boolean;
  hasOfficeSuite: boolean;
  hasGui: boolean;
  hasVnc: boolean;
  workspaceRoot?: string;
  hostFullFs?: boolean;
  hostAllowedRoots?: string[];
  hostname?: string;
  platform?: string;
  arch?: string;
}

export interface BoxdEndpoint {
  execBaseUrl: string;
  windowBaseUrl: string;
  vncBaseUrl?: string;
  desktopVncBaseUrl?: string;
  token: string;
  edgeCookie?: string;
}

export interface BoxdExecRequest {
  cmd: string | string[];
  cwd?: string;
  env?: Record<string, string>;
  stdin?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  id?: string;
  interactive?: boolean;
  /** Optional OS-level confinement mode for host-local execution. */
  sandbox?: HostSandboxMode;
}

export interface BoxdExecResult {
  id: string;
  stdout: string;
  stderr: string;
  stdoutBase64: boolean;
  stderrBase64: boolean;
  exitCode: number;
  signal: string | null;
  timedOut: boolean;
  cancelled: boolean;
  truncated: boolean;
  durationMs: number;
}

export interface BoxdFork {
  id: number;
  name?: string;
  port: number;
  display: string | null;
  vncToken: string | null;
  cwd: string;
  gui: boolean;
  createdAtMs: number;
}

export interface ForeverBoxStatus {
  agentId: string;
  state: 'running' | 'starting' | 'stopped' | 'error' | 'disabled';
  mode?: BoxMode;
  boxId?: string | null;
  boxName?: string | null;
  boxKind?: RegisteredBoxKind | 'host' | 'none';
  errorCode?: string;
  workspaceRoot?: string;
  hostname?: string;
  guiAvailable?: boolean;
  vncAvailable?: boolean;
  idleProbeSkipped?: boolean;
  reason?: string;
  vncUrl: string;
  windows: { windowIndex: number; vncUrl: string; width?: number; height?: number }[];
  imageUpdateAvailable: boolean;
  hostVersion: string;
  hostUpdateAvailable: boolean;
  handoff: Record<string, unknown> | null;
}

export interface ResolvedAgentBox {
  kind: 'box' | 'host' | 'none' | 'unavailable';
  source: 'bot' | 'user' | 'global';
  mode: BoxMode;
  boxId?: string;
  boxName?: string;
  boxKind?: RegisteredBoxKind;
  endpoint?: DerivedBoxEndpoint;
  errorCode?: 'E_NO_BOX' | 'E_BOX_UNAVAILABLE';
  reason?: string;
}

export interface VncTargetResult {
  origin: string | null;
  token?: string;
  edgeCookie?: string;
  isHost: boolean;
  isDisabled: boolean;
  boxId?: string;
  reason?: string;
  vncUsername?: string;
  vncPassword?: string;
}

export class BoxdError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'BoxdError';
  }
}

export class BoxdClient implements BoxClientLike {
  constructor(
    private readonly endpoint: BoxdEndpoint,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private authHeaders(extra: Record<string, string> = {}): Record<string, string> {
    const out: Record<string, string> = { ...extra };
    if (this.endpoint.token) {
      out.Authorization = `Bearer ${this.endpoint.token}`;
    }
    if (this.endpoint.edgeCookie) {
      out.Cookie = this.endpoint.edgeCookie;
    }
    return out;
  }

  private async requestJson<T>(base: string, path: string, init: RequestInit = {}): Promise<T> {
    const url = `${base.replace(/\/+$/, '')}${path}`;
    const isReadMethod = !init.method || init.method.toUpperCase() === 'GET';
    const res = await fetchWithTransientRetry(
      this.fetchImpl,
      url,
      {
        ...init,
        headers: {
          ...this.authHeaders(init.body ? { 'Content-Type': 'application/json' } : {}),
          ...(init.headers as Record<string, string> | undefined),
        },
      },
      {
        delaysMs: isReadMethod ? [250, 750] : [250],
        signal: init.signal ?? undefined,
      },
    );
    const text = await res.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    if (!res.ok) {
      const errObj =
        parsed && typeof parsed === 'object' && 'error' in parsed
          ? (parsed as { error?: { code?: string; message?: string } }).error
          : undefined;
      throw new BoxdError(
        res.status,
        errObj?.code ?? 'internal',
        errObj?.message ?? `boxd HTTP ${res.status}`,
      );
    }
    return parsed as T;
  }

  async health(authenticated = true, timeoutMs = 2500): Promise<Record<string, unknown>> {
    const url = `${this.endpoint.execBaseUrl.replace(/\/+$/, '')}/health`;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    timer.unref?.();
    try {
      const headers: Record<string, string> = {};
      if (this.endpoint.edgeCookie) {
        headers.Cookie = this.endpoint.edgeCookie;
      }
      if (authenticated && this.endpoint.token) {
        headers.Authorization = `Bearer ${this.endpoint.token}`;
      }
      const res = await this.fetchImpl(url, {
        headers,
        signal: ac.signal,
      });
      if (!res.ok) throw new BoxdError(res.status, 'unavailable', `health HTTP ${res.status}`);
      return (await res.json()) as Record<string, unknown>;
    } finally {
      clearTimeout(timer);
    }
  }

  async exec(req: BoxdExecRequest, signal?: AbortSignal): Promise<BoxdExecResult> {
    const httpTimeoutMs = Math.max(30_000, (req.timeoutMs ?? 120_000) + 30_000);
    const coop = createCooperativeToolSignal(signal, httpTimeoutMs, 'Box exec timed out');
    try {
      return await this.requestJson<BoxdExecResult>(this.endpoint.execBaseUrl, '/v1/exec', {
        method: 'POST',
        body: JSON.stringify(req),
        signal: coop.signal,
      });
    } finally {
      coop.dispose();
    }
  }

  async *execStream(req: BoxdExecRequest, signal?: AbortSignal): AsyncIterable<Record<string, unknown>> {
    const url = `${this.endpoint.execBaseUrl.replace(/\/+$/, '')}/v1/exec/stream`;
    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: this.authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(req),
      signal,
    });
    if (!res.ok || !res.body) {
      throw new BoxdError(res.status, 'internal', `exec/stream HTTP ${res.status}`);
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) yield JSON.parse(line) as Record<string, unknown>;
      }
    }
    if (buf.trim()) yield JSON.parse(buf.trim()) as Record<string, unknown>;
  }

  async cancelExec(id: string, signal: 'TERM' | 'KILL' = 'TERM'): Promise<{ ok: boolean }> {
    return this.requestJson(this.endpoint.execBaseUrl, `/v1/exec/${encodeURIComponent(id)}/cancel`, {
      method: 'POST',
      body: JSON.stringify({ signal }),
    });
  }

  async statFile(filePath: string, hash = false): Promise<Record<string, unknown>> {
    const qs = new URLSearchParams({ path: filePath, ...(hash ? { hash: '1' } : {}) });
    return this.requestJson(this.endpoint.execBaseUrl, `/v1/files/stat?${qs}`);
  }

  async listFiles(dirPath: string, hidden = false): Promise<Record<string, unknown>> {
    const qs = new URLSearchParams({ path: dirPath, ...(hidden ? { hidden: '1' } : {}) });
    return this.requestJson(this.endpoint.execBaseUrl, `/v1/files/list?${qs}`);
  }

  async readFileChunk(filePath: string, offset = 0, length = 1048576): Promise<{
    path: string;
    offset: number;
    length: number;
    size: number;
    eof: boolean;
    data: string;
    sha256: string;
  }> {
    return this.requestJson(this.endpoint.execBaseUrl, '/v1/files/read', {
      method: 'POST',
      body: JSON.stringify({ path: filePath, offset, length }),
    });
  }

  async writeFileChunk(params: {
    path: string;
    offset: number;
    data: string;
    sha256?: string;
    truncate?: boolean;
    mkdirs?: boolean;
    final?: boolean;
    fileSha256?: string;
  }): Promise<Record<string, unknown>> {
    const chunkSha = params.sha256 ?? sha256Hex(Buffer.from(params.data, 'base64'));
    return this.requestJson(this.endpoint.execBaseUrl, '/v1/files/write', {
      method: 'POST',
      body: JSON.stringify({ ...params, sha256: chunkSha }),
    });
  }

  async screenshot(format: 'png' | 'jpeg' = 'png', quality = 80, scale = 1): Promise<{
    bytes: Buffer;
    contentType: string;
    width: number;
    height: number;
  }> {
    const qs = new URLSearchParams({
      format,
      quality: String(quality),
      scale: String(scale),
    });
    const url = `${this.endpoint.windowBaseUrl.replace(/\/+$/, '')}/v1/screenshot?${qs}`;
    const res = await fetchWithTransientRetry(
      this.fetchImpl,
      url,
      { headers: this.authHeaders() },
      { delaysMs: [250, 750] },
    );
    if (!res.ok) throw new BoxdError(res.status, 'unavailable', `screenshot HTTP ${res.status}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    return {
      bytes,
      contentType: res.headers.get('content-type') ?? `image/${format}`,
      width: Number(res.headers.get('x-screen-width') ?? '1280'),
      height: Number(res.headers.get('x-screen-height') ?? '800'),
    };
  }

  async windowAction(route: string, body?: Record<string, unknown>, method?: 'GET' | 'POST'): Promise<Record<string, unknown>> {
    return this.requestJson(this.endpoint.windowBaseUrl, route, {
      method: method ?? (body ? 'POST' : 'GET'),
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  }

  async screenInfo(): Promise<{ display: string; width: number; height: number }> {
    return this.requestJson<{ display: string; width: number; height: number }>(
      this.endpoint.windowBaseUrl,
      '/v1/screen',
    );
  }

  async listWindows(): Promise<{ windows: Record<string, unknown>[] }> {
    return this.requestJson<{ windows: Record<string, unknown>[] }>(this.endpoint.windowBaseUrl, '/v1/windows');
  }

  async focusWindow(id: string): Promise<{ ok: boolean }> {
    return this.requestJson<{ ok: boolean }>(
      this.endpoint.windowBaseUrl,
      `/v1/windows/${encodeURIComponent(id)}/focus`,
      { method: 'POST' },
    );
  }

  async mkdir(dirPath: string, parents = true): Promise<{ ok: boolean }> {
    return this.requestJson<{ ok: boolean }>(this.endpoint.execBaseUrl, '/v1/files/mkdir', {
      method: 'POST',
      body: JSON.stringify({ path: dirPath, parents }),
    });
  }

  async removeFile(filePath: string, recursive = false): Promise<{ ok: boolean }> {
    return this.requestJson<{ ok: boolean }>(this.endpoint.execBaseUrl, '/v1/files/remove', {
      method: 'POST',
      body: JSON.stringify({ path: filePath, recursive }),
    });
  }

  async createFork(opts: { name?: string; gui?: boolean; width?: number; height?: number } = {}): Promise<BoxdFork> {
    return this.requestJson<BoxdFork>(this.endpoint.execBaseUrl, '/v1/forks', {
      method: 'POST',
      body: JSON.stringify(opts),
    });
  }

  async listForks(): Promise<{ forks: BoxdFork[] }> {
    return this.requestJson<{ forks: BoxdFork[] }>(this.endpoint.execBaseUrl, '/v1/forks');
  }

  async deleteFork(id: number, purge = false): Promise<{ ok: boolean }> {
    return this.requestJson<{ ok: boolean }>(
      this.endpoint.execBaseUrl,
      `/v1/forks/${id}${purge ? '?purge=1' : ''}`,
      { method: 'DELETE' },
    );
  }

  async parkFork(id: number, parked = true): Promise<BoxdFork & { parked?: boolean }> {
    return this.requestJson<BoxdFork & { parked?: boolean }>(
      this.endpoint.execBaseUrl,
      `/v1/forks/${id}/park`,
      { method: 'POST', body: JSON.stringify({ parked }) },
    );
  }

  async clipboardGet(): Promise<{ text: string }> {
    return this.requestJson<{ text: string }>(this.endpoint.windowBaseUrl, '/v1/clipboard');
  }

  async clipboardSet(text: string): Promise<{ ok: boolean }> {
    return this.requestJson<{ ok: boolean }>(this.endpoint.windowBaseUrl, '/v1/clipboard', {
      method: 'POST',
      body: JSON.stringify({ text }),
    });
  }

  async setTimezone(timezone: string): Promise<{ ok: boolean; timezone: string }> {
    return this.requestJson<{ ok: boolean; timezone: string }>(this.endpoint.execBaseUrl, '/v1/system/timezone', {
      method: 'POST',
      body: JSON.stringify({ timezone }),
    });
  }

  async doctor(): Promise<Record<string, unknown>> {
    return this.requestJson<Record<string, unknown>>(this.endpoint.execBaseUrl, '/v1/doctor');
  }
}

const VNC_TICKET_TTL_MS = 30 * 60 * 1000; // Fixed 30m absolute expiry (no infinite sliding extension)

interface VncTicketEntry {
  agentId: string;
  slot: 'desktop' | 'fork';
  token: string;
  deviceId?: string;
  userId?: string;
  boxId?: string;
  expiresAtMs: number;
}

export interface VncViewerRecord {
  id: string;
  agentId: string;
  slot: 'desktop' | 'fork';
  userId?: string;
  deviceId?: string;
  connectedAtMs: number;
  remoteAddr?: string;
}

export type ScreenSeatMode = 'agent' | 'user' | 'shared';

/**
 * Identify Instabox cloud machines by explicit provider kind (including custom gateways)
 * or by the `.instabox.tech` published port hostname suffix (matching PR #324).
 */
export function isInstaboxBoxTarget(
  boxKind: RegisteredBoxKind | 'host' | 'none' | undefined,
  endpoint?: { execBaseUrl?: string; windowBaseUrl?: string } | null,
): boolean {
  if (boxKind === 'instabox') return true;
  for (const rawUrl of [endpoint?.execBaseUrl, endpoint?.windowBaseUrl]) {
    if (!rawUrl) continue;
    try {
      const host = new URL(rawUrl).hostname.toLowerCase();
      if (host.endsWith('.instabox.tech')) return true;
    } catch {
      // ignore malformed URL
    }
  }
  return false;
}

export class BoxManager {
  private readonly vncTickets = new Map<string, VncTicketEntry>();
  private readonly vncViewers = new Map<string, VncViewerRecord>();
  private readonly screenSeats = new Map<string, ScreenSeatMode>();
  private readonly bootstrappedForks = new Set<number>();
  private readonly hostClients = new Map<string, HostLocalBoxClient>();
  private readonly ensuringBoxes = new Map<string, Promise<ForeverBoxStatus>>();
  private readonly verifiedForks = new Map<string, { execUrl: string; verifiedAtMs: number }>();

  private static readonly FORK_HEALTH_CACHE_TTL_MS = 10_000;

  isTransportError(err: unknown): boolean {
    if (!err || err instanceof BoxdError) return false;
    const e = err as { name?: string; message?: string; code?: string; cause?: { code?: string; message?: string } };
    const code = String(e.code ?? e.cause?.code ?? '').toUpperCase();
    const transportCodes = new Set([
      'ECONNREFUSED',
      'ECONNRESET',
      'EPIPE',
      'ETIMEDOUT',
      'ENOTFOUND',
      'UND_ERR_CONNECT_TIMEOUT',
      'UND_ERR_SOCKET',
      'UND_ERR_HEADERS_TIMEOUT',
    ]);
    if (transportCodes.has(code)) return true;
    const msg = `${e.message ?? ''} ${e.cause?.message ?? ''}`;
    if (/ECONNREFUSED|ECONNRESET|EPIPE|ETIMEDOUT|fetch failed/i.test(msg)) return true;
    if (err instanceof TypeError && /fetch failed|network|socket|connect/i.test(msg)) return true;
    return false;
  }

  private async bootstrapForkDesktop(forkId: number, forkClient: BoxdClient): Promise<void> {
    if (this.bootstrappedForks.has(forkId)) return;
    const script = [
      'D="${DISPLAY:-:1}"',
      '(feh --no-fehbg --bg-scale /usr/share/rokbot/wallpaper.png 2>/dev/null || xsetroot -solid "#1e293b" 2>/dev/null || true)',
      'has_tint2=0; for p in /proc/[0-9]*; do if [ "$(cat "$p/comm" 2>/dev/null)" = "tint2" ] && tr "\\0" "\\n" <"$p/environ" 2>/dev/null | grep -qx "DISPLAY=${D}"; then has_tint2=1; break; fi; done',
      'if [ "$has_tint2" = "0" ]; then (command -v setsid >/dev/null 2>&1 && setsid -f tint2 -c /etc/xdg/tint2/tint2rc >/tmp/tint2-"${D#:}".log 2>&1 </dev/null || nohup tint2 -c /etc/xdg/tint2/tint2rc >/tmp/tint2-"${D#:}".log 2>&1 </dev/null &); sleep 0.2; fi',
      'alive=0; for p in /proc/[0-9]*; do if [ "$(cat "$p/comm" 2>/dev/null)" = "tint2" ] && tr "\\0" "\\n" <"$p/environ" 2>/dev/null | grep -qx "DISPLAY=${D}"; then alive=1; break; fi; done',
      'echo "tint2_alive=${alive}"',
    ].join('; ');
    try {
      const res = await forkClient.exec({ cmd: ['sh', '-lc', script], timeoutMs: 4000 });
      if (res.stdout?.includes('tint2_alive=1')) {
        this.bootstrappedForks.add(forkId);
      }
    } catch {
      this.bootstrappedForks.delete(forkId);
    }
  }

  constructor(
    private readonly db: HostDatabase,
    private readonly opts: {
      boxMode?: BoxMode;
      defaultExecUrl?: string;
      defaultWindowUrl?: string;
      defaultVncUrl?: string;
      defaultDesktopVncUrl?: string;
      defaultBoxToken?: string;
      hostWorkspaceDir?: string;
      hostWorkspaceIsolation?: HostWorkspaceIsolationMode;
      hostAllowedRoots?: string[];
      hostFullFs?: boolean;
      hostGuiEnabled?: boolean;
      hostVncUrl?: string;
      hostVncUsername?: string;
      hostVncPassword?: string;
      hostVersion?: string;
      fetchImpl?: typeof fetch;
    } = {},
  ) {}

  getFetchImpl(): typeof fetch {
    return this.opts.fetchImpl ?? globalThis.fetch;
  }

  private static normalizeMode(raw: unknown): BoxMode | null {
    if (typeof raw !== 'string') return null;
    const v = raw.trim().toLowerCase();
    if (v === 'local' || v === 'compose' || v === 'builtin') return 'local';
    if (v === 'remote' || v === 'host' || v === 'none') return v;
    if (v === 'disabled' || v === 'off' || v === 'no-box' || v === 'nobox') return 'none';
    if (v === 'self') return 'host';
    return null;
  }

  private static normalizeWorkspaceIsolation(raw: unknown): HostWorkspaceIsolationMode | null {
    if (typeof raw !== 'string') return null;
    const v = raw.trim().toLowerCase();
    if (v === 'isolated' || v === 'per-agent' || v === 'per_agent' || v === '1' || v === 'true' || v === 'on') {
      return 'isolated';
    }
    if (v === 'shared' || v === '0' || v === 'false' || v === 'off') {
      return 'shared';
    }
    return null;
  }

  private static assertSafeAgentSegment(agentId: string): string {
    const trimmed = String(agentId ?? '').trim();
    if (!trimmed || trimmed === '.' || trimmed === '..' || trimmed.includes('..') || /[/\\\0]/.test(trimmed)) {
      throw new HttpError(400, 'Invalid agent ID');
    }
    return trimmed;
  }

  getConfig(): BoxRuntimeConfig {
    const stored = this.db.getJsonScope<Partial<BoxRuntimeConfig> | null>('box_config', null) ?? {};
    const envMode = BoxManager.normalizeMode(process.env.ROKBOT_BOX_MODE);
    const storedMode = BoxManager.normalizeMode(stored.mode);
    const optMode = BoxManager.normalizeMode(this.opts.boxMode);
    const mode: BoxMode = storedMode ?? optMode ?? envMode ?? 'remote';

    const envRoots = (process.env.ROKBOT_HOST_BOX_ROOTS ?? '')
      .split(path.delimiter)
      .map((s) => s.trim())
      .filter(Boolean);
    const hostAllowedRoots =
      Array.isArray(stored.hostAllowedRoots) && stored.hostAllowedRoots.length > 0
        ? stored.hostAllowedRoots.map(String).filter(Boolean)
        : this.opts.hostAllowedRoots ?? envRoots;

    const envFullFs = process.env.ROKBOT_HOST_BOX_FULL_FS === '1' || process.env.ROKBOT_HOST_BOX_FULL_FS === 'true';
    const envIsolation = BoxManager.normalizeWorkspaceIsolation(process.env.ROKBOT_HOST_PER_AGENT_WORKSPACE);
    const storedIsolation = BoxManager.normalizeWorkspaceIsolation(stored.hostWorkspaceIsolation);
    const optIsolation = BoxManager.normalizeWorkspaceIsolation(this.opts.hostWorkspaceIsolation);
    const hostWorkspaceIsolation: HostWorkspaceIsolationMode = storedIsolation ?? optIsolation ?? envIsolation ?? 'shared';
    const envGuiRaw = (process.env.ROKBOT_HOST_BOX_GUI ?? '').trim().toLowerCase();
    const envGuiEnabled = envGuiRaw ? envGuiRaw !== '0' && envGuiRaw !== 'false' && envGuiRaw !== 'off' : true;

    const nonEmptyUrl = (v: unknown): string | undefined =>
      typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
    const nonEmptyToken = (v: unknown): string | undefined =>
      typeof v === 'string' && v.trim() !== '' ? v : undefined;
    const runningInDocker = fs.existsSync('/.dockerenv');
    const resolveUrl = (storedVal: unknown, optVal: unknown, envVal: unknown): string =>
      resolveStoredOrEnvBoxUrl(storedVal, optVal, envVal, runningInDocker);

    return {
      mode,
      remoteExecUrl: resolveUrl(stored.remoteExecUrl, this.opts.defaultExecUrl, process.env.ROKBOT_BOX_EXEC_URL),
      remoteWindowUrl: resolveUrl(stored.remoteWindowUrl, this.opts.defaultWindowUrl, process.env.ROKBOT_BOX_WINDOW_URL),
      remoteVncUrl: resolveUrl(
        stored.remoteVncUrl,
        this.opts.defaultVncUrl,
        nonEmptyUrl(process.env.ROKBOT_BOX_VNC_URL) ?? process.env.ROKBOT_BOX_NOVNC_URL,
      ),
      remoteDesktopVncUrl: resolveUrl(
        stored.remoteDesktopVncUrl,
        this.opts.defaultDesktopVncUrl,
        process.env.ROKBOT_BOX_DESKTOP_VNC_URL,
      ),
      remoteToken:
        nonEmptyToken(stored.remoteToken) ??
        nonEmptyToken(this.opts.defaultBoxToken) ??
        nonEmptyToken(process.env.ROKBOT_BOX_TOKEN) ??
        '',
      hostWorkspaceDir: (typeof stored.hostWorkspaceDir === 'string' && stored.hostWorkspaceDir.trim())
        ? stored.hostWorkspaceDir.trim()
        : (this.opts.hostWorkspaceDir || process.env.ROKBOT_HOST_BOX_WORKSPACE || path.join(this.db.dataDir, 'host-workspace')),
      hostWorkspaceIsolation,
      hostAllowedRoots,
      hostFullFs: typeof stored.hostFullFs === 'boolean'
        ? stored.hostFullFs
        : (this.opts.hostFullFs ?? envFullFs),
      hostGuiEnabled: typeof stored.hostGuiEnabled === 'boolean'
        ? stored.hostGuiEnabled
        : (this.opts.hostGuiEnabled ?? envGuiEnabled),
      hostVncUrl:
        nonEmptyUrl(stored.hostVncUrl) ??
        nonEmptyUrl(this.opts.hostVncUrl) ??
        nonEmptyUrl(process.env.ROKBOT_HOST_BOX_VNC_URL) ??
        '',
      hostVncUsername:
        nonEmptyUrl(stored.hostVncUsername) ??
        nonEmptyUrl(this.opts.hostVncUsername) ??
        nonEmptyUrl(process.env.ROKBOT_HOST_BOX_VNC_USERNAME) ??
        '',
      hostVncPassword:
        nonEmptyToken(stored.hostVncPassword) ??
        nonEmptyToken(this.opts.hostVncPassword) ??
        nonEmptyToken(process.env.ROKBOT_HOST_BOX_VNC_PASSWORD) ??
        '',
    };
  }

  getPublicConfig(): PublicBoxRuntimeConfig {
    const { remoteToken, hostVncPassword, ...rest } = this.getConfig();
    return {
      ...rest,
      hasRemoteToken: Boolean(remoteToken),
      hasHostVncPassword: Boolean(hostVncPassword),
    };
  }

  updateConfig(patch: Partial<BoxRuntimeConfig> & { clearHostVncPassword?: boolean }): BoxRuntimeConfig {
    const current = this.getConfig();
    const nextMode = patch.mode !== undefined ? BoxManager.normalizeMode(patch.mode) : current.mode;
    if (!nextMode) {
      throw new HttpError(400, 'Invalid box mode (expected local, remote, host, or none)');
    }
    const nextToken =
      typeof patch.remoteToken === 'string' &&
      patch.remoteToken.trim() !== '' &&
      patch.remoteToken.trim() !== '••••••••'
        ? patch.remoteToken
        : current.remoteToken;
    const nextHostVncPassword = patch.clearHostVncPassword
      ? ''
      : typeof patch.hostVncPassword === 'string' &&
          patch.hostVncPassword !== '' &&
          patch.hostVncPassword !== '••••••••'
        ? patch.hostVncPassword
        : current.hostVncPassword;

    let nextWorkspaceIsolation = current.hostWorkspaceIsolation;
    if (patch.hostWorkspaceIsolation !== undefined) {
      const normalizedIsolation = BoxManager.normalizeWorkspaceIsolation(patch.hostWorkspaceIsolation);
      if (!normalizedIsolation) {
        throw new HttpError(400, 'Invalid hostWorkspaceIsolation (expected shared or isolated)');
      }
      nextWorkspaceIsolation = normalizedIsolation;
    }

    const next: BoxRuntimeConfig = {
      mode: nextMode,
      remoteExecUrl: typeof patch.remoteExecUrl === 'string' ? patch.remoteExecUrl.trim() : current.remoteExecUrl,
      remoteWindowUrl: typeof patch.remoteWindowUrl === 'string' ? patch.remoteWindowUrl.trim() : current.remoteWindowUrl,
      remoteVncUrl: typeof patch.remoteVncUrl === 'string' ? patch.remoteVncUrl.trim() : current.remoteVncUrl,
      remoteDesktopVncUrl:
        typeof patch.remoteDesktopVncUrl === 'string' ? patch.remoteDesktopVncUrl.trim() : current.remoteDesktopVncUrl,
      remoteToken: nextToken,
      hostWorkspaceDir:
        typeof patch.hostWorkspaceDir === 'string' && patch.hostWorkspaceDir.trim()
          ? patch.hostWorkspaceDir.trim()
          : current.hostWorkspaceDir,
      hostWorkspaceIsolation: nextWorkspaceIsolation,
      hostAllowedRoots: Array.isArray(patch.hostAllowedRoots)
        ? patch.hostAllowedRoots.map((s) => String(s).trim()).filter(Boolean)
        : current.hostAllowedRoots,
      hostFullFs: typeof patch.hostFullFs === 'boolean' ? patch.hostFullFs : current.hostFullFs,
      hostGuiEnabled: typeof patch.hostGuiEnabled === 'boolean' ? patch.hostGuiEnabled : current.hostGuiEnabled,
      hostVncUrl: typeof patch.hostVncUrl === 'string' ? patch.hostVncUrl.trim() : current.hostVncUrl,
      hostVncUsername:
        typeof patch.hostVncUsername === 'string' ? patch.hostVncUsername.trim() : current.hostVncUsername,
      hostVncPassword: nextHostVncPassword,
    };

    this.db.setJsonScope('box_config', next);
    this.hostClients.clear();
    this.verifiedForks.clear();
    try {
      this.db.db.prepare('DELETE FROM boxes').run();
    } catch {
      // ignore
    }
    // Keep built-in local box record synchronized with box_config when present
    if (next.remoteExecUrl) {
      const reg = this.readRegistryState();
      const idx = reg.boxes.findIndex((b) => b.id === 'local' && b.builtin);
      if (idx >= 0) {
        const prev = reg.boxes[idx]!;
        reg.boxes[idx] = {
          ...prev,
          kind: isLocalHostUrl(next.remoteExecUrl) ? 'local' : 'remote',
          endpoint: {
            execUrl: next.remoteExecUrl,
            ...(next.remoteWindowUrl ? { windowUrl: next.remoteWindowUrl } : {}),
            ...(next.remoteVncUrl ? { vncUrl: next.remoteVncUrl } : {}),
            ...(next.remoteDesktopVncUrl ? { desktopVncUrl: next.remoteDesktopVncUrl } : {}),
            ...(next.remoteToken ? { token: next.remoteToken } : {}),
          },
          updatedAtMs: Date.now(),
        };
        this.writeRegistryState(reg);
      }
    }
    return next;
  }

  /* ==================== MULTI-BOX REGISTRY & POLICIES ==================== */

  private readRegistryState(): BoxRegistryState {
    const raw = this.db.getJsonScope<unknown>('box_registry', null);
    return normalizeBoxRegistryState(raw);
  }

  private writeRegistryState(state: BoxRegistryState): void {
    assertNoPersistedApiKey(state, 'box_registry');
    this.db.setJsonScope('box_registry', state);
  }

  private buildSyntheticLocalBox(): RegisteredBoxRecord | null {
    const cfg = this.getConfig();
    const execUrl = cfg.remoteExecUrl || this.opts.defaultExecUrl || process.env.ROKBOT_BOX_EXEC_URL || '';
    if (!execUrl) return null;
    const now = Date.now();
    const kind: RegisteredBoxKind =
      cfg.mode === 'local' || isLocalHostUrl(execUrl) ? 'local' : 'remote';
    return {
      id: 'local',
      name: kind === 'local' ? '本机 Box' : '默认执行节点',
      kind,
      builtin: true,
      enabled: true,
      isDefault: true,
      hasDesktop: true,
      status: 'unknown',
      endpoint: {
        execUrl,
        ...(cfg.remoteWindowUrl ? { windowUrl: cfg.remoteWindowUrl } : {}),
        ...(cfg.remoteVncUrl ? { vncUrl: cfg.remoteVncUrl } : {}),
        ...(cfg.remoteDesktopVncUrl ? { desktopVncUrl: cfg.remoteDesktopVncUrl } : {}),
        privateNetwork: isLocalHostUrl(execUrl),
        ...(cfg.remoteToken ? { token: cfg.remoteToken } : {}),
      },
      createdAtMs: now,
      updatedAtMs: now,
    };
  }

  private getEffectiveRegistryState(): BoxRegistryState {
    const state = this.readRegistryState();
    const hasBuiltinLocal = state.boxes.some((b) => b.id === 'local');
    const cfg = this.getConfig();
    const localExecUrl = cfg.remoteExecUrl || this.opts.defaultExecUrl || process.env.ROKBOT_BOX_EXEC_URL || '';
    if (!hasBuiltinLocal && localExecUrl) {
      const synth = this.buildSyntheticLocalBox();
      if (synth) {
        const hasAnyDefault = state.boxes.some((b) => b.isDefault && b.enabled);
        synth.isDefault = !hasAnyDefault;
        state.boxes = [synth, ...state.boxes];
      }
    }
    if (!fs.existsSync('/.dockerenv')) {
      state.boxes = state.boxes.map((b) => {
        if (b.id !== 'local' || !b.builtin || !b.endpoint?.execUrl || !isDockerInternalBoxUrl(b.endpoint.execUrl)) {
          return b;
        }
        const nextExec = resolveStoredOrEnvBoxUrl(
          b.endpoint.execUrl,
          cfg.remoteExecUrl,
          process.env.ROKBOT_BOX_EXEC_URL,
          false,
        );
        if (!nextExec || nextExec === b.endpoint.execUrl) return b;
        const nextWindow = resolveStoredOrEnvBoxUrl(
          b.endpoint.windowUrl,
          cfg.remoteWindowUrl,
          process.env.ROKBOT_BOX_WINDOW_URL,
          false,
        );
        const nextVnc = resolveStoredOrEnvBoxUrl(
          b.endpoint.vncUrl,
          cfg.remoteVncUrl,
          process.env.ROKBOT_BOX_VNC_URL ?? process.env.ROKBOT_BOX_NOVNC_URL,
          false,
        );
        const nextDesktopVnc = resolveStoredOrEnvBoxUrl(
          b.endpoint.desktopVncUrl,
          cfg.remoteDesktopVncUrl,
          process.env.ROKBOT_BOX_DESKTOP_VNC_URL,
          false,
        );
        return {
          ...b,
          kind: isLocalHostUrl(nextExec) ? 'local' : b.kind,
          endpoint: {
            ...b.endpoint,
            execUrl: nextExec,
            ...(nextWindow ? { windowUrl: nextWindow } : {}),
            ...(nextVnc ? { vncUrl: nextVnc } : {}),
            ...(nextDesktopVnc ? { desktopVncUrl: nextDesktopVnc } : {}),
            privateNetwork: isLocalHostUrl(nextExec),
          },
        };
      });
    }
    // Ensure at most one enabled box is marked default (or first enabled if none marked)
    const enabledBoxes = state.boxes.filter((b) => b.enabled !== false);
    if (enabledBoxes.length > 0) {
      const existingDef = enabledBoxes.find((b) => b.isDefault);
      const chosenId = existingDef ? existingDef.id : enabledBoxes[0]!.id;
      state.boxes = state.boxes.map((b) => ({ ...b, isDefault: b.id === chosenId }));
    }
    return state;
  }

  private persistEffectiveBox(entry: RegisteredBoxRecord): RegisteredBoxRecord {
    const state = this.readRegistryState();
    const idx = state.boxes.findIndex((b) => b.id === entry.id);
    if (idx >= 0) {
      state.boxes[idx] = entry;
    } else {
      state.boxes.push(entry);
    }
    this.writeRegistryState(state);
    return entry;
  }

  listRegisteredBoxes(): PublicRegisteredBoxRecord[] {
    return this.getEffectiveRegistryState().boxes.map((b) => publicBoxRecord(b));
  }

  getRegisteredBox(id: string): PublicRegisteredBoxRecord | null {
    const found = this.getEffectiveRegistryState().boxes.find((b) => b.id === id);
    return found ? publicBoxRecord(found) : null;
  }

  getDefaultRegisteredBox(): PublicRegisteredBoxRecord | null {
    const boxes = this.getEffectiveRegistryState().boxes;
    const def = boxes.find((b) => b.isDefault && b.enabled !== false) ?? boxes.find((b) => b.enabled !== false);
    return def ? publicBoxRecord(def) : null;
  }

  addRegisteredBox(input: Record<string, unknown>): PublicRegisteredBoxRecord {
    assertNoPersistedApiKey(input, 'box');
    const kind = validateBoxKind(input.kind ?? 'remote');
    const name = String(input.name ?? '').trim() || (kind === 'instabox' ? 'Instabox 云电脑' : kind === 'local' ? '本机 Box' : '远程执行节点');
    const state = this.readRegistryState();
    const id = input.id !== undefined && String(input.id).trim()
      ? validateBoxId(input.id)
      : slugifyBoxId(name, kind);
    if (state.boxes.some((b) => b.id === id) || (id === 'local' && this.buildSyntheticLocalBox())) {
      throw new HttpError(409, `Box "${id}" already exists`);
    }
    const epInput = (input.endpoint && typeof input.endpoint === 'object'
      ? (input.endpoint as Record<string, unknown>)
      : input) as Record<string, unknown>;
    const endpoint = validateBoxEndpoint(kind, epInput);
    const now = Date.now();
    const enabled = input.enabled !== false;
    const makeDefault = input.isDefault === true && enabled;
    const entry: RegisteredBoxRecord = {
      id,
      name,
      kind,
      builtin: false,
      enabled,
      isDefault: makeDefault,
      hasDesktop: input.hasDesktop !== false,
      status: enabled ? 'unknown' : 'disabled',
      endpoint,
      providerConfig:
        input.providerConfig && typeof input.providerConfig === 'object' && !Array.isArray(input.providerConfig)
          ? (input.providerConfig as Record<string, unknown>)
          : {},
      createdAtMs: now,
      updatedAtMs: now,
    };
    if (makeDefault) {
      state.boxes = state.boxes.map((b) => ({ ...b, isDefault: false }));
    }
    state.boxes.push(entry);
    this.writeRegistryState(state);
    return publicBoxRecord(this.getEffectiveRegistryState().boxes.find((b) => b.id === id) ?? entry);
  }

  upsertInstaboxRegisteredBox(params: {
    machineId: string;
    name: string;
    endpointUrl: string;
    nodeToken: string;
    edgeCookie: string;
    gatewayPort: number;
    desktopReady: boolean;
    ok: boolean;
    lastError?: string | null;
    setAsDefault?: boolean;
  }): PublicRegisteredBoxRecord {
    assertNoPersistedApiKey({ name: params.name, endpointUrl: params.endpointUrl }, 'instabox');
    const state = this.readRegistryState();
    const existingIdx = state.boxes.findIndex(
      (b) => b.kind === 'instabox' && b.providerConfig?.machineId === params.machineId,
    );
    const now = Date.now();
    const id =
      existingIdx >= 0
        ? state.boxes[existingIdx]!.id
        : slugifyBoxId(params.name || `instabox-${params.machineId}`, 'instabox');
    const prev = existingIdx >= 0 ? state.boxes[existingIdx]! : null;
    const entry: RegisteredBoxRecord = {
      id,
      name: params.name || prev?.name || `Instabox (${params.machineId})`,
      kind: 'instabox',
      builtin: false,
      enabled: true,
      isDefault: params.setAsDefault === true || Boolean(prev?.isDefault),
      hasDesktop: params.desktopReady || prev?.hasDesktop !== false,
      status: params.ok ? 'running' : 'starting',
      endpoint: {
        url: params.endpointUrl.replace(/\/+$/, ''),
        privateNetwork: false,
        token: params.nodeToken,
        edgeCookie: params.edgeCookie,
      },
      providerConfig: {
        machineId: params.machineId,
        gatewayPort: params.gatewayPort,
        access: 'private',
      },
      createdAtMs: prev?.createdAtMs ?? now,
      updatedAtMs: now,
      lastCheckedAtMs: now,
      lastError: params.lastError ? redactBoxSecrets(params.lastError, [params.nodeToken, params.edgeCookie]) : null,
    };
    if (params.setAsDefault === true) {
      // Materialize synthetic local box as non-default so setAsDefault actually overrides it
      const synth = this.buildSyntheticLocalBox();
      if (synth && !state.boxes.some((b) => b.id === 'local')) {
        synth.isDefault = false;
        state.boxes.unshift(synth);
      }
      state.boxes = state.boxes.map((b) => ({ ...b, isDefault: false }));
    }
    const writeIdx = state.boxes.findIndex((b) => b.id === id);
    if (writeIdx >= 0) {
      state.boxes[writeIdx] = entry;
    } else {
      state.boxes.push(entry);
    }
    this.writeRegistryState(state);
    this.invalidateAgentBoxesForBoxId(id);
    return publicBoxRecord(this.getEffectiveRegistryState().boxes.find((b) => b.id === id) ?? entry);
  }

  updateRegisteredBox(id: string, patch: Record<string, unknown>): PublicRegisteredBoxRecord {
    assertNoPersistedApiKey(patch, 'box');
    const eff = this.getEffectiveRegistryState();
    const current = eff.boxes.find((b) => b.id === id);
    if (!current) {
      throw new HttpError(404, `Box "${id}" not found`);
    }
    const nextKind = patch.kind !== undefined && !current.builtin ? validateBoxKind(patch.kind) : current.kind;
    const epInput =
      patch.endpoint && typeof patch.endpoint === 'object'
        ? (patch.endpoint as Record<string, unknown>)
        : patch;
    const nextEndpoint = validateBoxEndpoint(nextKind, epInput, current.endpoint);
    const nextEnabled = patch.enabled !== undefined ? Boolean(patch.enabled) : current.enabled;
    const nextName =
      typeof patch.name === 'string' && patch.name.trim() ? patch.name.trim() : current.name;
    const updated: RegisteredBoxRecord = {
      ...current,
      name: nextName,
      kind: nextKind,
      enabled: nextEnabled,
      isDefault: patch.isDefault === true ? true : patch.isDefault === false ? false : current.isDefault,
      hasDesktop: patch.hasDesktop !== undefined ? Boolean(patch.hasDesktop) : current.hasDesktop,
      status: !nextEnabled ? 'disabled' : current.status === 'disabled' ? 'unknown' : current.status,
      endpoint: nextEndpoint,
      providerConfig:
        patch.providerConfig && typeof patch.providerConfig === 'object' && !Array.isArray(patch.providerConfig)
          ? { ...(current.providerConfig ?? {}), ...(patch.providerConfig as Record<string, unknown>) }
          : current.providerConfig,
      updatedAtMs: Date.now(),
    };
    const state = this.readRegistryState();
    if (patch.isDefault === true && nextEnabled) {
      const synth = this.buildSyntheticLocalBox();
      if (synth && !state.boxes.some((b) => b.id === 'local')) {
        synth.isDefault = false;
        state.boxes.unshift(synth);
      }
      state.boxes = state.boxes.map((b) => ({ ...b, isDefault: false }));
    }
    const idx = state.boxes.findIndex((b) => b.id === id);
    if (idx >= 0) {
      state.boxes[idx] = updated;
    } else {
      state.boxes.push(updated);
    }
    this.writeRegistryState(state);
    this.invalidateAgentBoxesForBoxId(id);
    return publicBoxRecord(this.getEffectiveRegistryState().boxes.find((b) => b.id === id) ?? updated);
  }

  removeRegisteredBox(id: string): { ok: true; id: string } {
    const eff = this.getEffectiveRegistryState();
    const existing = eff.boxes.find((b) => b.id === id);
    if (!existing) {
      throw new HttpError(404, `Box "${id}" not found`);
    }
    if (existing.builtin) {
      throw new HttpError(400, 'Built-in local Box cannot be deleted');
    }
    const state = this.readRegistryState();
    state.boxes = state.boxes.filter((b) => b.id !== id);
    this.writeRegistryState(state);
    this.invalidateAgentBoxesForBoxId(id);
    return { ok: true, id };
  }

  setDefaultRegisteredBox(id: string): PublicRegisteredBoxRecord {
    const eff = this.getEffectiveRegistryState();
    const target = eff.boxes.find((b) => b.id === id);
    if (!target) throw new HttpError(404, `Box "${id}" not found`);
    if (target.enabled === false) throw new HttpError(400, `Cannot set disabled box "${id}" as default`);

    const state = this.readRegistryState();
    const synth = this.buildSyntheticLocalBox();
    if (synth && !state.boxes.some((b) => b.id === 'local')) {
      synth.isDefault = false;
      state.boxes.unshift(synth);
    }
    state.boxes = state.boxes.map((b) => ({
      ...b,
      isDefault: b.id === id,
      ...(b.id === id ? { updatedAtMs: Date.now() } : {}),
    }));
    this.writeRegistryState(state);
    // Clear cached runtime box rows for agents inheriting the default box
    this.verifiedForks.clear();
    this.db.db.prepare("DELETE FROM boxes").run();
    const res = this.getEffectiveRegistryState().boxes.find((b) => b.id === id)!;
    return publicBoxRecord(res);
  }

  async testRegisteredBox(id: string): Promise<{
    ok: boolean;
    id: string;
    status: RegisteredBoxStatus;
    health?: Record<string, unknown>;
    error?: string;
    box: PublicRegisteredBoxRecord;
  }> {
    const eff = this.getEffectiveRegistryState();
    const entry = eff.boxes.find((b) => b.id === id);
    if (!entry) throw new HttpError(404, `Box "${id}" not found`);
    const derived = deriveEndpointsFromBox(entry, this.getConfig().remoteToken);
    if (!derived) {
      const updated: RegisteredBoxRecord = {
        ...entry,
        status: 'unavailable',
        lastCheckedAtMs: Date.now(),
        lastError: 'Missing endpoint URL',
        updatedAtMs: Date.now(),
      };
      this.persistEffectiveBox(updated);
      return { ok: false, id, status: 'unavailable', error: 'Missing endpoint URL', box: publicBoxRecord(updated) };
    }
    const secrets = [derived.token, derived.edgeCookie].filter((s): s is string => Boolean(s));
    const client = new BoxdClient(derived, this.getFetchImpl());
    try {
      const health = await client.health(Boolean(derived.token), 4000);
      const ready = health.ready !== false && health.ok !== false;
      const status: RegisteredBoxStatus = ready ? 'running' : 'starting';
      const updated: RegisteredBoxRecord = {
        ...entry,
        status,
        lastCheckedAtMs: Date.now(),
        lastError: null,
        updatedAtMs: Date.now(),
      };
      this.persistEffectiveBox(updated);
      return { ok: ready, id, status, health, box: publicBoxRecord(updated) };
    } catch (err) {
      const msg = redactBoxSecrets(err instanceof Error ? err.message : String(err), secrets);
      const updated: RegisteredBoxRecord = {
        ...entry,
        status: 'unavailable',
        lastCheckedAtMs: Date.now(),
        lastError: msg,
        updatedAtMs: Date.now(),
      };
      this.persistEffectiveBox(updated);
      return { ok: false, id, status: 'unavailable', error: msg, box: publicBoxRecord(updated) };
    }
  }

  private invalidateAgentBoxRow(agentId: string): void {
    this.verifiedForks.delete(agentId);
    try {
      this.db.db.prepare('DELETE FROM boxes WHERE agent_id = ?').run(agentId);
    } catch {
      // ignore
    }
  }

  private invalidateAgentBoxesForBoxId(boxId: string): void {
    const state = this.readRegistryState();
    const eff = this.getEffectiveRegistryState();
    const target = eff.boxes.find((b) => b.id === boxId);
    const isDefault = Boolean(target?.isDefault || eff.boxes.find((b) => b.isDefault)?.id === boxId);
    for (const [botId, bound] of Object.entries(state.botBindings)) {
      if (bound === boxId) this.invalidateAgentBoxRow(botId);
    }
    for (const [userId, cfg] of Object.entries(state.userBoxes)) {
      if (cfg.executionBoxId === boxId) this.invalidateAgentBoxesForUser(userId);
    }
    const perUser = state.tenantBoxPolicy?.advanced?.perUserOverrides ?? {};
    for (const [userId, ov] of Object.entries(perUser)) {
      if (ov?.executionBoxId === boxId) this.invalidateAgentBoxesForUser(userId);
    }
    if (isDefault) {
      try {
        const allAgents = this.db.db.prepare('SELECT id FROM agents').all() as Array<{ id: string }>;
        for (const a of allAgents) {
          if (!state.botBindings[a.id]) this.invalidateAgentBoxRow(a.id);
        }
      } catch {
        // ignore
      }
    }
  }

  private invalidateAgentBoxesForUser(userId: string): void {
    try {
      const agents = this.db.db
        .prepare('SELECT id FROM agents WHERE owner_user_id = ?')
        .all(userId) as Array<{ id: string }>;
      for (const a of agents) {
        this.invalidateAgentBoxRow(a.id);
      }
    } catch {
      // ignore
    }
  }

  listBotBindings(): Record<string, string> {
    return { ...this.readRegistryState().botBindings };
  }

  getBotBinding(botId: string): string | null {
    return this.readRegistryState().botBindings[botId] ?? null;
  }

  listBotWorkspaceDirs(): Record<string, string> {
    return { ...this.readRegistryState().botWorkspaceDirs };
  }

  getBotWorkspaceDir(botId: string): string | null {
    return this.readRegistryState().botWorkspaceDirs[botId] ?? null;
  }

  private collectKnownOtherBotIds(excludeBotId: string, state: BoxRegistryState): Set<string> {
    const ids = new Set<string>();
    try {
      const rows = this.db.db.prepare('SELECT id FROM agents').all() as Array<{ id: string }>;
      for (const r of rows) {
        if (r.id && r.id !== excludeBotId) ids.add(r.id);
      }
    } catch {
      // ignore if agents table is unavailable
    }
    for (const k of Object.keys(state.botBindings)) {
      if (k && k !== excludeBotId) ids.add(k);
    }
    for (const k of Object.keys(state.botWorkspaceDirs)) {
      if (k && k !== excludeBotId) ids.add(k);
    }
    for (const k of this.hostClients.keys()) {
      if (k && k !== excludeBotId) ids.add(k);
    }
    return ids;
  }

  private validateBotWorkspaceDir(safeBotId: string, rawWorkspaceDir: unknown, state: BoxRegistryState): string | null {
    if (rawWorkspaceDir === null) return null;
    if (typeof rawWorkspaceDir !== 'string') {
      throw new HttpError(400, 'workspaceDir must be a string or null');
    }
    if (rawWorkspaceDir.includes('\0')) {
      throw new HttpError(400, 'workspaceDir must not contain null bytes');
    }
    const trimmed = rawWorkspaceDir.trim();
    if (!trimmed) return null;
    if (!path.isAbsolute(trimmed)) {
      throw new HttpError(400, 'workspaceDir must be an absolute path');
    }
    const segments = trimmed.replace(/\\/g, '/').split('/');
    if (segments.includes('..')) {
      throw new HttpError(400, 'workspaceDir must not contain ".." path traversal segments');
    }

    const absTarget = path.resolve(trimmed);
    const realTarget = resolveLongestExistingRealPath(absTarget);
    try {
      assertNotProtectedHostPath(absTarget);
      assertNotProtectedHostPath(realTarget);
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : 'workspaceDir points to a protected host path');
    }

    const cfg = this.getConfig();
    const realSharedRoot = resolveLongestExistingRealPath(path.resolve(cfg.hostWorkspaceDir));
    const realAllowedRoots = cfg.hostAllowedRoots.map((r) => resolveLongestExistingRealPath(path.resolve(r)));
    const permittedBaseRoots = [realSharedRoot, ...realAllowedRoots];
    if (!permittedBaseRoots.some((root) => isSubPathOrSame(realTarget, root))) {
      throw new HttpError(400, 'workspaceDir must be inside hostWorkspaceDir or hostAllowedRoots');
    }
    if (realTarget === realSharedRoot) {
      throw new HttpError(400, 'workspaceDir cannot be the shared hostWorkspaceDir root itself (clear workspaceDir instead)');
    }

    const realAgentsDir = resolveLongestExistingRealPath(this.db.agentsDir);
    if (isSubPathOrSame(realTarget, realAgentsDir)) {
      throw new HttpError(400, 'workspaceDir cannot be inside host agents directory');
    }

    for (const otherId of this.collectKnownOtherBotIds(safeBotId, state)) {
      const otherDefaultDir = resolveLongestExistingRealPath(path.join(realSharedRoot, otherId));
      if (isSubPathOrSame(realTarget, otherDefaultDir) || isSubPathOrSame(otherDefaultDir, realTarget)) {
        throw new HttpError(
          400,
          `workspaceDir cannot point to another bot's isolated workspace directory (${otherId})`,
        );
      }
    }

    return absTarget;
  }

  private applyExecutionBoxIdBinding(
    state: BoxRegistryState,
    safeBotId: string,
    executionBoxId: unknown,
  ): string | null {
    const raw = String(executionBoxId ?? '').trim();
    if (!raw || raw.toLowerCase() === 'default') {
      delete state.botBindings[safeBotId];
      return null;
    }
    if (raw.toLowerCase() === 'none' || raw.toLowerCase() === 'host') {
      state.botBindings[safeBotId] = raw.toLowerCase();
      return raw.toLowerCase();
    }
    const safeBoxId = validateBoxId(raw);
    const eff = this.getEffectiveRegistryState();
    if (!eff.boxes.some((b) => b.id === safeBoxId)) {
      throw new HttpError(404, `Box "${safeBoxId}" not found`);
    }
    state.botBindings[safeBotId] = safeBoxId;
    return safeBoxId;
  }

  setBotBinding(botId: string, executionBoxId: unknown): { botId: string; executionBoxId: string | null } {
    const safeBotId = validateBotId(botId);
    const state = this.readRegistryState();
    const nextBoxId = this.applyExecutionBoxIdBinding(state, safeBotId, executionBoxId);
    this.writeRegistryState(state);
    this.hostClients.delete(safeBotId);
    this.invalidateAgentBoxRow(safeBotId);
    return { botId: safeBotId, executionBoxId: nextBoxId };
  }

  /**
   * Validate a per-bot `workspaceDir` override without persisting it.
   * Used by callers that must fail before creating an agent record (atomicity):
   * `CreateAgent` / `UpdateAgent` accept an optional `workspaceDir`.
   */
  validateBotWorkspaceDirForBot(botId: string, workspaceDir: unknown): string | null {
    const safeBotId = validateBotId(botId);
    const state = this.readRegistryState();
    return this.validateBotWorkspaceDir(safeBotId, workspaceDir, state);
  }

  setBotWorkspaceDir(botId: string, workspaceDir: unknown): { botId: string; workspaceDir: string | null } {
    const updated = this.updateBotBoxConfig(botId, { workspaceDir });
    return { botId: updated.botId, workspaceDir: updated.workspaceDir };
  }

  updateBotBoxConfig(
    botId: string,
    patch: { executionBoxId?: unknown; workspaceDir?: unknown },
  ): { botId: string; executionBoxId: string | null; workspaceDir: string | null } {
    const safeBotId = validateBotId(botId);
    const state = this.readRegistryState();
    if (Object.prototype.hasOwnProperty.call(patch, 'executionBoxId')) {
      this.applyExecutionBoxIdBinding(state, safeBotId, patch.executionBoxId);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'workspaceDir')) {
      const nextWs = this.validateBotWorkspaceDir(safeBotId, patch.workspaceDir, state);
      if (nextWs === null) {
        delete state.botWorkspaceDirs[safeBotId];
      } else {
        state.botWorkspaceDirs[safeBotId] = nextWs;
      }
    }
    this.writeRegistryState(state);
    this.hostClients.delete(safeBotId);
    this.invalidateAgentBoxRow(safeBotId);
    return {
      botId: safeBotId,
      executionBoxId: state.botBindings[safeBotId] ?? null,
      workspaceDir: state.botWorkspaceDirs[safeBotId] ?? null,
    };
  }

  clearBotBinding(botId: string): { botId: string; executionBoxId: null; workspaceDir: null } {
    const safeBotId = validateBotId(botId);
    const state = this.readRegistryState();
    delete state.botBindings[safeBotId];
    delete state.botWorkspaceDirs[safeBotId];
    this.writeRegistryState(state);
    this.hostClients.delete(safeBotId);
    this.invalidateAgentBoxRow(safeBotId);
    return { botId: safeBotId, executionBoxId: null, workspaceDir: null };
  }

  getTenantBoxPolicy(): TenantBoxPolicy {
    return this.getEffectiveRegistryState().tenantBoxPolicy;
  }

  updateTenantBoxPolicy(patch: unknown): TenantBoxPolicy {
    const state = this.readRegistryState();
    const next = validateTenantBoxPolicy(patch, state.tenantBoxPolicy);
    state.tenantBoxPolicy = next;
    this.writeRegistryState(state);
    return next;
  }

  listUserBoxes(): Record<string, UserBoxConfig> {
    return { ...this.readRegistryState().userBoxes };
  }

  getUserBoxConfig(userId: string): UserBoxConfig | null {
    return this.readRegistryState().userBoxes[userId] ?? null;
  }

  updateUserBoxConfig(userId: string, patch: Record<string, unknown>): UserBoxConfig {
    const state = this.readRegistryState();
    const prev = state.userBoxes[userId] ?? null;
    const defaultPreset =
      state.tenantBoxPolicy.mode === 'advanced'
        ? state.tenantBoxPolicy.advanced.pool.defaultPreset
        : state.tenantBoxPolicy.perUser.defaultPreset;
    const next = validateUserBoxConfig(patch, prev, defaultPreset);
    if (
      next.executionBoxId &&
      next.executionBoxId !== 'none' &&
      next.executionBoxId !== 'host'
    ) {
      const eff = this.getEffectiveRegistryState();
      if (!eff.boxes.some((b) => b.id === next.executionBoxId)) {
        throw new HttpError(404, `Box "${next.executionBoxId}" not found`);
      }
    }
    state.userBoxes[userId] = next;
    this.writeRegistryState(state);
    this.invalidateAgentBoxesForUser(userId);
    return next;
  }

  clearUserBoxConfig(userId: string): { ok: true; userId: string } {
    const state = this.readRegistryState();
    delete state.userBoxes[userId];
    this.writeRegistryState(state);
    this.invalidateAgentBoxesForUser(userId);
    return { ok: true, userId };
  }

  private resolveExplicitBoxId(
    boxId: string,
    source: 'bot' | 'user' | 'global',
    eff: BoxRegistryState,
    cfg: BoxRuntimeConfig,
  ): ResolvedAgentBox {
    const entry = eff.boxes.find((b) => b.id === boxId);
    if (!entry) {
      return {
        kind: 'unavailable',
        source,
        mode: cfg.mode,
        boxId,
        errorCode: 'E_BOX_UNAVAILABLE',
        reason: `Bound box "${boxId}" was deleted or not found. Refusing to fall back to another box.`,
      };
    }
    if (entry.enabled === false || entry.status === 'disabled') {
      return {
        kind: 'unavailable',
        source,
        mode: entry.kind === 'local' ? 'local' : 'remote',
        boxId: entry.id,
        boxName: entry.name,
        boxKind: entry.kind,
        errorCode: 'E_BOX_UNAVAILABLE',
        reason: `Bound box "${entry.name}" (${entry.id}) is disabled. Refusing to fall back to another box.`,
      };
    }
    const endpoint = deriveEndpointsFromBox(entry, cfg.remoteToken);
    if (!endpoint) {
      return {
        kind: 'unavailable',
        source,
        mode: entry.kind === 'local' ? 'local' : 'remote',
        boxId: entry.id,
        boxName: entry.name,
        boxKind: entry.kind,
        errorCode: 'E_BOX_UNAVAILABLE',
        reason: `Bound box "${entry.name}" (${entry.id}) has no valid endpoint.`,
      };
    }
    return {
      kind: 'box',
      source,
      mode: entry.kind === 'local' ? 'local' : 'remote',
      boxId: entry.id,
      boxName: entry.name,
      boxKind: entry.kind,
      endpoint,
    };
  }

  private isUserAdmin(userId?: string): boolean {
    if (!userId) return false;
    try {
      const row = this.db.db.prepare('SELECT role FROM users WHERE id = ?').get(userId) as { role?: string } | undefined;
      return row?.role === 'admin';
    } catch {
      return false;
    }
  }

  private guardHostModeForUser(resolved: ResolvedAgentBox, ownerUserId?: string): ResolvedAgentBox {
    if (resolved.kind === 'host' && ownerUserId && !this.isUserAdmin(ownerUserId)) {
      return {
        kind: 'none',
        source: resolved.source,
        mode: 'none',
        errorCode: 'E_NO_BOX',
        reason: 'Host execution mode is restricted to administrators.',
      };
    }
    return resolved;
  }

  resolveBoxForUser(userId: string): ResolvedAgentBox {
    const cfg = this.getConfig();
    const eff = this.getEffectiveRegistryState();
    const isAdmin = this.isUserAdmin(userId);
    const userCfg = eff.userBoxes[userId];
    if (userCfg) {
      if (userCfg.enabled === false || userCfg.executionBoxId === 'none') {
        return {
          kind: 'none',
          source: 'user',
          mode: 'none',
          errorCode: 'E_NO_BOX',
          reason: `User "${userId}" has Box disabled (executionBoxId="none").`,
        };
      }
      if (userCfg.executionBoxId === 'host') {
        return this.guardHostModeForUser({ kind: 'host', source: 'user', mode: 'host' }, userId);
      }
      if (userCfg.executionBoxId) {
        return this.resolveExplicitBoxId(userCfg.executionBoxId, 'user', eff, cfg);
      }
      if (userCfg.dedicatedHost) {
        const fake: RegisteredBoxRecord = {
          id: `user-${userId}`,
          name: `User Box (${userId})`,
          kind: isLocalHostUrl(userCfg.dedicatedHost) ? 'local' : 'remote',
          enabled: true,
          isDefault: false,
          hasDesktop: true,
          status: 'unknown',
          endpoint: { url: userCfg.dedicatedHost, privateNetwork: isLocalHostUrl(userCfg.dedicatedHost) },
          createdAtMs: userCfg.updatedAtMs,
          updatedAtMs: userCfg.updatedAtMs,
        };
        const ep = deriveEndpointsFromBox(fake, cfg.remoteToken);
        if (ep) {
          return {
            kind: 'box',
            source: 'user',
            mode: fake.kind === 'local' ? 'local' : 'remote',
            boxId: fake.id,
            boxName: fake.name,
            boxKind: fake.kind,
            endpoint: ep,
          };
        }
      }
    }
    const advOverride = eff.tenantBoxPolicy.advanced.perUserOverrides[userId];
    if (advOverride?.executionBoxId) {
      if (advOverride.executionBoxId === 'none') {
        return { kind: 'none', source: 'user', mode: 'none', errorCode: 'E_NO_BOX' };
      }
      if (advOverride.executionBoxId === 'host') {
        return this.guardHostModeForUser({ kind: 'host', source: 'user', mode: 'host' }, userId);
      }
      return this.resolveExplicitBoxId(advOverride.executionBoxId, 'user', eff, cfg);
    }
    // Fail-closed in per-user / advanced tenant box isolation policy for unassigned non-admin users
    if (
      !isAdmin &&
      (eff.tenantBoxPolicy.mode === 'per-user' || eff.tenantBoxPolicy.mode === 'advanced')
    ) {
      return {
        kind: 'unavailable',
        source: 'user',
        mode: 'none',
        errorCode: 'E_BOX_UNAVAILABLE',
        reason: `Per-user box isolation (${eff.tenantBoxPolicy.mode}) requires an assigned dedicated box for this account.`,
      };
    }
    if (cfg.mode === 'none') return { kind: 'none', source: 'global', mode: 'none' };
    if (cfg.mode === 'host') {
      return isAdmin
        ? { kind: 'host', source: 'global', mode: 'host' }
        : {
            kind: 'none',
            source: 'global',
            mode: 'none',
            errorCode: 'E_NO_BOX',
            reason: 'Host execution mode is restricted to administrators.',
          };
    }
    const defBox = eff.boxes.find((b) => b.isDefault && b.enabled !== false) ?? eff.boxes.find((b) => b.enabled !== false);
    if (defBox) {
      const ep = deriveEndpointsFromBox(defBox, cfg.remoteToken);
      if (ep) {
        return {
          kind: 'box',
          source: 'global',
          mode: defBox.kind === 'local' ? 'local' : cfg.mode,
          boxId: defBox.id,
          boxName: defBox.name,
          boxKind: defBox.kind,
          endpoint: ep,
        };
      }
    }
    return { kind: 'unavailable', source: 'global', mode: cfg.mode, reason: 'No box endpoint configured' };
  }

  resolveBoxForAgent(agentId: string, userId?: string): ResolvedAgentBox {
    const cfg = this.getConfig();
    const eff = this.getEffectiveRegistryState();
    let ownerUserId = userId;
    let agentOwnerUserId: string | undefined;
    try {
      const agRow = this.db.db.prepare('SELECT owner_user_id FROM agents WHERE id = ?').get(agentId) as
        | { owner_user_id?: string }
        | undefined;
      if (agRow?.owner_user_id) agentOwnerUserId = agRow.owner_user_id;
    } catch {
      // ignore
    }
    if (!ownerUserId && agentOwnerUserId) ownerUserId = agentOwnerUserId;
    const effectiveOwnerId = agentOwnerUserId ?? ownerUserId;
    const botBinding = eff.botBindings[agentId];
    if (botBinding) {
      if (botBinding === 'none') {
        return {
          kind: 'none',
          source: 'bot',
          mode: 'none',
          errorCode: 'E_NO_BOX',
          reason: `Bot "${agentId}" is configured in no-box mode (executionBoxId="none").`,
        };
      }
      if (botBinding === 'host') {
        return this.guardHostModeForUser({ kind: 'host', source: 'bot', mode: 'host' }, effectiveOwnerId);
      }
      return this.resolveExplicitBoxId(botBinding, 'bot', eff, cfg);
    }
    if (ownerUserId) {
      return this.resolveBoxForUser(ownerUserId);
    }
    if (cfg.mode === 'none') return { kind: 'none', source: 'global', mode: 'none' };
    if (cfg.mode === 'host') return { kind: 'host', source: 'global', mode: 'host' };
    const defBox = eff.boxes.find((b) => b.isDefault && b.enabled !== false) ?? eff.boxes.find((b) => b.enabled !== false);
    if (defBox) {
      const ep = deriveEndpointsFromBox(defBox, cfg.remoteToken);
      if (ep) {
        return {
          kind: 'box',
          source: 'global',
          mode: defBox.kind === 'local' ? 'local' : cfg.mode,
          boxId: defBox.id,
          boxName: defBox.name,
          boxKind: defBox.kind,
          endpoint: ep,
        };
      }
    }
    return { kind: 'unavailable', source: 'global', mode: cfg.mode, reason: 'No box endpoint configured' };
  }

  resolveExecutionCapabilitiesForAgent(agentId: string, userId?: string): ResolvedExecutionCapabilities {
    const resolved = this.resolveBoxForAgent(agentId, userId);
    const cfg = this.getConfig();
    const boxMode = resolved.mode;
    const hasContainerBox = resolved.mode === 'local' || resolved.mode === 'remote';
    const hasShellAndFiles = resolved.kind !== 'none';
    const hasBoxBrowser = hasContainerBox;
    const hasOfficeSuite = hasContainerBox;
    const boxAvailable =
      resolved.kind !== 'none' &&
      resolved.kind !== 'unavailable' &&
      Boolean(this.getClientForAgent(agentId, userId));

    let hasGui: boolean;
    let hasVnc: boolean;
    if (resolved.kind === 'none') {
      hasGui = false;
      hasVnc = false;
    } else if (resolved.kind === 'host') {
      hasGui = detectHostGuiCapabilities(cfg.hostGuiEnabled).available;
      hasVnc = Boolean(cfg.hostVncUrl);
    } else if (resolved.kind === 'box') {
      const eff = this.getEffectiveRegistryState();
      const boxRec = resolved.boxId ? eff.boxes.find((b) => b.id === resolved.boxId) : undefined;
      const desktopEnabled = boxRec ? boxRec.hasDesktop !== false : true;
      hasGui = desktopEnabled;
      hasVnc = desktopEnabled;
    } else {
      hasGui = true;
      hasVnc = true;
    }

    if (resolved.kind === 'host' || resolved.mode === 'host') {
      const resolvedWs = this.resolveHostWorkspaceForAgent(agentId);
      return {
        resolved,
        boxMode,
        boxAvailable,
        hasContainerBox,
        hasShellAndFiles,
        hasBoxBrowser,
        hasOfficeSuite,
        hasGui,
        hasVnc,
        workspaceRoot: resolvedWs.workspaceRoot,
        hostFullFs: cfg.hostFullFs,
        hostAllowedRoots: resolvedWs.allowedRoots,
        hostname: os.hostname(),
        platform: process.platform,
        arch: process.arch,
      };
    }

    return {
      resolved,
      boxMode,
      boxAvailable,
      hasContainerBox,
      hasShellAndFiles,
      hasBoxBrowser,
      hasOfficeSuite,
      hasGui,
      hasVnc,
    };
  }

  isBoxDisabledForAgent(agentId: string, userId?: string): boolean {
    const resolved = this.resolveBoxForAgent(agentId, userId);
    return resolved.kind === 'none';
  }

  getMode(): BoxMode {
    return this.getConfig().mode;
  }

  isBoxDisabled(): boolean {
    return this.getMode() === 'none';
  }

  isHostMode(): boolean {
    return this.getMode() === 'host';
  }

  resolveHostWorkspaceForAgent(agentId: string): ResolvedHostWorkspace {
    const safeAgentId = BoxManager.assertSafeAgentSegment(agentId);
    const cfg = this.getConfig();
    const sharedRoot = path.resolve(cfg.hostWorkspaceDir);
    const agentHomeDir = path.join(this.db.agentsDir, safeAgentId, 'host-home');
    const rawOverride = this.getBotWorkspaceDir(safeAgentId);
    const isolationMode = cfg.hostWorkspaceIsolation;
    const realSharedRoot = resolveLongestExistingRealPath(sharedRoot);
    const explicitOverride =
      rawOverride &&
      isolationMode === 'isolated' &&
      resolveLongestExistingRealPath(path.resolve(rawOverride)) === realSharedRoot
        ? null
        : rawOverride;
    const scoped = isolationMode === 'isolated' || Boolean(explicitOverride);
    const workspaceRoot = explicitOverride
      ? path.resolve(explicitOverride)
      : isolationMode === 'isolated'
        ? path.join(sharedRoot, safeAgentId)
        : sharedRoot;
    const allowedRoots = scoped ? [] : cfg.hostAllowedRoots;
    return {
      isolationMode,
      scoped,
      workspaceRoot,
      allowedRoots,
      agentHomeDir,
      explicitOverride,
      sharedRoot,
    };
  }

  private getOrCreateHostClient(agentId: string): HostLocalBoxClient {
    const existing = this.hostClients.get(agentId);
    if (existing) return existing;
    const cfg = this.getConfig();
    const resolvedWs = this.resolveHostWorkspaceForAgent(agentId);
    const safeAgentId = BoxManager.assertSafeAgentSegment(agentId);
    const isolatedParentGuards: HostIsolatedParentGuard[] = [];
    if (!cfg.hostFullFs) {
      // Pin the bot's grants before creating any directories. A default bot
      // directory must not itself be a link to a sibling or a different home.
      const agentsDir = resolveLongestExistingRealPath(this.db.agentsDir);
      if (resolveLongestExistingRealPath(resolvedWs.agentHomeDir) !== path.join(agentsDir, safeAgentId, 'host-home')) {
        throw new HttpError(403, 'Access denied to redirected bot home');
      }
      if (resolvedWs.explicitOverride) {
        this.validateBotWorkspaceDir(safeAgentId, resolvedWs.workspaceRoot, this.readRegistryState());
      } else if (resolvedWs.scoped && resolveLongestExistingRealPath(resolvedWs.workspaceRoot) !==
          path.join(resolveLongestExistingRealPath(resolvedWs.sharedRoot), safeAgentId)) {
        throw new HttpError(403, 'Access denied to redirected bot workspace');
      }
    }
    if (resolvedWs.scoped) {
      isolatedParentGuards.push({
        parentRoot: resolvedWs.sharedRoot,
        exceptSubtree: resolvedWs.workspaceRoot,
        alsoAllowSubtree: resolvedWs.agentHomeDir,
      });
      isolatedParentGuards.push({
        parentRoot: this.db.agentsDir,
        exceptSubtree: path.join(this.db.agentsDir, safeAgentId),
      });
      for (const r of cfg.hostAllowedRoots) {
        isolatedParentGuards.push({
          parentRoot: path.resolve(r),
          exceptSubtree: resolvedWs.workspaceRoot,
          alsoAllowSubtree: resolvedWs.agentHomeDir,
        });
      }
    }
    const client = new HostLocalBoxClient({
      agentId,
      workspaceRoot: resolvedWs.workspaceRoot,
      agentHomeDir: resolvedWs.agentHomeDir,
      allowedRoots: resolvedWs.allowedRoots,
      fullFs: cfg.hostFullFs,
      guiEnabled: cfg.hostGuiEnabled,
      vncAvailable: Boolean(cfg.hostVncUrl),
      blockedPaths: [],
      hostDataDir: this.db.dataDir,
      isolatedParentGuards,
    });
    this.hostClients.set(agentId, client);
    return client;
  }

  getDefaultEndpoint(): BoxdEndpoint | null {
    const cfg = this.getConfig();
    if (cfg.mode === 'none' || cfg.mode === 'host') return null;
    const eff = this.getEffectiveRegistryState();
    const defBox = eff.boxes.find((b) => b.isDefault && b.enabled !== false) ?? eff.boxes.find((b) => b.enabled !== false);
    if (defBox) {
      const derived = deriveEndpointsFromBox(defBox, cfg.remoteToken);
      if (derived) return derived;
    }
    const execUrl = cfg.remoteExecUrl;
    const windowUrl = cfg.remoteWindowUrl;
    const token = cfg.remoteToken;
    if (!execUrl) return null;
    const derivedWindow =
      windowUrl ||
      (/:1337(\/|$)/.test(execUrl) ? execUrl.replace(/:1337(\/|$)/, ':1339$1') : execUrl);
    const derivedVnc =
      cfg.remoteVncUrl ||
      (/:1337(\/|$)/.test(execUrl) ? execUrl.replace(/:1337(\/|$)/, ':6081$1') : '');
    const derivedDesktopVnc = cfg.remoteDesktopVncUrl || '';
    return {
      execBaseUrl: execUrl,
      windowBaseUrl: derivedWindow,
      vncBaseUrl: derivedVnc,
      ...(derivedDesktopVnc ? { desktopVncBaseUrl: derivedDesktopVnc } : {}),
      token,
    };
  }

  getClientForAgent(agentId: string, userId?: string): BoxClientLike | null {
    const resolved = this.resolveBoxForAgent(agentId, userId);
    if (resolved.kind === 'none' || resolved.kind === 'unavailable') return null;
    if (resolved.kind === 'host') return this.getOrCreateHostClient(agentId);
    const targetEndpoint = resolved.endpoint;
    if (!targetEndpoint) return null;

    // Only reuse a per-agent fork row when it belongs to the exact same resolved Box host/endpoint
    const row = this.db.db.prepare('SELECT * FROM boxes WHERE agent_id = ?').get(agentId) as
      | Record<string, unknown>
      | undefined;
    if (row && row.fork_id && String(row.exec_url) && String(row.exec_url) !== 'host://local') {
      try {
        const rowHost = new URL(String(row.exec_url)).hostname;
        const targetHost = new URL(targetEndpoint.execBaseUrl).hostname;
        if (rowHost === targetHost) {
          return new BoxdClient(
            {
              execBaseUrl: String(row.exec_url),
              windowBaseUrl: String(row.gui_url || String(row.exec_url).replace(':1337', ':1339')),
              vncBaseUrl: String(row.vnc_url || targetEndpoint.vncBaseUrl || String(row.exec_url).replace(':1337', ':6081')),
              ...(targetEndpoint.desktopVncBaseUrl ? { desktopVncBaseUrl: targetEndpoint.desktopVncBaseUrl } : {}),
              token: String(targetEndpoint.token || row.token || ''),
              ...(targetEndpoint.edgeCookie ? { edgeCookie: targetEndpoint.edgeCookie } : {}),
            },
            this.getFetchImpl(),
          );
        }
      } catch {
        // ignore URL parse error and fall through to resolved endpoint
      }
    }
    return new BoxdClient(targetEndpoint, this.getFetchImpl());
  }

  private pruneExpiredVncTickets(now = Date.now()): void {
    for (const [k, entry] of this.vncTickets) {
      if (entry.expiresAtMs <= now) {
        this.vncTickets.delete(k);
      }
    }
  }

  issueVncTicket(
    agentId: string,
    slot: 'desktop' | 'fork' = 'desktop',
    vncToken = '1',
    binding?: { deviceId?: string; userId?: string; boxId?: string },
  ): string {
    this.pruneExpiredVncTickets();
    const ticket = newToken();
    this.vncTickets.set(ticket, {
      agentId,
      slot,
      token: vncToken,
      ...(binding?.deviceId ? { deviceId: binding.deviceId } : {}),
      ...(binding?.userId ? { userId: binding.userId } : {}),
      ...(binding?.boxId ? { boxId: binding.boxId } : {}),
      expiresAtMs: Date.now() + VNC_TICKET_TTL_MS,
    });
    return ticket;
  }

  validateVncTicket(
    ticket: string | null | undefined,
  ): { agentId: string; slot: 'desktop' | 'fork'; token: string; userId?: string; deviceId?: string; boxId?: string } | null {
    if (!ticket) return null;
    const now = Date.now();
    this.pruneExpiredVncTickets(now);
    const entry = this.vncTickets.get(ticket);
    if (!entry) return null;
    if (entry.expiresAtMs <= now) {
      this.vncTickets.delete(ticket);
      return null;
    }
    return {
      agentId: entry.agentId,
      slot: entry.slot,
      token: entry.token,
      ...(entry.userId ? { userId: entry.userId } : {}),
      ...(entry.deviceId ? { deviceId: entry.deviceId } : {}),
      ...(entry.boxId ? { boxId: entry.boxId } : {}),
    };
  }

  revokeTicketsForDevice(deviceId: string): number {
    let removed = 0;
    for (const [k, v] of this.vncTickets) {
      if (v.deviceId === deviceId) {
        this.vncTickets.delete(k);
        removed += 1;
      }
    }
    return removed;
  }

  revokeTicketsForUser(userId: string): number {
    let removed = 0;
    for (const [k, v] of this.vncTickets) {
      if (v.userId === userId) {
        this.vncTickets.delete(k);
        removed += 1;
      }
    }
    return removed;
  }

  registerVncViewer(rec: VncViewerRecord): void {
    this.vncViewers.set(rec.id, rec);
  }

  unregisterVncViewer(id: string): void {
    this.vncViewers.delete(id);
  }

  listVncViewers(): VncViewerRecord[] {
    return [...this.vncViewers.values()];
  }

  getScreenSeat(agentId: string): ScreenSeatMode {
    return this.screenSeats.get(agentId) ?? 'agent';
  }

  setScreenSeat(agentId: string, seat: ScreenSeatMode): ScreenSeatMode {
    this.screenSeats.set(agentId, seat);
    return seat;
  }

  private buildVncUrl(ticket: string, slot: 'desktop' | 'fork' = 'desktop', vncToken?: string): string {
    const wsPath =
      slot === 'fork' && vncToken
        ? `vnc/${slot}/websockify?ticket=${encodeURIComponent(ticket)}&token=${encodeURIComponent(vncToken)}`
        : `vnc/${slot}/websockify?ticket=${encodeURIComponent(ticket)}`;
    return `/vnc/${slot}/vnc.html?path=${encodeURIComponent(wsPath)}&autoconnect=true&resize=scale`;
  }

  async getStatus(agentId: string, binding?: { deviceId?: string; userId?: string }): Promise<ForeverBoxStatus> {
    const resolved = this.resolveBoxForAgent(agentId, binding?.userId);
    const hostVersion = this.opts.hostVersion ?? '0.0.0';
    if (resolved.kind === 'none') {
      return {
        agentId,
        state: 'disabled',
        mode: 'none',
        boxId: null,
        boxName: null,
        boxKind: 'none',
        ...(resolved.errorCode ? { errorCode: resolved.errorCode } : {}),
        guiAvailable: false,
        vncAvailable: false,
        reason: resolved.reason ?? 'Box is disabled on this Host (mode=none)',
        vncUrl: '',
        windows: [],
        imageUpdateAvailable: false,
        hostVersion,
        hostUpdateAvailable: false,
        handoff: null,
      };
    }

    if (resolved.kind === 'unavailable' && resolved.errorCode === 'E_BOX_UNAVAILABLE') {
      return {
        agentId,
        state: 'error',
        mode: resolved.mode,
        boxId: resolved.boxId ?? null,
        boxName: resolved.boxName ?? null,
        boxKind: resolved.boxKind,
        errorCode: resolved.errorCode,
        guiAvailable: false,
        vncAvailable: false,
        reason: resolved.reason ?? 'Bound box is unavailable',
        vncUrl: '',
        windows: [],
        imageUpdateAvailable: false,
        hostVersion,
        hostUpdateAvailable: false,
        handoff: null,
      };
    }

    if (resolved.kind === 'host') {
      const cfg = this.getConfig();
      const client = this.getOrCreateHostClient(agentId);
      const gui = client.getGuiCapability();
      const vncAvailable = Boolean(cfg.hostVncUrl);
      const ticket = vncAvailable ? this.issueVncTicket(agentId, 'desktop', '1', binding) : '';
      const vncUrl = vncAvailable ? this.buildVncUrl(ticket, 'desktop') : '';
      const row = this.db.db.prepare('SELECT handoff_json FROM boxes WHERE agent_id = ?').get(agentId) as
        | { handoff_json?: string | null }
        | undefined;
      return {
        agentId,
        state: 'running',
        mode: 'host',
        boxId: 'host',
        boxName: os.hostname(),
        boxKind: 'host',
        workspaceRoot: client.getWorkspaceRoot(),
        hostname: os.hostname(),
        guiAvailable: gui.available,
        vncAvailable,
        vncUrl,
        windows: vncAvailable ? [{ windowIndex: 1, vncUrl, width: 1280, height: 800 }] : [],
        imageUpdateAvailable: false,
        hostVersion: this.opts.hostVersion ?? '0.0.0',
        hostUpdateAvailable: false,
        handoff: row?.handoff_json ? (JSON.parse(String(row.handoff_json)) as Record<string, unknown>) : null,
      };
    }

    const row = this.db.db.prepare('SELECT * FROM boxes WHERE agent_id = ?').get(agentId) as
      | Record<string, unknown>
      | undefined;
    const slot: 'desktop' | 'fork' = row?.fork_id ? 'fork' : 'desktop';
    const vncToken = row?.vnc_token ? String(row.vnc_token) : '1';
    const ticket = this.issueVncTicket(agentId, slot, vncToken, { ...binding, ...(resolved.boxId ? { boxId: resolved.boxId } : {}) });
    const vncUrl = this.buildVncUrl(ticket, slot, slot === 'fork' ? vncToken : undefined);

    const isInstabox = isInstaboxBoxTarget(resolved.boxKind, resolved.endpoint);
    const client = isInstabox ? null : this.getClientForAgent(agentId, binding?.userId);
    let state: ForeverBoxStatus['state'] = (row?.state as ForeverBoxStatus['state']) ?? 'stopped';
    if (isInstabox) {
      // Never send background/passive health pings to Instabox so idle machines can auto-suspend.
      const regBox = resolved.boxId
        ? this.getEffectiveRegistryState().boxes.find((b) => b.id === resolved.boxId)
        : undefined;
      if (regBox?.status === 'running') {
        state = 'running';
      } else if (regBox?.status === 'starting') {
        state = 'starting';
      } else if (regBox?.status === 'suspended' || regBox?.status === 'stopped') {
        state = 'stopped';
      } else if (row?.state === 'running' || row?.state === 'starting') {
        state = row.state as ForeverBoxStatus['state'];
      } else {
        state = 'stopped';
      }
    } else if (client) {
      try {
        const h = await client.health(Boolean(resolved.endpoint?.token), 2500);
        state = h.ready ? 'running' : 'starting';
        if (state === 'running' && row?.fork_id && client instanceof BoxdClient) {
          this.verifiedForks.set(agentId, { execUrl: String(row.exec_url ?? ''), verifiedAtMs: Date.now() });
          void this.bootstrapForkDesktop(Number(row.fork_id), client);
        }
      } catch {
        if (
          row?.fork_id &&
          resolved.endpoint &&
          row.exec_url &&
          String(row.exec_url) !== resolved.endpoint.execBaseUrl
        ) {
          try {
            const primaryClient = new BoxdClient(resolved.endpoint, this.getFetchImpl());
            const primaryHealth = await primaryClient.health(Boolean(resolved.endpoint.token), 1500);
            if (primaryHealth.ready !== false) {
              this.verifiedForks.delete(agentId);
              return await this.ensureBox(agentId, binding);
            }
          } catch {
            // primary boxd daemon is also unreachable — report error/stopped below
          }
        }
        state = row?.state === 'running' ? 'error' : 'stopped';
      }
    }

    const vncOrigin = this.resolveVncOriginForEndpoint(resolved.endpoint ?? null, slot);
    return {
      agentId,
      state,
      mode: resolved.mode,
      boxId: resolved.boxId ?? null,
      boxName: resolved.boxName ?? null,
      boxKind: resolved.boxKind,
      vncAvailable: Boolean(vncOrigin),
      ...(isInstabox ? { idleProbeSkipped: true } : {}),
      vncUrl,
      windows: [{ windowIndex: 1, vncUrl, width: 1280, height: 800 }],
      imageUpdateAvailable: false,
      hostVersion: this.opts.hostVersion ?? '0.0.0',
      hostUpdateAvailable: false,
      handoff: row?.handoff_json ? (JSON.parse(String(row.handoff_json)) as Record<string, unknown>) : null,
    };
  }

  async ensureClientForAgent(agentId: string, userId?: string): Promise<BoxClientLike | null> {
    const existingClient = this.getClientForAgent(agentId, userId);
    if (!existingClient) return null;
    const row = this.db.db.prepare('SELECT state, fork_id, exec_url FROM boxes WHERE agent_id = ?').get(agentId) as
      | { state?: string; fork_id?: number | null; exec_url?: string | null }
      | undefined;
    if (!row || row.state !== 'running') {
      await this.ensureBox(agentId, userId ? { userId } : undefined);
      return this.getClientForAgent(agentId, userId);
    }
    if (existingClient instanceof BoxdClient && row.fork_id && row.exec_url) {
      const execUrl = String(row.exec_url);
      const cached = this.verifiedForks.get(agentId);
      if (!cached || cached.execUrl !== execUrl || Date.now() - cached.verifiedAtMs > BoxManager.FORK_HEALTH_CACHE_TTL_MS) {
        try {
          await existingClient.health(false, 1500);
          this.verifiedForks.set(agentId, { execUrl, verifiedAtMs: Date.now() });
          return existingClient;
        } catch {
          this.verifiedForks.delete(agentId);
          await this.ensureBox(agentId, userId ? { userId } : undefined);
          return this.getClientForAgent(agentId, userId);
        }
      }
    }
    return existingClient;
  }

  async recoverAgentBoxClient(agentId: string, userId?: string): Promise<BoxClientLike | null> {
    this.verifiedForks.delete(agentId);
    await this.ensureBox(agentId, userId ? { userId } : undefined);
    return this.getClientForAgent(agentId, userId);
  }

  async ensureBox(agentId: string, binding?: { deviceId?: string; userId?: string }): Promise<ForeverBoxStatus> {
    const inflight = this.ensuringBoxes.get(agentId);
    if (inflight) return inflight;
    const task = this.ensureBoxInner(agentId, binding).finally(() => {
      if (this.ensuringBoxes.get(agentId) === task) {
        this.ensuringBoxes.delete(agentId);
      }
    });
    this.ensuringBoxes.set(agentId, task);
    return task;
  }

  private async ensureBoxInner(agentId: string, binding?: { deviceId?: string; userId?: string }): Promise<ForeverBoxStatus> {
    const resolved = this.resolveBoxForAgent(agentId, binding?.userId);
    const hostVersion = this.opts.hostVersion ?? '0.0.0';
    if (resolved.kind === 'none') {
      return {
        agentId,
        state: 'disabled',
        mode: 'none',
        boxId: null,
        boxName: null,
        boxKind: 'none',
        ...(resolved.errorCode ? { errorCode: resolved.errorCode } : {}),
        guiAvailable: false,
        vncAvailable: false,
        reason: resolved.reason ?? 'Box is disabled on this Host (mode=none)',
        vncUrl: '',
        windows: [],
        imageUpdateAvailable: false,
        hostVersion,
        hostUpdateAvailable: false,
        handoff: null,
      };
    }

    if (resolved.kind === 'unavailable' && resolved.errorCode === 'E_BOX_UNAVAILABLE') {
      return {
        agentId,
        state: 'error',
        mode: resolved.mode,
        boxId: resolved.boxId ?? null,
        boxName: resolved.boxName ?? null,
        boxKind: resolved.boxKind,
        errorCode: resolved.errorCode,
        guiAvailable: false,
        vncAvailable: false,
        reason: resolved.reason ?? 'Bound box is unavailable',
        vncUrl: '',
        windows: [],
        imageUpdateAvailable: false,
        hostVersion,
        hostUpdateAvailable: false,
        handoff: null,
      };
    }

    const now = Date.now();
    const existing = this.db.db.prepare('SELECT * FROM boxes WHERE agent_id = ?').get(agentId) as
      | Record<string, unknown>
      | undefined;

    if (resolved.kind === 'host') {
      const cfg = this.getConfig();
      const client = this.getOrCreateHostClient(agentId);
      const workspaceRoot = client.getWorkspaceRoot();
      const gui = client.getGuiCapability();
      const vncAvailable = Boolean(cfg.hostVncUrl);
      this.db.db
        .prepare(
          `INSERT INTO boxes (id, agent_id, name, exec_url, gui_url, vnc_url, token, state, fork_id, fork_port, vnc_token, handoff_json, updated_at_ms)
           VALUES (?, ?, ?, 'host://local', 'host://local', ?, '', 'running', NULL, NULL, '1', NULL, ?)
           ON CONFLICT(agent_id) DO UPDATE SET
             exec_url = 'host://local',
             gui_url = 'host://local',
             vnc_url = excluded.vnc_url,
             token = '',
             state = 'running',
             fork_id = NULL,
             fork_port = NULL,
             vnc_token = '1',
             updated_at_ms = excluded.updated_at_ms`,
        )
        .run(existing?.id ? String(existing.id) : uuid(), agentId, `host-${agentId}`, cfg.hostVncUrl, now);

      const ticket = vncAvailable ? this.issueVncTicket(agentId, 'desktop', '1', binding) : '';
      const vncUrl = vncAvailable ? this.buildVncUrl(ticket, 'desktop') : '';
      return {
        agentId,
        state: 'running',
        mode: 'host',
        boxId: 'host',
        boxName: os.hostname(),
        boxKind: 'host',
        workspaceRoot,
        hostname: os.hostname(),
        guiAvailable: gui.available,
        vncAvailable,
        vncUrl,
        windows: vncAvailable ? [{ windowIndex: 1, vncUrl, width: 1280, height: 800 }] : [],
        imageUpdateAvailable: false,
        hostVersion: this.opts.hostVersion ?? '0.0.0',
        hostUpdateAvailable: false,
        handoff: existing?.handoff_json ? (JSON.parse(String(existing.handoff_json)) as Record<string, unknown>) : null,
      };
    }

    const def = resolved.endpoint ?? null;

    let state: ForeverBoxStatus['state'] = 'running';
    let execUrl = def?.execBaseUrl ?? '';
    let guiUrl = def?.windowBaseUrl ?? '';
    const vncUrlBase = def?.vncBaseUrl ?? '';
    let forkId: number | null = existing?.fork_id ? Number(existing.fork_id) : null;
    let forkPort: number | null = existing?.fork_port ? Number(existing.fork_port) : null;
    let vncToken: string | null = existing?.vnc_token ? String(existing.vnc_token) : '1';

    if (def) {
      const client = new BoxdClient(def, this.getFetchImpl());
      try {
        await client.health(Boolean(def.token), 2500);
        // Only try boxd forks on local/multi-port boxd (skip on single-port instabox gateways)
        const allowFork = resolved.boxKind !== 'instabox' && agentId !== 'main';
        if (!allowFork) {
          forkId = null;
          forkPort = null;
          vncToken = '1';
        } else if (forkId && existing?.exec_url && String(existing.exec_url) !== def.execBaseUrl) {
          const existingForkExec = String(existing.exec_url);
          const existingForkGui = String(existing.gui_url || existingForkExec);
          let sameHost = false;
          try {
            sameHost = new URL(existingForkExec).hostname === new URL(def.execBaseUrl).hostname;
          } catch {
            sameHost = false;
          }
          if (!sameHost) {
            this.bootstrappedForks.delete(forkId);
            forkId = null;
            forkPort = null;
            vncToken = '1';
          } else try {
            const forkClient = new BoxdClient(
              {
                execBaseUrl: existingForkExec,
                windowBaseUrl: existingForkGui,
                token: def.token,
                ...(def.edgeCookie ? { edgeCookie: def.edgeCookie } : {}),
              },
              this.getFetchImpl(),
            );
            await forkClient.health(false, 1500);
            execUrl = existingForkExec;
            guiUrl = existingForkGui;
            await this.bootstrapForkDesktop(forkId, forkClient);
          } catch {
            this.bootstrappedForks.delete(forkId);
            forkId = null;
            forkPort = null;
            vncToken = '1';
          }
        }
        if (allowFork && !forkId) {
          // Try adopting an existing fork with the same agentId before creating a new one
          try {
            const listed = await client.listForks();
            const match = Array.isArray(listed?.forks)
              ? listed.forks.find((f) => f && f.name === agentId && f.gui && f.port)
              : undefined;
            if (match) {
              const u = new URL(def.execBaseUrl);
              u.port = String(match.port);
              const existingExecUrl = u.toString().replace(/\/+$/, '');
              const existingClient = new BoxdClient(
                {
                  execBaseUrl: existingExecUrl,
                  windowBaseUrl: existingExecUrl,
                  token: def.token,
                  ...(def.edgeCookie ? { edgeCookie: def.edgeCookie } : {}),
                },
                this.getFetchImpl(),
              );
              await existingClient.health(false, 1500);
              forkId = match.id;
              forkPort = match.port;
              vncToken = match.vncToken ?? String(10 + match.id);
              execUrl = existingExecUrl;
              guiUrl = existingExecUrl;
              await this.bootstrapForkDesktop(match.id, existingClient);
            }
          } catch {
            // listForks unavailable or existing fork unhealthy; fall through to createFork
          }
        }
        if (allowFork && !forkId) {
          try {
            const fork = await client.createFork({ name: agentId, gui: true });
            const u = new URL(def.execBaseUrl);
            u.port = String(fork.port);
            const forkExecUrl = u.toString().replace(/\/+$/, '');
            try {
              const newForkClient = new BoxdClient(
                {
                  execBaseUrl: forkExecUrl,
                  windowBaseUrl: forkExecUrl,
                  token: def.token,
                  ...(def.edgeCookie ? { edgeCookie: def.edgeCookie } : {}),
                },
                this.getFetchImpl(),
              );
              await newForkClient.health(false, 1500);
              forkId = fork.id;
              forkPort = fork.port;
              vncToken = fork.vncToken ?? String(10 + fork.id);
              execUrl = forkExecUrl;
              guiUrl = forkExecUrl;
              await this.bootstrapForkDesktop(fork.id, newForkClient);
            } catch {
              try {
                await client.deleteFork(fork.id, true);
              } catch {
                // ignore cleanup failure
              }
              forkId = null;
              forkPort = null;
              vncToken = '1';
              execUrl = def.execBaseUrl;
              guiUrl = def.windowBaseUrl;
            }
          } catch {
            // Fall back to main box if fork creation fails or limit reached
          }
        }
        if (forkId) {
          this.verifiedForks.set(agentId, { execUrl, verifiedAtMs: Date.now() });
        } else {
          this.verifiedForks.delete(agentId);
        }
        state = 'running';
      } catch {
        this.verifiedForks.delete(agentId);
        state = 'error';
      }
    } else {
      state = 'running';
    }

    this.db.db
      .prepare(
        `INSERT INTO boxes (id, agent_id, name, exec_url, gui_url, vnc_url, token, state, fork_id, fork_port, vnc_token, handoff_json, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
         ON CONFLICT(agent_id) DO UPDATE SET
           exec_url = excluded.exec_url,
           gui_url = excluded.gui_url,
           vnc_url = excluded.vnc_url,
           token = excluded.token,
           state = excluded.state,
           fork_id = excluded.fork_id,
           fork_port = excluded.fork_port,
           vnc_token = excluded.vnc_token,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(
        existing?.id ? String(existing.id) : uuid(),
        agentId,
        resolved.boxName || `box-${agentId}`,
        execUrl,
        guiUrl,
        vncUrlBase,
        def?.token ?? '',
        state,
        forkId,
        forkPort,
        vncToken,
        now,
      );

    const slot: 'desktop' | 'fork' = forkId ? 'fork' : 'desktop';
    const ticket = this.issueVncTicket(agentId, slot, vncToken ?? '1', { ...binding, ...(resolved.boxId ? { boxId: resolved.boxId } : {}) });
    const vncUrl = this.buildVncUrl(ticket, slot, slot === 'fork' ? (vncToken ?? undefined) : undefined);

    return {
      agentId,
      state,
      mode: resolved.mode,
      boxId: resolved.boxId ?? null,
      boxName: resolved.boxName ?? null,
      boxKind: resolved.boxKind,
      vncAvailable: Boolean(this.resolveVncOriginForEndpoint(def, slot)),
      vncUrl,
      windows: [{ windowIndex: 1, vncUrl, width: 1280, height: 800 }],
      imageUpdateAvailable: false,
      hostVersion: this.opts.hostVersion ?? '0.0.0',
      hostUpdateAvailable: false,
      handoff: existing?.handoff_json ? (JSON.parse(String(existing.handoff_json)) as Record<string, unknown>) : null,
    };
  }

  setHandoff(agentId: string, handoff: Record<string, unknown> | null): void {
    const existing = this.db.db.prepare('SELECT id FROM boxes WHERE agent_id = ?').get(agentId);
    if (!existing) {
      this.db.db
        .prepare(
          'INSERT INTO boxes (id, agent_id, name, state, handoff_json, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(uuid(), agentId, `box-${agentId}`, 'running', handoff ? JSON.stringify(handoff) : null, Date.now());
    } else {
      this.db.db
        .prepare('UPDATE boxes SET handoff_json = ?, updated_at_ms = ? WHERE agent_id = ?')
        .run(handoff ? JSON.stringify(handoff) : null, Date.now(), agentId);
    }
  }

  listBoxes(): Record<string, unknown>[] {
    return this.db.db.prepare('SELECT * FROM boxes ORDER BY updated_at_ms DESC').all() as Record<string, unknown>[];
  }

  private resolveVncOriginForEndpoint(def: BoxdEndpoint | null, slot: 'desktop' | 'fork'): string | null {
    if (!def) return null;
    if (slot === 'desktop') {
      const explicitDesktop = def.desktopVncBaseUrl ?? '';
      if (explicitDesktop) return explicitDesktop.replace(/\/+$/, '');
      if (!def.vncBaseUrl) return null;
      try {
        const u = new URL(def.vncBaseUrl);
        if (u.port === '6081') {
          u.port = '6080';
        } else if (u.port === '16081') {
          u.port = '16080';
        } else if (u.port) {
          const p = Number(u.port);
          if (Number.isFinite(p) && p > 1) {
            u.port = String(p - 1);
          }
        }
        return u.toString().replace(/\/+$/, '');
      } catch {
        return def.vncBaseUrl.replace(/:6081(\/|$)/, ':6080$1').replace(/:16081(\/|$)/, ':16080$1');
      }
    }
    return def.vncBaseUrl ? def.vncBaseUrl.replace(/\/+$/, '') : null;
  }

  getVncTargetForTicket(ticket: {
    agentId: string;
    slot: 'desktop' | 'fork';
    token: string;
    userId?: string;
    boxId?: string;
  }): VncTargetResult {
    const cfg = this.getConfig();
    if (ticket.boxId && ticket.boxId !== 'host' && !ticket.boxId.startsWith('user-')) {
      const eff = this.getEffectiveRegistryState();
      const resolved = this.resolveExplicitBoxId(ticket.boxId, 'bot', eff, cfg);
      if (resolved.kind === 'unavailable') {
        return { origin: null, isHost: false, isDisabled: false, boxId: ticket.boxId, reason: resolved.reason };
      }
      if (resolved.endpoint) {
        return {
          origin: this.resolveVncOriginForEndpoint(resolved.endpoint, ticket.slot),
          token: resolved.endpoint.token || undefined,
          edgeCookie: resolved.endpoint.edgeCookie || undefined,
          isHost: false,
          isDisabled: false,
          boxId: resolved.boxId,
        };
      }
    }
    const resolved = this.resolveBoxForAgent(ticket.agentId, ticket.userId);
    if (resolved.kind === 'none') {
      return { origin: null, isHost: false, isDisabled: true, reason: resolved.reason };
    }
    if (resolved.kind === 'host') {
      return {
        origin: cfg.hostVncUrl ? cfg.hostVncUrl.replace(/\/+$/, '') : null,
        isHost: true,
        isDisabled: false,
        boxId: 'host',
        ...(cfg.hostVncUsername ? { vncUsername: cfg.hostVncUsername } : {}),
        ...(cfg.hostVncPassword ? { vncPassword: cfg.hostVncPassword } : {}),
      };
    }
    if (resolved.kind === 'unavailable' || !resolved.endpoint) {
      return { origin: null, isHost: false, isDisabled: true, boxId: resolved.boxId, reason: resolved.reason };
    }
    return {
      origin: this.resolveVncOriginForEndpoint(resolved.endpoint, ticket.slot),
      token: resolved.endpoint.token || undefined,
      edgeCookie: resolved.endpoint.edgeCookie || undefined,
      isHost: false,
      isDisabled: false,
      boxId: resolved.boxId,
    };
  }

  getRemoteVncOrigin(slot: 'desktop' | 'fork'): string | null {
    const cfg = this.getConfig();
    if (cfg.mode === 'none') return null;
    if (cfg.mode === 'host') {
      return cfg.hostVncUrl ? cfg.hostVncUrl.replace(/\/+$/, '') : null;
    }
    const def = this.getDefaultEndpoint();
    return this.resolveVncOriginForEndpoint(def, slot);
  }

  async doctor(agentId = 'main', explicitBoxId?: string): Promise<Record<string, unknown>> {
    if (explicitBoxId) {
      const tested = await this.testRegisteredBox(explicitBoxId);
      return {
        ok: tested.ok,
        mode: tested.box.kind === 'local' ? 'local' : 'remote',
        boxId: tested.box.id,
        boxName: tested.box.name,
        boxKind: tested.box.kind,
        health: tested.health,
        ...(tested.error ? { error: tested.error } : {}),
        vncOrigin: this.resolveVncOriginForEndpoint(
          deriveEndpointsFromBox(
            this.getEffectiveRegistryState().boxes.find((b) => b.id === explicitBoxId)!,
            this.getConfig().remoteToken,
          ),
          'desktop',
        ),
      };
    }
    const resolved = this.resolveBoxForAgent(agentId);
    if (resolved.kind === 'none') {
      return {
        ok: true,
        mode: 'none',
        message: resolved.reason ?? 'Box is disabled on this Host (mode=none). Cloud computer tools are hidden.',
      };
    }
    if (resolved.kind === 'host') {
      return this.getOrCreateHostClient(agentId).doctor();
    }
    if (resolved.kind === 'unavailable') {
      return {
        ok: false,
        mode: resolved.mode,
        boxId: resolved.boxId,
        boxName: resolved.boxName,
        boxKind: resolved.boxKind,
        errorCode: resolved.errorCode,
        error: resolved.reason ?? 'Box is not configured (set ROKBOT_BOX_EXEC_URL or switch to host/none mode).',
      };
    }
    const client = this.getClientForAgent(agentId);
    if (!client) {
      return {
        ok: false,
        mode: resolved.mode,
        error: 'Box is not configured (set ROKBOT_BOX_EXEC_URL or switch to host/none mode).',
      };
    }
    try {
      const health = await client.health(Boolean(resolved.endpoint?.token), 3000);
      return {
        ok: true,
        mode: resolved.mode,
        boxId: resolved.boxId,
        boxName: resolved.boxName,
        boxKind: resolved.boxKind,
        health,
        vncOrigin: this.resolveVncOriginForEndpoint(resolved.endpoint ?? null, 'desktop'),
      };
    } catch (err) {
      return {
        ok: false,
        mode: resolved.mode,
        boxId: resolved.boxId,
        boxName: resolved.boxName,
        boxKind: resolved.boxKind,
        error: redactBoxSecrets(err instanceof Error ? err.message : String(err), [
          resolved.endpoint?.token,
          resolved.endpoint?.edgeCookie,
        ]),
      };
    }
  }

  assertBoxToken(token: string | undefined): void {
    if (!token) throw new HttpError(401, 'missing box token');
  }

  async syncTimezone(agentId: string, timezone: string): Promise<{ ok: boolean; timezone: string }> {
    const client = this.getClientForAgent(agentId);
    if (!client) return { ok: true, timezone };
    return client.setTimezone(timezone);
  }

  async parkFork(
    agentId: string,
    parked = true,
  ): Promise<(BoxdFork & { parked?: boolean }) | { ok: boolean; parked: boolean }> {
    const row = this.db.db.prepare('SELECT fork_id FROM boxes WHERE agent_id = ?').get(agentId) as
      | { fork_id?: number | null }
      | undefined;
    if (!row?.fork_id) {
      return { ok: true, parked: false };
    }
    const resolved = this.resolveBoxForAgent(agentId);
    if (resolved.kind !== 'box' || !resolved.endpoint) {
      return { ok: true, parked: false };
    }
    const primaryClient = new BoxdClient(resolved.endpoint, this.getFetchImpl());
    return primaryClient.parkFork(Number(row.fork_id), parked);
  }
}

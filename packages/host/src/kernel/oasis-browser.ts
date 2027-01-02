import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readBoundedResponseText } from '../util/ssrf.js';
import { validateBrowserUrl } from './box-browser.js';

export type OasisOp = 'open' | 'observe' | 'act' | 'print' | 'screenshot' | 'close';
export type OasisExecutionMode = 'auto' | 'in-process' | 'isolated';

export const OASIS_BRIDGE_TIMEOUT_MS = 45_000;
export const OASIS_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
export const OASIS_MAX_HTML_BYTES = 8 * 1024 * 1024;
export const OASIS_MAX_PDF_BYTES = 20 * 1024 * 1024;
export const OASIS_MAX_PNG_BYTES = 16 * 1024 * 1024;
const OASIS_LOCAL_MAX_SESSIONS = 16;
const OASIS_LOCAL_SESSION_IDLE_TTL_MS = 10 * 60_000;
const OASIS_LOCAL_DEFAULT_CALL_TIMEOUT_MS = 30_000;

const BLOCKED_TRACKER_HOSTS = [
  'google-analytics.com',
  'googletagmanager.com',
  'doubleclick.net',
  'clarity.ms',
  'hotjar.com',
  'segment.io',
  'segment.com',
  'mixpanel.com',
  'amplitude.com',
  'facebook.net',
];

export interface OasisClientConfig {
  bridgeUrl?: string;
  bridgeToken?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

export interface OasisPdfMargins {
  top?: number;
  right?: number;
  bottom?: number;
  left?: number;
}

export interface RenderOasisHtmlToPdfParams {
  html: string;
  baseUrl?: string;
  format?: string;
  landscape?: boolean;
  margins?: Partial<OasisPdfMargins>;
  layoutMode?: 'paged' | 'continuous';
  shrinkToFit?: boolean;
  wrapScrollableCodeBlocks?: boolean;
  printBackground?: boolean;
  title?: string;
  viewport?: { width: number; height: number };
}

export interface RenderOasisHtmlToPngParams {
  html: string;
  baseUrl?: string;
  viewport?: { width: number; height: number };
  scale?: number;
  fullDocument?: boolean;
  padding?: number;
}

type OasisSessionLike = {
  url?: string;
  title?: string;
  revision?: string;
  open: (url: string) => Promise<unknown>;
  loadHtml: (html: string, opts?: Record<string, unknown>) => Promise<unknown>;
  setViewport?: (vp: { width: number; height: number }) => Promise<unknown> | void;
  setRequestPolicy?: (hook: OasisPolicyHook | null) => void;
  observeSpatialScene: (opts?: Record<string, unknown>) => Promise<{ sketch?: string; text?: string; snapshot?: { nodes?: unknown[] }; nodes?: unknown[] }>;
  findInScene: (opts?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  diffSpatialScene: (opts?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  clickHandle: (opts: Record<string, unknown>) => Promise<Record<string, unknown>>;
  typeIntoHandle: (opts: Record<string, unknown>) => Promise<Record<string, unknown>>;
  fillForm: (opts: Record<string, unknown>) => Promise<Record<string, unknown>>;
  pressKey: (opts: Record<string, unknown>) => Promise<Record<string, unknown>>;
  scroll: (opts: Record<string, unknown>) => Promise<Record<string, unknown>>;
  back: () => Promise<unknown>;
  forward: () => Promise<unknown>;
  reload: () => Promise<unknown>;
  evaluate: (expression: string) => Promise<unknown>;
  waitForSelector: (selector: string, opts?: Record<string, unknown>) => Promise<unknown>;
  waitForScript: (expression: string, opts?: Record<string, unknown>) => Promise<unknown>;
  listDownloads: (opts?: Record<string, unknown>) => Promise<unknown>;
  renderPdf: (opts?: Record<string, unknown>) => Promise<Uint8Array>;
  renderPng: (opts?: Record<string, unknown>) => Promise<Uint8Array>;
  close: () => Promise<void>;
};

type OasisPoolLike = {
  withPage: <T>(fn: (page: OasisSessionLike) => Promise<T> | T, opts?: Record<string, unknown>) => Promise<T>;
  close: () => Promise<void>;
};

type OasisPolicyRequest = {
  url?: string;
  resourceType?: string;
  resolvedAddresses?: readonly string[];
};

type OasisPolicyHook = (req: OasisPolicyRequest) => 'allow' | { action: 'deny'; reason?: string };

type OasisModuleLike = {
  launch: (opts?: Record<string, unknown>) => Promise<OasisSessionLike>;
  createPool: (opts?: Record<string, unknown>) => Promise<OasisPoolLike>;
};

type LocalSessionRecord = {
  session: OasisSessionLike;
  lastUsedAt: number;
  fastMode: boolean;
  viewportKey: string;
};

let cachedModuleCheckKey: string | null = null;
let cachedModuleCheckValue = false;
let oasisModPromise: Promise<OasisModuleLike> | null = null;
let oasisModCacheKey: string | null = null;
let sharedPoolPromise: Promise<OasisPoolLike> | null = null;
let sharedPoolInstance: OasisPoolLike | null = null;
let activePoolCalls = 0;
let poolIdleTimer: ReturnType<typeof setTimeout> | null = null;
let sessionSweepTimer: ReturnType<typeof setInterval> | null = null;
let shutdownHooksRegistered = false;
const localSessions = new Map<string, LocalSessionRecord>();

const esmRequire = createRequire(import.meta.url);

function resolveBridgeUrl(cfg?: OasisClientConfig): string {
  const explicit = (cfg?.bridgeUrl ?? '').trim();
  return (explicit || (process.env.ROKBOT_OASIS_URL ?? '').trim()).replace(/\/+$/, '');
}

function resolveBridgeToken(cfg?: OasisClientConfig): string {
  const explicit = (cfg?.bridgeToken ?? '').trim();
  return explicit || (process.env.ROKBOT_OASIS_TOKEN ?? '').trim();
}

function isLocalDisabledByEnv(): boolean {
  return process.env.ROKBOT_OASIS_LOCAL === '0' || process.env.ROKBOT_OASIS_DISABLED === '1';
}

function isAllowProxyFakeIp(): boolean {
  return process.env.ROKBOT_OASIS_ALLOW_PROXY_FAKEIP === '1';
}

function resolveExecutionMode(): OasisExecutionMode {
  const raw = (process.env.ROKBOT_OASIS_EXECUTION_MODE ?? '').trim().toLowerCase();
  if (raw === 'in-process' || raw === 'isolated' || raw === 'auto') return raw;
  return 'auto';
}

function resolvePoolIdleMs(): number {
  const raw = Number(process.env.ROKBOT_OASIS_POOL_IDLE_MS);
  if (Number.isFinite(raw) && raw > 0) return Math.floor(raw);
  return process.env.VITEST ? 1_500 : 120_000;
}

function resolveCallTimeoutMs(cfg?: OasisClientConfig): number {
  const raw = cfg?.timeoutMs;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.min(120_000, Math.max(10, Math.floor(raw)));
  }
  return OASIS_LOCAL_DEFAULT_CALL_TIMEOUT_MS;
}

function isBlockedPrivateIp(ip: string): boolean {
  const s = String(ip || '').toLowerCase();
  if (!s) return false;
  if (s === '::1' || s.startsWith('fc') || s.startsWith('fd') || s.startsWith('fe80:')) return true;
  if (s.startsWith('127.') || s.startsWith('10.') || s.startsWith('192.168.') || s.startsWith('169.254.') || s.startsWith('0.')) return true;
  const m172 = /^172\.(\d+)\./.exec(s);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  if (!isAllowProxyFakeIp() && /^198\.(18|19)\./.test(s)) return true;
  return false;
}

function isTrackerUrl(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return BLOCKED_TRACKER_HOSTS.some((d) => host === d || host.endsWith(`.${d}`));
  } catch {
    return false;
  }
}

function buildLocalRequestPolicy(fastMode: boolean): OasisPolicyHook | null {
  if (!isAllowProxyFakeIp() && !fastMode) return null;
  return (req) => {
    const addrs = Array.isArray(req.resolvedAddresses) ? req.resolvedAddresses : [];
    if (addrs.some((ip) => isBlockedPrivateIp(ip))) {
      return { action: 'deny', reason: 'Private/loopback/metadata IP denied by RokBot Oasis SSRF guard' };
    }
    if (fastMode) {
      if (req.resourceType === 'image' || req.resourceType === 'font') {
        return { action: 'deny', reason: `Blocked ${req.resourceType} by fastMode` };
      }
      if (req.url && isTrackerUrl(req.url)) {
        return { action: 'deny', reason: 'Blocked tracker host by fastMode' };
      }
    }
    return 'allow';
  };
}

/**
 * Returns true when the built-in `@oasiswww/browser` package and its native binary
 * for the current platform/arch (or an explicit `ROKBOT_OASIS_MODULE_PATH`) are available locally.
 */
export function hasBuiltInOasisRuntime(): boolean {
  const customPath = process.env.ROKBOT_OASIS_MODULE_PATH?.trim() ?? '';
  const checkKey = `${customPath}|${process.platform}-${process.arch}`;
  if (cachedModuleCheckKey === checkKey) return cachedModuleCheckValue;

  let available = false;
  if (customPath) {
    try {
      const target = customPath.startsWith('file:') ? new URL(customPath) : path.resolve(customPath);
      available = fs.existsSync(target);
    } catch {
      available = false;
    }
  } else {
    try {
      esmRequire.resolve('@oasiswww/browser/package.json');
      esmRequire.resolve(`@oasiswww/browser-${process.platform}-${process.arch}/package.json`);
      available = true;
    } catch {
      available = false;
    }
  }
  cachedModuleCheckKey = checkKey;
  cachedModuleCheckValue = available;
  return available;
}

/**
 * Returns true when Oasis is available via remote companion bridge (`ROKBOT_OASIS_URL`),
 * explicit local opt-in (`ROKBOT_OASIS_LOCAL=1`), or auto-detected built-in runtime
 * (unless opted out with `ROKBOT_OASIS_LOCAL=0` / `ROKBOT_OASIS_DISABLED=1`).
 */
export function isOasisAvailable(cfg?: OasisClientConfig): boolean {
  const url = resolveBridgeUrl(cfg);
  if (url.length > 0) return true;
  if (isLocalDisabledByEnv()) return false;
  if (process.env.ROKBOT_OASIS_LOCAL === '1') return true;
  return hasBuiltInOasisRuntime();
}

function resolveOasisSignal(cfg?: OasisClientConfig): AbortSignal {
  const rawTimeout = cfg?.timeoutMs;
  const timeoutMs =
    typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0
      ? Math.min(120_000, Math.max(10, Math.floor(rawTimeout)))
      : OASIS_BRIDGE_TIMEOUT_MS;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return cfg?.signal ? AbortSignal.any([cfg.signal, timeoutSignal]) : timeoutSignal;
}

function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(
      signal.reason instanceof Error
        ? signal.reason
        : new DOMException(String(signal.reason ?? 'Aborted'), 'AbortError'),
    );
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new DOMException(String(signal.reason ?? 'Aborted'), 'AbortError'),
      );
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

function ensureShutdownHooks(): void {
  if (shutdownHooksRegistered) return;
  shutdownHooksRegistered = true;
  const onExitSignal = () => {
    void closeLocalOasisResources();
  };
  process.once('beforeExit', onExitSignal);
  process.once('SIGINT', onExitSignal);
  process.once('SIGTERM', onExitSignal);
}

async function loadOasisModule(): Promise<OasisModuleLike> {
  const customPath = process.env.ROKBOT_OASIS_MODULE_PATH?.trim() ?? '';
  if (!oasisModPromise || oasisModCacheKey !== customPath) {
    oasisModCacheKey = customPath;
    if (customPath) {
      const target = customPath.startsWith('file:') ? customPath : pathToFileURL(path.resolve(customPath)).href;
      oasisModPromise = import(target) as Promise<OasisModuleLike>;
    } else {
      oasisModPromise = import('@oasiswww/browser' as string) as Promise<OasisModuleLike>;
    }
    oasisModPromise.catch(() => {
      if (oasisModCacheKey === customPath) oasisModPromise = null;
    });
  }
  return oasisModPromise;
}

function clearPoolIdleTimer(): void {
  if (poolIdleTimer) {
    clearTimeout(poolIdleTimer);
    poolIdleTimer = null;
  }
}

function schedulePoolIdleEviction(): void {
  clearPoolIdleTimer();
  if (!sharedPoolPromise || activePoolCalls > 0) return;
  const idleMs = resolvePoolIdleMs();
  poolIdleTimer = setTimeout(() => {
    poolIdleTimer = null;
    if (activePoolCalls > 0 || !sharedPoolPromise) return;
    const closing = sharedPoolInstance;
    sharedPoolInstance = null;
    sharedPoolPromise = null;
    if (closing) {
      void closing.close().catch(() => {});
    }
  }, idleMs);
  poolIdleTimer.unref?.();
}

async function getSharedPool(): Promise<OasisPoolLike> {
  ensureShutdownHooks();
  clearPoolIdleTimer();
  if (!sharedPoolPromise) {
    const p = (async () => {
      const oasisMod = await loadOasisModule();
      const pool = await oasisMod.createPool({
        maxConcurrency: 4,
        executionMode: resolveExecutionMode(),
        allowPrivateNetwork: isAllowProxyFakeIp(),
        requestPolicy: buildLocalRequestPolicy(false),
        callTimeoutMs: OASIS_LOCAL_DEFAULT_CALL_TIMEOUT_MS,
      });
      sharedPoolInstance = pool;
      return pool;
    })();
    sharedPoolPromise = p;
    p.catch(() => {
      if (sharedPoolPromise === p) {
        sharedPoolPromise = null;
        sharedPoolInstance = null;
      }
    });
  }
  return sharedPoolPromise;
}

async function withSharedPoolPage<T>(
  fn: (page: OasisSessionLike) => Promise<T>,
  opts: { viewport?: { width: number; height: number }; cfg?: OasisClientConfig; signal?: AbortSignal },
): Promise<T> {
  const signal = opts.signal ?? resolveOasisSignal(opts.cfg);
  signal.throwIfAborted();
  activePoolCalls += 1;
  clearPoolIdleTimer();
  try {
    const pool = await raceWithSignal(getSharedPool(), signal);
    signal.throwIfAborted();
    return await raceWithSignal(
      pool.withPage(fn, {
        ...(opts.viewport ? { viewport: opts.viewport } : {}),
        callTimeoutMs: resolveCallTimeoutMs(opts.cfg),
      }),
      signal,
    );
  } finally {
    activePoolCalls = Math.max(0, activePoolCalls - 1);
    schedulePoolIdleEviction();
  }
}

function ensureSessionSweepTimer(): void {
  if (sessionSweepTimer) return;
  sessionSweepTimer = setInterval(() => {
    const now = Date.now();
    for (const [id, rec] of localSessions.entries()) {
      if (now - rec.lastUsedAt > OASIS_LOCAL_SESSION_IDLE_TTL_MS) {
        localSessions.delete(id);
        void rec.session.close?.().catch(() => {});
      }
    }
    if (localSessions.size === 0 && sessionSweepTimer) {
      clearInterval(sessionSweepTimer);
      sessionSweepTimer = null;
    }
  }, 60_000);
  sessionSweepTimer.unref?.();
}

function normalizeViewport(raw: unknown): { width: number; height: number } | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const width = Number(r.width);
  const height = Number(r.height);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return undefined;
  return {
    width: Math.min(4096, Math.max(100, Math.round(width))),
    height: Math.min(4096, Math.max(100, Math.round(height))),
  };
}

function viewportToKey(vp?: { width: number; height: number }): string {
  return vp ? `${vp.width}x${vp.height}` : 'default';
}

async function getLocalSession(
  sessionId: string,
  opts: { viewport?: { width: number; height: number }; fastMode?: boolean; cfg?: OasisClientConfig },
): Promise<OasisSessionLike> {
  ensureShutdownHooks();
  ensureSessionSweepTimer();
  const id = String(sessionId || 'default').slice(0, 128);
  const fastMode = Boolean(opts.fastMode);
  const existing = localSessions.get(id);
  if (existing) {
    existing.lastUsedAt = Date.now();
    // Refresh LRU position
    localSessions.delete(id);
    localSessions.set(id, existing);
    if (typeof opts.fastMode === 'boolean' && existing.fastMode !== fastMode) {
      existing.fastMode = fastMode;
      existing.session.setRequestPolicy?.(buildLocalRequestPolicy(fastMode));
    }
    if (opts.viewport) {
      const nextKey = viewportToKey(opts.viewport);
      if (existing.viewportKey !== nextKey && typeof existing.session.setViewport === 'function') {
        await existing.session.setViewport(opts.viewport);
        existing.viewportKey = nextKey;
      }
    }
    return existing.session;
  }

  while (localSessions.size >= OASIS_LOCAL_MAX_SESSIONS) {
    const oldestKey = localSessions.keys().next().value;
    if (oldestKey === undefined) break;
    const evicted = localSessions.get(oldestKey);
    localSessions.delete(oldestKey);
    if (evicted) void evicted.session.close?.().catch(() => {});
  }

  const oasisMod = await loadOasisModule();
  const viewport = opts.viewport ?? { width: 1280, height: 800 };
  const session = await oasisMod.launch({
    headless: true,
    executionMode: resolveExecutionMode(),
    allowPrivateNetwork: isAllowProxyFakeIp(),
    requestPolicy: buildLocalRequestPolicy(fastMode),
    viewport,
    callTimeoutMs: resolveCallTimeoutMs(opts.cfg),
  });
  localSessions.set(id, {
    session,
    lastUsedAt: Date.now(),
    fastMode,
    viewportKey: viewportToKey(viewport),
  });
  return session;
}

/**
 * Cleanly shuts down the shared warm Oasis pool, all persistent local sessions,
 * and background idle timers. Safe to call multiple times.
 */
export async function closeLocalOasisResources(): Promise<void> {
  clearPoolIdleTimer();
  if (sessionSweepTimer) {
    clearInterval(sessionSweepTimer);
    sessionSweepTimer = null;
  }
  const sessionsToClose = [...localSessions.values()];
  localSessions.clear();
  const poolToClose = sharedPoolInstance ?? (sharedPoolPromise ? await sharedPoolPromise.catch(() => null) : null);
  sharedPoolInstance = null;
  sharedPoolPromise = null;
  await Promise.allSettled([
    ...sessionsToClose.map((rec) => rec.session.close?.().catch(() => {})),
    ...(poolToClose ? [poolToClose.close().catch(() => {})] : []),
  ]);
}

function formatSketch(obs: unknown): string {
  if (!obs || typeof obs !== 'object') return '';
  const rec = obs as { sketch?: unknown; text?: unknown };
  if (typeof rec.sketch === 'string') return rec.sketch;
  if (typeof rec.text === 'string') return rec.text;
  return JSON.stringify(obs).slice(0, 12000);
}

function extractNodeCount(obs: unknown): number | undefined {
  if (!obs || typeof obs !== 'object') return undefined;
  const rec = obs as { snapshot?: { nodes?: unknown[] }; nodes?: unknown[] };
  if (Array.isArray(rec.snapshot?.nodes)) return rec.snapshot.nodes.length;
  if (Array.isArray(rec.nodes)) return rec.nodes.length;
  return undefined;
}

/**
 * Renders HTML directly to vector PDF bytes using the built-in shared Oasis pool.
 */
export async function renderOasisHtmlToPdf(
  params: RenderOasisHtmlToPdfParams,
  cfg?: OasisClientConfig,
): Promise<Buffer> {
  const htmlBytes = Buffer.byteLength(params.html, 'utf8');
  if (htmlBytes > OASIS_MAX_HTML_BYTES) {
    throw new Error(`Oasis html payload exceeds maximum size (${htmlBytes} bytes > ${OASIS_MAX_HTML_BYTES} bytes)`);
  }
  const signal = resolveOasisSignal(cfg);
  const bytes = await withSharedPoolPage(
    async (page) => {
      signal.throwIfAborted();
      await page.loadHtml(
        params.html,
        params.baseUrl ? { baseUrl: params.baseUrl } : undefined,
      );
      signal.throwIfAborted();
      return await page.renderPdf({
        format: params.format ?? 'A4',
        landscape: Boolean(params.landscape),
        ...(params.margins ? { margins: params.margins } : {}),
        layoutMode: params.layoutMode ?? 'paged',
        shrinkToFit: params.shrinkToFit !== false,
        ...(typeof params.wrapScrollableCodeBlocks === 'boolean'
          ? { wrapScrollableCodeBlocks: params.wrapScrollableCodeBlocks }
          : {}),
        printBackground: params.printBackground !== false,
        ...(params.title ? { title: params.title } : {}),
      });
    },
    { viewport: params.viewport, cfg, signal },
  );
  const buf = Buffer.from(bytes);
  if (buf.length > OASIS_MAX_PDF_BYTES) {
    throw new Error(`Oasis PDF exceeds maximum size (${buf.length} bytes > ${OASIS_MAX_PDF_BYTES} bytes)`);
  }
  return buf;
}

/**
 * Renders HTML directly to PNG bytes using the built-in shared Oasis pool.
 */
export async function renderOasisHtmlToPng(
  params: RenderOasisHtmlToPngParams,
  cfg?: OasisClientConfig,
): Promise<Buffer> {
  const htmlBytes = Buffer.byteLength(params.html, 'utf8');
  if (htmlBytes > OASIS_MAX_HTML_BYTES) {
    throw new Error(`Oasis html payload exceeds maximum size (${htmlBytes} bytes > ${OASIS_MAX_HTML_BYTES} bytes)`);
  }
  const signal = resolveOasisSignal(cfg);
  const bytes = await withSharedPoolPage(
    async (page) => {
      signal.throwIfAborted();
      await page.loadHtml(
        params.html,
        params.baseUrl ? { baseUrl: params.baseUrl } : undefined,
      );
      signal.throwIfAborted();
      return await page.renderPng({
        fullDocument: Boolean(params.fullDocument),
        ...(typeof params.scale === 'number' && Number.isFinite(params.scale)
          ? { scale: Math.min(2, Math.max(0.25, params.scale)) }
          : {}),
        ...(typeof params.padding === 'number' && Number.isFinite(params.padding)
          ? { padding: params.padding }
          : {}),
      });
    },
    { viewport: params.viewport, cfg, signal },
  );
  const buf = Buffer.from(bytes);
  if (buf.length > OASIS_MAX_PNG_BYTES) {
    throw new Error(`Oasis PNG exceeds maximum size (${buf.length} bytes > ${OASIS_MAX_PNG_BYTES} bytes)`);
  }
  return buf;
}

async function readOasisResponseText(resp: Response, maxBytes: number, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const contentLenHeader = resp.headers.get('content-length');
  if (contentLenHeader) {
    const declared = Number(contentLenHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(`Oasis bridge response exceeds maximum size (${maxBytes} bytes)`);
    }
  }
  const sourceReader = resp.body ? resp.body.getReader() : null;
  const targetResp = sourceReader
    ? new Response(
        new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const { value, done } = await sourceReader.read();
              if (done) {
                try {
                  sourceReader.releaseLock();
                } catch {
                  // already released
                }
                controller.close();
                return;
              }
              if (value) controller.enqueue(value);
            } catch (err) {
              try {
                sourceReader.releaseLock();
              } catch {
                // already released
              }
              throw err;
            }
          },
          cancel(reason) {
            return sourceReader.cancel(reason).finally(() => {
              try {
                sourceReader.releaseLock();
              } catch {
                // already released
              }
            });
          },
        }),
        { status: resp.status, statusText: resp.statusText, headers: resp.headers },
      )
    : resp;

  const readPromise = readBoundedResponseText(targetResp, maxBytes, {
    throwOnExceed: true,
    label: 'Oasis bridge response',
  });
  readPromise.catch(() => {});
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    onAbort = () => {
      if (sourceReader) {
        void sourceReader.cancel(signal.reason).catch(() => {});
      }
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new DOMException(String(signal.reason ?? 'Aborted'), 'AbortError'),
      );
    };
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
  try {
    const { text } = await Promise.race([readPromise, abortPromise]);
    return text;
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

export async function runOasisAction(
  sessionId: string,
  op: OasisOp,
  args: Record<string, unknown>,
  cfg?: OasisClientConfig,
): Promise<{ output: Record<string, unknown>; isError?: boolean }> {
  const sanitizedArgs: Record<string, unknown> = { ...args };
  delete sanitizedArgs.sessionId;
  if (typeof sanitizedArgs.url === 'string' && sanitizedArgs.url.trim()) {
    sanitizedArgs.url = validateBrowserUrl(sanitizedArgs.url);
  }
  if (typeof sanitizedArgs.html === 'string') {
    const htmlBytes = Buffer.byteLength(sanitizedArgs.html, 'utf8');
    if (htmlBytes > OASIS_MAX_HTML_BYTES) {
      throw new Error(`Oasis html payload exceeds maximum size (${htmlBytes} bytes > ${OASIS_MAX_HTML_BYTES} bytes)`);
    }
  }

  const signal = resolveOasisSignal(cfg);
  signal.throwIfAborted();

  // Remote companion bridge always takes precedence when explicitly configured.
  const bridgeUrl = resolveBridgeUrl(cfg);
  if (bridgeUrl) {
    const fetchFn = cfg?.fetchImpl ?? fetch;
    const token = resolveBridgeToken(cfg);
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const maxResponseBytes =
      typeof cfg?.maxResponseBytes === 'number' && Number.isFinite(cfg.maxResponseBytes) && cfg.maxResponseBytes > 0
        ? Math.floor(cfg.maxResponseBytes)
        : OASIS_MAX_RESPONSE_BYTES;

    const resp = await fetchFn(`${bridgeUrl}/v1/${op}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...sanitizedArgs, sessionId }),
      signal,
    });
    const text = await readOasisResponseText(resp, maxResponseBytes, signal);
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = { ok: false, error: text.slice(0, 500) };
    }
    return {
      output: parsed,
      isError: !resp.ok || parsed.ok === false,
    };
  }

  // Built-in local Oasis mode (enabled by default whenever native package is installed)
  if (!isLocalDisabledByEnv() && (process.env.ROKBOT_OASIS_LOCAL === '1' || hasBuiltInOasisRuntime())) {
    try {
      signal.throwIfAborted();
      const viewport = normalizeViewport(sanitizedArgs.viewport);
      const hasExplicitHtml = typeof sanitizedArgs.html === 'string' && sanitizedArgs.html.length > 0;
      const targetsSessionElement = typeof sanitizedArgs.handle === 'string' || typeof sanitizedArgs.revision === 'string';

      // Run stateless HTML print/screenshot renders on the warm shared pool so they never clobber an active browse session.
      if (op === 'print' && hasExplicitHtml && !targetsSessionElement) {
        const buf = await renderOasisHtmlToPdf(
          {
            html: String(sanitizedArgs.html),
            baseUrl: typeof sanitizedArgs.baseUrl === 'string' ? sanitizedArgs.baseUrl : undefined,
            format: typeof sanitizedArgs.format === 'string' ? sanitizedArgs.format : 'A4',
            landscape: Boolean(sanitizedArgs.landscape),
            margins:
              sanitizedArgs.margins && typeof sanitizedArgs.margins === 'object' && !Array.isArray(sanitizedArgs.margins)
                ? (sanitizedArgs.margins as Partial<OasisPdfMargins>)
                : undefined,
            layoutMode: sanitizedArgs.layoutMode === 'continuous' ? 'continuous' : 'paged',
            shrinkToFit: sanitizedArgs.shrinkToFit !== false,
            title: typeof sanitizedArgs.title === 'string' ? sanitizedArgs.title : undefined,
            viewport,
          },
          { ...cfg, signal },
        );
        return {
          output: {
            ok: true,
            engine: 'oasis',
            pdfBase64: buf.toString('base64'),
            byteLength: buf.length,
            url: 'about:blank',
            title: typeof sanitizedArgs.title === 'string' ? sanitizedArgs.title : '',
          },
        };
      }

      if (op === 'screenshot' && hasExplicitHtml && !targetsSessionElement) {
        const buf = await renderOasisHtmlToPng(
          {
            html: String(sanitizedArgs.html),
            baseUrl: typeof sanitizedArgs.baseUrl === 'string' ? sanitizedArgs.baseUrl : undefined,
            viewport,
            scale: typeof sanitizedArgs.scale === 'number' ? sanitizedArgs.scale : undefined,
            fullDocument: Boolean(sanitizedArgs.fullDocument),
            padding: typeof sanitizedArgs.padding === 'number' ? sanitizedArgs.padding : undefined,
          },
          { ...cfg, signal },
        );
        return {
          output: {
            ok: true,
            engine: 'oasis',
            pngBase64: buf.toString('base64'),
            byteLength: buf.length,
            url: 'about:blank',
            title: typeof sanitizedArgs.title === 'string' ? sanitizedArgs.title : '',
          },
        };
      }

      if (op === 'close') {
        const id = String(sessionId || 'default').slice(0, 128);
        const rec = localSessions.get(id);
        localSessions.delete(id);
        if (rec) await rec.session.close?.().catch(() => {});
        return { output: { ok: true, engine: 'oasis', closed: Boolean(rec) } };
      }

      const session = await raceWithSignal(
        getLocalSession(sessionId, {
          viewport,
          fastMode: typeof sanitizedArgs.fastMode === 'boolean' ? sanitizedArgs.fastMode : undefined,
          cfg,
        }),
        signal,
      );
      signal.throwIfAborted();

      if (op === 'open') {
        if (sanitizedArgs.html) {
          await raceWithSignal(
            session.loadHtml(
              String(sanitizedArgs.html),
              sanitizedArgs.baseUrl ? { baseUrl: String(sanitizedArgs.baseUrl) } : undefined,
            ),
            signal,
          );
        } else if (sanitizedArgs.url) {
          await raceWithSignal(session.open(String(sanitizedArgs.url)), signal);
        } else {
          throw new Error('url or html is required');
        }
        if (sanitizedArgs.waitSelector) {
          await raceWithSignal(
            session.waitForSelector(String(sanitizedArgs.waitSelector), {
              timeoutMs: Number(sanitizedArgs.timeoutMs || 15_000),
            }),
            signal,
          );
        }
        const obs = await raceWithSignal(
          session.observeSpatialScene({
            mode: String(sanitizedArgs.mode ?? 'viewport'),
            maxBytes: Number(sanitizedArgs.maxBytes ?? 16000),
          }),
          signal,
        );
        return {
          output: {
            ok: true,
            engine: 'oasis',
            url: session.url,
            title: session.title,
            revision: session.revision,
            sketch: formatSketch(obs),
            nodeCount: extractNodeCount(obs),
          },
        };
      }

      if (op === 'observe') {
        if (sanitizedArgs.query || sanitizedArgs.kind) {
          const resFind = await raceWithSignal(
            session.findInScene({
              ...(sanitizedArgs.query ? { query: String(sanitizedArgs.query) } : {}),
              ...(sanitizedArgs.kind ? { kind: String(sanitizedArgs.kind) } : {}),
              maxResults: Number(sanitizedArgs.maxResults ?? 25),
            }),
            signal,
          );
          return { output: { ok: true, engine: 'oasis', ...resFind } };
        }
        if (sanitizedArgs.sinceRevision) {
          const resDiff = await raceWithSignal(
            session.diffSpatialScene({
              sinceRevision: String(sanitizedArgs.sinceRevision),
              mode: String(sanitizedArgs.mode ?? 'viewport'),
              maxBytes: Number(sanitizedArgs.maxBytes ?? 16000),
            }),
            signal,
          );
          return {
            output: {
              ok: true,
              engine: 'oasis',
              url: session.url,
              title: session.title,
              revision: session.revision,
              ...resDiff,
            },
          };
        }
        const obs = await raceWithSignal(
          session.observeSpatialScene({
            mode: String(sanitizedArgs.mode ?? 'viewport'),
            ...(sanitizedArgs.handle ? { handle: String(sanitizedArgs.handle) } : {}),
            maxBytes: Number(sanitizedArgs.maxBytes ?? 16000),
          }),
          signal,
        );
        return {
          output: {
            ok: true,
            engine: 'oasis',
            url: session.url,
            title: session.title,
            revision: session.revision,
            sketch: formatSketch(obs),
            nodeCount: extractNodeCount(obs),
          },
        };
      }

      if (op === 'act') {
        const action = String(sanitizedArgs.action ?? '').trim();
        const rev = sanitizedArgs.revision ? String(sanitizedArgs.revision) : undefined;
        let result: unknown;
        if (action === 'click') {
          result = await raceWithSignal(
            session.clickHandle({ handle: String(sanitizedArgs.handle), ...(rev ? { revision: rev } : {}) }),
            signal,
          );
        } else if (action === 'type') {
          result = await raceWithSignal(
            session.typeIntoHandle({
              handle: String(sanitizedArgs.handle),
              text: String(sanitizedArgs.text ?? ''),
              clear: sanitizedArgs.clear !== false,
              submit: Boolean(sanitizedArgs.submit),
              ...(rev ? { revision: rev } : {}),
            }),
            signal,
          );
        } else if (action === 'fillForm') {
          result = await raceWithSignal(
            session.fillForm({
              fields: Array.isArray(sanitizedArgs.fields) ? sanitizedArgs.fields : [],
              submit: Boolean(sanitizedArgs.submit),
              ...(rev ? { revision: rev } : {}),
            }),
            signal,
          );
        } else if (action === 'press') {
          result = await raceWithSignal(
            session.pressKey({
              key: String(sanitizedArgs.key ?? 'Enter'),
              ...(sanitizedArgs.handle ? { handle: String(sanitizedArgs.handle) } : {}),
              ...(rev ? { revision: rev } : {}),
            }),
            signal,
          );
        } else if (action === 'scroll') {
          result = await raceWithSignal(
            session.scroll({
              ...(typeof sanitizedArgs.deltaY === 'number' ? { deltaY: sanitizedArgs.deltaY } : { deltaY: 600 }),
              ...(typeof sanitizedArgs.deltaX === 'number' ? { deltaX: sanitizedArgs.deltaX } : {}),
            }),
            signal,
          );
        } else if (action === 'back') {
          await raceWithSignal(session.back(), signal);
          result = { ok: true };
        } else if (action === 'forward') {
          await raceWithSignal(session.forward(), signal);
          result = { ok: true };
        } else if (action === 'reload') {
          await raceWithSignal(session.reload(), signal);
          result = { ok: true };
        } else if (action === 'eval') {
          const value = await raceWithSignal(session.evaluate(String(sanitizedArgs.expression ?? '')), signal);
          result = { ok: true, value };
        } else if (action === 'waitForSelector') {
          await raceWithSignal(
            session.waitForSelector(String(sanitizedArgs.selector ?? ''), {
              timeoutMs: Number(sanitizedArgs.timeoutMs || 15_000),
            }),
            signal,
          );
          result = { ok: true, waited: 'selector', selector: String(sanitizedArgs.selector ?? '') };
        } else if (action === 'waitForScript') {
          await raceWithSignal(
            session.waitForScript(String(sanitizedArgs.expression ?? ''), {
              timeoutMs: Number(sanitizedArgs.timeoutMs || 15_000),
            }),
            signal,
          );
          result = { ok: true, waited: 'script' };
        } else if (action === 'downloads') {
          const downloads = await raceWithSignal(
            session.listDownloads({ waitForPending: sanitizedArgs.waitForPending !== false }),
            signal,
          );
          result = { ok: true, downloads };
        } else {
          throw new Error(`Unsupported Oasis action: ${action}`);
        }
        const merged =
          result && typeof result === 'object' ? (result as Record<string, unknown>) : { ok: true, result };
        return {
          output: {
            engine: 'oasis',
            url: session.url,
            title: session.title,
            revision: session.revision,
            ...merged,
          },
          isError: merged.ok === false,
        };
      }

      if (op === 'print') {
        if (sanitizedArgs.html) {
          await raceWithSignal(
            session.loadHtml(
              String(sanitizedArgs.html),
              sanitizedArgs.baseUrl ? { baseUrl: String(sanitizedArgs.baseUrl) } : undefined,
            ),
            signal,
          );
        } else if (sanitizedArgs.url) {
          await raceWithSignal(session.open(String(sanitizedArgs.url)), signal);
        }
        const bytes = await raceWithSignal(
          session.renderPdf({
            format: sanitizedArgs.format ?? 'A4',
            landscape: Boolean(sanitizedArgs.landscape),
            ...(sanitizedArgs.margins && typeof sanitizedArgs.margins === 'object' && !Array.isArray(sanitizedArgs.margins)
              ? { margins: sanitizedArgs.margins }
              : {}),
            layoutMode: sanitizedArgs.layoutMode === 'continuous' ? 'continuous' : 'paged',
            shrinkToFit: sanitizedArgs.shrinkToFit !== false,
            printBackground: true,
            ...(sanitizedArgs.title ? { title: String(sanitizedArgs.title) } : {}),
          }),
          signal,
        );
        const buf = Buffer.from(bytes);
        if (buf.length > OASIS_MAX_PDF_BYTES) {
          return {
            output: { ok: false, error: `Oasis PDF exceeds maximum size (${buf.length} bytes > ${OASIS_MAX_PDF_BYTES} bytes)` },
            isError: true,
          };
        }
        return {
          output: { ok: true, engine: 'oasis', pdfBase64: buf.toString('base64'), byteLength: buf.length, url: session.url, title: session.title },
        };
      }

      // screenshot
      if (sanitizedArgs.html) {
        await raceWithSignal(
          session.loadHtml(
            String(sanitizedArgs.html),
            sanitizedArgs.baseUrl ? { baseUrl: String(sanitizedArgs.baseUrl) } : undefined,
          ),
          signal,
        );
      } else if (sanitizedArgs.url) {
        await raceWithSignal(session.open(String(sanitizedArgs.url)), signal);
      }
      const bytes = await raceWithSignal(
        session.renderPng({
          ...(sanitizedArgs.handle ? { handle: String(sanitizedArgs.handle) } : {}),
          ...(sanitizedArgs.revision ? { revision: String(sanitizedArgs.revision) } : {}),
          ...(typeof sanitizedArgs.padding === 'number' ? { padding: sanitizedArgs.padding } : {}),
          ...(typeof sanitizedArgs.scale === 'number' && Number.isFinite(sanitizedArgs.scale)
            ? { scale: Math.min(2, Math.max(0.25, sanitizedArgs.scale)) }
            : {}),
          fullDocument: Boolean(sanitizedArgs.fullDocument),
        }),
        signal,
      );
      const buf = Buffer.from(bytes);
      if (buf.length > OASIS_MAX_PNG_BYTES) {
        return {
          output: { ok: false, error: `Oasis PNG exceeds maximum size (${buf.length} bytes > ${OASIS_MAX_PNG_BYTES} bytes)` },
          isError: true,
        };
      }
      return {
        output: { ok: true, engine: 'oasis', pngBase64: buf.toString('base64'), byteLength: buf.length, url: session.url, title: session.title },
      };
    } catch (err) {
      return { output: { ok: false, error: String((err as Error)?.message ?? err) }, isError: true };
    }
  }

  return {
    output: {
      ok: false,
      error: 'Oasis runtime is disabled or unavailable on this platform (unset ROKBOT_OASIS_LOCAL=0 or set ROKBOT_OASIS_URL)',
    },
    isError: true,
  };
}

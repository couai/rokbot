import { randomBytes, randomUUID } from 'node:crypto';
import dns from 'node:dns/promises';
import {
  assertSafeEndpointUrlSync,
  assertSafeFetchAddresses,
  createPinnedFetch,
  type DnsLookupFn,
} from '../util/ssrf.js';
import { redactBoxSecrets } from './registry.js';

const NATIVE_FETCH = globalThis.fetch;
const NATIVE_DNS_LOOKUP = dns.lookup;

export const INSTABOX_DEFAULT_BASE_URL = 'https://api.instabox.sh';
export const INSTABOX_HOST_DIRECT_GATEWAY_PORT = 18443;
export const INSTABOX_HOST_DIRECT_DESKTOP_PORT = 6080;
export const INSTABOX_DOCKER_EXEC_PORT = 13370;
export const INSTABOX_DOCKER_WINDOW_PORT = 13390;
export const INSTABOX_DOCKER_DESKTOP_VNC_PORT = 16080;
export const INSTABOX_DOCKER_FORK_VNC_PORT = 16081;
export const INSTABOX_EDGE_COOKIE_NAME = '__Host-instabox_port_auth';
export const INSTABOX_DEFAULT_TEMPLATE_ID = 'agent-browser';
export const INSTABOX_DEFAULT_BOX_IMAGE = 'ghcr.io/hongfaqiu/rokbot-box:latest';
export const INSTABOX_PREFERRED_SNAPSHOTS = [
  'rokbot-box-native-v2',
  'box-native-root-v2-slim',
  'box-native-root-v1',
] as const;

const OCI_IMAGE_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{1,255}$/;

export function validateInstaboxBoxImage(raw?: string): string {
  const candidate = String(raw ?? process.env.ROKBOT_INSTABOX_BOX_IMAGE ?? INSTABOX_DEFAULT_BOX_IMAGE).trim();
  if (!candidate) return INSTABOX_DEFAULT_BOX_IMAGE;
  if (!OCI_IMAGE_REF_RE.test(candidate) || candidate.includes('..') || candidate.startsWith('-')) {
    throw new InstaboxError(
      INSTABOX_ERROR_CODES.BAD_RESPONSE,
      `Invalid Box OCI image reference: ${candidate}`,
      { status: 400 },
    );
  }
  return candidate;
}

export const INSTABOX_DEFAULT_SPEC = {
  vcpus: 4,
  memMiB: 8192,
  rootDiskGiB: 16,
  persistentDiskGiB: 20,
};

export const INSTABOX_ERROR_CODES = {
  API_KEY_MISSING: 'E_INSTABOX_API_KEY_MISSING',
  UNAUTHORIZED: 'E_INSTABOX_UNAUTHORIZED',
  MACHINE_NOT_FOUND: 'E_MACHINE_NOT_FOUND',
  MACHINE_BUSY: 'E_MACHINE_BUSY',
  MACHINE_COOLDOWN: 'E_INSTABOX_MACHINE_COOLDOWN',
  TIMEOUT: 'E_TIMEOUT',
  NETWORK: 'E_NETWORK',
  REMOTE_EXIT: 'E_REMOTE_EXIT',
  BAD_RESPONSE: 'E_BAD_RESPONSE',
} as const;

const RETRYABLE_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);
const NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'EPIPE',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ECONNABORTED',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
]);

export class InstaboxError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly opts: {
      status?: number;
      retryable?: boolean;
      detail?: Record<string, unknown>;
    } = {},
  ) {
    super(message);
    this.name = 'InstaboxError';
  }

  get status(): number {
    return this.opts.status ?? 502;
  }

  get retryable(): boolean {
    return this.opts.retryable === true;
  }

  get detail(): Record<string, unknown> | undefined {
    return this.opts.detail;
  }
}

export interface InstaboxSpec {
  vcpus?: number;
  memMiB?: number;
  rootDiskGiB?: number;
  persistentDiskGiB?: number;
}

export interface InstaboxMachineSummary {
  id: string;
  name: string | null;
  state: string | null;
  desiredState: string | null;
  ready: boolean;
  operationId: string | null;
}

export interface InstaboxSnapshotInfo {
  id: string;
  name?: string;
  status?: string;
  defaultSpec?: InstaboxSpec;
  sizeLocked?: boolean;
}

export interface InstaboxOnboardOptions {
  apiKey: string;
  baseUrl?: string;
  name?: string;
  machineId?: string;
  snapshotId?: string;
  templateId?: string;
  boxImage?: string;
  spec?: InstaboxSpec;
  gatewayPort?: number;
  desktopPort?: number;
  rotateToken?: boolean;
  verifyHealth?: boolean;
  healthAttempts?: number;
  healthRetryDelayMs?: number;
  readyTimeoutMs?: number;
  allowInsecureForTest?: boolean;
  signal?: AbortSignal;
}

export interface InstaboxOnboardResult {
  ok: boolean;
  created: boolean;
  source: {
    kind: 'existing' | 'snapshot' | 'template';
    machineId?: string;
    snapshotId?: string;
    snapshotName?: string | null;
    templateId?: string;
  };
  machine: {
    id: string;
    name: string;
    state: string;
    ready: boolean;
  };
  endpoint: string;
  access: string;
  gatewayPort: number;
  rotated: boolean;
  nodeToken: string;
  edgeCookie: string;
  health: Record<string, unknown> | null;
  desktopReady: boolean;
}

export function generateInstaboxNodeToken(): string {
  return randomBytes(32).toString('base64url');
}

export function validateInstaboxApiKey(raw: unknown): string {
  const apiKey = String(raw ?? '').trim();
  if (!apiKey) {
    throw new InstaboxError(
      INSTABOX_ERROR_CODES.API_KEY_MISSING,
      'Instabox API Key is required (expected an ibk_... key)',
      { status: 400 },
    );
  }
  if (!/^ibk_[A-Za-z0-9_-]{16,}$/.test(apiKey)) {
    throw new InstaboxError(
      INSTABOX_ERROR_CODES.UNAUTHORIZED,
      'Instabox API Key format is invalid (expected ibk_...)',
      { status: 400 },
    );
  }
  return apiKey;
}

function isLoopbackHostnameUrl(parsed: URL): boolean {
  const host = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

function assertValidInstaboxUrl(rawUrl: string, allowInsecure: boolean, label: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new InstaboxError(INSTABOX_ERROR_CODES.BAD_RESPONSE, `${label} is invalid`, {
      status: 400,
    });
  }
  const allowLocalhost = allowInsecure && isLoopbackHostnameUrl(parsed);
  if (
    parsed.username ||
    parsed.password ||
    (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && allowInsecure))
  ) {
    throw new InstaboxError(
      INSTABOX_ERROR_CODES.BAD_RESPONSE,
      `${label} must be an https URL`,
      { status: 400 },
    );
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  if (host.endsWith('.local') && !allowInsecure) {
    throw new InstaboxError(
      INSTABOX_ERROR_CODES.BAD_RESPONSE,
      `SSRF blocked local hostname: ${host}`,
      { status: 400 },
    );
  }
  try {
    assertSafeEndpointUrlSync(rawUrl, allowLocalhost, false);
  } catch (err) {
    throw new InstaboxError(
      INSTABOX_ERROR_CODES.BAD_RESPONSE,
      err instanceof Error ? err.message : String(err),
      { status: 400 },
    );
  }
  return parsed;
}

async function resolveSafeInstaboxTransport(
  rawUrl: string,
  allowInsecure: boolean,
  fetchImpl: typeof fetch,
  lookupFn?: DnsLookupFn,
  label = 'Instabox URL',
): Promise<typeof fetch> {
  const parsed = assertValidInstaboxUrl(rawUrl, allowInsecure, label);
  const allowLocalhost = allowInsecure && isLoopbackHostnameUrl(parsed);
  const hasCustomFetch = fetchImpl !== NATIVE_FETCH;
  const isMockedDns = dns.lookup !== NATIVE_DNS_LOOKUP;

  let transport: typeof fetch = fetchImpl;
  if (!hasCustomFetch || lookupFn || isMockedDns) {
    try {
      const { addresses } = await assertSafeFetchAddresses(rawUrl, allowLocalhost, lookupFn, false);
      if (!hasCustomFetch) {
        transport = createPinnedFetch(addresses) as typeof fetch;
      }
    } catch (err) {
      throw new InstaboxError(
        INSTABOX_ERROR_CODES.BAD_RESPONSE,
        err instanceof Error ? err.message : String(err),
        { status: 400, retryable: false },
      );
    }
  }

  return async (input, init = {}) => {
    let res: Response;
    try {
      res = await transport(input, { ...init, redirect: 'error' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/unexpected redirect/i.test(msg)) {
        throw new InstaboxError(INSTABOX_ERROR_CODES.BAD_RESPONSE, msg, {
          status: 400,
          retryable: false,
        });
      }
      throw err;
    }
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel?.().catch(() => {});
      throw new InstaboxError(
        INSTABOX_ERROR_CODES.BAD_RESPONSE,
        `Instabox request unexpected redirect (HTTP ${res.status})`,
        { status: 400, retryable: false },
      );
    }
    return res;
  };
}

export function validateInstaboxBaseUrl(raw?: string, allowInsecure = false): string {
  const value = String(raw ?? INSTABOX_DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
  assertValidInstaboxUrl(value, allowInsecure, 'INSTABOX_BASE_URL');
  return value;
}

function normalizeMachineState(raw: string | null | undefined): string {
  const value = String(raw ?? '').trim().toLowerCase();
  if (value === 'running' || value === 'ready') return 'running';
  if (value === 'suspended' || value === 'paused' || value === 'sleeping') return 'suspended';
  if (value === 'stopped' || value === 'terminated' || value === 'archived') return 'stopped';
  if (['starting', 'creating', 'resuming', 'restoring', 'pending', 'waking', 'stopping'].includes(value)) {
    return 'starting';
  }
  return 'unknown';
}

function boxStateOf(machine: InstaboxMachineSummary | null): string {
  if (!machine) return 'unknown';
  const st = normalizeMachineState(machine.state);
  if (st === 'running' && machine.ready !== true) return 'starting';
  return st;
}

function summarizeMachine(raw: unknown): InstaboxMachineSummary | null {
  if (!raw || typeof raw !== 'object') return null;
  const m = raw as Record<string, unknown>;
  const rt = m.runtime && typeof m.runtime === 'object' ? (m.runtime as Record<string, unknown>) : null;
  return {
    id: String(m.id ?? ''),
    name: typeof m.name === 'string' ? m.name : null,
    state: typeof m.state === 'string' ? m.state : null,
    desiredState: typeof m.desiredState === 'string' ? m.desiredState : null,
    ready: rt?.ready === true,
    operationId: typeof m.operationId === 'string' ? m.operationId : null,
  };
}

function normalizeMachineName(raw?: string): string {
  if (!raw || !raw.trim()) return `rokbot-box-${randomBytes(3).toString('hex')}`;
  const value = raw.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63);
  if (!value || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(value)) {
    return `rokbot-box-${randomBytes(3).toString('hex')}`;
  }
  return value;
}

function normalizeSpec(spec?: InstaboxSpec): Record<string, number> {
  const merged = { ...INSTABOX_DEFAULT_SPEC, ...(spec ?? {}) };
  const out: Record<string, number> = {};
  for (const key of ['vcpus', 'memMiB', 'rootDiskGiB', 'persistentDiskGiB'] as const) {
    const val = Number(merged[key]);
    if (Number.isInteger(val) && val > 0) {
      out[key] = val;
    }
  }
  return out;
}

function httpErrorFromPayload(status: number, payload: unknown, secrets: string[]): InstaboxError {
  const root = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
  const body =
    root.error && typeof root.error === 'object' ? (root.error as Record<string, unknown>) : root;
  const message = redactBoxSecrets(body.message ?? `HTTP ${status}`, secrets);
  const requestId = typeof body.requestId === 'string' ? body.requestId : null;
  const code = typeof body.code === 'string' ? body.code : null;
  if (status === 401 || status === 403) {
    return new InstaboxError(
      INSTABOX_ERROR_CODES.UNAUTHORIZED,
      `Instabox refused the request (${code ?? status}): ${message}`,
      { status: 401, detail: { code, requestId } },
    );
  }
  if (status === 404) {
    return new InstaboxError(
      INSTABOX_ERROR_CODES.MACHINE_NOT_FOUND,
      `Instabox machine not found: ${message}`,
      { status: 404, detail: { code, requestId } },
    );
  }
  if (status === 409) {
    const retryAfterSeconds = Number(body.retryAfterSeconds);
    if (code === 'machine_cooldown' || (Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0)) {
      return new InstaboxError(
        INSTABOX_ERROR_CODES.MACHINE_COOLDOWN,
        `Instabox machine is in cooldown: ${message}`,
        {
          status: 409,
          retryable: false,
          detail: {
            code,
            requestId,
            retryAfterSeconds: Number.isFinite(retryAfterSeconds) ? retryAfterSeconds : null,
          },
        },
      );
    }
    return new InstaboxError(
      INSTABOX_ERROR_CODES.MACHINE_BUSY,
      `Instabox machine is busy: ${message}`,
      { status: 409, retryable: false, detail: { code, requestId } },
    );
  }
  return new InstaboxError(
    INSTABOX_ERROR_CODES.BAD_RESPONSE,
    `Instabox answered ${status}: ${message}`,
    { status, retryable: RETRYABLE_STATUSES.has(status), detail: { code, requestId } },
  );
}

function createInstaboxAbortError(context = 'Instabox operation'): InstaboxError {
  return new InstaboxError(INSTABOX_ERROR_CODES.TIMEOUT, `${context} aborted`, {
    status: 499,
    retryable: false,
  });
}

async function sleepWithAbortSignal(
  ms: number,
  signal?: AbortSignal,
  customSleep?: (ms: number) => Promise<void>,
): Promise<void> {
  if (signal?.aborted) {
    throw createInstaboxAbortError();
  }
  if (customSleep) {
    if (!signal) {
      await customSleep(ms);
      return;
    }
    let onAbort: (() => void) | undefined;
    try {
      await Promise.race([
        customSleep(ms),
        new Promise<never>((_, reject) => {
          onAbort = () => reject(createInstaboxAbortError());
          signal.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createInstaboxAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class InstaboxClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly allowInsecure: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly lookupFn?: DnsLookupFn;
  private readonly customSleep?: (ms: number) => Promise<void>;
  private readonly retries: number;
  private readonly requestTimeoutMs: number;

  constructor(opts: {
    apiKey: string;
    baseUrl?: string;
    allowInsecureForTest?: boolean;
    fetchImpl?: typeof fetch;
    lookupFn?: DnsLookupFn;
    sleep?: (ms: number) => Promise<void>;
    retries?: number;
    requestTimeoutMs?: number;
  }) {
    this.apiKey = validateInstaboxApiKey(opts.apiKey);
    this.allowInsecure = opts.allowInsecureForTest === true;
    this.baseUrl = validateInstaboxBaseUrl(opts.baseUrl, this.allowInsecure);
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.lookupFn = opts.lookupFn;
    this.customSleep = opts.sleep;
    this.retries = opts.retries ?? 3;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 30_000;
  }

  private sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return sleepWithAbortSignal(ms, signal, this.customSleep);
  }

  private async request(
    method: string,
    reqPath: string,
    opts: {
      body?: unknown;
      headers?: Record<string, string>;
      retry?: boolean;
      timeoutMs?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<{ status: number; payload: Record<string, unknown> }> {
    if (opts.signal?.aborted) {
      throw createInstaboxAbortError(`${method} ${reqPath}`);
    }
    const targetUrl = `${this.baseUrl}${reqPath}`;
    const safeFetch = await resolveSafeInstaboxTransport(
      targetUrl,
      this.allowInsecure,
      this.fetchImpl,
      this.lookupFn,
      'INSTABOX_BASE_URL',
    );
    const shouldRetry = opts.retry !== false;
    const maxAttempts = shouldRetry ? this.retries + 1 : 1;
    let lastError: InstaboxError | null = null;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (opts.signal?.aborted) {
        throw createInstaboxAbortError(`${method} ${reqPath}`);
      }
      if (attempt > 0) {
        const delay = Math.min(4_000, Math.round(250 * 2 ** (attempt - 1)));
        await this.sleep(delay, opts.signal);
      }
      const timeoutSignal = AbortSignal.timeout(opts.timeoutMs ?? this.requestTimeoutMs);
      const requestSignal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;
      try {
        const res = await safeFetch(targetUrl, {
          method,
          headers: {
            'X-API-Key': this.apiKey,
            accept: 'application/json',
            ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
            ...(opts.headers ?? {}),
          },
          body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
          redirect: 'error',
          signal: requestSignal,
        });
        const text = await res.text();
        let payload: Record<string, unknown> = {};
        if (text) {
          try {
            payload = JSON.parse(text) as Record<string, unknown>;
          } catch {
            payload = {};
          }
        }
        if (res.ok) return { status: res.status, payload };
        const err = httpErrorFromPayload(res.status, payload, [this.apiKey]);
        if (shouldRetry && err.retryable) {
          lastError = err;
          continue;
        }
        throw err;
      } catch (cause) {
        if (opts.signal?.aborted) {
          throw createInstaboxAbortError(`${method} ${reqPath}`);
        }
        if (cause instanceof InstaboxError) throw cause;
        const c = cause as { name?: string; code?: string; message?: string; cause?: { code?: string } };
        const rawCode = c?.cause?.code ?? c?.code ?? c?.name ?? '';
        const isTimeout = c?.name === 'AbortError' || c?.name === 'TimeoutError' || timeoutSignal.aborted;
        const isNetwork = NETWORK_CODES.has(rawCode) || isTimeout;
        const err = new InstaboxError(
          isTimeout ? INSTABOX_ERROR_CODES.TIMEOUT : isNetwork ? INSTABOX_ERROR_CODES.NETWORK : INSTABOX_ERROR_CODES.BAD_RESPONSE,
          redactBoxSecrets(`${method} ${reqPath} failed: ${c?.message ?? String(cause)}`, [this.apiKey]),
          { retryable: isNetwork, status: isTimeout ? 504 : 502 },
        );
        if (!shouldRetry || !err.retryable) throw err;
        lastError = err;
      }
    }
    throw lastError ?? new InstaboxError(INSTABOX_ERROR_CODES.NETWORK, `${method} ${reqPath} failed`);
  }

  async listMachines(signal?: AbortSignal): Promise<InstaboxMachineSummary[]> {
    const { payload } = await this.request('GET', '/v1/machines', { signal });
    const list = Array.isArray(payload.machines) ? payload.machines : [];
    return list.map(summarizeMachine).filter((m): m is InstaboxMachineSummary => Boolean(m?.id));
  }

  async listSnapshots(signal?: AbortSignal): Promise<InstaboxSnapshotInfo[]> {
    const { payload } = await this.request('GET', '/v1/snapshots', { signal });
    return Array.isArray(payload.snapshots) ? (payload.snapshots as InstaboxSnapshotInfo[]) : [];
  }

  async getMachine(machineId: string, signal?: AbortSignal): Promise<InstaboxMachineSummary> {
    const { payload } = await this.request('GET', `/v1/machines/${encodeURIComponent(machineId)}`, { signal });
    const m = summarizeMachine(payload);
    if (!m?.id) {
      throw new InstaboxError(INSTABOX_ERROR_CODES.BAD_RESPONSE, 'Instabox returned an empty machine record');
    }
    return m;
  }

  async lifecycle(machineId: string, verb: 'start' | 'resume' | 'suspend', signal?: AbortSignal): Promise<void> {
    const { status } = await this.request('POST', `/v1/machines/${encodeURIComponent(machineId)}/${verb}`, {
      body: {},
      headers: { 'Idempotency-Key': randomUUID() },
      retry: false,
      signal,
    });
    if (status !== 200 && status !== 201 && status !== 202) {
      throw new InstaboxError(INSTABOX_ERROR_CODES.BAD_RESPONSE, `Instabox ${verb} answered ${status}`);
    }
  }

  async waitUntilRunning(
    machineId: string,
    opts: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<InstaboxMachineSummary> {
    const timeoutMs = opts.timeoutMs ?? 180_000;
    const deadline = Date.now() + timeoutMs;
    let delay = 400;
    while (true) {
      if (opts.signal?.aborted) {
        throw createInstaboxAbortError(`waitUntilRunning(${machineId})`);
      }
      const m = await this.getMachine(machineId, opts.signal);
      const st = boxStateOf(m);
      if (st === 'running') return m;
      if (st === 'stopped' || st === 'unknown') {
        throw new InstaboxError(
          INSTABOX_ERROR_CODES.MACHINE_NOT_FOUND,
          `Instabox machine ${machineId} is ${st} while waiting for it to run`,
        );
      }
      if (Date.now() >= deadline) {
        throw new InstaboxError(
          INSTABOX_ERROR_CODES.TIMEOUT,
          `Instabox machine ${machineId} did not become ready within ${Math.round(timeoutMs / 1000)}s (last state: ${st})`,
          { status: 504, retryable: true },
        );
      }
      await this.sleep(delay, opts.signal);
      delay = Math.min(4_000, Math.round(delay * 1.5));
    }
  }

  async selectTemplateOrSnapshot(opts: {
    snapshotId?: string;
    templateId?: string;
    signal?: AbortSignal;
  }): Promise<{
    kind: 'snapshot' | 'template';
    snapshotId?: string;
    snapshotName?: string | null;
    templateId?: string;
    defaultSpec?: InstaboxSpec | null;
  }> {
    if (opts.templateId?.trim()) {
      return { kind: 'template', templateId: opts.templateId.trim() };
    }
    if (opts.snapshotId?.trim()) {
      const target = opts.snapshotId.trim();
      if (/^sn_[a-z2-7]{26}$/.test(target)) {
        return { kind: 'snapshot', snapshotId: target, snapshotName: null, defaultSpec: null };
      }
      const snapshots = await this.listSnapshots(opts.signal);
      const found = snapshots.find((s) => s?.name === target && s?.status === 'ready' && s?.id);
      if (!found) {
        throw new InstaboxError(INSTABOX_ERROR_CODES.MACHINE_NOT_FOUND, `Ready Instabox snapshot not found: ${target}`);
      }
      return {
        kind: 'snapshot',
        snapshotId: found.id,
        snapshotName: found.name ?? null,
        defaultSpec: found.defaultSpec ?? null,
      };
    }
    let snapshots: InstaboxSnapshotInfo[] = [];
    try {
      snapshots = await this.listSnapshots(opts.signal);
    } catch (err) {
      if (!(err instanceof InstaboxError && err.code === INSTABOX_ERROR_CODES.UNAUTHORIZED)) {
        throw err;
      }
    }
    for (const preferred of INSTABOX_PREFERRED_SNAPSHOTS) {
      const ready = snapshots.find(
        (s) => (s?.name === preferred || s?.id === preferred) && s?.status === 'ready' && s?.id,
      );
      if (ready) {
        return {
          kind: 'snapshot',
          snapshotId: ready.id,
          snapshotName: ready.name ?? null,
          defaultSpec: ready.defaultSpec ?? null,
        };
      }
    }
    return { kind: 'template', templateId: INSTABOX_DEFAULT_TEMPLATE_ID };
  }

  async createMachine(opts: {
    name?: string;
    snapshotId?: string;
    templateId?: string;
    spec?: InstaboxSpec;
    signal?: AbortSignal;
  }): Promise<{ machineId: string; name: string; machine: InstaboxMachineSummary }> {
    const machineName = normalizeMachineName(opts.name);
    const body: Record<string, unknown> = {
      name: machineName,
      desiredState: 'running',
      ...normalizeSpec(opts.spec),
    };
    if (opts.snapshotId) {
      body.snapshotId = opts.snapshotId;
    } else {
      body.templateId = opts.templateId || INSTABOX_DEFAULT_TEMPLATE_ID;
    }
    const { payload } = await this.request('POST', '/v1/machines', {
      body,
      headers: { 'Idempotency-Key': randomUUID() },
      retry: false,
      signal: opts.signal,
    });
    const rawMachine = payload.machine && typeof payload.machine === 'object' ? payload.machine : null;
    const machineId =
      (typeof payload.machineId === 'string' && payload.machineId) ||
      (rawMachine && typeof (rawMachine as { id?: unknown }).id === 'string'
        ? String((rawMachine as { id: string }).id)
        : '') ||
      (typeof payload.id === 'string' && payload.id.startsWith('m_') ? payload.id : '');
    if (!machineId) {
      throw new InstaboxError(INSTABOX_ERROR_CODES.BAD_RESPONSE, 'Instabox createMachine did not return a machineId');
    }
    const summary =
      summarizeMachine(rawMachine) ?? {
        id: machineId,
        name: machineName,
        state: 'creating',
        desiredState: 'running',
        ready: false,
        operationId: typeof payload.id === 'string' ? payload.id : null,
      };
    return { machineId, name: summary.name ?? machineName, machine: summary };
  }

  async exec(
    machineId: string,
    cmd: string,
    opts: { timeoutSeconds?: number; cwd?: string; envs?: Record<string, string>; signal?: AbortSignal } = {},
  ): Promise<{ stdout: string; stderr: string; exitCode: number; timedOut: boolean }> {
    const timeoutSeconds = Math.min(600, Math.max(1, Math.trunc(opts.timeoutSeconds ?? 120)));
    const body: Record<string, unknown> = { cmd, timeoutSeconds, noHistory: true };
    if (opts.cwd) body.cwd = opts.cwd;
    if (opts.envs) body.envs = opts.envs;
    const { payload } = await this.request('POST', `/v1/machines/${encodeURIComponent(machineId)}/exec`, {
      body,
      timeoutMs: (timeoutSeconds + 30) * 1000,
      signal: opts.signal,
    });
    if (typeof payload.exitCode !== 'number') {
      throw new InstaboxError(INSTABOX_ERROR_CODES.BAD_RESPONSE, 'Instabox exec returned no exit code');
    }
    return {
      stdout: String(payload.stdout ?? ''),
      stderr: String(payload.stderr ?? ''),
      exitCode: payload.exitCode,
      timedOut: payload.timedOut === true,
    };
  }

  async publishGatewayPort(
    machineId: string,
    opts: {
      port?: number;
      name?: string;
      access?: 'private' | 'public';
      rotateToken?: boolean;
      signal?: AbortSignal;
    } = {},
  ): Promise<{
    port: number;
    url: string;
    access: 'private' | 'public';
    token: string | null;
    edgeCookie: string;
    rotated: boolean;
  }> {
    const port = opts.port ?? INSTABOX_HOST_DIRECT_GATEWAY_PORT;
    const access = opts.access ?? 'private';
    let needRotate = Boolean(opts.rotateToken);
    if (access === 'private' && !needRotate) {
      const listed = await this.request('GET', `/v1/machines/${encodeURIComponent(machineId)}/ports`, {
        signal: opts.signal,
      });
      const ports = Array.isArray(listed.payload.ports) ? (listed.payload.ports as Record<string, unknown>[]) : [];
      const existing = ports.find((p) => Number(p.port) === port && (p.protocol ?? 'http') === 'http');
      if (existing?.access === 'private') needRotate = true;
    }
    const { payload } = await this.request('POST', `/v1/machines/${encodeURIComponent(machineId)}/ports`, {
      body: {
        port,
        name: opts.name ?? 'rokbot-gateway',
        protocol: 'http',
        access,
        ...(access === 'private' && needRotate ? { rotateToken: true } : {}),
      },
      signal: opts.signal,
    });
    const url = typeof payload.url === 'string' ? payload.url.replace(/\/+$/, '') : '';
    if (!url) {
      throw new InstaboxError(
        INSTABOX_ERROR_CODES.BAD_RESPONSE,
        'Instabox did not return a URL for the execution gateway port',
      );
    }
    const token = typeof payload.token === 'string' ? payload.token.trim() : '';
    if (access === 'private' && !/^ibp_[A-Za-z0-9_-]{8,}$/.test(token)) {
      throw new InstaboxError(
        INSTABOX_ERROR_CODES.BAD_RESPONSE,
        'Instabox did not return a valid private port token',
      );
    }
    return {
      port,
      url,
      access: payload.access === 'public' ? 'public' : 'private',
      token: token || null,
      edgeCookie: token ? `${INSTABOX_EDGE_COOKIE_NAME}=${token}` : '',
      rotated: needRotate,
    };
  }
}

/**
 * Generates an idempotent bootstrap shell script that deploys the native `rokbot-box`
 * Docker container (default `ghcr.io/hongfaqiu/rokbot-box:latest`, including Office &
 * anti-bot stealth suites) on loopback ports 13370/13390/16080/16081 (avoiding collision
 * with Instabox VM's own 1337/1338/1339 agent) and fronts it with a single-port,
 * zero-dependency `rokbot-box/v1` gateway on `127.0.0.1:<gatewayPort>`, guarded by
 * nftables (keeping TCP port 22 open). ROKBOT_NODE_TOKEN is read strictly from env.
 */
export function renderNativeInstaboxBootstrapScript(opts: {
  gatewayPort?: number;
  desktopPort?: number;
  boxImage?: string;
} = {}): string {
  const gatewayPort = Math.trunc(opts.gatewayPort ?? INSTABOX_HOST_DIRECT_GATEWAY_PORT);
  const desktopPort = Math.trunc(opts.desktopPort ?? INSTABOX_HOST_DIRECT_DESKTOP_PORT);
  const boxImage = validateInstaboxBoxImage(opts.boxImage);
  if (!Number.isInteger(gatewayPort) || gatewayPort < 1024 || gatewayPort > 65535 || gatewayPort === 22) {
    throw new InstaboxError(INSTABOX_ERROR_CODES.BAD_RESPONSE, 'Invalid gateway port', { status: 400 });
  }
  if (!Number.isInteger(desktopPort) || desktopPort < 1024 || desktopPort > 65535 || desktopPort === 22) {
    throw new InstaboxError(INSTABOX_ERROR_CODES.BAD_RESPONSE, 'Invalid desktop port', { status: 400 });
  }

  return [
    'set -euo pipefail',
    'export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    'if [ -z "${ROKBOT_NODE_TOKEN:-}" ]; then echo "ROKBOT_NODE_TOKEN env var is required" >&2; exit 2; fi',
    'NODE_BIN="$(command -v node || echo /usr/local/bin/node)"',
    `ROKBOT_BOX_IMAGE='${boxImage}'`,
    `BOX_EXEC_PORT=${INSTABOX_DOCKER_EXEC_PORT}`,
    `BOX_WINDOW_PORT=${INSTABOX_DOCKER_WINDOW_PORT}`,
    `BOX_DESKTOP_VNC_PORT=${INSTABOX_DOCKER_DESKTOP_VNC_PORT}`,
    `BOX_FORK_VNC_PORT=${INSTABOX_DOCKER_FORK_VNC_PORT}`,
    'DATA_ROOT="/srv/rokbot-box"',
    'if [ -d /data ] && [ -w /data ]; then DATA_ROOT="/data/rokbot-box"; fi',
    'is_native_boxd() {',
    '  curl -fsS --max-time 1 "$1/health" 2>/dev/null | grep -q \'"protocol"[[:space:]]*:[[:space:]]*"rokbot-box/v1"\'',
    '}',
    'if ! is_native_boxd "http://127.0.0.1:1337" && command -v docker >/dev/null 2>&1; then',
    '  sudo mkdir -p "${DATA_ROOT}/home" "${DATA_ROOT}/workspace"',
    '  DOCKER_CMD="docker"',
    '  if ! docker info >/dev/null 2>&1 && sudo docker info >/dev/null 2>&1; then DOCKER_CMD="sudo docker"; fi',
    '  $DOCKER_CMD pull "${ROKBOT_BOX_IMAGE}"',
    '  CUR_IMG="$($DOCKER_CMD inspect -f "{{.Config.Image}}" rokbot-box 2>/dev/null || true)"',
    '  CUR_RUN="$($DOCKER_CMD inspect -f "{{.State.Running}}" rokbot-box 2>/dev/null || true)"',
    '  CUR_TOK="$($DOCKER_CMD inspect -f "{{range .Config.Env}}{{println .}}{{end}}" rokbot-box 2>/dev/null | sed -n "s/^BOXD_TOKEN=//p" | head -n 1 || true)"',
    '  if [ "${CUR_IMG}" != "${ROKBOT_BOX_IMAGE}" ] || [ "${CUR_RUN}" != "true" ] || [ "${CUR_TOK}" != "${ROKBOT_NODE_TOKEN}" ]; then',
    '    $DOCKER_CMD rm -f rokbot-box >/dev/null 2>&1 || true',
    '    $DOCKER_CMD run -d --name rokbot-box --restart unless-stopped --shm-size=1g \\',
    '      -p "127.0.0.1:${BOX_EXEC_PORT}:1337" \\',
    '      -p "127.0.0.1:${BOX_WINDOW_PORT}:1339" \\',
    '      -p "127.0.0.1:${BOX_DESKTOP_VNC_PORT}:6080" \\',
    '      -p "127.0.0.1:${BOX_FORK_VNC_PORT}:6081" \\',
    '      -v "${DATA_ROOT}/home:/home/box" \\',
    '      -v "${DATA_ROOT}/workspace:/workspace" \\',
    '      -e "BOXD_TOKEN=${ROKBOT_NODE_TOKEN}" \\',
    '      -e "TZ=${TZ:-Asia/Shanghai}" \\',
    '      "${ROKBOT_BOX_IMAGE}" >/dev/null',
    '  fi',
    '  for _ in $(seq 1 90); do',
    '    if is_native_boxd "http://127.0.0.1:${BOX_EXEC_PORT}"; then break; fi',
    '    sleep 0.5',
    '  done',
    'fi',
    'sudo mkdir -p /srv/rokbot-native-gateway /workspace',
    '(',
    '  umask 077',
    '  tmp_env="$(sudo mktemp /etc/.rokbot-gateway.env.XXXXXX)"',
    '  sudo chmod 600 "$tmp_env"',
    '  sudo tee "$tmp_env" >/dev/null <<EOF_ROKBOT_ENV',
    'ROKBOT_NODE_TOKEN=${ROKBOT_NODE_TOKEN}',
    `ROKBOT_NODE_PORT=${gatewayPort}`,
    `ROKBOT_DESKTOP_PORT=${desktopPort}`,
    `ROKBOT_BOX_IMAGE=${boxImage}`,
    `ROKBOT_BOXD_EXEC_PORT=${INSTABOX_DOCKER_EXEC_PORT}`,
    `ROKBOT_BOXD_WINDOW_PORT=${INSTABOX_DOCKER_WINDOW_PORT}`,
    `ROKBOT_BOXD_DESKTOP_VNC_PORT=${INSTABOX_DOCKER_DESKTOP_VNC_PORT}`,
    `ROKBOT_BOXD_FORK_VNC_PORT=${INSTABOX_DOCKER_FORK_VNC_PORT}`,
    'ROKBOT_WORKSPACE=/workspace',
    'EOF_ROKBOT_ENV',
    '  sudo chown root:root "$tmp_env"',
    '  sudo chmod 600 "$tmp_env"',
    '  sudo mv -f "$tmp_env" /etc/rokbot-gateway.env',
    ')',
    "sudo tee /srv/rokbot-native-gateway/server.mjs >/dev/null <<'EOF_ROKBOT_GW'",
    "import http from 'node:http';",
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "import os from 'node:os';",
    "import crypto from 'node:crypto';",
    "import { spawn } from 'node:child_process';",
    "const PORT = Number(process.env.ROKBOT_NODE_PORT || 18443);",
    "const FALLBACK_DESKTOP_PORT = Number(process.env.ROKBOT_DESKTOP_PORT || 6080);",
    "const DOCKER_EXEC_PORT = Number(process.env.ROKBOT_BOXD_EXEC_PORT || 13370);",
    "const DOCKER_WIN_PORT = Number(process.env.ROKBOT_BOXD_WINDOW_PORT || 13390);",
    "const DOCKER_DESKTOP_VNC_PORT = Number(process.env.ROKBOT_BOXD_DESKTOP_VNC_PORT || 16080);",
    "const DOCKER_FORK_VNC_PORT = Number(process.env.ROKBOT_BOXD_FORK_VNC_PORT || 16081);",
    "const BOX_IMAGE = String(process.env.ROKBOT_BOX_IMAGE || 'ghcr.io/hongfaqiu/rokbot-box:latest');",
    "const TOKEN = String(process.env.ROKBOT_NODE_TOKEN || '');",
    "const WORKSPACE = path.resolve(process.env.ROKBOT_WORKSPACE || '/workspace');",
    "const MAX_BODY_BYTES = 16 * 1024 * 1024;",
    "const MAX_FILE_READ_BYTES = 16 * 1024 * 1024;",
    "const DEFAULT_MAX_EXEC_OUTPUT_BYTES = 1024 * 1024;",
    "const MAX_EXEC_OUTPUT_BYTES = 16 * 1024 * 1024;",
    "const PROTECTED_PREFIXES = ['/proc', '/sys', '/dev', '/etc/shadow', '/etc/gshadow', '/etc/sudoers', '/etc/sudoers.d', '/run/boxd', '/etc/rokbot-gateway.env', '/srv/rokbot-native-gateway'];",
    "const PROTECTED_BASES = new Set(['.vault-key', 'vault.key', 'host.db', 'host.db-wal', 'host.db-shm', 'host.sqlite', 'host.sqlite-wal', 'host.sqlite-shm']);",
    "const DANGEROUS_ENV_RE = /^(?:DYLD_|LD_|GCONV_PATH$|GLIBC_TUNABLES$|NODE_OPTIONS$|NODE_EXTRA_CA_CERTS$|PYTHONSTARTUP$|PERL5OPT$|RUBYOPT$|BASH_ENV$|ENV$|IFS$|ZDOTDIR$|CDPATH$|HOSTALIASES$)/i;",
    "const SECRET_ENV_RE = /^(?:ROKBOT_NODE_TOKEN$|BOXD_TOKEN$|ROKBOT_ADMIN_PASSWORD$|ROKBOT_VAULT_KEY$|ROKBOT_VAULT_MASTER_KEY$|ROKBOT_BOX_TOKEN$|ROKBOT_.*(?:KEY|SECRET|TOKEN|PASSWORD)$)/i;",
    "function httpErr(status, code, message) { const e = new Error(message); e.status = status; e.code = code; return e; }",
    "function isSubPathOrSame(cand, root) { const nc = path.resolve(cand); const nr = path.resolve(root); return nc === nr || nc.startsWith(nr.endsWith(path.sep) ? nr : nr + path.sep); }",
    "function assertNotProtectedHostPath(p) {",
    "  const abs = path.resolve(p);",
    "  for (const pref of PROTECTED_PREFIXES) { if (abs === pref || abs.startsWith(pref + '/')) throw httpErr(403, 'path_forbidden', 'Access denied to protected system path'); }",
    "  if (abs.startsWith('/private/')) {",
    "    const stripped = abs.slice('/private'.length);",
    "    for (const pref of PROTECTED_PREFIXES) { if (stripped === pref || stripped.startsWith(pref + '/')) throw httpErr(403, 'path_forbidden', 'Access denied to protected system path'); }",
    "  }",
    "  if (PROTECTED_BASES.has(path.basename(abs).toLowerCase())) throw httpErr(403, 'path_forbidden', 'Access denied to protected host file');",
    "}",
    "async function resolveLongestRealPath(targetPath) {",
    "  const abs = path.resolve(targetPath);",
    "  const parts = [];",
    "  let cur = abs;",
    "  while (true) {",
    "    let st = null;",
    "    try { st = await fs.promises.lstat(cur); } catch (e) { if (!e || e.code !== 'ENOENT') throw e; }",
    "    if (st) {",
    "      let real;",
    "      try { real = await fs.promises.realpath(cur); } catch { throw httpErr(403, 'path_forbidden', 'Access denied to unresolved path'); }",
    "      return parts.length > 0 ? path.join(real, ...parts.reverse()) : real;",
    "    }",
    "    const parent = path.dirname(cur);",
    "    if (parent === cur) return abs;",
    "    parts.push(path.basename(cur));",
    "    cur = parent;",
    "  }",
    "}",
    "async function resolveWorkspacePath(rawInput) {",
    "  const raw = String(rawInput ?? '').trim();",
    "  if (!raw || raw.includes('\\0')) throw httpErr(400, 'bad_request', 'Invalid path');",
    "  const norm = raw.replace(/\\\\/g, '/');",
    "  let candidate;",
    "  if (norm === '/workspace' || norm.startsWith('/workspace/')) {",
    "    const rel = norm === '/workspace' ? '' : norm.slice('/workspace/'.length);",
    "    candidate = path.resolve(WORKSPACE, rel);",
    "  } else if (path.isAbsolute(raw)) {",
    "    candidate = path.resolve(raw);",
    "  } else {",
    "    candidate = path.resolve(WORKSPACE, raw);",
    "  }",
    "  assertNotProtectedHostPath(candidate);",
    "  const realRoot = await resolveLongestRealPath(WORKSPACE);",
    "  const realTarget = await resolveLongestRealPath(candidate);",
    "  assertNotProtectedHostPath(realTarget);",
    "  if (!isSubPathOrSame(realTarget, realRoot)) throw httpErr(403, 'path_forbidden', 'Path escapes workspace root');",
    "  return { candidate, realRoot, realTarget };",
    "}",
    "function sanitizeExecEnv(extraEnv) {",
    "  const out = {};",
    "  for (const [k, v] of Object.entries(process.env)) {",
    "    if (v === undefined || DANGEROUS_ENV_RE.test(k) || SECRET_ENV_RE.test(k)) continue;",
    "    out[k] = v;",
    "  }",
    "  if (extraEnv && typeof extraEnv === 'object' && !Array.isArray(extraEnv)) {",
    "    for (const [k, v] of Object.entries(extraEnv)) {",
    "      if (v === undefined || v === null || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) continue;",
    "      if (DANGEROUS_ENV_RE.test(k) || SECRET_ENV_RE.test(k)) continue;",
    "      out[k] = String(v);",
    "    }",
    "  }",
    "  return out;",
    "}",
    "function authOk(req) {",
    "  if (!TOKEN) return false;",
    "  const h = String(req.headers.authorization || '');",
    "  const got = h.startsWith('Bearer ') ? h.slice(7).trim() : '';",
    "  const a = Buffer.from(got, 'utf8');",
    "  const b = Buffer.from(TOKEN, 'utf8');",
    "  return a.length === b.length && crypto.timingSafeEqual(a, b);",
    "}",
    "function sendJson(res, code, body, extraHeaders) {",
    "  const b = Buffer.from(JSON.stringify(body));",
    "  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': String(b.length), ...(extraHeaders || {}) });",
    "  res.end(b);",
    "}",
    "async function readBody(req, maxBytes = MAX_BODY_BYTES) {",
    "  const cl = Number(req.headers['content-length']);",
    "  if (Number.isFinite(cl) && cl > maxBytes) throw httpErr(413, 'payload_too_large', 'Request body too large');",
    "  const chunks = [];",
    "  let total = 0;",
    "  for await (const c of req) {",
    "    total += c.length;",
    "    if (total > maxBytes) throw httpErr(413, 'payload_too_large', 'Request body too large');",
    "    chunks.push(c);",
    "  }",
    "  const raw = Buffer.concat(chunks).toString('utf8');",
    "  if (!raw) return {};",
    "  try {",
    "    const parsed = JSON.parse(raw);",
    "    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw httpErr(400, 'bad_request', 'JSON body must be an object');",
    "    return parsed;",
    "  } catch (err) {",
    "    if (err && err.status) throw err;",
    "    throw httpErr(400, 'bad_request', 'Invalid JSON body');",
    "  }",
    "}",
    "async function proxyTo(base, req, res, targetPath) {",
    "  try {",
    "    const upstream = http.request(base + targetPath, { method: req.method, headers: { ...req.headers, host: new URL(base).host } }, (ur) => {",
    "      ur.on('error', () => { if (!res.destroyed) res.destroy(); });",
    "      if (!res.headersSent) res.writeHead(ur.statusCode || 502, ur.headers);",
    "      ur.pipe(res);",
    "    });",
    "    const abortUpstream = () => { if (!upstream.destroyed) upstream.destroy(); };",
    "    req.on('aborted', abortUpstream);",
    "    req.on('close', () => { if (!req.complete) abortUpstream(); });",
    "    res.on('close', () => { if (!res.writableEnded) abortUpstream(); });",
    "    res.on('error', abortUpstream);",
    "    upstream.on('error', () => {",
    "      if (!res.headersSent) sendJson(res, 502, { error: { code: 'upstream', message: 'upstream unavailable' } });",
    "      else if (!res.destroyed) res.destroy();",
    "    });",
    "    req.pipe(upstream);",
    "  } catch {",
    "    if (!res.headersSent) sendJson(res, 502, { error: { code: 'upstream', message: 'upstream error' } });",
    "    else if (!res.destroyed) res.destroy();",
    "  }",
    "}",
    "async function probeBoxd(port) {",
    "  try {",
    "    const r = await fetch('http://127.0.0.1:' + port + '/health', { signal: AbortSignal.timeout(800) });",
    "    if (!r.ok) return false;",
    "    const j = await r.json().catch(() => null);",
    "    return Boolean(j && j.protocol === 'rokbot-box/v1');",
    "  } catch { return false; }",
    "}",
    "async function resolveBoxd() {",
    "  if (await probeBoxd(DOCKER_EXEC_PORT)) {",
    "    return { exec: 'http://127.0.0.1:' + DOCKER_EXEC_PORT, win: 'http://127.0.0.1:' + DOCKER_WIN_PORT, desktopVnc: DOCKER_DESKTOP_VNC_PORT, forkVnc: DOCKER_FORK_VNC_PORT, protocol: 'rokbot-box/v1', source: 'docker' };",
    "  }",
    "  if (await probeBoxd(1337)) {",
    "    return { exec: 'http://127.0.0.1:1337', win: 'http://127.0.0.1:1339', desktopVnc: FALLBACK_DESKTOP_PORT, forkVnc: 6081, protocol: 'rokbot-box/v1', source: 'native' };",
    "  }",
    "  return null;",
    "}",
    "function isWindowRoute(pathname) {",
    "  return pathname.startsWith('/v1/screen') || pathname.startsWith('/v1/screenshot') || pathname.startsWith('/v1/cursor') || pathname.startsWith('/v1/mouse/') || pathname.startsWith('/v1/keyboard/') || pathname.startsWith('/v1/windows') || pathname.startsWith('/v1/clipboard');",
    "}",
    "const server = http.createServer(async (req, res) => {",
    "  try {",
    "  const rawUrl = String(req.url || '/').replace(/^\\/\\/+(?=vnc\\/(?:desktop|fork)(?:\\/|\\?|$))/, '/');",
    "  const u = new URL(rawUrl, 'http://127.0.0.1');",
    "  const boxd = await resolveBoxd();",
    "  if (u.pathname === '/health') {",
    "    const vncPort = boxd ? boxd.desktopVnc : FALLBACK_DESKTOP_PORT;",
    "    let vncUp = false;",
    "    try { const vr = await fetch('http://127.0.0.1:' + vncPort + '/', { signal: AbortSignal.timeout(700) }); vncUp = vr.status > 0; } catch {}",
    "    return sendJson(res, 200, { ok: true, ready: true, protocol: 'rokbot-execution/v1', boxdProtocol: boxd ? boxd.protocol : null, boxdSource: boxd ? boxd.source : null, boxImage: BOX_IMAGE, hostname: os.hostname(), os: process.platform, arch: process.arch, services: { boxd: Boolean(boxd), desktop: vncUp, window: { available: Boolean(boxd) || vncUp } } });",
    "  }",
    "  if (!authOk(req)) return sendJson(res, 401, { error: { code: 'unauthorized', message: 'invalid token' } });",
    "  if (u.pathname.startsWith('/vnc/desktop/')) return proxyTo('http://127.0.0.1:' + (boxd ? boxd.desktopVnc : FALLBACK_DESKTOP_PORT), req, res, u.pathname.slice('/vnc/desktop'.length) + u.search);",
    "  if (u.pathname.startsWith('/vnc/fork/')) return proxyTo('http://127.0.0.1:' + (boxd ? boxd.forkVnc : 6081), req, res, u.pathname.slice('/vnc/fork'.length) + u.search);",
    "  if (boxd && isWindowRoute(u.pathname)) return proxyTo(boxd.win, req, res, u.pathname + u.search);",
    "  if (boxd && u.pathname.startsWith('/v1/')) return proxyTo(boxd.exec, req, res, u.pathname + u.search);",
    "  if (u.pathname === '/v1/doctor') return sendJson(res, 200, { ok: true, hostname: os.hostname(), os: process.platform, arch: process.arch, workspaceRoot: WORKSPACE });",
    "  if (u.pathname === '/v1/exec' && req.method === 'POST') {",
    "    const body = await readBody(req);",
    "    const start = Date.now();",
    "    const cwd = body.cwd ? (await resolveWorkspacePath(String(body.cwd))).realTarget : (await resolveWorkspacePath(WORKSPACE)).realTarget;",
    "    const cmd = Array.isArray(body.cmd) ? String(body.cmd[0] || '') : 'sh';",
    "    if (!cmd) throw httpErr(400, 'bad_request', 'Empty command');",
    "    const args = Array.isArray(body.cmd) ? body.cmd.slice(1).map(String) : ['-lc', String(body.cmd || '')];",
    "    const maxOutputBytes = Math.max(1024, Math.min(MAX_EXEC_OUTPUT_BYTES, Number(body.maxOutputBytes || DEFAULT_MAX_EXEC_OUTPUT_BYTES) || DEFAULT_MAX_EXEC_OUTPUT_BYTES));",
    "    const timeoutMs = Math.max(100, Math.min(3600000, Number(body.timeoutMs || 30000) || 30000));",
    "    const child = spawn(cmd, args, { cwd, env: sanitizeExecEnv(body.env), stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32' });",
    "    const stdoutChunks = [];",
    "    const stderrChunks = [];",
    "    let stdoutBytes = 0, stderrBytes = 0, truncated = false, timedOut = false, cancelled = false, replied = false, killTimer = null;",
    "    const killGroup = (sig) => {",
    "      if (!child.pid) return;",
    "      try { if (process.platform !== 'win32') process.kill(-child.pid, sig); else child.kill(sig); }",
    "      catch { try { child.kill(sig); } catch {} }",
    "    };",
    "    const finish = (payload) => {",
    "      if (replied) return;",
    "      replied = true;",
    "      clearTimeout(timer);",
    "      if (killTimer) clearTimeout(killTimer);",
    "      res.removeListener('close', onClientClose);",
    "      sendJson(res, 200, payload);",
    "    };",
    "    const onClientClose = () => {",
    "      if (replied || res.writableEnded) return;",
    "      cancelled = true;",
    "      killGroup('SIGTERM');",
    "      if (!killTimer) { killTimer = setTimeout(() => killGroup('SIGKILL'), 150); killTimer.unref?.(); }",
    "    };",
    "    res.on('close', onClientClose);",
    "    const timer = setTimeout(() => {",
    "      timedOut = true;",
    "      killGroup('SIGTERM');",
    "      if (!killTimer) { killTimer = setTimeout(() => killGroup('SIGKILL'), 2000); killTimer.unref?.(); }",
    "    }, timeoutMs);",
    "    timer.unref?.();",
    "    const appendBounded = (chunks, currentBytes, chunk) => {",
    "      if (currentBytes >= maxOutputBytes) { truncated = true; return currentBytes; }",
    "      const rem = maxOutputBytes - currentBytes;",
    "      if (chunk.length > rem) { chunks.push(chunk.subarray(0, rem)); truncated = true; return currentBytes + rem; }",
    "      chunks.push(chunk); return currentBytes + chunk.length;",
    "    };",
    "    child.stdout.on('data', (d) => { stdoutBytes = appendBounded(stdoutChunks, stdoutBytes, d); });",
    "    child.stderr.on('data', (d) => { stderrBytes = appendBounded(stderrChunks, stderrBytes, d); });",
    "    if (body.stdin) { try { child.stdin.write(Buffer.from(String(body.stdin), 'base64')); } catch {} }",
    "    try { child.stdin.end(); } catch {}",
    "    child.on('error', (err) => finish({ id: body.id || 'exec', stdout: Buffer.concat(stdoutChunks).toString('utf8'), stderr: String(err && err.message || err), stdoutBase64: false, stderrBase64: false, exitCode: 127, signal: null, timedOut: false, cancelled, truncated, durationMs: Date.now() - start }));",
    "    child.on('close', (code, sig) => finish({ id: body.id || 'exec', stdout: Buffer.concat(stdoutChunks).toString('utf8'), stderr: Buffer.concat(stderrChunks).toString('utf8'), stdoutBase64: false, stderrBase64: false, exitCode: code ?? 1, signal: sig || null, timedOut, cancelled, truncated, durationMs: Date.now() - start }));",
    "    return;",
    "  }",
    "  if (u.pathname === '/v1/files/list') {",
    "    const { realTarget } = await resolveWorkspacePath(u.searchParams.get('path') || WORKSPACE);",
    "    const names = await fs.promises.readdir(realTarget);",
    "    const entries = (await Promise.all(names.map(async (n) => { try { const st = await fs.promises.lstat(path.join(realTarget, n)); return { name: n, path: path.join(realTarget, n), isDir: st.isDirectory(), size: st.size }; } catch { return null; } }))).filter(Boolean);",
    "    return sendJson(res, 200, { path: u.searchParams.get('path') || WORKSPACE, entries });",
    "  }",
    "  if (u.pathname === '/v1/files/stat') {",
    "    const rawP = u.searchParams.get('path') || WORKSPACE;",
    "    const { realTarget } = await resolveWorkspacePath(rawP);",
    "    try { const st = await fs.promises.lstat(realTarget); return sendJson(res, 200, { path: rawP, exists: true, isDir: st.isDirectory(), isSymlink: st.isSymbolicLink(), size: st.size }); } catch { return sendJson(res, 200, { path: rawP, exists: false }); }",
    "  }",
    "  if (u.pathname === '/v1/files/read' && req.method === 'POST') {",
    "    const body = await readBody(req);",
    "    const { realTarget } = await resolveWorkspacePath(body.path);",
    "    let lst;",
    "    try { lst = await fs.promises.lstat(realTarget); } catch (e) { if (e && e.code === 'ENOENT') throw httpErr(404, 'not_found', 'File not found'); throw e; }",
    "    if (lst.isSymbolicLink()) throw httpErr(403, 'path_forbidden', 'Symlinks are not allowed');",
    "    if (!lst.isFile()) throw httpErr(400, 'bad_request', 'Not a regular file');",
    "    const off = body.offset !== undefined && body.offset !== null ? Math.floor(Number(body.offset)) : 0;",
    "    if (!Number.isFinite(off) || off < 0) throw httpErr(400, 'bad_request', 'Invalid offset');",
    "    const hasLen = body.length !== undefined && body.length !== null;",
    "    const reqLen = hasLen ? Math.floor(Number(body.length)) : undefined;",
    "    if (hasLen && (!Number.isFinite(reqLen) || reqLen < 0)) throw httpErr(400, 'bad_request', 'Invalid length');",
    "    if (hasLen && reqLen > MAX_FILE_READ_BYTES) throw httpErr(413, 'payload_too_large', 'Requested read exceeds maximum size');",
    "    let fh;",
    "    try { fh = await fs.promises.open(realTarget, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)); }",
    "    catch (e) { if (e && e.code === 'ELOOP') throw httpErr(403, 'path_forbidden', 'Symlinks are not allowed'); if (e && e.code === 'ENOENT') throw httpErr(404, 'not_found', 'File not found'); throw e; }",
    "    try {",
    "      const fst = await fh.stat();",
    "      if (!fst.isFile() || fst.dev !== lst.dev || fst.ino !== lst.ino) throw httpErr(403, 'path_forbidden', 'File changed while opening');",
    "      if (!hasLen && fst.size > MAX_FILE_READ_BYTES) throw httpErr(413, 'payload_too_large', 'File exceeds maximum read size');",
    "      if (off >= fst.size) return sendJson(res, 200, { path: body.path, offset: off, length: 0, size: fst.size, eof: true, data: '', sha256: crypto.createHash('sha256').update(Buffer.alloc(0)).digest('hex') });",
    "      const toRead = Math.min(hasLen ? reqLen : fst.size - off, fst.size - off, MAX_FILE_READ_BYTES);",
    "      const buf = Buffer.alloc(toRead);",
    "      let totalRead = 0;",
    "      while (totalRead < toRead) { const r = await fh.read(buf, totalRead, toRead - totalRead, off + totalRead); if (!r || r.bytesRead <= 0) break; totalRead += r.bytesRead; }",
    "      const slice = buf.subarray(0, totalRead);",
    "      return sendJson(res, 200, { path: body.path, offset: off, length: slice.length, size: fst.size, eof: off + slice.length >= fst.size, data: slice.toString('base64'), sha256: crypto.createHash('sha256').update(slice).digest('hex') });",
    "    } finally { await fh.close().catch(() => {}); }",
    "  }",
    "  if (u.pathname === '/v1/files/write' && req.method === 'POST') {",
    "    const body = await readBody(req);",
    "    const { realRoot, realTarget } = await resolveWorkspacePath(body.path);",
    "    if (realTarget === realRoot) throw httpErr(400, 'bad_request', 'Cannot write to workspace root');",
    "    const dataBuf = Buffer.from(String(body.data || ''), 'base64');",
    "    if (dataBuf.length > MAX_FILE_READ_BYTES) throw httpErr(413, 'payload_too_large', 'Write chunk exceeds maximum size');",
    "    const chunkSha = crypto.createHash('sha256').update(dataBuf).digest('hex');",
    "    if (typeof body.sha256 === 'string' && body.sha256.toLowerCase() !== chunkSha.toLowerCase()) throw httpErr(409, 'checksum_mismatch', 'Chunk sha256 mismatch');",
    "    if (body.mkdirs !== false) {",
    "      await fs.promises.mkdir(path.dirname(realTarget), { recursive: true });",
    "      const parentReal = await fs.promises.realpath(path.dirname(realTarget));",
    "      if (!isSubPathOrSame(parentReal, realRoot)) throw httpErr(403, 'path_forbidden', 'Parent escapes workspace root');",
    "    }",
    "    let preLst = null;",
    "    try { preLst = await fs.promises.lstat(realTarget); } catch (e) { if (!e || e.code !== 'ENOENT') throw e; }",
    "    if (preLst && preLst.isSymbolicLink()) throw httpErr(403, 'path_forbidden', 'Symlinks are not allowed');",
    "    if (preLst && !preLst.isFile()) throw httpErr(400, 'bad_request', 'Target is not a regular file');",
    "    const hasOffset = body.offset !== undefined && body.offset !== null;",
    "    const off = hasOffset ? Math.floor(Number(body.offset)) : 0;",
    "    if (hasOffset && (!Number.isFinite(off) || off < 0)) throw httpErr(400, 'bad_request', 'Invalid offset');",
    "    const nofollow = fs.constants.O_NOFOLLOW || 0;",
    "    const flags = hasOffset ? (fs.constants.O_RDWR | fs.constants.O_CREAT | nofollow) : (body.truncate ? (fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | nofollow) : (fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | nofollow));",
    "    let fh;",
    "    try { fh = await fs.promises.open(realTarget, flags, 0o644); }",
    "    catch (e) { if (e && e.code === 'ELOOP') throw httpErr(403, 'path_forbidden', 'Symlinks are not allowed'); throw e; }",
    "    try {",
    "      const fst = await fh.stat();",
    "      if (!fst.isFile()) throw httpErr(403, 'path_forbidden', 'Not a regular file');",
    "      if (preLst && (fst.dev !== preLst.dev || fst.ino !== preLst.ino)) throw httpErr(403, 'path_forbidden', 'File changed while opening');",
    "      if (hasOffset) {",
    "        if (body.truncate) await fh.truncate(off);",
    "        let written = 0;",
    "        while (written < dataBuf.length) { const w = await fh.write(dataBuf, written, dataBuf.length - written, off + written); if (!w || w.bytesWritten <= 0) break; written += w.bytesWritten; }",
    "        if (body.final) await fh.truncate(off + dataBuf.length);",
    "      } else {",
    "        let written = 0;",
    "        while (written < dataBuf.length) { const w = await fh.write(dataBuf, written, dataBuf.length - written); if (!w || w.bytesWritten <= 0) break; written += w.bytesWritten; }",
    "      }",
    "      const after = await fh.stat();",
    "      return sendJson(res, 200, { ok: true, path: body.path, offset: hasOffset ? off : 0, written: dataBuf.length, size: after.size, sha256: chunkSha });",
    "    } finally { await fh.close().catch(() => {}); }",
    "  }",
    "  if (u.pathname === '/v1/files/mkdir' && req.method === 'POST') {",
    "    const body = await readBody(req);",
    "    const { realRoot, realTarget } = await resolveWorkspacePath(body.path);",
    "    await fs.promises.mkdir(realTarget, { recursive: body.parents !== false });",
    "    const createdReal = await fs.promises.realpath(realTarget);",
    "    if (!isSubPathOrSame(createdReal, realRoot)) throw httpErr(403, 'path_forbidden', 'Directory escapes workspace root');",
    "    return sendJson(res, 200, { ok: true });",
    "  }",
    "  sendJson(res, 404, { error: { code: 'not_found', message: 'not found' } });",
    "  } catch (err) {",
    "    const status = err && typeof err.status === 'number' ? err.status : 500;",
    "    const code = err && typeof err.code === 'string' ? err.code : 'internal';",
    "    if (!res.headersSent) sendJson(res, status, { error: { code, message: String(err && err.message || err) } }, status === 413 ? { Connection: 'close' } : undefined);",
    "    else try { res.end(); } catch {}",
    "  }",
    "});",
    "server.on('upgrade', async (req, socket, head) => {",
    "  let settled = false;",
    "  let up = null;",
    "  const detachPre = () => {",
    "    socket.off('close', onPreClose);",
    "    socket.off('error', onPreError);",
    "  };",
    "  const onPreClose = () => {",
    "    if (settled) return;",
    "    settled = true;",
    "    detachPre();",
    "    if (up && !up.destroyed) up.destroy();",
    "  };",
    "  const onPreError = () => {",
    "    if (settled) return;",
    "    settled = true;",
    "    detachPre();",
    "    if (up && !up.destroyed) up.destroy();",
    "    if (!socket.destroyed) socket.destroy();",
    "  };",
    "  socket.once('close', onPreClose);",
    "  socket.once('error', onPreError);",
    "  try {",
    "  if (!authOk(req)) { settled = true; detachPre(); socket.write('HTTP/1.1 401 Unauthorized\\r\\nConnection: close\\r\\n\\r\\n'); socket.destroy(); return; }",
    "  const rawUrl = String(req.url || '/').replace(/^\\/\\/+(?=vnc\\/(?:desktop|fork)(?:\\/|\\?|$))/, '/');",
    "  const u = new URL(rawUrl, 'http://127.0.0.1');",
    "  const boxd = await resolveBoxd();",
    "  if (settled || socket.destroyed) { detachPre(); return; }",
    "  const isFork = u.pathname.startsWith('/vnc/fork/');",
    "  const isDesk = u.pathname.startsWith('/vnc/desktop/');",
    "  if (!isDesk && !isFork) { settled = true; detachPre(); socket.destroy(); return; }",
    "  const sub = isDesk ? u.pathname.slice('/vnc/desktop'.length) : u.pathname.slice('/vnc/fork'.length);",
    "  const targetPort = isFork ? (boxd ? boxd.forkVnc : 6081) : (boxd ? boxd.desktopVnc : FALLBACK_DESKTOP_PORT);",
    "  up = http.request({ host: '127.0.0.1', port: targetPort, path: sub + u.search, method: 'GET', headers: { ...req.headers, host: '127.0.0.1:' + targetPort } });",
    "  up.on('upgrade', (ur, us, uh) => {",
    "    if (settled || socket.destroyed) { detachPre(); if (!us.destroyed) us.destroy(); if (up && !up.destroyed) up.destroy(); return; }",
    "    settled = true;",
    "    detachPre();",
    "    socket.on('close', () => { if (!us.destroyed) us.destroy(); });",
    "    us.on('close', () => { if (!socket.destroyed) socket.destroy(); });",
    "    socket.on('error', () => { if (!us.destroyed) us.destroy(); });",
    "    us.on('error', () => { if (!socket.destroyed) socket.destroy(); });",
    "    socket.write('HTTP/1.1 101 Switching Protocols\\r\\n' + Object.entries(ur.headers).map(([k,v]) => k + ': ' + (Array.isArray(v) ? v.join(', ') : v)).join('\\r\\n') + '\\r\\n\\r\\n');",
    "    if (uh.length) socket.write(uh); if (head.length) us.write(head); us.pipe(socket); socket.pipe(us);",
    "  });",
    "  up.on('response', (ur) => {",
    "    if (settled) { ur.resume(); return; }",
    "    settled = true;",
    "    detachPre();",
    "    ur.resume();",
    "    if (!socket.destroyed) { socket.write('HTTP/1.1 ' + (ur.statusCode || 502) + ' Bad Gateway\\r\\nConnection: close\\r\\n\\r\\n'); socket.destroy(); }",
    "  });",
    "  up.on('error', () => { if (settled) return; settled = true; detachPre(); if (!socket.destroyed) socket.destroy(); });",
    "  up.end();",
    "  } catch { settled = true; detachPre(); if (up && !up.destroyed) up.destroy(); try { if (!socket.destroyed) socket.destroy(); } catch {} }",
    "});",
    "server.listen(PORT, '127.0.0.1', () => console.log('[rokbot-native-gw] listening on 127.0.0.1:' + PORT));",
    'EOF_ROKBOT_GW',
    'if command -v nft >/dev/null 2>&1; then',
    "  sudo tee /etc/rokbot-guard.nft >/dev/null <<EOF_ROKBOT_NFT",
    'table inet rokbot_guard',
    'delete table inet rokbot_guard',
    'table inet rokbot_guard {',
    '  chain input {',
    '    type filter hook input priority filter; policy accept;',
    '    iif lo accept',
    `    tcp dport { 1337, 1339, 5900, ${desktopPort}, 6081, ${INSTABOX_DOCKER_EXEC_PORT}, ${INSTABOX_DOCKER_WINDOW_PORT}, ${INSTABOX_DOCKER_DESKTOP_VNC_PORT}, ${INSTABOX_DOCKER_FORK_VNC_PORT}, ${gatewayPort} } drop`,
    '  }',
    '}',
    'EOF_ROKBOT_NFT',
    '  sudo nft -f /etc/rokbot-guard.nft >/dev/null 2>&1 || true',
    'fi',
    'if command -v systemctl >/dev/null 2>&1; then',
    "  sudo tee /etc/systemd/system/rokbot-native-gateway.service >/dev/null <<EOF_ROKBOT_UNIT",
    '[Unit]',
    'Description=RokBot Native Execution Gateway (loopback)',
    'After=network-online.target',
    '[Service]',
    'Type=simple',
    'EnvironmentFile=/etc/rokbot-gateway.env',
    'ExecStart=${NODE_BIN} /srv/rokbot-native-gateway/server.mjs',
    'Restart=always',
    'RestartSec=2',
    '[Install]',
    'WantedBy=multi-user.target',
    'EOF_ROKBOT_UNIT',
    '  sudo systemctl daemon-reload',
    '  sudo systemctl enable rokbot-native-gateway.service >/dev/null 2>&1 || true',
    '  sudo systemctl restart rokbot-native-gateway.service',
    'fi',
    `"$NODE_BIN" -e 'const p=${gatewayPort}; const dl=Date.now()+20000; (async()=>{ while(Date.now()<dl){ try{ const r=await fetch("http://127.0.0.1:"+p+"/health"); if(r.ok){ console.log(await r.text()); process.exit(0); } }catch{} await new Promise(r=>setTimeout(r,300)); } process.exit(1); })();'`,
  ].join('\n');
}

export async function onboardInstabox(
  opts: InstaboxOnboardOptions,
  deps: { fetchImpl?: typeof fetch; lookupFn?: DnsLookupFn; sleep?: (ms: number) => Promise<void> } = {},
): Promise<InstaboxOnboardResult> {
  if (opts.signal?.aborted) {
    throw createInstaboxAbortError('onboardInstabox');
  }
  const apiKey = validateInstaboxApiKey(opts.apiKey);
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const sleep = deps.sleep;
  const gatewayPort = opts.gatewayPort ?? INSTABOX_HOST_DIRECT_GATEWAY_PORT;
  const desktopPort = opts.desktopPort ?? INSTABOX_HOST_DIRECT_DESKTOP_PORT;
  const nodeToken = generateInstaboxNodeToken();
  const secrets = [apiKey, nodeToken];

  const client = new InstaboxClient({
    apiKey,
    baseUrl: opts.baseUrl,
    allowInsecureForTest: opts.allowInsecureForTest,
    fetchImpl,
    lookupFn: deps.lookupFn,
    sleep,
  });

  try {
    let machine: InstaboxMachineSummary;
    let created = false;
    let source: InstaboxOnboardResult['source'];
    const targetMachineId = opts.machineId?.trim() ?? '';

    if (targetMachineId) {
      machine = await client.getMachine(targetMachineId, opts.signal);
      const st = boxStateOf(machine);
      if (st === 'suspended' || st === 'stopped') {
        await client.lifecycle(machine.id, st === 'stopped' ? 'start' : 'resume', opts.signal);
        machine = await client.waitUntilRunning(machine.id, {
          signal: opts.signal,
          timeoutMs: opts.readyTimeoutMs,
        });
      } else if (st === 'starting') {
        machine = await client.waitUntilRunning(machine.id, {
          signal: opts.signal,
          timeoutMs: opts.readyTimeoutMs,
        });
      } else if (st === 'unknown') {
        throw new InstaboxError(
          INSTABOX_ERROR_CODES.MACHINE_NOT_FOUND,
          `Instabox machine ${machine.id} is in an unknown state`,
        );
      }
      source = { kind: 'existing', machineId: machine.id };
    } else {
      const sel = await client.selectTemplateOrSnapshot({
        snapshotId: opts.snapshotId,
        templateId: opts.templateId,
        signal: opts.signal,
      });
      const createdRec = await client.createMachine({
        name: opts.name,
        snapshotId: sel.snapshotId,
        templateId: sel.templateId,
        spec: opts.spec ?? sel.defaultSpec ?? INSTABOX_DEFAULT_SPEC,
        signal: opts.signal,
      });
      created = true;
      machine = await client.waitUntilRunning(createdRec.machineId, {
        signal: opts.signal,
        timeoutMs: opts.readyTimeoutMs,
      });
      source = {
        kind: sel.kind,
        snapshotId: sel.snapshotId,
        snapshotName: sel.snapshotName,
        templateId: sel.templateId,
      };
    }

    const script = renderNativeInstaboxBootstrapScript({
      gatewayPort,
      desktopPort,
      boxImage: opts.boxImage,
    });
    const execRes = await client.exec(machine.id, script, {
      envs: { ROKBOT_NODE_TOKEN: nodeToken },
      timeoutSeconds: 300,
      signal: opts.signal,
    });
    if (execRes.exitCode !== 0) {
      throw new InstaboxError(
        INSTABOX_ERROR_CODES.REMOTE_EXIT,
        redactBoxSecrets(
          `Instabox gateway install failed (exit ${execRes.exitCode}): ${(execRes.stderr || execRes.stdout).trim().slice(-400)}`,
          secrets,
        ),
        { status: 502 },
      );
    }

    const published = await client.publishGatewayPort(machine.id, {
      port: gatewayPort,
      name: 'rokbot-gateway',
      access: 'private',
      rotateToken: opts.rotateToken,
      signal: opts.signal,
    });
    if (published.token) secrets.push(published.token);

    let health: Record<string, unknown> | null = null;
    let ok = true;
    if (opts.verifyHealth !== false) {
      const healthUrl = `${published.url}/health`;
      const healthFetch = await resolveSafeInstaboxTransport(
        healthUrl,
        opts.allowInsecureForTest === true,
        fetchImpl,
        deps.lookupFn,
        'Instabox gateway URL',
      );
      const attempts = Math.max(1, Math.trunc(opts.healthAttempts ?? 4));
      const delayMs = opts.healthRetryDelayMs ?? 1200;
      ok = false;
      for (let i = 0; i < attempts; i += 1) {
        if (opts.signal?.aborted) {
          throw createInstaboxAbortError('onboardInstabox health check');
        }
        try {
          const timeoutSignal = AbortSignal.timeout(5000);
          const healthSignal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;
          const r = await healthFetch(healthUrl, {
            headers: {
              Authorization: `Bearer ${nodeToken}`,
              ...(published.edgeCookie ? { Cookie: published.edgeCookie } : {}),
            },
            redirect: 'error',
            signal: healthSignal,
          });
          if (r.ok) {
            health = (await r.json().catch(() => ({ ok: true }))) as Record<string, unknown>;
            ok = health.ok !== false && health.ready !== false;
            if (ok) break;
          } else {
            health = { ok: false, httpStatus: r.status };
          }
        } catch (err) {
          if (opts.signal?.aborted) {
            throw createInstaboxAbortError('onboardInstabox health check');
          }
          if (err instanceof InstaboxError) throw err;
          health = {
            ok: false,
            error: redactBoxSecrets(err instanceof Error ? err.message : String(err), secrets),
          };
        }
        if (i + 1 < attempts) await sleepWithAbortSignal(delayMs, opts.signal, sleep);
      }
    }

    const services =
      health && typeof health.services === 'object' && health.services
        ? (health.services as Record<string, unknown>)
        : {};
    const desktopReady = Boolean(services.desktop);
    const displayName = opts.name?.trim() || machine.name || `Instabox (${machine.id})`;

    return {
      ok,
      created,
      source,
      machine: {
        id: machine.id,
        name: displayName,
        state: boxStateOf(machine),
        ready: machine.ready === true,
      },
      endpoint: published.url,
      access: published.access,
      gatewayPort,
      rotated: published.rotated,
      nodeToken,
      edgeCookie: published.edgeCookie,
      health,
      desktopReady,
    };
  } catch (err) {
    if (err instanceof InstaboxError) {
      throw new InstaboxError(err.code, redactBoxSecrets(err.message, secrets), err.opts);
    }
    throw new InstaboxError(
      INSTABOX_ERROR_CODES.BAD_RESPONSE,
      redactBoxSecrets(err instanceof Error ? err.message : String(err), secrets),
    );
  }
}

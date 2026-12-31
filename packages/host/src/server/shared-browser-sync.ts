import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import WebSocket from 'ws';
import type { BoxClientLike } from '../box/client.js';
import { isPrivateOrBlockedIp } from '../util/ssrf.js';

export const SHARED_BROWSER_BOUNDS = Object.freeze({
  maxHosts: 32,
  maxCookies: 500,
  maxCookieNameBytes: 256,
  maxCookieValueBytes: 4096,
  maxCookieDomainBytes: 255,
  maxStorageEntries: 300,
  maxStorageKeyBytes: 256,
  maxStorageValueBytes: 65536,
  maxStorageTotalBytes: 512 * 1024,
});

export interface NormalizedSharedCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite: 'Strict' | 'Lax' | 'None';
  expires?: number;
}

export interface NormalizedSharedStorage {
  origin: string;
  localStorage: Record<string, string>;
}

export interface ValidatedSharedBrowserPayload {
  allowedHosts: string[];
  cookies: NormalizedSharedCookie[];
  storage: NormalizedSharedStorage[];
}

export interface SharedBrowserSyncResult {
  ok: true;
  mode: 'host-cdp' | 'host-store' | 'container-bin' | 'container-python';
  allowedHosts: string[];
  cookies?: NormalizedSharedCookie[];
  storage?: NormalizedSharedStorage[];
  importedCookies?: number;
  importedOrigins?: number;
  cdpSynced?: boolean;
  cdpPort?: number;
}

const ALLOWED_STORAGE_SCHEMES = new Set(['http:', 'https:']);

export function isPrivateOrLoopbackHost(host: string): boolean {
  const h = String(host ?? '').trim().toLowerCase().replace(/^\.+/, '').replace(/\.+$/, '');
  if (!h) return true;
  const bare = h.startsWith('[') && h.endsWith(']') ? h.slice(1, -1) : h;
  if (
    bare === 'localhost' ||
    bare.endsWith('.localhost') ||
    bare.endsWith('.local') ||
    bare === 'metadata' ||
    bare === 'metadata.google.internal' ||
    bare.endsWith('.internal')
  ) {
    return true;
  }
  const zoneIdx = bare.indexOf('%');
  const zoneStripped = zoneIdx !== -1 ? bare.slice(0, zoneIdx) : bare;
  if (net.isIP(zoneStripped) !== 0) {
    return isPrivateOrBlockedIp(zoneStripped, false, false);
  }
  return false;
}

/**
 * Normalizes and validates allowedHosts (1..32 public hostnames).
 * Throws an Error with a user-safe message on invalid input.
 */
export function cleanAllowedHosts(rawHosts: unknown): string[] {
  const list = Array.isArray(rawHosts) ? rawHosts : [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    let host = String(item ?? '').trim().toLowerCase();
    if (!host) continue;
    if (host.includes('://')) {
      try {
        host = new URL(host).hostname.toLowerCase();
      } catch {
        throw new Error(`invalid allowedHosts entry: ${String(item).slice(0, 80)}`);
      }
    }
    host = host.replace(/^\.+/, '').replace(/\.+$/, '').replace(/:\d+$/, '');
    if (
      !host ||
      host.includes('*') ||
      !/^[a-z0-9.-]+$/.test(host) ||
      !host.includes('.') ||
      isPrivateOrLoopbackHost(host)
    ) {
      throw new Error(`invalid or disallowed host: ${String(item).slice(0, 80)}`);
    }
    if (!seen.has(host)) {
      seen.add(host);
      out.push(host);
    }
  }
  if (out.length === 0 || out.length > SHARED_BROWSER_BOUNDS.maxHosts) {
    throw new Error(`allowedHosts must contain 1 to ${SHARED_BROWSER_BOUNDS.maxHosts} valid public hostnames`);
  }
  return out;
}

export function hostMatchesAllowed(host: string, allowedHosts: readonly string[]): boolean {
  const h = String(host ?? '').trim().toLowerCase().replace(/^\.+/, '').replace(/\.+$/, '');
  if (!h || isPrivateOrLoopbackHost(h)) return false;
  const hNoWww = h.startsWith('www.') ? h.slice(4) : h;
  for (const rawAllowed of allowedHosts) {
    const a = String(rawAllowed ?? '').trim().toLowerCase().replace(/^\.+/, '').replace(/\.+$/, '');
    if (!a) continue;
    const aNoWww = a.startsWith('www.') ? a.slice(4) : a;
    if (h === a || hNoWww === aNoWww || h.endsWith(`.${aNoWww}`)) {
      return true;
    }
  }
  return false;
}

export function validateSharedBrowserPayload(input: {
  allowedHosts: readonly string[];
  cookies: unknown;
  storage: unknown;
}): ValidatedSharedBrowserPayload {
  const allowedHosts = cleanAllowedHosts(input.allowedHosts);
  const rawCookies = Array.isArray(input.cookies) ? input.cookies : [];
  if (rawCookies.length > SHARED_BROWSER_BOUNDS.maxCookies) {
    throw new Error(`too many cookies (max ${SHARED_BROWSER_BOUNDS.maxCookies})`);
  }
  const cookies: NormalizedSharedCookie[] = [];
  for (const item of rawCookies) {
    if (!item || typeof item !== 'object') {
      throw new Error('cookie entry must be an object');
    }
    const c = item as Record<string, unknown>;
    const name = String(c.name ?? '');
    const value = String(c.value ?? '');
    const domain = String(c.domain ?? '').trim().toLowerCase();
    const pathRaw = String(c.path ?? '/');
    if (!name || Buffer.byteLength(name, 'utf8') > SHARED_BROWSER_BOUNDS.maxCookieNameBytes) {
      throw new Error(`invalid cookie name: ${name.slice(0, 40)}`);
    }
    if (Buffer.byteLength(value, 'utf8') > SHARED_BROWSER_BOUNDS.maxCookieValueBytes) {
      throw new Error(`cookie value too large for ${name.slice(0, 40)}`);
    }
    if (!domain || Buffer.byteLength(domain, 'utf8') > SHARED_BROWSER_BOUNDS.maxCookieDomainBytes) {
      throw new Error(`invalid cookie domain for ${name.slice(0, 40)}`);
    }
    if (!hostMatchesAllowed(domain, allowedHosts)) {
      throw new Error(`cookie domain ${domain} is outside allowedHosts`);
    }
    const secure = Boolean(c.secure);
    const rawSameSite = c.sameSite;
    // Chromium CDP rejects SameSite=None on insecure cookies; downgrade to Lax.
    const sameSite: 'Strict' | 'Lax' | 'None' =
      rawSameSite === 'Strict' ? 'Strict' : rawSameSite === 'None' && secure ? 'None' : 'Lax';
    const norm: NormalizedSharedCookie = {
      name,
      value,
      domain,
      path: pathRaw.startsWith('/') ? pathRaw : '/',
      secure,
      httpOnly: Boolean(c.httpOnly),
      sameSite,
    };
    const exp = Number(c.expires);
    if (Number.isFinite(exp) && exp > 0) {
      norm.expires = Math.floor(exp);
    }
    cookies.push(norm);
  }

  const rawStorage = Array.isArray(input.storage) ? input.storage : [];
  if (rawStorage.length > SHARED_BROWSER_BOUNDS.maxStorageEntries) {
    throw new Error(`too many storage entries (max ${SHARED_BROWSER_BOUNDS.maxStorageEntries})`);
  }
  let storageTotalBytes = 0;
  let storageEntryCount = 0;
  const storage: NormalizedSharedStorage[] = [];
  for (const item of rawStorage) {
    if (!item || typeof item !== 'object') {
      throw new Error('storage entry must be an object');
    }
    const s = item as Record<string, unknown>;
    let parsedOrigin: URL;
    try {
      parsedOrigin = new URL(String(s.origin ?? ''));
    } catch {
      throw new Error(`invalid storage origin: ${String(s.origin ?? '').slice(0, 80)}`);
    }
    if (!ALLOWED_STORAGE_SCHEMES.has(parsedOrigin.protocol)) {
      throw new Error(`disallowed storage origin scheme: ${parsedOrigin.protocol}`);
    }
    if (!hostMatchesAllowed(parsedOrigin.hostname, allowedHosts)) {
      throw new Error(`storage origin ${parsedOrigin.origin} is outside allowedHosts`);
    }
    const entries =
      s.localStorage && typeof s.localStorage === 'object'
        ? Object.entries(s.localStorage as Record<string, unknown>)
        : [];
    const safeLocal: Record<string, string> = {};
    for (const [k, v] of entries) {
      storageEntryCount += 1;
      if (storageEntryCount > SHARED_BROWSER_BOUNDS.maxStorageEntries) {
        throw new Error(`too many storage entries (max ${SHARED_BROWSER_BOUNDS.maxStorageEntries})`);
      }
      const key = String(k);
      const val = String(v);
      const kBytes = Buffer.byteLength(key, 'utf8');
      const vBytes = Buffer.byteLength(val, 'utf8');
      if (kBytes === 0 || kBytes > SHARED_BROWSER_BOUNDS.maxStorageKeyBytes) {
        throw new Error(`invalid storage key length for ${key.slice(0, 40)}`);
      }
      if (vBytes > SHARED_BROWSER_BOUNDS.maxStorageValueBytes) {
        throw new Error(`storage value too large for key ${key.slice(0, 40)}`);
      }
      storageTotalBytes += kBytes + vBytes;
      if (storageTotalBytes > SHARED_BROWSER_BOUNDS.maxStorageTotalBytes) {
        throw new Error(`total storage size exceeds ${SHARED_BROWSER_BOUNDS.maxStorageTotalBytes} bytes`);
      }
      safeLocal[key] = val;
    }
    storage.push({ origin: parsedOrigin.origin, localStorage: safeLocal });
  }

  return { allowedHosts, cookies, storage };
}

function cookieIdentity(c: { domain?: string; path?: string; name?: string }): string {
  return `${String(c.domain ?? '').toLowerCase()}\t${String(c.path ?? '/')}\t${String(c.name ?? '')}`;
}

function buildRollbackCookies(
  existingCookies: readonly NormalizedSharedCookie[],
  incomingCookies: readonly NormalizedSharedCookie[],
): NormalizedSharedCookie[] {
  const existingMap = new Map<string, NormalizedSharedCookie>();
  for (const c of existingCookies) {
    existingMap.set(cookieIdentity(c), c);
  }
  const restore: NormalizedSharedCookie[] = [];
  const seen = new Set<string>();
  for (const inc of incomingCookies) {
    const key = cookieIdentity(inc);
    if (seen.has(key)) continue;
    seen.add(key);
    const prev = existingMap.get(key);
    if (prev) restore.push(prev);
  }
  return restore;
}

export function cdpHttpJson(port: number, reqPath: string, timeoutMs = 1500): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: Number(port),
        path: reqPath,
        method: 'GET',
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if ((res.statusCode ?? 500) >= 400) {
            reject(new Error(`CDP HTTP ${res.statusCode}: ${text.slice(0, 200)}`));
            return;
          }
          try {
            resolve(text.trim() ? (JSON.parse(text) as Record<string, unknown>) : {});
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error(`CDP HTTP timeout: ${reqPath}`)));
    req.on('error', reject);
    req.end();
  });
}

export async function cdpCall(
  wsUrl: string,
  calls: Array<{ method: string; params?: Record<string, unknown> }>,
  timeoutMs = 8000,
): Promise<Array<Record<string, unknown>>> {
  return await new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let settled = false;
    const results: Array<Record<string, unknown>> = [];
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          ws.terminate();
        } catch {
          // ignore
        }
        reject(new Error('CDP WebSocket call timed out'));
      }
    }, timeoutMs);

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        // ignore
      }
      if (err) reject(err);
      else resolve(results);
    };

    ws.on('error', (err) => finish(err instanceof Error ? err : new Error(String(err))));
    ws.on('close', () => {
      if (!settled) finish(new Error('CDP WebSocket closed before response'));
    });

    let index = 0;
    const sendNext = () => {
      if (index >= calls.length) {
        finish();
        return;
      }
      const call = calls[index]!;
      ws.send(JSON.stringify({ id: index + 1, method: call.method, params: call.params ?? {} }));
    };

    ws.on('open', () => {
      sendNext();
    });

    ws.on('message', (data) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(data)) as Record<string, unknown>;
      } catch {
        return;
      }
      if (msg.id !== index + 1) return;
      if (msg.error) {
        const errObj = msg.error as Record<string, unknown>;
        finish(new Error(String(errObj.message ?? JSON.stringify(msg.error))));
        return;
      }
      results.push((msg.result as Record<string, unknown> | undefined) ?? {});
      index += 1;
      sendNext();
    });
  });
}

function commandOnPath(bin: string): string | null {
  const pathEnv = process.env.PATH ?? '';
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const full = path.join(dir, bin + ext);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
      } catch {
        // continue
      }
    }
  }
  return null;
}

export function findHostChromiumBinary(): string | null {
  const envBin = process.env.ROKBOT_SHARED_BROWSER_CHROME_BIN?.trim();
  if (envBin && fs.existsSync(envBin)) return envBin;

  const candidates: string[] = [];
  if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    );
  } else if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles ?? 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
    const local = process.env.LOCALAPPDATA ?? '';
    candidates.push(
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      ...(local ? [path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe')] : []),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    );
  } else {
    candidates.push(
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/microsoft-edge',
      '/usr/bin/brave-browser',
    );
  }

  for (const full of candidates) {
    try {
      if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
    } catch {
      // continue
    }
  }

  const pathNames =
    process.platform === 'win32'
      ? ['chrome', 'msedge', 'chromium']
      : ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable', 'microsoft-edge', 'brave-browser'];
  for (const name of pathNames) {
    const found = commandOnPath(name);
    if (found) return found;
  }
  return null;
}

function storeKey(ownerUserId: string, agentId: string): string {
  const raw = `${ownerUserId}:${agentId}`;
  const slug = `${ownerUserId}_${agentId}`.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48);
  const digest = createHash('sha256').update(raw).digest('hex').slice(0, 12);
  return `${slug}_${digest}`;
}

const storeLocks = new Map<string, Promise<void>>();

function storeLockKey(hostDataDir: string, ownerUserId: string, agentId: string): string {
  return `${path.resolve(hostDataDir)}:${storeKey(ownerUserId, agentId)}`;
}

function withStoreLock<T>(key: string, fn: () => Promise<T> | T): Promise<T> {
  const prev = storeLocks.get(key);
  const run = async (): Promise<T> => {
    if (prev) {
      await prev.catch(() => undefined);
    }
    return await fn();
  };
  const resultPromise = run();
  const tail = resultPromise.then(
    () => undefined,
    () => undefined,
  );
  storeLocks.set(key, tail);
  void tail.finally(() => {
    if (storeLocks.get(key) === tail) {
      storeLocks.delete(key);
    }
  });
  return resultPromise;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function sendSignalToProcessOrGroup(pid: number, signal: NodeJS.Signals): void {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid || pid === process.ppid) return;
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, signal);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EPERM') return;
    }
  }
  try {
    process.kill(pid, signal);
  } catch {
    // already exited or inaccessible
  }
}

async function terminatePidWithFallback(pid: number | null | undefined, graceMs = 500): Promise<void> {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 1 || pid === process.pid || pid === process.ppid) {
    return;
  }
  if (!isPidAlive(pid)) return;
  sendSignalToProcessOrGroup(pid, 'SIGTERM');
  const deadline = Date.now() + Math.max(50, graceMs);
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 40));
    if (!isPidAlive(pid)) return;
  }
  if (isPidAlive(pid)) {
    sendSignalToProcessOrGroup(pid, 'SIGKILL');
  }
}

function readVerifiedPortPid(
  portFile: string,
  expectedOwnerUserId: string,
  expectedAgentId: string,
): number | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(portFile, 'utf8')) as {
      pid?: unknown;
      ownerUserId?: unknown;
      agentId?: unknown;
    };
    if (parsed.ownerUserId !== expectedOwnerUserId || parsed.agentId !== expectedAgentId) {
      return null;
    }
    if (
      typeof parsed.pid === 'number' &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 1 &&
      parsed.pid !== process.pid &&
      parsed.pid !== process.ppid
    ) {
      return parsed.pid;
    }
  } catch {
    // missing or malformed cdp-port.json
  }
  return null;
}

export function removeSharedBrowserStoreForAgent(
  hostDataDir: string,
  ownerUserId: string,
  agentId: string,
  opts?: { graceMs?: number },
): Promise<void> {
  const key = storeLockKey(hostDataDir, ownerUserId, agentId);
  return withStoreLock(key, async () => {
    try {
      const baseDir = path.resolve(hostDataDir, 'shared-browser');
      const dir = path.resolve(baseDir, storeKey(ownerUserId, agentId));
      if (dir === baseDir || !dir.startsWith(baseDir + path.sep)) return;
      const pid = readVerifiedPortPid(path.join(dir, 'cdp-port.json'), ownerUserId, agentId);
      if (pid !== null) {
        await terminatePidWithFallback(pid, opts?.graceMs ?? 500);
      }
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  });
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

interface StoredBrowserState {
  cookies: NormalizedSharedCookie[];
  storage: NormalizedSharedStorage[];
  updatedAtMs: number;
}

function readStoredState(filePath: string): StoredBrowserState {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<StoredBrowserState>;
    return {
      cookies: Array.isArray(parsed.cookies) ? parsed.cookies : [],
      storage: Array.isArray(parsed.storage) ? parsed.storage : [],
      updatedAtMs: Number(parsed.updatedAtMs ?? 0),
    };
  } catch {
    return { cookies: [], storage: [], updatedAtMs: 0 };
  }
}

function readSavedPort(filePath: string, expectedOwnerUserId: string, expectedAgentId: string): number | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as {
      port?: number;
      pid?: number | null;
      ownerUserId?: string;
      agentId?: string;
    };
    if (typeof parsed.ownerUserId === 'string' && parsed.ownerUserId !== expectedOwnerUserId) {
      return null;
    }
    if (typeof parsed.agentId === 'string' && parsed.agentId !== expectedAgentId) {
      return null;
    }
    if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      try {
        process.kill(parsed.pid, 0);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== 'EPERM') return null;
      }
    }
    const p = Number(parsed.port);
    return Number.isInteger(p) && p > 0 && p < 65536 ? p : null;
  } catch {
    return null;
  }
}

function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => {
        if (port > 0) resolve(port);
        else reject(new Error('Failed to allocate loopback CDP port'));
      });
    });
  });
}

async function probeCdp(port: number, timeoutMs = 1200): Promise<{ port: number; wsUrl: string } | null> {
  try {
    const info = await cdpHttpJson(port, '/json/version', timeoutMs);
    const wsUrl = typeof info.webSocketDebuggerUrl === 'string' ? info.webSocketDebuggerUrl : '';
    if (wsUrl) return { port, wsUrl };
  } catch {
    // unreachable
  }
  return null;
}

async function findLiveCdp(opts: {
  portFile: string;
  ownerUserId: string;
  agentId: string;
  ownerRole?: 'admin' | 'member';
  allowGlobalCdp?: boolean;
  cdpPortOverride?: number;
}): Promise<{ port: number; wsUrl: string } | null> {
  const candidates: number[] = [];
  const pushPort = (raw: unknown) => {
    const p = Number(raw);
    if (Number.isInteger(p) && p > 0 && p < 65536 && !candidates.includes(p)) {
      candidates.push(p);
    }
  };
  pushPort(opts.cdpPortOverride);
  pushPort(readSavedPort(opts.portFile, opts.ownerUserId, opts.agentId));
  // Never fall back to global 9222 or process-wide CDP env ports for members/default callers;
  // only allow explicit admin opt-in so per-user/per-agent Host CDP sessions stay isolated.
  if (opts.ownerRole === 'admin' && opts.allowGlobalCdp === true) {
    pushPort(process.env.ROKBOT_SHARED_BROWSER_CDP_PORT);
    pushPort(process.env.CHROMIUM_CDP_PORT);
    pushPort(9222);
  }

  for (const p of candidates) {
    const hit = await probeCdp(p, 1000);
    if (hit) return hit;
  }
  return null;
}

async function ensureHostCdpBrowser(opts: {
  profileDir: string;
  portFile: string;
  ownerUserId: string;
  agentId: string;
  guiAvailable: boolean;
  startupTimeoutMs?: number;
  pollIntervalMs?: number;
  terminateGraceMs?: number;
}): Promise<{ port: number; wsUrl: string } | null> {
  const bin = findHostChromiumBinary();
  if (!bin) return null;

  const stalePid = readVerifiedPortPid(opts.portFile, opts.ownerUserId, opts.agentId);
  if (stalePid !== null) {
    await terminatePidWithFallback(stalePid, opts.terminateGraceMs ?? 500);
    try {
      fs.rmSync(opts.portFile, { force: true });
    } catch {
      // ignore
    }
  }

  fs.mkdirSync(opts.profileDir, { recursive: true, mode: 0o700 });
  const port = await allocateFreePort();

  const args = [
    `--user-data-dir=${opts.profileDir}`,
    `--remote-debugging-port=${port}`,
    '--remote-debugging-address=127.0.0.1',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-default-apps',
  ];
  if (!opts.guiAvailable) {
    args.push('--headless=new');
  }
  args.push('about:blank');

  let pid: number | null = null;
  let childExited = false;
  try {
    const child = spawn(bin, args, {
      stdio: 'ignore',
      detached: true,
    });
    pid = typeof child.pid === 'number' ? child.pid : null;
    child.on('error', () => {
      childExited = true;
    });
    child.on('exit', () => {
      childExited = true;
    });
    child.unref();
  } catch {
    return null;
  }

  const startupTimeoutMs = opts.startupTimeoutMs ?? 8000;
  const pollIntervalMs = opts.pollIntervalMs ?? 250;
  const deadline = Date.now() + startupTimeoutMs;
  while (Date.now() < deadline && !childExited) {
    const hit = await probeCdp(port, 800);
    if (hit) {
      writeJsonAtomic(opts.portFile, {
        port,
        pid,
        ownerUserId: opts.ownerUserId,
        agentId: opts.agentId,
        startedAtMs: Date.now(),
      });
      return hit;
    }
    await new Promise((r) => setTimeout(r, pollIntervalMs));
  }

  await terminatePidWithFallback(pid, opts.terminateGraceMs ?? 500);
  return null;
}

function normalizeCdpCookie(raw: Record<string, unknown>): NormalizedSharedCookie | null {
  const name = String(raw.name ?? '');
  const domain = String(raw.domain ?? '').trim().toLowerCase();
  if (!name || !domain) return null;
  const secure = Boolean(raw.secure);
  const rawSameSite = raw.sameSite;
  const sameSite: 'Strict' | 'Lax' | 'None' =
    rawSameSite === 'Strict' ? 'Strict' : rawSameSite === 'None' && secure ? 'None' : 'Lax';
  const out: NormalizedSharedCookie = {
    name,
    value: String(raw.value ?? ''),
    domain,
    path: String(raw.path ?? '/').startsWith('/') ? String(raw.path ?? '/') : '/',
    secure,
    httpOnly: Boolean(raw.httpOnly),
    sameSite,
  };
  const exp = Number(raw.expires);
  if (Number.isFinite(exp) && exp > 0) out.expires = Math.floor(exp);
  return out;
}

export async function syncSharedBrowserOnHost(opts: {
  action: 'export' | 'import';
  hostDataDir: string;
  agentId: string;
  ownerUserId: string;
  ownerRole?: 'admin' | 'member';
  allowGlobalCdp?: boolean;
  allowedHosts: string[];
  cookies?: NormalizedSharedCookie[];
  storage?: NormalizedSharedStorage[];
  guiAvailable: boolean;
  allowAutoLaunch?: boolean;
  cdpPortOverride?: number;
  cdpStartupTimeoutMs?: number;
}): Promise<SharedBrowserSyncResult> {
  const lockKey = storeLockKey(opts.hostDataDir, opts.ownerUserId, opts.agentId);
  return withStoreLock(lockKey, async () => {
    const dir = path.join(opts.hostDataDir, 'shared-browser', storeKey(opts.ownerUserId, opts.agentId));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stateFile = path.join(dir, 'state.json');
    const portFile = path.join(dir, 'cdp-port.json');
    const profileDir = path.join(dir, 'chrome-profile');

    const isTestEnv = Boolean(process.env.VITEST || process.env.NODE_ENV === 'test');
    const allowAutoLaunch = opts.allowAutoLaunch ?? !isTestEnv;

    let cdp = await findLiveCdp({
      portFile,
      ownerUserId: opts.ownerUserId,
      agentId: opts.agentId,
      ownerRole: opts.ownerRole,
      allowGlobalCdp: opts.allowGlobalCdp,
      cdpPortOverride: opts.cdpPortOverride,
    });

    if (opts.action === 'import') {
      const incomingCookies = opts.cookies ?? [];
      const incomingStorage = opts.storage ?? [];
      const stored = readStoredState(stateFile);

      const cookieMap = new Map<string, NormalizedSharedCookie>();
      for (const c of stored.cookies) cookieMap.set(cookieIdentity(c), c);
      for (const c of incomingCookies) cookieMap.set(cookieIdentity(c), c);

      const storageMap = new Map<string, NormalizedSharedStorage>();
      for (const s of stored.storage) storageMap.set(s.origin, s);
      for (const s of incomingStorage) storageMap.set(s.origin, s);

      const nextState: StoredBrowserState = {
        cookies: [...cookieMap.values()],
        storage: [...storageMap.values()],
        updatedAtMs: Date.now(),
      };

      if (!cdp && allowAutoLaunch) {
        cdp = await ensureHostCdpBrowser({
          profileDir,
          portFile,
          ownerUserId: opts.ownerUserId,
          agentId: opts.agentId,
          guiAvailable: opts.guiAvailable,
          startupTimeoutMs: opts.cdpStartupTimeoutMs,
        });
      }

      let cdpSynced = false;
      if (cdp) {
        let existingCookies: NormalizedSharedCookie[] = [];
        try {
          const [getRes] = await cdpCall(cdp.wsUrl, [{ method: 'Storage.getCookies', params: {} }], 5000);
          const rawList = Array.isArray(getRes?.cookies) ? getRes.cookies : [];
          existingCookies = rawList
            .map((c) => normalizeCdpCookie(c as Record<string, unknown>))
            .filter((c): c is NormalizedSharedCookie => c !== null);
          if (incomingCookies.length > 0) {
            await cdpCall(cdp.wsUrl, [{ method: 'Storage.setCookies', params: { cookies: incomingCookies } }], 8000);
          }
          cdpSynced = true;
          writeJsonAtomic(stateFile, nextState);
        } catch {
          const restore = buildRollbackCookies(existingCookies, incomingCookies);
          if (restore.length > 0) {
            await cdpCall(cdp.wsUrl, [{ method: 'Storage.setCookies', params: { cookies: restore } }], 5000).catch(
              () => undefined,
            );
          }
          cdpSynced = false;
        }
      } else {
        writeJsonAtomic(stateFile, nextState);
      }

      return {
        ok: true,
        mode: cdpSynced ? 'host-cdp' : 'host-store',
        cdpSynced,
        ...(cdp ? { cdpPort: cdp.port } : {}),
        importedCookies: incomingCookies.length,
        importedOrigins: incomingStorage.length,
        allowedHosts: opts.allowedHosts,
      };
    }

    // action === 'export'
    const stored = readStoredState(stateFile);
    const filteredStorage = stored.storage.filter((s) => {
      try {
        return hostMatchesAllowed(new URL(s.origin).hostname, opts.allowedHosts);
      } catch {
        return false;
      }
    });
    const cookieMap = new Map<string, NormalizedSharedCookie>();
    for (const c of stored.cookies) {
      if (hostMatchesAllowed(c.domain, opts.allowedHosts)) {
        cookieMap.set(cookieIdentity(c), c);
      }
    }

    let cdpConnected = false;
    if (cdp) {
      try {
        const [getRes] = await cdpCall(cdp.wsUrl, [{ method: 'Storage.getCookies', params: {} }], 5000);
        const rawList = Array.isArray(getRes?.cookies) ? getRes.cookies : [];
        for (const item of rawList) {
          const norm = normalizeCdpCookie(item as Record<string, unknown>);
          if (norm && hostMatchesAllowed(norm.domain, opts.allowedHosts)) {
            cookieMap.set(cookieIdentity(norm), norm);
          }
        }
        cdpConnected = true;
      } catch {
        cdpConnected = false;
      }
    }

    return {
      ok: true,
      mode: cdpConnected ? 'host-cdp' : 'host-store',
      ...(cdpConnected && cdp ? { cdpPort: cdp.port } : {}),
      allowedHosts: opts.allowedHosts,
      cookies: [...cookieMap.values()],
      storage: filteredStorage,
    };
  });
}

const CONTAINER_FALLBACK_PYTHON = String.raw`
import base64
import json
import os
import shutil
import socket
import struct
import subprocess
import sys
import time
import urllib.parse
import urllib.request
import uuid

PAUSE_DIR = "/run/boxd/session-sync-pause"
MAX_WS_MESSAGE_BYTES = 16 * 1024 * 1024

def _parse_display_num():
    raw = str(os.environ.get("DISPLAY") or ":1").strip()
    if raw.startswith(":"):
        raw = raw[1:]
    raw = raw.split(".", 1)[0]
    try:
        n = int(raw)
        return n if n >= 0 else 1
    except Exception:
        return 1

def cdp_version(port, timeout=1.5):
    req = urllib.request.Request(f"http://127.0.0.1:{port}/json/version", method="GET")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8", errors="replace"))

def ensure_cdp(port):
    try:
        info = cdp_version(port, 1.5)
        if info.get("webSocketDebuggerUrl"):
            return info["webSocketDebuggerUrl"]
    except Exception:
        pass
    cmd = None
    if os.path.exists("/usr/local/bin/chromium-box"):
        cmd = ["/usr/local/bin/chromium-box", "about:blank"]
    else:
        for b in ("chromium", "chromium-browser", "google-chrome"):
            p = shutil.which(b)
            if p:
                cmd = [p, "--no-sandbox", "--disable-dev-shm-usage", "--no-first-run", f"--remote-debugging-port={port}", "--remote-debugging-address=127.0.0.1", "about:blank"]
                break
    if cmd:
        env = os.environ.copy()
        env.setdefault("DISPLAY", f":{_parse_display_num()}")
        env["CHROMIUM_CDP_PORT"] = str(port)
        try:
            subprocess.Popen(cmd, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL, start_new_session=True)
        except Exception:
            pass
        deadline = time.time() + 10.0
        while time.time() < deadline:
            try:
                info = cdp_version(port, 1.0)
                if info.get("webSocketDebuggerUrl"):
                    return info["webSocketDebuggerUrl"]
            except Exception:
                time.sleep(0.25)
    raise RuntimeError(f"Chromium CDP unavailable on port {port}")

class MiniWS:
    def __init__(self, url, timeout=10.0):
        u = urllib.parse.urlparse(url)
        host = u.hostname or "127.0.0.1"
        port = u.port or 9222
        path = (u.path or "/") + (("?" + u.query) if u.query else "")
        self.sock = socket.create_connection((host, port), timeout=timeout)
        self.sock.settimeout(timeout)
        key = base64.b64encode(os.urandom(16)).decode("ascii")
        req = (
            f"GET {path} HTTP/1.1\r\n"
            f"Host: {host}:{port}\r\n"
            f"Upgrade: websocket\r\n"
            f"Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            f"Sec-WebSocket-Version: 13\r\n\r\n"
        )
        self.sock.sendall(req.encode("ascii"))
        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise RuntimeError("WebSocket EOF during handshake")
            buf += chunk
        header, rest = buf.split(b"\r\n\r\n", 1)
        if b"101" not in header.split(b"\r\n", 1)[0]:
            raise RuntimeError("WebSocket handshake rejected")
        self._buf = bytearray(rest)
        self._next_id = 1

    def _read_exact(self, n):
        while len(self._buf) < n:
            chunk = self.sock.recv(max(4096, n - len(self._buf)))
            if not chunk:
                raise RuntimeError("WebSocket EOF")
            self._buf.extend(chunk)
        out = bytes(self._buf[:n])
        del self._buf[:n]
        return out

    def _send(self, payload, opcode=1):
        data = payload.encode("utf-8") if isinstance(payload, str) else payload
        mask = os.urandom(4)
        n = len(data)
        h = bytearray([0x80 | opcode])
        if n < 126:
            h.append(0x80 | n)
        elif n < 65536:
            h.append(0x80 | 126)
            h.extend(struct.pack("!H", n))
        else:
            h.append(0x80 | 127)
            h.extend(struct.pack("!Q", n))
        h.extend(mask)
        masked = bytes(b ^ mask[i & 3] for i, b in enumerate(data))
        self.sock.sendall(bytes(h) + masked)

    def _recv(self):
        chunks = []
        total_bytes = 0
        while True:
            b1, b2 = self._read_exact(2)
            fin = (b1 & 0x80) != 0
            op = b1 & 0x0F
            masked = (b2 & 0x80) != 0
            ln = b2 & 0x7F
            if ln == 126:
                ln = struct.unpack("!H", self._read_exact(2))[0]
            elif ln == 127:
                ln = struct.unpack("!Q", self._read_exact(8))[0]
            if ln > MAX_WS_MESSAGE_BYTES:
                raise RuntimeError(f"WebSocket frame exceeds limit ({ln} > {MAX_WS_MESSAGE_BYTES} bytes)")
            total_bytes += ln
            if total_bytes > MAX_WS_MESSAGE_BYTES:
                raise RuntimeError(f"WebSocket message exceeds limit ({total_bytes} > {MAX_WS_MESSAGE_BYTES} bytes)")
            mask = self._read_exact(4) if masked else None
            data = self._read_exact(ln)
            if mask is not None:
                data = bytes(b ^ mask[i & 3] for i, b in enumerate(data))
            if op == 9:
                self._send(data, opcode=10)
                continue
            if op == 10:
                continue
            if op == 8:
                raise RuntimeError("WebSocket closed")
            chunks.append(data)
            if fin:
                return b"".join(chunks).decode("utf-8", errors="replace")

    def call(self, method, params=None):
        cid = self._next_id
        self._next_id += 1
        self._send(json.dumps({"id": cid, "method": method, "params": params or {}}))
        while True:
            obj = json.loads(self._recv())
            if obj.get("id") == cid:
                if "error" in obj:
                    raise RuntimeError(str(obj["error"]))
                return obj.get("result") or {}

    def close(self):
        try:
            self.sock.close()
        except Exception:
            pass

def host_matches(host, allowed):
    h = str(host or "").strip().lower().strip(".")
    if not h:
        return False
    h_no = h[4:] if h.startswith("www.") else h
    for a in allowed:
        ac = str(a or "").strip().lower().strip(".")
        if not ac:
            continue
        a_no = ac[4:] if ac.startswith("www.") else ac
        if h == ac or h_no == a_no or h.endswith("." + a_no):
            return True
    return False

def cookie_id(c):
    return f"{str(c.get('domain') or '').lower()}\t{str(c.get('path') or '/')}\t{str(c.get('name') or '')}"

def main():
    action = sys.argv[1] if len(sys.argv) > 1 else ""
    payload = json.loads(sys.stdin.read() or "{}")
    allowed = payload.get("allowedHosts") or []
    port = int(os.environ.get("CHROMIUM_CDP_PORT") or (9221 + _parse_display_num()))
    ws_url = ensure_cdp(port)
    hold_path = None
    try:
        os.makedirs(PAUSE_DIR, mode=0o700, exist_ok=True)
        hold_path = os.path.join(PAUSE_DIR, f"sync-{uuid.uuid4().hex}.hold")
        with open(hold_path, "w", encoding="utf-8") as f:
            json.dump({"createdAtMs": int(time.time() * 1000), "ttlMs": 30000}, f)
    except Exception:
        hold_path = None

    ws = MiniWS(ws_url, timeout=10.0)
    try:
        if action == "export":
            res = ws.call("Storage.getCookies", {})
            all_c = res.get("cookies") or []
            filtered = [c for c in all_c if host_matches(c.get("domain"), allowed)]
            print(json.dumps({"ok": True, "allowedHosts": allowed, "cookies": filtered, "storage": []}))
            return
        if action == "import":
            cookies = payload.get("cookies") or []
            cur = ws.call("Storage.getCookies", {}).get("cookies") or []
            cur_map = {cookie_id(c): c for c in cur}
            restore = [cur_map[cookie_id(c)] for c in cookies if cookie_id(c) in cur_map]
            try:
                if cookies:
                    ws.call("Storage.setCookies", {"cookies": cookies})
            except Exception:
                if restore:
                    try:
                        ws.call("Storage.setCookies", {"cookies": restore})
                    except Exception:
                        pass
                raise
            print(json.dumps({"ok": True, "importedCookies": len(cookies), "importedOrigins": 0, "allowedHosts": allowed}))
            return
        raise RuntimeError(f"Unsupported action: {action}")
    finally:
        ws.close()
        if hold_path:
            try:
                os.unlink(hold_path)
            except Exception:
                pass

if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}))
        sys.exit(1)
`;

function shouldFallbackToContainerPython(execRes: { exitCode: number; stdout?: string; stderr?: string }): boolean {
  if (execRes.exitCode === 127) return true;
  const combined = `${execRes.stderr ?? ''}\n${execRes.stdout ?? ''}`;
  return /ENOENT|not found|No such file|CDP unavailable|ECONNREFUSED/i.test(combined);
}

export async function syncSharedBrowserInContainerBox(
  boxClient: BoxClientLike,
  action: 'export' | 'import',
  payload: ValidatedSharedBrowserPayload | { allowedHosts: string[] },
): Promise<SharedBrowserSyncResult> {
  const binCmd =
    action === 'export'
      ? ['/usr/local/bin/rokbot-shared-browser', 'export', '--hosts', payload.allowedHosts.join(',')]
      : ['/usr/local/bin/rokbot-shared-browser', 'import'];

  const binRes = await boxClient.exec({
    cmd: binCmd,
    ...(action === 'import' ? { stdin: JSON.stringify(payload) } : {}),
    timeoutMs: action === 'import' ? 30_000 : 25_000,
  });

  if (binRes.exitCode === 0) {
    try {
      const parsed = JSON.parse(binRes.stdout || '{}') as Record<string, unknown>;
      return { ok: true, mode: 'container-bin', ...parsed, allowedHosts: (parsed.allowedHosts as string[]) ?? payload.allowedHosts };
    } catch {
      throw new Error(`shared browser ${action} returned invalid JSON`);
    }
  }

  if (!shouldFallbackToContainerPython(binRes)) {
    throw new Error((binRes.stderr || binRes.stdout || `shared browser ${action} failed`).slice(0, 500));
  }

  const pyRes = await boxClient.exec({
    cmd: ['python3', '-c', CONTAINER_FALLBACK_PYTHON, action],
    stdin: JSON.stringify(payload),
    timeoutMs: 30_000,
  });

  if (pyRes.exitCode !== 0) {
    throw new Error((pyRes.stderr || pyRes.stdout || binRes.stderr || `shared browser ${action} failed`).slice(0, 500));
  }
  try {
    const parsed = JSON.parse((pyRes.stdout || '{}').trim().split('\n').filter(Boolean).pop() ?? '{}') as Record<
      string,
      unknown
    >;
    if (parsed.ok === false) {
      throw new Error(String(parsed.error ?? `shared browser ${action} failed`));
    }
    return {
      ok: true,
      mode: 'container-python',
      ...parsed,
      allowedHosts: (parsed.allowedHosts as string[]) ?? payload.allowedHosts,
    };
  } catch (err) {
    if (err instanceof Error && !err.message.includes('JSON')) throw err;
    throw new Error(`shared browser ${action} fallback returned invalid JSON`);
  }
}

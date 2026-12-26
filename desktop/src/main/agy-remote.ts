import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import type { Duplex } from 'node:stream';
import zlib from 'node:zlib';
import { getTailcatBinaryName } from './tailcat.js';

export interface DiscoveredAgyHub {
  pid: number;
  httpPort: number;
  httpsPort?: number;
  csrfToken: string;
  file: string;
  mtimeMs: number;
}

export interface DesktopAgyStatus {
  running: boolean;
  proxyUrl: string | null;
  lanUrl: string | null;
  hubOnline: boolean;
  hubPid: number | null;
  hubPort: number | null;
  tailcatLink: string | null;
  tailcatState: 'disabled' | 'unavailable' | 'starting' | 'running' | 'error';
  tunnelConnected: boolean;
  tunnelUnsupported: boolean;
  caffeinate: { enabled: boolean; pid: number | null; since: number | null };
  error?: string;
}

const LAN_PRIVATE_RE =
  /^(?:localhost|127(?:\.\d{1,3}){3}|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|[a-z0-9][a-z0-9.-]*\.(?:local|lan))$/i;
const IGNORED_PORT_CMD_RE =
  /^(?:rapportd|ControlCe|ControlCenter|AirPlayXP|mDNSRespo|identitys|sharingd|remotepai|language_|Antigravi|clash-ver|cloudflar|tailcat|limactl|adb|qemu-syst|netsimd|ssh|Google|rokbot-ta|magpie|postgres|redis|mysqld|docker|colima|com\.docke)/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VERSION = '1.1.0-desktop';
const IMMUTABLE_ASSET_RE =
  /^\/(?:main\.js|prism_bundle\.js|jetbox\.css|compiled_tailwind\.css|i18n\/[^/?#]+\.json)$/i;
const STATIC_ASSET_CACHE_MAX = 12;

interface CachedStaticAsset {
  status: number;
  contentType: string;
  raw: Buffer;
  gz?: Buffer;
}

function isImmutableAsset(rawUrl: string): boolean {
  const s = String(rawUrl || '');
  const basePath = s.split('?')[0] || '';
  return IMMUTABLE_ASSET_RE.test(basePath) && /[?&]v=/.test(s);
}

function acceptsGzip(req: http.IncomingMessage): boolean {
  return /\bgzip\b/i.test(String(req.headers['accept-encoding'] ?? ''));
}

function buildLocalThemeShimScript(): string {
  return `<script>(function(){
  if (window.__rokbotAgyLocalThemeShim) return;
  window.__rokbotAgyLocalThemeShim = true;
  try {
    var inIframe = false;
    try { inIframe = window.self !== window.top; } catch (e) { inIframe = true; }
    var isSecureOrLoopback =
      location.protocol === 'https:' ||
      location.hostname === '127.0.0.1' ||
      location.hostname === 'localhost' ||
      location.hostname === '[::1]';
    var upgradeIframeCookie = function (raw) {
      if (!inIframe || !isSecureOrLoopback || typeof raw !== 'string') return raw;
      var s = raw.replace(/;\\s*SameSite=[^;]*/gi, '');
      s += '; SameSite=None';
      if (!/;\\s*Secure\\b/i.test(s)) s += '; Secure';
      return s;
    };
    var cookieSameSite = (inIframe && isSecureOrLoopback) ? '; SameSite=None; Secure' : '; SameSite=Lax';
    if (inIframe && isSecureOrLoopback) {
      try {
        var cookieDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie');
        if (cookieDesc && cookieDesc.get && cookieDesc.set && cookieDesc.configurable) {
          Object.defineProperty(document, 'cookie', {
            configurable: true,
            enumerable: true,
            get: function () { return cookieDesc.get.call(this); },
            set: function (val) { return cookieDesc.set.call(this, upgradeIframeCookie(String(val))); }
          });
        }
      } catch (e) {}
    }
    var initParams = new URL(location.href).searchParams;
    var initTheme = initParams.get('theme') || initParams.get('hostTheme');
    if (initTheme === 'dark' || initTheme === 'light') {
      document.documentElement.dataset.theme = initTheme;
      document.documentElement.classList.toggle('dark', initTheme === 'dark');
    }
    var initLang = initParams.get('lang');
    if (initLang === 'en' || initLang === 'zh') {
      document.cookie = 'agy_lang=' + initLang + '; Path=/' + cookieSameSite + '; Max-Age=31536000';
    }
    window.addEventListener('message', function (ev) {
      var d = ev && ev.data;
      if (!d || d.type !== 'rokbot:theme') return;
      if (d.theme === 'dark' || d.theme === 'light') {
        document.documentElement.dataset.theme = d.theme;
        document.documentElement.classList.toggle('dark', d.theme === 'dark');
      }
      if (d.lang === 'en' || d.lang === 'zh') {
        document.cookie = 'agy_lang=' + d.lang + '; Path=/' + cookieSameSite + '; Max-Age=31536000';
      }
    });
  } catch (e) {}
})();</script>`;
}

function getDaemonDir(): string {
  const override = process.env.ANTIGRAVITY_DAEMON_DIR?.trim();
  if (override) return override;
  return path.join(os.homedir(), '.gemini', 'antigravity', 'daemon');
}

function getBrainDir(): string {
  const override = process.env.ANTIGRAVITY_BRAIN_DIR?.trim();
  if (override) return override;
  return path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function readProcessCommand(pid: number): string {
  if (process.platform === 'win32') return '';
  try {
    return execFileSync('ps', ['-p', String(pid), '-o', 'command='], {
      encoding: 'utf8',
      timeout: 1_000,
    }).trim();
  } catch {
    return '';
  }
}

export function discoverAntigravityHub(opts?: {
  daemonDir?: string;
  verifyDesktopProcess?: boolean;
  excludePorts?: Set<number>;
}): DiscoveredAgyHub | null {
  const dir = opts?.daemonDir?.trim() || getDaemonDir();
  let files: string[];
  try {
    files = fsSync.readdirSync(dir).filter((f) => /^hub_.*\.json$/i.test(f));
  } catch {
    return null;
  }
  const candidates: DiscoveredAgyHub[] = [];
  for (const name of files) {
    const full = path.join(dir, name);
    try {
      const st = fsSync.statSync(full);
      if (!st.isFile()) continue;
      const j = JSON.parse(fsSync.readFileSync(full, 'utf8')) as Record<string, unknown>;
      const pid = Number(j.pid);
      const httpPort = Number(j.httpPort);
      const csrfToken = typeof j.csrfToken === 'string' ? j.csrfToken.trim() : '';
      if (!Number.isInteger(pid) || pid <= 0) continue;
      if (!Number.isInteger(httpPort) || httpPort < 1 || httpPort > 65535) continue;
      if (opts?.excludePorts?.has(httpPort)) continue;
      if (!csrfToken) continue;
      if (!isPidAlive(pid)) continue;
      const httpsPortRaw = Number(j.httpsPort);
      candidates.push({
        pid,
        httpPort,
        httpsPort: Number.isInteger(httpsPortRaw) && httpsPortRaw > 0 ? httpsPortRaw : undefined,
        csrfToken,
        file: full,
        mtimeMs: st.mtimeMs,
      });
    } catch {
      // ignore invalid hub json
    }
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const checkProc = opts?.verifyDesktopProcess ?? process.platform !== 'win32';
  if (checkProc) {
    for (const c of candidates) {
      const cmd = readProcessCommand(c.pid);
      if (/Antigravity(?:\.app|[\s/\\_-])/i.test(cmd)) return c;
    }
  }
  return candidates[0] ?? null;
}

function detectLanIp(): string | null {
  try {
    const ifaces = os.networkInterfaces();
    for (const entries of Object.values(ifaces)) {
      for (const info of entries ?? []) {
        if (!info || info.internal || info.family !== 'IPv4') continue;
        if (/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(info.address)) return info.address;
      }
    }
  } catch {
    // ignore
  }
  return null;
}

function parseLanTarget(reqUrl: string): { host: string; port: number; hostPort: string; rest: string } | null {
  const m = String(reqUrl || '').match(/^\/__lan\/([^/?#]+)(\/[^?#]*)?(\?[^#]*)?/);
  if (!m?.[1]) return null;
  let target: string;
  try {
    target = decodeURIComponent(m[1]);
  } catch {
    return null;
  }
  const tm = target.match(/^([^:]+):(\d{1,5})$/);
  if (!tm?.[1] || !tm[2]) return null;
  const host = tm[1];
  const port = Number(tm[2]);
  if (!LAN_PRIVATE_RE.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port, hostPort: `${host}:${port}`, rest: `${m[2] || '/'}${m[3] || ''}` };
}

function rewriteHubHeaders(headers: http.IncomingHttpHeaders, hub: DiscoveredAgyHub): Record<string, string | string[] | undefined> {
  const out: Record<string, string | string[] | undefined> = { ...headers };
  out.host = `127.0.0.1:${hub.httpPort}`;
  if (out.origin) out.origin = `http://127.0.0.1:${hub.httpPort}`;
  if (out.referer) out.referer = `http://127.0.0.1:${hub.httpPort}/`;
  out['x-codeium-csrf-token'] = hub.csrfToken;
  out['accept-encoding'] = 'identity';
  delete out['x-forwarded-host'];
  delete out['x-forwarded-proto'];
  delete out['authorization'];
  return out;
}

function sendJson(res: http.ServerResponse, status: number, obj: unknown): void {
  const buf = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': String(buf.length),
  });
  res.end(buf);
}

function readJsonBody(req: http.IncomingMessage, maxBytes = 64 * 1024): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (c: Buffer) => {
      total += c.length;
      if (total > maxBytes) {
        req.destroy(new Error('Body too large'));
        reject(new Error('Body too large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const s = Buffer.concat(chunks).toString('utf8').trim();
      if (!s) return resolve({});
      try {
        resolve(JSON.parse(s) as Record<string, unknown>);
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function resolveBrainFile(brainDir: string, convId: string, rawRel: string): string | null {
  if (!UUID_RE.test(convId)) return null;
  const segs: string[] = [];
  for (const part of String(rawRel || '').split('/')) {
    if (!part) continue;
    let d: string;
    try {
      d = decodeURIComponent(part);
    } catch {
      return null;
    }
    if (!d || d.includes('\0') || d === '.' || d === '..' || d === '.system_generated' || d.includes('/') || d.includes('\\')) {
      return null;
    }
    segs.push(d);
  }
  if (segs.length === 0) return null;
  const root = path.resolve(brainDir, convId);
  let realRoot: string;
  try {
    realRoot = fsSync.realpathSync(root);
  } catch {
    return null;
  }
  for (const cand of [path.join(root, ...segs), path.join(root, 'scratch', ...segs)]) {
    try {
      const st = fsSync.statSync(cand);
      if (!st.isFile()) continue;
      const real = fsSync.realpathSync(cand);
      if (real.startsWith(realRoot + path.sep)) return real;
    } catch {
      // skip
    }
  }
  return null;
}

export class DesktopAgyEmbeddedProxy {
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly daemonDir?: string;
  private readonly brainDir: string;
  private readonly verifyDesktopProcess?: boolean;
  private readonly fallbackEphemeral: boolean;
  private server: http.Server | null = null;
  private actualPort = 0;
  private hubCache: { ts: number; hub: DiscoveredAgyHub | null } = { ts: 0, hub: null };
  private caffeinateProc: ChildProcess | null = null;
  private caffeinateSince: number | null = null;
  private sseClients = new Set<http.ServerResponse>();
  private readonly staticCache = new Map<string, CachedStaticAsset>();
  private readonly unreachablePorts = new Map<number, number>();
  private static readonly UNREACHABLE_COOLDOWN_MS = 10_000;

  private markPortUnreachable(port: number): void {
    this.unreachablePorts.set(port, Date.now() + DesktopAgyEmbeddedProxy.UNREACHABLE_COOLDOWN_MS);
    this.invalidateHubCache();
  }

  private getExcludedPorts(): Set<number> | undefined {
    if (this.unreachablePorts.size === 0) return undefined;
    const now = Date.now();
    const out = new Set<number>();
    for (const [port, exp] of this.unreachablePorts.entries()) {
      if (exp > now) out.add(port);
      else this.unreachablePorts.delete(port);
    }
    return out.size > 0 ? out : undefined;
  }

  private getCachedAsset(key: string): CachedStaticAsset | null {
    const entry = this.staticCache.get(key);
    if (!entry) return null;
    this.staticCache.delete(key);
    this.staticCache.set(key, entry);
    return entry;
  }

  private setCachedAsset(key: string, entry: CachedStaticAsset): void {
    this.staticCache.set(key, entry);
    while (this.staticCache.size > STATIC_ASSET_CACHE_MAX) {
      const oldest = this.staticCache.keys().next().value;
      if (oldest === undefined) break;
      this.staticCache.delete(oldest);
    }
  }

  private sendStaticAsset(req: http.IncomingMessage, res: http.ServerResponse, entry: CachedStaticAsset): void {
    const outHeaders: http.OutgoingHttpHeaders = {
      'content-type': entry.contentType,
      'cache-control': 'public, max-age=31536000, immutable',
      vary: 'Accept-Encoding',
    };
    let body = entry.raw;
    if (entry.raw.length > 1024 && acceptsGzip(req)) {
      if (!entry.gz) entry.gz = zlib.gzipSync(entry.raw, { level: 6 });
      body = entry.gz;
      outHeaders['content-encoding'] = 'gzip';
    }
    outHeaders['content-length'] = String(body.length);
    res.writeHead(entry.status, outHeaders);
    res.end(body);
  }

  constructor(opts: {
    host?: string;
    port?: number;
    daemonDir?: string;
    brainDir?: string;
    verifyDesktopProcess?: boolean;
    fallbackEphemeral?: boolean;
  } = {}) {
    this.host = opts.host ?? '127.0.0.1';
    this.requestedPort = opts.port ?? 0;
    this.daemonDir = opts.daemonDir;
    this.brainDir = opts.brainDir ?? getBrainDir();
    this.verifyDesktopProcess = opts.verifyDesktopProcess;
    this.fallbackEphemeral = opts.fallbackEphemeral ?? false;
  }

  get port(): number {
    return this.actualPort;
  }

  get url(): string | null {
    if (!this.server || this.actualPort <= 0) return null;
    const h = this.host === '0.0.0.0' || this.host === '::' ? '127.0.0.1' : this.host;
    return `http://${h}:${this.actualPort}`;
  }

  getHub(): DiscoveredAgyHub | null {
    const now = Date.now();
    const excluded = this.getExcludedPorts();
    if (
      now - this.hubCache.ts < 1_500 &&
      !(this.hubCache.hub && excluded?.has(this.hubCache.hub.httpPort))
    ) {
      return this.hubCache.hub;
    }
    const hub = discoverAntigravityHub({
      daemonDir: this.daemonDir,
      verifyDesktopProcess: this.verifyDesktopProcess,
      excludePorts: excluded,
    });
    this.hubCache = { ts: now, hub };
    return hub;
  }

  invalidateHubCache(): void {
    this.hubCache = { ts: 0, hub: null };
  }

  getCaffeinateStatus(): { enabled: boolean; pid: number | null; since: number | null } {
    const enabled = Boolean(this.caffeinateProc && this.caffeinateProc.exitCode === null && !this.caffeinateProc.killed);
    return {
      enabled,
      pid: enabled ? (this.caffeinateProc?.pid ?? null) : null,
      since: enabled ? this.caffeinateSince : null,
    };
  }

  setCaffeinate(enabled: boolean): { enabled: boolean; pid: number | null; since: number | null } {
    if (!enabled) {
      try {
        this.caffeinateProc?.kill('SIGTERM');
      } catch {
        // ignore
      }
      this.caffeinateProc = null;
      this.caffeinateSince = null;
      return this.getCaffeinateStatus();
    }
    if (process.platform === 'darwin' && !this.getCaffeinateStatus().enabled) {
      try {
        const proc = spawn('/usr/bin/caffeinate', ['-ims'], { stdio: 'ignore' });
        this.caffeinateProc = proc;
        this.caffeinateSince = Date.now();
        proc.on('exit', () => {
          if (this.caffeinateProc === proc) {
            this.caffeinateProc = null;
            this.caffeinateSince = null;
          }
        });
      } catch {
        this.caffeinateProc = null;
        this.caffeinateSince = null;
      }
    }
    return this.getCaffeinateStatus();
  }

  private async discoverPorts(): Promise<Array<{ port: number; host: string; command: string; label: string; detail: string; url: string }>> {
    if (process.platform === 'win32') return [];
    const hub = this.getHub();
    const skip = new Set<number>([this.actualPort]);
    if (hub?.httpPort) skip.add(hub.httpPort);
    if (hub?.httpsPort) skip.add(hub.httpsPort);
    return new Promise((resolve) => {
      execFile('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN'], { timeout: 2_000 }, (err, stdout) => {
        if (err && !stdout) return resolve([]);
        const byPort = new Map<number, { port: number; pid: string; command: string }>();
        for (const line of String(stdout || '').split('\n').slice(1)) {
          const parts = line.trim().split(/\s+/);
          if (parts.length < 9) continue;
          const command = parts[0]!;
          if (IGNORED_PORT_CMD_RE.test(command)) continue;
          const pm = parts[8]!.match(/:(\d+)$/);
          if (!pm?.[1]) continue;
          const port = Number(pm[1]);
          if (port >= 1 && port <= 65535 && !skip.has(port) && !byPort.has(port)) {
            byPort.set(port, { port, pid: parts[1]!, command });
          }
        }
        resolve(
          [...byPort.values()]
            .sort((a, b) => a.port - b.port)
            .map((e) => ({
              port: e.port,
              host: '127.0.0.1',
              command: e.command,
              label: e.command,
              detail: `${e.command} (PID ${e.pid})`,
              url: `/__lan/127.0.0.1:${e.port}/`,
            })),
        );
      });
    });
  }

  async start(): Promise<string> {
    if (this.url) return this.url;
    const listenOnce = (server: http.Server, port: number) =>
      new Promise<number>((resolve, reject) => {
        const onErr = (err: NodeJS.ErrnoException) => {
          server.off('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          server.off('error', onErr);
          const addr = server.address();
          resolve(typeof addr === 'object' && addr ? addr.port : port);
        };
        server.once('error', onErr);
        server.once('listening', onListening);
        server.listen(port, this.host);
      });

    const server = http.createServer((req, res) => {
      void this.handleHttp(req, res);
    });
    server.requestTimeout = 0;
    server.on('upgrade', (req, socket, head) => {
      this.handleUpgrade(req, socket, head);
    });
    let boundPort: number;
    try {
      boundPort = await listenOnce(server, this.requestedPort);
    } catch (err) {
      if (
        this.requestedPort > 0 &&
        this.fallbackEphemeral &&
        (err as NodeJS.ErrnoException)?.code === 'EADDRINUSE'
      ) {
        boundPort = await listenOnce(server, 0);
      } else {
        throw err;
      }
    }
    this.server = server;
    this.actualPort = boundPort;
    return this.url!;
  }

  async stop(): Promise<void> {
    this.setCaffeinate(false);
    for (const res of this.sseClients) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
    this.sseClients.clear();
    const srv = this.server;
    this.server = null;
    this.actualPort = 0;
    if (!srv) return;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
      setTimeout(resolve, 1_500).unref?.();
    });
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const rawUrl = req.url || '/';
    const staticPath = rawUrl.split('?')[0] || '/';
    if (staticPath === '/__agy_health') {
      const hub = this.getHub();
      sendJson(res, 200, {
        ok: true,
        mode: 'embedded-hub',
        hubOnline: Boolean(hub),
        hubPid: hub?.pid ?? null,
        hubPort: hub?.httpPort ?? null,
        runningCount: 0,
        caffeinate: this.getCaffeinateStatus(),
        version: VERSION,
      });
      return;
    }
    if (staticPath === '/__agy_caffeinate') {
      if (req.method === 'GET') {
        sendJson(res, 200, this.getCaffeinateStatus());
        return;
      }
      if (req.method === 'POST') {
        const body = await readJsonBody(req).catch(() => ({} as Record<string, unknown>));
        sendJson(res, 200, this.setCaffeinate(Boolean(body.enabled)));
        return;
      }
      sendJson(res, 405, { error: 'Method not allowed' });
      return;
    }
    if (staticPath === '/__agy_lan/ports') {
      sendJson(res, 200, { ports: await this.discoverPorts() });
      return;
    }
    if (staticPath === '/__agy_push/test' && req.method === 'POST') {
      for (const client of this.sseClients) {
        try {
          client.write(`event: task_done\ndata: ${JSON.stringify({ id: 'test', title: '反重力测试通知', elapsedSec: 1 })}\n\n`);
        } catch {
          this.sseClients.delete(client);
        }
      }
      sendJson(res, 200, { ok: true });
      return;
    }
    if (staticPath === '/__agy_events') {
      const hub = this.getHub();
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
      });
      res.write(`event: hello\ndata: ${JSON.stringify({ v: VERSION, hubOnline: Boolean(hub), hubPid: hub?.pid ?? null, hubPort: hub?.httpPort ?? null })}\n\n`);
      this.sseClients.add(res);
      const ping = setInterval(() => {
        try {
          res.write(': ping\n\n');
        } catch {
          clearInterval(ping);
          this.sseClients.delete(res);
        }
      }, 25_000);
      ping.unref?.();
      req.on('close', () => {
        clearInterval(ping);
        this.sseClients.delete(res);
      });
      return;
    }

    if (rawUrl.startsWith('/__lan/')) {
      const lan = parseLanTarget(rawUrl);
      if (!lan) {
        sendJson(res, 403, { ok: false, error: 'LAN target blocked or invalid' });
        return;
      }
      const headers: Record<string, string | string[] | undefined> = { ...req.headers, host: lan.hostPort };
      delete headers.origin;
      delete headers.referer;
      delete headers['x-codeium-csrf-token'];
      delete headers.authorization;
      const pReq = http.request({ host: lan.host, port: lan.port, method: req.method, path: lan.rest, headers }, (pRes) => {
        res.writeHead(pRes.statusCode ?? 200, pRes.headers);
        pRes.pipe(res);
      });
      pReq.on('error', (err) => {
        if (!res.headersSent) sendJson(res, 502, { ok: false, error: err.message });
        else res.end();
      });
      req.pipe(pReq);
      return;
    }

    const brainMatch = staticPath.match(/^\/__agy_brain\/([^/]+)\/(.+)$/);
    if (brainMatch?.[1] && brainMatch[2]) {
      const file = resolveBrainFile(this.brainDir, brainMatch[1], brainMatch[2]);
      if (!file) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      const st = fsSync.statSync(file);
      const ext = path.extname(file).toLowerCase();
      const brainMime: Record<string, string> = {
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.gif': 'image/gif',
        '.webp': 'image/webp',
        '.svg': 'image/svg+xml',
        '.pdf': 'application/pdf',
        '.txt': 'text/plain; charset=utf-8',
        '.md': 'text/markdown; charset=utf-8',
        '.json': 'application/json; charset=utf-8',
        '.csv': 'text/csv; charset=utf-8',
        '.html': 'text/html; charset=utf-8',
        '.mp4': 'video/mp4',
        '.webm': 'video/webm',
        '.mp3': 'audio/mpeg',
        '.ogg': 'audio/ogg',
        '.wav': 'audio/wav',
        '.zip': 'application/zip',
      };
      const brainHeaders: http.OutgoingHttpHeaders = {
        'content-type': brainMime[ext] || 'application/octet-stream',
        'content-length': String(st.size),
        'cache-control': 'public, max-age=60',
      };
      const parsedReqUrl = new URL(rawUrl, 'http://127.0.0.1');
      if (parsedReqUrl.searchParams.get('download') === '1' || parsedReqUrl.searchParams.has('download')) {
        const baseName = path.basename(file).replace(/["\r\n]/g, '_');
        brainHeaders['content-disposition'] = `attachment; filename="${baseName}"; filename*=UTF-8''${encodeURIComponent(baseName)}`;
      }
      res.writeHead(200, brainHeaders);
      fsSync.createReadStream(file).pipe(res);
      return;
    }

    const hub = this.getHub();
    if (!hub) {
      res.writeHead(503, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end('<!doctype html><meta charset="utf-8"><body style="font-family:system-ui;text-align:center;padding:48px"><h2>等待 Antigravity 桌面端启动…</h2></body>');
      return;
    }

    if (req.method === 'GET' && isImmutableAsset(rawUrl)) {
      const cached = this.getCachedAsset(rawUrl);
      if (cached) {
        this.sendStaticAsset(req, res, cached);
        return;
      }
    }

    const headers = rewriteHubHeaders(req.headers, hub);
    const pReq = http.request(
      { host: '127.0.0.1', port: hub.httpPort, method: req.method, path: rawUrl, headers },
      (pRes) => {
        const ct = String(pRes.headers['content-type'] ?? '').toLowerCase();
        const outHeaders: Record<string, string | string[] | undefined> = { ...pRes.headers };
        delete outHeaders['content-security-policy'];
        delete outHeaders['content-security-policy-report-only'];
        delete outHeaders['x-frame-options'];
        delete outHeaders['strict-transport-security'];
        if (ct.includes('text/html')) {
          const chunks: Buffer[] = [];
          pRes.on('data', (c: Buffer) => chunks.push(c));
          pRes.on('end', () => {
            let body = Buffer.concat(chunks).toString('utf8');
            body = body.replace(/"csrfToken"\s*:\s*"[^"]*"/, `"csrfToken":"${hub.csrfToken}"`);
            const shim = buildLocalThemeShimScript();
            const headMatch = /<head[^>]*>/i.exec(body);
            if (headMatch) {
              const idx = headMatch.index + headMatch[0].length;
              body = body.slice(0, idx) + shim + body.slice(idx);
            } else {
              body = shim + body;
            }
            const buf = Buffer.from(body, 'utf8');
            outHeaders['cache-control'] = 'no-store';
            outHeaders['content-length'] = String(buf.length);
            delete outHeaders['transfer-encoding'];
            delete outHeaders['content-encoding'];
            res.writeHead(pRes.statusCode ?? 200, outHeaders as http.OutgoingHttpHeaders);
            res.end(buf);
          });
          return;
        }
        if (req.method === 'GET' && pRes.statusCode === 200 && isImmutableAsset(rawUrl) && !pRes.headers['content-encoding']) {
          const chunks: Buffer[] = [];
          pRes.on('data', (c: Buffer) => chunks.push(c));
          pRes.on('end', () => {
            const entry: CachedStaticAsset = {
              status: pRes.statusCode ?? 200,
              contentType: String(pRes.headers['content-type'] ?? 'application/octet-stream'),
              raw: Buffer.concat(chunks),
            };
            this.setCachedAsset(rawUrl, entry);
            this.sendStaticAsset(req, res, entry);
          });
          return;
        }
        if (
          req.method === 'GET' &&
          !ct.includes('text/event-stream') &&
          /(?:javascript|css|json|svg|plain)/i.test(ct) &&
          !pRes.headers['content-encoding'] &&
          acceptsGzip(req)
        ) {
          const chunks: Buffer[] = [];
          pRes.on('data', (c: Buffer) => chunks.push(c));
          pRes.on('end', () => {
            const raw = Buffer.concat(chunks);
            let body = raw;
            if (raw.length > 1024) {
              body = zlib.gzipSync(raw, { level: 6 });
              outHeaders['content-encoding'] = 'gzip';
              outHeaders.vary = 'Accept-Encoding';
            }
            outHeaders['content-length'] = String(body.length);
            delete outHeaders['transfer-encoding'];
            res.writeHead(pRes.statusCode ?? 200, outHeaders as http.OutgoingHttpHeaders);
            res.end(body);
          });
          return;
        }
        const isStream =
          ct.includes('text/event-stream') ||
          ct.includes('application/connect+') ||
          ct.includes('application/grpc') ||
          ct.includes('application/x-ndjson');
        if (isStream) {
          outHeaders['cache-control'] = 'no-cache, no-transform';
          outHeaders['x-accel-buffering'] = 'no';
          delete outHeaders['content-length'];
          res.setTimeout?.(0);
          res.writeHead(pRes.statusCode ?? 200, outHeaders as http.OutgoingHttpHeaders);
          res.flushHeaders?.();
        } else {
          res.writeHead(pRes.statusCode ?? 200, outHeaders as http.OutgoingHttpHeaders);
        }
        pRes.pipe(res);
      },
    );
    res.on('close', () => {
      if (!res.writableEnded) pReq.destroy();
    });
    pReq.on('error', (err) => {
      if ((err as NodeJS.ErrnoException)?.code === 'ECONNREFUSED') {
        this.markPortUnreachable(hub.httpPort);
      } else {
        this.invalidateHubCache();
      }
      if (!res.headersSent) {
        res.writeHead(502);
        res.end(err.message);
      } else {
        res.end();
      }
    });
    req.pipe(pReq);
  }

  private handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    const rawUrl = req.url || '/';
    if (rawUrl.startsWith('/__lan/')) {
      const lan = parseLanTarget(rawUrl);
      if (!lan) {
        socket.destroy();
        return;
      }
      const backend = net.connect(lan.port, lan.host, () => {
        const headers: Record<string, string | string[] | undefined> = { ...req.headers, host: lan.hostPort, origin: `http://${lan.hostPort}` };
        delete headers['x-codeium-csrf-token'];
        delete headers.authorization;
        let raw = `${req.method || 'GET'} ${lan.rest} HTTP/1.1\r\n`;
        for (const [k, v] of Object.entries(headers)) {
          if (v === undefined) continue;
          raw += Array.isArray(v) ? v.map((x) => `${k}: ${x}\r\n`).join('') : `${k}: ${v}\r\n`;
        }
        raw += '\r\n';
        backend.write(raw);
        if (head?.length) backend.write(head);
        backend.pipe(socket);
        socket.pipe(backend);
      });
      backend.on('error', () => socket.destroy());
      socket.on('error', () => backend.destroy());
      return;
    }

    const hub = this.getHub();
    if (!hub) {
      socket.destroy();
      return;
    }
    const backend = net.connect(hub.httpPort, '127.0.0.1', () => {
      const headers = rewriteHubHeaders(req.headers, hub);
      let raw = `${req.method || 'GET'} ${rawUrl} HTTP/1.1\r\n`;
      for (const [k, v] of Object.entries(headers)) {
        if (v === undefined) continue;
        raw += Array.isArray(v) ? v.map((x) => `${k}: ${x}\r\n`).join('') : `${k}: ${v}\r\n`;
      }
      raw += '\r\n';
      backend.write(raw);
      if (head?.length) backend.write(head);
      backend.pipe(socket);
      socket.pipe(backend);
    });
    backend.on('error', (err) => {
      if ((err as NodeJS.ErrnoException)?.code === 'ECONNREFUSED') {
        this.markPortUnreachable(hub.httpPort);
      } else {
        this.invalidateHubCache();
      }
      socket.destroy();
    });
    socket.on('error', () => backend.destroy());
  }
}

/* -------------------- Minimal Zero-Dep RFC 6455 WS Client -------------------- */

interface RawWsClient {
  sendText(text: string): void;
  sendBinary(data: Buffer): void;
  close(code?: number, reason?: string): void;
  readonly isOpen: boolean;
}

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const mask = crypto.randomBytes(4);
  let header: Buffer;
  if (payload.length < 126) {
    header = Buffer.alloc(6);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | payload.length;
    mask.copy(header, 2);
  } else if (payload.length < 65536) {
    header = Buffer.alloc(8);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
    mask.copy(header, 4);
  } else {
    header = Buffer.alloc(14);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
    mask.copy(header, 10);
  }
  const masked = Buffer.allocUnsafe(payload.length);
  for (let i = 0; i < payload.length; i++) {
    masked[i] = payload[i]! ^ mask[i & 3]!;
  }
  return Buffer.concat([header, masked]);
}

function connectRawWebSocket(opts: {
  url: string;
  headers?: Record<string, string>;
  onOpen?: (client: RawWsClient) => void;
  onMessage?: (data: Buffer, isBinary: boolean) => void;
  onClose?: (code: number, reason: string) => void;
  onUpgradeRejected?: (statusCode: number) => void;
  onError?: (err: Error) => void;
}): { abort(): void } {
  const u = new URL(opts.url);
  const isTls = u.protocol === 'wss:' || u.protocol === 'https:';
  const mod = isTls ? https : http;
  const key = crypto.randomBytes(16).toString('base64');
  let socket: Duplex | null = null;
  let open = false;
  let closed = false;

  const finishClose = (code: number, reason: string) => {
    if (closed) return;
    closed = true;
    open = false;
    opts.onClose?.(code, reason);
  };

  const client: RawWsClient = {
    get isOpen() {
      return open && !closed && Boolean(socket) && !socket!.destroyed;
    },
    sendText(text: string) {
      if (!client.isOpen) return;
      socket!.write(encodeWsFrame(0x1, Buffer.from(text, 'utf8')));
    },
    sendBinary(data: Buffer) {
      if (!client.isOpen) return;
      socket!.write(encodeWsFrame(0x2, data));
    },
    close(code = 1000, reason = '') {
      if (closed) return;
      if (socket && !socket.destroyed && open) {
        const rb = Buffer.from(reason.slice(0, 100), 'utf8');
        const payload = Buffer.alloc(2 + rb.length);
        payload.writeUInt16BE(code, 0);
        rb.copy(payload, 2);
        try {
          socket.write(encodeWsFrame(0x8, payload));
        } catch {
          // ignore
        }
      }
      socket?.destroy();
      finishClose(code, reason);
    },
  };

  const req = mod.request({
    hostname: u.hostname,
    port: u.port || (isTls ? 443 : 80),
    path: `${u.pathname}${u.search}`,
    method: 'GET',
    headers: {
      ...(opts.headers ?? {}),
      Upgrade: 'websocket',
      Connection: 'Upgrade',
      'Sec-WebSocket-Key': key,
      'Sec-WebSocket-Version': '13',
    },
    timeout: 12_000,
  });

  req.on('response', (res) => {
    res.resume();
    opts.onUpgradeRejected?.(res.statusCode ?? 0);
    finishClose(1006, `HTTP ${res.statusCode ?? 0}`);
  });

  req.on('upgrade', (_res, sock, head) => {
    sock.setTimeout(0);
    socket = sock;
    open = true;
    let buf = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
    let fragOpcode = 0;
    let fragChunks: Buffer[] = [];

    const parseLoop = () => {
      while (buf.length >= 2) {
        const b0 = buf[0]!;
        const b1 = buf[1]!;
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let len = b1 & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          const bigLen = buf.readBigUInt64BE(2);
          if (bigLen > BigInt(32 * 1024 * 1024)) {
            client.close(1009, 'frame too large');
            return;
          }
          len = Number(bigLen);
          offset = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (buf.length < offset + maskLen + len) return;
        let payload = buf.subarray(offset + maskLen, offset + maskLen + len);
        if (masked) {
          const maskKey = buf.subarray(offset, offset + 4);
          const unmasked = Buffer.allocUnsafe(len);
          for (let i = 0; i < len; i++) unmasked[i] = payload[i]! ^ maskKey[i & 3]!;
          payload = unmasked;
        } else {
          payload = Buffer.from(payload);
        }
        buf = buf.subarray(offset + maskLen + len);

        if (opcode === 0x9) {
          // ping -> pong
          if (client.isOpen) sock.write(encodeWsFrame(0xa, payload));
        } else if (opcode === 0xa) {
          // pong
        } else if (opcode === 0x8) {
          const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
          const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
          sock.destroy();
          finishClose(code, reason);
          return;
        } else if (opcode === 0x0) {
          fragChunks.push(payload);
          if (fin) {
            const full = Buffer.concat(fragChunks);
            const isBin = fragOpcode === 0x2;
            fragChunks = [];
            fragOpcode = 0;
            opts.onMessage?.(full, isBin);
          }
        } else if (opcode === 0x1 || opcode === 0x2) {
          if (fin) {
            opts.onMessage?.(payload, opcode === 0x2);
          } else {
            fragOpcode = opcode;
            fragChunks = [payload];
          }
        }
      }
    };

    sock.on('data', (chunk: Buffer) => {
      buf = buf.length > 0 ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
      parseLoop();
    });
    sock.on('close', () => finishClose(1006, 'closed'));
    sock.on('error', (err) => {
      opts.onError?.(err);
      finishClose(1006, err.message);
    });

    opts.onOpen?.(client);
    if (buf.length > 0) parseLoop();
  });

  req.on('error', (err) => {
    opts.onError?.(err);
    finishClose(1006, err.message);
  });
  req.on('timeout', () => {
    req.destroy(new Error('WebSocket upgrade timeout'));
  });
  req.end();

  return {
    abort() {
      req.destroy();
      client.close(1000, 'aborted');
    },
  };
}

/* -------------------- Tailcat P2P Serve Publisher -------------------- */

function locateTailcatBin(explicitPath?: string): string | undefined {
  if (explicitPath?.trim()) {
    const abs = path.resolve(explicitPath.trim());
    return fsSync.existsSync(abs) ? abs : undefined;
  }
  const binName = getTailcatBinaryName();
  const candidates = [
    process.env.ROKBOT_TAILCAT_BIN?.trim(),
    process.env.ROKBOT_TAILCAT_BINARY?.trim(),
    typeof process.resourcesPath === 'string' && process.resourcesPath
      ? path.join(process.resourcesPath, 'app.asar.unpacked', 'assets', 'bin', binName)
      : '',
    typeof process.resourcesPath === 'string' && process.resourcesPath
      ? path.join(process.resourcesPath, binName)
      : '',
    path.resolve(process.cwd(), 'assets', 'bin', binName),
    ...(process.platform === 'darwin' ? ['/Applications/RokBot.app/Contents/Resources/rokbot-tailcat'] : []),
  ].filter((c): c is string => Boolean(c));
  for (const c of candidates) {
    try {
      const abs = path.resolve(c);
      const st = fsSync.statSync(abs);
      if (st.isFile() && st.size > 0) return abs;
    } catch {
      // skip
    }
  }
  return undefined;
}

export function normalizeTailcatServeTarget(targetUrl: string): string {
  const raw = String(targetUrl || '').trim();
  if (/^https?:\/\//i.test(raw)) {
    try {
      const u = new URL(raw);
      const port = u.port || (u.protocol === 'https:' ? '443' : '80');
      return `${u.hostname}:${port}`;
    } catch {
      // fall through
    }
  }
  return raw.replace(/^\/+|\/+$/g, '');
}

export class DesktopAgyTailcatServe {
  private readonly stateDir: string;
  private readonly explicitBinaryPath?: string;
  private readonly onLinkChange?: (link: string | null) => void;
  private proc: ChildProcess | null = null;
  private state: DesktopAgyStatus['tailcatState'] = 'disabled';
  private link: string | null = null;
  private targetUrl: string | null = null;
  private relay = '';
  private derpMapURL = '';
  private stopped = false;
  private retryTimer: NodeJS.Timeout | null = null;
  private failures = 0;

  constructor(opts: { stateDir: string; binaryPath?: string; onLinkChange?: (link: string | null) => void }) {
    this.stateDir = opts.stateDir;
    this.explicitBinaryPath = opts.binaryPath;
    this.onLinkChange = opts.onLinkChange;
  }

  getStatus(): { state: DesktopAgyStatus['tailcatState']; link: string | null } {
    return { state: this.state, link: this.link };
  }

  async start(targetUrl: string, opts?: { relay?: string; derpMapURL?: string }): Promise<string | null> {
    this.stopped = false;
    this.targetUrl = targetUrl;
    const nextRelay = opts?.relay !== undefined ? String(opts.relay || '').trim() : this.relay;
    const nextDerpMapURL = opts?.derpMapURL !== undefined ? String(opts.derpMapURL || '').trim() : this.derpMapURL;
    const relayChanged = nextRelay !== this.relay || nextDerpMapURL !== this.derpMapURL;
    this.relay = nextRelay;
    this.derpMapURL = nextDerpMapURL;
    const bin = locateTailcatBin(this.explicitBinaryPath);
    if (!bin) {
      this.state = 'unavailable';
      this.link = null;
      return null;
    }
    if (this.proc && this.proc.exitCode === null) {
      if (!relayChanged) return this.link;
      const prevProc = this.proc;
      this.proc = null;
      this.link = null;
      try {
        prevProc.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
    await fs.mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    const idPath = path.join(this.stateDir, 'identity.json');
    let identity: unknown;
    try {
      identity = JSON.parse(await fs.readFile(idPath, 'utf8'));
    } catch {
      identity = undefined;
    }
    this.state = 'starting';
    const proc = spawn(bin, [], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    this.proc = proc;
    const rl = readline.createInterface({ input: proc.stdout });
    const cfg: Record<string, unknown> = {
      mode: 'serve',
      target: normalizeTailcatServeTarget(targetUrl),
      ...(identity !== undefined ? { identity } : {}),
      ...(this.relay ? { relay: this.relay } : {}),
      ...(this.derpMapURL ? { derpMapURL: this.derpMapURL } : {}),
    };
    proc.stdin.on('error', () => {
      if (this.proc === proc) this.state = 'error';
    });
    proc.stdin.write(`${JSON.stringify(cfg)}\n`);

    return await new Promise<string | null>((resolve) => {
      const timer = setTimeout(() => resolve(this.link), 8_000);
      timer.unref?.();
      let settled = false;
      const done = (val: string | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      };

      rl.on('line', (line) => {
        if (this.proc !== proc || line.length > 65_536) return;
        try {
          const msg = JSON.parse(line) as {
            ready?: boolean;
            identity?: unknown;
            error?: string;
            status?: { link?: string; state?: string };
          };
          if (msg.error) {
            this.state = 'error';
            done(null);
            return;
          }
          if (msg.identity !== undefined) {
            void fs.writeFile(idPath, JSON.stringify(msg.identity), { encoding: 'utf8', mode: 0o600 }).catch(() => undefined);
          }
          if (msg.status?.link) {
            this.link = msg.status.link.trim();
            this.state = 'running';
            this.failures = 0;
            this.onLinkChange?.(this.link);
            done(this.link);
          } else if (msg.ready) {
            this.state = 'running';
            this.failures = 0;
            done(this.link);
          }
        } catch {
          // ignore
        }
      });

      proc.once('exit', () => {
        rl.close();
        if (this.proc !== proc) return;
        this.proc = null;
        this.link = null;
        this.onLinkChange?.(null);
        done(null);
        if (this.stopped || !this.targetUrl) {
          this.state = 'disabled';
          return;
        }
        this.state = 'error';
        const delay = Math.min(30_000, 1_500 * 2 ** Math.min(4, this.failures++));
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null;
          if (!this.stopped && this.targetUrl) {
            void this.start(this.targetUrl);
          }
        }, delay);
        this.retryTimer.unref?.();
      });
      proc.once('error', () => {
        rl.close();
        if (this.proc === proc) {
          this.proc = null;
          this.state = 'error';
          done(null);
        }
      });
    });
  }

  stop(): void {
    this.stopped = true;
    this.targetUrl = null;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    const proc = this.proc;
    this.proc = null;
    this.link = null;
    this.state = 'disabled';
    if (proc) {
      try {
        proc.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
  }
}

/* -------------------- Desktop AGY Remote Orchestrator -------------------- */

export interface DesktopAgyRemoteOptions {
  stateDir: string;
  machineId: string;
  label?: string;
  daemonDir?: string;
  brainDir?: string;
  verifyDesktopProcess?: boolean;
  tailcatBinaryPath?: string;
  preferredProxyPort?: number;
  getAccount: () => Promise<{ gatewayUrl: string; token: string; id?: string } | null>;
  getTailcatBaseUrl?: () => string | null;
}

export class DesktopAgyRemoteService {
  readonly proxy: DesktopAgyEmbeddedProxy;
  readonly tailcatServe: DesktopAgyTailcatServe;
  private readonly opts: DesktopAgyRemoteOptions;
  private started = false;
  private activeTunnel: { abort(): void } | null = null;
  private tunnelClient: RawWsClient | null = null;
  private tunnelConnected = false;
  private tunnelUnsupportedAccountId: string | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private statusTimer: NodeJS.Timeout | null = null;
  private activeHttpReqs = new Map<string, http.ClientRequest>();
  private activeLocalWs = new Map<string, RawWsClient>();
  private backoffMs = 1_500;
  private tunnelGen = 0;
  private lastError: string | undefined;

  constructor(opts: DesktopAgyRemoteOptions) {
    this.opts = opts;
    this.proxy = new DesktopAgyEmbeddedProxy({
      host: '127.0.0.1',
      port: opts.preferredProxyPort ?? 0,
      fallbackEphemeral: Boolean(opts.preferredProxyPort),
      daemonDir: opts.daemonDir,
      brainDir: opts.brainDir,
      verifyDesktopProcess: opts.verifyDesktopProcess,
    });
    this.tailcatServe = new DesktopAgyTailcatServe({
      stateDir: path.join(opts.stateDir, 'tailcat'),
      binaryPath: opts.tailcatBinaryPath,
      onLinkChange: () => this.sendStatusFrame(),
    });
  }

  getStatus(): DesktopAgyStatus {
    const hub = this.proxy.getHub();
    const tc = this.tailcatServe.getStatus();
    const lanIp = detectLanIp();
    return {
      running: this.started && Boolean(this.proxy.url),
      proxyUrl: this.proxy.url,
      lanUrl: lanIp && this.proxy.port > 0 ? `http://${lanIp}:${this.proxy.port}/` : null,
      hubOnline: Boolean(hub),
      hubPid: hub?.pid ?? null,
      hubPort: hub?.httpPort ?? null,
      tailcatLink: tc.link,
      tailcatState: tc.state,
      tunnelConnected: this.tunnelConnected,
      tunnelUnsupported: Boolean(this.tunnelUnsupportedAccountId),
      caffeinate: this.proxy.getCaffeinateStatus(),
      ...(this.lastError ? { error: this.lastError } : {}),
    };
  }

  async start(): Promise<void> {
    if (this.started) {
      this.reconnect();
      return;
    }
    this.started = true;
    try {
      const localUrl = await this.proxy.start();
      void this.tailcatServe.start(localUrl).catch(() => undefined);
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
    }
    void this.connectTunnel();
    this.statusTimer = setInterval(() => this.sendStatusFrame(), 15_000);
    this.statusTimer.unref?.();
  }

  reconnect(): void {
    this.tunnelUnsupportedAccountId = null;
    this.backoffMs = 1_500;
    this.tunnelGen += 1;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.activeTunnel?.abort();
    this.activeTunnel = null;
    this.tunnelClient = null;
    this.tunnelConnected = false;
    if (this.started) {
      void this.connectTunnel();
    }
  }

  async stop(): Promise<void> {
    this.started = false;
    this.tunnelGen += 1;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.statusTimer) {
      clearInterval(this.statusTimer);
      this.statusTimer = null;
    }
    for (const r of this.activeHttpReqs.values()) r.destroy();
    this.activeHttpReqs.clear();
    for (const w of this.activeLocalWs.values()) w.close();
    this.activeLocalWs.clear();
    this.activeTunnel?.abort();
    this.activeTunnel = null;
    this.tunnelClient = null;
    this.tunnelConnected = false;
    this.tailcatServe.stop();
    await this.proxy.stop();
  }

  private sendFrame(frame: Record<string, unknown>): void {
    if (this.tunnelClient?.isOpen) {
      this.tunnelClient.sendText(JSON.stringify(frame));
    }
  }

  private sendStatusFrame(): void {
    if (!this.tunnelConnected || !this.tunnelClient?.isOpen) return;
    const hub = this.proxy.getHub();
    const tc = this.tailcatServe.getStatus();
    const lanIp = detectLanIp();
    this.sendFrame({
      type: 'status',
      label: this.opts.label ?? os.hostname(),
      platform: process.platform,
      hubOnline: Boolean(hub),
      hubPid: hub?.pid ?? null,
      hubPort: hub?.httpPort ?? null,
      runningCount: 0,
      tailcatLink: tc.link,
      lanUrl: lanIp && this.proxy.port > 0 ? `http://${lanIp}:${this.proxy.port}/` : null,
      caffeinate: this.proxy.getCaffeinateStatus(),
    });
  }

  private scheduleReconnect(): void {
    if (!this.started || this.reconnectTimer) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(30_000, Math.round(this.backoffMs * 1.6));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectTunnel();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private async connectTunnel(): Promise<void> {
    if (!this.started) return;
    const gen = ++this.tunnelGen;
    const account = await this.opts.getAccount().catch(() => null);
    if (!this.started || gen !== this.tunnelGen) return;
    if (!account || !account.token) {
      this.scheduleReconnect();
      return;
    }
    const accountKey = account.id ?? account.gatewayUrl;
    if (this.tunnelUnsupportedAccountId === accountKey) {
      return;
    }
    const base = (this.opts.getTailcatBaseUrl?.() || account.gatewayUrl || '').replace(/\/+$/, '');
    if (!base) {
      this.scheduleReconnect();
      return;
    }
    const wsBase = base.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:');
    const wsUrl = `${wsBase}/local/plugins/agy-remote/tunnel?machineId=${encodeURIComponent(this.opts.machineId)}`;

    this.activeTunnel = connectRawWebSocket({
      url: wsUrl,
      headers: { Authorization: `Bearer ${account.token}` },
      onOpen: (client) => {
        if (gen !== this.tunnelGen) {
          client.close(1000, 'superseded');
          return;
        }
        this.tunnelClient = client;
        this.tunnelConnected = true;
        this.backoffMs = 1_500;
        this.lastError = undefined;
        const hub = this.proxy.getHub();
        const tc = this.tailcatServe.getStatus();
        const lanIp = detectLanIp();
        this.sendFrame({
          type: 'hello',
          label: this.opts.label ?? os.hostname(),
          platform: process.platform,
          hubOnline: Boolean(hub),
          hubPid: hub?.pid ?? null,
          hubPort: hub?.httpPort ?? null,
          runningCount: 0,
          tailcatLink: tc.link,
          lanUrl: lanIp && this.proxy.port > 0 ? `http://${lanIp}:${this.proxy.port}/` : null,
          caffeinate: this.proxy.getCaffeinateStatus(),
        });
      },
      onMessage: (data) => {
        if (gen !== this.tunnelGen) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
        } catch {
          return;
        }
        this.handleTunnelFrame(msg);
      },
      onUpgradeRejected: (status) => {
        if (gen !== this.tunnelGen) return;
        if (status === 404 || status === 405 || status === 501) {
          // Legacy Host without AGY reverse tunnel; keep embedded proxy & Tailcat serve running without spam.
          this.tunnelUnsupportedAccountId = accountKey;
        }
      },
      onClose: () => {
        if (gen !== this.tunnelGen) return;
        this.tunnelConnected = false;
        this.tunnelClient = null;
        for (const r of this.activeHttpReqs.values()) r.destroy();
        this.activeHttpReqs.clear();
        for (const w of this.activeLocalWs.values()) w.close();
        this.activeLocalWs.clear();
        if (this.tunnelUnsupportedAccountId !== accountKey) {
          this.scheduleReconnect();
        }
      },
      onError: (err) => {
        if (gen !== this.tunnelGen) return;
        this.lastError = err.message;
      },
    });
  }

  private handleTunnelFrame(msg: Record<string, unknown>): void {
    const type = String(msg.type ?? '');
    if (type === 'welcome') {
      const relay = typeof msg.tailcatRelay === 'string' ? msg.tailcatRelay.trim() : '';
      const derpMapURL = typeof msg.tailcatDerpMapUrl === 'string' ? msg.tailcatDerpMapUrl.trim() : '';
      if ((relay || derpMapURL) && this.proxy.url) {
        void this.tailcatServe.start(this.proxy.url, { relay, derpMapURL }).catch(() => undefined);
      }
      return;
    }
    if (type === 'http_req') {
      const reqId = String(msg.reqId ?? '');
      const method = String(msg.method ?? 'GET');
      const reqPath = String(msg.path ?? '/');
      const rawHeaders = (msg.headers && typeof msg.headers === 'object' ? msg.headers : {}) as Record<string, string | string[]>;
      const fwdHeaders: Record<string, string | string[]> = {};
      for (const [k, v] of Object.entries(rawHeaders)) {
        const lower = k.toLowerCase();
        if (
          lower === 'host' ||
          lower === 'connection' ||
          lower === 'keep-alive' ||
          lower === 'transfer-encoding' ||
          lower === 'upgrade' ||
          lower === 'proxy-connection' ||
          lower === 'content-length'
        ) {
          continue;
        }
        fwdHeaders[k] = v;
      }
      fwdHeaders.host = `127.0.0.1:${this.proxy.port}`;
      const bodyBuf = typeof msg.body === 'string' ? Buffer.from(msg.body, 'base64') : undefined;
      if (bodyBuf && bodyBuf.length > 0) {
        fwdHeaders['content-length'] = String(bodyBuf.length);
      }
      if (!this.proxy.port) {
        this.sendFrame({ type: 'http_res_error', reqId, error: 'Embedded AGY proxy not started' });
        return;
      }
      let finished = false;
      const finishEnd = () => {
        if (finished) return;
        finished = true;
        this.activeHttpReqs.delete(reqId);
        this.sendFrame({ type: 'http_res_end', reqId });
      };
      const finishError = (errMsg: string) => {
        if (finished) return;
        finished = true;
        this.activeHttpReqs.delete(reqId);
        this.sendFrame({ type: 'http_res_error', reqId, error: errMsg });
      };
      const pReq = http.request(
        {
          host: '127.0.0.1',
          port: this.proxy.port,
          method,
          path: reqPath,
          headers: fwdHeaders,
        },
        (pRes) => {
          const outHeaders: Record<string, string | string[]> = {};
          for (const [k, v] of Object.entries(pRes.headers)) {
            if (v !== undefined) outHeaders[k] = v;
          }
          this.sendFrame({
            type: 'http_res_start',
            reqId,
            status: pRes.statusCode ?? 200,
            headers: outHeaders,
          });
          pRes.on('data', (chunk: Buffer) => {
            if (!finished) {
              this.sendFrame({ type: 'http_res_chunk', reqId, data: chunk.toString('base64') });
            }
          });
          pRes.on('end', finishEnd);
          pRes.on('close', () => {
            if (!finished) finishEnd();
          });
          pRes.on('error', (err) => finishError(err.message));
        },
      );
      this.activeHttpReqs.set(reqId, pReq);
      pReq.on('error', (err) => finishError(err.message));
      if (bodyBuf && bodyBuf.length > 0) pReq.write(bodyBuf);
      pReq.end();
      return;
    }

    if (type === 'http_abort') {
      const reqId = String(msg.reqId ?? '');
      const r = this.activeHttpReqs.get(reqId);
      if (r) {
        this.activeHttpReqs.delete(reqId);
        r.destroy();
      }
      return;
    }

    if (type === 'ws_open') {
      const wsId = String(msg.wsId ?? '');
      const wsPath = String(msg.path ?? '/');
      if (!this.proxy.port) {
        this.sendFrame({ type: 'ws_close', wsId, code: 1011, reason: 'Embedded proxy offline' });
        return;
      }
      const wsHeaders: Record<string, string> = {};
      if (msg.headers && typeof msg.headers === 'object') {
        for (const [k, v] of Object.entries(msg.headers as Record<string, unknown>)) {
          if (typeof v === 'string' && !/^(host|connection|upgrade|sec-websocket-)/i.test(k)) {
            wsHeaders[k] = v;
          }
        }
      }
      connectRawWebSocket({
        url: `ws://127.0.0.1:${this.proxy.port}${wsPath}`,
        headers: wsHeaders,
        onOpen: (localWs) => {
          this.activeLocalWs.set(wsId, localWs);
          this.sendFrame({ type: 'ws_open', wsId });
        },
        onMessage: (data, isBinary) => {
          this.sendFrame({ type: 'ws_msg', wsId, isBinary, data: data.toString('base64') });
        },
        onClose: (code, reason) => {
          this.activeLocalWs.delete(wsId);
          this.sendFrame({ type: 'ws_close', wsId, code, reason });
        },
        onError: () => {
          this.activeLocalWs.delete(wsId);
          this.sendFrame({ type: 'ws_close', wsId, code: 1011, reason: 'local ws error' });
        },
      });
      return;
    }

    if (type === 'ws_msg') {
      const wsId = String(msg.wsId ?? '');
      const localWs = this.activeLocalWs.get(wsId);
      if (!localWs) return;
      const buf = typeof msg.data === 'string' ? Buffer.from(msg.data, 'base64') : Buffer.alloc(0);
      if (msg.isBinary) localWs.sendBinary(buf);
      else localWs.sendText(buf.toString('utf8'));
      return;
    }

    if (type === 'ws_close') {
      const wsId = String(msg.wsId ?? '');
      const localWs = this.activeLocalWs.get(wsId);
      if (localWs) {
        this.activeLocalWs.delete(wsId);
        localWs.close(typeof msg.code === 'number' ? msg.code : 1000, typeof msg.reason === 'string' ? msg.reason : '');
      }
    }
  }
}

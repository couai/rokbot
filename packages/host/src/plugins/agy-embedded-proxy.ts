import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';

export interface DiscoveredAgyHub {
  pid: number;
  httpPort: number;
  httpsPort?: number;
  csrfToken: string;
  file: string;
  mtimeMs: number;
  command?: string;
}

export interface AgyCaffeinateStatus {
  enabled: boolean;
  pid: number | null;
  since: number | null;
}

export interface AgyLocalPortEntry {
  port: number;
  host: string;
  command: string;
  label: string;
  detail: string;
  url: string;
}

export interface AgyEmbeddedHealth {
  ok: true;
  mode: 'embedded-hub';
  hubOnline: boolean;
  hubPid: number | null;
  hubPort: number | null;
  runningCount: number;
  caffeinate: AgyCaffeinateStatus;
  version: string;
}

const DEFAULT_VERSION = '1.1.0-embedded';
const HUB_CACHE_TTL_MS = 1_500;
const PORTS_CACHE_TTL_MS = 3_000;
const DEFAULT_UPGRADE_CONNECT_TIMEOUT_MS = 10_000;
export const MAX_AGY_EMBEDDED_BUFFER_BYTES = 16 * 1024 * 1024;
const LAN_PRIVATE_RE =
  /^(?:localhost|127(?:\.\d{1,3}){3}|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|[a-z0-9][a-z0-9.-]*\.(?:local|lan))$/i;
const IGNORED_PORT_CMD_RE =
  /^(?:rapportd|ControlCe|ControlCenter|AirPlayXP|mDNSRespo|identitys|sharingd|remotepai|language_|Antigravi|clash-ver|cloudflar|tailcat|limactl|adb|qemu-syst|netsimd|ssh|Google|rokbot-ta|magpie|postgres|redis|mysqld|docker|colima|com\.docke)/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const BRAIN_MIME: Record<string, string> = {
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.opus': 'audio/opus',
  '.webm': 'video/webm',
  '.mp4': 'video/mp4',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.pdf': 'application/pdf',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
};

export function isAllowedLanHost(host: string): boolean {
  const clean = String(host || '').trim().toLowerCase();
  if (!clean) return false;
  return LAN_PRIVATE_RE.test(clean);
}

export function getDefaultDaemonDir(): string {
  const override = process.env.ANTIGRAVITY_DAEMON_DIR?.trim();
  if (override) return override;
  return path.join(os.homedir(), '.gemini', 'antigravity', 'daemon');
}

function getDefaultBrainDir(): string {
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
}): DiscoveredAgyHub | null {
  const daemonDir = opts?.daemonDir?.trim() || getDefaultDaemonDir();
  let names: string[];
  try {
    names = fs.readdirSync(daemonDir).filter((f) => /^hub_.*\.json$/i.test(f));
  } catch {
    return null;
  }
  if (names.length === 0) return null;

  const candidates: DiscoveredAgyHub[] = [];
  for (const name of names) {
    const fullPath = path.join(daemonDir, name);
    try {
      const st = fs.statSync(fullPath);
      if (!st.isFile()) continue;
      const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8')) as Record<string, unknown>;
      const pid = Number(parsed.pid);
      const httpPort = Number(parsed.httpPort);
      const csrfToken = typeof parsed.csrfToken === 'string' ? parsed.csrfToken.trim() : '';
      if (!Number.isInteger(pid) || pid <= 0) continue;
      if (!Number.isInteger(httpPort) || httpPort < 1 || httpPort > 65535) continue;
      if (!csrfToken) continue;
      if (!isPidAlive(pid)) continue;
      const httpsPortRaw = Number(parsed.httpsPort);
      const httpsPort = Number.isInteger(httpsPortRaw) && httpsPortRaw > 0 ? httpsPortRaw : undefined;
      candidates.push({
        pid,
        httpPort,
        httpsPort,
        csrfToken,
        file: fullPath,
        mtimeMs: st.mtimeMs,
      });
    } catch {
      // skip malformed or unreadable hub file
    }
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const checkProc = opts?.verifyDesktopProcess ?? process.platform !== 'win32';
  if (checkProc) {
    for (const c of candidates) {
      const cmd = readProcessCommand(c.pid);
      c.command = cmd;
      if (/Antigravity(?:\.app|[\s/\\_-])/i.test(cmd)) {
        return c;
      }
    }
  }
  return candidates[0] ?? null;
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
  if (!isAllowedLanHost(host)) return null;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return {
    host,
    port,
    hostPort: `${host}:${port}`,
    rest: `${m[2] || '/'}${m[3] || ''}`,
  };
}

function extractPortLabel(command: string, fullCmd?: string): string {
  const s = String(fullCmd || '').trim();
  if (!s) return command;
  const dirMatch = s.match(/\/(?:clients|workspace|work)\/([^/\s]+)/);
  if (dirMatch?.[1]) return dirMatch[1];
  const scriptMatch = s.match(/([^/\s]+)\/[^/\s]+\.(?:ts|tsx|js|mjs|cjs|py|go|rb)(?:\s|$)/i);
  if (scriptMatch?.[1] && !/^(?:bin|lib|src|dist|libexec|node_modules)$/i.test(scriptMatch[1])) {
    return scriptMatch[1];
  }
  return command;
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

function getLangFromCookie(cookieHeader: string | undefined): 'zh' | 'en' {
  const m = String(cookieHeader || '').match(/(?:^|;\s*)agy_lang=(en|zh)\b/);
  return m?.[1] === 'en' ? 'en' : 'zh';
}

function safeRelSegments(rawRel: string): string[] | null {
  const parts = String(rawRel || '').split('/');
  const out: string[] = [];
  for (const raw of parts) {
    if (!raw) continue;
    let seg: string;
    try {
      seg = decodeURIComponent(raw);
    } catch {
      return null;
    }
    if (!seg || seg.includes('\0') || seg === '.' || seg === '..' || seg === '.system_generated') {
      return null;
    }
    if (seg.includes('/') || seg.includes('\\')) return null;
    out.push(seg);
  }
  return out.length ? out : null;
}

function resolveBrainFile(brainDir: string, convId: string, rawRel: string): string | null {
  if (!convId || !UUID_RE.test(convId)) return null;
  const segs = safeRelSegments(rawRel);
  if (!segs) return null;
  const convRoot = path.resolve(brainDir, convId);
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(convRoot);
  } catch {
    return null;
  }
  const candidates = [path.join(convRoot, ...segs), path.join(convRoot, 'scratch', ...segs)];
  for (const cand of candidates) {
    try {
      const st = fs.statSync(cand);
      if (!st.isFile()) continue;
      const realCand = fs.realpathSync(cand);
      if (realCand.startsWith(realRoot + path.sep)) return realCand;
    } catch {
      // try next candidate
    }
  }
  return null;
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const buf = Buffer.from(JSON.stringify(payload), 'utf8');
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
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        req.destroy(new Error('Body too large'));
        reject(new Error('Body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text) as Record<string, unknown>);
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function readCappedHttpResponse(
  proxyRes: http.IncomingMessage,
  proxyReq: http.ClientRequest,
  maxBytes: number,
  onSuccess: (buf: Buffer) => void,
  onError: (err: Error, tooLarge: boolean) => void,
): void {
  let settled = false;
  const fail = (err: Error, tooLarge: boolean) => {
    if (settled) return;
    settled = true;
    proxyRes.destroy();
    proxyReq.destroy();
    onError(err, tooLarge);
  };
  const declared = Number(proxyRes.headers['content-length'] ?? '0');
  if (Number.isFinite(declared) && declared > maxBytes) {
    fail(new Error(`Upstream response exceeded ${maxBytes} bytes`), true);
    return;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  proxyRes.on('data', (c: Buffer) => {
    if (settled) return;
    total += c.length;
    if (total > maxBytes) {
      chunks.length = 0;
      fail(new Error(`Upstream response exceeded ${maxBytes} bytes`), true);
      return;
    }
    chunks.push(c);
  });
  proxyRes.on('end', () => {
    if (settled) return;
    settled = true;
    onSuccess(Buffer.concat(chunks));
  });
  proxyRes.on('error', (err) => {
    fail(err, false);
  });
}

function buildLanShim(hostPort: string): string {
  return `<script>(function(){
  var HP=${JSON.stringify(hostPort)},BASE='/__lan/'+HP;
  var PRIV=/^(localhost|127\\.|192\\.168\\.|10\\.|172\\.(1[6-9]|2\\d|3[01])\\.)/;
  function map(u){try{if(typeof u!=='string'||!u)return null;var abs=new URL(u,location.href);if(abs.origin===location.origin){if(u.charAt(0)==='/'&&u.indexOf(BASE)!==0&&u.indexOf('/__agy_')!==0)return location.origin+BASE+u;return null;}if(/^https?:$/.test(abs.protocol)&&PRIV.test(abs.hostname)){var port=abs.port||(abs.protocol==='https:'?'443':'80');return location.origin+'/__lan/'+encodeURIComponent(abs.hostname+':'+port)+abs.pathname+abs.search;}}catch(e){}return null;}
  var of=window.fetch;if(of)window.fetch=function(input,init){if(typeof input==='string'){var n=map(input);if(n)return of.call(window,n,init);}else if(typeof Request!=='undefined'&&input instanceof Request){var nr=map(input.url);if(nr)return of.call(window,new Request(nr,input),init);}return of.apply(window,arguments);};
  var OX=window.XMLHttpRequest;if(OX&&OX.prototype&&OX.prototype.open){var xo=OX.prototype.open;OX.prototype.open=function(){if(typeof arguments[1]==='string'){var n=map(arguments[1]);if(n)arguments[1]=n;}return xo.apply(this,arguments);};}
  var OW=window.WebSocket;if(OW){var W=function(url,protos){try{var abs=new URL(url,location.href);if(PRIV.test(abs.hostname)||(abs.host===location.host&&abs.pathname.indexOf(BASE)!==0)){var nu=(location.protocol==='https:'?'wss:':'ws:')+'//'+location.host+BASE+abs.pathname+abs.search;return protos?new OW(nu,protos):new OW(nu);}}catch(e){}return protos?new OW(url,protos):new OW(url);};W.prototype=OW.prototype;window.WebSocket=W;}
})();</script>`;
}

export interface AgyEmbeddedProxyOptions {
  host?: string;
  port?: number;
  daemonDir?: string;
  brainDir?: string;
  overridesPath?: string;
  version?: string;
  verifyDesktopProcess?: boolean;
  maxBufferedResponseBytes?: number;
  upgradeConnectTimeoutMs?: number;
  trustedOrigins?: string[];
}

export class AgyEmbeddedProxy {
  private readonly bindHost: string;
  private readonly bindPort: number;
  private readonly daemonDir?: string;
  private readonly brainDir: string;
  private readonly overridesPath?: string;
  private readonly version: string;
  private readonly verifyDesktopProcess?: boolean;
  private readonly maxBufferedResponseBytes: number;
  private readonly upgradeConnectTimeoutMs: number;
  private readonly trustedOrigins: Set<string>;

  private server: http.Server | null = null;
  private actualPort = 0;
  private startPromise: Promise<string> | null = null;
  private hubCache: { ts: number; hub: DiscoveredAgyHub | null } = { ts: 0, hub: null };
  private portsCache: { ts: number; ports: AgyLocalPortEntry[] } = { ts: 0, ports: [] };
  private overridesCache: { mtimeMs: number; map: Record<string, string> } = { mtimeMs: -1, map: {} };
  private i18nCache: { key: string; enBuf: Buffer | null; zhBase: Record<string, { message?: string }> | null; enObj: Record<string, { message?: string }> | null; zhMergedBuf: Buffer | null; overridesMtime: number } = {
    key: '',
    enBuf: null,
    zhBase: null,
    enObj: null,
    zhMergedBuf: null,
    overridesMtime: -1,
  };
  private caffeinateProc: ChildProcess | null = null;
  private caffeinateSince: number | null = null;
  private sseClients = new Set<http.ServerResponse>();

  constructor(opts: AgyEmbeddedProxyOptions = {}) {
    this.bindHost = opts.host ?? '127.0.0.1';
    this.bindPort = opts.port ?? 0;
    this.daemonDir = opts.daemonDir;
    this.brainDir = opts.brainDir ?? getDefaultBrainDir();
    this.overridesPath = opts.overridesPath;
    this.version = opts.version ?? DEFAULT_VERSION;
    this.verifyDesktopProcess = opts.verifyDesktopProcess;
    this.maxBufferedResponseBytes = opts.maxBufferedResponseBytes ?? MAX_AGY_EMBEDDED_BUFFER_BYTES;
    this.upgradeConnectTimeoutMs = Math.max(50, opts.upgradeConnectTimeoutMs ?? DEFAULT_UPGRADE_CONNECT_TIMEOUT_MS);
    this.trustedOrigins = new Set(
      (opts.trustedOrigins ?? []).map((o) => o.trim().replace(/\/+$/, '')).filter(Boolean),
    );
  }

  get port(): number {
    return this.actualPort;
  }

  get url(): string | null {
    if (!this.server || this.actualPort <= 0) return null;
    const host = this.bindHost === '0.0.0.0' || this.bindHost === '::' ? '127.0.0.1' : this.bindHost;
    return `http://${host}:${this.actualPort}`;
  }

  invalidateHubCache(): void {
    this.hubCache = { ts: 0, hub: null };
  }

  getHub(): DiscoveredAgyHub | null {
    const now = Date.now();
    if (now - this.hubCache.ts < HUB_CACHE_TTL_MS) {
      return this.hubCache.hub;
    }
    const hub = discoverAntigravityHub({
      daemonDir: this.daemonDir,
      verifyDesktopProcess: this.verifyDesktopProcess,
    });
    this.hubCache = { ts: now, hub };
    return hub;
  }

  getCaffeinateStatus(): AgyCaffeinateStatus {
    const enabled = Boolean(this.caffeinateProc && this.caffeinateProc.exitCode === null && !this.caffeinateProc.killed);
    return {
      enabled,
      pid: enabled ? (this.caffeinateProc?.pid ?? null) : null,
      since: enabled ? this.caffeinateSince : null,
    };
  }

  setCaffeinate(enabled: boolean): AgyCaffeinateStatus {
    if (!enabled) {
      if (this.caffeinateProc) {
        try {
          this.caffeinateProc.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
      this.caffeinateProc = null;
      this.caffeinateSince = null;
      return this.getCaffeinateStatus();
    }
    if (process.platform !== 'darwin') {
      return this.getCaffeinateStatus();
    }
    if (!this.getCaffeinateStatus().enabled) {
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
        proc.on('error', () => {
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

  getHealth(): AgyEmbeddedHealth {
    const hub = this.getHub();
    return {
      ok: true,
      mode: 'embedded-hub',
      hubOnline: Boolean(hub),
      hubPid: hub?.pid ?? null,
      hubPort: hub?.httpPort ?? null,
      runningCount: 0,
      caffeinate: this.getCaffeinateStatus(),
      version: this.version,
    };
  }

  async discoverLocalPorts(): Promise<AgyLocalPortEntry[]> {
    const now = Date.now();
    if (now - this.portsCache.ts < PORTS_CACHE_TTL_MS && this.portsCache.ports.length > 0) {
      return this.portsCache.ports;
    }
    const hub = this.getHub();
    const skip = new Set<number>();
    if (this.actualPort > 0) skip.add(this.actualPort);
    if (hub?.httpPort) skip.add(hub.httpPort);
    if (hub?.httpsPort) skip.add(hub.httpsPort);

    if (process.platform === 'win32') {
      return [];
    }

    const ports = await new Promise<AgyLocalPortEntry[]>((resolve) => {
      execFile('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN'], { timeout: 2_000 }, (err, stdout) => {
        if (err && !stdout) {
          resolve([]);
          return;
        }
        const byPort = new Map<number, { port: number; pid: string; command: string }>();
        const lines = String(stdout || '').split('\n').slice(1);
        for (const line of lines) {
          const parts = line.trim().split(/\s+/);
          if (parts.length < 9) continue;
          const command = parts[0]!;
          const pid = parts[1]!;
          if (IGNORED_PORT_CMD_RE.test(command)) continue;
          const pm = parts[8]!.match(/:(\d+)$/);
          if (!pm?.[1]) continue;
          const port = Number(pm[1]);
          if (!Number.isInteger(port) || port < 1 || port > 65535 || skip.has(port)) continue;
          if (!byPort.has(port)) {
            byPort.set(port, { port, pid, command });
          }
        }
        const entries = Array.from(byPort.values()).sort((a, b) => a.port - b.port);
        const pids = Array.from(new Set(entries.map((e) => e.pid)));
        if (pids.length === 0) {
          resolve([]);
          return;
        }
        execFile('ps', ['-p', pids.join(','), '-o', 'pid=,command='], { timeout: 2_000 }, (psErr, psOut) => {
          const cmdMap = new Map<string, string>();
          if (!psErr && psOut) {
            for (const pl of String(psOut).split('\n')) {
              const pm = pl.trim().match(/^(\d+)\s+(.*)$/);
              if (pm?.[1] && pm[2]) cmdMap.set(pm[1], pm[2].trim());
            }
          }
          resolve(
            entries.map((e) => {
              const full = cmdMap.get(e.pid);
              const cleaned = full ? full.replace(/\s+/g, ' ') : e.command;
              return {
                port: e.port,
                host: '127.0.0.1',
                command: e.command,
                label: extractPortLabel(e.command, cleaned),
                detail: cleaned.length > 60 ? `${cleaned.slice(0, 57)}…` : cleaned,
                url: `/__lan/127.0.0.1:${e.port}/`,
              };
            }),
          );
        });
      });
    });

    this.portsCache = { ts: Date.now(), ports };
    return ports;
  }

  async start(): Promise<string> {
    if (this.url) return this.url;
    if (this.startPromise) return this.startPromise;

    this.startPromise = new Promise<string>((resolve, reject) => {
      const server = http.createServer((req, res) => {
        void this.handleHttp(req, res);
      });
      server.on('upgrade', (req, socket, head) => {
        this.handleUpgrade(req, socket, head);
      });
      server.once('error', (err) => {
        this.startPromise = null;
        reject(err);
      });
      server.listen(this.bindPort, this.bindHost, () => {
        this.server = server;
        const addr = server.address();
        this.actualPort = typeof addr === 'object' && addr ? addr.port : this.bindPort;
        this.startPromise = null;
        resolve(this.url!);
      });
    });
    return this.startPromise;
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
    this.startPromise = null;
    if (!srv) return;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
      setTimeout(resolve, 1_500).unref?.();
    });
  }

  broadcastEvent(event: string, data: Record<string, unknown>): void {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of this.sseClients) {
      try {
        res.write(frame);
      } catch {
        this.sseClients.delete(res);
      }
    }
  }

  private loadZhOverrides(): { mtimeMs: number; map: Record<string, string> } {
    if (!this.overridesPath) return { mtimeMs: -1, map: {} };
    try {
      const st = fs.statSync(this.overridesPath);
      if (st.mtimeMs !== this.overridesCache.mtimeMs) {
        this.overridesCache = {
          mtimeMs: st.mtimeMs,
          map: JSON.parse(fs.readFileSync(this.overridesPath, 'utf8')) as Record<string, string>,
        };
      }
    } catch {
      // ignore missing overrides
    }
    return this.overridesCache;
  }

  private fetchHubBuffer(hub: DiscoveredAgyHub, urlPath: string): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const r = http.request(
        {
          host: '127.0.0.1',
          port: hub.httpPort,
          method: 'GET',
          path: urlPath,
          headers: {
            host: `127.0.0.1:${hub.httpPort}`,
            'x-codeium-csrf-token': hub.csrfToken,
            'accept-encoding': 'identity',
          },
          timeout: 4_000,
        },
        (pr) => {
          if (pr.statusCode !== 200) {
            pr.resume();
            reject(new Error(`hub ${urlPath} returned HTTP ${pr.statusCode}`));
            return;
          }
          readCappedHttpResponse(
            pr,
            r,
            this.maxBufferedResponseBytes,
            (buf) => resolve(buf),
            (err) => reject(err),
          );
        },
      );
      r.on('timeout', () => r.destroy(new Error('hub timeout')));
      r.on('error', reject);
      r.end();
    });
  }

  private async serveI18n(req: http.IncomingMessage, res: http.ServerResponse, hub: DiscoveredAgyHub): Promise<void> {
    const lang = getLangFromCookie(req.headers.cookie);
    const vQuery = new URL(req.url || '/', 'http://127.0.0.1').searchParams.get('v') || '';
    const key = `${hub.httpPort}:${vQuery}`;
    const ov = this.loadZhOverrides();
    if (this.i18nCache.key !== key || !this.i18nCache.enBuf || !this.i18nCache.zhBase) {
      const qs = vQuery ? `?v=${encodeURIComponent(vQuery)}` : '';
      const [enBuf, zhBuf] = await Promise.all([
        this.fetchHubBuffer(hub, `/i18n/en.json${qs}`),
        this.fetchHubBuffer(hub, `/i18n/zh-CN.json${qs}`),
      ]);
      this.i18nCache = {
        key,
        enBuf,
        enObj: JSON.parse(enBuf.toString('utf8')) as Record<string, { message?: string }>,
        zhBase: JSON.parse(zhBuf.toString('utf8')) as Record<string, { message?: string }>,
        zhMergedBuf: null,
        overridesMtime: -1,
      };
    }
    let body: Buffer;
    if (lang === 'en') {
      body = this.i18nCache.enBuf!;
    } else {
      if (!this.i18nCache.zhMergedBuf || this.i18nCache.overridesMtime !== ov.mtimeMs) {
        const merged: Record<string, { message?: string }> = {};
        const enObj = this.i18nCache.enObj!;
        const zhBase = this.i18nCache.zhBase!;
        for (const [id, ev] of Object.entries(enObj)) {
          const zv = zhBase[id];
          if ((!zv || zv.message === ev.message) && ev.message && Object.prototype.hasOwnProperty.call(ov.map, ev.message)) {
            merged[id] = { ...ev, message: ov.map[ev.message] };
          } else {
            merged[id] = zv || ev;
          }
        }
        for (const [id, zv] of Object.entries(zhBase)) {
          if (!(id in merged)) merged[id] = zv;
        }
        this.i18nCache.zhMergedBuf = Buffer.from(JSON.stringify(merged), 'utf8');
        this.i18nCache.overridesMtime = ov.mtimeMs;
      }
      body = this.i18nCache.zhMergedBuf;
    }
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': String(body.length),
    });
    res.end(body);
  }

  private renderOfflineHtml(): string {
    const caff = this.getCaffeinateStatus();
    return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>反重力远程 · 等待桌面端</title>
<style>
  :root{color-scheme:light dark}
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;background:#f5f5f7;color:#111827;font:14px/1.6 -apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif}
  .card{width:100%;max-width:380px;background:#fff;border:1px solid rgba(0,0,0,.08);border-radius:20px;padding:28px 24px;text-align:center;box-shadow:0 8px 30px rgba(0,0,0,.06)}
  h1{margin:0 0 8px;font-size:18px}
  p{margin:0 0 18px;font-size:13px;opacity:.75}
  .actions{display:flex;flex-direction:column;gap:10px}
  button{border:none;border-radius:12px;padding:10px 16px;font:600 14px inherit;cursor:pointer}
  .primary{background:#111827;color:#fff}
  .secondary{background:rgba(127,127,127,.14);color:inherit}
  @media (prefers-color-scheme:dark){body{background:#0f1115;color:#e5e7eb}.card{background:#181b22;border-color:rgba(255,255,255,.1)}.primary{background:#f5f5f7;color:#111}}
</style>
</head>
<body>
<div class="card">
  <h1>等待 Antigravity 桌面端启动</h1>
  <p>RokBot 已自动开启反重力托管代理，检测到本机 Antigravity 端口后将自动进入。</p>
  <div class="actions">
    <button class="primary" onclick="location.reload()">立即重新检测</button>
    <button class="secondary" id="caffBtn">${caff.enabled ? '关闭防休眠（已开启）' : '开启 Mac 防休眠'}</button>
  </div>
</div>
<script>
(function(){
  var btn=document.getElementById('caffBtn');
  var on=${caff.enabled ? 'true' : 'false'};
  setInterval(function(){
    fetch('/__agy_health',{cache:'no-store'}).then(function(r){return r.json()}).then(function(j){
      if(j&&j.hubOnline)location.reload();
    }).catch(function(){});
  },3000);
  if(btn)btn.addEventListener('click',function(){
    fetch('/__agy_caffeinate',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({enabled:!on})})
      .then(function(r){return r.json()}).then(function(j){on=!!j.enabled;btn.textContent=on?'关闭防休眠（已开启）':'开启 Mac 防休眠';}).catch(function(){});
  });
})();
</script>
</body>
</html>`;
  }

  private validateLocalRequestHeaders(
    req: http.IncomingMessage,
    opts?: { allowCrossPortLoopbackOrigin?: boolean },
  ): string | null {
    const rawHost = req.headers.host;
    if (Array.isArray(rawHost)) {
      return 'Forbidden Host header';
    }
    const hostHdr = typeof rawHost === 'string' ? rawHost.trim() : '';
    if (hostHdr) {
      const hm = hostHdr.match(/^(127\.0\.0\.1|localhost|\[::1\])(?::(\d+))?$/i);
      if (!hm) {
        return 'Forbidden Host header';
      }
      if (hm[2] && this.actualPort > 0 && Number(hm[2]) !== this.actualPort) {
        return 'Forbidden Host header';
      }
    }
    const rawOrigin = req.headers.origin;
    if (Array.isArray(rawOrigin)) {
      return 'Forbidden Origin header';
    }
    const originHdr = typeof rawOrigin === 'string' ? rawOrigin.trim() : '';
    if (!originHdr) return null;
    if (originHdr === 'null') {
      return 'Forbidden Origin header';
    }
    if (
      originHdr.startsWith('file://') ||
      originHdr.startsWith('app://') ||
      originHdr.startsWith('rokbot-app://') ||
      originHdr.startsWith('capacitor://')
    ) {
      return null;
    }
    try {
      const parsedOrigin = new URL(originHdr);
      if (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') {
        return 'Forbidden Origin header';
      }
      if (this.trustedOrigins.has(parsedOrigin.origin)) {
        return null;
      }
      const h = parsedOrigin.hostname.toLowerCase();
      if (h !== '127.0.0.1' && h !== 'localhost' && h !== '::1' && h !== '[::1]') {
        return 'Forbidden cross-origin request';
      }
      if (!opts?.allowCrossPortLoopbackOrigin && this.actualPort > 0) {
        const originPort = Number(parsedOrigin.port || (parsedOrigin.protocol === 'https:' ? 443 : 80));
        if (originPort !== this.actualPort) {
          return 'Forbidden cross-origin request';
        }
      }
    } catch {
      return 'Forbidden Origin header';
    }
    return null;
  }

  private pipeReadStreamToResponse(stream: fs.ReadStream, res: http.ServerResponse): void {
    const destroyStream = () => {
      if (!stream.destroyed) stream.destroy();
    };
    stream.on('error', (err) => {
      destroyStream();
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(err.message);
      } else if (!res.writableEnded) {
        res.destroy(err);
      }
    });
    res.on('close', () => {
      if (!res.writableEnded) destroyStream();
    });
    res.on('error', destroyStream);
    stream.pipe(res);
  }

  private serveBrainFile(req: http.IncomingMessage, res: http.ServerResponse, filePath: string): void {
    const cors = {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, HEAD, OPTIONS',
      'access-control-allow-headers': 'Range, Content-Type',
      'cross-origin-resource-policy': 'cross-origin',
    };
    let st: fs.Stats;
    try {
      st = fs.statSync(filePath);
    } catch {
      res.writeHead(404, cors);
      res.end('not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const mime = BRAIN_MIME[ext] || 'application/octet-stream';
    const size = st.size;
    const baseHeaders = { ...cors, 'content-type': mime, 'accept-ranges': 'bytes', 'cache-control': 'public, max-age=60' };
    const rangeHeader = req.headers.range;
    if (rangeHeader) {
      const m = String(rangeHeader).match(/^bytes=(\d*)-(\d*)$/i);
      if (!m) {
        res.writeHead(416, { ...baseHeaders, 'content-range': `bytes */${size}` });
        res.end();
        return;
      }
      const start = m[1] === '' ? Math.max(0, size - Number(m[2])) : Number(m[1]);
      const end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) {
        res.writeHead(416, { ...baseHeaders, 'content-range': `bytes */${size}` });
        res.end();
        return;
      }
      res.writeHead(206, {
        ...baseHeaders,
        'content-range': `bytes ${start}-${end}/${size}`,
        'content-length': String(end - start + 1),
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      this.pipeReadStreamToResponse(fs.createReadStream(filePath, { start, end }), res);
      return;
    }
    res.writeHead(200, { ...baseHeaders, 'content-length': String(size) });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    this.pipeReadStreamToResponse(fs.createReadStream(filePath), res);
  }

  private proxyLanHttp(req: http.IncomingMessage, res: http.ServerResponse, lan: { host: string; port: number; hostPort: string; rest: string }): void {
    const headers: Record<string, string | string[] | undefined> = { ...req.headers };
    headers.host = lan.hostPort;
    delete headers.origin;
    delete headers.referer;
    delete headers['x-codeium-csrf-token'];
    delete headers['authorization'];
    delete headers['cookie'];
    headers['accept-encoding'] = 'identity';
    let upstreamRes: http.IncomingMessage | null = null;
    let cleanedUp = false;
    const cleanupUpstream = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (upstreamRes && !upstreamRes.destroyed) upstreamRes.destroy();
      if (!proxyReq.destroyed) proxyReq.destroy();
    };
    const proxyReq = http.request(
      {
        host: lan.host,
        port: lan.port,
        method: req.method,
        path: lan.rest,
        headers,
        timeout: 15_000,
      },
      (proxyRes) => {
        upstreamRes = proxyRes;
        const ct = String(proxyRes.headers['content-type'] ?? '').toLowerCase();
        const outHeaders: Record<string, string | string[] | undefined> = { ...proxyRes.headers };
        delete outHeaders['content-security-policy'];
        delete outHeaders['x-frame-options'];
        if (typeof outHeaders.location === 'string') {
          const loc = outHeaders.location;
          const abs = `http://${lan.hostPort}`;
          if (loc.startsWith(abs)) outHeaders.location = `/__lan/${lan.hostPort}${loc.slice(abs.length)}`;
          else if (loc.startsWith('/') && !loc.startsWith('//') && !loc.startsWith('/__lan/')) {
            outHeaders.location = `/__lan/${lan.hostPort}${loc}`;
          }
        }
        if (ct.includes('text/html')) {
          readCappedHttpResponse(
            proxyRes,
            proxyReq,
            this.maxBufferedResponseBytes,
            (rawBuf) => {
              const pref = `/__lan/${lan.hostPort}/`;
              let body = rawBuf.toString('utf8');
              body = body.replace(
                /(\b(?:src|href|action|poster|data-src)\s*=\s*)(["'])\/(?!\/|__lan\/)([^"']*)\2/gi,
                (_m, a: string, q: string, rest: string) => `${a}${q}${pref}${rest}${q}`,
              );
              const shim = buildLanShim(lan.hostPort);
              const hi = body.search(/<head[^>]*>/i);
              body = hi >= 0 ? body.slice(0, body.indexOf('>', hi) + 1) + shim + body.slice(body.indexOf('>', hi) + 1) : shim + body;
              const buf = Buffer.from(body, 'utf8');
              outHeaders['content-length'] = String(buf.length);
              delete outHeaders['transfer-encoding'];
              delete outHeaders['content-encoding'];
              if (!res.headersSent) {
                res.writeHead(proxyRes.statusCode ?? 200, outHeaders as http.OutgoingHttpHeaders);
              }
              res.end(buf);
            },
            (err) => {
              if (!res.headersSent) {
                sendJson(res, 502, { ok: false, error: err.message });
              } else if (!res.writableEnded) {
                res.end();
              }
            },
          );
          return;
        }
        res.writeHead(proxyRes.statusCode ?? 200, outHeaders as http.OutgoingHttpHeaders);
        proxyRes.on('error', (err) => {
          cleanupUpstream();
          if (!res.writableEnded) res.destroy(err);
        });
        proxyRes.pipe(res);
      },
    );
    proxyReq.on('timeout', () => {
      proxyReq.destroy(new Error('LAN upstream timeout'));
    });
    proxyReq.on('error', (err) => {
      cleanupUpstream();
      if (!res.headersSent) {
        sendJson(res, 502, { ok: false, error: err.message });
      } else if (!res.writableEnded) {
        res.destroy(err);
      }
    });
    res.on('close', () => {
      if (!res.writableEnded) cleanupUpstream();
    });
    res.on('error', cleanupUpstream);
    req.on('error', cleanupUpstream);
    req.pipe(proxyReq);
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const rawUrl = req.url || '/';
    const staticPath = rawUrl.split('?')[0] || '/';
    const headerErr = this.validateLocalRequestHeaders(req, {
      allowCrossPortLoopbackOrigin: staticPath === '/__agy_health',
    });
    if (headerErr) {
      sendJson(res, 403, { ok: false, error: headerErr });
      return;
    }

    if (staticPath === '/__agy_health') {
      sendJson(res, 200, this.getHealth());
      return;
    }
    if (staticPath === '/__agy_caffeinate') {
      if (req.method === 'GET') {
        sendJson(res, 200, this.getCaffeinateStatus());
        return;
      }
      if (req.method === 'POST') {
        try {
          const body = await readJsonBody(req);
          sendJson(res, 200, this.setCaffeinate(Boolean(body.enabled)));
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }
      sendJson(res, 405, { error: 'Method not allowed' });
      return;
    }
    if (staticPath === '/__agy_lan/ports') {
      const ports = await this.discoverLocalPorts();
      sendJson(res, 200, { ports });
      return;
    }
    if (staticPath === '/__agy_push/test' && req.method === 'POST') {
      this.broadcastEvent('task_done', { id: 'test', title: '反重力远程测试通知', elapsedSec: 1 });
      sendJson(res, 200, { ok: true, mode: 'embedded-sse' });
      return;
    }
    if (staticPath === '/__agy_events') {
      const hub = this.getHub();
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      res.write(`event: hello\ndata: ${JSON.stringify({ v: this.version, hubOnline: Boolean(hub), hubPid: hub?.pid ?? null, hubPort: hub?.httpPort ?? null })}\n\n`);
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
      this.proxyLanHttp(req, res, lan);
      return;
    }

    const brainMatch = staticPath.match(/^\/__agy_brain\/([^/]+)\/(.+)$/);
    if (brainMatch?.[1] && brainMatch[2]) {
      const resolved = resolveBrainFile(this.brainDir, brainMatch[1], brainMatch[2]);
      if (!resolved) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('not found');
        return;
      }
      this.serveBrainFile(req, res, resolved);
      return;
    }

    const hub = this.getHub();
    if (!hub) {
      if (String(req.headers.accept ?? '').includes('text/html')) {
        const html = Buffer.from(this.renderOfflineHtml(), 'utf8');
        res.writeHead(503, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'content-length': String(html.length),
        });
        res.end(html);
      } else {
        res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        res.end('antigravity hub not found');
      }
      return;
    }

    if (staticPath === '/i18n/en.json' || staticPath === '/i18n/zh-CN.json') {
      try {
        await this.serveI18n(req, res, hub);
      } catch (err) {
        if (!res.headersSent) sendJson(res, 502, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    const reqLang = getLangFromCookie(req.headers.cookie);
    const headers = rewriteHubHeaders(req.headers, hub);
    let hubRes: http.IncomingMessage | null = null;
    let hubCleaned = false;
    const cleanupHub = () => {
      if (hubCleaned) return;
      hubCleaned = true;
      if (hubRes && !hubRes.destroyed) hubRes.destroy();
      if (!proxyReq.destroyed) proxyReq.destroy();
    };
    const proxyReq = http.request(
      {
        host: '127.0.0.1',
        port: hub.httpPort,
        method: req.method,
        path: rawUrl,
        headers,
      },
      (proxyRes) => {
        hubRes = proxyRes;
        const ct = String(proxyRes.headers['content-type'] ?? '').toLowerCase();
        const outHeaders: Record<string, string | string[] | undefined> = { ...proxyRes.headers };
        delete outHeaders['content-security-policy'];
        delete outHeaders['content-security-policy-report-only'];
        delete outHeaders['strict-transport-security'];
        delete outHeaders['x-frame-options'];
        if (ct.includes('text/html')) {
          readCappedHttpResponse(
            proxyRes,
            proxyReq,
            this.maxBufferedResponseBytes,
            (rawBuf) => {
              let body = rawBuf.toString('utf8');
              body = body.replace(/"csrfToken"\s*:\s*"[^"]*"/, `"csrfToken":"${hub.csrfToken}"`);
              if (reqLang === 'zh') {
                body = body.replace(/<html\s+lang=["']en["']/i, '<html lang="zh-CN"');
              }
              const buf = Buffer.from(body, 'utf8');
              outHeaders['content-length'] = String(buf.length);
              outHeaders['cache-control'] = 'no-store';
              delete outHeaders['transfer-encoding'];
              delete outHeaders['content-encoding'];
              if (!res.headersSent) {
                res.writeHead(proxyRes.statusCode ?? 200, outHeaders as http.OutgoingHttpHeaders);
              }
              res.end(buf);
            },
            (err) => {
              if (!res.headersSent) {
                res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
                res.end(`proxy error: ${err.message}`);
              } else if (!res.writableEnded) {
                res.end();
              }
            },
          );
          return;
        }
        if (
          ct.includes('text/event-stream') ||
          ct.includes('application/connect+') ||
          ct.includes('application/grpc') ||
          ct.includes('application/x-ndjson')
        ) {
          outHeaders['cache-control'] = 'no-cache, no-transform';
          outHeaders['x-accel-buffering'] = 'no';
          delete outHeaders['content-length'];
          res.setTimeout?.(0);
          res.writeHead(proxyRes.statusCode ?? 200, outHeaders as http.OutgoingHttpHeaders);
          res.flushHeaders?.();
        } else {
          res.writeHead(proxyRes.statusCode ?? 200, outHeaders as http.OutgoingHttpHeaders);
        }
        proxyRes.on('error', (err) => {
          cleanupHub();
          if (!res.writableEnded) res.destroy(err);
        });
        proxyRes.pipe(res);
      },
    );
    proxyReq.on('error', (err) => {
      this.invalidateHubCache();
      cleanupHub();
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(`proxy error: ${err.message}`);
      } else if (!res.writableEnded) {
        res.destroy(err);
      }
    });
    res.on('close', () => {
      if (!res.writableEnded) cleanupHub();
    });
    res.on('error', cleanupHub);
    req.on('error', cleanupHub);
    req.pipe(proxyReq);
  }

  private bridgeUpgrade(
    req: http.IncomingMessage,
    socket: Duplex,
    head: Buffer,
    targetHost: string,
    targetPort: number,
    targetPath: string,
    headers: Record<string, string | string[] | undefined>,
    onBackendError?: () => void,
  ): void {
    let connected = false;
    let cleaned = false;
    let closeGraceTimer: ReturnType<typeof setTimeout> | null = null;
    let connectTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanupBoth = () => {
      if (cleaned) return;
      cleaned = true;
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      if (closeGraceTimer) {
        clearTimeout(closeGraceTimer);
        closeGraceTimer = null;
      }
      if (!backend.destroyed) backend.destroy();
      if (!socket.destroyed) socket.destroy();
    };

    const backend = net.connect(targetPort, targetHost, () => {
      if (cleaned || socket.destroyed) {
        cleanupBoth();
        return;
      }
      connected = true;
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      let raw = `${req.method || 'GET'} ${targetPath} HTTP/1.1\r\n`;
      for (const [k, v] of Object.entries(headers)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) {
          for (const item of v) raw += `${k}: ${item}\r\n`;
        } else {
          raw += `${k}: ${v}\r\n`;
        }
      }
      raw += '\r\n';
      backend.write(raw);
      if (head?.length) backend.write(head);
      backend.pipe(socket);
      socket.pipe(backend);
    });

    connectTimer = setTimeout(() => {
      connectTimer = null;
      if (cleaned || connected) return;
      onBackendError?.();
      if (!backend.destroyed) backend.destroy(new Error('Upgrade connect timeout'));
      if (!socket.destroyed) {
        try {
          socket.write('HTTP/1.1 504 Gateway Timeout\r\nConnection: close\r\n\r\n');
        } catch {
          // ignore
        }
        socket.destroy();
      }
      cleaned = true;
    }, this.upgradeConnectTimeoutMs);
    connectTimer.unref?.();

    backend.on('error', () => {
      onBackendError?.();
      if (!connected && !socket.destroyed && !cleaned) {
        try {
          socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
        } catch {
          // ignore
        }
      }
      cleanupBoth();
    });
    backend.on('close', () => {
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      if (cleaned || socket.destroyed) return;
      if (!connected || socket.writableLength === 0) {
        cleanupBoth();
        return;
      }
      if (!socket.writableEnded) {
        try {
          socket.end();
        } catch {
          cleanupBoth();
          return;
        }
      }
      closeGraceTimer = setTimeout(cleanupBoth, 500);
      closeGraceTimer.unref?.();
    });
    socket.on('error', cleanupBoth);
    socket.on('close', cleanupBoth);
  }

  private handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    const headerErr = this.validateLocalRequestHeaders(req);
    if (headerErr) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const rawUrl = req.url || '/';
    if (rawUrl.startsWith('/__lan/')) {
      const lan = parseLanTarget(rawUrl);
      if (!lan) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      const headers: Record<string, string | string[] | undefined> = { ...req.headers };
      headers.host = lan.hostPort;
      headers.origin = `http://${lan.hostPort}`;
      delete headers['x-codeium-csrf-token'];
      delete headers['authorization'];
      delete headers['cookie'];
      this.bridgeUpgrade(req, socket, head, lan.host, lan.port, lan.rest, headers);
      return;
    }

    const hub = this.getHub();
    if (!hub) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const headers = rewriteHubHeaders(req.headers, hub);
    this.bridgeUpgrade(req, socket, head, '127.0.0.1', hub.httpPort, rawUrl, headers, () => {
      this.invalidateHubCache();
    });
  }
}

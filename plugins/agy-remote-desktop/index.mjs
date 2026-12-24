import { execFile, execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const VERSION = '1.1.0';
const LAN_PRIVATE_RE =
  /^(?:localhost|127(?:\.\d{1,3}){3}|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|[a-z0-9][a-z0-9.-]*\.(?:local|lan))$/i;
const IGNORED_PORT_CMD_RE =
  /^(?:rapportd|ControlCe|ControlCenter|AirPlayXP|mDNSRespo|identitys|sharingd|remotepai|language_|Antigravi|clash-ver|cloudflar|tailcat|limactl|adb|qemu-syst|netsimd|ssh|Google|rokbot-ta|magpie|postgres|redis|mysqld|docker|colima|com\.docke)/i;

function getDaemonDir() {
  return process.env.ANTIGRAVITY_DAEMON_DIR?.trim() || path.join(os.homedir(), '.gemini', 'antigravity', 'daemon');
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function readProcessCommand(pid) {
  if (process.platform === 'win32') return '';
  try {
    return execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 1000 }).trim();
  } catch {
    return '';
  }
}

function discoverAntigravityHub() {
  const dir = getDaemonDir();
  let files = [];
  try {
    files = fsSync.readdirSync(dir).filter((f) => /^hub_.*\.json$/i.test(f));
  } catch {
    return null;
  }
  const candidates = [];
  for (const f of files) {
    const full = path.join(dir, f);
    try {
      const st = fsSync.statSync(full);
      if (!st.isFile()) continue;
      const j = JSON.parse(fsSync.readFileSync(full, 'utf8'));
      const pid = Number(j.pid);
      const httpPort = Number(j.httpPort);
      const csrfToken = typeof j.csrfToken === 'string' ? j.csrfToken.trim() : '';
      if (!Number.isInteger(pid) || pid <= 0) continue;
      if (!Number.isInteger(httpPort) || httpPort < 1 || httpPort > 65535) continue;
      if (!csrfToken || !isPidAlive(pid)) continue;
      candidates.push({
        pid,
        httpPort,
        httpsPort: Number(j.httpsPort) > 0 ? Number(j.httpsPort) : undefined,
        csrfToken,
        mtimeMs: st.mtimeMs,
      });
    } catch {}
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (process.platform !== 'win32') {
    for (const c of candidates) {
      if (/Antigravity(?:\.app|[\s/\\_-])/i.test(readProcessCommand(c.pid))) return c;
    }
  }
  return candidates[0];
}

function detectLanIp() {
  try {
    const ifaces = os.networkInterfaces();
    for (const entries of Object.values(ifaces)) {
      for (const info of entries ?? []) {
        if (!info || info.internal || info.family !== 'IPv4') continue;
        if (/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(info.address)) return info.address;
      }
    }
  } catch {}
  return null;
}

function parseLanTarget(reqUrl) {
  const m = String(reqUrl || '').match(/^\/__lan\/([^/?#]+)(\/[^?#]*)?(\?[^#]*)?/);
  if (!m?.[1]) return null;
  let target;
  try {
    target = decodeURIComponent(m[1]);
  } catch {
    return null;
  }
  const tm = target.match(/^([^:]+):(\d{1,5})$/);
  if (!tm?.[1] || !tm?.[2]) return null;
  const host = tm[1];
  const port = Number(tm[2]);
  if (!LAN_PRIVATE_RE.test(host) || port < 1 || port > 65535) return null;
  return { host, port, hostPort: `${host}:${port}`, rest: `${m[2] || '/'}${m[3] || ''}` };
}

function rewriteHubHeaders(headers, hub) {
  const out = { ...headers };
  out.host = `127.0.0.1:${hub.httpPort}`;
  if (out.origin) out.origin = `http://127.0.0.1:${hub.httpPort}`;
  if (out.referer) out.referer = `http://127.0.0.1:${hub.httpPort}/`;
  out['x-codeium-csrf-token'] = hub.csrfToken;
  out['accept-encoding'] = 'identity';
  delete out['x-forwarded-host'];
  delete out['x-forwarded-proto'];
  delete out.authorization;
  return out;
}

function sendJson(res, status, data) {
  const buf = Buffer.from(JSON.stringify(data), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': String(buf.length),
  });
  res.end(buf);
}

function locateTailcatBin() {
  const binName = process.platform === 'win32' ? 'rokbot-tailcat.exe' : 'rokbot-tailcat';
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
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      const abs = path.resolve(c);
      const st = fsSync.statSync(abs);
      if (st.isFile() && st.size > 0) return abs;
    } catch {}
  }
  return null;
}

function encodeWsFrame(opcode, payload) {
  const mask = crypto.randomBytes(4);
  let header;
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
  for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i & 3];
  return Buffer.concat([header, masked]);
}

function connectRawWs(opts) {
  const u = new URL(opts.url);
  const isTls = u.protocol === 'wss:' || u.protocol === 'https:';
  const mod = isTls ? https : http;
  const key = crypto.randomBytes(16).toString('base64');
  let sock = null;
  let open = false;
  let closed = false;
  const finish = (code, reason) => {
    if (closed) return;
    closed = true;
    open = false;
    opts.onClose?.(code, reason);
  };
  const client = {
    get isOpen() { return open && !closed && sock && !sock.destroyed; },
    sendText(text) { if (client.isOpen) sock.write(encodeWsFrame(0x1, Buffer.from(text, 'utf8'))); },
    sendBinary(buf) { if (client.isOpen) sock.write(encodeWsFrame(0x2, buf)); },
    close(code = 1000, reason = '') {
      if (closed) return;
      if (sock && !sock.destroyed && open) {
        const rb = Buffer.from(reason.slice(0, 100), 'utf8');
        const p = Buffer.alloc(2 + rb.length);
        p.writeUInt16BE(code, 0);
        rb.copy(p, 2);
        try { sock.write(encodeWsFrame(0x8, p)); } catch {}
      }
      sock?.destroy();
      finish(code, reason);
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
    timeout: 12000,
  });
  req.on('response', (res) => {
    res.resume();
    opts.onUpgradeRejected?.(res.statusCode ?? 0);
    finish(1006, `HTTP ${res.statusCode ?? 0}`);
  });
  req.on('upgrade', (_res, s, head) => {
    sock = s;
    open = true;
    let buf = head?.length ? Buffer.from(head) : Buffer.alloc(0);
    let fragOp = 0;
    let frag = [];
    const parse = () => {
      while (buf.length >= 2) {
        const fin = (buf[0] & 0x80) !== 0;
        const op = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
        }
        const mLen = masked ? 4 : 0;
        if (buf.length < off + mLen + len) return;
        let payload = buf.subarray(off + mLen, off + mLen + len);
        if (masked) {
          const mk = buf.subarray(off, off + 4);
          const un = Buffer.allocUnsafe(len);
          for (let i = 0; i < len; i++) un[i] = payload[i] ^ mk[i & 3];
          payload = un;
        } else {
          payload = Buffer.from(payload);
        }
        buf = buf.subarray(off + mLen + len);
        if (op === 0x9) { if (client.isOpen) s.write(encodeWsFrame(0xa, payload)); }
        else if (op === 0x8) { s.destroy(); finish(1000, 'closed'); return; }
        else if (op === 0x0) {
          frag.push(payload);
          if (fin) { opts.onMessage?.(Buffer.concat(frag), fragOp === 0x2); frag = []; fragOp = 0; }
        } else if (op === 0x1 || op === 0x2) {
          if (fin) opts.onMessage?.(payload, op === 0x2);
          else { fragOp = op; frag = [payload]; }
        }
      }
    };
    s.on('data', (c) => { buf = buf.length ? Buffer.concat([buf, c]) : Buffer.from(c); parse(); });
    s.on('close', () => finish(1006, 'closed'));
    s.on('error', () => finish(1006, 'error'));
    opts.onOpen?.(client);
    if (buf.length) parse();
  });
  req.on('error', () => finish(1006, 'error'));
  req.on('timeout', () => req.destroy(new Error('timeout')));
  req.end();
  return { abort() { req.destroy(); client.close(1000, 'abort'); } };
}

class EmbeddedAgyHost {
  constructor({ config } = {}) {
    this.config = config || null;
    this.server = null;
    this.port = 0;
    this.hubCache = { ts: 0, hub: null };
    this.caffeinateProc = null;
    this.caffeinateSince = null;
    this.sseClients = new Set();
    this.tailcatProc = null;
    this.tailcatLink = null;
    this.tailcatState = 'disabled';
    this.tunnel = null;
    this.tunnelClient = null;
    this.tunnelConnected = false;
    this.tunnelUnsupported = false;
    this.reconnectTimer = null;
    this.activeHttpReqs = new Map();
    this.activeLocalWs = new Map();
    this.stopped = false;
    this.machineId = `agy-${os.hostname().replace(/[^a-zA-Z0-9._-]/g, '-')}`;
  }

  getHub() {
    const now = Date.now();
    if (now - this.hubCache.ts < 1500) return this.hubCache.hub;
    const hub = discoverAntigravityHub();
    this.hubCache = { ts: now, hub };
    return hub;
  }

  getCaffeinate() {
    const enabled = Boolean(this.caffeinateProc && this.caffeinateProc.exitCode === null && !this.caffeinateProc.killed);
    return { enabled, pid: enabled ? this.caffeinateProc.pid : null, since: enabled ? this.caffeinateSince : null };
  }

  setCaffeinate(enabled) {
    if (!enabled) {
      try { this.caffeinateProc?.kill('SIGTERM'); } catch {}
      this.caffeinateProc = null;
      this.caffeinateSince = null;
      return this.getCaffeinate();
    }
    if (process.platform === 'darwin' && !this.getCaffeinate().enabled) {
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
      } catch {}
    }
    return this.getCaffeinate();
  }

  async discoverPorts() {
    if (process.platform === 'win32') return [];
    const hub = this.getHub();
    const skip = new Set([this.port]);
    if (hub?.httpPort) skip.add(hub.httpPort);
    if (hub?.httpsPort) skip.add(hub.httpsPort);
    return new Promise((resolve) => {
      execFile('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN'], { timeout: 2000 }, (err, stdout) => {
        if (err && !stdout) return resolve([]);
        const byPort = new Map();
        for (const line of String(stdout || '').split('\n').slice(1)) {
          const parts = line.trim().split(/\s+/);
          if (parts.length < 9) continue;
          const command = parts[0];
          if (IGNORED_PORT_CMD_RE.test(command)) continue;
          const pm = parts[8].match(/:(\d+)$/);
          if (!pm) continue;
          const port = Number(pm[1]);
          if (port >= 1 && port <= 65535 && !skip.has(port) && !byPort.has(port)) {
            byPort.set(port, { port, host: '127.0.0.1', command, label: command, detail: `${command} (PID ${parts[1]})`, url: `/__lan/127.0.0.1:${port}/` });
          }
        }
        resolve([...byPort.values()].sort((a, b) => a.port - b.port));
      });
    });
  }

  async start() {
    if (this.server && this.port > 0) return `http://127.0.0.1:${this.port}`;
    const url = await new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => void this.handleHttp(req, res));
      server.on('upgrade', (req, socket, head) => this.handleUpgrade(req, socket, head));
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        this.server = server;
        const addr = server.address();
        this.port = typeof addr === 'object' && addr ? addr.port : 0;
        resolve(`http://127.0.0.1:${this.port}`);
      });
    });
    void this.startTailcatServe(url);
    void this.connectTunnel();
    return url;
  }

  async startTailcatServe(targetUrl) {
    const bin = locateTailcatBin();
    if (!bin || this.stopped) {
      this.tailcatState = bin ? 'disabled' : 'unavailable';
      return;
    }
    const stateDir = path.join(os.homedir(), '.rokbot-local', 'agy-plugin-tailcat');
    await fs.mkdir(stateDir, { recursive: true, mode: 0o700 }).catch(() => {});
    const idPath = path.join(stateDir, 'identity.json');
    let identity;
    try { identity = JSON.parse(await fs.readFile(idPath, 'utf8')); } catch {}
    this.tailcatState = 'starting';
    const proc = spawn(bin, [], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    this.tailcatProc = proc;
    const rl = readline.createInterface({ input: proc.stdout });
    proc.stdin.on('error', () => { this.tailcatState = 'error'; });
    const normalizeServeTarget = (raw) => {
      const s = String(raw || '').trim();
      if (/^https?:\/\//i.test(s)) {
        try {
          const u = new URL(s);
          const port = u.port || (u.protocol === 'https:' ? '443' : '80');
          return `${u.hostname}:${port}`;
        } catch {}
      }
      return s.replace(/^\/+|\/+$/g, '');
    };
    proc.stdin.write(`${JSON.stringify({ mode: 'serve', target: normalizeServeTarget(targetUrl), ...(identity ? { identity } : {}) })}\n`);
    rl.on('line', (line) => {
      if (this.tailcatProc !== proc || line.length > 65536) return;
      try {
        const msg = JSON.parse(line);
        if (msg.identity) void fs.writeFile(idPath, JSON.stringify(msg.identity), { encoding: 'utf8', mode: 0o600 }).catch(() => {});
        if (msg.status?.link) {
          this.tailcatLink = String(msg.status.link).trim();
          this.tailcatState = 'running';
          this.sendStatusFrame();
        }
      } catch {}
    });
    proc.once('exit', () => {
      rl.close();
      if (this.tailcatProc === proc) {
        this.tailcatProc = null;
        this.tailcatLink = null;
        this.tailcatState = this.stopped ? 'disabled' : 'error';
      }
    });
  }

  sendStatusFrame() {
    if (!this.tunnelConnected || !this.tunnelClient?.isOpen) return;
    const hub = this.getHub();
    const lanIp = detectLanIp();
    this.tunnelClient.sendText(JSON.stringify({
      type: 'status',
      label: os.hostname(),
      platform: process.platform,
      hubOnline: Boolean(hub),
      hubPid: hub?.pid ?? null,
      hubPort: hub?.httpPort ?? null,
      runningCount: 0,
      tailcatLink: this.tailcatLink,
      lanUrl: lanIp && this.port ? `http://${lanIp}:${this.port}/` : null,
      caffeinate: this.getCaffeinate(),
    }));
  }

  connectTunnel() {
    if (this.stopped || this.tunnelUnsupported) return;
    const serverUrl = this.config?.server?.trim()?.replace(/\/+$/, '');
    const token = this.config?.token?.trim();
    if (!serverUrl || !token) return;
    const wsUrl = `${serverUrl.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:')}/local/plugins/agy-remote/tunnel?machineId=${encodeURIComponent(this.machineId)}`;
    this.tunnel = connectRawWs({
      url: wsUrl,
      headers: { Authorization: `Bearer ${token}` },
      onOpen: (client) => {
        this.tunnelClient = client;
        this.tunnelConnected = true;
        this.sendStatusFrame();
      },
      onMessage: (data) => {
        try {
          this.handleTunnelFrame(JSON.parse(data.toString('utf8')));
        } catch {}
      },
      onUpgradeRejected: (status) => {
        if (status === 404 || status === 405 || status === 501) {
          this.tunnelUnsupported = true;
        }
      },
      onClose: () => {
        this.tunnelConnected = false;
        this.tunnelClient = null;
        if (!this.stopped && !this.tunnelUnsupported) {
          this.reconnectTimer = setTimeout(() => this.connectTunnel(), 5000);
          this.reconnectTimer.unref?.();
        }
      },
    });
  }

  handleTunnelFrame(msg) {
    const send = (obj) => {
      if (this.tunnelClient?.isOpen) this.tunnelClient.sendText(JSON.stringify(obj));
    };
    if (msg.type === 'http_req') {
      const reqId = String(msg.reqId ?? '');
      const bodyBuf = typeof msg.body === 'string' ? Buffer.from(msg.body, 'base64') : undefined;
      const pReq = http.request({
        host: '127.0.0.1',
        port: this.port,
        method: String(msg.method ?? 'GET'),
        path: String(msg.path ?? '/'),
        headers: { ...(msg.headers ?? {}), host: `127.0.0.1:${this.port}` },
      }, (pRes) => {
        send({ type: 'http_res_start', reqId, status: pRes.statusCode ?? 200, headers: pRes.headers });
        pRes.on('data', (c) => send({ type: 'http_res_chunk', reqId, data: c.toString('base64') }));
        pRes.on('end', () => { this.activeHttpReqs.delete(reqId); send({ type: 'http_res_end', reqId }); });
        pRes.on('error', (err) => { this.activeHttpReqs.delete(reqId); send({ type: 'http_res_error', reqId, error: err.message }); });
      });
      this.activeHttpReqs.set(reqId, pReq);
      pReq.on('error', (err) => { this.activeHttpReqs.delete(reqId); send({ type: 'http_res_error', reqId, error: err.message }); });
      if (bodyBuf?.length) pReq.write(bodyBuf);
      pReq.end();
    } else if (msg.type === 'http_abort') {
      const r = this.activeHttpReqs.get(String(msg.reqId ?? ''));
      if (r) { this.activeHttpReqs.delete(String(msg.reqId ?? '')); r.destroy(); }
    } else if (msg.type === 'ws_open') {
      const wsId = String(msg.wsId ?? '');
      connectRawWs({
        url: `ws://127.0.0.1:${this.port}${String(msg.path ?? '/')}`,
        onOpen: (ws) => { this.activeLocalWs.set(wsId, ws); send({ type: 'ws_open', wsId }); },
        onMessage: (d, isBinary) => send({ type: 'ws_msg', wsId, isBinary, data: d.toString('base64') }),
        onClose: (code, reason) => { this.activeLocalWs.delete(wsId); send({ type: 'ws_close', wsId, code, reason }); },
      });
    } else if (msg.type === 'ws_msg') {
      const ws = this.activeLocalWs.get(String(msg.wsId ?? ''));
      if (!ws) return;
      const buf = typeof msg.data === 'string' ? Buffer.from(msg.data, 'base64') : Buffer.alloc(0);
      if (msg.isBinary) ws.sendBinary(buf);
      else ws.sendText(buf.toString('utf8'));
    } else if (msg.type === 'ws_close') {
      const ws = this.activeLocalWs.get(String(msg.wsId ?? ''));
      if (ws) { this.activeLocalWs.delete(String(msg.wsId ?? '')); ws.close(); }
    }
  }

  async handleHttp(req, res) {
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
        caffeinate: this.getCaffeinate(),
        tailcatLink: this.tailcatLink,
        tailcatState: this.tailcatState,
        tunnelConnected: this.tunnelConnected,
        version: VERSION,
      });
      return;
    }
    if (staticPath === '/__agy_caffeinate') {
      if (req.method === 'GET') { sendJson(res, 200, this.getCaffeinate()); return; }
      if (req.method === 'POST') {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          let body = {};
          try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch {}
          sendJson(res, 200, this.setCaffeinate(Boolean(body.enabled)));
        });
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
        try { client.write(`event: task_done\ndata: ${JSON.stringify({ id: 'test', title: 'AGY Remote 测试通知', elapsedSec: 1 })}\n\n`); } catch {}
      }
      sendJson(res, 200, { ok: true });
      return;
    }
    if (staticPath === '/__agy_events') {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive' });
      const hub = this.getHub();
      res.write(`event: hello\ndata: ${JSON.stringify({ v: VERSION, hubOnline: Boolean(hub), hubPid: hub?.pid ?? null, hubPort: hub?.httpPort ?? null })}\n\n`);
      this.sseClients.add(res);
      const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch { clearInterval(ping); } }, 25000);
      ping.unref?.();
      req.on('close', () => { clearInterval(ping); this.sseClients.delete(res); });
      return;
    }
    if (rawUrl.startsWith('/__lan/')) {
      const lan = parseLanTarget(rawUrl);
      if (!lan) { sendJson(res, 403, { ok: false, error: 'LAN target blocked' }); return; }
      const headers = { ...req.headers, host: lan.hostPort };
      delete headers.origin;
      delete headers.referer;
      delete headers['x-codeium-csrf-token'];
      delete headers.authorization;
      const pReq = http.request({ host: lan.host, port: lan.port, method: req.method, path: lan.rest, headers }, (pRes) => {
        res.writeHead(pRes.statusCode ?? 200, pRes.headers);
        pRes.pipe(res);
      });
      pReq.on('error', (err) => { if (!res.headersSent) sendJson(res, 502, { ok: false, error: err.message }); else res.end(); });
      req.pipe(pReq);
      return;
    }
    const hub = this.getHub();
    if (!hub) {
      res.writeHead(503, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end('<!doctype html><meta charset="utf-8"><body style="font-family:system-ui;text-align:center;padding:48px"><h2>等待 Antigravity 桌面端启动…</h2></body>');
      return;
    }
    const pReq = http.request({ host: '127.0.0.1', port: hub.httpPort, method: req.method, path: rawUrl, headers: rewriteHubHeaders(req.headers, hub) }, (pRes) => {
      const ct = String(pRes.headers['content-type'] ?? '').toLowerCase();
      const outHeaders = { ...pRes.headers };
      delete outHeaders['content-security-policy'];
      delete outHeaders['x-frame-options'];
      delete outHeaders['strict-transport-security'];
      if (ct.includes('text/html')) {
        const chunks = [];
        pRes.on('data', (c) => chunks.push(c));
        pRes.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8').replace(/"csrfToken"\s*:\s*"[^"]*"/, `"csrfToken":"${hub.csrfToken}"`);
          const buf = Buffer.from(body, 'utf8');
          outHeaders['content-length'] = String(buf.length);
          delete outHeaders['transfer-encoding'];
          delete outHeaders['content-encoding'];
          res.writeHead(pRes.statusCode ?? 200, outHeaders);
          res.end(buf);
        });
        return;
      }
      res.writeHead(pRes.statusCode ?? 200, outHeaders);
      pRes.pipe(res);
    });
    pReq.on('error', (err) => { this.hubCache = { ts: 0, hub: null }; if (!res.headersSent) { res.writeHead(502); res.end(err.message); } else res.end(); });
    req.pipe(pReq);
  }

  handleUpgrade(req, socket, head) {
    const rawUrl = req.url || '/';
    const hub = this.getHub();
    if (!hub) { socket.destroy(); return; }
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
    backend.on('error', () => { this.hubCache = { ts: 0, hub: null }; socket.destroy(); });
    socket.on('error', () => backend.destroy());
  }

  getStatusSnapshot() {
    const hub = this.getHub();
    const lanIp = detectLanIp();
    const transport = this.tunnelConnected
      ? 'tunnel'
      : this.tailcatLink
        ? 'tailcat'
        : this.port > 0
          ? 'local-lan'
          : 'offline';
    return {
      online: Boolean(this.server && this.port > 0),
      mode: 'embedded-hub',
      transport,
      machineId: this.machineId,
      hubOnline: Boolean(hub),
      hubPid: hub?.pid ?? null,
      hubPort: hub?.httpPort ?? null,
      runningCount: 0,
      caffeinate: this.getCaffeinate(),
      tailcatLink: this.tailcatLink,
      tailcatState: this.tailcatState,
      tunnelConnected: this.tunnelConnected,
      version: VERSION,
      localUrl: this.port ? `http://127.0.0.1:${this.port}/` : null,
      lanUrl: lanIp && this.port ? `http://${lanIp}:${this.port}/` : null,
      hostPath: this.tunnelConnected ? `/plugins/agy-remote/?machine=${encodeURIComponent(this.machineId)}` : null,
    };
  }

  async close() {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    this.setCaffeinate(false);
    for (const r of this.activeHttpReqs.values()) r.destroy();
    this.activeHttpReqs.clear();
    for (const w of this.activeLocalWs.values()) w.close();
    this.activeLocalWs.clear();
    this.tunnel?.abort();
    this.tunnel = null;
    this.tunnelClient = null;
    this.tunnelConnected = false;
    try { this.tailcatProc?.kill('SIGTERM'); } catch {}
    this.tailcatProc = null;
    for (const res of this.sseClients) { try { res.end(); } catch {} }
    this.sseClients.clear();
    const srv = this.server;
    this.server = null;
    this.port = 0;
    if (srv) {
      await new Promise((resolve) => {
        srv.close(() => resolve());
        setTimeout(resolve, 1500).unref?.();
      });
    }
  }
}

export default function createAgyRemotePlugin(ctx) {
  const defineTool = ctx?.sdk?.defineTool ?? ((spec) => spec);
  const host = new EmbeddedAgyHost({ config: ctx?.config ?? null });
  const readyPromise = host.start().catch(() => null);

  const tools = [
    defineTool({
      name: 'status',
      description: 'Inspect auto-discovered Antigravity Hub status, embedded proxy, Tailcat link, and RokBot tunnel state.',
      inputSchema: { type: 'object', properties: {} },
    }),
    defineTool({
      name: 'ports',
      description: 'List local LAN HTTP ports discovered by AGY Remote.',
      inputSchema: { type: 'object', properties: {} },
    }),
  ];

  return {
    tools,
    getTools() { return tools; },
    getStatus() {
      const snap = host.getStatusSnapshot();
      return { available: true, thirdParty: true, proxyUrl: snap.localUrl, hubOnline: snap.hubOnline, hubPort: snap.hubPort };
    },
    async close() {
      await host.close();
    },
    async call(request) {
      await readyPromise;
      const toolId = request?.toolId;
      try {
        if (toolId === 'status' || request?.namespacedToolId === 'plg_agy_remote_status') {
          return {
            status: 'done',
            outputJson: JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(host.getStatusSnapshot()) }] }),
          };
        }
        if (toolId === 'ports' || request?.namespacedToolId === 'plg_agy_remote_ports') {
          const ports = await host.discoverPorts();
          return {
            status: 'done',
            outputJson: JSON.stringify({ content: [{ type: 'text', text: JSON.stringify({ ports }) }] }),
          };
        }
        return { status: 'failed', error: `Unknown tool: ${toolId}` };
      } catch (err) {
        return { status: 'failed', error: err?.message || String(err) };
      }
    },
    async handleCommand(command, args = {}) {
      await readyPromise;
      if (command === 'status') {
        return host.getStatusSnapshot();
      }
      if (command === 'ports') {
        return { ok: true, ports: await host.discoverPorts() };
      }
      if (command === 'caffeinate') {
        return { ok: true, caffeinate: host.setCaffeinate(Boolean(args?.enabled)) };
      }
      if (command === 'testPush') {
        for (const client of host.sseClients) {
          try { client.write(`event: task_done\ndata: ${JSON.stringify({ id: 'test', title: 'AGY Remote 测试通知', elapsedSec: 1 })}\n\n`); } catch {}
        }
        return { ok: true };
      }
      if (command === 'openInfo') {
        const snap = host.getStatusSnapshot();
        return {
          ok: true,
          transport: snap.transport,
          hostPath: snap.hostPath,
          tailcatLink: snap.tailcatLink,
          localUrl: snap.localUrl,
          lanUrl: snap.lanUrl,
          hubOnline: snap.hubOnline,
          hubPort: snap.hubPort,
        };
      }
      throw new Error(`Unknown command: ${command}`);
    },
  };
}

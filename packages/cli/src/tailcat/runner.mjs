#!/usr/bin/env node
// Standalone external launcher for rokbot-tailcat serve mode.
// Runs directly on the macOS/Linux host (launchd / systemd user / detached daemon) for
// reliable EIM UDP hole-punching outside Docker Desktop NAT.
// Writes key-free status.json + link to BOTH state/ and public/ (0600 inside 0700).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const dir = process.env.TAILCAT_DIR || path.dirname(fileURLToPath(import.meta.url));
const stateDir = path.join(dir, process.env.TAILCAT_STATE || 'state');
const publicDir = path.join(dir, process.env.TAILCAT_PUBLIC || 'public');
const configFile = path.join(stateDir, 'tailcat.json');
const binary = process.env.TAILCAT_BINARY || path.join(dir, process.platform === 'win32' ? 'bin/rokbot-tailcat.exe' : 'bin/rokbot-tailcat');
const target = process.env.TAILCAT_TARGET || '127.0.0.1:18990';
const port = Number(process.env.TAILCAT_PORT || 8000);

fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(publicDir, { recursive: true, mode: 0o700 });

const log = (msg) => process.stderr.write(`${new Date().toISOString()} [runner] ${msg}\n`);
const redact = (s) =>
  String(s || '')
    .replace(/(nodekey|discokey|privkey|nlpub|tc)[:A-Za-z0-9_-]{20,}/gi, '$1:<redacted>')
    .replace(/[A-Za-z0-9+/_-]{48,}/g, '<redacted>');

const writePrivate = (file, text) => {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {
    // ignore
  }
  fs.renameSync(tmp, file);
};

let stored = { version: 1, enabled: true, derpMapURL: '', relay: '', identity: null };
if (fs.existsSync(configFile)) {
  stored = JSON.parse(fs.readFileSync(configFile, 'utf8'));
} else {
  writePrivate(configFile, `${JSON.stringify(stored, null, 2)}\n`);
}

if (stored.enabled === false && process.env.TAILCAT_IGNORE_DISABLED !== '1') {
  log('state file has enabled=false; exiting cleanly (0)');
  process.exit(0);
}

const resolvedTarget = stored.target || target;
const resolvedPort = Number(stored.port || port) || 8000;
const cfgPayload = {
  mode: 'serve',
  target: resolvedTarget,
  port: resolvedPort,
  ...(stored.identity ? { identity: stored.identity } : {}),
  derpMapURL: stored.derpMapURL || '',
  relay: stored.relay || '',
};

const child = spawn(binary, [], {
  stdio: ['pipe', 'pipe', 'pipe'],
  windowsHide: true,
  env: { ...process.env, ROKBOT_TAILCAT_DEBUG: '1' },
});
log(`started helper pid=${child.pid} target=${resolvedTarget} virtualPort=${resolvedTarget ? resolvedPort : port} relay=${cfgPayload.relay || '(default derp map)'}`);
child.stdin.on('error', () => {});
child.stdin.write(`${JSON.stringify(cfgPayload)}\n`);

let lastStatus = null;
let lastSummary = '';
let endpoints = [];
let netcheck = '';
let lastNetcheckKey = '';
let stopping = false;

const writeStatus = (st) => {
  lastStatus = st;
  const out = {
    pid: child.pid,
    runnerPid: process.pid,
    updatedAt: new Date().toISOString(),
    state: st.state,
    path: st.path || 'unknown',
    listening: st.listening !== false,
    virtualPort: resolvedPort,
    target: resolvedTarget,
    accepted: Number(st.accepted || 0),
    forwarded: Number(st.forwarded || 0),
    relay: stored.relay || '',
    derpMapURL: stored.derpMapURL || '',
    error: st.error ? redact(String(st.error)) : '',
    publicKey: String(st.publicKey || ''),
    endpoints,
    netcheck,
  };
  const text = `${JSON.stringify(out, null, 2)}\n`;
  writePrivate(path.join(stateDir, 'status.json'), text);
  writePrivate(path.join(publicDir, 'status.json'), text);
  const summary = `${out.state}/${out.listening ? 'listening' : 'not-listening'}${out.error ? ` error=${out.error}` : ''}`;
  if (summary !== lastSummary) {
    log(`status ${summary} (accepted=${out.accepted} forwarded=${out.forwarded})`);
    lastSummary = summary;
  }
};

readline.createInterface({ input: child.stdout }).on('line', (line) => {
  let value;
  try {
    value = JSON.parse(line);
  } catch {
    log('helper printed non-JSON output (suppressed)');
    return;
  }
  if (value.error) {
    const errMsg = redact(String(value.error));
    log(`helper error: ${errMsg}`);
    writeStatus({ state: 'error', listening: false, error: errMsg });
    return;
  }
  if (value.ready) {
    const before = JSON.stringify(stored.identity ?? null);
    const after = JSON.stringify(value.identity ?? null);
    if (value.identity && before !== after) {
      stored.identity = value.identity;
      writePrivate(configFile, `${JSON.stringify(stored, null, 2)}\n`);
      log(`identity ${before === 'null' ? 'created' : 'updated'} (contents redacted)`);
    } else {
      log('identity unchanged');
    }
    if (value.status?.link) {
      writePrivate(path.join(stateDir, 'link'), `${value.status.link}\n`);
      writePrivate(path.join(publicDir, 'link'), `${value.status.link}\n`);
    }
  }
  if (value.status) {
    writeStatus(value.status);
  }
});

let lastDiagLine = '';
let lastDiagAt = 0;

readline.createInterface({ input: child.stderr }).on('line', (line) => {
  const ep = /endpoints changed: (.*)$/.exec(line);
  if (ep?.[1]) {
    endpoints = ep[1]
      .split(/,\s*/)
      .map((s) => redact(s.trim()))
      .filter(Boolean)
      .slice(0, 32);
    log(`endpoints ${redact(ep[1])}`);
    return;
  }
  const nc = /netcheck: (?:\[v\d\] )?report: (.*)$/.exec(line);
  if (nc?.[1]) {
    netcheck = redact(nc[1]).slice(0, 600);
    const key = netcheck.replace(/ derpdist=\S*/, '');
    if (key !== lastNetcheckKey) {
      lastNetcheckKey = key;
      log(`netcheck ${netcheck}`);
    }
    return;
  }
  if (/dial failed|monitor ping|derp.*(?:err|fail|close)|timeout/i.test(line)) {
    const cleaned = redact(line).slice(0, 400);
    const now = Date.now();
    if (cleaned !== lastDiagLine || now - lastDiagAt >= 10_000) {
      lastDiagLine = cleaned;
      lastDiagAt = now;
      log(`helper ${cleaned}`);
    }
  }
});

setInterval(() => {
  if (lastStatus) writeStatus(lastStatus);
}, 15_000).unref();

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    stopping = true;
    log(`${sig}: stopping helper`);
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
    setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, 5_000).unref();
  });
}

child.on('error', (err) => {
  const errMsg = redact(String(err?.message || err));
  log(`helper spawn error: ${errMsg}`);
  writeStatus({ state: 'error', listening: false, error: errMsg });
  process.exit(1);
});

child.on('exit', (code, signal) => {
  log(`helper exited code=${code} signal=${signal}`);
  process.exit(stopping ? 0 : 1);
});

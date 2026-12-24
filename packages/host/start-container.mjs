#!/usr/bin/env node
// Container entrypoint selector: boots <dataDir>/host-dist-active/dist/cli.standalone.mjs
// whenever a cloud self-update newer than the baked image is present on the persistent volume.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

function parseSemver(v) {
  return String(v || '')
    .trim()
    .replace(/^v/i, '')
    .split('-')[0]
    .split('.')
    .map((n) => Number.parseInt(n, 10) || 0);
}

function cmpSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  for (let i = 0; i < 3; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da !== db) return da > db ? 1 : -1;
  }
  return 0;
}

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

const dataDir = process.env.ROKBOT_DATA_DIR || '/data';
const host = process.env.HOST || '0.0.0.0';
const port = process.env.PORT || '18990';
const webDist = process.env.ROKBOT_WEB_DIST || '/app/web-dist';

const imageEntry = '/app/dist/cli.standalone.mjs';
const imagePkg = readJsonSafe('/app/package.json');
const imageVer = String(imagePkg?.version || '0.0.0');
let imageMtimeMs = 0;
try {
  imageMtimeMs = fs.statSync(imageEntry).mtimeMs;
} catch {
  // ignore
}

const activeDir = path.join(dataDir, 'host-dist-active');
const activeEntry = path.join(activeDir, 'dist', 'cli.standalone.mjs');
const activePkg = readJsonSafe(path.join(activeDir, 'package.json'));
const activeMeta = readJsonSafe(path.join(activeDir, '.rokbot-host-active.json'));
const activeVer = String(activeMeta?.version || activePkg?.version || '');

let chosenEntry = imageEntry;
if (fs.existsSync(activeEntry) && activeVer) {
  const cmp = cmpSemver(activeVer, imageVer);
  const metaMs = Number(activeMeta?.appliedAtMs || 0);
  if (cmp > 0 || (cmp === 0 && metaMs > imageMtimeMs)) {
    chosenEntry = activeEntry;
    console.log(`[rokbot-boot] Using persisted self-updated Host v${activeVer} (${activeEntry})`);
  }
}

const nodePathParts = ['/app/node_modules', path.join(activeDir, 'node_modules')];
if (process.env.NODE_PATH) nodePathParts.push(process.env.NODE_PATH);

const args = [chosenEntry, '--host', host, '--port', port, '--data', dataDir];
if (fs.existsSync(path.join(webDist, 'index.html')) || webDist) {
  args.push('--web-dist', webDist);
}

const child = spawn(process.execPath, args, {
  stdio: 'inherit',
  env: {
    ...process.env,
    NODE_PATH: nodePathParts.join(path.delimiter),
    ROKBOT_SUPERVISED: '1',
  },
});

for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(sig, () => {
    if (!child.killed) child.kill(sig);
  });
}

child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 0);
});

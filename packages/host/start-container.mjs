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
const appDir = process.env.ROKBOT_APP_DIR || '/app';
const host = process.env.HOST || '0.0.0.0';
const port = process.env.PORT || '18990';
const webDist = process.env.ROKBOT_WEB_DIST || path.join(appDir, 'web-dist');

const imageEntry = path.join(appDir, 'dist', 'cli.standalone.mjs');
const imagePkg = readJsonSafe(path.join(appDir, 'package.json'));
const imageVer = String(imagePkg?.version || '0.0.0');
const appNodeModules = path.join(appDir, 'node_modules');
let imageMtimeMs = 0;
try {
  imageMtimeMs = fs.statSync(imageEntry).mtimeMs;
} catch {
  // ignore
}

function ensureActiveNodeModules(targetDir, sourceNodeModules) {
  const activeNodeModules = path.join(targetDir, 'node_modules');
  if (fs.existsSync(activeNodeModules)) return true;
  try {
    // Remove dangling symlink left behind by moved/rebuilt container paths.
    fs.lstatSync(activeNodeModules);
    fs.unlinkSync(activeNodeModules);
  } catch {
    // does not exist
  }
  if (!fs.existsSync(sourceNodeModules)) return false;
  try {
    fs.symlinkSync(sourceNodeModules, activeNodeModules, 'dir');
    console.log(`[rokbot-boot] Linked ${activeNodeModules} -> ${sourceNodeModules}`);
    return true;
  } catch (err) {
    console.warn(`[rokbot-boot] Failed to link ${activeNodeModules} -> ${sourceNodeModules}: ${err?.message || err}`);
    return false;
  }
}

function findMissingRuntimeDeps(targetDir, pkg) {
  const deps = pkg?.dependencies;
  if (!deps || typeof deps !== 'object' || Array.isArray(deps)) return [];
  const missing = [];
  for (const [depName, spec] of Object.entries(deps)) {
    if (depName === '@rokbot/protocol' || String(spec || '').startsWith('workspace:')) continue;
    const parts = depName.split('/');
    let dir = path.resolve(targetDir);
    let found = false;
    while (true) {
      if (fs.existsSync(path.join(dir, 'node_modules', ...parts))) {
        found = true;
        break;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    if (!found) missing.push(depName);
  }
  return missing;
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
    ensureActiveNodeModules(activeDir, appNodeModules);
    const missing = findMissingRuntimeDeps(activeDir, activePkg);
    if (missing.length > 0) {
      console.warn(
        `[rokbot-boot] Persisted Host v${activeVer} is missing ESM runtime dependencies (${missing.join(', ')}); falling back to baked image Host v${imageVer}`,
      );
    } else {
      chosenEntry = activeEntry;
      console.log(`[rokbot-boot] Using persisted self-updated Host v${activeVer} (${activeEntry})`);
    }
  }
}

const nodePathParts = [appNodeModules, path.join(activeDir, 'node_modules')];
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

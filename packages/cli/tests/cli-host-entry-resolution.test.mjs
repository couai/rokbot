import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { findNativeHostEntry, isManagedNativeHostEntry } from '../src/lib/host-runtime.mjs';
import { readState, writeState } from '../src/lib/state.mjs';
import { main } from '../src/main.mjs';

function makeHost(rootDir, version, { entryRel = path.join('dist', 'cli.standalone.mjs'), metadata = 'package.json' } = {}) {
  const entry = path.join(rootDir, entryRel);
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(entry, `// host ${version}\n`, 'utf8');
  if (version) {
    fs.writeFileSync(path.join(rootDir, metadata), JSON.stringify({ name: '@rokbot/host', version }), 'utf8');
  }
  return entry;
}

test('Issue #660: findNativeHostEntry prefers newer self-updated host over pinned default hostEntry', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cli-660-'));
  try {
    const instEntry = makeHost(path.join(home, 'host'), '0.3.7');
    const activeEntry = makeHost(path.join(home, 'data', 'host-dist-active'), '0.3.8');
    const found = findNativeHostEntry(home, { hostEntry: instEntry }, {});
    assert.ok(found);
    assert.equal(found.entry, activeEntry);
    assert.equal(found.source, 'self-updated');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('Issue #660: findNativeHostEntry resolves host-dist-active under custom ROKBOT_DATA_DIR in .env', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cli-660-env-'));
  try {
    fs.writeFileSync(path.join(home, '.env'), 'ROKBOT_DATA_DIR=./custom-data\n', 'utf8');
    const instEntry = makeHost(path.join(home, 'host'), '0.3.7');
    const customActive = makeHost(path.join(home, 'custom-data', 'host-dist-active'), '0.3.8');
    assert.equal(isManagedNativeHostEntry(home, customActive), true);

    const found = findNativeHostEntry(home, { hostEntry: instEntry }, {});
    assert.ok(found);
    assert.equal(found.entry, customActive);
    assert.equal(found.source, 'self-updated');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('Issue #660: newer host/dist wins over stale self-updated host-dist-active', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cli-660-newer-inst-'));
  try {
    const instEntry = makeHost(path.join(home, 'host'), '0.3.9');
    makeHost(path.join(home, 'data', 'host-dist-active'), '0.3.8');

    const foundPinned = findNativeHostEntry(home, { hostEntry: instEntry }, {});
    assert.ok(foundPinned);
    assert.equal(foundPinned.entry, instEntry);
    assert.equal(foundPinned.source, 'state');

    const foundUnpinned = findNativeHostEntry(home, {}, {});
    assert.ok(foundUnpinned);
    assert.equal(foundUnpinned.entry, instEntry);
    assert.equal(foundUnpinned.source, 'instance');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('Issue #660: explicit custom external hostEntry and ROKBOT_HOST_BIN stay authoritative', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cli-660-ext-'));
  try {
    const home = path.join(tmpRoot, 'home');
    fs.mkdirSync(home, { recursive: true });
    makeHost(path.join(home, 'host'), '0.3.7');
    makeHost(path.join(home, 'data', 'host-dist-active'), '0.3.8');
    const externalEntry = makeHost(path.join(tmpRoot, 'custom-host'), '0.3.6', { entryRel: 'cli.standalone.mjs' });
    const envBinEntry = makeHost(path.join(tmpRoot, 'env-host'), '0.3.5', { entryRel: 'cli.standalone.mjs' });

    const foundExternal = findNativeHostEntry(home, { hostEntry: externalEntry }, {});
    assert.ok(foundExternal);
    assert.equal(foundExternal.entry, externalEntry);
    assert.equal(foundExternal.source, 'state');

    const foundEnv = findNativeHostEntry(home, { hostEntry: externalEntry }, { ROKBOT_HOST_BIN: envBinEntry });
    assert.ok(foundEnv);
    assert.equal(foundEnv.entry, envBinEntry);
    assert.equal(foundEnv.source, 'env:ROKBOT_HOST_BIN');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Issue #660: self-updated wins when version metadata is missing or equal, and prerelease orders below release', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cli-660-meta-'));
  try {
    const instEntry = makeHost(path.join(home, 'host'), null);
    const activeEntry = makeHost(path.join(home, 'data', 'host-dist-active'), null);
    const foundMissing = findNativeHostEntry(home, { hostEntry: instEntry }, {});
    assert.equal(foundMissing?.entry, activeEntry);
    assert.equal(foundMissing?.source, 'self-updated');

    // Prerelease 0.3.9-beta.1 < release 0.3.9
    makeHost(path.join(home, 'host'), '0.3.9');
    makeHost(path.join(home, 'data', 'host-dist-active'), '0.3.9-beta.1');
    const foundPrerelease = findNativeHostEntry(home, { hostEntry: instEntry }, {});
    assert.equal(foundPrerelease?.entry, instEntry);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('Issue #660: rokbot init does not persist managed hostEntry in rokbot.json and clears stale pinned managed entry', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cli-660-init-'));
  const origOut = process.stdout.write.bind(process.stdout);
  try {
    const instEntry = makeHost(path.join(home, 'host'), '0.3.7');
    writeState(home, { mode: 'native', hostEntry: instEntry, port: 18990 });

    process.stdout.write = () => true;
    const code = await main(['init', '--mode', 'native', '--home', home]);
    assert.equal(code, 0);

    const saved = readState(home);
    assert.ok(saved);
    assert.equal(saved.mode, 'native');
    assert.equal(saved.hostEntry, undefined);
  } finally {
    process.stdout.write = origOut;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

const patchSource = await readFile(new URL('../patchers/patch.mjs', import.meta.url), 'utf8');
const bridgeSource = await readFile(new URL('../client/bridge.js', import.meta.url), 'utf8');

function parseSharedCjsAssets(source) {
  const match = /const\s+sharedAssets\s*=\s*\[([^\]]*)\]\s*;/.exec(source);
  assert.ok(match, 'expected sharedAssets array in web/patchers/patch.mjs');
  const entries = [...match[1].matchAll(/['"]([^'"]+)['"]/g)].map(m => m[1]);
  const cjsAssets = entries.filter(name => name.endsWith('.cjs'));
  assert.ok(cjsAssets.length > 0, 'expected at least one .cjs entry in sharedAssets');
  return cjsAssets;
}

function parseWebTagDesktopScripts(source) {
  const match = /export\s+const\s+WEB_TAGS\s*=\s*([\s\S]*?);\r?\n/.exec(source);
  assert.ok(match, 'expected WEB_TAGS in web/patchers/patch.mjs');
  return new Set(
    [...match[1].matchAll(/<script\b[^>]*\bsrc=['"]\.\.\/client\/desktop\/([^'"]+\.js)['"]/g)].map(m => m[1]),
  );
}

function parseBridgeDesktopImports(source) {
  return new Set(
    [...source.matchAll(/^\s*import\s+(?:[^'"]+\s+from\s+)?['"]\.\/desktop\/([^'"]+\.js)['"]\s*;?/gm)].map(m => m[1]),
  );
}

test('every sharedAssets .cjs packaged for the web client is loaded via bridge.js or WEB_TAGS', () => {
  const cjsAssets = parseSharedCjsAssets(patchSource);
  const webTagScripts = parseWebTagDesktopScripts(patchSource);
  const bridgeImports = parseBridgeDesktopImports(bridgeSource);

  const missing = cjsAssets
    .map(name => name.replace(/\.cjs$/, '.js'))
    .filter(jsName => !webTagScripts.has(jsName) && !bridgeImports.has(jsName));

  assert.deepEqual(
    missing,
    [],
    `sharedAssets .cjs missing from bridge.js (and not loaded by WEB_TAGS): ${missing.join(', ')}`,
  );
});

test('bridge.js imports ./desktop/list-groups.js so RokBotListGroups is initialized before eager scripts', () => {
  const bridgeImports = parseBridgeDesktopImports(bridgeSource);
  assert.ok(bridgeImports.has('list-groups.js'), 'expected bridge.js to import ./desktop/list-groups.js');
});

test('web coordinator port carries the workspace account reported by services.js', async t => {
  const branch = /if\s*\(channel\s*===\s*'sand:coordinator-port-request'\)\s*\{[\s\S]*?\n\s*\}/.exec(bridgeSource);
  assert.ok(branch, 'expected sand:coordinator-port-request branch in web/client/bridge.js');

  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const stage = await mkdtemp(path.join(tmpdir(), 'rokbot-web-coord-port-'));
  t.after(() => rm(stage, { recursive: true, force: true }));
  const client = path.join(stage, 'client');
  await cp(path.join(repo, 'web/client'), client, { recursive: true });
  await cp(path.join(repo, 'mac/clients/desktop'), path.join(client, 'desktop'), { recursive: true });

  const { auth } = await import(pathToFileURL(path.join(client, 'services.js')).href);
  const port1 = {};
  const port2 = {};
  const ports = new Set();
  const dispose = () => {};
  let emitted;

  vm.runInNewContext(
    `(function(channel) { ${branch[0]} })('sand:coordinator-port-request')`,
    {
      MessageChannel: class { port1 = port1; port2 = port2; },
      gateway: { attach(port) { assert.equal(port, port1); return dispose; } },
      ports,
      emitIpc(channel, metadata, transferred) { emitted = { channel, metadata, transferred }; },
      setTimeout(fn) { fn(); },
      auth,
    },
  );

  assert.equal(ports.has(dispose), true);
  assert.equal(emitted.channel, 'sand:coordinator-port');
  assert.equal(emitted.transferred.length, 1);
  assert.equal(emitted.transferred[0], port2);
  assert.equal(emitted.metadata?.accountSlot, auth.authId);
});

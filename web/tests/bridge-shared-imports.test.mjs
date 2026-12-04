import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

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

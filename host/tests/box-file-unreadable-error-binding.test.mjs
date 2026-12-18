// Regression test for issue #295: host-library.cjs must bind BoxFileUnreadableError
// to the official missing-file Error class in host-main.cjs instead of a generated shim class.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';

const HOST = resolve(import.meta.dirname, '..');
const RECIPES = join(HOST, 'recipes/host');
const SEED = process.env.ROKBOT_RECIPE_SEED || '/tmp/seed-f998b54/original';

function readRecipeTail(patchName) {
  const recipe = JSON.parse(gunzipSync(readFileSync(join(RECIPES, patchName))));
  const added = recipe.ops
    .filter(op => op[0] !== 'copy')
    .map(op => Buffer.from(op[1], 'base64').toString('utf8'));
  const tail = added.find(chunk => chunk.includes('const __rokbotDirectBundle = true;'));
  assert.ok(tail, `${patchName}: could not locate __rokbotDirectBundle tail`);
  return tail;
}

function extractBoundIdentifiers(tail, label) {
  assert.doesNotMatch(
    tail,
    /\bclass\s+BoxFileUnreadableError\s+extends\s+Error\b/,
    `${label}: generated tail must not declare a BoxFileUnreadableError shim class`,
  );
  assert.doesNotMatch(
    tail,
    /BoxFileUnreadableError:\s*BoxFileUnreadableError\b/,
    `${label}: must not bind BoxFileUnreadableError to a shim identifier`,
  );
  assert.doesNotMatch(
    tail,
    /BoxFileUnreadableError:\s*\{\s*enumerable:\s*true,\s*get:\s*\(\)\s*=>\s*\(?(?:[A-Za-z0-9_$]+\(\),\s*)?BoxFileUnreadableError\)?\s*\}/,
    `${label}: module.exports getter must not return a shim identifier`,
  );

  const overlayMatch = /function getSharedCanonicalOverlay\(\)\s*\{[\s\S]*?return\s*\{[^}]*\bBoxFileUnreadableError:\s*([A-Za-z0-9_$]+)/.exec(tail);
  assert.ok(overlayMatch, `${label}: missing BoxFileUnreadableError in getSharedCanonicalOverlay`);

  const computerMatch = /function getComputerRecoveryBindings\(\)\s*\{[\s\S]*?return\s*\{[^}]*\bBoxFileUnreadableError:\s*([A-Za-z0-9_$]+)/.exec(tail);
  assert.ok(computerMatch, `${label}: missing BoxFileUnreadableError in getComputerRecoveryBindings`);

  const exportMatch = /BoxFileUnreadableError:\s*\{\s*enumerable:\s*true,\s*get:\s*\(\)\s*=>\s*\((?:[A-Za-z0-9_$]+\(\),\s*)?([A-Za-z0-9_$]+)\)\s*\}/.exec(tail);
  assert.ok(exportMatch, `${label}: missing BoxFileUnreadableError getter on module.exports`);

  const ids = new Set([overlayMatch[1], computerMatch[1], exportMatch[1]]);
  assert.equal(ids.size, 1, `${label}: inconsistent BoxFileUnreadableError bindings: ${[...ids].join(', ')}`);
  const [boundId] = ids;
  assert.notEqual(boundId, 'BoxFileUnreadableError');
  return boundId;
}

test('committed host-library recipes bind BoxFileUnreadableError without a shim class', () => {
  const baseId = extractBoundIdentifiers(readRecipeTail('host-library.cjs.gbp.gz'), 'host-library.cjs');
  const reliableId = extractBoundIdentifiers(
    readRecipeTail('release-reliability__host-library-reliable.cjs.gbp.gz'),
    'release-reliability/host-library-reliable.cjs',
  );
  assert.equal(reliableId, baseId);
});

test('locateHostSymbols resolves BoxFileUnreadableError to the official downloadFile catch class', async (t) => {
  const hostMainPath = join(SEED, 'host-main.cjs');
  if (!existsSync(hostMainPath)) return t.skip(`seed bundle ${SEED} not present; set ROKBOT_RECIPE_SEED to check`);

  const [{ loadSource }, { locateHostSymbols }] = await Promise.all([
    import('../recipes/generator/lib/source.mjs'),
    import('../recipes/generator/lib/locators.mjs'),
  ]);
  const source = loadSource(hostMainPath, 'host-main.cjs');
  const hmLoc = locateHostSymbols(source);

  const needle = '"/home/box/.sand-window-assignments.json"';
  const idx = source.text.indexOf(needle);
  assert.ok(idx !== -1, 'expected shared-desktop assignments path literal in host-main.cjs');
  const win = source.text.slice(Math.max(0, idx - 8000), Math.min(source.text.length, idx + 8000));
  const catchMatches = [...win.matchAll(
    /\.downloadFile\([^)]*\)\s*\}\s*catch\(\w+\)\{if\(\w+\s+instanceof\s+([A-Za-z0-9_$]+)\)\s*return null/g,
  )];
  assert.equal(catchMatches.length, 1);
  assert.equal(hmLoc.BoxFileUnreadableError.name, catchMatches[0][1]);

  const tailId = extractBoundIdentifiers(readRecipeTail('host-library.cjs.gbp.gz'), 'host-library.cjs');
  assert.equal(tailId, hmLoc.BoxFileUnreadableError.name);
});

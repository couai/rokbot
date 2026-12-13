// Guard against dead reliability specs whose target never reaches production recipes or matches
// its unpatched counterpart verbatim. In direct-bundle mode (`f998b54`), every patch listed in
// `DIRECT_RELIABILITY_SPECS` targets `release-reliability/host-library-reliable.cjs` or
// `release-reliability/sand-eval-library-reliable.cjs`, and both must rebuild strictly and differ
// from `host-library.cjs` / `sand-eval-library.cjs`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { join, resolve } from 'node:path';

import { DIRECT_RELIABILITY_SPECS } from '../recipes/generator/lib/reliability.mjs';

const HOST = resolve(import.meta.dirname, '..');
const RECIPES = join(HOST, 'recipes/host');
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

function applyRecipeTarget(manifest, seed, target) {
  const entry = (manifest.files ?? []).find((file) => file.target === target);
  assert.ok(entry, `manifest.json is missing target ${target}`);
  const source = readFileSync(join(seed, entry.source));
  const recipe = JSON.parse(gunzipSync(readFileSync(join(RECIPES, entry.patch))));
  const chunks = [];
  for (const op of recipe.ops) {
    if (op[0] === 'copy') chunks.push(source.subarray(op[1], op[1] + op[2]));
    else chunks.push(Buffer.from(op[1], 'base64'));
  }
  const built = Buffer.concat(chunks);
  const actualSha = createHash('sha256').update(built).digest('hex');
  assert.equal(built.length, recipe.targetBytes, `${target}: rebuilt length mismatch`);
  assert.equal(actualSha, recipe.targetSha256, `${target}: rebuilt sha256 mismatch`);
  return { bytes: built, sha256: actualSha };
}

test('every DIRECT_RELIABILITY_SPECS entry targets a committed release-reliability bundle in manifest.json', () => {
  const manifest = JSON.parse(readFileSync(join(RECIPES, 'manifest.json'), 'utf8'));
  const targets = new Set((manifest.files ?? []).map((f) => f.target));
  const specs = [
    ...DIRECT_RELIABILITY_SPECS.host.map((s) => ({ ...s, group: 'host', target: 'release-reliability/host-library-reliable.cjs' })),
    ...DIRECT_RELIABILITY_SPECS.sandEval.map((s) => ({ ...s, group: 'sandEval', target: 'release-reliability/sand-eval-library-reliable.cjs' })),
  ];
  const seenIds = new Set();
  assert.ok(specs.length > 0, 'DIRECT_RELIABILITY_SPECS should not be empty');
  for (const spec of specs) {
    const key = `${spec.group}:${spec.id}`;
    assert.ok(!seenIds.has(key), `duplicate reliability spec id: ${key}`);
    seenIds.add(key);
    assert.ok(targets.has(spec.target), `${key}: target ${spec.target} missing from recipes/host/manifest.json`);
    assert.ok(Array.isArray(spec.labels) && spec.labels.length > 0, `${key}: missing labels`);
  }
});

test('no committed recipe targets an empty file and reliable bundles carry their patches', (t) => {
  const manifest = JSON.parse(readFileSync(join(RECIPES, 'manifest.json'), 'utf8'));
  assert.equal(manifest.archive?.version, 'f998b54');
  const emptyRecipes = [];
  for (const entry of manifest.files ?? []) {
    const recipe = JSON.parse(gunzipSync(readFileSync(join(RECIPES, entry.patch))));
    if (recipe.targetBytes === 0 || recipe.targetSha256 === EMPTY_SHA256) {
      emptyRecipes.push(`${entry.target} (${entry.patch})`);
    }
  }
  assert.deepEqual(emptyRecipes, [], `recipes with empty target payload: ${emptyRecipes.join(', ')}`);

  const seed = process.env.ROKBOT_RECIPE_SEED || '/tmp/seed-f998b54/original';
  if (!existsSync(seed)) return t.skip(`seed bundle ${seed} not present; set ROKBOT_RECIPE_SEED to check`);

  const hostUnpatched = applyRecipeTarget(manifest, seed, 'host-library.cjs');
  const hostReliable = applyRecipeTarget(manifest, seed, 'release-reliability/host-library-reliable.cjs');
  assert.notEqual(hostReliable.sha256, hostUnpatched.sha256, 'host-library-reliable.cjs is identical to unpatched twin');
  const hostText = hostReliable.bytes.toString('utf8');
  assert.ok(hostText.includes('importLocalMigrationBot'), 'host-library-reliable.cjs missing gateway migration allowlist');
  assert.ok(hostText.includes('live fork window(s)'), 'host-library-reliable.cjs missing fork-window execution-url probe');

  const evalUnpatched = applyRecipeTarget(manifest, seed, 'sand-eval-library.cjs');
  const evalReliable = applyRecipeTarget(manifest, seed, 'release-reliability/sand-eval-library-reliable.cjs');
  assert.notEqual(evalReliable.sha256, evalUnpatched.sha256, 'sand-eval-library-reliable.cjs is identical to unpatched twin');
  const evalText = evalReliable.bytes.toString('utf8');
  assert.ok(evalText.includes('Promise.allSettled([n.throw(i),r.close()])'), 'sand-eval-library-reliable.cjs missing stream fan-out guard');
  assert.ok(evalText.includes('agentId:t.getConversationId(),localMediaKind:t.subagentType'), 'sand-eval-library-reliable.cjs missing bot-id injection');
});

test('release-reliability/manifest.json entries have non-empty sha256 matching re-applied outputs and valid direct-bundle provenance', (t) => {
  const seed = process.env.ROKBOT_RECIPE_SEED || '/tmp/seed-f998b54/original';
  if (!existsSync(seed)) return t.skip(`seed bundle ${seed} not present; set ROKBOT_RECIPE_SEED to check`);
  const manifest = JSON.parse(readFileSync(join(RECIPES, 'manifest.json'), 'utf8'));

  const relManifestRaw = applyRecipeTarget(manifest, seed, 'release-reliability/manifest.json');
  const relManifest = JSON.parse(relManifestRaw.bytes.toString('utf8'));
  assert.equal(relManifest.status?.directBundle, true, 'release-reliability/manifest.json missing status.directBundle=true');
  assert.ok(Array.isArray(relManifest.files) && relManifest.files.length > 0, 'release-reliability/manifest.json has no files');

  const shaProblems = [];
  const appliedCache = new Map();
  for (const file of relManifest.files) {
    if (typeof file.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(file.sha256) || file.sha256 === EMPTY_SHA256) {
      shaProblems.push(`${file.name}: invalid or empty sha256 (${file.sha256})`);
      continue;
    }
    const target = `release-reliability/${file.name}`;
    const applied = applyRecipeTarget(manifest, seed, target);
    appliedCache.set(file.name, applied);
    if (applied.bytes.length === 0 || applied.sha256 === EMPTY_SHA256) {
      shaProblems.push(`${file.name}: re-applied output is empty`);
    } else if (applied.sha256 !== file.sha256) {
      shaProblems.push(`${file.name}: manifest sha256 ${file.sha256} !== re-applied ${applied.sha256}`);
    }
  }
  assert.deepEqual(shaProblems, [], `release-reliability/manifest.json integrity failures:\n${shaProblems.join('\n')}`);

  for (const file of relManifest.files) {
    if (!file.name.endsWith('provenance.json')) continue;
    const doc = JSON.parse(appliedCache.get(file.name).bytes.toString('utf8'));
    assert.equal(doc.directBundle, true, `${file.name}: expected directBundle=true`);
    assert.ok(Object.values(manifest.sourceSha256).includes(doc.sourceSha256), `${file.name}: unexpected sourceSha256`);
  }
});

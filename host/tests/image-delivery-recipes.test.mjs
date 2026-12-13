// Issue #100 shipped while its runtime half never reached the recipes. In direct-bundle mode,
// every release-reliability patch lands directly inside `release-reliability/sand-eval-library-reliable.cjs`
// and `release-reliability/host-library-reliable.cjs`.
//
// This reads the committed recipes under recipes/host/ and fails if the shipped reliable bundle
// lacks any image-delivery patch or matches its unpatched twin.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { join, resolve } from 'node:path';

import { DIRECT_RELIABILITY_SPECS } from '../recipes/generator/lib/reliability.mjs';

const HOST = resolve(import.meta.dirname, '..');
const RECIPES = join(HOST, 'recipes/host');
// The pinned f998b54 bundles every recipe is expressed against.
const SEED = process.env.ROKBOT_RECIPE_SEED || '/tmp/seed-f998b54/original';
const MANIFEST = JSON.parse(readFileSync(join(RECIPES, 'manifest.json'), 'utf8'));

/**
 * The recipe's own bytes for one target, rebuilt from its `ops` (`copy` = byte range of the pinned
 * source, `add` = literal bytes), which is the same walk `host/release/bytepatch.py` does.
 */
function recipeBytes(target) {
  const entry = (MANIFEST.files ?? []).find((f) => f.target === target);
  assert.ok(entry, `${target}: missing from recipes/host/manifest.json`);
  const recipe = JSON.parse(gunzipSync(readFileSync(join(RECIPES, entry.patch))));
  assert.equal(recipe.schema, 'rokbot-bytepatch/v1', `${entry.patch}: unexpected recipe schema`);
  const source = readFileSync(join(SEED, entry.source));
  const chunks = [];
  for (const op of recipe.ops) {
    if (op[0] === 'copy') chunks.push(source.subarray(op[1], op[1] + op[2]));
    else chunks.push(Buffer.from(op[1], 'base64'));
  }
  const built = Buffer.concat(chunks);
  assert.equal(createHash('sha256').update(built).digest('hex'), recipe.targetSha256, `${entry.patch}: recipe does not rebuild its own target`);
  assert.equal(built.length, recipe.targetBytes, `${entry.patch}: rebuilt length differs from targetBytes`);
  return built.toString('utf8');
}

const EXPECT_RELIABLE = [
  'let __deliv=c?.renderImageResult?.(S.result.value);if(__deliv!==void 0)return b="success",__deliv;',
  'case".avif":return"image/avif";',
  'r.push(()=>o())',
  'e.describeModels?',
  'Available Host image models:',
  'toolCallId:b.toolCallId',
  'bytes:__bytes',
  'renderImageResult:t.renderImageResult',
  'this.renderImageResult=e.renderImageResult',
  'this.ingestGeneratedImage=e.ingestGeneratedImage',
  'renderImageResult:()=>this.renderImageResult',
  'ingestGeneratedImage:()=>this.ingestGeneratedImage',
  'get renderImageResult(){return p.renderImageResult()}',
  'get ingestGeneratedImage(){return p.ingestGeneratedImage()}',
  'defineCommunicateTool:Ar,z:fwe',
];

test('release-reliability/sand-eval-library-reliable.cjs carries all image-delivery patches in committed recipe', (t) => {
  if (!existsSync(SEED)) return t.skip(`seed bundle ${SEED} not present; set ROKBOT_RECIPE_SEED to check`);
  const reliableText = recipeBytes('release-reliability/sand-eval-library-reliable.cjs');
  for (const needle of EXPECT_RELIABLE) {
    assert.ok(reliableText.includes(needle), `sand-eval-library-reliable.cjs: missing patched text ${JSON.stringify(needle)}`);
  }
  assert.ok(!reliableText.includes('defineCommunicateTool:Kr,z:{object:U}'),
    'sand-eval-library-reliable.cjs: still carries broken Kr / stub-zod in additionalTools');
  assert.ok(!reliableText.includes('await new Promise(o=>{r.push(o)})'),
    'sand-eval-library-reliable.cjs: still carries unpatched limiter queue push');

  const unpatchedText = recipeBytes('sand-eval-library.cjs');
  assert.ok(!unpatchedText.includes('let __deliv=c?.renderImageResult'), 'unpatched sand-eval-library.cjs should not carry renderImageResult');
  assert.ok(!unpatchedText.includes('r.push(()=>o())'), 'unpatched sand-eval-library.cjs should not carry limiter handover');
});

test('DIRECT_RELIABILITY_SPECS covers image-delivery patches on release-reliability/sand-eval-library-reliable.cjs', () => {
  const byId = new Map(DIRECT_RELIABILITY_SPECS.sandEval.map((spec) => [spec.id, spec]));
  for (const id of ['generate-image-delivery', 'runner-host-seams']) {
    const spec = byId.get(id);
    assert.ok(spec, `DIRECT_RELIABILITY_SPECS.sandEval missing ${id}`);
    assert.ok(spec.labels.length > 0);
  }
});

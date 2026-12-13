// Issue #100 depends on release-reliability patches over the pinned f998b54 bundle:
// - GenerateImage carries the Host-rendered image (renderImageResult), reference-image
//   MIME lookup, ordered waitQueue handover, and Host image model schema/options;
// - SandAgentRunner exposes the Host's image delivery seams to its turn tools and subagents.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { apply, normalize } from '../recipes/generator/lib/edits.mjs';
import { locateSandEvalSymbols } from '../recipes/generator/lib/locators.mjs';
import { DIRECT_RELIABILITY_SPECS, sandEvalReliableExtraEdits } from '../recipes/generator/lib/reliability.mjs';
import { loadSource } from '../recipes/generator/lib/source.mjs';

const SEED = process.env.ROKBOT_RECIPE_SEED || '/tmp/seed-f998b54/original';

test('DIRECT_RELIABILITY_SPECS declares GenerateImage and SandAgentRunner image-delivery patches', () => {
  const specs = Object.fromEntries(DIRECT_RELIABILITY_SPECS.sandEval.map((entry) => [entry.id, entry]));
  assert.ok(specs['generate-image-delivery']?.labels.includes('reliable:genimg-render-delivered'));
  assert.ok(specs['runner-host-seams']?.labels.includes('reliable:runner-image-fields'));
});

test('sandEvalReliableExtraEdits applies GenerateImage and SandAgentRunner image delivery patches to f998b54 sand-eval-runner.cjs', (t) => {
  const runnerPath = join(SEED, 'sand-eval-runner.cjs');
  if (!existsSync(runnerPath)) return t.skip(`seed bundle ${SEED} not present; set ROKBOT_RECIPE_SEED to check`);
  const source = loadSource(runnerPath, 'sand-eval-runner.cjs');
  const serLoc = locateSandEvalSymbols(source);
  const edits = sandEvalReliableExtraEdits(source, serLoc);
  const ordered = normalize({ length: source.bytes.length, name: source.name }, edits);
  const patched = apply(source.bytes, ordered).toString('utf8');

  assert.match(patched, /let __deliv=c\?\.renderImageResult\?\.\(S\.result\.value\);if\(__deliv!==void 0\)return b="success",__deliv;/);
  assert.match(patched, /case"\.avif":return"image\/avif";/);
  assert.match(patched, /createImageGenerationConcurrencyLimiter:[\s\S]{0,160}r\.push\(\(\)=>o\(\)\)/);
  assert.doesNotMatch(patched, /createImageGenerationConcurrencyLimiter:[\s\S]{0,160}r\.push\(o\)/);
  assert.match(patched, /job_id:A\(\)\.optional\(\)\.describe/);
  assert.match(patched, /toolCallId:b\.toolCallId/);
  assert.match(patched, /e\.describeModels\?/);
  assert.match(patched, /bytes:__bytes/);
  assert.match(patched, /renderImageResult:t\.renderImageResult/);

  assert.match(patched, /this\.renderImageResult=e\.renderImageResult,this\.ingestGeneratedImage=e\.ingestGeneratedImage/);
  assert.match(patched, /renderImageResult:\(\)=>this\.renderImageResult,ingestGeneratedImage:\(\)=>this\.ingestGeneratedImage/);
  assert.match(patched, /get renderImageResult\(\)\{return p\.renderImageResult\(\)\}/);
  assert.match(patched, /get ingestGeneratedImage\(\)\{return p\.ingestGeneratedImage\(\)\}/);
});

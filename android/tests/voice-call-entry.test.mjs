import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

import {
  ENABLED_DEFAULT_FEATURE_GATES,
  buildAndroidHbcRecipes,
  enableFeatureGateDefaults,
  findFeatureGateDefaultSites,
} from '../patchers/build-hbc-recipe.mjs';
import { decodeLiteralValues, readAllStrings, readLayout } from '../patchers/hbc-bundle.mjs';
import { applyBytepatch, patchHermesBundleSafely } from '../patchers/hermes.mjs';
import { entryBytes, readZip } from '../patchers/signing.mjs';

// The RN Voice Call entry (chat header / seats: useStartChatVoiceCall, useSeatsVoiceCallEntry,
// VoiceCallDial.canOfferStart) is gated by SandFeatureFlags.voiceCall = { name: "sand_voice_call",
// default: false }. Statsig is stubbed off, so resolveFeatureGate returns that default and the entry
// never appeared. The paired gateway-template flips only this default to true.
const NATIVE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROJECT_ROOT = path.resolve(NATIVE_ROOT, '..');
const RECIPES = path.join(NATIVE_ROOT, 'recipes');
const readRecipe = name => JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(RECIPES, name))).toString('utf8'));

// Official 1.27.0 (3283): SandFeatureFlags.voiceCall literal at literal-buffer offset 163785;
// its serialized `default` tag byte sits at this absolute offset (FALSE 0x21 -> TRUE 0x11).
const VOICE_CALL_DEFAULT_TAG_3283 = 23195844;
const TAG_FALSE_1 = 0x21;
const TAG_TRUE_1 = 0x11;

function targetByteAt(recipe, offset) {
  let target = 0;
  for (const op of recipe.ops) {
    if (op[0] === 'copy') {
      if (offset < target + op[2]) return { kind: 'copy', sourceOffset: op[1] + (offset - target) };
      target += op[2];
    } else {
      const raw = Buffer.from(op[1], 'base64');
      if (offset < target + raw.length) return { kind: 'add', value: raw[offset - target] };
      target += raw.length;
    }
  }
  return null;
}

test('only sand_voice_call has its default switched on', () => {
  assert.deepEqual(ENABLED_DEFAULT_FEATURE_GATES, ['sand_voice_call']);
});

test('committed 3283 gateway-template recipe writes sand_voice_call default = true', () => {
  const gateway = readRecipe('gateway-template-3283.hbc.gbp.gz');
  assert.deepEqual(targetByteAt(gateway, VOICE_CALL_DEFAULT_TAG_3283), { kind: 'add', value: TAG_TRUE_1 });
});

test('committed 3283 unpaired recipe keeps the stock default (copy from source)', () => {
  const unpaired = readRecipe('unpaired-3283.hbc.gbp.gz');
  assert.deepEqual(targetByteAt(unpaired, VOICE_CALL_DEFAULT_TAG_3283), { kind: 'copy', sourceOffset: VOICE_CALL_DEFAULT_TAG_3283 });
});

test('manifest.json and gateway-template-3283.json pin the regenerated 3283 recipe hashes', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(RECIPES, 'manifest.json'), 'utf8'));
  const byPatch = Object.fromEntries(manifest.resources.map(r => [r.patch, r]));
  for (const name of ['unpaired-3283.hbc.gbp.gz', 'gateway-template-3283.hbc.gbp.gz', 'gateway-template-3283.json.gbp.gz']) {
    const recipe = readRecipe(name);
    assert.equal(byPatch[name].targetSha256, recipe.targetSha256, name);
    assert.equal(byPatch[name].targetBytes, recipe.targetBytes, name);
    assert.equal(byPatch[name].sourceSha256, recipe.sourceSha256, name);
  }
  const meta = JSON.parse(fs.readFileSync(path.join(RECIPES, 'gateway-template-3283.json'), 'utf8'));
  assert.equal(meta.templateSha256, readRecipe('gateway-template-3283.hbc.gbp.gz').targetSha256);
});

const XAPK_127 = [
  process.env.ROKBOT_ANDROID_TEST_XAPK_127,
  path.join(PROJECT_ROOT, 'inputs/android/grok-bot-1.27.0.xapk'),
  path.join(os.homedir(), '.cache/rokbot-inputs/a127/grok-bot-1.27.0.xapk'),
].find(p => p && fs.existsSync(p)) || null;
const XAPK_126 = [
  process.env.ROKBOT_ANDROID_TEST_XAPK,
  path.join(PROJECT_ROOT, 'inputs/android/grok-bot-1.26.0.xapk'),
  path.join(os.homedir(), '.cache/rokbot-inputs/grok-bot-1.26.0.xapk'),
].find(p => p && fs.existsSync(p)) || null;

function officialBundle(xapkPath) {
  const xz = readZip(fs.readFileSync(xapkPath));
  const base = readZip(entryBytes(xz.entries.find(e => e.name === 'ai.x.grok.bot.apk')));
  return entryBytes(base.entries.find(e => e.name === 'assets/index.android.bundle'));
}

function voiceCallFlag(buf, literalOffset) {
  const L = readLayout(buf);
  const { values } = decodeLiteralValues(buf, L, L.lvOff, literalOffset, 2, readAllStrings(buf, L));
  return { name: values[0], default: values[1] };
}

test('1.27.0 (3283): paired bundle resolves sand_voice_call default true; unpaired stays false', { skip: !XAPK_127 && 'Official 1.27.0 (3283) XAPK not found' }, () => {
  const orig = officialBundle(XAPK_127);
  const [site] = findFeatureGateDefaultSites(orig);
  assert.equal(site.name, 'sand_voice_call');
  assert.equal(site.tagOffset, VOICE_CALL_DEFAULT_TAG_3283);
  assert.deepEqual(voiceCallFlag(orig, site.literalOffset), { name: 'sand_voice_call', default: false });

  const paired = patchHermesBundleSafely(orig, { host: 'http://127.0.0.1:18080', token: 'tok-voice', versionCode: 3283 });
  assert.equal(paired.bytepatchApplied, true);
  assert.equal(paired.mode, 'bytepatch-hbc-synthesized');
  assert.deepEqual(voiceCallFlag(paired.buffer, site.literalOffset), { name: 'sand_voice_call', default: true });

  // The gateway-template recipe changes nothing else in the literal value buffer (other gates keep
  // their stock defaults). Settings rebranding later edits literals of its own, so check the template.
  const template = applyBytepatch(orig, readRecipe('gateway-template-3283.hbc.gbp.gz'));
  const L = readLayout(orig);
  const diffs = [];
  for (let i = L.lvOff; i < L.okOff; i++) if (orig[i] !== template[i]) diffs.push(i);
  assert.deepEqual(diffs, [site.tagOffset]);

  const unpaired = applyBytepatch(orig, readRecipe('unpaired-3283.hbc.gbp.gz'));
  assert.deepEqual(voiceCallFlag(unpaired, site.literalOffset), { name: 'sand_voice_call', default: false });
});

test('1.27.0 (3283): builder reproduces the committed recipes byte for byte', { skip: !XAPK_127 && 'Official 1.27.0 (3283) XAPK not found' }, () => {
  const result = buildAndroidHbcRecipes(officialBundle(XAPK_127));
  assert.deepEqual(result.gatewayPatch, readRecipe('gateway-template-3283.hbc.gbp.gz'));
  assert.deepEqual(result.unpairedPatch, readRecipe('unpaired-3283.hbc.gbp.gz'));
  assert.deepEqual(result.gatewayMetaPatch, readRecipe('gateway-template-3283.json.gbp.gz'));
});

test('1.27.0 (3283): builder refuses a flag that is no longer a lone FALSE default', { skip: !XAPK_127 && 'Official 1.27.0 (3283) XAPK not found' }, () => {
  const orig = officialBundle(XAPK_127);
  const sites = findFeatureGateDefaultSites(orig);
  const flipped = enableFeatureGateDefaults(Buffer.from(orig), sites);
  assert.throws(() => findFeatureGateDefaultSites(flipped), /sand_voice_call default is true, expected false/);
  assert.throws(() => enableFeatureGateDefaults(flipped, sites), /default tag moved/);
  assert.throws(() => findFeatureGateDefaultSites(orig, ['sand_voice_call_missing_gate']), /Expected exactly 1/);
});

test('1.26.0 (3212): the same flag is found semantically (version-agnostic anchor)', { skip: !XAPK_126 && 'Official 1.26.0 (3212) XAPK not found' }, () => {
  const orig = officialBundle(XAPK_126);
  const [site] = findFeatureGateDefaultSites(orig);
  assert.equal(orig[site.tagOffset], TAG_FALSE_1);
  assert.deepEqual(voiceCallFlag(orig, site.literalOffset), { name: 'sand_voice_call', default: false });
  const flipped = enableFeatureGateDefaults(Buffer.from(orig), [site]);
  assert.deepEqual(voiceCallFlag(flipped, site.literalOffset), { name: 'sand_voice_call', default: true });
});

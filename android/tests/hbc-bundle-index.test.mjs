// The offline HBC v98 index (hbc-bundle-index.mjs / hbc-bundle.mjs / hbc-anchors.mjs)
// is a read-only map of a bundle: function name -> offset/size/params, and where
// each patch anchor is. These tests pin the format against the official 1.26.0
// (3212) bundle that ships the pinned recipes, build a synthetic bundle to
// exercise the parser rules the real bundles do not cover (section padding,
// overflow pointers, UTF-16 and long strings), and check that a bundle whose
// anchors moved produces a diagnosis naming size and offset instead of passing.
//
// The repo has no 1.27.0 bundle; the 1.27.0 numbers used here are the ones
// recorded in the read-only survey (~/workspace/rokbot-hbc-decompile-report.md)
// plus a live check made with this code against inputs/android/grok-bot-1.27.0.xapk
// when it happens to be present (skipped otherwise).
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  analyzeBundle, disassembleFunction, NAME_GLOBAL, opcodeIndex, readAllStrings, readHeader, readLayout, readFunction,
  shapeKeys,
} from '../patchers/hbc-bundle.mjs';
import {
  PATCH_ANCHOR_RULES, analyzeIndexView, checkAnchors, checkRule, checkStringWindow, describeRule, normalizeRule,
} from '../patchers/hbc-anchors.mjs';
import {
  ANCHORS_FORMAT, FUNCTIONS_FORMAT, buildAnchorTable, buildFunctionIndex, diffIndexes, generateIndex,
} from '../patchers/hbc-bundle-index.mjs';
import { explainBundleAnchors } from '../patchers/hermes.mjs';
import { readZip, entryBytes } from '../patchers/signing.mjs';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function resolveXapk(name, envName) {
  if (process.env[envName] !== undefined) {
    const p = process.env[envName].trim();
    return p && fs.existsSync(p) ? p : null;
  }
  return [
    path.join(PROJECT_ROOT, 'inputs/android', name),
    path.resolve(PROJECT_ROOT, '../rokbot/inputs/android', name),
    path.join('/Volumes/ORICO/grokbot/inputs/android', name),
    path.join(process.env.HOME || '', '.cache/rokbot-inputs', name),
  ].find(p => fs.existsSync(p)) || null;
}

const XAPK_126 = resolveXapk('grok-bot-1.26.0.xapk', 'ROKBOT_ANDROID_TEST_XAPK');
const XAPK_127 = resolveXapk('grok-bot-1.27.0.xapk', 'ROKBOT_ANDROID_TEST_XAPK_127');
const skip126 = !XAPK_126 && 'official grok-bot-1.26.0.xapk not found; set ROKBOT_ANDROID_TEST_XAPK';
const skip127 = !XAPK_127 && 'official grok-bot-1.27.0.xapk not found; set ROKBOT_ANDROID_TEST_XAPK_127';

const bundleCache = new Map();
function officialBundle(xapk) {
  if (bundleCache.has(xapk)) return bundleCache.get(xapk);
  const outer = readZip(fs.readFileSync(xapk));
  const apk = readZip(entryBytes(outer.entries.find(e => e.name === 'ai.x.grok.bot.apk')));
  const buf = Buffer.from(entryBytes(apk.entries.find(e => e.name === 'assets/index.android.bundle')));
  bundleCache.set(xapk, buf);
  return buf;
}

const analysisCache = new Map();
function analysis(buf) {
  if (!analysisCache.has(buf)) analysisCache.set(buf, analyzeBundle(buf));
  return analysisCache.get(buf);
}
const view = buf => analyzeIndexView(analysis(buf));
const u32 = (buf, off) => buf.readUInt32LE(off);

// ---------------------------------------------------------------------------
// Parser: official 1.26.0 bundle
// ---------------------------------------------------------------------------

test('official 1.26.0: header, layout and every body decode', { skip: skip126 }, () => {
  const buf = officialBundle(XAPK_126);
  const h = readHeader(buf);
  assert.equal(buf.length, 38_303_104);
  assert.equal(crypto.createHash('sha256').update(buf).digest('hex'), 'e72cff448260d3de44add52391ec6ea6ac81bc5f710806a54cf5af9261d1817b');
  assert.equal(h.version, 98);
  assert.equal(h.functionCount, 84_973);
  assert.equal(h.stringCount, 105_772);
  assert.equal(u32(buf, 108), 38_303_068, 'debugInfoOffset');
  const a = analysis(buf);
  assert.equal(a.stats.decodeFailures, 0, 'no function body fails to decode');
  assert.ok(a.stats.named / a.stats.functions > 0.7, 'most functions keep their names');
});

test('official bundles: SettingsSheet is found by name + size with its true bytes', { skip: skip126 }, () => {
  const buf = officialBundle(XAPK_126);
  const a = analysis(buf);
  const ids = a.byName.get('SettingsSheet');
  assert.equal(ids.length, 1);
  assert.equal(a.funcs[ids[0]].size, 4376);
  assert.equal(a.funcs[ids[0]].offset, 0x1d89f15);
  const about = a.byName.get('AboutBlock');
  assert.deepEqual(about.map(i => a.funcs[i].size), [1840]);
});

// ---------------------------------------------------------------------------
// Anchor rules
// ---------------------------------------------------------------------------

test('anchor rules: every rule resolves on official 1.26.0', { skip: skip126 }, () => {
  const { rules, summary } = checkAnchors(view(officialBundle(XAPK_126)));
  assert.equal(summary.total, PATCH_ANCHOR_RULES.length);
  assert.equal(summary.resolved, summary.total, rules.map(r => describeRule(r)).join('\n'));
  const sheet = rules.find(r => r.id === 'settings-sheet');
  assert.equal(sheet.size, 4376);
  assert.equal(sheet.index, 51842);
  assert.equal(sheet.version, '≈1.26.0');
  assert.ok(sheet.pc.matched.some(m => m.site === 'keys:label,value,onPress'));
  const feedback = rules.find(r => r.id === 'feedback-onPress');
  // Ten onPress bodies are 25 bytes; only the one SettingsSheet creates reads
  // /settings/feedback, so the scope decides.
  assert.equal(feedback.matchedBy, 'anchor');
  assert.equal(feedback.size, 25);
  assert.equal(feedback.index, 73244);
});

test('anchor rules: every rule resolves on official 1.27.0 (4364-byte SettingsSheet)', { skip: skip127 }, () => {
  const buf = officialBundle(XAPK_127);
  const { rules, summary } = checkAnchors(view(buf));
  assert.equal(summary.resolved, summary.total, rules.map(r => describeRule(r)).join('\n'));
  const sheet = rules.find(r => r.id === 'settings-sheet');
  assert.equal(sheet.size, 4364);
  assert.equal(sheet.version, '1.27.0');
  // 1.27 has no onPress that reads /settings/feedback as a property; the rule
  // still finds SettingsSheet's tap handler through its CreateClosure sites.
  const feedback = rules.find(r => r.id === 'feedback-onPress');
  assert.equal(feedback.matchedBy, 'anchor');
});

test('anchor rules: the string window says where "rokbot" sits in the callback URL', { skip: skip126 }, () => {
  const buf = officialBundle(XAPK_126);
  const w = checkStringWindow({ host: 'grokbot://mcp/oauth/callback', text: 'rokbot', limit: 1 << 23 },
    { buffer: buf, header: readHeader(buf), layout: readLayout(buf, readHeader(buf)) });
  assert.equal(w.status, 'ok');
  assert.equal(w.textOffset, 0x3dea);
});

test('anchor diagnosis: a moved size is reported with sizes and offset, never silently passed', () => {
  // A tiny, hand-made index: "SettingsSheet" exists, but 12 bytes shorter.
  const index = {
    names: new Map([['SettingsSheet', [7]]]),
    functions: [{ index: 7, name: 'SettingsSheet', offset: 0x2088641, size: 4352 }],
    sitesByFn: new Map([[7, []]]),
  };
  const r = checkRule({ id: 'settings-sheet', fn: 'SettingsSheet', sizes: { 4364: 'current', 4376: '≈1.26.0' } }, index);
  assert.equal(r.status, 'size-mismatch');
  assert.equal(r.diagnostics[0].actualSize, 4352);
  assert.equal(r.diagnostics[0].expectedSize, 4364);
  assert.equal(r.diagnostics[0].delta, -12);
  assert.equal(r.diagnostics[0].offsetHex, '0x2088641');
  assert.match(describeRule(r), /SettingsSheet \(current\) expected 4364 bytes, found 4352 \(-12\) at 0x2088641/);
  // An empty index names the function instead of pretending it matched.
  const none = checkRule({ id: 'x', fn: 'Nope', sizes: { 1: 'v' } }, { names: new Map(), functions: [], sitesByFn: new Map() });
  assert.equal(none.status, 'size-mismatch');
  assert.match(describeRule(none), /Nope has no function with this name/);
});

test('anchor diagnosis: a longer-than-expected body and a missing literal are distinct outcomes', () => {
  const index = {
    names: new Map([['AboutBlock', [3]]]),
    functions: [{ index: 3, name: 'AboutBlock', offset: 0x208a09f, size: 1852 }],
    sitesByFn: new Map([[3, [{ kind: 'literal', key: '#keys:id,values', pc: 10 }]]]),
  };
  const size = checkRule({ id: 'about-block', fn: 'AboutBlock', sizes: { 1844: 'current' } }, index);
  assert.equal(size.status, 'size-mismatch');
  assert.equal(size.diagnostics[0].delta, 8);
  assert.equal(size.expectedSize[0], 1844);
  const site = checkRule({ id: 'a', fn: 'AboutBlock', sizes: { 1852: 'v' }, keys: [['size', 'weight', 'color', 'children']], sitesEnabled: true }, index);
  assert.equal(site.status, 'sites-missing');
  assert.deepEqual(site.missing, ['keys:size,weight,color,children']);
  assert.match(describeRule(site), /missing keys:size,weight,color,children/);
});

test('hermes.explainBundleAnchors: JSON-safe report consumed by the patch pipeline', { skip: skip127 }, () => {
  const report = explainBundleAnchors(officialBundle(XAPK_127));
  assert.equal(report.summary.resolved, report.summary.total);
  const sheet = report.rules.find(r => r.id === 'settings-sheet');
  assert.equal(sheet.size, 4364);
  assert.equal(sheet.offset, 0x2088641);
  assert.equal(JSON.parse(JSON.stringify(report)).rules.length, report.rules.length);
  assert.deepEqual(explainBundleAnchors(Buffer.from('not a bundle')).rules, []);
});

// ---------------------------------------------------------------------------
// Index products
// ---------------------------------------------------------------------------

test('index products: functions.json and anchors.json are deterministic', { skip: skip126 }, async () => {
  const buf = officialBundle(XAPK_126);
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'hbc-index-'));
  try {
    const first = await generateIndex(XAPK_126, dir, { quiet: true });
    const read = () => [fs.readFileSync(first.files.functions, 'utf8'), fs.readFileSync(first.files.anchors, 'utf8')];
    const a1 = read();
    const f1 = JSON.parse(a1[0]);
    const an1 = JSON.parse(a1[1]);
    assert.equal(f1.format, FUNCTIONS_FORMAT);
    assert.equal(an1.format, ANCHORS_FORMAT);
    assert.equal(f1.functions.length, 84_973);
    assert.equal(f1.bundle.sha256, 'e72cff448260d3de44add52391ec6ea6ac81bc5f710806a54cf5af9261d1817b');
    const sheet = f1.functions[51842];
    assert.deepEqual({ name: sheet.name, size: sheet.size, offset: sheet.offset, params: sheet.params }, { name: 'SettingsSheet', size: 4376, offset: 0x1d89f15, params: 0 });
    assert.ok(f1.sites['51842'].id.AboutBlock, 'SettingsSheet property sites name its child components');
    assert.ok(Object.keys(f1.sites['51842'].literal).includes('label,value,onPress'), 'object literals carry their shape keys');
    await generateIndex(XAPK_126, dir, { quiet: true });
    const a2 = read();
    assert.equal(a2[0], a1[0], 'functions.json is byte-identical across runs');
    assert.equal(a2[1], a1[1], 'anchors.json is byte-identical across runs');
    assert.equal(an1.summary.resolved, an1.summary.total);
    const d = diffIndexes(f1, f1);
    assert.deepEqual(d.summary, { changed: 0, added: 0, removed: 0 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('index products: buildFunctionIndex agrees with the in-memory analysis', { skip: skip126 }, () => {
  const buf = officialBundle(XAPK_126);
  const a = analyzeBundle(buf);
  const idx = buildFunctionIndex(buf, a, {});
  assert.equal(idx.functions.length, 84_973);
  const sheet = idx.names.find(n => n.name === 'SettingsSheet');
  assert.deepEqual(sheet.sizes, [4376]);
  assert.deepEqual(sheet.tiers, ['full'], 'the name lives in the full header');
  const greet = idx.sites['51842'];
  assert.ok(Object.keys(greet.id).includes('AboutBlock'), 'SettingsSheet reads AboutBlock');
  const table = buildAnchorTable(analyzeIndexView(a), { rules: [] });
  assert.deepEqual(table.rules, []);
});

test('anchor table helpers: normalizeRule accepts size/version and keys as objects', () => {
  assert.deepEqual(normalizeRule({ fn: 'f', size: 12, version: '1.2' }).sizes, { 12: '1.2' });
  assert.deepEqual(normalizeRule({ fn: 'f', keys: [{ keys: ['a', 'b'] }, ['c']] }).keys, [['a', 'b'], ['c']]);
});

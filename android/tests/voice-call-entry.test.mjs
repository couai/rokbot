import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

import {
  BACKEND_LOCAL_BYPASS_RPCS,
  BACKEND_LOCAL_BYPASS_SLASHED_RPCS,
  ENABLED_DEFAULT_FEATURE_GATES,
  OPTIONAL_ENABLED_DEFAULT_FEATURE_GATES,
  buildAndroidHbcRecipes,
  buildBackendCallBody,
  discoverHbcAnchors,
  enableFeatureGateDefaults,
  findFeatureGateDefaultSites,
  parseHbcV98,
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

test('manifest.json and gateway-template-*.json pin the regenerated recipe hashes', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(RECIPES, 'manifest.json'), 'utf8'));
  const byPatch = Object.fromEntries(manifest.resources.map(r => [r.patch, r]));
  for (const name of ['unpaired-3590.hbc.gbp.gz', 'gateway-template-3590.hbc.gbp.gz', 'gateway-template-3590.json.gbp.gz']) {
    const recipe = readRecipe(name);
    assert.equal(byPatch[name].targetSha256, recipe.targetSha256, name);
    assert.equal(byPatch[name].targetBytes, recipe.targetBytes, name);
    assert.equal(byPatch[name].sourceSha256, recipe.sourceSha256, name);
  }
  for (const suffix of ['3283', '3590']) {
    const meta = JSON.parse(fs.readFileSync(path.join(RECIPES, `gateway-template-${suffix}.json`), 'utf8'));
    assert.equal(meta.templateSha256, readRecipe(`gateway-template-${suffix}.hbc.gbp.gz`).targetSha256, suffix);
  }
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

  // The gateway-template recipe changes nothing else in the literal value buffer (unrelated gates
  // and shared-literal gates keep their stock bytes). Settings rebranding later edits literals of its own.
  const expectedLiteralTags = [
    site.tagOffset,
    ...findFeatureGateDefaultSites(orig, OPTIONAL_ENABLED_DEFAULT_FEATURE_GATES, { optional: true })
      .filter(s => s.mode === 'literal-tag')
      .map(s => s.tagOffset),
  ].sort((a, b) => a - b);
  const template = applyBytepatch(orig, readRecipe('gateway-template-3283.hbc.gbp.gz'));
  const L = readLayout(orig);
  const diffs = [];
  for (let i = L.lvOff; i < L.okOff; i++) if (orig[i] !== template[i]) diffs.push(i);
  assert.deepEqual(diffs, expectedLiteralTags);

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

test('voice call RPC bypasses include VoiceCallHarnessSession/Tool and Record/GetGrokBotVoiceCall', () => {
  assert.ok(BACKEND_LOCAL_BYPASS_RPCS.includes('aiserver.v1.GrokBotService/RecordGrokBotVoiceCall'));
  assert.ok(BACKEND_LOCAL_BYPASS_RPCS.includes('aiserver.v1.GrokBotService/GetGrokBotVoiceCall'));
  assert.deepEqual(BACKEND_LOCAL_BYPASS_SLASHED_RPCS, [
    '/aiserver.v1.GrokBotService/VoiceCallHarnessSession',
    '/aiserver.v1.GrokBotService/VoiceCallHarnessTool',
  ]);
  for (const name of ['R8OkHttpInterceptor.java', 'R8OkHttpInterceptor126.java', 'R8OkHttpInterceptor127.java', 'NetworkInterceptor.java']) {
    const src = fs.readFileSync(path.join(NATIVE_ROOT, 'companion/src/main/java/dev/rokbot/nativeapp', name), 'utf8');
    assert.match(src, /localVoiceHarnessResponseJson\(/, `${name} handles VoiceCallHarness locally`);
    assert.match(src, /isVoiceCallRecordRpc\(/, `${name} routes Record/GetGrokBotVoiceCall`);
  }
});

test('BackendClient.call bypass bytecode compiles cleanly for 1.27.0 (3283) and 1.26.0 (3212)', () => {
  for (const [label, xapkPath] of [['1.27.0', XAPK_127], ['1.26.0', XAPK_126]]) {
    if (!xapkPath) continue;
    const orig = officialBundle(xapkPath);
    const hbc = parseHbcV98(orig);
    const { anchors } = discoverHbcAnchors(orig);
    const callBody = buildBackendCallBody(hbc, anchors.callInner);
    const callPublicBody = buildBackendCallBody(hbc, anchors.callPublicInner);
    assert.ok(Buffer.isBuffer(callBody) && callBody.length > 0, `${label} BackendClient.call built`);
    assert.ok(Buffer.isBuffer(callPublicBody) && callPublicBody.length > 0, `${label} BackendClient.callPublic built`);
  }
});

const VOICE_ORG_JSON_SHIM = {
  'org/json/JSONObject.java': `package org.json;
import java.util.*;
public class JSONObject {
  public static final Object NULL = new Object() { @Override public String toString() { return "null"; } };
  final Map<String, Object> map;
  public JSONObject() { this.map = new LinkedHashMap<>(); }
  public JSONObject(String json) { this(asMap(Mini.parse(json))); }
  @SuppressWarnings("unchecked") static Map<String, Object> asMap(Object o) {
    if (!(o instanceof Map)) throw new RuntimeException("not an object");
    return (Map<String, Object>) o;
  }
  JSONObject(Map<String, Object> m) { this.map = m; }
  public boolean has(String k) { return map.containsKey(k); }
  public boolean isNull(String k) { Object v = map.get(k); return v == null || v == NULL; }
  public Object opt(String k) { Object v = map.get(k); if (v instanceof Map) return new JSONObject((Map) v); if (v instanceof List) return new JSONArray((List) v); return v; }
  public Object remove(String k) { return map.remove(k); }
  public JSONObject put(String k, Object v) {
    if (v instanceof JSONObject) map.put(k, ((JSONObject) v).map);
    else if (v instanceof JSONArray) map.put(k, ((JSONArray) v).list);
    else map.put(k, v == null ? NULL : v);
    return this;
  }
  public JSONObject put(String k, boolean v) { map.put(k, Boolean.valueOf(v)); return this; }
  public JSONObject put(String k, int v) { map.put(k, Integer.valueOf(v)); return this; }
  public JSONObject put(String k, long v) { map.put(k, Long.valueOf(v)); return this; }
  public JSONObject put(String k, double v) { map.put(k, Double.valueOf(v)); return this; }
  public String getString(String k) { Object v = map.get(k); if (v == null || v == NULL) throw new RuntimeException("missing " + k); return String.valueOf(v); }
  public int getInt(String k) { return optInt(k, 0); }
  public long getLong(String k) { return optLong(k, 0L); }
  public boolean getBoolean(String k) { return optBoolean(k, false); }
  @SuppressWarnings("unchecked") public JSONObject getJSONObject(String k) { Object v = map.get(k); if (!(v instanceof Map)) throw new RuntimeException("not object " + k); return new JSONObject((Map<String, Object>) v); }
  @SuppressWarnings("unchecked") public JSONArray getJSONArray(String k) { Object v = map.get(k); if (!(v instanceof List)) throw new RuntimeException("not array " + k); return new JSONArray((List<Object>) v); }
  public String optString(String k) { return optString(k, ""); }
  public String optString(String k, String d) { Object v = map.get(k); return v == null || v == NULL ? d : String.valueOf(v); }
  public long optLong(String k) { return optLong(k, 0L); }
  public long optLong(String k, long d) { Object v = map.get(k); return v instanceof Number ? ((Number) v).longValue() : d; }
  public int optInt(String k) { return optInt(k, 0); }
  public int optInt(String k, int d) { Object v = map.get(k); return v instanceof Number ? ((Number) v).intValue() : d; }
  public double optDouble(String k) { return optDouble(k, Double.NaN); }
  public double optDouble(String k, double d) { Object v = map.get(k); return v instanceof Number ? ((Number) v).doubleValue() : d; }
  public boolean optBoolean(String k) { return optBoolean(k, false); }
  public boolean optBoolean(String k, boolean d) { Object v = map.get(k); return v instanceof Boolean ? (Boolean) v : d; }
  @SuppressWarnings("unchecked") public JSONObject optJSONObject(String k) { Object v = map.get(k); return v instanceof Map ? new JSONObject((Map<String, Object>) v) : null; }
  @SuppressWarnings("unchecked") public JSONArray optJSONArray(String k) { Object v = map.get(k); return v instanceof List ? new JSONArray((List<Object>) v) : null; }
  public Iterator<String> keys() { return map.keySet().iterator(); }
  public int length() { return map.size(); }
  public JSONArray names() { return map.isEmpty() ? null : new JSONArray(new ArrayList<>(map.keySet())); }
  @Override public String toString() { return Mini.stringify(map); }
}`,
  'org/json/JSONArray.java': `package org.json;
import java.util.*;
public class JSONArray {
  final List<Object> list;
  public JSONArray() { this.list = new ArrayList<>(); }
  public JSONArray(String json) { this(asList(Mini.parse(json))); }
  public JSONArray(Collection<?> c) { this.list = new ArrayList<>(c); }
  @SuppressWarnings("unchecked") static List<Object> asList(Object o) {
    if (!(o instanceof List)) throw new RuntimeException("not an array");
    return (List<Object>) o;
  }
  JSONArray(List<Object> l) { this.list = l; }
  public int length() { return list.size(); }
  public boolean isNull(int i) { Object v = opt(i); return v == null || v == JSONObject.NULL; }
  public Object remove(int i) { return i >= 0 && i < list.size() ? list.remove(i) : null; }
  public JSONArray put(Object v) {
    if (v instanceof JSONObject) list.add(((JSONObject) v).map);
    else if (v instanceof JSONArray) list.add(((JSONArray) v).list);
    else list.add(v == null ? JSONObject.NULL : v);
    return this;
  }
  public JSONArray put(int v) { list.add(Integer.valueOf(v)); return this; }
  public JSONArray put(long v) { list.add(Long.valueOf(v)); return this; }
  public JSONArray put(boolean v) { list.add(Boolean.valueOf(v)); return this; }
  public Object opt(int i) { return i >= 0 && i < list.size() ? list.get(i) : null; }
  public String getString(int i) { Object v = opt(i); if (v == null || v == JSONObject.NULL) throw new RuntimeException("missing " + i); return String.valueOf(v); }
  @SuppressWarnings("unchecked") public JSONObject getJSONObject(int i) { Object v = opt(i); if (!(v instanceof Map)) throw new RuntimeException("not object " + i); return new JSONObject((Map<String, Object>) v); }
  public String optString(int i) { return optString(i, ""); }
  public String optString(int i, String d) { Object v = opt(i); return v == null || v == JSONObject.NULL ? d : String.valueOf(v); }
  public int optInt(int i) { return optInt(i, 0); }
  public int optInt(int i, int d) { Object v = opt(i); return v instanceof Number ? ((Number) v).intValue() : d; }
  public long optLong(int i) { return optLong(i, 0L); }
  public long optLong(int i, long d) { Object v = opt(i); return v instanceof Number ? ((Number) v).longValue() : d; }
  public boolean optBoolean(int i) { return optBoolean(i, false); }
  public boolean optBoolean(int i, boolean d) { Object v = opt(i); return v instanceof Boolean ? (Boolean) v : d; }
  @SuppressWarnings("unchecked") public JSONObject optJSONObject(int i) { Object v = opt(i); return v instanceof Map ? new JSONObject((Map<String, Object>) v) : null; }
  @Override public String toString() { return Mini.stringify(list); }
}`,
  'org/json/Mini.java': `package org.json;
import java.util.*;
final class Mini {
  final String s; int i;
  Mini(String s) { this.s = s; }
  static Object parse(String s) { return new Mini(s).val(); }
  void ws() { while (i < s.length() && Character.isWhitespace(s.charAt(i))) i++; }
  Object val() {
    ws(); char c = s.charAt(i);
    if (c == '{') { i++; Map<String, Object> m = new LinkedHashMap<>(); ws(); if (s.charAt(i) == '}') { i++; return m; }
      while (true) { ws(); String k = str(); ws(); i++; m.put(k, val()); ws(); if (s.charAt(i++) == '}') return m; } }
    if (c == '[') { i++; List<Object> l = new ArrayList<>(); ws(); if (s.charAt(i) == ']') { i++; return l; }
      while (true) { l.add(val()); ws(); if (s.charAt(i++) == ']') return l; } }
    if (c == '"') return str();
    if (s.startsWith("true", i)) { i += 4; return Boolean.TRUE; }
    if (s.startsWith("false", i)) { i += 5; return Boolean.FALSE; }
    if (s.startsWith("null", i)) { i += 4; return JSONObject.NULL; }
    int start = i; while (i < s.length() && "0123456789.-+eE".indexOf(s.charAt(i)) >= 0) i++;
    String n = s.substring(start, i);
    return n.matches("-?\\\\d+") ? (Object) Long.parseLong(n) : (Object) Double.parseDouble(n);
  }
  String str() {
    i++; StringBuilder b = new StringBuilder();
    while (true) { char c = s.charAt(i++); if (c == '"') return b.toString();
      if (c == '\\\\') { char e = s.charAt(i++); if (e == 'u') { b.append((char) Integer.parseInt(s.substring(i, i + 4), 16)); i += 4; }
        else b.append(e == 'n' ? '\\n' : e == 't' ? '\\t' : e == 'r' ? '\\r' : e); }
      else b.append(c); }
  }
  static String stringify(Object v) {
    if (v == null || v == JSONObject.NULL) return "null";
    if (v instanceof Boolean || v instanceof Number) return v.toString();
    if (v instanceof JSONObject) return v.toString();
    if (v instanceof JSONArray) return v.toString();
    if (v instanceof Map) {
      StringBuilder sb = new StringBuilder("{");
      boolean first = true;
      for (Object entryObj : ((Map<?, ?>) v).entrySet()) {
        Map.Entry<?, ?> e = (Map.Entry<?, ?>) entryObj;
        if (!first) sb.append(',');
        first = false;
        sb.append(quote(String.valueOf(e.getKey()))).append(':').append(stringify(e.getValue()));
      }
      return sb.append('}').toString();
    }
    if (v instanceof List) {
      StringBuilder sb = new StringBuilder("[");
      boolean first = true;
      for (Object item : (List<?>) v) {
        if (!first) sb.append(',');
        first = false;
        sb.append(stringify(item));
      }
      return sb.append(']').toString();
    }
    return quote(String.valueOf(v));
  }
  static String quote(String str) {
    StringBuilder sb = new StringBuilder("\\"");
    for (int k = 0; k < str.length(); k++) {
      char c = str.charAt(k);
      if (c == '\\\\' || c == '"') sb.append('\\\\').append(c);
      else if (c == '\\n') sb.append("\\\\n");
      else if (c == '\\r') sb.append("\\\\r");
      else if (c == '\\t') sb.append("\\\\t");
      else sb.append(c);
    }
    return sb.append('"').toString();
  }
}`,
};

test('GatewayEndpointRouter (JVM): voice harness local responses, record/get RPC routing and body normalization', (t) => {
  const sdkRoot = [process.env.ANDROID_HOME, path.join(os.homedir(), 'Library/Android/sdk')]
    .find(dir => dir && fs.existsSync(path.join(dir, 'platforms/android-36/android.jar')));
  const javac = ['javac', '/Applications/Android Studio.app/Contents/jbr/Contents/Home/bin/javac']
    .find(bin => { try { return cp.spawnSync(bin, ['-version']).status === 0; } catch { return false; } });
  if (!sdkRoot || !javac) return t.skip('Android SDK (android-36) and JDK are required');
  const java = javac.endsWith('javac') ? javac.slice(0, -1) : 'java';
  const androidJar = path.join(sdkRoot, 'platforms/android-36/android.jar');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-voice-router-jvm-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const shimSrc = path.join(tmp, 'shim-src');
  const classes = path.join(tmp, 'classes');
  fs.mkdirSync(shimSrc);
  fs.mkdirSync(classes);
  const shimFiles = [];
  for (const [rel, body] of Object.entries(VOICE_ORG_JSON_SHIM)) {
    const out = path.join(shimSrc, rel);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, body);
    shimFiles.push(out);
  }
  cp.execFileSync(javac, ['--release', '17', '-encoding', 'UTF-8', '-d', classes, ...shimFiles], { stdio: 'pipe' });

  const companionFiles = [];
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.java')) companionFiles.push(full);
    }
  };
  walk(path.join(NATIVE_ROOT, 'companion/compile-stubs/src/main/java'));
  walk(path.join(NATIVE_ROOT, 'companion/src/main/java'));

  const harness = path.join(tmp, 'VoiceRouterHarness.java');
  fs.writeFileSync(harness, `package dev.rokbot.nativeapp;
import org.json.JSONObject;
import java.nio.charset.StandardCharsets;

public class VoiceRouterHarness {
  static void eq(Object actual, Object expected, String label) {
    if (actual == null ? expected != null : !actual.equals(expected)) {
      throw new AssertionError(label + ": expected <" + expected + "> got <" + actual + ">");
    }
  }
  static void ok(boolean cond, String label) { if (!cond) throw new AssertionError(label); }
  public static void main(String[] args) throws Exception {
    ok(GatewayEndpointRouter.shouldObserveAgentIdPath(GatewayEndpointRouter.VOICE_CALL_HARNESS_SESSION_RPC), "observe harness session agentId");
    String sessionJson = GatewayEndpointRouter.localVoiceHarnessResponseJson(GatewayEndpointRouter.VOICE_CALL_HARNESS_SESSION_RPC);
    ok(sessionJson != null, "session json non-null");
    JSONObject sObj = new JSONObject(sessionJson);
    eq(sObj.optBoolean("hasOverheard", true), false, "hasOverheard");
    ok(sObj.optJSONArray("tools") != null, "tools array");
    ok(sObj.optJSONObject("greeting") != null, "greeting obj");
    ok(sObj.optJSONObject("receipt") != null && sObj.getJSONObject("receipt").optJSONObject("output") != null, "receipt obj");

    String toolJson = GatewayEndpointRouter.localVoiceHarnessResponseJson(GatewayEndpointRouter.VOICE_CALL_HARNESS_TOOL_RPC);
    JSONObject tObj = new JSONObject(toolJson);
    eq(tObj.optString("kind"), "VOICE_CALL_HARNESS_TOOL_OUTCOME_KIND_SERVED", "tool kind");
    ok(tObj.optJSONObject("output") != null, "tool output");
    eq(GatewayEndpointRouter.localVoiceHarnessResponseJson("/other"), null, "other path null");

    ok(GatewayEndpointRouter.isVoiceCallRecordRpc(GatewayEndpointRouter.RECORD_VOICE_CALL_RPC), "record rpc");
    ok(GatewayEndpointRouter.isVoiceCallRecordRpc(GatewayEndpointRouter.GET_VOICE_CALL_RPC), "get rpc");
    eq(GatewayEndpointRouter.rewriteRpcPath(GatewayEndpointRouter.RECORD_VOICE_CALL_RPC), "/api/recordVoiceCall", "rewrite record");
    eq(GatewayEndpointRouter.rewriteRpcPath(GatewayEndpointRouter.GET_VOICE_CALL_RPC), "/api/getVoiceCall", "rewrite get");

    byte[] norm = GatewayEndpointRouter.normalizeGetVoiceCallBody("{\\"agentId\\":\\"bot-9\\"}".getBytes(StandardCharsets.UTF_8));
    JSONObject nObj = new JSONObject(new String(norm, StandardCharsets.UTF_8));
    eq(nObj.optString("id"), "bot-9", "copied agentId -> id");
    eq(nObj.optString("agentId"), "bot-9", "kept agentId");
    System.out.println("VOICE_ROUTER_JVM_OK");
  }
}`);
  cp.execFileSync(javac, ['--release', '17', '-encoding', 'UTF-8', '-nowarn', '-cp', `${classes}:${androidJar}`, '-d', classes, ...companionFiles, harness], { stdio: 'pipe' });
  const out = cp.execFileSync(java, ['-cp', `${classes}:${androidJar}`, 'dev.rokbot.nativeapp.VoiceRouterHarness'], { encoding: 'utf8' });
  assert.match(out, /VOICE_ROUTER_JVM_OK/);
});

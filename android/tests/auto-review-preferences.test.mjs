import assert from 'node:assert/strict';
import cp from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  BACKEND_LOCAL_BYPASS_RPCS,
  BACKEND_LOCAL_BYPASS_SLASHED_RPCS,
  buildBackendCallBody,
  discoverHbcAnchors,
} from '../patchers/build-hbc-recipe.mjs';
import { patchHermesBundleSafely } from '../patchers/hermes.mjs';
import { entryBytes, readZip } from '../patchers/signing.mjs';
import { HbcVm } from './hbc-vm.mjs';

// The 1.26/1.27 RN Auto-review switch reads two cloud preference RPCs first; when both fail it
// locks the switch ("Couldn't check your team settings" + Retry). Once paired, BackendClient.call
// / callPublic bypasses cloud OAuth for both RPCs and the companion interceptor answers them on the
// device with 200 `{}` (no team, no cloud-agent settings), as iOS RBLocalPreferenceResponse does.
const NATIVE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE_DIR = path.join(NATIVE_ROOT, 'companion/src/main/java/dev/rokbot/nativeapp');
const PREFERENCE_RPCS = [
  '/aiserver.v1.DashboardService/GetTeamAdminSettingsOrEmptyIfNotInTeam',
  '/aiserver.v1.BackgroundComposerService/GetBackgroundComposerUserSettings',
];
const HBC_PREFERENCE_RPCS = PREFERENCE_RPCS.map(rpc => rpc.slice(1));

for (const name of ['R8OkHttpInterceptor127.java', 'R8OkHttpInterceptor126.java', 'R8OkHttpInterceptor.java', 'NetworkInterceptor.java']) {
  test(`${name} answers the Auto-review preference reads locally once paired, before forwarding to the Host`, () => {
    const source = fs.readFileSync(path.join(SOURCE_DIR, name), 'utf8');
    const local = source.indexOf('GatewayEndpointRouter.isLocalPreferenceRpc(path)');
    assert.ok(local > 0, 'checks the preference RPC paths');
    const block = source.slice(local - 200, local + 300);
    assert.match(block, /"POST"\.equals\(httpMethod\)/, 'only POST');
    assert.match(block, /token != null && !token\.isEmpty\(\)/, 'only once paired');
    assert.match(block, /return jsonOkResponse\(request, "\{\}"\);/, 'answers 200 {}');
    const tokenRead = source.indexOf('String token = Storage.getToken(mContext);');
    const forward = source.indexOf('rewriteRpcPath(path)');
    assert.ok(tokenRead > 0 && tokenRead < local, 'after the token is read');
    assert.ok(forward > local, 'before the request is forwarded to the Host');
    assert.ok(source.lastIndexOf('isTargetCloudEndpoint(host)', local) > 0, 'inside the cloud endpoint redirect');
  });
}

test('GatewayEndpointRouter.isLocalPreferenceRpc matches exactly the two preference RPCs (JVM)', (t) => {
  const sdkRoot = [process.env.ANDROID_HOME, path.join(os.homedir(), 'Library/Android/sdk'), '/Users/lianqishi/Library/Android/sdk']
    .find(dir => dir && fs.existsSync(path.join(dir, 'platforms/android-36/android.jar')));
  const javac = ['javac', '/Applications/Android Studio.app/Contents/jbr/Contents/Home/bin/javac']
    .find(bin => { try { return cp.spawnSync(bin, ['-version']).status === 0; } catch { return false; } });
  if (!sdkRoot || !javac) return t.skip('Android SDK (android-36) and a JDK are required');
  const java = javac.endsWith('javac') ? javac.slice(0, -1) : 'java';
  const androidJar = path.join(sdkRoot, 'platforms/android-36/android.jar');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-preference-rpc-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const files = [];
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.java')) files.push(full);
    }
  };
  walk(path.join(NATIVE_ROOT, 'companion/compile-stubs/src/main/java'));
  walk(path.join(NATIVE_ROOT, 'companion/src/main/java'));
  const harness = path.join(tmp, 'PreferenceRpcHarness.java');
  fs.writeFileSync(harness, `
import dev.rokbot.nativeapp.GatewayEndpointRouter;
public class PreferenceRpcHarness {
  static void check(boolean ok, String what) { if (!ok) throw new AssertionError(what); }
  public static void main(String[] args) {
${PREFERENCE_RPCS.map(rpc => `    check(GatewayEndpointRouter.isLocalPreferenceRpc("${rpc}"), "${rpc}");`).join('\n')}
    check(!GatewayEndpointRouter.isLocalPreferenceRpc("/aiserver.v1.DashboardService/GetTeamAdminSettings"), "other Dashboard RPC");
    check(!GatewayEndpointRouter.isLocalPreferenceRpc("/aiserver.v1.BackgroundComposerService/UpdateBackgroundComposerUserSettings"), "writes are not answered");
    check(!GatewayEndpointRouter.isLocalPreferenceRpc("/aiserver.v1.DashboardService/GetTeamAdminSettingsOrEmptyIfNotInTeam/x"), "exact path");
    check(!GatewayEndpointRouter.isLocalPreferenceRpc(null), "null path");
    // They stay out of the Host-forwarded allowlists.
    check(GatewayEndpointRouter.getDashboardMethod("${PREFERENCE_RPCS[0]}") == null, "not a mobile-rpc method");
    System.out.println("PREFERENCE_RPC_OK");
  }
}
`);
  const classes = path.join(tmp, 'classes');
  fs.mkdirSync(classes);
  cp.execFileSync(javac, ['--release', '17', '-encoding', 'UTF-8', '-nowarn', '-cp', androidJar, '-d', classes, ...files, harness], { stdio: 'pipe' });
  const out = cp.execFileSync(java, ['-cp', `${classes}:${androidJar}`, 'PreferenceRpcHarness'], { encoding: 'utf8' });
  assert.match(out, /PREFERENCE_RPC_OK/);
});

function buildSyntheticHbcWithBackendCall(extraStrings = []) {
  const strings = ['', 'post', 'apply', '/', ...BACKEND_LOCAL_BYPASS_RPCS, ...BACKEND_LOCAL_BYPASS_SLASHED_RPCS, ...extraStrings];
  const stringFirstId = new Map(strings.map((s, idx) => [s, idx]));
  const callBody = buildBackendCallBody({ stringFirstId }, 0);

  const align4 = n => (n + 3) & ~3;
  const fhOff = 128;
  const stOff = align4(fhOff + 12);
  const ssOff = align4(stOff + 4 * strings.length);
  const strChunks = strings.map(s => Buffer.from(s, 'latin1'));
  const strOffsets = [];
  let ssSize = 0;
  for (const chunk of strChunks) {
    assert.ok(chunk.length < 255);
    strOffsets.push(ssSize);
    ssSize += chunk.length;
  }
  const bcOff = align4(ssOff + ssSize);
  const totalLen = bcOff + callBody.length + 20;
  const buf = Buffer.alloc(totalLen);

  buf.writeBigUInt64LE(0x1f1903c103bc1fc6n, 0);
  buf.writeUInt32LE(98, 8);
  buf.writeUInt32LE(totalLen, 32);
  buf.writeUInt32LE(1, 40);
  buf.writeUInt32LE(strings.length, 52);
  buf.writeUInt32LE(ssSize, 60);

  const paramCount = 4;
  const nonPtrRegs = 0;
  const w0 = (bcOff & 0x01ffffff) | ((paramCount & 0x1f) << 25);
  const w1 = (callBody.length & 0x3fff) | ((nonPtrRegs & 0x1f) << 27);
  buf.writeUInt32LE(w0 >>> 0, fhOff);
  buf.writeUInt32LE(w1 >>> 0, fhOff + 4);
  buf[fhOff + 8] = 16;
  buf[fhOff + 9] = 2;
  buf[fhOff + 10] = 2;
  buf[fhOff + 11] = 5;

  for (let i = 0; i < strings.length; i++) {
    const word = ((strOffsets[i] & 0x7fffff) << 1) | ((strChunks[i].length & 0xff) << 24);
    buf.writeUInt32LE(word >>> 0, stOff + 4 * i);
    strChunks[i].copy(buf, ssOff + strOffsets[i]);
  }
  callBody.copy(buf, bcOff);
  crypto.createHash('sha1').update(buf.subarray(0, totalLen - 20)).digest().copy(buf, totalLen - 20);
  return buf;
}

async function startMockAiserver(t) {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    if (req.method === 'POST' && PREFERENCE_RPCS.includes(req.url)) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"error":"not found"}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { origin: `http://127.0.0.1:${server.address().port}`, hits };
}

test('BACKEND_LOCAL_BYPASS_RPCS includes both Auto-review preference RPCs', () => {
  for (const rpc of HBC_PREFERENCE_RPCS) {
    assert.ok(
      BACKEND_LOCAL_BYPASS_RPCS.includes(rpc),
      `BackendClient.call / callPublic whitelist must bypass cloud auth for ${rpc}`
    );
  }
});

test('buildBackendCallBody sends Auto-review preference RPCs to mock aiserver (bypassing cloud auth) in HbcVm', async (t) => {
  const buf = buildSyntheticHbcWithBackendCall(['aiserver.v1.DashboardService/GetTeamAdminSettings']);
  const vm = new HbcVm(buf);
  const { origin, hits } = await startMockAiserver(t);
  const client = {
    auth: {
      validAccessToken() {
        throw new Error('SandNetError notAuthenticated');
      },
    },
    async post(rpcPath, reqBody) {
      const resp = await fetch(`${origin}/${rpcPath}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(reqBody ?? {}),
      });
      assert.equal(resp.status, 200);
      return resp.json();
    },
  };

  for (const rpc of HBC_PREFERENCE_RPCS) {
    const out = await vm.run(0, null, client, [rpc, {}, { timeoutMs: 5000 }]);
    assert.deepEqual(out, {});
  }
  assert.deepEqual(hits, PREFERENCE_RPCS.map(rpc => `POST ${rpc}`));

  const beforeHits = hits.length;
  assert.throws(
    () => vm.run(0, null, client, ['aiserver.v1.DashboardService/GetTeamAdminSettings', {}, {}]),
    /opcode 162 not supported by the test VM/
  );
  assert.equal(hits.length, beforeHits);
});

const PROJECT_ROOT = path.resolve(NATIVE_ROOT, '..');
const XAPK_127 = [
  process.env.ROKBOT_ANDROID_TEST_XAPK_127,
  path.join(PROJECT_ROOT, 'inputs/android/grok-bot-1.27.0.xapk'),
  '/Users/hongfaqiu/workspace/upstream/2026-11-28/grok-bot-1.27.0-3283.xapk',
].find(p => p && fs.existsSync(p)) || null;

test(
  'Patched 1.27.0 (3283) bundle bypasses cloud auth for Auto-review preference RPCs in BackendClient.call/callPublic',
  { skip: !XAPK_127 && 'Official 1.27.0 (3283) XAPK not found' },
  async (t) => {
    const xz = readZip(fs.readFileSync(XAPK_127));
    const base = readZip(entryBytes(xz.entries.find(e => e.name === 'ai.x.grok.bot.apk')));
    const origBuf = entryBytes(base.entries.find(e => e.name === 'assets/index.android.bundle'));
    const { anchors } = discoverHbcAnchors(origBuf);
    const patched = patchHermesBundleSafely(origBuf, {
      host: 'http://127.0.0.1:18080',
      token: 'tok-review',
      versionCode: 3283,
    });
    assert.equal(patched.patched, true);
    assert.equal(patched.bytepatchApplied, true);
    assert.equal(patched.mode, 'bytepatch-hbc-synthesized');

    const { origin, hits } = await startMockAiserver(t);
    const vm = new HbcVm(patched.buffer);
    for (const fnAnchor of [anchors.call, anchors.callPublic]) {
      const client = {
        async post(rpcPath, reqBody) {
          const resp = await fetch(`${origin}/${rpcPath}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(reqBody ?? {}),
          });
          assert.equal(resp.status, 200);
          return resp.json();
        },
      };
      for (const rpc of HBC_PREFERENCE_RPCS) {
        const res = await vm.run(fnAnchor.index, null, client, [rpc, {}, { timeoutMs: 5000 }]);
        assert.deepEqual(res, {}, `1.27.0 ${fnAnchor.name} must resolve {} for ${rpc}`);
      }
      assert.throws(
        () => vm.run(fnAnchor.index, null, client, ['aiserver.v1.DashboardService/GetTeamAdminSettings', {}, {}]),
        /opcode 162 not supported by the test VM/
      );
    }
    assert.deepEqual(hits, [
      ...PREFERENCE_RPCS.map(rpc => `POST ${rpc}`),
      ...PREFERENCE_RPCS.map(rpc => `POST ${rpc}`),
    ]);
  }
);

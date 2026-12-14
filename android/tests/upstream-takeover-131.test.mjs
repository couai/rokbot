import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';

import {
  BACKEND_LOCAL_BYPASS_RPCS,
  ENABLED_DEFAULT_FEATURE_GATES,
  OPTIONAL_BACKEND_LOCAL_BYPASS_RPCS,
  OPTIONAL_ENABLED_DEFAULT_FEATURE_GATES,
  buildAndroidHbcRecipes,
  findFeatureGateDefaultSites,
  findStreamSttSseGuardSites,
  parseHbcV98,
} from '../patchers/build-hbc-recipe.mjs';
import { applyBytepatch } from '../patchers/hermes.mjs';
import { decodeLiteralValues, opcodeIndex, readFunction, readLayout, shapeKeys, tierB, walkInstructions } from '../patchers/hbc-bundle.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const XAPK_131 = path.join(REPO_ROOT, 'inputs/android/grok-bot-1.31.0.xapk');
const RECIPES_DIR = path.join(REPO_ROOT, 'android/recipes');

function extractBundle131(tmpDir) {
  execFileSync('unzip', ['-q', '-o', XAPK_131, 'ai.x.grok.bot.apk', '-d', tmpDir]);
  execFileSync('unzip', ['-q', '-o', path.join(tmpDir, 'ai.x.grok.bot.apk'), 'assets/index.android.bundle', '-d', tmpDir]);
  return fs.readFileSync(path.join(tmpDir, 'assets/index.android.bundle'));
}

test('3590 gateway-template enables all 29 feature gates without mutating shared literals and bypasses StreamSttSSE guard', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'takeover-131-'));
  try {
    const origBuf = extractBundle131(tmp);
    const patch = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(RECIPES_DIR, 'gateway-template-3590.hbc.gbp.gz'))).toString('utf8'));
    const gwBuf = applyBytepatch(origBuf, patch);

    const layout = readLayout(gwBuf);
    const parsedGw = parseHbcV98(gwBuf);
    const strings = parsedGw.strings;
    const putSlotOp = opcodeIndex('PutOwnBySlotIdx');

    // 1. All literal-tag gates must now have default: true; tail-fn gates must inject PutOwnBySlotIdx(..., 1) = true
    const origSites = [
      ...findFeatureGateDefaultSites(origBuf, ENABLED_DEFAULT_FEATURE_GATES, { optional: false }),
      ...findFeatureGateDefaultSites(origBuf, OPTIONAL_ENABLED_DEFAULT_FEATURE_GATES, { optional: true }),
    ];
    assert.equal(origSites.length, 29, 'All 29 configured gates must match in 1.31.0 (3590)');

    const objOps = new Set(['NewObjectWithBuffer', 'NewObjectWithBufferLong'].map(opcodeIndex));
    for (const site of origSites) {
      if (site.mode === 'literal-tag') {
        const fn = parsedGw.functions[site.functionIndex];
        let defVal = null;
        walkInstructions(gwBuf, fn.offset, fn.bytecodeSize, (_rel, spec, ops) => {
          if (!objOps.has(spec.id)) return;
          const keys = shapeKeys(gwBuf, layout, ops[1], strings);
          if (keys?.[0] === 'name' && keys?.[1] === 'default') {
            const vals = decodeLiteralValues(gwBuf, layout, layout.lvOff, ops[2], 2, strings).values;
            if (vals[0] === site.name) defVal = vals[1];
          }
        });
        assert.equal(defVal, true, `Expected ${site.name} default to be flipped to true`);
      } else {
        // Shared literal gate: verify lv byte stayed false (unrelated functions uncorrupted!) AND cloned body sets slot 1 = true
        const fn = parsedGw.functions[site.functionIndex];
        assert.ok(fn.offset >= origBuf.length - 20, `${site.name} fn#${site.functionIndex} should point to tail clone`);
        let hasTrueWrite = false;
        walkInstructions(gwBuf, fn.offset, fn.bytecodeSize, (_rel, spec, ops) => {
          if (spec.id === putSlotOp && ops[2] === 1 && ops[1] === site.tempReg) hasTrueWrite = true;
        });
        assert.ok(hasTrueWrite, `${site.name} tail clone must set slot 1 = true`);
      }
    }

    // 2. Verify neighboring functions sharing literal slots with widgets & unread chip STILL read false!
    for (const [fnId, targetLvOff, expectedKeys] of [
      [58927, 191080, ['viewOnly', 'pointerEvents']],
      [105749, 191353, ['handled', 'type']],
      [105750, 191353, ['handled', 'type']],
    ]) {
      const fn = readFunction(gwBuf, layout, fnId);
      const body = tierB(fn) || fn;
      let val0 = null;
      walkInstructions(gwBuf, body.offset, body.size, (_rel, spec, ops) => {
        if (!objOps.has(spec.id) || ops[2] !== targetLvOff) return;
        const keys = shapeKeys(gwBuf, layout, ops[1], strings);
        if (JSON.stringify(keys) === JSON.stringify(expectedKeys)) {
          val0 = decodeLiteralValues(gwBuf, layout, layout.lvOff, ops[2], 2, strings).values[0];
        }
      });
      assert.equal(val0, false, `Shared literal owner fn#${fnId} must remain false!`);
    }

    // 3. Verify StreamSttSSE auth guard is bypassed in gateway-template
    const origGuards = findStreamSttSseGuardSites(origBuf);
    assert.equal(origGuards.length, 1);
    const g = origGuards[0];
    assert.equal(gwBuf[g.abs], opcodeIndex('JmpLong'), 'StreamSttSSE auth guard should be patched to unconditional JmpLong');

    // 4. Verify all 30 new RPC strings exist in 1.31.0 string table for BackendClient bypass
    for (const rpc of [...BACKEND_LOCAL_BYPASS_RPCS, ...OPTIONAL_BACKEND_LOCAL_BYPASS_RPCS]) {
      assert.ok(strings.includes(rpc), `Expected string ${rpc} in 1.31.0 HBC`);
    }

    // 5. Verify servedDynamicConfig is stubbed to return undefined in both unpaired and gateway-template recipes
    //    so dev.rokbot.local (showsDebugTools=true) does not crash calling missing DynamicConfigOverrideStore.read()
    const unpairedPatch = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(RECIPES_DIR, 'unpaired-3590.hbc.gbp.gz'))).toString('utf8'));
    const unpairedBuf = applyBytepatch(origBuf, unpairedPatch);
    const { anchors, unpairedPatch: builtUnpairedPatch, gatewayMeta } = buildAndroidHbcRecipes(origBuf);
    assert.ok(anchors.servedDynamicConfig, 'Expected servedDynamicConfig anchor in 1.31.0 HBC');
    const expectedStub = Buffer.from([opcodeIndex('LoadConstUndefined'), 0, opcodeIndex('Ret'), 0]);
    for (const [label, target] of [['unpaired', unpairedBuf], ['gateway-template', gwBuf]]) {
      const slice = target.subarray(anchors.servedDynamicConfig.offset, anchors.servedDynamicConfig.offset + 4);
      assert.deepEqual(slice, expectedStub, `${label} must stub servedDynamicConfig to return undefined`);
    }
    const manifest = JSON.parse(fs.readFileSync(path.join(RECIPES_DIR, 'manifest.json'), 'utf8'));
    const byTarget = new Map(manifest.resources.map(r => [r.target, r]));
    assert.equal(byTarget.get('assets/unpaired.hbc')?.targetSha256, builtUnpairedPatch.targetSha256);
    assert.equal(byTarget.get('assets/gateway-template.hbc')?.targetSha256, gatewayMeta.templateSha256);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('GatewayEndpointRouter & R8OkHttpInterceptor131 classify all 31 upstream takeover RPCs and Connect SSE streaming', () => {
  const routerSrc = fs.readFileSync(path.join(REPO_ROOT, 'android/companion/src/main/java/dev/rokbot/nativeapp/GatewayEndpointRouter.java'), 'utf8');
  const interceptorSrc = fs.readFileSync(path.join(REPO_ROOT, 'android/companion/src/main/java/dev/rokbot/nativeapp/R8OkHttpInterceptor131.java'), 'utf8');

  for (const rpc of OPTIONAL_BACKEND_LOCAL_BYPASS_RPCS.slice(2)) {
    assert.ok(routerSrc.includes(`"/${rpc}"`), `GatewayEndpointRouter missing /${rpc}`);
  }
  assert.ok(routerSrc.includes('"/aiserver.v1.AiService/StreamSttSSE"'), 'GatewayEndpointRouter missing StreamSttSSE');
  assert.ok(interceptorSrc.includes('isUpstreamTakeoverRpc'), 'Interceptor must route upstream takeover RPCs');
  assert.ok(interceptorSrc.includes('!isConnectStream'), 'Interceptor must preserve Connect Accept header for StreamSttSSE');
});

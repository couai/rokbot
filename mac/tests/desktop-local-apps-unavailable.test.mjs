import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createLocalServices,
  localFailureFor,
  probeLocalMethod,
} from '../clients/desktop/local-services.mjs';

const LOCAL_APP_METHODS = [
  'readDeviceToolPermission',
  'requestDeviceToolPermission',
  'openDeviceToolPermissionSettings',
  'disconnectDeviceTool',
  'readObsidianVault',
  'chooseObsidianVault',
  'clearObsidianVault',
];

async function createServicesFixture(t) {
  const profile = await mkdtemp(path.join(os.tmpdir(), 'desktop-local-apps-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const errorCalls = [];
  t.mock.method(console, 'error', (...args) => errorCalls.push(args));
  const call = await createLocalServices(profile, {}, {});
  return { call, errorCalls };
}

test('all 7 device-tool and Obsidian methods are registered in supports() and probeLocalMethod()', async t => {
  const { call } = await createServicesFixture(t);
  const declared = new Set(LOCAL_APP_METHODS);

  for (const method of LOCAL_APP_METHODS) {
    assert.equal(call.supports(method), true, `${method} should be supported`);
    assert.deepEqual(probeLocalMethod(true, declared, call, method), { ok: true, value: true }, method);
  }
});

test('readDeviceToolPermission returns a truthy object marked unavailable without logging missing-method error', async t => {
  const { call, errorCalls } = await createServicesFixture(t);

  for (const args of [
    { toolId: 'notes', wake: false },
    { toolId: 'reminders', wake: false },
    { toolId: 'calendar', wake: false },
    { toolId: 'locations', wake: false },
    { toolId: 'contacts', wake: false },
    undefined,
  ]) {
    const result = await call('readDeviceToolPermission', args);
    assert.ok(result, 'readDeviceToolPermission should return a truthy value');
    assert.equal(typeof result, 'object');
    assert.notEqual(result, null);
    assert.equal(result.unavailable, true);
    assert.deepEqual(result, { tools: {}, unavailable: true });
  }
  assert.equal(errorCalls.length, 0);
});

test('readObsidianVault returns unavailable vault shape without logging missing-method error', async t => {
  const { call, errorCalls } = await createServicesFixture(t);

  const result = await call('readObsidianVault');
  assert.deepEqual(result, { vault: null, available: false });
  assert.equal(errorCalls.length, 0);
});

test('action methods reject with device-tool/unavailable localFailure and localFailureFor handles plain errors', async t => {
  const { call, errorCalls } = await createServicesFixture(t);

  const actionCalls = [
    ['requestDeviceToolPermission', { toolId: 'notes' }],
    ['openDeviceToolPermissionSettings', { toolId: 'notes' }],
    ['disconnectDeviceTool', { toolId: 'notes' }],
    ['chooseObsidianVault', undefined],
    ['clearObsidianVault', undefined],
  ];

  for (const [method, args] of actionCalls) {
    await assert.rejects(
      call(method, args),
      error => {
        assert.ok(error instanceof Error, `${method} should reject with an Error`);
        assert.equal(error.localFailure?.code, 'device-tool/unavailable', method);
        assert.equal(typeof error.localFailure?.detail, 'string', method);
        assert.ok(error.localFailure.detail.length > 0, method);
        assert.deepEqual(
          localFailureFor(error),
          { code: 'device-tool/unavailable', detail: error.message },
          method,
        );
        return true;
      },
    );
  }
  assert.equal(errorCalls.length, 0);

  assert.equal(localFailureFor(new Error('plain')), null);
  assert.equal(localFailureFor(null), null);
  assert.equal(localFailureFor(undefined), null);
});

test('unimplemented local methods still fall back to throwing and calling console.error', async t => {
  const { call, errorCalls } = await createServicesFixture(t);

  assert.equal(call.supports('unimplementedLocalAppMethod'), false);
  await assert.rejects(
    call('unimplementedLocalAppMethod'),
    /Local desktop does not implement unimplementedLocalAppMethod/,
  );
  assert.equal(errorCalls.length, 1);
  assert.deepEqual(errorCalls[0], ['[missing local method]', 'unimplementedLocalAppMethod']);
});

test('a local-app refusal reaches the renderer as device-tool/unavailable, not edge/handler-failed', async t => {
  // What main.mjs does with a thrown method: it answers `{ ok: false, failure: localFailureFor(error) ?? generic }`.
  // The renderer treats `edge/handler-failed` as "still checking" and retries forever, so the refusal code
  // has to survive the hop to the reply (issue #191).
  const { call } = await createServicesFixture(t);
  const answer = async method => {
    try { return { ok: true, value: await call(method, {}) }; }
    catch (error) { return { ok: false, failure: localFailureFor(error) ?? { code: 'edge/handler-failed', detail: error.message } }; }
  };
  for (const method of ['requestDeviceToolPermission', 'openDeviceToolPermissionSettings', 'disconnectDeviceTool', 'chooseObsidianVault', 'clearObsidianVault']) {
    const reply = await answer(method);
    assert.equal(reply.ok, false, method);
    assert.equal(reply.failure.code, 'device-tool/unavailable', `${method} must name its refusal`);
    assert.ok(reply.failure.detail.length > 0, `${method} explains why`);
  }
  // A method that fails for another reason keeps the generic code, so the renderer's retry logic still sees it.
  const generic = { message: 'boom' };
  assert.equal(localFailureFor(generic), null);
});

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  BOX_PROVIDER_CODES,
  BoxProviderError,
  boxErrorSummary,
  registerBoxProviderKind,
  unregisterBoxProviderKind,
} from '../runtime/box-provider.mjs';
import { InstaboxClient } from '../runtime/instabox-provider.mjs';
import { loadBoxRegistry } from '../runtime/box-registry.mjs';
import { ExecutionNode } from '../server/execution-node.mjs';
import { HttpError } from '../server/security.mjs';

const TEST_API_KEY = 'ibk_test_0123456789abcdefghij';

test('boxErrorSummary formats cooldown (with Asia/Shanghai HH:MM), network, timeout, unauthorized, busy, and unknown fallback', () => {
  // 2026-06-01T06:00:00Z is 14:00 in Asia/Shanghai (UTC+8); +1800s -> 14:30
  const afternoonNow = Date.parse('2026-06-01T06:00:00Z');
  const cooldownErr = new BoxProviderError(
    BOX_PROVIDER_CODES.MACHINE_COOLDOWN,
    'Instabox machine is in cooldown',
    { status: 409, detail: { code: 'machine_cooldown', retryAfterSeconds: 1800 } },
  );
  assert.equal(
    boxErrorSummary(cooldownErr, { now: afternoonNow }),
    'Instabox 免费机冷却中，约 14:30 后可 resume',
  );

  // Midnight rollover in Asia/Shanghai: 2026-06-01T15:50:00Z is 23:50; +900s -> 00:05
  const rolloverNow = Date.parse('2026-06-01T15:50:00Z');
  const rolloverErr = new BoxProviderError(
    BOX_PROVIDER_CODES.MACHINE_COOLDOWN,
    'Instabox machine is in cooldown',
    { status: 409, detail: { code: 'machine_cooldown', retryAfterSeconds: 900 } },
  );
  assert.equal(
    boxErrorSummary(rolloverErr, { now: rolloverNow }),
    'Instabox 免费机冷却中，约 00:05 后可 resume',
  );

  // Cooldown without valid retryAfterSeconds
  assert.equal(
    boxErrorSummary(new BoxProviderError(BOX_PROVIDER_CODES.MACHINE_COOLDOWN, 'cooldown', { status: 409 })),
    'Instabox 免费机冷却中，请稍后再试',
  );

  // Network
  assert.equal(
    boxErrorSummary(new BoxProviderError(BOX_PROVIDER_CODES.NETWORK, 'connect ECONNRESET')),
    'Instabox 连不上：网络或代理不可用（E_NETWORK）',
  );

  // Timeout
  assert.equal(
    boxErrorSummary(new BoxProviderError(BOX_PROVIDER_CODES.TIMEOUT, 'request timed out')),
    'Instabox 连接超时（E_TIMEOUT）',
  );

  // Unauthorized
  assert.equal(
    boxErrorSummary(new BoxProviderError(BOX_PROVIDER_CODES.UNAUTHORIZED, 'forbidden')),
    'Instabox 密钥被拒绝（E_INSTABOX_UNAUTHORIZED）',
  );

  // Busy with explicit detail.code, custom detail.code, and fallback detail.code
  assert.equal(
    boxErrorSummary(new BoxProviderError(BOX_PROVIDER_CODES.MACHINE_BUSY, 'busy', { status: 409, detail: { code: 'operation_conflict' } })),
    'Instabox 机器忙（operation_conflict）',
  );
  assert.equal(
    boxErrorSummary(new BoxProviderError(BOX_PROVIDER_CODES.MACHINE_BUSY, 'busy', { status: 409, detail: { code: 'machine_locked' } })),
    'Instabox 机器忙（machine_locked）',
  );
  assert.equal(
    boxErrorSummary(new BoxProviderError(BOX_PROVIDER_CODES.MACHINE_BUSY, 'busy', { status: 409 })),
    'Instabox 机器忙（operation_conflict）',
  );

  // Unknown error fallback truncated to 40 chars
  const longMessage = 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const summary = boxErrorSummary(new Error(longMessage));
  assert.equal(summary.length, 40);
  assert.equal(summary, longMessage.slice(0, 40));
});

test('InstaboxClient httpError classifies 409 machine_cooldown vs 409 busy without retrying', async () => {
  const makeMockFetch = (status, payload) => async () => ({
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return JSON.stringify(payload);
    },
  });

  const cooldownClient = new InstaboxClient(
    {
      apiKey: TEST_API_KEY,
      baseUrl: 'https://api.instabox.sh',
      requestTimeoutMs: 5_000,
      retries: 3,
      retryBaseMs: 1,
      retryMaxMs: 2,
    },
    {
      fetchImpl: makeMockFetch(409, {
        error: {
          code: 'machine_cooldown',
          message: 'machine in cooldown',
          retryAfterSeconds: 1800,
          requestId: 'req_cd_1',
        },
      }),
      sleep: async () => {},
    },
  );

  await assert.rejects(
    () => cooldownClient.request('POST', '/v1/machines/m_test/resume'),
    error => {
      assert.ok(error instanceof BoxProviderError);
      assert.equal(error.code, BOX_PROVIDER_CODES.MACHINE_COOLDOWN);
      assert.equal(error.status, 409);
      assert.equal(error.retryable, false);
      assert.deepEqual(error.detail, {
        code: 'machine_cooldown',
        requestId: 'req_cd_1',
        retryAfterSeconds: 1800,
      });
      return true;
    },
  );
  assert.equal(cooldownClient.stats.requests, 1);

  const busyClient = new InstaboxClient(
    {
      apiKey: TEST_API_KEY,
      baseUrl: 'https://api.instabox.sh',
      requestTimeoutMs: 5_000,
      retries: 3,
      retryBaseMs: 1,
      retryMaxMs: 2,
    },
    {
      fetchImpl: makeMockFetch(409, {
        error: {
          code: 'operation_conflict',
          message: 'busy',
          requestId: 'req_busy_1',
        },
      }),
      sleep: async () => {},
    },
  );

  await assert.rejects(
    () => busyClient.request('POST', '/v1/machines/m_test/resume'),
    error => {
      assert.ok(error instanceof BoxProviderError);
      assert.equal(error.code, BOX_PROVIDER_CODES.MACHINE_BUSY);
      assert.equal(error.status, 409);
      assert.equal(error.retryable, false);
      assert.deepEqual(error.detail, {
        code: 'operation_conflict',
        requestId: 'req_busy_1',
      });
      return true;
    },
  );
  assert.equal(busyClient.stats.requests, 1);
});

test('BoxRegistry.test records Chinese summary and structured cooldown detail on provider failure', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'rokbot-box-cooldown-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  const customKind = 'instabox-cooldown-test';
  registerBoxProviderKind(customKind, () => ({
    id: () => customKind,
    describe: () => ({ kind: customKind }),
    async status() {
      throw new BoxProviderError(
        BOX_PROVIDER_CODES.MACHINE_COOLDOWN,
        'cooldown',
        { status: 409, detail: { code: 'machine_cooldown', retryAfterSeconds: 1800 } },
      );
    },
    async close() {},
  }));
  t.after(() => unregisterBoxProviderKind(customKind));

  const registry = await loadBoxRegistry(dataDir);
  await registry.add({
    id: 'box-cooldown-1',
    name: 'Cooldown Test Box',
    kind: customKind,
  });

  const res = await registry.test('box-cooldown-1');
  assert.equal(res.ok, false);
  assert.equal(res.status, 'unavailable');
  assert.equal(res.code, BOX_PROVIDER_CODES.MACHINE_COOLDOWN);
  assert.equal(res.retryAfterSeconds, 1800);
  assert.equal(typeof res.retryAt, 'string');
  assert.ok(!Number.isNaN(Date.parse(res.retryAt)));
  assert.match(res.error, /^Instabox 免费机冷却中，约 \d{2}:\d{2} 后可 resume$/);
  assert.equal(res.box.lastError, res.error);
});

test('ExecutionNode.onboardInstabox maps MACHINE_COOLDOWN to HTTP 409 and preserves detail', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'rokbot-exec-cooldown-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  const node = new ExecutionNode(dataDir, {
    instaboxFactory: () => ({
      provider: {
        async onboard() {
          throw new BoxProviderError(
            BOX_PROVIDER_CODES.MACHINE_COOLDOWN,
            'cooldown',
            { status: 409, detail: { code: 'machine_cooldown', retryAfterSeconds: 1200 } },
          );
        },
      },
      onboardOptions: {},
    }),
  });
  await node.load();

  await assert.rejects(
    () => node.onboardInstabox({ apiKey: TEST_API_KEY }),
    error => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.status, 409);
      assert.deepEqual(error.detail, {
        code: 'machine_cooldown',
        retryAfterSeconds: 1200,
      });
      return true;
    },
  );
});

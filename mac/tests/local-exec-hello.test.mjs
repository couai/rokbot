import test from 'node:test';
import assert from 'node:assert/strict';
import { deferHelloUntilWelcome } from '../clients/desktop/local-exec.mjs';

function makeFakeProvider() {
  const posted = [];
  const provider = {
    providerId: undefined,
    controlPostDeadline: { kind: 'deadline' },
    options: { variant: 'rokbot-chunked' },
    executor: {
      root: '/tmp/local-exec/workspace',
      terminalsFolder: '/tmp/local-exec/workspace/terminals',
      computerId: 'mac-mini-1',
      computerLabel: 'liangqishideMac-mini.local',
      messages: { available: () => false },
    },
    async currentSupervised() {
      return true;
    },
    async postBatch(frames) {
      posted.push({ providerId: this.providerId, frames });
      return { kind: 'posted' };
    },
    async handleRequest(frame) {
      if (frame.kind === 'welcome') {
        this.providerId = frame.providerId;
      }
    },
    async streamRequests() {},
  };
  return { provider, posted };
}

test('deferHelloUntilWelcome holds pre-welcome hello and flushes it once welcome sets providerId', async () => {
  const { provider, posted } = makeFakeProvider();
  deferHelloUntilWelcome(provider, { fallbackDelayMs: 500 });

  const preResult = await provider.postBatch([
    { kind: 'hello', computerId: 'mac-mini-1', label: 'liangqishideMac-mini.local' },
  ]);
  assert.equal(preResult.kind, 'deferred');
  assert.equal(posted.length, 0);

  await provider.handleRequest({ kind: 'welcome', providerId: 'prov-123' });
  assert.equal(posted.length, 1);
  assert.equal(posted[0].providerId, 'prov-123');
  assert.equal(posted[0].frames[0].kind, 'hello');
  assert.equal(posted[0].frames[0].computerId, 'mac-mini-1');
  assert.equal(posted[0].frames[0].label, 'liangqishideMac-mini.local');
});

test('deferHelloUntilWelcome flushes hello on fallback timer if welcome is delayed, then re-sends on welcome', async () => {
  const { provider, posted } = makeFakeProvider();
  deferHelloUntilWelcome(provider, { fallbackDelayMs: 20 });

  await provider.postBatch([
    { kind: 'hello', computerId: 'mac-mini-1', label: 'liangqishideMac-mini.local' },
  ]);
  assert.equal(posted.length, 0);

  await new Promise((r) => setTimeout(r, 50));
  assert.equal(posted.length, 1);
  assert.equal(posted[0].providerId, undefined);
  assert.equal(posted[0].frames[0].kind, 'hello');

  await provider.handleRequest({ kind: 'welcome', providerId: 'prov-late' });
  assert.equal(posted.length, 2);
  assert.equal(posted[1].providerId, 'prov-late');
  assert.equal(posted[1].frames[0].kind, 'hello');
  assert.equal(posted[1].frames[0].computerId, 'mac-mini-1');
  assert.equal(posted[1].frames[0].label, 'liangqishideMac-mini.local');
  assert.equal(posted[1].frames[0].variant, 'rokbot-chunked');
});

test('deferHelloUntilWelcome cancels pending hello and fallback timer when streamRequests exits', async () => {
  const { provider, posted } = makeFakeProvider();
  provider.streamRequests = async () => {
    await provider.postBatch([
      { kind: 'hello', computerId: 'mac-mini-1', label: 'liangqishideMac-mini.local' },
    ]);
    throw new Error('stream aborted');
  };
  deferHelloUntilWelcome(provider, { fallbackDelayMs: 25 });

  await assert.rejects(() => provider.streamRequests(), /stream aborted/);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(posted.length, 0);
});

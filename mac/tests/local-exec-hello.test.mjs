import test from 'node:test';
import assert from 'node:assert/strict';
import { createDecideLocalUse, deferHelloUntilWelcome } from '../clients/desktop/local-exec.mjs';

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

test('createDecideLocalUse allows use-app when permission is always while delegating ask, never, and non-app actions', async () => {
  let perm = 'always';
  const delegated = [];
  const decide = createDecideLocalUse({
    getPermission: () => perm,
    approvalsPath: '/tmp/a.json',
    retirementsPath: '/tmp/r.json',
    standingGrantsPath: '/tmp/s.json',
    originalDecide: async args => {
      delegated.push(args);
      if (args.permission === 'never') return { kind: 'deny' };
      return { kind: 'ask' };
    },
  });

  // Always allow permits use-app directly without hitting subject-scoped ask prompt
  assert.deepEqual(await decide({ describes: { action: 'use-app', target: 'com.google.antigravity' } }), { kind: 'allow' });
  assert.equal(delegated.length, 0);

  // Ask still delegates to upstream prompt
  perm = 'ask';
  assert.deepEqual(await decide({ describes: { action: 'use-app', target: 'com.google.antigravity' } }), { kind: 'ask' });
  assert.equal(delegated.length, 1);

  // Never still denies
  perm = 'never';
  assert.deepEqual(await decide({ describes: { action: 'use-app', target: 'com.google.antigravity' } }), { kind: 'deny' });
  assert.equal(delegated.length, 2);

  // Other actions always delegate even when permission is always
  perm = 'always';
  assert.deepEqual(await decide({ describes: { action: 'run-command', target: 'ls' } }), { kind: 'ask' });
  assert.equal(delegated.length, 3);
  assert.equal(delegated[2].permission, 'always');
});

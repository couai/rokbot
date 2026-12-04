import test from 'node:test';
import assert from 'node:assert/strict';
import { observeHostComputers } from '../runtime/host-computers.mjs';

test('observeHostComputers resolves per-machine localToolPermission from byMachineId, defaultPermission, and ceiling', async () => {
  const sent = [];
  let perms = {
    defaultPermission: 'ask',
    ceiling: 'always',
    byMachineId: {
      'mac-mini': 'always',
      'mac-pro': 'never',
    },
  };
  const bridge = {
    userComputers: {
      list: () => [
        { id: 'mac-mini', label: 'Mac Mini', connected: true },
        { id: 'mac-pro', label: 'MacBook Pro', connected: true },
        { id: 'win-box', label: 'Windows Box', connected: false },
      ],
    },
  };
  const observer = observeHostComputers(bridge, {
    send: msg => sent.push(msg),
    intervalMs: 60_000,
    getPermissions: async () => perms,
  });

  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].computers.map(c => [c.id, c.localToolPermission]), [
    ['mac-mini', 'always'],
    ['mac-pro', 'never'],
    ['win-box', 'ask'],
  ]);

  perms = {
    defaultPermission: 'always',
    ceiling: 'ask',
    byMachineId: { 'mac-mini': 'always', 'mac-pro': 'never' },
  };
  await observer.refresh();
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1].computers.map(c => [c.id, c.localToolPermission]), [
    ['mac-mini', 'ask'],
    ['mac-pro', 'never'],
    ['win-box', 'ask'],
  ]);

  observer.close();
});

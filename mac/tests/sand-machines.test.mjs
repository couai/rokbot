import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchSandMachines } from '../clients/desktop/sand-machines.mjs';

test('fetchSandMachines resolves per-machine localToolPermission from getHostSettings and /local/computers with ceiling applied', async () => {
  const result = await fetchSandMachines({
    currentMachine: { machineId: 'win-desktop', label: 'Desktop', isCurrent: true, localToolPermission: 'always' },
    request: async () => ({
      computers: [
        { id: 'mac-1', label: 'this computer', connected: true },
        { id: 'mac-2', label: 'Mac Mini', connected: true, localToolPermission: 'always' },
        { id: 'mac-3', label: 'MacBook Pro', connected: true, localToolPermission: 'always' },
      ],
    }),
    command: async () => ({
      localToolPermission: 'ask',
      localToolPermissionByMachineId: { 'mac-1': 'always', 'mac-3': 'never' },
      localToolPermissionCeiling: 'always',
    }),
  });

  assert.equal(result.currentMachineRemoved, false);
  const byId = new Map(result.machines.map(m => [m.machineId, m]));
  assert.equal(byId.get('win-desktop').localToolPermission, 'always');
  assert.equal(byId.get('mac-1').localToolPermission, 'always');
  assert.equal(byId.get('mac-2').localToolPermission, 'always');
  assert.equal(byId.get('mac-3').localToolPermission, 'never');
  // /local/computers returned 'always' (stale/cached), wait: item.localToolPermission overrides byMachine unless byMachine is checked or host refreshed; verify precedence + ceiling below!
  const capped = await fetchSandMachines({
    request: async () => ({
      computers: [{ id: 'mac-1', label: 'Mac Mini', connected: true, localToolPermission: 'always' }],
    }),
    command: async () => ({
      localToolPermissionCeiling: 'ask',
      localToolPermissionByMachineId: {},
    }),
  });
  assert.equal(capped.machines[0].localToolPermission, 'ask');
});

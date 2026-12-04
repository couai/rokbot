import test from 'node:test';
import assert from 'node:assert/strict';

import {
  computerIdFor,
  createLocalExecBridge,
  SandLocalExecError,
  SAND_MACHINE_ID_REQUIRED_MESSAGE,
} from '../runtime/local-exec-bridge.mjs';

function attachProvider(bridge, { computerId, label } = {}) {
  const framesSent = [];
  const detach = bridge.registerProvider((frame) => {
    framesSent.push(frame);
  });
  const welcome = framesSent.find((f) => f.kind === 'welcome');
  assert.ok(welcome?.providerId, 'expected welcome frame with providerId');
  bridge.submitResponses({
    providerId: welcome.providerId,
    frames: [
      {
        kind: 'hello',
        ...(computerId !== undefined ? { computerId } : {}),
        ...(label !== undefined ? { label } : {}),
      },
    ],
  });
  return {
    providerId: welcome.providerId,
    framesSent,
    detach,
  };
}

test('computerIdFor returns explicit computerId verbatim or local-<provider.id> fallback', () => {
  assert.equal(computerIdFor({ id: 'uuid-1', computerId: 'mac-abc' }), 'mac-abc');
  assert.equal(computerIdFor({ id: 'uuid-2', computerId: undefined }), 'local-uuid-2');
  assert.equal(computerIdFor({ id: 'uuid-3', computerId: '' }), 'local-uuid-3');
});

test('two providers without computerId get distinct non-shared IDs and this-computer alias', () => {
  const bridge = createLocalExecBridge();
  const p1 = attachProvider(bridge, { label: 'Web Channel 1' });
  const p2 = attachProvider(bridge, { label: 'Web Channel 2' });

  const computers = bridge.listComputers();
  assert.equal(computers.length, 2);
  assert.notEqual(computers[0].id, computers[1].id);
  for (const computer of computers) {
    assert.notEqual(computer.id, 'this-computer');
    assert.equal(computer.connected, true);
    assert.deepEqual(computer.aliases, ['this-computer']);
  }
  assert.deepEqual(
    computers.map((c) => c.id).sort(),
    [`local-${p1.providerId}`, `local-${p2.providerId}`].sort(),
  );

  p1.detach();
  p2.detach();
});

test('mixed providers preserve explicit computerId with empty aliases alongside fallback IDs', () => {
  const bridge = createLocalExecBridge();
  const mac = attachProvider(bridge, { computerId: 'mac-abc', label: 'Mac Studio' });
  const web = attachProvider(bridge, { label: 'Web Browser' });

  const computers = bridge.listComputers();
  assert.equal(computers.length, 2);

  const macEntry = computers.find((c) => c.id === 'mac-abc');
  assert.ok(macEntry, 'expected mac-abc entry in listComputers()');
  assert.equal(macEntry.label, 'Mac Studio');
  assert.equal(macEntry.connected, true);
  assert.deepEqual(macEntry.aliases, []);

  const webEntry = computers.find((c) => c.id === `local-${web.providerId}`);
  assert.ok(webEntry, 'expected local-<providerId> entry in listComputers()');
  assert.deepEqual(webEntry.aliases, ['this-computer']);

  mac.detach();
  web.detach();
});

test('resolveProvider handles this-computer only when a single provider is live and matches explicit computerId', () => {
  let now = 1_000;
  const clock = { now: () => now };
  const bridge = createLocalExecBridge({ clock });

  const p1 = attachProvider(bridge, { label: 'Web 1' });
  const p2 = attachProvider(bridge, { computerId: 'mac-abc', label: 'Mac ABC' });

  // Both live: 'this-computer' must not guess, while 'mac-abc' resolves precisely.
  assert.equal(bridge.resolveProvider('this-computer'), undefined);
  const resolvedMac = bridge.resolveProvider('mac-abc');
  assert.equal(resolvedMac?.id, p2.providerId);

  // Send heartbeat from both, then advance clock past 90s liveness window for p2 only.
  bridge.submitResponses({ providerId: p1.providerId, frames: [{ kind: 'ping' }] });
  bridge.submitResponses({ providerId: p2.providerId, frames: [{ kind: 'ping' }] });
  now += 50_000;
  bridge.submitResponses({ providerId: p1.providerId, frames: [{ kind: 'ping' }] });
  now += 50_000; // p2 lastSeenAt was 100s ago (>90s), p1 was 50s ago (live).

  const computers = bridge.listComputers();
  assert.equal(computers.find((c) => c.id === `local-${p1.providerId}`)?.connected, true);
  assert.equal(computers.find((c) => c.id === 'mac-abc')?.connected, false);

  // Only p1 is live: 'this-computer' resolves to p1.
  assert.equal(bridge.resolveProvider('this-computer')?.id, p1.providerId);

  // Re-attach p2 cleanly and then detach p2 to test disconnect transition.
  p2.detach();
  const p3 = attachProvider(bridge, { computerId: 'mac-abc', label: 'Mac ABC' });
  assert.equal(bridge.resolveProvider('this-computer'), undefined);
  p3.detach();
  assert.equal(bridge.resolveProvider('this-computer')?.id, p1.providerId);

  p1.detach();
});

test('requireProvider throws SAND_MACHINE_ID_REQUIRED_MESSAGE when multiple providers are live for undefined or this-computer', () => {
  const bridge = createLocalExecBridge();
  const p1 = attachProvider(bridge, { label: 'Web 1' });
  const p2 = attachProvider(bridge, { computerId: 'mac-abc', label: 'Mac ABC' });

  // The refusal names the machines, so the caller knows what to pass to machineId.
  const namesMachines = (err) => err instanceof SandLocalExecError
    && err.message.startsWith(SAND_MACHINE_ID_REQUIRED_MESSAGE)
    && err.message.includes('(mac-abc)')
    && /\(local-[0-9a-f-]{36}\)/.test(err.message);
  assert.throws(() => bridge.requireProvider(undefined), namesMachines);
  assert.throws(() => bridge.requireProvider('this-computer'), namesMachines);

  // When only one provider remains live, 'this-computer' resolves to it.
  p2.detach();
  assert.equal(bridge.requireProvider('this-computer')?.id, p1.providerId);

  p1.detach();
});

test('concurrent connections sending hello with undefined providerId match distinct awaiting providers with zero "this computer" entries', () => {
  const bridge = createLocalExecBridge();
  const d1 = bridge.registerProvider(() => {});
  const d2 = bridge.registerProvider(() => {});
  const d3 = bridge.registerProvider(() => {});

  bridge.submitResponses({
    providerId: undefined,
    frames: [{ kind: 'hello', computerId: 'mac-mini', label: 'liangqishideMac-mini.local' }],
  });
  bridge.submitResponses({
    providerId: undefined,
    frames: [{ kind: 'hello', computerId: 'mac-mbp', label: 'hongfaqiudeMacBook-Pro.local' }],
  });
  bridge.submitResponses({
    providerId: undefined,
    frames: [{ kind: 'hello', computerId: 'win-desktop', label: 'DESKTOP-JBGUQCK' }],
  });

  const computers = bridge.listComputers();
  assert.equal(computers.length, 3);
  assert.deepEqual(
    computers.map((c) => [c.id, c.label, c.connected]),
    [
      ['mac-mini', 'liangqishideMac-mini.local', true],
      ['mac-mbp', 'hongfaqiudeMacBook-Pro.local', true],
      ['win-desktop', 'DESKTOP-JBGUQCK', true],
    ],
  );
  assert.equal(computers.some((c) => c.label === 'this computer'), false);

  d1();
  d2();
  d3();
});

test('unknown or stale explicit providerId is ignored and never overwrites another machine', () => {
  const bridge = createLocalExecBridge();
  const mbp = attachProvider(bridge, { computerId: 'mac-mbp', label: 'MacBook Pro' });

  bridge.submitResponses({
    providerId: 'stale-provider-id',
    frames: [{ kind: 'hello', computerId: 'mac-mini', label: 'Mac mini' }],
  });

  const computers = bridge.listComputers();
  assert.equal(computers.length, 1);
  assert.equal(computers[0].id, 'mac-mbp');
  assert.equal(computers[0].label, 'MacBook Pro');

  mbp.detach();
});

test('un-helloed provider does not appear in listComputers() and expires after SAND_LOCAL_EXEC_HELLO_WINDOW_MS', () => {
  let now = 1_000;
  const bridge = createLocalExecBridge({ clock: { now: () => now } });
  const pending = [];
  const detachPending = bridge.registerProvider((frame) => pending.push(frame));

  assert.deepEqual(bridge.listComputers(), []);
  assert.equal(bridge.liveProviders().length, 1);

  now += 31_000;
  assert.equal(bridge.liveProviders().length, 0);
  assert.deepEqual(bridge.listComputers(), []);

  detachPending();
});

test('listComputers() prefers live provider over stale duplicate for the same computerId', () => {
  let now = 1_000;
  const bridge = createLocalExecBridge({ clock: { now: () => now } });

  const stale = attachProvider(bridge, { computerId: 'mac-mini', label: 'Old Mini' });
  bridge.submitResponses({ providerId: stale.providerId, frames: [{ kind: 'ping' }] });
  now += 100_000; // stale exceeds 90s heartbeat window

  const fresh = attachProvider(bridge, { computerId: 'mac-mini', label: 'Mac mini' });
  // Make fresh slightly older in lastSeenAt than a hypothetical ping, or test when stale receives a newer frame?
  // Even if stale had a later timestamp before expiring or equal timestamp, live wins:
  const computers = bridge.listComputers();
  assert.equal(computers.length, 1);
  assert.equal(computers[0].id, 'mac-mini');
  assert.equal(computers[0].label, 'Mac mini');
  assert.equal(computers[0].connected, true);

  // Also test reverse registration order: fresh registered first, then stale registered later and goes stale.
  fresh.detach();
  stale.detach();

  now = 1_000;
  const liveFirst = attachProvider(bridge, { computerId: 'mac-mini', label: 'Live Mini' });
  const staleSecond = attachProvider(bridge, { computerId: 'mac-mini', label: 'Stale Mini' });
  bridge.submitResponses({ providerId: liveFirst.providerId, frames: [{ kind: 'ping' }] });
  bridge.submitResponses({ providerId: staleSecond.providerId, frames: [{ kind: 'ping' }] });
  now += 50_000;
  bridge.submitResponses({ providerId: liveFirst.providerId, frames: [{ kind: 'ping' }] });
  // Advance past 90s for staleSecond, while liveFirst is at 50s.
  now += 50_000;

  const list2 = bridge.listComputers();
  assert.equal(list2.length, 1);
  assert.equal(list2[0].label, 'Live Mini');
  assert.equal(list2[0].connected, true);

  liveFirst.detach();
  staleSecond.detach();
});

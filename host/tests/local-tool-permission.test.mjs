import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createApprovalRegistry } from '../runtime/host-auto-review.mjs';
import { createExtensionStarter } from '../runtime/host-extensions.mjs';
import {
  HOST_APPROVAL_PREFIX,
  LOCAL_TOOL_PERMISSION_AWAITING_TAB_ID,
  capPermission,
  describeLocalExecAction,
  resolveMachinePermission,
  startLocalToolPermission,
} from '../runtime/host-local-tool-permission.mjs';
import { SandLocalExecError } from '../runtime/local-exec-bridge.mjs';

function makeAgentSink() {
  const cards = [];
  const settled = [];
  const awaitingStates = [];
  let seq = 0;
  return {
    cards,
    settled,
    awaitingStates,
    sink: {
      async postCard(message) {
        const entryId = `entry-${++seq}`;
        cards.push({ entryId, message });
        return entryId;
      },
      settleCard(event) {
        settled.push(event);
      },
      setAwaiting(state) {
        awaitingStates.push(state);
      },
    },
  };
}

function makeFakeLibrary(dataDir, registryOverrides = {}) {
  class FakeRemoteResourceAccessor {
    constructor(execManager) {
      this.execManager = execManager;
    }
    get(resource) {
      return resource.remoteImplementation(this.execManager);
    }
  }
  const fakeShellResource = {
    name: 'shell-stream-executor',
    remoteImplementation(execManager) {
      return {
        async *execute(ctx, args, options) {
          for await (const msg of execManager.createExecInstance(ctx, id => ({
            id,
            shellStreamArgs: args,
            machineId: options?.machineId,
            toJson() {
              return {
                id,
                shellStreamArgs: args,
                ...(options?.machineId !== undefined ? { machineId: options.machineId } : {}),
              };
            },
          }))) {
            yield msg;
          }
        },
      };
    },
  };

  let onStopCallbacks = [];
  const hostExtensionRegistry = [
    { id: 'settings', start: async () => registryOverrides.settings ?? {} },
    {
      id: 'transcript',
      start: async () => ({
        createAwaitingStateSink: () => ({}),
        expireAllPendingAutoReviewApprovalCards: async () => {},
        listAgentIds: () => [],
      }),
    },
    { id: 'auto-review', start: async () => ({}) },
    { id: 'local-tool-permission', start: async () => registryOverrides.localToolPermission ?? { resolveAsk: async () => {} } },
    { id: 'local-exec', start: async () => ({}) },
  ];

  return {
    library: {
      getSandRootDir: () => dataDir,
      RemoteResourceAccessor: FakeRemoteResourceAccessor,
      sandLocalToolScopeKey: { symbol: Symbol('scope'), defaultValue: undefined },
      ExecClientMessage: { fromJson: json => json },
      ExecClientControlMessage: {
        fromJson(json) {
          const [k, v] = Object.entries(json ?? {})[0] ?? [];
          return { message: { case: k, value: v } };
        },
      },
      AutoReviewService: class {
        async sweepStaleAwaitingBadges() {}
        stop() {}
      },
      hostExtensionRegistry,
      startHostExtensions: async ({ extensions, host }) => {
        const apis = {};
        const order = [];
        onStopCallbacks = [];
        for (const ext of extensions) {
          order.push(ext.id);
          apis[ext.id] = await ext.start({
            host,
            deps: {
              settings: apis.settings,
              transcript: apis.transcript,
              'auto-review': apis['auto-review'],
              'local-tool-permission': apis['local-tool-permission'],
              telemetry: { logs: { reportLocalExecProvider() {}, reportLocalExecRefused() {} } },
            },
            onStop(fn) {
              onStopCallbacks.push(fn);
            },
          });
        }
        return {
          order,
          apis,
          stop: async () => {
            for (const fn of onStopCallbacks) fn();
          },
        };
      },
    },
    fakeShellResource,
  };
}

function attachFakeMac(bridge, { computerId, label }) {
  const framesSent = [];
  const detach = bridge.registerProvider(frame => {
    framesSent.push(frame);
  });
  const welcome = framesSent.find(f => f.kind === 'welcome');
  assert.ok(welcome?.providerId);
  bridge.submitResponses({
    providerId: welcome.providerId,
    frames: [{ kind: 'hello', computerId, label, localRoot: '/tmp', terminalsFolder: `/tmp/${computerId}/terminals` }],
  });
  return {
    providerId: welcome.providerId,
    framesSent,
    respondExecStdout(requestId, stdoutText) {
      bridge.submitResponses({
        providerId: welcome.providerId,
        frames: [
          { kind: 'client', requestId, message: { id: 0, shellStream: { stdout: { data: stdoutText } } } },
          { kind: 'client', requestId, message: { id: 0, shellStream: { exit: { code: 0 } } } },
          { kind: 'control', requestId, message: { streamClose: {} } },
        ],
      });
    },
    respondExecThrow(requestId, errorText) {
      bridge.submitResponses({
        providerId: welcome.providerId,
        frames: [
          { kind: 'control', requestId, message: { throw: { error: errorText } } },
        ],
      });
    },
    respondFileError(requestId, errorText) {
      bridge.submitResponses({
        providerId: welcome.providerId,
        frames: [
          { kind: 'file-error', requestId, error: errorText },
        ],
      });
    },
    detach,
  };
}

test('capPermission and resolveMachinePermission enforce defaults, machineId overrides, and ceiling tightening', () => {
  assert.equal(capPermission('always', undefined), 'always');
  assert.equal(capPermission('always', 'ask'), 'ask');
  assert.equal(capPermission('always', 'never'), 'never');
  assert.equal(capPermission('ask', 'never'), 'never');
  assert.equal(capPermission('ask', 'always'), 'ask');
  assert.equal(capPermission('never', 'always'), 'never');
  assert.equal(capPermission('invalid', undefined), 'ask');

  // Unset defaults to ask
  assert.equal(resolveMachinePermission({}, 'mac-1'), 'ask');

  // Machine-specific overrides + global fallback
  const perMachine = {
    localToolPermission: 'ask',
    localToolPermissionByMachineId: {
      'mac-always': 'always',
      'mac-never': 'never',
    },
  };
  assert.equal(resolveMachinePermission(perMachine, 'mac-always'), 'always');
  assert.equal(resolveMachinePermission(perMachine, 'mac-never'), 'never');
  assert.equal(resolveMachinePermission(perMachine, 'mac-other'), 'ask');
  assert.equal(resolveMachinePermission(perMachine, undefined), 'ask');

  // Ceiling tightens always -> ask, keeps never -> never, never loosens
  const cappedAsk = { ...perMachine, localToolPermissionCeiling: 'ask' };
  assert.equal(resolveMachinePermission(cappedAsk, 'mac-always'), 'ask');
  assert.equal(resolveMachinePermission(cappedAsk, 'mac-never'), 'never');
  assert.equal(resolveMachinePermission(cappedAsk, 'mac-other'), 'ask');

  const cappedNever = { ...perMachine, localToolPermissionCeiling: 'never' };
  assert.equal(resolveMachinePermission(cappedNever, 'mac-always'), 'never');
  assert.equal(resolveMachinePermission(cappedNever, 'mac-never'), 'never');
  assert.equal(resolveMachinePermission(cappedNever, 'mac-other'), 'never');

  const cappedAlways = { ...perMachine, localToolPermissionCeiling: 'always' };
  assert.equal(resolveMachinePermission(cappedAlways, 'mac-always'), 'always');
  assert.equal(resolveMachinePermission(cappedAlways, 'mac-never'), 'never');
  assert.equal(resolveMachinePermission(cappedAlways, 'mac-other'), 'ask');
});

test('startLocalToolPermission: always passes without cards and never blocks with actionable reason', async () => {
  const settings = { localToolPermission: 'always' };
  const ext = startLocalToolPermission({ onStop() {} }, null, {
    getSettings: () => ({ getSettings: () => settings }),
  });
  const sinkState = makeAgentSink();
  ext.bindAgent('agent-1', sinkState.sink);

  assert.equal(ext.requiresApproval('mac-1'), false);
  assert.equal(ext.blockedReason('mac-1'), undefined);
  assert.deepEqual(await ext.authorize({ agentId: 'agent-1' }, { machineId: 'mac-1', action: 'run-command', command: 'ls' }), {
    allowed: true,
  });
  assert.equal(sinkState.cards.length, 0);

  settings.localToolPermission = 'never';
  assert.equal(ext.requiresApproval('mac-1'), false);
  assert.match(ext.blockedReason('mac-1'), /Settings → Bot → Execution on Local Computer.*Never/);
  const denied = await ext.authorize({ agentId: 'agent-1' }, { machineId: 'mac-1', action: 'run-command', command: 'ls' });
  assert.equal(denied.allowed, false);
  assert.match(denied.reason, /disabled/i);
  assert.equal(sinkState.cards.length, 0);
});

test('startLocalToolPermission: ask posts approval card, supports approve / deny / always grant & grant TTL', async () => {
  let currentTime = 1_000_000;
  const approvals = createApprovalRegistry();
  const ext = startLocalToolPermission({ onStop() {} }, null, {
    now: () => currentTime,
    ttlMs: 5_000,
    grantTtlMs: 1_000,
    getSettings: () => ({ getSettings: () => ({ localToolPermission: 'ask' }) }),
    getAutoReview: () => ({ approvals }),
  });

  const sinkState = makeAgentSink();
  ext.bindAgent('agent-1', sinkState.sink);
  assert.equal(ext.requiresApproval('mac-1'), true);

  // Without bound chat sink -> fails closed with actionable guidance
  const noSinkDecision = await ext.authorize({ agentId: 'unbound-agent' }, { machineId: 'mac-1', action: 'run-command', command: 'pwd' });
  assert.equal(noSinkDecision.allowed, false);
  assert.match(noSinkDecision.reason, /Always allow/i);

  // 1. Approve once via resolveAsk
  const pendingApprove = ext.authorize(
    { agentId: 'agent-1' },
    { machineId: 'mac-1', machineLabel: 'MacBook Pro', action: 'run-command', target: 'echo hi', command: 'echo hi' },
  );
  await new Promise(r => setTimeout(r, 10));
  assert.equal(sinkState.cards.length, 1);
  assert.equal(sinkState.cards[0].message.type, 'auto-review-approval');
  const req1 = sinkState.cards[0].message.approval.requestId;
  assert.equal(sinkState.awaitingStates[0].tabId, LOCAL_TOOL_PERMISSION_AWAITING_TAB_ID);
  assert.equal(ext.getPendingApprovals().length, 1);

  await ext.resolveAsk({ requestId: req1, resolution: 'approved' });
  const res1 = await pendingApprove;
  assert.equal(res1.allowed, true);
  assert.ok(res1.approvalId.startsWith(HOST_APPROVAL_PREFIX));
  assert.equal(sinkState.settled.at(-1).status, 'approved');
  assert.equal(sinkState.awaitingStates.at(-1), null);
  assert.equal(ext.getPendingApprovals().length, 0);

  // 2. Deny via auto-review registry (card UI click path)
  const pendingDeny = ext.authorize(
    { agentId: 'agent-1' },
    { machineId: 'mac-1', action: 'run-command', target: 'rm -rf /tmp/x', command: 'rm -rf /tmp/x' },
  );
  await new Promise(r => setTimeout(r, 10));
  const req2 = sinkState.cards[1].message.approval.requestId;
  assert.equal(approvals.resolve({ requestId: req2, resolution: 'denied' }), true);
  const res2 = await pendingDeny;
  assert.equal(res2.allowed, false);
  assert.match(res2.reason, /declined/i);
  assert.equal(sinkState.settled.at(-1).status, 'denied');

  // 3. Always grant caches exact (agent, machine, action, target) until grantTtlMs expires
  const pendingAlways = ext.authorize(
    { agentId: 'agent-1' },
    { machineId: 'mac-1', action: 'run-command', target: 'uname -a', command: 'uname -a' },
  );
  await new Promise(r => setTimeout(r, 10));
  const req3 = sinkState.cards[2].message.approval.requestId;
  await ext.resolveAsk({ requestId: req3, resolution: 'always' });
  const res3 = await pendingAlways;
  assert.equal(res3.allowed, true);
  assert.equal(sinkState.settled.at(-1).status, 'always');

  // Reusing within grantTtlMs succeeds immediately without posting a new card
  const resCached = await ext.authorize(
    { agentId: 'agent-1' },
    { machineId: 'mac-1', action: 'run-command', target: 'uname -a', command: 'uname -a' },
  );
  assert.equal(resCached.allowed, true);
  assert.ok(resCached.approvalId.startsWith(HOST_APPROVAL_PREFIX));
  assert.equal(sinkState.cards.length, 3);

  // Advancing fake clock past grantTtlMs expires grant and prompts again
  currentTime += 1_001;
  const pendingAfterGrantExpiry = ext.authorize(
    { agentId: 'agent-1' },
    { machineId: 'mac-1', action: 'run-command', target: 'uname -a', command: 'uname -a' },
  );
  await new Promise(r => setTimeout(r, 10));
  assert.equal(sinkState.cards.length, 4);
  await ext.resolveAsk({ requestId: sinkState.cards[3].message.approval.requestId, resolution: 'approved' });
  assert.equal((await pendingAfterGrantExpiry).allowed, true);
});

test('startLocalToolPermission: TTL expires unanswered card, settles status expired, and cleans up registries', async () => {
  const approvals = createApprovalRegistry();
  const ext = startLocalToolPermission({ onStop() {} }, null, {
    ttlMs: 30,
    getSettings: () => ({ getSettings: () => ({ localToolPermission: 'ask' }) }),
    getAutoReview: () => ({ approvals }),
  });
  const sinkState = makeAgentSink();
  ext.bindAgent('agent-ttl', sinkState.sink);

  const decision = await ext.authorize(
    { agentId: 'agent-ttl' },
    { machineId: 'mac-1', action: 'run-command', target: 'sleep 1', command: 'sleep 1' },
  );
  assert.equal(decision.allowed, false);
  assert.match(decision.reason, /expired before anyone answered/i);

  await new Promise(r => setTimeout(r, 10));
  assert.equal(sinkState.cards.length, 1);
  assert.equal(sinkState.settled.at(-1).status, 'expired');
  assert.equal(sinkState.awaitingStates.at(-1), null);
  assert.equal(ext.getPendingApprovals().length, 0);
  assert.equal(approvals.pending().length, 0);
});

test('startLocalToolPermission: syncSettings works with fake clock vs settings.json and expires stale pending cards', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rokbot-ltp-settings-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const settingsFilePath = join(dir, 'settings.json');
  await writeFile(settingsFilePath, JSON.stringify({ localToolPermission: 'always' }), 'utf8');

  let fakeNow = 10_000;
  let fallbackCalls = 0;
  const ext = startLocalToolPermission(
    { onStop() {} },
    {
      async resolveAsk(args) {
        fallbackCalls += 1;
        return { delegated: args.requestId };
      },
    },
    {
      now: () => fakeNow,
      settingsFilePath,
    },
  );
  const sinkState = makeAgentSink();
  ext.bindAgent('agent-sync', sinkState.sink);

  // Initial read from settings.json on disk -> always
  assert.equal(ext.effectivePermission('mac-1'), 'always');
  assert.equal(ext.requiresApproval('mac-1'), false);

  // syncSettings with fake clock (fakeNow=10_000 < file mtimeMs) must still take precedence over older file
  ext.syncSettings({ localToolPermission: 'ask' });
  assert.equal(ext.effectivePermission('mac-1'), 'ask');
  assert.equal(ext.requiresApproval('mac-1'), true);

  // Start a pending card, then change setting away from ask -> card expires as settings_change
  const pendingDecision = ext.authorize(
    { agentId: 'agent-sync' },
    { machineId: 'mac-1', action: 'run-command', command: 'id' },
  );
  await new Promise(r => setTimeout(r, 10));
  assert.equal(ext.getPendingApprovals().length, 1);
  ext.syncSettings({ localToolPermission: 'never' });
  const res = await pendingDecision;
  assert.equal(res.allowed, false);
  assert.match(res.reason, /expired/i);

  // Unknown requestId delegates to originalApi.resolveAsk
  assert.deepEqual(await ext.resolveAsk({ requestId: 'unknown-req' }), { delegated: 'unknown-req' });
  assert.equal(fallbackCalls, 1);

  // Rewriting settings.json with same size/content structure is picked up
  await new Promise(r => setTimeout(r, 15));
  await writeFile(settingsFilePath, JSON.stringify({ localToolPermission: 'ask', localToolPermissionCeiling: 'ask' }), 'utf8');
  assert.equal(ext.effectivePermission('mac-1'), 'ask');

  // beginTurn(agentId) interrupts pending card for that agent
  const interruptedDecision = ext.authorize(
    { agentId: 'agent-sync' },
    { machineId: 'mac-1', action: 'run-command', command: 'date' },
  );
  await new Promise(r => setTimeout(r, 10));
  assert.equal(ext.getPendingApprovals().length, 1);
  assert.equal(ext.beginTurn('agent-sync'), 1);
  assert.equal(ext.directionEpoch('agent-sync'), 1);
  const interruptedRes = await interruptedDecision;
  assert.equal(interruptedRes.allowed, false);
  assert.match(interruptedRes.reason, /interrupted/i);
});

test('createExtensionStarter wires startLocalToolPermission onto local-exec gate end-to-end', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rokbot-ltp-ext-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const prevDataDir = process.env.ROKBOT_DATA_DIR;
  process.env.ROKBOT_DATA_DIR = dir;
  t.after(() => {
    if (prevDataDir === undefined) delete process.env.ROKBOT_DATA_DIR;
    else process.env.ROKBOT_DATA_DIR = prevDataDir;
  });

  const currentSettings = {
    localToolPermission: 'ask',
    localToolPermissionByMachineId: {
      'mac-always': 'always',
      'mac-never': 'never',
    },
  };
  const { library, fakeShellResource } = makeFakeLibrary(dir, {
    settings: { getSettings: () => currentSettings },
  });

  const started = await createExtensionStarter(library, { policy: { models: [] }, model: 'm' })({
    host: { log() {}, events: { emit() {} } },
  });
  t.after(() => started.stop());

  const permApi = started.api('local-tool-permission');
  const execBridge = started.api('local-exec');
  assert.equal(typeof permApi.requiresApproval, 'function');
  assert.equal(typeof permApi.authorize, 'function');

  const sinkState = makeAgentSink();
  permApi.bindAgent('agent-e2e', sinkState.sink);

  const macAsk = attachFakeMac(execBridge, { computerId: 'mac-ask', label: 'Mac Ask' });
  const macAlways = attachFakeMac(execBridge, { computerId: 'mac-always', label: 'Mac Always' });
  const macNever = attachFakeMac(execBridge, { computerId: 'mac-never', label: 'Mac Never' });

  const { remoteAccessor } = await execBridge.box.ensureReady({}, 'agent-e2e');
  const shell = remoteAccessor.get(fakeShellResource);

  const ctx = {
    get(key) {
      if (key === library.sandLocalToolScopeKey) return { agentId: 'agent-e2e', toolCallId: 'tc-1' };
      return undefined;
    },
  };

  async function runShell(machineId) {
    const out = [];
    for await (const msg of shell.execute(ctx, { command: 'whoami' }, { machineId })) {
      out.push(msg);
    }
    return out;
  }

  // 1. machineId = mac-never -> blocked immediately before touching provider
  await assert.rejects(
    () => runShell('mac-never'),
    err => err instanceof SandLocalExecError && /disabled/i.test(err.message),
  );
  assert.equal(macNever.framesSent.some(f => f.kind === 'exec'), false);

  // 2. machineId = mac-always -> runs directly without posting an approval card
  const alwaysPromise = runShell('mac-always');
  await new Promise(r => setTimeout(r, 10));
  const alwaysReq = macAlways.framesSent.find(f => f.kind === 'exec');
  assert.ok(alwaysReq);
  assert.equal(alwaysReq.approvalId, undefined);
  assert.equal(sinkState.cards.length, 0);
  macAlways.respondExecStdout(alwaysReq.requestId, 'ok-always\n');
  const alwaysOut = await alwaysPromise;
  assert.equal(alwaysOut[0].shellStream.stdout.data, 'ok-always\n');

  // 3. Ceiling tightening ('ask') turns mac-always into ask
  permApi.syncSettings({ ...currentSettings, localToolPermissionCeiling: 'ask' });
  assert.equal(permApi.requiresApproval('mac-always'), true);
  assert.equal(permApi.effectivePermission('mac-never'), 'never');

  // 4. machineId = mac-ask -> posts card, waits for approval, forwards approvalId to provider
  const askPromise = runShell('mac-ask');
  await new Promise(r => setTimeout(r, 10));
  assert.equal(macAsk.framesSent.some(f => f.kind === 'exec'), false, 'exec must not be sent before approval');
  assert.equal(sinkState.cards.length, 1);
  const askReqId = sinkState.cards[0].message.approval.requestId;
  await permApi.resolveAsk({ requestId: askReqId, resolution: 'approved' });

  await new Promise(r => setTimeout(r, 10));
  const execFrame = macAsk.framesSent.find(f => f.kind === 'exec');
  assert.ok(execFrame);
  assert.ok(execFrame.approvalId?.startsWith(HOST_APPROVAL_PREFIX));
  macAsk.respondExecStdout(execFrame.requestId, 'ok-ask\n');
  const askOut = await askPromise;
  assert.equal(askOut[0].shellStream.stdout.data, 'ok-ask\n');

  // 5. Host approves, but connected desktop client still rejects with "not approved..." -> decorated hint
  const mismatchPromise = runShell('mac-ask');
  await new Promise(r => setTimeout(r, 10));
  assert.equal(sinkState.cards.length, 2);
  await permApi.resolveAsk({ requestId: sinkState.cards[1].message.approval.requestId, resolution: 'approved' });
  await new Promise(r => setTimeout(r, 10));
  const mismatchFrame = macAsk.framesSent.filter(f => f.kind === 'exec').at(-1);
  assert.ok(mismatchFrame?.approvalId);
  macAsk.respondExecThrow(mismatchFrame.requestId, "This action was not approved on the user's computer.");

  await assert.rejects(
    () => mismatchPromise,
    err => /Approved on Host, but the connected desktop client rejected the approval token/i.test(err.message)
      && /Always allow/i.test(err.message),
  );

  // 6. File download mismatch when desktop client returns short "not approved" error
  const macBox = execBridge.userComputers.resolve('mac-ask').box;
  const dlPromise = macBox.downloadFile(ctx, 'agent-e2e', '/tmp/secret.txt');
  await new Promise(r => setTimeout(r, 10));
  assert.equal(sinkState.cards.length, 3);
  await permApi.resolveAsk({ requestId: sinkState.cards[2].message.approval.requestId, resolution: 'approved' });
  await new Promise(r => setTimeout(r, 10));
  const dlFrame = macAsk.framesSent.find(f => f.kind === 'download');
  assert.ok(dlFrame?.approvalId);
  macAsk.respondFileError(dlFrame.requestId, 'not approved');

  await assert.rejects(
    () => dlPromise,
    err => err instanceof SandLocalExecError
      && /Approved on Host, but the connected desktop client rejected the approval token/i.test(err.message)
      && /Always allow/i.test(err.message),
  );
});

test('describeLocalExecAction formats shell, file read/write, and transfer descriptors', () => {
  const shellDesc = describeLocalExecAction(
    { kind: 'exec', serverMessage: { shellStreamArgs: { command: 'ls -la' } } },
    { machineLabel: 'My Mac' },
  );
  assert.equal(shellDesc.action, 'run-command');
  assert.equal(shellDesc.target, 'ls -la');
  assert.match(shellDesc.summary, /My Mac: ls -la/);

  const dlDesc = describeLocalExecAction({ kind: 'download', path: '/tmp/a.txt' }, { machineLabel: 'My Mac' });
  assert.equal(dlDesc.action, 'read-file');
  assert.equal(dlDesc.target, '/tmp/a.txt');

  const ulDesc = describeLocalExecAction({ kind: 'file-write-begin', path: '/tmp/b.txt' }, { machineLabel: 'My Mac' });
  assert.equal(ulDesc.action, 'write-file');
  assert.equal(ulDesc.target, '/tmp/b.txt');
});

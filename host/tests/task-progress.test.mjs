import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createTaskProgressHub, computeActiveProgress } from '../runtime/task-progress.mjs';
import { createLocalTrackedTasksPort } from '../runtime/local-state-tools.mjs';
import { createListArrangement } from '../runtime/list-arrangement.mjs';
import { scopeEventFrame } from '../server/event-frame-filter.mjs';

test('computeActiveProgress summarizes open tasks, blocked cards, and live workers', () => {
  assert.equal(computeActiveProgress({ tasks: [], workers: [], isRunning: false }), null);

  const working = computeActiveProgress({
    tasks: [
      { key: 'T-1', title: 'Collect specs', status: 'done' },
      { key: 'T-2', title: 'Compare prices', status: 'in_progress' },
      { key: 'T-3', title: 'Summarize report', status: 'queued' },
    ],
    workers: [{ kind: 'subagent', workId: 'w-1', status: 'running', title: 'Fetch hotel rates', lastActivity: 'Reading booking page' }],
    isRunning: true,
    updatedAtMs: 1000,
  });
  assert.equal(working.phase, 'working');
  assert.equal(working.done, 1);
  assert.equal(working.total, 3);
  assert.equal(working.runningWorkers, 1);
  assert.match(working.summary, /1\/3 · Compare prices/);

  const blocked = computeActiveProgress({
    tasks: [{ key: 'T-1', title: 'Confirm hotel choice', status: 'for_review' }],
    workers: [],
    isRunning: false,
  });
  assert.equal(blocked.phase, 'blocked');
  assert.match(blocked.summary, /待确认 · Confirm hotel choice/);
});

test('createTaskProgressHub aggregates tracked tasks + live workers, mutates, and emits SSE events', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rokbot-task-progress-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const events = [];
  const rosterRefreshes = [];
  const subListeners = new Set();
  const fakeTm = {
    roster: {
      listAgentsSync: () => [{ id: 'bot-1', name: 'Muse Ops', isRunning: false }],
      emitAgentUpdate: (id) => rosterRefreshes.push(id),
    },
    rokbotBackgroundRecovery: {
      subscribe: (fn) => { subListeners.add(fn); return () => subListeners.delete(fn); },
      getLiveWork: (id) => id === 'bot-1'
        ? [{ agentId: 'bot-1', kind: 'subagent', workId: 'sub-9', title: 'Scrape prices', status: 'running', elapsedMs: 12000, toolCallCount: 4, lastActivity: 'Searching', stalled: false }]
        : [],
      abortWorker: (_id, workId) => ({ ok: true, abortedLive: true, workId }),
    },
  };

  const hub = createTaskProgressHub({
    tm: fakeTm,
    resolveAgentDir: () => dir,
    rosterRefresh: (id) => fakeTm.roster.emitAgentUpdate(id),
    runWake: async () => 'delivered',
  });
  t.after(() => hub.dispose());
  hub.subscribe((frame) => events.push(frame));

  const port = createLocalTrackedTasksPort({
    library: {},
    agentDir: dir,
    onChange: () => hub.notifyTasksChanged('bot-1'),
  });
  const createTool = port.tools.find((tool) => tool.name === 'CreateTrackedTasks');
  await createTool.execute({}, null, (async function* () {
    yield JSON.stringify({ tasks: [{ title: 'Step A', status: 'in_progress' }, { title: 'Step B', status: 'queued' }] });
  })());

  const snap = hub.getSnapshot('bot-1');
  assert.equal(snap.tasks.length, 2);
  assert.equal(snap.workers.length, 1);
  assert.equal(snap.activeProgress.total, 2);
  assert.equal(snap.activeProgress.done, 0);

  const mutated = hub.mutateTask('bot-1', { op: 'update', key: 'T-1', status: 'done' });
  assert.equal(mutated.ok, true);
  assert.equal(mutated.snapshot.activeProgress.done, 1);

  const nudgeRes = await hub.nudge('bot-1', { kind: 'status' });
  assert.equal(nudgeRes.ok, true);
  assert.equal(nudgeRes.outcome, 'delivered');

  const abortRes = await hub.nudge('bot-1', { kind: 'cancel_worker', workId: 'sub-9' });
  assert.equal(abortRes.ok, true);
  assert.equal(abortRes.abortedLive, true);

  await new Promise((r) => setTimeout(r, 90));
  assert.ok(events.some((e) => e.channel === 'task-progress' && e.payload?.agentId === 'bot-1'));
  assert.ok(rosterRefreshes.includes('bot-1'));
});

test('list-arrangement attaches activeProgress and event-frame-filter isolates task-progress SSE per tenant', async () => {
  const arrangement = createListArrangement({
    readTail: async () => [],
    readTaskSummary: (id) => (id === 'bot-a' ? { summary: '1/2 · Step 2', phase: 'working', done: 1, total: 2 } : null),
  });
  const decorated = await arrangement.decorateAll([{ id: 'bot-a' }, { id: 'bot-b' }]);
  assert.equal(decorated[0].activeProgress.summary, '1/2 · Step 2');
  assert.equal(decorated[1].activeProgress ?? null, null);

  const canAccess = (id) => id === 'bot-a';
  const allowedFrame = scopeEventFrame({ channel: 'task-progress', payload: { agentId: 'bot-a', activeProgress: { done: 1 } } }, { canAccess, isPrimary: false });
  const deniedFrame = scopeEventFrame({ channel: 'task-progress', payload: { agentId: 'bot-b', activeProgress: { done: 1 } } }, { canAccess, isPrimary: false });
  assert.ok(allowedFrame);
  assert.equal(deniedFrame, null);
});

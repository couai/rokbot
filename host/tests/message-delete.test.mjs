import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extractMessageSummary,
  listDeletableMessages,
  deleteTranscriptMessages,
} from '../runtime/message-delete.mjs';

function makeHostHarness(initialEntries = [], { active = true, running = false } = {}) {
  const entries = initialEntries.map((e) => ({ ...e }));
  const emittedRoster = [];
  const emittedAgentsCalls = [];
  const evictedRunners = [];
  const setActiveCalls = [];
  let closed = false;

  const db = {
    getTranscriptEntries: () => entries.map((e) => ({ ...e })),
    deleteTranscriptEntry: (id) => {
      const idx = entries.findIndex((e) => e.id === id);
      if (idx === -1) return false;
      entries.splice(idx, 1);
      return true;
    },
  };

  const session = { id: 'agent-1', db };
  const tm = {
    sessions: {
      activeSession: active ? session : { id: 'other-agent', db: null },
      leaseBackgroundSession: async (id) => ({
        session: id === 'agent-1' ? session : { id, db: { getTranscriptEntries: () => [], deleteTranscriptEntry: () => false } },
        [Symbol.dispose]: () => { closed = true; },
      }),
      setActiveTranscript: (agentId, next) => {
        setActiveCalls.push({ agentId, count: next.length });
      },
    },
    roster: {
      emit: (evt) => emittedRoster.push(evt),
      emitAgents: async () => { emittedAgentsCalls.push(Date.now()); },
    },
    runnerRegistry: {
      deleteRunner: (id) => evictedRunners.push(id),
    },
    runLifecycle: {
      runningAgentIds: () => new Set(running ? ['agent-1'] : []),
    },
  };

  return {
    host: { transcript: tm },
    entries,
    emittedRoster,
    emittedAgentsCalls,
    evictedRunners,
    setActiveCalls,
    wasLeaseClosed: () => closed,
  };
}

test('extractMessageSummary converts user-visible bubbles and ignores internal entries', () => {
  assert.equal(extractMessageSummary({ kind: 'request-id', id: 'r1' }), null);
  assert.equal(extractMessageSummary({ kind: 'tool-call', id: 'tc1' }), null);
  assert.equal(extractMessageSummary({ kind: 'message', id: 'sys1', role: 'system', content: 'sys' }), null);

  const u = extractMessageSummary({ kind: 'message', id: 'm1', role: 'user', content: 'Hello\n  world', timestampMs: 100 });
  assert.deepEqual(u, { id: 'm1', kind: 'message', role: 'user', text: 'Hello world', timestampMs: 100 });

  const a = extractMessageSummary({ kind: 'send-message', id: 'm2', message: { type: 'text', content: 'Bot reply' }, timestampMs: 200 });
  assert.deepEqual(a, { id: 'm2', kind: 'send-message', role: 'assistant', text: 'Bot reply', timestampMs: 200 });

  const att = extractMessageSummary({ kind: 'user-attachment', id: 'a1', file_name: 'report.pdf', timestampMs: 300 });
  assert.deepEqual(att, { id: 'a1', kind: 'user-attachment', role: 'user', text: '[附件] report.pdf', timestampMs: 300 });

  const img = extractMessageSummary({ kind: 'user-attachment', id: 'i1', file_name: 'photo.png', mimeType: 'image/png', timestampMs: 310 });
  assert.deepEqual(img, { id: 'i1', kind: 'user-attachment', role: 'user', text: '[图片] photo.png', timestampMs: 310 });

  const vid = extractMessageSummary({ kind: 'send-message', id: 'v1', message: { type: 'video' }, timestampMs: 320 });
  assert.deepEqual(vid, { id: 'v1', kind: 'send-message', role: 'assistant', text: '[视频]', timestampMs: 320 });

  const selectedImgs = extractMessageSummary({ kind: 'message', id: 'm3', role: 'user', content: '', selectedImages: [{ path: '/tmp/a.jpg' }], timestampMs: 330 });
  assert.deepEqual(selectedImgs, { id: 'm3', kind: 'message', role: 'user', text: '[图片]', timestampMs: 330 });
});

test('listDeletableMessages returns newest-first filtered bubbles respecting limit', async () => {
  const { host } = makeHostHarness([
    { kind: 'message', id: 'm1', role: 'user', content: 'first', timestampMs: 1 },
    { kind: 'request-id', id: 'req1', requestId: 'x' },
    { kind: 'send-message', id: 'm2', message: { type: 'text', content: 'second' }, timestampMs: 2 },
    { kind: 'message', id: 'm3', role: 'user', content: 'third', timestampMs: 3 },
  ]);

  const res = await listDeletableMessages(host, 'agent-1', { limit: 2 });
  assert.equal(res.ok, true);
  assert.deepEqual(res.messages.map((m) => m.id), ['m3', 'm2']);
});

test('deleteTranscriptMessages deletes single & batch IDs, updates active session, evicts idle runner, and broadcasts snapshot', async () => {
  const harness = makeHostHarness([
    { kind: 'message', id: 'm1', role: 'user', content: 'one', timestampMs: 1 },
    { kind: 'send-message', id: 'm2', message: { type: 'text', content: 'two' }, timestampMs: 2 },
    { kind: 'message', id: 'm3', role: 'user', content: 'three', timestampMs: 3 },
    { kind: 'send-message', id: 'm4', message: { type: 'text', content: 'four' }, timestampMs: 4 },
  ]);

  const single = await deleteTranscriptMessages(harness.host, 'agent-1', ['m2', 'missing-id', 'm2']);
  assert.deepEqual(single, { ok: true, agentId: 'agent-1', deletedIds: ['m2'], remainingCount: 3 });
  assert.deepEqual(harness.entries.map((e) => e.id), ['m1', 'm3', 'm4']);
  assert.equal(harness.setActiveCalls.length, 1);
  assert.equal(harness.evictedRunners.length, 1);
  assert.equal(harness.emittedRoster[0].type, 'snapshot');
  assert.equal(harness.emittedRoster[0].activeAgentId, 'agent-1');
  assert.equal(harness.emittedRoster[0].entries.length, 3);
  assert.equal(harness.emittedAgentsCalls.length, 1);

  const batch = await deleteTranscriptMessages(harness.host, 'agent-1', ['m1', 'm4']);
  assert.deepEqual(batch, { ok: true, agentId: 'agent-1', deletedIds: ['m1', 'm4'], remainingCount: 1 });
  assert.deepEqual(harness.entries.map((e) => e.id), ['m3']);
});

test('deleteTranscriptMessages releases background lease and preserves active runner during running turn', async () => {
  const harness = makeHostHarness([
    { kind: 'message', id: 'm1', role: 'user', content: 'one', timestampMs: 1 },
    { kind: 'send-message', id: 'm2', message: { type: 'text', content: 'two' }, timestampMs: 2 },
  ], { active: false, running: true });

  const res = await deleteTranscriptMessages(harness.host, 'agent-1', ['m1']);
  assert.deepEqual(res.deletedIds, ['m1']);
  assert.equal(harness.wasLeaseClosed(), true);
  assert.equal(harness.setActiveCalls.length, 0);
  assert.equal(harness.evictedRunners.length, 0);
});

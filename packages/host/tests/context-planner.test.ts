import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { startMockLlmServer, type MockLlmServerHandle } from '../benchmarks/mock-llm-server.js';
import { cloneMessagePreservingMarkers, contextReminder, isContextReminder, isSyntheticTimeAnchor, markSyntheticTimeAnchor, planContext, turnReminder, type SentPrefixState } from '../src/kernel/context-planner.js';
import { estimateMessagesTokens } from '../src/kernel/context-pruning.js';
import { rebuildPaysOff } from '../src/kernel/engine/context-cache-tracker.js';
import type { ChatMessage } from '../src/kernel/providers/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const system: ChatMessage = { role: 'system', content: 'You are a helpful assistant.' };
const user = (content: string): ChatMessage => ({ role: 'user', content });
const assistant = (content: string): ChatMessage => ({ role: 'assistant', content });
const toolPair = (id: string, content: string): ChatMessage[] => [
  { role: 'assistant', content: '', toolCalls: [{ id, name: 'box_exec', arguments: { command: 'echo ok' } }] },
  { role: 'tool', toolCallId: id, name: 'box_exec', content },
];
const tail = Array.from({ length: 7 }, (_, i) => [assistant('Reply ' + i), user('Follow-up ' + i)]).flat();
const wide = { maxContextTokens: 128_000 };
const tight = { maxContextTokens: 8_000 };

describe('canonical context plan', () => {
  it.each(['openai', 'anthropic'] as const)('expires unsigned %s reasoning before budgeting the next turn', async apiFormat => {
    const read = [system, user('Read'), ...toolPair('file', 'x'.repeat(1800))];
    const thought = 'r'.repeat(22_000);
    const current = read.map(m => m.role !== 'assistant' ? m : {
      ...m, reasoning: thought, reasoningOrigin: { apiFormat, model: 'auto/deepseek-v4.1-flash' },
    });
    const live = await planContext([...current, turnReminder(user('Keep going'))], wide);
    expect(live.messages[2]).toMatchObject({ reasoning: thought });
    const follow = await planContext([...read, assistant('Checking'), ...tail], {
      ...tight, previous: live.nextSentState,
    });
    expect(follow.messages[2]).toEqual(read[2]);
    expect(follow.messages[3]).toEqual(read[3]);
    expect(follow.rebuildReason).toBe('none');
    expect(follow.estimatedTokens).toBeLessThan(1_000);
    expect(live.messages[2]).toMatchObject({ reasoning: thought });
  });

  it('preserves signed and redacted Anthropic blocks across real user turns', async () => {
    const signed: ChatMessage = {
      role: 'assistant', content: 'Checked.', reasoning: 'private',
      reasoningOrigin: { apiFormat: 'anthropic' },
      thinkingBlocks: [{ thinking: 'private', signature: 'sig' }, { thinking: '', redactedData: 'opaque' }],
    };
    const live = await planContext([system, user('Check'), signed], wide);
    const next = await planContext([system, user('Check'), assistant('Checked.'), user('Next')], {
      ...wide, previous: live.nextSentState,
    });
    expect(next.messages[2]).toEqual(signed);
  });

  it('pins the actual emergency preview across appends and moved offsets, never across changed results', async () => {
    const original = 'payload'.repeat(4_000);
    const raw = [system, user('Read'), ...toolPair('file', original), ...tail];
    const initial = await planContext(raw, wide);
    expect(initial.messages[3]!.content).toBe(original);
    const plan = await planContext(raw, { ...tight, previous: initial.nextSentState });
    expect(plan.rebuildReason).toBe('tool_pruned');
    const preview = plan.messages[3]!.content;
    expect(preview).toContain('pruned old tool output');
    expect(plan.nextSentState.messages).toBe(plan.messages);
    expect(plan.estimatedTokens).toBe(estimateMessagesTokens(plan.messages));
    expect(plan.estimatedTokens).toBeLessThan(8_000 * 0.78);
    expect(raw[3]!.content).toBe(original);
    expect(initial.messages[3]!.content).toBe(original);

    let previous = plan.nextSentState;
    for (let i = 0; i < 4; i++) {
      raw.push(assistant('OK'), user('continue ' + i));
      const next = await planContext(structuredClone(raw), { ...wide, previous });
      expect(next.rebuildReason).toBe('none');
      expect(next.messages.slice(0, previous.messages.length)).toEqual(previous.messages);
      expect(next.messages[3]!.content).toBe(preview);
      previous = next.nextSentState;
    }
    const moved = await planContext([system, user('New window'), user('Read'), ...toolPair('file', original)], {
      ...wide, previous,
    });
    expect(moved.rebuildReason).toBe('window_stepped');
    expect(moved.messages[4]!.content).toBe(preview);
    const edited = await planContext([system, user('New window'), user('Read'), ...toolPair('file', 'new output')], {
      ...wide, previous: moved.nextSentState,
    });
    expect(edited.messages[4]!.content).toBe('new output');
    expect(edited.nextSentState.prunedTools).toBeUndefined();
  });

  it('commits a selected batch once, preserving spill previews even under emergency pressure', async () => {
    const large = 'x'.repeat(9_000);
    const raw = [system, user('start'), ...Array.from({ length: 9 }, (_, i) => toolPair(String(i), large)).flat(), ...tail];
    const spill = vi.fn((m: { toolCallId: string }) => '[spillId="' + m.toolCallId + '"]' + 'x'.repeat(680));
    const plan = await planContext(raw, { ...tight, onEvictOversized: spill });
    expect(plan.rebuildReason).toBe('tool_pruned');
    expect(spill).toHaveBeenCalledTimes(4);
    expect(plan.messages[3]!.content).toBe('[spillId="0"]' + 'x'.repeat(680));
    expect(plan.messages[11]!.content).toContain('pruned old tool output');
    const next = await planContext([...raw, assistant('Done')], {
      ...wide, previous: plan.nextSentState, onEvictOversized: spill,
    });
    expect(next.rebuildReason).toBe('none');
    expect(next.messages.slice(0, -1)).toEqual(plan.messages);
    expect(spill).toHaveBeenCalledTimes(4);
  });

  it('replays only Host-tagged reminders at verified anchors and resets on compaction', async () => {
    const read = [system, user('Open page'), ...toolPair('open', 'ok')];
    const instruction = '<system_reminder>Give an update.</system_reminder>';
    const reminder = contextReminder(user(instruction));
    const live = [...read, reminder];
    const one = await planContext(live, wide);
    const two = await planContext([...live, assistant('Done'), user('Next')], { ...wide, previous: one.nextSentState });
    expect(two.messages.filter(m => m.content === instruction)).toHaveLength(1);
    const replay = await planContext([...read, assistant('Done'), user('Next'), assistant('OK'), user(instruction)], {
      ...wide, previous: two.nextSentState,
    });
    expect(replay.rebuildReason).toBe('none');
    expect(replay.messages.slice(0, two.messages.length)).toEqual(two.messages);
    expect(replay.messages.at(-1)).toEqual(user(instruction));
    const shorter = await planContext([...read, assistant('Done'), user('Next'), assistant('OK')], {
      ...wide, previous: replay.nextSentState,
    });
    expect(shorter.rebuildReason).toBe('window_stepped');
    expect(shorter.messages.filter(m => m.content === instruction)).toHaveLength(1);
    const compacted = await planContext(read, { ...wide, previous: replay.nextSentState, compactionSeq: 42 });
    expect(compacted.rebuildReason).toBe('compacted');
    expect(compacted.messages).toEqual(read);
    const after = await planContext([...read, user('Next')], { ...wide, previous: compacted.nextSentState, compactionSeq: 42 });
    expect(after.rebuildReason).toBe('none');
  });

  it('snapshots nested tool arguments and original reasoning, and rejects a cancelled plan', async () => {
    const args = { path: 'original' };
    const raw: ChatMessage[] = [system, user('read'), {
      role: 'assistant', content: '', reasoning: 'step reasoning',
      toolCalls: [{ id: 'call', name: 'box_read_file', arguments: args }],
    }];
    const plan = await planContext(raw, wide);
    const bytes = JSON.stringify(plan.messages);
    args.path = 'edited';
    expect(JSON.stringify(plan.nextSentState.messages)).toBe(bytes);
    expect(plan.nextSentState.messages[2]).toMatchObject({ reasoning: 'step reasoning' });
    const next = await planContext(raw, { ...wide, previous: plan.nextSentState });
    expect(next.rebuildReason).toBe('window_stepped');
    expect(next.messages[2]).toMatchObject({ toolCalls: [{ arguments: args }] });
    await expect(planContext(raw, { ...wide, signal: AbortSignal.abort() })).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('uses an absolute image ceiling even when the removable delta is under eight', () => {
    const kept = { tokens: 10_000, images: 9 };
    const fresh = { tokens: 9_000, images: 5 };
    expect(rebuildPaysOff(kept, fresh, 10_000, 1)).toBe(true);
    expect(rebuildPaysOff({ ...kept, images: 8 }, fresh, 10_000, 1)).toBe(false);
  });

  async function withHost(run: (server: HostServer, mock: MockLlmServerHandle, userId: string) => Promise<void>) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-planner-'));
    const mock = await startMockLlmServer();
    const server = createHostServer({
      dataDir: dir, port: 0, host: '127.0.0.1', forceDemoLlm: false,
      boxMode: 'host', hostBoxWorkspaceDir: path.join(dir, 'workspace'),
    });
    try {
      const userId = server.auth.setupFirstRun({ password: 'test-password' }).id;
      const { db, router } = server;
      db.saveModelConfig({
        version: 1,
        providers: [{ id: 'p', name: 'Local', apiFormat: 'openai', baseUrl: mock.url, apiKey: 'test' }],
        // A legacy profile with threshold 0: startup migrates it to manual, keeping compaction off.
        profiles: [{ id: 'model', name: 'Model', providerId: 'p', model: 'local', contextWindowTokens: 8_000, summaryThresholdTokens: 0 }],
        defaultRoute: { profileId: 'model', effort: 'default', fallbacks: [] },
        botRoutes: {}, botVoiceRoutes: {}, scenarioRoutes: {},
      });
      router.reloadFromDb();
      await server.start(false);
      await run(server, mock, userId);
    } finally {
      vi.restoreAllMocks();
      await server.stop();
      await mock.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it('detects a mid-history rewrite even after the larger sent snapshot has been evicted', async () => {
    await withHost(async ({ db, kernel }, mock, userId) => {
      const agentId = 'main';
      const timestampMs = Date.now();
      db.appendTranscriptEntry(agentId, { kind: 'message', id: 'first', role: 'user', content: 'Hello', timestampMs });
      db.appendTranscriptEntry(agentId, { kind: 'message', id: 'middle', role: 'assistant', content: 'Old reply', timestampMs });
      const requests: unknown[][] = [];
      mock.setScript(body => {
        requests.push(body.messages as unknown[]);
        return { text: 'OK' };
      });
      const ask = async (prompt: string) => {
        kernel.sendPrompt({ agentId, userId, prompt, clientNonce: prompt });
        await kernel.drainAgent(agentId);
      };
      await ask('First question');
      // The fingerprint LRU is twice as large as the snapshot LRU. Simulate
      // that gap so the planner cannot diagnose the mutation for telemetry.
      const states = (kernel as unknown as { sentPrefixStates: Map<string, SentPrefixState> }).sentPrefixStates;
      const sent = states.get('main:main:chat')!;
      expect(kernel.contextCacheTracker.predict({
        scope: 'p\nlocal', prefixMessages: sent.messages, retentionMs: 60_000,
      })).toBe('likely-warm');
      states.clear();
      db.updateTranscriptEntry(agentId, { kind: 'message', id: 'middle', role: 'assistant', content: 'Edited reply', timestampMs });
      await ask('Second question');
      expect(requests[1]!.slice(0, 2)).toEqual(requests[0]!.slice(0, 2));
      expect(requests[0]![2]).toMatchObject({ content: 'Old reply' });
      expect(requests[1]![2]).toMatchObject({ content: 'Edited reply' });
      expect(requests[1]!.length).toBeGreaterThan(requests[0]!.length);
      expect(kernel.inspectContext(agentId).promptCache).toMatchObject({
        status: 'history-rewritten', breakReason: 'history-rewritten', rebuildReason: 'none',
      });
      await ask('Third question');
      expect(kernel.inspectContext(agentId).promptCache).toMatchObject({ status: 'warm-append' });
    });
  });

  it('commits only the successful provider image limit, with no carry-over from failed attempts', async () => {
    await withHost(async ({ db, kernel, router }, mock, userId) => {
      const agentId = 'main';
      const provider = { apiFormat: 'openai' as const, baseUrl: mock.url, apiKey: 'test' };
      db.saveModelConfig({
        version: 1,
        providers: [
          { ...provider, id: 'p1', name: 'Primary', defaultMaxImagesPerRequest: 1 },
          { ...provider, id: 'p2', name: 'Fallback', modelMaxImagesPerRequest: { secondary: 2 } },
        ],
        profiles: [
          { id: 'one', name: 'One', providerId: 'p1', model: 'primary' },
          { id: 'two', name: 'Two', providerId: 'p2', model: 'secondary' },
        ],
        defaultRoute: { profileId: 'one', effort: 'default', fallbacks: [{ profileId: 'two', effort: 'default' }] },
        botRoutes: {}, botVoiceRoutes: {}, scenarioRoutes: {},
      });
      router.reloadFromDb();
      const dir = path.join(db.agentsDir, agentId, 'attachments');
      fs.mkdirSync(dir, { recursive: true });
      for (let i = 0; i < 3; i++) {
        const file = path.join(dir, 'image-' + i + '.png');
        fs.writeFileSync(file, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
        db.appendTranscriptEntry(agentId, {
          kind: 'user-attachment', id: 'att-' + i, file_path: file, batchId: 'images', timestampMs: Date.now(),
        });
      }
      db.appendTranscriptEntry(agentId, {
        kind: 'message', id: 'pictures', role: 'user', content: 'Pictures', batchId: 'images', timestampMs: Date.now(),
      });
      const wire: unknown[][] = [];
      mock.setScript((body, i) => {
        wire.push(body.messages as unknown[]);
        return i === 0 ? { httpStatus: 503 } : { text: 'I see two pictures.' };
      });
      for (let i = 0; i < 2; i++) {
        kernel.sendPrompt({ agentId, userId, prompt: 'Describe them ' + i, clientNonce: 'describe-' + i });
        await kernel.drainAgent(agentId);
        const state = (kernel as unknown as { sentPrefixStates: Map<string, SentPrefixState> }).sentPrefixStates.get('main:main:chat');
        expect(state?.providerId).toBe('p2');
        expect(state?.messages.flatMap(m => m.role === 'user' ? m.images ?? [] : [])).toHaveLength(2);
        expect(kernel.inspectContext(agentId).promptCache?.rebuildReason).toBe(i ? 'none' : 'image_batch_evicted');
      }
      expect(wire.map(body => JSON.stringify(body).match(/data:image\/png;base64,/g)?.length)).toEqual([1, 2, 2]);
      expect(wire[2]!.slice(0, wire[1]!.length)).toEqual(wire[1]);
    });
  });

  it('retains one ordered tool batch and a hidden completion notice across HTTP requests', async () => {
    await withHost(async ({ db, connectors, kernel }, mock, userId) => {
      const agentId = 'main';
      db.setHostSettings(userId, 'admin', { localToolPermission: 'always' });
      connectors.setBotToolPermissions(agentId, { connectors: { box: 'allow' }, tools: { box_exec: 'allow' } });
      const bodies: unknown[][] = [];
      mock.setScript((body, i) => {
        bodies.push(body.messages as unknown[]);
        if (i === 0) return { toolCalls: ['first', 'second'].map(id => ({
          id, name: 'box_exec', arguments: { command: 'echo ' + id },
        })) };
        return { text: 'Reply ' + i };
      });
      kernel.sendPrompt({ agentId, userId, prompt: 'Run both commands', clientNonce: 'run-both' });
      await kernel.drainAgent(agentId);
      const notice = 'A background job has finished.';
      await kernel.runHiddenTurn(agentId, userId, notice, { role: 'parent', contextNotice: true });
      await kernel.drainAgent(agentId);
      kernel.sendPrompt({ agentId, userId, prompt: 'Continue', clientNonce: 'after-notice' });
      await kernel.drainAgent(agentId);

      expect(bodies).toHaveLength(4);
      expect(bodies[1]!.slice(2, 5)).toMatchObject([
        { role: 'assistant', tool_calls: [{ id: 'first' }, { id: 'second' }] },
        { role: 'tool', tool_call_id: 'first' },
        { role: 'tool', tool_call_id: 'second' },
      ]);
      expect(bodies[2]!.at(-1)).toMatchObject({ role: 'user', content: expect.stringContaining(notice) });
      for (let i = 1; i < bodies.length; i++) {
        expect(bodies[i]!.slice(0, bodies[i - 1]!.length)).toEqual(bodies[i - 1]);
      }
      const { entries } = db.getTranscriptTail(agentId);
      expect(entries.filter(e => e.kind === 'tool-result' && !e.isError)).toHaveLength(2);
      expect(entries.some(e => e.kind === 'message' && e.content === notice)).toBe(false);
    });
  });

  it('stores the exact normalized Host request and sends the same preview on the next HTTP call', async () => {
    await withHost(async ({ db, kernel, router }, mock, userId) => {
      const agentId = 'main';
      const timestampMs = Date.now();
      db.appendTranscriptEntry(agentId, { kind: 'message', id: 'user', role: 'user', content: 'Read', timestampMs });
      db.appendTranscriptEntry(agentId, {
        kind: 'tool-call', id: 'tc', toolCallId: 'log', name: 'box_exec', input: { command: 'echo ok' }, status: 'done', timestampMs,
      });
      db.appendTranscriptEntry(agentId, {
        kind: 'tool-result', id: 'tr', toolCallId: 'log', output: { stdout: 'a'.repeat(28_000) }, timestampMs,
      });
      tail.forEach((m, i) => db.appendTranscriptEntry(agentId, {
        kind: 'message', id: 'history-' + i, role: m.role === 'user' ? 'user' : 'assistant', content: m.content, timestampMs,
      }));
      const bodies: unknown[][] = [];
      mock.setScript((body) => {
        bodies.push(body.messages as unknown[]);
        return { text: 'answer' };
      });
      const stream = vi.spyOn(router, 'streamWithFallback');
      for (let i = 0; i < 2; i++) {
        kernel.sendPrompt({ agentId, userId, prompt: 'Question ' + i, clientNonce: 'question-' + i });
        await kernel.drainAgent(agentId);
        const state = (kernel as unknown as { sentPrefixStates: Map<string, SentPrefixState> }).sentPrefixStates.get('main:main:chat');
        expect(state?.messages).toEqual(stream.mock.calls.at(-1)?.[1].messages);
        const preview = state?.messages.find(m => m.role === 'tool')?.content;
        expect(preview).toContain('pruned old tool output');
        expect(bodies[i]).toContainEqual(expect.objectContaining({ role: 'tool', content: preview }));
      }
      expect(bodies).toHaveLength(2);
      expect(bodies[1]!.slice(0, bodies[0]!.length)).toEqual(bodies[0]);
      expect(kernel.inspectContext(agentId).promptCache).toMatchObject({ status: 'warm-append', rebuildReason: 'none' });
    });
  });

  it('preserves reminder and synthetic time-anchor WeakSet markers across cloned handoff/fork snapshots', async () => {
    const reminderMsg = turnReminder(user('mid-turn nudge'));
    const anchorMsg = markSyntheticTimeAnchor(user('[Current time anchor]'));
    const clonedReminder = cloneMessagePreservingMarkers(reminderMsg);
    const clonedAnchor = cloneMessagePreservingMarkers(anchorMsg);

    expect(clonedReminder).not.toBe(reminderMsg);
    expect(clonedAnchor).not.toBe(anchorMsg);
    expect(isContextReminder(clonedReminder)).toBe(true);
    expect(isSyntheticTimeAnchor(clonedAnchor)).toBe(true);

    const first = await planContext([system, anchorMsg, user('task'), reminderMsg], wide);
    const resumed = await planContext(
      [system, clonedAnchor, user('task'), clonedReminder, user('follow-up')],
      { ...wide, previous: first.nextSentState },
    );
    expect(resumed.rebuildReason).toBe('none');
  });
});

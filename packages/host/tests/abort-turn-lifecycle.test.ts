import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startMockLlmServer, type MockLlmServerHandle } from '../benchmarks/mock-llm-server.js';
import { TurnLifecycle, type TurnGeneration } from '../src/kernel/turn-lifecycle.js';
import { BackgroundJobReports } from '../src/kernel/background-completion.js';
import { PENDING_WORK_SCOPE } from '../src/kernel/turn-continuity.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const agentId = 'main';
const first = 'Prepare the report';
const recovery = 'Use only the latest timestamps for this report.';
const lateOutput = 'WITHHELD_AFTER_INTERRUPT';
const answer = 'TIMESTAMPS_APPLIED';

it('seals before synchronous abort listeners run and keeps their successor generation alive', async () => {
  const turns = new TurnLifecycle();
  const events: string[] = [];
  const started: TurnGeneration[] = [];
  const cancelled = vi.fn();
  const run = async (turn: TurnGeneration) => {
    started.push(turn);
    events.push(turn.state);
  };
  void turns.enqueue(agentId, async (turn) => {
    await run(turn);
    turn.setSteeringSeal(() => events.push('seal ' + turn.state));
    turn.signal.addEventListener('abort', () => {
      events.push('abort ' + turn.state);
      void turns.enqueue(agentId, run, cancelled);
    }, { once: true });
    // The second batch remains outstanding after the first completes.
    const waiting = turn.waitForTools(turn.signal, () => new Promise<void>(() => {}));
    await turn.waitForTools(turn.signal, async () => {});
    events.push(turn.state);
    turns.interrupt(agentId);
    await waiting.catch((err) => { events.push(err.name); });
  }, cancelled);
  void turns.enqueue(agentId, run, cancelled);
  await turns.drain(agentId);
  expect(cancelled).toHaveBeenCalledTimes(1);
  expect(events).toEqual(['RUNNING', 'WAITING_TOOL', 'seal CANCELLING', 'abort CANCELLING', 'AbortError', 'RUNNING']);
  expect(started.map((turn) => turn.state)).toEqual(['CANCELLED', 'COMPLETED']);
  for (const turn of started) expect(() => turn.assertLive()).toThrow();
  expect(turns.current(agentId)).toBeUndefined();
  expect(turns.queued(agentId)).toBe(0);
  expect(turns.busy(agentId)).toBe(false);
});

it('only withdraws a matching completion after a later reply and leaves siblings and user turns queued', async () => {
  const turns = new TurnLifecycle();
  const reports = new BackgroundJobReports(turns, agentId);
  const ran: string[] = [];
  const cancelled: string[] = [];
  for (const key of ['done', 'running', 'other-agent', 'error', undefined]) {
    const name = key ?? 'user';
    void turns.enqueue(agentId, async () => { ran.push(name); }, () => cancelled.push(name), key);
  }
  reports.observeRead({ ok: true, job: { agentId, jobId: 'done', status: 'completed' } }, 2);
  reports.observeRead({ ok: true, job: { agentId, jobId: 'running', status: 'running' } }, 2);
  reports.observeRead({ ok: true, job: { agentId: 'elsewhere', jobId: 'other-agent', status: 'completed' } }, 2);
  reports.observeRead({ ok: false, job: { agentId, jobId: 'error', status: 'failed' } }, 2);
  reports.delivered(2);
  expect(cancelled).toEqual([]);
  reports.delivered(3);
  expect(turns.queued(agentId)).toBe(4);
  await turns.drain(agentId);
  expect(cancelled).toEqual(['done']);
  expect(ran).toEqual(['running', 'other-agent', 'error', 'user']);
  expect(turns.sizes()).toEqual({ queues: 0, waitingTurns: 0, activeTurns: 0 });
});

describe('generation-fenced turn cancellation', () => {
  let dir: string;
  let server: HostServer;
  let model: MockLlmServerHandle;
  let userId: string;
  let release: () => void;
  let held: Promise<void>;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-turn-abort-'));
    held = new Promise<void>((resolve) => { release = resolve; });
    model = await startMockLlmServer();
    server = createHostServer({
      dataDir: dir, port: 0, host: '127.0.0.1', forceDemoLlm: false,
      boxMode: 'host', hostBoxWorkspaceDir: path.join(dir, 'workspace'),
    });
    userId = server.auth.setupFirstRun({ password: 'test-password' }).id;
    server.db.saveModelConfig({
      version: 1,
      providers: [{ id: 'local', name: 'Local', apiFormat: 'openai', baseUrl: model.url, apiKey: 'test-only' }],
      profiles: [{ id: 'profile', name: 'Local', providerId: 'local', model: 'test-model', contextWindowTokens: 128_000 }],
      defaultRoute: { profileId: 'profile', effort: 'default', fallbacks: [] },
      botRoutes: {}, botVoiceRoutes: {}, scenarioRoutes: {},
    });
    server.router.reloadFromDb();
    await server.start(false);
  });

  afterEach(async () => {
    release();
    vi.restoreAllMocks();
    await server.stop();
    await model.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function submit(prompt: string) {
    expect(server.kernel.sendPrompt({
      agentId, userId, prompt, clientNonce: prompt === first ? 'original' : 'follow-up',
    })).toMatchObject({ accepted: true });
  }

  function expectSettled() {
    expect(server.kernel.getSessionProjection(agentId)).toMatchObject({
      status: { isRunning: false, awaitingUserResponse: null }, pendingApprovalsCount: 0,
    });
    expect(server.db.getAgentRecord(agentId)).toMatchObject({ isRunning: false, isComposingMessage: false });
    expect(server.kernel.turnSteer.isActive(agentId)).toBe(false);
    expect(server.kernel.pendingWorkLedger.listLiveWork(agentId)).toEqual([]);
    expect(server.db.getJsonScope(PENDING_WORK_SCOPE, null)).toMatchObject({ pending: [] });
  }

  it.each(['model', 'tool', 'read-only tool', 'undrained steer'])('hands off exactly once when interrupted during %s', async (phase) => {
    const { kernel, db, bus } = server;
    const messages: string[] = [];
    let toolSignal: AbortSignal | undefined;
    let ready = false;
    model.setScript(async (body, index) => {
      messages.push(JSON.stringify(body.messages));
      if (index > 0) return { text: answer };
      if (phase === 'model') {
        ready = true;
        await held;
        return { text: lateOutput };
      }
      if (phase === 'read-only tool') {
        return { toolCalls: [{ id: 'held-call', name: 'box_read_file', arguments: { path: 'report.txt' } }] };
      }
      return { toolCalls: [{ id: 'held-call', name: 'box_exec', arguments: { command: 'sleep 1', background: false } }] };
    });
    if (phase !== 'model') {
      db.setHostSettings(userId, 'admin', { localToolPermission: 'always' });
      server.connectors.setBotToolPermissions(agentId, { connectors: { box: 'allow' }, tools: { box_exec: 'allow', box_read_file: 'allow' } });
      // This dependency observes cancellation but deliberately returns a successful
      // late result. The generation fence must protect both SQLite and the EventBus.
      vi.spyOn(kernel.tools, 'execute').mockImplementationOnce(async (_agent, _user, _name, _args, options) => {
        toolSignal = options?.signal;
        ready = true;
        await held;
        return { output: { exitCode: 0, stdout: lateOutput } };
      });
    }

    submit(first);
    await vi.waitFor(() => {
      expect(ready).toBe(true);
      // A read-only prefetch can start before the kernel publishes the tool call.
      if (phase !== 'model') expect(kernel.turnSteer.getTurnSnapshot(agentId)?.activeTool?.toolCallId).toBe('held-call');
    }, { timeout: 3000, interval: 10 });
    expect(kernel.turnSteer.isActive(agentId)).toBe(true);
    if (phase === 'undrained steer') {
      kernel.steerActiveTurn(agentId, recovery);
      expect(kernel.turnSteer.hasPending(agentId)).toBe(true);
    }

    let idleWithOpenSteering = false;
    const publish = bus.publish.bind(bus);
    const events = vi.spyOn(bus, 'publish').mockImplementation((channel, payload, opts) => {
      const agent = (payload as { agent?: { id?: string; isRunning?: boolean } }).agent;
      if (channel === 'agent-upserted' && agent?.id === agentId && agent.isRunning === false) {
        idleWithOpenSteering ||= kernel.turnSteer.isActive(agentId);
      }
      return publish(channel, payload, opts);
    });
    kernel.interruptAgentRun(agentId);
    const sealed = !kernel.turnSteer.isActive(agentId);
    const toolAborted = toolSignal?.aborted;
    // No event loop yield between interrupt, admission and duplicate retry.
    if (phase !== 'undrained steer') {
      submit(recovery);
      submit(recovery);
    }
    // Even a tool that ignores its signal must not block the next model request.
    await vi.waitFor(() => expect(messages).toHaveLength(2), { timeout: 3000, interval: 10 });
    release();
    await kernel.drainAgent(agentId);
    // Flush continuations of a late success even if its generation already settled.
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(sealed).toBe(true);
    expect(idleWithOpenSteering).toBe(false);
    if (phase !== 'model') expect(toolAborted).toBe(true);
    const entries = db.getTranscriptTail(agentId).entries;
    const starts = entries.flatMap((e) => e.kind === 'turn-started' ? [e.turnId] : []);
    expect(starts).toHaveLength(2);
    expect(starts[0]).not.toBe(starts[1]);
    expect(entries.filter((e) => e.kind === 'turn-ended')).toMatchObject([
      { turnId: starts[0], status: 'interrupted' },
      { turnId: starts[1], status: 'completed' },
    ]);
    expect(entries.filter((e) => e.clientNonce === 'follow-up')).toHaveLength(phase === 'undrained steer' ? 0 : 1);
    expect(entries.filter((e) => e.kind === 'send-message' && !e.streaming &&
      (e.message as { content?: string } | undefined)?.content === answer)).toHaveLength(1);
    expect(entries.filter((e) => e.kind === 'tool-call' && e.status === 'running')).toEqual([]);
    if (phase !== 'model') {
      expect(entries.filter((e) => e.kind === 'tool-call')).toMatchObject([{ toolCallId: 'held-call', status: 'error' }]);
      expect(entries.filter((e) => e.kind === 'tool-result')).toMatchObject([{ toolCallId: 'held-call', isError: true }]);
    }
    expect(messages).toHaveLength(2);
    expect(messages[1]).toContain(recovery);
    expect(JSON.stringify([entries, events.mock.calls, messages])).not.toContain(lateOutput);
    expectSettled();
  });

  it.each(['reported', 'SendToUser', 'unread', 'silent'])('settles a background exit during a foreground turn (%s)', async (mode) => {
    const { kernel, db } = server;
    let jobId = '';
    const requests: string[] = [];
    model.setScript(async (body, index) => {
      const wire = JSON.stringify(body.messages);
      requests.push(wire);
      if (!index) {
        await held;
        if (mode === 'unread') return { text: 'Other work finished.' };
        return { toolCalls: [{ id: 'read', name: 'ReadBackgroundJob', arguments: { jobId } }] };
      }
      if (wire.includes('[Background command finished')) return { text: 'Exit reported by wakeup.' };
      if (mode === 'SendToUser' && index === 1) {
        return { toolCalls: [{ id: 'report', name: 'SendToUser', arguments: { content: 'It failed.', end_turn: true } }] };
      }
      return { text: mode === 'silent' ? 'NO_REPLY' : 'The process failed with status 2.' };
    });
    submit(first);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    jobId = kernel.backgroundJobs.startJob({ agentId, command: 'echo JOB_OUTPUT; exit 2' }).jobId;
    await vi.waitFor(() => expect(kernel.backgroundJobs.readJob(agentId, jobId).job?.status).toBe('failed'));
    release();
    await kernel.drainAgent(agentId);
    if (mode !== 'unread') expect(requests[1]).toContain('JOB_OUTPUT');
    const wakeups = requests.filter((request) => request.includes('[Background command finished'));
    const reported = mode === 'reported' || mode === 'SendToUser';
    expect(wakeups).toHaveLength(reported ? 0 : 1);
    expect(requests).toHaveLength(mode === 'silent' ? 3 : 2);
    const entries = db.getTranscriptTail(agentId).entries;
    expect(entries.filter((e) => e.kind === 'send-message')).toHaveLength(mode === 'unread' ? 2 : 1);
    expect(entries.filter((e) => e.kind === 'turn-ended')).toHaveLength(reported ? 1 : 2);
    expect(db.listActivityInbox(userId, { agentId }).filter(item => item.payload.jobId === jobId)).toHaveLength(1);
    expectSettled();
  });

  it('retires a cancelled queue entry before its first microtask without retiring its successor', async () => {
    model.setScript(() => ({ text: answer }));
    submit(first);
    server.kernel.interruptAgentRun(agentId);
    submit(recovery);
    await server.kernel.drainAgent(agentId);
    expect(model.tracker.records.map((wire) => wire.lastUserText.split('\n')[0])).toEqual([recovery]);
    expect(server.db.getTranscriptTail(agentId).entries.filter((e) => e.kind === 'turn-ended'))
      .toMatchObject([{ status: 'completed' }]);
    expectSettled();
  });

  it('pivots away from both parallel reads and a queued approval without waiting for late results', async () => {
    const { db, kernel } = server;
    db.setHostSettings(userId, 'admin', { localToolPermission: 'ask' });
    server.connectors.setBotToolPermissions(agentId, {
      connectors: { box: 'ask' }, tools: { box_read_file: 'allow', box_exec: 'ask' },
    });
    const command = { command: 'touch old-report.txt' };
    expect(kernel.tools.checkAutoReview(agentId, userId, 'box_exec', command).required).toBe(true);
    const requests: string[] = [];
    model.setScript((body, i) => {
      requests.push(JSON.stringify(body.messages));
      if (i > 0) return { text: answer };
      return { toolCalls: [
        { id: 'old-a', name: 'box_read_file', arguments: { path: 'a.txt' } },
        { id: 'old-b', name: 'box_read_file', arguments: { path: 'b.txt' } },
        { id: 'old-write', name: 'box_exec', arguments: command },
      ] };
    });
    const tools = vi.spyOn(kernel.tools, 'execute').mockImplementation(async () => {
      await held;
      return { output: { content: lateOutput } };
    });
    submit(first);
    await vi.waitFor(() => {
      expect(tools).toHaveBeenCalledTimes(2);
      expect(kernel.turnSteer.getTurnSnapshot(agentId)?.activeTool).toBeTruthy();
    }, { timeout: 3000, interval: 10 });

    const pivot = '停，换方式，直接总结。';
    kernel.steerActiveTurn(agentId, pivot);
    kernel.turnSteer.pivot(agentId);
    await vi.waitFor(() => expect(requests).toHaveLength(2), { timeout: 3000, interval: 10 });
    expect(requests[1]).toContain(pivot);
    release();
    await kernel.drainAgent(agentId);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(tools.mock.calls.map((call) => call[2])).toEqual(['box_read_file', 'box_read_file']);
    expect(tools.mock.calls.every((call) => call[4]?.signal?.aborted)).toBe(true);
    const entries = db.getTranscriptTail(agentId).entries;
    expect(JSON.stringify([entries, requests])).not.toContain(lateOutput);
    expect(entries.filter((e) => e.kind === 'tool-call' && e.status === 'running')).toEqual([]);
    expect(db.db.prepare('SELECT count(*) FROM approvals WHERE agent_id = ?').pluck().get(agentId)).toBe(0);
    expectSettled();
  });

  function holdCommand(permission: 'ask' | 'always') {
    server.db.setHostSettings(userId, 'admin', { localToolPermission: permission });
    const level = permission === 'ask' ? 'ask' : 'allow';
    server.connectors.setBotToolPermissions(agentId, { connectors: { box: level }, tools: { box_exec: level } });
    const requests: string[] = [];
    model.setScript((body, index) => {
      requests.push(JSON.stringify(body.messages));
      if (index) return { text: answer };
      return { toolCalls: [{ id: 'old-command', name: 'box_exec', arguments: { command: 'touch report.txt' } }] };
    });
    const tools = vi.spyOn(server.kernel.tools, 'execute').mockImplementation(async () => {
      await held;
      return { output: { stdout: lateOutput, exitCode: 0 } };
    });
    return { requests, tools };
  }

  it('fences a late success after the interrupted tool has already been approved', async () => {
    const { db, kernel, bus } = server;
    const { requests, tools } = holdCommand('ask');
    submit(first);
    await kernel.drainAgent(agentId);
    const card = db.getAgentRecord(agentId)!.awaitingUserResponse as { kind: string; entryId: string };
    expect(card).toMatchObject({ kind: 'approval' });
    const approval = kernel.resolveApproval({ agentId, entryId: card.entryId, decision: 'allow-once' });
    await vi.waitFor(() => expect(tools).toHaveBeenCalledTimes(1), { timeout: 3000, interval: 10 });
    expect(db.db.prepare('SELECT status FROM approvals WHERE entry_id = ?').pluck().get(card.entryId)).toBe('approved');

    const events = vi.spyOn(bus, 'publish');
    kernel.interruptAgentRun(agentId);
    submit(recovery);
    await vi.waitFor(() => expect(requests).toHaveLength(2), { timeout: 3000, interval: 10 });
    expect(requests[1]).toContain(recovery);
    release();
    await approval;
    await new Promise<void>((resolve) => setImmediate(resolve));
    await kernel.drainAgent(agentId);

    expect(tools.mock.calls[0]![4]?.signal?.aborted).toBe(true);
    expect(tools).toHaveBeenCalledTimes(1);
    expect(requests).toHaveLength(2);
    const entries = db.getTranscriptTail(agentId).entries;
    expect(entries.filter((e) => e.kind === 'tool-call')).toMatchObject([{ toolCallId: 'old-command', status: 'error' }]);
    expect(entries.filter((e) => e.kind === 'tool-result')).toMatchObject([{ toolCallId: 'old-command', isError: true }]);
    expect(JSON.stringify([entries, events.mock.calls, requests])).not.toContain(lateOutput);
    expectSettled();
  });

  it.each(['startFreshConversation', 'rollBackConversation'])('%s discards pending steers and keeps removed calls out of active history', async (method) => {
    const { db, kernel, auth } = server;
    const { token } = auth.pair({
      deviceName: 'Test', platform: 'desktop', clientDeviceId: 'test', password: 'test-password',
    }, server.url);
    const anchor = db.appendTranscriptEntry(agentId, {
      kind: 'message', id: 'keep-through-here', role: 'user', content: 'Earlier context', timestampMs: Date.now(),
    });
    const { requests, tools } = holdCommand('always');
    submit(first);
    await vi.waitFor(() => expect(tools).toHaveBeenCalledTimes(1), { timeout: 3000, interval: 10 });
    kernel.steerActiveTurn(agentId, recovery);
    expect(kernel.turnSteer.hasPending(agentId)).toBe(true);
    const response = await fetch(server.url + '/api/' + method, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify(method === 'startFreshConversation'
        ? { id: agentId } : { id: agentId, toEntryId: anchor.id, rollbackFiles: false }),
    });
    expect(response.status, await response.text()).toBe(200);
    await kernel.drainAgent(agentId);
    expectSettled();
    expect(requests).toHaveLength(1);
    expect(db.getActiveTranscriptAfterSeq(agentId, 0).map((e) => e.id))
      .toEqual(method === 'startFreshConversation' ? [] : [anchor.id]);

    const clean = 'Reply using the new conversation only.';
    kernel.sendPrompt({ agentId, userId, prompt: clean, clientNonce: 'fresh' });
    await vi.waitFor(() => expect(requests).toHaveLength(2), { timeout: 3000, interval: 10 });
    release();
    await kernel.drainAgent(agentId);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(tools.mock.calls[0]![4]?.signal?.aborted).toBe(true);
    expect(requests).toHaveLength(2);
    expect(requests[1]).toContain(clean);
    const current = JSON.stringify([requests[1], db.getActiveTranscriptAfterSeq(agentId, 0)]);
    for (const text of [first, recovery, 'old-command', lateOutput]) expect(current).not.toContain(text);
    expectSettled();
  });

  it('clears a pending approval when the user interrupts the paused action', async () => {
    const { db, kernel } = server;
    db.setHostSettings(userId, 'admin', { localToolPermission: 'ask' });
    const exec = vi.spyOn(kernel.tools, 'execute');
    model.setScript(() => ({
      toolCalls: [{ id: 'needs-approval', name: 'box_exec', arguments: { command: 'touch report.txt' } }],
    }));
    submit(first);
    await kernel.drainAgent(agentId);
    const card = db.getAgentRecord(agentId)!.awaitingUserResponse as { kind: string; entryId: string };
    expect(card).toMatchObject({ kind: 'approval' });
    expect(kernel.getSessionProjection(agentId).pendingApprovalsCount).toBe(1);
    kernel.interruptAgentRun(agentId);
    await kernel.drainAgent(agentId);
    expectSettled();
    const entry = db.getTranscriptEntry(agentId, card.entryId);
    if (entry?.kind !== 'send-message') throw new Error('Missing approval card after cancellation');
    const message = entry.message as {
      approval?: { status: string }; ask?: { status: string };
    };
    expect(message.approval?.status ?? message.ask?.status).toMatch(/^(expired|cancelled|denied)$/);
    await kernel.resolveApproval({ agentId, entryId: card.entryId, decision: 'allow-once' });
    await kernel.drainAgent(agentId);
    expect(model.tracker.records).toHaveLength(1);
    expect(exec).not.toHaveBeenCalled();
  });
});

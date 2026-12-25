import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { driveSseStream, type StreamDecoder } from '../src/kernel/providers/sse-lines.js';
import { recoverInterruptedRuns } from '../src/kernel/turn-continuity.js';
import { ProviderError, type StreamEvent } from '../src/kernel/providers/types.js';
import type { LlmProvider } from '../src/kernel/providers/types.js';
import { uuid } from '../src/util/ids.js';

function createNoopDecoder(): StreamDecoder {
  return {
    push(ev) {
      return [{ type: 'text', delta: ev.data }];
    },
    get finished() {
      return false;
    },
    finish() {
      return { events: [], stopReason: 'stop' };
    },
  };
}

async function readSseFor(
  url: string,
  token: string,
  headers: Record<string, string>,
  durationMs: number,
): Promise<{ text: string; endedEarly: boolean; errored: boolean }> {
  const ac = new AbortController();
  let text = '';
  let endedEarly = false;
  let errored = false;
  const timer = setTimeout(() => ac.abort(), durationMs);
  try {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}`, ...headers },
      signal: ac.signal,
    });
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        endedEarly = true;
        break;
      }
      text += dec.decode(value, { stream: true });
    }
  } catch {
    if (!ac.signal.aborted) errored = true;
  } finally {
    clearTimeout(timer);
    ac.abort();
  }
  return { text, endedEarly, errored };
}

describe('r79 SSE replay cap, provider idle timeout, and composing reset', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('EventBus falls back to fresh agents+tray snapshots on >512KiB Last-Event-ID replay and does not duplicate anchor frame', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-r79-sse-'));
    const server: HostServer = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true, keepaliveMs: 10_000 });
    server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await server.start(false);
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    const { token } = server.auth.pair(
      { deviceName: 'r79', platform: 'desktop', clientDeviceId: 'r79-1', password: 'password123' },
      server.url,
    );

    // First connection captures initial box-disk-pressure anchor id
    const first = await readSseFor(`${server.url}/events?channels=agents,tray,transcript,box-disk-pressure`, token, {}, 120);
    const anchorMatches = [...first.text.matchAll(/^id:\s*(\S+)\ndata:\s*({"channel":"box-disk-pressure".*})$/gm)];
    expect(anchorMatches.length).toBe(1);
    const anchorId = anchorMatches[0]![1]!;

    // Flood > 600 KiB of events after anchorId
    const bigPayload = 'x'.repeat(64 * 1024);
    for (let i = 0; i < 11; i++) {
      server.bus.publish('transcript', { type: 'appended', agentId: 'main', blob: bigPayload });
    }

    // Reconnect with Last-Event-ID -> must NOT drop socket, must emit exactly 1 box-disk-pressure anchor and fresh agents+tray snapshots
    const replayed = await readSseFor(
      `${server.url}/events?channels=agents,tray,transcript,box-disk-pressure`,
      token,
      { 'Last-Event-ID': anchorId },
      250,
    );
    expect(replayed.endedEarly).toBe(false);
    expect(replayed.errored).toBe(false);
    const replayedAnchors = [...replayed.text.matchAll(/"channel":"box-disk-pressure"/g)];
    expect(replayedAnchors).toHaveLength(1);
    expect(replayed.text).toContain('"channel":"agents"');
    expect(replayed.text).toContain('"channel":"tray"');
    expect(replayed.text).not.toContain(bigPayload.slice(0, 128));
  });

  it('driveSseStream times out never-resolving fetch, stalled body, and keepalive-only streams, while data resets idle timer', async () => {
    // 1. Never-resolving fetchImpl
    const start1 = Date.now();
    await expect(
      (async () => {
        for await (const _ev of driveSseStream(
          {
            providerId: 'prov-hang',
            url: 'http://example.invalid/stream',
            headers: {},
            idleTimeoutMs: 60,
            fetchImpl: (_url, init) =>
              new Promise<Response>((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => {
                  reject(new DOMException('Aborted', 'AbortError'));
                });
              }),
          },
          createNoopDecoder(),
        )) {
          // noop
        }
      })(),
    ).rejects.toSatisfy((err: unknown) => err instanceof ProviderError && err.status === 504 && err.retryable === true);
    expect(Date.now() - start1).toBeLessThan(350);

    // 2. Stalled ReadableStream body
    const start2 = Date.now();
    await expect(
      (async () => {
        for await (const _ev of driveSseStream(
          {
            providerId: 'prov-stall',
            url: 'http://example.invalid/stream',
            headers: {},
            idleTimeoutMs: 60,
            fetchImpl: async () =>
              new Response(
                new ReadableStream<Uint8Array>({
                  start() {
                    // never enqueue or close
                  },
                }),
                { status: 200, headers: { 'content-type': 'text/event-stream' } },
              ),
          },
          createNoopDecoder(),
        )) {
          // noop
        }
      })(),
    ).rejects.toSatisfy((err: unknown) => err instanceof ProviderError && err.status === 504 && err.retryable === true);
    expect(Date.now() - start2).toBeLessThan(350);

    // 3. Keepalive-only stream still trips idleTimeoutMs
    const start3 = Date.now();
    await expect(
      (async () => {
        for await (const _ev of driveSseStream(
          {
            providerId: 'prov-ping-only',
            url: 'http://example.invalid/stream',
            headers: {},
            idleTimeoutMs: 80,
            fetchImpl: async () =>
              new Response(
                new ReadableStream<Uint8Array>({
                  start(controller) {
                    const enc = new TextEncoder();
                    const iv = setInterval(() => {
                      try {
                        controller.enqueue(enc.encode(': ping\n\n'));
                      } catch {
                        clearInterval(iv);
                      }
                    }, 20);
                    setTimeout(() => clearInterval(iv), 400);
                  },
                }),
                { status: 200, headers: { 'content-type': 'text/event-stream' } },
              ),
          },
          createNoopDecoder(),
        )) {
          // noop
        }
      })(),
    ).rejects.toSatisfy((err: unknown) => err instanceof ProviderError && err.status === 504 && err.retryable === true);
    expect(Date.now() - start3).toBeLessThan(350);

    // 4. Real data frames keep stream alive across multiple idleTimeoutMs intervals
    const received: StreamEvent[] = [];
    for await (const ev of driveSseStream(
      {
        providerId: 'prov-healthy',
        url: 'http://example.invalid/stream',
        headers: {},
        idleTimeoutMs: 80,
        fetchImpl: async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                const enc = new TextEncoder();
                let n = 0;
                const iv = setInterval(() => {
                  n += 1;
                  controller.enqueue(enc.encode(`data: chunk-${n}\n\n`));
                  if (n === 4) {
                    clearInterval(iv);
                    controller.close();
                  }
                }, 40);
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          ),
      },
      createNoopDecoder(),
    )) {
      received.push(ev);
    }
    expect(received.filter((e) => e.type === 'text').map((e) => e.delta)).toEqual([
      'chunk-1',
      'chunk-2',
      'chunk-3',
      'chunk-4',
    ]);
  });

  it('AgentKernel clears isComposingMessage before executing tool calls after preamble text', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-r79-composing-'));
    const server: HostServer = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: false, keepaliveMs: 10_000 });
    server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await server.start(false);
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    // Enable non-streaming replies so markedComposing is set on preamble text
    const adminUser = server.db.getUserByUsername('admin')!;
    server.db.setHostSettings(adminUser.id, 'admin', { streamingReplies: false });

    const composingEvents: boolean[] = [];
    const origPublish = server.bus.publish.bind(server.bus);
    server.bus.publish = (channel, payload, opts) => {
      if (channel === 'agent-upserted' && payload && typeof payload === 'object') {
        const ag = (payload as { agent?: { id?: string; isComposingMessage?: boolean } }).agent;
        if (ag?.id === 'main' && typeof ag.isComposingMessage === 'boolean') {
          composingEvents.push(ag.isComposingMessage);
        }
      }
      return origPublish(channel, payload, opts);
    };

    let step = 0;
    const fakeProvider: LlmProvider = {
      id: 'fake-r79',
      apiFormat: 'openai',
      async *stream(): AsyncGenerator<StreamEvent> {
        step += 1;
        if (step === 1) {
          yield { type: 'text', delta: 'Let me calculate that first.' };
          yield {
            type: 'tool-call',
            call: { id: 'tc-r79-1', name: 'demo_calculator', arguments: { expression: '2+2' } },
          };
          yield { type: 'done', stopReason: 'tool-calls' };
        } else {
          yield { type: 'text', delta: 'The answer is 4.' };
          yield { type: 'done', stopReason: 'stop' };
        }
      },
    };

    let composingDuringTool: boolean | null = null;
    const origExec = server.kernel.tools.execute.bind(server.kernel.tools);
    vi.spyOn(server.kernel.tools, 'execute').mockImplementation(async (...args) => {
      composingDuringTool = Boolean(server.db.getAgentRecord('main')?.isComposingMessage);
      return await origExec(...args);
    });

    vi.spyOn(server.router, 'resolveCandidates').mockReturnValue([
      {
        profileId: 'prof-r79',
        providerId: 'prov-r79',
        model: 'fake-model',
        contextWindowTokens: 128_000,
        provider: fakeProvider,
      } as never,
    ]);
    vi.spyOn(server.router, 'streamWithFallback').mockImplementation(async function* (_agentId, req, _scenario, _snap) {
      for await (const ev of fakeProvider.stream(req)) {
        yield {
          event: ev,
          candidate: {
            profileId: 'prof-r79',
            providerId: 'prov-r79',
            model: 'fake-model',
            contextWindowTokens: 128_000,
            provider: fakeProvider,
          } as never,
        };
      }
    });

    server.kernel.sendPrompt({
      agentId: 'main',
      userId: adminUser.id,
      clientNonce: uuid(),
      prompt: 'compute 2+2',
    });
    await server.kernel.drainAgent('main');

    expect(composingEvents).toContain(true);
    expect(composingDuringTool).toBe(false);
    expect(Boolean(server.db.getAgentRecord('main')?.isComposingMessage)).toBe(false);
  });

  it('self-heals stale activeProgress phase=working on idle agents and syncs phase across turn and interrupt', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-r79-progress-'));
    const server: HostServer = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true, keepaliveMs: 10_000 });
    server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await server.start(false);
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const adminUser = server.db.getUserByUsername('admin')!;
    // Seed 1 open task + stale activeProgress frozen at phase=working while idle
    server.db.mutateAgentTask('main', {
      op: 'create',
      key: 'colab-v14',
      title: 'Monitor colab v14',
      status: 'in_progress',
    });
    server.db.updateAgentFields('main', {
      isRunning: false,
      isComposingMessage: false,
      activeProgress: {
        summary: '34/37 tasks done',
        phase: 'working',
        done: 34,
        total: 37,
        open: 3,
        blocked: 0,
        runningWorkers: 1,
      },
    });

    // toAgentSummary must self-heal stale working/runningWorkers when idle with no live workers
    // and upgrade legacy "34/37 tasks done" summary to the lead open task's short title
    const rawRec = server.db.getAgentRecord('main')!;
    const summary = server.db.toAgentSummary(rawRec, false);
    const summaryAp = summary.activeProgress as {
      phase?: string;
      runningWorkers?: number;
      title?: string;
      summary?: string;
    };
    expect(summaryAp.phase).toBe('waiting');
    expect(summaryAp.runningWorkers).toBe(0);
    expect(summaryAp.title).toBe('Monitor colab v14');
    expect(summaryAp.summary).toBe('Monitor colab v14');

    // recoverInterruptedRuns must persist the healed phase + short title back to SQLite without appending interruption error
    recoverInterruptedRuns(server.db, server.bus);
    const healedRec = server.db.getAgentRecord('main')!;
    const healedAp = healedRec.activeProgress as {
      phase?: string;
      runningWorkers?: number;
      title?: string;
      summary?: string;
    };
    expect(healedAp.phase).toBe('waiting');
    expect(healedAp.runningWorkers).toBe(0);
    expect(healedAp.title).toBe('Monitor colab v14');
    expect(healedAp.summary).toBe('Monitor colab v14');

    // recomputeActiveProgress prefers in_progress over queued and clips long titles cleanly
    server.db.mutateAgentTask('main', {
      op: 'create',
      key: 'queued-later',
      title: 'Queued lower-priority item',
      status: 'queued',
    });
    const recomputed = server.db.recomputeActiveProgress('main') as { title?: string; summary?: string };
    expect(recomputed.title).toBe('Monitor colab v14');
    expect(recomputed.summary).toBe('Monitor colab v14');

    const longTitle = '这是一个非常非常非常非常非常非常非常非常非常非常非常非常非常非常长的任务标题用于测试截断';
    server.db.mutateAgentTask('main', {
      op: 'update',
      key: 'colab-v14',
      title: longTitle,
      status: 'in_progress',
    });
    const clipped = server.db.recomputeActiveProgress('main') as { title?: string; summary?: string };
    expect(clipped.title?.endsWith('…')).toBe(true);
    expect(Array.from(clipped.title ?? '').length).toBeLessThanOrEqual(36);
    expect(clipped.summary).toBe(clipped.title);

    // Run a normal turn on an agent with an open task -> returns to phase=waiting when done
    server.kernel.sendPrompt({
      agentId: 'main',
      userId: adminUser.id,
      clientNonce: uuid(),
      prompt: 'status check',
    });
    await server.kernel.drainAgent('main');
    expect((server.db.getAgentRecord('main')?.activeProgress as { phase?: string }).phase).toBe('waiting');

    // Simulate a stuck running state + interruptAgentRun -> phase returns to waiting
    server.db.updateAgentFields('main', { isRunning: true });
    server.db.recomputeActiveProgress('main');
    expect((server.db.getAgentRecord('main')?.activeProgress as { phase?: string }).phase).toBe('working');
    server.kernel.interruptAgentRun('main');
    expect((server.db.getAgentRecord('main')?.activeProgress as { phase?: string }).phase).toBe('waiting');

    // When all tracked tasks are marked done (open=0, blocked=0, runningWorkers=0), activeProgress clears to null
    server.db.mutateAgentTask('main', { op: 'mark_done', key: 'colab-v14', done: true });
    server.db.mutateAgentTask('main', { op: 'mark_done', key: 'queued-later', done: true });
    expect(server.db.recomputeActiveProgress('main')).toBeNull();
    expect(server.db.getAgentRecord('main')?.activeProgress).toBeNull();

    // Legacy persisted "12/12 tasks done" rows also self-heal to null in toAgentSummary and recoverInterruptedRuns
    server.db.updateAgentFields('main', {
      isRunning: false,
      activeProgress: {
        summary: '12/12 tasks done',
        phase: 'idle',
        done: 12,
        total: 12,
        open: 0,
        blocked: 0,
        runningWorkers: 0,
      },
    });
    expect(server.db.toAgentSummary(server.db.getAgentRecord('main')!, false).activeProgress).toBeNull();
    recoverInterruptedRuns(server.db, server.bus);
    expect(server.db.getAgentRecord('main')?.activeProgress).toBeNull();
  });

  it('SearchIndex indexes send-message object payloads and returns exact entryId', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-r80-search-'));
    const server: HostServer = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true, keepaliveMs: 10_000 });
    server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const entry = server.db.appendTranscriptEntry('main', {
      kind: 'send-message',
      id: 'send-obj-77',
      streaming: false,
      message: { type: 'text', content: 'Deploy checkpoint alpha-zebra complete' },
      timestampMs: Date.now(),
    });
    const res = server.db.searchTranscriptEntries({
      agents: [server.db.getAgentRecord('main')!],
      query: 'alpha-zebra',
      limit: 10,
      cursorOffset: 0,
      singleAgentId: 'main',
    });
    expect(res.matches.some((m) => m.entryId === entry.id)).toBe(true);
  });
});

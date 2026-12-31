import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from '../src/auth/service.js';
import { EventBus } from '../src/events/bus.js';
import {
  ContextCacheTracker,
  STREAM_INTERRUPTION_CONTINUATION_PROMPT,
} from '../src/kernel/engine/index.js';
import {
  completeAuth,
  getAuthSession,
  MAX_PENDING_SESSIONS,
  PENDING_SESSION_TTL_MS,
  prunePendingSessions,
  startPendingAuth,
  TERMINAL_SESSION_TTL_MS,
  type PendingAuthSession,
} from '../src/kernel/magpie/auth.js';
import type { RawPluginHookBundle } from '../src/kernel/magpie/types.js';
import { ProviderError, type ChatMessage } from '../src/kernel/providers/types.js';
import type { ModelRouter } from '../src/kernel/router.js';
import { runMaxStepsWrapUp } from '../src/kernel/turn-wrap-up.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { branchConversation } from '../src/server/rpc/conversations.js';
import type { RpcCall } from '../src/server/rpc/context.js';
import { HostDatabase } from '../src/storage/db.js';

const tmpDirs: string[] = [];
const openDbs: HostDatabase[] = [];
const servers: HostServer[] = [];

function makeTempDir(prefix = 'w18-perf-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeDbWithMain(prefix = 'w18-perf-') {
  const dir = makeTempDir(prefix);
  const db = new HostDatabase(dir);
  openDbs.push(db);
  const auth = new AuthService(db);
  const user = auth.setupFirstRun({ username: 'admin', password: 'password123' });
  const conv = db.getAgentRecord('main')!;
  return { dir, db, auth, user, conv };
}

function makePluginBundle(pkgName = '@magpie-community/test-pkg', providerId = 'test-mp'): RawPluginHookBundle {
  return {
    packageName: pkgName,
    providerId,
    summary: {
      providerId,
      name: 'Test MP',
      apiFormat: 'openai',
      baseUrl: 'https://test-mp.example.com/v1',
      npm: '@ai-sdk/openai-compatible',
      staticModels: ['test-model'],
      hasLoader: false,
      hasUsage: false,
      hasModelsHook: false,
      methodCount: 1,
      iconKey: 'custom-oauth',
    },
    hooks: {},
    auth: { provider: providerId, methods: [] },
  };
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (servers.length > 0) {
    await servers.pop()!.stop();
  }
  while (openDbs.length > 0) {
    openDbs.pop()!.close();
  }
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('conversations.ts branchConversation transactional batching', () => {
  it('copies >500 entries in keyset batches inside a transaction and returns a bounded 500-entry tail', () => {
    const { db, auth, user, conv } = makeDbWithMain('w18-branch-batch-');
    const bus = new EventBus();
    const published: Array<{ event: string; payload: unknown }> = [];
    const origPublish = bus.publish.bind(bus);
    bus.publish = ((event: string, payload: unknown, opts?: unknown) => {
      published.push({ event, payload });
      return origPublish(event as never, payload as never, opts as never);
    }) as typeof bus.publish;

    let targetEntryId = '';
    for (let i = 1; i <= 520; i++) {
      const entry = db.appendTranscriptEntry(conv.id, {
        kind: 'message',
        id: `msg-${i}`,
        role: 'user',
        content: `message ${i}`,
        timestampMs: 1_000_000 + i,
      });
      if (i === 520) targetEntryId = entry.id!;
    }
    // Mark an entry before target seq as branched and add an entry after target seq — neither should be copied.
    db.db
      .prepare('UPDATE transcript_entries SET branched = 1 WHERE agent_id = ? AND id = ?')
      .run(conv.id, 'msg-10');
    db.appendTranscriptEntry(conv.id, {
      kind: 'message',
      id: 'msg-after-target',
      role: 'user',
      content: 'after target',
      timestampMs: 2_000_000,
    });

    const res = branchConversation({
      deps: { auth, db, bus, kernel: {} as never },
      method: 'branchConversation',
      args: { id: conv.id, toEntryId: targetEntryId, name: 'Large Branch' },
      auth: { user, sessionId: 'sess-1', role: 'admin', isLocal: true } as never,
      req: {} as never,
      slim: false,
    }) as {
      ok: boolean;
      agent: { id: string; name: string };
      transcript: Array<{ id?: string; branchedFrom?: { agentId: string; entryId: string } }>;
      branchedFrom: { agentId: string; entryId: string };
    };

    expect(res.ok).toBe(true);
    expect(res.agent.name).toBe('Large Branch');
    expect(res.branchedFrom).toEqual({ agentId: conv.id, entryId: targetEntryId });

    // 520 entries minus 1 marked branched = 519 entries in DB for new agent
    const countRow = db.db
      .prepare('SELECT COUNT(*) AS c FROM transcript_entries WHERE agent_id = ?')
      .get(res.agent.id) as { c: number };
    expect(countRow.c).toBe(519);

    const hasAfterTarget = db.db
      .prepare('SELECT 1 FROM transcript_entries WHERE agent_id = ? AND id = ?')
      .get(res.agent.id, 'msg-after-target-br');
    expect(hasAfterTarget).toBeUndefined();

    // Returned transcript is bounded to 500 tail entries (ending with msg-520-br)
    expect(res.transcript).toHaveLength(500);
    expect(res.transcript[0]!.id).toBe('msg-21-br');
    expect(res.transcript[499]!.id).toBe('msg-520-br');
    expect(res.transcript[499]!.branchedFrom).toEqual({ agentId: conv.id, entryId: targetEntryId });

    expect(published.some((p) => p.event === 'agent-upserted')).toBe(true);
  });

  it('rolls back inserted agent and partial transcript rows atomically if copying fails mid-way', () => {
    const { db, auth, user, conv } = makeDbWithMain('w18-branch-rollback-');
    const bus = new EventBus();
    const publishSpy = vi.spyOn(bus, 'publish');

    let targetId = '';
    for (let i = 1; i <= 250; i++) {
      const entry = db.appendTranscriptEntry(conv.id, {
        kind: 'message',
        id: `rb-msg-${i}`,
        role: 'user',
        content: `entry ${i}`,
        timestampMs: 1_000_000 + i,
      });
      if (i === 250) targetId = entry.id!;
    }
    // Corrupt row 220 (second batch) so JSON.parse throws mid-copy
    db.db
      .prepare('UPDATE transcript_entries SET payload_json = ? WHERE agent_id = ? AND id = ?')
      .run('{broken-json', conv.id, 'rb-msg-220');

    const agentsBefore = (db.db.prepare('SELECT COUNT(*) AS c FROM agents').get() as { c: number }).c;
    const entriesBefore = (db.db.prepare('SELECT COUNT(*) AS c FROM transcript_entries').get() as { c: number }).c;

    expect(() =>
      branchConversation({
        deps: { auth, db, bus, kernel: {} as never },
        method: 'branchConversation',
        args: { id: conv.id, toEntryId: targetId, name: 'Should Rollback' },
        auth: { user, sessionId: 'sess-1', role: 'admin', isLocal: true } as never,
        req: {} as never,
        slim: false,
      }),
    ).toThrow();

    const agentsAfter = (db.db.prepare('SELECT COUNT(*) AS c FROM agents').get() as { c: number }).c;
    const entriesAfter = (db.db.prepare('SELECT COUNT(*) AS c FROM transcript_entries').get() as { c: number }).c;
    expect(agentsAfter).toBe(agentsBefore);
    expect(entriesAfter).toBe(entriesBefore);
    expect(publishSpy).not.toHaveBeenCalled();
  });
});

describe('turn-wrap-up.ts runMaxStepsWrapUp transient retry and failure handling', () => {
  function makeWrapUpHarness(
    streamImpl: (
      req: { messages: ChatMessage[] },
      attempt: number,
    ) => AsyncGenerator<{ event: any; candidate: any }, void, void>,
  ) {
    const { db, user, conv } = makeDbWithMain('w18-wrapup-');
    const bus = new EventBus();
    let attempt = 0;
    const candidate = {
      providerId: 'p-mock',
      profileId: 'prof-mock',
      model: 'mock-model',
      contextWindowTokens: 128_000,
      provider: { apiFormat: 'openai' },
    };
    const router = {
      resolveCandidates: () => [candidate],
      snapshotRoute: () => ({ orderedItems: [candidate] }),
      streamWithFallback: async function* (_botId: string, req: { messages: ChatMessage[] }) {
        attempt += 1;
        yield* streamImpl(req, attempt);
      },
    } as unknown as ModelRouter;
    const deps = {
      db,
      bus,
      router,
      contextCacheTracker: new ContextCacheTracker(),
      isAgentAlive: (id: string) => Boolean(db.getAgentRecord(id)),
      getSentPrefixState: () => null,
      setSentPrefixState: () => {},
      planRequestContext: async (_id: string, messages: ChatMessage[]) => ({
        messages: [...messages],
        rebuildReason: 'none' as const,
        selectMessagesForProvider: () => [...messages],
        nextSentState: {
          messages: [...messages],
          sourceHashes: ['h'],
          rebuiltTokens: 10,
          appends: 0,
          tools: [],
          model: 'mock-model',
          providerId: 'p-mock',
          scope: 'p-mock\nmock-model',
          atMs: Date.now(),
          compactionSeq: 0,
        },
      }),
    };
    return { db, bus, user, conv, deps, candidate, getAttempts: () => attempt };
  }

  it('recovers from transient mid-stream ECONNRESET with partial output, deduplicates overlap, and cleans continuation messages', async () => {
    const seenMessages: ChatMessage[][] = [];
    const { db, user, conv, deps, candidate, getAttempts } = makeWrapUpHarness(async function* (req, attempt) {
      seenMessages.push(req.messages);
      if (attempt === 1) {
        yield { event: { type: 'text', delta: 'Checked logs and ' }, candidate };
        throw new ProviderError('Stream error: terminated (read ECONNRESET)', null, true, 'p-mock');
      }
      yield { event: { type: 'text', delta: 'Checked logs and verified the fix.' }, candidate };
      yield {
        event: { type: 'usage', usage: { input: 10, output: 8, cacheRead: 0, cacheWrite: 0, reasoning: 0 } },
        candidate,
      };
      yield { event: { type: 'done' }, candidate };
    });

    const messages: ChatMessage[] = [{ role: 'user', content: 'Summarize status' }];
    const controller = new AbortController();
    const res = await runMaxStepsWrapUp(deps as never, {
      prefixCacheKey: 'k1',
      speaker: conv,
      conversation: conv,
      userId: user.id,
      requestId: 'req-wrap-1',
      messages,
      signal: controller.signal,
      streamingRepliesEnabled: true,
      scenario: 'chat' as never,
      routeSnapshot: deps.router.snapshotRoute(conv.id, 'chat' as never),
      maxSteps: 4,
    });

    expect(getAttempts()).toBe(2);
    expect(res.text).toBe('Checked logs and verified the fix.');
    expect(res.usage.output).toBe(8);

    // Second attempt saw the partial assistant message + interruption continuation prompt
    expect(seenMessages[1]!.some((m) => m.role === 'assistant' && m.content === 'Checked logs and ')).toBe(true);
    expect(seenMessages[1]!.some((m) => m.content === STREAM_INTERRUPTION_CONTINUATION_PROMPT)).toBe(true);

    // Temporary continuation pair was cleaned up from caller's messages array after wrap-up finished
    expect(messages.some((m) => m.content === STREAM_INTERRUPTION_CONTINUATION_PROMPT)).toBe(false);
    expect(messages.some((m) => m.role === 'assistant')).toBe(false);

    // Single finalized transcript entry in DB
    const tail = db.getTranscriptTail(conv.id, undefined, 20).entries.filter((e) => e.kind === 'send-message');
    expect(tail).toHaveLength(1);
    expect((tail[0] as { streaming?: boolean; message?: { content?: string } }).streaming).toBe(false);
    expect((tail[0] as { message?: { content?: string } }).message?.content).toBe('Checked logs and verified the fix.');
  });

  it('recovers cleanly without assistant prefill when transient error occurs before visible output', async () => {
    const seenMessages: ChatMessage[][] = [];
    const { user, conv, deps, candidate, getAttempts } = makeWrapUpHarness(async function* (req, attempt) {
      seenMessages.push(req.messages);
      if (attempt === 1) {
        yield { event: { type: 'text', delta: '<think>planning' }, candidate };
        throw new SyntaxError('Unexpected end of JSON input');
      }
      yield { event: { type: 'text', delta: 'Clean pre-visible recovery.' }, candidate };
      yield { event: { type: 'done' }, candidate };
    });

    const messages: ChatMessage[] = [{ role: 'user', content: 'Wrap up' }];
    const res = await runMaxStepsWrapUp(deps as never, {
      prefixCacheKey: 'k2',
      speaker: conv,
      conversation: conv,
      userId: user.id,
      requestId: 'req-wrap-2',
      messages,
      signal: new AbortController().signal,
      streamingRepliesEnabled: true,
      scenario: 'chat' as never,
      routeSnapshot: deps.router.snapshotRoute(conv.id, 'chat' as never),
      maxSteps: 3,
    });

    expect(getAttempts()).toBe(2);
    expect(res.text).toBe('Clean pre-visible recovery.');
    expect(seenMessages[1]!.some((m) => m.role === 'assistant')).toBe(false);
  });

  it('bounds transient wrap-up retries to MAX_WRAPUP_RETRIES (2) and cleans up on exhaustion', async () => {
    const { db, user, conv, deps, candidate, getAttempts } = makeWrapUpHarness(async function* () {
      yield { event: { type: 'text', delta: 'Partial ' }, candidate };
      throw new ProviderError('Stream error: terminated (read ECONNRESET)', null, true, 'p-mock');
    });

    const messages: ChatMessage[] = [{ role: 'user', content: 'Wrap up' }];
    await expect(
      runMaxStepsWrapUp(deps as never, {
        prefixCacheKey: 'k3',
        speaker: conv,
        conversation: conv,
        userId: user.id,
        requestId: 'req-wrap-3',
        messages,
        signal: new AbortController().signal,
        streamingRepliesEnabled: true,
        scenario: 'chat' as never,
        routeSnapshot: deps.router.snapshotRoute(conv.id, 'chat' as never),
        maxSteps: 3,
      }),
    ).rejects.toThrow(/ECONNRESET/);

    // 1 initial attempt + 2 retries = 3 total attempts
    expect(getAttempts()).toBe(3);
    expect(messages.some((m) => m.content === STREAM_INTERRUPTION_CONTINUATION_PROMPT)).toBe(false);
    expect(db.getAgentRecord(conv.id)?.isComposingMessage).toBe(false);
    const tail = db.getTranscriptTail(conv.id, undefined, 20).entries.filter((e) => e.kind === 'send-message');
    expect(tail).toHaveLength(1);
    expect((tail[0] as { streaming?: boolean }).streaming).toBe(false);
  });

  it('does not retry non-retryable fatal errors or aborted signals', async () => {
    const fatalHarness = makeWrapUpHarness(async function* () {
      throw new ProviderError('Bad request', 400, false, 'p-mock');
    });
    await expect(
      runMaxStepsWrapUp(fatalHarness.deps as never, {
        prefixCacheKey: 'k4',
        speaker: fatalHarness.conv,
        conversation: fatalHarness.conv,
        userId: fatalHarness.user.id,
        requestId: 'req-wrap-4',
        messages: [{ role: 'user', content: 'Wrap up' }],
        signal: new AbortController().signal,
        streamingRepliesEnabled: true,
        scenario: 'chat' as never,
        routeSnapshot: fatalHarness.deps.router.snapshotRoute(fatalHarness.conv.id, 'chat' as never),
        maxSteps: 2,
      }),
    ).rejects.toThrow(/Bad request/);
    expect(fatalHarness.getAttempts()).toBe(1);

    const abortController = new AbortController();
    const abortHarness = makeWrapUpHarness(async function* () {
      abortController.abort();
      throw new ProviderError('Stream error: terminated (read ECONNRESET)', null, true, 'p-mock');
    });
    await expect(
      runMaxStepsWrapUp(abortHarness.deps as never, {
        prefixCacheKey: 'k5',
        speaker: abortHarness.conv,
        conversation: abortHarness.conv,
        userId: abortHarness.user.id,
        requestId: 'req-wrap-5',
        messages: [{ role: 'user', content: 'Wrap up' }],
        signal: abortController.signal,
        streamingRepliesEnabled: true,
        scenario: 'chat' as never,
        routeSnapshot: abortHarness.deps.router.snapshotRoute(abortHarness.conv.id, 'chat' as never),
        maxSteps: 2,
      }),
    ).rejects.toThrow(/ECONNRESET/);
    expect(abortHarness.getAttempts()).toBe(1);
  });
});

describe('magpie/auth.ts and MagpiePluginHost pendingSessions TTL and capacity bounds', () => {
  it('expires pending sessions after PENDING_SESSION_TTL_MS and aborts their AbortController', () => {
    vi.useFakeTimers();
    const startMs = 1_700_000_000_000;
    vi.setSystemTime(startMs);

    const pendingSessions = new Map<string, PendingAuthSession>();
    const bundle = makePluginBundle();
    const ac = new AbortController();
    const started = startPendingAuth(
      {
        pendingSessions,
        finalizeAuthSuccess: async () => ({
          account: { id: 'acc-1' } as never,
          linkedProviderId: 'prov-1',
        }),
      },
      bundle,
      {
        method: 'code',
        url: 'https://auth.example.test',
        instructions: 'Paste code',
        callback: async () => ({ type: 'success', access: 'tok' }),
      },
      ac,
    );
    const sessionId = String(started.sessionId);
    expect(pendingSessions.size).toBe(1);
    expect(ac.signal.aborted).toBe(false);

    // Still readable before TTL
    vi.setSystemTime(startMs + PENDING_SESSION_TTL_MS - 1_000);
    expect((getAuthSession(pendingSessions, sessionId) as { status: string }).status).toBe('pending');
    expect(ac.signal.aborted).toBe(false);

    // Expires at TTL, aborts AbortController, and throws 404
    vi.setSystemTime(startMs + PENDING_SESSION_TTL_MS);
    expect(() => getAuthSession(pendingSessions, sessionId)).toThrow(/not found/i);
    expect(ac.signal.aborted).toBe(true);
    expect(pendingSessions.size).toBe(0);
  });

  it('keeps completed sessions inspectable for TERMINAL_SESSION_TTL_MS then prunes them', async () => {
    vi.useFakeTimers();
    const startMs = 1_700_000_000_000;
    vi.setSystemTime(startMs);

    const pendingSessions = new Map<string, PendingAuthSession>();
    const bundle = makePluginBundle();
    const started = startPendingAuth(
      {
        pendingSessions,
        finalizeAuthSuccess: async () => ({
          account: { id: 'acc-2' } as never,
          linkedProviderId: 'prov-2',
        }),
      },
      bundle,
      {
        method: 'code',
        url: 'https://auth.example.test',
        instructions: 'Paste code',
        callback: async () => ({ type: 'success', access: 'tok-2' }),
      },
      new AbortController(),
    );
    const sessionId = String(started.sessionId);

    // Advance 10 minutes before completing
    vi.setSystemTime(startMs + 10 * 60_000);
    const completed = await completeAuth(
      {
        pendingSessions,
        ensureProviderLoaded: async () => bundle,
        finalizeAuthSuccess: async () => ({
          account: { id: 'acc-2' } as never,
          linkedProviderId: 'prov-2',
        }),
      },
      sessionId,
      'ok-code',
    );
    expect(completed.status).toBe('completed');

    // Briefly readable right after completion and before terminal TTL
    vi.setSystemTime(startMs + 10 * 60_000 + TERMINAL_SESSION_TTL_MS - 1_000);
    expect((getAuthSession(pendingSessions, sessionId) as { status: string }).status).toBe('completed');

    // Pruned once TERMINAL_SESSION_TTL_MS elapses after completion
    vi.setSystemTime(startMs + 10 * 60_000 + TERMINAL_SESSION_TTL_MS);
    expect(() => getAuthSession(pendingSessions, sessionId)).toThrow(/not found/i);
    expect(pendingSessions.size).toBe(0);
  });

  it('caps pendingSessions at MAX_PENDING_SESSIONS (128), evicting terminal entries before aborting oldest pending ones', () => {
    const pendingSessions = new Map<string, PendingAuthSession>();
    const bundle = makePluginBundle();
    const controllers: AbortController[] = [];

    // Insert 1 completed session + 127 pending sessions = 128 total
    const doneAc = new AbortController();
    const doneStart = startPendingAuth(
      {
        pendingSessions,
        finalizeAuthSuccess: async () => ({ account: { id: 'acc-d' } as never, linkedProviderId: 'prov-d' }),
      },
      bundle,
      { method: 'code', callback: async () => ({ type: 'success', access: 'x' }) },
      doneAc,
    );
    const doneId = String(doneStart.sessionId);
    pendingSessions.get(doneId)!.status = 'completed';
    pendingSessions.get(doneId)!.finishedAtMs = Date.now();

    const pendingIds: string[] = [];
    for (let i = 0; i < MAX_PENDING_SESSIONS - 1; i++) {
      const ac = new AbortController();
      controllers.push(ac);
      const res = startPendingAuth(
        {
          pendingSessions,
          finalizeAuthSuccess: async () => ({ account: { id: `acc-${i}` } as never, linkedProviderId: 'prov' }),
        },
        bundle,
        { method: 'code', callback: async () => ({ type: 'success', access: 'x' }) },
        ac,
      );
      pendingIds.push(String(res.sessionId));
    }
    expect(pendingSessions.size).toBe(MAX_PENDING_SESSIONS);

    // 129th session should evict the completed session first, leaving all 127 earlier pending sessions intact
    const extra1Ac = new AbortController();
    startPendingAuth(
      {
        pendingSessions,
        finalizeAuthSuccess: async () => ({ account: { id: 'acc-e1' } as never, linkedProviderId: 'prov' }),
      },
      bundle,
      { method: 'code', callback: async () => ({ type: 'success', access: 'x' }) },
      extra1Ac,
    );
    expect(pendingSessions.size).toBe(MAX_PENDING_SESSIONS);
    expect(pendingSessions.has(doneId)).toBe(false);
    expect(controllers[0]!.signal.aborted).toBe(false);

    // 130th session (all 128 are active pending) must evict and abort the oldest active pending session
    const extra2Ac = new AbortController();
    startPendingAuth(
      {
        pendingSessions,
        finalizeAuthSuccess: async () => ({ account: { id: 'acc-e2' } as never, linkedProviderId: 'prov' }),
      },
      bundle,
      { method: 'code', callback: async () => ({ type: 'success', access: 'x' }) },
      extra2Ac,
    );
    expect(pendingSessions.size).toBe(MAX_PENDING_SESSIONS);
    expect(pendingSessions.has(pendingIds[0]!)).toBe(false);
    expect(controllers[0]!.signal.aborted).toBe(true);
    expect(controllers[1]!.signal.aborted).toBe(false);

    // Explicit prune test
    prunePendingSessions(pendingSessions, Date.now(), 10);
    expect(pendingSessions.size).toBe(10);
  });

  it('MagpiePluginHost aborts and removes pending auth sessions when toggling off or uninstalling a plugin', async () => {
    const dir = makeTempDir('w18-magpie-host-');
    const server = createHostServer({ dataDir: dir, port: 0, forceDemoLlm: false });
    servers.push(server);
    await server.start(false);

    const pkgName = 'test-magpie-pkg';
    const pkgDir = path.join(dir, 'magpie-plugins', pkgName);
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, 'opencode.mjs'),
      `export const abortedFlags = [];
      export async function TestPlugin() {
        return {
          async config(cfg) {
            cfg.provider['mp-abort-test'] = { name: 'MP Abort Test', api: 'https://mp.example.test/v1' };
          },
          auth: {
            provider: 'mp-abort-test',
            methods: [
              {
                type: 'oauth',
                label: 'OAuth',
                async authorize(_inputs, ctx) {
                  ctx?.signal?.addEventListener('abort', () => abortedFlags.push(true));
                  return {
                    url: 'https://mp.example.test/auth',
                    instructions: 'Wait',
                    method: 'code',
                    async callback(_code, cbCtx) {
                      cbCtx?.signal?.addEventListener('abort', () => abortedFlags.push('cb'));
                      return { type: 'failed', error: 'cancelled' };
                    },
                  };
                },
              },
            ],
          },
        };
      }`,
    );

    server.db.setJsonScope('magpie_provider_plugins', {
      [pkgName]: {
        packageName: pkgName,
        version: '1.0.0',
        dirName: pkgName,
        entryFile: 'opencode.mjs',
        enabled: true,
        installedAtMs: Date.now(),
        updatedAtMs: Date.now(),
        providers: [
          {
            providerId: 'mp-abort-test',
            name: 'MP Abort Test',
            apiFormat: 'openai',
            baseUrl: 'https://mp.example.test/v1',
            npm: '@ai-sdk/openai-compatible',
            staticModels: [],
            hasLoader: false,
            hasUsage: false,
            hasModelsHook: false,
            methodCount: 1,
            iconKey: 'custom-oauth',
          },
        ],
      },
    });

    const started = (await server.magpiePlugins.startAuth('mp-abort-test', 0)) as { sessionId: string };
    expect(server.magpiePlugins.getAuthSession(started.sessionId).status).toBe('pending');

    server.magpiePlugins.togglePlugin(pkgName, false);
    expect(() => server.magpiePlugins.getAuthSession(started.sessionId)).toThrow(/not found/i);

    server.magpiePlugins.togglePlugin(pkgName, true);
    const started2 = (await server.magpiePlugins.startAuth('mp-abort-test', 0)) as { sessionId: string };
    expect(server.magpiePlugins.getAuthSession(started2.sessionId).status).toBe('pending');

    server.magpiePlugins.uninstallPlugin(pkgName);
    expect(() => server.magpiePlugins.getAuthSession(started2.sessionId)).toThrow(/not found/i);
  });
});

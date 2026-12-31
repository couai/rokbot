import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelOAuthManager } from '../src/kernel/oauth-providers.js';
import * as providersIndex from '../src/kernel/providers/index.js';
import type { FetchLike, StreamEvent } from '../src/kernel/providers/types.js';
import { ModelRouter } from '../src/kernel/router.js';
import { readSyncedCatalog } from '../src/kernel/router-catalog.js';
import { HostDatabase, type AgentRecord, type UserRow } from '../src/storage/db.js';

const tmpDirs: string[] = [];
const openDbs: HostDatabase[] = [];

function makeDb(prefix = 'w25-hotpath-'): { dir: string; db: HostDatabase } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  const db = new HostDatabase(dir);
  openDbs.push(db);
  return { dir, db };
}

function makeUser(db: HostDatabase, id = 'u-1'): UserRow {
  const now = Date.now();
  const user: UserRow = {
    id,
    username: `user_${id}`,
    displayName: `Display ${id}`,
    role: 'admin',
    passwordHash: 'hash',
    avatarDataUrl: null,
    createdAtMs: now,
    updatedAtMs: now,
  };
  db.insertUser(user);
  return user;
}

function makeAgent(db: HostDatabase, ownerUserId: string, id = 'main'): AgentRecord {
  const now = Date.now();
  const rec: AgentRecord = {
    id,
    ownerUserId,
    name: `Bot ${id}`,
    title: '',
    description: '',
    instructions: '',
    role: 'assistant',
    avatarPath: null,
    avatarVersion: 1,
    avatarShape: 'circle',
    avatarColor: '#3B82F6',
    avatarStyle: 'orb',
    isActive: true,
    isRunning: false,
    isComposingMessage: false,
    hasUnread: false,
    unreadCount: 0,
    lastViewedAtMs: now,
    lastActivityAtMs: now,
    awaitingUserResponse: null,
    activeProgress: null,
    notificationsEnabled: true,
    notifyOnUpdatesEnabled: true,
    isHiddenFromSidebar: false,
    origin: 'user',
    isGroup: false,
    voice: {},
    createdAtMs: now,
    updatedAtMs: now,
  };
  db.insertAgent(rec);
  return rec;
}

function makeOpenAiSseResponse(text = 'ok'): Response {
  const body =
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n` +
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n` +
    'data: [DONE]\n\n';
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

async function drainStream(iter: AsyncIterable<{ event: StreamEvent }>): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const item of iter) {
    events.push(item.event);
  }
  return events;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (openDbs.length > 0) {
    try {
      openDbs.pop()!.close();
    } catch {
      // ignore
    }
  }
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Wave 25D turn setup & router hot-path optimizations', () => {
  describe('OAuth buildProviderForCandidate caching', () => {
    it('reuses cached OAuth provider across steps and rebuilds immediately on token, header, or 401 refresh rotation', async () => {
      const { db } = makeDb();
      let currentToken = 'tok-1';
      let currentAccountId = 'cgpt-acct-1';
      const seenAuthHeaders: string[] = [];
      const seenCustomHeaders: Array<string | undefined> = [];
      let failNextWith401 = false;

      const fetchImpl: FetchLike = async (_url, init) => {
        const headers = new Headers(init?.headers);
        seenAuthHeaders.push(headers.get('authorization') ?? '');
        seenCustomHeaders.push(headers.get('x-custom-test') ?? undefined);
        if (failNextWith401) {
          failNextWith401 = false;
          return new Response(JSON.stringify({ error: { message: 'token expired' } }), {
            status: 401,
            headers: { 'content-type': 'application/json' },
          });
        }
        return makeOpenAiSseResponse('hello');
      };

      const resolveAccessTokenWithMeta = vi.fn(async (_accountId: string, opts?: { forceRefresh?: boolean }) => {
        if (opts?.forceRefresh) {
          currentToken = 'tok-refreshed';
        }
        return {
          token: currentToken,
          chatgptAccountId: currentAccountId,
        };
      });

      const oauthManager = {
        hasConnectedAccount: () => true,
        getAccountSummary: () => ({ status: 'connected' }),
        resolveAccessTokenWithMeta,
      } as unknown as ModelOAuthManager;

      const createProviderSpy = vi.spyOn(providersIndex, 'createProvider');
      const router = new ModelRouter(db, { forceDemo: false, fetchImpl, oauthManager });

      router.updateConfig({
        version: 1,
        providers: [
          {
            id: 'prov-oauth',
            name: 'OAuth OpenAI',
            apiFormat: 'openai',
            baseUrl: 'https://api.example.com/v1',
            authType: 'oauth',
            oauthProviderId: 'openai-codex',
            oauthAccountId: 'acct-1',
            headers: { 'x-custom-test': 'v1' },
            enabled: true,
          },
        ],
        profiles: [
          { id: 'prof-oauth', name: 'OAuth Prof', providerId: 'prov-oauth', model: 'gpt-4o' },
        ],
        defaultRoute: { profileId: 'prof-oauth', effort: 'default' },
        botRoutes: {},
        botVoiceRoutes: {},
        scenarioRoutes: {},
      });
      createProviderSpy.mockClear();

      // Step 1: builds candidate + OAuth provider once
      await drainStream(router.streamWithFallback('main', { messages: [{ role: 'user', content: 'step 1' }] }));
      const callsAfterStep1 = createProviderSpy.mock.calls.length;
      expect(callsAfterStep1).toBe(2); // 1x base candidate provider + 1x OAuth provider

      // Step 2: same token & config -> reuses cached OAuth provider without calling createProvider
      await drainStream(router.streamWithFallback('main', { messages: [{ role: 'user', content: 'step 2' }] }));
      expect(createProviderSpy).toHaveBeenCalledTimes(callsAfterStep1);
      expect(seenAuthHeaders).toEqual(['Bearer tok-1', 'Bearer tok-1']);

      // Token rotates -> immediately rebuilds provider
      currentToken = 'tok-2';
      await drainStream(router.streamWithFallback('main', { messages: [{ role: 'user', content: 'step 3' }] }));
      expect(createProviderSpy).toHaveBeenCalledTimes(callsAfterStep1 + 1);
      expect(seenAuthHeaders[2]).toBe('Bearer tok-2');

      // ChatGPT account header changes -> immediately rebuilds provider
      currentAccountId = 'cgpt-acct-2';
      await drainStream(router.streamWithFallback('main', { messages: [{ role: 'user', content: 'step 4' }] }));
      expect(createProviderSpy).toHaveBeenCalledTimes(callsAfterStep1 + 2);

      // Provider config headers change -> immediately rebuilds provider
      router.updateConfig({
        version: 1,
        providers: [
          {
            id: 'prov-oauth',
            name: 'OAuth OpenAI',
            apiFormat: 'openai',
            baseUrl: 'https://api.example.com/v1',
            authType: 'oauth',
            oauthProviderId: 'openai-codex',
            oauthAccountId: 'acct-1',
            headers: { 'x-custom-test': 'v2' },
            enabled: true,
          },
        ],
        profiles: [
          { id: 'prof-oauth', name: 'OAuth Prof', providerId: 'prov-oauth', model: 'gpt-4o' },
        ],
        defaultRoute: { profileId: 'prof-oauth', effort: 'default' },
        botRoutes: {},
        botVoiceRoutes: {},
        scenarioRoutes: {},
      });
      createProviderSpy.mockClear();
      await drainStream(router.streamWithFallback('main', { messages: [{ role: 'user', content: 'step 5' }] }));
      const callsAfterStep5 = createProviderSpy.mock.calls.length;
      expect(callsAfterStep5).toBe(2);
      expect(seenCustomHeaders[seenCustomHeaders.length - 1]).toBe('v2');

      // 401 triggers forceRefresh -> rebuilds with refreshed token and succeeds
      failNextWith401 = true;
      await drainStream(router.streamWithFallback('main', { messages: [{ role: 'user', content: 'step 6' }] }));
      expect(createProviderSpy).toHaveBeenCalledTimes(callsAfterStep5 + 1);
      expect(seenAuthHeaders[seenAuthHeaders.length - 1]).toBe('Bearer tok-refreshed');
    });

    it('reuses cached Cursor OAuth provider across steps when token is unchanged and rebuilds on rotation', async () => {
      const { db } = makeDb();
      let currentToken = 'cursor-tok-1';
      const oauthManager = {
        hasConnectedAccount: () => true,
        getAccountSummary: () => ({ status: 'connected' }),
        resolveAccessTokenWithMeta: vi.fn(async () => ({ token: currentToken })),
      } as unknown as ModelOAuthManager;
      const createProviderSpy = vi.spyOn(providersIndex, 'createProvider');
      const router = new ModelRouter(db, {
        forceDemo: false,
        fetchImpl: async () => makeOpenAiSseResponse('cursor'),
        oauthManager,
      });

      router.updateConfig({
        version: 1,
        providers: [
          {
            id: 'prov-cursor',
            name: 'Cursor',
            apiFormat: 'openai',
            baseUrl: 'https://api2.cursor.sh',
            authType: 'oauth',
            oauthProviderId: 'cursor',
            oauthAccountId: 'acct-cursor',
            enabled: true,
          },
        ],
        profiles: [
          { id: 'prof-cursor', name: 'Cursor Prof', providerId: 'prov-cursor', model: 'gpt-4o' },
        ],
        defaultRoute: { profileId: 'prof-cursor', effort: 'default' },
        botRoutes: {},
        botVoiceRoutes: {},
        scenarioRoutes: {},
      });
      createProviderSpy.mockClear();

      const snap = router.snapshotRoute('main');
      const [cand] = router.resolveCandidates('main', undefined, snap);
      createProviderSpy.mockClear();
      const build = (router as unknown as {
        buildProviderForCandidate: (c: typeof cand, forceRefresh?: boolean) => Promise<unknown>;
      }).buildProviderForCandidate.bind(router);

      const p1 = await build(cand!, false);
      const p2 = await build(cand!, false);
      expect(p2).toBe(p1);
      expect(createProviderSpy).toHaveBeenCalledTimes(1);

      currentToken = 'cursor-tok-2';
      const p3 = await build(cand!, false);
      expect(p3).not.toBe(p1);
      expect(createProviderSpy).toHaveBeenCalledTimes(2);
    });
  });

  describe('Pre-LLM turn-started / turn-ended summary caching', () => {
    it('avoids 48-row JSON re-parses across turn-started, reasoning, tool-call, and turn-ended while keeping AgentSummary accurate', () => {
      const { dir, db } = makeDb();
      const user = makeUser(db, 'u-turn');
      const agent = makeAgent(db, user.id, 'bot-turn');
      const t0 = 1_700_000_000_000;

      db.appendTranscriptEntry(agent.id, {
        kind: 'send-message',
        id: 'sm-prev',
        author: { id: agent.id, name: agent.name },
        message: { type: 'text', content: 'Earlier reply' },
        timestampMs: t0 - 2000,
      });
      db.appendTranscriptEntry(agent.id, {
        kind: 'message',
        id: 'user-1',
        role: 'user',
        content: 'Run a quick check',
        timestampMs: t0 - 1000,
      });

      const tailSpy = vi.spyOn(db, 'getTranscriptTail');

      // Prompt dispatch summary primes the cache (1 tail query)
      const initialRec = db.updateAgentFields(agent.id, { isRunning: true })!;
      const initialSummary = db.toAgentSummary(initialRec, false);
      expect(tailSpy).toHaveBeenCalledTimes(1);
      expect(initialSummary.isRunning).toBe(true);
      expect(initialSummary.lastMessagePreview).toBe('Run a quick check');
      expect(initialSummary.newestEntryId).toBe('user-1');

      // Turn setup appends turn-started + updateAgentFields(isRunning: true) + toAgentSummary
      db.appendTranscriptEntry(agent.id, {
        kind: 'turn-started',
        id: 'ts-turn-1',
        turnId: 'turn-1',
        requestId: 'req-1',
        steeredEntryIds: [],
        timestampMs: t0,
      });
      const runningRec = db.updateAgentFields(agent.id, { isRunning: true })!;
      const runningSummary = db.toAgentSummary(runningRec, false);
      expect(tailSpy).toHaveBeenCalledTimes(1); // ZERO extra 48-row reads!
      expect(runningSummary.isRunning).toBe(true);
      expect(runningSummary.lastMessagePreview).toBe('Run a quick check');
      expect(runningSummary.lastMessageId).toBe('user-1');
      expect(runningSummary.newestEntryId).toBe('ts-turn-1');

      // Mid-turn reasoning + tool markers must also not trigger 48-row recompute
      db.appendTranscriptEntry(agent.id, {
        kind: 'reasoning',
        id: 'rsn-1',
        content: 'thinking...',
        timestampMs: t0 + 50,
      } as never);
      db.appendTranscriptEntry(agent.id, {
        kind: 'tool-call',
        id: 'tc-1',
        toolCallId: 'call-1',
        toolName: 'box_read_file',
        args: {},
        timestampMs: t0 + 100,
      } as never);
      db.appendTranscriptEntry(agent.id, {
        kind: 'tool-result',
        id: 'tr-1',
        toolCallId: 'call-1',
        toolName: 'box_read_file',
        result: 'ok',
        timestampMs: t0 + 150,
      } as never);
      db.appendTranscriptEntry(agent.id, {
        kind: 'turn-ended',
        id: 'te-turn-1',
        turnId: 'turn-1',
        requestId: 'req-1',
        status: 'completed',
        steeredEntryIds: [],
        durationMs: 200,
        usage: { input: 10, output: 5, total: 15 },
        timestampMs: t0 + 200,
      });

      const finishedRec = db.updateAgentFields(agent.id, { isRunning: false })!;
      const finishedSummary = db.toAgentSummary(finishedRec, false);
      expect(tailSpy).toHaveBeenCalledTimes(1);
      expect(finishedSummary.isRunning).toBe(false);
      expect(finishedSummary.lastMessagePreview).toBe('Run a quick check');
      expect(finishedSummary.newestEntryId).toBe('te-turn-1');

      // Verify exact parity against an independent fresh DB handle
      const db2 = new HostDatabase(dir);
      openDbs.push(db2);
      const freshSummary = db2.toAgentSummary(db2.getAgentRecord(agent.id)!, false);
      expect({ ...finishedSummary, snapshotEpoch: 0, snapshotSeq: 0 }).toEqual({
        ...freshSummary,
        snapshotEpoch: 0,
        snapshotSeq: 0,
      });

      // Rolled-back transaction inserting turn-started must NOT leave stale newestEntryId
      expect(() => {
        db.db.transaction(() => {
          db.appendTranscriptEntry(agent.id, {
            kind: 'turn-started',
            id: 'ts-rolled-back',
            turnId: 'turn-rb',
            requestId: 'req-rb',
            steeredEntryIds: [],
            timestampMs: t0 + 300,
          });
          throw new Error('rollback');
        })();
      }).toThrow('rollback');
      const afterRollback = db.toAgentSummary(finishedRec, false);
      expect(afterRollback.newestEntryId).toBe('te-turn-1');
    });

    it('recomputes safely when a 48-row tail has a critical chat/approval entry at index 0 about to be evicted', () => {
      const { db } = makeDb();
      const user = makeUser(db, 'u-window');
      const agent = makeAgent(db, user.id, 'bot-window');
      const t0 = 1_700_000_000_000;

      // 1 send-message at index 0, followed by 46 tool-calls, followed by 1 send-message at index 47
      db.appendTranscriptEntry(agent.id, {
        kind: 'send-message',
        id: 'sm-oldest',
        author: { id: agent.id, name: agent.name },
        message: { type: 'text', content: 'Oldest' },
        timestampMs: t0,
      });
      for (let i = 0; i < 46; i++) {
        db.appendTranscriptEntry(agent.id, {
          kind: 'tool-call',
          id: `tc-${i}`,
          toolCallId: `call-${i}`,
          toolName: 'noop',
          args: {},
          timestampMs: t0 + i + 1,
        } as never);
      }
      db.appendTranscriptEntry(agent.id, {
        kind: 'send-message',
        id: 'sm-newest',
        author: { id: agent.id, name: agent.name },
        message: { type: 'text', content: 'Newest' },
        timestampMs: t0 + 100,
      });

      const tailSpy = vi.spyOn(db, 'getTranscriptTail');
      const s1 = db.toAgentSummary(agent, false);
      expect(tailSpy).toHaveBeenCalledTimes(1);
      expect(s1.pushMessageContent?.predecessorMessageId).toBe('sm-oldest');

      // Appending turn-started evicts sm-oldest from the 48-row window -> MUST recompute!
      db.appendTranscriptEntry(agent.id, {
        kind: 'turn-started',
        id: 'ts-evict',
        turnId: 'turn-evict',
        requestId: 'req-evict',
        steeredEntryIds: [],
        timestampMs: t0 + 200,
      });
      const s2 = db.toAgentSummary(agent, false);
      expect(tailSpy).toHaveBeenCalledTimes(2);
      expect(s2.pushMessageContent).toBeNull();
      expect(s2.newestEntryId).toBe('ts-evict');
    });
  });

  describe('readSyncedCatalog readonly & resolveCandidates failover/cooldown accuracy', () => {
    it('reuses readonly catalog snapshot and memoized base candidates while keeping cooldowns, pins, and ceiling invalidation instantaneous', () => {
      const { db } = makeDb();
      const router = new ModelRouter(db, {
        forceDemo: false,
        fetchImpl: async () => makeOpenAiSseResponse('ok'),
      });

      router.updateConfig({
        version: 1,
        providers: [
          {
            id: 'prov-a',
            name: 'Provider A',
            apiFormat: 'openai',
            baseUrl: 'https://a.example.com/v1',
            apiKey: 'sk-a',
            enabled: true,
          },
          {
            id: 'prov-b',
            name: 'Provider B',
            apiFormat: 'openai',
            baseUrl: 'https://b.example.com/v1',
            apiKey: 'sk-b',
            enabled: true,
          },
        ],
        profiles: [
          { id: 'prof-a', name: 'Prof A', providerId: 'prov-a', model: 'gpt-4o', contextWindowTokens: 128_000 },
          { id: 'prof-b', name: 'Prof B', providerId: 'prov-b', model: 'gpt-4o-mini', contextWindowTokens: 128_000 },
        ],
        defaultRoute: {
          profileId: 'prof-a',
          effort: 'default',
          fallbacks: [{ profileId: 'prof-b', effort: 'default' }],
        },
        botRoutes: {},
        botVoiceRoutes: {},
        scenarioRoutes: {},
      });

      // readSyncedCatalog({ readonly: true }) returns identical cached reference; default still isolates mutations
      const ro1 = readSyncedCatalog(db, { readonly: true });
      const ro2 = readSyncedCatalog(db, { readonly: true });
      expect(ro2).toBe(ro1);
      const mutableClone = readSyncedCatalog(db);
      expect(mutableClone).not.toBe(ro1);
      mutableClone['prov-a']!.counts.chat = 12345;
      expect(readSyncedCatalog(db, { readonly: true })['prov-a']!.counts.chat).not.toBe(12345);

      const ceilingSpy = vi.spyOn(router, 'getObservedContextCeiling');
      const snap = router.snapshotRoute('main');

      const c1 = router.resolveCandidates('main', undefined, snap);
      expect(c1.map((c) => c.profileId)).toEqual(['prof-a', 'prof-b']);
      expect(ceilingSpy).toHaveBeenCalledTimes(2); // once per candidate on cache miss

      // Second resolveCandidates hits base candidate cache -> zero extra ceiling lookups
      const c2 = router.resolveCandidates('main', undefined, snap);
      expect(c2.map((c) => c.profileId)).toEqual(['prof-a', 'prof-b']);
      expect(c2[0]!.provider).toBe(c1[0]!.provider);
      expect(ceilingSpy).toHaveBeenCalledTimes(2);

      // Cooldown on primary immediately fails over to prof-b without touching base cache
      const t0 = 1_700_000_000_000;
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(t0);
      const providerCooldownUntil = (router as unknown as { providerCooldownUntil: Map<string, number> }).providerCooldownUntil;
      providerCooldownUntil.set('prov-a', t0 + 10_000);

      const duringCooldown = router.resolveCandidates('main', undefined, snap);
      expect(duringCooldown.map((c) => c.profileId)).toEqual(['prof-b', 'prof-a']);
      expect(ceilingSpy).toHaveBeenCalledTimes(2);

      // Wall-clock advancing past cooldown immediately restores prof-a as primary
      nowSpy.mockReturnValue(t0 + 10_001);
      const afterCooldown = router.resolveCandidates('main', undefined, snap);
      expect(afterCooldown.map((c) => c.profileId)).toEqual(['prof-a', 'prof-b']);
      expect(ceilingSpy).toHaveBeenCalledTimes(2);

      // Pinned fallback candidate promotes immediately when healthy
      const pinnedCandidate = (
        router as unknown as {
          pinnedCandidate: Map<string, { profileId: string; primaryProfileId: string; expiresAtMs: number }>;
        }
      ).pinnedCandidate;
      pinnedCandidate.set('main:chat', {
        profileId: 'prof-b',
        primaryProfileId: 'prof-a',
        expiresAtMs: t0 + 60_000,
      });
      const pinnedOrder = router.resolveCandidates('main', undefined, snap);
      expect(pinnedOrder.map((c) => c.profileId)).toEqual(['prof-b', 'prof-a']);
      pinnedCandidate.clear();

      // Recording an observed context ceiling immediately invalidates base candidate cache
      router.recordObservedContextCeiling(c1[0]!, 'maximum context length is 32000 tokens', 4096, t0 + 10_001);
      const afterCeiling = router.resolveCandidates('main', undefined, snap);
      expect(afterCeiling[0]!.contextWindowTokens).toBe(32_000);
      expect(ceilingSpy).toHaveBeenCalledTimes(4);
    });
  });
});

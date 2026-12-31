import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from '../src/auth/service.js';
import { EventBus } from '../src/events/bus.js';
import {
  planContext,
  stablePrefixMessageDigest,
  type ContextPlan,
  type SentPrefixState,
} from '../src/kernel/context-planner.js';
import { ContextCacheTracker } from '../src/kernel/engine/index.js';
import { ProviderError, type ChatMessage, type ToolSpec } from '../src/kernel/providers/types.js';
import type { ModelRouter } from '../src/kernel/router.js';
import { runMaxStepsWrapUp } from '../src/kernel/turn-wrap-up.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { HostDatabase } from '../src/storage/db.js';

const tmpDirs: string[] = [];
const openDbs: HostDatabase[] = [];
const servers: HostServer[] = [];

function makeTempDir(prefix = 'w22-wrapup-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeDbWithMain(prefix = 'w22-wrapup-') {
  const dir = makeTempDir(prefix);
  const db = new HostDatabase(dir);
  openDbs.push(db);
  const auth = new AuthService(db);
  const user = auth.setupFirstRun({ username: 'admin', password: 'password123' });
  const conv = db.getAgentRecord('main')!;
  return { dir, db, auth, user, conv };
}

function makeOfferedTools(): ToolSpec[] {
  return [
    {
      name: 'ListNotes',
      description: 'List notes',
      parameters: { type: 'object', properties: {} },
    },
    {
      name: 'box_list_files',
      description: 'List files',
      parameters: { type: 'object', properties: { path: { type: 'string' } } },
    },
  ];
}

afterEach(async () => {
  delete process.env.ROKBOT_MAX_STEPS;
  vi.restoreAllMocks();
  while (servers.length > 0) {
    const s = servers.pop()!;
    s.kernel.backgroundJobs.shutdownAll();
    await s.stop();
  }
  while (openDbs.length > 0) {
    openDbs.pop()!.close();
  }
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Wave 22A: runMaxStepsWrapUp KV prefix & tools preservation', () => {
  function makeRealPlannerWrapUpHarness(opts?: {
    initialSentState?: SentPrefixState | null;
    wrapUpText?: string;
  }) {
    const { db, user, conv } = makeDbWithMain('w22-unit-');
    const bus = new EventBus();
    const prefixStore = new Map<string, SentPrefixState>();
    if (opts?.initialSentState) {
      prefixStore.set(`${conv.id}:${conv.id}:chat`, opts.initialSentState);
    }

    const candidate = {
      providerId: 'p-mock',
      profileId: 'prof-mock',
      model: 'mock-model',
      contextWindowTokens: 128_000,
      provider: { apiFormat: 'openai' },
    };
    const seenRequests: Array<{ messages: ChatMessage[]; tools?: ToolSpec[] }> = [];
    const router = {
      resolveCandidates: () => [candidate],
      snapshotRoute: () => ({ orderedItems: [candidate] }),
      streamWithFallback: async function* (
        _botId: string,
        req: { messages: ChatMessage[]; tools?: ToolSpec[] },
      ) {
        seenRequests.push({ messages: req.messages, tools: req.tools });
        yield {
          event: { type: 'text', delta: opts?.wrapUpText ?? 'Wrap-up summary complete.' },
          candidate,
        };
        yield {
          event: {
            type: 'usage',
            usage: { input: 200, output: 12, cacheRead: 160, cacheWrite: 0, reasoning: 0 },
          },
          candidate,
        };
        yield { event: { type: 'done' }, candidate };
      },
    } as unknown as ModelRouter;

    const plannedInputs: Array<{ previous: SentPrefixState | null; plan: ContextPlan }> = [];
    const setSentSpy = vi.fn((key: string, state: SentPrefixState) => {
      prefixStore.set(key, state);
    });

    const deps = {
      db,
      bus,
      router,
      contextCacheTracker: new ContextCacheTracker(),
      isAgentAlive: (id: string) => Boolean(db.getAgentRecord(id)),
      getSentPrefixState: (key: string) => prefixStore.get(key) ?? null,
      setSentPrefixState: setSentSpy,
      planRequestContext: async (
        _agentId: string,
        messages: ChatMessage[],
        previous: SentPrefixState | null,
        maxContextTokens: number,
        signal: AbortSignal,
        _scope: string,
        _retentionMs: number,
        compactionSeq: number,
      ) => {
        const plan = await planContext(messages, {
          previous,
          maxContextTokens,
          signal,
          compactionSeq,
          isCold: () => false,
        });
        plannedInputs.push({ previous, plan });
        return plan;
      },
    };

    return { db, user, conv, deps, prefixStore, seenRequests, plannedInputs, setSentSpy };
  }

  it('normal chat turn hitting maxSteps preserves offeredTools in sentPrefixState while sending tools: [] outbound', async () => {
    const offeredTools = makeOfferedTools();
    const sysMsg: ChatMessage = { role: 'system', content: 'System prompt' };
    const userMsg: ChatMessage = { role: 'user', content: 'Check workspace' };
    const asstToolMsg: ChatMessage = {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'tc-1', name: 'ListNotes', arguments: {} }],
    };
    const toolResMsg: ChatMessage = {
      role: 'tool',
      toolCallId: 'tc-1',
      name: 'ListNotes',
      content: '[]',
    };

    const step0Plan = await planContext([sysMsg, userMsg], {
      previous: null,
      maxContextTokens: 128_000,
      isCold: () => false,
    });
    const localSentState: SentPrefixState = {
      ...step0Plan.nextSentState,
      tools: offeredTools,
      providerId: 'p-mock',
      model: 'mock-model',
    };

    const { user, conv, deps, prefixStore, seenRequests, setSentSpy } = makeRealPlannerWrapUpHarness({
      initialSentState: localSentState,
    });

    const prefixCacheKey = `${conv.id}:${conv.id}:chat`;
    const messages: ChatMessage[] = [sysMsg, userMsg, asstToolMsg, toolResMsg];
    const res = await runMaxStepsWrapUp(deps as never, {
      prefixCacheKey,
      localSentState,
      preservedTools: offeredTools,
      speaker: conv,
      conversation: conv,
      userId: user.id,
      requestId: 'req-w22-chat',
      messages,
      signal: new AbortController().signal,
      streamingRepliesEnabled: false,
      scenario: undefined,
      routeSnapshot: deps.router.snapshotRoute(conv.id),
      maxSteps: 2,
    });

    expect(res.text).toBe('Wrap-up summary complete.');
    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0]!.tools).toEqual([]);

    expect(setSentSpy).toHaveBeenCalledTimes(1);
    const committed = prefixStore.get(prefixCacheKey)!;
    expect(committed).toBeDefined();
    expect(committed.tools).toEqual(offeredTools);
    expect(committed.tools).toHaveLength(2);
    expect(committed.messages.length).toBeGreaterThanOrEqual(4);
  });

  it('shared-prefix automation turn (ephemeralTailHash set) uses localSentState in planContext and slices committed sentPrefixState before ephemeralTailHash', async () => {
    const offeredTools = makeOfferedTools();
    const sysMsg: ChatMessage = { role: 'system', content: 'Parent baseline prompt' };
    const parentUser: ChatMessage = { role: 'user', content: 'Parent question' };
    const parentAsst: ChatMessage = { role: 'assistant', content: 'Parent answer' };
    const parentMessages: ChatMessage[] = [sysMsg, parentUser, parentAsst];

    const parentPlan = await planContext(parentMessages, {
      previous: null,
      maxContextTokens: 128_000,
      isCold: () => false,
    });
    const parentSentState: SentPrefixState = {
      ...parentPlan.nextSentState,
      tools: offeredTools,
      providerId: 'p-mock',
      model: 'mock-model',
    };

    const ephemeralPrompt: ChatMessage = {
      role: 'user',
      content: 'Hidden automation tick: check status',
    };
    const ephemeralTailHash = stablePrefixMessageDigest(ephemeralPrompt);
    const autoStep0Asst: ChatMessage = {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'tc-auto-1', name: 'ListNotes', arguments: {} }],
    };
    const autoStep0Tool: ChatMessage = {
      role: 'tool',
      toolCallId: 'tc-auto-1',
      name: 'ListNotes',
      content: 'ok',
    };
    const autoStep1Asst: ChatMessage = {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'tc-auto-2', name: 'box_list_files', arguments: { path: '.' } }],
    };
    const autoStep1Tool: ChatMessage = {
      role: 'tool',
      toolCallId: 'tc-auto-2',
      name: 'box_list_files',
      content: 'file.txt',
    };

    // Simulate in-turn localSentState after step 1 (extends parent prefix + ephemeralPrompt + step 0)
    const inTurnBeforeStep1 = [sysMsg, parentUser, parentAsst, ephemeralPrompt, autoStep0Asst, autoStep0Tool];
    const inTurnPlan = await planContext(inTurnBeforeStep1, {
      previous: parentSentState,
      maxContextTokens: 128_000,
      isCold: () => false,
    });
    const localSentState: SentPrefixState = {
      ...inTurnPlan.nextSentState,
      tools: offeredTools,
      providerId: 'p-mock',
      model: 'mock-model',
    };

    const { user, conv, deps, prefixStore, plannedInputs, seenRequests, setSentSpy } =
      makeRealPlannerWrapUpHarness({
        initialSentState: parentSentState,
        wrapUpText: 'Automation wrap-up summary.',
      });

    const prefixCacheKey = `${conv.id}:${conv.id}:chat`;
    const fullTurnMessages: ChatMessage[] = [
      ...inTurnBeforeStep1,
      autoStep1Asst,
      autoStep1Tool,
    ];

    await runMaxStepsWrapUp(deps as never, {
      prefixCacheKey,
      localSentState,
      ephemeralTailHash,
      preservedTools: offeredTools,
      speaker: conv,
      conversation: conv,
      userId: user.id,
      requestId: 'req-w22-auto',
      messages: fullTurnMessages,
      signal: new AbortController().signal,
      streamingRepliesEnabled: false,
      scenario: 'automation' as never,
      routeSnapshot: deps.router.snapshotRoute(conv.id, 'automation' as never),
      maxSteps: 2,
      isHiddenTurn: true,
      isSilenceAllowedTurn: true,
    });

    // Outbound wrap-up stream still sends tools: []
    expect(seenRequests[0]!.tools).toEqual([]);

    // planContext received full in-turn localSentState (not the sliced parentSentState)
    expect(plannedInputs).toHaveLength(1);
    expect(plannedInputs[0]!.previous).toBe(localSentState);
    expect(plannedInputs[0]!.previous!.sourceHashes).toContain(ephemeralTailHash);
    expect(plannedInputs[0]!.plan.rebuildReason).toBe('none');

    // Committed shared parent sentPrefixState stops strictly before ephemeralTailHash and keeps offeredTools
    expect(setSentSpy).toHaveBeenCalledTimes(1);
    const committed = prefixStore.get(prefixCacheKey)!;
    expect(committed.messages).toHaveLength(parentMessages.length);
    expect(committed.sourceHashes).toEqual(parentSentState.sourceHashes);
    expect(committed.sourceHashes).not.toContain(ephemeralTailHash);
    expect(committed.tools).toEqual(offeredTools);
  });

  it('turn-local compacted (skipPrefixCommit: true) turn hitting maxSteps leaves parent sentPrefixState untouched', async () => {
    const offeredTools = makeOfferedTools();
    const parentMessages: ChatMessage[] = [
      { role: 'system', content: 'Parent system' },
      { role: 'user', content: 'Parent prompt' },
      { role: 'assistant', content: 'Parent reply' },
    ];
    const parentPlan = await planContext(parentMessages, {
      previous: null,
      maxContextTokens: 128_000,
      isCold: () => false,
    });
    const parentSentState: SentPrefixState = {
      ...parentPlan.nextSentState,
      tools: offeredTools,
      providerId: 'p-mock',
      model: 'mock-model',
    };

    const compactedMessages: ChatMessage[] = [
      { role: 'system', content: 'Parent system' },
      { role: 'user', content: 'Turn-local compacted summary of earlier steps' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'tc-cmp', name: 'ListNotes', arguments: {} }] },
      { role: 'tool', toolCallId: 'tc-cmp', name: 'ListNotes', content: 'note-1' },
    ];
    const compactedPlan = await planContext(compactedMessages.slice(0, 2), {
      previous: null,
      maxContextTokens: 128_000,
      isCold: () => false,
    });
    const localSentState: SentPrefixState = {
      ...compactedPlan.nextSentState,
      tools: offeredTools,
      providerId: 'p-mock',
      model: 'mock-model',
    };

    const { user, conv, deps, prefixStore, plannedInputs, setSentSpy } = makeRealPlannerWrapUpHarness({
      initialSentState: parentSentState,
    });

    const prefixCacheKey = `${conv.id}:${conv.id}:chat`;
    await runMaxStepsWrapUp(deps as never, {
      prefixCacheKey,
      localSentState,
      skipPrefixCommit: true,
      preservedTools: offeredTools,
      speaker: conv,
      conversation: conv,
      userId: user.id,
      requestId: 'req-w22-compact',
      messages: [...compactedMessages],
      signal: new AbortController().signal,
      streamingRepliesEnabled: false,
      scenario: 'automation' as never,
      routeSnapshot: deps.router.snapshotRoute(conv.id, 'automation' as never),
      maxSteps: 2,
      isHiddenTurn: true,
      isSilenceAllowedTurn: true,
    });

    expect(plannedInputs[0]!.previous).toBe(localSentState);
    expect(setSentSpy).not.toHaveBeenCalled();
    expect(prefixStore.get(prefixCacheKey)).toBe(parentSentState);
    expect(prefixStore.get(prefixCacheKey)!.messages).toEqual(parentMessages);
    expect(prefixStore.get(prefixCacheKey)!.tools).toEqual(offeredTools);
  });

  it('end-to-end runTurnSteps hitting ROKBOT_MAX_STEPS preserves tools on chat, slices ephemeralTailHash on shared-prefix automation, and skips commit on turnLocalCompacted', async () => {
    process.env.ROKBOT_MAX_STEPS = '2';
    const dir = makeTempDir('w22-e2e-');
    const server = createHostServer({
      dataDir: dir,
      port: 0,
      forceDemoLlm: true,
      boxMode: 'host',
      hostBoxWorkspaceDir: path.join(dir, 'workspace'),
    });
    servers.push(server);
    const { id: userId } = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    server.db.setHostSettings(userId, 'admin', { localToolPermission: 'always' });
    const candidate = server.router.resolveCandidates('main')[0]!;

    // 1. Normal chat turn hitting maxSteps (2 tool steps + 1 wrap-up step)
    const chatOutboundTools: number[] = [];
    let callIdx = 0;
    const streamSpy = vi.spyOn(server.router, 'streamWithFallback').mockImplementation(async function* (_botId, req) {
      chatOutboundTools.push(req.tools?.length ?? 0);
      callIdx += 1;
      if (callIdx <= 2) {
        yield {
          candidate,
          event: {
            type: 'tool-call',
            call: { id: `chat-tc-${callIdx}`, name: 'ListNotes', arguments: {} },
          },
        } as const;
      } else {
        yield { candidate, event: { type: 'text', delta: 'Chat wrap-up done.' } } as const;
      }
      yield { candidate, event: { type: 'done', stopReason: 'stop' } } as const;
    });

    server.kernel.sendPrompt({ agentId: 'main', userId, prompt: 'First chat turn', clientNonce: 'w22-chat' });
    await server.kernel.drainAgent('main');

    expect(chatOutboundTools).toHaveLength(3);
    expect(chatOutboundTools[0]).toBeGreaterThan(0);
    expect(chatOutboundTools[1]).toBeGreaterThan(0);
    expect(chatOutboundTools[2]).toBe(0); // outbound wrap-up request has tools: []

    const sentMap = (server.kernel as unknown as { sentPrefixStates: Map<string, SentPrefixState> }).sentPrefixStates;
    const afterChatState = sentMap.get('main:main:chat')!;
    expect(afterChatState).toBeDefined();
    expect(afterChatState.tools?.length).toBeGreaterThan(0);
    const chatToolsCount = afterChatState.tools!.length;

    // 2. Shared-prefix automation turn hitting maxSteps: parent prefix stops before ephemeral prompt and keeps tools
    streamSpy.mockReset();
    const autoCalls: Array<{ toolsLen: number; messages: ChatMessage[] }> = [];
    let autoIdx = 0;
    streamSpy.mockImplementation(async function* (_botId, req) {
      autoCalls.push({ toolsLen: req.tools?.length ?? 0, messages: req.messages });
      autoIdx += 1;
      if (autoIdx <= 2) {
        yield {
          candidate,
          event: {
            type: 'tool-call',
            call: { id: `auto-tc-${autoIdx}`, name: 'ListNotes', arguments: {} },
          },
        } as const;
      } else {
        yield { candidate, event: { type: 'text', delta: 'Automation wrap-up.' } } as const;
      }
      yield { candidate, event: { type: 'done', stopReason: 'stop' } } as const;
    });

    await server.kernel.executeTurn('main', userId, 'ignored', undefined, {
      role: 'automation',
      hiddenPrompt: 'Ephemeral automation prompt W22A',
    });

    expect(autoCalls).toHaveLength(3);
    expect(autoCalls[2]!.toolsLen).toBe(0);
    const afterAutoState = sentMap.get('main:main:chat')!;
    expect(afterAutoState).toBeDefined();
    expect(afterAutoState.tools?.length).toBe(chatToolsCount);
    expect(
      afterAutoState.messages.some(
        (m) => typeof m.content === 'string' && m.content.includes('Ephemeral automation prompt W22A'),
      ),
    ).toBe(false);

    // 3. Turn-local compacted hidden automation turn hitting maxSteps: parent sentPrefixState stays identical
    const snapshotBeforeCompact = sentMap.get('main:main:chat')!;
    streamSpy.mockReset();
    let compactIdx = 0;
    streamSpy.mockImplementation(async function* () {
      compactIdx += 1;
      if (compactIdx === 1) {
        throw new ProviderError('prompt is too long', 400, false, candidate.providerId, {
          code: 'context_length_exceeded',
        });
      }
      if (compactIdx <= 3) {
        yield {
          candidate,
          event: {
            type: 'tool-call',
            call: { id: `cmp-tc-${compactIdx}`, name: 'ListNotes', arguments: {} },
          },
        } as const;
      } else {
        yield { candidate, event: { type: 'text', delta: 'Compacted wrap-up.' } } as const;
      }
      yield { candidate, event: { type: 'done', stopReason: 'stop' } } as const;
    });

    await server.kernel.executeTurn('main', userId, 'ignored', undefined, {
      role: 'automation',
      hiddenPrompt: 'Overflowing automation prompt W22A',
    });

    expect(compactIdx).toBe(4);
    expect(sentMap.get('main:main:chat')).toBe(snapshotBeforeCompact);
  });
});

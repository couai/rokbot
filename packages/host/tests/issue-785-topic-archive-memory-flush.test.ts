import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventBus } from '../src/events/bus.js';
import { HybridMemoryEngine, MemoryExtractionController } from '../src/kernel/engine/index.js';
import { createHostServer } from '../src/server/app.js';
import { HostDatabase } from '../src/storage/db.js';

describe('Issue #785: flush unextracted memories from outgoing topic_epoch on startFreshConversation', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  function createTempController(streamMemoryLlmFn: (p: { userPrompt: string }) => Promise<string | null>) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-issue785-'));
    const db = new HostDatabase(tmpDir);
    const now = Date.now();
    const user = {
      id: 'user-1',
      username: 'admin',
      displayName: 'Admin',
      role: 'admin' as const,
      passwordHash: 'hash',
      avatarDataUrl: null,
      createdAtMs: now,
      updatedAtMs: now,
    };
    db.insertUser(user);
    const agent = {
      id: 'agent-1',
      ownerUserId: user.id,
      name: 'PianoBot',
      title: 'Test',
      description: '',
      role: 'assistant',
      avatarPath: null,
      avatarVersion: 1,
      avatarShape: 'circle',
      avatarColor: '#000',
      isActive: true,
      isRunning: false,
      isComposingMessage: false,
      hasUnread: false,
      unreadCount: 0,
      lastViewedAtMs: 0,
      lastActivityAtMs: 0,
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
    db.insertAgent(agent);
    db.saveMemoryConfig({
      enabled: true,
      minNewTurns: 3,
      idleSeconds: 90,
      preCompactionFlush: false,
    });

    const bus = new EventBus(db);
    const memoryEngine = new HybridMemoryEngine(db);
    const ctrl = new MemoryExtractionController({
      db,
      bus,
      memoryEngine,
      getVaultPlaintexts: () => [],
      isDemoLlmMode: () => false,
      streamMemoryLlmFn: streamMemoryLlmFn as never,
    });

    cleanups.push(() => {
      ctrl.stop();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    return { db, user, agent, ctrl };
  }

  it('Repro A: flushes < minNewTurns unextracted messages from archived epoch 0 into memory_items', async () => {
    const prompts: string[] = [];
    const { db, agent, ctrl } = createTempController(async ({ userPrompt }) => {
      prompts.push(userPrompt);
      return JSON.stringify({
        operations: [
          { op: 'ADD', scope: 'agent', category: 'fact', content: '用户最近在学钢琴，使用雅马哈 P-125' },
          { op: 'ADD', scope: 'user', category: 'profile', content: '用户老婆叫林晓，职业是 UI 设计' },
        ],
      });
    });

    const m1 = db.appendTranscriptEntry(agent.id, {
      kind: 'message',
      id: 'ep0-u1',
      role: 'user',
      content: '我最近在学钢琴，用的是雅马哈 P-125，每周三晚上上课。',
      timestampMs: Date.now(),
    });
    ctrl.noteTurnCompleted({ agentId: agent.id, userId: 'user-1', userText: '我最近在学钢琴' });
    const m2 = db.appendTranscriptEntry(agent.id, {
      kind: 'message',
      id: 'ep0-u2',
      role: 'user',
      content: '顺便说一下我老婆叫林晓，她是做UI设计的。',
      timestampMs: Date.now() + 1000,
    });
    ctrl.noteTurnCompleted({ agentId: agent.id, userId: 'user-1', userText: '顺便说一下我老婆叫林晓' });

    const archived = db.archiveTranscriptTopic(agent.id);
    expect(archived.archived).toBe(true);
    expect(archived.previousEpoch).toBe(0);
    expect(archived.topicEpoch).toBe(1);

    const res = await ctrl.flushArchivedTopic(agent.id, archived.previousEpoch);
    expect(res).toMatchObject({ ok: true, added: 2 });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('雅马哈 P-125');
    expect(prompts[0]).toContain('林晓');

    const agentItems = db.listMemoryItems({ owners: [{ scope: 'agent', ownerId: agent.id }], status: 'active' });
    const userItems = db.listMemoryItems({ owners: [{ scope: 'user', ownerId: 'user-1' }], status: 'active' });
    expect(agentItems.some((i) => i.content.includes('雅马哈 P-125'))).toBe(true);
    expect(userItems.some((i) => i.content.includes('林晓'))).toBe(true);
    expect(db.getMemoryExtractionCursor(agent.id).lastExtractedSeq).toBeGreaterThanOrEqual(m2.seq!);
    expect(m1.seq).toBeLessThan(m2.seq!);
  });

  it('Repro B: cancels pending debounce timer and extracts epoch 0 immediately on flushArchivedTopic', async () => {
    vi.useFakeTimers();
    const llmSpy = vi.fn(async () =>
      JSON.stringify({
        operations: [{ op: 'ADD', scope: 'agent', category: 'project', content: '正在搭建新的记忆流水线' }],
      }),
    );
    const { db, agent, ctrl } = createTempController(llmSpy);

    for (let i = 1; i <= 3; i++) {
      db.appendTranscriptEntry(agent.id, {
        kind: 'message',
        id: `ep0-t${i}`,
        role: 'user',
        content: `第 ${i} 轮讨论：正在搭建新的记忆流水线，需要保证话题切换不丢失内容。`,
        timestampMs: Date.now() + i * 1000,
      });
      ctrl.noteTurnCompleted({
        agentId: agent.id,
        userId: 'user-1',
        userText: `第 ${i} 轮讨论`,
      });
    }

    const internal = ctrl as unknown as {
      debounceTimers: Map<string, ReturnType<typeof setTimeout>>;
      turnsSinceExtract: Map<string, number>;
    };
    expect(internal.debounceTimers.has(agent.id)).toBe(true);
    expect(internal.turnsSinceExtract.get(agent.id)).toBe(3);

    const archived = db.archiveTranscriptTopic(agent.id);
    const res = await ctrl.flushArchivedTopic(agent.id, archived.previousEpoch);
    expect(res).toMatchObject({ ok: true, added: 1 });
    expect(internal.debounceTimers.has(agent.id)).toBe(false);
    expect(internal.turnsSinceExtract.get(agent.id)).toBe(0);
    expect(llmSpy).toHaveBeenCalledTimes(1);

    // Advancing past idleSeconds must NOT trigger a second stale extraction from the old timer
    await vi.advanceTimersByTimeAsync(120_000);
    expect(llmSpy).toHaveBeenCalledTimes(1);
  });

  it('respects learnEnabled=false and never regresses lastExtractedSeq behind a newer epoch cursor', async () => {
    const llmSpy = vi.fn(async () =>
      JSON.stringify({
        operations: [{ op: 'ADD', scope: 'agent', category: 'fact', content: 'should not be extracted' }],
      }),
    );
    const { db, agent, ctrl } = createTempController(llmSpy);

    db.appendTranscriptEntry(agent.id, {
      kind: 'message',
      id: 'ep0-optout',
      role: 'user',
      content: '这是一条不应该被提取的对话记录，因为已经关闭自动学习。',
      timestampMs: Date.now(),
    });
    db.setAgentMemoryPolicy(agent.id, { learnEnabled: false });

    const archived = db.archiveTranscriptTopic(agent.id);
    const skipped = await ctrl.flushArchivedTopic(agent.id, archived.previousEpoch);
    expect(skipped).toBeUndefined();
    expect(llmSpy).not.toHaveBeenCalled();

    // Monotonic cursor check: re-enable learning, set cursor ahead of epoch 0, ensure it never moves backwards
    db.setAgentMemoryPolicy(agent.id, { learnEnabled: true });
    db.upsertMemoryExtractionCursor(agent.id, { lastExtractedSeq: 999 });
    await ctrl.extractIncrementalForAgent(agent.id, { force: true, topicEpoch: archived.previousEpoch });
    expect(db.getMemoryExtractionCursor(agent.id).lastExtractedSeq).toBe(999);
    expect(llmSpy).not.toHaveBeenCalled();
  });

  it('end-to-end startFreshConversation RPC returns immediately and asynchronously flushes epoch 0 memories', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-issue785-rpc-'));
    const server = createHostServer({
      dataDir: tmpDir,
      port: 0,
      forceDemoLlm: true,
    });
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    server.db.setHostSettings(admin.id, 'admin', { userTimeZone: 'Asia/Shanghai' });
    await server.start(false);
    const { token } = server.auth.pair(
      {
        deviceName: 'TestClient',
        platform: 'desktop',
        clientDeviceId: 'test-785',
        password: 'password123',
      },
      server.url,
    );
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    server.db.saveMemoryConfig({ enabled: true, minNewTurns: 3, idleSeconds: 90 });
    server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'rpc-ep0-u1',
      role: 'user',
      content: '我每周三晚上去学雅马哈 P-125 钢琴课。',
      timestampMs: Date.now(),
    });

    let resolveLlm!: (val: string) => void;
    const llmStarted = new Promise<void>((resolve) => {
      const deps = (server.kernel.memoryExtractor as unknown as {
        deps: {
          isDemoLlmMode: () => boolean;
          streamMemoryLlmFn: (p: { userPrompt: string }) => Promise<string | null>;
        };
      }).deps;
      deps.isDemoLlmMode = () => false;
      deps.streamMemoryLlmFn = ({ userPrompt }) => {
        expect(userPrompt).toContain('雅马哈 P-125');
        resolve();
        return new Promise<string>((r) => {
          resolveLlm = r;
        });
      };
    });

    const rpcRes = await fetch(`${server.url}/api/startFreshConversation`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ id: 'main' }),
    });
    expect(rpcRes.status).toBe(200);
    const body = (await rpcRes.json()) as { ok: boolean; archived: boolean; topicEpoch: number; previousEpoch: number };
    expect(body).toMatchObject({ ok: true, archived: true, topicEpoch: 1, previousEpoch: 0 });

    // Background flush started while RPC already returned
    await llmStarted;
    resolveLlm(
      JSON.stringify({
        operations: [{ op: 'ADD', scope: 'agent', category: 'fact', content: '每周三晚上学雅马哈 P-125 钢琴' }],
      }),
    );

    await vi.waitFor(() => {
      const items = server.db.listMemoryItems({ owners: [{ scope: 'agent', ownerId: 'main' }], status: 'active' });
      expect(items.some((i) => i.content.includes('雅马哈 P-125'))).toBe(true);
    });
  });
});

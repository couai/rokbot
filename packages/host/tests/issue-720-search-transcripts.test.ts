import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CORE_ALWAYS_ON_TOOLS, getToolHints } from '../src/kernel/engine/index.js';
import type { ChatMessage } from '../src/kernel/providers/types.js';
import { CORE_KERNEL_TOOL_SPECS } from '../src/kernel/tools/specs-core.js';
import { registerBuiltinToolHints } from '../src/kernel/tools/specs.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

describe('Issue #720: enhanced search_transcripts for compacted long-session recall', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setupHost(userTimeZone = 'Asia/Shanghai') {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-issue720-'));
    const server: HostServer = createHostServer({
      dataDir: tmpDir,
      port: 0,
      forceDemoLlm: true,
    });
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    server.db.setHostSettings(admin.id, 'admin', { userTimeZone });
    await server.start(false);
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const speaker = server.db.getAgentRecord('main')!;
    const buildHistory = (
      server.kernel as unknown as {
        buildChatHistory: (
          id: string,
          ag: typeof speaker,
          opts?: Record<string, unknown>,
        ) => ChatMessage[];
      }
    ).buildChatHistory.bind(server.kernel);

    return { server, speaker, adminUserId: admin.id, buildHistory };
  }

  it('places search_transcripts beside RecallMemory in CORE_KERNEL_TOOL_SPECS with keep pruning policy', () => {
    const recallIdx = CORE_KERNEL_TOOL_SPECS.findIndex((s) => s.name === 'RecallMemory');
    const searchIdx = CORE_KERNEL_TOOL_SPECS.findIndex((s) => s.name === 'search_transcripts');
    expect(recallIdx).toBeGreaterThanOrEqual(0);
    expect(searchIdx).toBe(recallIdx + 1);

    const spec = CORE_KERNEL_TOOL_SPECS[searchIdx]!;
    expect(spec.readOnlyHint).toBe(true);
    expect(spec.promptReferenceGroup).toBe('Past chat');
    expect(spec.parameters).toMatchObject({
      properties: {
        query: { type: 'string' },
        agentId: { type: 'string' },
        limit: { type: 'number' },
        beforeSeq: { type: 'number' },
      },
      required: ['query'],
    });
    expect(CORE_ALWAYS_ON_TOOLS.has('search_transcripts')).toBe(true);
    registerBuiltinToolHints();
    expect(getToolHints('search_transcripts')).toMatchObject({ pruningPolicy: 'keep' });
  });

  it('adds search_transcripts hint to compaction summaries only when the tool is permitted', async () => {
    const { server, speaker, adminUserId, buildHistory } = await setupHost('Asia/Shanghai');
    const ts = Date.parse('2026-12-28T10:15:00+08:00');
    const oldEntry = server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'u-pre-cmp',
      role: 'user',
      content: 'Plan B uses canary rollout at 5% traffic.',
      timestampMs: ts - 60_000,
    });
    server.db.appendTranscriptEntry('main', {
      kind: 'context-compaction',
      id: 'cmp-normal',
      isSummary: true,
      summary: 'Discussed Plan A and Plan B.',
      compactedThroughSeq: oldEntry.seq,
      timestampMs: ts,
    });

    const normalMsgs = buildHistory('main', speaker, {
      role: 'parent',
      userId: adminUserId,
      includeUserTimestamps: true,
    });
    expect(normalMsgs[1]!.role).toBe('system');
    expect(normalMsgs[1]!.content).toContain('Prior conversation summary (as of ');
    expect(normalMsgs[1]!.content).toContain('Earlier turns before this summary are searchable via `search_transcripts`.');
    expect(normalMsgs[1]!.content).toContain('Discussed Plan A and Plan B.');

    // Inline overflow summary preserves the exact retry/handoff prefix without mutating it.
    server.db.appendTranscriptEntry('main', {
      kind: 'context-compaction',
      id: 'cmp-inline',
      isSummary: true,
      inlineSummary: true,
      summary: 'Overflow handoff summary.',
      compactedThroughSeq: oldEntry.seq,
      timestampMs: ts + 1000,
    });
    const inlineMsgs = buildHistory('main', speaker, {
      role: 'parent',
      userId: adminUserId,
      includeUserTimestamps: true,
    });
    expect(inlineMsgs[1]!.role).toBe('user');
    expect(inlineMsgs[1]!.content).toBe('[Conversation summary of earlier turns]\nOverflow handoff summary.');

    // When search_transcripts is denied for the bot, omit the hint.
    server.connectors.setBotToolPermissions('main', {
      defaultLevel: 'allow',
      tools: { search_transcripts: 'deny' },
    });
    server.kernel.tools.invalidateToolLookup('main');
    const deniedMsgs = buildHistory('main', speaker, {
      role: 'parent',
      userId: adminUserId,
      includeUserTimestamps: true,
    });
    expect(deniedMsgs[1]!.content).not.toContain('search_transcripts');
  });

  it('defaults to current conversation (and group room), supports scope="all" & agentId, and formats compact paginated text', async () => {
    const { server, adminUserId } = await setupHost('Asia/Shanghai');
    const baseTs = Date.parse('2026-12-20T14:00:00+08:00');

    // Create a peer bot and a group room owned by admin.
    const createPeer = await server.kernel.tools.execute('main', adminUserId, 'CreateAgent', {
      name: 'PeerBot',
      kickstart: false,
    });
    expect(createPeer.isError).toBeFalsy();
    const peerId = (createPeer.output as { agent: { id: string } }).agent.id;

    const createRoom = await server.kernel.tools.execute('main', adminUserId, 'CreateGroupChat', {
      name: 'LaunchRoom',
      memberAgentIds: ['main', peerId],
    });
    expect(createRoom.isError).toBeFalsy();
    const roomId = (createRoom.output as { group: { id: string } }).group.id;

    // Populate main bot with 4 entries (CJK + ASCII) and compact the first 3.
    const e1 = server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'm-1',
      role: 'user',
      content: '方案B 第1步：先发布到 5% 灰度环境。',
      timestampMs: baseTs,
    });
    const e2 = server.db.appendTranscriptEntry('main', {
      kind: 'send-message',
      id: 'm-2',
      message: { type: 'text', content: '方案B 第2步：观察错误率 15 分钟后再放量。' },
      timestampMs: baseTs + 60_000,
    });
    const e3 = server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'm-3',
      role: 'user',
      content: '方案B 第3步：全量切换并在监控群通知。',
      timestampMs: baseTs + 120_000,
    });
    server.db.appendTranscriptEntry('main', {
      kind: 'context-compaction',
      id: 'cmp-main',
      isSummary: true,
      summary: 'Earlier discussion about 方案B.',
      compactedThroughSeq: e3.seq,
      timestampMs: baseTs + 180_000,
    });
    server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'm-4',
      role: 'user',
      content: '今天继续推进。',
      timestampMs: baseTs + 240_000,
    });

    // Populate peer-bot and room-1 with distinct tokens.
    server.db.appendTranscriptEntry(peerId, {
      kind: 'message',
      id: 'p-1',
      role: 'user',
      content: 'PeerBot only discussion: 方案B PEER_SECRET_TOKEN_77.',
      timestampMs: baseTs + 300_000,
    });
    server.db.appendTranscriptEntry(roomId, {
      kind: 'message',
      id: 'r-1',
      role: 'user',
      content: 'Group room decision: ROOM_CANARY_TOKEN_88.',
      timestampMs: baseTs + 360_000,
    });

    // 1. Default 1:1 search hits compacted turns in main and excludes peer-bot & room-1.
    const page1Res = await server.kernel.tools.execute('main', adminUserId, 'search_transcripts', {
      query: '方案B',
      limit: 2,
    });
    expect(page1Res.isError).toBeFalsy();
    expect(typeof page1Res.output).toBe('string');
    const page1 = String(page1Res.output);
    expect(page1).toContain(`[seq=${e3.seq}, 2026-12-20 (Sunday), 14:02:00, user]`);
    expect(page1).toContain(`[seq=${e2.seq}, 2026-12-20 (Sunday), 14:01:00, assistant]`);
    expect(page1).not.toContain('PEER_SECRET_TOKEN_77');
    expect(page1).toContain(`beforeSeq=${e2.seq}`);

    // 2. Paginate older compacted turn with beforeSeq.
    const page2Res = await server.kernel.tools.execute('main', adminUserId, 'search_transcripts', {
      query: '方案B',
      limit: 2,
      beforeSeq: e2.seq,
    });
    expect(page2Res.isError).toBeFalsy();
    const page2 = String(page2Res.output);
    expect(page2).toContain(`[seq=${e1.seq}, 2026-12-20 (Sunday), 14:00:00, user]`);
    expect(page2).not.toContain(`seq=${e2.seq}`);
    expect(page2).not.toContain('More earlier matches available');

    // 3. agentId="*" (and scope="all") searches across all owned bots and includes bot label.
    const allRes = await server.kernel.tools.execute('main', adminUserId, 'search_transcripts', {
      query: '方案B',
      agentId: '*',
      limit: 10,
    });
    expect(allRes.isError).toBeFalsy();
    const allOut = String(allRes.output);
    expect(allOut).toContain('PEER_SECRET_TOKEN_77');
    expect(allOut).toContain(`bot=PeerBot (${peerId})`);

    const allScopeRes = await server.kernel.tools.execute('main', adminUserId, 'search_transcripts', {
      query: '方案B',
      scope: 'all',
      limit: 10,
    });
    expect(allScopeRes.isError).toBeFalsy();
    expect(String(allScopeRes.output)).toContain('PEER_SECRET_TOKEN_77');

    // 4. Explicit agentId targets that bot even from main.
    const explicitPeer = await server.kernel.tools.execute('main', adminUserId, 'search_transcripts', {
      query: 'PEER_SECRET_TOKEN_77',
      agentId: peerId,
    });
    expect(explicitPeer.isError).toBeFalsy();
    expect(String(explicitPeer.output)).toContain('PEER_SECRET_TOKEN_77');

    // 5. Group chat turn defaults convId to room rather than speaker's private 1:1 transcript.
    const groupRoomRes = await server.kernel.tools.execute(
      'main',
      adminUserId,
      'search_transcripts',
      { query: 'ROOM_CANARY_TOKEN_88' },
      { conversationAgentId: roomId },
    );
    expect(groupRoomRes.isError).toBeFalsy();
    expect(String(groupRoomRes.output)).toContain('ROOM_CANARY_TOKEN_88');

    const groupNoLeakPrivate = await server.kernel.tools.execute(
      'main',
      adminUserId,
      'search_transcripts',
      { query: '方案B' },
      { conversationAgentId: roomId },
    );
    expect(groupNoLeakPrivate.isError).toBeFalsy();
    expect(String(groupNoLeakPrivate.output)).toContain('No matching transcripts');

    // 6. Empty query returns a validation error.
    const emptyRes = await server.kernel.tools.execute('main', adminUserId, 'search_transcripts', {
      query: '   ',
    });
    expect(emptyRes.isError).toBe(true);
  });
});

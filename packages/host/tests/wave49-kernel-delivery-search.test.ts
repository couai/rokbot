import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  loadActiveTranscriptWindow,
  reorderUnsteeredMidTurnEntries,
  type ChatHistory,
} from '../src/kernel/chat-history.js';
import type { ToolCall } from '../src/kernel/providers/types.js';
import { TurnDelivery } from '../src/kernel/turn-delivery.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { HostDatabase } from '../src/storage/db.js';
import { SearchIndex } from '../src/storage/search.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function makeToolCall(name: string, id = `tc-${name}`, args: Record<string, unknown> = {}): ToolCall {
  return { id, name, arguments: args };
}

function makeTempDir(prefix = 'rokbot-wave49-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

describe('Wave 49-H1: kernel chat-history, turn-delivery, and search fixes', () => {
  describe('1. P0 reorderUnsteeredMidTurnEntries orphaned turn-ended without targetUserSeq', () => {
    it('does not create an unbounded capture span when turn-started is missing and targetUserSeq is absent', () => {
      const entries: TolerantTranscriptEntry[] = [
        { kind: 'message', id: 'u-old-1', role: 'user', content: 'Earlier user turn', seq: 10, timestampMs: 10 },
        { kind: 'send-message', id: 'sm-old-1', message: { type: 'text', content: 'Earlier reply' }, seq: 11, timestampMs: 11 },
        { kind: 'message', id: 'u-old-2', role: 'user', content: 'Second earlier user turn', seq: 12, timestampMs: 12 },
        { kind: 'tool-call', id: 'tc-cut', toolCallId: 'c-cut', name: 'ListNotes', status: 'done', requestId: 'req-cut', seq: 15, timestampMs: 15 },
        { kind: 'tool-result', id: 'tr-cut', toolCallId: 'c-cut', isError: false, output: { ok: true }, requestId: 'req-cut', seq: 16, timestampMs: 16 },
        { kind: 'send-message', id: 'sm-cut', message: { type: 'text', content: 'Cut turn reply' }, requestId: 'req-cut', seq: 17, timestampMs: 17 },
      ];
      // Simulate window stepping / compaction cutting off turn-started (seq 14) while turn-ended (seq 18) remains without targetUserSeq
      const markers = [
        { seq: 18, kind: 'turn-ended' as const, requestId: 'req-cut', steeredEntryIds: [] },
      ];

      const reordered = reorderUnsteeredMidTurnEntries(entries, markers);
      expect(reordered.map((e) => e.id)).toEqual([
        'u-old-1',
        'sm-old-1',
        'u-old-2',
        'tc-cut',
        'tr-cut',
        'sm-cut',
      ]);
    });

    it('bounds orphaned turn-ended cleanly when targetUserSeq IS present and handles out-of-order turn-started', () => {
      const entries: TolerantTranscriptEntry[] = [
        { kind: 'message', id: 'u-before', role: 'user', content: 'Before cut turn', seq: 5, timestampMs: 5 },
        { kind: 'send-message', id: 'sm-before', message: { type: 'text', content: 'Before reply' }, seq: 6, timestampMs: 6 },
        { kind: 'message', id: 'u-target', role: 'user', content: 'Target turn prompt', seq: 10, timestampMs: 10 },
        { kind: 'message', id: 'u-mid', role: 'user', content: 'Mid-turn unsteered message', seq: 14, timestampMs: 14 },
        { kind: 'send-message', id: 'sm-target', message: { type: 'text', content: 'Target reply' }, requestId: 'req-t', seq: 16, timestampMs: 16 },
      ];
      const markersWithTarget = [
        { seq: 18, kind: 'turn-ended' as const, requestId: 'req-t', targetUserSeq: 10, steeredEntryIds: [] },
      ];
      const reorderedTarget = reorderUnsteeredMidTurnEntries(entries, markersWithTarget);
      // u-before (seq 5 < 10) stays in place; u-mid (10 < 14 < 18) moves after sm-target
      expect(reorderedTarget.map((e) => e.id)).toEqual([
        'u-before',
        'sm-before',
        'u-target',
        'sm-target',
        'u-mid',
      ]);

      // Out-of-order turn-ended (no targetUserSeq) followed by turn-started still bounds from turn-started.seq
      const outOfOrderMarkers = [
        { seq: 18, kind: 'turn-ended' as const, requestId: 'req-t', steeredEntryIds: [] },
        { seq: 11, kind: 'turn-started' as const, requestId: 'req-t', steeredEntryIds: [] },
      ];
      const reorderedOop = reorderUnsteeredMidTurnEntries(entries, outOfOrderMarkers);
      expect(reorderedOop.map((e) => e.id)).toEqual([
        'u-before',
        'sm-before',
        'u-target',
        'sm-target',
        'u-mid',
      ]);
    });

    it('preserves chronological order in loadActiveTranscriptWindow when windowStepped slices off turn-started', () => {
      const dir = makeTempDir();
      const db = new HostDatabase(dir);
      const now = Date.now();
      db.db
        .prepare(
          "INSERT INTO users (id, username, display_name, password_hash, role, created_at_ms, updated_at_ms) VALUES ('u1', 'u1', 'User 1', 'hash', 'admin', ?, ?)",
        )
        .run(now, now);
      db.db
        .prepare(
          "INSERT INTO agents (id, name, owner_user_id, is_group, created_at_ms, updated_at_ms) VALUES ('main', 'Main', 'u1', 0, ?, ?)",
        )
        .run(now, now);
      cleanups.push(() => db.close());

      let ts = 1_700_000_000_000;
      db.appendTranscriptEntry('main', {
        kind: 'turn-started',
        id: 'ts-sliced',
        turnId: 'turn-sliced',
        requestId: 'req-sliced',
        steeredEntryIds: [],
        timestampMs: ts++,
      } as unknown as TolerantTranscriptEntry);
      // Fill >300 entries (contextWindowTokens=32_000 -> limit=300) so turn-started is outside the stepped window
      for (let i = 1; i <= 310; i++) {
        db.appendTranscriptEntry('main', {
          kind: 'message',
          id: `msg-${i}`,
          role: i % 2 === 1 ? 'user' : 'assistant',
          content: `Message ${i}`,
          timestampMs: ts++,
        });
      }
      db.appendTranscriptEntry('main', {
        kind: 'turn-ended',
        id: 'te-sliced',
        turnId: 'turn-sliced',
        requestId: 'req-sliced',
        status: 'completed',
        steeredEntryIds: [],
        timestampMs: ts++,
      } as unknown as TolerantTranscriptEntry);
      db.appendTranscriptEntry('main', {
        kind: 'message',
        id: 'msg-after',
        role: 'user',
        content: 'Follow-up after sliced turn',
        timestampMs: ts++,
      });

      const win = loadActiveTranscriptWindow(db, 'main', 32_000);
      expect(win.windowStepped).toBe(true);
      const ids = win.entries.map((e) => e.id);
      // None of the earlier user messages should be pulled to the end past msg-after!
      expect(ids[ids.length - 1]).toBe('msg-after');
      expect(ids.indexOf('msg-299')).toBeLessThan(ids.indexOf('msg-310'));
    });
  });

  describe('2. P1 buildWarmCompactionPrefix non-mutating on cold cache and assertLive', () => {
    it('does not insert prompt_baselines or runtime-context rows on cold cache while preserving pinned KV prefix', async () => {
      const dir = makeTempDir();
      const server: HostServer = createHostServer({
        dataDir: dir,
        port: 0,
        forceDemoLlm: false,
        fetchImpl: async () => new Response('offline', { status: 500 }),
      });
      cleanups.push(() => server.stop());
      const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
      server.router.updateConfig({
        version: 1,
        providers: [
          { id: 'p-main', name: 'Main', apiFormat: 'openai', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test' },
        ],
        profiles: [{ id: 'prof-main', name: 'Main', providerId: 'p-main', model: 'gpt-test' }],
        defaultRoute: { profileId: 'prof-main', effort: 'default', fallbacks: [] },
        botRoutes: {},
        botVoiceRoutes: {},
        scenarioRoutes: {},
      });

      server.db.appendTranscriptEntry('main', {
        kind: 'message',
        id: 'u-cold-1',
        role: 'user',
        content: 'Hello cold prefix',
        timestampMs: 1_700_000_000_100,
      });

      const history = (server.kernel as unknown as { history: ChatHistory }).history;
      const baselineKey = 'main:main:parent:chat';

      // (a) Cold cache + no prompt_baselines row yet: must NOT create prompt_baselines or runtime-context rows
      expect(server.db.getPromptBaseline(baselineKey)).toBeNull();
      const warmCold = history.buildWarmCompactionPrefix('main');
      expect(warmCold).toBeDefined();
      expect(warmCold!.messages.length).toBeGreaterThanOrEqual(2);
      expect(server.db.getPromptBaseline(baselineKey)).toBeNull();
      expect(
        server.db.getActiveTranscriptAfterSeq('main', 0, 100).some((e) => e.kind === 'runtime-context'),
      ).toBe(false);

      // (b) Establish baseline on a live turn (Asia/Shanghai), then simulate cold SentPrefixState + runtime drift (America/Toronto) + compaction
      server.db.setHostSettings(admin.id, 'admin', { userTimeZone: 'Asia/Shanghai' });
      const speaker = server.db.getAgentRecord('main')!;
      const liveMsgs1 = history.buildChatHistory('main', speaker, {
        role: 'parent',
        userId: admin.id,
        includeUserTimestamps: true,
        pinSystemBaseline: true,
      });
      const pinnedBaseline = server.db.getPromptBaseline(baselineKey)!;
      expect(pinnedBaseline).not.toBeNull();

      // Drift runtime context + add entries + clear in-memory pinned tails & SentPrefixState (cold cache)
      server.db.setHostSettings(admin.id, 'admin', { userTimeZone: 'America/Toronto' });
      server.db.mutateAgentTask('main', { op: 'create', key: 'warm-task', title: 'Warm Task', status: 'pending' });
      history.clearActivatedTools('main');

      const rctxBefore = server.db
        .getActiveTranscriptAfterSeq('main', 0, 200)
        .filter((e) => e.kind === 'runtime-context').length;

      const warmAfterDrift = history.buildWarmCompactionPrefix('main');
      expect(warmAfterDrift).toBeDefined();
      // KV prefix msgs[0] and msgs[1] still match the pinned baseline byte-for-byte
      expect(warmAfterDrift!.messages[0]).toEqual(liveMsgs1[0]);
      expect(warmAfterDrift!.messages[1]).toEqual(liveMsgs1[1]);
      // prompt_baselines row was NOT mutated and NO runtime-context entry was persisted!
      expect(server.db.getPromptBaseline(baselineKey)).toEqual(pinnedBaseline);
      const rctxAfter = server.db
        .getActiveTranscriptAfterSeq('main', 0, 200)
        .filter((e) => e.kind === 'runtime-context').length;
      expect(rctxAfter).toBe(rctxBefore);

      // (c) assertLive throws cleanly on cancelled/superseded turn without mutating state
      expect(() =>
        history.buildWarmCompactionPrefix('main', {
          assertLive: () => {
            throw new DOMException('Turn superseded', 'AbortError');
          },
        }),
      ).toThrow('Turn superseded');
      expect(server.db.getPromptBaseline(baselineKey)).toEqual(pinnedBaseline);
    });
  });

  describe('3. P1 SendVoiceNote suppressedSilent clears workAfterDelivery', () => {
    it.each(['SendVoiceNote', 'send_voice_note'] as const)(
      'clears workAfterDelivery when %s resolves with suppressedSilent: true so shouldEndTurn is true',
      (toolName) => {
        const delivery = new TurnDelivery({} as never, 'main', true);

        // Step 0: substantive tool work sets workAfterDelivery = true
        delivery.recordBatch(
          [makeToolCall('box_read_file', 'tc-read', { path: 'notes.md' })],
          {
            toolOutcomeOkById: new Map([['tc-read', true]]),
            toolOutcomeRawById: new Map([['tc-read', { ok: true }]]),
          },
          0,
        );
        expect(delivery.workAfterDelivery).toBe(true);
        expect(delivery.shouldEndTurn).toBe(false);

        // Step 1: SendVoiceNote suppressedSilent: true must clear workAfterDelivery alongside endAfterBatch
        delivery.recordBatch(
          [makeToolCall(toolName, 'tc-voice-silent', { text: 'duplicate hidden reply' })],
          {
            toolOutcomeOkById: new Map([['tc-voice-silent', true]]),
            toolOutcomeRawById: new Map([['tc-voice-silent', { ok: true, suppressedSilent: true, endTurn: true }]]),
          },
          1,
        );
        expect(delivery.workAfterDelivery).toBe(false);
        expect(delivery.shouldEndTurn).toBe(true);

        // Subsequent substantive work in a later batch resets shouldEndTurn back to false
        delivery.recordBatch(
          [makeToolCall('box_exec', 'tc-exec', { command: 'ls' })],
          {
            toolOutcomeOkById: new Map([['tc-exec', true]]),
            toolOutcomeRawById: new Map([['tc-exec', { ok: true }]]),
          },
          2,
        );
        expect(delivery.workAfterDelivery).toBe(true);
        expect(delivery.shouldEndTurn).toBe(false);
      },
    );
  });

  describe('4. P1 TurnDelivery.alreadyDelivered short substring collision', () => {
    it('does not collide on short substrings while preserving exact and substantial (>= 24 chars) deduplication', () => {
      const delivery = new TurnDelivery({} as never, 'main', false);
      const longProgress = 'I checked the logs and it looks ok so far, running the final verification suite now.';
      delivery.recordBatch(
        [makeToolCall('SendToUser', 'tc-prog', { content: longProgress })],
        {
          toolOutcomeOkById: new Map([['tc-prog', true]]),
          toolOutcomeRawById: new Map([['tc-prog', { ok: true }]]),
        },
        0,
      );

      // Tiny substrings inside an earlier progress update must NOT suppress the final reply
      expect(delivery.alreadyDelivered('ok')).toBe(false);
      expect(delivery.alreadyDelivered('so far')).toBe(false);
      expect(delivery.alreadyDelivered('verification suite')).toBe(false);

      // Exact match still deduplicates even when identical to the whole message
      expect(delivery.alreadyDelivered(longProgress)).toBe(true);

      // Substantial substring (>= 24 chars) still deduplicates
      expect(delivery.alreadyDelivered('running the final verification suite now.')).toBe(true);

      // Exact short SendToUser still deduplicates exact repeats
      const shortDelivery = new TurnDelivery({} as never, 'main', false);
      shortDelivery.recordBatch(
        [makeToolCall('SendToUser', 'tc-short', { content: 'ok' })],
        {
          toolOutcomeOkById: new Map([['tc-short', true]]),
          toolOutcomeRawById: new Map([['tc-short', { ok: true }]]),
        },
        0,
      );
      expect(shortDelivery.alreadyDelivered('ok')).toBe(true);
      expect(shortDelivery.alreadyDelivered('done')).toBe(false);
    });
  });

  describe('5. Perf SearchIndex.searchMessages caches hasAgentsTable', () => {
    it('avoids querying sqlite_master on every searchMessages call and lazily latches true if agents appears later', () => {
      const dir = makeTempDir();
      const db = new HostDatabase(dir);
      const now = Date.now();
      db.db
        .prepare(
          "INSERT INTO users (id, username, display_name, password_hash, role, created_at_ms, updated_at_ms) VALUES ('u1', 'u1', 'User 1', 'hash', 'admin', ?, ?)",
        )
        .run(now, now);
      db.db
        .prepare(
          "INSERT INTO agents (id, name, owner_user_id, is_group, created_at_ms, updated_at_ms) VALUES ('main', 'Main', 'u1', 0, ?, ?)",
        )
        .run(now, now);
      db.appendTranscriptEntry('main', {
        kind: 'message',
        id: 'm1',
        role: 'user',
        content: 'Alpha telemetry signal',
        timestampMs: now,
      });
      cleanups.push(() => db.close());

      const prepareSpy = vi.spyOn(db.db, 'prepare');
      for (let i = 0; i < 3; i++) {
        const res = db.search.searchMessages({
          agentNamesById: new Map([['main', 'Main']]),
          query: 'telemetry',
          limit: 10,
          cursorOffset: 0,
        });
        expect(res.matches).toHaveLength(1);
      }
      const masterCallsOnHostDb = prepareSpy.mock.calls.filter((c) =>
        String(c[0]).includes('sqlite_master'),
      );
      expect(masterCallsOnHostDb).toHaveLength(0);

      // Standalone DB without agents table initially -> lazily detects when created dynamically and latches true
      const rawDb = new Database(':memory:');
      cleanups.push(() => rawDb.close());
      rawDb.exec(`
        CREATE TABLE transcript_entries (
          agent_id TEXT NOT NULL,
          id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          kind TEXT NOT NULL,
          timestamp_ms INTEGER NOT NULL,
          topic_epoch INTEGER NOT NULL DEFAULT 0,
          branched INTEGER NOT NULL DEFAULT 0,
          payload_json TEXT NOT NULL
        );
      `);
      const standaloneSearch = new SearchIndex(rawDb);
      standaloneSearch.indexTranscriptEntry('bot1', {
        kind: 'message',
        id: 'e1',
        role: 'user',
        content: 'Quantum beacon ready',
        seq: 1,
        timestampMs: now,
      }, 0);

      const firstMiss = standaloneSearch.searchMessages({
        agentNamesById: new Map([['bot1', 'Bot 1']]),
        query: 'Quantum',
        limit: 10,
        cursorOffset: 0,
      });
      expect(firstMiss.matches).toHaveLength(1);

      // Create agents table dynamically and set current_topic_epoch = 1 so e1 (topic_epoch=0) is archived
      rawDb.exec('CREATE TABLE agents (id TEXT PRIMARY KEY, current_topic_epoch INTEGER NOT NULL DEFAULT 0)');
      rawDb.prepare("INSERT INTO agents (id, current_topic_epoch) VALUES ('bot1', 1)").run();

      const rawSpy = vi.spyOn(rawDb, 'prepare');
      const afterAgentsCreated = standaloneSearch.searchMessages({
        agentNamesById: new Map([['bot1', 'Bot 1']]),
        query: 'Quantum',
        limit: 10,
        cursorOffset: 0,
        includeArchived: true,
      });
      expect(afterAgentsCreated.matches).toHaveLength(1);
      expect(afterAgentsCreated.matches[0]!.archived).toBe(true);
      expect(rawSpy.mock.calls.filter((c) => String(c[0]).includes('sqlite_master'))).toHaveLength(1);

      rawSpy.mockClear();
      const latchedHit = standaloneSearch.searchMessages({
        agentNamesById: new Map([['bot1', 'Bot 1']]),
        query: 'Quantum',
        limit: 10,
        cursorOffset: 0,
        includeArchived: true,
      });
      expect(latchedHit.matches).toHaveLength(1);
      expect(latchedHit.matches[0]!.archived).toBe(true);
      // Once latched true, zero sqlite_master queries on subsequent calls
      expect(rawSpy.mock.calls.filter((c) => String(c[0]).includes('sqlite_master'))).toHaveLength(0);
    });
  });
});

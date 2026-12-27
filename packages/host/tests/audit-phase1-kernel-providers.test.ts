import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HostDatabase } from '../src/storage/db.js';
import { EventBus } from '../src/events/bus.js';
import { AutoCompactionController } from '../src/kernel/compaction.js';
import { ProactiveEngine } from '../src/kernel/proactive.js';
import { claudeTraits } from '../src/kernel/providers/model-policy.js';
import { rejectedOptionalParam } from '../src/kernel/providers/model-errors.js';
import { createProvider } from '../src/kernel/providers/index.js';
import type { StreamEvent } from '../src/kernel/providers/types.js';

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function makeTempDb(agentId?: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-audit-p1-'));
  const db = new HostDatabase(dir);
  const bus = new EventBus();
  if (agentId) {
    const now = Date.now();
    db.db
      .prepare("INSERT INTO users (id, username, display_name, password_hash, role, created_at_ms, updated_at_ms) VALUES ('u1', 'u1', 'User 1', 'hash', 'admin', ?, ?)")
      .run(now, now);
    db.db
      .prepare("INSERT INTO agents (id, name, owner_user_id, is_group, created_at_ms, updated_at_ms) VALUES (?, ?, 'u1', 0, ?, ?)")
      .run(agentId, agentId, now, now);
  }
  cleanups.push(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, db, bus };
}

function startSseServer(handler: http.RequestListener): Promise<{ baseUrl: string; getLastBody: () => Record<string, unknown> | null }> {
  let lastBody: Record<string, unknown> | null = null;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      try {
        lastBody = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
      } catch {
        lastBody = null;
      }
      handler(req, res);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
      resolve({ baseUrl: `http://127.0.0.1:${addr.port}`, getLastBody: () => lastBody });
    });
  });
}

describe('Phase 1 audit regressions: compaction, providers, model-policy, search', () => {
  it('persists compactedThroughSeq and retains the newest unbranched entries after compaction', () => {
    const { db, bus } = makeTempDb('bot-cmp');

    for (let i = 0; i < 24; i++) {
      db.appendTranscriptEntry('bot-cmp', {
        kind: 'message',
        id: `m-${i}`,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `entry-${i}`,
        timestampMs: 1_700_000_000_000 + i * 1000,
      });
    }

    const controller = new AutoCompactionController(db, bus);
    const res = controller.compactIfNeeded({
      agentId: 'bot-cmp',
      ownerUserId: 'u1',
      estimatedTokens: 200_000,
      summaryThresholdTokens: 100_000,
      keepRecentEntries: 8,
    });
    expect(res.compacted).toBe(true);

    const cmp = db.getLatestActiveCompaction('bot-cmp');
    expect(cmp).not.toBeNull();
    expect(typeof cmp!.compactedThroughSeq).toBe('number');
    expect(cmp!.compactedThroughSeq!).toBeLessThan(cmp!.seq);

    const activeAfter = db.getActiveTranscriptAfterSeq('bot-cmp', cmp!.compactedThroughSeq!, 200);
    expect(activeAfter.map((e) => e.id)).toEqual([
      'm-16',
      'm-17',
      'm-18',
      'm-19',
      'm-20',
      'm-21',
      'm-22',
      'm-23',
    ]);

    // Archived rows are not flagged `branched`: they stay visible in chat history and searchable,
    // and only the checkpoint's boundary keeps them out of the model's context (and out of the
    // next summary, which starts at that boundary).
    const archived = db.getTranscriptEntry('bot-cmp', 'm-0') as { branched?: boolean } | null;
    expect(archived?.branched).toBeUndefined();
    const window = db.getTranscriptWindowForDisplay('bot-cmp', undefined, 100).entries;
    expect(window.some((e) => e.id === 'm-0')).toBe(true);
  });

  it('recognizes dot-separated Claude model versions in claudeTraits', () => {
    expect(claudeTraits('anthropic/claude-sonnet-4.5').adaptive).toBe(false);
    expect(claudeTraits('anthropic/claude-sonnet-4.5').budget).toBe(true);
    expect(claudeTraits('claude-3.7-sonnet').budget).toBe(true);
    expect(claudeTraits('claude-4.5-sonnet').budget).toBe(true);
    expect(claudeTraits('claude-sonnet-4.6').adaptive).toBe(true);
  });

  it('does not falsely drop include or store on unrelated English 400 error text', () => {
    expect(
      rejectedOptionalParam(
        { status: 400, message: 'Please include a valid prompt in the request store.' },
        ['include', 'store'],
      ),
    ).toBeUndefined();
    expect(
      rejectedOptionalParam(
        { status: 400, message: 'Unknown parameter: "include"' },
        ['include', 'store'],
      ),
    ).toBe('include');
    expect(
      rejectedOptionalParam(
        { status: 400, param: 'store', message: 'not supported' },
        ['include', 'store'],
      ),
    ).toBe('store');
  });

  it('handles Gemini parallel tool calls without index and replays extra_content.google.thought_signature', async () => {
    const { baseUrl, getLastBody } = await startSseServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    id: 'call_a',
                    function: { name: 'alpha', arguments: '{"x":1}' },
                    extra_content: { google: { thought_signature: 'sig-a' } },
                  },
                  {
                    id: 'call_b',
                    function: { name: 'beta', arguments: '{"y":2}' },
                    extra_content: { google: { thought_signature: 'sig-b' } },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
        })}\n\n`,
      );
      res.end('data: [DONE]\n\n');
    });

    const provider = createProvider({
      id: 'gemini-compat',
      name: 'Gemini Compat',
      apiFormat: 'openai',
      baseUrl,
      apiKey: 'test',
    });

    const events: StreamEvent[] = [];
    for await (const ev of provider.stream({
      model: 'gemini-3-pro',
      messages: [
        { role: 'user', content: 'run both' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            {
              id: 'prev_1',
              name: 'prev_tool',
              arguments: { a: 1 },
              extraContent: { google: { thought_signature: 'sig-prev' } },
            },
          ],
        },
        { role: 'tool', toolCallId: 'prev_1', name: 'prev_tool', content: 'ok' },
      ],
    })) {
      events.push(ev);
    }

    const bodyMsgs = (getLastBody()?.messages ?? []) as Array<Record<string, unknown>>;
    const sentCalls = bodyMsgs[1]?.tool_calls as Array<Record<string, unknown>>;
    expect(sentCalls[0]?.extra_content).toEqual({ google: { thought_signature: 'sig-prev' } });

    const emittedCalls = events.filter((e) => e.type === 'tool-call');
    expect(emittedCalls).toHaveLength(2);
    expect(emittedCalls[0]).toEqual({
      type: 'tool-call',
      call: {
        id: 'call_a',
        name: 'alpha',
        arguments: { x: 1 },
        extraContent: { google: { thought_signature: 'sig-a' } },
      },
    });
    expect(emittedCalls[1]).toEqual({
      type: 'tool-call',
      call: {
        id: 'call_b',
        name: 'beta',
        arguments: { y: 2 },
        extraContent: { google: { thought_signature: 'sig-b' } },
      },
    });
  });

  it('prepends synthetic user message for assistant-first Anthropic history and skips empty text blocks', async () => {
    const { baseUrl, getLastBody } = await startSseServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        `event: message_start\ndata: ${JSON.stringify({
          type: 'message_start',
          message: {
            model: 'claude-sonnet-4-5',
            usage: { input_tokens: 100, cache_read_input_tokens: 900, cache_creation_input_tokens: 50, output_tokens: 0 },
          },
        })}\n\n`,
      );
      res.write(
        `event: message_delta\ndata: ${JSON.stringify({
          type: 'message_delta',
          delta: { stop_reason: 'end_turn' },
          usage: { output_tokens: 12 },
        })}\n\n`,
      );
      res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n');
    });

    const provider = createProvider({
      id: 'anth',
      name: 'Anthropic',
      apiFormat: 'anthropic',
      baseUrl,
      apiKey: 'sk-ant',
    });

    const events: StreamEvent[] = [];
    for await (const ev of provider.stream({
      model: 'claude-sonnet-4-5',
      promptCache: true,
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'assistant', content: 'Hello from onboarding!' },
        { role: 'assistant', content: '' },
        { role: 'user', content: 'Hi!' },
      ],
    })) {
      events.push(ev);
    }

    const body = getLastBody()!;
    const mapped = body.messages as Array<{ role: string; content: unknown }>;
    expect(mapped[0]?.role).toBe('user');
    expect(mapped[1]?.role).toBe('assistant');
    expect(mapped[2]?.role).toBe('user');

    const usageEv = events.find((e) => e.type === 'usage');
    expect(usageEv).toEqual({
      type: 'usage',
      usage: { input: 1050, output: 12, cacheRead: 900, cacheWrite: 50 },
    });
  });

  it('keeps CJK mid-string matches even when another row prefix-matches in FTS5 and removes deleted entries from search', () => {
    const { db } = makeTempDb('bot-s');

    db.appendTranscriptEntry('bot-s', {
      kind: 'message',
      id: 's1',
      role: 'assistant',
      content: '部署指南关于数据库迁移',
      timestampMs: 1_700_000_001_000,
    });
    db.appendTranscriptEntry('bot-s', {
      kind: 'message',
      id: 's2',
      role: 'assistant',
      content: '数据库迁移完成',
      timestampMs: 1_700_000_002_000,
    });

    const hits = db.search.searchMessages({
      agentNamesById: new Map([['bot-s', 'SearchBot']]),
      query: '数据库迁移',
      limit: 10,
      cursorOffset: 0,
      singleAgentId: 'bot-s',
    });
    expect(hits.matches.map((h) => h.entryId).sort()).toEqual(['s1', 's2']);

    db.deleteTranscriptEntries('bot-s', ['s1']);
    const afterDel = db.search.searchMessages({
      agentNamesById: new Map([['bot-s', 'SearchBot']]),
      query: '数据库迁移',
      limit: 10,
      cursorOffset: 0,
      singleAgentId: 'bot-s',
    });
    expect(afterDel.matches.map((h) => h.entryId)).toEqual(['s2']);
  });

  it('progressively backs off and dormants proactive outreach when a Bot receives no user replies, and resets on reply', async () => {
    const { db } = makeTempDb('bot-pro');
    const t0 = 1_700_000_000_000;
    const HOUR = 3_600_000;
    const DAY = 86_400_000;

    db.db
      .prepare(
        `INSERT INTO proactive_configs (agent_id, enabled, cooldown_minutes, max_daily_messages, quiet_hours_mode, last_sent_at_ms, updated_at_ms)
         VALUES ('bot-pro', 1, 60, 10, 'off', 0, ?)`,
      )
      .run(t0);
    db.appendTranscriptEntry('bot-pro', {
      kind: 'message',
      id: 'u-start',
      role: 'user',
      content: 'hi',
      timestampMs: t0,
    });

    const prompts: string[] = [];
    const engine = new ProactiveEngine(db);
    engine.setTriggerHandler(async (_aid, _uid, p) => {
      prompts.push(p);
    });

    // 1st wakeup succeeds
    expect(await engine.tick(t0 + 2 * HOUR)).toBe(1);
    expect(prompts[0]).not.toContain('ANTI-SPAM BACKOFF');

    // +90m: blocked by Tier 1 backoff (3x / min 4h)
    expect(await engine.tick(t0 + 3.5 * HOUR)).toBe(0);

    // +5h after 1st: Tier 1 allows 2nd wakeup with stronger silence-first warning
    expect(await engine.tick(t0 + 7 * HOUR)).toBe(1);
    expect(prompts[1]).toContain('ANTI-SPAM BACKOFF');

    // +10h after 2nd: blocked by Tier 2 backoff (8x / min 24h)
    expect(await engine.tick(t0 + 17 * HOUR)).toBe(0);

    // +25h after 2nd: 3rd wakeup triggers
    expect(await engine.tick(t0 + 32 * HOUR)).toBe(1);

    // +72h after 3rd: now dormant (unansweredCount === 3) -> skipped & deduplicated within 24h
    expect(await engine.tick(t0 + 104 * HOUR)).toBe(0);
    expect(await engine.tick(t0 + 105 * HOUR)).toBe(0);
    const hist1 = db.getJsonScope<Array<{ agentId?: string; decision?: string }>>('proactive_history:u1', []);
    expect(hist1.filter((h) => h.agentId === 'bot-pro' && h.decision === 'skipped_dormant')).toHaveLength(1);
    expect(engine.getBotDegradationState('bot-pro', 'u1', 60, 1, t0 + 105 * HOUR).tier).toBe('dormant');

    // User replies -> immediately resets to active tier
    db.appendTranscriptEntry('bot-pro', {
      kind: 'message',
      id: 'u-reply',
      role: 'user',
      content: 'thanks, I am back!',
      timestampMs: t0 + 106 * HOUR,
    });
    expect(engine.getBotDegradationState('bot-pro', 'u1', 60, 1, t0 + 106 * HOUR).tier).toBe('active');
    expect(await engine.tick(t0 + 108 * HOUR)).toBe(1);

    // Unused Bot idle >= 14 days with no open tasks -> dormant without sending even a single ping
    const { db: dbIdle } = makeTempDb('bot-idle');
    const idleStart = t0;
    dbIdle.db
      .prepare(
        `INSERT INTO proactive_configs (agent_id, enabled, cooldown_minutes, max_daily_messages, quiet_hours_mode, last_sent_at_ms, updated_at_ms)
         VALUES ('bot-idle', 1, 60, 10, 'off', 0, ?)`,
      )
      .run(idleStart);
    dbIdle.appendTranscriptEntry('bot-idle', {
      kind: 'message',
      id: 'u-old',
      role: 'user',
      content: 'hello',
      timestampMs: idleStart,
    });
    const idleEngine = new ProactiveEngine(dbIdle);
    idleEngine.setTriggerHandler(async () => {
      throw new Error('should not wake dormant unused bot');
    });
    expect(idleEngine.getBotDegradationState('bot-idle', 'u1', 60, 1, idleStart + 15 * DAY, false).tier).toBe('dormant');
    expect(await idleEngine.tick(idleStart + 15 * DAY)).toBe(0);
  });

  it('indexes proactive transcript lookups and resolves last user interaction across message/attachment/voice-call', () => {
    const { db } = makeTempDb('bot-idx');
    const indexes = (
      db.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'transcript_entries'")
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    expect(indexes).toContain('idx_transcript_agent_branched_kind_seq');

    const engine = new ProactiveEngine(db);
    expect(engine.getLastUserInteractionAtMs('bot-idx')).toBe(0);

    const t0 = 1_700_000_000_000;
    db.appendTranscriptEntry('bot-idx', {
      kind: 'message',
      id: 'm-user-1',
      role: 'user',
      content: 'first',
      timestampMs: t0 + 1000,
    });
    db.appendTranscriptEntry('bot-idx', {
      kind: 'message',
      id: 'm-asst-1',
      role: 'assistant',
      content: 'reply',
      timestampMs: t0 + 9000,
    });
    db.appendTranscriptEntry('bot-idx', {
      kind: 'message',
      id: 'm-user-branched',
      role: 'user',
      content: 'branched',
      branched: true,
      timestampMs: t0 + 8000,
    });
    expect(engine.getLastUserInteractionAtMs('bot-idx')).toBe(t0 + 1000);

    db.appendTranscriptEntry('bot-idx', {
      kind: 'user-attachment',
      id: 'att-1',
      timestampMs: t0 + 2500,
    } as any);
    expect(engine.getLastUserInteractionAtMs('bot-idx')).toBe(t0 + 2500);

    db.appendTranscriptEntry('bot-idx', {
      kind: 'voice-call',
      id: 'vc-1',
      timestampMs: t0 + 5000,
    } as any);
    expect(engine.getLastUserInteractionAtMs('bot-idx')).toBe(t0 + 5000);
  });
});

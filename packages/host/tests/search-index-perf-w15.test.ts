import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostDatabase } from '../src/storage/db.js';
import { SearchIndex } from '../src/storage/search.js';

const cleanups: Array<() => void> = [];

afterEach(() => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) cleanups.pop()!();
});

function makeTempDb(agentIds: string[]): HostDatabase {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-search-perf-w15-'));
  const db = new HostDatabase(dir);
  const now = Date.now();
  db.db
    .prepare(
      "INSERT INTO users (id, username, display_name, password_hash, role, created_at_ms, updated_at_ms) VALUES ('u1', 'u1', 'User 1', 'hash', 'admin', ?, ?)",
    )
    .run(now, now);
  const insAgent = db.db.prepare(
    "INSERT INTO agents (id, name, owner_user_id, is_group, created_at_ms, updated_at_ms) VALUES (?, ?, 'u1', 0, ?, ?)",
  );
  for (const id of agentIds) {
    insAgent.run(id, `Name_${id}`, now, now);
  }
  cleanups.push(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return db;
}

describe('SearchIndex performance & parity (W15)', () => {
  it('avoids redundant CJK LIKE double scan when FTS5 satisfies needed rows while preserving mid-string CJK recall', () => {
    const db = makeTempDb(['bot-cjk']);

    // 1) Mid-string CJK recall when FTS5 returns fewer than needed rows
    db.appendTranscriptEntry('bot-cjk', {
      kind: 'message',
      id: 'mid-1',
      role: 'assistant',
      content: '关于数据库迁移的详细步骤说明',
      timestampMs: 1_700_000_001_000,
    });
    db.appendTranscriptEntry('bot-cjk', {
      kind: 'message',
      id: 'pref-1',
      role: 'assistant',
      content: '数据库迁移已经开始',
      timestampMs: 1_700_000_002_000,
    });

    const smallRes = db.search.searchMessages({
      agentNamesById: new Map([['bot-cjk', 'Bot']]),
      query: '数据库迁移',
      limit: 10,
      cursorOffset: 0,
      singleAgentId: 'bot-cjk',
    });
    expect(smallRes.matches.map((m) => m.entryId).sort()).toEqual(['mid-1', 'pref-1']);
    expect(smallRes.isComplete).toBe(true);

    // 2) When FTS5 already satisfies offset + limit + 1 rows, skip the LIKE scan entirely
    for (let i = 0; i < 25; i++) {
      db.appendTranscriptEntry('bot-cjk', {
        kind: 'message',
        id: `pref-extra-${i}`,
        role: 'assistant',
        content: `发布会流程安排第${i}版`,
        timestampMs: 1_700_000_100_000 + i * 1000,
      });
    }

    const prepareSpy = vi.spyOn(db.db, 'prepare');
    const fastCjkRes = db.search.searchMessages({
      agentNamesById: new Map([['bot-cjk', 'Bot']]),
      query: '发布会',
      limit: 10,
      cursorOffset: 0,
      singleAgentId: 'bot-cjk',
    });
    expect(fastCjkRes.matches).toHaveLength(10);
    expect(fastCjkRes.isComplete).toBe(false);
    expect(fastCjkRes.nextCursor).toBe('10');

    const executedSqls = prepareSpy.mock.calls.map((c) => String(c[0]));
    expect(executedSqls.some((sql) => sql.includes('messages_fts MATCH'))).toBe(true);
    expect(executedSqls.some((sql) => sql.includes('LOWER(m.clean_text) LIKE'))).toBe(false);

    // 3) Same CJK double-scan avoidance & recall parity in searchMedia
    const insAtt = db.db.prepare(
      `INSERT INTO attachments (id, agent_id, user_id, file_name, file_path, mime_type, size_bytes, sha256, created_at_ms)
       VALUES (?, ?, 'u1', ?, ?, 'application/pdf', 128, ?, ?)`,
    );
    insAtt.run('att-mid', 'bot-cjk', '年度预算表.pdf', '/tmp/att-mid.pdf', 'h-mid', 1_700_000_000_500);
    for (let i = 0; i < 15; i++) {
      insAtt.run(`att-pref-${i}`, 'bot-cjk', `预算表_v${i}.pdf`, `/tmp/att-p-${i}.pdf`, `h-p-${i}`, 1_700_000_010_000 + i);
    }

    prepareSpy.mockClear();
    const fastMediaRes = db.search.searchMedia({
      allowedAgentIds: ['bot-cjk'],
      query: '预算表',
      limit: 5,
      cursorOffset: 0,
    });
    expect(fastMediaRes.items).toHaveLength(5);
    expect(fastMediaRes.nextCursor).toBe('5');
    const mediaSqls = prepareSpy.mock.calls.map((c) => String(c[0]));
    expect(mediaSqls.some((sql) => sql.includes('media_fts MATCH'))).toBe(true);
    expect(mediaSqls.some((sql) => sql.includes('LOWER(file_name) LIKE'))).toBe(false);

    // Media page that reaches beyond FTS5 prefix hits falls back to LIKE and finds mid-string CJK match
    const fullMediaRes = db.search.searchMedia({
      allowedAgentIds: ['bot-cjk'],
      query: '预算表',
      limit: 30,
      cursorOffset: 0,
    });
    expect(fullMediaRes.items.some((i) => i.entryId === 'att-mid')).toBe(true);
    expect(fullMediaRes.items).toHaveLength(16);
  });

  it('prevents cross-bot starvation under perBotCap when Bot A has 1,200 matches and Bot B has 2 matches', () => {
    const db = makeTempDb(['botA', 'botB']);

    const insertMany = db.db.transaction(() => {
      for (let i = 1; i <= 1200; i++) {
        db.appendTranscriptEntry('botA', {
          kind: 'message',
          id: `a-${i}`,
          role: 'assistant',
          content: `Quantum telemetry packet #${i}`,
          timestampMs: 1_700_100_000_000 + i * 1000,
        });
      }
      db.appendTranscriptEntry('botB', {
        kind: 'message',
        id: 'b-1',
        role: 'user',
        content: 'Quantum telemetry summary first',
        timestampMs: 1_700_000_001_000,
      });
      db.appendTranscriptEntry('botB', {
        kind: 'message',
        id: 'b-2',
        role: 'assistant',
        content: 'Quantum telemetry summary second',
        timestampMs: 1_700_000_002_000,
      });
    });
    insertMany();

    const res = db.search.searchMessages({
      agentNamesById: new Map([
        ['botA', 'ProlificBot'],
        ['botB', 'QuietBot'],
      ]),
      query: 'quantum telemetry',
      limit: 20,
      cursorOffset: 0,
      perBotCap: 5,
    });

    const botAHits = res.matches.filter((m) => m.agentId === 'botA');
    const botBHits = res.matches.filter((m) => m.agentId === 'botB');
    expect(botAHits).toHaveLength(5);
    expect(botBHits.map((m) => m.entryId).sort()).toEqual(['b-1', 'b-2']);
    expect(res.matches).toHaveLength(7);
    expect(res.isComplete).toBe(true);
    expect(res.nextCursor).toBeUndefined();

    // Also verify cross-bot fairness on CJK mid-string LIKE fallback path
    const insertCjk = db.db.transaction(() => {
      for (let i = 1; i <= 15; i++) {
        db.appendTranscriptEntry('botA', {
          kind: 'message',
          id: `a-cjk-${i}`,
          role: 'assistant',
          content: `测试关于量子纠缠的报告 ${i}`,
          timestampMs: 1_700_200_000_000 + i * 1000,
        });
      }
      db.appendTranscriptEntry('botB', {
        kind: 'message',
        id: 'b-cjk-1',
        role: 'assistant',
        content: '笔记里提到量子纠缠',
        timestampMs: 1_700_000_003_000,
      });
    });
    insertCjk();

    const cjkRes = db.search.searchMessages({
      agentNamesById: new Map([
        ['botA', 'ProlificBot'],
        ['botB', 'QuietBot'],
      ]),
      query: '量子纠缠',
      limit: 20,
      cursorOffset: 0,
      perBotCap: 3,
    });
    expect(cjkRes.matches.filter((m) => m.agentId === 'botA')).toHaveLength(3);
    expect(cjkRes.matches.filter((m) => m.agentId === 'botB').map((m) => m.entryId)).toEqual(['b-cjk-1']);
  });

  it('paginates accurately with cursorOffset without fetching discarded prefix rows or running fallback', () => {
    const db = makeTempDb(['bot-page']);
    db.db.transaction(() => {
      for (let i = 1; i <= 45; i++) {
        db.appendTranscriptEntry('bot-page', {
          kind: 'message',
          id: `p-${i}`,
          role: 'assistant',
          content: `Pagination needle item #${i}`,
          timestampMs: 1_700_000_000_000 + i * 1000,
        });
      }
    })();

    const seenIds: string[] = [];
    let cursorOffset = 0;
    const pageSizes: number[] = [];
    let guard = 0;
    while (guard++ < 10) {
      const page = db.search.searchMessages({
        agentNamesById: new Map([['bot-page', 'PageBot']]),
        query: 'needle',
        limit: 12,
        cursorOffset,
        singleAgentId: 'bot-page',
      });
      pageSizes.push(page.matches.length);
      seenIds.push(...page.matches.map((m) => m.entryId));
      if (page.isComplete) {
        expect(page.nextCursor).toBeUndefined();
        expect(page.nextBeforeSeq).toBeUndefined();
        break;
      }
      expect(page.nextCursor).toBe(String(cursorOffset + 12));
      expect(typeof page.nextBeforeSeq).toBe('number');
      cursorOffset = Number(page.nextCursor);
    }

    expect(pageSizes).toEqual([12, 12, 12, 9]);
    expect(seenIds).toHaveLength(45);
    expect(new Set(seenIds).size).toBe(45);
    // Ordered newest seq first
    expect(seenIds[0]).toBe('p-45');
    expect(seenIds[44]).toBe('p-1');

    // Offset past the end of FTS5 hits must not trigger LIKE fallback and must return complete empty
    const prepareSpy = vi.spyOn(db.db, 'prepare');
    const pastEnd = db.search.searchMessages({
      agentNamesById: new Map([['bot-page', 'PageBot']]),
      query: 'needle',
      limit: 10,
      cursorOffset: 100,
      singleAgentId: 'bot-page',
    });
    expect(pastEnd.matches).toEqual([]);
    expect(pastEnd.isComplete).toBe(true);
    expect(pastEnd.nextCursor).toBeUndefined();
    const sqls = prepareSpy.mock.calls.map((c) => String(c[0]));
    expect(sqls.some((s) => s.includes('LOWER(m.clean_text) LIKE'))).toBe(false);

    // Media cursor pagination with kinds filter
    const insAtt = db.db.prepare(
      `INSERT INTO attachments (id, agent_id, user_id, file_name, file_path, mime_type, size_bytes, sha256, created_at_ms)
       VALUES (?, 'bot-page', 'u1', ?, ?, ?, 100, ?, ?)`,
    );
    db.db.transaction(() => {
      for (let i = 1; i <= 7; i++) {
        insAtt.run(`img-${i}`, `diagram-${i}.png`, `/tmp/d-${i}.png`, 'image/png', `hi-${i}`, 1_700_000_000_000 + i * 100);
        insAtt.run(`doc-${i}`, `diagram-${i}.pdf`, `/tmp/doc-${i}.pdf`, 'application/pdf', `hd-${i}`, 1_700_000_000_000 + i * 100 + 50);
      }
    })();

    const mPage1 = db.search.searchMedia({
      allowedAgentIds: ['bot-page'],
      query: 'diagram',
      kinds: new Set(['image']),
      limit: 4,
      cursorOffset: 0,
    });
    expect(mPage1.items.map((i) => i.entryId)).toEqual(['img-7', 'img-6', 'img-5', 'img-4']);
    expect(mPage1.nextCursor).toBe('4');

    const mPage2 = db.search.searchMedia({
      allowedAgentIds: ['bot-page'],
      query: 'diagram',
      kinds: new Set(['image']),
      limit: 4,
      cursorOffset: Number(mPage1.nextCursor),
    });
    expect(mPage2.items.map((i) => i.entryId)).toEqual(['img-3', 'img-2', 'img-1']);
    expect(mPage2.nextCursor).toBeUndefined();
  });

  it('streams backfillIfNeeded via stmt.iterate() in batched transactions without .all() buffering', () => {
    const db = makeTempDb(['bot-bf']);

    // Seed 1,250 transcript_entries directly (bypassing SearchIndex) to simulate legacy boot backfill
    const totalRows = 1250;
    const ins = db.db.prepare(
      `INSERT INTO transcript_entries (id, agent_id, seq, kind, timestamp_ms, branched, payload_json)
       VALUES (?, 'bot-bf', ?, 'message', ?, 0, ?)`,
    );
    db.db.transaction(() => {
      for (let i = 1; i <= totalRows; i++) {
        ins.run(
          `bf-${i}`,
          i,
          1_700_000_000_000 + i * 10,
          JSON.stringify({ kind: 'message', id: `bf-${i}`, role: 'assistant', content: `Backfill token_${i}_end streamed` }),
        );
      }
      // Branched row must stay excluded
      ins.run(
        'bf-branched',
        totalRows + 1,
        1_700_000_999_000,
        JSON.stringify({ kind: 'message', id: 'bf-branched', role: 'assistant', content: 'Backfill streamed' }),
      );
      db.db.prepare('UPDATE transcript_entries SET branched = 1 WHERE id = ?').run('bf-branched');
    })();

    // Clear search_messages so a fresh SearchIndex triggers backfillIfNeeded()
    db.db.exec('DELETE FROM search_messages');

    // Spy on db.prepare to ensure transcript_entries backfill uses iterate() across multiple batches and never .all()
    const origPrepare = db.db.prepare.bind(db.db);
    let iterateCalls = 0;
    let transcriptAllCalls = 0;
    let txCommits = 0;
    const origTransaction = db.db.transaction.bind(db.db);
    vi.spyOn(db.db, 'transaction').mockImplementation(((fn: (...args: unknown[]) => unknown) => {
      const wrapped = origTransaction((...args: unknown[]) => {
        txCommits += 1;
        return fn(...args);
      });
      return wrapped;
    }) as typeof db.db.transaction);

    vi.spyOn(db.db, 'prepare').mockImplementation(((sql: string) => {
      const stmt = origPrepare(sql);
      if (sql.includes('FROM transcript_entries')) {
        const origIterate = stmt.iterate.bind(stmt);
        const origAll = stmt.all.bind(stmt);
        stmt.iterate = ((...args: unknown[]) => {
          iterateCalls += 1;
          return origIterate(...args);
        }) as typeof stmt.iterate;
        stmt.all = ((...args: unknown[]) => {
          transcriptAllCalls += 1;
          return origAll(...args);
        }) as typeof stmt.all;
      }
      return stmt;
    }) as typeof db.db.prepare);

    const rebuilt = new SearchIndex(db.db);

    expect(transcriptAllCalls).toBe(0);
    // 1,250 rows / batch 500 -> 3 batches (500, 500, 250)
    expect(iterateCalls).toBe(3);
    expect(txCommits).toBe(3);

    const cnt = (db.db.prepare('SELECT COUNT(*) AS cnt FROM search_messages').get() as { cnt: number }).cnt;
    expect(cnt).toBe(totalRows);

    const foundFirst = rebuilt.searchMessages({
      agentNamesById: new Map([['bot-bf', 'BF']]),
      query: 'token_1_end',
      limit: 5,
      cursorOffset: 0,
      singleAgentId: 'bot-bf',
    });
    expect(foundFirst.matches.some((m) => m.entryId === 'bf-1')).toBe(true);

    const foundLast = rebuilt.searchMessages({
      agentNamesById: new Map([['bot-bf', 'BF']]),
      query: 'token_1250_end',
      limit: 5,
      cursorOffset: 0,
      singleAgentId: 'bot-bf',
    });
    expect(foundLast.matches.some((m) => m.entryId === 'bf-1250')).toBe(true);
  });
});

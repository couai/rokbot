import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { formatLocalDate, formatLocalTimestamp } from '../src/kernel/prompt-assembler.js';
import type { ChatMessage } from '../src/kernel/providers/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

describe('local time weekday formatting & historical time anchors', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setupHost(userTimeZone = 'Asia/Shanghai') {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-time-anchors-'));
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

  it('includes English weekday and h23 clock across timezones and invalid timezone fallback', () => {
    // 2026-12-28 23:30:00 UTC -> 2026-12-29 (Tuesday) 07:30:00 in Asia/Shanghai,
    // 2026-12-28 (Monday) 18:30:00 in America/New_York.
    const crossDayUtc = Date.parse('2026-12-28T23:30:00Z');
    expect(formatLocalDate(crossDayUtc, 'Asia/Shanghai')).toBe('2026-12-29 (Tuesday)');
    expect(formatLocalTimestamp(crossDayUtc, 'Asia/Shanghai')).toBe('2026-12-29 (Tuesday), 07:30:00');
    expect(formatLocalDate(crossDayUtc, 'America/New_York')).toBe('2026-12-28 (Monday)');
    expect(formatLocalTimestamp(crossDayUtc, 'America/New_York')).toBe('2026-12-28 (Monday), 18:30:00');

    // Midnight must render as 00:05:09, never 24:05:09.
    const shanghaiMidnight = Date.parse('2026-12-28T16:05:09Z');
    expect(formatLocalTimestamp(shanghaiMidnight, 'Asia/Shanghai')).toBe('2026-12-29 (Tuesday), 00:05:09');

    // Invalid timezone falls back cleanly to UTC with weekday intact.
    expect(formatLocalDate(crossDayUtc, 'Invalid/Zone')).toBe('2026-12-28 (Monday)');
    expect(formatLocalTimestamp(crossDayUtc, 'Invalid/Zone')).toBe('2026-12-28 (Monday), 23:30:00');
  });

  it('includes weekday in assembled system prompt Local date and user/injected timestamps without polluting assistant replies', async () => {
    const { server, speaker, adminUserId, buildHistory } = await setupHost('Asia/Shanghai');
    const monMorning = Date.parse('2026-12-28T07:00:00+08:00');

    server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'u-1',
      role: 'user',
      content: 'Good morning',
      timestampMs: monMorning,
    });
    server.db.appendTranscriptEntry('main', {
      kind: 'send-message',
      id: 'a-1',
      message: { type: 'text', content: 'Morning! Ready for Monday.' },
      timestampMs: monMorning + 15_000,
    });

    const msgs = buildHistory('main', speaker, {
      role: 'parent',
      userId: adminUserId,
      includeUserTimestamps: true,
      injectedUserPrompt: 'Run daily check',
    });

    expect(msgs[0]!.content).toMatch(/- Local date: \d{4}-\d{2}-\d{2} \((?:Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday)\)/);
    expect(msgs[1]!.role).toBe('user');
    expect(msgs[1]!.content).toBe('Good morning\n\n[Local time: 2026-12-28 (Monday), 07:00:00 (Asia/Shanghai)]');
    expect(msgs[2]!.role).toBe('assistant');
    expect(msgs[2]!.content).toBe('Morning! Ready for Monday.');
    expect(msgs[2]!.content).not.toContain('[Local time:');

    // Normal user -> assistant pair does not inject synthetic reminder between them.
    expect(msgs.some((m) => m.role === 'user' && String(m.content).includes('Prior assistant'))).toBe(false);

    const injected = msgs[msgs.length - 1]!;
    expect(injected.role).toBe('user');
    expect(injected.content).toMatch(
      /^Run daily check\n\n\[Current local time: \d{4}-\d{2}-\d{2} \((?:Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday)\), \d{2}:\d{2}:\d{2} \(Asia\/Shanghai\)\]$/,
    );
  });

  it('timestamps compaction summaries and anchors leading standalone assistant replies', async () => {
    const { server, speaker, adminUserId, buildHistory } = await setupHost('Asia/Shanghai');
    const monMorning = Date.parse('2026-12-28T07:00:10+08:00');
    const monAfternoon = Date.parse('2026-12-28T13:33:00+08:00');

    const e1 = server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'u-old',
      role: 'user',
      content: 'Old chat',
      timestampMs: monMorning - 3_600_000,
    });
    server.db.appendTranscriptEntry('main', {
      kind: 'context-compaction',
      id: 'cmp-1',
      isSummary: true,
      summary: 'Discussed today (Monday) meal plan.',
      compactedThroughSeq: e1.seq,
      timestampMs: monAfternoon,
    });
    // Retained standalone automated assistant reply after compaction boundary (no preceding user entry).
    server.db.appendTranscriptEntry('main', {
      kind: 'send-message',
      id: 'auto-mon-reply',
      message: { type: 'text', content: 'Today (Dec 28, Monday) menu: steamed buns.' },
      timestampMs: monMorning,
    });

    const msgs = buildHistory('main', speaker, {
      role: 'automation',
      userId: adminUserId,
      includeUserTimestamps: true,
      injectedUserPrompt: 'Send today meal plan.',
    });

    expect(msgs[1]!.role).toBe('system');
    expect(msgs[1]!.content).toBe(
      'Prior conversation summary (as of 2026-12-28 (Monday), 13:33:00 (Asia/Shanghai)):\nEarlier turns before this summary are searchable via `search_transcripts`.\nDiscussed today (Monday) meal plan.',
    );

    expect(msgs[2]!.role).toBe('user');
    expect(msgs[2]!.content).toBe(
      '<system-reminder>Prior assistant message below was sent at 2026-12-28 (Monday), 07:00:10 (Asia/Shanghai).</system-reminder>',
    );
    expect(msgs[3]!.role).toBe('assistant');
    expect(msgs[3]!.content).toBe('Today (Dec 28, Monday) menu: steamed buns.');

    // Deterministic replay preserves byte-identical history prefix for KV cache.
    const msgsAgain = buildHistory('main', speaker, {
      role: 'automation',
      userId: adminUserId,
      includeUserTimestamps: true,
    });
    expect(JSON.stringify(msgsAgain)).toBe(JSON.stringify(msgs.slice(0, -1)));
  });

  it('anchors a cross-day autonomous tool turn without breaking same-turn progress + tool merging', async () => {
    const { server, speaker, adminUserId, buildHistory } = await setupHost('Asia/Shanghai');
    const sunEvening = Date.parse('2026-12-27T20:00:00+08:00');
    const monMorning = Date.parse('2026-12-28T07:00:00+08:00');

    // Day 1: normal user turn with mid-turn progress text + tool call + final reply.
    server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'u-sun',
      role: 'user',
      content: 'Check notes',
      timestampMs: sunEvening,
    });
    server.db.appendTranscriptEntry('main', {
      kind: 'send-message',
      id: 'a-sun-progress',
      message: { type: 'text', content: 'Checking notes now.' },
      timestampMs: sunEvening + 1000,
    });
    server.db.appendTranscriptEntry('main', {
      kind: 'tool-call',
      id: 'tc-sun',
      toolCallId: 'call_sun',
      name: 'ListNotes',
      input: {},
      status: 'done',
      timestampMs: sunEvening + 2000,
    });
    server.db.appendTranscriptEntry('main', {
      kind: 'tool-result',
      id: 'tr-sun',
      toolCallId: 'call_sun',
      output: { ok: true },
      isError: false,
      timestampMs: sunEvening + 2500,
    });
    server.db.appendTranscriptEntry('main', {
      kind: 'send-message',
      id: 'a-sun-final',
      message: { type: 'text', content: 'All notes look good.' },
      timestampMs: sunEvening + 4000,
    });

    // Day 2: scheduled hidden turn (no persisted user message) runs a tool then sends Monday menu.
    server.db.appendTranscriptEntry('main', {
      kind: 'tool-call',
      id: 'tc-mon',
      toolCallId: 'call_mon',
      name: 'ListNotes',
      input: {},
      status: 'done',
      timestampMs: monMorning,
    });
    server.db.appendTranscriptEntry('main', {
      kind: 'tool-result',
      id: 'tr-mon',
      toolCallId: 'call_mon',
      output: { menu: 'Monday' },
      isError: false,
      timestampMs: monMorning + 1000,
    });
    server.db.appendTranscriptEntry('main', {
      kind: 'send-message',
      id: 'a-mon-final',
      message: { type: 'text', content: 'Monday menu sent.' },
      timestampMs: monMorning + 2000,
    });

    const msgs = buildHistory('main', speaker, {
      role: 'parent',
      userId: adminUserId,
      includeUserTimestamps: true,
    });
    const nonSystem = msgs.filter((m) => m.role !== 'system');

    // Day 1 progress + tool-call remain merged into one assistant message.
    expect(nonSystem.map((m) => m.role)).toEqual([
      'user',      // u-sun
      'assistant', // a-sun-progress + call_sun
      'tool',      // tr-sun
      'assistant', // a-sun-final
      'user',      // <system-reminder> anchor before Day 2 autonomous tool turn
      'assistant', // call_mon
      'tool',      // tr-mon
      'assistant', // a-mon-final
    ]);
    const day1Progress = nonSystem[1] as Extract<ChatMessage, { role: 'assistant' }>;
    expect(day1Progress.content).toBe('Checking notes now.');
    expect(day1Progress.toolCalls?.map((tc) => tc.id)).toEqual(['call_sun']);

    expect(nonSystem[4]!.content).toBe(
      '<system-reminder>Prior assistant turn below started at 2026-12-28 (Monday), 07:00:00 (Asia/Shanghai).</system-reminder>',
    );
    expect(nonSystem[7]!.content).toBe('Monday menu sent.');
  });
});

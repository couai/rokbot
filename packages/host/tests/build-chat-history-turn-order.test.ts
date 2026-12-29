import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatMessage } from '../src/kernel/providers/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

describe('buildChatHistory turn ordering (#333)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setupHost() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-issue333-'));
    const server: HostServer = createHostServer({
      dataDir: tmpDir,
      port: 0,
      forceDemoLlm: true,
    });
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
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

  it('drops orphaned leading tool turns when the 100-entry tail slices mid-turn', async () => {
    const { server, speaker, adminUserId, buildHistory } = await setupHost();
    const baseTs = Date.now() - 120_000;

    server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'user-initial',
      role: 'user',
      content: 'Run a long diagnostic sweep',
      timestampMs: baseTs,
    });

    // 320 tool-call + tool-result pairs = 640 entries, pushing user-initial past the 600-entry active window.
    for (let i = 0; i < 320; i++) {
      const callId = `call_${i}`;
      server.db.appendTranscriptEntry('main', {
        kind: 'tool-call',
        id: `tc-${i}`,
        toolCallId: callId,
        // Must stay in the current permitted tool set so this exercises structured orphaned
        // tool-turn dropping rather than plain-text historical degradation.
        name: 'ListNotes',
        input: { step: i },
        status: 'done',
        timestampMs: baseTs + i * 2 + 1,
      });
      server.db.appendTranscriptEntry('main', {
        kind: 'tool-result',
        id: `tr-${i}`,
        toolCallId: callId,
        output: { ok: true, step: i },
        isError: false,
        timestampMs: baseTs + i * 2 + 2,
      });
    }

    server.db.appendTranscriptEntry('main', {
      kind: 'send-message',
      id: 'reply-done',
      message: { type: 'text', content: 'Diagnostic sweep complete.' },
      timestampMs: baseTs + 700,
    });
    server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'user-followup',
      role: 'user',
      content: 'Now summarize the findings',
      timestampMs: baseTs + 800,
    });

    const msgs = buildHistory('main', speaker, { role: 'parent', userId: adminUserId });
    const nonSystem = msgs.filter((m) => m.role !== 'system');

    expect(nonSystem.length).toBeGreaterThan(0);
    expect(nonSystem[0]!.role).toBe('user');
    expect(nonSystem[0]!.content).toBe('Now summarize the findings');
  });

  it('pairs reused call IDs by occurrence across legacy rows, reversed batches and missing results', async () => {
    const { server, speaker, buildHistory } = await setupHost();
    const rows = [
      { kind: 'message', role: 'user', content: 'Review these files.' },
      { kind: 'tool-call', name: 'ListNotes', toolCallId: 'x' },
      { kind: 'tool-result', toolCallId: 'x', output: 'first' },
      { kind: 'tool-call', name: 'ListNotes', toolCallId: 'x', requestId: 'abandoned' },
      { kind: 'tool-result', toolCallId: 'x', requestId: 'other', output: 'unrelated' },
      { kind: 'tool-call', name: 'ListNotes', toolCallId: 'x', toolBatchId: 'batch', toolBatchIndex: 1 },
      { kind: 'tool-call', name: 'ListNotes', toolCallId: 'y', toolBatchId: 'batch', toolBatchIndex: 0 },
      { kind: 'tool-result', toolCallId: 'x', output: 'third', isError: true },
      { kind: 'tool-result', toolCallId: 'y', output: 'second' },
      { kind: 'tool-call', name: 'box_read_file', toolCallId: 'x', input: { path: 'a' } },
      { kind: 'tool-result', toolCallId: 'x', output: { path: '/private/root/a', content: 'retired' } },
      { kind: 'tool-call', name: 'ListNotes', toolCallId: 'x' },
    ];
    server.connectors.setBotToolPermissions('main', { tools: { box_read_file: 'deny' } });
    rows.forEach((row, i) => server.db.appendTranscriptEntry('main', {
      ...row, id: 'row-' + i, timestampMs: Date.now() + i,
    }));
    const messages = buildHistory('main', speaker);
    const tools = messages.filter(m => m.role === 'tool');
    expect(tools.map(m => [m.toolCallId, m.content])).toEqual([['x', 'first'], ['y', 'second'], ['x', 'third']]);
    expect(tools[2]?.isError).toBe(true);
    expect(messages.at(-1)?.content).toContain('retired');
    expect(messages.at(-1)?.content).not.toContain('/private/root');
  });

  it('merges a mid-turn send-message text with the immediately following tool-call into one assistant turn', async () => {
    const { server, speaker, adminUserId, buildHistory } = await setupHost();
    const baseTs = Date.now() - 10_000;

    server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'user-1',
      role: 'user',
      content: 'Run checks and report',
      timestampMs: baseTs,
    });
    server.db.appendTranscriptEntry('main', {
      kind: 'send-message',
      id: 'reply-progress',
      message: { type: 'text', content: 'Got it, running checks now.' },
      timestampMs: baseTs + 10,
    });
    server.db.appendTranscriptEntry('main', {
      kind: 'tool-call',
      id: 'tc-1',
      toolCallId: 'call_check_1',
      // Must be a tool still permitted in the current tool set; retired/unknown tools are
      // degraded to plain historical summaries by buildChatHistory.
      name: 'ListNotes',
      input: {},
      status: 'done',
      timestampMs: baseTs + 20,
    });
    server.db.appendTranscriptEntry('main', {
      kind: 'tool-result',
      id: 'tr-1',
      toolCallId: 'call_check_1',
      output: { ok: true },
      isError: false,
      timestampMs: baseTs + 30,
    });
    server.db.appendTranscriptEntry('main', {
      kind: 'send-message',
      id: 'reply-final',
      message: { type: 'text', content: 'All checks passed.' },
      timestampMs: baseTs + 40,
    });

    const msgs = buildHistory('main', speaker, { role: 'parent', userId: adminUserId });
    const nonSystem = msgs.filter((m) => m.role !== 'system');

    for (let i = 1; i < nonSystem.length; i++) {
      expect(nonSystem[i - 1]!.role === 'assistant' && nonSystem[i]!.role === 'assistant').toBe(false);
    }

    expect(nonSystem.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    const toolAssistant = nonSystem[1] as Extract<ChatMessage, { role: 'assistant' }>;
    expect(toolAssistant.content).toBe('Got it, running checks now.');
    expect(toolAssistant.toolCalls?.map((tc) => tc.id)).toEqual(['call_check_1']);
  });
});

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

    // 110 tool-call + tool-result pairs = 220 entries, pushing user-initial past the 200-entry active window.
    for (let i = 0; i < 110; i++) {
      const callId = `call_${i}`;
      server.db.appendTranscriptEntry('main', {
        kind: 'tool-call',
        id: `tc-${i}`,
        toolCallId: callId,
        name: 'get_task_status',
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
      timestampMs: baseTs + 200,
    });
    server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'user-followup',
      role: 'user',
      content: 'Now summarize the findings',
      timestampMs: baseTs + 300,
    });

    const msgs = buildHistory('main', speaker, { role: 'parent', userId: adminUserId });
    const nonSystem = msgs.filter((m) => m.role !== 'system');

    expect(nonSystem.length).toBeGreaterThan(0);
    expect(nonSystem[0]!.role).toBe('user');
    expect(nonSystem[0]!.content).toBe('Now summarize the findings');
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
      name: 'bridge_health',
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

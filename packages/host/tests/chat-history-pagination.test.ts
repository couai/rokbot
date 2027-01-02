import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';

describe('chat history pagination regression suite (Host)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setupHost() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-pagination-'));
    const server: HostServer = createHostServer({
      dataDir: tmpDir,
      port: 0,
      forceDemoLlm: true,
    });
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await server.start(false);
    const { token } = server.auth.pair(
      {
        deviceName: 'TestClient',
        platform: 'android',
        clientDeviceId: 'test-pagination-android',
        password: 'password123',
      },
      server.url,
    );
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const rpc = async <T = unknown>(method: string, args: Record<string, unknown>): Promise<T> => {
      const res = await fetch(`${server.url}/api/${method}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(args),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}: ${await res.text()}`);
      }
      return (await res.json()) as T;
    };

    return { server, admin, rpc };
  }

  it('paginates 320 messages across topic archives and compaction checkpoints down to seq 1 without gaps or duplicates', async () => {
    const { server, rpc } = await setupHost();
    const baseTs = 1_700_000_000_000;

    for (let i = 1; i <= 320; i += 1) {
      if (i === 120) {
        server.db.archiveTranscriptTopic('main', { carrySummaryText: 'Summary before topic 1', title: 'Topic 1' });
      }
      if (i === 240) {
        server.db.archiveTranscriptTopic('main', { carrySummaryText: 'Summary before topic 2', title: 'Topic 2' });
      }
      if (i === 180) {
        server.db.appendTranscriptEntry('main', {
          id: 'cmp-180',
          kind: 'context-compaction',
          summary: 'Compacted at 180',
          isSummary: true,
          compactedCount: 40,
          compactedThroughSeq: i - 1,
          timestampMs: baseTs + i * 1000 - 10,
        });
      }
      server.db.appendTranscriptEntry('main', {
        id: `m-${i}`,
        kind: i % 2 === 1 ? 'message' : 'send-message',
        ...(i % 2 === 1
          ? { role: 'user', content: `user turn ${i}` }
          : { message: { type: 'text', content: `bot reply ${i}` } }),
        timestampMs: baseTs + i * 1000,
      });
    }

    const collectedIds: string[] = [];
    let beforeSeq: number | undefined;
    let pages = 0;

    while (pages < 20) {
      pages += 1;
      const win = await rpc<{
        entries: Array<{ id: string; seq?: number; kind: string }>;
        nextBeforeSeq?: number;
      }>(beforeSeq === undefined ? 'openAgentWindowed' : 'getAgentTranscriptWindow', {
        id: 'main',
        limit: 80,
        ...(beforeSeq !== undefined ? { beforeSeq } : {}),
      });
      const msgIds = win.entries.filter((e) => e.id.startsWith('m-')).map((e) => e.id);
      collectedIds.unshift(...msgIds);
      if (win.nextBeforeSeq === undefined) break;
      expect(beforeSeq === undefined || win.nextBeforeSeq < beforeSeq).toBe(true);
      beforeSeq = win.nextBeforeSeq;
    }

    const expectedIds = Array.from({ length: 320 }, (_, idx) => `m-${idx + 1}`);
    expect(collectedIds).toEqual(expectedIds);
  });

  it('skips invisible/off-chat prefixes and branched rows when paging backwards without returning empty/hidden pages', async () => {
    const { server, rpc } = await setupHost();
    const baseTs = 1_700_000_100_000;

    // Earliest entries (1..50) are branched or invisible telemetry/off-chat rows
    for (let i = 1; i <= 50; i += 1) {
      if (i <= 20) {
        server.db.appendTranscriptEntry('main', {
          id: `branched-${i}`,
          kind: 'message',
          role: 'user',
          content: `branched ${i}`,
          branched: true,
          timestampMs: baseTs + i * 100,
        });
      } else if (i <= 35) {
        server.db.appendTranscriptEntry('main', {
          id: `voice-${i}`,
          kind: 'message',
          role: 'user',
          channel: 'voice:call-1',
          content: `voice ${i}`,
          timestampMs: baseTs + i * 100,
        });
      } else {
        server.db.appendTranscriptEntry('main', {
          id: `tc-${i}`,
          kind: 'tool-call',
          toolCallId: `call-${i}`,
          name: 'box_exec',
          input: { command: 'ls' },
          status: 'done',
          timestampMs: baseTs + i * 100,
        });
      }
    }

    // Then 30 real visible messages (51..80)
    for (let i = 51; i <= 80; i += 1) {
      server.db.appendTranscriptEntry('main', {
        id: `vis-${i}`,
        kind: 'message',
        role: i % 2 === 1 ? 'user' : 'assistant',
        content: `visible ${i}`,
        timestampMs: baseTs + i * 1000,
      });
    }

    // Insert 30 off-chat / status / tool-progress rows in the middle between vis-60 and vis-61
    // Wait: let's insert a second batch of 90 invisible rows between vis-65 and vis-80
    // so paging with limit=10 exercises skipping invisible rows too.
    const win1 = await rpc<{ entries: Array<{ id: string; branched?: boolean }>; nextBeforeSeq?: number }>(
      'getAgentTranscriptWindow',
      { id: 'main', limit: 20 },
    );
    expect(win1.entries.map((e) => e.id)).toEqual(
      Array.from({ length: 20 }, (_, i) => `vis-${61 + i}`),
    );
    expect(win1.nextBeforeSeq).toBeTypeOf('number');

    const win2 = await rpc<{ entries: Array<{ id: string; branched?: boolean }>; nextBeforeSeq?: number }>(
      'getAgentTranscriptWindow',
      { id: 'main', beforeSeq: win1.nextBeforeSeq, limit: 20 },
    );
    // Should return vis-51..vis-60 and STOP cleanly (nextBeforeSeq undefined, NOT paging into branched/voice/tool-call prefix)
    expect(win2.entries.map((e) => e.id)).toEqual(
      Array.from({ length: 10 }, (_, i) => `vis-${51 + i}`),
    );
    expect(win2.nextBeforeSeq).toBeUndefined();
    expect(win2.entries.some((e) => e.branched === true)).toBe(false);
  });

  it('includes nextBeforeSeq in startFreshConversation SSE snapshot when prior history exceeds snapshot window', async () => {
    const { server, rpc } = await setupHost();
    const baseTs = 1_700_000_200_000;
    for (let i = 1; i <= 150; i += 1) {
      server.db.appendTranscriptEntry('main', {
        id: `m-${i}`,
        kind: 'message',
        role: i % 2 === 1 ? 'user' : 'assistant',
        content: `msg ${i}`,
        timestampMs: baseTs + i * 1000,
      });
    }

    const publishedSnapshots: Array<{ entries: unknown[]; nextBeforeSeq?: number }> = [];
    const origPublish = server.bus.publish.bind(server.bus);
    server.bus.publish = ((channel: string, payload: unknown, scope?: unknown) => {
      if (channel === 'transcript' && (payload as { type?: string })?.type === 'snapshot') {
        publishedSnapshots.push(payload as { entries: unknown[]; nextBeforeSeq?: number });
      }
      return origPublish(channel as never, payload as never, scope as never);
    }) as typeof server.bus.publish;

    try {
      await rpc('startFreshConversation', { id: 'main' });
    } finally {
      server.bus.publish = origPublish;
    }

    expect(publishedSnapshots).toHaveLength(1);
    expect(publishedSnapshots[0]!.nextBeforeSeq).toBeTypeOf('number');
  });
});

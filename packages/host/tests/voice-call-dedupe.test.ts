import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { VoiceCallReceiptTranscriptEntrySchema } from '@rokbot/protocol';
import { createHostServer, type HostServer } from '../src/server/app.js';

describe('Voice Call Receipt Deduplication & Session CallId Consistency', () => {
  let tmpDir: string;
  let server: HostServer;
  let adminToken: string;
  let memberToken: string;

  const call = async (method: string, body: unknown = {}, tk = adminToken) => {
    const r = await fetch(`${server.url}/api/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tk}` },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: (await r.json().catch(() => null)) as any };
  };

  const createVoiceSession = async (agentId: string, tk = adminToken) => {
    const r = await fetch(`${server.url}/local/voice/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tk}` },
      body: JSON.stringify({ agentId, audioProcessing: 'native-aec-v1' }),
    });
    expect(r.status).toBe(200);
    return (await r.json()) as { callId: string; clientSecret: string; websocketUrl: string };
  };

  const getVoiceReceipts = (agentId: string) =>
    server.db
      .getTranscriptTail(agentId, undefined, 100)
      .entries.filter((e) => e.kind === 'voice-call') as Record<string, any>[];

  const getVoiceCallRows = (agentId: string) =>
    server.db.db
      .prepare('SELECT * FROM voice_calls WHERE agent_id = ? ORDER BY created_at_ms ASC')
      .all(agentId) as Record<string, any>[];

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-voice-dedupe-'));
    server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true });
    server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin Boss', password: 'password123' });
    server.auth.createUser({ username: 'member', displayName: 'Member Alice', password: 'member-password', role: 'member' });
    await server.start(false);
    adminToken = server.auth.login(
      { deviceName: 'Admin Mac', platform: 'desktop', clientDeviceId: 'vd-admin-1', username: 'admin', password: 'password123' },
      server.url,
    ).token;
    memberToken = server.auth.login(
      { deviceName: 'Member Phone', platform: 'ios', clientDeviceId: 'vd-member-1', username: 'member', password: 'member-password' },
      server.url,
    ).token;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('persists session.id consistently on session.created, voice_calls, and receipt call.callId, and enriches in place on recordVoiceCall with same callId', async () => {
    const bot = (await call('createAgent', { name: 'VoiceDedupeBot' })).body.agent;
    const sess = await createVoiceSession(bot.id);
    expect(sess.callId).toBeTruthy();

    let createdSessionId: string | undefined;
    let createdSessionCallId: string | undefined;

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(sess.websocketUrl, [`xai-client-secret.${sess.clientSecret}`]);
      ws.on('error', reject);
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString('utf8')) as { type: string; session?: Record<string, unknown> };
        if (msg.type === 'session.created') {
          createdSessionId = String(msg.session?.id ?? '');
          createdSessionCallId = String(msg.session?.callId ?? '');
        } else if (msg.type === 'conversation.created') {
          ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: Buffer.alloc(960, 7).toString('base64') }));
          ws.send(JSON.stringify({ type: 'input_audio_buffer.commit', text: 'Check release status' }));
        } else if (msg.type === 'response.done') {
          ws.close(1000, 'done');
        }
      });
      ws.on('close', () => setTimeout(resolve, 40));
    });

    expect(createdSessionId).toBe(sess.callId);
    expect(createdSessionCallId).toBe(sess.callId);

    const receiptsAfterClose = getVoiceReceipts(bot.id);
    expect(receiptsAfterClose).toHaveLength(1);
    const initialReceipt = receiptsAfterClose[0]!;
    expect(initialReceipt.callId).toBe(sess.callId);
    expect(initialReceipt.call?.callId).toBe(sess.callId);
    expect(initialReceipt.message?.callId).toBe(sess.callId);
    expect(VoiceCallReceiptTranscriptEntrySchema.safeParse(initialReceipt).success).toBe(true);

    const rowsAfterClose = getVoiceCallRows(bot.id);
    expect(rowsAfterClose).toHaveLength(1);
    expect(rowsAfterClose[0]!.id).toBe(sess.callId);
    expect(rowsAfterClose[0]!.receipt_entry_id).toBe(initialReceipt.id);

    // Now client calls POST /api/recordVoiceCall with the same callId + richer summary/duration/ending + extra turn
    const busSpy = vi.spyOn(server.bus, 'publish');
    const rec = await call('recordVoiceCall', {
      agentId: bot.id,
      callId: sess.callId,
      startedAtMs: initialReceipt.startedAtMs,
      endedAtMs: Date.now(),
      durationMs: 14_000,
      summary: 'Release status sync',
      ending: 'hung-up',
      turns: [
        { speaker: 'user', text: 'Check release status', timestampMs: Date.now() - 2000, hasCachedAudio: false },
        { speaker: 'user', text: 'Thanks, ship it', timestampMs: Date.now() - 500, hasCachedAudio: false },
      ],
    });
    expect(rec.status).toBe(200);
    expect(rec.body.ok).toBe(true);
    expect(rec.body.callId).toBe(sess.callId);
    expect(rec.body.entryId).toBe(initialReceipt.id);
    expect(rec.body.deduplicated).toBe(true);

    // Must still have strictly 1 voice_calls row and 1 transcript receipt, updated in place at the same seq
    expect(getVoiceCallRows(bot.id)).toHaveLength(1);
    const receiptsAfterRpc = getVoiceReceipts(bot.id);
    expect(receiptsAfterRpc).toHaveLength(1);
    const enriched = receiptsAfterRpc[0]!;
    expect(enriched.id).toBe(initialReceipt.id);
    expect(enriched.seq).toBe(initialReceipt.seq);
    expect(enriched.callId).toBe(sess.callId);
    expect(enriched.call?.callId).toBe(sess.callId);
    expect(enriched.summary).toBe('Release status sync');
    expect(enriched.call?.summary).toBe('Release status sync');
    expect(enriched.durationMs).toBe(14_000);
    expect(enriched.ending).toBe('hung-up');
    expect(enriched.call?.ending).toBe('hung-up');
    // Existing WS turns preserved (including hasCachedAudio: true), duplicate user turn not duplicated, new turn appended
    expect(enriched.turns).toHaveLength(3);
    expect(enriched.turns[0].text).toBe('Check release status');
    expect(enriched.turns[0].hasCachedAudio).toBe(true);
    expect(enriched.turns[2].text).toBe('Thanks, ship it');

    // SSE published 'updated' (NOT 'appended') for the transcript receipt
    const transcriptEvents = busSpy.mock.calls.filter(
      (c) => c[0] === 'transcript' && (c[1] as any)?.agentId === bot.id,
    );
    expect(transcriptEvents).toHaveLength(1);
    expect((transcriptEvents[0]![1] as any).type).toBe('updated');
  });

  it('deduplicates recordVoiceCall with different or missing callId within 10s after WS close for same (agentId, userId)', async () => {
    const bot = (await call('createAgent', { name: 'VoiceWindowBot' })).body.agent;
    const sess = await createVoiceSession(bot.id);

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(sess.websocketUrl, [`xai-client-secret.${sess.clientSecret}`]);
      ws.on('error', reject);
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString('utf8')) as { type: string };
        if (msg.type === 'conversation.created') {
          ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: Buffer.alloc(960, 3).toString('base64') }));
          ws.send(JSON.stringify({ type: 'input_audio_buffer.commit', text: 'Quick check-in' }));
        } else if (msg.type === 'response.done') {
          ws.close(1000, 'hangup');
        }
      });
      ws.on('close', () => setTimeout(resolve, 40));
    });

    const before = getVoiceReceipts(bot.id);
    expect(before).toHaveLength(1);

    // Client sends a client-generated callId (e.g. mobile hangup handler) within 10s
    const recDiffId = await call('recordVoiceCall', {
      agentId: bot.id,
      callId: 'client-generated-call-999',
      startedAtMs: Date.now() - 5000,
      endedAtMs: Date.now(),
      durationMs: 5000,
      summary: 'Client hangup summary',
    });
    expect(recDiffId.status).toBe(200);
    expect(recDiffId.body.callId).toBe(sess.callId);
    expect(recDiffId.body.entryId).toBe(before[0]!.id);
    expect(recDiffId.body.deduplicated).toBe(true);

    // Another hangup retry without any callId at all
    const recNoId = await call('recordVoiceCall', {
      agentId: bot.id,
      durationMs: 6500,
    });
    expect(recNoId.status).toBe(200);
    expect(recNoId.body.callId).toBe(sess.callId);
    expect(recNoId.body.entryId).toBe(before[0]!.id);
    expect(recNoId.body.deduplicated).toBe(true);

    expect(getVoiceCallRows(bot.id)).toHaveLength(1);
    const after = getVoiceReceipts(bot.id);
    expect(after).toHaveLength(1);
    expect(after[0]!.callId).toBe(sess.callId);
    expect(after[0]!.call?.callId).toBe(sess.callId);
    expect(after[0]!.summary).toBe('Client hangup summary');
    expect(after[0]!.durationMs).toBe(6500);
    expect(after[0]!.turns).toHaveLength(2);
  });

  it('deduplicates when POST /api/recordVoiceCall races ahead of WS close while call is still open', async () => {
    const bot = (await call('createAgent', { name: 'VoiceRaceBot' })).body.agent;
    const sess = await createVoiceSession(bot.id);

    let rpcResult: any = null;
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(sess.websocketUrl, [`xai-client-secret.${sess.clientSecret}`]);
      ws.on('error', reject);
      ws.on('message', async (data) => {
        const msg = JSON.parse(data.toString('utf8')) as { type: string };
        if (msg.type === 'conversation.created') {
          ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: Buffer.alloc(960, 5).toString('base64') }));
          ws.send(JSON.stringify({ type: 'input_audio_buffer.commit', text: 'Race condition test' }));
        } else if (msg.type === 'response.done') {
          // Simulate client firing POST /api/recordVoiceCall BEFORE WS close finishes
          rpcResult = (
            await call('recordVoiceCall', {
              agentId: bot.id,
              callId: 'client-race-id',
              startedAtMs: Date.now() - 4000,
              endedAtMs: Date.now(),
              durationMs: 4000,
              summary: 'Concurrent hangup summary',
              turns: [{ speaker: 'user', text: 'Race condition test', timestampMs: Date.now() - 2000, hasCachedAudio: false }],
            })
          ).body;
          ws.close(1000, 'hangup');
        }
      });
      ws.on('close', () => setTimeout(resolve, 40));
    });

    expect(rpcResult?.ok).toBe(true);
    expect(rpcResult?.callId).toBe(sess.callId);

    // Strictly 1 voice_calls row and 1 transcript receipt with merged data from both RPC & WS close
    expect(getVoiceCallRows(bot.id)).toHaveLength(1);
    const receipts = getVoiceReceipts(bot.id);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.id).toBe(rpcResult.entryId);
    expect(receipts[0]!.callId).toBe(sess.callId);
    expect(receipts[0]!.call?.callId).toBe(sess.callId);
    expect(receipts[0]!.summary).toBe('Concurrent hangup summary');
    expect(receipts[0]!.durationMs).toBeGreaterThanOrEqual(4000);
    // Both WS turns present and user turn upgraded to hasCachedAudio: true by WS close
    expect(receipts[0]!.turns).toHaveLength(2);
    expect(receipts[0]!.turns[0].hasCachedAudio).toBe(true);
    expect(receipts[0]!.turns[1].speaker).toBe('assistant');
  });

  it('deduplicates concurrent recordVoiceCall RPCs and preserves separate receipts when > 10s apart or across different agents/users', async () => {
    const botA = (await call('createAgent', { name: 'BotA' })).body.agent;
    const botB = (await call('createAgent', { name: 'BotB' })).body.agent;
    const now = Date.now();

    // Concurrent RPC calls for the same call (no callId)
    const [r1, r2] = await Promise.all([
      call('recordVoiceCall', {
        agentId: botA.id,
        startedAtMs: now - 3000,
        endedAtMs: now,
        durationMs: 3000,
        summary: 'Concurrent call A',
      }),
      call('recordVoiceCall', {
        agentId: botA.id,
        startedAtMs: now - 3000,
        endedAtMs: now + 200,
        durationMs: 3200,
      }),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r2.body.entryId).toBe(r1.body.entryId);
    expect(r2.body.callId).toBe(r1.body.callId);
    expect(getVoiceReceipts(botA.id)).toHaveLength(1);

    // A genuinely later call (> 10s later) for the same (agentId, userId) MUST append a second receipt
    const rLater = await call('recordVoiceCall', {
      agentId: botA.id,
      startedAtMs: now + 15_000,
      endedAtMs: now + 20_000,
      durationMs: 5000,
      summary: 'Follow-up call',
    });
    expect(rLater.status).toBe(200);
    expect(rLater.body.entryId).not.toBe(r1.body.entryId);
    expect(rLater.body.deduplicated).toBe(false);
    expect(getVoiceReceipts(botA.id)).toHaveLength(2);

    // Same timestamp window on a different agent MUST NOT collide
    const rOtherAgent = await call('recordVoiceCall', {
      agentId: botB.id,
      startedAtMs: now - 3000,
      endedAtMs: now,
      durationMs: 3000,
    });
    expect(rOtherAgent.status).toBe(200);
    expect(rOtherAgent.body.deduplicated).toBe(false);
    expect(getVoiceReceipts(botB.id)).toHaveLength(1);

    // Same agent, different user (member owns bot, admin also has access) within 10s MUST NOT collide across users
    const sharedBot = (await call('createAgent', { name: 'SharedVoiceBot' }, memberToken)).body.agent;
    const rAdmin = await call(
      'recordVoiceCall',
      { agentId: sharedBot.id, startedAtMs: now - 2000, endedAtMs: now, durationMs: 2000 },
      adminToken,
    );
    const rMember = await call(
      'recordVoiceCall',
      { agentId: sharedBot.id, startedAtMs: now - 2000, endedAtMs: now + 500, durationMs: 2500 },
      memberToken,
    );
    expect(rAdmin.status).toBe(200);
    expect(rMember.status).toBe(200);
    expect(rMember.body.entryId).not.toBe(rAdmin.body.entryId);
    expect(rMember.body.deduplicated).toBe(false);
    expect(getVoiceReceipts(sharedBot.id)).toHaveLength(2);
  });
});

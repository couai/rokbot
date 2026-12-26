import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { uuid } from '../src/util/ids.js';
import { generateArtisticAvatarPng, makeDemoPng } from '../src/util/png.js';

function readPngDimensions(buf: Buffer): { width: number; height: number } {
  expect(buf.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
  expect(buf.subarray(12, 16).toString('ascii')).toBe('IHDR');
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

describe('Round 6: /avatars/:id, artistic AI avatars, voice transcript persistence, group chat & sidebarSections', () => {
  let tmpDir: string;
  let server: HostServer;
  let token: string;

  const call = async (method: string, body: unknown = {}, tk = token, extraHeaders: Record<string, string> = {}) => {
    const r = await fetch(`${server.url}/api/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tk}`, ...extraHeaders },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: (await r.json().catch(() => null)) as any };
  };

  const http = async (m: string, p: string, body?: unknown, tk?: string) => {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (tk) headers.Authorization = `Bearer ${tk}`;
    const r = await fetch(`${server.url}${p}`, {
      method: m,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return r;
  };

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-r6-'));
    server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true });
    server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await server.start(false);
    token = server.auth.pair(
      { deviceName: 'Desktop', platform: 'desktop', clientDeviceId: 'r6-admin', password: 'password123' },
      server.url,
    ).token;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('GET /avatars/:id serves 200 image/png without Bearer auth after setAgentAvatarBytes and 404 after clearing', async () => {
    const created = await call('createAgent', { name: 'AvatarBot' });
    expect(created.status).toBe(200);
    const agentId = created.body.agent.id as string;

    // Before custom avatar: 404 (no fake fallback PNG)
    const beforeRes = await http('GET', `/avatars/${agentId}`);
    expect(beforeRes.status).toBe(404);

    // Path traversal / unknown IDs return 404
    const travRes = await http('GET', '/avatars/..%2F..%2Fetc%2Fpasswd');
    expect(travRes.status).toBe(404);

    // Upload custom PNG via setAgentAvatarBytes
    const png = makeDemoPng(64, 64);
    const spy = vi.spyOn(server.bus, 'publish');
    const setRes = await call('setAgentAvatarBytes', { id: agentId, pngBase64: png.toString('base64') });
    expect(setRes.status).toBe(200);
    expect(setRes.body.avatarVersion).toBe(2);
    const signedUrl = setRes.body.avatarUrl as string;
    expect(signedUrl).toContain(`/avatars/${agentId}?v=2&sig=`);
    expect(setRes.body.avatarDataUrl).toMatch(/^data:image\/png;base64,/);

    // Unsigned unauthenticated GET /avatars/:id MUST return 404 (no agent ID enumeration)
    const unsignedRes = await http('GET', `/avatars/${agentId}?v=2`);
    expect(unsignedRes.status).toBe(404);

    // Signed GET /avatars/:id?v=2&sig=... WITHOUT Authorization header returns 200
    const getRes = await http('GET', signedUrl);
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get('content-type')).toBe('image/png');
    expect(getRes.headers.get('cache-control')).toBe('private, max-age=3600');
    expect(getRes.headers.get('etag')).toBe('"av-2"');
    const fetchedBuf = Buffer.from(await getRes.arrayBuffer());
    expect(fetchedBuf.equals(png)).toBe(true);

    // ETag conditional 304
    const notMod = await fetch(`${server.url}${signedUrl}`, {
      headers: { 'If-None-Match': '"av-2"' },
    });
    expect(notMod.status).toBe(304);
    expect(notMod.headers.get('etag')).toBe('"av-2"');

    // Clear avatar via pngBase64: ""
    spy.mockClear();
    const clearRes = await call('setAgentAvatarBytes', { id: agentId, pngBase64: '' });
    expect(clearRes.status).toBe(200);
    expect(clearRes.body.avatarVersion).toBeNull();
    expect(clearRes.body.avatarUrl).toBeNull();
    expect(clearRes.body.avatarDataUrl).toBeNull();
    expect(server.db.getAgentRecord(agentId)?.avatarPath).toBeNull();
    expect(server.db.getAgentRecord(agentId)?.avatarVersion).toBe(3);

    // SSE agent-upserted broadcast reflects cleared state immediately
    const upsertCall = spy.mock.calls.find((c) => c[0] === 'agent-upserted' && (c[1] as any)?.activeAgentId === agentId);
    expect(upsertCall).toBeTruthy();
    const pushedAgent = (upsertCall![1] as any).agent;
    expect(pushedAgent.avatarUrl).toBeNull();
    expect(pushedAgent.avatarDataUrl).toBeNull();
    expect(pushedAgent.avatarVersion).toBeNull();

    // GET /avatars/:id now returns 404
    const afterClearRes = await http('GET', `/avatars/${agentId}?v=3`);
    expect(afterClearRes.status).toBe(404);
  });

  it('POST /local/avatar/generate produces distinct valid 256x256 PNGs for different prompts', async () => {
    const prompts = [
      '一只可爱的橘猫',
      '赛博朋克霓虹风格',
      '深邃星空与星系',
      '未来科幻机器人机甲',
      '樱花粉色治愈头像',
    ];
    const buffers: Buffer[] = [];
    for (const prompt of prompts) {
      const r = await http('POST', '/local/avatar/generate', { prompt }, token);
      expect(r.status).toBe(200);
      const json = (await r.json()) as { ok: boolean; imageBase64: string; dataUrl: string };
      expect(json.ok).toBe(true);
      expect(json.dataUrl).toBe(`data:image/png;base64,${json.imageBase64}`);
      const buf = Buffer.from(json.imageBase64, 'base64');
      expect(readPngDimensions(buf)).toEqual({ width: 256, height: 256 });
      buffers.push(buf);
    }

    // Every distinct prompt produces genuinely distinct PNG output
    const uniqueBase64 = new Set(buffers.map((b) => b.toString('base64')));
    expect(uniqueBase64.size).toBe(prompts.length);

    // Direct helper is deterministic for the same prompt
    const a1 = generateArtisticAvatarPng('海洋与森林', 256);
    const a2 = generateArtisticAvatarPng('海洋与森林', 256);
    expect(a1.equals(a2)).toBe(true);
  });

  it('Voice WebSocket keeps turns encapsulated inside voice-call receipt without leaking chat messages', async () => {
    const created = await call('createAgent', { name: '小助手Nova' });
    const agentId = created.body.agent.id as string;

    const sessRes = await http('POST', '/local/voice/session', { agentId, audioProcessing: 'native-aec-v1' }, token);
    expect(sessRes.status).toBe(200);
    const sess = (await sessRes.json()) as { clientSecret: string; websocketUrl: string };

    const spy = vi.spyOn(server.bus, 'publish');
    const wsEvents: { type: string; [k: string]: unknown }[] = [];

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(sess.websocketUrl, [`xai-client-secret.${sess.clientSecret}`]);
      let turn = 0;
      ws.on('error', reject);
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString('utf8')) as { type: string; [k: string]: unknown };
        wsEvents.push(msg);
        if (msg.type === 'conversation.created') {
          turn = 1;
          ws.send(
            JSON.stringify({
              type: 'conversation.item.create',
              item: {
                role: 'user',
                content: [{ type: 'input_text', text: '请帮我总结今天的项目进度' }],
              },
            }),
          );
        } else if (msg.type === 'response.done' && turn === 1) {
          turn = 2;
          ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: Buffer.alloc(320).toString('base64') }));
          ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
        } else if (msg.type === 'response.done' && turn === 2) {
          ws.close();
          setTimeout(resolve, 40);
        }
      });
    });

    // Verify WS event types emitted
    const types = wsEvents.map((e) => e.type);
    expect(types).toContain('conversation.item.input_audio_transcription.completed');
    expect(types).toContain('response.created');
    expect(types).toContain('response.audio_transcript.delta');
    expect(types).toContain('response.audio.delta');
    expect(types).toContain('response.audio.done');
    expect(types).toContain('response.done');

    // Verify turns do NOT leak into formal chat transcript messages and are saved on the single voice-call receipt
    const tail = server.db.getTranscriptTail(agentId, undefined, 50).entries;
    const userMsgs = tail.filter((e) => e.kind === 'message' && (e as any).role === 'user');
    const botMsgs = tail.filter((e) => e.kind === 'send-message');
    expect(userMsgs).toHaveLength(0);
    expect(botMsgs).toHaveLength(0);

    const receipts = tail.filter((e) => e.kind === 'voice-call') as any[];
    expect(receipts).toHaveLength(1);
    expect(receipts[0].turns).toHaveLength(4);
    expect(receipts[0].turns[0].speaker).toBe('user');
    expect(receipts[0].turns[0].text).toBe('请帮我总结今天的项目进度');
    expect(receipts[0].turns[1].speaker).toBe('assistant');
    expect(receipts[0].turns[1].text).toContain('小助手Nova');
    expect(receipts[0].turns[1].text).toContain('项目进度');
    expect(receipts[0].turns[2].speaker).toBe('user');
    expect(receipts[0].turns[2].text).toBe('语音对话输入');
    expect(receipts[0].turns[3].speaker).toBe('assistant');
    expect(receipts[0].turns[3].text).toContain('小助手Nova');

    // Verify SSE transcript receipt event + agent-upserted published
    const transcriptEvents = spy.mock.calls.filter(
      (c) =>
        c[0] === 'transcript' &&
        (c[1] as any)?.type === 'appended' &&
        (c[1] as any)?.agentId === agentId &&
        (c[1] as any)?.entry?.kind === 'voice-call',
    );
    expect(transcriptEvents.length).toBe(1);
    const upsertEvents = spy.mock.calls.filter(
      (c) => c[0] === 'agent-upserted' && (c[1] as any)?.activeAgentId === agentId,
    );
    expect(upsertEvents.length).toBeGreaterThanOrEqual(2);
  });

  it('Group chat validates 2..6 non-group members, handles @mention + multi-bot reply with author and lastMessageAuthorId', async () => {
    const b1 = (await call('createAgent', { name: 'Alpha' })).body.agent;
    const b2 = (await call('createAgent', { name: 'Beta' })).body.agent;
    const b3 = (await call('createAgent', { name: 'Gamma' })).body.agent;

    // Reject < 2 distinct members
    const bad1 = await call('createGroup', { name: 'Solo', memberAgentIds: [b1.id] });
    expect(bad1.status).toBe(400);
    const badDup = await call('createGroup', { name: 'Dup', memberAgentIds: [b1.id, b1.id] });
    expect(badDup.status).toBe(400);

    // Valid group creation: avatarStyle='orb', broadcasts agent-upserted
    const spy = vi.spyOn(server.bus, 'publish');
    const grpRes = await call('createGroup', { name: 'R6 Squad', memberAgentIds: [b1.id, b2.id, b3.id] });
    expect(grpRes.status).toBe(200);
    const grp = grpRes.body.agent;
    expect(grp.isGroup).toBe(true);
    expect(grp.avatarStyle).toBe('orb');
    expect(grp.memberIds).toEqual([b1.id, b2.id, b3.id]);
    expect(spy.mock.calls.some((c) => c[0] === 'agent-upserted' && (c[1] as any)?.activeAgentId === grp.id)).toBe(true);

    // Reject nested group as member
    const badNested = await call('createGroup', { name: 'Nested', memberAgentIds: [b1.id, grp.id] });
    expect(badNested.status).toBe(400);

    // 1. Explicit @mention routes only to mentioned speaker
    await call('sendPrompt', { agentId: grp.id, clientNonce: uuid(), prompt: 'Hey @Beta please check' });
    await server.kernel.drainAgent(grp.id);
    const tailMention = server.db.getTranscriptTail(grp.id, undefined, 50).entries;
    const mentionReplies = tailMention.filter((e) => e.kind === 'send-message') as any[];
    expect(mentionReplies).toHaveLength(1);
    expect(mentionReplies[0].author).toEqual({ id: b2.id, name: 'Beta', kind: 'agent' });
    expect(mentionReplies[0].message.content).toContain('Beta');

    const summaryAfterMention = (await call('getAgent', { id: grp.id })).body;
    expect(summaryAfterMention.lastMessageAuthorId).toBe(b2.id);

    // 2. Unmentioned prompt triggers distinct multi-bot replies & updates lastMessageAuthorId to latest speaker
    await call('sendPrompt', { agentId: grp.id, clientNonce: uuid(), prompt: 'Team sync update' });
    await server.kernel.drainAgent(grp.id);
    const tailAll = server.db.getTranscriptTail(grp.id, undefined, 50).entries;
    const allReplies = tailAll.filter((e) => e.kind === 'send-message') as any[];
    expect(allReplies).toHaveLength(4); // 1 from @Beta + 3 from Alpha, Beta, Gamma
    const round2 = allReplies.slice(1);
    expect(round2.map((r) => r.author)).toEqual([
      { id: b1.id, name: 'Alpha', kind: 'agent' },
      { id: b2.id, name: 'Beta', kind: 'agent' },
      { id: b3.id, name: 'Gamma', kind: 'agent' },
    ]);
    expect(new Set(round2.map((r) => r.message.content)).size).toBe(3);

    const summaryAfterMulti = (await call('getAgent', { id: grp.id })).body;
    expect(summaryAfterMulti.lastMessageAuthorId).toBe(b3.id);
  });

  it('setHostSettings validates and persists sidebarSections cleanly for both admin and member users', async () => {
    // Reject non-array sidebarSections
    const invalid = await call('setHostSettings', { sidebarSections: 'not-an-array' });
    expect(invalid.status).toBe(400);

    const adminSections = [
      { id: 'sec-work', name: 'Work Bots', agentIds: ['main', 'bot-1', 'main'], collapsed: false },
      { id: 'sec-fun', name: 'Creative', agentIds: ['bot-2'], collapsed: true },
    ];
    const savedAdmin = await call('setHostSettings', { sidebarSections: adminSections });
    expect(savedAdmin.status).toBe(200);
    expect(savedAdmin.body.sidebarSections).toEqual([
      { id: 'sec-work', title: 'Work Bots', name: 'Work Bots', agentIds: ['main', 'bot-1'], collapsed: false },
      { id: 'sec-fun', title: 'Creative', name: 'Creative', agentIds: ['bot-2'], collapsed: true },
    ]);

    // Reload for admin
    const reloadedAdmin = await call('getHostSettings');
    expect(reloadedAdmin.body.sidebarSections).toEqual(savedAdmin.body.sidebarSections);

    // Member user can persist their own sidebarSections independently
    server.auth.createUser({ username: 'member1', password: 'member-password-1', role: 'member' });
    const memberToken = server.auth.pair(
      { deviceName: 'Phone', platform: 'ios', clientDeviceId: 'r6-member', username: 'member1', password: 'member-password-1' },
      server.url,
    ).token;

    expect((await call('getHostSettings', {}, memberToken)).body.sidebarSections).toEqual([]);
    const memberSections = [{ id: 'sec-m1', name: 'My Group', agentIds: ['bot-m1'] }];
    const savedMember = await call('setHostSettings', { sidebarSections: memberSections }, memberToken);
    expect(savedMember.status).toBe(200);
    expect(savedMember.body.sidebarSections).toEqual([
      { id: 'sec-m1', title: 'My Group', name: 'My Group', agentIds: ['bot-m1'] },
    ]);
    expect((await call('getHostSettings', {}, memberToken)).body.sidebarSections).toEqual([
      { id: 'sec-m1', title: 'My Group', name: 'My Group', agentIds: ['bot-m1'] },
    ]);

    // Does not clobber admin sections
    expect((await call('getHostSettings')).body.sidebarSections).toEqual(savedAdmin.body.sidebarSections);
  });
});

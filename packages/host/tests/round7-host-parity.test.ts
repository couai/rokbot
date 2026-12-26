import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import {
  AgentProgressSnapshotResponseSchema,
  CanvasMetadataSchema,
  HostHttpClient,
  HostSettingsSchema,
  isEntryDeletable,
  NotificationSettingsSchema,
  SearchMessagesResponseSchema,
  TaskProgressOverviewResponseSchema,
  UserProfileSchema,
  VoiceOptionsResponseSchema,
  VoiceReplayResponseSchema,
} from '@rokbot/protocol';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { isBlockedIp, parseHtmlMetadata } from '../src/server/link-preview.js';
import { isValidWavBuffer } from '../src/server/voice.js';
import { uuid } from '../src/util/ids.js';
import { makeDemoPng } from '../src/util/png.js';

describe('Round 7 Host & Protocol Parity', () => {
  let tmpDir: string;
  let server: HostServer;
  let adminToken: string;
  let memberToken: string;
  let adminClient: HostHttpClient;

  const call = async (method: string, body: unknown = {}, tk = adminToken) => {
    const r = await fetch(`${server.url}/api/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tk}` },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: (await r.json().catch(() => null)) as any };
  };

  const req = async (
    method: string,
    p: string,
    body?: unknown,
    tk: string | null = adminToken,
    extraHeaders: Record<string, string> = {},
  ) => {
    const headers: Record<string, string> = { ...extraHeaders };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (tk) headers.Authorization = `Bearer ${tk}`;
    return fetch(`${server.url}${p}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual',
    });
  };

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-r7-'));
    server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true });
    server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin Boss', password: 'password123' });
    server.auth.createUser({ username: 'member', displayName: 'Member Alice', password: 'member-password', role: 'member' });
    await server.start(false);
    adminToken = server.auth.login(
      { deviceName: 'Admin Mac', platform: 'desktop', clientDeviceId: 'r7-admin-1', username: 'admin', password: 'password123' },
      server.url,
    ).token;
    memberToken = server.auth.login(
      { deviceName: 'Member Phone', platform: 'android', clientDeviceId: 'r7-member-1', username: 'member', password: 'member-password' },
      server.url,
    ).token;
    adminClient = new HostHttpClient({ baseUrl: server.url, token: adminToken });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('1. redirects GET/HEAD /web -> /web/ and /admin -> /admin/ with 302 + Cache-Control: no-store', async () => {
    const rWeb = await req('GET', '/web?tab=chat', undefined, null);
    expect(rWeb.status).toBe(302);
    expect(rWeb.headers.get('location')).toBe('/web/?tab=chat');
    expect(rWeb.headers.get('cache-control')).toBe('no-store');

    const rWebHead = await req('HEAD', '/web', undefined, null);
    expect(rWebHead.status).toBe(302);
    expect(rWebHead.headers.get('location')).toBe('/web/');

    const rAdmin = await req('GET', '/admin?view=models', undefined, null);
    expect(rAdmin.status).toBe(302);
    expect(rAdmin.headers.get('location')).toBe('/admin/?view=models');
    expect(rAdmin.headers.get('cache-control')).toBe('no-store');

    const rAdminSlash = await req('GET', '/admin/', undefined, null);
    expect(rAdminSlash.status).toBe(200);
  });

  it('2. sanitizes sidebarSections (title+name, 32-char limit, cross-section dedupe) and persists user-scoped settings + SSE scoping', async () => {
    const spy = vi.spyOn(server.bus, 'publish');

    // Accepts title-only, collapses newlines/control chars, deduplicates agentIds across sections
    const saved = await call('setHostSettings', {
      sidebarSections: [
        { id: 's1', title: '  Work\n\t\x07  Team  ', agentIds: ['main', 'bot-a', 'main'] },
        { id: 's2', name: 'Personal', agentIds: ['bot-a', 'bot-b'], collapsed: true },
      ],
      collapsedSectionIds: ['pending', '__pinned__', 'pending', ''],
      hapticFeedbackEnabled: false,
      botColorInChatEnabled: true,
      notificationSound: 'ping-4-chime-a',
      playNotificationSound: false,
    });
    expect(saved.status).toBe(200);
    const parsed = HostSettingsSchema.parse(saved.body);
    expect(parsed.sidebarSections).toEqual([
      { id: 's1', title: 'Work Team', name: 'Work Team', agentIds: ['main', 'bot-a'] },
      { id: 's2', title: 'Personal', name: 'Personal', agentIds: ['bot-b'], collapsed: true },
    ]);
    expect(parsed.collapsedSectionIds).toEqual(['pending', '__pinned__']);
    expect(parsed.hapticFeedbackEnabled).toBe(false);
    expect(parsed.botColorInChatEnabled).toBe(true);
    expect(parsed.notificationSound).toBe('ping-4-chime-a');
    expect(parsed.playNotificationSound).toBe(false);

    // SSE host-settings for user-scoped keys MUST be scoped to admin's own userId (not undefined)
    const adminUser = server.db.getUserByUsername('admin')!;
    const hsEvt = spy.mock.calls.find((c) => c[0] === 'host-settings');
    expect(hsEvt).toBeTruthy();
    expect((hsEvt![2] as { ownerUserId?: string }).ownerUserId).toBe(adminUser.id);

    // Reject > 32 char title and invalid notificationSound
    const tooLong = await call('setHostSettings', {
      sidebarSections: [{ id: 's3', title: 'A'.repeat(33), agentIds: [] }],
    });
    expect(tooLong.status).toBe(400);

    const badSound = await call('setHostSettings', { notificationSound: 'invalid-sound' });
    expect(badSound.status).toBe(400);

    // Member can persist their own collapsedSectionIds & user-scoped preferences independently
    const mRes = await call(
      'setHostSettings',
      { collapsedSectionIds: ['read'], hapticFeedbackEnabled: false, botColorInChatEnabled: true },
      memberToken,
    );
    expect(mRes.status).toBe(200);
    expect(mRes.body.collapsedSectionIds).toEqual(['read']);
    expect((await call('getHostSettings', {}, adminToken)).body.collapsedSectionIds).toEqual(['pending', '__pinned__']);
  });

  it('3. searchMessages, /local/search, searchAgents, searchConversation & searchFiles scan full plain-text history with centered snippets', async () => {
    const bot = (await call('createAgent', { name: 'NeedleFinder', title: 'Search Specialist' })).body.agent;

    // Seed 230 messages so entry #1 is beyond the old 200-row tail cap!
    const earlyText = `${'prefix padding '.repeat(12)}QUANTUM_NEEDLE_ALPHA${' suffix padding'.repeat(12)}`;
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'message',
      id: 'early-1',
      role: 'user',
      content: earlyText,
      timestampMs: 1_000,
    });
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'message',
      id: 'branched-1',
      role: 'user',
      content: 'QUANTUM_NEEDLE_ALPHA in branched entry',
      branched: true,
      timestampMs: 1_500,
    });
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'tool-call',
      id: 'tc-noise',
      name: 'QUANTUM_NEEDLE_ALPHA',
      timestampMs: 1_600,
    });
    for (let i = 0; i < 225; i++) {
      server.db.appendTranscriptEntry(bot.id, {
        kind: 'send-message',
        id: `filler-${i}`,
        message: { type: 'text', content: `routine filler line #${i}` },
        timestampMs: 2_000 + i,
      });
    }

    // Must NOT match JSON structural keys like "timestampMs" or "send-message"
    const keySearch = await call('searchMessages', { query: 'timestampMs' });
    expect(keySearch.status).toBe(200);
    expect(keySearch.body.matches).toEqual([]);

    // Must find the early message > 200 rows back, skip branched & tool-call noise, and center snippet
    const res = await adminClient.searchMessages({ query: 'QUANTUM_NEEDLE_ALPHA' });
    const parsed = SearchMessagesResponseSchema.parse(res);
    expect(parsed.ok).toBe(true);
    expect(parsed.matches).toHaveLength(1);
    const hit = parsed.matches![0]!;
    expect(hit.entryId).toBe('early-1');
    expect(hit.agentId).toBe(bot.id);
    expect(hit.agentName).toBe('NeedleFinder');
    expect(hit.role).toBe('user');
    expect(hit.seq).toBe(1);
    expect(hit.timestamp).toBe(1_000);
    expect(hit.timestampMs).toBe(1_000);
    expect(hit.snippet).toContain('QUANTUM_NEEDLE_ALPHA');
    expect(hit.snippet!.slice(hit.matchStart, hit.matchEnd)).toBe('QUANTUM_NEEDLE_ALPHA');
    expect(parsed.coverage?.kind).toBe('complete');

    // GET & POST /local/search match bots too
    const localGet = await req('GET', '/local/search?q=NeedleFinder');
    expect(localGet.status).toBe(200);
    const localGetJson = (await localGet.json()) as any;
    expect(localGetJson.bots).toHaveLength(1);
    expect(localGetJson.bots[0].agentId).toBe(bot.id);

    const localPost = await req('POST', '/local/search', { query: 'QUANTUM_NEEDLE_ALPHA', agentId: bot.id });
    expect(localPost.status).toBe(200);
    expect(((await localPost.json()) as any).matches).toHaveLength(1);

    // searchFiles alias
    const filesRes = await call('searchFiles', { query: 'nonexistent' });
    expect(filesRes.status).toBe(200);
    expect(filesRes.body.ok).toBe(true);
    expect(filesRes.body.coverage.kind).toBe('complete');
  });

  it('4. supports editMessage, regenerateMessage, branchConversation, rollback hardening, card delete protection & SSE fixes', async () => {
    const bot = (await call('createAgent', { name: 'EditBot' })).body.agent;
    await call('sendPrompt', { agentId: bot.id, clientNonce: uuid(), prompt: 'Hello EditBot status check' });
    await server.kernel.drainAgent(bot.id);

    const tail1 = server.db.getTranscriptTail(bot.id, undefined, 50).entries;
    const userEntry = tail1.find((e) => e.kind === 'message' && (e as any).role === 'user')!;
    const botEntry = tail1.find((e) => e.kind === 'send-message' && (e as any).message?.type === 'text')!;

    // Protect approval / form / widget cards in isEntryDeletable
    const approvalCard = server.db.appendTranscriptEntry(bot.id, {
      kind: 'send-message',
      id: 'apr-protect',
      message: { type: 'auto-review-approval', approval: { status: 'pending', title: 'Run cmd' } },
      timestampMs: Date.now(),
    });
    const formCard = server.db.appendTranscriptEntry(bot.id, {
      kind: 'send-message',
      id: 'form-protect',
      message: { type: 'user-form', form: { title: 'Details', fields: [] } },
      timestampMs: Date.now() + 1,
    });
    expect(isEntryDeletable(approvalCard)).toBe(false);
    expect(isEntryDeletable(formCard)).toBe(false);

    // Delete endpoint skips protected cards and emits { type: 'removed', agentId, entryIds }
    const spy = vi.spyOn(server.bus, 'publish');
    const delRes = await req('POST', '/local/messages/delete', {
      agentId: bot.id,
      ids: [approvalCard.id, formCard.id, botEntry.id],
    });
    expect(delRes.status).toBe(200);
    const delJson = (await delRes.json()) as { deletedIds: string[] };
    expect(delJson.deletedIds).toEqual([botEntry.id]);
    const removedEvt = spy.mock.calls.find((c) => c[0] === 'transcript' && (c[1] as any).type === 'removed');
    expect(removedEvt).toBeTruthy();
    expect((removedEvt![1] as any).agentId).toBe(bot.id);
    expect((removedEvt![1] as any).entryIds).toEqual([botEntry.id]);

    // Edit user message with rerun=true (via PATCH /local/messages/:entryId)
    const editRes = await req('PATCH', `/local/messages/${userEntry.id}`, {
      agentId: bot.id,
      content: 'Edited prompt for rerun',
      rerun: true,
    });
    expect(editRes.status).toBe(200);
    const editJson = (await editRes.json()) as any;
    expect(editJson.ok).toBe(true);
    expect(editJson.entry.content).toBe('Edited prompt for rerun');
    expect(typeof editJson.entry.editedAtMs).toBe('number');
    await server.kernel.drainAgent(bot.id);

    // Regenerate latest assistant turn
    const regenRes = await adminClient.regenerateMessage({ agentId: bot.id });
    expect(regenRes.ok).toBe(true);
    expect(regenRes.accepted).toBe(true);
    expect(regenRes.branchedIds.length).toBeGreaterThan(0);
    await server.kernel.drainAgent(bot.id);

    const tailAfterRegen = server.db.getTranscriptTail(bot.id, undefined, 100).entries;
    const latestReply = tailAfterRegen.filter((e) => e.kind === 'send-message' && !(e as any).branched).pop() as any;
    expect(latestReply).toBeTruthy();
    expect(typeof latestReply.regeneratedFromEntryId).toBe('string');

    // Rollback expires pending approvals and clears awaitingUserResponse
    const pendingApr = server.db.appendTranscriptEntry(bot.id, {
      kind: 'send-message',
      id: 'apr-rollback-1',
      message: { type: 'auto-review-approval', approval: { status: 'pending', title: 'Deploy' } },
      timestampMs: Date.now() + 10,
    });
    server.db.db
      .prepare(
        "INSERT INTO approvals (id, agent_id, entry_id, approval_type, status, created_at_ms) VALUES (?, ?, ?, 'auto-review-approval', 'pending', ?)",
      )
      .run(uuid(), bot.id, pendingApr.id, Date.now());
    server.db.updateAgentFields(bot.id, { awaitingUserResponse: { kind: 'approval', entryId: pendingApr.id } });
    const rbRes = await call('rollBackConversation', { id: bot.id, toEntryId: latestReply.id });
    expect(rbRes.status).toBe(200);
    const aprStatus = server.db.db
      .prepare('SELECT status FROM approvals WHERE entry_id = ?')
      .get(pendingApr.id) as { status: string };
    expect(aprStatus.status).toBe('expired');
    expect(server.db.getAgentRecord(bot.id)?.awaitingUserResponse).toBeNull();

    // Fork / branch conversation into a new bot
    const branchRes = await adminClient.branchConversation({
      id: bot.id,
      toEntryId: latestReply.id,
      name: 'Forked Timeline',
    });
    expect(branchRes.ok).toBe(true);
    expect(branchRes.agent.name).toBe('Forked Timeline');
    expect(branchRes.transcript.length).toBeGreaterThanOrEqual(2);

    // reactToMessage publishes transcript.updated with agentId
    spy.mockClear();
    await call('reactToMessage', { agentId: bot.id, entryId: latestReply.id, emoji: '🔥' });
    const reactEvt = spy.mock.calls.find((c) => c[0] === 'transcript' && (c[1] as any).type === 'updated');
    expect((reactEvt![1] as any).agentId).toBe(bot.id);

    // setAgentNotifyOnUpdates accepts isEnabled alias and emits agent-upserted
    spy.mockClear();
    const notifyRes = await call('setAgentNotifyOnUpdates', { id: bot.id, isEnabled: false });
    expect(notifyRes.status).toBe(200);
    expect(server.db.getAgentRecord(bot.id)?.notifyOnUpdatesEnabled).toBe(false);
    expect(spy.mock.calls.some((c) => c[0] === 'agent-upserted')).toBe(true);
  });

  it('5. supports voice options, preference hot-apply, WS call receipt persistence, recordVoiceCall, and valid RIFF/WAVE replay', async () => {
    const bot = (await call('createAgent', { name: 'VoiceBot' })).body.agent;

    // GET /local/voice/options
    const optRes = await adminClient.getVoiceOptions();
    const parsedOpt = VoiceOptionsResponseSchema.parse(optRes);
    expect(parsedOpt.automatic).toBe(true);
    expect(parsedOpt.speed).toEqual({ min: 0.5, max: 2.0, default: 1.0 });
    expect(parsedOpt.speeds).toEqual([0.75, 1.0, 1.25, 1.5]);

    // PUT /local/voice/preference when idle -> applied: false, accepts voice.id
    const prefIdle = await adminClient.setVoicePreference({ agentId: bot.id, voice: { id: 'nova', speed: 1.25 } });
    expect(prefIdle.ok).toBe(true);
    expect(prefIdle.applied).toBe(false);
    expect(prefIdle.voice.voiceId).toBe('nova');
    expect(prefIdle.voice.speed).toBe(1.25);

    // Start live voice WS session, hot-apply preference while connected, commit audio, close -> persists receipt
    const sess = await adminClient.createVoiceSession({ agentId: bot.id, voice: { id: 'nova', speed: 1.1 } });
    let hotApplyResponse: any = null;
    let sawSessionUpdated = false;

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(sess.websocketUrl, [`xai-client-secret.${sess.clientSecret}`]);
      ws.on('error', reject);
      ws.on('message', async (data) => {
        const msg = JSON.parse(data.toString('utf8')) as { type: string; session?: Record<string, unknown> };
        if (msg.type === 'conversation.created') {
          hotApplyResponse = await adminClient.setVoicePreference({ agentId: bot.id, voice: { id: 'shimmer', speed: 1.5 } });
        } else if (msg.type === 'session.updated' && msg.session?.voice === 'shimmer') {
          sawSessionUpdated = true;
          ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: Buffer.alloc(960, 7).toString('base64') }));
          ws.send(JSON.stringify({ type: 'input_audio_buffer.commit', text: 'Hello live voice' }));
        } else if (msg.type === 'response.done') {
          ws.close(1000, 'done');
        }
      });
      ws.on('close', () => setTimeout(resolve, 40));
    });

    expect(hotApplyResponse?.applied).toBe(true);
    expect(sawSessionUpdated).toBe(true);

    // Verify voice_calls + voice-call receipt persisted on close
    const callInfo = await adminClient.getVoiceCall(bot.id);
    expect(callInfo.active).toBe(false);
    expect(callInfo.lastCall).toBeTruthy();
    expect(callInfo.lastCall!.turns.length).toBe(2);

    // Replay cached user turn -> 200 source: 'cache' valid RIFF/WAVE
    const userReplay = await adminClient.replayVoice({ agentId: bot.id, speaker: 'user', text: 'Hello live voice' });
    const parsedUserReplay = VoiceReplayResponseSchema.parse(userReplay);
    expect(parsedUserReplay.source).toBe('cache');
    expect(parsedUserReplay.audioBase64).toBe(parsedUserReplay.audio);
    expect(isValidWavBuffer(Buffer.from(parsedUserReplay.audioBase64, 'base64'))).toBe(true);

    // Replay uncached user turn -> 404 cache_expired
    const expiredUser = await req('POST', '/local/voice/replay', {
      agentId: bot.id,
      speaker: 'user',
      text: 'never recorded phrase',
    });
    expect(expiredUser.status).toBe(404);
    expect(((await expiredUser.json()) as any).code).toBe('cache_expired');

    // Replay uncached assistant turn -> 200 source: 'tts' valid audible RIFF/WAVE
    const ttsReplay = await adminClient.replayVoice({
      agentId: bot.id,
      speaker: 'assistant',
      text: 'Synthesized demo reply',
      voice: { id: 'alloy', speed: 1.0 },
    });
    expect(ttsReplay.source).toBe('tts');
    const ttsBuf = Buffer.from(ttsReplay.audioBase64, 'base64');
    expect(isValidWavBuffer(ttsBuf)).toBe(true);
    expect(ttsBuf.subarray(44).some((b) => b !== 0)).toBe(true);

    // recordVoiceCall is idempotent by callId
    const rec1 = (await call('recordVoiceCall', {
      agentId: bot.id,
      callId: 'call-idemp-1',
      startedAtMs: 10_000,
      endedAtMs: 15_000,
      summary: 'Quick sync',
    })).body;
    const rec2 = (await call('recordVoiceCall', {
      agentId: bot.id,
      callId: 'call-idemp-1',
      startedAtMs: 10_000,
      endedAtMs: 15_000,
      summary: 'Quick sync',
    })).body;
    expect(rec1.ok).toBe(true);
    expect(rec2.entryId).toBe(rec1.entryId);
  });

  it('6. supports Canvas frame/public share/CRUD, Library Pins & Docs CRUD, and mobile-rpc dispatch + 404', async () => {
    // Canvas CRUD + appUrl + publicUrl
    const created = await adminClient.createCanvas({
      agentId: 'main',
      title: 'Sales Dashboard',
      html: '<h1>Hello Canvas</h1><script>window.__ok = 1;</script>',
    });
    const canvas = CanvasMetadataSchema.parse(created.canvas);
    expect(canvas.appUrl).toContain(`/canvas/app/${canvas.id}`);
    expect(canvas.publicUrl).toBeNull();

    const updated = await adminClient.updateCanvas(canvas.id, { title: 'Updated Dashboard' });
    expect(updated.canvas.title).toBe('Updated Dashboard');

    // Authenticated frame endpoint with nonce CSP & dark theme
    const frameRes = await req('GET', `/canvas/app/${canvas.id}/frame?theme=dark`);
    expect(frameRes.status).toBe(200);
    expect(frameRes.headers.get('content-type')).toContain('text/html');
    const csp = frameRes.headers.get('content-security-policy') ?? '';
    expect(csp).toContain('sandbox allow-scripts');
    expect(csp).toContain("script-src 'nonce-");
    expect(frameRes.headers.get('x-content-type-options')).toBe('nosniff');
    const frameHtml = await frameRes.text();
    expect(frameHtml).toContain('data-theme="dark"');
    expect(frameHtml).toContain('nonce="');

    // Publish public link & fetch WITHOUT auth
    const linkRes = await req('POST', `/local/canvases/${canvas.id}/link`, {});
    expect(linkRes.status).toBe(200);
    const linked = (await linkRes.json()) as { canvas: { publicToken: string; publicUrl: string } };
    expect(linked.canvas.publicToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(linked.canvas.publicUrl).toContain(`/canvas/${linked.canvas.publicToken}`);

    const pubRes = await req('GET', `/canvas/${linked.canvas.publicToken}`, undefined, null);
    expect(pubRes.status).toBe(200);
    expect(await pubRes.text()).toContain('Hello Canvas');

    // Disable publicCanvasSharingEnabled -> /canvas/:token returns 404 and /link returns 403
    await call('setHostSettings', { publicCanvasSharingEnabled: false });
    expect((await req('GET', `/canvas/${linked.canvas.publicToken}`, undefined, null)).status).toBe(404);
    expect((await req('POST', `/local/canvases/${canvas.id}/link`, {})).status).toBe(403);
    await call('setHostSettings', { publicCanvasSharingEnabled: true });

    // Library Pins CRUD + mobile-rpc
    const pinSet = await adminClient.setLibraryPin({
      agentId: 'main',
      targetKind: 'canvas',
      targetId: canvas.id,
      pinned: true,
      title: 'Updated Dashboard',
    });
    expect(pinSet.pins).toHaveLength(1);
    const pinListMob = await req('POST', '/local/mobile-rpc/ListRokBotLibraryPins', { agentId: 'main' });
    expect(pinListMob.status).toBe(200);
    expect(((await pinListMob.json()) as any).pins).toHaveLength(1);

    // Library Docs CRUD + GetDocumentPayload
    const docCreated = await adminClient.createDoc({
      agentId: 'main',
      title: 'Runbook',
      content: '# Step 1\nCheck logs',
    });
    expect(docCreated.doc.version).toBe(1);
    const docUpd = await adminClient.updateDoc(docCreated.doc.id, { content: '# Step 1\nUpdated' });
    expect(docUpd.doc.version).toBe(2);
    const docMob = await req('POST', '/local/mobile-rpc/GetDocumentPayload', { docId: docCreated.doc.id });
    expect(docMob.status).toBe(200);
    expect(((await docMob.json()) as any).doc.title).toBe('Runbook');

    // Unknown mobile-rpc MUST return 404 (not 200 catch-all!)
    const unknownMob = await req('POST', '/local/mobile-rpc/TotallyUnknownMethod', {});
    expect(unknownMob.status).toBe(404);
  });

  it('7. supports Tasks Progress CRUD/mutate/nudge and unified Proactive settings + promptHint trigger', async () => {
    const bot = (await call('createAgent', { name: 'DataResearcher', title: 'Research Analyst' })).body.agent;

    // Create, update, mark_done, mark_read, clear_done
    const c1 = await adminClient.mutateAgentTasks(bot.id, { op: 'create', key: 't1', title: 'Audit logs', status: 'in_progress' });
    const snap1 = AgentProgressSnapshotResponseSchema.parse(c1).snapshot;
    expect(snap1.agentId).toBe(bot.id);
    expect(snap1.tasks).toHaveLength(1);
    expect(snap1.activeProgress?.phase).toBe('waiting');

    const c2 = await adminClient.mutateAgentTasks(bot.id, { op: 'create', key: 't2', title: 'Approve deploy', status: 'for_review' });
    expect(c2.snapshot.activeProgress?.phase).toBe('blocked');
    expect(c2.snapshot.activeProgress?.blocked).toBe(1);

    const overview = TaskProgressOverviewResponseSchema.parse(await adminClient.getTasksOverview());
    const item = overview.items.find((i) => i.agentId === bot.id)!;
    expect(item.openTaskCount).toBe(2);
    expect(item.blockedTaskCount).toBe(1);

    await adminClient.mutateAgentTasks(bot.id, { op: 'mark_done', key: 't1', done: true });
    await adminClient.mutateAgentTasks(bot.id, { op: 'mark_read', key: 't1', read: true });
    const cleared = await adminClient.mutateAgentTasks(bot.id, { op: 'clear_done' });
    expect(cleared.snapshot.tasks.map((t) => t.key)).toEqual(['t2']);

    // Nudge enqueues a turn
    const nudgeRes = await req('POST', `/local/tasks/${bot.id}/nudge`, { note: 'Please finish deploy review' });
    expect(nudgeRes.status).toBe(200);
    expect(((await nudgeRes.json()) as any).nudged).toBe(true);
    await server.kernel.drainAgent(bot.id);

    // Unified proactive store: PUT /local/agents/:id/proactive <-> GET /local/proactive/settings
    await req('PUT', `/local/agents/${bot.id}/proactive`, {
      enabled: true,
      mode: 'task_only',
      customHint: 'Focus on milestones',
      maxDailyMessages: 6,
    });
    const bundle1 = await adminClient.getProactiveSettings();
    expect((bundle1.settings.bots[bot.id] as any).mode).toBe('task_only');
    const botEntry = bundle1.bots.find((b: any) => b.agentId === bot.id) as any;
    expect(botEntry.persona.archetype).toBe('researcher');
    expect(botEntry.effective.maxDaily).toBe(6);

    // Reverse sync: PUT /local/proactive/settings -> GET /local/agents/:id/proactive
    await adminClient.updateProactiveSettings({
      bots: { [bot.id]: { mode: 'full', maxDailyMessages: 9 } },
    });
    const singleGet = (await (await req('GET', `/local/agents/${bot.id}/proactive`)).json()) as any;
    expect(singleGet.config.mode).toBe('full');
    expect(singleGet.config.maxDailyMessages).toBe(9);

    // Trigger with Android's promptHint
    const trigRes = await req('POST', `/local/proactive/${bot.id}/trigger`, { promptHint: 'Android custom check-in' });
    expect(trigRes.status).toBe(200);
    const trigJson = (await trigRes.json()) as any;
    expect(trigJson.decision).toBe('sent');
    expect(trigJson.preview).toBe('Android custom check-in');
    expect(trigJson.archetype).toBe('researcher');
    await server.kernel.drainAgent(bot.id);

    // Daily sent counter incremented
    const bundle2 = await adminClient.getProactiveSettings();
    const botAfter = bundle2.bots.find((b: any) => b.agentId === bot.id) as any;
    expect(botAfter.state.dailySentCount).toBe(1);

    // Regression: unansweredCount stays accurate even when >25 tool-result entries follow the last user message
    const tUser = Date.now() - 60_000;
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'message',
      id: 'u-before-tools',
      role: 'user',
      content: 'run tools',
      timestampMs: tUser,
    });
    for (let i = 0; i < 30; i += 1) {
      server.db.appendTranscriptEntry(bot.id, {
        kind: 'tool-result',
        id: `tr-${i}`,
        toolName: 'shell',
        output: 'ok',
        timestampMs: tUser + 1000 + i,
      } as any);
    }
    const bundleAfterTools = await adminClient.getProactiveSettings();
    const botAfterTools = bundleAfterTools.bots.find((b: any) => b.agentId === bot.id) as any;
    expect(botAfterTools.state.unansweredCount).toBe(1);
  });

  it('8. enforces SSRF/DNS-rebinding blocklist, HTML parsing, CAPTCHA filter & validation on /local/link-preview', async () => {
    expect(isBlockedIp('127.0.0.1')).toBe(true);
    expect(isBlockedIp('10.0.0.5')).toBe(true);
    expect(isBlockedIp('169.254.169.254')).toBe(true);
    expect(isBlockedIp('172.16.0.1')).toBe(true);
    expect(isBlockedIp('192.168.1.1')).toBe(true);
    expect(isBlockedIp('100.64.0.1')).toBe(true);
    expect(isBlockedIp('::1')).toBe(true);
    expect(isBlockedIp('fc00::1')).toBe(true);
    expect(isBlockedIp('fe80::1')).toBe(true);
    expect(isBlockedIp('::ffff:127.0.0.1')).toBe(true);
    expect(isBlockedIp('93.184.216.34')).toBe(false);
    expect(isBlockedIp('2606:2800:220:1:248:1893:25c8:1946')).toBe(false);

    // Invalid / non-HTTP(S) / credential URLs return 400
    expect((await req('POST', '/local/link-preview', { url: 'ftp://example.com' })).status).toBe(400);
    expect((await req('POST', '/local/link-preview', { url: 'https://user:pass@example.com' })).status).toBe(400);

    // SSRF localhost & private IP return 200 { ok: true, preview: null }
    const ssrf1 = await req('POST', '/local/link-preview', { url: 'http://127.0.0.1:8080/secret' });
    expect(ssrf1.status).toBe(200);
    expect(((await ssrf1.json()) as any).preview).toBeNull();

    const ssrf2 = await req('GET', '/local/link-preview?url=http%3A%2F%2Flocalhost%2Fadmin');
    expect(ssrf2.status).toBe(200);
    expect(((await ssrf2.json()) as any).preview).toBeNull();

    // cacheOnly miss returns preview: null
    const miss = await adminClient.getLinkPreview({ url: 'https://example.com/article', cacheOnly: true });
    expect(miss.ok).toBe(true);
    expect(miss.cached).toBe(false);
    expect(miss.preview).toBeNull();

    // Metadata extraction + entity decoding + CAPTCHA gate detection
    const parsed = parseHtmlMetadata(
      '<html><head><title>Hello &amp; World</title><meta property="og:description" content="Clean&#39;s   desc"><link rel="canonical" href="/clean"></head></html>',
      new URL('https://example.com/raw'),
    );
    expect(parsed.title).toBe('Hello & World');
    expect(parsed.description).toBe("Clean's desc");
    expect(parsed.canonicalUrl).toBe('https://example.com/clean');
    expect(parsed.isGated).toBe(false);

    const captcha = parseHtmlMetadata('<title>Just a moment...</title><p>Verify you are human</p>', new URL('https://example.com'));
    expect(captcha.isGated).toBe(true);
  });

  it('9. isolates suggestions per user, honors busy/locale/prefetch/completionEnabled, and learns+clears habits', async () => {
    // Per-user isolation
    await adminClient.createQuickPhrase('Admin only phrase');
    const memberPhrases = (await (await req('GET', '/local/suggestions/phrases', undefined, memberToken)).json()) as any;
    expect(memberPhrases.quickPhrases.some((p: any) => p.text === 'Admin only phrase')).toBe(false);

    // Unknown phrase ID returns 404
    expect((await req('DELETE', '/local/suggestions/phrases/does-not-exist')).status).toBe(404);

    // Prefetch warms cache, then POST /local/suggestions returns cached: true with zh locale
    const pf = await req('POST', '/local/suggestions', { agentId: 'main', locale: 'zh-CN', prefetch: true });
    expect(pf.status).toBe(202);
    const sugZh = await adminClient.getSuggestions({ agentId: 'main', locale: 'zh-CN' });
    expect(sugZh.cached).toBe(true);
    expect(sugZh.aiSuggestions.some((s) => /[\u4e00-\u9fff]/.test(s))).toBe(true);

    // Busy agent returns source: 'busy' and empty aiSuggestions
    server.db.updateAgentFields('main', { isRunning: true });
    const sugBusy = await adminClient.getSuggestions({ agentId: 'main', locale: 'en' });
    expect(sugBusy.source).toBe('busy');
    expect(sugBusy.aiSuggestions).toEqual([]);
    server.db.updateAgentFields('main', { isRunning: false });

    // Habit learning from feedback + sendPrompt
    await adminClient.sendSuggestionFeedback({ action: 'tap', agentId: 'main', text: 'Deploy staging build now' });
    const habits1 = await adminClient.listSuggestionHabits();
    expect(habits1.total).toBeGreaterThanOrEqual(1);
    expect(habits1.items.some((h) => h.text === 'Deploy staging build now')).toBe(true);

    // Inline completion matches learned habit first, and honors completionEnabled: false
    const compHabit = await adminClient.getInlineCompletion({ agentId: 'main', text: 'Deploy stag' });
    expect(compHabit.source).toBe('habit');
    expect(compHabit.completion).toBe('ing build now');

    await adminClient.updateSuggestionsSettings({ completionEnabled: false });
    const compOff = await adminClient.getInlineCompletion({ agentId: 'main', text: 'Deploy stag' });
    expect(compOff.enabled).toBe(false);
    expect(compOff.completion).toBe('');
    expect(compOff.source).toBe('disabled');

    // Clear habits
    await adminClient.clearSuggestionHabits();
    const habits2 = await adminClient.listSuggestionHabits();
    expect(habits2.items).toEqual([]);
  });

  it('10. supports notification settings SSE initial frame, profile/avatar/ETag, self-devices, password rate-limit/revoke, CSV JSON, and admin session metadata', async () => {
    // Notification settings (frequency: 'action-needed', sound, playSound) + immediate initial SSE frame
    const nsPut = await adminClient.updateNotificationSettings({
      frequency: 'action-needed',
      sound: 'ping-3-double-tick',
      playSound: false,
    });
    const parsedNs = NotificationSettingsSchema.parse(nsPut);
    expect(parsedNs).toEqual({ frequency: 'action-needed', sound: 'ping-3-double-tick', playSound: false });

    const sseController = new AbortController();
    const sseRes = await fetch(`${server.url}/local/notification-settings/events`, {
      headers: { Authorization: `Bearer ${adminToken}` },
      signal: sseController.signal,
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const dec = new TextDecoder();
    let chunkText = '';
    while (!chunkText.includes('action-needed')) {
      const { value, done } = await reader.read();
      if (done) break;
      chunkText += dec.decode(value, { stream: true });
    }
    sseController.abort();
    expect(chunkText).toContain('"frequency":"action-needed"');
    expect(chunkText).toContain('"sound":"ping-3-double-tick"');

    // Notification sound preview WAV
    const wavRes = await req('GET', '/local/notification-sounds/ping-1-open-blip.wav');
    expect(wavRes.status).toBe(200);
    expect(isValidWavBuffer(Buffer.from(await wavRes.arrayBuffer()))).toBe(true);

    // Profile partial PUT, avatar 404 -> upload -> 200+ETag -> 304 -> DELETE -> 404
    expect((await req('GET', '/local/profile/avatar')).status).toBe(404);
    const profRename = UserProfileSchema.parse(await adminClient.updateProfile({ displayName: 'Boss Renamed' }));
    expect(profRename.displayName).toBe('Boss Renamed');
    expect(profRename.hostName).toBeTruthy();
    expect(profRename.role).toBe('admin');
    expect(profRename.updatedAt).toBeTruthy();

    const png = makeDemoPng(32, 32);
    const dataUrl = `data:image/png;base64,${png.toString('base64')}`;
    await adminClient.updateProfile({ avatarDataUrl: dataUrl });
    const av1 = await req('GET', '/local/profile/avatar');
    expect(av1.status).toBe(200);
    const etag = av1.headers.get('etag')!;
    expect(etag).toMatch(/^"uav-\d+"$/);
    const av304 = await req('GET', '/local/profile/avatar', undefined, adminToken, { 'If-None-Match': etag });
    expect(av304.status).toBe(304);
    await adminClient.deleteProfileAvatar();
    expect((await req('GET', '/local/profile/avatar')).status).toBe(404);

    // /local/status & /connect/status include user + role
    const ls = await adminClient.localStatus();
    expect(ls.role).toBe('admin');
    expect(ls.user?.username).toBe('admin');
    const cs = await adminClient.connectStatus();
    expect(cs.user?.role).toBe('admin');
    expect(cs.hostName).toBeTruthy();

    // Self-devices list & revoke + password revokeOtherDevices + rate limit
    const memberDevice2 = server.auth.login(
      { deviceName: 'Member iPad', platform: 'ios', clientDeviceId: 'r7-member-2', username: 'member', password: 'member-password' },
      server.url,
    );
    const memberClient = new HostHttpClient({ baseUrl: server.url, token: memberToken });
    const myDevs = await memberClient.listMyDevices();
    expect(myDevs.devices).toHaveLength(2);
    expect(myDevs.devices.some((d) => d.isCurrent)).toBe(true);

    // Change password revoking other devices
    const chPw = await memberClient.changePassword({
      currentPassword: 'member-password',
      newPassword: 'new-member-password',
      revokeOtherDevices: true,
    });
    expect(chPw.ok).toBe(true);
    expect(chPw.revokedDevicesCount).toBe(1);
    // Other device token is now 401
    expect((await req('GET', '/local/status', undefined, memberDevice2.token)).status).toBe(401);
    // Current device still works
    expect((await req('GET', '/local/status', undefined, memberToken)).status).toBe(200);

    // Password failure rate limit -> 429 on 11th attempt
    for (let i = 0; i < 10; i++) {
      const bad = await req('POST', '/local/account/password', { currentPassword: 'wrong', newPassword: 'valid-new-pw' }, memberToken);
      expect(bad.status).toBe(401);
    }
    const limited = await req('POST', '/local/account/password', { currentPassword: 'wrong', newPassword: 'valid-new-pw' }, memberToken);
    expect(limited.status).toBe(429);

    // Usage report CSV JSON negotiation vs raw text/csv
    const csvJsonRes = await req('GET', '/local/usage/report?export=csv', undefined, adminToken, { Accept: 'application/json' });
    expect(csvJsonRes.status).toBe(200);
    const csvJson = (await csvJsonRes.json()) as { ok: boolean; filename: string; csv: string; count: number };
    expect(csvJson.ok).toBe(true);
    expect(csvJson.filename).toBe('usage-report.csv');
    expect(csvJson.csv).toContain('id,agentId,providerId');

    const csvRawRes = await req('GET', '/local/usage/report?export=csv', undefined, adminToken, { Accept: 'text/csv' });
    expect(csvRawRes.status).toBe(200);
    expect(csvRawRes.headers.get('content-type')).toContain('text/csv');

    // /admin/api/session includes publicUrl, webLoginUrl, webClientAvailable
    const adminSess = await req('GET', '/admin/api/session', undefined, null);
    expect(adminSess.status).toBe(200);
    const adminSessJson = (await adminSess.json()) as any;
    expect(adminSessJson.publicUrl).toBe(server.url);
    expect(adminSessJson.webLoginUrl).toBe(`${server.url}/web/login`);
    expect(typeof adminSessJson.webClientAvailable).toBe('boolean');
  });
});

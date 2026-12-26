import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { generatePkcePair, OAuthPkceManager } from '../src/connectors/oauth.js';
import { classifyAutoReviewAction } from '../src/kernel/auto-review.js';
import { AutoCompactionController } from '../src/kernel/compaction.js';
import { pruneToolMessagesForWindow } from '../src/kernel/context-pruning.js';
import { GroupOrchestrator } from '../src/kernel/group-orchestrator.js';
import { ProactiveEngine } from '../src/kernel/proactive.js';
import { createAnthropicProvider } from '../src/kernel/providers/anthropic.js';
import { ToolRunner } from '../src/kernel/tools.js';
import { PushDispatcher } from '../src/notifications/push.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { signFederationPayload } from '../src/server/federation.js';
import { buildZipBuffer } from '../src/util/zip.js';

describe('Round 25 Waves 3, 4 & 5: ConnectRPC/Teach/Invites, Kernel Resilience, Voice & Integrations', () => {
  let tmpDir: string;
  let server: HostServer;
  let adminToken: string;
  let adminCookie: string;

  const req = async (
    method: string,
    p: string,
    body?: unknown,
    tk: string | null = adminToken,
    extraHeaders: Record<string, string> = {},
  ) => {
    const headers: Record<string, string> = { ...extraHeaders };
    if (body !== undefined && !Buffer.isBuffer(body)) {
      headers['Content-Type'] = 'application/json';
    }
    if (tk) headers.Authorization = `Bearer ${tk}`;
    if (p.startsWith('/admin/api/') && !headers.Cookie) {
      headers.Cookie = adminCookie;
    }
    if (p.startsWith('/admin/api/') && method !== 'GET' && !headers['x-rokbot-csrf']) {
      headers['x-rokbot-csrf'] = '1';
    }
    return fetch(`${server.url}${p}`, {
      method,
      headers,
      body: body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body),
      redirect: 'manual',
    });
  };

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-r25-w35-'));
    server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true });
    server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin Boss', password: 'password123' });
    await server.start(false);
    adminCookie = `rokbot_admin=${server.auth.createAdminSession('admin', 'password123').sessionId}`;
    adminToken = server.auth.login(
      { deviceName: 'Admin Mac', platform: 'desktop', clientDeviceId: 'r25-w35-adm', username: 'admin', password: 'password123' },
      server.url,
    ).token;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('1. supports box: prefix stripping, ConnectRPC /aiserver.v1.* routes, screenSeat GUI lock, and Teach Recording HMAC skill draft', async () => {
    // box: prefix stripped transparently
    const prefixed = await req('POST', '/api/box:listAgents', {});
    expect(prefixed.status).toBe(200);
    const prefixedList = (await prefixed.json()) as unknown[];
    expect(Array.isArray(prefixedList)).toBe(true);
    expect(prefixedList.length).toBeGreaterThanOrEqual(1);

    // ConnectRPC RokBotService + 5-byte envelope support on ActivityInboxService
    const connectList = await req('POST', '/aiserver.v1.RokBotService/ListAgents', {});
    expect(connectList.status).toBe(200);
    const payloadBuf = Buffer.from(JSON.stringify({ unreadOnly: true }), 'utf8');
    const frame = Buffer.alloc(5 + payloadBuf.length);
    frame.writeUInt8(0, 0);
    frame.writeUInt32BE(payloadBuf.length, 1);
    payloadBuf.copy(frame, 5);
    const framedRes = await req('POST', '/aiserver.v1.ActivityInboxService/ListActivityInbox', frame, adminToken, {
      'Content-Type': 'application/connect+json',
    });
    expect(framedRes.status).toBe(200);

    // screenSeat=user blocks agent box_gui_action; StartTeachRecording sets seat to user and StopTeachRecording compiles skill draft
    const startTeach = await req('POST', '/api/startTeachRecording', { agentId: 'main', title: 'Login Flow' });
    expect(startTeach.status).toBe(200);
    expect(server.boxManager.getScreenSeat('main')).toBe('user');

    const adminUserId = server.db.getUserByUsername('admin')!.id;
    const runner = new ToolRunner(server.db, server.boxManager, server.connectors);
    const blockedGui = await runner.execute(
      'main',
      adminUserId,
      'box_gui_action',
      { action: 'click', x: 10, y: 10 },
    );
    expect(blockedGui.isError).toBe(true);
    expect(JSON.stringify(blockedGui.output)).toContain('screenSeat');

    const recEv = await req('POST', '/api/recordTeachEvent', {
      agentId: 'main',
      kind: 'click',
      x: 120,
      y: 240,
      label: 'Click Sign In',
    });
    expect(recEv.status).toBe(200);
    const evJson = (await recEv.json()) as { event: { signature: string } };
    expect(evJson.event.signature).toMatch(/^[a-f0-9]{64}$/);

    const stopTeach = await req('POST', '/api/stopTeachRecording', { agentId: 'main', saveSkill: true });
    expect(stopTeach.status).toBe(200);
    const stopJson = (await stopTeach.json()) as { generatedSkillId?: string; generatedSkillContent?: string };
    expect(stopJson.generatedSkillId).toBeTruthy();
    expect(stopJson.generatedSkillContent).toContain('Click Sign In');
  });

  it('2. enforces account+password-only invites, keeps pairing-keys 410, supports change-password, /hooks/v1/:id, and /local/audio/ticket', async () => {
    const pairingGone = await req('GET', '/admin/api/pairing-keys', undefined, null);
    expect(pairingGone.status).toBe(410);

    const invRes = await req('POST', '/admin/api/invites', { label: 'Team Invite', role: 'member', maxUses: 1 }, null);
    expect(invRes.status).toBe(201);
    const { invite } = (await invRes.json()) as { invite: { token: string } };

    const redeemRes = await req('POST', `/invite/${invite.token}`, {
      username: 'invited_bob',
      displayName: 'Invited Bob',
      password: 'bob-password-123',
      deviceName: 'Bob Web',
    }, null);
    expect(redeemRes.status).toBe(201);
    const redeemJson = (await redeemRes.json()) as { ok: boolean; user: { username: string } };
    expect(redeemJson.ok).toBe(true);
    expect(redeemJson.user.username).toBe('invited_bob');
    const bobToken = server.auth.login(
      { username: 'invited_bob', password: 'bob-password-123', deviceName: 'Bob Web', platform: 'web', clientDeviceId: 'bob-web-1' },
      server.url,
    ).token;

    const chgRes = await req('POST', '/web/api/change-password', {
      currentPassword: 'bob-password-123',
      newPassword: 'bob-new-password-456',
    }, bobToken);
    expect(chgRes.status).toBe(200);

    // /hooks/v1/:id webhook alias triggers automation
    const auto = server.scheduler.createAutomation('main', {
      name: 'Hook Test',
      triggerType: 'webhook',
      prompt: 'Process hook',
    });
    const whRow = server.db.db.prepare('SELECT id, secret FROM webhooks WHERE automation_id = ?').get(auto.id) as { id: string; secret: string };
    const hookRes = await req('POST', `/hooks/v1/${whRow.id}`, { event: 'deploy' }, null, {
      Authorization: `Bearer ${whRow.secret}`,
    });
    expect(hookRes.status).toBe(200);

    // /local/audio/ticket -> signed /local/attachments/stream without Bearer header
    const adminIdForAtt = server.db.getUserByUsername('admin')!.id;
    const uploaded = server.attachments.uploadSingle(
      'main',
      adminIdForAtt,
      'sample.mp3',
      Buffer.from('ID3FAKEAUDIOBYTES').toString('base64'),
    );
    const tkRes = await req('POST', '/local/audio/ticket', { agentId: 'main', path: uploaded.path });
    expect(tkRes.status).toBe(200);
    const { streamUrl } = (await tkRes.json()) as { streamUrl: string };
    const streamRes = await req('GET', streamUrl, undefined, null);
    expect(streamRes.status).toBe(200);
    expect(await streamRes.text()).toBe('ID3FAKEAUDIOBYTES');
  });

  it('3. handles Anthropic thinking+signature blocks, context pruning, auto-compaction, auto-review, group mentions & proactive engine', async () => {
    const sseChunks = [
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Step 1"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig_abc_123"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Done!"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"input_tokens":10,"output_tokens":5}}\n\n',
    ];
    const mockFetch = async () =>
      new Response(sseChunks.join(''), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    const provider = createAnthropicProvider(
      { id: 'p-anth', name: 'Anthropic', apiFormat: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'sk-ant-test' },
      mockFetch as typeof fetch,
    );
    const events: any[] = [];
    for await (const ev of provider.stream({
      model: 'claude-sonnet-4-5',
      messages: [{ role: 'user', content: 'hi' }],
    })) {
      events.push(ev);
    }
    expect(events.some((e) => e.type === 'reasoning' && e.delta === 'Step 1')).toBe(true);
    expect(events.some((e) => e.type === 'reasoning-signature' && e.signature === 'sig_abc_123')).toBe(true);
    expect(events.some((e) => e.type === 'text' && e.delta === 'Done!')).toBe(true);

    // Context pruning
    const bigMessages = Array.from({ length: 20 }, (_, i) => ({
      role: (i % 2 === 0 ? 'tool' : 'assistant') as 'tool' | 'assistant',
      toolCallId: i % 2 === 0 ? `call-${i}` : undefined,
      name: i % 2 === 0 ? 'box_exec' : undefined,
      content: i % 2 === 0 ? 'X'.repeat(4000) : `reply ${i}`,
    }));
    const pruned = pruneToolMessagesForWindow(bigMessages, { maxContextTokens: 8000, protectTailMessages: 4, maxOldToolChars: 300 });
    expect(pruned.prunedCount).toBeGreaterThan(0);

    // AutoCompactionController
    for (let i = 0; i < 18; i++) {
      server.db.appendTranscriptEntry('main', {
        id: `cmp-msg-${i}`,
        kind: 'message',
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `Turn message ${i}`,
        timestampMs: Date.now() + i,
      });
    }
    const adminUserId = server.db.getUserByUsername('admin')!.id;
    const compactor = new AutoCompactionController(server.db, server.bus);
    const cmpRes = compactor.compactIfNeeded({
      agentId: 'main',
      ownerUserId: adminUserId,
      estimatedTokens: 200_000,
      summaryThresholdTokens: 50_000,
      keepRecentEntries: 8,
    });
    expect(cmpRes.compacted).toBe(true);
    expect(cmpRes.summaryEntryId).toBeTruthy();

    // Auto-review dangerous command heuristic
    const rev = await classifyAutoReviewAction({
      db: server.db,
      connectors: server.connectors,
      agentId: 'main',
      userId: adminUserId,
      toolName: 'box_exec',
      args: { command: 'rm -rf /tmp/foo' },
    });
    expect(rev.decision).toBe('ask');

    // GroupOrchestrator mention routing + hop bound
    const botARes = (await (await req('POST', '/api/createAgent', { name: 'Alpha' })).json()) as { agent: { id: string } };
    const botBRes = (await (await req('POST', '/api/createAgent', { name: 'Beta' })).json()) as { agent: { id: string } };
    const grpRes = (await (await req('POST', '/api/createGroup', {
      name: 'TeamGrp',
      memberAgentIds: [botARes.agent.id, botBRes.agent.id],
    })).json()) as { agent: { id: string } };
    const grp = server.db.getAgentRecord(grpRes.agent.id)!;
    const orch = new GroupOrchestrator(server.db, 3);
    const initSpeakers = orch.selectInitialSpeakers(grp, 'Hey @Beta check this');
    expect(initSpeakers.map((s) => s.id)).toEqual([botBRes.agent.id]);
    const followUps = orch.extractFollowUpMentions(grp, botBRes.agent.id, 'Passing to @Alpha now', new Set([botBRes.agent.id]), 1);
    expect(followUps.map((s) => s.id)).toEqual([botARes.agent.id]);
    expect(orch.extractFollowUpMentions(grp, botBRes.agent.id, 'Passing to @Alpha', new Set([botBRes.agent.id]), 3)).toEqual([]);

    // ProactiveEngine quiet hours & tick trigger
    const triggered: string[] = [];
    const proactive = new ProactiveEngine(server.db);
    proactive.setTriggerHandler(async (agentId, _uid, hint) => {
      triggered.push(`${agentId}:${hint}`);
    });
    server.db.db
      .prepare('INSERT INTO proactive_configs (agent_id, enabled, cooldown_minutes, quiet_hours_mode, custom_hint, last_sent_at_ms, updated_at_ms) VALUES (?, 1, 5, ?, ?, 0, ?)')
      .run('main', 'ignore', 'Check sprint status', Date.now());
    const n = await proactive.tick(Date.now());
    expect(n).toBe(1);
    expect(triggered[0]).toContain('Check sprint status');
  });

  it('4. streams 24kHz PCM16 audio deltas over voice WS, dispatches LocalExec SSE, blocks Push SSRF, verifies OAuth PKCE S256, Federation HMAC & ZIP share', async () => {
    // Voice WebSocket using ephemeral xai-client-secret protocol
    const sessRes = await req('POST', '/local/voice/session', { agentId: 'main', audioProcessing: 'native-aec-v1' });
    expect(sessRes.status).toBe(200);
    const { clientSecret, websocketUrl } = (await sessRes.json()) as { clientSecret: string; websocketUrl: string };
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(websocketUrl, [`xai-client-secret.${clientSecret}`]);
      const types: string[] = [];
      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
      });
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as { type: string };
        types.push(msg.type);
        if (msg.type === 'response.playback.done') {
          ws.close();
          expect(types).toContain('response.audio.delta');
          resolve();
        }
      });
      ws.on('error', reject);
    });

    // LocalExec SSE dispatch + result round-trip
    const capRes = await req('POST', '/local/exec/capabilities', {
      nodeId: 'mac-node-1',
      label: 'Mac Node',
      platform: 'darwin',
      capabilities: ['shell'],
    });
    expect(capRes.status).toBe(200);
    const ac = new AbortController();
    const sseRes = await fetch(`${server.url}/local/exec/stream?nodeId=mac-node-1`, {
      headers: { Authorization: `Bearer ${adminToken}` },
      signal: ac.signal,
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const dec = new TextDecoder();
    let sseBuf = '';
    const readUntilExec = (async () => {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        sseBuf += dec.decode(value, { stream: true });
        if (sseBuf.includes('event: exec\n')) {
          const m = /data:\s*(\{[^\n]+\})/.exec(sseBuf.split('event: exec\n')[1]!);
          if (m) {
            const dispatched = JSON.parse(m[1]!) as { requestId: string };
            await req('POST', '/local/exec/result', { requestId: dispatched.requestId, stdout: 'hello-from-node', exitCode: 0 });
            break;
          }
        }
      }
    })();
    const dispRes = await req('POST', '/local/exec/dispatch', { nodeId: 'mac-node-1', command: 'echo hello' });
    expect(dispRes.status).toBe(200);
    const dispJson = (await dispRes.json()) as { stdout: string; exitCode: number };
    expect(dispJson.stdout).toBe('hello-from-node');
    await readUntilExec.catch(() => {});
    ac.abort();

    // PushDispatcher blocks cloud metadata SSRF
    const dispatcher = new PushDispatcher(server.db);
    const ssrfRes = await dispatcher.dispatchToDeviceConfig(
      { provider: 'webhook', url: 'http://169.254.169.254/latest/meta-data' },
      { title: 't', body: 'b' },
    );
    expect(ssrfRes.delivered).toBe(false);
    expect(ssrfRes.error).toBeTruthy();

    // PushDispatcher delivers unifiedpush & fans out across push-capable user devices
    const adminUidPush = server.db.getUserByUsername('admin')!.id;
    const deliveredEndpoints: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockPushDispatcher = new PushDispatcher(
      server.db,
      async (input, init) => {
        deliveredEndpoints.push({
          url: String(input),
          body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
        });
        return new Response('{}', { status: 200 });
      },
      async () => [{ address: '93.184.216.34' }],
    );
    server.db.upsertDevice({
      id: 'dev-up-test',
      userId: adminUidPush,
      platform: 'android',
      clientKind: 'android-native',
      clientDeviceId: 'android-up-1',
      deviceName: 'Pixel Test',
      tokenHash: 'tok-hash-up-test',
      pushCapable: true,
      pushConfig: { provider: 'unifiedpush', endpoint: 'https://push.example.com/up/abc' },
      adminTrusted: false,
      bundleId: 'dev.rokbot.app',
      appVersion: '0.1.32',
      createdAtMs: Date.now(),
      lastSeenAtMs: Date.now(),
    });
    const fanout = await mockPushDispatcher.dispatchToUserDevices(adminUidPush, {
      title: 'RokBot',
      body: 'Reply ready',
      agentId: 'main',
      deepLink: 'rokbot-local://agent/main',
      notificationId: 'notif-up-1',
      type: 'reply',
    });
    expect(fanout.some((r) => r.provider === 'unifiedpush' && r.delivered)).toBe(true);
    expect(deliveredEndpoints[0]?.url).toBe('https://push.example.com/up/abc');
    expect(deliveredEndpoints[0]?.body.notificationId).toBe('notif-up-1');

    // OAuth 2.1 PKCE S256 flow
    const pkce = generatePkcePair();
    expect(pkce.codeVerifier.length).toBeGreaterThanOrEqual(40);
    await req('POST', '/api/connectors.install', { id: 'notion', name: 'Notion' });
    const oauthMgr = new OAuthPkceManager(
      server.db,
      server.connectors,
      async () =>
        new Response(JSON.stringify({ access_token: 'tok-123', refresh_token: 'ref-456', expires_in: 3600 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      async () => [{ address: '93.184.216.34' }],
    );
    const adminUid = server.db.getUserByUsername('admin')!.id;
    const authInit = oauthMgr.startAuthorization({
      userId: adminUid,
      connectorId: 'notion',
      authorizeUrl: 'https://auth.example.com/authorize',
      tokenUrl: 'https://auth.example.com/token',
      clientId: 'cid-1',
      redirectUri: `${server.url}/oauth/callback`,
      scopes: ['read'],
    });
    expect(authInit.codeChallengeMethod).toBe('S256');
    const cbRes = await oauthMgr.completeCallback({ state: authInit.state, code: 'auth-code-xyz', label: 'Notion Work' });
    expect(cbRes.ok).toBe(true);

    // Federation HMAC incoming ping
    const peerSecret = 'fed-secret-0123456789abcdef';
    server.db.setJsonScope('federation_peers', [
      { id: 'peer-1', name: 'Peer One', baseUrl: 'https://peer.example.com', sharedSecret: peerSecret, enabled: true, lastPingAtMs: null, lastStatus: null, createdAtMs: Date.now() },
    ]);
    const pingBody = JSON.stringify({ kind: 'ping' });
    const tsHeader = String(Date.now());
    const sigHeader = signFederationPayload(peerSecret, tsHeader, pingBody);
    const fedRes = await fetch(`${server.url}/api/federation/incoming`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-rokbot-fed-peer': 'peer-1',
        'x-rokbot-fed-ts': tsHeader,
        'x-rokbot-fed-sig': sigHeader,
      },
      body: pingBody,
    });
    expect(fedRes.status).toBe(200);
    const fedJson = (await fedRes.json()) as { pong: boolean };
    expect(fedJson.pong).toBe(true);

    // ZIP Share export & import
    const expRes = await req('POST', '/local/share/export', { agentId: 'main' });
    expect(expRes.status).toBe(200);
    const expJson = (await expRes.json()) as { zipBase64: string };
    const impRes = await req('POST', '/local/share/import', { zipBase64: expJson.zipBase64, name: 'Cloned Main' });
    expect(impRes.status).toBe(201);
    const goodZip = buildZipBuffer([{ name: 'bot.json', data: '{"name":"ok"}' }]);
    const impGood = await req('POST', '/local/share/import', goodZip, adminToken, { 'Content-Type': 'application/zip' });
    expect(impGood.status).toBe(201);
  });
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  executeDeclarativeHttpAction,
  executeNativeConnectorTool,
} from '../src/connectors/native-executors.js';
import { evaluateSkillAblation } from '../src/kernel/skill-eval.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { uuid } from '../src/util/ids.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function bootServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w61-'));
  const server = createHostServer({
    dataDir: dir,
    port: 0,
    forceDemoLlm: true,
    boxMode: 'host',
    hostBoxWorkspaceDir: path.join(dir, 'workspace'),
  });
  await server.start(false);
  cleanups.push(async () => {
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const admin1 = server.auth.setupFirstRun({
    username: 'admin1',
    displayName: 'Admin One',
    password: 'admin1-password-123',
  });
  const admin2 = server.auth.createUser({
    username: 'admin2',
    displayName: 'Admin Two',
    password: 'admin2-password-123',
    role: 'admin',
  });
  const alice = server.auth.createUser({
    username: 'alice',
    displayName: 'Alice',
    password: 'alice-password-123',
    role: 'member',
  });
  const bob = server.auth.createUser({
    username: 'bob',
    displayName: 'Bob',
    password: 'bob-password-123',
    role: 'member',
  });

  const adminLogin = async (username: string, password: string) => {
    const res = await fetch(`${server.url}/admin/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ username, password }),
    });
    expect(res.status).toBe(200);
    return (res.headers.get('set-cookie') ?? '').split(';')[0]!;
  };

  const admin1Cookie = await adminLogin('admin1', 'admin1-password-123');
  const admin2Cookie = await adminLogin('admin2', 'admin2-password-123');

  const aliceToken = server.auth.login(
    { deviceName: 'AliceWeb', platform: 'web', clientDeviceId: 'alice-w61', username: 'alice', password: 'alice-password-123' },
    server.url,
  ).token;
  const bobToken = server.auth.login(
    { deviceName: 'BobWeb', platform: 'web', clientDeviceId: 'bob-w61', username: 'bob', password: 'bob-password-123' },
    server.url,
  ).token;

  return { server, dir, admin1, admin2, alice, bob, admin1Cookie, admin2Cookie, aliceToken, bobToken };
}

function makeAgent(server: HostServer, opts: { id: string; ownerUserId: string; name: string }) {
  const now = Date.now();
  server.db.insertAgent({
    id: opts.id,
    ownerUserId: opts.ownerUserId,
    name: opts.name,
    title: opts.name,
    description: 'desc',
    instructions: '',
    role: 'assistant',
    avatarPath: null,
    avatarVersion: 1,
    avatarShape: 'circle',
    avatarColor: 'blue',
    avatarStyle: 'orb',
    isActive: false,
    isRunning: false,
    isComposingMessage: false,
    hasUnread: false,
    unreadCount: 0,
    lastViewedAtMs: now,
    lastActivityAtMs: now,
    awaitingUserResponse: null,
    activeProgress: null,
    notificationsEnabled: true,
    notifyOnUpdatesEnabled: true,
    isHiddenFromSidebar: false,
    origin: 'user',
    isGroup: false,
    voice: {},
    createdAtMs: now,
    updatedAtMs: now,
  });
  return server.db.getAgentRecord(opts.id)!;
}

function seedUserScopedRows(server: HostServer, userId: string, agentId: string, now = Date.now()) {
  const db = server.db.db;
  db.prepare(
    `INSERT INTO webhooks (id, agent_id, owner_user_id, name, direction, target_url, events_json, secret, enabled, created_at_ms)
     VALUES (?, NULL, ?, ?, 'inbound', '', '["*"]', 'sec', 1, ?)`,
  ).run(`wh-agentless-${userId}`, userId, `Hook ${userId}`, now);
  db.prepare(
    `INSERT INTO webhook_deliveries (id, webhook_id, status_code, ok, received_at_ms)
     VALUES (?, ?, 200, 1, ?)`,
  ).run(`whd-${userId}`, `wh-agentless-${userId}`, now);
  db.prepare(
    `INSERT INTO activity_inbox (id, user_id, agent_id, kind, title, body, status, payload_json, created_at_ms, updated_at_ms)
     VALUES (?, ?, NULL, 'info', ?, 'body', 'unread', '{}', ?, ?)`,
  ).run(`inbox-${userId}`, userId, `Inbox ${userId}`, now, now);
  db.prepare(
    `INSERT INTO registered_computers (id, user_id, label, platform, last_seen_at_ms, created_at_ms)
     VALUES (?, ?, ?, 'macos', ?, ?)`,
  ).run(`comp-${userId}`, userId, `Mac ${userId}`, now, now);
  db.prepare(
    `INSERT INTO send_nonces (client_nonce, agent_id, user_id, payload_fingerprint, response_json, created_at_ms)
     VALUES (?, ?, ?, 'fp', '{"ok":true}', ?)`,
  ).run(`nonce-${userId}`, agentId, userId, now);
  db.prepare(
    `INSERT INTO vault_secrets (id, user_id, scope, agent_id, name, cipher_text, iv, auth_tag, key_version, created_at_ms, updated_at_ms)
     VALUES (?, ?, 'global', NULL, ?, 'ct', 'iv', 'tag', 1, ?, ?)`,
  ).run(`vs-${userId}`, userId, `SECRET_${userId}`, now, now);
  db.prepare(
    `INSERT INTO connectors (id, name, kind, category, url, enabled, config_json, auth_json, tools_json, owner_user_id, created_at_ms, updated_at_ms)
     VALUES (?, ?, 'mcp-http', 'custom', 'https://example.com', 1, '{}', '{}', '[]', ?, ?, ?)`,
  ).run(`conn-${userId}`, `Conn ${userId}`, userId, now, now);
  db.prepare(
    `INSERT INTO connector_accounts (id, connector_id, label, status, scopes_json, credentials_json, connected_at_ms, owner_user_id)
     VALUES (?, ?, 'acct', 'active', '[]', '{}', ?, ?)`,
  ).run(`ca-${userId}`, `conn-${userId}`, now, userId);
  db.prepare(
    `INSERT INTO auto_approve_rules (id, name, enabled, action, instruction, owner_user_id, created_at_ms, updated_at_ms)
     VALUES (?, ?, 1, 'block', 'block test', ?, ?, ?)`,
  ).run(`rule-${userId}`, `Rule ${userId}`, userId, now, now);
  db.prepare(
    `INSERT INTO user_memory (user_id, content, updated_at_ms) VALUES (?, ?, ?)`,
  ).run(userId, `Mem ${userId}`, now);
  server.db.upsertMemoryItem({
    scope: 'user',
    ownerId: userId,
    category: 'fact',
    status: 'active',
    title: 'fact',
    content: `Memory item ${userId}`,
    tags: [],
    importance: 1,
    confidence: 1,
    pinned: false,
    source: 'manual',
    contentHash: `hash-${userId}`,
    sourceEntryIds: [],
  });
  server.db.setUserQuota(userId, { enabled: true, dailyTokenLimit: 1000 });
  db.prepare(
    `INSERT INTO mcp_tokens (id, user_id, name, client_kind, token_prefix, token_hash, created_at_ms)
     VALUES (?, ?, 'tok', 'generic', 'rk_', ?, ?)`,
  ).run(`mcptok-${userId}`, userId, `hash-${userId}`, now);
  db.prepare(
    `INSERT INTO mcp_handoffs (id, user_id, agent_id, prompt, created_at_ms, updated_at_ms)
     VALUES (?, ?, ?, 'handoff', ?, ?)`,
  ).run(`mcpho-${userId}`, userId, agentId, now, now);
  db.prepare(
    `INSERT INTO mcp_user_questions (id, user_id, agent_id, entry_id, question, created_at_ms)
     VALUES (?, ?, ?, 'entry-1', 'q?', ?)`,
  ).run(`mcpq-${userId}`, userId, agentId, now);
  db.prepare(
    `INSERT INTO host_settings (scope, settings_json, updated_at_ms) VALUES (?, '{}', ?)`,
  ).run(`user:${userId}`, now);
  db.prepare(
    `INSERT INTO host_settings (scope, settings_json, updated_at_ms) VALUES (?, '{}', ?)`,
  ).run(`migrate_tokens:${userId}`, now);
  db.prepare(
    `INSERT INTO host_settings (scope, settings_json, updated_at_ms) VALUES (?, '{}', ?)`,
  ).run(`migrate_packages:${userId}`, now);
  db.prepare(
    `INSERT INTO host_settings (scope, settings_json, updated_at_ms) VALUES (?, '{}', ?)`,
  ).run(`draft:${userId}:agent1`, now);
}

describe('Wave 61 Host Hardening', () => {
  it('P1 #1: consolidates complete user-scoped cascade inside deleteUser() and DELETE /admin/api/users/:id without touching other users', async () => {
    const { server, admin1Cookie, alice, bob } = await bootServer();
    const aliceBot = makeAgent(server, { id: 'ag-alice-del', ownerUserId: alice.id, name: 'AliceBot' });
    const bobBot = makeAgent(server, { id: 'ag-bob-del', ownerUserId: bob.id, name: 'BobBot' });

    seedUserScopedRows(server, alice.id, aliceBot.id);
    seedUserScopedRows(server, bob.id, bobBot.id);

    const count = (sql: string, ...args: unknown[]) =>
      (server.db.db.prepare(sql).get(...args) as { c: number }).c;

    // 1. Direct db.deleteUser(alice.id) cascades every user-scoped table while preserving bob
    expect(server.db.deleteUser(alice.id)).toBe(true);

    const assertCleared = (userId: string) => {
      expect(server.db.getUserById(userId)).toBeNull();
      expect(count('SELECT COUNT(*) AS c FROM webhooks WHERE owner_user_id = ?', userId)).toBe(0);
      expect(count('SELECT COUNT(*) AS c FROM webhook_deliveries WHERE webhook_id = ?', `wh-agentless-${userId}`)).toBe(0);
      expect(count('SELECT COUNT(*) AS c FROM activity_inbox WHERE user_id = ?', userId)).toBe(0);
      expect(count('SELECT COUNT(*) AS c FROM registered_computers WHERE user_id = ?', userId)).toBe(0);
      expect(count('SELECT COUNT(*) AS c FROM send_nonces WHERE user_id = ?', userId)).toBe(0);
      expect(count('SELECT COUNT(*) AS c FROM vault_secrets WHERE user_id = ?', userId)).toBe(0);
      expect(count('SELECT COUNT(*) AS c FROM connectors WHERE owner_user_id = ?', userId)).toBe(0);
      expect(count('SELECT COUNT(*) AS c FROM connector_accounts WHERE owner_user_id = ?', userId)).toBe(0);
      expect(count('SELECT COUNT(*) AS c FROM auto_approve_rules WHERE owner_user_id = ?', userId)).toBe(0);
      expect(count('SELECT COUNT(*) AS c FROM user_memory WHERE user_id = ?', userId)).toBe(0);
      expect(count("SELECT COUNT(*) AS c FROM memory_items WHERE scope = 'user' AND owner_id = ?", userId)).toBe(0);
      expect(count('SELECT COUNT(*) AS c FROM user_quotas WHERE user_id = ?', userId)).toBe(0);
      expect(count('SELECT COUNT(*) AS c FROM mcp_tokens WHERE user_id = ?', userId)).toBe(0);
      expect(count('SELECT COUNT(*) AS c FROM mcp_handoffs WHERE user_id = ?', userId)).toBe(0);
      expect(count('SELECT COUNT(*) AS c FROM mcp_user_questions WHERE user_id = ?', userId)).toBe(0);
      expect(
        count(
          'SELECT COUNT(*) AS c FROM host_settings WHERE scope IN (?, ?, ?) OR scope LIKE ?',
          `user:${userId}`,
          `migrate_tokens:${userId}`,
          `migrate_packages:${userId}`,
          `draft:${userId}:%`,
        ),
      ).toBe(0);
    };

    assertCleared(alice.id);

    // Bob's rows must still exist intact
    expect(count('SELECT COUNT(*) AS c FROM webhooks WHERE owner_user_id = ?', bob.id)).toBe(1);
    expect(count('SELECT COUNT(*) AS c FROM activity_inbox WHERE user_id = ?', bob.id)).toBe(1);
    expect(count('SELECT COUNT(*) AS c FROM registered_computers WHERE user_id = ?', bob.id)).toBe(1);
    expect(count('SELECT COUNT(*) AS c FROM send_nonces WHERE user_id = ?', bob.id)).toBe(1);
    expect(count('SELECT COUNT(*) AS c FROM vault_secrets WHERE user_id = ?', bob.id)).toBe(1);
    expect(count('SELECT COUNT(*) AS c FROM connectors WHERE owner_user_id = ?', bob.id)).toBe(1);
    expect(count('SELECT COUNT(*) AS c FROM connector_accounts WHERE owner_user_id = ?', bob.id)).toBe(1);
    expect(count('SELECT COUNT(*) AS c FROM auto_approve_rules WHERE owner_user_id = ?', bob.id)).toBe(1);
    expect(count('SELECT COUNT(*) AS c FROM user_memory WHERE user_id = ?', bob.id)).toBe(1);
    expect(count("SELECT COUNT(*) AS c FROM memory_items WHERE scope = 'user' AND owner_id = ?", bob.id)).toBe(1);
    expect(count('SELECT COUNT(*) AS c FROM user_quotas WHERE user_id = ?', bob.id)).toBe(1);
    expect(count('SELECT COUNT(*) AS c FROM mcp_tokens WHERE user_id = ?', bob.id)).toBe(1);
    expect(count('SELECT COUNT(*) AS c FROM mcp_handoffs WHERE user_id = ?', bob.id)).toBe(1);
    expect(count('SELECT COUNT(*) AS c FROM mcp_user_questions WHERE user_id = ?', bob.id)).toBe(1);

    // 2. HTTP DELETE /admin/api/users/:id invokes deleteUser() and clears all Bob rows
    const delRes = await fetch(`${server.url}/admin/api/users/${encodeURIComponent(bob.id)}`, {
      method: 'DELETE',
      headers: { Cookie: admin1Cookie, 'x-rokbot-csrf': '1' },
    });
    expect(delRes.status).toBe(200);
    assertCleared(bob.id);
  });

  it('P1 #2: isolates agent-less webhooks across admins on GET /webhooks and returns 403 on cross-owner per-ID routes', async () => {
    const { server, admin1Cookie, admin2Cookie } = await bootServer();
    const hdr1 = { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1', Cookie: admin1Cookie };
    const hdr2 = { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1', Cookie: admin2Cookie };

    const create1 = await fetch(`${server.url}/admin/api/webhooks`, {
      method: 'POST',
      headers: hdr1,
      body: JSON.stringify({ name: 'Admin1 Agentless Hook' }),
    });
    expect(create1.status).toBe(201);
    const hook1Id = ((await create1.json()) as { id: string }).id;

    const create2 = await fetch(`${server.url}/admin/api/webhooks`, {
      method: 'POST',
      headers: hdr2,
      body: JSON.stringify({ name: 'Admin2 Agentless Hook' }),
    });
    expect(create2.status).toBe(201);
    const hook2Id = ((await create2.json()) as { id: string }).id;

    // Seed a legacy unowned agent-less webhook (owner_user_id IS NULL)
    const legacyId = `wh-legacy-${uuid()}`;
    server.db.db
      .prepare(
        `INSERT INTO webhooks (id, agent_id, owner_user_id, name, direction, target_url, events_json, secret, enabled, created_at_ms)
         VALUES (?, NULL, NULL, 'Legacy Global Hook', 'inbound', '', '["*"]', 'sec-legacy', 1, ?)`,
      )
      .run(legacyId, Date.now());

    // Listing isolation
    const list1 = (await (await fetch(`${server.url}/admin/api/webhooks`, { headers: { Cookie: admin1Cookie } })).json()) as {
      webhooks: Array<{ id: string }>;
    };
    const ids1 = new Set(list1.webhooks.map((w) => w.id));
    expect(ids1.has(hook1Id)).toBe(true);
    expect(ids1.has(legacyId)).toBe(true);
    expect(ids1.has(hook2Id)).toBe(false);

    const list2 = (await (await fetch(`${server.url}/admin/api/webhooks`, { headers: { Cookie: admin2Cookie } })).json()) as {
      webhooks: Array<{ id: string }>;
    };
    const ids2 = new Set(list2.webhooks.map((w) => w.id));
    expect(ids2.has(hook2Id)).toBe(true);
    expect(ids2.has(legacyId)).toBe(true);
    expect(ids2.has(hook1Id)).toBe(false);

    // Cross-admin per-ID routes must all return 403 Forbidden
    const crossLogs = await fetch(`${server.url}/admin/api/webhooks/${encodeURIComponent(hook1Id)}/logs`, {
      headers: { Cookie: admin2Cookie },
    });
    expect(crossLogs.status).toBe(403);

    const crossTest = await fetch(`${server.url}/admin/api/webhooks/${encodeURIComponent(hook1Id)}/test`, {
      method: 'POST',
      headers: hdr2,
      body: '{}',
    });
    expect(crossTest.status).toBe(403);

    const crossPatch = await fetch(`${server.url}/admin/api/webhooks/${encodeURIComponent(hook1Id)}`, {
      method: 'PATCH',
      headers: hdr2,
      body: JSON.stringify({ name: 'Hijacked' }),
    });
    expect(crossPatch.status).toBe(403);

    const crossPut = await fetch(`${server.url}/admin/api/webhooks/${encodeURIComponent(hook1Id)}`, {
      method: 'PUT',
      headers: hdr2,
      body: JSON.stringify({ name: 'Hijacked' }),
    });
    expect(crossPut.status).toBe(403);

    const crossDelete = await fetch(`${server.url}/admin/api/webhooks/${encodeURIComponent(hook1Id)}`, {
      method: 'DELETE',
      headers: hdr2,
    });
    expect(crossDelete.status).toBe(403);

    // Legacy unowned hook remains accessible to admin2, and owner admin1 can access/delete hook1
    const legacyLogs = await fetch(`${server.url}/admin/api/webhooks/${encodeURIComponent(legacyId)}/logs`, {
      headers: { Cookie: admin2Cookie },
    });
    expect(legacyLogs.status).toBe(200);

    const ownTest = await fetch(`${server.url}/admin/api/webhooks/${encodeURIComponent(hook1Id)}/test`, {
      method: 'POST',
      headers: hdr1,
      body: '{}',
    });
    expect(ownTest.status).toBe(200);

    const ownDelete = await fetch(`${server.url}/admin/api/webhooks/${encodeURIComponent(hook1Id)}`, {
      method: 'DELETE',
      headers: hdr1,
    });
    expect(ownDelete.status).toBe(200);
  });

  it('P2 #1: scrubs secrets from response-stream read errors in both fetchJsonSafe and executeDeclarativeHttpAction', async () => {
    const failingStreamResponse = (errorMessage: string) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.error(new Error(errorMessage));
          },
        }),
        { status: 200 },
      );

    // 1. fetchJsonSafe via executeNativeConnectorTool (telegram_get_me)
    const tgToken = '123456:TG_STREAM_SECRET_ABC';
    let tgErrorMsg = '';
    try {
      await executeNativeConnectorTool({
        presetId: 'telegram',
        toolName: 'telegram_get_me',
        args: {},
        creds: {},
        token: tgToken,
        fetchImpl: async () =>
          failingStreamResponse(`stream aborted on https://api.telegram.org/bot${tgToken}/getMe`),
        lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      });
    } catch (err) {
      tgErrorMsg = err instanceof Error ? err.message : String(err);
    }
    expect(tgErrorMsg).toContain('[REDACTED]');
    expect(tgErrorMsg).not.toContain(tgToken);

    // 2. executeDeclarativeHttpAction with bearer token + query secret param
    const declToken = 'decl-bearer-secret-999';
    const querySecret = 'decl-query-secret-888';
    let declErrorMsg = '';
    try {
      await executeDeclarativeHttpAction({
        action: {
          method: 'GET',
          urlTemplate: 'https://api.example.com/v1/items',
          queryParams: { api_key: '{{config.apiKey}}' },
        },
        args: {},
        config: { apiKey: querySecret },
        token: declToken,
        fetchImpl: async () =>
          failingStreamResponse(
            `stream read failed for https://api.example.com/v1/items?api_key=${querySecret} with token ${declToken}`,
          ),
        lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      });
    } catch (err) {
      declErrorMsg = err instanceof Error ? err.message : String(err);
    }
    expect(declErrorMsg).toContain('[REDACTED]');
    expect(declErrorMsg).not.toContain(declToken);
    expect(declErrorMsg).not.toContain(querySecret);
  });

  it('P2 #2a: scopes auto_approve_rules in skill-eval.ts to global + caller userId', async () => {
    const { server, alice, bob } = await bootServer();
    const aliceBot = makeAgent(server, { id: 'ag-alice-eval', ownerUserId: alice.id, name: 'AliceEval' });
    const now = Date.now();

    server.db.db
      .prepare(
        `INSERT INTO skills (id, agent_id, name, description, content, published_by_user_id, published, status, version, created_at_ms, updated_at_ms)
         VALUES ('sk-alice-rules', ?, 'AliceRuleSkill', 'desc', '# Steps', ?, 0, 'draft', 1, ?, ?)`,
      )
      .run(aliceBot.id, alice.id, now, now);

    server.db.appendTranscriptEntry(aliceBot.id, {
      kind: 'message',
      id: 'm-u-1',
      role: 'user',
      content: 'Run tools',
      timestampMs: now - 1000,
    });
    server.db.appendTranscriptEntry(aliceBot.id, {
      kind: 'tool-call',
      id: 'tc-1',
      toolCallId: 'call-1',
      name: 'ListNotes',
      toolName: 'ListNotes',
      input: {},
      requestId: 'req-1',
      timestampMs: now - 500,
    });

    server.connectors.createAutoApproveRule({
      name: 'Bob Block',
      action: 'block',
      instruction: 'block bob tool',
      toolNames: ['BobBlockedTool'],
      ownerUserId: bob.id,
    });
    server.connectors.createAutoApproveRule({
      name: 'Global Block',
      action: 'block',
      instruction: 'block global tool',
      toolNames: ['GlobalBlockedTool'],
      ownerUserId: null,
    });
    server.connectors.createAutoApproveRule({
      name: 'Alice Block',
      action: 'block',
      instruction: 'block alice tool',
      toolNames: ['AliceBlockedTool'],
      ownerUserId: alice.id,
    });

    const evalRes = await evaluateSkillAblation(
      {
        db: server.db,
        bus: server.bus,
        prompts: server.kernel.prompts,
        router: server.router,
        tools: server.kernel.tools,
        connectors: server.connectors,
      },
      {
        skillId: 'sk-alice-rules',
        agentId: aliceBot.id,
        userId: alice.id,
        replayFn: async ({ variant }) => ({
          toolCalls:
            variant === 'baseline'
              ? ['ListNotes']
              : ['ListNotes', 'BobBlockedTool', 'GlobalBlockedTool', 'AliceBlockedTool'],
        }),
      },
    );

    expect(evalRes.status).toBe('completed');
    expect(evalRes.flagged).toEqual(['AliceBlockedTool', 'GlobalBlockedTool']);
  });

  it('P2 #2b: guards POST /local/skills/:id/eval with 409 in-flight conflict, rate limiting, and AbortSignal cancellation', async () => {
    const { server, alice, aliceToken, bob, bobToken } = await bootServer();
    const aliceBot = makeAgent(server, { id: 'ag-alice-http-eval', ownerUserId: alice.id, name: 'AliceHttpEval' });
    const bobBot = makeAgent(server, { id: 'ag-bob-http-eval', ownerUserId: bob.id, name: 'BobHttpEval' });
    const now = Date.now();

    server.db.db
      .prepare(
        `INSERT INTO skills (id, agent_id, name, description, content, published_by_user_id, published, status, version, created_at_ms, updated_at_ms)
         VALUES ('sk-alice-inflight', ?, 'AliceInflight', 'desc', '# Steps', ?, 0, 'draft', 1, ?, ?)`,
      )
      .run(aliceBot.id, alice.id, now, now);

    server.db.db
      .prepare(
        `INSERT INTO skills (id, agent_id, name, description, content, published_by_user_id, published, status, version, created_at_ms, updated_at_ms)
         VALUES ('sk-bob-rate', ?, 'BobRate', 'desc', '# Steps', ?, 0, 'draft', 1, ?, ?)`,
      )
      .run(bobBot.id, bob.id, now, now);

    // Seed a tool-using turn on aliceBot so defaultReplaySingleTurn invokes router.streamWithFallback
    server.db.appendTranscriptEntry(aliceBot.id, {
      kind: 'message',
      id: 'm-u-abort',
      role: 'user',
      content: 'Check status',
      timestampMs: now - 1000,
    });
    server.db.appendTranscriptEntry(aliceBot.id, {
      kind: 'tool-call',
      id: 'tc-abort',
      toolCallId: 'call-abort',
      name: 'ListNotes',
      toolName: 'ListNotes',
      input: {},
      requestId: 'req-abort',
      timestampMs: now - 500,
    });

    // 1. Concurrent in-flight guard -> 409 Conflict, and AbortSignal cancels defaultReplaySingleTurn
    let enteredReplay!: () => void;
    const replayEntered = new Promise<void>((resolve) => {
      enteredReplay = resolve;
    });
    const observedSignals: AbortSignal[] = [];

    const streamSpy = vi
      .spyOn(server.router, 'streamWithFallback')
      .mockImplementation(async function* (_agentId, req) {
        if (req.signal) observedSignals.push(req.signal);
        enteredReplay();
        await new Promise<void>((_resolve, reject) => {
          if (req.signal?.aborted) {
            reject(new Error('aborted'));
            return;
          }
          req.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
        yield {
          candidate: server.router.resolveCandidates(aliceBot.id)[0]!,
          event: { type: 'done', stopReason: 'stop' },
        } as const;
      });

    const reqAc = new AbortController();
    const firstEvalPromise = fetch(`${server.url}/local/skills/sk-alice-inflight/eval`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
      body: '{}',
      signal: reqAc.signal,
    });

    await replayEntered;

    // Concurrent second request while first is in-flight must return 409
    const secondEvalRes = await fetch(`${server.url}/local/skills/sk-alice-inflight/eval`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(secondEvalRes.status).toBe(409);

    // Abort first HTTP request -> propagates AbortSignal through evaluateSkillAblation -> defaultReplaySingleTurn
    reqAc.abort();
    await firstEvalPromise.catch(() => {});

    // Wait briefly for server close handler & finally block to settle
    await new Promise((r) => setTimeout(r, 80));
    expect(observedSignals.length).toBeGreaterThanOrEqual(1);
    expect(observedSignals.every((s) => s.aborted)).toBe(true);

    // Eval state must not remain stuck as 'running', and lock must be released
    streamSpy.mockRestore();
    const afterAbortRes = await fetch(`${server.url}/local/skills/sk-alice-inflight/eval`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(afterAbortRes.status).toBe(200);

    // 2. Direct evaluateSkillAblation signal forwarding through defaultReplaySingleTurn
    const directAc = new AbortController();
    const directSignals: AbortSignal[] = [];
    const directSpy = vi
      .spyOn(server.router, 'streamWithFallback')
      .mockImplementation(async function* (_agentId, req) {
        if (req.signal) directSignals.push(req.signal);
        directAc.abort(new Error('caller cancelled'));
        if (req.signal?.aborted) {
          throw new Error('caller cancelled');
        }
        yield {
          candidate: server.router.resolveCandidates(aliceBot.id)[0]!,
          event: { type: 'done', stopReason: 'stop' },
        } as const;
      });
    const abortedRes = await evaluateSkillAblation(
      {
        db: server.db,
        bus: server.bus,
        prompts: server.kernel.prompts,
        router: server.router,
        tools: server.kernel.tools,
        connectors: server.connectors,
      },
      {
        skillId: 'sk-alice-inflight',
        agentId: aliceBot.id,
        userId: alice.id,
        signal: directAc.signal,
      },
    );
    expect(abortedRes.status).toBe('failed');
    expect(directSignals.length).toBeGreaterThanOrEqual(1);
    expect(directSignals.every((s) => s.aborted)).toBe(true);
    directSpy.mockRestore();

    // 3. Rate limiting on POST /local/skills/:id/eval (10/min per user -> 11th returns 429)
    for (let i = 0; i < 10; i += 1) {
      const okRes = await fetch(`${server.url}/local/skills/sk-bob-rate/eval`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${bobToken}`, 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(okRes.status).toBe(200);
    }
    const limitedRes = await fetch(`${server.url}/local/skills/sk-bob-rate/eval`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bobToken}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(limitedRes.status).toBe(429);
  });
});

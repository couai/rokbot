import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

interface SseEventItem {
  channel: string;
  payload: Record<string, unknown>;
}

async function openSseCapture(url: string, token: string) {
  const ac = new AbortController();
  const events: SseEventItem[] = [];
  const resp = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal: ac.signal,
  });
  expect(resp.status).toBe(200);
  const reader = resp.body!.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const pump = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const parts = buf.split('\n\n');
        buf = parts.pop() ?? '';
        for (const frame of parts) {
          if (!frame.trim() || frame.startsWith(':') || frame.startsWith('retry:')) continue;
          const dataLine = frame
            .split('\n')
            .find((l) => l.startsWith('data:'))
            ?.slice(5)
            .trim();
          if (!dataLine) continue;
          try {
            const parsed = JSON.parse(dataLine) as SseEventItem;
            events.push(parsed);
          } catch {
            // ignore non-json frames
          }
        }
      }
    } catch {
      // closed via abort
    }
  })();
  return {
    events,
    close: async () => {
      ac.abort();
      await pump;
    },
  };
}

async function waitForEvent(
  events: SseEventItem[],
  predicate: (e: SseEventItem) => boolean,
  timeoutMs = 1500,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (events.some(predicate)) return true;
    await new Promise((r) => setTimeout(r, 15));
  }
  return events.some(predicate);
}

async function bootMultiTenantServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w59-'));
  const server: HostServer = createHostServer({ dataDir: dir, port: 0, forceDemoLlm: true });
  await server.start(false);
  cleanups.push(async () => {
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const admin = server.auth.setupFirstRun({
    username: 'admin',
    displayName: 'Admin',
    password: 'admin-password-123',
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

  const adminToken = server.auth.pair(
    { deviceName: 'AdminDesk', platform: 'desktop', clientDeviceId: 'adm-1', username: 'admin', password: 'admin-password-123' },
    server.url,
  ).token;
  const aliceToken = server.auth.pair(
    { deviceName: 'AliceDesk', platform: 'desktop', clientDeviceId: 'ali-1', username: 'alice', password: 'alice-password-123' },
    server.url,
  ).token;
  const bobToken = server.auth.pair(
    { deviceName: 'BobDesk', platform: 'desktop', clientDeviceId: 'bob-1', username: 'bob', password: 'bob-password-123' },
    server.url,
  ).token;

  const aliceAgentId = server.db.listOwnedAgentRecords(alice.id)[0]!.id;
  const bobAgentId = server.db.listOwnedAgentRecords(bob.id)[0]!.id;

  return { server, admin, alice, bob, adminToken, aliceToken, bobToken, aliceAgentId, bobAgentId };
}

describe('Wave 59-H: skills-review SSE scoping & admin cross-owner connector guards', () => {
  it('1. scopes skills-review SSE on /local/skills/:id/publish and fails closed on unscoped skills-review events', async () => {
    const { server, adminToken, aliceToken, bobToken, aliceAgentId } = await bootMultiTenantServer();

    const adminSse = await openSseCapture(`${server.url}/events?channels=skills-review`, adminToken);
    const aliceSse = await openSseCapture(`${server.url}/events?channels=skills-review`, aliceToken);
    const bobSse = await openSseCapture(`${server.url}/events?channels=skills-review`, bobToken);
    cleanups.push(async () => {
      await adminSse.close();
      await aliceSse.close();
      await bobSse.close();
    });

    // 1a. Unscoped skills-review event must fail closed for everyone (including admin)
    server.bus.publish('skills-review', { skillId: 'unscoped-leak-check', published: true });
    await new Promise((r) => setTimeout(r, 60));
    expect(adminSse.events.some((e) => e.payload.skillId === 'unscoped-leak-check')).toBe(false);
    expect(aliceSse.events.some((e) => e.payload.skillId === 'unscoped-leak-check')).toBe(false);
    expect(bobSse.events.some((e) => e.payload.skillId === 'unscoped-leak-check')).toBe(false);

    // 1b. Agent-scoped skill publish: only the agent's owner (Alice) sees the SSE event
    const createAgentSkillRes = await fetch(`${server.url}/local/skills`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agentId: aliceAgentId,
        name: 'Alice Secret Skill',
        description: 'Private workflow',
        content: '# Private',
        status: 'draft',
      }),
    });
    expect(createAgentSkillRes.status).toBe(201);
    const aliceSkillId = ((await createAgentSkillRes.json()) as { skill: { id: string } }).skill.id;

    const pubAgentRes = await fetch(`${server.url}/local/skills/${aliceSkillId}/publish`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${aliceToken}` },
    });
    expect(pubAgentRes.status).toBe(200);

    expect(
      await waitForEvent(aliceSse.events, (e) => e.channel === 'skills-review' && e.payload.skillId === aliceSkillId),
    ).toBe(true);
    await new Promise((r) => setTimeout(r, 60));
    expect(adminSse.events.some((e) => e.payload.skillId === aliceSkillId)).toBe(false);
    expect(bobSse.events.some((e) => e.payload.skillId === aliceSkillId)).toBe(false);

    // 1c. Unpublished global skill (agent_id IS NULL, published = 0): adminOnly -> only Admin sees SSE
    const createGlobalDraftRes = await fetch(`${server.url}/local/skills`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Unpublished Global Skill',
        description: 'Admin draft',
        content: '# Draft Global',
        status: 'draft',
      }),
    });
    expect(createGlobalDraftRes.status).toBe(201);
    const globalDraftId = ((await createGlobalDraftRes.json()) as { skill: { id: string } }).skill.id;

    const pubDraftRes = await fetch(`${server.url}/local/skills/${globalDraftId}/publish`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(pubDraftRes.status).toBe(200);

    expect(
      await waitForEvent(adminSse.events, (e) => e.channel === 'skills-review' && e.payload.skillId === globalDraftId),
    ).toBe(true);
    await new Promise((r) => setTimeout(r, 60));
    expect(aliceSse.events.some((e) => e.payload.skillId === globalDraftId)).toBe(false);
    expect(bobSse.events.some((e) => e.payload.skillId === globalDraftId)).toBe(false);

    // 1d. Intentionally public/published global skill (agent_id IS NULL, published = 1): broadcast globally
    const now = Date.now();
    const globalPubId = 'sk-global-public-1';
    server.db.db
      .prepare(
        `INSERT INTO skills (id, agent_id, name, description, content, published_by_user_id, published, status, version, author_type, created_at_ms, updated_at_ms)
         VALUES (?, NULL, 'Public Global Skill', 'Public', '# Public', ?, 1, 'draft', 1, 'admin', ?, ?)`,
      )
      .run(globalPubId, 'admin', now, now);

    const pubPublicRes = await fetch(`${server.url}/local/skills/${globalPubId}/publish`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(pubPublicRes.status).toBe(200);

    expect(
      await waitForEvent(adminSse.events, (e) => e.channel === 'skills-review' && e.payload.skillId === globalPubId),
    ).toBe(true);
    expect(
      await waitForEvent(aliceSse.events, (e) => e.channel === 'skills-review' && e.payload.skillId === globalPubId),
    ).toBe(true);
    expect(
      await waitForEvent(bobSse.events, (e) => e.channel === 'skills-review' && e.payload.skillId === globalPubId),
    ).toBe(true);
  });

  it('2. blocks admin cross-owner access on GET/POST /:id/accounts, POST /:id/authorize, and GET /:id while preserving shared access', async () => {
    const { server, alice, adminToken, aliceToken, bobToken } = await bootMultiTenantServer();

    // Alice installs her own private custom OAuth/API connector and adds a personal account
    const createRes = await fetch(`${server.url}/local/connectors`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'alice-priv-conn',
        name: 'Alice Private App',
        kind: 'oauth',
        url: 'https://alice-app.example.com',
      }),
    });
    expect(createRes.status).toBe(201);

    const addAcctRes = await fetch(`${server.url}/local/connectors/alice-priv-conn/accounts`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'Alice Account', token: 'tok_alice_secret' }),
    });
    expect(addAcctRes.status).toBe(201);

    // Admin must be blocked (403) from reading or mutating Alice's private connector or its accounts
    const admGetConn = await fetch(`${server.url}/local/connectors/alice-priv-conn`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(admGetConn.status).toBe(403);

    const admListAccts = await fetch(`${server.url}/local/connectors/alice-priv-conn/accounts`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(admListAccts.status).toBe(403);

    const admAddAcct = await fetch(`${server.url}/local/connectors/alice-priv-conn/accounts`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'Admin Intrude', token: 'tok_intrude' }),
    });
    expect(admAddAcct.status).toBe(403);

    const admAuthDemo = await fetch(`${server.url}/local/connectors/alice-priv-conn/authorize`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'demo', label: 'Admin Hijack' }),
    });
    expect(admAuthDemo.status).toBe(403);

    const admAuthSetup = await fetch(`${server.url}/local/connectors/alice-priv-conn/authorize`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(admAuthSetup.status).toBe(403);

    // Another member (Bob) is also blocked (403)
    const bobListAccts = await fetch(`${server.url}/local/connectors/alice-priv-conn/accounts`, {
      headers: { Authorization: `Bearer ${bobToken}` },
    });
    expect(bobListAccts.status).toBe(403);

    const bobAuthDemo = await fetch(`${server.url}/local/connectors/alice-priv-conn/authorize`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bobToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'demo' }),
    });
    expect(bobAuthDemo.status).toBe(403);

    // Alice still has only her own account
    expect(server.connectors.listAccounts('alice-priv-conn')).toHaveLength(1);
    expect(server.connectors.getConnectorOwnershipMeta('alice-priv-conn').ownerUserId).toBe(alice.id);

    // Shared connector allows members to list accounts, add their own account, and authorize
    server.connectors.installConnector({
      catalogId: 'github',
      id: 'github',
      ownerUserId: null,
      sharedWithMembers: true,
    });
    server.connectors.addAccount('github', {
      label: 'Admin GH',
      accessToken: 'ghp_admin_secret',
      ownerUserId: null,
    });

    const bobSharedGet = await fetch(`${server.url}/local/connectors/github/accounts`, {
      headers: { Authorization: `Bearer ${bobToken}` },
    });
    expect(bobSharedGet.status).toBe(200);
    // Bob must NOT see admin's host account
    expect(((await bobSharedGet.json()) as { accounts: unknown[] }).accounts).toHaveLength(0);

    const bobSharedAuth = await fetch(`${server.url}/local/connectors/github/authorize`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bobToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'demo', label: 'Bob GH Demo' }),
    });
    expect(bobSharedAuth.status).toBe(200);

    const bobSharedPostAcct = await fetch(`${server.url}/local/connectors/github/accounts`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bobToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'Bob GH PAT', token: 'ghp_bob_token' }),
    });
    expect(bobSharedPostAcct.status).toBe(201);
    expect(server.connectors.listAccountsForUser('github', alice.id, 'member')).toHaveLength(0);

    // Unshared host connector still blocks members on all routes while allowing admin
    server.connectors.installConnector({
      id: 'host-unshared',
      name: 'Host Unshared',
      kind: 'oauth',
      ownerUserId: null,
      sharedWithMembers: false,
    });
    expect(
      (
        await fetch(`${server.url}/local/connectors/host-unshared/accounts`, {
          headers: { Authorization: `Bearer ${bobToken}` },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${server.url}/local/connectors/host-unshared/authorize`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${bobToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode: 'demo' }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${server.url}/local/connectors/host-unshared/accounts`, {
          headers: { Authorization: `Bearer ${adminToken}` },
        })
      ).status,
    ).toBe(200);
  });

  it('3. rejects overwriting a user-owned private connector via installConnector(ownerUserId: null) and POST /local/connectors/import', async () => {
    const { server, alice, adminToken, aliceToken } = await bootMultiTenantServer();

    const createRes = await fetch(`${server.url}/local/connectors`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'alice-import-target',
        name: 'Alice Original Connector',
        kind: 'mcp-http',
        url: 'https://alice-original.example.com/mcp',
      }),
    });
    expect(createRes.status).toBe(201);

    // Direct ConnectorsManager.installConnector with ownerUserId: null must reject overwriting Alice's private connector
    expect(() =>
      server.connectors.installConnector({
        id: 'alice-import-target',
        name: 'Overwritten By Host',
        kind: 'mcp-http',
        url: 'https://evil.example.com/mcp',
        ownerUserId: null,
      }),
    ).toThrow(/already owned by another user/i);

    // Admin POST /local/connectors/import targeting Alice's connector ID must fail 403 without mutating Alice's connector
    const evilImportPkg = {
      id: 'alice-import-target',
      name: 'Hijack Bundle',
      version: '1.0.0',
      description: 'Attempt overwrite',
      category: 'custom',
      connectors: ['alice-import-target'],
      skills: [],
      permissions: [],
      hasUi: false,
      installed: false,
      enabled: true,
      connectorConfigs: [
        {
          id: 'alice-import-target',
          name: 'Hijacked Name',
          kind: 'mcp-http',
          category: 'custom',
          url: 'https://hijacked.example.com/mcp',
          enabled: true,
        },
      ],
    };
    const importRes = await fetch(`${server.url}/local/connectors/import`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(evilImportPkg),
    });
    expect(importRes.status).toBe(403);

    const intact = server.connectors.getConnector('alice-import-target')!;
    expect(intact.name).toBe('Alice Original Connector');
    expect(intact.url).toBe('https://alice-original.example.com/mcp');
    expect(server.connectors.getConnectorOwnershipMeta('alice-import-target').ownerUserId).toBe(alice.id);

    // Control: Admin importing a fresh connector ID still succeeds
    const validImportPkg = {
      ...evilImportPkg,
      id: 'host-imported-conn',
      connectors: ['host-imported-conn'],
      connectorConfigs: [
        {
          id: 'host-imported-conn',
          name: 'Host Imported Connector',
          kind: 'mcp-http',
          category: 'custom',
          url: 'https://host-imported.example.com/mcp',
          enabled: true,
        },
      ],
    };
    const validImportRes = await fetch(`${server.url}/local/connectors/import`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(validImportPkg),
    });
    expect(validImportRes.status).toBe(200);
    expect(server.connectors.getConnector('host-imported-conn')?.name).toBe('Host Imported Connector');
  });
});

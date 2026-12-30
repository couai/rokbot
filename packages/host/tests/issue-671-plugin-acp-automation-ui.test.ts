import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { upsertVaultSecret } from '../src/storage/vault.js';
import { PluginStateStore } from '../src/plugins/state-store.js';

const servers: HostServer[] = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function bootServer() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-671-'));
  tmpDirs.push(dataDir);
  const server = createHostServer({ dataDir, port: 0, forceDemoLlm: true, boxMode: 'host' });
  servers.push(server);
  const admin = server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
  const member = server.auth.createUser({
    username: 'member671',
    displayName: 'Member',
    password: 'password123',
    role: 'member',
  });
  await server.start(false);

  const adminLoginRes = await fetch(`${server.url}/admin/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
    body: JSON.stringify({ username: 'admin', password: 'password123' }),
  });
  const adminCookie = (adminLoginRes.headers.get('set-cookie') ?? '').split(';')[0]!;
  const { token: adminToken } = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'Admin' });
  const { token: memberToken } = server.auth.login({ username: 'member671', password: 'password123', deviceName: 'Member' });

  return { server, dataDir, admin, member, adminCookie, adminToken, memberToken };
}

function writeMockAcpScript(dir: string, secretCanary?: string): string {
  const scriptPath = path.join(dir, 'mock-acp-probe.mjs');
  const script = `#!/usr/bin/env node
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') {
    if (process.env.FORCE_FAIL === '1') {
      process.stderr.write('boom token=' + (process.env.SECRET_ENV || '${secretCanary ?? ''}') + '\\n');
      process.exit(1);
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'MockProbeACP', version: '2.1.0' },
        agentCapabilities: { loadSession: true, promptCapabilities: { image: true }, mcpCapabilities: { http: true } },
        authMethods: [{ id: 'api-key', name: 'API Key' }],
      },
    }) + '\\n');
  }
});
`;
  fs.writeFileSync(scriptPath, script, { mode: 0o755 });
  return scriptPath;
}

describe('Issue #671: Plugin v3, ACP, and Automation UI backend contracts', () => {
  it('A2: registers agent-notes & rokbot-schedule in both marketplaces and serves agent-notes static UI', async () => {
    const { server, adminCookie, adminToken } = await bootServer();

    const adminMarket = await fetch(`${server.url}/admin/api/plugins/marketplace`, {
      headers: { cookie: adminCookie, 'x-rokbot-csrf': '1' },
    });
    expect(adminMarket.status).toBe(200);
    const adminIds = ((await adminMarket.json()) as { items: Array<{ id: string }> }).items.map((x) => x.id);
    expect(adminIds).toContain('agent-notes');
    expect(adminIds).toContain('rokbot-schedule');

    const localMarket = await fetch(`${server.url}/local/plugins/marketplace`, {
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(localMarket.status).toBe(200);
    const localItems = ((await localMarket.json()) as { items: Array<{ id: string; hasUi: boolean }> }).items;
    const notesItem = localItems.find((x) => x.id === 'agent-notes');
    expect(notesItem?.hasUi).toBe(true);
    expect(localItems.some((x) => x.id === 'rokbot-schedule')).toBe(true);

    const installRes = await fetch(`${server.url}/admin/api/plugins/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: adminCookie, 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ pluginId: 'agent-notes' }),
    });
    expect(installRes.status).toBe(200);

    const ticketRes = await fetch(`${server.url}/local/plugins/ui-ticket`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ pluginId: 'agent-notes' }),
    });
    expect(ticketRes.status).toBe(200);
    const { ticket } = (await ticketRes.json()) as { ticket: string };
    const uiRes = await fetch(`${server.url}/plugin-ui/agent-notes/?ticket=${encodeURIComponent(ticket)}`);
    expect(uiRes.status).toBe(200);
    const html = await uiRes.text();
    expect(html).toContain('Agent Notes');
    expect(html).toContain('app.js');
    expect(uiRes.headers.get('content-security-policy') ?? '').not.toContain("script-src 'none'");
  });

  it('A3: returns plugin_state usage and quotas via GET /admin/api/plugins/:id/state/usage', async () => {
    const { server, admin, adminCookie } = await bootServer();
    await fetch(`${server.url}/admin/api/plugins/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: adminCookie, 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ pluginId: 'agent-notes' }),
    });
    const store = new PluginStateStore(server.db);
    store.set({
      pluginId: 'agent-notes',
      ownerUserId: admin.id,
      scope: 'agent',
      agentId: 'main',
      key: 'notes',
      value: [{ id: '1', text: 'hello' }],
    });

    const res = await fetch(`${server.url}/admin/api/plugins/agent-notes/state/usage`, {
      headers: { cookie: adminCookie, 'x-rokbot-csrf': '1' },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      usage: { keyCount: number; totalBytes: number; userCount: number; quotas: { maxKeysPerUser: number; maxValueBytes: number; maxTotalBytesPerUser: number } };
    };
    expect(body.ok).toBe(true);
    expect(body.usage.keyCount).toBe(1);
    expect(body.usage.totalBytes).toBeGreaterThan(0);
    expect(body.usage.userCount).toBe(1);
    expect(body.usage.quotas.maxKeysPerUser).toBe(500);
  });

  it('B1/B2/B3/B4/B5: supports secrets metadata, full 17-field ACP profile, ad-hoc probe with scrubbing, runs list, presets, and scoped /local/acp/agents', async () => {
    const { server, dataDir, admin, adminCookie, adminToken, memberToken } = await bootServer();
    const canary = 'sk-super-secret-canary-671';
    upsertVaultSecret(server.db, {
      userId: admin.id,
      name: 'MOCK_API_KEY',
      envVarName: 'MOCK_API_KEY',
      value: canary,
      scope: 'global',
    });

    // B2: /admin/api/secrets returns metadata only, NEVER plaintext.
    const secRes = await fetch(`${server.url}/admin/api/secrets`, {
      headers: { cookie: adminCookie, 'x-rokbot-csrf': '1' },
    });
    expect(secRes.status).toBe(200);
    const secText = await secRes.text();
    expect(secText).toContain('MOCK_API_KEY');
    expect(secText).not.toContain(canary);

    // B5: presets include boolean available + installHint.
    const presetsRes = await fetch(`${server.url}/admin/api/acp/agents?refresh=1`, {
      headers: { cookie: adminCookie, 'x-rokbot-csrf': '1' },
    });
    expect(presetsRes.status).toBe(200);
    const presetsJson = (await presetsRes.json()) as {
      presets: Array<{ id: string; available: boolean; installHint?: string }>;
    };
    expect(presetsJson.presets.length).toBeGreaterThanOrEqual(5);
    for (const p of presetsJson.presets) {
      expect(typeof p.available).toBe('boolean');
      expect(Boolean(p.installHint)).toBe(true);
    }

    // B3: ad-hoc probe (missing binary fast-fails; valid mock succeeds; failing mock scrubs vault canary).
    const missingRes = await fetch(`${server.url}/admin/api/acp/agents/probe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: adminCookie, 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ command: 'nonexistent-acp-bin-671' }),
    });
    expect(missingRes.status).toBe(200);
    const missingJson = (await missingRes.json()) as { ok: boolean; error?: string };
    expect(missingJson.ok).toBe(false);
    expect(missingJson.error).toContain('executable not found');

    const mockScript = writeMockAcpScript(dataDir, canary);
    const okProbeRes = await fetch(`${server.url}/admin/api/acp/agents/probe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: adminCookie, 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ command: mockScript, args: [], sandbox: 'none', cwd: dataDir }),
    });
    expect(okProbeRes.status).toBe(200);
    const okProbe = (await okProbeRes.json()) as {
      ok: boolean;
      agentInfo?: { name: string; version?: string };
      agentCapabilities?: { loadSession?: boolean };
    };
    expect(okProbe.ok).toBe(true);
    expect(okProbe.agentInfo?.name).toBe('MockProbeACP');
    expect(okProbe.agentCapabilities?.loadSession).toBe(true);

    const scrubProbeRes = await fetch(`${server.url}/admin/api/acp/agents/probe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: adminCookie, 'x-rokbot-csrf': '1' },
      body: JSON.stringify({
        command: mockScript,
        sandbox: 'none',
        cwd: dataDir,
        env: { FORCE_FAIL: '1', SECRET_ENV: '{{vault:MOCK_API_KEY}}' },
      }),
    });
    const scrubText = await scrubProbeRes.text();
    expect(scrubText).not.toContain(canary);

    // B2: save full 17-field profile (admin-only vs all).
    const saveAdmin = await fetch(`${server.url}/admin/api/acp/agents/admin-acp`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', cookie: adminCookie, 'x-rokbot-csrf': '1' },
      body: JSON.stringify({
        name: 'Admin Only ACP',
        command: mockScript,
        args: ['--fast'],
        env: { API_KEY: '{{vault:MOCK_API_KEY}}' },
        defaultMode: 'code',
        defaultModel: 'mock-model',
        sandbox: 'workspace-write',
        accessScope: 'admin',
        allowedAgentIds: ['main'],
        allowedCwds: [dataDir],
        extraReadPaths: ['~/.claude'],
        extraWritePaths: ['~/.cache'],
        idleTtlMs: 120000,
        injectRokbotMcp: false,
        timeoutMs: 90000,
        description: 'Test profile',
        enabled: true,
      }),
    });
    expect(saveAdmin.status).toBe(200);
    const savedProfile = ((await saveAdmin.json()) as { agent: Record<string, unknown> }).agent;
    expect(savedProfile.defaultMode).toBe('code');
    expect(savedProfile.defaultModel).toBe('mock-model');
    expect(savedProfile.injectRokbotMcp).toBe(false);
    expect(savedProfile.timeoutMs).toBe(90000);
    expect(savedProfile.allowedCwds).toEqual([dataDir]);
    expect(savedProfile.extraWritePaths).toEqual(['~/.cache']);

    // B1: /local/acp/agents enforces accessScope & strips command/env.
    const adminLocal = await fetch(`${server.url}/local/acp/agents`, {
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(adminLocal.status).toBe(200);
    const adminLocalBody = (await adminLocal.json()) as {
      canConfigure: boolean;
      agents: Array<Record<string, unknown>>;
    };
    expect(adminLocalBody.canConfigure).toBe(true);
    expect(adminLocalBody.agents.some((a) => a.id === 'admin-acp')).toBe(true);
    expect(JSON.stringify(adminLocalBody)).not.toContain(mockScript);
    expect(JSON.stringify(adminLocalBody)).not.toContain('MOCK_API_KEY');

    const memberLocal = await fetch(`${server.url}/local/acp/agents`, {
      headers: { authorization: `Bearer ${memberToken}` },
    });
    expect(memberLocal.status).toBe(200);
    const memberLocalBody = (await memberLocal.json()) as {
      canConfigure: boolean;
      agents: Array<Record<string, unknown>>;
    };
    expect(memberLocalBody.canConfigure).toBe(false);
    expect(memberLocalBody.agents.some((a) => a.id === 'admin-acp')).toBe(false);

    // B4: GET /admin/api/acp/runs returns persisted runs.
    const now = Date.now();
    server.db.db
      .prepare(
        `INSERT INTO acp_runs (id, agent_id, conversation_agent_id, owner_user_id, profile_id, session_id, cwd, prompt, status, stop_reason, result_text, thought_text, plan_json, tool_calls_json, usage_json, error, started_at_ms, ended_at_ms, updated_at_ms)
         VALUES (?, 'main', 'main', ?, 'admin-acp', 'sess-1', ?, 'hi', 'completed', 'end_turn', 'ok', '', NULL, '[]', ?, NULL, ?, ?, ?)`,
      )
      .run('run-671', admin.id, dataDir, JSON.stringify({ totalTokens: 42 }), now - 500, now, now);

    const runsRes = await fetch(`${server.url}/admin/api/acp/runs?limit=10`, {
      headers: { cookie: adminCookie, 'x-rokbot-csrf': '1' },
    });
    expect(runsRes.status).toBe(200);
    const runsBody = (await runsRes.json()) as { runs: Array<{ id: string; profileId: string; status: string }> };
    expect(runsBody.runs.some((r) => r.id === 'run-671' && r.profileId === 'admin-acp' && r.status === 'completed')).toBe(true);
  });
});

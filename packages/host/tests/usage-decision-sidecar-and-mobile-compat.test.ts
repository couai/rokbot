import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createSystemOneDecisionProvider } from '../src/kernel/providers/decision.js';
import { HostServer } from '../src/server/app.js';

const cleanupPaths: string[] = [];
const servers: HostServer[] = [];
const mockHttpServers: http.Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupPaths.push(dir);
  return dir;
}

afterEach(async () => {
  for (const s of servers.splice(0)) {
    await s.stop().catch(() => undefined);
  }
  for (const hs of mockHttpServers.splice(0)) {
    await new Promise<void>((resolve) => hs.close(() => resolve()));
  }
  for (const p of cleanupPaths.splice(0)) {
    fs.rmSync(p, { recursive: true, force: true });
  }
});

describe('Usage accounting for decision & sidecar + mobile promptCache compat', () => {
  it('extracts token usage from System-One (JEV) responses', async () => {
    const provider = createSystemOneDecisionProvider(
      {
        id: 'default',
        model: 'jev-latest',
        baseUrl: 'https://code.cosfoc.com/v1/systemone',
        apiKey: 'k-test',
      },
      async () =>
        new Response(
          JSON.stringify({
            model: 'jev-1.14.0',
            answers: {
              decision: { type: 'choice', choice: 'complex', confidence: 0.94 },
            },
            usage: { input_tokens: 333, output_tokens: 38 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    );
    const res = await provider.decide({
      instruction: 'Classify',
      input: 'Refactor auth',
      candidates: ['simple', 'medium', 'complex'],
    });
    expect(res.label).toBe('complex');
    expect(res.usage).toEqual({ input: 333, output: 38 });
  });

  it('records decision (JEV) and sidecar usage into usage_ledger and exposes mobile-friendly promptCache fields', async () => {
    const mock = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '今晚可以吃拉面～' } }] })}\n\n`);
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 120, completion_tokens: 14, prompt_tokens_details: { cached_tokens: 40 } },
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });
    mockHttpServers.push(mock);
    await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', () => resolve()));
    const addr = mock.address() as { port: number };

    const server = new HostServer({
      dataDir: makeTempDir('rokbot-usage-dec-'),
      host: '127.0.0.1',
      port: 0,
      forceDemoLlm: false,
    });
    servers.push(server);
    await server.start();
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    const bot =
      server.db.listAllAgentRecords()[0] ??
      server.db.createAgent({ ownerUserId: admin.id, name: 'Usage Bot' });
    server.db.saveModelConfig({
      version: 1,
      providers: [
        {
          id: 'p-mock',
          name: 'Mock',
          apiFormat: 'openai',
          baseUrl: `http://127.0.0.1:${addr.port}/v1`,
          apiKey: 'k-mock',
        },
      ],
      profiles: [{ id: 'prof-mock', name: 'Mock', providerId: 'p-mock', model: 'mock-gpt', contextWindowTokens: 128_000 }],
      defaultRoute: { profileId: 'prof-mock', effort: 'default', fallbacks: [] },
      botRoutes: {},
      scenarioRoutes: {},
    });
    server.router.reloadFromDb();

    // 1. Decision usage recorded as kind = 'decision'
    server.router.recordDecisionLog({
      agentId: bot.id,
      userId: admin.id,
      scenario: 'runningInterjection',
      providerId: 'p-mock',
      model: 'jev-latest',
      ok: true,
      label: 'STATUS_CHECK',
      latencyMs: 191,
      usage: { input: 210, output: 18 },
    });

    // 2. Legacy sidecar usage rows remain readable in usage_ledger
    server.db.recordUsage({
      userId: admin.id,
      agentId: bot.id,
      providerId: 'p-mock',
      profileId: 'prof-mock',
      model: 'mock-gpt',
      kind: 'sidecar',
      status: 'ok',
      input: 180,
      output: 24,
      latencyMs: 95,
    });

    const ledgerRows = server.db.db
      .prepare('SELECT kind, model, input_tokens, output_tokens FROM usage_ledger WHERE agent_id = ? ORDER BY created_at_ms ASC')
      .all(bot.id) as Array<{ kind: string; model: string; input_tokens: number; output_tokens: number }>;

    const decRow = ledgerRows.find((r) => r.kind === 'decision');
    expect(decRow).toMatchObject({ kind: 'decision', model: 'jev-latest', input_tokens: 210, output_tokens: 18 });

    const sideRow = ledgerRows.find((r) => r.kind === 'sidecar');
    expect(sideRow).toBeTruthy();
    expect(sideRow!.input_tokens).toBeGreaterThan(0);
    expect(sideRow!.output_tokens).toBeGreaterThan(0);

    // 3. inspectContext includes mobile-compatible promptCache fields
    const snap = server.kernel.inspectContext(bot.id, false);
    expect(snap.promptCache).toHaveProperty('supported');
    expect(snap.promptCache).toHaveProperty('hitRatePercent');
    expect(snap.promptCache).toHaveProperty('uncachedInputTokens');
    expect(snap.promptCache).toHaveProperty('hitRatio');
  });

  it('persists subagent_id, computes getSubagentUsageTotals, separates roleBreakdown cacheHitRate, and filters admin/local reports by role/kind/subagentId', async () => {
    const server = new HostServer({
      dataDir: makeTempDir('rokbot-usage-role-'),
      host: '127.0.0.1',
      port: 0,
      forceDemo: true,
    });
    servers.push(server);
    await server.start();
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    const session = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'Test' });
    const bot =
      server.db.listAllAgentRecords()[0] ??
      server.db.createAgent({ ownerUserId: admin.id, name: 'Role Bot' });

    server.db.recordUsage({
      userId: admin.id,
      agentId: bot.id,
      providerId: 'p1',
      profileId: 'prof1',
      model: 'main-gpt',
      kind: 'chat',
      input: 1000,
      output: 200,
      cacheRead: 800,
      latencyMs: 500,
    });
    server.db.recordUsage({
      userId: admin.id,
      agentId: bot.id,
      subagentId: 'sub-worker-42',
      providerId: 'p1',
      profileId: 'prof1',
      model: 'worker-gpt',
      kind: 'subagent',
      input: 2000,
      output: 300,
      cacheRead: 400,
      latencyMs: 1200,
    });
    server.db.recordUsage({
      userId: admin.id,
      agentId: bot.id,
      providerId: 'p1',
      profileId: 'prof1',
      model: 'jev-latest',
      kind: 'decision',
      input: 500,
      output: 50,
      cacheRead: 0,
      latencyMs: 150,
    });

    const totalsMap = server.db.getSubagentUsageTotals(bot.id);
    expect(totalsMap.get('sub-worker-42')).toMatchObject({
      requests: 1,
      inputTokens: 2000,
      outputTokens: 300,
      cachedTokens: 400,
      totalTokens: 2300,
    });

    const headers = { Authorization: `Bearer ${session.token}` };
    const repRes = await fetch(`${server.url}/local/usage/report?range=today&timeZone=UTC`, { headers });
    expect(repRes.status).toBe(200);
    const rep = (await repRes.json()) as {
      roleBreakdown: Array<{ role: string; total: number; cacheHitRate: number | null }>;
      requests: { items: Array<{ kind: string; role: string; subagentId: string | null }> };
    };
    const mainRole = rep.roleBreakdown.find((r) => r.role === 'main');
    const workerRole = rep.roleBreakdown.find((r) => r.role === 'worker');
    const decRole = rep.roleBreakdown.find((r) => r.role === 'decision');
    expect(mainRole?.cacheHitRate).toBeCloseTo(0.8, 2);
    expect(workerRole?.cacheHitRate).toBeCloseTo(0.2, 2);
    expect(decRole?.total).toBe(550);
    expect(rep.requests.items.find((i) => i.kind === 'subagent')?.subagentId).toBe('sub-worker-42');

    const roleFilterRes = await fetch(`${server.url}/local/usage/report?range=today&role=worker&timeZone=UTC`, { headers });
    const roleFiltered = (await roleFilterRes.json()) as { totals: { requests: number; total: number } };
    expect(roleFiltered.totals.requests).toBe(1);
    expect(roleFiltered.totals.total).toBe(2300);

    const subFilterRes = await fetch(`${server.url}/local/usage/report?range=today&subagentId=sub-worker-42&timeZone=UTC`, { headers });
    const subFiltered = (await subFilterRes.json()) as { totals: { requests: number } };
    expect(subFiltered.totals.requests).toBe(1);

    const adminLoginRes = await fetch(`${server.url}/admin/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ username: 'admin', password: 'password123' }),
    });
    expect(adminLoginRes.status).toBe(200);
    const adminCookie = (adminLoginRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '';

    const adminRes = await fetch(`${server.url}/admin/api/usage/report?range=today&kind=subagent&timeZone=UTC`, {
      headers: { Cookie: adminCookie, 'x-rokbot-csrf': '1' },
    });
    expect(adminRes.status).toBe(200);
    const adminRep = (await adminRes.json()) as { totals: { requests: number }; requests: { items: Array<{ subagentId: string | null }> } };
    expect(adminRep.totals.requests).toBe(1);
    expect(adminRep.requests.items[0]?.subagentId).toBe('sub-worker-42');
  });
});

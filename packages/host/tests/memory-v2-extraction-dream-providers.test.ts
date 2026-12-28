import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostServer } from '../src/server/app.js';
import {
  createExternalMemoryProvider,
  HybridMemoryEngine,
  MemoryExtractionController,
} from '../src/kernel/engine/index.js';
import { PromptAssembler, RUNTIME_CONTEXT_SECTION_KEYS } from '../src/kernel/prompt-assembler.js';

function makeTmpDir(prefix = 'rokbot-mem-v2-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createMockOpenAiServer(
  handler: (body: Record<string, unknown>, callIndex: number) => {
    status?: number;
    text?: string;
    usage?: { prompt_tokens: number; completion_tokens: number };
  },
) {
  let idx = 0;
  const bodies: Array<Record<string, unknown>> = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      bodies.push(parsed);
      const reply = handler(parsed, idx++);
      if (reply.status && reply.status >= 400) {
        res.writeHead(reply.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: reply.text ?? 'mock error' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (reply.text) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply.text } }] })}\n\n`);
      }
      if (reply.usage) {
        res.write(`data: ${JSON.stringify({ choices: [], usage: reply.usage })}\n\n`);
      }
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  return new Promise<{ url: string; bodies: Array<Record<string, unknown>>; close: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({
        url: `http://127.0.0.1:${addr.port}/v1`,
        bodies,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

async function bootServer(baseUrl: string) {
  const dir = makeTmpDir();
  const wsDir = path.join(dir, 'workspace');
  fs.mkdirSync(wsDir, { recursive: true });
  const server = new HostServer({
    dataDir: dir,
    host: '127.0.0.1',
    port: 0,
    forceDemoLlm: false,
    boxMode: 'host',
    hostBoxWorkspaceDir: wsDir,
  });
  await server.start();
  const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  const login = server.auth.login({
    username: 'admin',
    password: 'password123',
    deviceName: 'test-device',
  });
  const sessionToken = login.token;

  server.db.saveModelConfig({
    providers: [
      {
        id: 'prov-test',
        name: 'Test',
        apiFormat: 'openai',
        baseUrl,
        apiKey: 'test-key',
      },
    ],
    profiles: [
      {
        id: 'prof-chat',
        name: 'Chat Profile',
        providerId: 'prov-test',
        model: 'mock-chat',
        contextWindowTokens: 128_000,
      },
      {
        id: 'prof-memory',
        name: 'Memory Profile',
        providerId: 'prov-test',
        model: 'mock-memory',
        contextWindowTokens: 64_000,
      },
    ],
    defaultRoute: { profileId: 'prof-chat' },
    scenarioRoutes: {
      memory: { profileId: 'prof-memory' },
    },
  });
  server.router.reloadFromDb();

  const agent =
    server.db.listAgentRecordsForUser(admin.id, 'admin').find((a) => !a.isGroup) ??
    server.db.listAgentRecordsForUser(admin.id, 'admin')[0]!;

  const apiBase = server.url;
  return { server, dir, wsDir, userId: admin.id, sessionToken, agentId: agent.id, apiBase };
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

describe('Memory v2: schema, extraction, flush, Auto Dream, PromptAssembler, providers & routes', () => {
  it('supports memory_items v2 CRUD, supersede guard, reinforce, archive and FTS includeArchived', async () => {
    const mock = await createMockOpenAiServer(() => ({ text: '{"operations":[]}' }));
    cleanups.push(() => mock.close());
    const ctx = await bootServer(mock.url);
    cleanups.push(async () => {
      await ctx.server.stop();
      fs.rmSync(ctx.dir, { recursive: true, force: true });
    });

    const engine = new HybridMemoryEngine(ctx.server.db);
    const oldItem = engine.upsertItem({
      scope: 'agent',
      ownerId: ctx.agentId,
      category: 'fact',
      content: 'Primary deployment region is us-east-1',
      confidence: 0.9,
      source: 'auto_extract',
    })!;
    expect(oldItem.status).toBe('active');

    // Self-supersede guard
    expect(ctx.server.db.supersedeMemoryItem(oldItem.id, oldItem.id)).toBe(false);

    const newItem = engine.upsertItem({
      scope: 'agent',
      ownerId: ctx.agentId,
      category: 'fact',
      content: 'Primary deployment region migrated to ap-northeast-1',
      confidence: 0.95,
      source: 'auto_extract',
    })!;
    expect(ctx.server.db.supersedeMemoryItem(oldItem.id, newItem.id)).toBe(true);
    expect(ctx.server.db.getMemoryItemById(oldItem.id)?.status).toBe('superseded');
    expect(ctx.server.db.getMemoryItemById(oldItem.id)?.supersededBy).toBe(newItem.id);

    const reinforced = ctx.server.db.reinforceMemoryItem(newItem.id, Date.now(), ['msg-1']);
    expect(reinforced?.evidenceCount).toBe(2);
    expect(reinforced?.confidence).toBeCloseTo(1.0, 4);

    // Active-only search excludes superseded item
    const activeHits = engine.search({
      agentId: ctx.agentId,
      userId: ctx.userId,
      query: 'us-east-1',
      includeArchived: false,
    });
    expect(activeHits.some((h) => h.id === oldItem.id)).toBe(false);

    // includeArchived finds superseded item
    const allHits = engine.search({
      agentId: ctx.agentId,
      userId: ctx.userId,
      query: 'us-east-1',
      includeArchived: true,
    });
    expect(allHits.some((h) => h.id === oldItem.id)).toBe(true);

    // Archive and restore
    ctx.server.db.updateMemoryItem(newItem.id, { status: 'archived' });
    expect(ctx.server.db.getMemoryItemById(newItem.id)?.status).toBe('archived');
    ctx.server.db.updateMemoryItem(newItem.id, { status: 'active' });
    expect(ctx.server.db.getMemoryItemById(newItem.id)?.status).toBe('active');
  });

  it('extracts incrementally via scenarioRoutes.memory, scrubs Vault secrets, records usage kind=memory, and isolates errors', async () => {
    let failNext = false;
    const mock = await createMockOpenAiServer((body) => {
      if (failNext) return { status: 500, text: 'upstream boom' };
      const joined = JSON.stringify(body.messages ?? []);
      // Secret MUST be scrubbed before reaching LLM
      expect(joined).not.toContain('SUPER_TOP_SECRET_VALUE_987654');
      return {
        text: JSON.stringify({
          operations: [
            {
              op: 'ADD',
              scope: 'user',
              category: 'preference',
              content: 'Prefers concise Chinese replies and Asia/Shanghai timezone',
              confidence: 0.92,
            },
            {
              op: 'ADD',
              scope: 'agent',
              category: 'fact',
              content: 'Attempted key leak sk-1234567890abcdefghijklmnop',
              confidence: 0.9,
            },
          ],
        }),
        usage: { prompt_tokens: 120, completion_tokens: 45 },
      };
    });
    cleanups.push(() => mock.close());
    const ctx = await bootServer(mock.url);
    cleanups.push(async () => {
      await ctx.server.stop();
      fs.rmSync(ctx.dir, { recursive: true, force: true });
    });

    // Save a vault secret for scrubbing check via /local/secrets
    const secRes = await fetch(`${ctx.apiBase}/local/secrets`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${ctx.sessionToken}`,
      },
      body: JSON.stringify({
        name: 'PROD_TOKEN',
        value: 'SUPER_TOP_SECRET_VALUE_987654',
        scope: 'global',
      }),
    });
    expect(secRes.status).toBe(201);

    // Append transcript entries containing secret + durable preference
    ctx.server.db.appendTranscriptEntry(ctx.agentId, {
      kind: 'message',
      role: 'user',
      content: '请记住我偏好简洁中文回复，时区是 Asia/Shanghai，token 是 SUPER_TOP_SECRET_VALUE_987654',
    } as never);
    ctx.server.db.appendTranscriptEntry(ctx.agentId, {
      kind: 'message',
      role: 'assistant',
      content: '好的，我已记住你的偏好。',
    } as never);

    // Error isolation: cursor must NOT advance when LLM fails
    failNext = true;
    const failedRes = await ctx.server.kernel.memoryExtractor.extractIncrementalForAgent(ctx.agentId, { force: true });
    expect(failedRes.ok).toBe(false);
    expect(ctx.server.db.getMemoryExtractionCursor(ctx.agentId).lastExtractedSeq).toBe(0);

    // Retry succeeds: uses mock-memory model, scrubs secret, blocks sk-* credential, advances cursor
    failNext = false;
    const okRes = await ctx.server.kernel.memoryExtractor.extractIncrementalForAgent(ctx.agentId, { force: true });
    expect(okRes.ok).toBe(true);
    expect(okRes.added).toBe(1);
    expect(mock.bodies.at(-1)?.model).toBe('mock-memory');
    expect(ctx.server.db.getMemoryExtractionCursor(ctx.agentId).lastExtractedSeq).toBeGreaterThan(0);

    const userItems = ctx.server.db.listMemoryItems({
      owners: [{ scope: 'user', ownerId: ctx.userId }],
      status: 'active',
    });
    expect(userItems.some((i) => i.content.includes('Asia/Shanghai'))).toBe(true);

    const agentItems = ctx.server.db.listMemoryItems({
      owners: [{ scope: 'agent', ownerId: ctx.agentId }],
      status: 'active',
    });
    expect(agentItems.some((i) => i.content.includes('sk-123456'))).toBe(false);

    // Usage ledger records kind: 'memory'
    const usageRows = ctx.server.db.db
      .prepare("SELECT kind FROM usage_ledger WHERE kind = 'memory'")
      .all() as Array<{ kind: string }>;
    expect(usageRows.length).toBeGreaterThanOrEqual(1);
  });

  it('skips cron turns by default and triggers pre-compaction flush', async () => {
    const mock = await createMockOpenAiServer(() => ({
      text: JSON.stringify({
        operations: [
          { op: 'ADD', scope: 'agent', category: 'project', content: 'Release target date is 2027-01-15', confidence: 0.9 },
        ],
      }),
    }));
    cleanups.push(() => mock.close());
    const ctx = await bootServer(mock.url);
    cleanups.push(async () => {
      await ctx.server.stop();
      fs.rmSync(ctx.dir, { recursive: true, force: true });
    });

    const spy = vi.spyOn(ctx.server.kernel.memoryExtractor, 'extractIncrementalForAgent');
    ctx.server.kernel.memoryExtractor.noteTurnCompleted({
      agentId: ctx.agentId,
      userId: ctx.userId,
      isCronTurn: true,
      userText: '请记住这是一个定时巡检消息',
    });
    expect(spy).not.toHaveBeenCalled();

    ctx.server.db.appendTranscriptEntry(ctx.agentId, {
      kind: 'message',
      role: 'user',
      content: 'The release target date is 2027-01-15 for RokBot v2.0',
    } as never);
    await ctx.server.kernel.memoryExtractor.flushBeforeCompaction(ctx.agentId);
    expect(spy).toHaveBeenCalledWith(ctx.agentId, {
      force: true,
      source: 'pre_compaction',
      signal: expect.any(AbortSignal),
    });
    const saved = ctx.server.db.listMemoryItems({ owners: [{ scope: 'agent', ownerId: ctx.agentId }], status: 'active' });
    expect(saved.some((i) => i.content.includes('2027-01-15'))).toBe(true);
  });

  it('runs Auto Dream consolidation without touching manual profile.md or pinned items', async () => {
    let dupId = '';
    let staleId = '';
    let pinnedId = '';
    const mock = await createMockOpenAiServer(() => ({
      text: JSON.stringify({
        operations: [
          {
            op: 'SUPERSEDE',
            targetId: dupId,
            scope: 'agent',
            category: 'project',
            content: 'Backend uses SQLite WAL mode with FTS5',
            confidence: 0.95,
          },
          { op: 'ARCHIVE', targetId: staleId },
          { op: 'ARCHIVE', targetId: pinnedId }, // must be protected
        ],
      }),
    }));
    cleanups.push(() => mock.close());
    const ctx = await bootServer(mock.url);
    cleanups.push(async () => {
      await ctx.server.stop();
      fs.rmSync(ctx.dir, { recursive: true, force: true });
    });

    const manualProfile = '# Manual Profile\nDo NOT overwrite me.';
    const putProfRes = await fetch(`${ctx.apiBase}/local/agents/${ctx.agentId}/memory`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${ctx.sessionToken}`,
      },
      body: JSON.stringify({ content: manualProfile }),
    });
    expect(putProfRes.status).toBe(200);

    const engine = new HybridMemoryEngine(ctx.server.db);
    dupId = engine.upsertItem({ scope: 'agent', ownerId: ctx.agentId, category: 'project', content: 'Uses SQLite database', source: 'auto_extract' })!.id;
    staleId = engine.upsertItem({ scope: 'agent', ownerId: ctx.agentId, category: 'fact', content: 'Temporary debug note from yesterday', source: 'auto_extract' })!.id;
    pinnedId = engine.upsertItem({ scope: 'agent', ownerId: ctx.agentId, category: 'feedback', content: 'Never force push main', pinned: true, source: 'manual' })!.id;

    const dreamRes = await ctx.server.kernel.memoryExtractor.runDreamConsolidation({ agentId: ctx.agentId, force: true });
    expect(dreamRes.ok).toBe(true);
    expect(dreamRes.superseded).toBe(1);
    expect(dreamRes.archived).toBe(1);

    const getProfRes = await fetch(`${ctx.apiBase}/local/agents/${ctx.agentId}/memory`, {
      headers: { authorization: `Bearer ${ctx.sessionToken}` },
    });
    const getProfJson = (await getProfRes.json()) as { content: string };
    expect(getProfJson.content).toBe(manualProfile);
    expect(ctx.server.db.getMemoryItemById(dupId)?.status).toBe('superseded');
    expect(ctx.server.db.getMemoryItemById(staleId)?.status).toBe('archived');
    expect(ctx.server.db.getMemoryItemById(pinnedId)?.status).toBe('active');
  });

  it('PromptAssembler injects durable extracted memories inside <durable-memory-data> when profile.md is empty and keeps memory in RUNTIME_CONTEXT_SECTION_KEYS', async () => {
    const mock = await createMockOpenAiServer(() => ({ text: '{"operations":[]}' }));
    cleanups.push(() => mock.close());
    const ctx = await bootServer(mock.url);
    cleanups.push(async () => {
      await ctx.server.stop();
      fs.rmSync(ctx.dir, { recursive: true, force: true });
    });

    expect(RUNTIME_CONTEXT_SECTION_KEYS.has('memory')).toBe(true);

    const engine = new HybridMemoryEngine(ctx.server.db);
    engine.upsertItem({
      scope: 'agent',
      ownerId: ctx.agentId,
      category: 'feedback',
      content: 'Always run vitest before finishing TypeScript edits',
      confidence: 0.9,
      source: 'auto_extract',
    });
    engine.upsertItem({
      scope: 'agent',
      ownerId: ctx.agentId,
      category: 'fact',
      content: 'Low confidence speculative rumor',
      confidence: 0.4,
      source: 'auto_extract',
    });

    const assembler = new PromptAssembler(ctx.server.db);
    const agent = ctx.server.db.getAgentRecord(ctx.agentId)!;
    const bundle = assembler.assemble({ userId: ctx.userId, speaker: agent, conversation: agent });
    const runtimeText = bundle.runtimeContext.sections.map((s) => s.content).join('\n');
    expect(runtimeText).toContain('<durable-memory-data>');
    expect(runtimeText).toContain('Always run vitest before finishing TypeScript edits');
    expect(runtimeText).not.toContain('Low confidence speculative rumor');
  });

  it('supports external providers (mem0, supermemory, honcho, hindsight), SSRF guard, and encrypted API key persistence', async () => {
    const calls: Array<{ url: string; method: string; body: string; auth?: string }> = [];
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({
        url,
        method: init?.method ?? 'GET',
        body: typeof init?.body === 'string' ? init.body : '',
        auth: headers.Authorization,
      });
      return new Response(
        JSON.stringify({
          results: [{ id: 'ext-1', memory: 'Remote durable fact', content: 'Remote durable fact', score: 0.9 }],
          items: [{ id: 'ext-1', text: 'Remote durable fact', score: 0.9 }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const mockLookup = async () => [{ address: '93.184.216.34' }];
    for (const provider of ['mem0', 'supermemory', 'honcho', 'hindsight'] as const) {
      calls.length = 0;
      const adapter = createExternalMemoryProvider(
        {
          provider,
          mode: 'recall_and_write',
          baseUrl: 'https://memory.example.com',
          hasApiKey: true,
          apiKeyMasked: '••••',
          namespace: 'ns-test',
          timeoutMs: 5000,
          allowLocalhost: true,
          headers: {},
        },
        'ext-secret-key',
        mockFetch,
        mockLookup,
      )!;
      const testRes = await adapter.testConnection();
      expect(testRes.ok).toBe(true);
      const hits = await adapter.recall({
        userId: 'u1',
        agentId: 'a1',
        scope: 'agent',
        query: 'fact',
        limit: 5,
      });
      expect(hits.length).toBeGreaterThanOrEqual(1);
      expect(hits[0].provider).toBe(provider);
      const retainRes = await adapter.retain({
        userId: 'u1',
        agentId: 'a1',
        scope: 'agent',
        items: [{ content: 'Remember this', category: 'fact' }],
      });
      expect(retainRes.ok).toBe(true);
    }

    // SSRF guard blocks cloud metadata endpoint even when allowLocalhost=true
    const ssrfAdapter = createExternalMemoryProvider(
      {
        provider: 'mem0',
        mode: 'recall_only',
        baseUrl: 'http://169.254.169.254',
        hasApiKey: false,
        apiKeyMasked: '',
        namespace: '',
        timeoutMs: 5000,
        allowLocalhost: true,
        headers: {},
      },
      null,
      mockFetch,
    )!;
    const ssrfTest = await ssrfAdapter.testConnection();
    expect(ssrfTest.ok).toBe(false);

    // recall_only must NOT call retain on MemoryExtractionController
    const mockOpenAi = await createMockOpenAiServer(() => ({ text: '{"operations":[]}' }));
    cleanups.push(() => mockOpenAi.close());
    const ctx = await bootServer(mockOpenAi.url);
    cleanups.push(async () => {
      await ctx.server.stop();
      fs.rmSync(ctx.dir, { recursive: true, force: true });
    });

    // Authenticate Admin session cookie for /admin/api/* endpoints
    const adminLoginRes = await fetch(`${ctx.apiBase}/admin/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ username: 'admin', password: 'password123' }),
    });
    expect(adminLoginRes.status).toBe(200);
    const adminCookie = (adminLoginRes.headers.get('set-cookie') ?? '').split(';')[0]!;
    const adminHeaders = {
      'content-type': 'application/json',
      cookie: adminCookie,
      'x-rokbot-csrf': '1',
    };

    // Save config via Admin REST and verify API key is encrypted & never leaked
    const putRes = await fetch(`${ctx.apiBase}/admin/api/memory/config`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        enabled: true,
        externalProvider: {
          provider: 'mem0',
          mode: 'recall_only',
          baseUrl: 'https://api.mem0.ai',
          apiKey: 'mem0_super_secret_key_9999',
          namespace: 'rokbot-prod',
        },
      }),
    });
    expect(putRes.status).toBe(200);
    const getRes = await fetch(`${ctx.apiBase}/admin/api/memory/config`, {
      headers: { cookie: adminCookie },
    });
    expect(getRes.status).toBe(200);
    const getJson = (await getRes.json()) as Record<string, unknown>;
    expect(JSON.stringify(getJson)).not.toContain('mem0_super_secret_key_9999');
    expect((getJson.config as { externalProvider: { hasApiKey: boolean } }).externalProvider.hasApiKey).toBe(true);
    expect(ctx.server.db.getExternalMemoryApiKey()).toBe('mem0_super_secret_key_9999');

    // Admin provider test endpoint handles provider=none gracefully
    const testNoneRes = await fetch(`${ctx.apiBase}/admin/api/memory/provider/test`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ provider: 'none' }),
    });
    expect(testNoneRes.status).toBe(200);
    expect(((await testNoneRes.json()) as { ok: boolean }).ok).toBe(false);

    // Admin Auto Dream trigger endpoint works
    const adminDreamRes = await fetch(`${ctx.apiBase}/admin/api/memory/dream`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ agentId: ctx.agentId }),
    });
    expect(adminDreamRes.status).toBe(200);
    expect(((await adminDreamRes.json()) as { ok: boolean }).ok).toBe(true);

    // Local shared user memory GET/PUT
    const putUserMemRes = await fetch(`${ctx.apiBase}/local/memory`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ctx.sessionToken}` },
      body: JSON.stringify({ content: '# Shared User Memory' }),
    });
    expect(putUserMemRes.status).toBe(200);
    const getUserMemRes = await fetch(`${ctx.apiBase}/local/memory`, {
      headers: { authorization: `Bearer ${ctx.sessionToken}` },
    });
    expect(getUserMemRes.status).toBe(200);
    expect(((await getUserMemRes.json()) as { content: string }).content).toBe('# Shared User Memory');

    // Local REST endpoints end-to-end
    const createItemRes = await fetch(`${ctx.apiBase}/local/memory/items`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ctx.sessionToken}` },
      body: JSON.stringify({ scope: 'agent', agentId: ctx.agentId, category: 'preference', content: 'Use pnpm' }),
    });
    expect(createItemRes.status).toBe(201);
    const createdItem = ((await createItemRes.json()) as { item: { id: string } }).item;

    const patchItemRes = await fetch(`${ctx.apiBase}/local/memory/items/${createdItem.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ctx.sessionToken}` },
      body: JSON.stringify({ pinned: true }),
    });
    expect(patchItemRes.status).toBe(200);

    const settingsRes = await fetch(`${ctx.apiBase}/local/agents/${ctx.agentId}/memory/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ctx.sessionToken}` },
      body: JSON.stringify({ learnEnabled: false }),
    });
    expect(settingsRes.status).toBe(200);
    expect(ctx.server.db.isAgentMemoryLearnEnabled(ctx.agentId)).toBe(false);

    const memDocRes = await fetch(`${ctx.apiBase}/local/agents/${ctx.agentId}/memory`, {
      headers: { authorization: `Bearer ${ctx.sessionToken}` },
    });
    expect(memDocRes.status).toBe(200);
    const memDoc = (await memDocRes.json()) as { learnEnabled: boolean; activeCount: number };
    expect(memDoc.learnEnabled).toBe(false);
    expect(memDoc.activeCount).toBe(1);

    const delItemRes = await fetch(`${ctx.apiBase}/local/memory/items/${createdItem.id}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${ctx.sessionToken}` },
    });
    expect(delItemRes.status).toBe(200);

    // Ensure recall_only doesn't write
    calls.length = 0;
    const ctrl = new MemoryExtractionController({
      db: ctx.server.db,
      bus: ctx.server.bus,
      memoryEngine: new HybridMemoryEngine(ctx.server.db),
      streamMemoryLlmFn: async () => '{"operations":[]}',
      isDemoLlmMode: () => false,
      getVaultPlaintexts: () => [],
      fetchImpl: mockFetch,
    });
    const recalled = await ctrl.recallWithExternalProvider({
      agentId: ctx.agentId,
      userId: ctx.userId,
      query: 'remote',
    });
    expect(recalled.externalItems.length).toBe(1);
    expect(calls.every((c) => c.url.includes('search'))).toBe(true);
  });
});

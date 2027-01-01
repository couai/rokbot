import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemoryModule } from '../src/mcp/tools/memory.js';
import type { McpAuthContext } from '../src/mcp/types.js';
import { createHostServer } from '../src/server/app.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

interface RecordedCall {
  url: string;
  method: string;
  body: Record<string, unknown> | null;
}

async function setupServerWithMockHindsight() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-issue789-'));
  const server = createHostServer({
    dataDir: dir,
    port: 0,
    forceDemoLlm: true,
    boxMode: 'host',
    hostBoxWorkspaceDir: path.join(dir, 'workspace'),
  });
  await server.start(false);
  cleanups.push(async () => {
    server.kernel.backgroundJobs.shutdownAll();
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  const { token } = server.auth.pair(
    {
      deviceName: 'TestClient',
      platform: 'desktop',
      clientDeviceId: 'test-789',
      password: 'password123',
    },
    server.url,
  );
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
  };

  const calls: RecordedCall[] = [];
  let recallResults: Array<Record<string, unknown>> = [];

  const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' && init.body ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    calls.push({ url, method, body });
    if (url.endsWith('/memories/recall')) {
      return Response.json({ results: recallResults });
    }
    if (method === 'DELETE') {
      return Response.json({ memory_units_deleted: 1 });
    }
    return Response.json({ success: true });
  }) as unknown as typeof fetch;

  server.db.saveMemoryConfig({
    externalProvider: {
      provider: 'hindsight',
      mode: 'recall_and_write',
      baseUrl: 'https://hindsight.example.com',
      allowLocalhost: false,
      prefetchEnabled: true,
      forgetEnabled: true,
    },
  });

  const deps = (server.kernel.memoryManager as unknown as { deps: { fetchImpl?: typeof fetch; lookupFn?: unknown } }).deps;
  deps.fetchImpl = mockFetch;
  deps.lookupFn = async () => [{ address: '93.184.216.34', family: 4 }];

  const getRetainedDocs = () =>
    calls
      .filter((c) => c.method === 'POST' && c.url.endsWith('/memories'))
      .flatMap((c) => {
        const items = (c.body?.items as Array<{ document_id?: string; content?: string }> | undefined) ?? [];
        return items.map((it) => ({ url: c.url, id: it.document_id ?? '', content: it.content ?? '' }));
      });

  const getDeletedUrls = () => calls.filter((c) => c.method === 'DELETE').map((c) => c.url);

  const setRecallResults = (rows: Array<Record<string, unknown>>) => {
    recallResults = rows;
  };

  return { server, admin, headers, calls, getRetainedDocs, getDeletedUrls, setRecallResults };
}

describe('Issue #789: sync all 7 local memory write paths with external provider and dedupe recall/prefetch', () => {
  it('path 1: UpdateMemory append retains new items and replace forgets archived before retaining only new items', async () => {
    const { server, admin, calls, getRetainedDocs, getDeletedUrls } = await setupServerWithMockHindsight();

    // append single bullet
    const app1 = await server.kernel.tools.execute('main', admin.id, 'UpdateMemory', {
      scope: 'agent',
      mode: 'append',
      content: '- Initial stable fact Alpha',
    });
    expect(app1.isError).toBeFalsy();
    await vi.waitFor(() => {
      expect(getRetainedDocs().some((d) => d.content.includes('Initial stable fact Alpha'))).toBe(true);
    });

    const alphaItem = server.db
      .listMemoryItems({ owners: [{ scope: 'agent', ownerId: 'main' }], status: 'active' })
      .find((i) => i.content.includes('Initial stable fact Alpha'))!;
    expect(alphaItem).toBeDefined();

    // append multi-line bullets
    calls.length = 0;
    const app2 = await server.kernel.tools.execute('main', admin.id, 'UpdateMemory', {
      scope: 'agent',
      mode: 'append',
      content: '- Temp fact Beta\n- Kept fact Gamma',
    });
    expect(app2.isError).toBeFalsy();
    await vi.waitFor(() => {
      expect(getRetainedDocs().some((d) => d.content.includes('Temp fact Beta'))).toBe(true);
      expect(getRetainedDocs().some((d) => d.content.includes('Kept fact Gamma'))).toBe(true);
    });

    const betaItem = server.db
      .listMemoryItems({ owners: [{ scope: 'agent', ownerId: 'main' }], status: 'active' })
      .find((i) => i.content.includes('Temp fact Beta'))!;

    // replace: remove Beta, keep Alpha + Gamma, add Delta -> forget(Beta) BEFORE retain(Delta), no re-retain of Alpha/Gamma
    calls.length = 0;
    const rep = await server.kernel.tools.execute('main', admin.id, 'UpdateMemory', {
      scope: 'agent',
      mode: 'replace',
      content: '- Initial stable fact Alpha\n- Kept fact Gamma\n- Fresh fact Delta',
    });
    expect(rep.isError).toBeFalsy();
    await vi.waitFor(() => {
      expect(getDeletedUrls().some((u) => u.endsWith(`/documents/${encodeURIComponent(betaItem.id)}`))).toBe(true);
      expect(getRetainedDocs().some((d) => d.content.includes('Fresh fact Delta'))).toBe(true);
    });

    const delIdx = calls.findIndex((c) => c.method === 'DELETE' && c.url.endsWith(`/documents/${encodeURIComponent(betaItem.id)}`));
    const postIdx = calls.findIndex((c) => c.method === 'POST' && c.url.endsWith('/memories'));
    expect(delIdx).toBeGreaterThanOrEqual(0);
    expect(postIdx).toBeGreaterThan(delIdx);
    expect(getRetainedDocs().map((d) => d.content).join('\n')).not.toContain('Initial stable fact Alpha');
    expect(getRetainedDocs().map((d) => d.content).join('\n')).not.toContain('Kept fact Gamma');
    expect(alphaItem.id).toBeTruthy();
  });

  it('paths 2, 3, 4, 5: UI routes for bot Markdown, user Markdown, POST items, and PATCH edit/archive/restore sync externally', async () => {
    const { server, admin, headers, calls, getRetainedDocs, getDeletedUrls } = await setupServerWithMockHindsight();

    // Path 2: PUT /local/agents/main/memory (add bullet, then remove bullet)
    const botPut1 = await fetch(`${server.url}/local/agents/main/memory`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ content: '- Bot UI fact One' }),
    });
    expect(botPut1.status).toBe(200);
    await vi.waitFor(() => {
      expect(getRetainedDocs().some((d) => d.url.includes('agent%3Amain') && d.content.includes('Bot UI fact One'))).toBe(true);
    });
    const botOne = server.db
      .listMemoryItems({ owners: [{ scope: 'agent', ownerId: 'main' }], status: 'active' })
      .find((i) => i.content.includes('Bot UI fact One'))!;

    calls.length = 0;
    const botPut2 = await fetch(`${server.url}/local/agents/main/memory`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ content: '- Bot UI fact Two' }),
    });
    expect(botPut2.status).toBe(200);
    await vi.waitFor(() => {
      expect(getDeletedUrls().some((u) => u.endsWith(`/documents/${encodeURIComponent(botOne.id)}`))).toBe(true);
      expect(getRetainedDocs().some((d) => d.content.includes('Bot UI fact Two'))).toBe(true);
    });

    // Path 3: PUT /local/memory (user scope without agentId)
    calls.length = 0;
    const userPut1 = await fetch(`${server.url}/local/memory`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ content: '- User UI preference DarkMode' }),
    });
    expect(userPut1.status).toBe(200);
    await vi.waitFor(() => {
      expect(getRetainedDocs().some((d) => d.url.includes(`user%3A${encodeURIComponent(admin.id)}`) && d.content.includes('DarkMode'))).toBe(true);
    });
    const userPref = server.db
      .listMemoryItems({ owners: [{ scope: 'user', ownerId: admin.id }], status: 'active' })
      .find((i) => i.content.includes('DarkMode'))!;

    calls.length = 0;
    const userPut2 = await fetch(`${server.url}/local/memory`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ content: '- User UI preference LightMode' }),
    });
    expect(userPut2.status).toBe(200);
    await vi.waitFor(() => {
      expect(getDeletedUrls().some((u) => u.endsWith(`/documents/${encodeURIComponent(userPref.id)}`))).toBe(true);
      expect(getRetainedDocs().some((d) => d.content.includes('LightMode'))).toBe(true);
    });

    // Path 4: POST /local/memory/items (both agent & user)
    calls.length = 0;
    const postAgent = await fetch(`${server.url}/local/memory/items`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ scope: 'agent', agentId: 'main', category: 'fact', content: 'ZP-UI-Agent-Item' }),
    });
    expect(postAgent.status).toBe(201);
    const createdAgentItem = ((await postAgent.json()) as { item: { id: string } }).item;
    await vi.waitFor(() => {
      expect(getRetainedDocs().some((d) => d.id === createdAgentItem.id && d.content.includes('ZP-UI-Agent-Item'))).toBe(true);
    });

    calls.length = 0;
    const postUser = await fetch(`${server.url}/local/memory/items`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ scope: 'user', category: 'preference', content: 'ZP-UI-User-Item' }),
    });
    expect(postUser.status).toBe(201);
    const createdUserItem = ((await postUser.json()) as { item: { id: string } }).item;
    await vi.waitFor(() => {
      expect(getRetainedDocs().some((d) => d.id === createdUserItem.id && d.url.includes(`user%3A${encodeURIComponent(admin.id)}`))).toBe(true);
    });

    // Path 5: PATCH /local/memory/items/:id -> edit content (forget old + retain new), archive (forget), restore (retain)
    calls.length = 0;
    const patchEdit = await fetch(`${server.url}/local/memory/items/${encodeURIComponent(createdAgentItem.id)}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ content: 'ZP-UI-Agent-Item-Edited' }),
    });
    expect(patchEdit.status).toBe(200);
    await vi.waitFor(() => {
      expect(getDeletedUrls().some((u) => u.endsWith(`/documents/${encodeURIComponent(createdAgentItem.id)}`))).toBe(true);
      expect(getRetainedDocs().some((d) => d.id === createdAgentItem.id && d.content.includes('ZP-UI-Agent-Item-Edited'))).toBe(true);
    });

    calls.length = 0;
    const patchArchive = await fetch(`${server.url}/local/memory/items/${encodeURIComponent(createdAgentItem.id)}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ status: 'archived' }),
    });
    expect(patchArchive.status).toBe(200);
    await vi.waitFor(() => {
      expect(getDeletedUrls().some((u) => u.endsWith(`/documents/${encodeURIComponent(createdAgentItem.id)}`))).toBe(true);
    });

    calls.length = 0;
    const patchRestore = await fetch(`${server.url}/local/memory/items/${encodeURIComponent(createdAgentItem.id)}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ status: 'active' }),
    });
    expect(patchRestore.status).toBe(200);
    await vi.waitFor(() => {
      expect(getRetainedDocs().some((d) => d.id === createdAgentItem.id && d.content.includes('ZP-UI-Agent-Item-Edited'))).toBe(true);
    });
  });

  it('paths 6 & 7: MCP rokbot_memory_save (agent & user) and ManageMemory restore retain externally', async () => {
    const { server, admin, calls, getRetainedDocs, getDeletedUrls } = await setupServerWithMockHindsight();

    // Path 6: MCP rokbot_memory_save
    const mod = createMemoryModule({ db: server.db, bus: server.bus, kernel: server.kernel } as unknown as Parameters<typeof createMemoryModule>[0]);
    const saveTool = mod.tools!.find((t) => t.name === 'rokbot_memory_save')!;
    const auth: McpAuthContext = {
      user: admin,
      tokenId: 'tok-789',
      tokenName: 'Test MCP',
      clientKind: 'claude-code',
      scopes: new Set(['memory', 'read', 'write']),
      allowedAgentIds: null,
      via: 'mcp-token',
    };

    const mcpAgentRes = await saveTool.handler({ scope: 'agent', agentId: 'main', content: 'MCP agent memory fact' }, auth, {});
    expect(mcpAgentRes.isError).toBeFalsy();
    await vi.waitFor(() => {
      expect(getRetainedDocs().some((d) => d.url.includes('agent%3Amain') && d.content.includes('MCP agent memory fact'))).toBe(true);
    });

    calls.length = 0;
    const mcpUserRes = await saveTool.handler({ scope: 'user', content: 'MCP shared user memory fact' }, auth, {});
    expect(mcpUserRes.isError).toBeFalsy();
    await vi.waitFor(() => {
      expect(getRetainedDocs().some((d) => d.url.includes(`user%3A${encodeURIComponent(admin.id)}`) && d.content.includes('MCP shared user memory fact'))).toBe(true);
    });

    // Path 7: ManageMemory add -> archive (forget) -> restore (retain)
    calls.length = 0;
    const addRes = await server.kernel.tools.execute('main', admin.id, 'ManageMemory', {
      action: 'add',
      scope: 'agent',
      category: 'fact',
      content: 'Restorable archive fact',
    });
    const addedId = (addRes.output as { item: { id: string } }).item.id;
    await vi.waitFor(() => {
      expect(getRetainedDocs().some((d) => d.id === addedId)).toBe(true);
    });

    calls.length = 0;
    await server.kernel.tools.execute('main', admin.id, 'ManageMemory', {
      action: 'archive',
      scope: 'agent',
      itemId: addedId,
    });
    await vi.waitFor(() => {
      expect(getDeletedUrls().some((u) => u.endsWith(`/documents/${encodeURIComponent(addedId)}`))).toBe(true);
    });

    calls.length = 0;
    const restoreRes = await server.kernel.tools.execute('main', admin.id, 'ManageMemory', {
      action: 'restore',
      scope: 'agent',
      itemId: addedId,
    });
    expect(restoreRes.isError).toBeFalsy();
    await vi.waitFor(() => {
      expect(getRetainedDocs().some((d) => d.id === addedId && d.content.includes('Restorable archive fact'))).toBe(true);
    });
  });

  it('dedupes local-vs-external hits in RecallMemory and prefetchForTurn while keeping overflow external facts', async () => {
    const { server, admin, setRecallResults } = await setupServerWithMockHindsight();

    // agentBudgetChars is clamped to >= 500 in memory-v3.ts; add a pinned filler so overflowItem overflows 500 chars
    server.db.saveMemoryConfig({ agentBudgetChars: 500 });
    const inBudgetItem = server.kernel.memoryEngine.upsertItem({
      scope: 'agent',
      ownerId: 'main',
      category: 'fact',
      content: 'Refund fee is 23 RMB per ticket',
      pinned: true,
      source: 'manual',
    })!;
    server.kernel.memoryEngine.upsertItem({
      scope: 'agent',
      ownerId: 'main',
      category: 'fact',
      content: `Durable pinned filler ${'A'.repeat(410)}`,
      pinned: true,
      source: 'manual',
    });
    const overflowItem = server.kernel.memoryEngine.upsertItem({
      scope: 'agent',
      ownerId: 'main',
      category: 'fact',
      content: 'Overflow archive fact beyond durable budget',
      pinned: false,
      source: 'manual',
    })!;

    setRecallResults([
      { id: 'u1', document_id: inBudgetItem.id, text: 'Refund fee paraphrased duplicate by docId', fact_type: 'world' },
      { id: 'u2', text: 'Refund fee is 23 RMB per ticket', fact_type: 'world' },
      { id: 'u3', document_id: overflowItem.id, text: overflowItem.content, fact_type: 'world' },
      { id: 'u4', text: 'Pure external archive fact only in Hindsight', fact_type: 'world' },
    ]);

    // 1. RecallMemory dedupes external hits matching returned local items by docId or normalized content
    const recallRes = await server.kernel.tools.execute('main', admin.id, 'RecallMemory', {
      scope: 'agent',
      query: 'Refund fee',
      limit: 10,
    });
    expect(recallRes.isError).toBeFalsy();
    const extItems = ((recallRes.output as { externalItems?: Array<{ content: string }> }).externalItems ?? []).map(
      (h) => h.content,
    );
    expect(extItems).not.toContain('Refund fee paraphrased duplicate by docId');
    expect(extItems).not.toContain('Refund fee is 23 RMB per ticket');
    expect(extItems).toContain('Pure external archive fact only in Hindsight');

    // 2. prefetchForTurn suppresses in-budget durable duplicates while keeping overflow + external-only facts
    const pref = await server.kernel.memoryManager.prefetchForTurn({
      agentId: 'main',
      userId: admin.id,
      query: 'Refund fee and archive',
    });
    expect(pref).not.toBeNull();
    expect(pref).not.toContain('Refund fee paraphrased duplicate by docId');
    expect(pref).not.toContain('Refund fee is 23 RMB per ticket');
    expect(pref).toContain(overflowItem.content);
    expect(pref).toContain('Pure external archive fact only in Hindsight');
  });
});

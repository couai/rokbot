import { ExternalMemoryProviderConfigSchema } from '@rokbot/protocol';
import { describe, expect, it, vi } from 'vitest';
import { createExternalMemoryProvider } from '../src/kernel/engine/memory-providers.js';

const owner = { userId: 'u1', agentId: 'a1' };
const query = { ...owner, query: 'fact', limit: 2 };
const lookup = async () => [{ address: '93.184.216.34' }];

describe('external memory scope and persistence', () => {
  it.each(['agent', 'user'] as const)('restricts all-scope queries and skips out-of-scope operations under %s_only', async (allowed) => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json({ items: ['fact'] }));
    const adapter = createExternalMemoryProvider(ExternalMemoryProviderConfigSchema.parse({
      provider: 'http_custom', mode: 'recall_and_write', scopePolicy: `${allowed}_only`,
      baseUrl: 'https://example.org/memory/', customEndpoints: { prefetch: '  lookup  ' },
    }), null, fetchImpl, lookup)!;
    const scope = allowed === 'agent' ? 'user' : 'agent';
    expect(await adapter.recall({ ...query, scope })).toEqual([]);
    expect(await adapter.retain({ ...owner, scope, items: [{ category: 'fact', content: 'private' }] })).toEqual({ ok: true, written: 0 });
    expect(await adapter.forget!({ ...owner, scope, itemId: 'external-1' })).toEqual({ ok: true, deleted: 0 });
    await adapter.syncTurn!({ ...owner, scope, userText: 'private', assistantText: '' });
    expect(fetchImpl).not.toHaveBeenCalled();

    const hits = await adapter.prefetch!({ ...query, scope: 'all' });
    expect(hits).toEqual([{ provider: 'http_custom', content: 'fact', scope: allowed }]);
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith('https://example.org/memory/lookup', expect.objectContaining({ redirect: 'error' }));
    expect(JSON.parse(String(fetchImpl.mock.calls[0]![1]!.body))).toEqual({ ...query, scope: allowed });
  });

  it('prefers agent hits when scopes overlap and only deletes exact matches from the selected scope', async () => {
    const requests: Array<{ url: string; body: unknown }> = [];
    const adapter = createExternalMemoryProvider(ExternalMemoryProviderConfigSchema.parse({
      provider: 'mem0', mode: 'recall_and_write', namespace: 'tenant', baseUrl: 'https://example.org',
    }), null, async (url, init) => {
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      requests.push({ url: String(url), body });
      if (init?.method === 'DELETE') return Response.json({});
      return Response.json({ results: body.agent_id
        ? [{ id: 'shared/id', memory: 'Fact' }, { id: 'extra', memory: 'Fact with suffix' }]
        : [{ id: 'shared/id', memory: 'User copy' }, { id: 'user', memory: 'Fact' }] });
    }, lookup)!;
    expect(await adapter.recall({ ...query, scope: 'all', limit: 3 })).toMatchObject([
      { id: 'shared/id', content: 'Fact', scope: 'agent' },
      { id: 'extra', scope: 'agent' },
      { id: 'user', scope: 'user' },
    ]);
    requests.length = 0;
    expect(await adapter.forget!({ ...owner, scope: 'agent', itemId: 'mem-local', content: ' fact ' }))
      .toEqual({ ok: true, deleted: 1 });
    expect(requests).toEqual([
      { url: 'https://example.org/v1/memories/search/', body: { query: ' fact ', limit: 5, user_id: 'tenant:u1', agent_id: 'a1' } },
      { url: 'https://example.org/v1/memories/shared%2Fid/', body: null },
    ]);
  });
});

import type { ExternalMemoryScopePolicy } from '@rokbot/protocol';
import type { ExternalMemoryProviderAdapter } from './types.js';

export function scopeAllowedForWrite(scope: 'agent' | 'user', policy?: ExternalMemoryScopePolicy): boolean {
  const p = policy ?? 'both';
  if (p === 'both') return true;
  if (p === 'agent_only') return scope === 'agent';
  if (p === 'user_only') return scope === 'user';
  return true;
}

// Mem0 and Supermemory can delete by provider ID. For local IDs, search the
// requested scope and delete only exact content matches.
export async function forgetByIdOrContent(
  adapter: Pick<ExternalMemoryProviderAdapter, 'recall'>,
  params: Parameters<NonNullable<ExternalMemoryProviderAdapter['forget']>>[0],
  deleteById: (id: string) => Promise<{ ok: boolean }>,
): Promise<{ ok: boolean; deleted: number }> {
  try {
    const ids: string[] = [];
    if (params.itemId && !params.itemId.startsWith('mem-')) {
      ids.push(params.itemId);
    } else if (params.content) {
      const hits = await adapter.recall({
        userId: params.userId,
        agentId: params.agentId,
        scope: params.scope,
        query: params.content,
        limit: 5,
        signal: params.signal,
      });
      const norm = params.content.toLowerCase().trim();
      for (const h of hits) {
        if (h.id && h.content.toLowerCase().trim() === norm) ids.push(h.id);
      }
    }
    let deleted = 0;
    for (const id of ids) {
      const res = await deleteById(id);
      if (res.ok) deleted += 1;
    }
    return { ok: true, deleted };
  } catch {
    return { ok: false, deleted: 0 };
  }
}

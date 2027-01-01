import type { ExternalMemoryScopePolicy } from '@rokbot/protocol';
import { errorTagFromException } from './transport.js';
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
  deleteById: (id: string) => Promise<{ ok: boolean; status?: number }>,
): Promise<{ ok: boolean; deleted: number; statusCode?: number; error?: string }> {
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
    let failedStatus: number | undefined;
    for (const id of ids) {
      const res = await deleteById(id);
      if (res.ok) deleted += 1;
      else if (res.status !== 404) failedStatus = res.status ?? 0;
    }
    return {
      ok: failedStatus === undefined,
      deleted,
      ...(failedStatus !== undefined && failedStatus > 0 ? { statusCode: failedStatus } : {}),
    };
  } catch (err) {
    return { ok: false, deleted: 0, error: errorTagFromException(err) };
  }
}

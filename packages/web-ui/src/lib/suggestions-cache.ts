import type { SuggestionsResponse } from '@rokbot/protocol';
import { api } from '@/transport';

const MAX_CLIENT_SUGGESTIONS_CACHE = 64;
const PREFETCH_DEDUPE_TTL_MS = 30_000;

const clientSuggestionsCache = new Map<string, SuggestionsResponse>();
const prefetchedAtByKey = new Map<string, number>();

export function getClientSuggestionsCache(key: string): SuggestionsResponse | undefined {
  const entry = clientSuggestionsCache.get(key);
  if (!entry) return undefined;
  clientSuggestionsCache.delete(key);
  clientSuggestionsCache.set(key, entry);
  return entry;
}

export function setClientSuggestionsCache(key: string, res: SuggestionsResponse): void {
  if (res.source !== 'model') return;
  if (clientSuggestionsCache.has(key)) {
    clientSuggestionsCache.delete(key);
  }
  clientSuggestionsCache.set(key, res);
  while (clientSuggestionsCache.size > MAX_CLIENT_SUGGESTIONS_CACHE) {
    const oldest = clientSuggestionsCache.keys().next().value;
    if (oldest === undefined) break;
    clientSuggestionsCache.delete(oldest);
  }
}

export function clearClientSuggestionsCache(): void {
  clientSuggestionsCache.clear();
  prefetchedAtByKey.clear();
}

export function prefetchAgentSuggestions(opts: {
  agentId: string;
  activitySig?: string | number;
  lang: string;
  isBusy?: boolean;
}): void {
  if (!opts.agentId || opts.isBusy) return;
  const dedupeKey = `${opts.agentId}|${String(opts.activitySig ?? '')}|${opts.lang}`;
  const now = Date.now();
  const prev = prefetchedAtByKey.get(dedupeKey) ?? 0;
  if (now - prev < PREFETCH_DEDUPE_TTL_MS) return;
  prefetchedAtByKey.set(dedupeKey, now);
  if (prefetchedAtByKey.size > MAX_CLIENT_SUGGESTIONS_CACHE * 2) {
    const oldest = prefetchedAtByKey.keys().next().value;
    if (oldest !== undefined) prefetchedAtByKey.delete(oldest);
  }
  void api
    .getSuggestions({
      agentId: opts.agentId,
      locale: opts.lang,
      prefetch: true,
    })
    .catch(() => undefined);
}

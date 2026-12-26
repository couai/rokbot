/**
 * Module-level Stale-While-Revalidate (SWR) cache and scroll position store for Bot Detail panels.
 * Prevents loading flashes when reopening Bot settings or switching between Overview and sub-tabs
 * (Tools, Routines, Library, Context Window, Usage), and restores scroll offsets on back navigation.
 */

export const BOT_DETAIL_CACHE_STALE_MS = 20_000;

export interface CacheEntry<T> {
  value: T;
  fetchedAt: number;
}

export interface LibraryCachePayload<F = unknown, U = unknown, L = unknown, P = unknown> {
  files: F[];
  totalBytes: number;
  canEdit: boolean;
  unifiedItems: U[];
  links: L[];
  pages: P[];
}

let activeScope = 'default';
const entries = new Map<string, CacheEntry<unknown>>();
const inFlight = new Map<string, Promise<unknown>>();
const scrollPositions = new Map<string, number>();

function scopedKey(key: string): string {
  return `${activeScope}::${key}`;
}

export function setActiveDetailCacheScope(scope: string | null | undefined): void {
  const next = scope && scope.trim() ? scope.trim() : 'default';
  if (next === activeScope) return;
  activeScope = next;
  entries.clear();
  inFlight.clear();
  scrollPositions.clear();
}

export function getActiveDetailCacheScope(): string {
  return activeScope;
}

export function getBotDetailCache<T>(key: string): CacheEntry<T> | undefined {
  return entries.get(scopedKey(key)) as CacheEntry<T> | undefined;
}

export function getBotDetailCacheValue<T>(key: string): T | undefined {
  return entries.get(scopedKey(key))?.value as T | undefined;
}

export function isBotDetailCacheFresh(key: string, staleMs = BOT_DETAIL_CACHE_STALE_MS): boolean {
  const entry = entries.get(scopedKey(key));
  if (!entry) return false;
  return Date.now() - entry.fetchedAt < staleMs;
}

export function setBotDetailCache<T>(key: string, value: T): CacheEntry<T> {
  const entry: CacheEntry<T> = { value, fetchedAt: Date.now() };
  entries.set(scopedKey(key), entry);
  return entry;
}

export function invalidateBotDetailCacheKey(key: string): void {
  entries.delete(scopedKey(key));
}

export function invalidateAgentDetailCache(agentId: string): void {
  const prefix = scopedKey(`agent:${agentId}:`);
  for (const key of Array.from(entries.keys())) {
    if (key.startsWith(prefix)) entries.delete(key);
  }
  for (const key of Array.from(inFlight.keys())) {
    if (key.startsWith(prefix)) inFlight.delete(key);
  }
}

export function clearBotDetailCache(): void {
  entries.clear();
  inFlight.clear();
  scrollPositions.clear();
}

export function fetchWithSwr<T>(
  key: string,
  fetcher: () => Promise<T>,
  opts?: { force?: boolean; staleMs?: number },
): Promise<T> {
  const sk = scopedKey(key);
  const staleMs = opts?.staleMs ?? BOT_DETAIL_CACHE_STALE_MS;
  if (!opts?.force && isBotDetailCacheFresh(key, staleMs)) {
    return Promise.resolve(entries.get(sk)!.value as T);
  }
  const existing = inFlight.get(sk) as Promise<T> | undefined;
  if (existing && !opts?.force) return existing;

  const promise = fetcher()
    .then((value) => {
      entries.set(sk, { value, fetchedAt: Date.now() });
      return value;
    })
    .finally(() => {
      if (inFlight.get(sk) === promise) {
        inFlight.delete(sk);
      }
    });
  inFlight.set(sk, promise);
  return promise;
}

export function getDetailScrollTop(agentId: string | null | undefined, viewKey: string): number {
  if (!agentId) return 0;
  return scrollPositions.get(scopedKey(`${agentId}::${viewKey}`)) ?? 0;
}

export function setDetailScrollTop(
  agentId: string | null | undefined,
  viewKey: string,
  top: number,
): void {
  if (!agentId) return;
  scrollPositions.set(scopedKey(`${agentId}::${viewKey}`), Math.max(0, Number.isFinite(top) ? top : 0));
}

export const detailCacheKeys = {
  contextDetail: (agentId: string) => `agent:${agentId}:context`,
  usageReport: (agentId: string, range: string) => `agent:${agentId}:usage:${range}`,
  toolPerms: (agentId: string) => `agent:${agentId}:toolPerms`,
  connectors: () => 'global:connectors',
  workflows: (agentId: string) => `agent:${agentId}:workflows`,
  proactiveCfg: (agentId: string) => `agent:${agentId}:proactive`,
  routines: (agentId: string) => `agent:${agentId}:routines`,
  library: (agentId: string, kindTab: string, sortMode: string) =>
    `agent:${agentId}:library:${kindTab}:${sortMode}`,
};

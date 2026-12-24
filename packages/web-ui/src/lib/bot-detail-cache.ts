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

const entries = new Map<string, CacheEntry<unknown>>();
const inFlight = new Map<string, Promise<unknown>>();
const scrollPositions = new Map<string, number>();

export function getBotDetailCache<T>(key: string): CacheEntry<T> | undefined {
  return entries.get(key) as CacheEntry<T> | undefined;
}

export function getBotDetailCacheValue<T>(key: string): T | undefined {
  return entries.get(key)?.value as T | undefined;
}

export function isBotDetailCacheFresh(key: string, staleMs = BOT_DETAIL_CACHE_STALE_MS): boolean {
  const entry = entries.get(key);
  if (!entry) return false;
  return Date.now() - entry.fetchedAt < staleMs;
}

export function setBotDetailCache<T>(key: string, value: T): CacheEntry<T> {
  const entry: CacheEntry<T> = { value, fetchedAt: Date.now() };
  entries.set(key, entry);
  return entry;
}

export function invalidateBotDetailCacheKey(key: string): void {
  entries.delete(key);
}

export function invalidateAgentDetailCache(agentId: string): void {
  const prefix = `agent:${agentId}:`;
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
  const staleMs = opts?.staleMs ?? BOT_DETAIL_CACHE_STALE_MS;
  if (!opts?.force && isBotDetailCacheFresh(key, staleMs)) {
    return Promise.resolve(entries.get(key)!.value as T);
  }
  const existing = inFlight.get(key) as Promise<T> | undefined;
  if (existing && !opts?.force) return existing;

  const promise = fetcher()
    .then((value) => {
      setBotDetailCache(key, value);
      return value;
    })
    .finally(() => {
      if (inFlight.get(key) === promise) {
        inFlight.delete(key);
      }
    });
  inFlight.set(key, promise);
  return promise;
}

export function getDetailScrollTop(agentId: string | null | undefined, viewKey: string): number {
  if (!agentId) return 0;
  return scrollPositions.get(`${agentId}::${viewKey}`) ?? 0;
}

export function setDetailScrollTop(
  agentId: string | null | undefined,
  viewKey: string,
  top: number,
): void {
  if (!agentId) return;
  scrollPositions.set(`${agentId}::${viewKey}`, Math.max(0, Number.isFinite(top) ? top : 0));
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

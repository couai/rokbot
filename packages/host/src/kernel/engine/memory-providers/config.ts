import type { ExternalMemoryCustomEndpoints, ExternalMemoryProviderKind } from '@rokbot/protocol';

export const DEFAULT_EXTERNAL_MEMORY_BASE_URLS: Record<
  Exclude<ExternalMemoryProviderKind, 'none' | 'http_custom' | 'plugin' | 'mcp'>,
  string
> = {
  mem0: 'https://api.mem0.ai',
  supermemory: 'https://api.supermemory.ai',
  honcho: 'https://api.honcho.dev',
  hindsight: 'http://127.0.0.1:8888',
};

export const DEFAULT_CUSTOM_HTTP_ENDPOINTS: Required<ExternalMemoryCustomEndpoints> = {
  health: '/health',
  prefetch: '/prefetch',
  recall: '/recall',
  retain: '/retain',
  forget: '/forget',
  syncTurn: '/sync-turn',
};

export function resolveBaseUrl(
  kind: Exclude<ExternalMemoryProviderKind, 'none'>,
  configured?: string,
  fallback?: string,
): string {
  const clean = String(configured ?? '').trim().replace(/\/+$/, '');
  if (clean) return clean;
  if (fallback) return fallback.replace(/\/+$/, '');
  if (kind in DEFAULT_EXTERNAL_MEMORY_BASE_URLS) {
    return DEFAULT_EXTERNAL_MEMORY_BASE_URLS[kind as keyof typeof DEFAULT_EXTERNAL_MEMORY_BASE_URLS];
  }
  return '';
}

export function resolveCustomEndpoints(custom?: ExternalMemoryCustomEndpoints): Required<ExternalMemoryCustomEndpoints> {
  return {
    health: custom?.health?.trim() || DEFAULT_CUSTOM_HTTP_ENDPOINTS.health,
    prefetch: custom?.prefetch?.trim() || DEFAULT_CUSTOM_HTTP_ENDPOINTS.prefetch,
    recall: custom?.recall?.trim() || DEFAULT_CUSTOM_HTTP_ENDPOINTS.recall,
    retain: custom?.retain?.trim() || DEFAULT_CUSTOM_HTTP_ENDPOINTS.retain,
    forget: custom?.forget?.trim() || DEFAULT_CUSTOM_HTTP_ENDPOINTS.forget,
    syncTurn: custom?.syncTurn?.trim() || DEFAULT_CUSTOM_HTTP_ENDPOINTS.syncTurn,
  };
}

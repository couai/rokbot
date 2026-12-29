export function resolvePromptCacheRetentionMs(apiFormat: string, _model: string): number {
  const fmt = String(apiFormat || '').toLowerCase();
  if (fmt === 'demo' || !fmt || fmt === 'unknown') return 0;
  if (fmt === 'anthropic') {
    const ttl = String(
      process.env.ROKBOT_ANTHROPIC_CACHE_TTL ?? process.env.ROKBOT_CACHE_TTL ?? '',
    )
      .trim()
      .toLowerCase();
    return ttl === '1h' ? 55 * 60_000 : 4.5 * 60_000;
  }
  if (fmt === 'openai-responses') {
    const ret = String(process.env.ROKBOT_OPENAI_CACHE_RETENTION ?? '24h')
      .trim()
      .toLowerCase();
    return ret === 'in_memory' ? 5 * 60_000 : 23 * 60 * 60_000;
  }
  if (fmt === 'openai') {
    return 5 * 60_000;
  }
  return 0;
}

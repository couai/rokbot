const HTTP_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:']);
const STAGE_FRAME_PROTOCOLS: ReadonlySet<string> = new Set([
  'http:',
  'https:',
  'rokbot-host:',
  'rokbot-canvas:',
]);

/**
 * Parses `rawUrl` with `new URL()` and returns its normalized string only if its
 * protocol is in `allowedProtocols`. Rejects relative URLs and unsafe schemes
 * such as `javascript:`, `vbscript:`, `data:`, and `file:`.
 */
export function getSafeUrl(
  rawUrl: string | undefined | null,
  allowedProtocols: ReadonlySet<string> = HTTP_PROTOCOLS,
): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const proto = parsed.protocol.toLowerCase();
    if (!allowedProtocols.has(proto)) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/** Returns normalized URL if it parses cleanly with `http:` or `https:`, else `null`. */
export function getSafeHttpUrl(rawUrl: string | undefined | null): string | null {
  return getSafeUrl(rawUrl, HTTP_PROTOCOLS);
}

/** Returns normalized URL for Stage iframe `src` (`http:`, `https:`, `rokbot-host:`, `rokbot-canvas:`). */
export function getSafeStageFrameUrl(rawUrl: string | undefined | null): string | null {
  return getSafeUrl(rawUrl, STAGE_FRAME_PROTOCOLS);
}

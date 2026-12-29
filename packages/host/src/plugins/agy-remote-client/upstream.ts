export const DEFAULT_AGY_MOUNT_PREFIX = '/plugins/agy-remote';

const ALLOWED_LAN_HOST_RE =
  /^(?:127\.0\.0\.1|localhost|::1|\[::1\]|host\.docker\.internal|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|[a-z0-9][a-z0-9.-]*\.(?:local|lan))$/i;

export interface NormalizedAgyUpstream {
  origin: string;
  projectId: string;
}

/**
 * Normalize an AGY Remote upstream URL input.
 * Accepts an http/https loopback, Docker-internal, or LAN URL, optionally carrying `?project=<id>`.
 * Returns `{ origin, projectId }` or `null` when invalid / disallowed.
 */
export function normalizeAgyUpstreamInput(raw: string | undefined | null): NormalizedAgyUpstream | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'auto') return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.username || u.password) return null;
    const host = u.hostname.toLowerCase();
    if (!ALLOWED_LAN_HOST_RE.test(host)) return null;
    const origin = `${u.protocol}//${u.host}`;
    const rawProject = u.searchParams.get('project')?.trim() || '';
    const projectId = rawProject && /^[A-Za-z0-9._-]{1,128}$/.test(rawProject) ? rawProject : '';
    return { origin, projectId };
  } catch {
    return null;
  }
}

export function isAllowedUpstreamUrl(raw: string | undefined | null): string | null {
  return normalizeAgyUpstreamInput(raw)?.origin ?? null;
}

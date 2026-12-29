import { AGY_REMOTE_MOUNT_PREFIX } from './constants.js';

export function getMachineFromReferer(refererHeader: string | string[] | undefined): string | null {
  const raw = Array.isArray(refererHeader) ? refererHeader[0] : refererHeader;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const u = new URL(raw);
    if (u.pathname !== AGY_REMOTE_MOUNT_PREFIX && !u.pathname.startsWith(`${AGY_REMOTE_MOUNT_PREFIX}/`)) {
      return null;
    }
    return u.searchParams.get('machine')?.trim() || null;
  } catch {
    return null;
  }
}

export function stripTicketFromPath(rawUrl: string): string {
  const qIdx = rawUrl.indexOf('?');
  const basePath = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
  let stripped = basePath;
  if (stripped === AGY_REMOTE_MOUNT_PREFIX) {
    stripped = '/';
  } else if (stripped.startsWith(`${AGY_REMOTE_MOUNT_PREFIX}/`)) {
    stripped = stripped.slice(AGY_REMOTE_MOUNT_PREFIX.length);
  }
  if (!stripped.startsWith('/')) stripped = `/${stripped}`;
  if (qIdx < 0) return stripped;
  const params = new URLSearchParams(rawUrl.slice(qIdx + 1));
  params.delete('ticket');
  params.delete('machine');
  const qs = params.toString();
  return qs ? `${stripped}?${qs}` : stripped;
}

export function getMachineCookie(cookieHeader: string | undefined): string | null {
  if (!cookieHeader) return null;
  const match = cookieHeader.match(/(?:^|;\s*)rokbot_agy_machine=([^;\s]+)/);
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

export function rewriteHeaderUrl(raw: string | undefined, upstreamUrl: string): string | undefined {
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    const up = new URL(upstreamUrl);
    let p = parsed.pathname;
    if (p.startsWith(AGY_REMOTE_MOUNT_PREFIX)) {
      p = p.slice(AGY_REMOTE_MOUNT_PREFIX.length) || '/';
    }
    return `${up.protocol}//${up.host}${p}${parsed.search}`;
  } catch {
    return upstreamUrl;
  }
}

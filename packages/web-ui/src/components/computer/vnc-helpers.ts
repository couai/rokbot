import type { ForeverBoxStatusResponse } from '@rokbot/protocol';
import { api } from '@/transport';

/**
 * Resolves a raw host-relative `/vnc/...` path (or absolute VNC URL) through the
 * active transport so embedded noVNC iframes connect without Bearer headers.
 */
export async function resolveBoxVncBaseUrl(rawUrl: string | null | undefined): Promise<string> {
  if (!rawUrl) return '';
  try {
    if (typeof api.transport.resolveVncUrl === 'function') {
      const resolved = await api.transport.resolveVncUrl(rawUrl);
      if (resolved) return resolved;
    }
  } catch {
    // Fall back to assetUrl when host VNC resolution throws
  }
  return api.transport.assetUrl(rawUrl);
}

/**
 * Merges query parameters into a resolved relative or absolute VNC URL while
 * preserving existing ticket / path query parameters.
 */
export function withVncQueryParams(
  resolvedUrl: string,
  params: Record<string, string | number | boolean | undefined>,
): string {
  if (!resolvedUrl) return '';
  const isRelative = !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(resolvedUrl);
  try {
    const u = isRelative
      ? new URL(resolvedUrl, 'http://local.rokbot.invalid')
      : new URL(resolvedUrl);
    for (const [key, val] of Object.entries(params)) {
      if (val === undefined) continue;
      u.searchParams.set(key, String(val));
    }
    const existingPath = u.searchParams.get('path');
    if (existingPath) {
      if (/^\/{2,}/.test(existingPath)) {
        u.searchParams.set('path', `/${existingPath.replace(/^\/+/, '')}`);
      } else if (/^vnc\/(?:desktop|fork)\/websockify(?:\?|$)/.test(existingPath)) {
        u.searchParams.set('path', `/${existingPath}`);
      }
    }
    return isRelative ? `${u.pathname}${u.search}${u.hash}` : u.toString();
  } catch {
    const entries = Object.entries(params).filter(([, v]) => v !== undefined);
    if (entries.length === 0) return resolvedUrl;
    const sep = resolvedUrl.includes('?') ? '&' : '?';
    const qs = entries
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
      .join('&');
    return `${resolvedUrl}${sep}${qs}`;
  }
}

/**
 * Selects the VNC URL for the requested windowIndex (or primary desktop).
 */
export function pickWindowVncUrl(
  box: ForeverBoxStatusResponse | null | undefined,
  windowIndex?: number,
): string | null {
  const st = (box?.state ?? '').toLowerCase();
  if (!box || (st !== 'running' && st !== 'ready')) return null;
  if (windowIndex !== undefined && Array.isArray(box.windows) && box.windows.length > 0) {
    const match = box.windows.find((w) => w.windowIndex === windowIndex);
    if (match?.vncUrl) return match.vncUrl;
  }
  return box.vncUrl ?? box.windows?.[0]?.vncUrl ?? null;
}

export type VncPointerMode = 'trackpad' | 'direct';

export const VNC_POINTER_MODE_STORAGE_KEY = 'rokbot.vncPointerMode';
export const VNC_MIN_ZOOM = 1.0;
export const VNC_MAX_ZOOM = 4.0;
export const VNC_ZOOM_STEP = 0.25;

export interface VncStickyModifiers {
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  meta: boolean;
}

export function clampVncZoom(scale: number): number {
  if (!Number.isFinite(scale)) return VNC_MIN_ZOOM;
  return Math.round(Math.max(VNC_MIN_ZOOM, Math.min(VNC_MAX_ZOOM, scale)) * 100) / 100;
}

export function formatVncZoomPercent(scale: number): string {
  return `${Math.round(clampVncZoom(scale) * 100)}%`;
}

export function detectDefaultPointerMode(): VncPointerMode {
  return 'direct';
}

export function readLocalPointerMode(): VncPointerMode {
  try {
    const saved = window.localStorage.getItem(VNC_POINTER_MODE_STORAGE_KEY);
    if (saved === 'trackpad' || saved === 'direct') return saved;
  } catch {
    // ignore storage failures in restricted contexts
  }
  return detectDefaultPointerMode();
}

export function saveLocalPointerMode(mode: VncPointerMode): void {
  try {
    window.localStorage.setItem(VNC_POINTER_MODE_STORAGE_KEY, mode);
  } catch {
    // ignore storage failures in restricted contexts
  }
}

/** Canonical 5-point relative canvas liveness sample coordinates (center + 4 quadrants). */
export const VNC_FIVE_POINT_PROBE_RATIOS: ReadonlyArray<readonly [number, number]> = [
  [0.5, 0.5],
  [0.2, 0.25],
  [0.8, 0.25],
  [0.2, 0.75],
  [0.8, 0.75],
];

/** Returns true when 5-point RGB pixel samples contain non-empty painted frame variance. */
export function hasFivePointFirstPaint(
  rgbaSamples: ReadonlyArray<readonly [number, number, number, number]>,
): boolean {
  if (rgbaSamples.length < VNC_FIVE_POINT_PROBE_RATIOS.length) return false;
  let nonZeroAlpha = false;
  let firstSignature: string | null = null;
  let hasVariance = false;
  for (const [r, g, b, a] of rgbaSamples) {
    if (a > 0) nonZeroAlpha = true;
    const sig = `${r},${g},${b},${a}`;
    if (firstSignature === null) {
      firstSignature = sig;
    } else if (sig !== firstSignature) {
      hasVariance = true;
    }
    if (r + g + b > 24 && a > 0 && hasVariance) return true;
  }
  return nonZeroAlpha && (hasVariance || rgbaSamples.some(([r, g, b, a]) => a > 0 && r + g + b > 0));
}

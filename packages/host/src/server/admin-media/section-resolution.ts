import type { HostDatabase } from '../../storage/db.js';
import { resolveSingleConnectionFromModelProvider } from './provider-connection.js';
import { MEDIA_SECTION_KEYS, type MediaSectionKey } from '../media-provider-registry.js';
import {
  DEFAULT_MEDIA_CONFIG,
  mirrorPrimaryToSection,
  normalizeMediaConfig,
  stripSectionMeta,
  type MediaConnectionEntry,
} from './sections.js';

export function resolveMediaSectionFromModelProvider(
  db: HostDatabase,
  kind: MediaSectionKey,
  existingSec: Record<string, unknown>,
  incomingSec: Record<string, unknown>,
): Record<string, unknown> {
  const existingConns = Array.isArray(existingSec.connections)
    ? existingSec.connections.filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object' && !Array.isArray(c)))
    : [];
  const existingById = new Map<string, Record<string, unknown>>();
  for (const c of existingConns) {
    if (typeof c.id === 'string' && c.id.trim()) {
      existingById.set(c.id.trim(), c);
    }
  }

  const nextSectionEnabled =
    typeof incomingSec.enabled === 'boolean'
      ? incomingSec.enabled
      : typeof existingSec.enabled === 'boolean'
        ? existingSec.enabled
        : Boolean(DEFAULT_MEDIA_CONFIG[kind].enabled);
  const nextVoiceCandidates =
    kind === 'tts'
      ? (Array.isArray(incomingSec.voiceCandidates) ? incomingSec.voiceCandidates : existingSec.voiceCandidates)
      : undefined;

  // Case 1: explicit non-empty connections array
  const hasExplicitConnections = Array.isArray(incomingSec.connections) && incomingSec.connections.length > 0;
  if (hasExplicitConnections) {
    const incomingConns = (incomingSec.connections as unknown[]).filter(
      (c): c is Record<string, unknown> => Boolean(c && typeof c === 'object' && !Array.isArray(c)),
    );
    const seenIds = new Set<string>();
    const resolvedConns: MediaConnectionEntry[] = [];
    for (let i = 0; i < incomingConns.length; i++) {
      const inc = incomingConns[i]!;
      let cid = typeof inc.id === 'string' && inc.id.trim() ? inc.id.trim() : `${kind}-${i + 1}`;
      if (seenIds.has(cid)) {
        let suffix = 2;
        while (seenIds.has(`${cid}-${suffix}`)) suffix++;
        cid = `${cid}-${suffix}`;
      }
      seenIds.add(cid);
      const prev = existingById.get(cid) ?? (i === 0 ? stripSectionMeta(existingSec) : {});
      const resolved = resolveSingleConnectionFromModelProvider(db, kind, prev, inc);
      resolvedConns.push({
        ...resolved,
        id: cid,
        ...(typeof inc.label === 'string' ? { label: inc.label.trim() } : typeof prev.label === 'string' ? { label: prev.label } : {}),
        enabled: typeof inc.enabled === 'boolean' ? inc.enabled : typeof prev.enabled === 'boolean' ? prev.enabled : true,
      });
    }
    return mirrorPrimaryToSection(kind, nextSectionEnabled, resolvedConns, nextVoiceCandidates);
  }

  // Case 2 & Case 3: legacy flat patch OR empty live re-resolution {}
  const isLiveRefresh = Object.keys(incomingSec).length === 0;
  if (isLiveRefresh && existingConns.length > 0) {
    const resolvedConns: MediaConnectionEntry[] = existingConns.map((c, idx) => {
      const cid = typeof c.id === 'string' && c.id.trim() ? c.id.trim() : `${kind}-${idx + 1}`;
      const resolved = resolveSingleConnectionFromModelProvider(db, kind, c, {});
      return {
        ...resolved,
        id: cid,
        ...(typeof c.label === 'string' ? { label: c.label } : {}),
        enabled: c.enabled !== false,
      };
    });
    return mirrorPrimaryToSection(kind, nextSectionEnabled, resolvedConns, nextVoiceCandidates);
  }

  // Legacy flat patch without connections[]: update primary (index 0) and preserve connections[1..n]
  const prevPrimary = existingConns[0] ?? stripSectionMeta(existingSec);
  const primaryId =
    typeof prevPrimary.id === 'string' && prevPrimary.id.trim()
      ? prevPrimary.id.trim()
      : `${kind}-1`;
  const resolvedPrimary = resolveSingleConnectionFromModelProvider(db, kind, prevPrimary, incomingSec);
  const primaryEntry: MediaConnectionEntry = {
    ...resolvedPrimary,
    id: primaryId,
    ...(typeof prevPrimary.label === 'string' ? { label: prevPrimary.label } : {}),
    enabled:
      incomingSec.enabled === true
        ? true
        : typeof prevPrimary.enabled === 'boolean'
          ? prevPrimary.enabled
          : true,
  };
  const tailConns: MediaConnectionEntry[] = existingConns.slice(1).map((c, idx) => {
    const cid = typeof c.id === 'string' && c.id.trim() ? c.id.trim() : `${kind}-${idx + 2}`;
    const resolved = resolveSingleConnectionFromModelProvider(db, kind, c, {});
    return {
      ...resolved,
      id: cid,
      ...(typeof c.label === 'string' ? { label: c.label } : {}),
      enabled: c.enabled !== false,
    };
  });
  return mirrorPrimaryToSection(kind, nextSectionEnabled, [primaryEntry, ...tailConns], nextVoiceCandidates);
}

export function resolveConnectionForTest(
  db: HostDatabase,
  kind: MediaSectionKey,
  stored: Record<string, unknown>,
  connectionId: string | undefined,
  overrideSec: Record<string, unknown>,
): Record<string, unknown> {
  const sec = (stored[kind] ?? {}) as Record<string, unknown>;
  const cid = typeof connectionId === 'string' ? connectionId.trim() : '';
  if (cid && Array.isArray(sec.connections)) {
    const found = sec.connections.find(
      (c): c is Record<string, unknown> => Boolean(c && typeof c === 'object' && (c as Record<string, unknown>).id === cid),
    );
    if (found) {
      return resolveSingleConnectionFromModelProvider(db, kind, found, overrideSec);
    }
  }
  return resolveSingleConnectionFromModelProvider(db, kind, stripSectionMeta(sec), overrideSec);
}

export function resolveAllAdminMediaSectionsLive(db: HostDatabase): Record<string, unknown> {
  const raw = db.getJsonScope<Record<string, unknown>>('media_config', {});
  const cur = normalizeMediaConfig(raw);
  const next: Record<string, unknown> = { ...cur };
  for (const key of MEDIA_SECTION_KEYS) {
    next[key] = resolveMediaSectionFromModelProvider(
      db,
      key,
      (cur[key] ?? {}) as Record<string, unknown>,
      {},
    );
  }
  return next;
}

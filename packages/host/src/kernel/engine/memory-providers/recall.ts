import type { ExternalMemoryProviderKind, ExternalMemoryScopePolicy } from '@rokbot/protocol';
import type { ExternalMemoryHit } from './types.js';

export function effectiveScopeForQuery(
  requested: 'agent' | 'user' | 'all',
  policy?: ExternalMemoryScopePolicy,
): 'agent' | 'user' | 'all' | null {
  const p = policy ?? 'both';
  if (p === 'both') return requested;
  if (requested === 'all') return p === 'agent_only' ? 'agent' : 'user';
  if (p === 'agent_only' && requested !== 'agent') return null;
  if (p === 'user_only' && requested !== 'user') return null;
  return requested;
}

export function extractHitsFromArray(
  arr: unknown[],
  kind: ExternalMemoryProviderKind,
  limit: number,
  opts?: { contentField?: string; idField?: string; scoreField?: string; categoryField?: string; scope?: 'agent' | 'user' },
): ExternalMemoryHit[] {
  const out: ExternalMemoryHit[] = [];
  for (const raw of arr) {
    if (typeof raw === 'string' && raw.trim()) {
      out.push({
        content: raw.trim(),
        provider: kind,
        ...(opts?.scope ? { scope: opts.scope } : {}),
      });
      if (out.length >= limit) break;
      continue;
    }
    if (!raw || typeof raw !== 'object') continue;
    const obj = raw as Record<string, unknown>;
    const contentRaw =
      (opts?.contentField ? obj[opts.contentField] : undefined) ??
      obj.memory ??
      obj.content ??
      obj.text ??
      obj.chunk ??
      obj.document;
    const content = String(contentRaw ?? '').trim();
    if (!content) continue;
    const idRaw = (opts?.idField ? obj[opts.idField] : undefined) ?? obj.id;
    const scoreRaw = (opts?.scoreField ? obj[opts.scoreField] : undefined) ?? obj.score;
    const categoryRaw = (opts?.categoryField ? obj[opts.categoryField] : undefined) ?? obj.category;
    const itemScope =
      obj.scope === 'agent' || obj.scope === 'user' ? obj.scope : opts?.scope;
    out.push({
      ...(idRaw !== undefined ? { id: String(idRaw) } : {}),
      content,
      ...(typeof scoreRaw === 'number' ? { score: scoreRaw } : {}),
      ...(typeof categoryRaw === 'string' ? { category: categoryRaw } : {}),
      ...(itemScope ? { scope: itemScope } : {}),
      provider: kind,
      ...(obj.metadata && typeof obj.metadata === 'object' ? { metadata: obj.metadata as Record<string, unknown> } : {}),
    });
    if (out.length >= limit) break;
  }
  return out;
}

// Prefer the agent-specific match when both scopes return the same memory.
export function mergeScopedHits(
  agentHits: ExternalMemoryHit[],
  userHits: ExternalMemoryHit[],
  limit: number,
): ExternalMemoryHit[] {
  const seen = new Set<string>();
  const merged: ExternalMemoryHit[] = [];
  for (const h of [...agentHits, ...userHits]) {
    const key = h.id ?? h.content;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(h);
    if (merged.length >= limit) break;
  }
  return merged;
}

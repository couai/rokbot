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

function normalizeForDedupe(text: string): string {
  return text
    .replace(/\s*\|\s*(?:Where|When|Involving|Context)\s*:[^|]*/gi, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .trim();
}

function extractOverlapTokens(text: string): Set<string> {
  const stripped = text
    .replace(/\s*\|\s*(?:Where|When|Involving|Context)\s*:[^|]*/gi, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .trim();
  const out = new Set<string>();
  if (!stripped) return out;
  for (const part of stripped.split(/\s+/)) {
    if (!part) continue;
    if (part.length >= 2) out.add(part);
    if (/[\u4e00-\u9fff]/.test(part) || part.length >= 4) {
      for (let i = 0; i < part.length - 1; i++) {
        out.add(part.slice(i, i + 2));
      }
    }
  }
  return out;
}

function tokenOverlapCoefficient(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const tok of a) {
    if (b.has(tok)) inter += 1;
  }
  if (inter === 0) return 0;
  return inter / Math.min(a.size, b.size);
}

/**
 * Parse Hindsight recall items and deduplicate derived `observation` hits against
 * their primary `world` / `experience` hits so observations do not consume half the recall budget.
 */
export function dedupeHindsightHits(
  arr: unknown[],
  kind: ExternalMemoryProviderKind,
  limit: number,
  opts?: { scope?: 'agent' | 'user' },
): ExternalMemoryHit[] {
  const maxScan = Math.max(limit * 3, 24);
  interface Candidate {
    hit: ExternalMemoryHit;
    factType: string;
    isObservation: boolean;
    isPrimary: boolean;
    norm: string;
    tokens: Set<string>;
  }
  const candidates: Candidate[] = [];
  let anyHasDocId = false;
  for (const raw of arr) {
    if (candidates.length >= maxScan) break;
    const parsed = extractHitsFromArray([raw], kind, 1, opts);
    if (parsed.length === 0) continue;
    const hit = parsed[0]!;
    const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const factTypeRaw = obj.fact_type ?? obj.type ?? (hit.metadata?.fact_type as unknown) ?? '';
    const factType = typeof factTypeRaw === 'string' ? factTypeRaw.trim().toLowerCase() : '';
    const docId = typeof obj.document_id === 'string' && obj.document_id.trim().length > 0 ? obj.document_id.trim() : '';
    const hasDocId = docId.length > 0;
    if (hasDocId) {
      anyHasDocId = true;
      if (!hit.metadata || typeof hit.metadata.document_id !== 'string') {
        hit.metadata = { ...(hit.metadata ?? {}), document_id: docId };
      }
    }
    candidates.push({
      hit,
      factType,
      isObservation: factType === 'observation',
      isPrimary: factType === 'world' || factType === 'experience' || hasDocId,
      norm: normalizeForDedupe(hit.content),
      tokens: extractOverlapTokens(hit.content),
    });
  }

  // If Hindsight omitted `fact_type` but included `document_id` on primary items,
  // treat items with explicit `document_id: null` / missing `document_id` as secondary observations.
  if (anyHasDocId) {
    for (const c of candidates) {
      if (!c.factType && !c.isPrimary) {
        c.isObservation = true;
      }
    }
  }

  const dropped = new Set<number>();
  for (let i = 0; i < candidates.length; i++) {
    if (dropped.has(i)) continue;
    const a = candidates[i]!;
    for (let j = i + 1; j < candidates.length; j++) {
      if (dropped.has(j)) continue;
      const b = candidates[j]!;
      const exactOrContained =
        a.norm.length >= 4 &&
        b.norm.length >= 4 &&
        (a.norm === b.norm || a.norm.includes(b.norm) || b.norm.includes(a.norm));
      const overlap = tokenOverlapCoefficient(a.tokens, b.tokens);
      const minToks = Math.min(a.tokens.size, b.tokens.size);

      const obsVsPrimary = (a.isObservation && b.isPrimary) || (b.isObservation && a.isPrimary);
      const isDuplicate = obsVsPrimary
        ? exactOrContained || (minToks >= 4 && overlap >= 0.55)
        : a.norm.length >= 4 && a.norm === b.norm;
      if (!isDuplicate) continue;

      if (a.isObservation && !b.isObservation) {
        dropped.add(i);
        break;
      }
      if (b.isObservation && !a.isObservation) {
        dropped.add(j);
        continue;
      }
      // Same tier: keep the higher-ranked (earlier) or longer primary item
      dropped.add(j);
    }
  }

  const out: ExternalMemoryHit[] = [];
  for (let i = 0; i < candidates.length; i++) {
    if (dropped.has(i)) continue;
    out.push(candidates[i]!.hit);
    if (out.length >= limit) break;
  }
  return out;
}

export class ExternalMemoryTimeoutError extends Error {
  constructor(message = 'External memory request timed out') {
    super(message);
    this.name = 'ExternalMemoryTimeoutError';
  }
}

export class ExternalMemoryUpstreamError extends Error {
  constructor(message = 'External memory upstream request failed') {
    super(message);
    this.name = 'ExternalMemoryUpstreamError';
  }
}

export interface ScopedRecallOutcome {
  status: 'ok' | 'timeout' | 'error';
  hits: ExternalMemoryHit[];
}

export async function runScopedRecallBranch(
  fn: () => Promise<ScopedRecallOutcome>,
  timeoutMs?: number,
): Promise<ScopedRecallOutcome> {
  if (!timeoutMs || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    try {
      return await fn();
    } catch {
      return { status: 'error', hits: [] };
    }
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const branchMs = Math.max(50, timeoutMs - 25);
  const work = fn().catch((): ScopedRecallOutcome => ({ status: 'error', hits: [] }));
  try {
    return await Promise.race([
      work,
      new Promise<ScopedRecallOutcome>((resolve) => {
        timer = setTimeout(() => resolve({ status: 'timeout', hits: [] }), branchMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function resolveScopedOutcomes(
  outcomes: ScopedRecallOutcome[],
  opts?: { throwOnAllFailed?: boolean },
): { anyOk: boolean; allTimedOut: boolean; allFailed: boolean } {
  const anyOk = outcomes.some((o) => o.status === 'ok');
  const anyTimeout = outcomes.some((o) => o.status === 'timeout');
  const allTimedOut = !anyOk && outcomes.length > 0 && outcomes.every((o) => o.status === 'timeout');
  const allFailed = !anyOk && outcomes.length > 0;
  if (opts?.throwOnAllFailed && allFailed) {
    if (anyTimeout) throw new ExternalMemoryTimeoutError();
    throw new ExternalMemoryUpstreamError();
  }
  return { anyOk, allTimedOut, allFailed };
}

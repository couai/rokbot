/**
 * Unified DecisionProvider abstraction for dedicated decision, guardrail,
 * moderation, and fast classifier models (Google `:createDecision`,
 * OpenAI `/v1/moderations`, and generic single-label chat classifier fallback).
 */

import { classifyModelModality } from '../model-catalog.js';
import { joinUrl } from './sse-lines.js';
import { ProviderError, type FetchLike, type LlmProvider } from './types.js';

export type DecisionProviderKind = 'google-decision' | 'openai-moderation' | 'chat-classifier';

export interface DecisionRequest {
  instruction?: string;
  input: string;
  candidates?: readonly string[];
  timeoutMs?: number;
  signal?: AbortSignal;
  metadata?: Record<string, unknown>;
}

export interface DecisionResult {
  label: string | null;
  rawLabel?: string;
  score?: number;
  flagged?: boolean;
  providerKind: DecisionProviderKind;
  model: string;
  latencyMs: number;
  raw?: unknown;
}

export interface DecisionProvider {
  readonly id: string;
  readonly kind: DecisionProviderKind;
  readonly model: string;
  decide(req: DecisionRequest): Promise<DecisionResult>;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function cleanDecisionText(raw: string): string {
  let s = raw.trim();
  if (s.startsWith('```')) {
    s = s.replace(/^```[a-z0-9_-]*\s*/i, '').replace(/```$/i, '').trim();
  }
  return s
    .replace(/^`+|`+$/g, '')
    .replace(/^["'\u201C\u201D\u2018\u2019]+|["'\u201C\u201D\u2018\u2019.,;:!?]+$/g, '')
    .trim();
}

/**
 * Matches raw model output against an optional list of candidate labels.
 * Returns null if output is empty, unmatched, or matches multiple distinct candidates
 * (preserving fail-safe ambiguity handling for security gates).
 */
export function matchDecisionLabel(rawText: string, candidates?: readonly string[]): string | null {
  const cleaned = cleanDecisionText(rawText);
  if (!cleaned) return null;

  if (!candidates || candidates.length === 0) {
    const first = cleaned.split(/\s+/)[0]?.trim();
    return first || null;
  }

  const lowerCleaned = cleaned.toLowerCase();
  for (const cand of candidates) {
    if (lowerCleaned === cand.trim().toLowerCase()) {
      return cand;
    }
  }

  // Try unambiguous token/boundary matches, checking longest candidates first.
  const sorted = [...candidates]
    .map((c) => c.trim())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  const matched = new Set<string>();
  const occupied: Array<[number, number]> = [];
  for (const cand of sorted) {
    const re = new RegExp(`(?<![a-z0-9_-])${escapeRegExp(cand)}(?![a-z0-9_-])`, 'i');
    const m = re.exec(cleaned);
    if (!m) continue;
    const start = m.index;
    const end = start + m[0].length;
    if (occupied.some(([s, e]) => start < e && end > s)) continue;
    occupied.push([start, end]);
    matched.add(cand);
  }
  if (matched.size === 1) {
    return [...matched][0]!;
  }
  return null;
}

/**
 * Normalizes a Google Gemini API base URL (including OpenAI-compat `/v1beta/openai`)
 * to the native `:createDecision` endpoint.
 */
export function resolveGoogleDecisionUrl(baseUrl: string, model: string): string {
  let norm = baseUrl.trim().replace(/\/+$/, '');
  norm = norm.replace(/\/chat\/completions$/i, '').replace(/\/responses$/i, '');
  norm = norm.replace(/\/openai$/i, '').replace(/\/+$/, '');
  if (!/\/v1(?:beta)?$/i.test(norm)) {
    norm = `${norm}/v1beta`;
  }
  const cleanModel = model.trim().replace(/^models\//i, '');
  return `${norm}/models/${encodeURIComponent(cleanModel)}:createDecision`;
}

export function detectDecisionProviderKind(
  cfg: { apiFormat?: string; baseUrl?: string; oauthProviderId?: string },
  modelId: string,
  hints?: { supportedGenerationMethods?: string[] },
): DecisionProviderKind {
  if (/(?:^|\/)(?:omni-moderation|text-moderation)/i.test(modelId)) {
    return 'openai-moderation';
  }
  const hasCreateDecision = (hints?.supportedGenerationMethods ?? []).some(
    (m) => m.trim().toLowerCase() === 'createdecision',
  );
  if (
    /(?:^|\/)gemini-decision/i.test(modelId) ||
    hasCreateDecision ||
    ((cfg.baseUrl ?? '').toLowerCase().includes('generativelanguage.googleapis.com') &&
      classifyModelModality(modelId) === 'decision')
  ) {
    return 'google-decision';
  }
  return 'chat-classifier';
}

function createTimedSignal(
  timeoutMs?: number,
  parent?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  const ac = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onParentAbort = () => {
    ac.abort(parent?.reason);
  };

  if (parent) {
    if (parent.aborted) {
      ac.abort(parent.reason);
    } else {
      parent.addEventListener('abort', onParentAbort, { once: true });
    }
  }
  if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => {
      ac.abort(new Error(`Decision request timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
  }

  return {
    signal: ac.signal,
    cleanup: () => {
      if (timer !== undefined) clearTimeout(timer);
      parent?.removeEventListener('abort', onParentAbort);
    },
  };
}

function buildClassifierSystemInstruction(instruction?: string, candidates?: readonly string[]): string {
  const parts: string[] = [];
  if (instruction?.trim()) parts.push(instruction.trim());
  if (candidates && candidates.length > 0) {
    parts.push(`Respond with EXACTLY ONE label from: ${candidates.join(', ')}. Do not add explanations.`);
  }
  return parts.join('\n');
}

function extractGoogleDecisionTextAndScore(json: unknown): { text: string; score?: number } {
  if (!json || typeof json !== 'object') return { text: '' };
  const obj = json as Record<string, unknown>;

  const directCandidates = [obj.decision, obj.label, obj.result];
  for (const val of directCandidates) {
    if (typeof val === 'string' && val.trim()) {
      const score = typeof obj.score === 'number' && Number.isFinite(obj.score) ? obj.score : undefined;
      return { text: val.trim(), ...(score !== undefined ? { score } : {}) };
    }
    if (val && typeof val === 'object') {
      const rec = val as Record<string, unknown>;
      const nested =
        (typeof rec.label === 'string' && rec.label) ||
        (typeof rec.decision === 'string' && rec.decision) ||
        (typeof rec.text === 'string' && rec.text) ||
        '';
      if (nested.trim()) {
        const score =
          typeof rec.score === 'number' && Number.isFinite(rec.score)
            ? rec.score
            : typeof rec.confidence === 'number' && Number.isFinite(rec.confidence)
              ? rec.confidence
              : typeof obj.score === 'number' && Number.isFinite(obj.score)
                ? obj.score
                : undefined;
        return { text: nested.trim(), ...(score !== undefined ? { score } : {}) };
      }
    }
  }

  if (Array.isArray(obj.decisions) && obj.decisions.length > 0) {
    const first = obj.decisions[0];
    if (typeof first === 'string' && first.trim()) return { text: first.trim() };
    if (first && typeof first === 'object') {
      const rec = first as Record<string, unknown>;
      const txt =
        (typeof rec.label === 'string' && rec.label) ||
        (typeof rec.decision === 'string' && rec.decision) ||
        (typeof rec.text === 'string' && rec.text) ||
        '';
      const score =
        typeof rec.score === 'number' && Number.isFinite(rec.score)
          ? rec.score
          : typeof rec.confidence === 'number' && Number.isFinite(rec.confidence)
            ? rec.confidence
            : undefined;
      if (txt.trim()) return { text: txt.trim(), ...(score !== undefined ? { score } : {}) };
    }
  }

  if (Array.isArray(obj.candidates) && obj.candidates.length > 0) {
    const first = obj.candidates[0] as
      | { content?: { parts?: Array<{ text?: unknown }> } }
      | undefined;
    const partText = first?.content?.parts?.[0]?.text;
    if (typeof partText === 'string' && partText.trim()) {
      return { text: partText.trim() };
    }
  }

  return { text: '' };
}

export function createGoogleDecisionProvider(
  cfg: {
    id: string;
    model: string;
    baseUrl: string;
    apiKey?: string;
    authMode?: 'api-key' | 'oauth';
    headers?: Record<string, string>;
  },
  fetchImpl?: FetchLike,
): DecisionProvider {
  const fetchFn = fetchImpl ?? (globalThis.fetch as FetchLike);
  const url = resolveGoogleDecisionUrl(cfg.baseUrl, cfg.model);

  return {
    id: cfg.id,
    kind: 'google-decision',
    model: cfg.model,
    async decide(req: DecisionRequest): Promise<DecisionResult> {
      const startMs = Date.now();
      const { signal, cleanup } = createTimedSignal(req.timeoutMs, req.signal);
      try {
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...(cfg.headers ?? {}),
        };
        if (cfg.apiKey) {
          if (cfg.authMode === 'oauth') {
            headers.Authorization = `Bearer ${cfg.apiKey}`;
          } else {
            headers['x-goog-api-key'] = cfg.apiKey;
          }
        }
        const sysText = buildClassifierSystemInstruction(req.instruction, req.candidates);
        const body: Record<string, unknown> = {
          contents: [{ role: 'user', parts: [{ text: req.input }] }],
          ...(sysText ? { systemInstruction: { parts: [{ text: sysText }] } } : {}),
          ...(req.candidates && req.candidates.length > 0 ? { candidates: [...req.candidates] } : {}),
        };

        const resp = await fetchFn(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal,
        });
        if (!resp.ok) {
          const errText = await resp.text().catch(() => '');
          throw new ProviderError(
            `Google createDecision failed (HTTP ${resp.status}): ${errText.slice(0, 300)}`,
            resp.status,
            resp.status >= 500 || resp.status === 429,
            cfg.id,
          );
        }
        const json = (await resp.json()) as unknown;
        const extracted = extractGoogleDecisionTextAndScore(json);
        const label = matchDecisionLabel(extracted.text, req.candidates);
        return {
          label,
          ...(extracted.text ? { rawLabel: extracted.text } : {}),
          ...(extracted.score !== undefined ? { score: extracted.score } : {}),
          providerKind: 'google-decision',
          model: cfg.model,
          latencyMs: Date.now() - startMs,
          raw: json,
        };
      } finally {
        cleanup();
      }
    },
  };
}

export function createOpenAiModerationProvider(
  cfg: {
    id: string;
    model: string;
    baseUrl: string;
    apiKey?: string;
    headers?: Record<string, string>;
  },
  fetchImpl?: FetchLike,
): DecisionProvider {
  const fetchFn = fetchImpl ?? (globalThis.fetch as FetchLike);
  const normBase = cfg.baseUrl
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/chat\/completions$/i, '')
    .replace(/\/responses$/i, '');
  const url = joinUrl(normBase, '/moderations');

  return {
    id: cfg.id,
    kind: 'openai-moderation',
    model: cfg.model,
    async decide(req: DecisionRequest): Promise<DecisionResult> {
      const startMs = Date.now();
      const { signal, cleanup } = createTimedSignal(req.timeoutMs, req.signal);
      try {
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...(cfg.headers ?? {}),
        };
        if (cfg.apiKey) {
          headers.Authorization = `Bearer ${cfg.apiKey}`;
        }
        const resp = await fetchFn(url, {
          method: 'POST',
          headers,
          body: JSON.stringify({ model: cfg.model, input: req.input }),
          signal,
        });
        if (!resp.ok) {
          const errText = await resp.text().catch(() => '');
          throw new ProviderError(
            `OpenAI moderation failed (HTTP ${resp.status}): ${errText.slice(0, 300)}`,
            resp.status,
            resp.status >= 500 || resp.status === 429,
            cfg.id,
          );
        }
        const json = (await resp.json()) as {
          results?: Array<{ flagged?: boolean; category_scores?: Record<string, unknown> }>;
        };
        const first = Array.isArray(json?.results) ? json.results[0] : undefined;
        const flagged = Boolean(first?.flagged);
        let maxScore: number | undefined;
        if (first?.category_scores && typeof first.category_scores === 'object') {
          for (const val of Object.values(first.category_scores)) {
            if (typeof val === 'number' && Number.isFinite(val)) {
              maxScore = maxScore === undefined ? val : Math.max(maxScore, val);
            }
          }
        }
        // Fail-safe: unflagged moderation MUST NOT produce 'ALLOW' because moderation only checks
        // content safety, not tool authorization or policy compliance.
        const hasBlockCandidate = (req.candidates ?? []).some((c) => c.trim().toUpperCase() === 'BLOCK');
        const label = flagged
          ? hasBlockCandidate
            ? req.candidates!.find((c) => c.trim().toUpperCase() === 'BLOCK')!
            : 'FLAGGED'
          : null;
        return {
          label,
          rawLabel: flagged ? 'flagged' : 'unflagged',
          ...(maxScore !== undefined ? { score: maxScore } : {}),
          flagged,
          providerKind: 'openai-moderation',
          model: cfg.model,
          latencyMs: Date.now() - startMs,
          raw: json,
        };
      } finally {
        cleanup();
      }
    },
  };
}

export function createChatClassifierDecisionProvider(cfg: {
  id: string;
  model: string;
  provider: LlmProvider;
}): DecisionProvider {
  return {
    id: cfg.id,
    kind: 'chat-classifier',
    model: cfg.model,
    async decide(req: DecisionRequest): Promise<DecisionResult> {
      const startMs = Date.now();
      const { signal, cleanup } = createTimedSignal(req.timeoutMs, req.signal);
      try {
        const sysText = buildClassifierSystemInstruction(req.instruction, req.candidates);
        let reply = '';
        for await (const event of cfg.provider.stream({
          model: cfg.model,
          messages: [
            ...(sysText ? [{ role: 'system' as const, content: sysText }] : []),
            { role: 'user' as const, content: req.input },
          ],
          maxOutputTokens: 16,
          temperature: 0,
          signal,
        })) {
          if (event.type === 'text') reply += event.delta;
        }
        const label = matchDecisionLabel(reply, req.candidates);
        return {
          label,
          ...(reply.trim() ? { rawLabel: reply.trim() } : {}),
          providerKind: 'chat-classifier',
          model: cfg.model,
          latencyMs: Date.now() - startMs,
        };
      } finally {
        cleanup();
      }
    },
  };
}

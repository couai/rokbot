/**
 * Unified DecisionProvider abstraction for dedicated decision, guardrail,
 * moderation, rerank, and fast classifier models:
 * - Google Gemini Decisions API (`POST /v1beta/decisions`, `gemini-decision-1` / `gemini-decision-2`)
 * - OpenAI Decisions API (`POST /v1/decisions`, `gpt-6-luna`)
 * - System-One Decisions API (`POST /v1/decisions` or `/systemone`, Microsoft `microsoft-decision-1`,
 *   Liquid `d1-ultra`, TypeSafe `jev`, OpenRouter)
 * - OpenAI Moderation (`POST /v1/moderations`)
 * - Cohere / Jina / SiliconFlow / vLLM Rerank (`POST /rerank`)
 * - Generic single-label chat classifier fallback
 */

import { assertSafeEndpointUrlSync, readBoundedResponseText } from '../../util/ssrf.js';
import { classifyModelModality } from '../model-catalog.js';
import { redactApiKey } from './model-errors.js';
import { joinUrl } from './sse-lines.js';
import { ProviderError, type FetchLike, type LlmProvider } from './types.js';

const MAX_DECISION_ERROR_BYTES = 64 * 1024;
const MAX_DECISION_RESPONSE_BYTES = 4 * 1024 * 1024;

export type DecisionProviderKind =
  | 'google-decision'
  | 'openai-decision'
  | 'systemone-decision'
  | 'openai-moderation'
  | 'rerank'
  | 'chat-classifier';

export type DedicatedDecisionProviderKind = Exclude<DecisionProviderKind, 'chat-classifier'>;

export interface DecisionRequest {
  instruction?: string;
  input: string;
  candidates?: readonly string[];
  timeoutMs?: number;
  signal?: AbortSignal;
  metadata?: Record<string, unknown>;
}

export interface DecisionUsage {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export interface DecisionResult {
  label: string | null;
  rawLabel?: string;
  score?: number;
  flagged?: boolean;
  providerKind: DecisionProviderKind;
  model: string;
  latencyMs: number;
  usage?: DecisionUsage;
  raw?: unknown;
}

export interface DecisionProvider {
  readonly id: string;
  readonly kind: DecisionProviderKind;
  readonly model: string;
  decide(req: DecisionRequest): Promise<DecisionResult>;
}

function extractDecisionUsage(json: unknown): DecisionUsage | undefined {
  if (!json || typeof json !== 'object') return undefined;
  const obj = json as Record<string, unknown>;
  const u = (obj.usage ?? obj.usageMetadata) as Record<string, unknown> | undefined;
  if (!u || typeof u !== 'object') return undefined;
  const num = (v: unknown): number =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
  const input = num(u.input_tokens ?? u.prompt_tokens ?? u.promptTokenCount);
  const output = num(u.output_tokens ?? u.completion_tokens ?? u.candidatesTokenCount);
  const cacheRead = num(
    u.cache_read_input_tokens ??
      u.cached_tokens ??
      (u.prompt_tokens_details as Record<string, unknown> | undefined)?.cached_tokens,
  );
  const cacheWrite = num(u.cache_creation_input_tokens);
  if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) return undefined;
  return {
    input,
    output,
    ...(cacheRead > 0 ? { cacheRead } : {}),
    ...(cacheWrite > 0 ? { cacheWrite } : {}),
  };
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

function stripChatEndpointSuffix(url: string): string {
  return url
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/chat\/completions$/i, '')
    .replace(/\/responses$/i, '');
}

function hasVersionSegment(url: string): boolean {
  try {
    return /\/v\d+(?:beta)?(?:\/|$)/i.test(new URL(url).pathname);
  } catch {
    return /\/v\d+(?:beta)?(?:\/|$)/i.test(url);
  }
}

/**
 * Normalizes a Google Gemini API base URL (including OpenAI-compat `/v1beta/openai`
 * or proxy `/v1`) to the native Google Decisions endpoint (`POST /v1beta/decisions`).
 * Preserves explicit `:createDecision` or `/decisions` overrides verbatim.
 */
export function resolveGoogleDecisionUrl(baseUrl: string, _model: string, endpointUrl?: string): string {
  const override = endpointUrl?.trim();
  if (override && !/\/(?:rerank|moderations|systemone)(?:$|\?)/i.test(override)) {
    if (override.toLowerCase().includes(':createdecision') || /\/decisions(?:$|\?)/i.test(override)) {
      return override;
    }
    baseUrl = override;
  }
  let norm = stripChatEndpointSuffix(baseUrl);
  if (/\/decisions$/i.test(norm)) return norm;
  norm = norm
    .replace(/\/openai$/i, '')
    .replace(/\/v1beta$/i, '')
    .replace(/\/v1$/i, '')
    .replace(/\/+$/, '');
  return `${norm}/v1beta/decisions`;
}

/**
 * Normalizes a base URL or explicit endpoint override to an OpenAI Decisions API
 * endpoint (`POST /v1/decisions`, e.g. `gpt-6-luna`).
 */
export function resolveOpenAiDecisionUrl(baseUrl: string, endpointUrl?: string): string {
  const override = endpointUrl?.trim();
  if (override && !/\/(?:rerank|moderations|systemone)(?:$|\?)|:createdecision|\/v1beta\/decisions/i.test(override)) {
    if (/\/decisions(?:$|\?)/i.test(override)) return override;
    baseUrl = override;
  }
  const normBase = stripChatEndpointSuffix(baseUrl);
  if (/\/decisions$/i.test(normBase)) return normBase;
  return hasVersionSegment(normBase) ? `${normBase}/decisions` : `${normBase}/v1/decisions`;
}

/**
 * Normalizes a base URL or explicit endpoint override to a System-One Decisions API
 * endpoint (`POST /v1/decisions` or `/systemone`, e.g. Microsoft Foundry, OpenRouter, Liquid AI).
 */
export function resolveSystemOneDecisionUrl(baseUrl: string, endpointUrl?: string): string {
  const override = endpointUrl?.trim();
  if (override && !/\/(?:rerank|moderations)(?:$|\?)|:createdecision|\/v1beta\/decisions/i.test(override)) {
    if (/\/(?:decisions|systemone)(?:$|\?)/i.test(override)) return override;
    baseUrl = override;
  }
  const normBase = stripChatEndpointSuffix(baseUrl);
  if (/\/(?:decisions|systemone)$/i.test(normBase)) return normBase;
  return hasVersionSegment(normBase) ? `${normBase}/decisions` : `${normBase}/v1/decisions`;
}

/**
 * Normalizes a base URL or explicit endpoint override to a `/rerank` endpoint
 * (Cohere v2, Jina AI, SiliconFlow, vLLM, or compatible rerank servers).
 */
export function resolveRerankUrl(baseUrl: string, endpointUrl?: string): string {
  const override = endpointUrl?.trim();
  if (override && !/\/(?:moderations|decisions|systemone)(?:$|\?)|:createdecision/i.test(override)) return override;
  const normBase = stripChatEndpointSuffix(baseUrl);
  if (/\/rerank$/i.test(normBase)) return normBase;
  return joinUrl(normBase, '/rerank');
}

export function detectDecisionProviderKind(
  cfg: {
    apiFormat?: string;
    baseUrl?: string;
    oauthProviderId?: string;
    extraEndpoints?: Record<string, string>;
  },
  modelId: string,
  hints?: { supportedGenerationMethods?: string[] },
): DecisionProviderKind {
  const lowId = modelId.trim().toLowerCase();
  const bare = lowId.includes('/') ? lowId.slice(lowId.lastIndexOf('/') + 1) : lowId;

  // 1) Explicit model-ID / capability matches win over provider-level URL hints.
  if (/(?:^|\/)(?:omni-moderation|text-moderation)/i.test(modelId)) {
    return 'openai-moderation';
  }
  const hasCreateDecision = (hints?.supportedGenerationMethods ?? []).some(
    (m) => m.trim().toLowerCase() === 'createdecision',
  );
  if (/(?:^|\/)gemini-decision/i.test(modelId) || hasCreateDecision) {
    return 'google-decision';
  }
  if (/^gpt-[a-z0-9._-]+-luna(?:$|-)/.test(bare)) {
    return 'openai-decision';
  }
  if (
    bare === 'microsoft-decision' ||
    bare.startsWith('microsoft-decision-') ||
    bare === 'd1-ultra' ||
    bare === 'd1-mini' ||
    bare.startsWith('d1-ultra-') ||
    bare.startsWith('d1-mini-') ||
    lowId.startsWith('liquid/d1-') ||
    bare === 'jev' ||
    bare.startsWith('jev-') ||
    bare === 'decider' ||
    lowId.endsWith('/clef')
  ) {
    return 'systemone-decision';
  }
  if (/(?:^|\/|-)rerank/i.test(modelId)) {
    return 'rerank';
  }

  // 2) Provider-level extraEndpoints.decision / baseUrl heuristics for generic model IDs.
  const customDecisionEp = (cfg.extraEndpoints?.decision ?? '').toLowerCase();
  const lowBase = (cfg.baseUrl ?? '').toLowerCase();
  if (
    customDecisionEp.includes('/rerank') ||
    (classifyModelModality(modelId) === 'decision' &&
      /api\.cohere\.com|api\.jina\.ai/i.test(cfg.baseUrl ?? ''))
  ) {
    return 'rerank';
  }
  if (
    customDecisionEp.includes(':createdecision') ||
    customDecisionEp.includes('/v1beta/decisions') ||
    (lowBase.includes('generativelanguage.googleapis.com') &&
      classifyModelModality(modelId) === 'decision')
  ) {
    return 'google-decision';
  }
  if (
    customDecisionEp.includes('/systemone') ||
    (customDecisionEp.includes('/decisions') &&
      (lowBase.includes('openrouter.ai') || lowBase.includes('foundry') || lowBase.includes('azure')))
  ) {
    return 'systemone-decision';
  }
  if (customDecisionEp.includes('/decisions')) {
    return 'openai-decision';
  }
  if (customDecisionEp.includes('/moderations')) {
    return 'openai-moderation';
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

function extractAnswerRecordTextAndScore(
  rec: Record<string, unknown>,
  candidates?: readonly string[],
): { text: string; score?: number } {
  const confidence =
    typeof rec.confidence === 'number' && Number.isFinite(rec.confidence) ? rec.confidence : undefined;
  const probs =
    rec.probabilities && typeof rec.probabilities === 'object' && !Array.isArray(rec.probabilities)
      ? (rec.probabilities as Record<string, unknown>)
      : undefined;

  if (typeof rec.choice === 'string' && rec.choice.trim()) {
    const choice = rec.choice.trim();
    const choiceProb =
      probs && typeof probs[choice] === 'number' && Number.isFinite(probs[choice] as number)
        ? (probs[choice] as number)
        : undefined;
    const score = confidence ?? choiceProb;
    return { text: choice, ...(score !== undefined ? { score } : {}) };
  }

  const boolProb =
    typeof rec.noul === 'number' && Number.isFinite(rec.noul)
      ? rec.noul
      : typeof rec.probability === 'number' && Number.isFinite(rec.probability)
        ? rec.probability
        : undefined;
  if (boolProb !== undefined) {
    const pos = candidates && candidates.length >= 1 ? candidates[0]! : 'YES';
    const neg = candidates && candidates.length >= 2 ? candidates[1]! : 'NO';
    const text = boolProb >= 0.5 ? pos : neg;
    const score = confidence ?? boolProb;
    return { text, score };
  }

  const boolAnswer =
    typeof rec.value === 'boolean'
      ? rec.value
      : typeof rec.answer === 'boolean'
        ? rec.answer
        : undefined;
  if (boolAnswer !== undefined) {
    const pos = candidates && candidates.length >= 1 ? candidates[0]! : 'YES';
    const neg = candidates && candidates.length >= 2 ? candidates[1]! : 'NO';
    const text = boolAnswer ? pos : neg;
    const score = confidence ?? (boolAnswer ? 1 : 0);
    return { text, score };
  }

  if (typeof rec.score === 'number' && Number.isFinite(rec.score)) {
    const legendObj =
      rec.legend && typeof rec.legend === 'object' && !Array.isArray(rec.legend)
        ? (rec.legend as Record<string, unknown>)
        : undefined;
    const roundedKey = String(Math.round(rec.score));
    const legendText =
      typeof rec.legend === 'string' && rec.legend.trim()
        ? rec.legend.trim()
        : legendObj && typeof legendObj[roundedKey] === 'string'
          ? String(legendObj[roundedKey]).trim()
          : String(rec.score);
    return { text: legendText, score: confidence ?? rec.score };
  }

  const fallbackText =
    (typeof rec.label === 'string' && rec.label) ||
    (typeof rec.decision === 'string' && rec.decision) ||
    (typeof rec.text === 'string' && rec.text) ||
    '';
  if (fallbackText.trim()) {
    const score =
      confidence ?? (typeof rec.score === 'number' && Number.isFinite(rec.score) ? rec.score : undefined);
    return { text: fallbackText.trim(), ...(score !== undefined ? { score } : {}) };
  }
  return { text: '' };
}

function extractDecisionsApiTextAndScore(
  json: unknown,
  candidates?: readonly string[],
): { text: string; score?: number } {
  if (!json || typeof json !== 'object') return { text: '' };
  const obj = json as Record<string, unknown>;

  if (obj.answers && typeof obj.answers === 'object' && !Array.isArray(obj.answers)) {
    const answersMap = obj.answers as Record<string, unknown>;
    const rawAns = answersMap.decision ?? Object.values(answersMap)[0];
    if (rawAns && typeof rawAns === 'object' && !Array.isArray(rawAns)) {
      const extracted = extractAnswerRecordTextAndScore(rawAns as Record<string, unknown>, candidates);
      if (extracted.text) return extracted;
    }
  }

  if (Array.isArray(obj.answers) && obj.answers.length > 0) {
    const matched =
      obj.answers.find(
        (item) =>
          item &&
          typeof item === 'object' &&
          !Array.isArray(item) &&
          (item as Record<string, unknown>).name === 'decision',
      ) ?? obj.answers[0];
    if (matched && typeof matched === 'object' && !Array.isArray(matched)) {
      const extracted = extractAnswerRecordTextAndScore(matched as Record<string, unknown>, candidates);
      if (extracted.text) return extracted;
    }
  }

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
      const extracted = extractAnswerRecordTextAndScore(first as Record<string, unknown>, candidates);
      if (extracted.text) return extracted;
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

function buildNoulOrChoiceQuestion(req: DecisionRequest): Record<string, unknown> {
  const instructions = req.instruction?.trim() || 'Select the best matching option for the input.';
  const cands = (req.candidates ?? []).map((c) => c.trim()).filter(Boolean);
  if (cands.length >= 2) {
    const criteria: Record<string, string> = {};
    for (const c of cands) {
      criteria[c] = c;
    }
    return {
      type: 'choice',
      instructions,
      criteria,
    };
  }
  return {
    type: 'noul',
    instructions,
  };
}

/**
 * Validates the target decision URLs, executes a non-redirecting JSON POST,
 * bounds response/error reads, and redacts API keys from any thrown error.
 */
async function postDecisionJson(opts: {
  fetchFn: FetchLike;
  url: string;
  endpointUrl?: string;
  headers: Record<string, string>;
  body: unknown;
  signal: AbortSignal;
  providerId: string;
  apiKey?: string;
  errorPrefix: string;
}): Promise<unknown> {
  if (opts.endpointUrl?.trim()) {
    assertSafeEndpointUrlSync(opts.endpointUrl.trim(), true);
  }
  assertSafeEndpointUrlSync(opts.url, true);

  let resp: Response;
  try {
    resp = await opts.fetchFn(opts.url, {
      method: 'POST',
      headers: opts.headers,
      body: JSON.stringify(opts.body),
      signal: opts.signal,
      redirect: 'error',
    });
  } catch (err) {
    if (err instanceof ProviderError) {
      if (opts.apiKey && opts.apiKey.length >= 8 && err.message.includes(opts.apiKey)) {
        throw new ProviderError(
          redactApiKey(err.message, opts.apiKey),
          err.status,
          err.retryable,
          err.providerId,
          err.details,
        );
      }
      throw err;
    }
    if (err instanceof Error) {
      if (opts.apiKey && opts.apiKey.length >= 8 && err.message.includes(opts.apiKey)) {
        throw new Error(redactApiKey(err.message, opts.apiKey), { cause: err });
      }
      throw err;
    }
    throw new Error(redactApiKey(String(err), opts.apiKey));
  }

  if (resp.status >= 300 && resp.status < 400) {
    await resp.body?.cancel?.().catch(() => {});
    throw new ProviderError(
      redactApiKey(`${opts.errorPrefix}: unexpected redirect (HTTP ${resp.status})`, opts.apiKey),
      resp.status,
      false,
      opts.providerId,
    );
  }

  if (!resp.ok) {
    const { text: errText } = await readBoundedResponseText(resp, MAX_DECISION_ERROR_BYTES).catch(() => ({
      text: '',
      truncated: false,
    }));
    const safeErr = redactApiKey(errText, opts.apiKey).slice(0, 300);
    throw new ProviderError(
      redactApiKey(`${opts.errorPrefix} (HTTP ${resp.status}): ${safeErr}`, opts.apiKey),
      resp.status,
      resp.status >= 500 || resp.status === 429,
      opts.providerId,
    );
  }

  let text: string;
  try {
    ({ text } = await readBoundedResponseText(resp, MAX_DECISION_RESPONSE_BYTES, {
      throwOnExceed: true,
      label: `${opts.errorPrefix} response`,
    }));
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    throw new ProviderError(
      redactApiKey(`${opts.errorPrefix}: ${rawMsg}`, opts.apiKey),
      502,
      false,
      opts.providerId,
    );
  }

  try {
    return JSON.parse(text) as unknown;
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    throw new ProviderError(
      redactApiKey(`${opts.errorPrefix} returned invalid JSON: ${rawMsg}`, opts.apiKey),
      502,
      false,
      opts.providerId,
    );
  }
}

export function createGoogleDecisionProvider(
  cfg: {
    id: string;
    model: string;
    baseUrl: string;
    apiKey?: string;
    authMode?: 'api-key' | 'oauth';
    headers?: Record<string, string>;
    endpointUrl?: string;
  },
  fetchImpl?: FetchLike,
): DecisionProvider {
  const fetchFn = fetchImpl ?? (globalThis.fetch as FetchLike);
  const url = resolveGoogleDecisionUrl(cfg.baseUrl, cfg.model, cfg.endpointUrl);
  const cleanModel = cfg.model.trim().replace(/^models\//i, '');
  const useLegacyCreateDecision = url.toLowerCase().includes(':createdecision');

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
        const body: Record<string, unknown> = useLegacyCreateDecision
          ? (() => {
              const sysText = buildClassifierSystemInstruction(req.instruction, req.candidates);
              return {
                contents: [{ role: 'user', parts: [{ text: req.input }] }],
                ...(sysText ? { systemInstruction: { parts: [{ text: sysText }] } } : {}),
                ...(req.candidates && req.candidates.length > 0 ? { candidates: [...req.candidates] } : {}),
              };
            })()
          : {
              model: cleanModel,
              input: req.input,
              questions: {
                decision: buildNoulOrChoiceQuestion(req),
              },
            };

        const json = await postDecisionJson({
          fetchFn,
          url,
          endpointUrl: cfg.endpointUrl,
          headers,
          body,
          signal,
          providerId: cfg.id,
          apiKey: cfg.apiKey,
          errorPrefix: 'Google Decisions failed',
        });
        const extracted = extractDecisionsApiTextAndScore(json, req.candidates);
        const label = matchDecisionLabel(extracted.text, req.candidates);
        const usage = extractDecisionUsage(json);
        return {
          label,
          ...(extracted.text ? { rawLabel: extracted.text } : {}),
          ...(extracted.score !== undefined ? { score: extracted.score } : {}),
          providerKind: 'google-decision',
          model: cfg.model,
          latencyMs: Date.now() - startMs,
          ...(usage ? { usage } : {}),
          raw: json,
        };
      } finally {
        cleanup();
      }
    },
  };
}

export function createOpenAiDecisionProvider(
  cfg: {
    id: string;
    model: string;
    baseUrl: string;
    apiKey?: string;
    headers?: Record<string, string>;
    endpointUrl?: string;
  },
  fetchImpl?: FetchLike,
): DecisionProvider {
  const fetchFn = fetchImpl ?? (globalThis.fetch as FetchLike);
  const url = resolveOpenAiDecisionUrl(cfg.baseUrl, cfg.endpointUrl);

  return {
    id: cfg.id,
    kind: 'openai-decision',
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
        const cands = (req.candidates ?? []).map((c) => c.trim()).filter(Boolean);
        const instructions = req.instruction?.trim() || 'Select the best matching option for the input.';
        const question =
          cands.length >= 2
            ? { name: 'decision', type: 'choice', instructions, choices: cands }
            : { name: 'decision', type: 'predicate', instructions };
        const json = await postDecisionJson({
          fetchFn,
          url,
          endpointUrl: cfg.endpointUrl,
          headers,
          body: {
            model: cfg.model,
            input: req.input,
            questions: [question],
          },
          signal,
          providerId: cfg.id,
          apiKey: cfg.apiKey,
          errorPrefix: 'OpenAI Decisions failed',
        });
        const extracted = extractDecisionsApiTextAndScore(json, req.candidates);
        const label = matchDecisionLabel(extracted.text, req.candidates);
        const usage = extractDecisionUsage(json);
        return {
          label,
          ...(extracted.text ? { rawLabel: extracted.text } : {}),
          ...(extracted.score !== undefined ? { score: extracted.score } : {}),
          providerKind: 'openai-decision',
          model: cfg.model,
          latencyMs: Date.now() - startMs,
          ...(usage ? { usage } : {}),
          raw: json,
        };
      } finally {
        cleanup();
      }
    },
  };
}

export function createSystemOneDecisionProvider(
  cfg: {
    id: string;
    model: string;
    baseUrl: string;
    apiKey?: string;
    headers?: Record<string, string>;
    endpointUrl?: string;
  },
  fetchImpl?: FetchLike,
): DecisionProvider {
  const fetchFn = fetchImpl ?? (globalThis.fetch as FetchLike);
  const url = resolveSystemOneDecisionUrl(cfg.baseUrl, cfg.endpointUrl);

  return {
    id: cfg.id,
    kind: 'systemone-decision',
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
        const json = await postDecisionJson({
          fetchFn,
          url,
          endpointUrl: cfg.endpointUrl,
          headers,
          body: {
            model: cfg.model,
            state: req.input,
            questions: {
              decision: buildNoulOrChoiceQuestion(req),
            },
          },
          signal,
          providerId: cfg.id,
          apiKey: cfg.apiKey,
          errorPrefix: 'System-One Decisions failed',
        });
        const extracted = extractDecisionsApiTextAndScore(json, req.candidates);
        const label = matchDecisionLabel(extracted.text, req.candidates);
        const usage = extractDecisionUsage(json);
        return {
          label,
          ...(extracted.text ? { rawLabel: extracted.text } : {}),
          ...(extracted.score !== undefined ? { score: extracted.score } : {}),
          providerKind: 'systemone-decision',
          model: cfg.model,
          latencyMs: Date.now() - startMs,
          ...(usage ? { usage } : {}),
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
    endpointUrl?: string;
  },
  fetchImpl?: FetchLike,
): DecisionProvider {
  const fetchFn = fetchImpl ?? (globalThis.fetch as FetchLike);
  const normBase = cfg.baseUrl
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/chat\/completions$/i, '')
    .replace(/\/responses$/i, '');
  const modOverride = cfg.endpointUrl?.trim();
  const url =
    modOverride && !/\/(?:rerank|decisions|systemone)(?:$|\?)|:createdecision/i.test(modOverride)
      ? modOverride
      : joinUrl(normBase, '/moderations');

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
        const json = (await postDecisionJson({
          fetchFn,
          url,
          endpointUrl: cfg.endpointUrl,
          headers,
          body: { model: cfg.model, input: req.input },
          signal,
          providerId: cfg.id,
          apiKey: cfg.apiKey,
          errorPrefix: 'OpenAI moderation failed',
        })) as {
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

export function createRerankDecisionProvider(
  cfg: {
    id: string;
    model: string;
    baseUrl: string;
    apiKey?: string;
    headers?: Record<string, string>;
    endpointUrl?: string;
    minScore?: number;
  },
  fetchImpl?: FetchLike,
): DecisionProvider {
  const fetchFn = fetchImpl ?? (globalThis.fetch as FetchLike);
  const url = resolveRerankUrl(cfg.baseUrl, cfg.endpointUrl);
  const minScore = typeof cfg.minScore === 'number' && Number.isFinite(cfg.minScore) ? cfg.minScore : 0;

  return {
    id: cfg.id,
    kind: 'rerank',
    model: cfg.model,
    async decide(req: DecisionRequest): Promise<DecisionResult> {
      const startMs = Date.now();
      const candidates = req.candidates ?? [];
      if (candidates.length === 0) {
        return {
          label: null,
          providerKind: 'rerank',
          model: cfg.model,
          latencyMs: 0,
        };
      }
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
        const query = [req.instruction?.trim(), req.input].filter(Boolean).join('\n\n');
        const json = (await postDecisionJson({
          fetchFn,
          url,
          endpointUrl: cfg.endpointUrl,
          headers,
          body: {
            model: cfg.model,
            query,
            documents: [...candidates],
            top_n: candidates.length,
          },
          signal,
          providerId: cfg.id,
          apiKey: cfg.apiKey,
          errorPrefix: 'Rerank decision failed',
        })) as {
          results?: Array<{ index?: unknown; relevance_score?: unknown; score?: unknown }>;
        };
        const results = Array.isArray(json?.results) ? json.results : [];
        let bestIdx = -1;
        let bestScore = Number.NEGATIVE_INFINITY;
        for (const item of results) {
          if (!item || typeof item !== 'object') continue;
          const idx = typeof item.index === 'number' && Number.isInteger(item.index) ? item.index : -1;
          if (idx < 0 || idx >= candidates.length) continue;
          const sc =
            typeof item.relevance_score === 'number' && Number.isFinite(item.relevance_score)
              ? item.relevance_score
              : typeof item.score === 'number' && Number.isFinite(item.score)
                ? item.score
                : Number.NaN;
          if (!Number.isFinite(sc)) continue;
          if (sc > bestScore) {
            bestScore = sc;
            bestIdx = idx;
          }
        }
        const picked = bestIdx >= 0 ? candidates[bestIdx]! : null;
        const label = picked !== null && bestScore >= minScore ? picked : null;
        return {
          label,
          ...(picked !== null ? { rawLabel: picked } : {}),
          ...(bestIdx >= 0 ? { score: bestScore } : {}),
          providerKind: 'rerank',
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
        let usage: DecisionUsage | undefined;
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
          else if (event.type === 'usage') {
            usage = {
              input: (usage?.input ?? 0) + event.usage.input,
              output: (usage?.output ?? 0) + event.usage.output,
              ...(event.usage.cacheRead ? { cacheRead: (usage?.cacheRead ?? 0) + event.usage.cacheRead } : {}),
              ...(event.usage.cacheWrite ? { cacheWrite: (usage?.cacheWrite ?? 0) + event.usage.cacheWrite } : {}),
            };
          }
        }
        const label = matchDecisionLabel(reply, req.candidates);
        return {
          label,
          ...(reply.trim() ? { rawLabel: reply.trim() } : {}),
          providerKind: 'chat-classifier',
          model: cfg.model,
          latencyMs: Date.now() - startMs,
          ...(usage ? { usage } : {}),
        };
      } finally {
        cleanup();
      }
    },
  };
}

export function createDedicatedDecisionProvider(
  kind: DedicatedDecisionProviderKind,
  cfg: {
    id: string;
    model: string;
    baseUrl: string;
    apiKey?: string;
    authMode?: 'api-key' | 'oauth';
    headers?: Record<string, string>;
    endpointUrl?: string;
    minScore?: number;
  },
  fetchImpl?: FetchLike,
): DecisionProvider {
  switch (kind) {
    case 'google-decision':
      return createGoogleDecisionProvider(cfg, fetchImpl);
    case 'openai-decision':
      return createOpenAiDecisionProvider(cfg, fetchImpl);
    case 'systemone-decision':
      return createSystemOneDecisionProvider(cfg, fetchImpl);
    case 'openai-moderation':
      return createOpenAiModerationProvider(cfg, fetchImpl);
    case 'rerank':
      return createRerankDecisionProvider(cfg, fetchImpl);
    default: {
      const _exhaustive: never = kind;
      throw new Error(`Unsupported dedicated decision provider kind: ${String(_exhaustive)}`);
    }
  }
}

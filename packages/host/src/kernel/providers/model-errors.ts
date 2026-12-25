/**
 * Model error classification, retry-after parsing, API key redaction,
 * bounded error body reading, context-ceiling extraction, and optional-param fallback helpers.
 *
 * Ported and trimmed from `host/runtime/model-errors.mjs` and `host/runtime/model-common.mjs`.
 */

const RATE_LIMIT_CODES = new Set(['rate_limit_error', 'rate_limit_exceeded']);

const OUTPUT_TOKEN_LIMIT_SUBJECT_RE =
  /\b(?:max_(?:output_|completion_)?tokens|output\s+tokens?|completion\s+tokens?)\b/i;

const RATE_LIMIT_OR_THROUGHPUT_RE =
  /(?:\b(?:tokens?\s+per\s+(?:minute|second|hour|day)|requests?\s+per\s+(?:minute|second|hour|day)|rate[\s_-]?limit|tpm|rpm|tpd)\b|每分钟|速率限制|限流)/i;

const RATE_LIMIT_PRIMARY_RE =
  /^(?:\s*(?:rate[\s_-]?limit|tpm|rpm|tpd|速率限制|限流)\b)|(?:rate[\s_-]?limit|tokens?\s+per\s+(?:minute|second|hour|day)|requests?\s+per\s+(?:minute|second|hour|day)|tpm|rpm|tpd)\s*(?:exceeded|reached|hit|limit)|exceed(?:s|ed)?\s+(?:the\s+)?(?:maximum\s+)?(?:tokens?\s+per\s+(?:minute|second|hour|day)|requests?\s+per\s+(?:minute|second|hour|day)|rate[\s_-]?limit|tpm|rpm|tpd)\b/i;

const COMPARISON_CONTEXT_RE =
  /(?:\d{1,3}(?:,\d{3})+|\d+)\s*(?:\+\s*(?:\d{1,3}(?:,\d{3})+|\d+)\s*)?>\s*(?:\d{1,3}(?:,\d{3})+|\d{4,9})\b/;

const EXPLICIT_INPUT_CEILING_RE =
  /(?:maximum context length|max_model_len|prompt\s+(?:is\s+)?too\s+long)/i;

function isOutputTokenLimitOnly(text: string): boolean {
  if (!OUTPUT_TOKEN_LIMIT_SUBJECT_RE.test(text)) return false;
  if (COMPARISON_CONTEXT_RE.test(text) || EXPLICIT_INPUT_CEILING_RE.test(text)) return false;
  if (/\b\d[\d,]*\s*(?:output|completion)\s+tokens?\b/i.test(text)) return true;
  return !/(?:\b(?:input|prompt|context)\b|最大上下文|上下文)/i.test(text);
}

const INPUT_TOKEN_LIMIT_MESSAGE_RE = new RegExp(
  [
    'maximum context length',
    'max_model_len',
    'input token limit',
    'prompt (?:is )?too long',
    'context (?:window|limit|length).*exceed',
    'context\\s+(?:window|length)\\s+limit',
    "exceed(?:s|ed)?\\s+(?:the\\s+)?(?:model'?s?\\s+)?context\\s+(?:window|limit|length)",
    "exceed(?:s|ed)?\\s+(?:the\\s+)?(?:maximum|model'?s?)\\s+context",
    "(?:input|prompt|context)[^\\n]*exceed(?:s|ed)?\\s+(?:the\\s+)?(?:maximum|model'?s?)\\s+(?:number\\s+of\\s+)?tokens(?!\\s+per\\s+(?:minute|second|hour|day))",
    '最大上下文',
    '上下文(?:长度|窗口)?上限',
  ].join('|'),
  'i',
);

function isRateLimitOnly(
  text: string,
  meta: { status?: number | null; code?: string } = {},
): boolean {
  if (meta.status === 429 || (meta.code && RATE_LIMIT_CODES.has(meta.code))) return true;
  if (!RATE_LIMIT_OR_THROUGHPUT_RE.test(text)) return false;
  if (RATE_LIMIT_PRIMARY_RE.test(text)) return true;
  if (COMPARISON_CONTEXT_RE.test(text) || EXPLICIT_INPUT_CEILING_RE.test(text)) return false;
  return !INPUT_TOKEN_LIMIT_MESSAGE_RE.test(text);
}

interface ContextLimitPattern {
  re: RegExp;
  isComparison: boolean;
  reserveGroup?: number;
  limitGroup?: number;
}

const CONTEXT_LIMIT_PATTERNS: ContextLimitPattern[] = [
  // Comparison forms ("... > <limit>") take precedence so a sent token count is never mistaken for the ceiling.
  {
    re: /prompt\s+(?:is\s+)?too\s+long:\s*(?:\d{1,3}(?:,\d{3})+|\d+)\s*tokens?\s*>\s*(\d{1,3}(?:,\d{3})+|\d{4,9})\s*maximum(?!\s*(?:output|completion)\s+tokens?\b)/i,
    isComparison: true,
  },
  {
    re: /exceed(?:s|ed)?\s+(?:the\s+)?(?:model'?s?\s+)?context\s+(?:limit|window|length)[^>\n]*?(?:\d{1,3}(?:,\d{3})+|\d+)\s*\+\s*(\d{1,3}(?:,\d{3})+|\d+)\s*>\s*(\d{1,3}(?:,\d{3})+|\d{4,9})\b(?!,\d)(?!\s*(?:output|completion)\s+tokens?\b)/i,
    isComparison: true,
    reserveGroup: 1,
    limitGroup: 2,
  },
  {
    re: /exceed(?:s|ed)?\s+(?:the\s+)?(?:model'?s?\s+)?context\s+(?:limit|window|length)[^>\n]*>\s*(\d{1,3}(?:,\d{3})+|\d{4,9})\b(?!,\d)(?!\s*(?:output|completion)\s+tokens?\b)/i,
    isComparison: true,
  },
  // Explicit ceiling statements that cannot be confused with prompt length.
  {
    re: /(?:maximum context length|max_model_len)\s*(?:is|of|:|=|\()\s*(\d{1,3}(?:,\d{3})+|\d{4,9})\b(?!,\d)(?!\s*(?:output|completion)\s+tokens?\b)/i,
    isComparison: false,
  },
  // Context window/limit with explicit ceiling wording.
  {
    re: /\bcontext\s+(?:window(?:\s+limit)?|length\s+limit|limit)\s*(?:(?:is|of|=)\s*|(?::\s*|\(\s*)(?:max(?:imum)?|limit)\s*(?:is|of|:|=)?\s*)(\d{1,3}(?:,\d{3})+|\d{4,9})\b(?!,\d)(?!\s*tokens?\s*>)(?!\s*(?:output|completion)\s+tokens?\b)/i,
    isComparison: false,
  },
  {
    re: /\bcontext\s+(?:window\s+|length\s+)?limit\s*\(\s*(\d{1,3}(?:,\d{3})+|\d{4,9})\b(?!,\d)(?!\s*tokens?\s*>)(?!\s*(?:output|completion)\s+tokens?\b)/i,
    isComparison: false,
  },
  {
    re: /(?<!exceed(?:s|ed)?\s+(?:the\s+)?(?:[\w'-]+\s+){0,2})\bcontext\s+(?:window(?:\s+limit)?|length\s+limit)\s*(?::\s*|\(\s*)(\d{1,3}(?:,\d{3})+|\d{4,9})\b(?!,\d)(?!\s*tokens?\s*>)(?!\s*(?:output|completion)\s+tokens?\b)/i,
    isComparison: false,
  },
  // Gemini-style input token limit messages.
  {
    re: /\b(?:input|prompt|context)\b[^\n]*exceed(?:s|ed)?\s+the\s+maximum\s+number\s+of\s+tokens\s+allowed\s*(?:\(|:\s*)\s*(\d{1,3}(?:,\d{3})+|\d{4,9})\b(?!,\d)(?!\s*(?:output|completion)\s+tokens?\b)/i,
    isComparison: false,
  },
  // Chinese ceiling statements.
  {
    re: /(?:最大上下文(?:长度)?|上下文(?:长度|窗口)?上限)\s*(?:为|是|:|：)?\s*(\d{1,3}(?:,\d{3})+|\d{4,9})\b(?!,\d)/,
    isComparison: false,
  },
];

export interface ContextLimitDetails {
  limit: number;
  reserve: number;
  isComparison: boolean;
}

export interface ErrorLike {
  status?: number | null;
  code?: string;
  param?: string;
  message?: string;
}

/** Parse HTTP `Retry-After` header (numeric seconds or HTTP-date) into milliseconds. */
export function parseRetryAfterMs(headers?: Headers | null): number | undefined {
  const value = headers?.get?.('retry-after')?.trim();
  if (!value) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(value)) {
    const milliseconds = Number(value) * 1000;
    return Number.isFinite(milliseconds) ? milliseconds : undefined;
  }
  // HTTP-date is the other Retry-After form; reject numeric-looking invalid values.
  if (!/[a-z]/i.test(value)) return undefined;
  const deadline = Date.parse(value);
  return Number.isFinite(deadline) ? Math.max(0, deadline - Date.now()) : undefined;
}

/** Redact echoed API keys (>= 8 chars) from upstream error messages. */
export function redactApiKey(message: string, apiKey?: string): string {
  if (apiKey && apiKey.length >= 8) {
    return message.split(apiKey).join('[redacted]');
  }
  return message;
}

export const DEFAULT_MAX_ERROR_BODY_BYTES = 64 * 1024;

/** Read an HTTP error body up to `maxBytes` (default 64 KiB) without buffering unbounded payloads. */
export async function readBoundedErrorBody(
  res: Response,
  maxBytes = DEFAULT_MAX_ERROR_BODY_BYTES,
): Promise<{ text: string; truncated: boolean }> {
  if (!res.body) return { text: '', truncated: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (value.byteLength > maxBytes - size) {
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      size += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  if (size === 0) return { text: '', truncated };
  const merged = new Uint8Array(size);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return { text: new TextDecoder('utf-8').decode(merged), truncated };
}

/** True when an upstream error indicates the input exceeded the model's context window. */
export function isInputTokenLimitError(error: ErrorLike): boolean {
  const status = error?.status;
  const code = typeof error?.code === 'string' ? error.code : undefined;
  const message = String(error?.message ?? '');
  if (
    code === 'context_length_exceeded' ||
    code === 'input_token_limit_exceeded' ||
    code === 'prompt_too_long'
  ) {
    return true;
  }
  if (
    status !== 400 &&
    status !== 413 &&
    status !== 422
  ) {
    return false;
  }
  if (isRateLimitOnly(message, { status, code }) || isOutputTokenLimitOnly(message)) {
    return false;
  }
  return INPUT_TOKEN_LIMIT_MESSAGE_RE.test(message);
}

/**
 * Extract the provider-reported context token ceiling, optional output reserve (`a + b > c`),
 * and whether the message used an unambiguous comparison expression.
 */
export function parseContextLimitDetailsFromError(message: string): ContextLimitDetails | undefined {
  const text = String(message ?? '');
  if (!text || isRateLimitOnly(text) || isOutputTokenLimitOnly(text)) return undefined;
  for (const entry of CONTEXT_LIMIT_PATTERNS) {
    const match = entry.re.exec(text);
    if (!match) continue;
    const rawLimit = match[entry.limitGroup ?? 1];
    if (!rawLimit) continue;
    const digits = rawLimit.replace(/,/g, '');
    if (!/^\d{4,9}$/.test(digits)) continue;
    const limit = Number(digits);
    if (!Number.isSafeInteger(limit) || limit < 1_024 || limit > 100_000_000) continue;
    let reserve = 0;
    if (entry.reserveGroup && match[entry.reserveGroup]) {
      const reserveNum = Number(match[entry.reserveGroup]!.replace(/,/g, ''));
      if (Number.isSafeInteger(reserveNum) && reserveNum >= 1 && reserveNum < limit) {
        reserve = reserveNum;
      }
    }
    return { limit, reserve, isComparison: entry.isComparison };
  }
  return undefined;
}

/** Extract the provider-reported context token ceiling from an overflow error message, if present. */
export function parseContextLimitFromError(message: string): number | undefined {
  return parseContextLimitDetailsFromError(message)?.limit;
}

/**
 * True when an upstream error indicates exhausted account/API-key quota or balance.
 * Transient 429 rate-limit messages remain retryable and return false here.
 */
export function isQuotaExhaustedError(error: ErrorLike): boolean {
  const code = typeof error?.code === 'string' ? error.code : '';
  if (code === 'API_KEY_QUOTA_EXHAUSTED' || code === 'insufficient_quota') return true;
  if (error?.status === 402 && !code) return true;
  return /(?:api[ _-]?key|account)\s+(?:quota|credit|balance)\s+(?:is\s+)?(?:exhausted|used up|depleted|exceeded)|(?:账户|账户余额|API\s*额度|额度)\s*(?:已)?\s*(?:用完|耗尽|不足)/i.test(
    String(error?.message ?? ''),
  );
}

/** True for an HTTP 400 caused by replayed reasoning / signature blocks. */
export function isReplayRejectedError(error: ErrorLike): boolean {
  // Gateways join words with underscores (native_thinking_replay_mismatch): no word boundaries.
  return (
    error?.status === 400 &&
    /signature|thinking|encrypted|reasoning/i.test(`${error.message ?? ''} ${error.code ?? ''}`)
  );
}

/**
 * Detect which optional request parameter a gateway rejected with HTTP 400.
 */
export function rejectedOptionalParam(
  error: ErrorLike,
  candidates: readonly string[],
): string | undefined {
  if (error?.status !== 400) return undefined;
  const message = String(error.message ?? '');
  const param = error.param ?? '';
  if (param) {
    return candidates.find(
      (name) => param === name || param.startsWith(`${name}.`) || param.startsWith(`${name}[`),
    );
  }
  const hasRejectionContext = /\b(?:unknown|unsupported|unrecognized|invalid|extra|unexpected|not\s+allowed|not\s+supported|disallowed|forbidden)\b/i.test(
    message,
  );
  return candidates.find((name) => {
    const escaped = name.replace(/[.[\]]/g, '\\$&');
    // Match explicitly quoted parameter names or parameter names accompanied by a rejection keyword.
    if (new RegExp(`["'\`]${escaped}["'\`]`).test(message)) return true;
    return hasRejectionContext && new RegExp(`(^|[^\\w.])${escaped}(?![\\w])`).test(message);
  });
}

/** Delete a dot-separated path from a JSON request body, pruning empty parent objects. */
export function deleteJsonPath(obj: Record<string, unknown>, dotPath: string): void {
  const keys = dotPath.split('.');
  let target: unknown = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    const k = keys[i]!;
    if (!target || typeof target !== 'object') return;
    target = (target as Record<string, unknown>)[k];
  }
  const leaf = keys[keys.length - 1];
  if (leaf && target && typeof target === 'object') {
    delete (target as Record<string, unknown>)[leaf];
  }
  if (keys.length > 1) {
    let parent: unknown = obj;
    for (let i = 0; i < keys.length - 1; i++) {
      parent =
        parent && typeof parent === 'object'
          ? (parent as Record<string, unknown>)[keys[i]!]
          : undefined;
    }
    if (parent && typeof parent === 'object' && Object.keys(parent).length === 0) {
      deleteJsonPath(obj, keys.slice(0, -1).join('.'));
    }
  }
}

/** Guard against empty or overlong (> 128 char) model-emitted function names. */
export function isValidFunctionName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128;
}

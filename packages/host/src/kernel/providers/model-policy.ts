/**
 * Model capability specs, Claude generation traits, reasoning effort clamping,
 * and context-window / compaction-threshold policies.
 *
 * Ported and trimmed from `host/runtime/model-policy.mjs`, `host/runtime/model-specs.mjs`,
 * and `claudeTraits` in `host/runtime/anthropic-messages.mjs`.
 */

export const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] as const;
export type ReasoningEffort = (typeof EFFORTS)[number];

/** An explicit effort level; `'default'` and `'auto'` mean let the model decide. */
export function explicitEffort(effort?: string): ReasoningEffort | undefined {
  if (!effort) return undefined;
  return (EFFORTS as readonly string[]).includes(effort) ? (effort as ReasoningEffort) : undefined;
}

export interface ClaudeTraits {
  known: boolean;
  family?: string;
  version?: number;
  adaptive: boolean;
  efforts: ReasoningEffort[];
  disable: 'never' | 'between_tools' | 'disabled' | 'omit';
  budget: boolean;
  maxOutput: number;
  fallbacks?: boolean;
}

/**
 * Thinking controls differ by generation: Claude 4.6 and later think adaptively and take
 * an effort level; Claude 3.7 to 4.5 take a thinking budget (Opus 4.5 also takes effort).
 */
export function claudeTraits(model: string): ClaudeTraits {
  const id = String(model).toLowerCase();
  const modern = /claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:[.-](\d{1,2}))?(?![\d.])/.exec(id);
  const old = /claude-(\d)[.-](\d)-(opus|sonnet|haiku)/.exec(id);
  const family = modern?.[1] ?? old?.[3];
  const version = modern
    ? Number(modern[2]) + Number(modern[3] ?? 0) / 10
    : old
      ? Number(old[1]) + Number(old[2]) / 10
      : Number.NaN;
  if (!family || !Number.isFinite(version)) {
    return {
      known: false,
      adaptive: true,
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      disable: 'disabled',
      budget: false,
      maxOutput: 64_000,
    };
  }
  const adaptive = version >= 4.6;
  const efforts: ReasoningEffort[] = adaptive
    ? ['low', 'medium', 'high', ...(version >= 4.7 ? (['xhigh'] as const) : []), 'max']
    : family === 'opus' && version === 4.5
      ? ['low', 'medium', 'high']
      : [];
  const disable: ClaudeTraits['disable'] =
    family === 'fable' || family === 'mythos' || (family === 'opus' && version >= 5.5)
      ? 'never'
      : family === 'sonnet' && version >= 5.5
        ? 'between_tools'
        : adaptive
          ? 'disabled'
          : 'omit';
  return {
    known: true,
    family,
    version,
    adaptive,
    efforts,
    disable,
    budget: !adaptive && version >= 3.7,
    maxOutput: adaptive ? 128_000 : family === 'opus' && version < 4.5 ? 32_000 : 64_000,
    fallbacks: /^claude-(?:opus-5-5|opus-5|fable-5-1|sonnet-5-5)$/.test(id),
  };
}

/** Closest supported Claude effort level: minimal maps to low, unsupported upper levels step down. */
export function supportedClaudeEffort(
  level: ReasoningEffort | undefined,
  efforts: readonly ReasoningEffort[],
): ReasoningEffort | undefined {
  if (!level || efforts.length === 0) return undefined;
  const order: ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];
  let index = order.indexOf(level === 'minimal' ? 'low' : level);
  while (index >= 0 && !efforts.includes(order[index]!)) index--;
  return index >= 0 ? order[index] : efforts[0];
}

/** Compute the output token reserve deducted from context capacity when calculating input budgets. */
export function outputReserveFor(
  contextWindowTokens: number,
  opts: { apiFormat?: string; model?: string; maxTokens?: number; outputReserve?: number } = {},
): number {
  if (!Number.isSafeInteger(contextWindowTokens) || contextWindowTokens < 2) return 0;
  if (typeof opts.outputReserve === 'number' && Number.isSafeInteger(opts.outputReserve) && opts.outputReserve > 0) {
    return opts.outputReserve;
  }
  if (opts.apiFormat === 'anthropic') {
    const traits = claudeTraits(opts.model ?? '');
    return typeof opts.maxTokens === 'number' && Number.isSafeInteger(opts.maxTokens) && opts.maxTokens > 0
      ? Math.min(opts.maxTokens, traits.maxOutput)
      : Math.min(64_000, traits.maxOutput);
  }
  if (typeof opts.maxTokens === 'number' && Number.isSafeInteger(opts.maxTokens) && opts.maxTokens > 0) {
    return opts.maxTokens;
  }
  return 0;
}

/** Compute a compaction threshold (75% of input budget after output reserve) for a context window. */
export function summaryThresholdFor(
  contextWindowTokens: number,
  opts: { apiFormat?: string; model?: string; maxTokens?: number; outputReserve?: number } = {},
): number {
  if (!Number.isSafeInteger(contextWindowTokens) || contextWindowTokens < 2) return 0;
  const reserve = outputReserveFor(contextWindowTokens, opts);
  let budget = contextWindowTokens;
  if (reserve > 0 && contextWindowTokens > reserve) {
    budget = contextWindowTokens - reserve;
  } else if (reserve > 0) {
    budget = Math.max(2, Math.floor(contextWindowTokens * 0.5));
    return budget < 2_000 ? Math.max(1, budget) : Math.max(1, Math.floor(budget / 1_000) * 1_000);
  }
  if (budget < 2_000) return Math.max(1, Math.floor(budget * 0.75));
  return Math.max(1, Math.floor((budget * 0.75) / 1_000) * 1_000);
}

/** Clamp an explicit reasoning effort to the closest supported level; never downgrades active effort to 'none'. */
export function clampSupportedEffort(
  effort: string | undefined,
  supportedEfforts: readonly string[] | undefined,
): string | undefined {
  if (!effort || effort === 'default' || effort === 'auto' || !Array.isArray(supportedEfforts) || supportedEfforts.length === 0) {
    return effort;
  }
  const normalized = supportedEfforts.filter((e) => e !== 'default' && e !== 'auto');
  if (normalized.length === 0) return effort;
  const candidates = effort === 'none' ? normalized : normalized.filter((level) => level !== 'none');
  if (candidates.length === 0) return 'default';
  if (candidates.includes(effort)) return effort;
  let index = (EFFORTS as readonly string[]).indexOf(effort);
  if (index < 0) return candidates[0];
  while (index >= 0) {
    const candidate = EFFORTS[index]!;
    if (candidates.includes(candidate)) return candidate;
    index--;
  }
  return candidates[0];
}

// ---------------------------------------------------------------------------
// Curated reference specs (`model-specs.mjs`)
// ---------------------------------------------------------------------------

const PROVIDER_PREFIXES = [
  'group/auto-',
  'group/',
  'auto/',
  'openrouter/',
  'codex/',
  'local/',
  'openai/',
  'anthropic/',
  'google/',
  'deepseek/',
  'deepseek-ai/',
  'x-ai/',
  'xai/',
  'meta-llama/',
  'meta/',
  'qwen/',
  'tencent/',
  'nvidia/',
  'perplexity/',
  'moonshotai/',
  'moonshot/',
  'z-ai/',
  'zhipu/',
  'zhipuai/',
  'minimax/',
  'mistralai/',
  'bytedance/',
  'volcengine/',
  'doubao/',
  'models/',
  'pro/',
  'free/',
  'bedrock/',
  'vertex/',
  'azure/',
  'accounts/fireworks/models/',
];

const ROUTING_SUFFIX_RE = /(?::(?:free|beta|extended|thinking|online|nitro|floor|exacto)|@(?:default|latest|\d{8}))+$/i;
const DATE_SNAPSHOT_RE = /(?:-20\d{2}-\d{2}-\d{2}|-20\d{6}|-latest|-preview(?:-\d{2}-\d{2})?|-exp(?:-\d{4})?)$/i;

/** Normalize a provider-prefixed or date-snapshotted model ID into a canonical lowercase identifier. */
export function normalizeModelId(raw: unknown): string {
  let id = String(raw ?? '').trim().toLowerCase();
  if (!id) return '';
  let changed = true;
  while (changed) {
    changed = false;
    const regionStripped = id.replace(/^(?:cn|us|eu|ap|sg|jp|hk|global):/, '');
    if (regionStripped !== id) {
      id = regionStripped;
      changed = true;
    }
    for (const prefix of PROVIDER_PREFIXES) {
      if (id.startsWith(prefix)) {
        id = id.slice(prefix.length);
        changed = true;
      }
    }
  }
  id = id.replace(ROUTING_SUFFIX_RE, '');
  const slash = id.lastIndexOf('/');
  if (slash >= 0) {
    const tail = id.slice(slash + 1).trim();
    if (tail) id = tail;
  }
  id = id.replace(/^(?:us|eu|ap|global)\.(?:anthropic|amazon|meta|deepseek|mistral)\./, '');
  id = id.replace(/^(?:anthropic|amazon|meta|deepseek|mistral)\./, '');
  id = id.replace(/-v\d+:\d+$/, '').replace(/:\d+$/, '');
  return id.trim();
}

function candidateIds(id: string): string[] {
  const candidates = [id];
  let current = id;
  for (let i = 0; i < 3; i++) {
    const next = current.replace(DATE_SNAPSHOT_RE, '');
    if (!next || next === current) break;
    candidates.push(next);
    current = next;
  }
  return candidates;
}

const CONTEXT_SPEC_RULES: ReadonlyArray<{ family: string; match: RegExp; tokens: number }> = [
  { family: 'claude-5+', match: /^claude-(?:opus|sonnet|haiku)-5(?:[.-]\d+)?(?:-thinking)?$/, tokens: 1_000_000 },
  { family: 'claude-5+', match: /^claude-5(?:[.-]\d+)?-(?:opus|sonnet|haiku)(?:-thinking)?$/, tokens: 1_000_000 },
  { family: 'claude-4.6+', match: /^claude-(?:opus|sonnet)-4[.-][6-9](?:-thinking)?$/, tokens: 1_000_000 },
  { family: 'claude-4.6+', match: /^claude-4[.-][6-9]-(?:opus|sonnet)(?:-thinking)?$/, tokens: 1_000_000 },
  { family: 'claude-4', match: /^claude-(?:opus|sonnet|haiku)-4(?:[.-][015])?(?:-thinking)?$/, tokens: 200_000 },
  { family: 'claude-4', match: /^claude-4(?:[.-][015])?-(?:opus|sonnet|haiku)(?:-thinking)?$/, tokens: 200_000 },
  { family: 'claude-3.x', match: /^claude-3(?:[.-][57])?-(?:opus|sonnet|haiku)(?:-thinking)?$/, tokens: 200_000 },
  { family: 'gpt-5.4-mini', match: /^gpt-5\.[4-9]-(?:mini|nano)(?:-(?:high|medium|low|thinking))?$/, tokens: 400_000 },
  { family: 'gpt-5.4+', match: /^gpt-5\.[4-9](?:-(?:pro|codex|codex-mini|codex-max|thinking|luna|high|fast))?$/, tokens: 1_050_000 },
  { family: 'gpt-6+', match: /^gpt-6(?:\.\d+)?(?:-(?:pro|codex|codex-mini|codex-max|thinking|luna|astra|sol|mini|nano|high|fast))?$/, tokens: 1_000_000 },
  { family: 'gpt-5-chat', match: /^gpt-5(?:\.[123])?-chat$/, tokens: 128_000 },
  { family: 'gpt-5', match: /^gpt-5(?:\.[123])?(?:-(?:mini|nano|pro|codex|codex-mini|codex-max))?$/, tokens: 400_000 },
  { family: 'gpt-4.1', match: /^gpt-4\.1(?:-(?:mini|nano))?$/, tokens: 1_047_576 },
  { family: 'openai-o-series', match: /^o1-(?:preview|mini)$/, tokens: 128_000 },
  { family: 'openai-o-series', match: /^o(?:1|3|4)(?:-(?:mini|pro|mini-high|deep-research))?$/, tokens: 200_000 },
  { family: 'codex-mini', match: /^codex-mini$/, tokens: 200_000 },
  { family: 'gpt-4o', match: /^(?:chatgpt-)?gpt-4o(?:-(?:mini|audio|realtime|search))?$/, tokens: 128_000 },
  { family: 'gpt-4-turbo', match: /^gpt-4-turbo$/, tokens: 128_000 },
  { family: 'gpt-4-32k', match: /^gpt-4-32k$/, tokens: 32_768 },
  { family: 'gpt-4', match: /^gpt-4$/, tokens: 8_192 },
  { family: 'gpt-oss', match: /^gpt-oss-(?:20b|120b)$/, tokens: 131_072 },
  { family: 'gemini-1.5-pro', match: /^gemini-1\.5-pro(?:-\d{3})?$/, tokens: 2_097_152 },
  { family: 'gemini-1.5-flash', match: /^gemini-1\.5-flash(?:-8b)?(?:-\d{3})?$/, tokens: 1_048_576 },
  { family: 'gemini-2.0-thinking-exp', match: /^gemini-2\.0-flash-thinking(?:-exp(?:-\d{4})?)?$/, tokens: 32_768 },
  { family: 'gemini-2.x', match: /^gemini-2\.0-(?:pro|flash|flash-lite)(?:-\d{3})?$/, tokens: 1_048_576 },
  { family: 'gemini-2.x', match: /^gemini-2\.5-(?:pro|flash|flash-lite)(?:-thinking)?(?:-\d{3})?$/, tokens: 1_048_576 },
  { family: 'gemini-3.x+', match: /^gemini-(?:3|4)(?:\.\d+)?-(?:pro|flash|flash-lite|ultra|argon)(?:-(?:thinking|lite|\d{3}))?$/, tokens: 1_048_576 },
  { family: 'deepseek-v4+', match: /^deepseek-v4(?:[.-]\d+)?(?:-(?:flash|pro|chat|reasoner|coder|thinking|base|terminus|speciale)(?:-(?:thinking|reasoner|chat))?)?$/, tokens: 1_048_576 },
  { family: 'deepseek', match: /^deepseek-(?:chat|reasoner|coder)$/, tokens: 128_000 },
  { family: 'deepseek-v3', match: /^deepseek-v3(?:\.[12])?(?:-(?:base|chat|terminus|speciale|exp))?$/, tokens: 128_000 },
  { family: 'deepseek-r1', match: /^deepseek-r1(?:-0528|-zero|-distill-[a-z0-9.-]+)?$/, tokens: 128_000 },
  { family: 'grok-4.2+', match: /^grok-4\.[2-9](?:-(?:fast|heavy|mini|thinking|reasoning|non-reasoning|code))?$/, tokens: 500_000 },
  { family: 'grok-4-fast', match: /^grok-4(?:[.-]1)?-fast(?:-reasoning|-non-reasoning)?$/, tokens: 2_000_000 },
  { family: 'grok-4', match: /^grok-4(?:-0709|-heavy)?$/, tokens: 256_000 },
  { family: 'grok-code-fast', match: /^grok-code-fast(?:-\d+)?$/, tokens: 256_000 },
  { family: 'grok-3', match: /^grok-3(?:-(?:mini|fast|mini-fast))?$/, tokens: 131_072 },
  { family: 'grok-2-vision', match: /^grok-2-vision(?:-\d{4})?$/, tokens: 32_768 },
  { family: 'grok-2', match: /^grok-2(?:-1212)?$/, tokens: 131_072 },
  { family: 'qwen4', match: /^qwen-?4(?:-(?:35b|32b|plus|turbo|max|coder|thinking|instruct))?$/, tokens: 262_144 },
  { family: 'qwen-long', match: /^qwen-(?:long|turbo|plus)$/, tokens: 1_000_000 },
  { family: 'qwen3-coder-plus', match: /^qwen3-coder-(?:plus|flash)$/, tokens: 1_000_000 },
  { family: 'qwen3-coder-480b', match: /^qwen3-coder-480b(?:-a35b)?(?:-instruct)?$/, tokens: 262_144 },
  { family: 'qwen3-32k', match: /^qwen3-(?:32b|14b|8b|4b)(?:-(?:instruct|thinking|fp8|awq))?$/, tokens: 32_768 },
  { family: 'qwen3', match: /^qwen3-(?:max|plus|turbo|235b|30b)(?:-(?:a22b|a3b|instruct|thinking|2507))?$/, tokens: 131_072 },
  { family: 'qwen2.5', match: /^qwen-?2\.5(?:-(?:coder|vl|max|plus|turbo|72b|32b|14b|7b)(?:-(?:instruct|awq|gptq))?)?$/, tokens: 131_072 },
  { family: 'qwen-max', match: /^qwen-max$/, tokens: 32_768 },
  { family: 'qwq', match: /^qwq-(?:32b|plus)$/, tokens: 131_072 },
  { family: 'kimi-k2-256k', match: /^kimi-k2(?:\.5|-0905|-thinking(?:-turbo)?|-turbo)$/, tokens: 262_144 },
  { family: 'kimi-k2', match: /^kimi-k2(?:-0711|-instruct)?$/, tokens: 131_072 },
  { family: 'moonshot-v1', match: /^moonshot-v1-128k$/, tokens: 131_072 },
  { family: 'moonshot-v1', match: /^moonshot-v1-32k$/, tokens: 32_768 },
  { family: 'moonshot-v1', match: /^moonshot-v1-8k$/, tokens: 8_192 },
  { family: 'glm-5.1+', match: /^glm-5\.[1-9](?:-(?:air|flash|flashx|plus|v|thinking|pro))?$/, tokens: 1_000_000 },
  { family: 'glm-4.6+', match: /^glm-(?:4\.[67]|5)(?:-(?:air|flash|flashx|plus|v|thinking))?$/, tokens: 200_000 },
  { family: 'glm-4.5', match: /^glm-4\.5(?:-(?:air|flash|x|v))?$/, tokens: 128_000 },
  { family: 'glm-4-long', match: /^glm-4-long$/, tokens: 1_000_000 },
  { family: 'glm-4-airx', match: /^glm-4-airx$/, tokens: 8_192 },
  { family: 'glm-4', match: /^glm-4(?:-(?:plus|air|flash|flashx|0520))?$/, tokens: 128_000 },
  { family: 'minimax-m1', match: /^minimax-m1(?:-40k|-80k)?$/, tokens: 1_000_000 },
  { family: 'minimax-m2', match: /^minimax-(?:m2(?:\.[15])?(?:-highspeed)?|text-01)$/, tokens: 204_800 },
  { family: 'doubao-seed-1.6', match: /^doubao-seed-1[.-]6(?:-(?:thinking|flash|vision))?$/, tokens: 256_000 },
  { family: 'doubao-1.5-256k', match: /^doubao-1[.-]5-(?:pro|lite|thinking-pro)-256k$/, tokens: 256_000 },
  { family: 'doubao-1.5-32k', match: /^doubao-1[.-]5-(?:pro|lite|thinking-pro)-32k$/, tokens: 32_768 },
  { family: 'doubao-1.5-thinking-pro', match: /^doubao-1[.-]5-thinking-pro$/, tokens: 128_000 },
  { family: 'llama-4', match: /^llama-4-(?:scout|maverick)(?:-(?:17b|16e|128e|instruct))+$/, tokens: 256_000 },
  { family: 'llama-4', match: /^llama-4-(?:scout|maverick)$/, tokens: 256_000 },
  { family: 'llama-3.x', match: /^llama-3\.[123]-[a-z0-9.-]+$/, tokens: 131_072 },
  { family: 'codestral-2405', match: /^codestral-2405$/, tokens: 32_768 },
  { family: 'codestral', match: /^codestral(?:-25\d{2}|-latest)?$/, tokens: 256_000 },
  { family: 'mistral-small-32k', match: /^mistral-small-(?:2402|2409|2501)$/, tokens: 32_768 },
  { family: 'mistral', match: /^(?:mistral-(?:large|medium|small)|pixtral-(?:large|12b))(?:-v\d+|-\d{4})?$/, tokens: 128_000 },
];

/** Look up a documented reference context window for a well-known model ID. */
export function referenceContextWindow(model: string): { contextWindowTokens: number; family: string } | null {
  const normalized = normalizeModelId(model);
  if (!normalized) return null;
  for (const candidate of candidateIds(normalized)) {
    for (const rule of CONTEXT_SPEC_RULES) {
      if (rule.match.test(candidate)) {
        return { contextWindowTokens: rule.tokens, family: rule.family };
      }
    }
  }
  return null;
}

/** Parse a positive safe integer token count (>= 1024) from an API catalog field. */
export function parseReportedCapacity(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 1_024 && value <= 100_000_000 ? value : undefined;
  }
  if (typeof value === 'string') {
    const cleaned = value.trim();
    if (/^\d{4,9}$/.test(cleaned)) {
      const parsed = Number(cleaned);
      return Number.isSafeInteger(parsed) && parsed >= 1_024 && parsed <= 100_000_000 ? parsed : undefined;
    }
  }
  return undefined;
}

function asRec(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

/** Extract a provider-reported context window across OpenAI, OpenRouter, Anthropic, Gemini, vLLM, and LiteLLM /models schemas. */
export function extractProviderContextWindow(item: unknown): number | undefined {
  const obj = asRec(item);
  if (!obj) return undefined;
  const topProvider = asRec(obj.top_provider);
  const limits = asRec(obj.limits);
  const capabilities = asRec(obj.capabilities);
  const capLimits = asRec(capabilities?.limits);
  const architecture = asRec(obj.architecture);
  const modelInfo = asRec(obj.model_info);

  const candidates = [
    obj.context_window,
    obj.max_context_window,
    obj.max_input_tokens,
    obj.context_length,
    topProvider?.context_length,
    obj.max_context_length,
    obj.max_context_tokens,
    obj.max_model_len,
    obj.input_token_limit,
    obj.inputTokenLimit,
    obj.contextWindow,
    obj.maxContextWindow,
    obj.contextLength,
    obj.maxInputTokens,
    limits?.context,
    limits?.max_context_window,
    limits?.max_context_window_tokens,
    limits?.max_prompt_tokens,
    limits?.input_tokens,
    capLimits?.max_context_window_tokens,
    capabilities?.context_window,
    capabilities?.context_length,
    architecture?.context_length,
    modelInfo?.context_length,
  ];
  for (const raw of candidates) {
    const parsed = parseReportedCapacity(raw);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

/** Extract supported reasoning effort strings from standard or Codex-manifest /models entries. */
export function extractProviderEfforts(item: unknown): string[] | undefined {
  const obj = asRec(item);
  if (!obj) return undefined;
  const reasoning = asRec(obj.reasoning);
  const reasoningEffort = asRec(obj.reasoning_effort);
  const capabilities = asRec(obj.capabilities);

  const raw =
    obj.supported_reasoning_efforts ??
    obj.supported_efforts ??
    obj.supported_reasoning_levels ??
    obj.reasoning_efforts ??
    reasoning?.efforts ??
    reasoningEffort?.values ??
    capabilities?.supported_reasoning_efforts ??
    capabilities?.reasoning_efforts;
  if (!Array.isArray(raw)) return undefined;
  const values = raw
    .map((entry) => {
      if (typeof entry === 'string') return entry.trim().toLowerCase();
      const rec = asRec(entry);
      return typeof rec?.effort === 'string' ? rec.effort.trim().toLowerCase() : '';
    })
    .filter(Boolean);
  return values.length > 0 ? values : undefined;
}

/** Reference reasoning effort levels for well-known model families. */
export function effortLevels(model: string): ReasoningEffort[] {
  const id = normalizeModelId(model) || String(model).toLowerCase();
  if (/deepseek-v4/.test(id)) return ['none', 'low', 'high', 'max'];
  if (/^claude-/.test(id)) {
    const traits = claudeTraits(id);
    if (!traits.known) return [];
    return [
      ...(traits.disable === 'never' ? [] : (['none'] as const)),
      ...traits.efforts,
      ...(traits.budget && traits.efforts.length === 0 ? (['low', 'medium', 'high'] as const) : []),
    ];
  }
  if (/^o[134](?:-|$)/.test(id)) return ['low', 'medium', 'high'];
  if (/^gpt-6\.3(?:-|$)/.test(id)) return ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];
  if (/^gpt-6(?:\.\d+)?(?:-|$)/.test(id)) return ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
  if (/^gpt-5\.[6-9](?:-|$)/.test(id)) return ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
  if (/^gpt-5(?:-mini|-nano)?$/.test(id)) return ['minimal', 'low', 'medium', 'high'];
  if (/^gpt-5\.1/.test(id)) return ['none', 'low', 'medium', 'high'];
  if (/^gpt-5\.[2-5]/.test(id)) return ['none', 'low', 'medium', 'high', 'xhigh'];
  if (/^gemini-2\.5-pro(?:-|$)/.test(id)) return ['low', 'medium', 'high'];
  if (/^gemini-2\.5-flash(?:-|$)/.test(id)) return ['none', 'low', 'medium', 'high'];
  if (/^gemini-[34](?:\.\d+)?(?:-|$)/.test(id)) return ['minimal', 'low', 'medium', 'high'];
  if (/^(?:qwen-?[34]|qwq)(?:-|$)/.test(id)) return ['none', 'low', 'medium', 'high'];
  if (/^grok-4/.test(id)) return ['minimal', 'low', 'medium', 'high', 'xhigh'];
  return [];
}

/** Recommended compaction settings for a model: provider-reported first, then curated reference spec. */
export function catalogContextPolicy(
  model: string,
  reportedCapacity?: unknown,
): {
  contextWindowTokens: number;
  summaryThresholdTokens: number;
  contextSource: 'provider' | 'reference' | 'unknown';
  matchedFamily?: string;
} {
  const capacity = parseReportedCapacity(reportedCapacity);
  if (capacity) {
    return {
      contextWindowTokens: capacity,
      summaryThresholdTokens: summaryThresholdFor(capacity),
      contextSource: 'provider',
    };
  }
  const ref = referenceContextWindow(model);
  if (ref) {
    return {
      contextWindowTokens: ref.contextWindowTokens,
      summaryThresholdTokens: summaryThresholdFor(ref.contextWindowTokens),
      contextSource: 'reference',
      matchedFamily: ref.family,
    };
  }
  return { contextWindowTokens: 0, summaryThresholdTokens: 0, contextSource: 'unknown' };
}

/** Resolve both thinking efforts and context-window specs for one model ID. */
export function resolveModelCapabilities(
  model: string,
  opts: { reportedEfforts?: readonly string[]; reportedCapacity?: unknown } = {},
) {
  const levels = Array.isArray(opts.reportedEfforts)
    ? EFFORTS.filter((level) => opts.reportedEfforts!.includes(level))
    : null;
  const fallbackEfforts = effortLevels(model);
  return {
    id: String(model ?? '').trim(),
    efforts: levels ?? fallbackEfforts,
    source: levels ? ('provider' as const) : fallbackEfforts.length > 0 ? ('reference' as const) : ('manual' as const),
    ...catalogContextPolicy(model, opts.reportedCapacity),
  };
}

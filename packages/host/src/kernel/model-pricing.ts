/**
 * Model reference catalog & default pricing service inspired by yetone/magpie.
 *
 * Sources (priority high -> low):
 *   1. User custom override (profile.pricing with source === 'custom', or provider.modelPricing[model])
 *   2. Upstream provider live catalog pricing (e.g. OpenRouter $/token -> $/1M)
 *   3. Cached https://models.dev/api.json catalog (Magpie's canonical pricing & limit source)
 *   4. Built-in curated fallback table (works instantly offline)
 *   5. Free model fast-path (:free / openrouter/free / local/ / demo/) -> $0
 *
 * Units: USD per 1 Million tokens ($ / 1M tokens), matching models.dev and host-core's rowCost().
 */

import fs from 'node:fs';
import path from 'node:path';
import type {
  ModelPricingPerMillion,
  ModelProvider,
  ModelRoutingConfig,
  SyncedModelEntry,
} from '@rokbot/protocol';
import { referenceContextWindow } from './providers/model-policy.js';

export const MODELS_DEV_API_URL = 'https://models.dev/api.json';
export const MODELS_DEV_CACHE_FILE = 'models-dev-catalog.json';
export const USAGE_PRICES_FILE = 'usage-prices.json';
export const MODELS_DEV_DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

export interface ModelRefSpec {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
  contextWindowTokens?: number;
  maxOutputTokens?: number;
  inputModalities?: string[];
  source?: 'models.dev' | 'builtin';
}

export interface CompactModelsDevCache {
  version: 1;
  fetchedAtMs: number;
  providerCount: number;
  modelCount: number;
  entries: Record<string, ModelRefSpec>;
}

export interface ModelsDevCatalogMeta {
  fetchedAtMs: number;
  providerCount: number;
  modelCount: number;
  builtinCount: number;
  cacheReady: boolean;
  sourceUrl: string;
}

export interface UsagePriceEntry {
  input: number;
  output: number;
  cached?: number;
  cacheWrite?: number;
  reasoning?: number;
  currency?: 'USD' | 'CNY';
  source?: string;
}

const AGGREGATOR_PREFIXES = [
  'group/auto-',
  'group/',
  'auto/',
  'openrouter/',
  'codex/',
  'local/',
  'free/',
  'pro/',
  'models/',
  'openai/',
  'anthropic/',
  'google/',
  'deepseek/',
  'deepseek-ai/',
  'x-ai/',
  'xai/',
  'qwen/',
  'moonshotai/',
  'moonshot/',
  'z-ai/',
  'zhipu/',
  'zhipuai/',
  'minimax/',
  'mistralai/',
  'meta-llama/',
  'meta/',
  'bytedance/',
  'volcengine/',
  'doubao/',
  'nvidia/',
  'perplexity/',
  'tencent/',
  'bedrock/',
  'vertex/',
  'azure/',
  'accounts/fireworks/models/',
];

const ROUTING_SUFFIX_RE =
  /(?::(?:free|beta|extended|thinking|online|nitro|floor|exacto|batch)|@(?:default|latest|\d{8}))+$/i;
const DATE_SNAPSHOT_RE =
  /(?:-20\d{2}-\d{2}-\d{2}|-20\d{6}|-latest|-preview(?:-\d{2}-\d{2})?|-exp(?:-\d{4})?)$/i;

const OFFICIAL_PROVIDER_PRIORITY: Record<string, number> = {
  openai: 100,
  anthropic: 100,
  google: 100,
  deepseek: 100,
  xai: 100,
  alibaba: 95,
  'alibaba-cn': 94,
  moonshotai: 95,
  zhipuai: 95,
  'zhipuai-coding-plan': 90,
  minimax: 95,
  mistral: 95,
  meta: 95,
  cohere: 95,
  openrouter: 50,
};

/**
 * Curated offline fallback table in USD per 1M tokens (aligned with models.dev).
 * All keys must be lowercase canonical IDs.
 */
export const BUILTIN_MODEL_SPECS: Readonly<Record<string, ModelRefSpec>> = {
  // OpenAI GPT-4o / 4.1
  'gpt-4o': { input: 2.5, output: 10, cacheRead: 1.25, contextWindowTokens: 128_000, maxOutputTokens: 16_384, source: 'builtin' },
  'gpt-4o-mini': { input: 0.15, output: 0.6, cacheRead: 0.075, contextWindowTokens: 128_000, maxOutputTokens: 16_384, source: 'builtin' },
  'gpt-4-turbo': { input: 10, output: 30, contextWindowTokens: 128_000, maxOutputTokens: 4_096, source: 'builtin' },
  'gpt-4.1': { input: 2, output: 8, cacheRead: 0.5, contextWindowTokens: 1_047_576, maxOutputTokens: 32_768, source: 'builtin' },
  'gpt-4.1-mini': { input: 0.4, output: 1.6, cacheRead: 0.1, contextWindowTokens: 1_047_576, maxOutputTokens: 32_768, source: 'builtin' },
  'gpt-4.1-nano': { input: 0.1, output: 0.4, cacheRead: 0.025, contextWindowTokens: 1_047_576, maxOutputTokens: 32_768, source: 'builtin' },

  // OpenAI GPT-5 / 5.x / 6.x
  'gpt-5-chat': { contextWindowTokens: 128_000, source: 'builtin' },
  'gpt-5.1-chat': { contextWindowTokens: 128_000, source: 'builtin' },
  'gpt-5.2-chat': { contextWindowTokens: 128_000, source: 'builtin' },
  'gpt-5.3-chat': { contextWindowTokens: 128_000, source: 'builtin' },
  'gpt-5': { input: 1.25, output: 10, cacheRead: 0.125, contextWindowTokens: 400_000, maxOutputTokens: 128_000, source: 'builtin' },
  'gpt-5-mini': { input: 0.25, output: 2, cacheRead: 0.025, contextWindowTokens: 400_000, maxOutputTokens: 128_000, source: 'builtin' },
  'gpt-5-nano': { input: 0.05, output: 0.4, cacheRead: 0.005, contextWindowTokens: 400_000, maxOutputTokens: 128_000, source: 'builtin' },
  'gpt-5.1': { input: 1.25, output: 10, cacheRead: 0.125, contextWindowTokens: 400_000, maxOutputTokens: 128_000, source: 'builtin' },
  'gpt-5.2': { input: 1.75, output: 14, cacheRead: 0.175, contextWindowTokens: 400_000, maxOutputTokens: 128_000, source: 'builtin' },
  'gpt-5.3': { input: 1.75, output: 14, cacheRead: 0.175, contextWindowTokens: 400_000, maxOutputTokens: 128_000, source: 'builtin' },
  'gpt-5.4': { input: 2.5, output: 15, cacheRead: 0.25, contextWindowTokens: 1_050_000, maxOutputTokens: 128_000, source: 'builtin' },
  'gpt-5.4-mini': { input: 0.75, output: 4.5, cacheRead: 0.075, contextWindowTokens: 400_000, maxOutputTokens: 128_000, source: 'builtin' },
  'gpt-5.4-nano': { input: 0.2, output: 1.25, cacheRead: 0.02, contextWindowTokens: 400_000, maxOutputTokens: 128_000, source: 'builtin' },
  'gpt-5.4-pro': { input: 30, output: 180, contextWindowTokens: 1_050_000, maxOutputTokens: 128_000, source: 'builtin' },
  'gpt-5.6': { input: 2.5, output: 15, cacheRead: 0.25, contextWindowTokens: 1_000_000, maxOutputTokens: 128_000, source: 'builtin' },
  'gpt-5.6-luna': { input: 2.5, output: 15, cacheRead: 0.25, contextWindowTokens: 1_000_000, maxOutputTokens: 128_000, source: 'builtin' },
  'gpt-6': { input: 2.5, output: 15, cacheRead: 0.25, contextWindowTokens: 1_000_000, maxOutputTokens: 128_000, source: 'builtin' },
  'gpt-6-luna': { input: 2.5, output: 15, cacheRead: 0.25, contextWindowTokens: 1_000_000, maxOutputTokens: 128_000, source: 'builtin' },
  'gpt-6.3-astra': { input: 2.5, output: 15, cacheRead: 0.25, contextWindowTokens: 1_000_000, maxOutputTokens: 128_000, source: 'builtin' },

  // OpenAI o-series & Codex
  o1: { input: 15, output: 60, cacheRead: 7.5, contextWindowTokens: 200_000, maxOutputTokens: 100_000, source: 'builtin' },
  'o1-mini': { input: 1.1, output: 4.4, cacheRead: 0.55, contextWindowTokens: 128_000, maxOutputTokens: 65_536, source: 'builtin' },
  o3: { input: 2, output: 8, cacheRead: 0.5, contextWindowTokens: 200_000, maxOutputTokens: 100_000, source: 'builtin' },
  'o3-mini': { input: 1.1, output: 4.4, cacheRead: 0.55, contextWindowTokens: 200_000, maxOutputTokens: 100_000, source: 'builtin' },
  'o3-pro': { input: 20, output: 80, contextWindowTokens: 200_000, maxOutputTokens: 100_000, source: 'builtin' },
  'o4-mini': { input: 1.1, output: 4.4, cacheRead: 0.275, contextWindowTokens: 200_000, maxOutputTokens: 100_000, source: 'builtin' },
  'codex-mini': { input: 1.5, output: 6, cacheRead: 0.375, contextWindowTokens: 200_000, maxOutputTokens: 100_000, source: 'builtin' },

  // Anthropic Claude 3.x / 4.x / 5.x
  'claude-3.5-sonnet': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, contextWindowTokens: 200_000, maxOutputTokens: 8_192, source: 'builtin' },
  'claude-3.5-haiku': { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1, contextWindowTokens: 200_000, maxOutputTokens: 8_192, source: 'builtin' },
  'claude-3.7-sonnet': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, contextWindowTokens: 200_000, maxOutputTokens: 64_000, source: 'builtin' },
  'claude-sonnet-4': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, contextWindowTokens: 200_000, maxOutputTokens: 64_000, source: 'builtin' },
  'claude-opus-4': { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75, contextWindowTokens: 200_000, maxOutputTokens: 32_000, source: 'builtin' },
  'claude-haiku-4': { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1, contextWindowTokens: 200_000, maxOutputTokens: 32_000, source: 'builtin' },
  'claude-sonnet-4.5': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, contextWindowTokens: 200_000, maxOutputTokens: 64_000, source: 'builtin' },
  'claude-opus-4.5': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25, contextWindowTokens: 200_000, maxOutputTokens: 64_000, source: 'builtin' },
  'claude-haiku-4.5': { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25, contextWindowTokens: 200_000, maxOutputTokens: 64_000, source: 'builtin' },
  'claude-sonnet-4.6': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, contextWindowTokens: 1_000_000, maxOutputTokens: 64_000, source: 'builtin' },
  'claude-opus-4.6': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25, contextWindowTokens: 1_000_000, maxOutputTokens: 128_000, source: 'builtin' },
  'claude-opus-4.7': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25, contextWindowTokens: 1_000_000, maxOutputTokens: 128_000, source: 'builtin' },
  'claude-sonnet-5': { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5, reasoning: 0.6, contextWindowTokens: 1_000_000, maxOutputTokens: 128_000, source: 'builtin' },
  'claude-opus-5': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25, contextWindowTokens: 1_000_000, maxOutputTokens: 128_000, source: 'builtin' },
  'claude-haiku-5': { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1, contextWindowTokens: 1_000_000, maxOutputTokens: 64_000, source: 'builtin' },
  'claude-sonnet-5.5': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, contextWindowTokens: 1_000_000, maxOutputTokens: 128_000, source: 'builtin' },
  'claude-opus-5.5': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25, contextWindowTokens: 1_000_000, maxOutputTokens: 128_000, source: 'builtin' },
  'claude-haiku-5.5': { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25, contextWindowTokens: 1_000_000, maxOutputTokens: 64_000, source: 'builtin' },
  'claude-sonnet-5.6': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, contextWindowTokens: 1_000_000, maxOutputTokens: 128_000, source: 'builtin' },
  'claude-opus-5.6': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25, contextWindowTokens: 1_000_000, maxOutputTokens: 128_000, source: 'builtin' },

  // Google Gemini
  'gemini-2.0-flash-thinking': { contextWindowTokens: 32_768, source: 'builtin' },
  'gemini-2.0-flash-thinking-exp': { contextWindowTokens: 32_768, source: 'builtin' },
  'gemini-2.0-flash': { input: 0.1, output: 0.4, cacheRead: 0.025, contextWindowTokens: 1_048_576, maxOutputTokens: 8_192, source: 'builtin' },
  'gemini-2.0-flash-lite': { input: 0.075, output: 0.3, contextWindowTokens: 1_048_576, maxOutputTokens: 8_192, source: 'builtin' },
  'gemini-2.5-pro': { input: 1.25, output: 10, cacheRead: 0.3125, contextWindowTokens: 1_048_576, maxOutputTokens: 65_536, source: 'builtin' },
  'gemini-2.5-flash': { input: 0.3, output: 2.5, cacheRead: 0.075, contextWindowTokens: 1_048_576, maxOutputTokens: 65_536, source: 'builtin' },
  'gemini-2.5-flash-lite': { input: 0.1, output: 0.4, cacheRead: 0.025, contextWindowTokens: 1_048_576, maxOutputTokens: 65_536, source: 'builtin' },
  'gemini-3-pro': { input: 2, output: 12, cacheRead: 0.2, contextWindowTokens: 1_048_576, maxOutputTokens: 65_536, source: 'builtin' },
  'gemini-3-flash': { input: 0.5, output: 3, cacheRead: 0.05, contextWindowTokens: 1_048_576, maxOutputTokens: 65_536, source: 'builtin' },
  'gemini-3.1-pro': { input: 2, output: 12, cacheRead: 0.2, contextWindowTokens: 1_048_576, maxOutputTokens: 65_536, source: 'builtin' },
  'gemini-3.1-flash-lite': { input: 0.25, output: 1.5, cacheRead: 0.025, contextWindowTokens: 1_048_576, maxOutputTokens: 65_536, source: 'builtin' },
  'gemini-3.5-flash': { input: 0.5, output: 3, cacheRead: 0.05, contextWindowTokens: 1_048_576, maxOutputTokens: 65_536, source: 'builtin' },

  // DeepSeek
  'deepseek-chat': { input: 0.27, output: 1.1, cacheRead: 0.07, contextWindowTokens: 128_000, maxOutputTokens: 8_192, source: 'builtin' },
  'deepseek-reasoner': { input: 0.55, output: 2.19, cacheRead: 0.14, contextWindowTokens: 128_000, maxOutputTokens: 64_000, source: 'builtin' },
  'deepseek-v3': { input: 0.27, output: 1.1, cacheRead: 0.07, contextWindowTokens: 128_000, maxOutputTokens: 8_192, source: 'builtin' },
  'deepseek-v3.1': { input: 0.27, output: 1.1, cacheRead: 0.07, contextWindowTokens: 128_000, maxOutputTokens: 32_768, source: 'builtin' },
  'deepseek-v3.2': { input: 0.28, output: 0.42, cacheRead: 0.028, contextWindowTokens: 128_000, maxOutputTokens: 64_000, source: 'builtin' },
  'deepseek-r1': { input: 0.55, output: 2.19, cacheRead: 0.14, contextWindowTokens: 128_000, maxOutputTokens: 64_000, source: 'builtin' },
  'deepseek-v4': { input: 0.28, output: 0.42, cacheRead: 0.028, contextWindowTokens: 1_048_576, maxOutputTokens: 65_536, source: 'builtin' },
  'deepseek-v4-flash': { input: 0.14, output: 0.28, cacheRead: 0.014, contextWindowTokens: 1_048_576, maxOutputTokens: 65_536, source: 'builtin' },
  'deepseek-v4.1': { input: 0.28, output: 0.42, cacheRead: 0.028, contextWindowTokens: 1_048_576, maxOutputTokens: 65_536, source: 'builtin' },
  'deepseek-v4.1-flash': { input: 0.14, output: 0.28, cacheRead: 0.014, contextWindowTokens: 1_048_576, maxOutputTokens: 65_536, source: 'builtin' },
  'deepseek-v4-pro': { input: 0.55, output: 2.19, cacheRead: 0.14, contextWindowTokens: 1_048_576, maxOutputTokens: 65_536, source: 'builtin' },

  // xAI Grok
  'grok-3': { input: 3, output: 15, cacheRead: 0.75, contextWindowTokens: 131_072, maxOutputTokens: 32_768, source: 'builtin' },
  'grok-3-mini': { input: 0.3, output: 0.5, cacheRead: 0.075, contextWindowTokens: 131_072, maxOutputTokens: 32_768, source: 'builtin' },
  'grok-4': { input: 3, output: 15, cacheRead: 0.75, contextWindowTokens: 256_000, maxOutputTokens: 64_000, source: 'builtin' },
  'grok-4-fast': { input: 0.2, output: 0.5, cacheRead: 0.05, contextWindowTokens: 2_000_000, maxOutputTokens: 64_000, source: 'builtin' },
  'grok-4.1-fast': { input: 0.2, output: 0.5, cacheRead: 0.05, contextWindowTokens: 2_000_000, maxOutputTokens: 64_000, source: 'builtin' },
  'grok-4.7': { input: 2, output: 10, cacheRead: 0.2, contextWindowTokens: 500_000, maxOutputTokens: 64_000, source: 'builtin' },
  'grok-code-fast': { input: 0.2, output: 1.5, cacheRead: 0.02, contextWindowTokens: 256_000, maxOutputTokens: 64_000, source: 'builtin' },

  // Alibaba Qwen
  'qwen-plus': { input: 0.4, output: 1.2, contextWindowTokens: 1_000_000, maxOutputTokens: 32_768, source: 'builtin' },
  'qwen-turbo': { input: 0.05, output: 0.2, contextWindowTokens: 1_000_000, maxOutputTokens: 16_384, source: 'builtin' },
  'qwen-max': { input: 1.6, output: 6.4, contextWindowTokens: 131_072, maxOutputTokens: 32_768, source: 'builtin' },
  'qwen-long': { input: 0.07, output: 0.28, contextWindowTokens: 1_000_000, maxOutputTokens: 32_768, source: 'builtin' },
  'qwen3-max': { input: 1.2, output: 6, contextWindowTokens: 262_144, maxOutputTokens: 65_536, source: 'builtin' },
  'qwen3-coder-plus': { input: 1, output: 5, cacheRead: 0.2, contextWindowTokens: 1_000_000, maxOutputTokens: 65_536, source: 'builtin' },
  'qwen3-235b': { input: 0.22, output: 0.88, contextWindowTokens: 131_072, maxOutputTokens: 32_768, source: 'builtin' },
  'qwen4-35b': { input: 0.15, output: 0.6, contextWindowTokens: 262_144, maxOutputTokens: 65_536, source: 'builtin' },

  // Moonshot Kimi / Zhipu GLM / MiniMax / Meta / Mistral
  'kimi-k2': { input: 0.6, output: 2.5, cacheRead: 0.15, contextWindowTokens: 131_072, maxOutputTokens: 32_768, source: 'builtin' },
  'kimi-k2.5': { input: 0.6, output: 3, cacheRead: 0.15, contextWindowTokens: 262_144, maxOutputTokens: 65_536, source: 'builtin' },
  'glm-4.5': { input: 0.6, output: 2.2, cacheRead: 0.11, contextWindowTokens: 128_000, maxOutputTokens: 32_768, source: 'builtin' },
  'glm-4.5-air': { input: 0.2, output: 1.1, cacheRead: 0.03, contextWindowTokens: 128_000, maxOutputTokens: 32_768, source: 'builtin' },
  'glm-4.6': { input: 0.6, output: 2.2, cacheRead: 0.11, contextWindowTokens: 200_000, maxOutputTokens: 64_000, source: 'builtin' },
  'glm-4.7': { input: 0.6, output: 2.2, cacheRead: 0.11, contextWindowTokens: 200_000, maxOutputTokens: 64_000, source: 'builtin' },
  'glm-5': { input: 1, output: 3.2, cacheRead: 0.2, contextWindowTokens: 200_000, maxOutputTokens: 64_000, source: 'builtin' },
  'glm-5.3': { input: 1, output: 3.2, cacheRead: 0.2, contextWindowTokens: 1_000_000, maxOutputTokens: 128_000, source: 'builtin' },
  'minimax-m1': { input: 0.4, output: 2.2, contextWindowTokens: 1_000_000, maxOutputTokens: 80_000, source: 'builtin' },
  'minimax-m2': { input: 0.3, output: 1.2, cacheRead: 0.03, contextWindowTokens: 204_800, maxOutputTokens: 64_000, source: 'builtin' },
  'minimax-m2.5': { input: 0.3, output: 1.2, cacheRead: 0.03, contextWindowTokens: 204_800, maxOutputTokens: 64_000, source: 'builtin' },
  'llama-4-maverick': { input: 0.15, output: 0.6, contextWindowTokens: 1_000_000, maxOutputTokens: 32_768, source: 'builtin' },
  'llama-4-scout': { input: 0.08, output: 0.3, contextWindowTokens: 1_000_000, maxOutputTokens: 32_768, source: 'builtin' },
  'mistral-large': { input: 2, output: 6, contextWindowTokens: 128_000, maxOutputTokens: 32_768, source: 'builtin' },
  codestral: { input: 0.3, output: 0.9, contextWindowTokens: 256_000, maxOutputTokens: 32_768, source: 'builtin' },
};

function roundPrice(val: number): number {
  return Math.round(val * 1_000_000) / 1_000_000;
}

function asNonNegFinite(val: unknown): number | undefined {
  if (typeof val === 'number' && Number.isFinite(val) && val >= 0) return roundPrice(val);
  if (typeof val === 'string' && val.trim() !== '') {
    const n = Number(val);
    if (Number.isFinite(n) && n >= 0) return roundPrice(n);
  }
  return undefined;
}

export function isFreeModelId(raw: string): boolean {
  const id = String(raw ?? '').trim().toLowerCase();
  if (!id) return false;
  if (id === 'free' || id === 'openrouter/free' || id.endsWith(':free')) return true;
  if (id.startsWith('local/') || id.startsWith('demo/')) return true;
  return false;
}

/**
 * Generate ordered canonical lookup candidates from most specific to broadest.
 * Handles aggregator prefixes (`group/auto-`, `auto/`, `openrouter/`), routing
 * suffixes (`:free`, `:batch`), date snapshots, and dot/hyphen versions
 * (`group/auto-deepseek-v4-1-flash` -> `deepseek-v4.1-flash`, `claude-sonnet-5-5` -> `claude-sonnet-5.5`).
 */
export function normalizePricingModelCandidates(raw: string): string[] {
  const original = String(raw ?? '').trim().toLowerCase();
  if (!original) return [];

  const seen = new Set<string>();
  const out: string[] = [];
  const push = (v: string) => {
    const s = v.trim();
    if (!s || seen.has(s)) return;
    seen.add(s);
    out.push(s);
  };

  push(original);

  // Iteratively strip region/aggregator prefixes, plus unknown gateway/provider namespaces (`opencode-go/...`).
  let stripped = original;
  let changed = true;
  while (changed) {
    changed = false;
    const regionStripped = stripped.replace(/^(?:cn|us|eu|ap|sg|jp|hk|global):/, '');
    if (regionStripped !== stripped) {
      stripped = regionStripped;
      changed = true;
    }
    for (const prefix of AGGREGATOR_PREFIXES) {
      if (stripped.startsWith(prefix)) {
        stripped = stripped.slice(prefix.length);
        changed = true;
      }
    }
  }
  push(stripped);

  const namespaceSeeds = [stripped];
  let slashTail = stripped;
  while (slashTail.includes('/')) {
    slashTail = slashTail.slice(slashTail.indexOf('/') + 1).trim();
    if (!slashTail) break;
    push(slashTail);
    namespaceSeeds.push(slashTail);
  }

  // Strip routing suffixes, Bedrock prefixes/suffixes, and date snapshots progressively.
  const bases: string[] = [];
  const pushBase = (v: string) => {
    const s = v.trim();
    if (!s) return;
    push(s);
    if (!bases.includes(s)) bases.push(s);
  };
  for (const seed of namespaceSeeds) {
    const noSuffix = seed
      .replace(ROUTING_SUFFIX_RE, '')
      .replace(/^(?:us|eu|ap|global)\.(?:anthropic|amazon|meta|deepseek|mistral)\./, '')
      .replace(/^(?:anthropic|amazon|meta|deepseek|mistral)\./, '')
      .replace(/-v\d+:\d+$/, '')
      .replace(/:\d+$/, '');
    pushBase(noSuffix);

    let cur = noSuffix;
    for (let i = 0; i < 3; i++) {
      const next = cur.replace(DATE_SNAPSHOT_RE, '');
      if (!next || next === cur) break;
      pushBase(next);
      cur = next;
    }
  }

  for (const b of [...bases]) {
    // Dot <-> hyphen version variants: claude-sonnet-5-5 <-> claude-sonnet-5.5, deepseek-v4-1-flash <-> deepseek-v4.1-flash
    const hyphenToDot = b
      .replace(/(-\d+)-(\d+)(?=-|$)/g, '$1.$2')
      .replace(/(-v\d+)-(\d+)(?=-|$)/g, '$1.$2');
    if (hyphenToDot !== b) {
      push(hyphenToDot);
      bases.push(hyphenToDot);
    }
    const dotToHyphen = b.replace(/(\d)\.(\d)/g, '$1-$2');
    if (dotToHyphen !== b) {
      push(dotToHyphen);
    }

    // Swapped Claude order: claude-4.6-sonnet <-> claude-sonnet-4.6
    const m1 = /^claude-(\d+(?:[.-]\d+)?)-(opus|sonnet|haiku)(.*)$/.exec(b);
    if (m1) {
      const ver = m1[1]!.replace('-', '.');
      push(`claude-${m1[2]}-${ver}${m1[3] ?? ''}`);
    }
    const m2 = /^claude-(opus|sonnet|haiku)-(\d+(?:[.-]\d+)?)(.*)$/.exec(b);
    if (m2) {
      const ver = m2[2]!.replace('-', '.');
      push(`claude-${m2[1]}-${ver}${m2[3] ?? ''}`);
    }
  }

  // Strip trailing -instruct / -thinking / -chat / -highspeed / -non-reasoning when unmatched,
  // preserving explicit capacity suffixes (-32k) and distinct model identities (gpt-5-chat, gemini-2.0-flash-thinking).
  for (const b of [...bases]) {
    if (/-\d+k$/i.test(b)) continue;
    const isDistinctChatOrThinking =
      /^gpt-5(?:\.\d+)?-chat$/i.test(b) || /^gemini-2\.0-flash-thinking/i.test(b);
    if (!isDistinctChatOrThinking) {
      const trimmedTail = b.replace(/-(?:instruct|chat|thinking|reasoning|highspeed|non-reasoning)$/i, '');
      if (trimmedTail && trimmedTail !== b) push(trimmedTail);
    }
    const qwenBase = /^(qwen-?\d+(?:\.\d+)?-\d+b)/.exec(b);
    if (qwenBase) push(qwenBase[1]!.replace('qwen-', 'qwen'));
  }

  return out;
}

/**
 * Parse OpenRouter raw pricing strings (USD per 1 token) into USD per 1M tokens.
 * Negative sentinels (e.g. "-1" for dynamic pricing) are discarded.
 */
export function parseOpenRouterPricingPerMillion(rawPricing: unknown): ModelPricingPerMillion | undefined {
  if (!rawPricing || typeof rawPricing !== 'object' || Array.isArray(rawPricing)) return undefined;
  const r = rawPricing as Record<string, unknown>;
  const scale = (v: unknown): number | undefined => {
    if (typeof v !== 'number' && (typeof v !== 'string' || v.trim() === '')) return undefined;
    const rawNum = Number(v);
    if (!Number.isFinite(rawNum) || rawNum < 0) return undefined;
    return roundPrice(rawNum * 1_000_000);
  };
  const input = scale(r.prompt);
  const output = scale(r.completion);
  if (input === undefined && output === undefined) return undefined;
  const cacheRead = scale(r.input_cache_read);
  const cacheWrite = scale(r.input_cache_write);
  const reasoning = scale(r.internal_reasoning);
  return {
    input: input ?? 0,
    output: output ?? 0,
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    currency: 'USD',
    source: 'openrouter',
  };
}

interface CacheSlot {
  mtimeMs: number;
  size: number;
  data: CompactModelsDevCache;
}

const cacheByDataDir = new Map<string, CacheSlot>();
let lastLoadedDataDir: string | undefined;

function cacheFilePath(dataDir: string): string {
  return path.join(dataDir, MODELS_DEV_CACHE_FILE);
}

export function loadModelsDevCache(dataDir?: string): CompactModelsDevCache | null {
  const dir = dataDir || lastLoadedDataDir;
  if (!dir) return null;
  const file = cacheFilePath(dir);
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    cacheByDataDir.delete(dir);
    return null;
  }
  const cached = cacheByDataDir.get(dir);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    lastLoadedDataDir = dir;
    return cached.data;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as CompactModelsDevCache;
    if (parsed && parsed.version === 1 && parsed.entries && typeof parsed.entries === 'object') {
      cacheByDataDir.set(dir, { mtimeMs: st.mtimeMs, size: st.size, data: parsed });
      lastLoadedDataDir = dir;
      return parsed;
    }
  } catch {
    // ignore malformed cache
  }
  return null;
}

export function setModelsDevCacheDir(dataDir: string): void {
  lastLoadedDataDir = dataDir;
  loadModelsDevCache(dataDir);
}

export function getModelsDevCatalogMeta(dataDir?: string): ModelsDevCatalogMeta {
  const loaded = loadModelsDevCache(dataDir);
  return {
    fetchedAtMs: loaded?.fetchedAtMs ?? 0,
    providerCount: loaded?.providerCount ?? 0,
    modelCount: loaded?.modelCount ?? 0,
    builtinCount: Object.keys(BUILTIN_MODEL_SPECS).length,
    cacheReady: Boolean(loaded && loaded.modelCount > 0),
    sourceUrl: process.env.ROKBOT_MODELS_DEV_URL?.trim() || MODELS_DEV_API_URL,
  };
}

function writeAtomicJsonFile(filePath: string, data: unknown, mode = 0o600): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data), { mode });
  fs.renameSync(tmp, filePath);
}

/**
 * Parse a raw https://models.dev/api.json payload into a compact lookup index
 * keyed by both `provider/model` and bare `model` (official providers win collisions).
 */
export function parseModelsDevPayload(json: unknown): {
  providerCount: number;
  modelCount: number;
  entries: Record<string, ModelRefSpec>;
} {
  const entries: Record<string, ModelRefSpec> = {};
  const bareScore = new Map<string, number>();
  let providerCount = 0;
  let modelCount = 0;

  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    return { providerCount: 0, modelCount: 0, entries };
  }

  for (const [provKey, rawProv] of Object.entries(json as Record<string, unknown>)) {
    if (!rawProv || typeof rawProv !== 'object' || Array.isArray(rawProv)) continue;
    const models = (rawProv as { models?: unknown }).models;
    if (!models || typeof models !== 'object' || Array.isArray(models)) continue;
    const pLower = provKey.trim().toLowerCase();
    const score = OFFICIAL_PROVIDER_PRIORITY[pLower] ?? 10;
    let provHasModels = false;

    for (const [modKey, rawModel] of Object.entries(models as Record<string, unknown>)) {
      if (!rawModel || typeof rawModel !== 'object' || Array.isArray(rawModel)) continue;
      const mObj = rawModel as {
        id?: unknown;
        cost?: Record<string, unknown>;
        limit?: Record<string, unknown>;
        modalities?: { input?: unknown; output?: unknown };
      };
      const mid = (typeof mObj.id === 'string' && mObj.id.trim() ? mObj.id.trim() : modKey).toLowerCase();
      if (!mid) continue;

      const cost = mObj.cost && typeof mObj.cost === 'object' ? mObj.cost : undefined;
      const limit = mObj.limit && typeof mObj.limit === 'object' ? mObj.limit : undefined;
      const rawInputMods = mObj.modalities && Array.isArray(mObj.modalities.input) ? mObj.modalities.input : undefined;
      const inputModalities = rawInputMods
        ? [...new Set(rawInputMods.filter((x): x is string => typeof x === 'string').map((x) => x.trim().toLowerCase()).filter(Boolean))]
        : undefined;

      const input = cost ? asNonNegFinite(cost.input) : undefined;
      const output = cost ? asNonNegFinite(cost.output) : undefined;
      const cacheRead = cost ? asNonNegFinite(cost.cache_read) : undefined;
      const cacheWrite = cost ? asNonNegFinite(cost.cache_write) : undefined;
      const reasoning = cost ? asNonNegFinite(cost.reasoning) : undefined;
      const ctxRaw = limit ? Number(limit.context) : NaN;
      const outRaw = limit ? Number(limit.output) : NaN;
      const contextWindowTokens =
        Number.isFinite(ctxRaw) && ctxRaw >= 1_024 && ctxRaw <= 100_000_000 ? Math.round(ctxRaw) : undefined;
      const maxOutputTokens =
        Number.isFinite(outRaw) && outRaw >= 256 && outRaw <= 10_000_000 ? Math.round(outRaw) : undefined;

      if (input === undefined && output === undefined && contextWindowTokens === undefined && (!inputModalities || inputModalities.length === 0)) {
        continue;
      }

      provHasModels = true;
      modelCount += 1;
      const spec: ModelRefSpec = {
        ...(input !== undefined ? { input } : {}),
        ...(output !== undefined ? { output } : {}),
        ...(cacheRead !== undefined ? { cacheRead } : {}),
        ...(cacheWrite !== undefined ? { cacheWrite } : {}),
        ...(reasoning !== undefined ? { reasoning } : {}),
        ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
        ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
        ...(inputModalities && inputModalities.length > 0 ? { inputModalities } : {}),
        source: 'models.dev',
      };

      const fullKey = `${pLower}/${mid}`;
      entries[fullKey] = spec;

      // Also index bare ID (prefer official provider or one that has pricing data)
      const bare = mid.includes('/') ? mid.split('/').pop()! : mid;
      const hasPrice = input !== undefined && output !== undefined;
      const effScore = score + (hasPrice ? 20 : 0) + (contextWindowTokens ? 5 : 0);
      if (effScore >= (bareScore.get(bare) ?? -1)) {
        bareScore.set(bare, effScore);
        entries[bare] = spec;
      }
      if (mid !== bare && effScore >= (bareScore.get(mid) ?? -1)) {
        bareScore.set(mid, effScore);
        entries[mid] = spec;
      }
    }

    if (provHasModels) providerCount += 1;
  }

  return { providerCount, modelCount, entries };
}

export async function syncModelsDevCatalog(
  dataDir: string,
  opts: {
    fetchImpl?: typeof fetch;
    force?: boolean;
    ttlMs?: number;
    url?: string;
    timeoutMs?: number;
  } = {},
): Promise<{
  ok: boolean;
  skipped?: boolean;
  meta: ModelsDevCatalogMeta;
  error?: string;
}> {
  const ttlMs = opts.ttlMs ?? MODELS_DEV_DEFAULT_TTL_MS;
  const existing = loadModelsDevCache(dataDir);
  if (!opts.force && existing && existing.modelCount > 0 && Date.now() - existing.fetchedAtMs < ttlMs) {
    return { ok: true, skipped: true, meta: getModelsDevCatalogMeta(dataDir) };
  }

  const targetUrl = opts.url || process.env.ROKBOT_MODELS_DEV_URL?.trim() || MODELS_DEV_API_URL;
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    return { ok: false, meta: getModelsDevCatalogMeta(dataDir), error: 'fetch unavailable' };
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 20_000);
    timer.unref?.();
    let res: Response;
    try {
      res = await fetchFn(targetUrl, {
        headers: { accept: 'application/json', 'user-agent': 'rokbot-host/1.0' },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) {
      return { ok: false, meta: getModelsDevCatalogMeta(dataDir), error: `HTTP ${res.status}` };
    }
    const payload = (await res.json()) as unknown;
    const parsed = parseModelsDevPayload(payload);
    if (parsed.modelCount === 0) {
      return { ok: false, meta: getModelsDevCatalogMeta(dataDir), error: 'empty catalog payload' };
    }

    const compact: CompactModelsDevCache = {
      version: 1,
      fetchedAtMs: Date.now(),
      providerCount: parsed.providerCount,
      modelCount: parsed.modelCount,
      entries: parsed.entries,
    };
    const file = cacheFilePath(dataDir);
    writeAtomicJsonFile(file, compact, 0o644);
    try {
      const st = fs.statSync(file);
      cacheByDataDir.set(dataDir, { mtimeMs: st.mtimeMs, size: st.size, data: compact });
    } catch {
      cacheByDataDir.set(dataDir, { mtimeMs: Date.now(), size: 0, data: compact });
    }
    lastLoadedDataDir = dataDir;
    return { ok: true, meta: getModelsDevCatalogMeta(dataDir) };
  } catch (err) {
    return {
      ok: false,
      meta: getModelsDevCatalogMeta(dataDir),
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

const syncedCatalogIndexCache = new WeakMap<SyncedModelEntry[], Map<string, SyncedModelEntry>>();

function findSyncedModelById(
  list: SyncedModelEntry[],
  rawLower: string,
): SyncedModelEntry | undefined {
  let idx = syncedCatalogIndexCache.get(list);
  if (!idx || idx.size !== list.length) {
    idx = new Map<string, SyncedModelEntry>();
    for (const entry of list) {
      if (entry && typeof entry.id === 'string') {
        const key = entry.id.toLowerCase();
        if (!idx.has(key)) idx.set(key, entry);
      }
    }
    syncedCatalogIndexCache.set(list, idx);
  }
  return idx.get(rawLower);
}

export function resolveModelReference(
  modelId: string,
  opts: {
    dataDir?: string;
    providerId?: string;
    provider?: Pick<ModelProvider, 'id' | 'modelPricing' | 'oauthProviderId' | 'baseUrl'>;
    syncedCatalogs?: Record<string, { models?: SyncedModelEntry[] }>;
    mdCache?: CompactModelsDevCache | null;
  } = {},
): {
  pricing?: ModelPricingPerMillion;
  contextWindowTokens?: number;
  maxOutputTokens?: number;
  inputModalities?: string[];
  source?: 'custom' | 'openrouter' | 'models.dev' | 'builtin';
} {
  const raw = String(modelId ?? '').trim();
  if (!raw) return {};

  // 1. Explicit provider.modelPricing override
  const provOverride =
    opts.provider?.modelPricing?.[raw] ??
    opts.provider?.modelPricing?.[raw.toLowerCase()];
  let pricing: ModelPricingPerMillion | undefined = provOverride
    ? { ...provOverride, source: provOverride.source ?? 'custom' }
    : undefined;
  let contextWindowTokens: number | undefined;
  let maxOutputTokens: number | undefined;
  let inputModalities: string[] | undefined;
  let source: 'custom' | 'openrouter' | 'models.dev' | 'builtin' | undefined = pricing ? 'custom' : undefined;

  // 2. Synced catalog entry (e.g. OpenRouter live pricing + context length)
  const pId = opts.providerId ?? opts.provider?.id;
  const syncedList = pId && opts.syncedCatalogs?.[pId]?.models;
  if (Array.isArray(syncedList) && syncedList.length > 0) {
    const rawLower = raw.toLowerCase();
    const matched = findSyncedModelById(syncedList, rawLower);
    if (matched) {
      if (!pricing && matched.costPerMillion) {
        pricing = { ...matched.costPerMillion };
        source = matched.costPerMillion.source ?? 'openrouter';
      } else if (!pricing && matched.pricing) {
        const parsed = parseOpenRouterPricingPerMillion(matched.pricing);
        if (parsed) {
          pricing = parsed;
          source = 'openrouter';
        }
      }
      if (!pricing && matched.isFree) {
        pricing = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, currency: 'USD', source: 'openrouter' };
        source = 'openrouter';
      }
      if (typeof matched.contextWindowTokens === 'number' && matched.contextWindowTokens >= 1_024) {
        contextWindowTokens = matched.contextWindowTokens;
      }
      if (typeof matched.maxOutputTokens === 'number' && matched.maxOutputTokens > 0) {
        maxOutputTokens = matched.maxOutputTokens;
      }
      if (Array.isArray(matched.inputModalities) && matched.inputModalities.length > 0) {
        inputModalities = [...matched.inputModalities];
      }
    }
  }

  // Free fast-path (if still unpriced)
  if (!pricing && isFreeModelId(raw)) {
    pricing = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, currency: 'USD', source: 'builtin' };
    source = 'builtin';
  }

  const candidates = normalizePricingModelCandidates(raw);

  // 3. Cached models.dev catalog
  const mdCache = opts.mdCache !== undefined ? opts.mdCache : loadModelsDevCache(opts.dataDir);
  if (mdCache && (!pricing || !contextWindowTokens || !maxOutputTokens || !inputModalities)) {
    const providerHint = inferModelsDevProviderHint(opts.provider);
    const tryKeys = providerHint
      ? [...candidates.map((c) => `${providerHint}/${c}`), ...candidates]
      : candidates;
    for (const k of tryKeys) {
      const hit = mdCache.entries[k];
      if (!hit) continue;
      if (!pricing && hit.input !== undefined && hit.output !== undefined) {
        pricing = {
          input: hit.input,
          output: hit.output,
          ...(hit.cacheRead !== undefined ? { cacheRead: hit.cacheRead } : {}),
          ...(hit.cacheWrite !== undefined ? { cacheWrite: hit.cacheWrite } : {}),
          ...(hit.reasoning !== undefined ? { reasoning: hit.reasoning } : {}),
          currency: 'USD',
          source: 'models.dev',
        };
        if (!source) source = 'models.dev';
      }
      if (!contextWindowTokens && hit.contextWindowTokens) contextWindowTokens = hit.contextWindowTokens;
      if (!maxOutputTokens && hit.maxOutputTokens) maxOutputTokens = hit.maxOutputTokens;
      if (!inputModalities && Array.isArray(hit.inputModalities) && hit.inputModalities.length > 0) {
        inputModalities = [...hit.inputModalities];
      }
      if (pricing && contextWindowTokens && maxOutputTokens && inputModalities) break;
    }
  }

  // 4. Built-in curated reference snapshot
  if (!pricing || !contextWindowTokens || !maxOutputTokens) {
    for (const k of candidates) {
      const hit = BUILTIN_MODEL_SPECS[k];
      if (!hit) continue;
      if (!pricing && hit.input !== undefined && hit.output !== undefined) {
        pricing = {
          input: hit.input,
          output: hit.output,
          ...(hit.cacheRead !== undefined ? { cacheRead: hit.cacheRead } : {}),
          ...(hit.cacheWrite !== undefined ? { cacheWrite: hit.cacheWrite } : {}),
          ...(hit.reasoning !== undefined ? { reasoning: hit.reasoning } : {}),
          currency: 'USD',
          source: 'builtin',
        };
        if (!source) source = 'builtin';
      }
      if (!contextWindowTokens && hit.contextWindowTokens) contextWindowTokens = hit.contextWindowTokens;
      if (!maxOutputTokens && hit.maxOutputTokens) maxOutputTokens = hit.maxOutputTokens;
      if (pricing && contextWindowTokens && maxOutputTokens) break;
    }
  }

  // 5. Pattern-based curated reference context specs (no fuzzy substring inflation)
  if (!contextWindowTokens) {
    const refSpec = referenceContextWindow(raw);
    if (refSpec?.contextWindowTokens) {
      contextWindowTokens = refSpec.contextWindowTokens;
      if (!source) source = 'builtin';
    }
  }

  return {
    ...(pricing ? { pricing } : {}),
    ...(contextWindowTokens ? { contextWindowTokens } : {}),
    ...(maxOutputTokens ? { maxOutputTokens } : {}),
    ...(inputModalities && inputModalities.length > 0 ? { inputModalities } : {}),
    ...(source ? { source } : {}),
  };
}

function inferModelsDevProviderHint(
  provider?: Pick<ModelProvider, 'oauthProviderId' | 'baseUrl'>,
): string | undefined {
  const oauth = (provider?.oauthProviderId ?? '').toLowerCase();
  if (oauth.includes('openai')) return 'openai';
  if (oauth.includes('anthropic') || oauth.includes('claude')) return 'anthropic';
  if (oauth.includes('gemini') || oauth.includes('google')) return 'google';
  const base = (provider?.baseUrl ?? '').toLowerCase();
  if (base.includes('openrouter.ai')) return 'openrouter';
  if (base.includes('api.openai.com')) return 'openai';
  if (base.includes('api.anthropic.com')) return 'anthropic';
  if (base.includes('generativelanguage.googleapis.com')) return 'google';
  if (base.includes('api.deepseek.com')) return 'deepseek';
  if (base.includes('api.x.ai')) return 'xai';
  if (base.includes('dashscope')) return 'alibaba';
  if (base.includes('moonshot.cn') || base.includes('moonshot.ai')) return 'moonshotai';
  if (base.includes('bigmodel.cn')) return 'zhipuai';
  if (base.includes('minimax')) return 'minimax';
  if (base.includes('mistral.ai')) return 'mistral';
  return undefined;
}

export function resolveModelPricing(
  modelId: string,
  opts: {
    profilePricing?: ModelPricingPerMillion | null;
    dataDir?: string;
    providerId?: string;
    provider?: Pick<ModelProvider, 'id' | 'modelPricing' | 'oauthProviderId' | 'baseUrl'>;
    syncedCatalogs?: Record<string, { models?: SyncedModelEntry[] }>;
    mdCache?: CompactModelsDevCache | null;
  } = {},
): ModelPricingPerMillion | undefined {
  if (opts.profilePricing && typeof opts.profilePricing.input === 'number' && typeof opts.profilePricing.output === 'number') {
    if (opts.profilePricing.source === 'custom') {
      return { ...opts.profilePricing, source: 'custom' };
    }
  }
  const ref = resolveModelReference(modelId, opts);
  if (ref.pricing) return ref.pricing;
  if (opts.profilePricing && typeof opts.profilePricing.input === 'number' && typeof opts.profilePricing.output === 'number') {
    return opts.profilePricing;
  }
  return undefined;
}

/**
 * Compute USD cost for a single usage record. Matches host-core's rowCost() math:
 * `input` is inclusive of cached/cacheWrite tokens so uncachedInput = max(0, input - cached - cacheWrite).
 */
export function computeUsageCostUsd(
  usage: {
    inputTokens: number;
    outputTokens: number;
    cachedTokens?: number;
    cacheWriteTokens?: number;
  },
  pricing?: ModelPricingPerMillion | null,
): number | null {
  if (!pricing || !Number.isFinite(pricing.input) || !Number.isFinite(pricing.output)) return null;
  const input = Number.isFinite(usage.inputTokens) && usage.inputTokens > 0 ? usage.inputTokens : 0;
  const output = Number.isFinite(usage.outputTokens) && usage.outputTokens > 0 ? usage.outputTokens : 0;
  const cached = Number.isFinite(usage.cachedTokens) && (usage.cachedTokens ?? 0) > 0 ? usage.cachedTokens! : 0;
  const write = Number.isFinite(usage.cacheWriteTokens) && (usage.cacheWriteTokens ?? 0) > 0 ? usage.cacheWriteTokens! : 0;
  const uncachedInput = Math.max(0, input - cached - write);
  const cachedRate = Number.isFinite(pricing.cacheRead) ? pricing.cacheRead! : pricing.input;
  const writeRate = Number.isFinite(pricing.cacheWrite) ? pricing.cacheWrite! : pricing.input;
  const cost = (uncachedInput * pricing.input + output * pricing.output + cached * cachedRate + write * writeRate) / 1_000_000;
  return Number.isFinite(cost) ? cost : null;
}

function toUsagePriceEntry(p: ModelPricingPerMillion): UsagePriceEntry {
  return {
    input: p.input,
    output: p.output,
    ...(p.cacheRead !== undefined ? { cached: p.cacheRead } : {}),
    ...(p.cacheWrite !== undefined ? { cacheWrite: p.cacheWrite } : {}),
    ...(p.reasoning !== undefined ? { reasoning: p.reasoning } : {}),
    ...(p.currency ? { currency: p.currency } : {}),
    ...(p.source ? { source: p.source } : {}),
  };
}

/**
 * Build a `usage-prices.json` map compatible with host-core's usage-report.mjs rowCost().
 * Merges: builtin specs < models.dev cache < synced catalogs < configured profiles/overrides.
 */
export function buildUsagePricesMap(
  dataDir: string | undefined,
  config?: ModelRoutingConfig | null,
  syncedCatalogs?: Record<string, { models?: SyncedModelEntry[] }>,
): Record<string, UsagePriceEntry> {
  const out: Record<string, UsagePriceEntry> = {};

  // 1. Built-in reference snapshot
  for (const [key, spec] of Object.entries(BUILTIN_MODEL_SPECS)) {
    if (spec.input === undefined || spec.output === undefined) continue;
    out[key] = {
      input: spec.input,
      output: spec.output,
      ...(spec.cacheRead !== undefined ? { cached: spec.cacheRead } : {}),
      ...(spec.cacheWrite !== undefined ? { cacheWrite: spec.cacheWrite } : {}),
      ...(spec.reasoning !== undefined ? { reasoning: spec.reasoning } : {}),
      currency: 'USD',
      source: 'builtin',
    };
  }

  // 2. Cached models.dev entries (bare IDs + provider/model)
  const mdCache = loadModelsDevCache(dataDir);
  if (mdCache) {
    for (const [key, spec] of Object.entries(mdCache.entries)) {
      if (spec.input === undefined || spec.output === undefined) continue;
      out[key] = {
        input: spec.input,
        output: spec.output,
        ...(spec.cacheRead !== undefined ? { cached: spec.cacheRead } : {}),
        ...(spec.cacheWrite !== undefined ? { cacheWrite: spec.cacheWrite } : {}),
        ...(spec.reasoning !== undefined ? { reasoning: spec.reasoning } : {}),
        currency: 'USD',
        source: 'models.dev',
      };
    }
  }

  // 3. Synced catalog entries (e.g. OpenRouter exact prices)
  if (syncedCatalogs) {
    for (const cat of Object.values(syncedCatalogs)) {
      for (const m of cat?.models ?? []) {
        if (!m?.id) continue;
        const p = m.costPerMillion ?? (m.pricing ? parseOpenRouterPricingPerMillion(m.pricing) : undefined);
        if (!p) continue;
        out[m.id] = toUsagePriceEntry(p);
      }
    }
  }

  // 4. Configured provider overrides & profile pricing
  if (config) {
    const provById = new Map(config.providers.map((p) => [p.id, p]));
    for (const prov of config.providers) {
      if (!prov.modelPricing) continue;
      for (const [mid, p] of Object.entries(prov.modelPricing)) {
        if (!p || !Number.isFinite(p.input) || !Number.isFinite(p.output)) continue;
        out[mid] = toUsagePriceEntry({ ...p, source: p.source ?? 'custom' });
      }
    }
    for (const pr of config.profiles) {
      const prov = provById.get(pr.providerId);
      const resolved = resolveModelPricing(pr.model, {
        profilePricing: pr.pricing,
        dataDir,
        providerId: pr.providerId,
        provider: prov,
        syncedCatalogs,
        mdCache,
      });
      if (!resolved) continue;
      const entry = toUsagePriceEntry(resolved);
      out[pr.model] = entry;
      // Also write normalized bare ID when profile has custom pricing
      if (resolved.source === 'custom') {
        const candidates = normalizePricingModelCandidates(pr.model);
        if (candidates[1]) out[candidates[1]] = entry;
      }
    }
  }

  return out;
}

const lastExportedPricesJsonByDir = new Map<string, string>();

export function exportUsagePricesFile(
  dataDir: string | undefined,
  config?: ModelRoutingConfig | null,
  syncedCatalogs?: Record<string, { models?: SyncedModelEntry[] }>,
): string | null {
  if (!dataDir) return null;
  try {
    const map = buildUsagePricesMap(dataDir, config, syncedCatalogs);
    const file = path.join(dataDir, USAGE_PRICES_FILE);
    const serialized = JSON.stringify(map);
    if (lastExportedPricesJsonByDir.get(dataDir) === serialized && fs.existsSync(file)) {
      return file;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, serialized, { mode: 0o600 });
    fs.renameSync(tmp, file);
    lastExportedPricesJsonByDir.set(dataDir, serialized);
    return file;
  } catch {
    return null;
  }
}

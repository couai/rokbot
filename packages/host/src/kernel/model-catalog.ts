/**
 * Multi-modal model catalog classification, Codex OAuth headers/parsers,
 * and built-in media model discovery modeled after yetone/magpie.
 */

import type { ModelModality, SyncedModelEntry } from '@rokbot/protocol';
import {
  parseOpenRouterPricingPerMillion,
  resolveModelPricing,
  resolveModelReference,
} from './model-pricing.js';
import { findCommonProviderByBaseUrl } from './provider-catalog.js';
import { referenceContextWindow } from './providers/model-policy.js';

/**
 * Codex client version reported to ChatGPT backend (/backend-api/codex/models).
 * ChatGPT gates newer models behind minimal_client_version (e.g. 0.177.0+).
 */
export const CODEX_CLIENT_VERSION = '0.177.0';

function decodeJwtPayload(token?: string | null): Record<string, unknown> | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const b64 = parts[1]!.replace(/-/g, '+').replace(/_/g, '/');
    const padLen = (4 - (b64.length % 4)) % 4;
    const raw = Buffer.from(b64 + '='.repeat(padLen), 'base64').toString('utf8');
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function extractChatGptAccountIdFromToken(token?: string | null): string | null {
  const payload = decodeJwtPayload(token);
  if (!payload) return null;
  const authNs = payload['https://api.openai.com/auth'];
  if (authNs && typeof authNs === 'object' && !Array.isArray(authNs)) {
    const id = (authNs as Record<string, unknown>).chatgpt_account_id;
    if (typeof id === 'string' && id.trim()) return id.trim();
  }
  if (typeof payload.chatgpt_account_id === 'string' && payload.chatgpt_account_id.trim()) {
    return payload.chatgpt_account_id.trim();
  }
  if (typeof payload.account_id === 'string' && payload.account_id.trim()) {
    return payload.account_id.trim();
  }
  return null;
}

export function formatPlanTypeLabel(raw?: string | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned) return null;
  const known: Record<string, string> = {
    free: 'Free',
    free_workspace: 'Free',
    plus: 'Plus',
    pro: 'Pro',
    prolite: 'Pro 100',
    pro_100: 'Pro 100',
    pro100: 'Pro 100',
    pro_200: 'Pro 200',
    pro200: 'Pro 200',
    promax: 'Pro 500',
    team: 'Team',
    business: 'Business',
    self_serve_business_prolite: 'Business',
    self_serve_business_usage_based: 'Business',
    enterprise: 'Enterprise',
    ent26: 'Enterprise',
    edu: 'Education',
    education: 'Education',
    edu_plus: 'Edu Plus',
    edu_pro: 'Edu Pro',
    max: 'Max',
    individual: 'Pro',
    individual_pro: 'Pro',
    pro_plus: 'Pro+',
  };
  if (known[cleaned]) return known[cleaned]!;
  return cleaned
    .split(/[_\-\s]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

export function extractChatGptPlanFromToken(token?: string | null): string | null {
  const payload = decodeJwtPayload(token);
  if (!payload) return null;
  const authNs = payload['https://api.openai.com/auth'];
  if (authNs && typeof authNs === 'object' && !Array.isArray(authNs)) {
    const plan = (authNs as Record<string, unknown>).chatgpt_plan_type;
    if (typeof plan === 'string' && plan.trim()) return formatPlanTypeLabel(plan);
  }
  if (typeof payload.chatgpt_plan_type === 'string' && payload.chatgpt_plan_type.trim()) {
    return formatPlanTypeLabel(payload.chatgpt_plan_type);
  }
  return null;
}

export function buildCodexOAuthHeaders(
  accessToken: string,
  chatgptAccountId?: string | null,
  opts?: {
    stream?: boolean;
    sessionId?: string;
    turnState?: string;
    clientRequestId?: string;
    subagent?: string;
  },
): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    originator: 'codex_cli_rs',
    version: CODEX_CLIENT_VERSION,
    'User-Agent': `codex_cli_rs/${CODEX_CLIENT_VERSION} (${process.platform}; ${process.arch})`,
    Accept: opts?.stream ? 'text/event-stream' : 'application/json',
  };
  const acctId = chatgptAccountId?.trim() || extractChatGptAccountIdFromToken(accessToken);
  if (acctId) {
    headers['chatgpt-account-id'] = acctId;
  }
  const sessionId = opts?.sessionId?.trim();
  if (sessionId) {
    headers['session-id'] = sessionId;
    headers['session_id'] = sessionId;
  }
  const clientRequestId = opts?.clientRequestId?.trim();
  if (clientRequestId) {
    headers['x-client-request-id'] = clientRequestId;
  }
  const turnState = opts?.turnState?.trim();
  if (turnState) {
    headers['x-codex-turn-state'] = turnState;
  }
  const subagent = opts?.subagent?.trim();
  if (subagent) {
    headers['x-openai-subagent'] = subagent;
  }
  return headers;
}

function bareModelId(id: string): string {
  const low = id.trim().toLowerCase();
  const slash = low.lastIndexOf('/');
  return slash >= 0 ? low.slice(slash + 1) : low;
}

export function isOpenRouterBaseUrl(baseUrl?: string | null): boolean {
  if (!baseUrl || typeof baseUrl !== 'string') return false;
  try {
    const h = new URL(baseUrl).hostname.toLowerCase();
    return h === 'openrouter.ai' || h.endsWith('.openrouter.ai');
  } catch {
    return baseUrl.toLowerCase().includes('openrouter.ai');
  }
}

const VENDOR_GROUP_LABELS: Record<string, string> = {
  google: 'Google',
  'z-ai': '智谱',
  zhipu: '智谱',
  thudm: '智谱',
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  deepseek: 'DeepSeek',
  'meta-llama': 'Meta',
  meta: 'Meta',
  qwen: 'Qwen',
  'x-ai': 'xAI',
  mistralai: 'Mistral',
  moonshotai: 'Moonshot',
  minimax: 'MiniMax',
  bytedance: '字节跳动',
  'bytedance-seed': '字节跳动',
  'black-forest-labs': 'FLUX',
  elevenlabs: 'ElevenLabs',
  resembleai: 'Resemble AI',
  tencent: '腾讯',
  sourceful: 'Sourceful',
  recraft: 'Recraft',
  inworld: 'Inworld',
};

export function resolveVendorGroupLabel(modelId: string): string {
  const clean = modelId.trim().replace(/^~/, '').toLowerCase();
  const slash = clean.indexOf('/');
  if (slash <= 0) return '其他';
  const prefix = clean.slice(0, slash);
  return VENDOR_GROUP_LABELS[prefix] ?? '其他';
}

export function cleanOpenRouterDisplayName(id: string, rawName?: string): string {
  if (typeof rawName === 'string' && rawName.trim()) {
    const stripped = rawName.trim().replace(/^[^:]{2,28}:\s+/, '').trim();
    return stripped || rawName.trim();
  }
  return id.trim();
}

export function classifyModelModality(
  id: string,
  hints?: {
    outputModalities?: string[];
    type?: string;
    supportedGenerationMethods?: string[];
    maxOutputTokens?: number;
  },
): ModelModality {
  const t = hints?.type?.trim().toLowerCase();
  if (t === 'decision' || t === 'moderation' || t === 'guardrail' || t === 'classifier' || t === 'rerank') return 'decision';
  if (t === 'image' || t === 'image_generation') return 'image';
  if (t === 'transcription' || t === 'stt' || t === 'asr') return 'stt';
  if (t === 'speech' || t === 'tts') return 'tts';
  if (t === 'realtime') return 'realtime';
  if (t === 'embedding') return 'embedding';
  if (t === 'video') return 'video';

  const outputs = (hints?.outputModalities ?? []).map((x) => x.toLowerCase());
  if (
    outputs.includes('decision') ||
    outputs.includes('decisions') ||
    outputs.includes('moderation') ||
    outputs.includes('rerank')
  ) {
    return 'decision';
  }
  if (outputs.includes('video')) return 'video';
  if (outputs.includes('speech')) return 'tts';
  if (outputs.includes('transcription')) return 'stt';
  if (outputs.includes('embeddings') || outputs.includes('embedding')) {
    return 'embedding';
  }
  if (outputs.includes('image')) return 'image';
  if (outputs.includes('audio')) return 'realtime';

  const methods = (hints?.supportedGenerationMethods ?? [])
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);
  if (methods.length > 0) {
    const hasGenerate = methods.some(
      (m) => m === 'generatecontent' || m === 'streamgeneratecontent' || m === 'generatemessage' || m === 'chat',
    );
    const hasCreateDecision = methods.some(
      (m) => m === 'createdecision' || m === 'decision' || m === 'moderate' || m === 'moderation',
    );
    if (hasCreateDecision && !hasGenerate) return 'decision';
    if (hints?.maxOutputTokens === 1 && !hasGenerate) return 'decision';
  }

  const bare = bareModelId(id);

  if (
    bare.startsWith('gpt-live-') ||
    bare.startsWith('gpt-realtime-') ||
    bare.includes('realtime') ||
    bare.includes('-live') ||
    bare.includes('native-audio')
  ) {
    return 'realtime';
  }

  if (bare.includes('rerank')) {
    return 'decision';
  }

  if (
    bare.includes('embed') ||
    bare.startsWith('bge-') ||
    bare.startsWith('voyage-') ||
    bare.startsWith('text-embedding')
  ) {
    return 'embedding';
  }

  if (
    bare === 'codex-transcribe' ||
    bare === 'asr' ||
    bare.includes('whisper') ||
    bare.includes('transcribe') ||
    bare.includes('sensevoice') ||
    bare.includes('paraformer') ||
    bare.startsWith('scribe_') ||
    bare === 'nova-3' ||
    bare === 'nova-2' ||
    bare.endsWith('-asr') ||
    bare.includes('-asr-')
  ) {
    return 'stt';
  }

  if (
    bare.startsWith('tts-') ||
    bare.includes('-tts') ||
    bare.includes('fish-speech') ||
    bare.startsWith('s3-pro') ||
    bare.startsWith('s2.1-pro') ||
    bare.startsWith('s2-pro') ||
    bare.startsWith('speech-1.6') ||
    bare === 's1' ||
    bare.includes('cosyvoice') ||
    bare.includes('kokoro') ||
    bare.startsWith('eleven_') ||
    bare.startsWith('aura-') ||
    bare.includes('speech-0')
  ) {
    return 'tts';
  }

  if (
    bare.includes('sora') ||
    bare.includes('veo') ||
    bare.includes('kling') ||
    bare.includes('wan2') ||
    bare.includes('seedance') ||
    bare.includes('video')
  ) {
    return 'video';
  }

  const imageKeywords = [
    'gpt-image',
    'chatgpt-image',
    'dall-e',
    'imagen',
    'imagine',
    'flux',
    'seedream',
    'cogview',
    'stable-diffusion',
    'sdxl',
    'wanx',
    'kolors',
    'hidream',
    'qwen-image',
    'z-image',
    'banana',
    'sensenova-u1',
    'hy-image',
    'image-gen',
  ];
  if (
    imageKeywords.some((kw) => bare.includes(kw)) ||
    (bare.includes('image') && !bare.includes('vision'))
  ) {
    return 'image';
  }

  const lowId = id.trim().toLowerCase();
  if (
    bare.startsWith('gemini-decision') ||
    bare.includes('-decision-') ||
    bare.endsWith('-decision') ||
    /^gpt-[a-z0-9._-]+-luna(?:$|-)/.test(bare) ||
    bare === 'd1-ultra' ||
    bare === 'd1-mini' ||
    bare.startsWith('d1-ultra-') ||
    bare.startsWith('d1-mini-') ||
    lowId.startsWith('liquid/d1-') ||
    bare === 'decider' ||
    lowId.endsWith('/clef') ||
    bare.startsWith('omni-moderation') ||
    bare.startsWith('text-moderation') ||
    bare.includes('-moderation') ||
    bare === 'jev' ||
    bare === 'jev-latest' ||
    bare.startsWith('jev-') ||
    bare.includes('llama-guard') ||
    bare.includes('shieldgemma')
  ) {
    return 'decision';
  }

  return 'chat';
}

export function extractModelFamily(id: string): string {
  const bare = bareModelId(id)
    .replace(/-\d{8}$/, '')
    .replace(/-\d{4}-\d{2}-\d{2}$/, '')
    .replace(/-preview.*$/, '')
    .replace(/-latest$/, '');

  // e.g. gpt-6.3-astra / gpt-6.2-astra -> gpt-6-astra
  const gptMatch = /^(gpt-\d+)(?:\.\d+)?(-[a-z][a-z-]*)?/.exec(bare);
  if (gptMatch) {
    return `${gptMatch[1]}${gptMatch[2] ?? ''}`;
  }
  // e.g. claude-sonnet-4-6 / claude-sonnet-4-5 -> claude-sonnet
  const claudeMatch = /^(claude-(?:opus|sonnet|haiku|mythos|fable))/.exec(bare);
  if (claudeMatch) return claudeMatch[1]!;
  // e.g. gemini-2.5-pro -> gemini-pro
  const geminiMatch = /^(gemini)-[\d.]+-(pro|flash|ultra|lite)/.exec(bare);
  if (geminiMatch) return `${geminiMatch[1]}-${geminiMatch[2]}`;
  // e.g. o3-mini / o4-mini -> o-mini
  const oMatch = /^(o\d+)(?:-(mini|pro))?$/.exec(bare);
  if (oMatch) return oMatch[2] ? `${oMatch[1]}-${oMatch[2]}` : oMatch[1]!;
  // fallback: strip numeric version segments
  return bare.replace(/\d+(?:\.\d+)*/g, '').replace(/-+/g, '-').replace(/^-|-$/g, '') || bare;
}

export function inferModelContextWindow(id: string, rawContext?: number): number {
  if (typeof rawContext === 'number' && Number.isFinite(rawContext) && rawContext >= 1024) {
    return Math.round(rawContext);
  }
  const ref = resolveModelReference(id);
  if (ref.contextWindowTokens && ref.contextWindowTokens >= 1024) {
    return ref.contextWindowTokens;
  }
  const spec = referenceContextWindow(id);
  if (spec?.contextWindowTokens && spec.contextWindowTokens >= 1024) {
    return spec.contextWindowTokens;
  }
  const bare = bareModelId(id);
  if (bare.includes('gemini-')) return 1_048_576;
  if (bare.includes('deepseek-v4')) return 1_048_576;
  if (bare.includes('gpt-6') || bare.includes('gpt-5.4') || bare.includes('gpt-5.6') || bare.includes('gpt-4.1')) return 1_000_000;
  if (bare.includes('gpt-5')) return 400_000;
  if (bare.includes('claude')) {
    if (/claude-(?:opus|sonnet|haiku)-5|claude-5|4[.-][6-9]/.test(bare)) return 1_000_000;
    return 200_000;
  }
  if (bare.includes('o3') || bare.includes('o4') || bare.includes('o1')) return 200_000;
  if (bare.includes('deepseek')) return 128_000;
  if (bare.includes('qwen4')) return 262_144;
  if (bare.includes('qwen3')) return 131_072;
  return 128_000;
}

export function inferModelDisplayName(id: string, rawDisplayName?: string): string {
  if (typeof rawDisplayName === 'string' && rawDisplayName.trim()) {
    return rawDisplayName.trim();
  }
  const trimmed = id.trim();
  if (trimmed === 'gpt-image-1') return 'GPT Image';
  if (trimmed === 'gpt-image-1.5') return 'GPT Image 1.5';
  if (trimmed === 'gpt-image-2') return 'GPT Image 2';
  if (trimmed === 'codex-transcribe') return 'Dictation';
  return trimmed;
}

export function builtinMediaModelsForProvider(provider: {
  oauthProviderId?: string;
  apiFormat?: string;
  baseUrl?: string;
}): SyncedModelEntry[] {
  const oauthId = (provider.oauthProviderId ?? '').toLowerCase();
  const base = (provider.baseUrl ?? '').toLowerCase();

  if (oauthId === 'openai-codex' || base.includes('chatgpt.com/backend-api/codex')) {
    return [
      { id: 'gpt-image-2', displayName: 'GPT Image 2', modality: 'image', family: 'gpt-image', source: 'builtin' },
      { id: 'gpt-image-1', displayName: 'GPT Image', modality: 'image', family: 'gpt-image', source: 'builtin' },
      { id: 'codex-transcribe', displayName: 'Dictation (ChatGPT STT)', modality: 'stt', family: 'codex-transcribe', source: 'builtin' },
    ];
  }

  const matchedPreset = findCommonProviderByBaseUrl(provider.baseUrl);
  if (matchedPreset?.mediaModels && matchedPreset.mediaModels.length > 0) {
    return matchedPreset.mediaModels.map((m) => ({
      id: m.id,
      displayName: m.displayName,
      modality: m.modality,
      family: extractModelFamily(m.id),
      source: 'builtin' as const,
    }));
  }

  if (oauthId === 'google-gemini') {
    return [
      { id: 'imagen-3.0-generate-002', displayName: 'Imagen 3', modality: 'image', family: 'imagen', source: 'builtin' },
      { id: 'gemini-2.5-flash-image', displayName: 'Gemini 2.5 Flash Image', modality: 'image', family: 'gemini-image', source: 'builtin' },
      { id: 'gemini-2.5-flash-preview-tts', displayName: 'Gemini 2.5 Flash TTS', modality: 'tts', family: 'gemini-tts', source: 'builtin' },
      { id: 'gemini-decision-1', displayName: 'Gemini Decision 1', modality: 'decision', family: 'gemini-decision', source: 'builtin' },
      { id: 'gemini-decision-2', displayName: 'Gemini Decision 2', modality: 'decision', family: 'gemini-decision', source: 'builtin' },
    ];
  }

  return [];
}

interface RawCodexModel {
  slug?: unknown;
  id?: unknown;
  display_name?: unknown;
  name?: unknown;
  visibility?: unknown;
  priority?: unknown;
  input_modalities?: unknown;
  output_modalities?: unknown;
  supported_reasoning_levels?: unknown;
  context_window?: unknown;
  max_context_window?: unknown;
  max_output_tokens?: unknown;
}

export function parseCodexModelsPayload(json: unknown): SyncedModelEntry[] {
  const root = json && typeof json === 'object' ? (json as { models?: unknown; data?: unknown }) : null;
  const rawList = Array.isArray(root?.models)
    ? (root!.models as RawCodexModel[])
    : Array.isArray(root?.data)
      ? (root!.data as RawCodexModel[])
      : [];

  const sorted = rawList
    .map((item, idx) => ({ item, idx, prio: typeof item?.priority === 'number' ? item.priority : 9999 }))
    .sort((a, b) => a.prio - b.prio || a.idx - b.idx);

  const seen = new Set<string>();
  const out: SyncedModelEntry[] = [];

  for (const { item } of sorted) {
    if (!item || typeof item !== 'object') continue;
    const slug =
      typeof item.slug === 'string' && item.slug.trim()
        ? item.slug.trim()
        : typeof item.id === 'string' && item.id.trim()
          ? item.id.trim()
          : '';
    if (!slug) continue;
    if (item.visibility === 'hide') continue;
    if (seen.has(slug.toLowerCase())) continue;
    seen.add(slug.toLowerCase());

    const inputModalities = Array.isArray(item.input_modalities)
      ? item.input_modalities.filter((x): x is string => typeof x === 'string')
      : undefined;
    const outputModalities = Array.isArray(item.output_modalities)
      ? item.output_modalities.filter((x): x is string => typeof x === 'string')
      : undefined;

    const efforts = Array.isArray(item.supported_reasoning_levels)
      ? (item.supported_reasoning_levels as Array<{ effort?: unknown }>)
          .map((l) => (typeof l?.effort === 'string' ? l.effort.trim() : ''))
          .filter(Boolean)
      : undefined;

    const rawCtx =
      typeof item.max_context_window === 'number' && item.max_context_window > 0
        ? item.max_context_window
        : typeof item.context_window === 'number' && item.context_window > 0
          ? item.context_window
          : undefined;
    const maxOut =
      typeof item.max_output_tokens === 'number' && item.max_output_tokens > 0
        ? Math.round(item.max_output_tokens)
        : undefined;

    const displayName = inferModelDisplayName(
      slug,
      typeof item.display_name === 'string'
        ? item.display_name
        : typeof item.name === 'string'
          ? item.name
          : undefined,
    );
    const modality = classifyModelModality(slug, { outputModalities });
    const costPerMillion = modality === 'chat' ? resolveModelPricing(slug) : undefined;
    const refMaxOut = maxOut ?? resolveModelReference(slug).maxOutputTokens;
    const entry: SyncedModelEntry = {
      id: slug,
      displayName,
      modality,
      contextWindowTokens: inferModelContextWindow(slug, rawCtx),
      ...(refMaxOut ? { maxOutputTokens: refMaxOut } : {}),
      ...(efforts && efforts.length > 0 ? { efforts } : {}),
      ...(inputModalities && inputModalities.length > 0 ? { inputModalities } : {}),
      ...(costPerMillion ? { costPerMillion } : {}),
      family: extractModelFamily(slug),
      source: 'live',
    };
    out.push(entry);
  }

  for (const builtin of builtinMediaModelsForProvider({ oauthProviderId: 'openai-codex' })) {
    if (!seen.has(builtin.id.toLowerCase())) {
      seen.add(builtin.id.toLowerCase());
      out.push(builtin);
    }
  }

  return out;
}

export function mergeBuiltinMediaModels(
  entries: SyncedModelEntry[],
  provider: { oauthProviderId?: string; apiFormat?: string; baseUrl?: string },
): SyncedModelEntry[] {
  const seen = new Set(entries.map((e) => e.id.toLowerCase()));
  const out = [...entries];
  for (const builtin of builtinMediaModelsForProvider(provider)) {
    if (!seen.has(builtin.id.toLowerCase())) {
      seen.add(builtin.id.toLowerCase());
      out.push(builtin);
    }
  }
  return out;
}

function extractModalityStrings(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) {
      out.push(item.trim().toLowerCase());
    } else if (item && typeof item === 'object' && typeof (item as { type?: unknown }).type === 'string') {
      const t = (item as { type: string }).type.trim().toLowerCase();
      if (t) out.push(t);
    }
  }
  return out.length > 0 ? out : undefined;
}

function isZeroPriceString(val?: string): boolean {
  if (val === undefined || val === '') return true;
  const n = Number(val);
  return Number.isFinite(n) && n === 0;
}

export function parseOpenRouterModelsPayload(
  allModelsJson: unknown,
  videoModelsJson?: unknown,
): SyncedModelEntry[] {
  const videoMetaById = new Map<
    string,
    {
      resolutions?: string[];
      aspectRatios?: string[];
      durations?: number[];
      generateAudio?: boolean;
      name?: string;
    }
  >();
  const videoRoot =
    videoModelsJson && typeof videoModelsJson === 'object'
      ? (videoModelsJson as { data?: unknown })
      : null;
  const rawVideos = Array.isArray(videoRoot?.data) ? (videoRoot!.data as Record<string, unknown>[]) : [];
  for (const v of rawVideos) {
    if (!v || typeof v !== 'object' || typeof v.id !== 'string' || !v.id.trim()) continue;
    const vid = v.id.trim();
    const resolutions = Array.isArray(v.supported_resolutions)
      ? v.supported_resolutions.filter((x): x is string => typeof x === 'string')
      : undefined;
    const aspectRatios = Array.isArray(v.supported_aspect_ratios)
      ? v.supported_aspect_ratios.filter((x): x is string => typeof x === 'string')
      : undefined;
    const durations = Array.isArray(v.supported_durations)
      ? v.supported_durations.filter((x): x is number => typeof x === 'number' && x > 0)
      : undefined;
    const generateAudio = typeof v.generate_audio === 'boolean' ? v.generate_audio : undefined;
    videoMetaById.set(vid.toLowerCase(), {
      ...(resolutions && resolutions.length > 0 ? { resolutions } : {}),
      ...(aspectRatios && aspectRatios.length > 0 ? { aspectRatios } : {}),
      ...(durations && durations.length > 0 ? { durations } : {}),
      ...(generateAudio !== undefined ? { generateAudio } : {}),
      ...(typeof v.name === 'string' && v.name.trim() ? { name: v.name.trim() } : {}),
    });
  }

  const root =
    allModelsJson && typeof allModelsJson === 'object'
      ? (allModelsJson as { data?: unknown })
      : null;
  const rawList = Array.isArray(root?.data) ? (root!.data as Record<string, unknown>[]) : [];

  const seen = new Set<string>();
  const out: SyncedModelEntry[] = [];

  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!id || seen.has(id.toLowerCase())) continue;
    seen.add(id.toLowerCase());

    const arch =
      item.architecture && typeof item.architecture === 'object'
        ? (item.architecture as { input_modalities?: unknown; output_modalities?: unknown })
        : undefined;
    const inputModalities =
      extractModalityStrings(arch?.input_modalities) ?? extractModalityStrings(item.input_modalities);
    const outputModalities =
      extractModalityStrings(arch?.output_modalities) ?? extractModalityStrings(item.output_modalities);

    const rawCtx =
      typeof item.context_length === 'number' && item.context_length > 0 ? item.context_length : undefined;
    const topProv =
      item.top_provider && typeof item.top_provider === 'object'
        ? (item.top_provider as { max_completion_tokens?: unknown })
        : undefined;
    const maxOut =
      typeof topProv?.max_completion_tokens === 'number' && topProv.max_completion_tokens > 0
        ? Math.round(topProv.max_completion_tokens)
        : undefined;
    const supportedGenerationMethods = Array.isArray(item.supported_generation_methods)
      ? item.supported_generation_methods.filter((x): x is string => typeof x === 'string')
      : Array.isArray(item.supportedGenerationMethods)
        ? item.supportedGenerationMethods.filter((x): x is string => typeof x === 'string')
        : undefined;
    const modality = classifyModelModality(id, {
      outputModalities,
      ...(supportedGenerationMethods && supportedGenerationMethods.length > 0 ? { supportedGenerationMethods } : {}),
      ...(maxOut !== undefined ? { maxOutputTokens: maxOut } : {}),
    });
    const supportedParams = Array.isArray(item.supported_parameters)
      ? item.supported_parameters.filter((x): x is string => typeof x === 'string')
      : [];
    const hasReasoning = supportedParams.some((p) => p === 'reasoning' || p === 'reasoning_effort');
    const supportedVoices = Array.isArray(item.supported_voices)
      ? item.supported_voices.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, 64)
      : undefined;

    const rawPricing =
      item.pricing && typeof item.pricing === 'object'
        ? (item.pricing as Record<string, unknown>)
        : undefined;
    const pricing = rawPricing
      ? {
          ...(typeof rawPricing.prompt === 'string' ? { prompt: rawPricing.prompt } : {}),
          ...(typeof rawPricing.completion === 'string' ? { completion: rawPricing.completion } : {}),
          ...(typeof rawPricing.request === 'string' ? { request: rawPricing.request } : {}),
          ...(typeof rawPricing.image_output === 'string' ? { imageOutput: rawPricing.image_output } : {}),
        }
      : undefined;

    const isFree =
      id.endsWith(':free') ||
      id === 'openrouter/free' ||
      (modality === 'chat' &&
        Boolean(pricing) &&
        isZeroPriceString(pricing?.prompt) &&
        isZeroPriceString(pricing?.completion) &&
        isZeroPriceString(pricing?.request) &&
        isZeroPriceString(pricing?.imageOutput));

    const vMetaRaw = videoMetaById.get(id.toLowerCase());
    const videoMeta = vMetaRaw
      ? {
          ...(vMetaRaw.resolutions ? { resolutions: vMetaRaw.resolutions } : {}),
          ...(vMetaRaw.aspectRatios ? { aspectRatios: vMetaRaw.aspectRatios } : {}),
          ...(vMetaRaw.durations ? { durations: vMetaRaw.durations } : {}),
          ...(vMetaRaw.generateAudio !== undefined ? { generateAudio: vMetaRaw.generateAudio } : {}),
        }
      : undefined;

    const costPerMillion =
      parseOpenRouterPricingPerMillion(rawPricing) ??
      (isFree ? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, currency: 'USD' as const, source: 'openrouter' as const } : resolveModelPricing(id));
    const refMaxOut = maxOut ?? resolveModelReference(id).maxOutputTokens;

    out.push({
      id,
      displayName: cleanOpenRouterDisplayName(id, typeof item.name === 'string' ? item.name : undefined),
      modality,
      ...(modality === 'chat'
        ? { contextWindowTokens: inferModelContextWindow(id, rawCtx) }
        : rawCtx
          ? { contextWindowTokens: Math.round(rawCtx) }
          : {}),
      ...(refMaxOut ? { maxOutputTokens: refMaxOut } : {}),
      ...(hasReasoning ? { efforts: ['low', 'medium', 'high'] } : {}),
      ...(inputModalities ? { inputModalities } : {}),
      ...(outputModalities ? { outputModalities } : {}),
      ...(supportedVoices && supportedVoices.length > 0 ? { supportedVoices } : {}),
      ...(isFree ? { isFree: true } : {}),
      vendor: resolveVendorGroupLabel(id),
      ...(pricing && Object.keys(pricing).length > 0 ? { pricing } : {}),
      ...(costPerMillion ? { costPerMillion } : {}),
      ...(videoMeta && Object.keys(videoMeta).length > 0 ? { videoMeta } : {}),
      family: extractModelFamily(id),
      source: 'live',
    });
  }

  // Merge any video catalog items missing from /models?output_modalities=all
  for (const v of rawVideos) {
    if (!v || typeof v !== 'object' || typeof v.id !== 'string' || !v.id.trim()) continue;
    const id = v.id.trim();
    if (seen.has(id.toLowerCase())) continue;
    seen.add(id.toLowerCase());
    const meta = videoMetaById.get(id.toLowerCase());
    out.push({
      id,
      displayName: cleanOpenRouterDisplayName(id, meta?.name),
      modality: 'video',
      inputModalities: extractModalityStrings(v.input_modalities) ?? ['text'],
      outputModalities: extractModalityStrings(v.output_modalities) ?? ['video'],
      vendor: resolveVendorGroupLabel(id),
      ...(meta
        ? {
            videoMeta: {
              ...(meta.resolutions ? { resolutions: meta.resolutions } : {}),
              ...(meta.aspectRatios ? { aspectRatios: meta.aspectRatios } : {}),
              ...(meta.durations ? { durations: meta.durations } : {}),
              ...(meta.generateAudio !== undefined ? { generateAudio: meta.generateAudio } : {}),
            },
          }
        : {}),
      family: extractModelFamily(id),
      source: 'live',
    });
  }

  return out;
}

export function countModelsByModality(entries: SyncedModelEntry[]): Record<ModelModality, number> {
  const counts: Record<ModelModality, number> = {
    chat: 0,
    image: 0,
    stt: 0,
    tts: 0,
    realtime: 0,
    embedding: 0,
    video: 0,
    decision: 0,
  };
  for (const e of entries) {
    if (e.hidden) continue;
    counts[e.modality] = (counts[e.modality] ?? 0) + 1;
  }
  return counts;
}

export type ModelVisionCapability = 'supported' | 'unsupported' | 'unknown';

const VISION_EXPLICIT_TOKEN_RE = /(?:^|[-_/])(?:vision|vl|multimodal|omni|pixtral|llava|internvl|qvq)(?:$|[-_/\d])/;
const VISION_MINICPM_RE = /minicpm-v/;
const VISION_GLM_V_RE = /^glm-\d+(?:\.\d+)?v(?:$|[-_])/;
const VISION_OPENAI_RE = /^(?:gpt-4o|chatgpt-4o|gpt-4-turbo|gpt-4\.1|gpt-4\.5|gpt-5|gpt-6|o1(?!-mini)|o3(?!-mini)|o4-mini)/;
const VISION_ANTHROPIC_RE = /^claude-(?:3|4|5|opus|sonnet|haiku)/;
const VISION_GEMINI_EXCLUDE_RE = /(?:embedding|decision|imagen|veo|tts)/;
const VISION_GROK_RE = /^grok-(?:2-vision|3|4)/;
const VISION_QWEN_RE = /^qwen(?:3\.5|2\.5-vl|2-vl|3-vl|-vl|-omni)/;
const VISION_KIMI_RE = /^kimi-k2\.5/;
const VISION_LLAMA4_RE = /^llama-4/;
const VISION_DOUBAO_RE = /^doubao-seed-1[.-]6/;
const VISION_MISTRAL_RE = /^mistral-(?:small|medium|large)-3/;

const TEXT_ONLY_DEEPSEEK_RE = /^deepseek-(?:chat|reasoner|r1|v2|v3|coder)/;
const TEXT_ONLY_OPENAI_RE = /^(?:o1-mini|o3-mini|gpt-3\.5|codestral|devstral)/;
const TEXT_ONLY_QWEN_CODER_RE = /^qwen.*-coder/;
const TEXT_ONLY_GLM_RE = /^glm-4-(?:flash|air|plus)|^glm-4\.[567](?![v\d])/i;
const TEXT_ONLY_KIMI_K2_RE = /^kimi-k2(?!\.5)(?:$|[-_])/;
const TEXT_ONLY_MINIMAX_RE = /^minimax-(?:m1|m2|text)/;

function normalizeBareModelIdForVision(modelId: string): string {
  let clean = String(modelId ?? '').trim().toLowerCase();
  if (!clean) return '';
  clean = clean.replace(/^(?:cn|us|eu|ap|sg|jp|hk|global):/, '');
  clean = clean.replace(/:(?:free|beta|extended|thinking|online|nitro|floor|exacto|batch)$/i, '');
  clean = clean.replace(/@(?:default|latest|\d{8})$/i, '');
  const slash = clean.lastIndexOf('/');
  if (slash >= 0) clean = clean.slice(slash + 1);
  return clean;
}

export function inferModelVisionCapability(
  modelId: string,
  opts?: { inputModalities?: readonly string[] },
): ModelVisionCapability {
  const mods = Array.isArray(opts?.inputModalities)
    ? opts!.inputModalities!.map((m) => String(m ?? '').trim().toLowerCase()).filter(Boolean)
    : [];
  if (mods.length > 0) {
    return mods.includes('image') || mods.includes('vision') ? 'supported' : 'unsupported';
  }

  const bare = normalizeBareModelIdForVision(modelId);
  if (!bare) return 'unknown';

  const hasExplicitVisionMarker =
    VISION_EXPLICIT_TOKEN_RE.test(bare) ||
    VISION_MINICPM_RE.test(bare) ||
    VISION_GLM_V_RE.test(bare);

  // Explicit text-only models (unless overridden by explicit vision/vl token)
  if (bare === 'demo' || bare.startsWith('rokbot-demo-')) return 'unsupported';
  if (!hasExplicitVisionMarker) {
    if (
      TEXT_ONLY_DEEPSEEK_RE.test(bare) ||
      TEXT_ONLY_OPENAI_RE.test(bare) ||
      TEXT_ONLY_QWEN_CODER_RE.test(bare) ||
      TEXT_ONLY_GLM_RE.test(bare) ||
      TEXT_ONLY_KIMI_K2_RE.test(bare) ||
      TEXT_ONLY_MINIMAX_RE.test(bare)
    ) {
      return 'unsupported';
    }
  }

  // Explicit native-vision models
  if (hasExplicitVisionMarker) return 'supported';
  if (
    VISION_OPENAI_RE.test(bare) ||
    VISION_ANTHROPIC_RE.test(bare) ||
    (bare.startsWith('gemini-') && !VISION_GEMINI_EXCLUDE_RE.test(bare)) ||
    VISION_GROK_RE.test(bare) ||
    VISION_QWEN_RE.test(bare) ||
    VISION_KIMI_RE.test(bare) ||
    VISION_LLAMA4_RE.test(bare) ||
    VISION_DOUBAO_RE.test(bare) ||
    VISION_MISTRAL_RE.test(bare)
  ) {
    return 'supported';
  }

  return 'unknown';
}

export function modelSupportsNativeVision(
  modelId: string,
  opts?: { inputModalities?: readonly string[] },
): boolean {
  return inferModelVisionCapability(modelId, opts) === 'supported';
}

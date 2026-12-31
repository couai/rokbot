import type { EffortLevel, ModelProfile, ModelProvider, ModelRoutingConfig, SyncedModelEntry } from '@rokbot/protocol';
import { resolveModelCapabilities } from './providers/model-policy.js';
import type { HostDatabase } from '../storage/db.js';
import { badRequest, notFound } from '../util/http.js';
import { classifyModelModality, extractModelFamily, inferModelContextWindow } from './model-catalog.js';
import { findCommonProviderById, VOLCENGINE_AGENT_PLAN } from './provider-catalog.js';
import { ProviderPluginManager } from './provider-plugins.js';
import {
  maskApiKeyPreview,
  normalizeApiKeyInput,
  normalizeOpenRouterBaseUrl,
  resolveActiveProviderCredentials,
} from './router.js';

export interface FreeModelPreset {
  id: string;
  name: string;
  apiFormat: 'openai';
  baseUrl: string;
  requiresKey: boolean;
  models: string[];
  badge: string;
  description: string;
  descriptionZh: string;
  docsUrl: string;
}

export const FREE_MODEL_PRESETS: readonly FreeModelPreset[] = [
  {
    id: 'openrouter-free',
    name: 'OpenRouter Free',
    apiFormat: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    requiresKey: true,
    models: [
      'deepseek/deepseek-r1:free',
      'google/gemini-2.5-flash-exp:free',
      'meta-llama/llama-3.3-70b-instruct:free',
      'qwen/qwen3-235b-a22b:free',
    ],
    badge: 'Free :free',
    description: 'Zero-cost community models via OpenRouter :free endpoints.',
    descriptionZh: '通过 OpenRouter :free 路由免费调用 DeepSeek R1、Gemini、Llama 与 Qwen3。',
    docsUrl: 'https://openrouter.ai/keys',
  },
  {
    id: 'groq-free',
    name: 'Groq Free Tier',
    apiFormat: 'openai',
    baseUrl: 'https://api.groq.com/openai/v1',
    requiresKey: true,
    models: ['llama-3.3-70b-versatile', 'qwen-qwq-32b'],
    badge: 'Ultra Fast',
    description: 'High-speed LPU inference free tier for Llama 3.3 and Qwen QwQ.',
    descriptionZh: 'Groq LPU 超高速推理免费额度，支持 Llama 3.3 70B 与 Qwen QwQ 32B。',
    docsUrl: 'https://console.groq.com/keys',
  },
  {
    id: 'github-models',
    name: 'GitHub Models Free',
    apiFormat: 'openai',
    baseUrl: 'https://models.inference.ai.azure.com',
    requiresKey: true,
    models: ['gpt-4o-mini', 'DeepSeek-R1'],
    badge: 'GitHub PAT',
    description: 'Connect with a GitHub Personal Access Token for GPT-4o-mini & DeepSeek-R1.',
    descriptionZh: '使用 GitHub PAT 免费接入 GPT-4o-mini 与 DeepSeek-R1。',
    docsUrl: 'https://github.com/marketplace/models',
  },
  {
    id: 'gemini-free',
    name: 'Google AI Studio',
    apiFormat: 'openai',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    requiresKey: true,
    models: ['gemini-2.5-flash', 'gemini-2.5-pro'],
    badge: 'Gemini Free',
    description: 'Google AI Studio OpenAI-compatible endpoint for Gemini 2.5 Flash & Pro.',
    descriptionZh: 'Google AI Studio OpenAI 兼容接口，免费接入 Gemini 2.5 Flash / Pro。',
    docsUrl: 'https://aistudio.google.com/apikey',
  },
  {
    id: 'siliconflow-free',
    name: 'SiliconFlow 硅基流动免费区',
    apiFormat: 'openai',
    baseUrl: 'https://api.siliconflow.cn/v1',
    requiresKey: true,
    models: [
      'Qwen/Qwen2.5-7B-Instruct',
      'THUDM/glm-4-9b-chat',
      'deepseek-ai/DeepSeek-R1-Distill-Qwen-7B',
    ],
    badge: '国内直连',
    description: 'SiliconFlow free inference tier for Qwen2.5, GLM-4 and DeepSeek R1 Distill.',
    descriptionZh: '硅基流动免费推理专区，支持 Qwen2.5-7B、GLM-4-9B 与 DeepSeek-R1 蒸馏版。',
    docsUrl: 'https://cloud.siliconflow.cn/account/ak',
  },
  {
    id: 'cerebras-free',
    name: 'Cerebras Free',
    apiFormat: 'openai',
    baseUrl: 'https://api.cerebras.ai/v1',
    requiresKey: true,
    models: ['llama-3.3-70b', 'qwen-3-32b'],
    badge: 'Wafer Speed',
    description: 'Cerebras Cloud free tier for ultra-low-latency Llama & Qwen inference.',
    descriptionZh: 'Cerebras 晶圆级超低延迟免费推理接口，支持 Llama 3.3 70B 与 Qwen 3 32B。',
    docsUrl: 'https://cloud.cerebras.ai/',
  },
  {
    id: 'deepseek-official',
    name: 'DeepSeek 官方',
    apiFormat: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    requiresKey: true,
    models: ['deepseek-chat', 'deepseek-reasoner'],
    badge: 'Official',
    description: 'Official DeepSeek V3 (deepseek-chat) and R1 (deepseek-reasoner) API.',
    descriptionZh: 'DeepSeek 官方 API，支持 deepseek-chat (V3) 与 deepseek-reasoner (R1)。',
    docsUrl: 'https://platform.deepseek.com/api_keys',
  },
  {
    id: 'ollama-local',
    name: 'Ollama 本地模型',
    apiFormat: 'openai',
    baseUrl: 'http://host.docker.internal:11434/v1',
    requiresKey: false,
    models: ['qwen2.5:7b', 'llama3.2'],
    badge: 'Local · No Key',
    description: 'Local Ollama server via host.docker.internal:11434 (no API key needed).',
    descriptionZh: '本地 Ollama 服务（免 API Key），默认连接 host.docker.internal:11434。',
    docsUrl: 'https://ollama.com/',
  },
  {
    id: 'lmstudio-local',
    name: 'LM Studio 本地',
    apiFormat: 'openai',
    baseUrl: 'http://host.docker.internal:1234/v1',
    requiresKey: false,
    models: ['local-model'],
    badge: 'Local · No Key',
    description: 'Local LM Studio OpenAI-compatible server on port 1234 (no API key needed).',
    descriptionZh: '本地 LM Studio 服务（免 API Key），默认连接 host.docker.internal:1234。',
    docsUrl: 'https://lmstudio.ai/',
  },
];

export interface QuickConnectBody {
  presetId?: string;
  id?: string;
  apiKey?: string;
  model?: string;
  models?: string[];
  decisionModel?: string;
  baseUrl?: string;
  name?: string;
  providerId?: string;
  setAsDefault?: boolean;
  setAsDecisionGate?: boolean;
}

export interface SanitizedModelConfigSummary {
  version: 1;
  providers: Array<{
    id: string;
    name: string;
    apiFormat: string;
    baseUrl: string;
    hasApiKey: boolean;
    keyPreview?: string;
    apiKeys?: Array<{
      id: string;
      label?: string;
      hasApiKey: boolean;
      keyPreview?: string;
      protocol: 'any' | 'openai' | 'openai-responses' | 'anthropic';
      concurrencyLimit?: number;
      spendLimitUsd?: number;
      active: boolean;
    }>;
    authType?: ModelProvider['authType'];
    oauthProviderId?: string;
    oauthAccountId?: string;
    accountLabel?: string;
    oauthStatus?: ModelProvider['oauthStatus'];
    oauthExpiresAtMs?: number;
  }>;
  profiles: ModelProfile[];
  defaultRoute: ModelRoutingConfig['defaultRoute'];
  botRoutes: ModelRoutingConfig['botRoutes'];
  scenarioRoutes: ModelRoutingConfig['scenarioRoutes'];
  adaptiveRouting?: ModelRoutingConfig['adaptiveRouting'];
}

export interface QuickConnectResult {
  ok: true;
  presetId: string;
  providerId: string;
  profileId: string;
  profileIds: string[];
  defaultRouteChanged: boolean;
  decisionProfileId?: string;
  decisionGateChanged?: boolean;
  config: SanitizedModelConfigSummary;
  configured: boolean;
  reload: {
    revision: string;
    status: string;
    error: string | null;
    updatedAt: string;
  };
}

function slugifyModel(model: string): string {
  const s = model
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return s || 'model';
}

function makeUniqueProfileId(presetId: string, model: string, existingIds: Set<string>): string {
  const base = `prof-${presetId}-${slugifyModel(model)}`.slice(0, 64);
  if (!existingIds.has(base)) {
    existingIds.add(base);
    return base;
  }
  let idx = 2;
  while (existingIds.has(`${base}-${idx}`)) idx += 1;
  const candidate = `${base}-${idx}`;
  existingIds.add(candidate);
  return candidate;
}

export function sanitizeModelConfig(config: ModelRoutingConfig): SanitizedModelConfigSummary {
  return {
    version: 1,
    providers: config.providers.map((p) => {
      const activeCred = resolveActiveProviderCredentials(p);
      const isSpecial = p.authType === 'oauth' || p.baseUrl === 'demo://local';
      const keyPreview = isSpecial ? undefined : maskApiKeyPreview(activeCred.apiKey);
      const redactedApiKeys = Array.isArray(p.apiKeys)
        ? p.apiKeys.map((k) => {
            const norm = normalizeApiKeyInput(k.apiKey);
            const kp = maskApiKeyPreview(norm);
            return {
              id: k.id,
              ...(k.label ? { label: k.label } : {}),
              hasApiKey: Boolean(norm),
              ...(kp ? { keyPreview: kp } : {}),
              protocol: k.protocol ?? 'any',
              ...(k.concurrencyLimit !== undefined ? { concurrencyLimit: k.concurrencyLimit } : {}),
              ...(k.spendLimitUsd !== undefined ? { spendLimitUsd: k.spendLimitUsd } : {}),
              active: k.active !== false,
            };
          })
        : undefined;
      return {
        id: p.id,
        name: p.name,
        apiFormat: p.apiFormat,
        baseUrl: p.baseUrl,
        hasApiKey:
          p.baseUrl === 'demo://local'
            ? true
            : p.authType === 'oauth'
              ? Boolean(p.oauthAccountId && p.oauthStatus !== 'expired')
              : Boolean(activeCred.apiKey),
        ...(keyPreview ? { keyPreview } : {}),
        ...(redactedApiKeys && redactedApiKeys.length > 0 ? { apiKeys: redactedApiKeys } : {}),
        ...(p.iconKey !== undefined ? { iconKey: p.iconKey } : {}),
        ...(p.extraEndpoints !== undefined ? { extraEndpoints: p.extraEndpoints } : {}),
        ...(p.authType !== undefined ? { authType: p.authType } : {}),
        ...(p.oauthProviderId !== undefined ? { oauthProviderId: p.oauthProviderId } : {}),
        ...(p.oauthAccountId !== undefined ? { oauthAccountId: p.oauthAccountId } : {}),
        ...(p.accountLabel !== undefined ? { accountLabel: p.accountLabel } : {}),
        ...(p.oauthStatus !== undefined ? { oauthStatus: p.oauthStatus } : {}),
        ...(p.oauthExpiresAtMs !== undefined ? { oauthExpiresAtMs: p.oauthExpiresAtMs } : {}),
      };
    }),
    profiles: config.profiles,
    defaultRoute: config.defaultRoute,
    botRoutes: config.botRoutes ?? {},
    scenarioRoutes: config.scenarioRoutes ?? {},
    ...(config.adaptiveRouting ? { adaptiveRouting: config.adaptiveRouting } : {}),
  };
}

export function getPresetById(presetId: string): FreeModelPreset | undefined {
  return FREE_MODEL_PRESETS.find((p) => p.id === presetId);
}

interface ResolvedPreset {
  id: string;
  name: string;
  iconKey?: string;
  apiFormat: 'openai' | 'openai-responses' | 'anthropic';
  baseUrl: string;
  extraEndpoints?: Record<string, string>;
  requiresKey: boolean;
  models: string[];
  websiteUrl?: string;
  mediaModels?: Array<{ id: string; displayName: string; modality: 'image' | 'video' | 'stt' | 'tts' | 'realtime' | 'decision' }>;
}

function resolveAnyPreset(db: HostDatabase, presetId: string): ResolvedPreset | undefined {
  const common = findCommonProviderById(presetId);
  if (common) {
    return {
      id: common.id,
      name: common.nameZh || common.name,
      iconKey: common.iconKey,
      apiFormat: common.apiFormat,
      baseUrl: common.baseUrl,
      ...(common.extraEndpoints ? { extraEndpoints: { ...common.extraEndpoints } } : {}),
      requiresKey: common.requiresKey,
      models: [...common.models],
      websiteUrl: common.websiteUrl,
      ...(common.mediaModels ? { mediaModels: common.mediaModels } : {}),
    };
  }
  const legacy = getPresetById(presetId);
  if (legacy) {
    return {
      id: legacy.id,
      name: legacy.name,
      apiFormat: legacy.apiFormat,
      baseUrl: legacy.baseUrl,
      requiresKey: legacy.requiresKey,
      models: [...legacy.models],
    };
  }
  const pluginMgr = new ProviderPluginManager(db);
  const manifest = pluginMgr.getManifest(presetId);
  if (manifest) {
    return {
      id: manifest.id,
      name: manifest.nameZh || manifest.name,
      apiFormat: manifest.apiFormat,
      baseUrl: manifest.baseUrl,
      requiresKey: manifest.authType === 'api-key',
      models: [...manifest.defaultModels],
      ...(manifest.websiteUrl ? { websiteUrl: manifest.websiteUrl } : {}),
      ...(manifest.mediaModels ? { mediaModels: manifest.mediaModels } : {}),
    };
  }
  return undefined;
}

/**
 * Connect a curated free/local/common provider preset or installed plugin into `model_config`.
 * Preserves existing `defaultRoute` unless `body.setAsDefault === true` and a non-decision model is connected.
 * Decision/guardrail/rerank models are classified as `modality: 'decision'`, never hijack `defaultRoute`,
 * and can bind `scenarioRoutes.decisionGate` via `body.setAsDecisionGate === true`.
 */
export function quickConnectPreset(db: HostDatabase, body: QuickConnectBody): QuickConnectResult {
  const rawPresetId =
    typeof body.presetId === 'string'
      ? body.presetId.trim()
      : typeof body.id === 'string'
        ? body.id.trim()
        : '';
  if (!rawPresetId) {
    throw badRequest('presetId is required');
  }
  const preset = resolveAnyPreset(db, rawPresetId);
  if (!preset) {
    throw notFound(`unknown model preset: ${rawPresetId}`);
  }

  const row = db.getModelConfigRow();
  const curPre = row.config;

  const providerId =
    typeof body.providerId === 'string' && body.providerId.trim()
      ? body.providerId.trim()
      : `prov-${preset.id}`;

  const existingProviderPre = curPre.providers.find((p) => p.id === providerId);
  const incomingKey = normalizeApiKeyInput(body.apiKey) ?? '';
  if (incomingKey && /^https?:\/\//i.test(incomingKey)) {
    throw badRequest('API Key 不能是网址，请粘贴有效的 API 密钥 (例如 sk-...)');
  }
  const effectiveKeyCheck =
    incomingKey || (existingProviderPre ? resolveActiveProviderCredentials(existingProviderPre).apiKey : '') || '';

  if (preset.requiresKey && !effectiveKeyCheck) {
    throw badRequest(`apiKey is required for preset: ${preset.id}`);
  }

  const baseUrl =
    typeof body.baseUrl === 'string' && body.baseUrl.trim() ? body.baseUrl.trim() : preset.baseUrl;
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(baseUrl);
  } catch {
    throw badRequest('invalid baseUrl');
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw badRequest('baseUrl must use http or https');
  }

  // Editing a quick-connect URL must not silently send a plan key to the standard Ark API (or vice versa).
  if (preset.id === VOLCENGINE_AGENT_PLAN.id || preset.id === VOLCENGINE_AGENT_PLAN.variantOf) {
    const other = preset.id === VOLCENGINE_AGENT_PLAN.id ? VOLCENGINE_AGENT_PLAN.variantOf : VOLCENGINE_AGENT_PLAN.id;
    const otherUrl = new URL(findCommonProviderById(other)!.baseUrl);
    if (parsedUrl.hostname === otherUrl.hostname && parsedUrl.pathname.replace(/\/+$/, '') === otherUrl.pathname) {
      throw badRequest('Base URL belongs to ' + other + '. Choose the matching Volcengine preset and API key.');
    }
  }

  const providerName =
    typeof body.name === 'string' && body.name.trim() ? body.name.trim() : preset.name;

  let requestedModels: string[] = [];
  if (Array.isArray(body.models)) {
    requestedModels = body.models
      .filter((m): m is string => typeof m === 'string' && m.trim().length > 0)
      .map((m) => m.trim());
  }
  if (requestedModels.length === 0 && typeof body.model === 'string' && body.model.trim()) {
    requestedModels = [body.model.trim()];
  }
  if (requestedModels.length === 0 && !Array.isArray(body.models)) {
    requestedModels = [...preset.models];
  }

  const explicitDecisionModel =
    typeof body.decisionModel === 'string' && body.decisionModel.trim() ? body.decisionModel.trim() : '';
  const decisionRequestedModels = requestedModels.filter((m) => classifyModelModality(m) === 'decision');
  const presetFirstDecisionModel = preset.mediaModels?.find((mm) => mm.modality === 'decision')?.id ?? '';
  const setAsDecisionGate = body.setAsDecisionGate === true;
  const targetDecisionModel =
    explicitDecisionModel || decisionRequestedModels[0] || (setAsDecisionGate ? presetFirstDecisionModel : '');

  const modelsToConnect = [...requestedModels];
  if (targetDecisionModel && !modelsToConnect.includes(targetDecisionModel)) {
    modelsToConnect.push(targetDecisionModel);
  }

  const setAsDefault = body.setAsDefault === true;
  const normalizedBaseUrl = normalizeOpenRouterBaseUrl(parsedUrl.toString().replace(/\/+$/, ''));

  const mutated = db.mutateModelConfig<{
    primaryChatProfileId: string;
    decisionProfileId: string;
    decisionGateChanged: boolean;
    connectedProfileIds: string[];
  }>((cur) => {
    const existingProvider = cur.providers.find((p) => p.id === providerId);
    const effectiveKey =
      incomingKey || (existingProvider ? resolveActiveProviderCredentials(existingProvider).apiKey : '') || '';
    const mergedEndpoints =
      preset.extraEndpoints || existingProvider?.extraEndpoints
        ? { ...(preset.extraEndpoints ?? {}), ...(existingProvider?.extraEndpoints ?? {}) }
        : undefined;
    let nextApiKeys: ModelProvider['apiKeys'];
    if (existingProvider?.apiKeys && existingProvider.apiKeys.length > 0) {
      if (incomingKey) {
        const actIdx = existingProvider.apiKeys.findIndex((k) => k.active !== false);
        const targetIdx = actIdx >= 0 ? actIdx : 0;
        nextApiKeys = existingProvider.apiKeys.map((k, idx) =>
          idx === targetIdx ? { ...k, apiKey: incomingKey, active: true } : k,
        );
      } else {
        nextApiKeys = existingProvider.apiKeys;
      }
    } else if (effectiveKey) {
      nextApiKeys = [
        {
          id: 'key-primary',
          apiKey: effectiveKey,
          protocol: 'any' as const,
          active: true,
        },
      ];
    }
    const nextProvider: ModelProvider = {
      ...(existingProvider ?? {}),
      id: providerId,
      name: providerName,
      apiFormat: preset.apiFormat,
      baseUrl: normalizedBaseUrl,
      ...(preset.iconKey ? { iconKey: existingProvider?.iconKey || preset.iconKey } : {}),
      ...(mergedEndpoints ? { extraEndpoints: mergedEndpoints } : {}),
      ...(preset.websiteUrl ? { websiteUrl: preset.websiteUrl } : {}),
      ...(effectiveKey ? { apiKey: effectiveKey } : {}),
      ...(nextApiKeys ? { apiKeys: nextApiKeys } : {}),
      fetchModelsList: existingProvider?.fetchModelsList ?? true,
      streamEnabled: existingProvider?.streamEnabled ?? true,
      errorHandling: existingProvider?.errorHandling ?? 'host',
    };

    const providers: ModelProvider[] = existingProvider
      ? cur.providers.map((p) => (p.id === providerId ? nextProvider : p))
      : [...cur.providers, nextProvider];

    const profiles: ModelProfile[] = [...cur.profiles];
    const existingProfileIds = new Set(profiles.map((p) => p.id));
    const connectedProfileIds: string[] = [];
    const profileIdByModel = new Map<string, string>();

    for (const modelName of modelsToConnect) {
      const existing = profiles.find((p) => p.providerId === providerId && p.model === modelName);
      if (existing) {
        connectedProfileIds.push(existing.id);
        profileIdByModel.set(modelName, existing.id);
        continue;
      }
      const id = makeUniqueProfileId(preset.id, modelName, existingProfileIds);
      const inferredEfforts = resolveModelCapabilities(modelName).efforts;
      profiles.push({
        id,
        name: `${providerName} · ${modelName}`,
        providerId,
        model: modelName,
        efforts: (inferredEfforts.length > 0
          ? ['default', ...inferredEfforts]
          : ['default', 'low', 'medium', 'high']) as EffortLevel[],
        contextWindowTokens: inferModelContextWindow(modelName),
      });
      connectedProfileIds.push(id);
      profileIdByModel.set(modelName, id);
    }

    const firstChatModel = requestedModels.find((m) => classifyModelModality(m) !== 'decision');
    const primaryChatProfileId = firstChatModel ? profileIdByModel.get(firstChatModel) ?? '' : '';
    const decisionProfileId = targetDecisionModel ? profileIdByModel.get(targetDecisionModel) ?? '' : '';

    const nextDefaultRoute =
      setAsDefault && primaryChatProfileId
        ? {
            profileId: primaryChatProfileId,
            effort: cur.defaultRoute?.effort ?? ('default' as const),
            fallbacks: cur.defaultRoute?.fallbacks ?? [],
          }
        : cur.defaultRoute;

    const nextScenarioRoutes = { ...(cur.scenarioRoutes ?? {}) };
    let decisionGateChanged = false;
    if (setAsDecisionGate && decisionProfileId) {
      nextScenarioRoutes.decisionGate = {
        profileId: decisionProfileId,
        effort: cur.scenarioRoutes?.decisionGate?.effort ?? 'default',
      };
      decisionGateChanged = true;
    }

    return {
      config: {
        version: 1,
        providers,
        profiles,
        defaultRoute: nextDefaultRoute,
        botRoutes: cur.botRoutes ?? {},
        scenarioRoutes: nextScenarioRoutes,
        ...(cur.adaptiveRouting ? { adaptiveRouting: cur.adaptiveRouting } : {}),
      },
      result: { primaryChatProfileId, decisionProfileId, decisionGateChanged, connectedProfileIds },
    };
  });

  const { primaryChatProfileId, decisionProfileId, decisionGateChanged, connectedProfileIds } = mutated.result;

  // Seed preset chat + decision + media models into model_catalog_synced_v2 so 1-click chips appear right away
  try {
    const existingV2 = db.getJsonScope<
      Record<string, { models: SyncedModelEntry[]; syncedAtMs: number; source: 'live' | 'fallback'; error?: string | null }>
    >('model_catalog_synced_v2', {});
    const prev = existingV2[providerId]?.models ?? [];
    const seen = new Set(prev.map((m) => m.id.toLowerCase()));
    const merged: SyncedModelEntry[] = [...prev];
    for (const mid of requestedModels) {
      if (!seen.has(mid.toLowerCase())) {
        seen.add(mid.toLowerCase());
        const modality = classifyModelModality(mid);
        merged.push({
          id: mid,
          displayName: mid,
          modality,
          ...(modality === 'chat' ? { contextWindowTokens: inferModelContextWindow(mid) } : {}),
          family: extractModelFamily(mid),
          source: 'builtin',
        });
      }
    }
    if (preset.mediaModels) {
      for (const mm of preset.mediaModels) {
        if (!seen.has(mm.id.toLowerCase())) {
          seen.add(mm.id.toLowerCase());
          merged.push({
            id: mm.id,
            displayName: mm.displayName,
            modality: mm.modality,
            family: extractModelFamily(mm.id),
            source: 'builtin',
          });
        }
      }
    }
    if (targetDecisionModel && !seen.has(targetDecisionModel.toLowerCase())) {
      seen.add(targetDecisionModel.toLowerCase());
      merged.push({
        id: targetDecisionModel,
        displayName: targetDecisionModel,
        modality: 'decision',
        family: extractModelFamily(targetDecisionModel),
        source: 'builtin',
      });
    }
    existingV2[providerId] = {
      models: merged,
      syncedAtMs: existingV2[providerId]?.syncedAtMs ?? Date.now(),
      source: existingV2[providerId]?.source ?? 'fallback',
    };
    db.setJsonScope('model_catalog_synced_v2', existingV2);
  } catch {
    // non-fatal
  }

  return {
    ok: true,
    presetId: preset.id,
    providerId,
    profileId: primaryChatProfileId || decisionProfileId || '',
    profileIds: connectedProfileIds,
    defaultRouteChanged: setAsDefault && Boolean(primaryChatProfileId),
    ...(decisionProfileId ? { decisionProfileId } : {}),
    ...(decisionGateChanged ? { decisionGateChanged: true } : {}),
    config: sanitizeModelConfig(mutated.config),
    configured: Boolean(mutated.config.defaultRoute),
    reload: {
      revision: String(mutated.revision),
      status: mutated.status === 'ok' ? 'applied' : mutated.status,
      error: mutated.error,
      updatedAt: mutated.updatedAt,
    },
  };
}

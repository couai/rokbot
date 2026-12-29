import type { AdaptiveTier, ModelProvider, ModelRoutingConfig, ScenarioKey, SyncedModelEntry } from '@rokbot/protocol';
import {
  createChatClassifierDecisionProvider,
  createDedicatedDecisionProvider,
  createProvider,
  detectDecisionProviderKind,
  type DecisionProvider,
} from './providers/index.js';
import { buildOAuthHeaders, resolveActiveProviderCredentials, type ProviderRuntime } from './router-credentials.js';

interface DecisionRoute {
  provider: DecisionProvider;
  providerId: string;
  model: string;
}

interface DecisionOptions {
  scenario?: ScenarioKey;
  providerId?: string;
  modelId?: string;
}

export async function resolveDecisionProvider(
  config: ModelRoutingConfig,
  runtime: ProviderRuntime,
  getSyncedCatalog: () => Record<string, { models: SyncedModelEntry[] }>,
  opts?: DecisionOptions,
): Promise<DecisionRoute | null> {
  let provCfg: ModelProvider | undefined;
  let modelId = '';
  let supportedGenerationMethods: string[] | undefined;

  if (opts?.scenario) {
    const scRoute = config.scenarioRoutes?.[opts.scenario];
    if (!scRoute?.profileId) return null;
    const profile = config.profiles.find((p) => p.id === scRoute.profileId);
    if (!profile) return null;
    provCfg = config.providers.find((p) => p.id === profile.providerId);
    modelId = profile.model;
  } else if (opts?.modelId) {
    const rawModel = opts.modelId.trim();
    if (!rawModel) return null;

    // 1) Profile ID match
    const matchedProfile = config.profiles.find((p) => p.id === rawModel);
    if (matchedProfile) {
      provCfg = config.providers.find((p) => p.id === matchedProfile.providerId);
      modelId = matchedProfile.model;
    }

    // 2) Explicit providerId hint
    if (!provCfg && opts.providerId) {
      const hintProv = config.providers.find((p) => p.id === opts.providerId);
      if (hintProv) {
        provCfg = hintProv;
        modelId = rawModel;
      }
    }

    // 3) providerId/modelId syntax
    if (!provCfg) {
      const slashIdx = rawModel.indexOf('/');
      if (slashIdx > 0) {
        const maybeProvId = rawModel.slice(0, slashIdx);
        const maybeProv = config.providers.find((p) => p.id === maybeProvId);
        if (maybeProv) {
          provCfg = maybeProv;
          modelId = rawModel.slice(slashIdx + 1).trim();
        }
      }
    }

    // 4) Search synced catalog across enabled non-demo providers
    if (!provCfg) {
      const catalog = getSyncedCatalog();
      const lowerRaw = rawModel.toLowerCase();
      for (const p of config.providers) {
        if (p.enabled === false || p.baseUrl === 'demo://local') continue;
        const entries = catalog[p.id]?.models ?? [];
        const hit = entries.find((e) => e.id.toLowerCase() === lowerRaw);
        if (hit) {
          provCfg = p;
          modelId = hit.id;
          break;
        }
      }
    }

    // 5) Vendor heuristic fallback
    if (!provCfg) {
      const enabledReal = config.providers.filter((p) => p.enabled !== false && p.baseUrl !== 'demo://local');
      if (/(?:^|\/)gemini-decision/i.test(rawModel)) {
        provCfg = enabledReal.find(
          (p) =>
            p.oauthProviderId === 'google-gemini' ||
            p.baseUrl.toLowerCase().includes('generativelanguage.googleapis.com'),
        );
      } else if (/(?:^|\/)(?:omni-moderation|text-moderation)/i.test(rawModel)) {
        provCfg = enabledReal.find(
          (p) => p.id.includes('openai') || p.baseUrl.toLowerCase().includes('api.openai.com'),
        );
      } else if (/(?:^|\/|-)rerank/i.test(rawModel)) {
        provCfg = enabledReal.find(
          (p) =>
            /cohere|jina|siliconflow/i.test(p.id) ||
            /api\.cohere\.com|api\.jina\.ai|api\.siliconflow\.cn/i.test(p.baseUrl) ||
            Boolean(p.extraEndpoints?.decision),
        );
      }
      if (!provCfg) {
        const defProf = config.defaultRoute
          ? config.profiles.find((p) => p.id === config.defaultRoute!.profileId)
          : undefined;
        provCfg =
          (defProf ? enabledReal.find((p) => p.id === defProf.providerId) : undefined) ?? enabledReal[0];
      }
      modelId = rawModel;
    }
  } else {
    return null;
  }

  if (!provCfg || !modelId || provCfg.enabled === false || provCfg.baseUrl === 'demo://local') {
    return null;
  }

  const activeCred = resolveActiveProviderCredentials(provCfg);
  let baseUrl = activeCred.baseUrl;
  let apiKey = activeCred.apiKey;
  let authMode: 'api-key' | 'oauth' = 'api-key';
  let headers: Record<string, string> | undefined = activeCred.headers ? { ...activeCred.headers } : undefined;

  if (provCfg.authType === 'oauth' && provCfg.oauthAccountId && runtime.oauthManager) {
    const meta = await runtime.oauthManager
      .resolveAccessTokenWithMeta(provCfg.oauthAccountId)
      .catch(() => null);
    if (!meta?.token) return null;
    apiKey = meta.token;
    authMode = 'oauth';
    const oauthHeaders = buildOAuthHeaders(provCfg.oauthProviderId, meta.token, meta.chatgptAccountId);
    if (oauthHeaders || provCfg.headers) {
      headers = { ...(oauthHeaders ?? {}), ...(provCfg.headers ?? {}) };
    }
  } else if (!apiKey) {
    let isLocalUrl = false;
    try {
      const host = new URL(baseUrl).hostname.toLowerCase();
      isLocalUrl = host === '127.0.0.1' || host === 'localhost' || host === '::1';
    } catch {
      isLocalUrl = false;
    }
    if (!isLocalUrl) return null;
  }

  const endpointUrl = provCfg.extraEndpoints?.decision?.trim() || undefined;
  const kind = detectDecisionProviderKind(
    {
      apiFormat: activeCred.apiFormat,
      baseUrl,
      oauthProviderId: provCfg.oauthProviderId,
      extraEndpoints: provCfg.extraEndpoints,
    },
    modelId,
    { supportedGenerationMethods },
  );
  if (kind !== 'chat-classifier') {
    return {
      providerId: provCfg.id,
      model: modelId,
      provider: createDedicatedDecisionProvider(
        kind,
        {
          id: provCfg.id,
          model: modelId,
          baseUrl,
          apiKey,
          authMode,
          ...(headers ? { headers } : {}),
          ...(endpointUrl ? { endpointUrl } : {}),
        },
        runtime.fetchImpl,
      ),
    };
  }
  const llmProvider = createProvider(
    {
      id: provCfg.id,
      name: provCfg.name,
      apiFormat: activeCred.apiFormat,
      baseUrl,
      apiKey,
      authMode,
      ...(provCfg.oauthProviderId ? { oauthProviderId: provCfg.oauthProviderId } : {}),
      ...(headers ? { headers } : {}),
    },
    runtime.fetchImpl,
  );
  return {
    providerId: provCfg.id,
    model: modelId,
    provider: createChatClassifierDecisionProvider({ id: provCfg.id, model: modelId, provider: llmProvider }),
  };
}

interface AdaptiveRouter {
  resolveDecisionProvider(opts: DecisionOptions): Promise<DecisionRoute | null>;
  recordDecisionLog(entry: {
    agentId: string;
    scenario: string;
    providerId: string;
    model: string;
    ok: boolean;
    label?: string | null;
    latencyMs?: number;
    usage?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
    error?: string;
  }): void;
}

export async function classifyAdaptiveRoute<T extends { orderedItems: { profileId: string; effort: string }[] }>(
  router: AdaptiveRouter,
  config: ModelRoutingConfig,
  base: T,
  agentId: string,
  promptText: string,
  scenario: 'adaptiveRouting' | 'workerAdaptiveRouting',
  opts?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<T & { adaptiveTier?: AdaptiveTier }> {
  const ar = config.adaptiveRouting;
  if (!ar?.enabled || !ar.classifierModel?.trim() || !ar.tiers) {
    return base;
  }
  const hasValidTier = (['simple', 'medium', 'complex'] as const).some((tier) => {
    const pid = ar.tiers?.[tier]?.profileId;
    return Boolean(pid && config.profiles.some((p) => p.id === pid));
  });
  if (!hasValidTier) return base;

  const worker = scenario === 'workerAdaptiveRouting';
  let gate: DecisionRoute | null = null;
  try {
    gate = await router.resolveDecisionProvider({
      providerId: ar.classifierProviderId,
      modelId: ar.classifierModel,
    });
    if (!gate) return base;
    const res = await gate.provider.decide({
      instruction: worker
        ? 'Classify the delegated worker task difficulty into exactly one label: simple (quick lookup, single read, trivial edit), medium (standard coding/research/writing/analysis), or complex (multi-step debugging, architecture, deep reasoning). Reply with only the label.'
        : 'Classify the user task difficulty into exactly one label: simple (quick Q&A, greetings, trivial edits), medium (standard coding/writing/analysis), or complex (multi-step debugging, architecture, deep reasoning). Reply with only the label.',
      input: promptText.slice(0, 4000),
      candidates: ['simple', 'medium', 'complex'],
      timeoutMs: opts?.timeoutMs ?? (worker ? 600 : 2500),
      signal: opts?.signal,
    });
    const label = res.label;
    router.recordDecisionLog({
      agentId,
      scenario,
      providerId: gate.providerId,
      model: gate.model,
      ok: Boolean(label),
      label,
      latencyMs: res.latencyMs,
      ...(res.usage ? { usage: res.usage } : {}),
    });
    if (label === 'simple' || label === 'medium' || label === 'complex') {
      const tierCfg = ar.tiers[label];
      if (tierCfg?.profileId && config.profiles.some((p) => p.id === tierCfg.profileId)) {
        const orderedItems = [
          { profileId: tierCfg.profileId, effort: tierCfg.effort || 'default' },
          ...base.orderedItems.filter((item) => item.profileId !== tierCfg.profileId),
        ];
        return { ...base, orderedItems, adaptiveTier: label };
      }
    }
  } catch (err) {
    if (gate) {
      router.recordDecisionLog({
        agentId,
        scenario,
        providerId: gate.providerId,
        model: gate.model,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    // Fail-safe: adaptive classification errors/timeouts always fall back to base route.
  }
  return base;
}

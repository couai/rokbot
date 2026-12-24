import type { ModelProvider, ModelRoutingConfig, ModelSummaryResponse } from '@rokbot/protocol';
import { api } from '@/transport';
import type { HostModelCatalogItem } from '@/components/common/HostModelPicker';

const catalogCache = new Map<string, HostModelCatalogItem[]>();

export async function fetchProviderCatalogBestEffort(
  providerId: string,
  provider?: ModelProvider,
): Promise<HostModelCatalogItem[]> {
  if (!providerId) return [];
  if (catalogCache.has(providerId)) {
    return catalogCache.get(providerId) ?? [];
  }
  try {
    const res = await api.fetchModelCatalog({
      providerId,
      ...(provider ? { provider } : {}),
    });
    const rawModels = (res as { models?: unknown[] })?.models;
    if (!Array.isArray(rawModels)) return [];
    const parsed: HostModelCatalogItem[] = [];
    const seen = new Set<string>();
    for (const item of rawModels) {
      if (typeof item === 'string') {
        const id = item.trim();
        if (id && !seen.has(id)) {
          seen.add(id);
          parsed.push({ id, displayName: id, modality: 'chat' });
        }
      } else if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        const id = typeof rec.id === 'string' ? rec.id.trim() : typeof rec.model === 'string' ? rec.model.trim() : '';
        if (!id || seen.has(id)) continue;
        const modality = typeof rec.modality === 'string' ? rec.modality : 'chat';
        if (modality !== 'chat') continue;
        seen.add(id);
        parsed.push({
          id,
          displayName: typeof rec.displayName === 'string' && rec.displayName.trim() ? rec.displayName.trim() : typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : id,
          contextWindowTokens: typeof rec.contextWindowTokens === 'number' ? rec.contextWindowTokens : undefined,
          modality,
          hidden: Boolean(rec.hidden),
        });
      }
    }
    catalogCache.set(providerId, parsed);
    return parsed;
  } catch {
    return [];
  }
}

export async function enableModelProfileOnHost(params: {
  providerId: string;
  modelId: string;
  displayName?: string;
  contextWindowTokens?: number;
  config: ModelRoutingConfig | null;
  loadModelSummary: () => Promise<ModelSummaryResponse | null>;
}): Promise<{ profileId: string; config: ModelRoutingConfig }> {
  const { providerId, modelId, displayName, contextWindowTokens, loadModelSummary } = params;
  const trimmedModel = modelId.trim();
  if (!trimmedModel) {
    throw new Error('Model ID is required');
  }

  let cfg = params.config;
  if (!cfg) {
    const resp = await api.getModelConfig();
    cfg = resp.config;
  }

  const existing = cfg.profiles.find(
    (p) => p.providerId === providerId && p.model === trimmedModel,
  );
  if (existing) {
    return { profileId: existing.id, config: cfg };
  }

  const slug = trimmedModel
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'model';
  const existingIds = new Set(cfg.profiles.map((p) => p.id));
  let newId = `prof-${slug}`;
  let suffix = 2;
  while (existingIds.has(newId)) {
    newId = `prof-${slug}-${suffix++}`;
  }

  const nextProfile = {
    id: newId,
    name: displayName?.trim() || trimmedModel,
    providerId,
    model: trimmedModel,
    contextWindowTokens: contextWindowTokens && contextWindowTokens > 0 ? contextWindowTokens : 128000,
    efforts: ['default', 'low', 'medium', 'high'] as const,
  };

  const nextCfg: ModelRoutingConfig = {
    ...cfg,
    profiles: [...cfg.profiles, nextProfile as unknown as ModelRoutingConfig['profiles'][number]],
  };

  const saved = await api.updateModelConfig(nextCfg);
  await loadModelSummary().catch(() => null);
  return { profileId: newId, config: saved?.config ?? nextCfg };
}

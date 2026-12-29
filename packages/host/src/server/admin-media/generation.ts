import type { HostDatabase } from '../../storage/db.js';
import type { MediaFileConfig, MediaModelConfig, MediaProviderConfig } from '../external-services.js';
import { resolveMediaSectionFromModelProvider } from './section-resolution.js';
import { generationDefaults, resolveImageProviderEntry, resolveVideoProviderEntry } from '../media-provider-registry.js';
import { getResolvedConnections, normalizeCustomHeaders, normalizeMediaConfig } from './sections.js';

function isStaleUnkeyedAdminDefaultProvider(p: MediaProviderConfig | undefined): boolean {
  if (!p) return false;
  return (
    p.id === 'admin-image-default' &&
    p.baseUrl.replace(/\/+$/, '').toLowerCase() === 'https://api.openai.com/v1' &&
    !p.apiKey?.trim() &&
    !p.oauthAccountId?.trim()
  );
}

export function pickCodexDriverModelFromDb(db: HostDatabase, providerId?: string): string | null {
  try {
    const synced = db.getJsonScope<
      Record<string, { models?: Array<{ id?: string; modality?: string; hidden?: boolean }> }>
    >('model_catalog_synced_v2', {});
    const cfg = db.getModelConfigRow().config;
    const targetProv =
      (providerId ? cfg.providers.find((p) => p.id === providerId) : undefined) ??
      cfg.providers.find(
        (p) =>
          p.oauthProviderId === 'openai-codex' ||
          p.baseUrl.toLowerCase().includes('chatgpt.com/backend-api/codex'),
      );
    const pid = targetProv?.id || providerId || 'prov-oauth-openai-codex';
    const entries = Array.isArray(synced[pid]?.models) ? synced[pid]!.models! : [];
    const chatIds = entries
      .filter((m) => m && !m.hidden && (!m.modality || m.modality === 'chat') && typeof m.id === 'string' && m.id.trim())
      .map((m) => m.id!.trim());
    if (chatIds.includes('gpt-5.4')) return 'gpt-5.4';
    const nonMini = chatIds.find((id) => !/(?:mini|nano)$/i.test(id));
    if (nonMini) return nonMini;
    if (chatIds[0]) return chatIds[0];
    const prof = cfg.profiles.find((pr) => pr.providerId === pid && pr.model?.trim());
    return prof?.model?.trim() || null;
  } catch {
    return null;
  }
}

export function resolveGenerationConfig(
  db: HostDatabase,
  fileFallback: MediaFileConfig | null,
): MediaFileConfig | null {
  const raw = db.getJsonScope<Record<string, unknown>>('media_config', {});
  const hasImg = Boolean(raw?.imageGen && typeof raw.imageGen === 'object' && !Array.isArray(raw.imageGen));
  const hasVid = Boolean(raw?.videoGen && typeof raw.videoGen === 'object' && !Array.isArray(raw.videoGen));
  if (!hasImg && !hasVid) return fileFallback;

  const cur = normalizeMediaConfig(raw);
  const rawProviders: MediaProviderConfig[] = Array.isArray(fileFallback?.providers)
    ? [...fileFallback!.providers!]
    : [];
  const staleDefaultProvIds = new Set(
    rawProviders.filter((p) => isStaleUnkeyedAdminDefaultProvider(p)).map((p) => p.id),
  );
  let providers: MediaProviderConfig[] = rawProviders.filter((p) => !staleDefaultProvIds.has(p?.id));
  let models: MediaModelConfig[] = (Array.isArray(fileFallback?.models) ? fileFallback!.models! : []).filter(
    (m) => m && !(staleDefaultProvIds.has(m.providerId) && m.id.startsWith('admin-img:admin-image-default:')),
  );
  const defaults: NonNullable<MediaFileConfig['defaults']> = { ...(fileFallback?.defaults ?? {}) };
  if (defaults.image && defaults.image.startsWith('admin-img:admin-image-default:') && !models.some((m) => m?.id === defaults.image)) {
    delete defaults.image;
  }
  let changed = staleDefaultProvIds.size > 0;

  if (hasImg) {
    const imgSec = resolveMediaSectionFromModelProvider(
      db,
      'imageGen',
      (cur.imageGen ?? {}) as Record<string, unknown>,
      {},
    );
    const imgConns = getResolvedConnections(imgSec);
    const addedImgModels: MediaModelConfig[] = [];
    const addedImgModelIds = new Set<string>();
    const sectionEnabled = imgSec.enabled !== false;

    for (let i = 0; i < imgConns.length; i++) {
      const img = imgConns[i]!;
      if (img.enabled === false) continue;
      const imgModel = typeof img.model === 'string' ? img.model.trim() : '';
      const resolvedImg = resolveImageProviderEntry(img);
      const oauthAcctId = typeof img.oauthAccountId === 'string' ? img.oauthAccountId.trim() : '';
      const apiKey = typeof img.apiKey === 'string' ? img.apiKey.trim() : '';
      if (resolvedImg.providerKind === 'demo' || !imgModel || (!resolvedImg.baseUrl && !oauthAcctId)) continue;

      const baseProvId = resolvedImg.providerId;
      const connKey = img.id || `img-${i + 1}`;
      const mediaProvId = i === 0 && imgConns.length === 1 ? baseProvId : `${baseProvId}:${connKey}`;
      const mediaModelId =
        i === 0 && imgConns.length === 1
          ? `admin-img:${baseProvId}:${imgModel}`
          : `admin-img:${connKey}:${imgModel}`;
      const imgHeaders = normalizeCustomHeaders(img.headers);
      const provEntry: MediaProviderConfig = {
        id: mediaProvId,
        name: typeof img.providerName === 'string' ? img.providerName : String(img.provider || resolvedImg.providerKind || 'OpenAI'),
        adapter: resolvedImg.adapter,
        baseUrl: resolvedImg.baseUrl || 'https://chatgpt.com/backend-api/codex',
        enabled: sectionEnabled,
        ...(oauthAcctId ? { oauthAccountId: oauthAcctId } : {}),
        ...(apiKey && !oauthAcctId ? { apiKey } : {}),
        ...(imgHeaders ? { headers: imgHeaders } : {}),
      };
      providers = [...providers.filter((p) => p?.id !== mediaProvId), provEntry];
      const modelEntry: MediaModelConfig = {
        id: mediaModelId,
        providerId: mediaProvId,
        model: imgModel,
        kind: 'image',
        ...generationDefaults(resolvedImg.adapter, img),
        enabled: sectionEnabled,
        name: imgModel,
      };
      addedImgModels.push(modelEntry);
      addedImgModelIds.add(mediaModelId);
    }

    if (addedImgModels.length > 0) {
      models = [...addedImgModels, ...models.filter((m) => m && !addedImgModelIds.has(m.id))];
      defaults.image = addedImgModels[0]!.id;
      changed = true;
    }
  }

  if (hasVid) {
    const vidSec = resolveMediaSectionFromModelProvider(
      db,
      'videoGen',
      (cur.videoGen ?? {}) as Record<string, unknown>,
      {},
    );
    const vidConns = getResolvedConnections(vidSec);
    const addedVidModels: MediaModelConfig[] = [];
    const addedVidModelIds = new Set<string>();
    const sectionEnabled = vidSec.enabled !== false;

    for (let i = 0; i < vidConns.length; i++) {
      const vid = vidConns[i]!;
      if (vid.enabled === false) continue;
      const vidModel = typeof vid.model === 'string' ? vid.model.trim() : '';
      const resolvedVid = resolveVideoProviderEntry(vid);
      const apiKey = typeof vid.apiKey === 'string' ? vid.apiKey.trim() : '';
      if (!vidModel || !resolvedVid.baseUrl) continue;

      const baseProvId = resolvedVid.providerId;
      const connKey = vid.id || `vid-${i + 1}`;
      const vidProvKey = i === 0 && vidConns.length === 1 ? `${baseProvId}:video` : `${baseProvId}:video:${connKey}`;
      const mediaModelId =
        i === 0 && vidConns.length === 1
          ? `admin-vid:${baseProvId}:${vidModel}`
          : `admin-vid:${connKey}:${vidModel}`;
      const vidHeaders = normalizeCustomHeaders(vid.headers);
      const provEntry: MediaProviderConfig = {
        id: vidProvKey,
        name: typeof vid.providerName === 'string' ? vid.providerName : String(vid.provider || resolvedVid.providerKind || 'OpenRouter'),
        adapter: resolvedVid.adapter,
        baseUrl: resolvedVid.baseUrl,
        enabled: sectionEnabled,
        ...(apiKey ? { apiKey } : {}),
        ...(vidHeaders ? { headers: vidHeaders } : {}),
      };
      providers = [...providers.filter((p) => p?.id !== vidProvKey), provEntry];
      const modelEntry: MediaModelConfig = {
        id: mediaModelId,
        providerId: vidProvKey,
        model: vidModel,
        kind: 'video',
        ...generationDefaults(resolvedVid.adapter, vid),
        enabled: sectionEnabled,
        name: vidModel,
      };
      addedVidModels.push(modelEntry);
      addedVidModelIds.add(mediaModelId);
    }

    if (addedVidModels.length > 0) {
      models = [...addedVidModels, ...models.filter((m) => m && !addedVidModelIds.has(m.id))];
      defaults.video = addedVidModels[0]!.id;
      changed = true;
    }
  }

  if (!changed) return fileFallback;
  return {
    version: 1,
    providers,
    models,
    defaults,
  };
}

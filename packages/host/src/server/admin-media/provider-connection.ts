import type { ModelProvider } from '@rokbot/protocol';
import { resolveActiveProviderCredentials } from '../../kernel/router.js';
import type { HostDatabase } from '../../storage/db.js';
import {
  deriveMediaEndpointForProvider,
  detectMediaProviderKind,
  getMediaProviderDescriptor,
  MEDIA_SECTION_EXTRA_ENDPOINT_KEY,
  resolveMediaProviderId,
  type MediaSectionKey,
} from '../media-provider-registry.js';
import { mergeMediaSection, normalizeCustomHeaders } from './sections.js';

function resolveOAuthAccountIdForProvider(db: HostDatabase, prov: ModelProvider): string {
  if (prov.authType !== 'oauth') return '';
  const direct = typeof prov.oauthAccountId === 'string' ? prov.oauthAccountId.trim() : '';
  if (direct) return direct;
  try {
    const row = db.db
      .prepare(
        `SELECT id FROM model_oauth_accounts
         WHERE provider_id = ? AND status IN ('connected', 'expiring')
         ORDER BY is_active DESC, updated_at_ms DESC LIMIT 1`,
      )
      .get(prov.id) as { id?: string } | undefined;
    return typeof row?.id === 'string' ? row.id.trim() : '';
  } catch {
    return '';
  }
}

export function resolveSingleConnectionFromModelProvider(
  db: HostDatabase,
  kind: MediaSectionKey,
  existingSec: Record<string, unknown>,
  incomingSec: Record<string, unknown>,
): Record<string, unknown> {
  const merged = mergeMediaSection(existingSec, incomingSec);

  const hasProviderIdProp = Object.prototype.hasOwnProperty.call(incomingSec, 'providerId');
  const prevProvId = typeof existingSec.providerId === 'string' ? existingSec.providerId.trim() : '';
  const rawProvId = hasProviderIdProp
    ? (typeof incomingSec.providerId === 'string' ? incomingSec.providerId.trim() : '')
    : prevProvId;
  const providerChanged = hasProviderIdProp && rawProvId !== prevProvId;

  if (hasProviderIdProp && !rawProvId) {
    delete merged.providerId;
    delete merged.providerName;
    delete merged.oauthAccountId;
    delete merged.headers;
    if (incomingSec.clearApiKey === true || (providerChanged && !incomingSec.apiKey)) {
      merged.apiKey = '';
    }
    return merged;
  }

  if (!rawProvId) return merged;
  const prov = db.getModelConfigRow().config.providers.find((p) => p.id === rawProvId);
  if (!prov) {
    merged.oauthAccountId = '';
    if (providerChanged && !incomingSec.apiKey) {
      merged.apiKey = '';
    }
    return merged;
  }

  const cleanBase = prov.baseUrl.replace(/\/+$/, '');
  const extraEpKey = MEDIA_SECTION_EXTRA_ENDPOINT_KEY[kind];
  const explicitProvEndpoint =
    prov.extraEndpoints && typeof prov.extraEndpoints[extraEpKey] === 'string'
      ? prov.extraEndpoints[extraEpKey]!.trim()
      : '';
  const normIncomingBase = typeof incomingSec.baseUrl === 'string' ? incomingSec.baseUrl.trim().replace(/\/+$/, '') : '';
  const normExistingBase = String(existingSec.baseUrl || '').trim().replace(/\/+$/, '');
  const normIncomingEp = typeof incomingSec.endpoint === 'string' ? incomingSec.endpoint.trim().replace(/\/+$/, '') : '';
  const normExistingEp = String(existingSec.endpoint || '').trim().replace(/\/+$/, '');
  const explicitBaseOverride =
    !providerChanged &&
    normIncomingBase !== '' &&
    normIncomingBase !== normExistingBase;
  const incomingEpIsBareBase =
    normIncomingEp !== '' &&
    (normIncomingEp === cleanBase || normIncomingEp === normExistingBase || normIncomingEp === normIncomingBase);
  const explicitEpOverride =
    !providerChanged &&
    normIncomingEp !== '' &&
    normIncomingEp !== normExistingEp &&
    !incomingEpIsBareBase;

  merged.providerId = prov.id;
  merged.providerName = prov.name;

  if (kind === 'webSearch') {
    const curWsProv = typeof merged.provider === 'string' ? merged.provider.trim().toLowerCase() : '';
    if (!curWsProv || curWsProv === 'duckduckgo') {
      merged.provider = cleanBase.toLowerCase().includes('deepseek.com') ? 'deepseek-tools' : 'responses-search';
    }
    if (providerChanged || !explicitBaseOverride) {
      merged.baseUrl = cleanBase;
    }
    if (providerChanged || !explicitEpOverride) {
      merged.endpoint = explicitProvEndpoint || cleanBase;
      if (explicitProvEndpoint) {
        merged.baseUrl = explicitProvEndpoint;
      }
    }
  } else {
    const detectedKind = detectMediaProviderKind(cleanBase, prov.oauthProviderId, prov.id);
    const incomingExplicitProv =
      typeof incomingSec.provider === 'string' && incomingSec.provider.trim()
        ? incomingSec.provider.trim().toLowerCase()
        : '';
    const existingExplicitProv =
      typeof existingSec.provider === 'string' && existingSec.provider.trim()
        ? existingSec.provider.trim().toLowerCase()
        : '';
    const isBuiltinFallback = (p: string) => p === '' || p === 'host-native' || p === 'demo';
    const providerKind =
      !providerChanged && incomingExplicitProv && !isBuiltinFallback(incomingExplicitProv)
        ? resolveMediaProviderId(incomingExplicitProv, cleanBase, prov.oauthProviderId, prov.id)
        : !providerChanged && !isBuiltinFallback(existingExplicitProv)
          ? resolveMediaProviderId(existingExplicitProv, cleanBase, prov.oauthProviderId, prov.id)
          : detectedKind;
    const provDesc = getMediaProviderDescriptor(providerKind);
    const derived = deriveMediaEndpointForProvider(kind, providerKind, cleanBase);
    merged.provider = providerKind;
    if (providerChanged || !explicitBaseOverride) {
      const baseFromExtra = explicitProvEndpoint
        ? deriveMediaEndpointForProvider(kind, providerKind, explicitProvEndpoint).baseUrl
        : '';
      merged.baseUrl = baseFromExtra || derived.baseUrl;
      if (derived.url) merged.url = derived.url;
      else if (kind !== 'realtimeVoice') delete merged.url;
    }
    if (providerChanged || !explicitEpOverride) {
      merged.endpoint = explicitProvEndpoint || derived.endpoint;
      if (kind === 'realtimeVoice' && explicitProvEndpoint) {
        merged.url = explicitProvEndpoint;
        merged.baseUrl = explicitProvEndpoint;
      }
    } else if (kind === 'tts' || kind === 'stt') {
      const normalizedCustomEp = deriveMediaEndpointForProvider(kind, providerKind, normIncomingEp).endpoint;
      if (normalizedCustomEp) {
        merged.endpoint = normalizedCustomEp;
      }
    }
    if (kind === 'tts' && provDesc?.tts?.clearRedundantVoice && typeof merged.voice === 'string' && merged.voice.trim()) {
      merged.referenceId = merged.voice.trim();
    }
    if (kind === 'tts' && providerChanged && provDesc?.tts?.protocol === 'volcengine-tts') {
      merged.voice = incomingSec.voice || provDesc.tts.defaultVoice;
      delete merged.referenceId;
    }
    if (kind === 'tts' && providerChanged && provDesc?.tts?.defaultVoice === '') {
      const incVoice = typeof incomingSec.voice === 'string' ? incomingSec.voice.trim().toLowerCase() : '';
      const incRef = typeof incomingSec.referenceId === 'string' ? incomingSec.referenceId.trim().toLowerCase() : '';
      const isPlaceholderVoice = (v: string) => v === '' || v === 'alloy' || v === 'default';
      if (isPlaceholderVoice(incVoice) && isPlaceholderVoice(incRef)) {
        merged.voice = '';
        delete merged.referenceId;
      }
    }
  }

  const provHeaders = normalizeCustomHeaders(prov.headers);
  if (provHeaders) merged.headers = provHeaders;
  else delete merged.headers;

  const resolvedOAuthAcctId = resolveOAuthAccountIdForProvider(db, prov);
  if (prov.authType === 'oauth' && resolvedOAuthAcctId) {
    merged.oauthAccountId = resolvedOAuthAcctId;
    delete merged.apiKey;
  } else {
    merged.oauthAccountId = '';
    const activeKey = resolveActiveProviderCredentials(prov).apiKey ?? '';
    if (!incomingSec.apiKey) {
      merged.apiKey = activeKey;
    }
  }
  return merged;
}

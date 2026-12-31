import fs from 'node:fs';
import path from 'node:path';
import { quickConnectPreset } from '../../../kernel/model-presets.js';
import type { FetchLike } from '../../../kernel/providers/types.js';
import type { HostDatabase } from '../../../storage/db.js';
import { badRequest, forbidden, HttpError, readJson, sendJson } from '../../../util/http.js';
import { clearExternalServiceConfigCache, generateMediaImageDirect, generateMediaVideoDirect, readVoiceConfig, readWebServicesConfig, runWebSearchDirect, synthesizeSpeechDirect, transcribeAudioDirect } from '../../external-services.js';
import { MEDIA_SECTION_KEYS, type MediaSectionKey, normalizeMediaConfig, promoteMediaConnectionToUnifiedProvider, redactMediaConfig, resolveAllAdminMediaSectionsLive, resolveConnectionForTest, resolveMediaSectionFromModelProvider } from '../../admin-media-config.js';
import { fetchVoicesForProvider, getMediaProviderDescriptor, getMediaShortcutPreset, getWebSearchProviderDescriptor, MEDIA_SECTION_EXTRA_ENDPOINT_KEY, normalizeWebSearchBaseUrl, resolveImageProviderEntry, resolveMediaProviderId, resolveVideoProviderEntry } from '../../media-provider-registry.js';
import { resolveActiveProviderCredentials } from '../../../kernel/router.js';
import { syncMediaFilesFromAdminConfig, testMediaSection, writeJsonFileAtomic } from './media-helpers.js';
import type { AdminRouteContext } from './context.js';

function extractMediaOriginKey(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    return `${parsed.protocol}//${parsed.host}`.toLowerCase();
  } catch {
    return null;
  }
}

function resolveSafeMediaTestConfig(
  db: HostDatabase,
  kind: MediaSectionKey,
  stored: Record<string, unknown>,
  connectionId: string | undefined,
  overrideSec: Record<string, unknown>,
): Record<string, unknown> {
  const sec = (stored[kind] ?? {}) as Record<string, unknown>;
  const cid = typeof connectionId === 'string' ? connectionId.trim() : '';
  const foundConn =
    cid && Array.isArray(sec.connections)
      ? sec.connections.find(
          (c): c is Record<string, unknown> =>
            Boolean(c && typeof c === 'object' && (c as Record<string, unknown>).id === cid),
        )
      : undefined;
  const baseConn = foundConn ?? sec;

  const hasProvIdProp = Object.prototype.hasOwnProperty.call(overrideSec, 'providerId');
  const prevProvId = typeof baseConn.providerId === 'string' ? baseConn.providerId.trim() : '';
  const targetProvId = hasProvIdProp
    ? (typeof overrideSec.providerId === 'string' ? overrideSec.providerId.trim() : '')
    : prevProvId;
  const provChanged = hasProvIdProp && targetProvId !== prevProvId;
  const linkedProv = targetProvId
    ? db.getModelConfigRow().config.providers.find((p) => p.id === targetProvId)
    : undefined;

  const overrideUrls = [overrideSec.endpoint, overrideSec.baseUrl, overrideSec.url]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
  const explicitOverrideKey =
    typeof overrideSec.apiKey === 'string' &&
    overrideSec.apiKey.trim().length > 0 &&
    overrideSec.apiKey.trim() !== '••••••••';

  let originMismatch = false;
  if (overrideUrls.length > 0) {
    const allowedOrigins = new Set<string>();
    if (!provChanged) {
      for (const candidate of [baseConn.endpoint, baseConn.baseUrl, baseConn.url]) {
        const origin = extractMediaOriginKey(candidate);
        if (origin) allowedOrigins.add(origin);
      }
    }
    if (linkedProv) {
      const extraEpKey = MEDIA_SECTION_EXTRA_ENDPOINT_KEY[kind];
      for (const candidate of [linkedProv.baseUrl, linkedProv.extraEndpoints?.[extraEpKey]]) {
        const origin = extractMediaOriginKey(candidate);
        if (origin) allowedOrigins.add(origin);
      }
    }
    for (const u of overrideUrls) {
      const origin = extractMediaOriginKey(u);
      if (!origin) {
        throw badRequest(`Invalid endpoint URL: ${u}`);
      }
      if (allowedOrigins.size === 0 || !allowedOrigins.has(origin)) {
        originMismatch = true;
      }
    }
  }

  const merged = resolveConnectionForTest(db, kind, stored, connectionId, overrideSec);
  if (originMismatch) {
    const hasMergedSecrets = Boolean(
      (typeof merged.apiKey === 'string' && merged.apiKey.trim()) ||
        (typeof merged.oauthAccountId === 'string' && merged.oauthAccountId.trim()) ||
        (merged.headers && typeof merged.headers === 'object' && Object.keys(merged.headers).length > 0),
    );
    if (!explicitOverrideKey && hasMergedSecrets) {
      throw badRequest(
        'Overridden endpoint/baseUrl origin differs from stored connection; refusing to reuse saved credentials',
      );
    }
    delete merged.oauthAccountId;
    if (overrideSec.headers && typeof overrideSec.headers === 'object' && !Array.isArray(overrideSec.headers)) {
      merged.headers = overrideSec.headers;
    } else {
      delete merged.headers;
    }
    if (!explicitOverrideKey) {
      delete merged.apiKey;
    }
  }
  return merged;
}

export async function handleAdminMediaRoutes(ctx: AdminRouteContext): Promise<boolean> {
  const { req, res, url, method, sub, deps } = ctx;

  if (sub === '/media-config/voices' && method === 'GET') {
    const cache = deps.db.getJsonScope<Record<string, unknown>>('media_fetched_voices', {});
    const stored = normalizeMediaConfig(deps.db.getJsonScope<Record<string, unknown>>('media_config', {}));
    const ttsStored = (stored.tts ?? {}) as Record<string, unknown>;
    const activeProvider = String(ttsStored.provider || 'default');
    const activeKey = String(ttsStored.providerId || ttsStored.provider || 'default');
    const hydrateFallbackVoices = () => {
      const fromMedia = Array.isArray(ttsStored.voiceCandidates) ? ttsStored.voiceCandidates : [];
      const voiceCfg = fromMedia.length === 0 ? readVoiceConfig(deps.db.dataDir) : null;
      const cands = fromMedia.length > 0
        ? (fromMedia as Array<Record<string, unknown>>)
        : (Array.isArray(voiceCfg?.selection?.candidates)
            ? (voiceCfg!.selection!.candidates as unknown as Array<Record<string, unknown>>)
            : []);
      if (cands.length === 0) return [];
      return cands
        .filter((c) => Boolean(c && (c.referenceId || c.voice || c.id)))
        .map((c) => {
          const refId = String(c.referenceId || c.voice || c.id).trim();
          const vid = String(c.id || refId).trim();
          return {
            id: vid,
            referenceId: refId,
            voice: String(c.voice || refId).trim(),
            name: String(c.name || refId).trim(),
            ...(Array.isArray(c.languages) && c.languages.length > 0 ? { languages: c.languages } : {}),
            ...(Array.isArray(c.keywords) && c.keywords.length > 0
              ? { tags: c.keywords }
              : Array.isArray(c.tags) && c.tags.length > 0
                ? { tags: c.tags }
                : {}),
            ...(c.provider ? { provider: String(c.provider) } : {}),
            isSelf: true,
          };
        });
    };
    const existingActive = cache[activeKey] as { voices?: unknown[] } | undefined;
    if (!existingActive || !Array.isArray(existingActive.voices) || existingActive.voices.length === 0) {
      const fallbackVoices = hydrateFallbackVoices();
      if (fallbackVoices.length > 0) {
        const entry = { cacheKey: activeKey, provider: activeProvider, voices: fallbackVoices, fetchedAtMs: Date.now() };
        cache[activeKey] = entry;
      }
    }
    const providerIdFilter = (url.searchParams.get('providerId') || '').trim();
    if (providerIdFilter) {
      const entry = cache[providerIdFilter] ?? null;
      sendJson(res, 200, { ok: true, providerId: providerIdFilter, entry, cache });
      return true;
    }
    sendJson(res, 200, { ok: true, cache });
    return true;
  }

  if (sub === '/media-config/voices/fetch' && method === 'POST') {
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const fetchFn = deps.fetchImpl ?? (globalThis.fetch as FetchLike);
    const stored = normalizeMediaConfig(deps.db.getJsonScope<Record<string, unknown>>('media_config', {}));
    const ttsStored = (stored.tts ?? {}) as Record<string, unknown>;

    const reqProviderId = typeof body.providerId === 'string' ? body.providerId.trim() : '';
    const linkedProv = reqProviderId
      ? deps.db.getModelConfigRow().config.providers.find((p) => p.id === reqProviderId)
      : undefined;
    const explicitBaseUrl = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : '';
    const explicitApiKey =
      typeof body.apiKey === 'string' && body.apiKey.trim() && body.apiKey.trim() !== '••••••••'
        ? body.apiKey.trim()
        : '';

    let voiceBaseOriginMismatch = false;
    if (explicitBaseUrl) {
      const explicitOrigin = extractMediaOriginKey(explicitBaseUrl);
      if (!explicitOrigin) {
        throw badRequest(`Invalid baseUrl: ${explicitBaseUrl}`);
      }
      const allowedVoiceOrigins = new Set<string>();
      if (linkedProv) {
        for (const candidate of [linkedProv.baseUrl, linkedProv.extraEndpoints?.tts]) {
          const origin = extractMediaOriginKey(candidate);
          if (origin) allowedVoiceOrigins.add(origin);
        }
      } else {
        for (const candidate of [ttsStored.baseUrl, ttsStored.endpoint]) {
          const origin = extractMediaOriginKey(candidate);
          if (origin) allowedVoiceOrigins.add(origin);
        }
      }
      if (allowedVoiceOrigins.size === 0 || !allowedVoiceOrigins.has(explicitOrigin)) {
        voiceBaseOriginMismatch = true;
      }
    }

    const storedLinkedKey = linkedProv ? resolveActiveProviderCredentials(linkedProv).apiKey : '';
    const storedTtsKey = typeof ttsStored.apiKey === 'string' ? ttsStored.apiKey.trim() : '';
    const wouldInheritStoredKey = Boolean(reqProviderId ? storedLinkedKey : storedTtsKey);
    if (voiceBaseOriginMismatch && !explicitApiKey && wouldInheritStoredKey) {
      throw badRequest(
        'Overridden baseUrl origin differs from stored provider; refusing to reuse saved credentials',
      );
    }

    const baseUrl =
      explicitBaseUrl ||
      linkedProv?.baseUrl ||
      (typeof ttsStored.baseUrl === 'string' && ttsStored.baseUrl.trim()) ||
      '';
    const apiKey =
      explicitApiKey ||
      (voiceBaseOriginMismatch ? '' : storedLinkedKey || (reqProviderId ? '' : storedTtsKey));
    const rawExplicitProv = typeof body.provider === 'string' ? body.provider.trim().toLowerCase() : '';
    const providerHint = resolveMediaProviderId(
      rawExplicitProv || (linkedProv ? '' : String(ttsStored.provider || '').trim()),
      baseUrl,
      linkedProv?.oauthProviderId,
      linkedProv?.id || String(ttsStored.providerId || ''),
    );
    const scope = body.scope === 'self' || body.scope === 'popular' ? body.scope : 'all';
    const query = typeof body.query === 'string' ? body.query.trim() : '';
    const language = typeof body.language === 'string' ? body.language.trim() : '';
    const sortBy = body.sortBy === 'score' ? 'score' : 'task_count';
    const pageSize = Math.max(1, Math.min(50, Number(body.pageSize) || 24));
    const commit = body.commit === true;
    const targetModel =
      typeof body.model === 'string' && body.model.trim()
        ? body.model.trim()
        : String(ttsStored.model || '');
    const syncedModels = reqProviderId ? (deps.router.getSyncedCatalogV2()[reqProviderId]?.models ?? []) : [];
    const fromSynced = syncedModels.find(
      (m) => m.id === targetModel && Array.isArray(m.supportedVoices) && m.supportedVoices.length > 0,
    );

    let fetchResult;
    try {
      fetchResult = await fetchVoicesForProvider({
        providerKind: providerHint,
        baseUrl,
        apiKey,
        model: targetModel,
        syncedSupportedVoices: fromSynced?.supportedVoices,
        scope,
        query,
        language,
        sortBy,
        pageSize,
        fetchImpl: fetchFn,
      });
    } catch (err) {
      if (err instanceof HttpError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      if (/SSRF blocked/i.test(msg)) throw forbidden(msg);
      throw badRequest(msg);
    }

    const cacheKey = reqProviderId || fetchResult.provider || 'default';
    const fetchedAtMs = Date.now();
    if (commit) {
      const cache = deps.db.getJsonScope<Record<string, unknown>>('media_fetched_voices', {});
      cache[cacheKey] = {
        cacheKey,
        provider: fetchResult.provider,
        voices: fetchResult.voices,
        fetchedAtMs,
      };
      deps.db.setJsonScope('media_fetched_voices', cache);
    }

    sendJson(res, 200, {
      ok: true,
      cacheKey,
      provider: fetchResult.provider,
      language: language || null,
      committed: commit,
      supportsVoiceFetch: fetchResult.supportsVoiceFetch,
      supportsManualInput: fetchResult.supportsManualInput,
      ...(fetchResult.manualReason ? { manualReason: fetchResult.manualReason } : {}),
      voices: fetchResult.voices,
      fetchedAtMs,
    });
    return true;
  }

  if (sub === '/media-config/voices/save' && method === 'POST') {
    const body = (await readJson(req, 256 * 1024)) as Record<string, unknown>;
    const stored = normalizeMediaConfig(deps.db.getJsonScope<Record<string, unknown>>('media_config', {}));
    const ttsStored = (stored.tts ?? {}) as Record<string, unknown>;
    const reqProviderId = typeof body.providerId === 'string' ? body.providerId.trim() : '';
    const providerHint =
      (typeof body.provider === 'string' && body.provider.trim().toLowerCase()) ||
      String(ttsStored.provider || 'openai').trim().toLowerCase();
    const cacheKey =
      (typeof body.cacheKey === 'string' && body.cacheKey.trim()) ||
      reqProviderId ||
      String(ttsStored.providerId || '') ||
      providerHint ||
      'default';
    const mode = body.mode === 'remove' || body.mode === 'replace' ? body.mode : 'merge';

    const cache = deps.db.getJsonScope<Record<string, { cacheKey?: string; provider?: string; voices?: Array<Record<string, unknown>>; fetchedAtMs?: number }>>('media_fetched_voices', {});
    const prevEntry = cache[cacheKey] ?? (providerHint === 'fish' ? cache.fish : undefined);
    const existingList = Array.isArray(prevEntry?.voices)
      ? [...prevEntry!.voices!]
      : Array.isArray(ttsStored.voiceCandidates)
        ? [...(ttsStored.voiceCandidates as Array<Record<string, unknown>>)]
        : [];
    const keyOf = (v: Record<string, unknown>) => String(v.referenceId || v.voice || v.id || '').trim();

    let nextList: Array<Record<string, unknown>> = existingList;
    let addedCount = 0;
    let removedCount = 0;

    if (mode === 'remove') {
      const targetId = String(body.voiceId || '').trim();
      if (!targetId) throw badRequest('voiceId is required for remove mode');
      nextList = existingList.filter((v) => {
        const match =
          String(v.id || '').trim() === targetId ||
          String(v.referenceId || '').trim() === targetId ||
          String(v.voice || '').trim() === targetId;
        if (match) removedCount++;
        return !match;
      });
    } else {
      const incoming = Array.isArray(body.voices)
        ? body.voices.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
        : [];
      const normalizeVoice = (v: Record<string, unknown>) => {
        const refId = keyOf(v);
        if (!refId) return null;
        const vid = String(v.id || refId).trim();
        return {
          id: vid,
          referenceId: refId,
          voice: typeof v.voice === 'string' && v.voice.trim() ? v.voice.trim() : refId,
          name: String(v.name || refId).trim(),
          ...(typeof v.description === 'string' && v.description.trim() ? { description: v.description.trim().slice(0, 120) } : {}),
          ...(Array.isArray(v.languages) && v.languages.length > 0 ? { languages: v.languages.map(String).filter(Boolean) } : {}),
          ...(Array.isArray(v.tags) && v.tags.length > 0 ? { tags: v.tags.map(String).filter(Boolean).slice(0, 6) } : {}),
          ...(typeof v.author === 'string' && v.author.trim() ? { author: v.author.trim() } : {}),
          ...(typeof v.previewUrl === 'string' && v.previewUrl.trim() ? { previewUrl: v.previewUrl.trim() } : {}),
          ...(v.isSelf ? { isSelf: true } : {}),
          ...(v.provider || providerHint ? { provider: String(v.provider || providerHint) } : {}),
        };
      };

      if (mode === 'replace') {
        const seen = new Set<string>();
        nextList = [];
        for (const raw of incoming) {
          const norm = normalizeVoice(raw);
          if (norm && !seen.has(norm.id)) {
            seen.add(norm.id);
            nextList.push(norm);
          }
        }
        addedCount = nextList.length;
      } else {
        const seen = new Set(existingList.map(keyOf).filter(Boolean));
        nextList = [...existingList];
        for (const raw of incoming) {
          const norm = normalizeVoice(raw);
          if (norm && !seen.has(keyOf(norm))) {
            seen.add(keyOf(norm));
            nextList.push(norm);
            addedCount++;
          }
        }
      }
    }

    const now = Date.now();
    const savedEntry = {
      cacheKey,
      provider: providerHint,
      voices: nextList,
      fetchedAtMs: now,
    };
    cache[cacheKey] = savedEntry;
    if (providerHint === 'fish' || cacheKey === 'prov-fish-audio') {
      cache.fish = { ...savedEntry, cacheKey: 'fish' };
    }
    deps.db.setJsonScope('media_fetched_voices', cache);

    // Keep media_config.tts.voiceCandidates synced so switching primary TTS connection preserves the shared candidate library
    const nextMedia = {
      ...stored,
      tts: {
        ...ttsStored,
        voiceCandidates: nextList.slice(0, 60),
      },
      updatedAtMs: now,
    };
    deps.db.setJsonScope('media_config', nextMedia);

    // Sync selection.candidates in /data/voice.json (provider-agnostic, no hardcoded fish endpoint)
    try {
      const vp = path.join(deps.db.dataDir, 'voice.json');
      const existingVoice = fs.existsSync(vp) ? (JSON.parse(fs.readFileSync(vp, 'utf8')) as Record<string, unknown>) : { version: 1, enabled: true };
      const candidates = nextList.map((v) => {
        const refId = keyOf(v);
        const vid = String(v.id || refId).trim();
        return {
          id: vid,
          name: String(v.name || refId),
          ...(v.provider || providerHint ? { provider: String(v.provider || providerHint) } : {}),
          referenceId: refId,
          voice: typeof v.voice === 'string' && v.voice.trim() ? v.voice.trim() : refId,
          ...(Array.isArray(v.languages) && v.languages.length > 0 ? { languages: v.languages } : {}),
          ...(Array.isArray(v.tags) && v.tags.length > 0 ? { keywords: v.tags } : {}),
        };
      });
      existingVoice.selection = { enabled: true, candidates };
      writeJsonFileAtomic(vp, existingVoice);
      const reloaded = deps.hotReloadConfig?.('media');
      if (!reloaded) clearExternalServiceConfigCache();
    } catch {
      // non-fatal
    }

    sendJson(res, 200, {
      ok: true,
      cacheKey,
      mode,
      addedCount,
      removedCount,
      totalCount: nextList.length,
      voices: nextList,
      fetchedAtMs: now,
    });
    return true;
  }

  if (sub === '/media-config/test-tts' && method === 'POST') {
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const stored = normalizeMediaConfig(deps.db.getJsonScope<Record<string, unknown>>('media_config', {}));
    const overrideSec =
      body.config && typeof body.config === 'object' && !Array.isArray(body.config)
        ? (body.config as Record<string, unknown>)
        : {};
    const merged = resolveSafeMediaTestConfig(
      deps.db,
      'tts',
      stored,
      typeof body.connectionId === 'string' ? body.connectionId : undefined,
      overrideSec,
    );
    const text =
      (typeof body.text === 'string' && body.text.trim()) ||
      '你好，欢迎使用 RokBot 语音合成，当前正在试听音色效果。';
    const reqVoice =
      (typeof body.voice === 'string' && body.voice.trim()) ||
      (typeof body.referenceId === 'string' && body.referenceId.trim()) ||
      (typeof merged.referenceId === 'string' && merged.referenceId.trim()) ||
      (typeof merged.voice === 'string' && merged.voice.trim()) ||
      '';
    const reqSpeed =
      typeof body.speed === 'number' && Number.isFinite(body.speed)
        ? body.speed
        : typeof merged.speed === 'number' && Number.isFinite(merged.speed)
          ? merged.speed
          : 1.0;
    const endpoint = String(merged.endpoint || merged.baseUrl || '').trim();
    const providerKind = resolveMediaProviderId(
      typeof merged.provider === 'string' ? merged.provider : '',
      endpoint,
      undefined,
      typeof merged.providerId === 'string' ? merged.providerId : undefined,
    );
    const ttsDesc = getMediaProviderDescriptor(providerKind);
    const start = Date.now();
    const ttsRes = await synthesizeSpeechDirect(
      {
        version: 1,
        enabled: true,
        tts: {
          provider: providerKind,
          endpoint,
          model: String(merged.model || ttsDesc?.defaultModels?.tts || 'tts-1'),
          referenceId: ttsDesc?.tts?.clearRedundantVoice ? reqVoice : String(merged.referenceId || ''),
          voice: reqVoice,
          apiKey: typeof merged.apiKey === 'string' ? merged.apiKey : '',
          oauthAccountId: typeof merged.oauthAccountId === 'string' ? merged.oauthAccountId : undefined,
          speed: reqSpeed,
          latency: typeof merged.latency === 'string' ? merged.latency : 'balanced',
          timeoutMs: 30_000,
          ...(merged.headers && typeof merged.headers === 'object' && !Array.isArray(merged.headers)
            ? { headers: merged.headers as Record<string, string> }
            : {}),
        },
      },
      {
        text,
        voice: reqVoice || undefined,
        speed: reqSpeed,
        fetchImpl: deps.fetchImpl,
        resolveOAuthToken: deps.modelOAuth
          ? (acctId) => deps.modelOAuth!.resolveAccessTokenWithMeta(acctId)
          : undefined,
        dataDir: deps.db.dataDir,
      },
    );
    const latencyMs = Date.now() - start;
    if (!ttsRes.ok) {
      sendJson(res, 200, { ok: false, latencyMs, error: ttsRes.error });
      return true;
    }
    sendJson(res, 200, {
      ok: true,
      audioBase64: ttsRes.buffer.toString('base64'),
      contentType: ttsRes.contentType,
      bytes: ttsRes.buffer.length,
      latencyMs,
      voice: ttsRes.voice,
      model: ttsRes.model,
    });
    return true;
  }

  if (sub === '/media-config/test-stt' && method === 'POST') {
    const body = (await readJson(req, 12 * 1024 * 1024)) as Record<string, unknown>;
    const stored = normalizeMediaConfig(deps.db.getJsonScope<Record<string, unknown>>('media_config', {}));
    const overrideStt =
      body.config && typeof body.config === 'object' && !Array.isArray(body.config)
        ? (body.config as Record<string, unknown>)
        : {};
    const mergedStt = resolveSafeMediaTestConfig(
      deps.db,
      'stt',
      stored,
      typeof body.connectionId === 'string' ? body.connectionId : undefined,
      overrideStt,
    );
    const start = Date.now();

    let audioBuf: Buffer | null = null;
    let mimeType = (typeof body.mimeType === 'string' && body.mimeType.trim()) || 'audio/wav';
    let filename = (typeof body.filename === 'string' && body.filename.trim()) || 'recording.wav';
    let usedAutoSample = false;
    let expectedText: string | undefined;

    if (typeof body.audioBase64 === 'string' && body.audioBase64.trim()) {
      const cleanedB64 = body.audioBase64.replace(/^data:[^;]+;base64,/, '').trim();
      audioBuf = Buffer.from(cleanedB64, 'base64');
    } else if (typeof body.autoSampleText === 'string' && body.autoSampleText.trim()) {
      usedAutoSample = true;
      expectedText = body.autoSampleText.trim();
      const ttsStored = resolveMediaSectionFromModelProvider(
        deps.db,
        'tts',
        (stored.tts ?? {}) as Record<string, unknown>,
        {},
      );
      const ttsEp = String(ttsStored.endpoint || ttsStored.baseUrl || '').trim();
      const ttsProvider = resolveMediaProviderId(
        typeof ttsStored.provider === 'string' ? ttsStored.provider : '',
        ttsEp,
      );
      const ttsSampleDesc = getMediaProviderDescriptor(ttsProvider);
      const ttsSample = await synthesizeSpeechDirect(
        {
          version: 1,
          enabled: true,
          tts: {
            provider: ttsProvider,
            endpoint: ttsEp,
            model: String(ttsStored.model || ttsSampleDesc?.defaultModels?.tts || 'tts-1'),
            referenceId: String(ttsStored.referenceId || ''),
            voice: String(ttsStored.voice || ''),
            apiKey: typeof ttsStored.apiKey === 'string' ? ttsStored.apiKey : '',
            oauthAccountId: typeof ttsStored.oauthAccountId === 'string' ? ttsStored.oauthAccountId : undefined,
            speed: typeof ttsStored.speed === 'number' ? ttsStored.speed : 1.0,
            latency: typeof ttsStored.latency === 'string' ? ttsStored.latency : 'balanced',
            timeoutMs: 30_000,
            ...(ttsStored.headers && typeof ttsStored.headers === 'object' && !Array.isArray(ttsStored.headers)
              ? { headers: ttsStored.headers as Record<string, string> }
              : {}),
          },
        },
        {
          text: expectedText,
          fetchImpl: deps.fetchImpl,
          resolveOAuthToken: deps.modelOAuth
            ? (acctId) => deps.modelOAuth!.resolveAccessTokenWithMeta(acctId)
            : undefined,
          dataDir: deps.db.dataDir,
        },
      );
      if (!ttsSample.ok) {
        sendJson(res, 200, {
          ok: false,
          latencyMs: Date.now() - start,
          usedAutoSample: true,
          error: `TTS sample generation failed: ${ttsSample.error}`,
        });
        return true;
      }
      audioBuf = ttsSample.buffer;
      mimeType = ttsSample.contentType;
      filename = mimeType.includes('wav') ? 'sample.wav' : 'sample.mp3';
    }

    if (!audioBuf || audioBuf.length === 0) {
      throw badRequest('audioBase64 or autoSampleText is required');
    }

    const sttRes = await transcribeAudioDirect(
      {
        version: 1,
        enabled: true,
        provider: String(mergedStt.provider || 'openai'),
        endpoint: String(mergedStt.endpoint || mergedStt.baseUrl || ''),
        apiKey: typeof mergedStt.apiKey === 'string' ? mergedStt.apiKey : '',
        oauthAccountId: typeof mergedStt.oauthAccountId === 'string' ? mergedStt.oauthAccountId : undefined,
        model: String(mergedStt.model || 'whisper-1'),
        language: String(mergedStt.language || 'auto'),
        timeoutMs: 45_000,
        ...(mergedStt.headers && typeof mergedStt.headers === 'object' && !Array.isArray(mergedStt.headers)
          ? { headers: mergedStt.headers as Record<string, string> }
          : {}),
      },
      {
        audio: audioBuf,
        mimeType,
        filename,
        language: typeof body.language === 'string' && body.language.trim() ? body.language.trim() : undefined,
        fetchImpl: deps.fetchImpl,
        resolveOAuthToken: deps.modelOAuth
          ? (acctId) => deps.modelOAuth!.resolveAccessTokenWithMeta(acctId)
          : undefined,
        dataDir: deps.db.dataDir,
      },
    );
    const latencyMs = Date.now() - start;
    if (!sttRes.ok) {
      sendJson(res, 200, { ok: false, latencyMs, usedAutoSample, ...(expectedText ? { expectedText } : {}), error: sttRes.error });
      return true;
    }
    sendJson(res, 200, {
      ok: true,
      text: sttRes.text,
      language: sttRes.language,
      provider: sttRes.provider,
      latencyMs,
      usedAutoSample,
      ...(expectedText ? { expectedText } : {}),
    });
    return true;
  }

  if (sub === '/media-config/test-image' && method === 'POST') {
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const stored = normalizeMediaConfig(deps.db.getJsonScope<Record<string, unknown>>('media_config', {}));
    const overrideImg =
      body.config && typeof body.config === 'object' && !Array.isArray(body.config)
        ? (body.config as Record<string, unknown>)
        : {};
    const mergedImg = resolveSafeMediaTestConfig(
      deps.db,
      'imageGen',
      stored,
      typeof body.connectionId === 'string' ? body.connectionId : undefined,
      overrideImg,
    );
    const prompt =
      (typeof body.prompt === 'string' && body.prompt.trim()) ||
      '一只戴着墨镜在海边喝冰美式的柴犬，胶片摄影风格，阳光明媚，高清细节';
    const size = (typeof body.size === 'string' && body.size.trim()) || String(mergedImg.size || '1024x1024');
    const resolvedImg = resolveImageProviderEntry(mergedImg);
    const modelName = String(mergedImg.model || resolvedImg.defaultModel).trim();
    const start = Date.now();
    const imgRes = await generateMediaImageDirect({
      provider: {
        id: resolvedImg.providerId,
        name: String(mergedImg.providerName || mergedImg.provider || resolvedImg.providerKind || 'OpenAI'),
        adapter: resolvedImg.adapter,
        baseUrl: resolvedImg.baseUrl,
        enabled: true,
        ...(typeof mergedImg.apiKey === 'string' && mergedImg.apiKey.trim() ? { apiKey: mergedImg.apiKey.trim() } : {}),
        ...(typeof mergedImg.oauthAccountId === 'string' && mergedImg.oauthAccountId.trim()
          ? { oauthAccountId: mergedImg.oauthAccountId.trim() }
          : {}),
        ...(mergedImg.headers && typeof mergedImg.headers === 'object' && !Array.isArray(mergedImg.headers)
          ? { headers: mergedImg.headers as Record<string, string> }
          : {}),
      },
      model: modelName,
      prompt,
      size,
      timeoutMs: 90_000,
      fetchImpl: deps.fetchImpl,
      resolveOAuthToken: deps.modelOAuth
        ? (acctId) => deps.modelOAuth!.resolveAccessTokenWithMeta(acctId)
        : undefined,
      dataDir: deps.db.dataDir,
    });
    const latencyMs = Date.now() - start;
    if (!imgRes.ok) {
      sendJson(res, 200, { ok: false, latencyMs, model: modelName, error: imgRes.error });
      return true;
    }
    sendJson(res, 200, {
      ok: true,
      imageBase64: imgRes.buffer.toString('base64'),
      mimeType: imgRes.mimeType,
      bytes: imgRes.buffer.length,
      model: imgRes.model,
      providerId: imgRes.providerId,
      latencyMs,
    });
    return true;
  }

  if (sub === '/media-config/test-video' && method === 'POST') {
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const stored = normalizeMediaConfig(deps.db.getJsonScope<Record<string, unknown>>('media_config', {}));
    const overrideVid =
      body.config && typeof body.config === 'object' && !Array.isArray(body.config)
        ? (body.config as Record<string, unknown>)
        : {};
    const mergedVid = resolveSafeMediaTestConfig(
      deps.db,
      'videoGen',
      stored,
      typeof body.connectionId === 'string' ? body.connectionId : undefined,
      overrideVid,
    );
    const prompt =
      (typeof body.prompt === 'string' && body.prompt.trim()) ||
      '阳光洒在海面上的缓慢航拍镜头，海浪轻拍金色沙滩，电影感画质';
    const resolvedVid = resolveVideoProviderEntry(mergedVid);
    const modelName = String(mergedVid.model || resolvedVid.defaultModel).trim();
    const duration = Number(body.duration || mergedVid.duration || 5) || 5;
    const resolution = String(body.resolution || mergedVid.resolution || '720p').trim();
    const aspectRatio = String(body.aspectRatio || mergedVid.aspectRatio || '16:9').trim();
    const generateAudio = typeof body.generateAudio === 'boolean'
      ? body.generateAudio
      : mergedVid.generateAudio !== false;
    const start = Date.now();
    const vidRes = await generateMediaVideoDirect({
      provider: {
        id: resolvedVid.providerId,
        name: String(mergedVid.providerName || mergedVid.provider || resolvedVid.providerKind || 'OpenRouter'),
        adapter: resolvedVid.adapter,
        baseUrl: resolvedVid.baseUrl,
        enabled: true,
        ...(typeof mergedVid.apiKey === 'string' && mergedVid.apiKey.trim() ? { apiKey: mergedVid.apiKey.trim() } : {}),
        ...(mergedVid.headers && typeof mergedVid.headers === 'object' && !Array.isArray(mergedVid.headers)
          ? { headers: mergedVid.headers as Record<string, string> }
          : {}),
      },
      model: modelName,
      prompt,
      duration,
      resolution,
      aspectRatio,
      generateAudio,
      waitForCompletion: body.waitForCompletion !== false,
      timeoutMs: 90_000,
      fetchImpl: deps.fetchImpl,
      dataDir: deps.db.dataDir,
    });
    const latencyMs = Date.now() - start;
    if (!vidRes.ok) {
      sendJson(res, 200, { ok: false, latencyMs, model: modelName, error: vidRes.error });
      return true;
    }
    sendJson(res, 200, {
      ok: true,
      jobId: vidRes.jobId,
      status: vidRes.status,
      videoUrl: vidRes.videoUrl,
      pollingUrl: vidRes.pollingUrl,
      model: vidRes.model,
      providerId: vidRes.providerId,
      latencyMs,
    });
    return true;
  }

  if (sub === '/media-config/test-web-search' && method === 'POST') {
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const stored = normalizeMediaConfig(deps.db.getJsonScope<Record<string, unknown>>('media_config', {}));
    const overrideWs =
      body.config && typeof body.config === 'object' && !Array.isArray(body.config)
        ? (body.config as Record<string, unknown>)
        : {};
    const mergedWs = resolveSafeMediaTestConfig(
      deps.db,
      'webSearch',
      stored,
      typeof body.connectionId === 'string' ? body.connectionId : undefined,
      overrideWs,
    );
    const query = (typeof body.query === 'string' && body.query.trim()) || '今日 AI 科技新闻';
    const maxResults = Math.min(10, Math.max(1, Number(body.maxResults || mergedWs.maxResults || 5)));
    const rawAdapter = String(mergedWs.provider || 'duckduckgo').trim().toLowerCase();
    const wsDesc = getWebSearchProviderDescriptor(rawAdapter);
    const adapter = wsDesc?.adapter ?? (rawAdapter === 'custom' ? 'http-json' : rawAdapter);
    const rawBaseUrl = String(mergedWs.endpoint || mergedWs.baseUrl || '').trim();
    let baseUrl = normalizeWebSearchBaseUrl(adapter, rawBaseUrl);
    let apiKey = typeof mergedWs.apiKey === 'string' ? mergedWs.apiKey.trim() : '';
    let model = typeof mergedWs.model === 'string' ? mergedWs.model.trim() : '';

    if (!apiKey || (!baseUrl && wsDesc?.needsBaseUrl)) {
      const wsFile = readWebServicesConfig(deps.db.dataDir);
      const match = (wsFile?.providers ?? []).find(
        (p) => p && p.adapter === adapter && p.enabled !== false && (!model || p.model === model),
      );
      if (match) {
        if (!apiKey && match.apiKey) apiKey = match.apiKey;
        if (!baseUrl && match.baseUrl) baseUrl = match.baseUrl;
        if (!model && match.model) model = match.model;
      }
    }

    const start = Date.now();
    const wsRes = await runWebSearchDirect(
      {
        id: 'admin-web-search-test',
        adapter,
        baseUrl,
        apiKey,
        model,
        enabled: true,
        ...(mergedWs.headers && typeof mergedWs.headers === 'object' && !Array.isArray(mergedWs.headers)
          ? { headers: mergedWs.headers as Record<string, string> }
          : {}),
      },
      query,
      maxResults,
      deps.fetchImpl,
    );
    const latencyMs = Date.now() - start;
    sendJson(res, 200, {
      ok: wsRes.ok,
      answer: wsRes.answer,
      results: wsRes.results,
      provider: adapter,
      latencyMs,
      ...(wsRes.error ? { error: wsRes.error } : {}),
    });
    return true;
  }

  if (sub === '/media-config/test' && method === 'POST') {
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const rawKind = typeof body.kind === 'string' ? body.kind.trim() : '';
    if (!(MEDIA_SECTION_KEYS as readonly string[]).includes(rawKind)) {
      throw badRequest(`invalid media config kind: ${rawKind}`);
    }
    const kind = rawKind as MediaSectionKey;
    const stored = normalizeMediaConfig(deps.db.getJsonScope<Record<string, unknown>>('media_config', {}));
    const overrideSec =
      body.config && typeof body.config === 'object' && !Array.isArray(body.config)
        ? (body.config as Record<string, unknown>)
        : {};
    const mergedSec = resolveSafeMediaTestConfig(
      deps.db,
      kind,
      stored,
      typeof body.connectionId === 'string' ? body.connectionId : undefined,
      overrideSec,
    );
    const result = await testMediaSection(kind, mergedSec, deps.fetchImpl);
    sendJson(res, 200, result);
    return true;
  }

  if (sub === '/media-config/apply-shortcut' && method === 'POST') {
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const shortcutId = typeof body.shortcutId === 'string' ? body.shortcutId.trim() : '';
    const preset = getMediaShortcutPreset(shortcutId);
    if (!preset) {
      throw badRequest(`unknown media shortcut preset: ${shortcutId || '(empty)'}`);
    }
    const baseUrl = (typeof body.baseUrl === 'string' && body.baseUrl.trim()) || preset.baseUrl;
    const apiKey = typeof body.apiKey === 'string' && body.apiKey.trim() ? body.apiKey.trim() : undefined;
    const qc = quickConnectPreset(deps.db, {
      presetId: preset.catalogPresetId,
      ...(apiKey ? { apiKey } : {}),
      baseUrl,
      models: [],
      setAsDefault: false,
    });

    const extraEpsPatch: Record<string, string> = { ...(preset.extraEndpoints ?? {}) };
    if (body.extraEndpoints && typeof body.extraEndpoints === 'object' && !Array.isArray(body.extraEndpoints)) {
      for (const [k, v] of Object.entries(body.extraEndpoints as Record<string, unknown>)) {
        if (typeof v === 'string' && v.trim()) extraEpsPatch[k] = v.trim();
      }
    }
    if (Object.keys(extraEpsPatch).length > 0) {
      deps.db.mutateModelConfig((cfg) => {
        const prov = cfg.providers.find((p) => p.id === qc.providerId);
        if (prov) {
          prov.extraEndpoints = { ...extraEpsPatch, ...(prov.extraEndpoints ?? {}) };
          for (const [k, v] of Object.entries(extraEpsPatch)) {
            if (!prov.extraEndpoints[k]) prov.extraEndpoints[k] = v;
          }
        }
        return { config: cfg };
      });
    }
    const reloadedModels = deps.hotReloadConfig?.('models');
    if (!reloadedModels) deps.router.reloadFromDb();

    const requestedSections = Array.isArray(body.sections)
      ? new Set(body.sections.map((s) => String(s).trim()))
      : null;
    const selectedBindings = preset.bindings.filter(
      (b) => !requestedSections || requestedSections.size === 0 || requestedSections.has(b.section),
    );
    const bindingsToApply = selectedBindings.length > 0 ? selectedBindings : preset.bindings;

    const curRaw = deps.db.getJsonScope<Record<string, unknown>>('media_config', {});
    const cur = normalizeMediaConfig(curRaw);
    const next: Record<string, unknown> = { ...cur, updatedAtMs: Date.now() };
    const boundSections: MediaSectionKey[] = [];

    for (const binding of bindingsToApply) {
      const secKey = binding.section;
      const curSec =
        next[secKey] && typeof next[secKey] === 'object' && !Array.isArray(next[secKey])
          ? (next[secKey] as Record<string, unknown>)
          : {};
      const existingConns = Array.isArray(curSec.connections)
        ? (curSec.connections as Array<Record<string, unknown>>).filter((c) => c && typeof c === 'object')
        : [];
      const epKey = MEDIA_SECTION_EXTRA_ENDPOINT_KEY[secKey];
      const epOverride =
        extraEpsPatch[epKey] ||
        binding.endpoint ||
        '';
      const existingMatch = existingConns.find((c) => String(c.providerId || '').trim() === qc.providerId);
      const connId =
        (existingMatch && typeof existingMatch.id === 'string' && existingMatch.id.trim()) ||
        `conn-${qc.providerId}-${secKey}`;
      const incomingConn: Record<string, unknown> = {
        ...(existingMatch ?? {}),
        id: connId,
        enabled: true,
        provider: preset.providerKind,
        providerId: qc.providerId,
        model: binding.model,
        ...(epOverride ? { endpoint: epOverride } : {}),
        ...(binding.voice ? { voice: binding.voice } : {}),
        ...(binding.language ? { language: binding.language } : {}),
        ...(binding.size ? { size: binding.size } : {}),
        ...(binding.resolution ? { resolution: binding.resolution } : {}),
        ...(binding.aspectRatio ? { aspectRatio: binding.aspectRatio } : {}),
        ...(typeof binding.duration === 'number' ? { duration: binding.duration } : {}),
      };
      const others = existingConns.filter((c) => String(c.id || '') !== connId && String(c.providerId || '').trim() !== qc.providerId);
      next[secKey] = resolveMediaSectionFromModelProvider(deps.db, secKey, curSec, {
        enabled: true,
        activeConnectionId: connId,
        connections: [incomingConn, ...others],
      });
      boundSections.push(secKey);
    }

    deps.db.setJsonScope('media_config', next);
    syncMediaFilesFromAdminConfig(deps.db.dataDir, next);
    const reloadedMedia = deps.hotReloadConfig?.('media');
    if (!reloadedMedia) clearExternalServiceConfigCache();

    const liveConfig = resolveAllAdminMediaSectionsLive(deps.db);
    let voicesFetch: Record<string, unknown> | undefined;
    if (body.autoFetchVoices === true && boundSections.includes('tts')) {
      const ttsLive =
        liveConfig.tts && typeof liveConfig.tts === 'object' ? (liveConfig.tts as Record<string, unknown>) : {};
      try {
        const fetched = await fetchVoicesForProvider({
          providerKind: String(ttsLive.provider || preset.providerKind || ''),
          apiKey: typeof ttsLive.apiKey === 'string' ? ttsLive.apiKey : '',
          baseUrl: String(ttsLive.baseUrl || baseUrl || ''),
          model: String(ttsLive.model || ''),
          query: typeof body.voiceQuery === 'string' ? body.voiceQuery : '',
          language: typeof body.language === 'string' ? body.language : 'zh',
          fetchImpl: deps.fetchImpl ?? (globalThis.fetch as unknown as FetchLike),
        });
        voicesFetch = { ok: true, ...fetched } as unknown as Record<string, unknown>;
      } catch (err) {
        voicesFetch = { ok: false, error: err instanceof Error ? err.message : String(err), voices: [] };
      }
    }

    sendJson(res, 200, {
      ok: true,
      shortcutId: preset.id,
      providerId: qc.providerId,
      boundSections,
      config: redactMediaConfig(liveConfig),
      modelConfig: deps.router.getPublicResponse(true).config,
      ...(voicesFetch ? { voicesFetch } : {}),
    });
    return true;
  }

  if (sub === '/media-config/promote-provider' && method === 'POST') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const rawKind = typeof body.kind === 'string' ? body.kind.trim() : '';
    if (!(MEDIA_SECTION_KEYS as readonly string[]).includes(rawKind)) {
      throw badRequest(`invalid media config kind: ${rawKind}`);
    }
    const result = promoteMediaConnectionToUnifiedProvider(
      deps.db,
      rawKind as MediaSectionKey,
      typeof body.connectionId === 'string' ? body.connectionId : undefined,
      typeof body.name === 'string' ? body.name : undefined,
    );
    syncMediaFilesFromAdminConfig(deps.db.dataDir, result.mediaConfig);
    const reloadedModels = deps.hotReloadConfig?.('models');
    if (!reloadedModels) deps.router.reloadFromDb();
    const reloadedMedia = deps.hotReloadConfig?.('media');
    if (!reloadedMedia) clearExternalServiceConfigCache();
    sendJson(res, 200, {
      ok: true,
      providerId: result.providerId,
      providerName: result.providerName,
      config: redactMediaConfig(resolveAllAdminMediaSectionsLive(deps.db)),
      modelConfig: deps.router.getPublicResponse(true).config,
    });
    return true;
  }

  if (sub === '/media-config' && (method === 'GET' || method === 'PUT' || method === 'POST')) {
    const curRaw = deps.db.getJsonScope<Record<string, unknown>>('media_config', {});
    const cur = normalizeMediaConfig(curRaw);
    if (method === 'GET') {
      sendJson(res, 200, { ok: true, config: redactMediaConfig(resolveAllAdminMediaSectionsLive(deps.db)) });
      return true;
    }
    const patch = (await readJson(req, 128 * 1024)) as Record<string, unknown>;
    const payload =
      patch.config && typeof patch.config === 'object' && !Array.isArray(patch.config)
        ? (patch.config as Record<string, unknown>)
        : patch;
    const next: Record<string, unknown> = { ...cur, updatedAtMs: Date.now() };
    for (const key of MEDIA_SECTION_KEYS) {
      if (payload[key] && typeof payload[key] === 'object' && !Array.isArray(payload[key])) {
        next[key] = resolveMediaSectionFromModelProvider(
          deps.db,
          key,
          cur[key] as Record<string, unknown>,
          payload[key] as Record<string, unknown>,
        );
      }
    }
    deps.db.setJsonScope('media_config', next);

    // Sync Admin Media Config changes to voice.json / speech.json / media.json so external-services.ts picks them up live.
    syncMediaFilesFromAdminConfig(deps.db.dataDir, next);
    const reloaded = deps.hotReloadConfig?.('media');
    if (!reloaded) clearExternalServiceConfigCache();

    sendJson(res, 200, {
      ok: true,
      config: redactMediaConfig(next),
      pid: reloaded?.pid ?? process.pid,
      uptimeSec: reloaded?.uptimeSec ?? Math.round(process.uptime()),
    });
    return true;
  }


  return false;
}

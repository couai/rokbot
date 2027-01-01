import type { LookupAddress } from 'node:dns';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import path from 'node:path';
import type { FetchLike } from '../../../kernel/providers/types.js';
import { HostDatabase } from '../../../storage/db.js';
import { forbidden } from '../../../util/http.js';
import {
  assertSafeEndpointUrlSync,
  assertSafeFetchAddresses,
  createPinnedFetch,
  readBoundedResponseBuffer,
  type DnsLookupFn,
} from '../../../util/ssrf.js';
import { uuid } from '../../../util/ids.js';
import { clearExternalServiceConfigCache } from '../../external-services.js';
import { MEDIA_SECTION_KEYS, type MediaSectionKey, resolveAllAdminMediaSectionsLive } from '../../admin-media-config.js';
import { generationDefaults, getMediaProviderDescriptor, getWebSearchProviderDescriptor, KEY_OPTIONAL_MEDIA_PROVIDERS, normalizeWebSearchBaseUrl, resolveImageProviderEntry, resolveMediaProviderId, resolveVideoProviderEntry, SUPPORTED_WEB_SEARCH_ADAPTERS } from '../../media-provider-registry.js';

const NATIVE_FETCH = globalThis.fetch;
const NATIVE_DNS_LOOKUP = dns.lookup;

function isLiteralLoopbackUrl(parsed: URL): boolean {
  const host = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  return host === '127.0.0.1' || host === '::1' || host === 'localhost' || host.endsWith('.localhost');
}

function wrapNoRedirectFetch(fetchFn: FetchLike): FetchLike {
  return async (target, init = {}) => {
    const res = await fetchFn(target, { ...init, redirect: 'error' });
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel?.().catch(() => {});
      throw Object.assign(new Error(`unexpected redirect (HTTP ${res.status})`), {
        cause: { message: 'unexpected redirect' },
      });
    }
    return res;
  };
}

export function syncBoundMediaFromModelConfig(db: HostDatabase): void {
  const raw = db.getJsonScope<Record<string, unknown>>('media_config', {});
  const hasBoundProvider = MEDIA_SECTION_KEYS.some((key) => {
    if (key === 'webSearch') return false;
    const sec = raw[key];
    if (!sec || typeof sec !== 'object' || Array.isArray(sec)) return false;
    const rec = sec as Record<string, unknown>;
    if (typeof rec.providerId === 'string' && rec.providerId.trim()) return true;
    if (Array.isArray(rec.connections)) {
      return rec.connections.some(
        (c) => Boolean(c && typeof c === 'object' && typeof (c as Record<string, unknown>).providerId === 'string' && ((c as Record<string, unknown>).providerId as string).trim()),
      );
    }
    return false;
  });
  if (!hasBoundProvider) {
    clearExternalServiceConfigCache();
    return;
  }
  const next = { ...resolveAllAdminMediaSectionsLive(db), updatedAtMs: Date.now() };
  db.setJsonScope('media_config', next);
  syncMediaFilesFromAdminConfig(db.dataDir, next);
  clearExternalServiceConfigCache();
}

export function writeJsonFileAtomic(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.rokbot-tmp-${uuid().slice(0, 8)}`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

export function syncMediaFilesFromAdminConfig(dataDir: string, next: Record<string, unknown>): void {
  const syncJsonFile = (filename: string, mutator: (obj: Record<string, unknown>) => void) => {
    try {
      const fp = path.join(dataDir, filename);
      const existing = fs.existsSync(fp) ? (JSON.parse(fs.readFileSync(fp, 'utf8')) as Record<string, unknown>) : {};
      mutator(existing);
      writeJsonFileAtomic(fp, existing);
    } catch {
      // non-fatal if read-only or malformed
    }
  };

  const getSectionConns = (sec: Record<string, unknown>): Array<Record<string, unknown>> => {
    if (Array.isArray(sec.connections) && sec.connections.length > 0) {
      return sec.connections.filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object' && !Array.isArray(c)));
    }
    return [sec];
  };

  const sttCfg = next.stt && typeof next.stt === 'object' ? (next.stt as Record<string, unknown>) : null;
  if (
    sttCfg &&
    (typeof sttCfg.endpoint === 'string' ||
      typeof sttCfg.baseUrl === 'string' ||
      typeof sttCfg.model === 'string' ||
      typeof sttCfg.providerId === 'string' ||
      typeof sttCfg.oauthAccountId === 'string' ||
      Array.isArray(sttCfg.connections))
  ) {
    syncJsonFile('speech.json', (obj) => {
      if (typeof sttCfg.enabled === 'boolean') obj.enabled = sttCfg.enabled;
      if (typeof sttCfg.provider === 'string') obj.provider = sttCfg.provider;
      if (typeof sttCfg.providerId === 'string' && sttCfg.providerId.trim()) {
        obj.providerId = sttCfg.providerId.trim();
      } else {
        delete obj.providerId;
      }
      if (typeof sttCfg.oauthAccountId === 'string' && sttCfg.oauthAccountId.trim()) {
        obj.oauthAccountId = sttCfg.oauthAccountId.trim();
        delete obj.apiKey;
      } else {
        delete obj.oauthAccountId;
        if (typeof sttCfg.apiKey === 'string' && sttCfg.apiKey.trim()) {
          obj.apiKey = sttCfg.apiKey.trim();
        } else {
          delete obj.apiKey;
        }
      }
      if (sttCfg.headers && typeof sttCfg.headers === 'object' && !Array.isArray(sttCfg.headers) && Object.keys(sttCfg.headers).length > 0) {
        obj.headers = sttCfg.headers;
      } else {
        delete obj.headers;
      }
      if (typeof sttCfg.model === 'string') obj.model = sttCfg.model;
      if (typeof sttCfg.language === 'string') obj.language = sttCfg.language;
      const sttEp =
        (typeof sttCfg.endpoint === 'string' && sttCfg.endpoint.trim()) ||
        (typeof sttCfg.baseUrl === 'string' && sttCfg.baseUrl.trim()) ||
        '';
      if (sttEp) obj.endpoint = sttEp;
      else delete obj.endpoint;

      const sttFallbacks = getSectionConns(sttCfg)
        .slice(1)
        .filter((c) => c.enabled !== false)
        .map((c) => {
          const ep =
            (typeof c.endpoint === 'string' && c.endpoint.trim()) ||
            (typeof c.baseUrl === 'string' && c.baseUrl.trim()) ||
            '';
          if (!ep && !c.oauthAccountId && !c.providerId) return null;
          const fb: Record<string, unknown> = { enabled: true };
          if (typeof c.provider === 'string' && c.provider.trim()) fb.provider = c.provider.trim();
          if (typeof c.providerId === 'string' && c.providerId.trim()) fb.providerId = c.providerId.trim();
          if (typeof c.oauthAccountId === 'string' && c.oauthAccountId.trim()) {
            fb.oauthAccountId = c.oauthAccountId.trim();
          } else if (typeof c.apiKey === 'string' && c.apiKey.trim()) {
            fb.apiKey = c.apiKey.trim();
          }
          if (ep) fb.endpoint = ep;
          if (typeof c.model === 'string' && c.model.trim()) fb.model = c.model.trim();
          if (typeof c.language === 'string' && c.language.trim()) fb.language = c.language.trim();
          if (c.headers && typeof c.headers === 'object' && !Array.isArray(c.headers) && Object.keys(c.headers).length > 0) {
            fb.headers = c.headers;
          }
          return fb;
        })
        .filter((x): x is Record<string, unknown> => x !== null);
      if (sttFallbacks.length > 0) obj.fallbacks = sttFallbacks;
      else delete obj.fallbacks;
    });
  }

  const ttsCfg = next.tts && typeof next.tts === 'object' ? (next.tts as Record<string, unknown>) : null;
  const rtCfg =
    next.realtimeVoice && typeof next.realtimeVoice === 'object'
      ? (next.realtimeVoice as Record<string, unknown>)
      : null;
  if (ttsCfg || rtCfg) {
    syncJsonFile('voice.json', (obj) => {
      if (rtCfg && typeof rtCfg.enabled === 'boolean') obj.enabled = rtCfg.enabled;
      const ttsObj = obj.tts && typeof obj.tts === 'object' ? (obj.tts as Record<string, unknown>) : {};
      if (ttsCfg) {
        if (typeof ttsCfg.enabled === 'boolean') ttsObj.enabled = ttsCfg.enabled;
        if (typeof ttsCfg.provider === 'string') ttsObj.provider = ttsCfg.provider;
        if (typeof ttsCfg.providerId === 'string' && ttsCfg.providerId.trim()) {
          ttsObj.providerId = ttsCfg.providerId.trim();
        } else {
          delete ttsObj.providerId;
        }
        if (typeof ttsCfg.oauthAccountId === 'string' && ttsCfg.oauthAccountId.trim()) {
          ttsObj.oauthAccountId = ttsCfg.oauthAccountId.trim();
          delete ttsObj.apiKey;
        } else {
          delete ttsObj.oauthAccountId;
          if (typeof ttsCfg.apiKey === 'string' && ttsCfg.apiKey.trim()) {
            ttsObj.apiKey = ttsCfg.apiKey.trim();
          } else {
            delete ttsObj.apiKey;
          }
        }
        const ttsDesc = getMediaProviderDescriptor(typeof ttsCfg.provider === 'string' ? ttsCfg.provider : '');
        if (typeof ttsCfg.model === 'string') ttsObj.model = ttsCfg.model;
        if (typeof ttsCfg.voice === 'string') ttsObj.voice = ttsCfg.voice;
        if (typeof ttsCfg.referenceId === 'string' && ttsCfg.referenceId.trim()) {
          ttsObj.referenceId = ttsCfg.referenceId.trim();
        } else if (ttsDesc?.tts?.clearRedundantVoice && typeof ttsCfg.voice === 'string' && ttsCfg.voice.trim()) {
          ttsObj.referenceId = ttsCfg.voice.trim();
        } else {
          delete ttsObj.referenceId;
        }
        if (
          ttsDesc?.tts?.clearRedundantVoice &&
          typeof ttsObj.referenceId === 'string' &&
          ttsObj.referenceId.trim() &&
          (ttsObj.voice === 'alloy' || ttsObj.voice === ttsObj.referenceId)
        ) {
          ttsObj.voice = '';
        }
        if (typeof ttsCfg.speed === 'number') ttsObj.speed = ttsCfg.speed;
        if (ttsCfg.headers && typeof ttsCfg.headers === 'object' && !Array.isArray(ttsCfg.headers) && Object.keys(ttsCfg.headers).length > 0) {
          ttsObj.headers = ttsCfg.headers;
        } else {
          delete ttsObj.headers;
        }
        const ttsEp =
          (typeof ttsCfg.endpoint === 'string' && ttsCfg.endpoint.trim()) ||
          (typeof ttsCfg.baseUrl === 'string' && ttsCfg.baseUrl.trim()) ||
          '';
        if (ttsEp) ttsObj.endpoint = ttsEp;
        else delete ttsObj.endpoint;
        if (Array.isArray(ttsCfg.voiceCandidates) && ttsCfg.voiceCandidates.length > 0) {
          const cleanCandidates = ttsCfg.voiceCandidates
            .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
            .map((c) => {
              const refVal = String(c.referenceId || c.voice || c.id || '').trim();
              const id = String(c.id || refVal).trim();
              const name = String(c.name || id).trim();
              const langs = Array.isArray(c.languages) ? c.languages.map(String).filter(Boolean) : undefined;
              const tags = Array.isArray(c.tags)
                ? c.tags.map(String).filter(Boolean)
                : Array.isArray(c.keywords)
                  ? c.keywords.map(String).filter(Boolean)
                  : undefined;
              return {
                id,
                name,
                ...(c.provider || ttsCfg.provider ? { provider: String(c.provider || ttsCfg.provider) } : {}),
                ...(refVal ? { referenceId: refVal, voice: refVal } : {}),
                ...(langs && langs.length > 0 ? { languages: langs } : {}),
                ...(tags && tags.length > 0 ? { keywords: tags } : {}),
              };
            })
            .filter((c) => c.id.length > 0);
          if (cleanCandidates.length > 0) {
            obj.selection = { enabled: true, candidates: cleanCandidates };
          }
        }

        const ttsFallbacks = getSectionConns(ttsCfg)
          .slice(1)
          .filter((c) => c.enabled !== false)
          .map((c) => {
            const ep =
              (typeof c.endpoint === 'string' && c.endpoint.trim()) ||
              (typeof c.baseUrl === 'string' && c.baseUrl.trim()) ||
              '';
            if (!ep && !c.oauthAccountId && !c.providerId) return null;
            const prov = String(c.provider || 'openai').trim().toLowerCase();
            const fbDesc = getMediaProviderDescriptor(prov);
            let refId = typeof c.referenceId === 'string' ? c.referenceId.trim() : '';
            let voice = typeof c.voice === 'string' ? c.voice.trim() : '';
            if (fbDesc?.tts?.clearRedundantVoice) {
              if (!refId && voice && voice !== 'alloy') refId = voice;
              if (refId && (voice === 'alloy' || voice === refId)) voice = '';
            }
            const fb: Record<string, unknown> = { enabled: true, provider: prov, voice };
            if (typeof c.providerId === 'string' && c.providerId.trim()) fb.providerId = c.providerId.trim();
            if (typeof c.oauthAccountId === 'string' && c.oauthAccountId.trim()) {
              fb.oauthAccountId = c.oauthAccountId.trim();
            } else if (typeof c.apiKey === 'string' && c.apiKey.trim()) {
              fb.apiKey = c.apiKey.trim();
            }
            if (ep) fb.endpoint = ep;
            if (typeof c.model === 'string' && c.model.trim()) fb.model = c.model.trim();
            if (refId) fb.referenceId = refId;
            if (typeof c.speed === 'number' && Number.isFinite(c.speed)) fb.speed = c.speed;
            if (c.headers && typeof c.headers === 'object' && !Array.isArray(c.headers) && Object.keys(c.headers).length > 0) {
              fb.headers = c.headers;
            }
            return fb;
          })
          .filter((x): x is Record<string, unknown> => x !== null);
        if (ttsFallbacks.length > 0) obj.ttsFallbacks = ttsFallbacks;
        else delete obj.ttsFallbacks;
      }
      obj.tts = ttsObj;
    });
  }

  const imgCfg =
    next.imageGen && typeof next.imageGen === 'object' ? (next.imageGen as Record<string, unknown>) : null;
  if (imgCfg) {
    const imgConns = getSectionConns(imgCfg);
    const imgProvEntries: Array<Record<string, unknown>> = [];
    const imgModelEntries: Array<Record<string, unknown>> = [];
    for (let i = 0; i < imgConns.length; i++) {
      const c = imgConns[i]!;
      if (c.enabled === false) continue;
      const modelName = typeof c.model === 'string' ? c.model.trim() : '';
      const resolvedImg = resolveImageProviderEntry(c);
      const oauthAcctId = typeof c.oauthAccountId === 'string' ? c.oauthAccountId.trim() : '';
      const apiKey = typeof c.apiKey === 'string' ? c.apiKey.trim() : '';
      if (resolvedImg.providerKind === 'demo' || !modelName || (!resolvedImg.baseUrl && !oauthAcctId)) continue;
      const baseProvId = resolvedImg.providerId;
      const connKey = typeof c.id === 'string' && c.id.trim() ? c.id.trim() : `img-${i + 1}`;
      const mediaProvId = i === 0 && imgConns.length === 1 ? baseProvId : `${baseProvId}:${connKey}`;
      const mediaModelId =
        i === 0 && imgConns.length === 1
          ? `admin-img:${baseProvId}:${modelName}`
          : `admin-img:${connKey}:${modelName}`;
      imgProvEntries.push({
        id: mediaProvId,
        name: typeof c.providerName === 'string' ? c.providerName : String(c.provider || resolvedImg.providerKind || 'OpenAI'),
        adapter: resolvedImg.adapter,
        baseUrl: resolvedImg.baseUrl || 'https://chatgpt.com/backend-api/codex',
        enabled: imgCfg.enabled !== false && c.enabled !== false,
        ...(oauthAcctId ? { oauthAccountId: oauthAcctId } : {}),
        ...(apiKey && !oauthAcctId ? { apiKey } : {}),
        ...(c.headers && typeof c.headers === 'object' && !Array.isArray(c.headers) && Object.keys(c.headers).length > 0
          ? { headers: c.headers }
          : {}),
      });
      imgModelEntries.push({
        id: mediaModelId,
        providerId: mediaProvId,
        model: modelName,
        kind: 'image',
        ...generationDefaults(resolvedImg.adapter, c),
        enabled: imgCfg.enabled !== false && c.enabled !== false,
        name: modelName,
      });
    }
    const isStaleAdminDefaultProv = (p: Record<string, unknown> | undefined): boolean =>
      Boolean(
        p &&
          p.id === 'admin-image-default' &&
          String(p.baseUrl || '').replace(/\/+$/, '').toLowerCase() === 'https://api.openai.com/v1' &&
          !String(p.apiKey || '').trim() &&
          !String(p.oauthAccountId || '').trim(),
      );
    if (imgModelEntries.length > 0) {
      const provIds = new Set(imgProvEntries.map((p) => String(p.id)));
      const modelIds = new Set(imgModelEntries.map((m) => String(m.id)));
      syncJsonFile('media.json', (obj) => {
        obj.version = 1;
        const prevProvs = Array.isArray(obj.providers) ? (obj.providers as Array<Record<string, unknown>>) : [];
        obj.providers = [
          ...prevProvs.filter((p) => !provIds.has(String(p?.id || '')) && !isStaleAdminDefaultProv(p)),
          ...imgProvEntries,
        ];
        const prevModels = Array.isArray(obj.models) ? (obj.models as Array<Record<string, unknown>>) : [];
        obj.models = [
          ...imgModelEntries,
          ...prevModels.filter((m) => {
            const id = String(m?.id || '');
            return !modelIds.has(id) && !id.startsWith('admin-img:');
          }),
        ];
        const prevDefaults = obj.defaults && typeof obj.defaults === 'object' ? (obj.defaults as Record<string, unknown>) : {};
        obj.defaults = { ...prevDefaults, image: imgModelEntries[0]!.id };
      });
    } else if (fs.existsSync(path.join(dataDir, 'media.json'))) {
      syncJsonFile('media.json', (obj) => {
        const prevProvs = Array.isArray(obj.providers) ? (obj.providers as Array<Record<string, unknown>>) : [];
        const prevModels = Array.isArray(obj.models) ? (obj.models as Array<Record<string, unknown>>) : [];
        const nextProvs = prevProvs.filter((p) => !isStaleAdminDefaultProv(p));
        const nextModels = prevModels.filter((m) => !String(m?.id || '').startsWith('admin-img:'));
        obj.providers = nextProvs;
        obj.models = nextModels;
        if (obj.defaults && typeof obj.defaults === 'object') {
          const defs = { ...(obj.defaults as Record<string, unknown>) };
          if (typeof defs.image === 'string' && defs.image.startsWith('admin-img:')) {
            delete defs.image;
          }
          obj.defaults = defs;
        }
      });
    }
  }

  const vidCfg =
    next.videoGen && typeof next.videoGen === 'object' ? (next.videoGen as Record<string, unknown>) : null;
  if (vidCfg) {
    const vidConns = getSectionConns(vidCfg);
    const vidProvEntries: Array<Record<string, unknown>> = [];
    const vidModelEntries: Array<Record<string, unknown>> = [];
    for (let i = 0; i < vidConns.length; i++) {
      const c = vidConns[i]!;
      if (c.enabled === false) continue;
      const modelName = typeof c.model === 'string' ? c.model.trim() : '';
      const resolvedVid = resolveVideoProviderEntry(c);
      const apiKey = typeof c.apiKey === 'string' ? c.apiKey.trim() : '';
      if (!modelName || !resolvedVid.baseUrl) continue;
      const baseProvId = resolvedVid.providerId;
      const connKey = typeof c.id === 'string' && c.id.trim() ? c.id.trim() : `vid-${i + 1}`;
      const vidProvKey = i === 0 && vidConns.length === 1 ? `${baseProvId}:video` : `${baseProvId}:video:${connKey}`;
      const mediaModelId =
        i === 0 && vidConns.length === 1
          ? `admin-vid:${baseProvId}:${modelName}`
          : `admin-vid:${connKey}:${modelName}`;
      vidProvEntries.push({
        id: vidProvKey,
        name: typeof c.providerName === 'string' ? c.providerName : String(c.provider || resolvedVid.providerKind || 'OpenRouter'),
        adapter: resolvedVid.adapter,
        baseUrl: resolvedVid.baseUrl,
        enabled: vidCfg.enabled !== false && c.enabled !== false,
        ...(apiKey ? { apiKey } : {}),
        ...(c.headers && typeof c.headers === 'object' && !Array.isArray(c.headers) && Object.keys(c.headers).length > 0
          ? { headers: c.headers }
          : {}),
      });
      vidModelEntries.push({
        id: mediaModelId,
        providerId: vidProvKey,
        model: modelName,
        kind: 'video',
        ...generationDefaults(resolvedVid.adapter, c),
        enabled: vidCfg.enabled !== false && c.enabled !== false,
        name: modelName,
      });
    }
    if (vidModelEntries.length > 0) {
      const provIds = new Set(vidProvEntries.map((p) => String(p.id)));
      const modelIds = new Set(vidModelEntries.map((m) => String(m.id)));
      syncJsonFile('media.json', (obj) => {
        obj.version = 1;
        const prevProvs = Array.isArray(obj.providers) ? (obj.providers as Array<Record<string, unknown>>) : [];
        obj.providers = [...prevProvs.filter((p) => !provIds.has(String(p?.id || ''))), ...vidProvEntries];
        const prevModels = Array.isArray(obj.models) ? (obj.models as Array<Record<string, unknown>>) : [];
        obj.models = [...vidModelEntries, ...prevModels.filter((m) => !modelIds.has(String(m?.id || '')))];
        const prevDefaults = obj.defaults && typeof obj.defaults === 'object' ? (obj.defaults as Record<string, unknown>) : {};
        obj.defaults = { ...prevDefaults, video: vidModelEntries[0]!.id };
      });
    }
  }

  const wsCfg =
    next.webSearch && typeof next.webSearch === 'object' ? (next.webSearch as Record<string, unknown>) : null;
  if (wsCfg) {
    const wsConns = getSectionConns(wsCfg);
    syncJsonFile('web-services.json', (obj) => {
      obj.version = 1;
      const prevProvs = Array.isArray(obj.providers) ? [...(obj.providers as Array<Record<string, unknown>>)] : [];
      const activeIds: string[] = [];
      let primaryFetchId: string | undefined;
      for (let i = 0; i < wsConns.length; i++) {
        const c = wsConns[i]!;
        if (c.enabled === false) continue;
        const wsProvider = typeof c.provider === 'string' ? c.provider.trim().toLowerCase() : '';
        const wsDesc = getWebSearchProviderDescriptor(wsProvider);
        if (!wsDesc || !SUPPORTED_WEB_SEARCH_ADAPTERS.has(wsDesc.adapter)) continue;
        const wsAdapter = wsDesc.adapter;
        const rawWsBase =
          (typeof c.endpoint === 'string' && c.endpoint.trim()) ||
          (typeof c.baseUrl === 'string' && c.baseUrl.trim()) ||
          wsDesc.defaultBaseUrl ||
          '';
        const wsBase = normalizeWebSearchBaseUrl(wsAdapter, rawWsBase);
        if (!wsBase && wsDesc.needsBaseUrl) continue;
        const wsKey = typeof c.apiKey === 'string' ? c.apiKey.trim() : '';
        const wsModel = typeof c.model === 'string' ? c.model.trim() : '';
        const isDefaultDeepSeek =
          wsAdapter === 'deepseek-tools' && wsBase.toLowerCase().includes('api.deepseek.com');
        const managedId =
          wsConns.length === 1 && i === 0
            ? `admin-web-${wsAdapter}`
            : `admin-web-${wsAdapter}-${typeof c.id === 'string' && c.id.trim() ? c.id.trim() : i + 1}`;
        const matchIdx = prevProvs.findIndex(
          (p) =>
            p &&
            ((wsConns.length === 1 &&
              isDefaultDeepSeek &&
              (p.id === 'service-ef90c5d5' || String(p.baseUrl || '').toLowerCase().includes('api.deepseek.com'))) ||
              p.id === managedId ||
              (wsConns.length === 1 &&
                p.adapter === wsAdapter &&
                String(p.baseUrl || '').replace(/\/+$/, '').toLowerCase() === wsBase.toLowerCase() &&
                String(p.model || '') === wsModel)),
        );
        const existingProv = matchIdx >= 0 ? prevProvs[matchIdx]! : null;
        const targetId =
          (existingProv && typeof existingProv.id === 'string' && existingProv.id.trim()) ||
          (wsConns.length === 1 && isDefaultDeepSeek ? 'service-ef90c5d5' : managedId);
        const entry: Record<string, unknown> = {
          ...(existingProv ?? {}),
          id: targetId,
          name:
            (typeof c.label === 'string' && c.label.trim()) ||
            (existingProv && typeof existingProv.name === 'string' && existingProv.name.trim()) ||
            (wsAdapter === 'responses-search' && wsModel ? `Responses Search (${wsModel})` : wsDesc.label || wsAdapter),
          adapter: wsAdapter,
          baseUrl: wsBase,
          enabled: wsCfg.enabled !== false && c.enabled !== false,
          model: wsModel,
          ...(wsKey ? { apiKey: wsKey } : {}),
          ...(c.headers && typeof c.headers === 'object' && !Array.isArray(c.headers) && Object.keys(c.headers).length > 0
            ? { headers: c.headers }
            : {}),
        };
        if (matchIdx >= 0) prevProvs[matchIdx] = entry;
        else prevProvs.push(entry);
        if (wsCfg.enabled !== false && c.enabled !== false) {
          activeIds.push(targetId);
          if (!primaryFetchId && wsAdapter === 'deepseek-tools') primaryFetchId = targetId;
        }
      }
      obj.providers = prevProvs;
      const prevDefaults =
        obj.defaults && typeof obj.defaults === 'object' ? { ...(obj.defaults as Record<string, unknown>) } : {};
      if (activeIds.length > 0) {
        prevDefaults.search = activeIds[0];
        if (activeIds.length > 1) prevDefaults.searchFallbacks = activeIds.slice(1);
        else delete prevDefaults.searchFallbacks;
        if (primaryFetchId) prevDefaults.fetch = primaryFetchId;
      }
      obj.defaults = prevDefaults;
      if (!Array.isArray(obj.models)) obj.models = [];
    });
  }
}

const KEY_OPTIONAL_PROVIDERS = KEY_OPTIONAL_MEDIA_PROVIDERS;

export async function testMediaSection(
  kind: MediaSectionKey,
  cfg: Record<string, unknown>,
  fetchImpl?: FetchLike,
  lookupFn?: DnsLookupFn,
): Promise<{ ok: boolean; kind: MediaSectionKey; latencyMs: number; message: string; detail: Record<string, unknown> }> {
  const fetchFn = fetchImpl ?? (globalThis.fetch as FetchLike);
  const start = Date.now();
  const provider = typeof cfg.provider === 'string' ? cfg.provider.trim().toLowerCase() : '';
  const enabled = cfg.enabled !== false;
  const rawUrl =
    (typeof cfg.endpoint === 'string' && cfg.endpoint.trim()) ||
    (typeof cfg.baseUrl === 'string' && cfg.baseUrl.trim()) ||
    (typeof cfg.url === 'string' && cfg.url.trim()) ||
    '';
  const apiKey = typeof cfg.apiKey === 'string' ? cfg.apiKey.trim() : '';

  if (!enabled) {
    return {
      ok: false,
      kind,
      latencyMs: Date.now() - start,
      message: 'Service is disabled',
      detail: { enabled: false, provider },
    };
  }

  if (!rawUrl && KEY_OPTIONAL_PROVIDERS.has(provider)) {
    return {
      ok: true,
      kind,
      latencyMs: Date.now() - start,
      message: `Built-in provider "${provider || 'default'}" ready`,
      detail: { provider: provider || 'default', hasApiKey: Boolean(apiKey) },
    };
  }

  if (rawUrl) {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return {
        ok: false,
        kind,
        latencyMs: Date.now() - start,
        message: `Invalid endpoint URL: ${rawUrl}`,
        detail: { provider, url: rawUrl },
      };
    }
    const isWs = parsed.protocol === 'ws:' || parsed.protocol === 'wss:';
    const isHttp = parsed.protocol === 'http:' || parsed.protocol === 'https:';
    if (!isHttp && !(kind === 'realtimeVoice' && isWs)) {
      return {
        ok: false,
        kind,
        latencyMs: Date.now() - start,
        message: `Unsupported URL protocol: ${parsed.protocol}`,
        detail: { provider, protocol: parsed.protocol },
      };
    }
    if (parsed.username || parsed.password) {
      return {
        ok: false,
        kind,
        latencyMs: Date.now() - start,
        message: 'URL credentials are not allowed',
        detail: { provider, origin: parsed.origin },
      };
    }
    const isLocalHost = isLiteralLoopbackUrl(parsed);
    const hasOAuth = typeof cfg.oauthAccountId === 'string' && cfg.oauthAccountId.trim().length > 0;
    if (apiKey && /^https?:\/\//i.test(apiKey)) {
      return {
        ok: false,
        kind,
        latencyMs: Date.now() - start,
        message: 'API Key 格式无效（检测到 URL 地址），请在「模型与路由」中填写正确的 API Key',
        detail: { provider, invalidKeyFormat: true, origin: parsed.origin },
      };
    }
    if (!apiKey && !hasOAuth && !isLocalHost && !KEY_OPTIONAL_PROVIDERS.has(provider)) {
      return {
        ok: false,
        kind,
        latencyMs: Date.now() - start,
        message: 'API key is required for this provider',
        detail: { provider, hasApiKey: false, url: parsed.origin },
      };
    }
    if (isWs) {
      try {
        assertSafeEndpointUrlSync(rawUrl.replace(/^ws/i, 'http'), isLocalHost);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/SSRF blocked/i.test(msg)) throw forbidden(msg);
        return {
          ok: false,
          kind,
          latencyMs: Date.now() - start,
          message: msg,
          detail: { provider, url: rawUrl },
        };
      }
      if (hasOAuth && !apiKey) {
        return {
          ok: true,
          kind,
          latencyMs: Date.now() - start,
          message: 'OAuth-managed provider ready',
          detail: { provider, hasOAuth: true, origin: parsed.origin },
        };
      }
      return {
        ok: true,
        kind,
        latencyMs: Date.now() - start,
        message: 'Realtime WebSocket URL valid',
        detail: { provider, protocol: parsed.protocol, origin: parsed.host, hasApiKey: Boolean(apiKey) },
      };
    }

    const resolvedProvId = resolveMediaProviderId(provider, rawUrl);
    const probeCfg =
      kind === 'webSearch'
        ? getWebSearchProviderDescriptor(provider)?.probe
        : getMediaProviderDescriptor(resolvedProvId)?.probe;
    const isSttTranscriptionsRelay = kind === 'stt' && /\/transcriptions$/i.test(parsed.pathname);
    const headers: Record<string, string> = {};
    let probeUrl = parsed.toString();
    let probeMethod: 'HEAD' | 'GET' = 'HEAD';
    if (probeCfg?.strategy === 'openrouter-key-or-models') {
      probeUrl = apiKey
        ? `${parsed.origin}/api/v1/key`
        : kind === 'videoGen'
          ? `${parsed.origin}/api/v1/videos/models`
          : kind === 'tts'
            ? `${parsed.origin}/api/v1/audio/speech/models`
            : kind === 'stt'
              ? `${parsed.origin}/api/v1/audio/transcriptions/models`
              : `${parsed.origin}/api/v1/models`;
      probeMethod = 'GET';
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    } else if (probeCfg?.strategy === 'origin-get' && probeCfg.path) {
      probeUrl = `${parsed.origin}${probeCfg.path}`;
      probeMethod = 'GET';
      if (apiKey) {
        if (probeCfg.authHeader === 'xi-api-key') headers['xi-api-key'] = apiKey;
        else if (probeCfg.authHeader === 'token') headers.Authorization = `Token ${apiKey}`;
        else headers.Authorization = `Bearer ${apiKey}`;
      }
    } else if (kind === 'tts' && getMediaProviderDescriptor(resolvedProvId)?.tts?.protocol === 'volcengine-tts') {
      if (apiKey) headers['X-Api-Key'] = apiKey;
      headers['X-Api-Resource-Id'] = 'seed-tts-2.0';
    } else if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    const isCustomFetch = Boolean(fetchImpl && fetchImpl !== NATIVE_FETCH);
    const isMockedDns = dns.lookup !== NATIVE_DNS_LOOKUP;
    let resolvedAddresses: LookupAddress[] = [];
    try {
      if (!isCustomFetch || lookupFn || isMockedDns) {
        const checked = await assertSafeFetchAddresses(probeUrl, isLocalHost, lookupFn);
        resolvedAddresses = checked.addresses;
      } else {
        assertSafeEndpointUrlSync(probeUrl, isLocalHost);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/SSRF blocked/i.test(msg)) {
        throw forbidden(msg);
      }
      return {
        ok: false,
        kind,
        latencyMs: Date.now() - start,
        message: msg,
        detail: { provider, url: rawUrl },
      };
    }

    if (hasOAuth && !apiKey) {
      return {
        ok: true,
        kind,
        latencyMs: Date.now() - start,
        message: 'OAuth-managed provider ready',
        detail: { provider, hasOAuth: true, origin: parsed.origin },
      };
    }

    const transportFetch: FetchLike = !isCustomFetch
      ? (createPinnedFetch(resolvedAddresses, { defaultMethod: probeMethod }) as FetchLike)
      : wrapNoRedirectFetch(fetchFn);

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 3500);
    timer.unref?.();
    try {
      let resp = await transportFetch(probeUrl, {
        method: probeMethod,
        headers,
        redirect: 'error',
        signal: ac.signal,
      });
      if (probeMethod === 'HEAD' && resp.status === 405) {
        await resp.body?.cancel?.().catch(() => {});
        resp = await transportFetch(probeUrl, {
          method: 'GET',
          headers,
          redirect: 'error',
          signal: ac.signal,
        });
      }
      let postRelayProbe = false;
      if (isSttTranscriptionsRelay && (resp.status === 404 || resp.status === 405)) {
        await resp.body?.cancel?.().catch(() => {});
        const postHeaders: Record<string, string> = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
        resp = await transportFetch(parsed.toString(), {
          method: 'POST',
          headers: postHeaders,
          body: new FormData() as unknown as RequestInit['body'],
          redirect: 'error',
          signal: ac.signal,
        });
        postRelayProbe = true;
      }
      await readBoundedResponseBuffer(resp, 64 * 1024).catch(() => {});
      const reachable = probeCfg?.require2xx
        ? (resp.status >= 200 && resp.status < 300)
        : postRelayProbe
          ? ((resp.status >= 200 && resp.status < 300) || resp.status === 400 || resp.status === 415 || resp.status === 422)
          : (resp.status > 0 && resp.status < 500 && resp.status !== 401 && resp.status !== 403);
      return {
        ok: reachable,
        kind,
        latencyMs: Date.now() - start,
        message: reachable
          ? `Endpoint reachable (HTTP ${resp.status})`
          : resp.status === 401 || resp.status === 403
            ? `Authentication failed (HTTP ${resp.status})`
            : `Endpoint returned HTTP ${resp.status}`,
        detail: { provider, status: resp.status, origin: parsed.origin, hasApiKey: Boolean(apiKey) },
      };
    } catch (err) {
      const msg = err instanceof Error ? (err.name === 'AbortError' ? 'Connection timed out (3.5s)' : err.message) : String(err);
      return {
        ok: false,
        kind,
        latencyMs: Date.now() - start,
        message: msg,
        detail: { provider, origin: parsed.origin, hasApiKey: Boolean(apiKey) },
      };
    } finally {
      clearTimeout(timer);
    }
  }

  if (!apiKey && !KEY_OPTIONAL_PROVIDERS.has(provider)) {
    return {
      ok: false,
      kind,
      latencyMs: Date.now() - start,
      message: `API key required for provider "${provider}"`,
      detail: { provider, hasApiKey: false },
    };
  }

  return {
    ok: true,
    kind,
    latencyMs: Date.now() - start,
    message: `Provider "${provider || 'default'}" configuration valid`,
    detail: { provider: provider || 'default', hasApiKey: Boolean(apiKey) },
  };
}

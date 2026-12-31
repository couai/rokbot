import type { LookupAddress } from 'node:dns';
import dns from 'node:dns/promises';
import type { FetchLike } from '../../kernel/providers/types.js';
import {
  assertSafeEndpointUrlSync,
  assertSafeFetchAddresses,
  createPinnedFetch,
  readBoundedResponseText,
  type DnsLookupFn,
} from '../../util/ssrf.js';
import { getMediaProviderDescriptor, OPENAI_STATIC_VOICES } from './descriptors.js';
import { getOriginOrCleanBase } from './endpoints.js';
import type { StaticVoiceItem } from './types.js';

const NATIVE_FETCH = globalThis.fetch;
const NATIVE_DNS_LOOKUP = dns.lookup;
const MAX_VOICE_CATALOG_BYTES = 2 * 1024 * 1024;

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

async function prepareSafeVoiceFetch(
  targetUrl: string,
  fetchImpl: FetchLike,
  lookupFn?: DnsLookupFn,
): Promise<{ safeUrl: string; transportFetch: FetchLike }> {
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    throw new Error(`Invalid URL: ${targetUrl}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('URL credentials are not allowed');
  }
  const isCustomFetch = Boolean(fetchImpl && fetchImpl !== NATIVE_FETCH);
  const isMockedDns = dns.lookup !== NATIVE_DNS_LOOKUP;
  const allowLocal = isLiteralLoopbackUrl(parsed);
  let addresses: LookupAddress[] = [];
  if (!isCustomFetch || lookupFn || isMockedDns) {
    const checked = await assertSafeFetchAddresses(targetUrl, allowLocal, lookupFn);
    addresses = checked.addresses;
  } else {
    assertSafeEndpointUrlSync(targetUrl, allowLocal);
  }
  const transportFetch: FetchLike = !isCustomFetch
    ? (createPinnedFetch(addresses, { defaultMethod: 'GET' }) as FetchLike)
    : wrapNoRedirectFetch(fetchImpl);
  return { safeUrl: parsed.toString(), transportFetch };
}

async function fetchBoundedVoiceJson(
  targetUrl: string,
  opts: {
    fetchImpl: FetchLike;
    lookupFn?: DnsLookupFn;
    headers: Record<string, string>;
    timeoutMs?: number;
    throwOnHttpError?: (status: number) => Error;
  },
): Promise<{ ok: boolean; status: number; data: unknown }> {
  const { safeUrl, transportFetch } = await prepareSafeVoiceFetch(
    targetUrl,
    opts.fetchImpl,
    opts.lookupFn,
  );
  const resp = await transportFetch(safeUrl, {
    method: 'GET',
    headers: opts.headers,
    redirect: 'error',
    signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
  });
  if (resp.status >= 300 && resp.status < 400) {
    await resp.body?.cancel?.().catch(() => {});
    throw new Error(`unexpected redirect (HTTP ${resp.status})`);
  }
  if (!resp.ok) {
    await resp.body?.cancel?.().catch(() => {});
    if (opts.throwOnHttpError) {
      throw opts.throwOnHttpError(resp.status);
    }
    return { ok: false, status: resp.status, data: null };
  }
  const { text } = await readBoundedResponseText(resp, MAX_VOICE_CATALOG_BYTES, {
    throwOnExceed: true,
    label: 'Voice catalog response',
  });
  return { ok: true, status: resp.status, data: JSON.parse(text) };
}

function isFatalVoiceFetchError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /SSRF blocked|unexpected redirect|exceeds maximum size|URL credentials|Invalid URL|Unsupported URL protocol/i.test(
    msg,
  );
}

export interface FetchedVoiceItem {
  id: string;
  referenceId?: string;
  voice?: string;
  name: string;
  description?: string;
  languages?: string[];
  tags?: string[];
  author?: string;
  isSelf?: boolean;
  provider: string;
  previewUrl?: string;
}

export interface FetchVoicesForProviderResult {
  provider: string;
  voices: FetchedVoiceItem[];
  supportsVoiceFetch: boolean;
  supportsManualInput: boolean;
  manualReason?: string;
}

function mapStaticVoices(list: StaticVoiceItem[], providerId: string): FetchedVoiceItem[] {
  return list.map((v) => ({
    id: v.id,
    referenceId: v.id,
    voice: v.id,
    name: v.name,
    ...(v.languages ? { languages: v.languages } : {}),
    provider: providerId,
  }));
}

export async function fetchVoicesForProvider(opts: {
  providerKind: string;
  baseUrl: string;
  apiKey: string;
  model?: string;
  syncedSupportedVoices?: string[];
  scope?: 'all' | 'self' | 'popular';
  query?: string;
  language?: string;
  sortBy?: 'score' | 'task_count';
  pageSize?: number;
  fetchImpl: FetchLike;
  lookupFn?: DnsLookupFn;
}): Promise<FetchVoicesForProviderResult> {
  const desc = getMediaProviderDescriptor(opts.providerKind);
  const providerId = desc?.id ?? (opts.providerKind || 'custom');
  const ttsMeta = desc?.tts;
  const adapter = ttsMeta?.voiceFetchAdapter ?? 'openai-custom';
  const scope = opts.scope ?? 'all';
  const query = (opts.query ?? '').trim();
  const language = (opts.language ?? '').trim();
  const sortBy = opts.sortBy ?? 'task_count';
  const pageSize = Math.max(1, Math.min(50, opts.pageSize ?? 24));
  const cleanBase = (opts.baseUrl || '').replace(/\/+$/, '');

  if (adapter === 'fish') {
    const origin = getOriginOrCleanBase(cleanBase || 'https://api.fish.audio/v1');
    if (!opts.apiKey) {
      throw new Error('Fish Audio API Key is required to fetch voices');
    }
    const mapFishItem = (item: Record<string, unknown>, isSelf: boolean): FetchedVoiceItem | null => {
      const id = String(item._id || item.id || '').trim();
      if (!id) return null;
      const name = String(item.title || item.name || id).trim();
      const languages = Array.isArray(item.languages) ? item.languages.map(String).filter(Boolean) : [];
      const tags = Array.isArray(item.tags) ? item.tags.map(String).filter(Boolean).slice(0, 6) : [];
      const authorObj = item.author && typeof item.author === 'object' ? (item.author as Record<string, unknown>) : null;
      const samples = Array.isArray(item.samples) ? (item.samples as Array<Record<string, unknown>>) : [];
      const previewUrl = samples.find((s) => typeof s?.audio === 'string' && s.audio)?.audio as string | undefined;
      return {
        id,
        referenceId: id,
        voice: id,
        name,
        ...(typeof item.description === 'string' && item.description.trim()
          ? { description: item.description.trim().slice(0, 120) }
          : {}),
        ...(languages.length > 0 ? { languages } : {}),
        ...(tags.length > 0 ? { tags } : {}),
        ...(authorObj && typeof authorObj.nickname === 'string' ? { author: authorObj.nickname } : {}),
        isSelf,
        provider: providerId,
        ...(previewUrl ? { previewUrl } : {}),
      };
    };

    const fetchFishList = async (selfOnly: boolean): Promise<FetchedVoiceItem[]> => {
      const u = new URL(`${origin}/model`);
      u.searchParams.set('page_number', '1');
      u.searchParams.set('page_size', String(pageSize));
      if (selfOnly) u.searchParams.set('self', 'true');
      else u.searchParams.set('sort_by', sortBy);
      if (query) u.searchParams.set('title', query);
      if (language) u.searchParams.set('language', language);
      const res = await fetchBoundedVoiceJson(u.toString(), {
        fetchImpl: opts.fetchImpl,
        lookupFn: opts.lookupFn,
        headers: { Authorization: `Bearer ${opts.apiKey}`, Accept: 'application/json' },
        throwOnHttpError: (status) => new Error(`Fish Audio voice list failed (HTTP ${status})`),
      });
      const json = res.data as { items?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>;
      const rawItems = Array.isArray(json) ? json : Array.isArray(json.items) ? json.items : [];
      const out: FetchedVoiceItem[] = [];
      for (const it of rawItems) {
        const mapped = mapFishItem(it, selfOnly);
        if (mapped) out.push(mapped);
      }
      return out;
    };

    const voices: FetchedVoiceItem[] = [];
    const seen = new Set<string>();
    const pushUnique = (list: FetchedVoiceItem[]) => {
      for (const v of list) {
        if (!seen.has(v.id)) {
          seen.add(v.id);
          voices.push(v);
        }
      }
    };
    if (scope === 'self') {
      pushUnique(await fetchFishList(true));
    } else if (scope === 'popular') {
      pushUnique(await fetchFishList(false));
    } else {
      const [selfRes, pubRes] = await Promise.allSettled([fetchFishList(true), fetchFishList(false)]);
      if (selfRes.status === 'fulfilled') pushUnique(selfRes.value);
      if (pubRes.status === 'fulfilled') pushUnique(pubRes.value);
      if (selfRes.status === 'rejected' && pubRes.status === 'rejected') {
        throw selfRes.reason;
      }
    }
    return {
      provider: providerId,
      voices,
      supportsVoiceFetch: true,
      supportsManualInput: true,
    };
  }

  if (adapter === 'elevenlabs') {
    const origin = getOriginOrCleanBase(cleanBase || 'https://api.elevenlabs.io/v1');
    if (!opts.apiKey) {
      throw new Error('ElevenLabs API Key is required to fetch voices');
    }
    const res = await fetchBoundedVoiceJson(`${origin}/v1/voices`, {
      fetchImpl: opts.fetchImpl,
      lookupFn: opts.lookupFn,
      headers: { 'xi-api-key': opts.apiKey, Accept: 'application/json' },
      throwOnHttpError: (status) => new Error(`ElevenLabs voices failed (HTTP ${status})`),
    });
    const json = res.data as { voices?: Array<Record<string, unknown>> };
    const raw = Array.isArray(json.voices) ? json.voices : [];
    const qLow = query.toLowerCase();
    const voices = raw
      .map((v): FetchedVoiceItem | null => {
        const id = String(v.voice_id || '').trim();
        if (!id) return null;
        const name = String(v.name || id).trim();
        if (qLow && !name.toLowerCase().includes(qLow) && !id.toLowerCase().includes(qLow)) return null;
        const labels = v.labels && typeof v.labels === 'object' ? (v.labels as Record<string, unknown>) : {};
        const tags = Object.values(labels).map(String).filter(Boolean).slice(0, 4);
        return {
          id,
          referenceId: id,
          voice: id,
          name,
          ...(tags.length > 0 ? { tags } : {}),
          ...(typeof v.preview_url === 'string' && v.preview_url ? { previewUrl: v.preview_url } : {}),
          provider: providerId,
        };
      })
      .filter((x): x is FetchedVoiceItem => Boolean(x))
      .slice(0, pageSize);
    return {
      provider: providerId,
      voices,
      supportsVoiceFetch: true,
      supportsManualInput: true,
    };
  }

  if (adapter === 'static') {
    const qLow = query.toLowerCase();
    const filtered = (ttsMeta?.staticVoices ?? []).filter(
      (v) => !qLow || v.id.toLowerCase().includes(qLow) || v.name.toLowerCase().includes(qLow),
    );
    return {
      provider: providerId,
      voices: mapStaticVoices(filtered.slice(0, pageSize), providerId),
      supportsVoiceFetch: true,
      supportsManualInput: true,
    };
  }

  if (adapter === 'openrouter') {
    const targetModel = (opts.model || '').trim();
    let rawVoiceIds: string[] = [];
    if (Array.isArray(opts.syncedSupportedVoices) && opts.syncedSupportedVoices.length > 0) {
      rawVoiceIds = opts.syncedSupportedVoices;
    } else {
      const speechModelsUrl = cleanBase
        ? `${cleanBase.replace(/\/audio\/speech\/?$/i, '')}/audio/speech/models`
        : 'https://openrouter.ai/api/v1/audio/speech/models';
      await prepareSafeVoiceFetch(speechModelsUrl, opts.fetchImpl, opts.lookupFn);
      try {
        const r = await fetchBoundedVoiceJson(speechModelsUrl, {
          fetchImpl: opts.fetchImpl,
          lookupFn: opts.lookupFn,
          headers: { Accept: 'application/json', ...(opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {}) },
          timeoutMs: 8_000,
        });
        if (r.ok) {
          const j = r.data as { data?: Array<Record<string, unknown>> };
          const arr = Array.isArray(j.data) ? j.data : [];
          const match = targetModel ? arr.find((m) => String(m.id || '') === targetModel) : arr[0];
          if (match) {
            const om = Array.isArray(match.output_modalities)
              ? (match.output_modalities as Array<Record<string, unknown>>)
              : [];
            const speechOm = om.find((x) => x?.type === 'speech');
            const sp = speechOm?.supported_parameters as { voice?: { type?: unknown; values?: unknown } } | undefined;
            if (Array.isArray(sp?.voice?.values) && sp.voice.values.length > 0) {
              rawVoiceIds = sp.voice.values.map(String).filter(Boolean);
            } else if (Array.isArray(match.supported_voices) && match.supported_voices.length > 0) {
              rawVoiceIds = match.supported_voices.map(String).filter(Boolean);
            }
          }
        }
      } catch (err) {
        if (isFatalVoiceFetchError(err)) throw err;
        // metadata fetch unavailable -> fall back to manual input
      }
    }

    if (rawVoiceIds.length === 0) {
      return {
        provider: providerId,
        voices: [],
        supportsVoiceFetch: true,
        supportsManualInput: true,
        manualReason: 'model_uses_custom_voice_id',
      };
    }

    const qLow = query.toLowerCase();
    const voices = rawVoiceIds
      .filter((vid) => !qLow || vid.toLowerCase().includes(qLow))
      .slice(0, pageSize)
      .map((vid) => ({
        id: vid,
        referenceId: vid,
        voice: vid,
        name: vid.charAt(0).toUpperCase() + vid.slice(1).replace(/_/g, ' '),
        ...(language ? { languages: [language] } : {}),
        provider: providerId,
      }));
    return {
      provider: providerId,
      voices,
      supportsVoiceFetch: true,
      supportsManualInput: true,
    };
  }

  if (adapter === 'openai' || adapter === 'openai-custom') {
    const isOfficialOpenAi =
      providerId === 'openai' && (!cleanBase || /api\.openai\.com/i.test(cleanBase));
    if (cleanBase) {
      const voicesUrl = /\/audio\/voices\/?$/i.test(cleanBase)
        ? cleanBase
        : `${cleanBase.replace(/\/audio\/speech\/?$/i, '')}/audio/voices`;
      await prepareSafeVoiceFetch(voicesUrl, opts.fetchImpl, opts.lookupFn);
      try {
        const resp = await fetchBoundedVoiceJson(voicesUrl, {
          fetchImpl: opts.fetchImpl,
          lookupFn: opts.lookupFn,
          headers: {
            Accept: 'application/json',
            ...(opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {}),
          },
          timeoutMs: 5_000,
        });
        if (resp.ok) {
          const json = resp.data as {
            voices?: Array<Record<string, unknown> | string>;
            data?: Array<Record<string, unknown> | string>;
          };
          const raw = Array.isArray(json.voices) ? json.voices : Array.isArray(json.data) ? json.data : [];
          const mapped = raw
            .map((v): FetchedVoiceItem | null => {
              if (typeof v === 'string' && v.trim()) {
                const id = v.trim();
                return { id, referenceId: id, voice: id, name: id, provider: providerId };
              }
              if (v && typeof v === 'object') {
                const id = String(v.id || v.voice_id || v.voice || v.name || '').trim();
                if (!id) return null;
                return {
                  id,
                  referenceId: id,
                  voice: id,
                  name: String(v.name || v.title || id).trim(),
                  ...(typeof v.preview_url === 'string' ? { previewUrl: v.preview_url } : {}),
                  provider: providerId,
                };
              }
              return null;
            })
            .filter((x): x is FetchedVoiceItem => Boolean(x));
          if (mapped.length > 0) {
            const qLow = query.toLowerCase();
            return {
              provider: providerId,
              voices: mapped.filter((v) => !qLow || v.id.toLowerCase().includes(qLow) || v.name.toLowerCase().includes(qLow)).slice(0, pageSize),
              supportsVoiceFetch: true,
              supportsManualInput: true,
            };
          }
        }
      } catch (err) {
        if (isFatalVoiceFetchError(err)) throw err;
        // fall through
      }
    }

    if (isOfficialOpenAi) {
      const qLow = query.toLowerCase();
      const filtered = OPENAI_STATIC_VOICES.filter(
        (v) => !qLow || v.id.toLowerCase().includes(qLow) || v.name.toLowerCase().includes(qLow),
      );
      return {
        provider: providerId,
        voices: mapStaticVoices(filtered.slice(0, pageSize), providerId),
        supportsVoiceFetch: true,
        supportsManualInput: true,
      };
    }

    return {
      provider: providerId,
      voices: [],
      supportsVoiceFetch: false,
      supportsManualInput: true,
      manualReason: 'manual_voice_id',
    };
  }

  return {
    provider: providerId,
    voices: [],
    supportsVoiceFetch: false,
    supportsManualInput: true,
    manualReason: 'manual_voice_id',
  };
}

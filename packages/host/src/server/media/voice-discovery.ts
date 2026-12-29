import type { FetchLike } from '../../kernel/providers/types.js';
import { getMediaProviderDescriptor, OPENAI_STATIC_VOICES } from './descriptors.js';
import { getOriginOrCleanBase } from './endpoints.js';
import type { StaticVoiceItem } from './types.js';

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
      const resp = await opts.fetchImpl(u.toString(), {
        method: 'GET',
        headers: { Authorization: `Bearer ${opts.apiKey}`, Accept: 'application/json' },
      });
      if (!resp.ok) {
        throw new Error(`Fish Audio voice list failed (HTTP ${resp.status})`);
      }
      const json = (await resp.json()) as { items?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>;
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
    const resp = await opts.fetchImpl(`${origin}/v1/voices`, {
      method: 'GET',
      headers: { 'xi-api-key': opts.apiKey, Accept: 'application/json' },
    });
    if (!resp.ok) {
      throw new Error(`ElevenLabs voices failed (HTTP ${resp.status})`);
    }
    const json = (await resp.json()) as { voices?: Array<Record<string, unknown>> };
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
      try {
        const speechModelsUrl = cleanBase
          ? `${cleanBase.replace(/\/audio\/speech\/?$/i, '')}/audio/speech/models`
          : 'https://openrouter.ai/api/v1/audio/speech/models';
        const r = await opts.fetchImpl(speechModelsUrl, {
          method: 'GET',
          headers: { Accept: 'application/json', ...(opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {}) },
          signal: AbortSignal.timeout(8_000),
        });
        if (r.ok) {
          const j = (await r.json()) as { data?: Array<Record<string, unknown>> };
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
      } catch {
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
      try {
        const resp = await opts.fetchImpl(voicesUrl, {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            ...(opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {}),
          },
          signal: AbortSignal.timeout(5_000),
        });
        if (resp.ok) {
          const json = (await resp.json()) as {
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
      } catch {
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

import type { FetchLike } from '../../kernel/providers/types.js';
import { fetchWithTransientRetry } from '../../util/fetch-retry.js';
import { detectMediaProviderKind, getMediaProviderDescriptor } from '../media-provider-registry.js';
import {
  getExternalOAuthResolver,
  isUnreachableLocalSidecarUrl,
  readMediaConfig,
  type ExternalOAuthResolver,
  type MediaProviderConfig,
} from './config.js';
import { readErrorSnippet } from './http.js';

export async function generateMediaVideoDirect(opts: {
  provider: MediaProviderConfig;
  model: string;
  prompt: string;
  duration?: number;
  resolution?: string;
  aspectRatio?: string;
  generateAudio?: boolean;
  waitForCompletion?: boolean;
  pollIntervalMs?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: FetchLike;
  resolveOAuthToken?: ExternalOAuthResolver;
  dataDir?: string;
}): Promise<
  | {
      ok: true;
      jobId?: string;
      status: string;
      videoUrl?: string;
      pollingUrl?: string;
      model: string;
      providerId: string;
    }
  | { ok: false; error: string; status?: number }
> {
  const { provider } = opts;
  const base = provider.baseUrl.replace(/\/+$/, '');
  if (!base) {
    return { ok: false, error: 'Video generation base URL is not configured' };
  }
  if (!opts.prompt?.trim()) {
    return { ok: false, error: 'Video prompt is empty' };
  }
  const fetchFn: FetchLike = opts.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const deadline = Date.now() + timeoutMs;
  const timeoutSig = AbortSignal.timeout(timeoutMs);
  const signal = opts.signal ? AbortSignal.any([timeoutSig, opts.signal]) : timeoutSig;

  let authToken = provider.apiKey?.trim() || '';
  if (!authToken && provider.oauthAccountId) {
    const resolver = opts.resolveOAuthToken ?? (opts.dataDir ? getExternalOAuthResolver(opts.dataDir) : undefined);
    if (!resolver) return { ok: false, error: 'OAuth token resolver unavailable' };
    try {
      const resolved = await resolver(provider.oauthAccountId);
      authToken = resolved.token;
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'OAuth token resolution failed' };
    }
  }

  const effectiveVideoAdapter =
    provider.adapter ||
    getMediaProviderDescriptor(detectMediaProviderKind(base, undefined, provider.id))?.videoGen?.adapter ||
    'openai-videos';
  const isOpenRouter = effectiveVideoAdapter === 'openrouter-videos';
  const extraVidHeaders = isOpenRouter
    ? (getMediaProviderDescriptor('openrouter')?.videoGen?.extraHeaders ?? {
        'HTTP-Referer': 'https://rokbot.dev',
        'X-Title': 'RokBot',
      })
    : {};
  const endpoint = /\/videos$/i.test(base) ? base : `${base}/videos`;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
    ...extraVidHeaders,
    ...(provider.headers ?? {}),
  };

  const payload: Record<string, unknown> = {
    model: opts.model,
    prompt: opts.prompt.trim(),
    ...(opts.duration && opts.duration > 0 ? { duration: opts.duration } : {}),
    ...(opts.resolution ? { resolution: opts.resolution } : {}),
    ...(opts.aspectRatio ? { aspect_ratio: opts.aspectRatio } : {}),
    ...(typeof opts.generateAudio === 'boolean' ? { generate_audio: opts.generateAudio } : {}),
  };

  const extractVideoUrl = (j: Record<string, unknown>): string | undefined => {
    const unsigned = Array.isArray(j.unsigned_urls) ? j.unsigned_urls : [];
    const urls = Array.isArray(j.urls) ? j.urls : [];
    const data = Array.isArray(j.data) ? (j.data as Array<{ url?: unknown }>) : [];
    const cand =
      (typeof unsigned[0] === 'string' && unsigned[0].trim()) ||
      (typeof urls[0] === 'string' && urls[0].trim()) ||
      (typeof j.output_url === 'string' && j.output_url.trim()) ||
      (typeof j.video_url === 'string' && j.video_url.trim()) ||
      (typeof j.url === 'string' && j.url.trim()) ||
      (typeof data[0]?.url === 'string' && data[0].url.trim()) ||
      '';
    return cand || undefined;
  };

  try {
    const resp = await fetchWithTransientRetry(
      fetchFn,
      endpoint,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal,
      },
      { delaysMs: [350], signal },
    );
    if (!resp.ok) {
      const detail = await readErrorSnippet(resp);
      return {
        ok: false,
        status: resp.status,
        error: detail ? `Video HTTP ${resp.status}: ${detail}` : `Video HTTP ${resp.status}`,
      };
    }
    const initial = (await resp.json()) as Record<string, unknown>;
    const jobId = typeof initial.id === 'string' && initial.id.trim() ? initial.id.trim() : undefined;
    let status = typeof initial.status === 'string' ? initial.status.trim().toLowerCase() : 'completed';
    const pollingUrl =
      (typeof initial.polling_url === 'string' && initial.polling_url.trim()) ||
      (jobId ? `${endpoint}/${encodeURIComponent(jobId)}` : undefined);
    let videoUrl = extractVideoUrl(initial);

    if (videoUrl || status === 'completed' || status === 'succeeded') {
      return {
        ok: true,
        ...(jobId ? { jobId } : {}),
        status: 'completed',
        ...(videoUrl ? { videoUrl } : {}),
        ...(pollingUrl ? { pollingUrl } : {}),
        model: opts.model,
        providerId: provider.id,
      };
    }

    if (status === 'failed' || status === 'error') {
      return {
        ok: false,
        error: String(initial.error ?? 'Video generation job failed'),
      };
    }

    if (opts.waitForCompletion === false || !pollingUrl) {
      return {
        ok: true,
        ...(jobId ? { jobId } : {}),
        status: status || 'processing',
        ...(pollingUrl ? { pollingUrl } : {}),
        model: opts.model,
        providerId: provider.id,
      };
    }

    const pollIntervalMs = Math.max(100, opts.pollIntervalMs ?? 2000);
    while (Date.now() < deadline && !signal.aborted) {
      await new Promise((r) => setTimeout(r, pollIntervalMs));
      if (signal.aborted) break;
      const pollResp = await fetchWithTransientRetry(
        fetchFn,
        pollingUrl,
        {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
            ...extraVidHeaders,
            ...(provider.headers ?? {}),
          },
          signal,
        },
        { delaysMs: [350, 1000], signal, retryOn5xx: true },
      );
      if (!pollResp.ok) {
        const detail = await readErrorSnippet(pollResp);
        return {
          ok: false,
          status: pollResp.status,
          error: detail ? `Video poll HTTP ${pollResp.status}: ${detail}` : `Video poll HTTP ${pollResp.status}`,
        };
      }
      const pj = (await pollResp.json()) as Record<string, unknown>;
      status = typeof pj.status === 'string' ? pj.status.trim().toLowerCase() : status;
      videoUrl = extractVideoUrl(pj);
      if (videoUrl || status === 'completed' || status === 'succeeded') {
        return {
          ok: true,
          ...(jobId ? { jobId } : {}),
          status: 'completed',
          ...(videoUrl ? { videoUrl } : {}),
          ...(pollingUrl ? { pollingUrl } : {}),
          model: opts.model,
          providerId: provider.id,
        };
      }
      if (status === 'failed' || status === 'error' || status === 'cancelled') {
        return {
          ok: false,
          error: String(pj.error ?? `Video generation ${status}`),
        };
      }
    }

    return {
      ok: true,
      ...(jobId ? { jobId } : {}),
      status: status || 'processing',
      ...(pollingUrl ? { pollingUrl } : {}),
      model: opts.model,
      providerId: provider.id,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function generateMediaVideoWithResult(
  dataDir: string,
  opts: {
    prompt: string;
    duration?: number;
    resolution?: string;
    aspectRatio?: string;
    generateAudio?: boolean;
    waitForCompletion?: boolean;
    signal?: AbortSignal;
    fetchImpl?: FetchLike;
    resolveOAuthToken?: ExternalOAuthResolver;
  },
): Promise<
  | {
      ok: true;
      jobId?: string;
      status: string;
      videoUrl?: string;
      pollingUrl?: string;
      model: string;
      providerId: string;
    }
  | { ok: false; configured: boolean; error: string }
> {
  const cfg = readMediaConfig(dataDir);
  if (!cfg || !Array.isArray(cfg.providers) || !Array.isArray(cfg.models)) {
    return { ok: false, configured: false, error: 'No video generation model is configured in Voice & Media (/admin/#/media).' };
  }
  const providersById = new Map<string, MediaProviderConfig>();
  for (const p of cfg.providers) {
    if (!p || typeof p.id !== 'string' || p.enabled === false) continue;
    if (!p.baseUrl || isUnreachableLocalSidecarUrl(p.baseUrl)) continue;
    providersById.set(p.id, p);
  }
  const eligibleModels = cfg.models.filter(
    (m) => m && m.enabled !== false && m.kind === 'video' && providersById.has(m.providerId),
  );
  if (eligibleModels.length === 0) {
    return { ok: false, configured: false, error: 'No video generation model is configured in Voice & Media (/admin/#/media).' };
  }
  const defaultId = cfg.defaults?.video?.trim();
  const ordered = defaultId
    ? [...eligibleModels.filter((m) => m.id === defaultId), ...eligibleModels.filter((m) => m.id !== defaultId)]
    : eligibleModels;
  let lastError = 'Video generation failed';
  for (const model of ordered) {
    const provider = providersById.get(model.providerId);
    if (!provider) continue;
    const res = await generateMediaVideoDirect({
      provider,
      model: model.model,
      prompt: opts.prompt,
      duration: opts.duration,
      resolution: opts.resolution,
      aspectRatio: opts.aspectRatio,
      generateAudio: opts.generateAudio,
      waitForCompletion: opts.waitForCompletion,
      signal: opts.signal,
      fetchImpl: opts.fetchImpl,
      resolveOAuthToken: opts.resolveOAuthToken,
      dataDir,
    });
    if (res.ok) return res;
    lastError = res.error;
  }
  return { ok: false, configured: true, error: lastError };
}

export async function generateMediaVideo(
  dataDir: string,
  opts: {
    prompt: string;
    duration?: number;
    resolution?: string;
    aspectRatio?: string;
    generateAudio?: boolean;
    waitForCompletion?: boolean;
    signal?: AbortSignal;
    fetchImpl?: FetchLike;
    resolveOAuthToken?: ExternalOAuthResolver;
  },
): Promise<{
  ok: true;
  jobId?: string;
  status: string;
  videoUrl?: string;
  pollingUrl?: string;
  model: string;
  providerId: string;
} | null> {
  const res = await generateMediaVideoWithResult(dataDir, opts);
  return res.ok ? res : null;
}

import { randomUUID } from 'node:crypto';
import { buildCodexOAuthHeaders, classifyModelModality } from '../../kernel/model-catalog.js';
import type { FetchLike } from '../../kernel/providers/types.js';
import type { DnsLookupFn } from '../../util/ssrf.js';
import {
  detectMediaProviderKind,
  getMediaProviderDescriptor,
  getSupportedImageAdapters,
} from '../media-provider-registry.js';
import {
  getExternalAdminMediaResolver,
  getExternalOAuthResolver,
  isUnreachableLocalSidecarUrl,
  readMediaConfig,
  type ExternalOAuthResolver,
  type MediaProviderConfig,
} from './config.js';
import {
  computeCandidateAttemptTimeoutMs,
  createSafeExternalFetch,
  executeExternalFetchWithRetry,
  readBoundedExternalBuffer,
  readBoundedExternalJson,
  readBoundedExternalText,
  readErrorSnippet,
  resolveOAuthWithSignal,
} from './http.js';

const MAX_IMAGE_JSON_BYTES = 32 * 1024 * 1024;
const MAX_IMAGE_DOWNLOAD_BYTES = 32 * 1024 * 1024;
const MAX_CODEX_SSE_BYTES = 32 * 1024 * 1024;

export async function generateMediaImageDirect(opts: {
  provider: MediaProviderConfig;
  model: string;
  prompt: string;
  size?: string;
  parameters?: Record<string, unknown>;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: FetchLike;
  lookupFn?: DnsLookupFn;
  resolveOAuthToken?: ExternalOAuthResolver;
  dataDir?: string;
  retryOn5xx?: boolean;
  retryOn429?: boolean;
}): Promise<
  | { ok: true; buffer: Buffer; mimeType: string; model: string; providerId: string }
  | { ok: false; error: string; status?: number }
> {
  const { provider } = opts;
  const base = provider.baseUrl.replace(/\/+$/, '');
  if (!base) {
    return { ok: false, error: 'Image generation base URL is not configured' };
  }
  const primaryFetch = createSafeExternalFetch({
    fetchImpl: opts.fetchImpl,
    allowLocalhost: true,
    lookupFn: opts.lookupFn,
  });
  const secondaryFetch = createSafeExternalFetch({
    fetchImpl: opts.fetchImpl,
    allowLocalhost: false,
    lookupFn: opts.lookupFn,
  });
  const timeoutSig = AbortSignal.timeout(opts.timeoutMs ?? 60_000);
  const signal = opts.signal ? AbortSignal.any([timeoutSig, opts.signal]) : timeoutSig;
  if (signal.aborted) {
    return { ok: false, error: 'Request aborted' };
  }

  let authToken = provider.apiKey?.trim() || '';
  let chatgptAccountId: string | null = null;
  const oauthResolver =
    !authToken && provider.oauthAccountId
      ? (opts.resolveOAuthToken ?? (opts.dataDir ? getExternalOAuthResolver(opts.dataDir) : undefined))
      : undefined;
  if (!authToken && provider.oauthAccountId) {
    if (!oauthResolver) {
      return { ok: false, error: 'OAuth token resolver unavailable' };
    }
    try {
      const resolved = await resolveOAuthWithSignal(oauthResolver, provider.oauthAccountId, signal);
      authToken = resolved.token;
      chatgptAccountId = resolved.chatgptAccountId ?? null;
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'OAuth token resolution failed' };
    }
  }

  const primaryRetryOpts = {
    delaysMs: [350, 1000],
    signal,
    retryOn5xx: Boolean(opts.retryOn5xx),
    retryOn429: opts.retryOn429 ?? true,
  };

  const effectiveImageAdapter =
    provider.adapter ||
    getMediaProviderDescriptor(detectMediaProviderKind(base, undefined, provider.id))?.imageGen?.adapter ||
    'openai-images';
  if (effectiveImageAdapter === 'openrouter-images') {
    const cleanOrBase = base.replace(/\/chat\/completions\/?$/i, '').replace(/\/images\/generations\/?$/i, '');
    const orHeaders = getMediaProviderDescriptor('openrouter')?.imageGen?.extraHeaders ?? {
      'HTTP-Referer': 'https://rokbot.dev',
      'X-Title': 'RokBot',
    };
    const aspectRatio =
      opts.size === '1024x1792' || opts.size === '9:16'
        ? '9:16'
        : opts.size === '1792x1024' || opts.size === '16:9'
          ? '16:9'
          : opts.size === '1:1' || opts.size === '1024x1024'
            ? '1:1'
            : undefined;
    try {
      const resp = await executeExternalFetchWithRetry(
        () =>
          primaryFetch(`${cleanOrBase}/chat/completions`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...orHeaders,
              ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
              ...(provider.headers ?? {}),
            },
            body: JSON.stringify({
              ...(opts.parameters ?? {}),
              model: opts.model,
              messages: [{ role: 'user', content: opts.prompt }],
              modalities: ['image', 'text'],
              ...(aspectRatio ? { image_config: { aspect_ratio: aspectRatio } } : {}),
            }),
            signal,
          }),
        primaryRetryOpts,
      );
      if (!resp.ok) {
        const detail = await readErrorSnippet(resp);
        await resp.body?.cancel?.().catch(() => {});
        return {
          ok: false,
          status: resp.status,
          error: detail ? `OpenRouter Image HTTP ${resp.status}: ${detail}` : `OpenRouter Image HTTP ${resp.status}`,
        };
      }
      const json = await readBoundedExternalJson<{
        choices?: Array<{
          message?: {
            images?: Array<{ url?: string; image_url?: { url?: string } }>;
            content?: Array<{ type?: string; image_url?: { url?: string } }> | string;
          };
        }>;
      }>(resp, MAX_IMAGE_JSON_BYTES, 'OpenRouter Image response');
      const msg = json.choices?.[0]?.message;
      let imgUrl =
        msg?.images?.[0]?.image_url?.url?.trim() ||
        msg?.images?.[0]?.url?.trim() ||
        '';
      if (!imgUrl && Array.isArray(msg?.content)) {
        const imgPart = msg!.content.find((c) => c?.type === 'image_url' && c.image_url?.url);
        if (imgPart?.image_url?.url) imgUrl = imgPart.image_url.url.trim();
      }
      if (!imgUrl) {
        return { ok: false, error: 'OpenRouter chat completions response missing image payload' };
      }
      const dataMatch = /^data:(image\/[a-z0-9+.-]+);base64,(.+)$/i.exec(imgUrl);
      if (dataMatch) {
        const buffer = Buffer.from(dataMatch[2]!, 'base64');
        if (buffer.length > 0) {
          return {
            ok: true,
            buffer,
            mimeType: dataMatch[1]!.toLowerCase() || detectImageMime(buffer),
            model: opts.model,
            providerId: provider.id,
          };
        }
      }
      if (/^https?:\/\//i.test(imgUrl)) {
        const imgRes = await executeExternalFetchWithRetry(
          () => secondaryFetch(imgUrl, { method: 'GET', signal }),
          { delaysMs: [350, 1000], signal, retryOn5xx: true, retryOn429: true },
        );
        if (!imgRes.ok) {
          await imgRes.body?.cancel?.().catch(() => {});
          return { ok: false, status: imgRes.status, error: `Failed to download OpenRouter image (HTTP ${imgRes.status})` };
        }
        const buffer = await readBoundedExternalBuffer(imgRes, MAX_IMAGE_DOWNLOAD_BYTES, 'OpenRouter image download');
        if (buffer.length > 0) {
          const ct = (imgRes.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
          return {
            ok: true,
            buffer,
            mimeType: ct.startsWith('image/') ? ct : detectImageMime(buffer),
            model: opts.model,
            providerId: provider.id,
          };
        }
      }
      return { ok: false, error: 'Invalid OpenRouter image URL format' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  if (effectiveImageAdapter === 'chatgpt-codex-images') {
    if (!authToken) {
      return { ok: false, error: 'OAuth token missing for chatgpt-codex-images' };
    }
    const rawModel = (opts.model || '').trim() || 'gpt-image-1';
    const cleanModel = rawModel.replace(/^codex\//i, '').trim() || 'gpt-image-1';
    const isImageOnlyModel = classifyModelModality(cleanModel) === 'image';
    const paramDriver =
      (typeof opts.parameters?.responsesModel === 'string' && opts.parameters.responsesModel.trim()) ||
      (typeof opts.parameters?.driverModel === 'string' && opts.parameters.driverModel.trim()) ||
      '';
    const resolverDriver = !isImageOnlyModel
      ? ''
      : ((opts.dataDir ? getExternalAdminMediaResolver(opts.dataDir)?.getCodexDriverModel?.(provider.id) : null) || '');
    const primaryResponsesModel = !isImageOnlyModel ? cleanModel : (paramDriver || resolverDriver || 'gpt-5.4');
    const imageToolModel = isImageOnlyModel ? cleanModel : undefined;

    const buildCodexHeaders = (tok: string, acctId: string | null): Record<string, string> => {
      const out: Record<string, string> = {};
      if (provider.headers) {
        for (const [hk, hv] of Object.entries(provider.headers)) {
          const low = hk.toLowerCase();
          if (
            low === 'accept' ||
            low === 'authorization' ||
            low === 'content-type' ||
            low === 'session-id' ||
            low === 'session_id' ||
            low === 'x-client-request-id'
          ) {
            continue;
          }
          out[hk] = hv;
        }
      }
      out['Content-Type'] = 'application/json';
      Object.assign(
        out,
        buildCodexOAuthHeaders(tok, acctId, {
          stream: true,
          sessionId: randomUUID(),
          clientRequestId: randomUUID(),
        }),
      );
      return out;
    };

    const sendCodexImageRequest = async (responsesModel: string, includeToolModel: boolean) =>
      await executeExternalFetchWithRetry(
        () =>
          primaryFetch(`${base}/responses`, {
            method: 'POST',
            headers: buildCodexHeaders(authToken, chatgptAccountId),
            body: JSON.stringify({
              model: responsesModel,
              store: false,
              stream: true,
              instructions: 'Generate the requested image using the image_generation tool.',
              input: [{ role: 'user', content: opts.prompt }],
              tools: [
                {
                  type: 'image_generation',
                  ...(includeToolModel && imageToolModel ? { model: imageToolModel } : {}),
                  ...(opts.size ? { size: opts.size } : {}),
                },
              ],
            }),
            signal,
          }),
        {
          delaysMs: [350],
          signal,
          retryOn5xx: Boolean(opts.retryOn5xx),
          retryOn429: opts.retryOn429 ?? true,
        },
      );

    try {
      let curResponsesModel = primaryResponsesModel;
      let includeToolModel = Boolean(imageToolModel);
      let resp = await sendCodexImageRequest(curResponsesModel, includeToolModel);

      if (resp.status === 401 && oauthResolver && provider.oauthAccountId && !signal.aborted) {
        await resp.body?.cancel?.().catch(() => {});
        try {
          const refreshed = await resolveOAuthWithSignal(oauthResolver, provider.oauthAccountId, signal, {
            forceRefresh: true,
          });
          if (refreshed.token) {
            authToken = refreshed.token;
            chatgptAccountId = refreshed.chatgptAccountId ?? chatgptAccountId;
            resp = await sendCodexImageRequest(curResponsesModel, includeToolModel);
          }
        } catch (err) {
          if (signal.aborted) {
            return { ok: false, error: err instanceof Error ? err.message : 'Request aborted' };
          }
          // keep original 401 response
        }
      }

      if (resp.status === 400 && !signal.aborted) {
        const detail400 = await readErrorSnippet(resp);
        await resp.body?.cancel?.().catch(() => {});
        if (includeToolModel && /model/i.test(detail400) && /tool|unknown|unrecognized|unsupported|extra_forbidden/i.test(detail400)) {
          includeToolModel = false;
          resp = await sendCodexImageRequest(curResponsesModel, false);
        } else if (
          isImageOnlyModel &&
          /model|invalid_model|not found|does not exist|unsupported/i.test(detail400)
        ) {
          const nextModel = curResponsesModel !== 'gpt-5.4' ? 'gpt-5.4' : cleanModel;
          if (nextModel && nextModel !== curResponsesModel) {
            curResponsesModel = nextModel;
            if (nextModel === cleanModel) includeToolModel = false;
            resp = await sendCodexImageRequest(curResponsesModel, includeToolModel);
          } else {
            return { ok: false, status: 400, error: detail400 ? `Image HTTP 400: ${detail400}` : 'Image HTTP 400' };
          }
        } else {
          return { ok: false, status: 400, error: detail400 ? `Image HTTP 400: ${detail400}` : 'Image HTTP 400' };
        }
      }

      if (!resp.ok) {
        const detail = await readErrorSnippet(resp);
        await resp.body?.cancel?.().catch(() => {});
        return { ok: false, status: resp.status, error: detail ? `Image HTTP ${resp.status}: ${detail}` : `Image HTTP ${resp.status}` };
      }

      const parsedSse = await readCodexImageSseStream(resp, signal);
      if (parsedSse.b64Result) {
        const buffer = Buffer.from(parsedSse.b64Result, 'base64');
        if (buffer.length > 0) {
          return { ok: true, buffer, mimeType: detectImageMime(buffer), model: opts.model, providerId: provider.id };
        }
      }
      if (parsedSse.sseError) {
        return { ok: false, error: `Codex image generation failed: ${parsedSse.sseError}` };
      }
      if (parsedSse.assistantText) {
        return { ok: false, error: `Codex responses stream returned no image payload: ${parsedSse.assistantText}` };
      }
      return { ok: false, error: 'Codex responses stream returned no image payload' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  const endpoint = base.endsWith('/images/generations') ? base : `${base}/images/generations`;
  const size = opts.size || opts.parameters?.size;
  const bodyObj: Record<string, unknown> = {
    ...(opts.parameters ?? {}),
    model: opts.model,
    prompt: opts.prompt,
    ...(effectiveImageAdapter === 'seedream'
      ? { size: size && size !== 'auto' ? size : '2K' }
      : { n: 1, ...(opts.size ? { size: opts.size } : {}) }),
  };
  try {
    const resp = await executeExternalFetchWithRetry(
      () =>
        primaryFetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
            ...(provider.headers ?? {}),
          },
          body: JSON.stringify(bodyObj),
          signal,
        }),
      primaryRetryOpts,
    );
    if (!resp.ok) {
      const detail = await readErrorSnippet(resp);
      await resp.body?.cancel?.().catch(() => {});
      return { ok: false, status: resp.status, error: detail ? `Image HTTP ${resp.status}: ${detail}` : `Image HTTP ${resp.status}` };
    }
    const json = await readBoundedExternalJson<{
      data?: Array<{ b64_json?: string; url?: string; error?: { message?: string } }>;
    }>(resp, MAX_IMAGE_JSON_BYTES, 'Image API response');
    const first = Array.isArray(json?.data) ? json.data[0] : undefined;
    if (!first) {
      return { ok: false, error: 'Image API returned empty data array' };
    }

    if (first.error?.message) return { ok: false, error: first.error.message };
    if (typeof first.b64_json === 'string' && first.b64_json.trim()) {
      const buffer = Buffer.from(first.b64_json.trim(), 'base64');
      if (buffer.length > 0) {
        return { ok: true, buffer, mimeType: detectImageMime(buffer), model: opts.model, providerId: provider.id };
      }
    }
    if (typeof first.url === 'string' && first.url.trim()) {
      const imgRes = await executeExternalFetchWithRetry(
        () => secondaryFetch(first.url!.trim(), { method: 'GET', signal }),
        { delaysMs: [350, 1000], signal, retryOn5xx: true, retryOn429: true },
      );
      if (imgRes.ok) {
        const buffer = await readBoundedExternalBuffer(imgRes, MAX_IMAGE_DOWNLOAD_BYTES, 'Image download');
        if (buffer.length > 0) {
          const ct = (imgRes.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
          const mimeType = ct.startsWith('image/') ? ct : detectImageMime(buffer);
          return { ok: true, buffer, mimeType, model: opts.model, providerId: provider.id };
        }
      } else {
        await imgRes.body?.cancel?.().catch(() => {});
      }
      return { ok: false, status: imgRes.status, error: `Failed to download image URL (HTTP ${imgRes.status})` };
    }
    return { ok: false, error: 'Image API response missing b64_json and url' };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function generateMediaImageWithResult(
  dataDir: string,
  opts: {
    prompt: string;
    size?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    fetchImpl?: FetchLike;
    lookupFn?: DnsLookupFn;
    resolveOAuthToken?: ExternalOAuthResolver;
  },
): Promise<
  | { ok: true; buffer: Buffer; mimeType: string; model: string; providerId: string }
  | { ok: false; configured: boolean; error: string }
> {
  const cfg = readMediaConfig(dataDir);
  if (!cfg || !Array.isArray(cfg.providers) || !Array.isArray(cfg.models)) {
    return { ok: false, configured: false, error: 'No image generation model is configured in Voice & Media (/admin/#/media).' };
  }
  const supportedImageAdapters = getSupportedImageAdapters();
  const providersById = new Map<string, MediaProviderConfig>();
  for (const p of cfg.providers) {
    if (!p || typeof p.id !== 'string') continue;
    if (p.enabled === false) continue;
    if (!supportedImageAdapters.has(p.adapter)) continue;
    if (!p.baseUrl || isUnreachableLocalSidecarUrl(p.baseUrl)) continue;
    providersById.set(p.id, p);
  }
  if (providersById.size === 0) {
    return { ok: false, configured: false, error: 'No image generation model is configured in Voice & Media (/admin/#/media).' };
  }

  const eligibleModels = cfg.models.filter(
    (m) => m && m.enabled !== false && m.kind === 'image' && providersById.has(m.providerId),
  );
  if (eligibleModels.length === 0) {
    return { ok: false, configured: false, error: 'No image generation model is configured in Voice & Media (/admin/#/media).' };
  }

  const defaultId = cfg.defaults?.image?.trim();
  const ordered = defaultId
    ? [
        ...eligibleModels.filter((m) => m.id === defaultId),
        ...eligibleModels.filter((m) => m.id !== defaultId),
      ]
    : eligibleModels;

  const totalBudgetMs = opts.timeoutMs ?? 100_000;
  const deadlineMs = Date.now() + totalBudgetMs;
  let lastError = 'Image generation failed';
  for (let i = 0; i < ordered.length; i++) {
    const model = ordered[i]!;
    const provider = providersById.get(model.providerId);
    if (!provider) continue;
    if (opts.signal?.aborted) break;
    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= (i > 0 ? 1000 : 0)) break;
    const attemptTimeoutMs = computeCandidateAttemptTimeoutMs(remainingMs, ordered.length - i, {
      maxSingleMs: 90_000,
      maxMultiMs: 75_000,
      minMultiMs: 25_000,
    });
    const res = await generateMediaImageDirect({
      provider,
      model: model.model,
      prompt: opts.prompt,
      size: opts.size,
      parameters: model.parameters,
      timeoutMs: attemptTimeoutMs,
      signal: opts.signal,
      fetchImpl: opts.fetchImpl,
      lookupFn: opts.lookupFn,
      resolveOAuthToken: opts.resolveOAuthToken,
      dataDir,
      retryOn5xx: i === ordered.length - 1,
      retryOn429: i === ordered.length - 1,
    });
    if (res.ok) {
      return { ok: true, buffer: res.buffer, mimeType: res.mimeType, model: res.model, providerId: res.providerId };
    }
    lastError = res.error;
  }
  return { ok: false, configured: true, error: lastError };
}

async function readCodexImageSseStream(
  resp: Response,
  signal: AbortSignal,
): Promise<{ b64Result: string; sseError?: string; assistantText?: string }> {
  let b64Result = '';
  let sseError = '';
  let assistantText = '';
  let shouldStop = false;

  const handleLine = (line: string) => {
    if (!line.startsWith('data:')) return;
    const dataStr = line.slice(5).trim();
    if (!dataStr) return;
    if (dataStr === '[DONE]') {
      shouldStop = true;
      return;
    }
    try {
      const ev = JSON.parse(dataStr) as {
        type?: string;
        result?: string;
        b64_json?: string;
        delta?: string;
        message?: string;
        error?: { message?: string };
        item?: { type?: string; result?: string; b64_json?: string; status?: string; error?: { message?: string } };
        response?: {
          status?: string;
          error?: { message?: string };
          output?: Array<{ type?: string; result?: string; b64_json?: string; status?: string; error?: { message?: string } }>;
        };
      };
      if (ev.item?.type === 'image_generation_call') {
        const itemB64 = typeof ev.item.result === 'string' && ev.item.result.trim()
          ? ev.item.result.trim()
          : typeof ev.item.b64_json === 'string' && ev.item.b64_json.trim()
            ? ev.item.b64_json.trim()
            : '';
        if (itemB64) b64Result = itemB64;
        if (ev.item.status === 'failed' && ev.item.error?.message) {
          sseError = ev.item.error.message;
        }
      }
      if (ev.type?.includes('image_generation_call') && !ev.type.includes('partial_image')) {
        const evB64 = typeof ev.result === 'string' && ev.result.trim()
          ? ev.result.trim()
          : typeof ev.b64_json === 'string' && ev.b64_json.trim()
            ? ev.b64_json.trim()
            : '';
        if (evB64) b64Result = evB64;
      }
      if (Array.isArray(ev.response?.output)) {
        for (const out of ev.response.output) {
          if (out?.type === 'image_generation_call') {
            const outB64 = typeof out.result === 'string' && out.result.trim()
              ? out.result.trim()
              : typeof out.b64_json === 'string' && out.b64_json.trim()
                ? out.b64_json.trim()
                : '';
            if (outB64) b64Result = outB64;
            if (out.status === 'failed' && out.error?.message) {
              sseError = out.error.message;
            }
          }
        }
      }
      if (ev.type === 'response.output_text.delta' && typeof ev.delta === 'string' && assistantText.length < 300) {
        assistantText += ev.delta;
      }
      if (ev.type === 'error') {
        sseError = ev.error?.message || ev.message || sseError || 'Codex stream error';
        shouldStop = true;
      } else if (ev.type === 'response.failed' || ev.response?.status === 'failed') {
        sseError = ev.response?.error?.message || ev.error?.message || sseError || 'Codex response failed';
        shouldStop = true;
      } else if (ev.type === 'response.completed' || ev.type === 'response.done') {
        shouldStop = true;
      }
    } catch {
      // ignore non-JSON SSE lines
    }
  };

  if (!resp.body || typeof resp.body.getReader !== 'function') {
    const sseText = await readBoundedExternalText(resp, MAX_CODEX_SSE_BYTES, 'Codex SSE stream');
    for (const line of sseText.split(/\r?\n/)) {
      handleLine(line);
      if (shouldStop) break;
    }
    return {
      b64Result,
      ...(sseError ? { sseError } : {}),
      ...(assistantText.trim() ? { assistantText: assistantText.trim().slice(0, 300) } : {}),
    };
  }

  const reader = resp.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let totalBytes = 0;
  try {
    while (!shouldStop && !signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > MAX_CODEX_SSE_BYTES) {
          shouldStop = true;
          throw new Error(`Codex SSE stream exceeds maximum size (${MAX_CODEX_SSE_BYTES} bytes)`);
        }
        buffer += decoder.decode(value, { stream: true });
        let nlIdx = buffer.indexOf('\n');
        while (nlIdx !== -1) {
          const line = buffer.slice(0, nlIdx).replace(/\r$/, '');
          buffer = buffer.slice(nlIdx + 1);
          handleLine(line);
          if (shouldStop) break;
          nlIdx = buffer.indexOf('\n');
        }
      }
    }
    buffer += decoder.decode();
    if (!shouldStop && buffer) {
      for (const line of buffer.split(/\r?\n/)) {
        handleLine(line);
        if (shouldStop) break;
      }
    }
  } finally {
    if (shouldStop) {
      await reader.cancel().catch(() => {});
    }
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }

  return {
    b64Result,
    ...(sseError ? { sseError } : {}),
    ...(assistantText.trim() ? { assistantText: assistantText.trim().slice(0, 300) } : {}),
  };
}

export async function generateMediaImage(
  dataDir: string,
  opts: {
    prompt: string;
    size?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    fetchImpl?: FetchLike;
    lookupFn?: DnsLookupFn;
    resolveOAuthToken?: ExternalOAuthResolver;
  },
): Promise<{ buffer: Buffer; mimeType: string; model: string; providerId: string } | null> {
  const res = await generateMediaImageWithResult(dataDir, opts);
  if (!res.ok) return null;
  return { buffer: res.buffer, mimeType: res.mimeType, model: res.model, providerId: res.providerId };
}

function detectImageMime(buf: Buffer): string {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return 'image/png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  return 'image/png';
}

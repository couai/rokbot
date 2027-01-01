import { createHash } from 'node:crypto';
import dns from 'node:dns/promises';
import type { FetchLike } from '../kernel/providers/types.js';
import {
  assertSafeEndpointUrlSync,
  assertSafeFetchAddresses,
  createPinnedFetch,
  readBoundedResponseText,
  type DnsLookupFn,
} from '../util/ssrf.js';
import type { DeclarativeHttpActionDef } from './catalog.js';
import { applyHttpActionProjection } from './http-actions.js';

const NATIVE_FETCH = globalThis.fetch;
const NATIVE_DNS_LOOKUP = dns.lookup;
const MAX_RESPONSE_BYTES = 256 * 1024;
const MAX_RAW_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_HTTP_TIMEOUT_MS = 30_000;
const FEISHU_TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;
export const FEISHU_TENANT_TOKEN_CACHE_MAX_ENTRIES = 512;
const BLOCKED_HTTP_HEADERS = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'upgrade',
  'te',
  'trailer',
  'proxy-authorization',
  'proxy-connection',
]);
const feishuTenantTokenCache = new Map<string, { token: string; expiresAtMs: number }>();

export function clearFeishuTenantTokenCache(): void {
  feishuTenantTokenCache.clear();
}

function getCachedFeishuToken(cacheKey: string, now = Date.now()): string | null {
  const cached = feishuTenantTokenCache.get(cacheKey);
  if (!cached) return null;
  if (cached.expiresAtMs - now <= FEISHU_TOKEN_REFRESH_MARGIN_MS) {
    feishuTenantTokenCache.delete(cacheKey);
    return null;
  }
  // Refresh LRU recency
  feishuTenantTokenCache.delete(cacheKey);
  feishuTenantTokenCache.set(cacheKey, cached);
  return cached.token;
}

function pruneExpiredFeishuTokens(now = Date.now()): void {
  for (const [key, entry] of feishuTenantTokenCache) {
    if (entry.expiresAtMs - now <= FEISHU_TOKEN_REFRESH_MARGIN_MS) {
      feishuTenantTokenCache.delete(key);
    }
  }
}

function setCachedFeishuToken(cacheKey: string, token: string, expiresAtMs: number, now = Date.now()): void {
  pruneExpiredFeishuTokens(now);
  if (expiresAtMs - now <= FEISHU_TOKEN_REFRESH_MARGIN_MS) {
    feishuTenantTokenCache.delete(cacheKey);
    return;
  }
  if (feishuTenantTokenCache.has(cacheKey)) {
    feishuTenantTokenCache.delete(cacheKey);
  }
  while (feishuTenantTokenCache.size >= FEISHU_TENANT_TOKEN_CACHE_MAX_ENTRIES) {
    const oldestKey = feishuTenantTokenCache.keys().next().value;
    if (oldestKey === undefined) break;
    feishuTenantTokenCache.delete(oldestKey);
  }
  feishuTenantTokenCache.set(cacheKey, { token, expiresAtMs });
}

function isCustomFetchImpl(fetchImpl: FetchLike | undefined): boolean {
  return Boolean(
    fetchImpl &&
      fetchImpl !== (globalThis.fetch as unknown as FetchLike) &&
      fetchImpl !== (NATIVE_FETCH as unknown as FetchLike),
  );
}

function wrapNoRedirectFetch(fetchFn: FetchLike): FetchLike {
  return async (target, init = {}) => {
    let res: Response;
    try {
      res = await fetchFn(target, { ...init, redirect: 'error' });
    } catch (err) {
      const causeMsg =
        err && typeof err === 'object' && 'cause' in err && err.cause && typeof err.cause === 'object' && 'message' in err.cause
          ? String((err.cause as { message?: unknown }).message ?? '')
          : '';
      if (/unexpected redirect/i.test(causeMsg)) {
        throw Object.assign(new Error(causeMsg || 'unexpected redirect'), {
          cause: { message: causeMsg || 'unexpected redirect' },
        });
      }
      throw err;
    }
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel?.().catch(() => {});
      throw Object.assign(new Error(`unexpected redirect (HTTP ${res.status})`), {
        cause: { message: 'unexpected redirect' },
      });
    }
    return res;
  };
}

async function resolveSafeFetch(
  rawUrl: string,
  fetchImpl: FetchLike | undefined,
  opts: {
    allowLocalhost?: boolean;
    allowPrivateNetworks?: boolean;
    lookupFn?: DnsLookupFn;
  } = {},
): Promise<{ url: URL; fetchFn: FetchLike }> {
  const { allowLocalhost = false, allowPrivateNetworks = false, lookupFn } = opts;
  const customFetch = isCustomFetchImpl(fetchImpl);
  const isMockedDns = dns.lookup !== NATIVE_DNS_LOOKUP;

  if (customFetch && !lookupFn && !isMockedDns) {
    const parsed = assertSafeEndpointUrlSync(rawUrl, allowLocalhost, allowPrivateNetworks);
    return { url: parsed, fetchFn: wrapNoRedirectFetch(fetchImpl!) };
  }

  const { url, addresses } = await assertSafeFetchAddresses(
    rawUrl,
    allowLocalhost,
    lookupFn,
    allowPrivateNetworks,
  );
  if (customFetch) {
    return { url, fetchFn: wrapNoRedirectFetch(fetchImpl!) };
  }
  return { url, fetchFn: createPinnedFetch(addresses) as FetchLike };
}

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n\0]+/g, '');
}

function isAllowedHeaderName(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed || /[\r\n\0:]/.test(trimmed)) return false;
  return !BLOCKED_HTTP_HEADERS.has(trimmed.toLowerCase());
}

function scrubSecretsFromText(text: string, secrets: readonly string[], secretQueryParamNames: readonly string[] = []): string {
  let out = text;
  for (const rawSecret of secrets) {
    const s = rawSecret.trim();
    if (!s) continue;
    out = out.split(s).join('[REDACTED]');
    const encoded = encodeURIComponent(s);
    if (encoded && encoded !== s) {
      out = out.split(encoded).join('[REDACTED]');
    }
  }
  out = out.replace(/(\/bot)([^/\s?]+)(\/)/gi, '$1[REDACTED]$3');
  for (const param of secretQueryParamNames) {
    const clean = param.trim();
    if (!clean) continue;
    const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`([?&]${escaped}=)([^&#\\s]+)`, 'gi'), '$1[REDACTED]');
  }
  return out;
}

function clampResponse(raw: unknown): unknown {
  const s = JSON.stringify(raw ?? null);
  if (Buffer.byteLength(s, 'utf8') > MAX_RESPONSE_BYTES) {
    return { truncated: true, preview: s.slice(0, 200_000) };
  }
  return raw;
}

function throwScrubbedFetchError(
  err: unknown,
  secrets: readonly string[],
  secretQueryParamNames: readonly string[] = [],
): never {
  const rawMsg = err instanceof Error ? err.message : String(err);
  const scrubbed = scrubSecretsFromText(rawMsg, secrets, secretQueryParamNames);
  if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
    throw Object.assign(new Error(scrubbed), { name: err.name });
  }
  throw new Error(scrubbed);
}

function throwIfAborted(signal: AbortSignal | undefined, fallbackMessage: string): void {
  if (!signal?.aborted) return;
  const reason = signal.reason;
  if (reason instanceof Error && (reason.name === 'AbortError' || reason.name === 'TimeoutError')) {
    throw reason;
  }
  const msg =
    reason instanceof Error
      ? reason.message || fallbackMessage
      : typeof reason === 'string' && reason.trim()
        ? reason
        : fallbackMessage;
  throw Object.assign(new Error(msg), { name: 'AbortError' });
}

function combineRequestSignal(signal?: AbortSignal, timeoutMs = DEFAULT_HTTP_TIMEOUT_MS): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

async function fetchJsonSafe(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  lookupFn?: DnsLookupFn,
  secrets: readonly string[] = [],
): Promise<{ ok: boolean; status: number; data: unknown; text: string }> {
  throwIfAborted(init.signal ?? undefined, 'Connector HTTP request aborted');
  let safeUrl: URL;
  let fetchFn: FetchLike;
  try {
    ({ url: safeUrl, fetchFn } = await resolveSafeFetch(url, fetchImpl, { lookupFn }));
  } catch (err) {
    throwScrubbedFetchError(err, secrets);
  }
  let resp: Response;
  let text: string;
  try {
    resp = await fetchFn(safeUrl.toString(), {
      ...init,
      redirect: 'error',
      signal: combineRequestSignal(init.signal ?? undefined),
    });
    ({ text } = await readBoundedResponseText(resp, MAX_RAW_RESPONSE_BYTES, {
      throwOnExceed: false,
      label: 'Connector HTTP response',
    }));
  } catch (err) {
    throwScrubbedFetchError(err, secrets);
  }
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text.slice(0, 4000) };
  }
  return { ok: resp.ok, status: resp.status, data: clampResponse(data), text };
}

/* ------------------------ Feishu / Lark ------------------------ */

function feishuBaseUrl(region?: string): string {
  return String(region ?? '').toLowerCase() === 'lark'
    ? 'https://open.larksuite.com'
    : 'https://open.feishu.cn';
}

async function resolveFeishuToken(
  creds: Record<string, unknown>,
  fetchImpl: FetchLike,
  lookupFn?: DnsLookupFn,
  signal?: AbortSignal,
): Promise<{ token: string; baseUrl: string }> {
  const baseUrl = feishuBaseUrl(typeof creds.region === 'string' ? creds.region : undefined);
  const userTok = typeof creds.accessToken === 'string' ? creds.accessToken.trim() : '';
  if (userTok && !userTok.startsWith('demo-oauth-')) {
    return { token: userTok, baseUrl };
  }
  const appId = typeof creds.appId === 'string' ? creds.appId.trim() : '';
  const appSecret = typeof creds.appSecret === 'string' ? creds.appSecret.trim() : '';
  if (!appId || !appSecret) {
    throw new Error('Feishu/Lark requires either User Access Token or App ID + App Secret');
  }
  const secretHash = createHash('sha256').update(appSecret).digest('hex');
  const cacheKey = `${baseUrl}::${appId}::${secretHash}`;
  const cachedToken = getCachedFeishuToken(cacheKey);
  if (cachedToken) {
    return { token: cachedToken, baseUrl };
  }
  const res = await fetchJsonSafe(
    fetchImpl,
    `${baseUrl}/open-apis/auth/v3/tenant_access_token/internal`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
      signal,
    },
    lookupFn,
    [appSecret],
  );
  const obj = (res.data ?? {}) as Record<string, unknown>;
  if (!res.ok || (obj.code !== undefined && obj.code !== 0)) {
    throw new Error(`Feishu auth failed (${res.status}): ${String(obj.msg ?? res.text.slice(0, 200))}`);
  }
  const token = String(obj.tenant_access_token ?? '').trim();
  if (!token) throw new Error('Feishu auth response missing tenant_access_token');
  const expireSec = typeof obj.expire === 'number' && Number.isFinite(obj.expire) ? obj.expire : 7200;
  const now = Date.now();
  setCachedFeishuToken(cacheKey, token, now + expireSec * 1000, now);
  return { token, baseUrl };
}

export async function testFeishuCredentials(
  creds: Record<string, unknown>,
  fetchImpl: FetchLike,
  lookupFn?: DnsLookupFn,
): Promise<{ ok: boolean; message: string; error?: string }> {
  try {
    const { token, baseUrl } = await resolveFeishuToken(creds, fetchImpl, lookupFn);
    if (typeof creds.accessToken === 'string' && creds.accessToken.trim() && !creds.accessToken.startsWith('demo-oauth-')) {
      const info = await fetchJsonSafe(
        fetchImpl,
        `${baseUrl}/open-apis/authen/v1/user_info`,
        { method: 'GET', headers: { Authorization: `Bearer ${token}` } },
        lookupFn,
      );
      const obj = (info.data ?? {}) as Record<string, unknown>;
      if (!info.ok || (obj.code !== undefined && obj.code !== 0)) {
        return { ok: false, message: 'Feishu user token invalid', error: String(obj.msg ?? `HTTP ${info.status}`) };
      }
      return { ok: true, message: `Feishu/Lark user token verified (${baseUrl})` };
    }
    return { ok: true, message: `Feishu/Lark tenant_access_token verified (${baseUrl})` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, message: msg, error: msg };
  }
}

export async function executeFeishuTool(
  toolName: string,
  args: Record<string, unknown>,
  creds: Record<string, unknown>,
  fetchImpl: FetchLike,
  lookupFn?: DnsLookupFn,
  signal?: AbortSignal,
): Promise<{ output: unknown; isError?: boolean } | null> {
  const SUPPORTED = new Set([
    'feishu_list_chats',
    'feishu_send_message',
    'feishu_list_messages',
    'feishu_read_doc',
    'feishu_create_doc',
    'feishu_search_drive',
  ]);
  if (!SUPPORTED.has(toolName)) return null;

  const { token, baseUrl } = await resolveFeishuToken(creds, fetchImpl, lookupFn, signal);
  const authHeaders = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  if (toolName === 'feishu_list_chats') {
    const pageSize = typeof args.page_size === 'number' ? Math.max(1, Math.min(100, args.page_size)) : 20;
    const res = await fetchJsonSafe(
      fetchImpl,
      `${baseUrl}/open-apis/im/v1/chats?page_size=${pageSize}`,
      { method: 'GET', headers: authHeaders, signal },
      lookupFn,
    );
    const code = (res.data as Record<string, unknown> | null)?.code;
    return { output: res.data, isError: !res.ok || (code !== undefined && code !== 0) };
  }

  if (toolName === 'feishu_send_message') {
    const receiveId = String(args.receive_id ?? args.chat_id ?? args.open_id ?? '').trim();
    const text = String(args.text ?? args.content ?? '').trim();
    if (!receiveId || !text) {
      return { output: { error: 'receive_id and text are required' }, isError: true };
    }
    const idType = String(args.receive_id_type ?? (receiveId.startsWith('ou_') ? 'open_id' : 'chat_id')).trim();
    const res = await fetchJsonSafe(
      fetchImpl,
      `${baseUrl}/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(idType)}`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          receive_id: receiveId,
          msg_type: 'text',
          content: JSON.stringify({ text }),
        }),
        signal,
      },
      lookupFn,
    );
    const code = (res.data as Record<string, unknown> | null)?.code;
    return { output: res.data, isError: !res.ok || (code !== undefined && code !== 0) };
  }

  if (toolName === 'feishu_list_messages') {
    const containerId = String(args.container_id ?? args.chat_id ?? '').trim();
    if (!containerId) return { output: { error: 'container_id is required' }, isError: true };
    const pageSize = typeof args.page_size === 'number' ? Math.max(1, Math.min(50, args.page_size)) : 20;
    const res = await fetchJsonSafe(
      fetchImpl,
      `${baseUrl}/open-apis/im/v1/messages?container_id_type=chat&container_id=${encodeURIComponent(containerId)}&page_size=${pageSize}`,
      { method: 'GET', headers: authHeaders, signal },
      lookupFn,
    );
    const code = (res.data as Record<string, unknown> | null)?.code;
    return { output: res.data, isError: !res.ok || (code !== undefined && code !== 0) };
  }

  if (toolName === 'feishu_read_doc') {
    const docId = String(args.document_id ?? args.doc_id ?? '').trim();
    if (!docId) return { output: { error: 'document_id is required' }, isError: true };
    const res = await fetchJsonSafe(
      fetchImpl,
      `${baseUrl}/open-apis/docx/v1/documents/${encodeURIComponent(docId)}/raw_content`,
      { method: 'GET', headers: authHeaders, signal },
      lookupFn,
    );
    const code = (res.data as Record<string, unknown> | null)?.code;
    return { output: res.data, isError: !res.ok || (code !== undefined && code !== 0) };
  }

  if (toolName === 'feishu_create_doc') {
    const title = String(args.title ?? 'Untitled Document').trim();
    const body: Record<string, unknown> = { title };
    if (typeof args.folder_token === 'string' && args.folder_token.trim()) {
      body.folder_token = args.folder_token.trim();
    }
    const res = await fetchJsonSafe(
      fetchImpl,
      `${baseUrl}/open-apis/docx/v1/documents`,
      { method: 'POST', headers: authHeaders, body: JSON.stringify(body), signal },
      lookupFn,
    );
    const code = (res.data as Record<string, unknown> | null)?.code;
    return { output: res.data, isError: !res.ok || (code !== undefined && code !== 0) };
  }

  if (toolName === 'feishu_search_drive') {
    const query = String(args.query ?? '').trim();
    const count = typeof args.count === 'number' ? Math.max(1, Math.min(50, args.count)) : 20;
    const res = await fetchJsonSafe(
      fetchImpl,
      `${baseUrl}/open-apis/suite/docs-api/search/object`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ search_key: query, count, offset: 0 }),
        signal,
      },
      lookupFn,
    );
    const code = (res.data as Record<string, unknown> | null)?.code;
    return { output: res.data, isError: !res.ok || (code !== undefined && code !== 0) };
  }

  return null;
}

/* ------------------------ Native SaaS Executors ------------------------ */

export async function executeNativeConnectorTool(params: {
  presetId: string;
  toolName: string;
  args: Record<string, unknown>;
  creds: Record<string, unknown>;
  token: string;
  fetchImpl: FetchLike;
  lookupFn?: DnsLookupFn;
  signal?: AbortSignal;
}): Promise<{ output: unknown; isError?: boolean } | null> {
  const { presetId, toolName, args, creds, token, fetchImpl, lookupFn, signal } = params;

  if (presetId === 'feishu') {
    return await executeFeishuTool(toolName, args, creds, fetchImpl, lookupFn, signal);
  }

  if (presetId === 'telegram') {
    if (!token) throw new Error('Telegram Bot Token is required');
    const base = `https://api.telegram.org/bot${encodeURIComponent(token)}`;
    if (toolName === 'telegram_get_me') {
      const res = await fetchJsonSafe(fetchImpl, `${base}/getMe`, { method: 'GET', signal }, lookupFn, [token]);
      return { output: res.data, isError: !res.ok || (res.data as Record<string, unknown> | null)?.ok === false };
    }
    if (toolName === 'telegram_send_message') {
      const chatId = String(args.chat_id ?? '').trim();
      const text = String(args.text ?? '').trim();
      if (!chatId || !text) return { output: { error: 'chat_id and text are required' }, isError: true };
      const res = await fetchJsonSafe(
        fetchImpl,
        `${base}/sendMessage`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: chatId, text }),
          signal,
        },
        lookupFn,
        [token],
      );
      return { output: res.data, isError: !res.ok || (res.data as Record<string, unknown> | null)?.ok === false };
    }
    if (toolName === 'telegram_get_updates') {
      const sp = new URLSearchParams();
      if (typeof args.limit === 'number') sp.set('limit', String(Math.max(1, Math.min(100, args.limit))));
      if (typeof args.offset === 'number') sp.set('offset', String(args.offset));
      const qs = sp.toString();
      const res = await fetchJsonSafe(fetchImpl, `${base}/getUpdates${qs ? `?${qs}` : ''}`, { method: 'GET', signal }, lookupFn, [token]);
      return { output: res.data, isError: !res.ok || (res.data as Record<string, unknown> | null)?.ok === false };
    }
    return null;
  }

  if (presetId === 'github') {
    if (!token) return null;
    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'rokbot-host-native',
      'Content-Type': 'application/json',
    };
    if (toolName === 'github_list_repos') {
      const perPage = typeof args.per_page === 'number' ? Math.max(1, Math.min(100, args.per_page)) : 10;
      const res = await fetchJsonSafe(
        fetchImpl,
        `https://api.github.com/user/repos?per_page=${perPage}&sort=updated`,
        { method: 'GET', headers, signal },
        lookupFn,
      );
      return { output: res.data, isError: !res.ok };
    }
    if (toolName === 'github_list_issues') {
      const repo = String(args.repo ?? '').trim();
      if (!/^[^/]+\/[^/]+$/.test(repo)) return { output: { error: 'repo must be "owner/name"' }, isError: true };
      const state = typeof args.state === 'string' && ['open', 'closed', 'all'].includes(args.state) ? args.state : 'open';
      const res = await fetchJsonSafe(
        fetchImpl,
        `https://api.github.com/repos/${repo}/issues?state=${encodeURIComponent(state)}&per_page=20`,
        { method: 'GET', headers, signal },
        lookupFn,
      );
      return { output: res.data, isError: !res.ok };
    }
    if (toolName === 'github_create_issue') {
      const repo = String(args.repo ?? '').trim();
      const title = String(args.title ?? '').trim();
      if (!/^[^/]+\/[^/]+$/.test(repo) || !title) {
        return { output: { error: 'repo ("owner/name") and title are required' }, isError: true };
      }
      const res = await fetchJsonSafe(
        fetchImpl,
        `https://api.github.com/repos/${repo}/issues`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({ title, ...(typeof args.body === 'string' ? { body: args.body } : {}) }),
          signal,
        },
        lookupFn,
      );
      return { output: res.data, isError: !res.ok };
    }
    return null;
  }

  if (presetId === 'slack') {
    if (!token) return null;
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    if (toolName === 'slack_list_channels') {
      const limit = typeof args.limit === 'number' ? Math.max(1, Math.min(200, args.limit)) : 50;
      const res = await fetchJsonSafe(
        fetchImpl,
        `https://slack.com/api/conversations.list?limit=${limit}`,
        { method: 'GET', headers, signal },
        lookupFn,
      );
      return { output: res.data, isError: !res.ok || (res.data as Record<string, unknown> | null)?.ok === false };
    }
    if (toolName === 'slack_post_message') {
      const channel = String(args.channel ?? '').trim();
      const text = String(args.text ?? '').trim();
      if (!channel || !text) return { output: { error: 'channel and text are required' }, isError: true };
      const res = await fetchJsonSafe(
        fetchImpl,
        'https://slack.com/api/chat.postMessage',
        { method: 'POST', headers, body: JSON.stringify({ channel, text }), signal },
        lookupFn,
      );
      return { output: res.data, isError: !res.ok || (res.data as Record<string, unknown> | null)?.ok === false };
    }
    return null;
  }

  if (presetId === 'notion') {
    if (!token) return null;
    const headers = {
      Authorization: `Bearer ${token}`,
      'Notion-Version': '2022-06-28',
      'Content-Type': 'application/json',
    };
    if (toolName === 'notion_search') {
      const body: Record<string, unknown> = {
        page_size: typeof args.page_size === 'number' ? Math.max(1, Math.min(100, args.page_size)) : 20,
      };
      if (typeof args.query === 'string' && args.query.trim()) body.query = args.query.trim();
      const res = await fetchJsonSafe(
        fetchImpl,
        'https://api.notion.com/v1/search',
        { method: 'POST', headers, body: JSON.stringify(body), signal },
        lookupFn,
      );
      return { output: res.data, isError: !res.ok };
    }
    if (toolName === 'notion_create_page') {
      const parentId = String(args.parent_id ?? args.parentId ?? '').trim();
      const title = String(args.title ?? '').trim();
      if (!parentId || !title) {
        return { output: { error: 'parent_id and title are required' }, isError: true };
      }
      const content = typeof args.content === 'string' ? args.content : '';
      const res = await fetchJsonSafe(
        fetchImpl,
        'https://api.notion.com/v1/pages',
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            parent: { page_id: parentId },
            properties: {
              title: { title: [{ text: { content: title } }] },
            },
            ...(content
              ? {
                  children: [
                    {
                      object: 'block',
                      type: 'paragraph',
                      paragraph: { rich_text: [{ type: 'text', text: { content: content.slice(0, 2000) } }] },
                    },
                  ],
                }
              : {}),
          }),
          signal,
        },
        lookupFn,
      );
      return { output: res.data, isError: !res.ok };
    }
    return null;
  }

  return null;
}

/* ------------------ Declarative Plugin HTTP Actions ------------------ */

const TEMPLATE_PLACEHOLDER_RE = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g;

function hasHeaderCaseInsensitive(headers: Record<string, string>, name: string): boolean {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((k) => k.toLowerCase() === lower);
}

function setHeaderCaseInsensitive(headers: Record<string, string>, name: string, value: string): void {
  const lower = name.toLowerCase();
  for (const existingKey of Object.keys(headers)) {
    if (existingKey.toLowerCase() === lower) {
      delete headers[existingKey];
    }
  }
  headers[name] = value;
}

function collectTemplateConfigSecrets(
  node: unknown,
  config: Record<string, unknown>,
  secrets: Set<string>,
): boolean {
  let usedNonBaseConfig = false;
  if (typeof node === 'string') {
    for (const match of node.matchAll(TEMPLATE_PLACEHOLDER_RE)) {
      const key = match[1];
      if (!key || !key.startsWith('config.')) continue;
      const cfgKey = key.slice(7);
      if (cfgKey === 'baseUrl') continue;
      usedNonBaseConfig = true;
      const val = config[cfgKey];
      if (val !== undefined && val !== null) {
        const str = String(val).trim();
        if (str) secrets.add(str);
      }
    }
    return usedNonBaseConfig;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      if (collectTemplateConfigSecrets(item, config, secrets)) usedNonBaseConfig = true;
    }
    return usedNonBaseConfig;
  }
  if (node && typeof node === 'object') {
    for (const val of Object.values(node as Record<string, unknown>)) {
      if (collectTemplateConfigSecrets(val, config, secrets)) usedNonBaseConfig = true;
    }
    return usedNonBaseConfig;
  }
  return false;
}

function isDotTraversalValue(raw: string): boolean {
  let cur = raw;
  for (let i = 0; i < 3; i += 1) {
    if (cur === '.' || cur === '..') return true;
    let next: string;
    try {
      next = decodeURIComponent(cur);
    } catch {
      break;
    }
    if (next === cur) break;
    cur = next;
  }
  return cur === '.' || cur === '..';
}

function resolveTemplateValue(
  key: string,
  args: Record<string, unknown>,
  config: Record<string, unknown>,
): unknown {
  if (key.startsWith('config.')) return config[key.slice(7)];
  if (key.startsWith('args.')) {
    return Object.prototype.hasOwnProperty.call(args, key) ? args[key] : args[key.slice(5)];
  }
  return args[key];
}

function substituteString(
  template: string,
  args: Record<string, unknown>,
  config: Record<string, unknown>,
  encode: boolean,
): string {
  return template.replace(TEMPLATE_PLACEHOLDER_RE, (_m, key: string) => {
    const val = resolveTemplateValue(key, args, config);
    const str = val === undefined || val === null ? '' : String(val);
    return encode ? encodeURIComponent(str) : str;
  });
}

function substituteUrlPathPart(
  pathTemplate: string,
  args: Record<string, unknown>,
  config: Record<string, unknown>,
): string {
  if (!pathTemplate) return '';
  return pathTemplate
    .split('/')
    .map((segment) => {
      if (!segment.includes('{{')) return segment;
      const substitutedSegment = segment.replace(TEMPLATE_PLACEHOLDER_RE, (_m, key: string) => {
        const val = resolveTemplateValue(key, args, config);
        const str = val === undefined || val === null ? '' : String(val);
        if (!key.startsWith('config.') && isDotTraversalValue(str)) {
          throw new Error('URL path argument cannot be "." or ".."');
        }
        return encodeURIComponent(str);
      });
      if (isDotTraversalValue(substitutedSegment)) {
        throw new Error('URL path segment cannot resolve to "." or ".."');
      }
      return substitutedSegment;
    })
    .join('/');
}

function splitUrlPathAndSuffix(rest: string): [string, string] {
  const qIdx = rest.indexOf('?');
  const hIdx = rest.indexOf('#');
  let splitIdx = -1;
  if (qIdx >= 0 && hIdx >= 0) splitIdx = Math.min(qIdx, hIdx);
  else splitIdx = Math.max(qIdx, hIdx);
  if (splitIdx < 0) return [rest, ''];
  return [rest.slice(0, splitIdx), rest.slice(splitIdx)];
}

function substituteUrlTemplate(
  template: string,
  args: Record<string, unknown>,
  config: Record<string, unknown>,
): string {
  const baseMatch = /^\{\{\s*config\.([a-zA-Z0-9_.-]+)\s*\}\}(.*)$/s.exec(template);
  let expectedOrigin: string;
  let substituted: string;
  if (baseMatch) {
    const baseKey = baseMatch[1] ?? '';
    const rest = baseMatch[2] ?? '';
    const rawBase = config[baseKey] === undefined || config[baseKey] === null ? '' : String(config[baseKey]).trim();
    if (!/^https?:\/\//i.test(rawBase)) return '';
    let baseUrl: URL;
    try {
      baseUrl = new URL(rawBase);
    } catch {
      return '';
    }
    if ((baseUrl.protocol !== 'http:' && baseUrl.protocol !== 'https:') || baseUrl.username || baseUrl.password) {
      throw new Error('URL base config must be a valid http(s) URL without embedded credentials');
    }
    expectedOrigin = baseUrl.origin;
    const normalizedBase = rest.startsWith('/') ? rawBase.replace(/\/+$/, '') : rawBase;
    const [pathPart, suffixPart] = splitUrlPathAndSuffix(rest);
    substituted = `${normalizedBase}${substituteUrlPathPart(pathPart, args, config)}${substituteString(suffixPart, args, config, true)}`;
  } else {
    const firstPlaceholder = template.indexOf('{{');
    const literalPrefix = firstPlaceholder >= 0 ? template.slice(0, firstPlaceholder) : template;
    let prefixUrl: URL;
    try {
      prefixUrl = new URL(literalPrefix);
    } catch {
      throw new Error('URL template prefix is not a valid base URL');
    }
    if ((prefixUrl.protocol !== 'http:' && prefixUrl.protocol !== 'https:') || prefixUrl.username || prefixUrl.password) {
      throw new Error('URL template must not contain embedded credentials');
    }
    expectedOrigin = prefixUrl.origin;
    const schemeEnd = template.indexOf('://');
    const afterSchemeIdx = schemeEnd >= 0 ? schemeEnd + 3 : 0;
    const firstDelim = (() => {
      const candidates = [template.indexOf('/', afterSchemeIdx), template.indexOf('?', afterSchemeIdx), template.indexOf('#', afterSchemeIdx)]
        .filter((idx) => idx >= 0);
      return candidates.length > 0 ? Math.min(...candidates) : -1;
    })();
    if (firstDelim < 0) {
      substituted = substituteString(template, args, config, true);
    } else {
      const originPrefix = template.slice(0, firstDelim);
      const rest = template.slice(firstDelim);
      const [pathPart, suffixPart] = splitUrlPathAndSuffix(rest);
      substituted = `${substituteString(originPrefix, args, config, true)}${substituteUrlPathPart(pathPart, args, config)}${substituteString(suffixPart, args, config, true)}`;
    }
  }

  let finalUrl: URL;
  try {
    finalUrl = new URL(substituted);
  } catch {
    throw new Error('Substituted URL is invalid');
  }
  if (finalUrl.username || finalUrl.password) {
    throw new Error('Substituted URL must not contain credentials');
  }
  if (finalUrl.origin !== expectedOrigin) {
    throw new Error(`Substituted URL origin mismatch: expected ${expectedOrigin}, got ${finalUrl.origin}`);
  }
  return substituted;
}

function substituteDeep(
  node: unknown,
  args: Record<string, unknown>,
  config: Record<string, unknown>,
): unknown {
  if (typeof node === 'string') {
    const exactMatch = /^\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}$/.exec(node);
    if (exactMatch?.[1]) {
      return resolveTemplateValue(exactMatch[1], args, config);
    }
    return substituteString(node, args, config, false);
  }
  if (Array.isArray(node)) {
    return node.map((item) => substituteDeep(item, args, config));
  }
  if (node && typeof node === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      out[k] = substituteDeep(v, args, config);
    }
    return out;
  }
  return node;
}

export async function executeDeclarativeHttpAction(params: {
  action: DeclarativeHttpActionDef;
  args: Record<string, unknown>;
  config: Record<string, unknown>;
  token: string;
  fetchImpl: FetchLike;
  lookupFn?: DnsLookupFn;
  allowLocalhost?: boolean;
  allowPrivateNetworks?: boolean;
  signal?: AbortSignal;
}): Promise<{ output: unknown; isError?: boolean }> {
  const {
    action,
    args,
    config,
    token,
    fetchImpl,
    lookupFn,
    allowLocalhost = false,
    allowPrivateNetworks = false,
    signal,
  } = params;
  throwIfAborted(signal, 'HTTP action aborted');

  const secrets = new Set<string>();
  if (token) secrets.add(token);
  collectTemplateConfigSecrets(action.urlTemplate, config, secrets);
  collectTemplateConfigSecrets(action.headers, config, secrets);
  collectTemplateConfigSecrets(action.bodyTemplate, config, secrets);
  const secretQueryParams: string[] = [];
  if (action.queryParams) {
    for (const [k, vTpl] of Object.entries(action.queryParams)) {
      if (collectTemplateConfigSecrets(vTpl, config, secrets)) {
        secretQueryParams.push(k);
      }
    }
  }
  const placement = action.authPlacement ?? 'bearer';
  if (token && placement === 'query' && action.authHeaderName) {
    secretQueryParams.push(action.authHeaderName);
  }
  const secretList = [...secrets];

  let targetUrl: URL;
  let fetchFn: FetchLike;
  try {
    const resolvedUrlStr = substituteUrlTemplate(action.urlTemplate, args, config);
    const resolved = await resolveSafeFetch(resolvedUrlStr, fetchImpl, {
      allowLocalhost,
      allowPrivateNetworks,
      lookupFn,
    });
    targetUrl = resolved.url;
    fetchFn = resolved.fetchFn;
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : 'URL blocked by SSRF guard';
    return {
      output: { error: scrubSecretsFromText(rawMsg, secretList, secretQueryParams) },
      isError: true,
    };
  }

  if (action.queryParams) {
    for (const [k, vTpl] of Object.entries(action.queryParams)) {
      const val = substituteString(vTpl, args, config, false);
      if (val !== '') targetUrl.searchParams.set(k, val);
    }
  }

  const headers: Record<string, string> = { Accept: 'application/json' };
  if (action.headers) {
    for (const [k, vTpl] of Object.entries(action.headers)) {
      if (!isAllowedHeaderName(k)) continue;
      setHeaderCaseInsensitive(headers, k.trim(), sanitizeHeaderValue(substituteString(vTpl, args, config, false)));
    }
  }

  if (token) {
    if (placement === 'bearer') {
      setHeaderCaseInsensitive(headers, 'Authorization', sanitizeHeaderValue(`${action.authPrefix ?? 'Bearer '}${token}`));
    } else if (placement === 'header' && action.authHeaderName && isAllowedHeaderName(action.authHeaderName)) {
      setHeaderCaseInsensitive(headers, action.authHeaderName.trim(), sanitizeHeaderValue(`${action.authPrefix ?? ''}${token}`));
    } else if (placement === 'query' && action.authHeaderName) {
      targetUrl.searchParams.set(action.authHeaderName, token);
    }
  }

  let body: string | undefined;
  if (action.method !== 'GET' && action.method !== 'DELETE' && action.bodyTemplate !== undefined) {
    if (!hasHeaderCaseInsensitive(headers, 'Content-Type')) {
      setHeaderCaseInsensitive(headers, 'Content-Type', 'application/json');
    }
    body = JSON.stringify(substituteDeep(action.bodyTemplate, args, config));
  }

  let resp: Response;
  let text: string;
  try {
    resp = await fetchFn(targetUrl.toString(), {
      method: action.method,
      headers,
      ...(body !== undefined ? { body } : {}),
      redirect: 'error',
      signal: combineRequestSignal(signal),
    });
    ({ text } = await readBoundedResponseText(resp, MAX_RAW_RESPONSE_BYTES, {
      throwOnExceed: false,
      label: 'HTTP action response',
    }));
  } catch (err) {
    throwScrubbedFetchError(err, secretList, secretQueryParams);
  }
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text.slice(0, 4000) };
  }
  const processed = resp.ok ? applyHttpActionProjection(data, action) : data;
  return { output: clampResponse(processed), isError: !resp.ok };
}

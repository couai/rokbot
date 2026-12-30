import type { FetchLike } from '../kernel/providers/types.js';
import { assertSafeFetchUrl, type DnsLookupFn } from '../util/ssrf.js';
import type { DeclarativeHttpActionDef } from './catalog.js';
import { applyHttpActionProjection } from './http-actions.js';

const MAX_RESPONSE_BYTES = 256 * 1024;
const feishuTenantTokenCache = new Map<string, { token: string; expiresAtMs: number }>();

function clampResponse(raw: unknown): unknown {
  const s = JSON.stringify(raw ?? null);
  if (Buffer.byteLength(s, 'utf8') > MAX_RESPONSE_BYTES) {
    return { truncated: true, preview: s.slice(0, 200_000) };
  }
  return raw;
}

async function fetchJsonSafe(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  lookupFn?: DnsLookupFn,
): Promise<{ ok: boolean; status: number; data: unknown; text: string }> {
  await assertSafeFetchUrl(url, false, lookupFn);
  const resp = await fetchImpl(url, { ...init, redirect: 'error' });
  const text = await resp.text();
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
  const cacheKey = `${baseUrl}::${appId}`;
  const cached = feishuTenantTokenCache.get(cacheKey);
  if (cached && cached.expiresAtMs - Date.now() > 5 * 60_000) {
    return { token: cached.token, baseUrl };
  }
  const res = await fetchJsonSafe(
    fetchImpl,
    `${baseUrl}/open-apis/auth/v3/tenant_access_token/internal`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
    },
    lookupFn,
  );
  const obj = (res.data ?? {}) as Record<string, unknown>;
  if (!res.ok || (obj.code !== undefined && obj.code !== 0)) {
    throw new Error(`Feishu auth failed (${res.status}): ${String(obj.msg ?? res.text.slice(0, 200))}`);
  }
  const token = String(obj.tenant_access_token ?? '').trim();
  if (!token) throw new Error('Feishu auth response missing tenant_access_token');
  const expireSec = typeof obj.expire === 'number' ? obj.expire : 7200;
  feishuTenantTokenCache.set(cacheKey, { token, expiresAtMs: Date.now() + expireSec * 1000 });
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

  const { token, baseUrl } = await resolveFeishuToken(creds, fetchImpl, lookupFn);
  const authHeaders = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  if (toolName === 'feishu_list_chats') {
    const pageSize = typeof args.page_size === 'number' ? Math.max(1, Math.min(100, args.page_size)) : 20;
    const res = await fetchJsonSafe(
      fetchImpl,
      `${baseUrl}/open-apis/im/v1/chats?page_size=${pageSize}`,
      { method: 'GET', headers: authHeaders },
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
      { method: 'GET', headers: authHeaders },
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
      { method: 'GET', headers: authHeaders },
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
      { method: 'POST', headers: authHeaders, body: JSON.stringify(body) },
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
}): Promise<{ output: unknown; isError?: boolean } | null> {
  const { presetId, toolName, args, creds, token, fetchImpl, lookupFn } = params;

  if (presetId === 'feishu') {
    return await executeFeishuTool(toolName, args, creds, fetchImpl, lookupFn);
  }

  if (presetId === 'telegram') {
    if (!token) throw new Error('Telegram Bot Token is required');
    const base = `https://api.telegram.org/bot${encodeURIComponent(token)}`;
    if (toolName === 'telegram_get_me') {
      const res = await fetchJsonSafe(fetchImpl, `${base}/getMe`, { method: 'GET' }, lookupFn);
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
        },
        lookupFn,
      );
      return { output: res.data, isError: !res.ok || (res.data as Record<string, unknown> | null)?.ok === false };
    }
    if (toolName === 'telegram_get_updates') {
      const sp = new URLSearchParams();
      if (typeof args.limit === 'number') sp.set('limit', String(Math.max(1, Math.min(100, args.limit))));
      if (typeof args.offset === 'number') sp.set('offset', String(args.offset));
      const qs = sp.toString();
      const res = await fetchJsonSafe(fetchImpl, `${base}/getUpdates${qs ? `?${qs}` : ''}`, { method: 'GET' }, lookupFn);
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
        { method: 'GET', headers },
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
        { method: 'GET', headers },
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
        { method: 'GET', headers },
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
        { method: 'POST', headers, body: JSON.stringify({ channel, text }) },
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
        { method: 'POST', headers, body: JSON.stringify(body) },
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
  return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_m, key: string) => {
    const val = resolveTemplateValue(key, args, config);
    const str = val === undefined || val === null ? '' : String(val);
    return encode ? encodeURIComponent(str) : str;
  });
}

function substituteUrlTemplate(
  template: string,
  args: Record<string, unknown>,
  config: Record<string, unknown>,
): string {
  const baseMatch = /^\{\{\s*config\.([a-zA-Z0-9_.-]+)\s*\}\}(.*)$/s.exec(template);
  if (!baseMatch) {
    return substituteString(template, args, config, true);
  }
  const baseKey = baseMatch[1] ?? '';
  const rest = baseMatch[2] ?? '';
  const rawBase = config[baseKey] === undefined || config[baseKey] === null ? '' : String(config[baseKey]).trim();
  if (!/^https?:\/\//i.test(rawBase)) return '';
  const normalizedBase = rest.startsWith('/') ? rawBase.replace(/\/+$/, '') : rawBase;
  return `${normalizedBase}${substituteString(rest, args, config, true)}`;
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
  } = params;
  const resolvedUrlStr = substituteUrlTemplate(action.urlTemplate, args, config);
  let targetUrl: URL;
  try {
    targetUrl = await assertSafeFetchUrl(resolvedUrlStr, allowLocalhost, lookupFn, allowPrivateNetworks);
  } catch (err) {
    return { output: { error: err instanceof Error ? err.message : 'URL blocked by SSRF guard' }, isError: true };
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
      headers[k] = substituteString(vTpl, args, config, false);
    }
  }

  const placement = action.authPlacement ?? 'bearer';
  if (token) {
    if (placement === 'bearer') {
      headers.Authorization = `${action.authPrefix ?? 'Bearer '}${token}`;
    } else if (placement === 'header' && action.authHeaderName) {
      headers[action.authHeaderName] = `${action.authPrefix ?? ''}${token}`;
    } else if (placement === 'query' && action.authHeaderName) {
      targetUrl.searchParams.set(action.authHeaderName, token);
    }
  }

  let body: string | undefined;
  if (action.method !== 'GET' && action.method !== 'DELETE' && action.bodyTemplate !== undefined) {
    headers['Content-Type'] = headers['Content-Type'] ?? 'application/json';
    body = JSON.stringify(substituteDeep(action.bodyTemplate, args, config));
  }

  const resp = await fetchImpl(targetUrl.toString(), {
    method: action.method,
    headers,
    ...(body !== undefined ? { body } : {}),
    redirect: 'error',
  });
  const text = await resp.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text.slice(0, 4000) };
  }
  const processed = resp.ok ? applyHttpActionProjection(data, action) : data;
  return { output: clampResponse(processed), isError: !resp.ok };
}

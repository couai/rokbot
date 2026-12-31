import type { FetchLike } from '../../kernel/providers/types.js';
import type { DnsLookupFn } from '../../util/ssrf.js';
import { readWebServicesConfig, resolveWebProvider, type WebProviderConfig } from './config.js';
import {
  computeCandidateAttemptTimeoutMs,
  createSafeExternalFetch,
  executeExternalFetchWithRetry,
  readBoundedExternalJson,
  readErrorSnippet,
} from './http.js';

const MAX_WEB_SEARCH_JSON_BYTES = 4 * 1024 * 1024;

function clampMaxResults(maxResults: number): number {
  if (!Number.isFinite(maxResults)) return 8;
  return Math.max(1, Math.min(20, Math.floor(maxResults)));
}

export interface WebSearchCallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  retryOn5xx?: boolean;
  retryOn429?: boolean;
  lookupFn?: DnsLookupFn;
}

export async function runWebSearchDirect(
  provider: WebProviderConfig,
  query: string,
  maxResults = 8,
  fetchImpl?: FetchLike,
  opts?: WebSearchCallOptions,
): Promise<{
  ok: boolean;
  answer?: string;
  results: Array<{ title: string; url: string; snippet: string }>;
  error?: string;
}> {
  const cleanQuery = query.trim();
  if (!cleanQuery) {
    return { ok: false, results: [], error: 'query is required' };
  }
  if (opts?.signal?.aborted) {
    return { ok: false, results: [], error: 'Request aborted' };
  }
  const safeMaxResults = clampMaxResults(maxResults);
  const fetchFn = createSafeExternalFetch({
    fetchImpl,
    allowLocalhost: true,
    lookupFn: opts?.lookupFn,
  });
  const adapter = (provider.adapter || '').trim().toLowerCase();
  const base = (provider.baseUrl || '').replace(/\/+$/, '');
  const timeoutMs =
    typeof opts?.timeoutMs === 'number' && opts.timeoutMs >= 100 ? opts.timeoutMs : 45_000;
  const timeoutSig = AbortSignal.timeout(timeoutMs);
  const signal = opts?.signal ? AbortSignal.any([timeoutSig, opts.signal]) : timeoutSig;

  const retryOpts = {
    delaysMs: [350, 1000],
    signal,
    retryOn5xx: Boolean(opts?.retryOn5xx),
    retryOn429: opts?.retryOn429 ?? true,
  };

  try {
    if (adapter === 'tavily') {
      const targetUrl = base ? `${base.replace(/\/search$/i, '')}/search` : 'https://api.tavily.com/search';
      const resp = await executeExternalFetchWithRetry(
        () =>
          fetchFn(targetUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(provider.headers ?? {}) },
            body: JSON.stringify({
              api_key: provider.apiKey?.trim() || '',
              query: cleanQuery,
              max_results: safeMaxResults,
              include_answer: true,
            }),
            signal,
          }),
        retryOpts,
      );
      if (!resp.ok) {
        const detail = await readErrorSnippet(resp);
        await resp.body?.cancel?.().catch(() => {});
        return { ok: false, results: [], error: detail ? `Tavily HTTP ${resp.status}: ${detail}` : `Tavily HTTP ${resp.status}` };
      }
      const json = await readBoundedExternalJson<{
        answer?: string;
        results?: Array<{ title?: string; url?: string; content?: string }>;
      }>(resp, MAX_WEB_SEARCH_JSON_BYTES, 'Tavily search response');
      return {
        ok: true,
        ...(typeof json.answer === 'string' && json.answer.trim() ? { answer: json.answer.trim() } : {}),
        results: (Array.isArray(json.results) ? json.results : []).slice(0, safeMaxResults).map((item) => ({
          title: String(item.title ?? item.url ?? ''),
          url: String(item.url ?? ''),
          snippet: String(item.content ?? '').slice(0, 2000),
        })),
      };
    }

    if (adapter === 'brave') {
      const u = new URL(base || 'https://api.search.brave.com/res/v1/web/search');
      u.searchParams.set('q', cleanQuery);
      u.searchParams.set('count', String(safeMaxResults));
      const resp = await executeExternalFetchWithRetry(
        () =>
          fetchFn(u.toString(), {
            method: 'GET',
            headers: {
              Accept: 'application/json',
              ...(provider.apiKey?.trim() ? { 'X-Subscription-Token': provider.apiKey.trim() } : {}),
              ...(provider.headers ?? {}),
            },
            signal,
          }),
        retryOpts,
      );
      if (!resp.ok) {
        const detail = await readErrorSnippet(resp);
        await resp.body?.cancel?.().catch(() => {});
        return { ok: false, results: [], error: detail ? `Brave HTTP ${resp.status}: ${detail}` : `Brave HTTP ${resp.status}` };
      }
      const json = await readBoundedExternalJson<{
        web?: { results?: Array<{ title?: string; url?: string; description?: string }> };
      }>(resp, MAX_WEB_SEARCH_JSON_BYTES, 'Brave search response');
      return {
        ok: true,
        results: (json.web?.results ?? []).slice(0, safeMaxResults).map((item) => ({
          title: String(item.title ?? item.url ?? ''),
          url: String(item.url ?? ''),
          snippet: String(item.description ?? '').slice(0, 2000),
        })),
      };
    }

    if (adapter === 'serper') {
      const targetUrl = base || 'https://google.serper.dev/search';
      const resp = await executeExternalFetchWithRetry(
        () =>
          fetchFn(targetUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(provider.apiKey?.trim() ? { 'X-API-KEY': provider.apiKey.trim() } : {}),
              ...(provider.headers ?? {}),
            },
            body: JSON.stringify({ q: cleanQuery, num: safeMaxResults }),
            signal,
          }),
        retryOpts,
      );
      if (!resp.ok) {
        const detail = await readErrorSnippet(resp);
        await resp.body?.cancel?.().catch(() => {});
        return { ok: false, results: [], error: detail ? `Serper HTTP ${resp.status}: ${detail}` : `Serper HTTP ${resp.status}` };
      }
      const json = await readBoundedExternalJson<{
        answerBox?: { answer?: string; snippet?: string };
        organic?: Array<{ title?: string; link?: string; snippet?: string }>;
      }>(resp, MAX_WEB_SEARCH_JSON_BYTES, 'Serper search response');
      const answer = json.answerBox?.answer || json.answerBox?.snippet;
      return {
        ok: true,
        ...(answer ? { answer } : {}),
        results: (json.organic ?? []).slice(0, safeMaxResults).map((item) => ({
          title: String(item.title ?? item.link ?? ''),
          url: String(item.link ?? ''),
          snippet: String(item.snippet ?? '').slice(0, 2000),
        })),
      };
    }

    if (adapter === 'duckduckgo') {
      const u = new URL('https://api.duckduckgo.com/');
      u.searchParams.set('q', cleanQuery);
      u.searchParams.set('format', 'json');
      u.searchParams.set('no_html', '1');
      const resp = await executeExternalFetchWithRetry(
        () => fetchFn(u.toString(), { method: 'GET', signal }),
        retryOpts,
      );
      if (!resp.ok) {
        const detail = await readErrorSnippet(resp);
        await resp.body?.cancel?.().catch(() => {});
        return {
          ok: false,
          results: [],
          error: detail ? `DuckDuckGo HTTP ${resp.status}: ${detail}` : `DuckDuckGo HTTP ${resp.status}`,
        };
      }
      const json = await readBoundedExternalJson<{
        AbstractText?: string;
        AbstractURL?: string;
        Heading?: string;
        RelatedTopics?: Array<{ Text?: string; FirstURL?: string; Topics?: Array<{ Text?: string; FirstURL?: string }> }>;
      }>(resp, MAX_WEB_SEARCH_JSON_BYTES, 'DuckDuckGo search response');
      const results: Array<{ title: string; url: string; snippet: string }> = [];
      if (json.AbstractURL && json.AbstractText) {
        results.push({ title: json.Heading || json.AbstractURL, url: json.AbstractURL, snippet: json.AbstractText });
      }
      for (const topic of json.RelatedTopics ?? []) {
        if (results.length >= safeMaxResults) break;
        if (topic.FirstURL && topic.Text) {
          results.push({ title: topic.Text.split(' - ')[0] || topic.FirstURL, url: topic.FirstURL, snippet: topic.Text });
        } else if (Array.isArray(topic.Topics)) {
          for (const sub of topic.Topics) {
            if (results.length >= safeMaxResults) break;
            if (sub.FirstURL && sub.Text) {
              results.push({ title: sub.Text.split(' - ')[0] || sub.FirstURL, url: sub.FirstURL, snippet: sub.Text });
            }
          }
        }
      }
      return {
        ok: true,
        ...(json.AbstractText ? { answer: json.AbstractText } : {}),
        results: results.slice(0, safeMaxResults),
      };
    }

    if (adapter === 'exa') {
      const targetUrl = base ? `${base.replace(/\/search$/i, '')}/search` : 'https://api.exa.ai/search';
      const resp = await executeExternalFetchWithRetry(
        () =>
          fetchFn(targetUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(provider.apiKey?.trim() ? { 'x-api-key': provider.apiKey.trim() } : {}),
              ...(provider.headers ?? {}),
            },
            body: JSON.stringify({
              query: cleanQuery,
              numResults: safeMaxResults,
              contents: { text: { maxCharacters: 1500 } },
            }),
            signal,
          }),
        retryOpts,
      );
      if (!resp.ok) {
        const detail = await readErrorSnippet(resp);
        await resp.body?.cancel?.().catch(() => {});
        return { ok: false, results: [], error: detail ? `Exa HTTP ${resp.status}: ${detail}` : `Exa HTTP ${resp.status}` };
      }
      const json = await readBoundedExternalJson<{
        results?: Array<{ title?: string; url?: string; text?: string; summary?: string; snippet?: string }>;
      }>(resp, MAX_WEB_SEARCH_JSON_BYTES, 'Exa search response');
      return {
        ok: true,
        results: (Array.isArray(json.results) ? json.results : []).slice(0, safeMaxResults).map((item) => ({
          title: String(item.title ?? item.url ?? ''),
          url: String(item.url ?? ''),
          snippet: String(item.text ?? item.summary ?? item.snippet ?? '').slice(0, 2000),
        })),
      };
    }

    if (!base) {
      return { ok: false, results: [], error: `Base URL is required for web search provider "${adapter || 'unknown'}"` };
    }

    if (adapter === 'responses-search') {
      const resp = await executeExternalFetchWithRetry(
        () =>
          fetchFn(`${base}/responses`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(provider.apiKey?.trim() ? { Authorization: `Bearer ${provider.apiKey.trim()}` } : {}),
              ...(provider.headers ?? {}),
            },
            body: JSON.stringify({
              model: provider.model || 'gpt-4o-mini',
              tools: [{ type: 'web_search' }],
              tool_choice: 'required',
              store: false,
              input: `Search the web for the following query. Return a concise factual answer with source citations.\n${cleanQuery}`,
            }),
            signal,
          }),
        retryOpts,
      );
      if (!resp.ok) {
        const detail = await readErrorSnippet(resp);
        await resp.body?.cancel?.().catch(() => {});
        return { ok: false, results: [], error: detail ? `Web search HTTP ${resp.status}: ${detail}` : `Web search HTTP ${resp.status}` };
      }
      const data = await readBoundedExternalJson<{
        output?: Array<{
          type?: string;
          content?: Array<{
            type?: string;
            text?: string;
            annotations?: Array<{ type?: string; url?: string; title?: string }>;
          }>;
        }>;
      }>(resp, MAX_WEB_SEARCH_JSON_BYTES, 'Responses web search response');
      const output = Array.isArray(data.output) ? data.output : [];
      const contentItems = output.flatMap((o) => (o.type === 'message' && Array.isArray(o.content) ? o.content : []));
      const answer = contentItems
        .filter((c) => c.type === 'output_text' && typeof c.text === 'string')
        .map((c) => c.text!)
        .join('\n')
        .trim();
      const citations = contentItems
        .flatMap((c) => (Array.isArray(c.annotations) ? c.annotations : []))
        .filter((a) => a.type === 'url_citation' && typeof a.url === 'string');
      const results = citations.slice(0, safeMaxResults).map((c) => ({
        title: String(c.title || c.url),
        url: String(c.url),
        snippet: '',
      }));
      return { ok: true, ...(answer ? { answer } : {}), results };
    }

    if (adapter === 'anthropic-tools') {
      const resp = await executeExternalFetchWithRetry(
        () =>
          fetchFn(`${base}/messages`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'anthropic-version': '2023-06-01',
              ...(provider.apiKey?.trim() ? { 'x-api-key': provider.apiKey.trim() } : {}),
              ...(provider.headers ?? {}),
            },
            body: JSON.stringify({
              model: provider.model || 'claude-sonnet-4-20250514',
              max_tokens: 4096,
              tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 1 }],
              tool_choice: { type: 'auto' },
              messages: [{ role: 'user', content: `Use web_search to search and summarize: ${cleanQuery}` }],
            }),
            signal,
          }),
        retryOpts,
      );
      if (!resp.ok) {
        const detail = await readErrorSnippet(resp);
        await resp.body?.cancel?.().catch(() => {});
        return { ok: false, results: [], error: detail ? `Web search HTTP ${resp.status}: ${detail}` : `Web search HTTP ${resp.status}` };
      }
      const json = await readBoundedExternalJson<{
        content?: Array<{ type?: string; text?: string; content?: Array<{ title?: string; url?: string }> }>;
      }>(resp, MAX_WEB_SEARCH_JSON_BYTES, 'Anthropic web search response');
      const items = Array.isArray(json.content) ? json.content : [];
      const answer = items.filter((i) => i.type === 'text' && i.text).map((i) => i.text!).join('\n').trim();
      const refs = items
        .filter((i) => i.type === 'web_search_tool_result' && Array.isArray(i.content))
        .flatMap((i) => i.content!);
      return {
        ok: true,
        ...(answer ? { answer } : {}),
        results: refs.slice(0, safeMaxResults).map((r) => ({
          title: String(r.title || r.url || ''),
          url: String(r.url || ''),
          snippet: '',
        })),
      };
    }

    const endpointPath = adapter === 'deepseek-tools' ? '/v1/tools/search' : '/search';
    const resp = await executeExternalFetchWithRetry(
      () =>
        fetchFn(`${base}${endpointPath}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(provider.apiKey?.trim() ? { Authorization: `Bearer ${provider.apiKey.trim()}` } : {}),
            ...(provider.headers ?? {}),
          },
          body: JSON.stringify({ query: cleanQuery, count: safeMaxResults, need_content: true }),
          signal,
        }),
      retryOpts,
    );
    if (!resp.ok) {
      const detail = await readErrorSnippet(resp);
      await resp.body?.cancel?.().catch(() => {});
      return { ok: false, results: [], error: detail ? `Web search HTTP ${resp.status}: ${detail}` : `Web search HTTP ${resp.status}` };
    }
    const json = await readBoundedExternalJson<{
      answer?: string;
      results?: Array<{ title?: string; url?: string; text?: string; content?: string; snippet?: string; summary?: string }>;
      documents?: Array<{ title?: string; url?: string; text?: string; content?: string; snippet?: string; summary?: string }>;
    }>(resp, MAX_WEB_SEARCH_JSON_BYTES, 'Web search response');
    const rawList = Array.isArray(json.results) ? json.results : Array.isArray(json.documents) ? json.documents : [];
    return {
      ok: true,
      ...(typeof json.answer === 'string' && json.answer.trim() ? { answer: json.answer.trim() } : {}),
      results: rawList.slice(0, safeMaxResults).map((item) => ({
        title: String(item.title ?? item.url ?? ''),
        url: String(item.url ?? ''),
        snippet: String(item.snippet ?? item.summary ?? item.text ?? item.content ?? '').slice(0, 2000),
      })),
    };
  } catch (err) {
    return { ok: false, results: [], error: err instanceof Error ? err.message : String(err) };
  }
}

export async function runWebSearch(
  dataDir: string,
  query: string,
  maxResults = 8,
  fetchImpl?: FetchLike,
  opts?: Omit<WebSearchCallOptions, 'retryOn5xx' | 'retryOn429'>,
): Promise<{
  ok: boolean;
  answer?: string;
  results: Array<{ title: string; url: string; snippet: string }>;
  error?: string;
}> {
  if (opts?.signal?.aborted) {
    return { ok: false, results: [], error: 'Request aborted' };
  }
  const safeMaxResults = clampMaxResults(maxResults);
  const cfg = readWebServicesConfig(dataDir);
  const primary = resolveWebProvider(cfg, 'search');
  if (!primary) {
    return { ok: false, results: [], error: 'Web search is not configured in web-services.json' };
  }
  const ordered: WebProviderConfig[] = [primary];
  const seen = new Set<string>([primary.id]);
  const fallbackIds = Array.isArray(cfg?.defaults?.searchFallbacks) ? cfg!.defaults!.searchFallbacks! : [];
  if (fallbackIds.length > 0 && Array.isArray(cfg?.providers)) {
    for (const fid of fallbackIds) {
      if (!fid || seen.has(fid)) continue;
      const found = cfg.providers.find((p) => p && p.id === fid && p.enabled !== false && p.baseUrl);
      if (found) {
        seen.add(found.id);
        ordered.push(found);
      }
    }
  }
  const totalBudgetMs = opts?.timeoutMs ?? 60_000;
  const deadlineMs = Date.now() + totalBudgetMs;
  let lastRes: {
    ok: boolean;
    answer?: string;
    results: Array<{ title: string; url: string; snippet: string }>;
    error?: string;
  } = { ok: false, results: [], error: 'Web search failed' };
  for (let i = 0; i < ordered.length; i++) {
    if (opts?.signal?.aborted) break;
    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= (i > 0 ? 500 : 0)) break;
    const attemptTimeoutMs = computeCandidateAttemptTimeoutMs(remainingMs, ordered.length - i, {
      maxSingleMs: 45_000,
      maxMultiMs: 30_000,
      minMultiMs: 10_000,
    });
    const prov = ordered[i]!;
    const res = await runWebSearchDirect(prov, query, safeMaxResults, fetchImpl, {
      signal: opts?.signal,
      timeoutMs: attemptTimeoutMs,
      retryOn5xx: i === ordered.length - 1,
      retryOn429: i === ordered.length - 1,
      lookupFn: opts?.lookupFn,
    });
    if (res.ok) return res;
    lastRes = res;
    if (opts?.signal?.aborted) break;
  }
  return lastRes;
}

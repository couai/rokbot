import type { FetchLike } from '../../kernel/providers/types.js';
import { fetchWithTransientRetry } from '../../util/fetch-retry.js';
import { readWebServicesConfig, resolveWebProvider, type WebProviderConfig } from './config.js';
import { readErrorSnippet } from './http.js';

export async function runWebSearchDirect(
  provider: WebProviderConfig,
  query: string,
  maxResults = 8,
  fetchImpl?: FetchLike,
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
  const fetchFn: FetchLike = fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  const adapter = (provider.adapter || '').trim().toLowerCase();
  const base = (provider.baseUrl || '').replace(/\/+$/, '');
  const signal = AbortSignal.timeout(45_000);

  try {
    if (adapter === 'tavily') {
      const targetUrl = base ? `${base.replace(/\/search$/i, '')}/search` : 'https://api.tavily.com/search';
      const resp = await fetchWithTransientRetry(
        fetchFn,
        targetUrl,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(provider.headers ?? {}) },
          body: JSON.stringify({
            api_key: provider.apiKey?.trim() || '',
            query: cleanQuery,
            max_results: maxResults,
            include_answer: true,
          }),
          signal,
        },
        { delaysMs: [350, 1000], signal },
      );
      if (!resp.ok) {
        const detail = await readErrorSnippet(resp);
        return { ok: false, results: [], error: detail ? `Tavily HTTP ${resp.status}: ${detail}` : `Tavily HTTP ${resp.status}` };
      }
      const json = (await resp.json()) as {
        answer?: string;
        results?: Array<{ title?: string; url?: string; content?: string }>;
      };
      return {
        ok: true,
        ...(typeof json.answer === 'string' && json.answer.trim() ? { answer: json.answer.trim() } : {}),
        results: (Array.isArray(json.results) ? json.results : []).slice(0, maxResults).map((item) => ({
          title: String(item.title ?? item.url ?? ''),
          url: String(item.url ?? ''),
          snippet: String(item.content ?? '').slice(0, 2000),
        })),
      };
    }

    if (adapter === 'brave') {
      const u = new URL(base || 'https://api.search.brave.com/res/v1/web/search');
      u.searchParams.set('q', cleanQuery);
      u.searchParams.set('count', String(maxResults));
      const resp = await fetchWithTransientRetry(
        fetchFn,
        u.toString(),
        {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            ...(provider.apiKey?.trim() ? { 'X-Subscription-Token': provider.apiKey.trim() } : {}),
            ...(provider.headers ?? {}),
          },
          signal,
        },
        { delaysMs: [350, 1000], signal },
      );
      if (!resp.ok) {
        const detail = await readErrorSnippet(resp);
        return { ok: false, results: [], error: detail ? `Brave HTTP ${resp.status}: ${detail}` : `Brave HTTP ${resp.status}` };
      }
      const json = (await resp.json()) as {
        web?: { results?: Array<{ title?: string; url?: string; description?: string }> };
      };
      return {
        ok: true,
        results: (json.web?.results ?? []).slice(0, maxResults).map((item) => ({
          title: String(item.title ?? item.url ?? ''),
          url: String(item.url ?? ''),
          snippet: String(item.description ?? '').slice(0, 2000),
        })),
      };
    }

    if (adapter === 'serper') {
      const targetUrl = base || 'https://google.serper.dev/search';
      const resp = await fetchWithTransientRetry(
        fetchFn,
        targetUrl,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(provider.apiKey?.trim() ? { 'X-API-KEY': provider.apiKey.trim() } : {}),
            ...(provider.headers ?? {}),
          },
          body: JSON.stringify({ q: cleanQuery, num: maxResults }),
          signal,
        },
        { delaysMs: [350, 1000], signal },
      );
      if (!resp.ok) {
        const detail = await readErrorSnippet(resp);
        return { ok: false, results: [], error: detail ? `Serper HTTP ${resp.status}: ${detail}` : `Serper HTTP ${resp.status}` };
      }
      const json = (await resp.json()) as {
        answerBox?: { answer?: string; snippet?: string };
        organic?: Array<{ title?: string; link?: string; snippet?: string }>;
      };
      const answer = json.answerBox?.answer || json.answerBox?.snippet;
      return {
        ok: true,
        ...(answer ? { answer } : {}),
        results: (json.organic ?? []).slice(0, maxResults).map((item) => ({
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
      const resp = await fetchWithTransientRetry(
        fetchFn,
        u.toString(),
        { method: 'GET', signal },
        { delaysMs: [350, 1000], signal },
      );
      if (!resp.ok) {
        return { ok: false, results: [], error: `DuckDuckGo HTTP ${resp.status}` };
      }
      const json = (await resp.json()) as {
        AbstractText?: string;
        AbstractURL?: string;
        Heading?: string;
        RelatedTopics?: Array<{ Text?: string; FirstURL?: string; Topics?: Array<{ Text?: string; FirstURL?: string }> }>;
      };
      const results: Array<{ title: string; url: string; snippet: string }> = [];
      if (json.AbstractURL && json.AbstractText) {
        results.push({ title: json.Heading || json.AbstractURL, url: json.AbstractURL, snippet: json.AbstractText });
      }
      for (const topic of json.RelatedTopics ?? []) {
        if (results.length >= maxResults) break;
        if (topic.FirstURL && topic.Text) {
          results.push({ title: topic.Text.split(' - ')[0] || topic.FirstURL, url: topic.FirstURL, snippet: topic.Text });
        } else if (Array.isArray(topic.Topics)) {
          for (const sub of topic.Topics) {
            if (results.length >= maxResults) break;
            if (sub.FirstURL && sub.Text) {
              results.push({ title: sub.Text.split(' - ')[0] || sub.FirstURL, url: sub.FirstURL, snippet: sub.Text });
            }
          }
        }
      }
      return {
        ok: true,
        ...(json.AbstractText ? { answer: json.AbstractText } : {}),
        results: results.slice(0, maxResults),
      };
    }

    if (adapter === 'exa') {
      const targetUrl = base ? `${base.replace(/\/search$/i, '')}/search` : 'https://api.exa.ai/search';
      const resp = await fetchWithTransientRetry(
        fetchFn,
        targetUrl,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(provider.apiKey?.trim() ? { 'x-api-key': provider.apiKey.trim() } : {}),
            ...(provider.headers ?? {}),
          },
          body: JSON.stringify({
            query: cleanQuery,
            numResults: maxResults,
            contents: { text: { maxCharacters: 1500 } },
          }),
          signal,
        },
        { delaysMs: [350, 1000], signal },
      );
      if (!resp.ok) {
        const detail = await readErrorSnippet(resp);
        return { ok: false, results: [], error: detail ? `Exa HTTP ${resp.status}: ${detail}` : `Exa HTTP ${resp.status}` };
      }
      const json = (await resp.json()) as {
        results?: Array<{ title?: string; url?: string; text?: string; summary?: string; snippet?: string }>;
      };
      return {
        ok: true,
        results: (Array.isArray(json.results) ? json.results : []).slice(0, maxResults).map((item) => ({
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
      const resp = await fetchWithTransientRetry(
        fetchFn,
        `${base}/responses`,
        {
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
        },
        { delaysMs: [350, 1000], signal },
      );
      if (!resp.ok) {
        const detail = await readErrorSnippet(resp);
        return { ok: false, results: [], error: detail ? `Web search HTTP ${resp.status}: ${detail}` : `Web search HTTP ${resp.status}` };
      }
      const data = (await resp.json()) as {
        output?: Array<{
          type?: string;
          content?: Array<{
            type?: string;
            text?: string;
            annotations?: Array<{ type?: string; url?: string; title?: string }>;
          }>;
        }>;
      };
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
      const results = citations.slice(0, maxResults).map((c) => ({
        title: String(c.title || c.url),
        url: String(c.url),
        snippet: '',
      }));
      return { ok: true, ...(answer ? { answer } : {}), results };
    }

    if (adapter === 'anthropic-tools') {
      const resp = await fetchWithTransientRetry(
        fetchFn,
        `${base}/messages`,
        {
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
        },
        { delaysMs: [350, 1000], signal },
      );
      if (!resp.ok) {
        const detail = await readErrorSnippet(resp);
        return { ok: false, results: [], error: detail ? `Web search HTTP ${resp.status}: ${detail}` : `Web search HTTP ${resp.status}` };
      }
      const json = (await resp.json()) as {
        content?: Array<{ type?: string; text?: string; content?: Array<{ title?: string; url?: string }> }>;
      };
      const items = Array.isArray(json.content) ? json.content : [];
      const answer = items.filter((i) => i.type === 'text' && i.text).map((i) => i.text!).join('\n').trim();
      const refs = items
        .filter((i) => i.type === 'web_search_tool_result' && Array.isArray(i.content))
        .flatMap((i) => i.content!);
      return {
        ok: true,
        ...(answer ? { answer } : {}),
        results: refs.slice(0, maxResults).map((r) => ({
          title: String(r.title || r.url || ''),
          url: String(r.url || ''),
          snippet: '',
        })),
      };
    }

    const endpointPath = adapter === 'deepseek-tools' ? '/v1/tools/search' : '/search';
    const resp = await fetchWithTransientRetry(
      fetchFn,
      `${base}${endpointPath}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(provider.apiKey?.trim() ? { Authorization: `Bearer ${provider.apiKey.trim()}` } : {}),
          ...(provider.headers ?? {}),
        },
        body: JSON.stringify({ query: cleanQuery, count: maxResults, need_content: true }),
        signal,
      },
      { delaysMs: [350, 1000], signal },
    );
    if (!resp.ok) {
      const detail = await readErrorSnippet(resp);
      return { ok: false, results: [], error: detail ? `Web search HTTP ${resp.status}: ${detail}` : `Web search HTTP ${resp.status}` };
    }
    const json = (await resp.json()) as {
      answer?: string;
      results?: Array<{ title?: string; url?: string; text?: string; content?: string; snippet?: string; summary?: string }>;
      documents?: Array<{ title?: string; url?: string; text?: string; content?: string; snippet?: string; summary?: string }>;
    };
    const rawList = Array.isArray(json.results) ? json.results : Array.isArray(json.documents) ? json.documents : [];
    return {
      ok: true,
      ...(typeof json.answer === 'string' && json.answer.trim() ? { answer: json.answer.trim() } : {}),
      results: rawList.slice(0, maxResults).map((item) => ({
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
): Promise<{
  ok: boolean;
  answer?: string;
  results: Array<{ title: string; url: string; snippet: string }>;
  error?: string;
}> {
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
  let lastRes: {
    ok: boolean;
    answer?: string;
    results: Array<{ title: string; url: string; snippet: string }>;
    error?: string;
  } = { ok: false, results: [], error: 'Web search failed' };
  for (const prov of ordered) {
    const res = await runWebSearchDirect(prov, query, maxResults, fetchImpl);
    if (res.ok) return res;
    lastRes = res;
  }
  return lastRes;
}

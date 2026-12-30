import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHostServer } from '../src/server/app.js';
import {
  MAX_SUGGESTIONS_CACHE_ENTRIES,
  getSuggestionsCacheEntry,
  lastAgentSuggestionsCache,
  parseSuggestionArray,
  sanitizeUserVoiceText,
  setSuggestionsCacheEntry,
  suggestionsMemoryCache,
} from '../src/server/routes/local/helpers.js';

const tmpDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  suggestionsMemoryCache.clear();
  lastAgentSuggestionsCache.clear();
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function startMockOpenAiServer(
  handler: (body: { messages: Array<{ role: string; content: string }> }, callIndex: number) => Promise<string> | string,
) {
  let calls = 0;
  const captured: Array<{ messages: Array<{ role: string; content: string }> }> = [];
  const srv = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      messages: Array<{ role: string; content: string }>;
    };
    calls += 1;
    captured.push(parsed);
    let reply = '[]';
    try {
      reply = await handler(parsed, calls);
    } catch {
      res.writeHead(500);
      res.end('mock error');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(
      `data: ${JSON.stringify({
        id: `cmpl-${calls}`,
        choices: [{ index: 0, delta: { content: reply }, finish_reason: 'stop' }],
      })}\n\n`,
    );
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const addr = srv.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}/v1`,
    captured,
    getCalls: () => calls,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  };
}

async function setupServerWithMockLlm(
  handler: (body: { messages: Array<{ role: string; content: string }> }, callIndex: number) => Promise<string> | string,
) {
  const mockLlm = await startMockOpenAiServer(handler);
  cleanups.push(mockLlm.close);

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-sug-ctx-'));
  tmpDirs.push(dataDir);
  const server = createHostServer({ dataDir, port: 0, forceDemoLlm: false });
  cleanups.push(() => server.stop());
  server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
  await server.start(false);

  const token = server.auth.login(
    { deviceName: 'Test Mac', platform: 'desktop', clientDeviceId: 'sug-test-1', username: 'admin', password: 'password123' },
    server.url,
  ).token;
  server.router.updateConfig({
    version: 1,
    providers: [{ id: 'mock-openai', name: 'MockOpenAI', apiFormat: 'openai', baseUrl: mockLlm.url, apiKey: 'sk-test-1234' }],
    profiles: [{ id: 'prof-llm', name: 'MockModel', providerId: 'mock-openai', model: 'gpt-4o-mini' }],
    defaultRoute: { profileId: 'prof-llm', effort: 'default', fallbacks: [] },
    botRoutes: {},
    scenarioRoutes: {},
  });

  const postSug = async (body: Record<string, unknown>) => {
    const res = await fetch(`${server.url}/local/suggestions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, any> };
  };

  return { server, mockLlm, postSug, token };
}

describe('Suggestions context tracking, quote hashing, prefetch dedupe, and refresh', () => {
  it('parses mobile object quotes without [object Object], updates cache key when quote or message content changes, and preserves roles across tool calls', async () => {
    const { server, mockLlm, postSug } = await setupServerWithMockLlm((body, callIdx) => {
      const userMsg = body.messages.find((m) => m.role === 'user')?.content ?? '';
      if (userMsg.includes('Latency spiked to 900ms')) {
        return JSON.stringify(['Profile slow queries', 'Check DB pool', 'Compare p95 trend']);
      }
      if (userMsg.includes('Deployment failed at step 3')) {
        return JSON.stringify(['Inspect step 3 logs', 'Rollback deployment', 'Retry build']);
      }
      return JSON.stringify([`Reply option A-${callIdx}`, `Reply option B-${callIdx}`, `Reply option C-${callIdx}`]);
    });

    server.db.appendTranscriptEntry('main', {
      id: 'u-1',
      kind: 'message',
      role: 'user',
      content: 'How did the staging deploy go?',
      timestampMs: 1000,
    });
    server.db.appendTranscriptEntry('main', {
      id: 'tc-1',
      kind: 'tool-call',
      toolCallId: 'c1',
      name: 'box_exec',
      status: 'done',
      timestampMs: 1100,
    } as any);
    server.db.appendTranscriptEntry('main', {
      id: 'tr-1',
      kind: 'tool-result',
      toolCallId: 'c1',
      name: 'box_exec',
      output: 'noisy tool output',
      timestampMs: 1200,
    } as any);
    server.db.appendTranscriptEntry('main', {
      id: 'a-1',
      kind: 'message',
      role: 'assistant',
      content: 'Deployment failed at step 3 due to missing env var.',
      timestampMs: 1300,
    });

    // 1. Mobile object quote format ({ id, text }) is readable in prompt and never "[object Object]"
    const r1 = await postSug({
      agentId: 'main',
      lastEntryId: 'a-1',
      locale: 'en',
      quotes: [{ id: 'a-1', text: 'Deployment failed at step 3' }],
    });
    expect(r1.status).toBe(200);
    expect(r1.json.source).toBe('model');
    expect(r1.json.aiSuggestions).toEqual(['Inspect step 3 logs', 'Rollback deployment', 'Retry build']);
    const prompt1 = mockLlm.captured[0]!.messages.find((m) => m.role === 'user')!.content;
    expect(prompt1).toContain('User: How did the staging deploy go?');
    expect(prompt1).toContain('Assistant: Deployment failed at step 3 due to missing env var.');
    expect(prompt1).not.toContain('[object Object]');
    expect(prompt1).not.toContain('noisy tool output');

    // 2. Changing quote to a different excerpt produces a distinct cache key and fresh suggestions
    const r2 = await postSug({
      agentId: 'main',
      lastEntryId: 'a-1',
      locale: 'en',
      quotes: [{ id: 'a-0', text: 'Latency spiked to 900ms' }],
    });
    expect(r2.json.cached).toBe(false);
    expect(r2.json.contextDigest).not.toBe(r1.json.contextDigest);
    expect(r2.json.aiSuggestions).toEqual(['Profile slow queries', 'Check DB pool', 'Compare p95 trend']);

    // 3. Editing the latest message in-place (same entry ID) invalidates cache via contextDigest
    server.db.updateTranscriptEntry('main', {
      id: 'a-1',
      kind: 'message',
      role: 'assistant',
      content: 'Deployment succeeded after fixing env var, ready for QA.',
      timestampMs: 1300,
      editedAtMs: 2500,
    } as any);
    const r3 = await postSug({
      agentId: 'main',
      lastEntryId: 'a-1',
      locale: 'en',
    });
    expect(r3.json.cached).toBe(false);
    expect(r3.json.contextDigest).not.toBe(r1.json.contextDigest);
  });

  it('does not poison cache during prefetch while real LLM is in flight, and supports refresh with excludeSuggestions', async () => {
    let releaseFirstCall!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirstCall = resolve;
    });
    const { postSug, mockLlm } = await setupServerWithMockLlm(async (body, callIdx) => {
      if (callIdx === 1) {
        await firstGate;
        return JSON.stringify(['First real suggestion', 'Second real suggestion', 'Third real suggestion']);
      }
      const userPrompt = body.messages.find((m) => m.role === 'user')?.content ?? '';
      expect(userPrompt).toContain('First real suggestion');
      return JSON.stringify(['Fresh alternative 1', 'Fresh alternative 2', 'Fresh alternative 3']);
    });

    // Trigger prefetch (202) while LLM call #1 is slow/pending
    const pf = await postSug({ agentId: 'main', locale: 'en', prefetch: true });
    expect(pf.status).toBe(202);

    // Foreground request arrives while prefetch LLM call is still in flight -> awaits shared LLM call (no fallback poisoning)
    const fgPromise = postSug({ agentId: 'main', locale: 'en' });
    await new Promise((r) => setTimeout(r, 30));
    releaseFirstCall();
    const fg = await fgPromise;
    expect(fg.status).toBe(200);
    expect(fg.json.source).toBe('model');
    expect(fg.json.aiSuggestions).toEqual([
      'First real suggestion',
      'Second real suggestion',
      'Third real suggestion',
    ]);
    expect(mockLlm.getCalls()).toBe(1);

    // Refresh bypasses cache and forwards excludeSuggestions
    const refreshed = await postSug({
      agentId: 'main',
      locale: 'en',
      refresh: true,
      excludeSuggestions: ['First real suggestion', 'Second real suggestion'],
    });
    expect(refreshed.status).toBe(200);
    expect(refreshed.json.cached).toBe(false);
    expect(refreshed.json.aiSuggestions).toEqual([
      'Fresh alternative 1',
      'Fresh alternative 2',
      'Fresh alternative 3',
    ]);
    expect(mockLlm.getCalls()).toBe(2);
  });

  it('returns source="fallback" without caching when real model errors', async () => {
    let shouldFail = true;
    const { postSug } = await setupServerWithMockLlm(() => {
      if (shouldFail) throw new Error('upstream timeout');
      return JSON.stringify(['Recovered model chip 1', 'Recovered model chip 2', 'Recovered model chip 3']);
    });

    const rFail = await postSug({ agentId: 'main', locale: 'en' });
    expect(rFail.status).toBe(200);
    expect(rFail.json.source).toBe('fallback');
    expect(rFail.json.cached).toBe(false);

    // Next request after model recovers must NOT be stuck on cached fallback
    shouldFail = false;
    const rOk = await postSug({ agentId: 'main', locale: 'en' });
    expect(rOk.json.source).toBe('model');
    expect(rOk.json.cached).toBe(false);
    expect(rOk.json.aiSuggestions).toEqual([
      'Recovered model chip 1',
      'Recovered model chip 2',
      'Recovered model chip 3',
    ]);
  });

  it('defaults displayStyle to strip, migrates legacy un-explicit popover rows, and persists explicit popover choice', async () => {
    const { server, token, postSug } = await setupServerWithMockLlm(() =>
      JSON.stringify(['Option 1', 'Option 2', 'Option 3']),
    );
    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    // Default is 'strip' (horizontal scrollable bar, non-blocking)
    const getInit = await fetch(`${server.url}/local/suggestions/settings`, { headers });
    expect(getInit.status).toBe(200);
    expect(((await getInit.json()) as Record<string, any>).displayStyle).toBe('strip');

    // Legacy DB row with un-explicit displayStyle='popover' automatically migrates to 'strip'
    const admin = server.db.getUserByUsername('admin')!;
    server.db.setJsonScope(`suggestions:${admin.id}`, { enabled: true, displayStyle: 'popover' });
    const getMigrated = await fetch(`${server.url}/local/suggestions/settings`, { headers });
    expect(((await getMigrated.json()) as Record<string, any>).displayStyle).toBe('strip');

    // Toggling an unrelated setting does NOT lock in stale 'popover'
    const toggleAi = await fetch(`${server.url}/local/suggestions/settings`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ aiEnabled: false }),
    });
    expect(((await toggleAi.json()) as Record<string, any>).displayStyle).toBe('strip');

    // Reject invalid displayStyle
    const badPut = await fetch(`${server.url}/local/suggestions/settings`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ displayStyle: 'grid' }),
    });
    expect(badPut.status).toBe(400);

    // Explicit update to 'popover' persists across GET, unrelated PUTs, and POST /local/suggestions
    const goodPut = await fetch(`${server.url}/local/suggestions/settings`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ displayStyle: 'popover', aiEnabled: true }),
    });
    expect(goodPut.status).toBe(200);
    expect(((await goodPut.json()) as Record<string, any>).displayStyle).toBe('popover');

    const getAfter = await fetch(`${server.url}/local/suggestions/settings`, { headers });
    expect(((await getAfter.json()) as Record<string, any>).displayStyle).toBe('popover');

    const sugRes = await postSug({ agentId: 'main', locale: 'en' });
    expect(sugRes.status).toBe(200);
    expect(sugRes.json.displayStyle).toBe('popover');
  });

  it('rejects truncated JSON fragments in parseSuggestionArray and sanitizeUserVoiceText while keeping valid plain text', () => {
    expect(parseSuggestionArray('["废纸篓里的我确认了，')).toEqual([]);
    expect(parseSuggestionArray('```json\n["第一条", "未完成')).toEqual([]);
    expect(parseSuggestionArray('["检查 [日志] 是否正常", "未完成')).toEqual([]);
    expect(parseSuggestionArray('["第一条", "第二条", "第三条"]')).toEqual(['第一条', '第二条', '第三条']);
    expect(parseSuggestionArray('- 第一条\n- 第二条\n- 第三条')).toEqual(['第一条', '第二条', '第三条']);

    expect(sanitizeUserVoiceText('["废纸篓里的我确认了，')).toBe('');
    expect(sanitizeUserVoiceText('查看 [日志] 详情')).toBe('查看 [日志] 详情');
    expect(sanitizeUserVoiceText('解释 "timeout" 参数')).toBe('解释 "timeout" 参数');
  });

  it('falls back to smart suggestions when mock LLM returns truncated JSON', async () => {
    const { postSug } = await setupServerWithMockLlm(() => '["废纸篓里的我确认了，');
    const res = await postSug({ agentId: 'main', locale: 'zh-CN', refresh: true });
    expect(res.status).toBe(200);
    expect(res.json.source).toBe('fallback');
    expect(Array.isArray(res.json.aiSuggestions)).toBe(true);
    expect(res.json.aiSuggestions.length).toBeGreaterThan(0);
    for (const s of res.json.aiSuggestions as string[]) {
      expect(s.startsWith('["')).toBe(false);
    }
  });

  it('keeps unchanged conversation suggestions cached past 5 minutes and regenerates on new message or refresh', async () => {
    const baseNow = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow);
    try {
      const { server, mockLlm, postSug } = await setupServerWithMockLlm((_body, callIdx) =>
        JSON.stringify([`Option A-${callIdx}`, `Option B-${callIdx}`, `Option C-${callIdx}`]),
      );
      server.db.appendTranscriptEntry('main', {
        id: 'm-cache-1',
        kind: 'message',
        role: 'assistant',
        content: 'Initial status update',
        timestampMs: baseNow - 1000,
      });

      const first = await postSug({ agentId: 'main', locale: 'en' });
      expect(first.status).toBe(200);
      expect(first.json.cached).toBe(false);
      expect(first.json.source).toBe('model');
      expect(mockLlm.getCalls()).toBe(1);

      // Advance clock 2 hours past the old 5-minute TTL.
      nowSpy.mockReturnValue(baseNow + 2 * 60 * 60_000);
      const second = await postSug({ agentId: 'main', locale: 'en' });
      expect(second.status).toBe(200);
      expect(second.json.cached).toBe(true);
      expect(second.json.aiSuggestions).toEqual(first.json.aiSuggestions);
      expect(mockLlm.getCalls()).toBe(1);

      // Explicit refresh still calls the LLM.
      const refreshed = await postSug({ agentId: 'main', locale: 'en', refresh: true });
      expect(refreshed.status).toBe(200);
      expect(refreshed.json.cached).toBe(false);
      expect(mockLlm.getCalls()).toBe(2);

      // A new message invalidates the cache key naturally.
      server.db.appendTranscriptEntry('main', {
        id: 'm-cache-2',
        kind: 'message',
        role: 'assistant',
        content: 'Follow-up update',
        timestampMs: baseNow + 2 * 60 * 60_000,
      });
      const afterNewMsg = await postSug({ agentId: 'main', locale: 'en' });
      expect(afterNewMsg.status).toBe(200);
      expect(afterNewMsg.json.cached).toBe(false);
      expect(mockLlm.getCalls()).toBe(3);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('evicts least-recently-used entries when suggestions cache exceeds MAX_SUGGESTIONS_CACHE_ENTRIES', () => {
    suggestionsMemoryCache.clear();
    for (let i = 0; i < MAX_SUGGESTIONS_CACHE_ENTRIES; i += 1) {
      setSuggestionsCacheEntry(`k-${i}`, { aiSuggestions: [`s-${i}`], source: 'model' });
    }
    expect(suggestionsMemoryCache.size).toBe(MAX_SUGGESTIONS_CACHE_ENTRIES);

    // Promote k-0 so k-1 becomes the least-recently-used key.
    expect(getSuggestionsCacheEntry('k-0')?.aiSuggestions).toEqual(['s-0']);

    for (let i = 0; i < 5; i += 1) {
      setSuggestionsCacheEntry(`extra-${i}`, { aiSuggestions: [`e-${i}`], source: 'model' });
    }
    expect(suggestionsMemoryCache.size).toBe(MAX_SUGGESTIONS_CACHE_ENTRIES);
    expect(getSuggestionsCacheEntry('k-0')?.aiSuggestions).toEqual(['s-0']);
    expect(getSuggestionsCacheEntry('k-1')).toBeUndefined();
    expect(getSuggestionsCacheEntry('k-5')).toBeUndefined();
    expect(getSuggestionsCacheEntry('k-6')?.aiSuggestions).toEqual(['s-6']);
    expect(getSuggestionsCacheEntry('extra-4')?.aiSuggestions).toEqual(['e-4']);
  });

  it('supports customizable AI & completion prompts with precedence (user > tenant > built-in), contract lock, prompt hash cache invalidation, and 2000-char validation', async () => {
    const { server, token, mockLlm, postSug } = await setupServerWithMockLlm((body, callIdx) => {
      const isComplete = JSON.stringify(body).includes('continuation suffix');
      return isComplete ? ' and report back' : JSON.stringify([`Step A-${callIdx}`, `Step B-${callIdx}`, `Step C-${callIdx}`]);
    });
    const adminLogin = await fetch(`${server.url}/admin/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ username: 'admin', password: 'password123' }),
    });
    expect(adminLogin.status).toBe(200);
    const adminCookie = (adminLogin.headers.get('set-cookie') ?? '').split(';')[0]!;
    const adminHeaders = { Cookie: adminCookie, 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' };
    const devHeaders = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

    server.db.appendTranscriptEntry('main', {
      id: 'm-prompt-1',
      kind: 'message',
      role: 'assistant',
      content: 'Tests are green and staging is ready.',
      timestampMs: Date.now() - 1000,
    });

    // Reject >2000 chars with HTTP 400 on both Admin and User endpoints
    const tooLong = 'x'.repeat(2001);
    expect(
      (await fetch(`${server.url}/admin/api/tenant-settings`, {
        method: 'PUT',
        headers: adminHeaders,
        body: JSON.stringify({ suggestions: { aiPrompt: tooLong } }),
      })).status,
    ).toBe(400);
    expect(
      (await fetch(`${server.url}/local/suggestions/settings`, {
        method: 'PUT',
        headers: devHeaders,
        body: JSON.stringify({ completionPrompt: tooLong }),
      })).status,
    ).toBe(400);

    // 1. Default prompt baseline
    const r0 = await postSug({ agentId: 'main', locale: 'en' });
    expect(r0.status).toBe(200);
    expect(r0.json.cached).toBe(false);
    expect(mockLlm.getCalls()).toBe(1);

    // 2. Admin sets tenant default prompts & quickPhrases -> cache invalidates immediately
    const putTenant = await fetch(`${server.url}/admin/api/tenant-settings`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        suggestions: {
          aiPrompt: 'Focus on release engineering checklists',
          completionPrompt: 'Keep suffixes super brief',
          quickPhrases: [{ id: 't1', text: 'Ship staging' }, { id: 't2', text: 'Check logs' }],
        },
      }),
    });
    expect(putTenant.status).toBe(200);
    const tenantBody = (await putTenant.json()) as { suggestions: Record<string, any> };
    expect(tenantBody.suggestions.aiPrompt).toBe('Focus on release engineering checklists');
    expect(tenantBody.suggestions.quickPhrases).toHaveLength(2);

    // New user inherits tenant quickPhrases and prompts
    const s1 = (await (await fetch(`${server.url}/local/suggestions/settings`, { headers: devHeaders })).json()) as Record<string, any>;
    expect(s1.quickPhrases.map((p: { text: string }) => p.text)).toEqual(['Ship staging', 'Check logs']);
    expect(s1.tenantAiPrompt).toBe('Focus on release engineering checklists');
    expect(s1.effectiveAiPrompt).toBe('Focus on release engineering checklists');

    const r1 = await postSug({ agentId: 'main', locale: 'en' });
    expect(r1.status).toBe(200);
    expect(r1.json.cached).toBe(false);
    expect(mockLlm.getCalls()).toBe(2);
    const sys1 = JSON.stringify(mockLlm.captured[1]);
    expect(sys1).toContain('Focus on release engineering checklists');
    expect(sys1).toContain('CRITICAL OUTPUT CONTRACT');

    // 3. User override takes precedence over tenant default and invalidates cache
    const putUser = await fetch(`${server.url}/local/suggestions/settings`, {
      method: 'PUT',
      headers: devHeaders,
      body: JSON.stringify({
        aiPrompt: 'Prefer short debugging questions',
        completionPrompt: 'Prefer polite endings',
      }),
    });
    expect(putUser.status).toBe(200);
    const s2 = (await putUser.json()) as Record<string, any>;
    expect(s2.aiPrompt).toBe('Prefer short debugging questions');
    expect(s2.tenantAiPrompt).toBe('Focus on release engineering checklists');
    expect(s2.effectiveAiPrompt).toBe('Prefer short debugging questions');

    const r2 = await postSug({ agentId: 'main', locale: 'en' });
    expect(r2.status).toBe(200);
    expect(r2.json.cached).toBe(false);
    expect(mockLlm.getCalls()).toBe(3);
    expect(JSON.stringify(mockLlm.captured[2])).toContain('Prefer short debugging questions');

    // Completion endpoint uses user override + locked suffix contract
    const compRes = await fetch(`${server.url}/local/suggestions/complete`, {
      method: 'POST',
      headers: devHeaders,
      body: JSON.stringify({ agentId: 'main', text: 'Please check', locale: 'en' }),
    });
    expect(compRes.status).toBe(200);
    const compSys = JSON.stringify(mockLlm.captured[3]);
    expect(compSys).toContain('Prefer polite endings');
    expect(compSys).toContain('CRITICAL OUTPUT CONTRACT');

    // 4. Clearing user override falls back to tenant default (and hits cached tenant prompt!)
    const clearUser = await fetch(`${server.url}/local/suggestions/settings`, {
      method: 'PUT',
      headers: devHeaders,
      body: JSON.stringify({ aiPrompt: '' }),
    });
    expect(clearUser.status).toBe(200);
    const s3 = (await clearUser.json()) as Record<string, any>;
    expect(s3.aiPrompt).toBe('');
    expect(s3.effectiveAiPrompt).toBe('Focus on release engineering checklists');

    const r3 = await postSug({ agentId: 'main', locale: 'en' });
    expect(r3.status).toBe(200);
    expect(r3.json.cached).toBe(true);
    expect(mockLlm.getCalls()).toBe(4);
  });

  it('short-circuits prefetch cache hits with 0 LLM calls, supports opt-in allowStale SWR, and caps reasoning effort', async () => {
    const { server, token, mockLlm, postSug } = await setupServerWithMockLlm((_body, callIdx) =>
      JSON.stringify([`Fresh A-${callIdx}`, `Fresh B-${callIdx}`, `Fresh C-${callIdx}`]),
    );
    const devHeaders = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    // Configure a profile that advertises supported reasoning efforts with high default effort
    server.router.updateConfig({
      version: 1,
      providers: [{ id: 'mock-openai', name: 'MockOpenAI', apiFormat: 'openai', baseUrl: mockLlm.url, apiKey: 'sk-test-1234' }],
      profiles: [{ id: 'prof-llm', name: 'MockModel', providerId: 'mock-openai', model: 'gpt-5', efforts: ['none', 'low', 'medium', 'high'] }],
      defaultRoute: { profileId: 'prof-llm', effort: 'high', fallbacks: [] },
      botRoutes: {},
      scenarioRoutes: {},
    });

    server.db.appendTranscriptEntry('main', {
      id: 'm-swr-1',
      kind: 'message',
      role: 'assistant',
      content: 'First assistant message',
      timestampMs: Date.now() - 2000,
    });

    const first = await postSug({ agentId: 'main', locale: 'en' });
    expect(first.status).toBe(200);
    expect(first.json.source).toBe('model');
    expect(mockLlm.getCalls()).toBe(1);

    // Prefetch for exact cached conversation must return 202 cached:true with 0 extra LLM calls
    const prefetchHit = await postSug({ agentId: 'main', locale: 'en', prefetch: true });
    expect(prefetchHit.status).toBe(202);
    expect(prefetchHit.json.cached).toBe(true);
    expect(mockLlm.getCalls()).toBe(1);

    // Append a new message -> default call (without allowStale) still generates synchronously
    server.db.appendTranscriptEntry('main', {
      id: 'm-swr-2',
      kind: 'message',
      role: 'assistant',
      content: 'Second assistant message',
      timestampMs: Date.now() - 1000,
    });

    // With allowStale: true -> returns previous suggestions immediately marked stale + refreshing and starts background refresh
    const staleRes = await postSug({ agentId: 'main', locale: 'en', allowStale: true });
    expect(staleRes.status).toBe(200);
    expect(staleRes.json.stale).toBe(true);
    expect(staleRes.json.refreshing).toBe(true);
    expect(staleRes.json.aiSuggestions).toEqual(first.json.aiSuggestions);

    // Awaiting non-stale call joins/finishes the background refresh and returns fresh suggestions
    const freshRes = await postSug({ agentId: 'main', locale: 'en' });
    expect(freshRes.status).toBe(200);
    expect(freshRes.json.stale).toBeUndefined();
    expect(freshRes.json.aiSuggestions[0]).toContain('Fresh A-2');
    expect(mockLlm.getCalls()).toBe(2);

    // Low-latency effort cap is applied to /local/suggestions/complete too
    const compRes = await fetch(`${server.url}/local/suggestions/complete`, {
      method: 'POST',
      headers: devHeaders,
      body: JSON.stringify({ agentId: 'main', text: 'Checking', locale: 'en' }),
    });
    expect(compRes.status).toBe(200);
    expect(mockLlm.getCalls()).toBe(3);
  });
  it('master switch: enabled=false returns no items, no frequent suggestions and no completion candidates', async () => {
    const { server, token, postSug } = await setupServerWithMockLlm(() =>
      JSON.stringify(['Option 1', 'Option 2', 'Option 3']),
    );
    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };
    const putRes = await fetch(`${server.url}/local/suggestions/settings`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ enabled: false }),
    });
    expect(putRes.status).toBe(200);
    const sugRes = await postSug({ agentId: 'main', locale: 'en' });
    expect(sugRes.status).toBe(200);
    expect(sugRes.json.enabled).toBe(false);
    expect(sugRes.json.quickPhrases).toEqual([]);
    expect(sugRes.json.items).toEqual([]);
    expect(sugRes.json.aiSuggestions).toEqual([]);
    expect(sugRes.json.frequentSuggestions).toEqual([]);
    expect(sugRes.json.completionCandidates).toEqual([]);
    expect(sugRes.json.source).toBe('disabled');
  });

  it('persists runningChipsEnabled and returns it on /local/suggestions', async () => {
    const { server, token, postSug } = await setupServerWithMockLlm(() =>
      JSON.stringify(['Option 1', 'Option 2', 'Option 3']),
    );
    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };
    const putRes = await fetch(`${server.url}/local/suggestions/settings`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ runningChipsEnabled: false }),
    });
    expect(putRes.status).toBe(200);
    expect(((await putRes.json()) as Record<string, any>).runningChipsEnabled).toBe(false);
    const sugRes = await postSug({ agentId: 'main', locale: 'en' });
    expect(sugRes.json.runningChipsEnabled).toBe(false);
  });
});

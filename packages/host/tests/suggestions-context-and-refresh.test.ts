import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHostServer } from '../src/server/app.js';
import {
  MAX_SUGGESTIONS_CACHE_ENTRIES,
  buildSmartCompletion,
  dedupeDiverseSuggestions,
  extractSuggestionContext,
  getSuggestionsCacheEntry,
  lastAgentSuggestionsCache,
  normalizeCompletionSuffix,
  parseSuggestionArray,
  sanitizeUserVoiceText,
  setSuggestionsCacheEntry,
  suggestionsMemoryCache,
} from '../src/server/routes/local/helpers.js';
import {
  SuggestionLlmScheduler,
  SuggestionSchedulerError,
  getSuggestionScheduler,
  setSuggestionSchedulerForTesting,
} from '../src/server/routes/local/suggestion-scheduler.js';
import { sidecarCooldownKey } from '../src/kernel/router/candidates.js';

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

  it('passes conversation context to /local/suggestions/complete, strips echoed draft prefix, works with aiEnabled=false, and never returns hardcoded "，并列出关键结论" fallback', async () => {
    let failModel = false;
    const { server, token, mockLlm } = await setupServerWithMockLlm((body) => {
      if (failModel) throw new Error('upstream 429');
      const userPrompt = body.messages.find((m) => m.role === 'user')?.content ?? '';
      if (userPrompt.includes('帮我查看')) {
        // Simulate model echoing the draft prefix and wrapping in quotes
        return '"帮我查看一下 staging 部署日志"';
      }
      return ' and summarize the root cause';
    });
    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    server.db.appendTranscriptEntry('main', {
      id: 'c-u1',
      kind: 'message',
      role: 'user',
      content: 'Why did the staging release stall?',
      timestampMs: 1000,
    });
    server.db.appendTranscriptEntry('main', {
      id: 'c-a1',
      kind: 'message',
      role: 'assistant',
      content: 'Container healthcheck timed out on port 8080.',
      timestampMs: 1200,
    });

    // Independent completion toggle works even when aiEnabled=false
    await fetch(`${server.url}/local/suggestions/settings`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ enabled: true, aiEnabled: false, completionEnabled: true }),
    });

    const okRes = await fetch(`${server.url}/local/suggestions/complete`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ agentId: 'main', text: '帮我查看', locale: 'zh-CN' }),
    });
    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as Record<string, any>;
    expect(okJson.enabled).toBe(true);
    expect(okJson.source).toBe('model');
    expect(okJson.completion).toBe('一下 staging 部署日志');
    const capturedUser = mockLlm.captured[0]!.messages.find((m) => m.role === 'user')!.content;
    expect(capturedUser).toContain('Container healthcheck timed out on port 8080.');

    // Long draft (>200 chars) still completes cleanly without rejecting valid suffix
    const longDraft = `${'检查'.repeat(110)}当前`;
    const longRes = await fetch(`${server.url}/local/suggestions/complete`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ agentId: 'main', text: longDraft, locale: 'zh-CN' }),
    });
    const longJson = (await longRes.json()) as Record<string, any>;
    expect(longJson.source).toBe('model');
    expect(longJson.completion).toBe(' and summarize the root cause');

    // Dedicated suggestion route works even when main bot is busy; when saturated via concurrencyLimit=1, yields cleanly
    server.db.updateAgentFields('main', { isRunning: true });
    const busyModelRes = await fetch(`${server.url}/local/suggestions/complete`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ agentId: 'main', text: '请帮我核对', locale: 'zh-CN' }),
    });
    const busyModelJson = (await busyModelRes.json()) as Record<string, any>;
    expect(busyModelJson.source).toBe('model');
    expect(busyModelJson.completion).toBe(' and summarize the root cause');

    // Genuine saturation (concurrencyLimit=1 while main turn active) -> fast local fallback without hardcoded suffix
    const admin = server.db.getUserByUsername('admin')!;
    server.db.setUserQuota(admin.id, { concurrencyLimit: 1 });
    const saturatedRes = await fetch(`${server.url}/local/suggestions/complete`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ agentId: 'main', text: '请帮我核对', locale: 'zh-CN' }),
    });
    const saturatedJson = (await saturatedRes.json()) as Record<string, any>;
    expect(saturatedJson.source).toBe('busy');
    expect(saturatedJson.completion).toBe('');
    expect(saturatedJson.completion).not.toContain('，并列出关键结论');
    server.db.setUserQuota(admin.id, { concurrencyLimit: null });
    server.db.updateAgentFields('main', { isRunning: false });

    // Model error returns source='model-error' and empty completion (never hardcoded fallback)
    failModel = true;
    const errRes = await fetch(`${server.url}/local/suggestions/complete`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ agentId: 'main', text: '再确认一下', locale: 'zh-CN' }),
    });
    const errJson = (await errRes.json()) as Record<string, any>;
    expect(errJson.source).toBe('model-error');
    expect(errJson.completion).toBe('');
    expect(errJson.completion).not.toContain('，并列出关键结论');

    // Direct helper & demo-mode server also never return hardcoded "，并列出关键结论"
    expect(buildSmartCompletion('再确认一下', 'zh-CN', [], true)).toEqual({ completion: '', source: 'empty' });
    expect(buildSmartCompletion('Check status', 'en', [], true)).toEqual({ completion: '', source: 'empty' });
    expect(normalizeCompletionSuffix('hel', 'lo world')).toBe('lo world');
  });

  it('supports draft-aware real-time /local/suggestions with context, diversity dedupe, cache isolation, and clean busy/error fallback', async () => {
    let failModel = false;
    const { server, token, mockLlm, postSug } = await setupServerWithMockLlm((body, callIdx) => {
      if (failModel) throw new Error('upstream unavailable');
      const userPrompt = body.messages.find((m) => m.role === 'user')?.content ?? '';
      if (userPrompt.includes('帮我查')) {
        return JSON.stringify([
          '帮我查', // exact draft -> must be filtered
          '我可以帮你查一下日志', // assistant offer -> must be filtered
          '帮我查一下最近的错误日志',
          '帮我查一下最近的错误日志。', // punctuation duplicate -> must be deduped
          '帮我查一下部署流水线状态',
          '帮我查一下依赖版本变更',
        ]);
      }
      return JSON.stringify([`Empty A-${callIdx}`, `Empty B-${callIdx}`, `Empty C-${callIdx}`]);
    });
    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    server.db.appendTranscriptEntry('main', {
      id: 'd-a1',
      kind: 'message',
      role: 'assistant',
      content: 'API latency increased after v0.3.15 rollout.',
      timestampMs: 2000,
    });

    // Empty-draft call populates empty cache independently
    const emptyRes = await postSug({ agentId: 'main', locale: 'zh-CN' });
    expect(emptyRes.status).toBe(200);
    expect(emptyRes.json.aiSuggestions).toEqual(['Empty A-1', 'Empty B-1', 'Empty C-1']);

    // Draft-aware real-time call uses draft + context and deduplicates diverse options
    const draftRes = await postSug({ agentId: 'main', locale: 'zh-CN', draft: '帮我查' });
    expect(draftRes.status).toBe(200);
    expect(draftRes.json.source).toBe('model');
    expect(draftRes.json.draft).toBe('帮我查');
    expect(draftRes.json.completionEnabled).toBe(true);
    expect(draftRes.json.aiSuggestions).toEqual([
      '帮我查一下最近的错误日志',
      '帮我查一下部署流水线状态',
      '帮我查一下依赖版本变更',
    ]);
    const promptSent = mockLlm.captured[1]!.messages.find((m) => m.role === 'user')!.content;
    expect(promptSent).toContain('API latency increased after v0.3.15 rollout.');
    expect(promptSent).toContain('帮我查');

    // Empty-draft cache remains intact and isolated from draft cache
    const emptyAgain = await postSug({ agentId: 'main', locale: 'zh-CN' });
    expect(emptyAgain.json.cached).toBe(true);
    expect(emptyAgain.json.aiSuggestions).toEqual(['Empty A-1', 'Empty B-1', 'Empty C-1']);

    // Decoupled draft suggestions succeed while main bot is busy when capacity exists; saturate cleanly when concurrencyLimit=1
    await fetch(`${server.url}/local/suggestions/feedback`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ agentId: 'main', action: 'tap', text: '帮我排查端口冲突' }),
    });
    server.db.updateAgentFields('main', { isRunning: true });
    const busyDraftOk = await postSug({ agentId: 'main', locale: 'zh-CN', draft: '帮我查' });
    expect(busyDraftOk.json.source).toBe('model');
    expect(busyDraftOk.json.aiSuggestions).toEqual([
      '帮我查一下最近的错误日志',
      '帮我查一下部署流水线状态',
      '帮我查一下依赖版本变更',
    ]);

    const admin = server.db.getUserByUsername('admin')!;
    server.db.setUserQuota(admin.id, { concurrencyLimit: 1 });
    const busySaturated = await postSug({ agentId: 'main', locale: 'zh-CN', draft: '帮我排' });
    expect(busySaturated.json.source).toBe('busy');
    expect(busySaturated.json.aiSuggestions).toEqual([]);
    expect(busySaturated.json.completionCandidates).toContain('帮我排查端口冲突');
    server.db.setUserQuota(admin.id, { concurrencyLimit: null });
    server.db.updateAgentFields('main', { isRunning: false });

    // Model error with draft returns source='model-error', aiSuggestions=[] (never fixed canned fallback) and does not cache
    failModel = true;
    const errDraft = await postSug({ agentId: 'main', locale: 'zh-CN', draft: '帮我排' });
    expect(errDraft.json.source).toBe('model-error');
    expect(errDraft.json.aiSuggestions).toEqual([]);
    expect(errDraft.json.cached).toBe(false);

    // Direct diversity deduper check
    expect(
      dedupeDiverseSuggestions(
        ['查看日志', '查看日志！', '查看日志 ', '检查部署状态', '检查部署状态。', '补充回归测试'],
        { draft: '查看', max: 3 },
      ),
    ).toEqual(['查看日志', '检查部署状态', '补充回归测试']);
  });

  it('decouples typing AI suggestions & completion from a concurrently running main turn without starving or polluting foreground routes', async () => {
    let releaseMainTurn!: () => void;
    const mainTurnGate = new Promise<void>((resolve) => {
      releaseMainTurn = resolve;
    });
    cleanups.push(() => releaseMainTurn?.());
    let mainTurnStartedResolve!: () => void;
    const mainTurnStarted = new Promise<void>((resolve) => {
      mainTurnStartedResolve = resolve;
    });

    const callLog: Array<{ model: string; userPrompt: string }> = [];
    let mainCalls = 0;
    let sugCalls = 0;

    const { server, token, mockLlm, postSug } = await setupServerWithMockLlm(async (body) => {
      const model = String((body as { model?: string }).model ?? '');
      const userPrompt = body.messages.find((m) => m.role === 'user')?.content ?? '';
      callLog.push({ model, userPrompt });

      if (model === 'gpt-main') {
        mainCalls += 1;
        mainTurnStartedResolve();
        await mainTurnGate;
        return 'Main command execution finished cleanly.';
      }
      sugCalls += 1;
      if (userPrompt.includes('Current draft')) {
        return '的详细计费规则';
      }
      if (userPrompt.includes('r2免费额度')) {
        return JSON.stringify([
          '查询 Cloudflare R2 免费存储与请求额度',
          '对比 R2 与 S3 的流量费用差异',
          '确认 R2 超出免费额度后的计费方式',
        ]);
      }
      return JSON.stringify(['Option 1', 'Option 2', 'Option 3']);
    });

    const mockUrl = mockLlm.url;
    server.router.updateConfig({
      version: 1,
      providers: [
        { id: 'prov-main', name: 'MainProv', apiFormat: 'openai', baseUrl: mockUrl, apiKey: 'sk-main' },
        { id: 'prov-sug', name: 'SugProv', apiFormat: 'openai', baseUrl: mockUrl, apiKey: 'sk-sug' },
      ],
      profiles: [
        { id: 'prof-main', name: 'MainModel', providerId: 'prov-main', model: 'gpt-main' },
        { id: 'prof-sug', name: 'SugModel', providerId: 'prov-sug', model: 'gpt-sug' },
      ],
      defaultRoute: { profileId: 'prof-main', effort: 'default', fallbacks: [] },
      botRoutes: {},
      scenarioRoutes: {
        suggestions: { profileId: 'prof-sug', effort: 'low', fallbacks: [] },
      },
    });

    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    // Settled context prior to running turn
    server.db.appendTranscriptEntry('main', {
      id: 'settled-u1',
      kind: 'message',
      role: 'user',
      content: '准备把静态资源迁移到对象存储',
      timestampMs: 1000,
    });
    server.db.appendTranscriptEntry('main', {
      id: 'settled-a1',
      kind: 'message',
      role: 'assistant',
      content: '好的，我先帮你检查当前配置和存储空间占用。',
      timestampMs: 1200,
    });

    // Launch real foreground main turn that blocks mid-execution
    const sendResPromise = fetch(`${server.url}/api/sendPrompt`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ agentId: 'main', clientNonce: 'nonce-concurrent-main', prompt: '执行环境检查命令' }),
    });
    await mainTurnStarted;
    expect(server.db.getAgentRecord('main')?.isRunning).toBe(true);

    // Append transient tool-call and streaming entries while main turn is active
    server.db.appendTranscriptEntry('main', {
      id: 'tc-live-1',
      kind: 'tool-call',
      toolCallId: 'call-1',
      name: 'box_exec',
      status: 'running',
      timestampMs: 2000,
    } as any);
    server.db.appendTranscriptEntry('main', {
      id: 'stream-live-1',
      kind: 'message',
      role: 'assistant',
      content: '正在执行第 1 步...',
      isStreaming: true,
      timestampMs: 2100,
    } as any);

    // 1. Empty-draft auto-prefetch while main turn runs makes 0 LLM calls
    const pfWhileBusy = await postSug({ agentId: 'main', locale: 'zh-CN', prefetch: true });
    expect(pfWhileBusy.status).toBe(202);
    expect(sugCalls).toBe(0);

    // 2. Typing "r2免费额度" while main turn is STILL running completes immediately on scenarioRoutes.suggestions!
    const t0 = Date.now();
    const typingRes = await postSug({ agentId: 'main', locale: 'zh-CN', draft: 'r2免费额度' });
    const elapsedMs = Date.now() - t0;
    expect(typingRes.status).toBe(200);
    expect(typingRes.json.source).toBe('model');
    expect(typingRes.json.aiSuggestions).toEqual([
      '查询 Cloudflare R2 免费存储与请求额度',
      '对比 R2 与 S3 的流量费用差异',
      '确认 R2 超出免费额度后的计费方式',
    ]);
    expect(elapsedMs).toBeLessThan(2000);
    expect(sugCalls).toBe(1);

    // 3. Inline completion while main turn runs also succeeds via dedicated suggestions route
    const compRes = await fetch(`${server.url}/local/suggestions/complete`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ agentId: 'main', text: 'r2免费额度', locale: 'zh-CN' }),
    });
    const compJson = (await compRes.json()) as Record<string, any>;
    expect(compJson.source).toBe('model');
    expect(compJson.completion).toBe('的详细计费规则');
    expect(sugCalls).toBe(2);

    // 4. Streaming token updates do NOT alter stable context snapshot or bust typing cache (0 extra LLM calls -> no request storm)
    const snapBefore = extractSuggestionContext(server.db.getTranscriptTail('main', undefined, 24).entries);
    expect(snapBefore.lastDialogueId).toMatch(/^user-/);
    server.db.updateTranscriptEntry('main', {
      id: 'stream-live-1',
      kind: 'message',
      role: 'assistant',
      content: '正在执行第 1 步...第 2 步...第 3 步...',
      isStreaming: true,
      editedAtMs: 2500,
      timestampMs: 2100,
    } as any);
    const tail = server.db.getTranscriptTail('main', undefined, 24).entries;
    const snap = extractSuggestionContext(tail);
    expect(snap.lastDialogueId).toBe(snapBefore.lastDialogueId);
    expect(snap.lastDialogueDigest).toBe(snapBefore.lastDialogueDigest);
    expect(snap.formattedTranscript).not.toContain('正在执行第 1 步');

    const cachedTypingRes = await postSug({ agentId: 'main', locale: 'zh-CN', draft: 'r2免费额度' });
    expect(cachedTypingRes.json.cached).toBe(true);
    expect(sugCalls).toBe(2);

    // 5. Client abort/cancel on rapid draft edits cleans scheduler & never disrupts main turn
    const abortCtrl = new AbortController();
    const abortedPromise = fetch(`${server.url}/local/suggestions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ agentId: 'main', locale: 'zh-CN', draft: '快速改稿取消' }),
      signal: abortCtrl.signal,
    }).catch((e) => e);
    setTimeout(() => abortCtrl.abort(), 10);
    await abortedPromise;

    // 6. Main turn finishes cleanly without any sidecar interference
    releaseMainTurn();
    const sendRes = await sendResPromise;
    expect(sendRes.status).toBe(200);
    await server.kernel.drainAgent('main');
    const finalTail = server.db.getTranscriptTail('main', undefined, 20).entries;
    expect(finalTail.some((e) => JSON.stringify(e).includes('Main command execution finished cleanly.'))).toBe(true);
    expect(mainCalls).toBe(1);
    expect(getSuggestionScheduler(server.router).getStats().active).toBe(0);
  });

  it('enforces bounded concurrency, queue saturation fallback, and sidecar cooldown isolation without foreground impact', async () => {
    // 1. Unit-verify SuggestionLlmScheduler bounds active concurrency and fails fast when queue saturates
    const sched = new SuggestionLlmScheduler({ maxConcurrent: 2, maxQueue: 2, maxQueueWaitMs: 300 });
    let releaseSlots!: () => void;
    const slotGate = new Promise<void>((r) => {
      releaseSlots = r;
    });
    const slowTask = (key: string) =>
      sched.run({
        key,
        fn: async () => {
          await slotGate;
          return 'ok';
        },
      });
    const p1 = slowTask('u1:botA:typing');
    const p2 = slowTask('u1:botB:typing');
    const p3 = slowTask('u1:botC:typing');
    const p4 = slowTask('u1:botD:typing');
    // Queue is full (2 active + 2 queued) -> 5th request immediately rejects with queue-saturated
    await expect(slowTask('u1:botE:typing')).rejects.toMatchObject({
      name: 'SuggestionSchedulerError',
      reason: 'queue-saturated',
    });
    // Latest-wins coalescing on same key supersedes queued p3
    const p3New = slowTask('u1:botC:typing');
    await expect(p3).rejects.toMatchObject({ reason: 'superseded' });
    releaseSlots();
    await expect(Promise.all([p1, p2, p4, p3New])).resolves.toEqual(['ok', 'ok', 'ok', 'ok']);
    const stats = sched.getStats();
    expect(stats.maxObservedConcurrent).toBe(2);
    expect(stats.saturated).toBeGreaterThanOrEqual(1);
    expect(stats.superseded).toBe(1);

    // 2. HTTP integration: scheduler saturation + 429 on sidecar never pollutes foreground cooldowns
    let hangSugResolve!: () => void;
    const hangSugGate = new Promise<void>((r) => {
      hangSugResolve = r;
    });
    let sugMode: 'hang' | '429' = 'hang';
    const mockSrv = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        model?: string;
        messages?: Array<{ content?: string }>;
      };
      const isSugPrompt = JSON.stringify(parsed.messages ?? []).includes('draft') || parsed.model === 'gpt-sug';
      if (isSugPrompt) {
        if (sugMode === 'hang') {
          await hangSugGate;
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write('data: {"choices":[{"index":0,"delta":{"content":"[\\"A\\",\\"B\\",\\"C\\"]"},"finish_reason":"stop"}]}\n\n');
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Rate limit reached' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"choices":[{"index":0,"delta":{"content":"Foreground ok"},"finish_reason":"stop"}]}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    });
    await new Promise<void>((r) => mockSrv.listen(0, '127.0.0.1', () => r()));
    cleanups.push(() => new Promise<void>((r) => mockSrv.close(() => r())));
    const mockPort = (mockSrv.address() as { port: number }).port;

    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-sug-sat-'));
    tmpDirs.push(dataDir);
    const server = createHostServer({ dataDir, port: 0, forceDemoLlm: false });
    cleanups.push(() => server.stop());
    server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
    await server.start(false);
    const token = server.auth.login(
      { deviceName: 'Test Mac', platform: 'desktop', clientDeviceId: 'sat-1', username: 'admin', password: 'password123' },
      server.url,
    ).token;

    server.router.updateConfig({
      version: 1,
      providers: [{ id: 'prov-shared', name: 'Shared', apiFormat: 'openai', baseUrl: `http://127.0.0.1:${mockPort}/v1`, apiKey: 'sk-shared' }],
      profiles: [
        { id: 'prof-main', name: 'Main', providerId: 'prov-shared', model: 'gpt-main' },
        { id: 'prof-sug', name: 'Sug', providerId: 'prov-shared', model: 'gpt-sug' },
      ],
      defaultRoute: { profileId: 'prof-main', effort: 'default', fallbacks: [] },
      botRoutes: {},
      scenarioRoutes: { suggestions: { profileId: 'prof-sug', effort: 'low', fallbacks: [] } },
    });

    setSuggestionSchedulerForTesting(
      server.router,
      new SuggestionLlmScheduler({ maxConcurrent: 1, maxQueue: 0, maxQueueWaitMs: 50 }),
    );
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    // Occupy the single scheduler slot with an in-flight completion request
    const inFlight = fetch(`${server.url}/local/suggestions/complete`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ agentId: 'main', text: 'first draft', locale: 'en' }),
    });
    await new Promise((r) => setTimeout(r, 25));

    // Concurrent typing suggestion hits saturated scheduler -> immediate local fallback (source='saturated'), no hang!
    const satRes = await fetch(`${server.url}/local/suggestions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ agentId: 'main', draft: 'second draft', locale: 'en' }),
    });
    const satJson = (await satRes.json()) as Record<string, any>;
    expect(satJson.source).toBe('saturated');
    expect(satJson.aiSuggestions).toEqual([]);

    hangSugResolve();
    await inFlight;

    // Transient 429 on sidecar suggestion route isolates cooldown to sidecarCooldownKey; foreground stays uncooled!
    sugMode = '429';
    const r429 = await fetch(`${server.url}/local/suggestions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ agentId: 'main', draft: 'third draft', locale: 'en' }),
    });
    const j429 = (await r429.json()) as Record<string, any>;
    expect(j429.source).toBe('model-error');
    const routerAny = server.router as any;
    expect(routerAny.providerCooldownUntil.get('prov-shared')).toBeUndefined();
    expect(routerAny.providerCooldownUntil.get(sidecarCooldownKey('prov-shared'))).toBeGreaterThan(Date.now());
  });
});

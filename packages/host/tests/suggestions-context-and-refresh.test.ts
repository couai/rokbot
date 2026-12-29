import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHostServer } from '../src/server/app.js';
import { suggestionsMemoryCache } from '../src/server/routes/local/helpers.js';

const tmpDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  suggestionsMemoryCache.clear();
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

  it('persists displayStyle preference (popover | strip) across settings and /local/suggestions and rejects invalid values', async () => {
    const { server, token, postSug } = await setupServerWithMockLlm(() =>
      JSON.stringify(['Option 1', 'Option 2', 'Option 3']),
    );
    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    // Default is 'popover'
    const getInit = await fetch(`${server.url}/local/suggestions/settings`, { headers });
    expect(getInit.status).toBe(200);
    expect(((await getInit.json()) as Record<string, any>).displayStyle).toBe('popover');

    // Reject invalid displayStyle
    const badPut = await fetch(`${server.url}/local/suggestions/settings`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ displayStyle: 'grid' }),
    });
    expect(badPut.status).toBe(400);

    // Update to 'strip' and verify both settings GET and POST /local/suggestions reflect it
    const goodPut = await fetch(`${server.url}/local/suggestions/settings`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ displayStyle: 'strip' }),
    });
    expect(goodPut.status).toBe(200);
    expect(((await goodPut.json()) as Record<string, any>).displayStyle).toBe('strip');

    const getAfter = await fetch(`${server.url}/local/suggestions/settings`, { headers });
    expect(((await getAfter.json()) as Record<string, any>).displayStyle).toBe('strip');

    const sugRes = await postSug({ agentId: 'main', locale: 'en' });
    expect(sugRes.status).toBe(200);
    expect(sugRes.json.displayStyle).toBe('strip');
  });
});

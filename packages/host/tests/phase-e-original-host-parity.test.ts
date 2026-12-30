import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HostHttpClient, normaliseTranscript } from '@rokbot/protocol';
import { WebSocket } from 'ws';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { clearExternalServiceConfigCache } from '../src/server/external-services.js';
import { LOCAL_MODEL_IDENTITY_PROMPT_LINE } from '../src/kernel/prompt-assembler.js';
import { createAnthropicProvider, buildAnthropicMessagesUrl } from '../src/kernel/providers/anthropic.js';
import type { FetchLike } from '../src/kernel/providers/types.js';
import { uuid } from '../src/util/ids.js';

function makeValidMp3Bytes(): Buffer {
  return Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xfb, 0x90, 0x00]);
}

function makeFakePngBytes(): Buffer {
  return Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
  ]);
}

function makeMockOpenAiChatServer(
  handler: (body: {
    model?: string;
    messages: Array<{ role: string; content: unknown; tool_calls?: unknown[]; tool_call_id?: string }>;
    tools?: Array<{ function?: { name?: string } }>;
  }) => {
    text?: string;
    toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  },
) {
  return new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
    const srv = http.createServer(async (req, res) => {
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const ch of req) chunks.push(ch as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          model?: string;
          messages: Array<{ role: string; content: unknown; tool_calls?: unknown[]; tool_call_id?: string }>;
          tools?: Array<{ function?: { name?: string } }>;
        };
        const out = handler(body);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        if (out.text) {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: out.text }, finish_reason: null }] })}\n\n`);
        }
        if (out.toolCalls && out.toolCalls.length > 0) {
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: out.toolCalls.map((tc, idx) => ({
                      index: idx,
                      id: tc.id,
                      type: 'function',
                      function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
                    })),
                  },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
          );
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
        } else {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
        }
        res.write(
          `data: ${JSON.stringify({
            choices: [],
            usage: { prompt_tokens: 40, completion_tokens: 18 },
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(404).end();
    });
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as { port: number };
      resolve({
        url: `http://127.0.0.1:${addr.port}/v1`,
        close: () => new Promise<void>((r) => srv.close(() => r())),
      });
    });
  });
}

function startMockBoxServer() {
  const writes: Array<{ path: string; data: string }> = [];
  const execs: string[] = [];
  return new Promise<{
    url: string;
    token: string;
    writes: Array<{ path: string; data: string }>;
    execs: string[];
    close: () => Promise<void>;
  }>((resolve) => {
    const token = 'mock-box-token';
    const srv = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const ch of req) chunks.push(ch as Buffer);
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ready: true, os: 'linux', arch: 'arm64' }));
        return;
      }
      if (req.url === '/v1/exec' && req.method === 'POST') {
        const cmd = String(body.cmd ?? '');
        execs.push(cmd);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'exec-1',
            stdout: `ran:${cmd}`,
            stderr: '',
            stdoutBase64: false,
            stderrBase64: false,
            exitCode: 0,
            signal: null,
            timedOut: false,
            cancelled: false,
            truncated: false,
            durationMs: 5,
          }),
        );
        return;
      }
      if (req.url === '/v1/files/write' && req.method === 'POST') {
        writes.push({ path: String(body.path ?? ''), data: String(body.data ?? '') });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, path: body.path }));
        return;
      }
      res.writeHead(404).end();
    });
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as { port: number };
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        token,
        writes,
        execs,
        close: () => new Promise<void>((r) => srv.close(() => r())),
      });
    });
  });
}

describe('Phase E: Original Host Parity, Prompt Assembler, Silent Tool Approval & External Services', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  const origDemoEnv = process.env.ROKBOT_DEMO_LLM;
  const origMemMounts = process.env.ROKBOT_HOST_MEMORY_MOUNTS;

  afterEach(async () => {
    clearExternalServiceConfigCache();
    if (origDemoEnv === undefined) delete process.env.ROKBOT_DEMO_LLM;
    else process.env.ROKBOT_DEMO_LLM = origDemoEnv;
    if (origMemMounts === undefined) delete process.env.ROKBOT_HOST_MEMORY_MOUNTS;
    else process.env.ROKBOT_HOST_MEMORY_MOUNTS = origMemMounts;

    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  async function bootServer(opts: {
    forceDemoLlm?: boolean;
    fetchImpl?: FetchLike;
    boxExecUrl?: string;
    boxToken?: string;
  } = {}) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-phase-e-'));
    const server: HostServer = createHostServer({
      dataDir: tmpDir,
      port: 0,
      forceDemoLlm: opts.forceDemoLlm ?? false,
      fetchImpl: opts.fetchImpl,
      boxExecUrl: opts.boxExecUrl,
      boxWindowUrl: opts.boxExecUrl,
      boxToken: opts.boxToken,
    });
    server.auth.setupFirstRun({ username: 'admin', displayName: 'Boss', password: 'password123' });
    await server.start(false);
    const paired = server.auth.pair(
      { deviceName: 'Desktop', platform: 'desktop', clientDeviceId: `pc-${uuid().slice(0, 6)}`, password: 'password123' },
      server.url,
    );
    const client = new HostHttpClient({ baseUrl: server.url, token: paired.token });
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    return { server, client, token: paired.token, userId: paired.user.id, tmpDir };
  }

  it('1. resolveApproval emits ZERO raw "Approved (...): executed ..." bubbles, resumes LLM turn with tool result, handles deny, and reuses always-allow signature', async () => {
    const mockBox = await startMockBoxServer();
    cleanups.push(mockBox.close);

    let llmPass = 0;
    const seenToolResults: Array<{ role: string; content: unknown }> = [];
    const mockLlm = await makeMockOpenAiChatServer((body) => {
      llmPass += 1;
      for (const m of body.messages) {
        if (m.role === 'tool') seenToolResults.push({ role: m.role, content: m.content });
      }
      if (llmPass === 1) {
        return {
          toolCalls: [{ id: 'tc-ls-1', name: 'box_exec', arguments: { command: 'ls /workspace' } }],
        };
      }
      if (llmPass === 2) {
        return { text: 'I checked `/workspace` for you and confirmed the directory listing succeeded.' };
      }
      if (llmPass === 3) {
        return {
          toolCalls: [{ id: 'tc-ls-2', name: 'box_exec', arguments: { command: 'ls /tmp' } }],
        };
      }
      if (llmPass === 4) {
        return { text: 'Listing `/tmp` ran automatically under the 24-hour always-allow rule.' };
      }
      if (llmPass === 5) {
        return {
          toolCalls: [{ id: 'tc-rm-1', name: 'box_exec', arguments: { command: 'rm -rf /tmp/x' } }],
        };
      }
      return { text: 'Understood, I cancelled that removal request as you denied approval.' };
    });
    cleanups.push(mockLlm.close);

    const { server, client } = await bootServer({
      forceDemoLlm: false,
      boxExecUrl: mockBox.url,
      boxToken: mockBox.token,
    });
    server.router.updateConfig({
      version: 1,
      providers: [{ id: 'p-llm', name: 'MockOpenAI', apiFormat: 'openai', baseUrl: mockLlm.url, apiKey: 'sk-test' }],
      profiles: [{ id: 'prof-llm', name: 'MockModel', providerId: 'p-llm', model: 'gpt-mock' }],
      defaultRoute: { profileId: 'prof-llm', effort: 'default', fallbacks: [] },
      botRoutes: {},
      scenarioRoutes: {},
    });

    // Turn 1: triggers approval pause for box_exec ls /workspace
    await client.sendPrompt({ agentId: 'main', clientNonce: uuid(), prompt: 'Check workspace files' });
    await server.kernel.drainAgent('main');

    const norm1 = normaliseTranscript((await client.getAgentTranscriptTail({ id: 'main' })).entries);
    const apr1 = norm1.find((e) => e.kind === 'approval' && (e as { status: string }).status === 'pending') as { id: string };
    expect(apr1).toBeTruthy();

    // Approve with 'always' -> executes box_exec, stores reusable signature box_exec:ls, resumes LLM turn
    await client.resolveApproval({
      agentId: 'main',
      entryId: apr1.id,
      approvalType: 'local-tool-permission',
      decision: 'always',
    });
    await server.kernel.drainAgent('main');

    const rawTail1 = (await client.getAgentTranscriptTail({ id: 'main' })).entries;
    const textMessages1 = rawTail1
      .filter((e) => e.kind === 'send-message')
      .map((e) => (e as { message?: { content?: string } }).message?.content ?? '');

    // Must NEVER contain raw dump bubble
    expect(textMessages1.some((t) => t.includes('Approved ('))).toBe(false);
    expect(textMessages1.some((t) => t.includes('Result:'))).toBe(false);
    // Must contain natural LLM reply after resumed turn
    expect(textMessages1).toContain('I checked `/workspace` for you and confirmed the directory listing succeeded.');
    expect(seenToolResults.some((tr) => String(tr.content).includes('ran:ls /workspace'))).toBe(true);

    // Turn 2: `ls /tmp` reuses `box_exec:ls` always-allow signature with ZERO approval prompt!
    await client.sendPrompt({ agentId: 'main', clientNonce: uuid(), prompt: 'Also check /tmp' });
    await server.kernel.drainAgent('main');
    const rawTail2 = (await client.getAgentTranscriptTail({ id: 'main' })).entries;
    const textMessages2 = rawTail2
      .filter((e) => e.kind === 'send-message')
      .map((e) => (e as { message?: { content?: string } }).message?.content ?? '');
    expect(textMessages2).toContain('Listing `/tmp` ran automatically under the 24-hour always-allow rule.');
    expect(mockBox.execs).toEqual(['ls /workspace', 'ls /tmp']);

    // Turn 3: `rm -rf /tmp/x` has binary `rm`, so requires approval; user denies -> LLM resumes and acknowledges denial
    await client.sendPrompt({ agentId: 'main', clientNonce: uuid(), prompt: 'Delete temp file' });
    await server.kernel.drainAgent('main');
    const norm3 = normaliseTranscript((await client.getAgentTranscriptTail({ id: 'main' })).entries);
    const apr3 = norm3.find((e) => e.kind === 'approval' && (e as { status: string }).status === 'pending') as { id: string };
    expect(apr3).toBeTruthy();

    await client.resolveApproval({
      agentId: 'main',
      entryId: apr3.id,
      approvalType: 'local-tool-permission',
      decision: 'deny',
    });
    await server.kernel.drainAgent('main');
    const rawTail3 = (await client.getAgentTranscriptTail({ id: 'main' })).entries;
    const textMessages3 = rawTail3
      .filter((e) => e.kind === 'send-message')
      .map((e) => (e as { message?: { content?: string } }).message?.content ?? '');
    expect(textMessages3).toContain('Understood, I cancelled that removal request as you denied approval.');
    expect(mockBox.execs).toEqual(['ls /workspace', 'ls /tmp']);
  });

  it('2. assembles KV-cache ordered prompt, supports memory/instructions/skills/tasks/routines/prompts API, ROKBOT_DEMO_LLM=0, and compaction', async () => {
    process.env.ROKBOT_DEMO_LLM = '0';
    process.env.ROKBOT_HOST_MEMORY_MOUNTS = '1';

    let capturedSystemPrompt = '';
    let capturedToolNames: string[] = [];
    const mockLlm = await makeMockOpenAiChatServer((body) => {
      capturedToolNames = (body.tools ?? []).map((t) => t.function?.name ?? '').filter(Boolean);
      const sys = body.messages.find((m) => m.role === 'system');
      const lastUser = [...body.messages].reverse().find((m) => m.role === 'user');
      const isCompactionCall =
        (sys && typeof sys.content === 'string' && sys.content.includes('Summarize the conversation')) ||
        (lastUser && typeof lastUser.content === 'string' && lastUser.content.includes('Summarize the conversation'));
      if (isCompactionCall) {
        return { text: 'Structured summary: User asked about memory and project status.' };
      }
      if (sys && typeof sys.content === 'string') {
        capturedSystemPrompt = sys.content;
      }
      return { text: 'All systems nominal.' };
    });
    cleanups.push(mockLlm.close);

    const { server, token, userId, tmpDir } = await bootServer({ forceDemoLlm: false });
    server.router.updateConfig({
      version: 1,
      providers: [{ id: 'p-llm', name: 'OpenAI', apiFormat: 'openai', baseUrl: mockLlm.url, apiKey: 'sk-test' }],
      profiles: [{ id: 'prof-llm', name: 'GPT-5', providerId: 'p-llm', model: 'gpt-5-mini' }],
      defaultRoute: { profileId: 'prof-llm', effort: 'default', fallbacks: [] },
      botRoutes: {},
      scenarioRoutes: {},
    });

    // 1. Prompt catalog written on startup with all 5 roles + GET/PUT /local/prompts
    expect(fs.existsSync(path.join(tmpDir, 'prompt-catalog.json'))).toBe(true);
    const listRes = await fetch(`${server.url}/local/prompts`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { prompts: Array<{ id: string; role: string; digest: string; revision: number }> };
    const roles = new Set(listJson.prompts.map((p) => p.role));
    expect(roles).toEqual(new Set(['parent', 'automation', 'generalPurpose', 'computerUse', 'browserUse']));

    const parentEntry = listJson.prompts.find((p) => p.role === 'parent')!;
    const putPromptRes = await fetch(`${server.url}/local/prompts/${encodeURIComponent(parentEntry.id)}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        digest: parentEntry.digest,
        expectedRevision: 0,
        content: 'You are RokBot Custom Base.\n\n## Custom rule\nAlways be crisp.',
      }),
    });
    expect(putPromptRes.status).toBe(200);
    expect(fs.existsSync(path.join(tmpDir, 'prompt-settings.json'))).toBe(true);

    // 2. Patch agent instructions + PUT /local/agents/:id/memory + PUT /local/memory
    const patchRes = await fetch(`${server.url}/local/agents/main`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ instructions: 'Prefer TypeScript examples.' }),
    });
    expect(patchRes.status).toBe(200);
    const patchJson = (await patchRes.json()) as { agent: { instructions?: string } };
    expect(patchJson.agent.instructions).toBe('Prefer TypeScript examples.');

    const putAgentMem = await fetch(`${server.url}/local/agents/main/memory`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Bot remembers project codename: Apollo.' }),
    });
    expect(putAgentMem.status).toBe(200);
    expect(fs.readFileSync(path.join(tmpDir, 'agents', 'main', 'memory', 'profile.md'), 'utf8')).toContain('Apollo');

    const getAgentMem = await fetch(`${server.url}/local/agents/main/memory`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(((await getAgentMem.json()) as { content: string }).content).toContain('Apollo');

    const putUserMem = await fetch(`${server.url}/local/memory`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'User prefers dark mode and concise replies.' }),
    });
    expect(putUserMem.status).toBe(200);
    expect(fs.readFileSync(server.db.getUserMemoryPath(userId), 'utf8')).toContain('dark mode');

    // Add task, skill, routine
    server.db.mutateAgentTask('main', { op: 'create', title: 'Audit KV cache', status: 'in_progress' });
    server.scheduler.createAutomation('main', { name: 'Daily Standup', triggerType: 'cron', cron: '0 9 * * *', prompt: 'Summarize', enabled: true });
    server.db.db
      .prepare('INSERT INTO skills (id, agent_id, name, description, content, published_by_user_id, published, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)')
      .run('sk-1', 'main', 'ReleaseChecklist', 'Verify release gates', 'Run pnpm test before tag.', userId, Date.now(), Date.now());

    // Verify PromptAssembler section tier ordering (cohort -> bot -> conversation)
    const mainRec = server.db.getAgentRecord('main')!;
    const assembled = server.kernel.prompts.assemble({
      role: 'parent',
      speaker: mainRec,
      conversation: mainRec,
      userId,
      boxAvailable: false,
    });
    const tiers = assembled.sections.map((s) => s.tier);
    const firstBotIdx = tiers.indexOf('bot');
    const lastCohortIdx = tiers.lastIndexOf('cohort');
    const firstConvIdx = tiers.indexOf('conversation');
    expect(firstBotIdx).toBeGreaterThan(lastCohortIdx);
    expect(firstConvIdx).toBeGreaterThan(firstBotIdx);

    // Run real turn and verify prompt content & excluded demo tools
    const client = new HostHttpClient({ baseUrl: server.url, token });
    await client.sendPrompt({ agentId: 'main', clientNonce: uuid(), prompt: 'Hi there' });
    await server.kernel.drainAgent('main');

    expect(capturedSystemPrompt).toContain('You are RokBot Custom Base.');
    expect(capturedSystemPrompt).toContain(LOCAL_MODEL_IDENTITY_PROMPT_LINE);
    expect(capturedSystemPrompt).toContain('`gpt-5-mini` (OpenAI)');
    expect(capturedSystemPrompt).toContain('mounted read-only at /data/agents');
    expect(capturedSystemPrompt).toContain('Prefer TypeScript examples.');
    expect(capturedSystemPrompt).toContain('Apollo');
    expect(capturedSystemPrompt).toContain('dark mode');
    expect(capturedSystemPrompt).toContain('Audit KV cache');
    expect(capturedSystemPrompt).toContain('Daily Standup');
    expect(capturedSystemPrompt).toContain('ReleaseChecklist');
    expect(capturedToolNames).not.toContain('demo_calculator');
    expect(capturedToolNames).not.toContain('generate_demo_image');
    expect(capturedToolNames).toContain('RecallMemory');
    expect(capturedToolNames).toContain('Task');

    // Verify compactContext uses LLM summary + inspectContext counts strictly AFTER compaction
    const beforeCtx = server.kernel.inspectContext('main', false);
    expect(beforeCtx.compaction.entryCount).toBeGreaterThan(0);

    const cmpRes = await fetch(`${server.url}/local/context/main/compact`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ force: true }),
    });
    expect(cmpRes.status).toBe(200);
    const cmpJson = (await cmpRes.json()) as {
      ok: boolean;
      message: string;
      snapshot: { usedTokens: number; compaction: { entryCount: number } };
    };
    expect(cmpJson.message).toBe('Structured summary: User asked about memory and project status.');
    expect(cmpJson.snapshot.compaction.entryCount).toBe(0);
    expect(cmpJson.snapshot.usedTokens).toBeLessThan(beforeCtx.usedTokens);
  });

  it('3. loads Mac mini external service configs (voice.json, speech.json, media.json, web-services.json) with mocked fetch', async () => {
    const mp3 = makeValidMp3Bytes();
    const png = makeFakePngBytes();
    const fetchCalls: Array<{ url: string; auth?: string; method?: string; bodyPreview?: string }> = [];

    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const auth = headers.get('authorization') ?? undefined;
      fetchCalls.push({
        url,
        auth,
        method: init?.method,
        bodyPreview: typeof init?.body === 'string' ? init.body.slice(0, 300) : undefined,
      });

      if (url === 'https://tts.example.com/v1/audio/speech') {
        return new Response(new Uint8Array(mp3), { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
      }
      if (url === 'https://stt.example.com/v1/audio/transcriptions') {
        return new Response(JSON.stringify({ text: 'Hello from Whisper STT', language: 'en' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === 'https://img.example.com/v1/images/generations') {
        return new Response(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === 'https://search.example.com/v1/responses') {
        return new Response(
          JSON.stringify({
            output: [
              {
                type: 'message',
                content: [
                  {
                    type: 'output_text',
                    text: 'RokBot is a local-first AI agent host.',
                    annotations: [{ type: 'url_citation', title: 'RokBot Docs', url: 'https://rokbot.example.com/docs' }],
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://example.com/article') {
        return new Response('<html><head><title>Article</title></head><body><script>bad()</script><p>Hello Clean Web</p></body></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        });
      }
      return new Response('not found', { status: 404 });
    };

    const mockLlm = await makeMockOpenAiChatServer((body) => {
      const lastUser = [...body.messages].reverse().find((m) => m.role === 'user');
      return { text: `Spoken reply to: ${String(lastUser?.content ?? '').slice(-40)}` };
    });
    cleanups.push(mockLlm.close);

    // Note: pass mockFetch to HostServer, while ModelRouter also uses mockFetch unless url is mockLlm
    const combinedFetch: FetchLike = async (input, init) => {
      const u = String(input);
      if (u.startsWith(mockLlm.url)) return globalThis.fetch(input, init);
      return mockFetch(input, init);
    };

    const { server, token, tmpDir, userId } = await bootServer({ forceDemoLlm: false, fetchImpl: combinedFetch });
    server.router.updateConfig({
      version: 1,
      providers: [{ id: 'p-llm', name: 'OpenAI', apiFormat: 'openai', baseUrl: mockLlm.url, apiKey: 'sk-test' }],
      profiles: [{ id: 'prof-llm', name: 'GPT-5', providerId: 'p-llm', model: 'gpt-5-mini' }],
      defaultRoute: { profileId: 'prof-llm', effort: 'default', fallbacks: [] },
      botRoutes: {},
      scenarioRoutes: {},
    });

    // Write Mac mini service configs
    fs.writeFileSync(
      path.join(tmpDir, 'voice.json'),
      JSON.stringify({
        version: 1,
        enabled: true,
        tts: {
          provider: 'openai',
          endpoint: 'https://tts.example.com/v1/audio/speech',
          model: 'tts-1',
          voice: 'ad-xuejie',
          apiKey: 'tts-secret-key',
          speed: 1.0,
        },
        selection: {
          enabled: true,
          candidates: [
            { id: 'ad-xuejie', name: 'AD学姐', provider: 'openai', voice: 'hash-ad-1', languages: ['zh'] },
            { id: 'dingzhen', name: '丁真', provider: 'openai', voice: 'hash-dz-2', languages: ['zh'] },
          ],
        },
      }),
    );

    fs.writeFileSync(
      path.join(tmpDir, 'speech.json'),
      JSON.stringify({
        version: 1,
        enabled: true,
        provider: 'openai',
        endpoint: 'https://stt.example.com/v1/audio/transcriptions',
        apiKey: 'stt-secret-key',
        model: 'whisper-1',
        language: 'en',
      }),
    );

    fs.writeFileSync(
      path.join(tmpDir, 'media.json'),
      JSON.stringify({
        version: 1,
        providers: [
          {
            id: 'local-unreachable',
            name: 'Unreachable Sidecar',
            adapter: 'openai-images',
            baseUrl: 'http://host.docker.internal:18765/v1',
            enabled: true,
            apiKey: 'unused',
          },
          {
            id: 'public-img',
            name: 'Public Images',
            adapter: 'openai-images',
            baseUrl: 'https://img.example.com/v1',
            enabled: true,
            apiKey: 'img-secret-key',
          },
        ],
        models: [
          { id: 'm-skip', providerId: 'local-unreachable', model: 'flux-local', kind: 'image', enabled: true, name: 'Skip' },
          { id: 'm-ok', providerId: 'public-img', model: 'gpt-image-1', kind: 'image', enabled: true, name: 'GPT Image' },
        ],
        defaults: { image: '' },
      }),
    );

    fs.writeFileSync(
      path.join(tmpDir, 'web-services.json'),
      JSON.stringify({
        version: 1,
        providers: [
          {
            id: 'ws-search',
            name: 'Search',
            adapter: 'responses-search',
            baseUrl: 'https://search.example.com/v1',
            apiKey: 'web-secret-key',
            enabled: true,
            model: 'gpt-4o-mini',
          },
        ],
        defaults: { search: 'ws-search', fetch: '' },
        models: [],
      }),
    );

    // 1. GET /local/voice/options returns voice.json candidates
    const optRes = await fetch(`${server.url}/local/voice/options`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(optRes.status).toBe(200);
    const optJson = (await optRes.json()) as { voices: Array<{ id: string; name: string }> };
    expect(optJson.voices.map((v) => v.name)).toEqual(['AD学姐', '丁真']);

    // 2. POST /local/voice/replay calls replayTurnAsync -> hits voice.json TTS endpoint with Bearer key & candidate voice hash
    const replayRes = await fetch(`${server.url}/local/voice/replay`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'main', speaker: 'assistant', text: '测试语音', voice: { id: 'ad-xuejie' } }),
    });
    expect(replayRes.status).toBe(200);
    const replayJson = (await replayRes.json()) as { mimeType: string; source: string; audioBase64: string };
    expect(replayJson.mimeType).toBe('audio/mpeg');
    expect(replayJson.source).toBe('tts');
    const ttsCall = fetchCalls.find((c) => c.url === 'https://tts.example.com/v1/audio/speech');
    expect(ttsCall?.auth).toBe('Bearer tts-secret-key');
    expect(ttsCall?.bodyPreview).toContain('hash-ad-1');

    // 3. POST /local/audio/transcriptions multipart -> calls speech.json endpoint
    const form = new FormData();
    form.append('file', new Blob([Buffer.from('RIFF....WAVE')], { type: 'audio/wav' }), 'clip.wav');
    form.append('language', 'en');
    const sttRes = await fetch(`${server.url}/local/audio/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    expect(sttRes.status).toBe(200);
    expect(((await sttRes.json()) as { text: string }).text).toBe('Hello from Whisper STT');
    expect(fetchCalls.find((c) => c.url === 'https://stt.example.com/v1/audio/transcriptions')?.auth).toBe(
      'Bearer stt-secret-key',
    );

    // 4. VoiceGateway WS turn uses STT + real LLM turn + TTS MP3
    const sessRes = await fetch(`${server.url}/local/voice/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'main' }),
    });
    const sess = (await sessRes.json()) as { websocketUrl: string; clientSecret: string };
    const wsEvents: Array<{ type: string; transcript?: string; delta?: string; mimeType?: string }> = [];
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(sess.websocketUrl, [`xai-client-secret.${sess.clientSecret}`]);
      ws.on('error', reject);
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as { type: string; transcript?: string; delta?: string; mimeType?: string };
        wsEvents.push(msg);
        if (msg.type === 'conversation.created') {
          ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: Buffer.alloc(960, 12).toString('base64') }));
          ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
        } else if (msg.type === 'response.done') {
          ws.close(1000, 'done');
        }
      });
      ws.on('close', () => setTimeout(resolve, 30));
    });
    const sttEv = wsEvents.find((e) => e.type === 'conversation.item.input_audio_transcription.completed');
    expect(sttEv?.transcript).toBe('Hello from Whisper STT');
    const txtEv = wsEvents.find((e) => e.type === 'response.audio_transcript.delta');
    expect(txtEv?.delta).toContain('Spoken reply to:');
    expect(wsEvents.some((e) => e.type === 'response.audio.mp3' && e.mimeType === 'audio/mpeg')).toBe(true);

    // 5. POST /local/avatar/generate skips host.docker.internal:18765 and calls https://img.example.com/v1/images/generations
    const avRes = await fetch(`${server.url}/local/avatar/generate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'a cyber cat' }),
    });
    expect(avRes.status).toBe(200);
    const avJson = (await avRes.json()) as { model?: string; imageBase64: string };
    expect(avJson.model).toBe('gpt-image-1');
    expect(Buffer.from(avJson.imageBase64, 'base64')).toEqual(png);
    expect(fetchCalls.some((c) => c.url.includes('18765'))).toBe(false);

    // 6. WebSearch + WebFetch (SSRF blocked for 127.0.0.1, clean text for https://example.com/article)
    const searchRes = await server.kernel.tools.execute('main', userId, 'WebSearch', { query: 'RokBot' });
    expect(searchRes.isError).toBe(false);
    expect((searchRes.output as { answer: string }).answer).toContain('RokBot');

    const fetchOk = await server.kernel.tools.execute('main', userId, 'WebFetch', { url: 'https://example.com/article' });
    expect(fetchOk.isError).toBe(false);
    expect((fetchOk.output as { content: string }).content).toBe('Hello Clean Web');

    const fetchSsrf = await server.kernel.tools.execute('main', userId, 'WebFetch', { url: 'http://127.0.0.1:8080/secret' });
    expect(fetchSsrf.isError).toBe(true);
  });

  it('4. supports group speaker tool scoping, Task subagent, original tools, widget/form dismissal resumption, Box attachment sync, and LLM suggestions', async () => {
    delete process.env.ROKBOT_HOST_MEMORY_MOUNTS;
    const mockBox = await startMockBoxServer();
    cleanups.push(mockBox.close);

    let pass = 0;
    const capturedUserMsgs: string[] = [];
    const mockLlm = await makeMockOpenAiChatServer((body) => {
      pass += 1;
      const sys = String(body.messages.find((m) => m.role === 'system')?.content ?? '');
      if (sys.includes('Generate 3 concise next-turn reply suggestions')) {
        return { text: JSON.stringify(['Check the build logs', 'Run unit tests', 'Deploy to staging']) };
      }
      if (sys.includes("Complete the user's partial message draft")) {
        return { text: ' and verify all tests pass.' };
      }
      if (sys.includes('You are a RokBot subagent (generalPurpose)')) {
        return { text: 'Subagent verified: memory and task state look clean.' };
      }
      const lastUser = [...body.messages].reverse().find((m) => m.role === 'user');
      if (lastUser && typeof lastUser.content === 'string') {
        capturedUserMsgs.push(lastUser.content);
      }
      const hasSubResult = body.messages.some(
        (m) => m.role === 'tool' && m.tool_call_id === 'tc-sub-1',
      );
      const alreadyFinishedDelegation = body.messages.some(
        (m) => m.role === 'assistant' && m.content === 'Delegation finished cleanly.',
      );
      if (hasSubResult && !alreadyFinishedDelegation) {
        return { text: 'Delegation finished cleanly.' };
      }
      if (lastUser && String(lastUser.content).includes('delegate task')) {
        return {
          toolCalls: [
            {
              id: 'tc-sub-1',
              name: 'Task',
              arguments: { subagentType: 'generalPurpose', prompt: 'Inspect checklist', maxSteps: 2 },
            },
          ],
        };
      }
      if (lastUser && String(lastUser.content).includes('ask widget')) {
        return {
          toolCalls: [
            {
              id: 'tc-w-1',
              name: 'emit_widget',
              arguments: { prompt: 'Pick one', options: [{ label: 'A', value: 'a' }] },
            },
          ],
        };
      }
      if (lastUser && String(lastUser.content) === '[User dismissed selection card]') {
        return { text: 'No problem, we can skip that selection.' };
      }
      return { text: 'Group speaker reply ok.' };
    });
    cleanups.push(mockLlm.close);

    const { server, client, token, userId } = await bootServer({
      forceDemoLlm: false,
      boxExecUrl: mockBox.url,
      boxToken: mockBox.token,
    });
    server.router.updateConfig({
      version: 1,
      providers: [{ id: 'p-llm', name: 'MockOpenAI', apiFormat: 'openai', baseUrl: mockLlm.url, apiKey: 'sk-test' }],
      profiles: [{ id: 'prof-llm', name: 'MockModel', providerId: 'p-llm', model: 'gpt-mock' }],
      defaultRoute: { profileId: 'prof-llm', effort: 'default', fallbacks: [] },
      botRoutes: {},
      scenarioRoutes: {},
    });

    // Attachment sync to /workspace/attachments/<basename> when ROKBOT_HOST_MEMORY_MOUNTS !== '1'
    const upAtt = await client.uploadAttachment({
      agentId: 'main',
      filename: 'spec.txt',
      bytesBase64: Buffer.from('hello attachment', 'utf8').toString('base64'),
    });
    await client.sendPrompt({
      agentId: 'main',
      clientNonce: uuid(),
      prompt: 'Read attached file',
      attachmentPaths: [upAtt.path],
      attachmentNames: ['spec.txt'],
    });
    await server.kernel.drainAgent('main');
    expect(
      mockBox.writes.some((w) => /^\/workspace\/u_[^/]+\/a_main\/attachments\/spec\.txt$/.test(w.path)),
    ).toBe(true);

    // Original tools: UpdateMemory, RecallMemory, CreateTrackedTasks, UpdateTrackedTasks, ListTrackedTasks, CreateRoutine, ListRoutines
    const updMem = await server.kernel.tools.execute('main', userId, 'UpdateMemory', {
      scope: 'agent',
      mode: 'append',
      content: 'Remembered fact X',
    });
    expect(updMem.isError).toBeUndefined();
    const recMem = await server.kernel.tools.execute('main', userId, 'RecallMemory', { scope: 'agent' });
    expect((recMem.output as { agentMemory: string }).agentMemory).toContain('Remembered fact X');

    await server.kernel.tools.execute('main', userId, 'CreateTrackedTasks', {
      tasks: [{ key: 'step-1', title: 'Build module', status: 'in_progress' }],
    });
    await server.kernel.tools.execute('main', userId, 'UpdateTrackedTasks', {
      updates: [{ key: 'step-1', status: 'done' }],
    });
    const listTasks = await server.kernel.tools.execute('main', userId, 'ListTrackedTasks', { includeCompleted: true });
    expect((listTasks.output as { tasks: Array<{ key: string; status: string }> }).tasks[0]!.status).toBe('done');

    await server.kernel.tools.execute('main', userId, 'CreateRoutine', {
      name: 'Hourly Check',
      triggerType: 'cron',
      cron: '0 * * * *',
      prompt: 'Check status',
    });
    const routinesRes = await server.kernel.tools.execute('main', userId, 'ListRoutines', {});
    expect((routinesRes.output as { routines: Array<{ name: string }> }).routines.some((r) => r.name === 'Hourly Check')).toBe(true);

    // Task subagent execution
    await client.sendPrompt({ agentId: 'main', clientNonce: uuid(), prompt: 'Please delegate task' });
    await server.kernel.drainAgent('main');
    const subTail = (await client.getAgentTranscriptTail({ id: 'main' })).entries;
    expect(
      subTail.some(
        (e) =>
          e.kind === 'send-message' &&
          (e as { message?: { content?: string } }).message?.content === 'Delegation finished cleanly.',
      ),
    ).toBe(true);

    // dismissWidget triggers follow-up turn with [User dismissed selection card]
    await client.sendPrompt({ agentId: 'main', clientNonce: uuid(), prompt: 'Please ask widget' });
    await server.kernel.drainAgent('main');
    const wNorm = normaliseTranscript((await client.getAgentTranscriptTail({ id: 'main' })).entries);
    const wCard = wNorm.find((e) => e.kind === 'form' && !(e as { resolved: boolean }).resolved) as { id: string };
    expect(wCard).toBeTruthy();
    await client.request('POST', '/api/dismissWidget', { body: { agentId: 'main', entryId: wCard.id } });
    await server.kernel.drainAgent('main');
    expect(capturedUserMsgs).toContain('[User dismissed selection card]');

    // Group chat speaker.id tool scoping
    const botA = (await client.createAgent({ name: 'Planner' })).agent;
    const botB = (await client.createAgent({ name: 'Builder' })).agent;
    await fetch(`${server.url}/local/agents/${botA.id}/tool-permissions`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaultLevel: 'allow', tools: { WebSearch: 'deny' } }),
    });
    expect(server.kernel.tools.getToolsForAgent(botA.id).some((t) => t.name === 'WebSearch')).toBe(false);
    expect(server.kernel.tools.checkAutoReview(botA.id, userId, 'WebSearch', { query: 'x' }).blocked).toBe(true);
    expect(server.kernel.tools.getToolsForAgent(botB.id).some((t) => t.name === 'WebSearch')).toBe(true);
    // Group chat preserves [AuthorName]: ... in history
    const grp = (await client.createGroup({ name: 'Team', memberAgentIds: [botA.id, botB.id] })).agent;
    await client.sendPrompt({ agentId: grp.id, clientNonce: uuid(), prompt: 'Team sync' });
    await server.kernel.drainAgent(grp.id);
    const grpTail = (await client.getAgentTranscriptTail({ id: grp.id })).entries;
    expect(grpTail.some((e) => e.kind === 'send-message' && (e as { author?: { name?: string } }).author?.name === 'Planner')).toBe(true);

    // LLM suggestions + suggestions/complete
    const sugRes = await fetch(`${server.url}/local/suggestions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'main', locale: 'en' }),
    });
    expect(sugRes.status).toBe(200);
    const sugJson = (await sugRes.json()) as { aiSuggestions: string[] };
    expect(sugJson.aiSuggestions).toEqual(['Check the build logs', 'Run unit tests', 'Deploy to staging']);

    const cmpRes = await fetch(`${server.url}/local/suggestions/complete`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'main', text: 'Please run the suite', locale: 'en' }),
    });
    expect(cmpRes.status).toBe(200);
    expect(((await cmpRes.json()) as { completion: string }).completion).toBe(' and verify all tests pass.');
    void pass;
  });

  it('resolves Anthropic bare-origin URLs to /v1/messages and rejects 200 text/html SPA responses', async () => {
    expect(buildAnthropicMessagesUrl('https://cc.cosfoc.com')).toBe('https://cc.cosfoc.com/v1/messages');
    expect(buildAnthropicMessagesUrl('https://api.anthropic.com/')).toBe('https://api.anthropic.com/v1/messages');
    expect(buildAnthropicMessagesUrl('https://cc.cosfoc.com/v1')).toBe('https://cc.cosfoc.com/v1/messages');
    expect(buildAnthropicMessagesUrl('http://127.0.0.1:9999/anthropic')).toBe('http://127.0.0.1:9999/anthropic/messages');

    const htmlFetch: FetchLike = async () =>
      new Response('<!doctype html><html><body>SPA</body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    const provider = createAnthropicProvider(
      { id: 'prov-html', name: 'sub2api', apiFormat: 'anthropic', baseUrl: 'https://cc.cosfoc.com', apiKey: 'test' },
      htmlFetch,
    );
    await expect(async () => {
      for await (const _ of provider.stream({
        model: 'claude-haiku-5-5',
        messages: [{ role: 'user', content: 'hi' }],
      })) {
        // drain
      }
    }).rejects.toThrow(/HTML/i);
  });

  it('normalizes legacy autoReviewInstructions missing allow/block arrays without crashing box_exec or connector checks', async () => {
    const { server, userId } = await bootServer({ forceDemoLlm: true });
    server.db.db
      .prepare("INSERT OR REPLACE INTO host_settings (scope, settings_json, updated_at_ms) VALUES ('global', ?, ?)")
      .run(JSON.stringify({ autoReviewInstructions: { isEnabled: true }, localToolPermission: 'ask' }), Date.now());

    const normalized = server.db.getHostSettings(userId);
    expect(normalized.autoReviewInstructions).toEqual({
      isEnabled: true,
      allowInstructions: [],
      blockInstructions: [],
    });
    expect(() =>
      server.kernel.tools.checkAutoReview('main', userId, 'box_exec', { command: 'ls /data/agents' }),
    ).not.toThrow();
    const boxReview = server.kernel.tools.checkAutoReview('main', userId, 'box_exec', { command: 'ls /data/agents' });
    expect(boxReview.blocked).toBeFalsy();
    expect(boxReview.required).toBe(true);

    const permRes = server.connectors.resolveToolPermission({
      agentId: 'main',
      userId,
      toolName: 'WebSearch',
      args: { query: 'test' },
    });
    expect(permRes.decision).toBe('ask');
  });

  it('resolves UpdateTrackedTasks by task_key when passed as id and turns missing tasks into isError tool results instead of throwing', async () => {
    const { server, userId } = await bootServer({ forceDemoLlm: true });
    // Simulate legacy migrated row: id = "<agentId>:T-53", task_key = "T-53"
    server.db.db
      .prepare(
        `INSERT INTO agent_tasks (id, agent_id, task_key, title, status, notes, done, read, pinned, kind, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, 0, 1, 0, 'task', ?, ?)`,
      )
      .run('main:T-53', 'main', 'T-53', 'Kaggle MOSS Edit', 'in_progress', 'initial', Date.now(), Date.now());

    const okRes = await server.kernel.tools.execute('main', userId, 'UpdateTrackedTasks', {
      updates: [{ id: 'T-53', notes: 'updated by task_key via id field' }],
    });
    expect(okRes.isError).toBeFalsy();
    const after = server.db.listAgentTasks('main').find((t) => t.key === 'T-53');
    expect(after?.notes).toBe('updated by task_key via id field');

    const missRes = await server.kernel.tools.execute('main', userId, 'UpdateTrackedTasks', {
      updates: [{ id: 'T-NONEXISTENT', notes: 'should not throw' }],
    });
    expect(missRes.isError).toBe(true);
    expect(String((missRes.output as { error?: string }).error ?? '')).toContain('task not found');
  });
});

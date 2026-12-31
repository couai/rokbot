import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectorsManager } from '../src/connectors/manager.js';
import { registerPendingDeferredToolCommit } from '../src/kernel/chat-history.js';
import { createAnthropicProvider } from '../src/kernel/providers/anthropic.js';
import { computeSessionPromptCacheKey } from '../src/kernel/providers/canonical-json.js';
import { createOpenAiChatProvider } from '../src/kernel/providers/openai-chat.js';
import { createOpenAiResponsesProvider } from '../src/kernel/providers/openai-responses.js';
import type { FetchLike, StreamEvent } from '../src/kernel/providers/types.js';
import { runTurn } from '../src/kernel/turn-execution.js';
import { TurnGeneration } from '../src/kernel/turn-lifecycle.js';
import type { TurnOptions } from '../src/kernel/turn-options.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { AttachmentService } from '../src/server/attachments.js';
import { HostDatabase } from '../src/storage/db.js';
import { extractPptxText } from '../src/util/doc-extract.js';
import { HttpError } from '../src/util/http.js';
import { sha256Hex } from '../src/util/ids.js';
import * as vaultCrypto from '../src/util/vault-crypto.js';
import { buildZipBuffer } from '../src/util/zip.js';

const PNG_1X1_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const PNG_1X1 = Buffer.from(PNG_1X1_BASE64, 'base64');

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

async function drainEvents(stream: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const ev of stream) out.push(ev);
  return out;
}

function makeTempDb(agentId = 'main') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w41-'));
  const db = new HostDatabase(dir);
  const now = Date.now();
  db.insertUser({
    id: 'u-admin',
    username: 'admin',
    displayName: 'Admin',
    role: 'admin',
    passwordHash: 'hash-admin',
    avatarDataUrl: null,
    createdAtMs: now,
    updatedAtMs: now,
  });
  db.insertUser({
    id: 'u-member',
    username: 'member',
    displayName: 'Member',
    role: 'member',
    passwordHash: 'hash-member',
    avatarDataUrl: null,
    createdAtMs: now,
    updatedAtMs: now,
  });
  db.insertAgent({
    id: agentId,
    ownerUserId: 'u-admin',
    name: 'Main',
    title: '',
    description: '',
    instructions: '',
    role: 'assistant',
    avatarPath: null,
    avatarVersion: 1,
    avatarShape: 'circle',
    avatarColor: '#3B82F6',
    avatarStyle: 'orb',
    isActive: true,
    isRunning: false,
    isComposingMessage: false,
    hasUnread: false,
    unreadCount: 0,
    lastViewedAtMs: now,
    lastActivityAtMs: now,
    awaitingUserResponse: null,
    activeProgress: null,
    notificationsEnabled: true,
    notifyOnUpdatesEnabled: true,
    isHiddenFromSidebar: false,
    origin: 'user',
    isGroup: false,
    voice: {},
    createdAtMs: now,
    updatedAtMs: now,
  });
  cleanups.push(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, db };
}

describe('Wave 41 P2 batched cleanup', () => {
  it('1a. openai-chat omits session-id when req.promptCache === false', async () => {
    const capturedHeaders: Array<Record<string, string>> = [];
    const capturedBodies: Array<Record<string, unknown>> = [];
    const mockFetch: FetchLike = async (_url, init) => {
      const hdrs: Record<string, string> = {};
      for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>)) {
        hdrs[k.toLowerCase()] = v;
      }
      capturedHeaders.push(hdrs);
      capturedBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return new Response(
        'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    };

    const configs = [
      { id: 'std', name: 'Std', apiFormat: 'openai' as const, baseUrl: 'https://relay.example.com/v1', apiKey: 'sk-1' },
      {
        id: 'copilot',
        name: 'Copilot',
        apiFormat: 'openai' as const,
        baseUrl: 'https://api.githubcopilot.com',
        apiKey: 'tid=1',
        authMode: 'oauth' as const,
        oauthProviderId: 'github-copilot',
      },
      {
        id: 'qwen',
        name: 'Qwen',
        apiFormat: 'openai' as const,
        baseUrl: 'https://portal.qwen.ai/v1',
        apiKey: 'qw-1',
        authMode: 'oauth' as const,
        oauthProviderId: 'qwen-portal',
      },
    ];

    for (const cfg of configs) {
      const prov = createOpenAiChatProvider(cfg, mockFetch);
      await drainEvents(
        prov.stream({
          model: 'gpt-5',
          promptCache: false,
          metadata: { agentId: 'bot-1', tenantKey: 'tenant-1' },
          messages: [
            { role: 'system', content: 'S'.repeat(600) },
            { role: 'user', content: 'hello' },
          ],
        }),
      );
      const hdrs = capturedHeaders.at(-1)!;
      const body = capturedBodies.at(-1)!;
      expect(hdrs['session-id']).toBeUndefined();
      expect(hdrs['x-interaction-id']).toBeUndefined();
      expect(body.prompt_cache_key).toBeUndefined();
    }
  });

  it('1b. openai-chat and openai-responses align firstUser fallback key hashing when agentId is absent', async () => {
    const chatCaptured: Array<{ headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const respCaptured: Array<{ headers: Record<string, string>; body: Record<string, unknown> }> = [];

    const makeCaptureFetch = (
      out: Array<{ headers: Record<string, string>; body: Record<string, unknown> }>,
      sse: string,
    ): FetchLike => {
      return async (_url, init) => {
        const hdrs: Record<string, string> = {};
        for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>)) {
          hdrs[k.toLowerCase()] = v;
        }
        out.push({
          headers: hdrs,
          body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
        });
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      };
    };

    const chatProv = createOpenAiChatProvider(
      { id: 'c', name: 'C', apiFormat: 'openai', baseUrl: 'https://relay.example.com/v1', apiKey: 'sk-1' },
      makeCaptureFetch(chatCaptured, 'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'),
    );
    const respProv = createOpenAiResponsesProvider(
      { id: 'r', name: 'R', apiFormat: 'openai-responses', baseUrl: 'https://relay.example.com/v1', apiKey: 'sk-1' },
      makeCaptureFetch(respCaptured, 'event: response.completed\ndata: {"type":"response.completed","response":{"output":[],"usage":{"input_tokens":5,"output_tokens":1}}}\n\n'),
    );

    const staticSys = 'Static system prompt '.repeat(35);
    const expectedPlainKey = computeSessionPromptCacheKey('gpt-5', staticSys, 'Hello fallback', undefined);

    // 1. Plain text user message with volatileTail present and no agentId
    await drainEvents(
      chatProv.stream({
        model: 'gpt-5',
        promptCache: true,
        messages: [
          { role: 'system', content: staticSys },
          { role: 'system', content: 'Volatile timestamp A', volatileTail: true },
          { role: 'user', content: 'Hello fallback' },
        ],
      }),
    );
    await drainEvents(
      respProv.stream({
        model: 'gpt-5',
        promptCache: true,
        messages: [
          { role: 'system', content: staticSys },
          { role: 'system', content: 'Volatile timestamp B', volatileTail: true },
          { role: 'user', content: 'Hello fallback' },
        ],
      }),
    );
    expect(chatCaptured[0]!.body.prompt_cache_key).toBe(expectedPlainKey);
    expect(respCaptured[0]!.body.prompt_cache_key).toBe(expectedPlainKey);
    expect(chatCaptured[0]!.headers['session-id']).toBe(expectedPlainKey);
    expect(respCaptured[0]!.headers['session-id']).toBe(expectedPlainKey);

    // 2. Multimodal first user message hashes image payload consistently across both providers
    const otherPngBase64 = Buffer.from('other-image-bytes').toString('base64');
    await drainEvents(
      chatProv.stream({
        model: 'gpt-5',
        promptCache: true,
        messages: [
          { role: 'system', content: staticSys },
          { role: 'user', content: '', images: [{ mimeType: 'image/png', base64: PNG_1X1_BASE64 }] },
        ],
      }),
    );
    await drainEvents(
      respProv.stream({
        model: 'gpt-5',
        promptCache: true,
        messages: [
          { role: 'system', content: staticSys },
          { role: 'user', content: '', images: [{ mimeType: 'image/png', base64: PNG_1X1_BASE64 }] },
        ],
      }),
    );
    await drainEvents(
      respProv.stream({
        model: 'gpt-5',
        promptCache: true,
        messages: [
          { role: 'system', content: staticSys },
          { role: 'user', content: '', images: [{ mimeType: 'image/png', base64: otherPngBase64 }] },
        ],
      }),
    );
    expect(chatCaptured[1]!.body.prompt_cache_key).toBeTruthy();
    expect(chatCaptured[1]!.body.prompt_cache_key).toBe(respCaptured[1]!.body.prompt_cache_key);
    expect(respCaptured[2]!.body.prompt_cache_key).not.toBe(respCaptured[1]!.body.prompt_cache_key);
  });

  it('1c. OpenAiResponsesDecoder skips onToolCallStart when item.name fails isValidFunctionName (matching AnthropicDecoder)', async () => {
    for (const invalidName of ['', 'x'.repeat(129)]) {
      const respStarted: Array<string | undefined> = [];
      const anthStarted: Array<string | undefined> = [];

      const respBadProv = createOpenAiResponsesProvider(
        { id: 'r-bad', name: 'R', apiFormat: 'openai-responses', baseUrl: 'https://relay.example.com/v1', apiKey: 'sk-1' },
        async () =>
          new Response(
            [
              `event: response.output_item.added\ndata: ${JSON.stringify({
                type: 'response.output_item.added',
                output_index: 0,
                item: { id: 'fc_1', type: 'function_call', call_id: 'c1', name: invalidName, arguments: '' },
              })}\n\n`,
              `event: response.output_item.done\ndata: ${JSON.stringify({
                type: 'response.output_item.done',
                output_index: 0,
                item: { id: 'fc_1', type: 'function_call', call_id: 'c1', name: invalidName, arguments: '{}' },
              })}\n\n`,
            ].join(''),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          ),
      );
      const anthBadProv = createAnthropicProvider(
        { id: 'a-bad', name: 'A', apiFormat: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'sk-ant' },
        async () =>
          new Response(
            [
              `event: content_block_start\ndata: ${JSON.stringify({
                type: 'content_block_start',
                index: 0,
                content_block: { type: 'tool_use', id: 'tu_1', name: invalidName, input: {} },
              })}\n\n`,
              'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
            ].join(''),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          ),
      );

      await expect(
        drainEvents(
          respBadProv.stream({
            model: 'gpt-5',
            messages: [{ role: 'user', content: 'hi' }],
            onToolCallStart: (name) => respStarted.push(name),
          }),
        ),
      ).rejects.toThrow(/invalid function name/i);

      await expect(
        drainEvents(
          anthBadProv.stream({
            model: 'claude-sonnet-4-6',
            messages: [{ role: 'user', content: 'hi' }],
            onToolCallStart: (name) => anthStarted.push(name),
          }),
        ),
      ).rejects.toThrow(/invalid function name/i);

      expect(respStarted).toEqual([]);
      expect(anthStarted).toEqual([]);
    }

    // Valid name still fires onToolCallStart
    const respValidStarted: Array<string | undefined> = [];
    const respOkProv = createOpenAiResponsesProvider(
      { id: 'r-ok', name: 'R', apiFormat: 'openai-responses', baseUrl: 'https://relay.example.com/v1', apiKey: 'sk-1' },
      async () =>
        new Response(
          [
            'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"id":"fc_1","type":"function_call","call_id":"c1","name":"read_file","arguments":""}}\n\n',
            'event: response.output_item.done\ndata: {"type":"response.output_item.done","output_index":0,"item":{"id":"fc_1","type":"function_call","call_id":"c1","name":"read_file","arguments":"{}"}}\n\n',
            'event: response.completed\ndata: {"type":"response.completed","response":{"output":[],"usage":{"input_tokens":5,"output_tokens":2}}}\n\n',
          ].join(''),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        ),
    );
    await drainEvents(
      respOkProv.stream({
        model: 'gpt-5',
        messages: [{ role: 'user', content: 'hi' }],
        onToolCallStart: (name) => respValidStarted.push(name),
      }),
    );
    expect(respValidStarted).toEqual(['read_file']);
  });

  it('2. turn-execution skips committing stagedActivatedTools when a silent automation turn ends with status !== completed', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w41-turn-'));
    const server: HostServer = createHostServer({ dataDir: dir, port: 0, forceDemoLlm: true });
    cleanups.push(async () => {
      await server.stop().catch(() => {});
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    const agent = server.db.getAgentRecord('main')!;

    const activateSpy = vi.spyOn(server.kernel.history, 'activateDeferredTools');
    const deps = {
      db: server.db,
      bus: server.bus,
      router: { resolveCandidates: () => [] },
      turns: { queued: () => 0 },
      pendingWorkLedger: {
        shuttingDown: false,
        requestIdFor: () => undefined,
        beginTurn: () => 'pwk-w41',
        endTurn: () => {},
      },
      onboardingInFlight: new Set<string>(),
      groupTurns: { runGroupSpeakers: async () => ({ input: 0, output: 0 }) },
      results: { hasActiveEntry: () => true },
      lastObservedContext: new Map(),
      compactor: { shouldCompact: () => false, compactIfNeededAsync: async () => ({ compacted: false }) },
      memoryExtractor: { flushBeforeCompaction: async () => {} },
      summaries: { streamSummaryText: async () => '' },
      runBotLoop: async (
        _conv: unknown,
        _speaker: unknown,
        _userId: string,
        _reqId: string,
        _turn: TurnGeneration,
        _isGroup: boolean,
        _regen: string | undefined,
        turnOpts?: TurnOptions,
      ) => {
        if (turnOpts?.turnOutcome) {
          registerPendingDeferredToolCommit(turnOpts.turnOutcome, () => {
            server.kernel.history.activateDeferredTools(agent.id, ['box_write_file']);
          });
        }
        throw new Error('upstream 503 failure');
      },
      isAgentAlive: (id: string) => Boolean(server.db.getAgentRecord(id)),
      isAgentGoneForeignKeyError: () => false,
      syncActiveProgress: () => null,
      emitWebhookEvent: () => {},
      inspectContext: () => ({ usedTokens: 0 }),
      isDemoLlmMode: () => true,
      buildWarmCompactionPrefix: () => undefined,
      invalidateSentPrefixState: () => {},
    } as unknown as Parameters<typeof runTurn>[0];

    const turn = new TurnGeneration(() => {});
    turn.start();
    await runTurn(deps, turn, agent.id, admin.id, 'silent check', undefined, {
      role: 'automation',
      hiddenPrompt: true,
    });

    expect(activateSpy).not.toHaveBeenCalled();
    expect(server.kernel.history.getEffectiveActivatedTools(agent.id).has('box_write_file')).toBe(false);

    const ended = server.db
      .getActiveTranscriptAfterSeq(agent.id, 0, 50)
      .filter((e) => e.kind === 'turn-ended')
      .at(-1) as { status?: string; contextExcluded?: boolean } | undefined;
    expect(ended?.status).toBe('error');
    expect(ended?.contextExcluded).toBeUndefined();
  });

  it('3. attachments sync readText/readImageDataUrl enforce O_NOFOLLOW + fstat and unlink stale staging files on corrupted metadata', async () => {
    const { dir, db } = makeTempDb('main');
    const svc = new AttachmentService(db);
    const attDir = path.join(db.agentsDir, 'main', 'attachments');
    fs.mkdirSync(attDir, { recursive: true });

    const realTxt = path.join(attDir, 'real.txt');
    fs.writeFileSync(realTxt, 'hello-sync-nofollow', 'utf8');
    const realPng = path.join(attDir, 'real.png');
    fs.writeFileSync(realPng, PNG_1X1);

    const linkTxt = path.join(attDir, 'sym.txt');
    fs.symlinkSync(realTxt, linkTxt);
    const linkPng = path.join(attDir, 'sym.png');
    fs.symlinkSync(realPng, linkPng);

    // Direct symlink rejection in sync readText / readImageDataUrl
    expect(() => svc.readText('main', linkTxt)).toThrowError(HttpError);
    expect(() => svc.readImageDataUrl(linkPng, true, 'main')).toThrowError(HttpError);

    // Even if resolveSafeAgentPath is bypassed (TOCTOU simulation), O_NOFOLLOW rejects openSync
    const resolveSpy = vi.spyOn(svc, 'resolveSafeAgentPath');
    resolveSpy.mockReturnValueOnce(linkTxt);
    expect(() => svc.readText('main', realTxt)).toThrowError(HttpError);
    resolveSpy.mockReturnValueOnce(linkPng);
    expect(() => svc.readImageDataUrl(realPng, true, 'main')).toThrowError(HttpError);
    resolveSpy.mockRestore();

    // fstatSync on opened fd validates non-regular files & size bounds
    const fstatSpy = vi.spyOn(fs, 'fstatSync');
    expect(svc.readText('main', realTxt).text).toBe('hello-sync-nofollow');
    expect(svc.readImageDataUrl(realPng, true, 'main').dataUrl).toContain('data:image/png;base64,');
    expect(fstatSpy).toHaveBeenCalledTimes(2);
    fstatSpy.mockRestore();

    // Corrupted upload metadata (both structural corruption and field mismatch) unlinks stale .part & .meta.json
    const stagingRoot = path.join(path.dirname(db.agentsDir), '.uploads');
    fs.mkdirSync(stagingRoot, { recursive: true });

    const seedCorruptPair = (uploadId: string, metaJson: string) => {
      const stem = sha256Hex(Buffer.from(`u-admin:main:${uploadId}`, 'utf8'));
      const metaPath = path.join(stagingRoot, `${stem}.meta.json`);
      const partPath = path.join(stagingRoot, `${stem}.part`);
      fs.writeFileSync(metaPath, metaJson);
      fs.writeFileSync(partPath, 'stale-part-bytes');
      return { metaPath, partPath };
    };

    const syncCorrupt = seedCorruptPair(
      'sync-corrupt-ranges',
      JSON.stringify({ userId: 'u-admin', agentId: 'main', filename: 'a.txt', totalSize: 10, ranges: 'broken' }),
    );
    expect(() =>
      svc.uploadChunkBuffer({
        agentId: 'main',
        userId: 'u-admin',
        uploadId: 'sync-corrupt-ranges',
        filename: 'a.txt',
        offset: 0,
        totalSize: 10,
        chunk: Buffer.from('0123456789'),
      }),
    ).toThrowError(HttpError);
    expect(fs.existsSync(syncCorrupt.metaPath)).toBe(false);
    expect(fs.existsSync(syncCorrupt.partPath)).toBe(false);

    // Retry with same uploadId succeeds after stale staging files were unlinked
    const syncRecovered = svc.uploadChunkBuffer({
      agentId: 'main',
      userId: 'u-admin',
      uploadId: 'sync-corrupt-ranges',
      filename: 'a.txt',
      offset: 0,
      totalSize: 10,
      chunk: Buffer.from('0123456789'),
    });
    expect(syncRecovered.committedPath).toBeTruthy();

    const asyncMismatch = seedCorruptPair(
      'async-mismatch',
      JSON.stringify({ userId: 'u-admin', agentId: 'main', filename: 'other.txt', totalSize: 10, ranges: [] }),
    );
    await expect(
      svc.uploadChunkBufferAsync({
        agentId: 'main',
        userId: 'u-admin',
        uploadId: 'async-mismatch',
        filename: 'b.txt',
        offset: 0,
        totalSize: 10,
        chunk: Buffer.from('abcdefghij'),
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect(fs.existsSync(asyncMismatch.metaPath)).toBe(false);
    expect(fs.existsSync(asyncMismatch.partPath)).toBe(false);

    const outsideCheck = path.join(dir, 'keep.txt');
    fs.writeFileSync(outsideCheck, 'ok');
    expect(fs.existsSync(outsideCheck)).toBe(true);
  });

  it('4. doc-extract memoizes shared notesSlide*.xml buffers/text within extractPptxTextWithMeta', () => {
    const relsShared =
      '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/>' +
      '</Relationships>';
    const makeSlide = (label: string) =>
      `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${label}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`;
    const sharedNotes =
      '<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Shared presenter note</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>';

    const pptxBuf = buildZipBuffer(
      [
        { name: 'ppt/slides/slide1.xml', data: Buffer.from(makeSlide('Slide One'), 'utf8') },
        { name: 'ppt/slides/slide2.xml', data: Buffer.from(makeSlide('Slide Two'), 'utf8') },
        { name: 'ppt/slides/slide3.xml', data: Buffer.from(makeSlide('Slide Three'), 'utf8') },
        { name: 'ppt/slides/_rels/slide1.xml.rels', data: Buffer.from(relsShared, 'utf8') },
        { name: 'ppt/slides/_rels/slide2.xml.rels', data: Buffer.from(relsShared, 'utf8') },
        { name: 'ppt/slides/_rels/slide3.xml.rels', data: Buffer.from(relsShared, 'utf8') },
        { name: 'ppt/notesSlides/notesSlide1.xml', data: Buffer.from(sharedNotes, 'utf8') },
      ],
      { compress: true },
    );

    const inflateSpy = vi.spyOn(zlib, 'inflateRawSync');
    const extracted = extractPptxText(pptxBuf);

    // 3 slides + 3 rels + 1 shared notesSlide1.xml = 7 total inflates (NOT 9)
    expect(inflateSpy).toHaveBeenCalledTimes(7);
    expect(extracted).toContain('Slide One');
    expect(extracted).toContain('Slide Two');
    expect(extracted).toContain('Slide Three');
    expect(extracted.match(/Shared presenter note/g)).toHaveLength(3);
  });

  it('5. connectors/manager listInstalled & listInstalledForUser avoid per-connector queries & AES-GCM decryption while preserving hasAuthCredentials', () => {
    const { db } = makeTempDb('main');
    const mgr = new ConnectorsManager(db);
    cleanups.push(() => mgr.close());

    mgr.installConnector({
      id: 'conn-auth',
      name: 'Auth MCP',
      kind: 'mcp-http',
      url: 'https://auth-mcp.example/mcp',
      auth: { bearerToken: 'secret-bearer' },
      ownerUserId: null,
      sharedWithMembers: true,
    });
    mgr.installConnector({
      id: 'conn-hdrs',
      name: 'Headers MCP',
      kind: 'mcp-http',
      url: 'https://hdr-mcp.example/mcp',
      headers: { 'X-Api-Key': 'secret-hdr' },
      ownerUserId: null,
      sharedWithMembers: false,
    });
    mgr.installConnector({
      id: 'conn-empty',
      name: 'Empty MCP',
      kind: 'mcp-http',
      url: 'https://empty-mcp.example/mcp',
      ownerUserId: null,
      sharedWithMembers: true,
    });
    mgr.installConnector({
      id: 'conn-oauth-shared',
      name: 'Shared OAuth',
      kind: 'oauth',
      ownerUserId: null,
      sharedWithMembers: true,
    });
    const adminAcct = mgr.addAccount('conn-oauth-shared', {
      label: 'Admin Acct',
      accessToken: 'admin-tok',
      ownerUserId: null,
    });
    const memberAcct = mgr.addAccount('conn-oauth-shared', {
      label: 'Member Acct',
      accessToken: 'member-tok',
      ownerUserId: 'u-member',
    });

    const decryptSpy = vi.spyOn(vaultCrypto, 'decryptVaultSecret');
    const listAcctsSpy = vi.spyOn(mgr, 'listAccounts');
    const listAcctsUserSpy = vi.spyOn(mgr, 'listAccountsForUser');
    const prepareSpy = vi.spyOn(db.db, 'prepare');

    const all = mgr.listInstalled();
    expect(decryptSpy).not.toHaveBeenCalled();
    expect(listAcctsSpy).not.toHaveBeenCalled();
    expect(listAcctsUserSpy).not.toHaveBeenCalled();
    // 1 query on connectors + 1 batched query on connector_accounts
    const acctQueriesAll = prepareSpy.mock.calls.filter(([sql]) => String(sql).includes('connector_accounts'));
    expect(acctQueriesAll).toHaveLength(1);

    const byId = new Map(all.map((c) => [c.id, c]));
    expect(byId.get('conn-auth')?.hasAuthCredentials).toBe(true);
    expect(byId.get('conn-hdrs')?.hasAuthCredentials).toBe(true);
    expect(byId.get('conn-empty')?.hasAuthCredentials).toBe(false);
    expect(byId.get('conn-oauth-shared')?.hasAuthCredentials).toBe(true);
    expect(byId.get('conn-oauth-shared')?.accounts.map((a) => a.id)).toEqual([adminAcct.id, memberAcct.id]);
    expect(byId.get('conn-oauth-shared')?.activeAccountId).toBe(adminAcct.id);

    prepareSpy.mockClear();
    const memberVisible = mgr.listInstalledForUser('u-member', 'member');
    expect(decryptSpy).not.toHaveBeenCalled();
    expect(listAcctsSpy).not.toHaveBeenCalled();
    expect(listAcctsUserSpy).not.toHaveBeenCalled();
    const acctQueriesMember = prepareSpy.mock.calls.filter(([sql]) => String(sql).includes('connector_accounts'));
    expect(acctQueriesMember).toHaveLength(1);

    const memberById = new Map(memberVisible.map((c) => [c.id, c]));
    // Member viewing shared host connectors must NOT see host auth_json as hasAuthCredentials
    expect(memberById.get('conn-auth')?.hasAuthCredentials).toBe(false);
    expect(memberById.get('conn-empty')?.hasAuthCredentials).toBe(false);
    expect(memberById.has('conn-hdrs')).toBe(false);
    expect(memberById.get('conn-oauth-shared')?.hasAuthCredentials).toBe(true);
    expect(memberById.get('conn-oauth-shared')?.accounts.map((a) => a.id)).toEqual([memberAcct.id]);
    expect(memberById.get('conn-oauth-shared')?.activeAccountId).toBe(memberAcct.id);
  });
});

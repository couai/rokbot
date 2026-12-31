import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deferContextImages } from '../src/kernel/engine/image-context.js';
import type { ChatMessage } from '../src/kernel/providers/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const PNG_1X1_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const JPEG_1X1_BASE64 =
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';

function isAttachmentPathArg(p: unknown, attDir: string): boolean {
  return typeof p === 'string' && path.resolve(p).startsWith(path.resolve(attDir));
}

function spySyncFsForDir(attDir: string) {
  const statSpy = vi.spyOn(fs, 'statSync');
  const existsSpy = vi.spyOn(fs, 'existsSync');
  const realpathSpy = vi.spyOn(fs, 'realpathSync');
  const openSpy = vi.spyOn(fs, 'openSync');
  const readSpy = vi.spyOn(fs, 'readSync');
  const readFileSpy = vi.spyOn(fs, 'readFileSync');

  const attachmentCalls = () => ({
    statSync: statSpy.mock.calls.filter(([p]) => isAttachmentPathArg(p, attDir)),
    existsSync: existsSpy.mock.calls.filter(([p]) => isAttachmentPathArg(p, attDir)),
    realpathSync: realpathSpy.mock.calls.filter(([p]) => isAttachmentPathArg(p, attDir)),
    openSync: openSpy.mock.calls.filter(([p]) => isAttachmentPathArg(p, attDir)),
    readSync: readSpy.mock.calls.length,
    readFileSync: readFileSpy.mock.calls.filter(([p]) => isAttachmentPathArg(p, attDir)),
  });

  const reset = () => {
    statSpy.mockClear();
    existsSpy.mockClear();
    realpathSpy.mockClear();
    openSpy.mockClear();
    readSpy.mockClear();
    readFileSpy.mockClear();
  };

  return { attachmentCalls, reset };
}

describe('Wave 28E: History Attachment Async Pre-Resolve & PlanRequestContext Image Hotpath', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function setupServer() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w28e-'));
    const server: HostServer = createHostServer({ dataDir: dir, port: 0, forceDemoLlm: true });
    const user = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await server.start(false);
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const attDir = path.join(server.db.agentsDir, 'main', 'attachments');
    fs.mkdirSync(attDir, { recursive: true });
    return { server, userId: user.id, attDir };
  }

  it('prewarms older non-tail .txt/.pdf/image attachments so buildChatHistory in runBotLoop and direct calls trigger zero sync FS I/O', async () => {
    const { server, userId, attDir } = await setupServer();
    const conv = server.db.getAgentRecord('main')!;

    const oldTxt = server.attachments.uploadSingle(
      'main',
      userId,
      'older-notes.txt',
      Buffer.from('OLDER_HISTORY_TXT_PAYLOAD', 'utf8').toString('base64'),
    );
    const oldPdf = server.attachments.uploadSingle(
      'main',
      userId,
      'older-magic.bin',
      Buffer.from(
        '%PDF-1.4\n1 0 obj << /Length 25 >> stream\nBT (OLDER_HISTORY_PDF) Tj ET\nendstream\n%%EOF\n',
        'latin1',
      ).toString('base64'),
    );
    const oldImg = server.attachments.uploadSingle('main', userId, 'older-pic.png', PNG_1X1_BASE64);
    const tailTxt = server.attachments.uploadSingle(
      'main',
      userId,
      'tail-notes.txt',
      Buffer.from('TAIL_TXT_PAYLOAD', 'utf8').toString('base64'),
    );

    const now = Date.now();
    server.db.appendTranscriptEntry('main', {
      kind: 'user-attachment',
      id: 'att-old-1',
      file_path: oldTxt.path,
      file_name: 'older-notes.txt',
      mimeType: 'text/plain',
      sizeBytes: Buffer.byteLength('OLDER_HISTORY_TXT_PAYLOAD', 'utf8'),
      batchId: 'b-old',
      timestampMs: now - 100_000,
    } as never);
    server.db.appendTranscriptEntry('main', {
      kind: 'user-attachment',
      id: 'att-old-2',
      file_path: oldPdf.path,
      file_name: 'older-magic.bin',
      batchId: 'b-old',
      timestampMs: now - 99_000,
    } as never);
    server.db.appendTranscriptEntry('main', {
      kind: 'user-attachment',
      id: 'att-old-3',
      file_path: oldImg.path,
      file_name: 'older-pic.png',
      mimeType: 'image/png',
      batchId: 'b-old',
      timestampMs: now - 98_000,
    } as never);
    server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'msg-old-user',
      role: 'user',
      content: 'Earlier turn with txt, pdf, and image',
      batchId: 'b-old',
      timestampMs: now - 97_000,
    } as never);
    server.db.appendTranscriptEntry('main', {
      kind: 'send-message',
      id: 'msg-old-bot',
      requestId: 'req-old',
      message: { type: 'text', content: 'Acknowledged earlier turn.' },
      timestampMs: now - 96_000,
    } as never);

    // Push the older attachments well past getTranscriptTail(..., 20)
    for (let i = 0; i < 24; i++) {
      server.db.appendTranscriptEntry('main', {
        kind: 'message',
        id: `filler-u-${i}`,
        role: 'user',
        content: `Filler question ${i}`,
        timestampMs: now - 90_000 + i * 1000,
      } as never);
      server.db.appendTranscriptEntry('main', {
        kind: 'send-message',
        id: `filler-a-${i}`,
        requestId: `req-filler-${i}`,
        message: { type: 'text', content: `Filler answer ${i}` },
        timestampMs: now - 89_500 + i * 1000,
      } as never);
    }

    const tailAtt = server.db.appendTranscriptEntry('main', {
      kind: 'user-attachment',
      id: 'att-tail-1',
      file_path: tailTxt.path,
      file_name: 'tail-notes.txt',
      mimeType: 'text/plain',
      batchId: 'b-tail',
      timestampMs: now - 500,
    } as never);
    const tailUser = server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'msg-tail-user',
      role: 'user',
      content: 'Latest turn question',
      batchId: 'b-tail',
      timestampMs: now - 400,
    } as never);
    expect(tailAtt.seq).toBeLessThan(tailUser.seq!);

    const kernel = server.kernel as unknown as {
      turns: {
        enqueue: (
          agentId: string,
          fn: (turn: unknown) => Promise<unknown>,
          onDone: () => void,
        ) => Promise<unknown>;
      };
      runBotLoop: (
        conversation: typeof conv,
        speaker: typeof conv,
        userId: string,
        requestId: string,
        turn: unknown,
        isGroup: boolean,
      ) => Promise<unknown>;
      buildChatHistory: (
        conversationAgentId: string,
        speaker: typeof conv,
        opts?: Record<string, unknown>,
      ) => ChatMessage[];
      turnAttachments: {
        prewarmTranscriptAttachments: (id: string, entries: unknown[]) => Promise<void>;
      };
    };

    const fsSpy = spySyncFsForDir(attDir);
    const resolveSyncSpy = vi.spyOn(server.attachments, 'resolveAttachmentFile');
    const readTextSyncSpy = vi.spyOn(server.attachments, 'readText');
    const readImgSyncSpy = vi.spyOn(server.attachments, 'readImageDataUrl');

    // Measure strictly inside buildChatHistory during runBotLoop
    const origBuildChatHistory = kernel.buildChatHistory.bind(kernel);
    let capturedLoopMsgs: ChatMessage[] = [];
    let syncDuringBuild: ReturnType<typeof fsSpy.attachmentCalls> | null = null;
    let attSyncCountsDuringBuild: { resolve: number; text: number; img: number } | null = null;

    vi.spyOn(kernel as never, 'buildChatHistory' as never).mockImplementation(((...args: unknown[]) => {
      fsSpy.reset();
      resolveSyncSpy.mockClear();
      readTextSyncSpy.mockClear();
      readImgSyncSpy.mockClear();
      const built = origBuildChatHistory(args[0] as string, args[1] as typeof conv, args[2] as Record<string, unknown>);
      syncDuringBuild = fsSpy.attachmentCalls();
      attSyncCountsDuringBuild = {
        resolve: resolveSyncSpy.mock.calls.length,
        text: readTextSyncSpy.mock.calls.length,
        img: readImgSyncSpy.mock.calls.length,
      };
      capturedLoopMsgs = built;
      return built;
    }) as never);

    await kernel.turns.enqueue(
      'main',
      (turn) => kernel.runBotLoop(conv, conv, userId, 'req-w28e-loop', turn, false),
      () => {},
    );

    expect(syncDuringBuild).toMatchObject({
      existsSync: [],
      realpathSync: [],
      openSync: [],
      readSync: 0,
      readFileSync: [],
    });
    expect(attSyncCountsDuringBuild).toEqual({ resolve: 0, text: 0, img: 0 });

    const allText = capturedLoopMsgs.map((m) => m.content).join('\n');
    expect(allText).toContain('OLDER_HISTORY_TXT_PAYLOAD');
    expect(allText).toContain('OLDER_HISTORY_PDF');
    expect(allText).toContain('older-pic.png');
    expect(allText).toContain('TAIL_TXT_PAYLOAD');

    // Also verify direct prewarmTranscriptAttachments + non-deferred buildChatHistory has zero sync FS I/O
    server.kernel.resetAgentRuntime('main');
    const allEntries = server.db.getActiveTranscriptAfterSeq('main', 0, 500);
    await kernel.turnAttachments.prewarmTranscriptAttachments('main', allEntries);

    fsSpy.reset();
    resolveSyncSpy.mockClear();
    readTextSyncSpy.mockClear();
    readImgSyncSpy.mockClear();

    const directMsgs = origBuildChatHistory('main', conv, {
      userId,
      deferImageReads: false,
      includeUserTimestamps: true,
      pinSystemBaseline: true,
    });

    expect(fsSpy.attachmentCalls()).toMatchObject({
      existsSync: [],
      realpathSync: [],
      openSync: [],
      readSync: 0,
      readFileSync: [],
    });
    expect(resolveSyncSpy).not.toHaveBeenCalled();
    expect(readTextSyncSpy).not.toHaveBeenCalled();
    expect(readImgSyncSpy).not.toHaveBeenCalled();
    expect(directMsgs.map((m) => m.content).join('\n')).toContain('OLDER_HISTORY_TXT_PAYLOAD');
  });

  it('slices cached text excerpts by UTF-8 byte budget without sync FS fallback when history exceeds 32 KiB', async () => {
    const { server, userId, attDir } = await setupServer();
    const conv = server.db.getAgentRecord('main')!;

    const firstPayload = 'A'.repeat(28 * 1024);
    const secondPayload = '你好世界'.repeat(8 * 1024);
    const firstAtt = server.attachments.uploadSingle(
      'main',
      userId,
      'first-28k.txt',
      Buffer.from(firstPayload, 'utf8').toString('base64'),
    );
    const secondAtt = server.attachments.uploadSingle(
      'main',
      userId,
      'second-cjk.txt',
      Buffer.from(secondPayload, 'utf8').toString('base64'),
    );

    const now = Date.now();
    server.db.appendTranscriptEntry('main', {
      kind: 'user-attachment',
      id: 'att-s1',
      file_path: firstAtt.path,
      file_name: 'first-28k.txt',
      mimeType: 'text/plain',
      timestampMs: now - 3000,
    } as never);
    server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'msg-s1',
      role: 'user',
      content: 'First large txt',
      timestampMs: now - 2500,
    } as never);
    server.db.appendTranscriptEntry('main', {
      kind: 'send-message',
      id: 'ans-s1',
      requestId: 'req-s1',
      message: { type: 'text', content: 'ok' },
      timestampMs: now - 2000,
    } as never);
    server.db.appendTranscriptEntry('main', {
      kind: 'user-attachment',
      id: 'att-s2',
      file_path: secondAtt.path,
      file_name: 'second-cjk.txt',
      mimeType: 'text/plain',
      timestampMs: now - 1000,
    } as never);
    server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'msg-s2',
      role: 'user',
      content: 'Second large txt',
      timestampMs: now - 500,
    } as never);

    const kernel = server.kernel as unknown as {
      buildChatHistory: (id: string, speaker: typeof conv, opts?: Record<string, unknown>) => ChatMessage[];
      turnAttachments: { prewarmTranscriptAttachments: (id: string, entries: unknown[]) => Promise<void> };
    };

    const entries = server.db.getActiveTranscriptAfterSeq('main', 0, 100);
    await kernel.turnAttachments.prewarmTranscriptAttachments('main', entries);

    const fsSpy = spySyncFsForDir(attDir);
    const readTextSpy = vi.spyOn(server.attachments, 'readText');
    const warmedMsgs = kernel.buildChatHistory('main', conv, { userId, deferImageReads: true });

    expect(fsSpy.attachmentCalls()).toMatchObject({
      existsSync: [],
      realpathSync: [],
      openSync: [],
      readSync: 0,
      readFileSync: [],
    });
    expect(readTextSpy).not.toHaveBeenCalled();

    // Compare against an uncached cold build for byte-identical prompt output
    server.kernel.resetAgentRuntime('main');
    const coldMsgs = kernel.buildChatHistory('main', conv, { userId, deferImageReads: true });
    expect(warmedMsgs.map((m) => m.content)).toEqual(coldMsgs.map((m) => m.content));
  });

  it('planRequestContext across steps 0, 1, 2 avoids re-calling readImageDataUrlAsync on warmed PNG/JPEG/HEIC prefix images and avoids sync readImageDataUrl / readFileSync', async () => {
    const { server, userId, attDir } = await setupServer();

    const upPng = server.attachments.uploadSingle('main', userId, 'step-img.png', PNG_1X1_BASE64);
    const upJpg = server.attachments.uploadSingle('main', userId, 'step-img.jpg', JPEG_1X1_BASE64);
    const upHeic = server.attachments.uploadSingle(
      'main',
      userId,
      'step-img.heic',
      Buffer.from('mock-heic-bytes', 'utf8').toString('base64'),
    );
    const upPng2 = server.attachments.uploadSingle('main', userId, 'step-img-2.png', PNG_1X1_BASE64);

    const pngStat = fs.statSync(upPng.path);
    const jpgStat = fs.statSync(upJpg.path);
    const heicStat = fs.statSync(upHeic.path);
    const png2Stat = fs.statSync(upPng2.path);

    // Ensure deterministic HEIC async conversion across all platforms while keeping PNG/JPEG real
    const origReadImageAsync = server.attachments.readImageDataUrlAsync.bind(server.attachments);
    const readImgAsyncSpy = vi
      .spyOn(server.attachments, 'readImageDataUrlAsync')
      .mockImplementation(async (rawPath, enforce, expectedAgentId) => {
        if (rawPath.endsWith('.heic')) {
          return { dataUrl: `data:image/jpeg;base64,${JPEG_1X1_BASE64}`, width: 1, height: 1, scale: 1 };
        }
        return origReadImageAsync(rawPath, enforce, expectedAgentId);
      });
    const readImgSyncSpy = vi.spyOn(server.attachments, 'readImageDataUrl');
    const fsSpy = spySyncFsForDir(attDir);

    const kernel = server.kernel as unknown as {
      planRequestContext: (
        agentId: string,
        messages: ChatMessage[],
        previous: unknown,
        maxContextTokens: number,
        signal: AbortSignal,
        scope: string,
        retentionMs: number,
        compactionSeq?: number,
      ) => Promise<{
        messages: ChatMessage[];
        nextSentState: unknown;
      }>;
    };

    const userWithImages = deferContextImages(
      'Inspect PNG, JPEG, and HEIC images',
      [
        {
          path: upPng.path,
          mimeType: 'image/png',
          sizeBytes: pngStat.size,
          mtimeMs: pngStat.mtimeMs,
          ctimeMs: pngStat.ctimeMs,
        },
        {
          path: upJpg.path,
          mimeType: 'image/jpeg',
          sizeBytes: jpgStat.size,
          mtimeMs: jpgStat.mtimeMs,
          ctimeMs: jpgStat.ctimeMs,
        },
        ...(process.platform === 'darwin'
          ? [
              {
                path: upHeic.path,
                mimeType: 'image/heic',
                sizeBytes: heicStat.size,
                mtimeMs: heicStat.mtimeMs,
                ctimeMs: heicStat.ctimeMs,
              },
            ]
          : []),
      ],
      (ref) =>
        (server.kernel as unknown as { turnAttachments: { readImageForVisionFeedback: (r: typeof ref) => { mimeType: string; base64: string } | null } })
          .turnAttachments['readImageForVisionFeedback'](ref),
    );

    const messages: ChatMessage[] = [
      { role: 'system', content: 'You are a helpful assistant.' },
      userWithImages,
    ];
    const ac = new AbortController();
    const expectedImagesCount = process.platform === 'darwin' ? 3 : 2;

    // Step 0 (previous === null): warms asynchronously via readImageDataUrlAsync, zero sync reads
    const plan0 = await kernel.planRequestContext(
      'main',
      messages,
      null,
      128_000,
      ac.signal,
      'prov-demo\nrokbot-demo-1',
      60_000,
      0,
    );
    expect(readImgAsyncSpy).toHaveBeenCalledTimes(expectedImagesCount);
    expect(readImgSyncSpy).not.toHaveBeenCalled();
    expect(fsSpy.attachmentCalls().readFileSync).toEqual([]);
    const step0User = plan0.messages[1] as { role: string; images?: Array<{ mimeType: string; base64: string }> };
    expect(step0User.images).toHaveLength(expectedImagesCount);

    // Step 1 (previous !== null): prefix already materialized -> zero readImageDataUrlAsync & zero sync reads
    readImgAsyncSpy.mockClear();
    readImgSyncSpy.mockClear();
    fsSpy.reset();
    messages.push(
      { role: 'assistant', content: '', toolCalls: [{ id: 'tc1', name: 'ReadFile', arguments: { path: 'a.txt' } }] },
      { role: 'tool', toolCallId: 'tc1', name: 'ReadFile', content: 'tool result 1' },
    );
    const plan1 = await kernel.planRequestContext(
      'main',
      messages,
      plan0.nextSentState,
      128_000,
      ac.signal,
      'prov-demo\nrokbot-demo-1',
      60_000,
      0,
    );
    expect(readImgAsyncSpy).not.toHaveBeenCalled();
    expect(readImgSyncSpy).not.toHaveBeenCalled();
    expect(fsSpy.attachmentCalls().readFileSync).toEqual([]);
    expect((plan1.messages[1] as { images?: unknown[] }).images).toHaveLength(expectedImagesCount);

    // Step 2 (previous !== null): still zero readImageDataUrlAsync & zero sync reads
    readImgAsyncSpy.mockClear();
    readImgSyncSpy.mockClear();
    fsSpy.reset();
    messages.push(
      { role: 'assistant', content: '', toolCalls: [{ id: 'tc2', name: 'ReadFile', arguments: { path: 'b.txt' } }] },
      { role: 'tool', toolCallId: 'tc2', name: 'ReadFile', content: 'tool result 2' },
    );
    const plan2 = await kernel.planRequestContext(
      'main',
      messages,
      plan1.nextSentState,
      128_000,
      ac.signal,
      'prov-demo\nrokbot-demo-1',
      60_000,
      0,
    );
    expect(readImgAsyncSpy).not.toHaveBeenCalled();
    expect(readImgSyncSpy).not.toHaveBeenCalled();
    expect(fsSpy.attachmentCalls().readFileSync).toEqual([]);
    expect((plan2.messages[1] as { images?: unknown[] }).images).toHaveLength(expectedImagesCount);

    // Step 3: appending a brand-new deferred image warms ONLY the new image asynchronously, never prefix images
    readImgAsyncSpy.mockClear();
    readImgSyncSpy.mockClear();
    fsSpy.reset();
    messages.push(
      deferContextImages(
        'Now inspect this newly added image',
        [
          {
            path: upPng2.path,
            mimeType: 'image/png',
            sizeBytes: png2Stat.size,
            mtimeMs: png2Stat.mtimeMs,
            ctimeMs: png2Stat.ctimeMs,
          },
        ],
        (ref) =>
          (server.kernel as unknown as { turnAttachments: { readImageForVisionFeedback: (r: typeof ref) => { mimeType: string; base64: string } | null } })
            .turnAttachments['readImageForVisionFeedback'](ref),
      ),
    );
    const plan3 = await kernel.planRequestContext(
      'main',
      messages,
      plan2.nextSentState,
      128_000,
      ac.signal,
      'prov-demo\nrokbot-demo-1',
      60_000,
      0,
    );
    expect(readImgAsyncSpy).toHaveBeenCalledTimes(1);
    expect(readImgAsyncSpy).toHaveBeenCalledWith(upPng2.path, false, undefined);
    expect(readImgSyncSpy).not.toHaveBeenCalled();
    expect(fsSpy.attachmentCalls().readFileSync).toEqual([]);
    expect((plan3.messages.at(-1) as { images?: unknown[] }).images).toHaveLength(1);
  });
});

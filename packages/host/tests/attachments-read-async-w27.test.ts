import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BoxManager } from '../src/box/client.js';
import { TurnAttachments } from '../src/kernel/turn-attachments.js';
import { planContextImages } from '../src/kernel/engine/image-context.js';
import { startVoiceMemoSynthesis, waitForVoiceSynthesis } from '../src/kernel/tools/voice-memo.js';
import { execContentSubagentsTool } from '../src/kernel/tools/exec-content-subagents.js';
import type { ToolRunnerAccess } from '../src/kernel/tools/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { AttachmentService } from '../src/server/attachments.js';
import { clearExternalServiceConfigCache } from '../src/server/external-services.js';
import { HostDatabase } from '../src/storage/db.js';
import { HttpError } from '../src/util/http.js';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

describe('Wave 27E: Async attachment read, TurnAttachments prewarm, voice-memo & doc_extract_text FS', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    clearExternalServiceConfigCache();
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  function seedUserAndAgent(db: HostDatabase, userId = 'u1', agentId = 'main') {
    const now = Date.now();
    if (!db.getUserById(userId)) {
      db.insertUser({
        id: userId,
        username: `user-${userId}`,
        displayName: `User ${userId}`,
        role: 'admin',
        passwordHash: 'hash',
        avatarDataUrl: null,
        createdAtMs: now,
        updatedAtMs: now,
      });
    }
    if (!db.getAgentRecord(agentId)) {
      db.insertAgent({
        id: agentId,
        ownerUserId: userId,
        name: agentId,
        title: agentId,
        description: '',
        instructions: '',
        role: 'assistant',
        avatarPath: null,
        avatarVersion: 1,
        avatarShape: 'circle',
        avatarColor: 'blue',
        avatarStyle: 'orb',
        isActive: true,
        isRunning: false,
        isComposingMessage: false,
        hasUnread: false,
        unreadCount: 0,
        lastViewedAtMs: 0,
        lastActivityAtMs: 0,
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
    }
  }

  function createAttachmentHarness() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w27e-'));
    const db = new HostDatabase(dir);
    seedUserAndAgent(db, 'u1', 'main');
    const svc = new AttachmentService(db);
    const attDir = path.join(db.agentsDir, 'main', 'attachments');
    fs.mkdirSync(attDir, { recursive: true });
    cleanups.push(() => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    return { dir, db, svc, attDir };
  }

  function spyAllSyncFsReads() {
    return {
      existsSync: vi.spyOn(fs, 'existsSync'),
      statSync: vi.spyOn(fs, 'statSync'),
      lstatSync: vi.spyOn(fs, 'lstatSync'),
      realpathSync: vi.spyOn(fs, 'realpathSync'),
      openSync: vi.spyOn(fs, 'openSync'),
      readSync: vi.spyOn(fs, 'readSync'),
      readFileSync: vi.spyOn(fs, 'readFileSync'),
    };
  }

  it('readImageDataUrlAsync and readTextAsync match sync parity with zero sync FS calls on uncached files', async () => {
    const { dir, svc, attDir } = createAttachmentHarness();

    const imgPath = path.join(attDir, 'sample.png');
    fs.writeFileSync(imgPath, PNG_1X1);

    const txtPath = path.join(attDir, 'notes.txt');
    const cjkPayload = `${'你好世界RokBot'.repeat(40)}\n`;
    fs.writeFileSync(txtPath, cjkPayload, 'utf8');

    const pdfMagicPath = path.join(attDir, 'renamed-pdf.bin');
    const pdfBuf = Buffer.from(
      '%PDF-1.4\n1 0 obj << /Length 26 >> stream\nBT (ASYNC_PDF_PARITY) Tj ET\nendstream\nendobj\n%%EOF\n',
      'latin1',
    );
    fs.writeFileSync(pdfMagicPath, pdfBuf);

    const binPath = path.join(attDir, 'binary.dat');
    fs.writeFileSync(binPath, Buffer.from([0x00, 0x01, 0x02, 0x03, 0x04, 0xff]));

    const spies = spyAllSyncFsReads();

    const asyncImg = await svc.readImageDataUrlAsync(imgPath, true, 'main');
    const asyncTxt = await svc.readTextAsync('main', txtPath, 25);
    const asyncPdf = await svc.readTextAsync('main', pdfMagicPath, 4096);
    const asyncBin = await svc.readTextAsync('main', binPath, 4096);

    const realExistsCalls = spies.existsSync.mock.calls.filter(([p]) => !String(p).startsWith('node:'));
    expect(realExistsCalls).toEqual([]);
    expect(spies.statSync).not.toHaveBeenCalled();
    expect(spies.lstatSync).not.toHaveBeenCalled();
    expect(spies.realpathSync).not.toHaveBeenCalled();
    expect(spies.openSync).not.toHaveBeenCalled();
    expect(spies.readSync).not.toHaveBeenCalled();
    expect(spies.readFileSync).not.toHaveBeenCalled();

    // Fresh AttachmentService for uncached sync comparison
    const freshDb = new HostDatabase(dir);
    cleanups.push(() => freshDb.close());
    const svcFresh = new AttachmentService(freshDb);

    expect(asyncImg).toEqual(svcFresh.readImageDataUrl(imgPath, true, 'main'));
    expect(asyncTxt).toEqual(svcFresh.readText('main', txtPath, 25));
    expect(asyncPdf).toEqual(svcFresh.readText('main', pdfMagicPath, 4096));
    expect(asyncBin).toEqual(svcFresh.readText('main', binPath, 4096));
    expect(asyncPdf.kind).toBe('text');
    expect(asyncPdf.text).toContain('ASYNC_PDF_PARITY');
    expect(asyncBin.kind).toBe('binary');

    // Enforce image MIME & 404 errors match
    await expect(svc.readImageDataUrlAsync(txtPath, true, 'main')).rejects.toMatchObject({ status: 415 });
    await expect(svc.readImageDataUrlAsync(path.join(attDir, 'missing.png'), false, 'main')).rejects.toMatchObject({
      status: 404,
    });
    await expect(svc.readTextAsync('main', path.join(attDir, 'missing.txt'))).rejects.toMatchObject({ status: 404 });
  });

  it('readImageDataUrlAsync and readTextAsync enforce O_NOFOLLOW symlink checks and 32 MiB size bounds', async () => {
    const { dir, svc, attDir } = createAttachmentHarness();

    const outsideSecret = path.join(dir, 'outside-secret.txt');
    fs.writeFileSync(outsideSecret, 'top-secret', 'utf8');
    const symlinkInside = path.join(attDir, 'link.png');
    fs.symlinkSync(outsideSecret, symlinkInside);

    // Also test direct symlink inside agent storage pointing inside agent storage
    const targetInside = path.join(attDir, 'real.txt');
    fs.writeFileSync(targetInside, 'real-text', 'utf8');
    const internalLink = path.join(attDir, 'internal-link.txt');
    fs.symlinkSync(targetInside, internalLink);

    await expect(svc.readImageDataUrlAsync(symlinkInside, false, 'main')).rejects.toBeInstanceOf(HttpError);
    await expect(svc.readTextAsync('main', internalLink)).rejects.toMatchObject({ status: 403 });

    // If resolveSafeAgentPathAsync is bypassed (e.g., TOCTOU symlink swap), O_NOFOLLOW rejects open()
    const openSpy = vi.spyOn(svc, 'resolveSafeAgentPathAsync').mockResolvedValueOnce(internalLink);
    await expect(svc.readTextAsync('main', targetInside)).rejects.toMatchObject({ status: 403 });
    openSpy.mockRestore();

    // Size bounds: > 32 MiB sparse image fails with 413 without reading body
    const hugePng = path.join(attDir, 'huge.png');
    fs.writeFileSync(hugePng, PNG_1X1);
    fs.truncateSync(hugePng, 33 * 1024 * 1024);
    await expect(svc.readImageDataUrlAsync(hugePng, true, 'main')).rejects.toMatchObject({ status: 413 });

    // Size bounds: > 32 MiB sparse PDF returns binary without full read
    const hugePdf = path.join(attDir, 'huge.pdf');
    fs.writeFileSync(hugePdf, '%PDF-1.4\n');
    fs.truncateSync(hugePdf, 33 * 1024 * 1024);
    const hugePdfRes = await svc.readTextAsync('main', hugePdf, 4096);
    expect(hugePdfRes.kind).toBe('binary');
    expect(hugePdfRes.text).toBe('');
    expect(hugePdfRes.bytes).toBe(33 * 1024 * 1024);
  });

  it('TurnAttachments async prewarm populates caches so resolveUserAttachments & planContextImages hit memory without sync file reads', async () => {
    const { db, svc, attDir } = createAttachmentHarness();
    const boxManager = {
      isBoxDisabledForAgent: () => true,
      getClientForAgent: () => null,
      resolveBoxForAgent: () => ({ kind: 'host', mode: 'host' }),
      resolveHostWorkspaceForAgent: () => ({ workspaceRoot: attDir }),
      getDefaultEndpoint: () => undefined,
    } as unknown as BoxManager;

    const turnAttachments = new TurnAttachments({ db, boxManager, attachments: svc });

    const pdfPath = path.join(attDir, 'prewarm.bin');
    fs.writeFileSync(
      pdfPath,
      Buffer.from('%PDF-1.4\n1 0 obj << /Length 22 >> stream\nBT (WARMED_PDF) Tj ET\nendstream\n%%EOF\n', 'latin1'),
    );
    const txtPath = path.join(attDir, 'prewarm.txt');
    fs.writeFileSync(txtPath, 'WARMED_PLAIN_TEXT_CONTENT', 'utf8');
    const pngPath = path.join(attDir, 'prewarm.png');
    fs.writeFileSync(pngPath, PNG_1X1);

    const tail = [
      { kind: 'user-attachment', id: 'a1', file_path: pdfPath, file_name: 'prewarm.bin', timestampMs: 1 },
      { kind: 'user-attachment', id: 'a2', file_path: txtPath, file_name: 'prewarm.txt', timestampMs: 2 },
      { kind: 'user-attachment', id: 'a3', file_path: pngPath, file_name: 'prewarm.png', timestampMs: 3 },
    ];

    // Even when Box is disabled, syncTurnAttachmentsToBox prewarms caches asynchronously
    await turnAttachments.syncTurnAttachmentsToBox('main', tail as never);

    const readFileSyncSpy = vi.spyOn(fs, 'readFileSync');
    const openSyncSpy = vi.spyOn(fs, 'openSync');
    const readSyncSpy = vi.spyOn(fs, 'readSync');

    const msg = turnAttachments.buildUserChatMessage('main', 'inspect', [
      { path: pdfPath, name: 'prewarm.bin' },
      { path: txtPath, name: 'prewarm.txt' },
      { path: pngPath, name: 'prewarm.png' },
    ]);

    expect(msg.content).toContain('WARMED_PDF');
    expect(msg.content).toContain('WARMED_PLAIN_TEXT_CONTENT');
    expect((msg as { images?: Array<{ mimeType: string; base64: string }> }).images).toHaveLength(1);
    expect(readFileSyncSpy).not.toHaveBeenCalled();
    expect(openSyncSpy).not.toHaveBeenCalled();
    expect(readSyncSpy).not.toHaveBeenCalled();

    // Deferred image path: prewarmHeicForMessages + planContextImages also avoids fs.readFileSync
    const png2Path = path.join(attDir, 'deferred.png');
    fs.writeFileSync(png2Path, PNG_1X1);
    const deferredMsg = turnAttachments.buildUserChatMessage(
      'main',
      'deferred image',
      [{ path: png2Path, name: 'deferred.png' }],
      { deferImageReads: true },
    );
    await turnAttachments.prewarmHeicForMessages([deferredMsg]);
    readFileSyncSpy.mockClear();
    const planned = planContextImages([deferredMsg]);
    expect((planned[0] as { images?: unknown[] }).images).toHaveLength(1);
    expect(readFileSyncSpy).not.toHaveBeenCalled();

    // Tool result vision feedback prewarm avoids fs.readFileSync
    const png3Path = path.join(attDir, 'tool-shot.png');
    fs.writeFileSync(png3Path, PNG_1X1);
    await turnAttachments.prewarmHeicForToolResult({
      output: { ok: true },
      imageAttachment: { path: png3Path, mimeType: 'image/png', sizeBytes: PNG_1X1.length },
    });
    readFileSyncSpy.mockClear();
    const frames = turnAttachments.collectVisionFrames({
      output: { ok: true },
      imageAttachment: { path: png3Path, mimeType: 'image/png', sizeBytes: PNG_1X1.length },
    });
    expect(frames).toHaveLength(1);
    expect(readFileSyncSpy).not.toHaveBeenCalled();
  });

  it('startVoiceMemoSynthesis writes audio files asynchronously with zero fs.mkdirSync or fs.writeFileSync calls', async () => {
    const { dir, db } = createAttachmentHarness();
    const entryId = 'vm-entry-1';
    db.appendTranscriptEntry('main', {
      kind: 'message',
      id: entryId,
      role: 'assistant',
      voice_memo: true,
      message: {
        type: 'voice',
        voice_memo: true,
        content: 'hello',
        attachments: [{ kind: 'audio', audioStatus: 'synthesizing', transcript: 'hello' }],
      },
      timestampMs: Date.now(),
    } as never);

    fs.writeFileSync(
      path.join(dir, 'voice.json'),
      JSON.stringify({
        tts: {
          enabled: true,
          provider: 'openai',
          endpoint: 'https://tts.example.test/v1/audio/speech',
          apiKey: 'sk-test',
          model: 'gpt-4o-mini-tts',
          voice: 'alloy',
        },
      }),
    );
    clearExternalServiceConfigCache();

    const fakeMp3 = Buffer.concat([Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00'), Buffer.alloc(128, 0x55)]);
    const runner: ToolRunnerAccess = {
      db,
      liveVoiceMemoStreams: new Map(),
      pendingVoiceSyntheses: new Map(),
      getHooks: () => ({
        fetchImpl: async () => new Response(fakeMp3, { status: 200, headers: { 'content-type': 'audio/mpeg' } }),
      }),
    } as unknown as ToolRunnerAccess;

    const mkdirSyncSpy = vi.spyOn(fs, 'mkdirSync');
    const writeFileSyncSpy = vi.spyOn(fs, 'writeFileSync');
    const mkdirPromiseSpy = vi.spyOn(fs.promises, 'mkdir');
    const writeFilePromiseSpy = vi.spyOn(fs.promises, 'writeFile');

    await startVoiceMemoSynthesis(runner, {
      convId: 'main',
      userId: 'u1',
      ownerUserId: 'u1',
      entryId,
      spokenText: 'hello async voice memo',
      hasConfiguredTts: true,
    });
    await waitForVoiceSynthesis(runner, 'main', entryId);

    expect(mkdirSyncSpy).not.toHaveBeenCalled();
    expect(writeFileSyncSpy).not.toHaveBeenCalled();
    expect(mkdirPromiseSpy).toHaveBeenCalled();
    expect(writeFilePromiseSpy).toHaveBeenCalled();

    const updated = db.getTranscriptEntry('main', entryId) as {
      message: { attachments: Array<{ audioStatus: string; path: string; sizeBytes: number }> };
    };
    expect(updated.message.attachments[0]?.audioStatus).toBe('ready');
    expect(fs.existsSync(updated.message.attachments[0]!.path)).toBe(true);
    expect(updated.message.attachments[0]?.sizeBytes).toBe(fakeMp3.length);
  });

  it('doc_extract_text completes with zero sync FS calls while preserving symlink, boundary, audio, and size checks', async () => {
    const { dir, db, attDir } = createAttachmentHarness();
    const runner = {
      db,
      getHooks: () => ({}),
    } as unknown as ToolRunnerAccess;

    const okTxt = path.join(attDir, 'doc.txt');
    fs.writeFileSync(okTxt, 'Async doc extract content', 'utf8');

    const magicPdf = path.join(attDir, 'blob.bin');
    fs.writeFileSync(
      magicPdf,
      Buffer.from('%PDF-1.4\n1 0 obj << /Length 22 >> stream\nBT (DOC_TOOL_OK) Tj ET\nendstream\n%%EOF\n', 'latin1'),
    );

    const fakeAudio = path.join(attDir, 'voice.mp3');
    fs.writeFileSync(fakeAudio, Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00audio'));

    const outsideFile = path.join(dir, 'outside.txt');
    fs.writeFileSync(outsideFile, 'forbidden', 'utf8');
    const symlinkFile = path.join(attDir, 'link.txt');
    fs.symlinkSync(outsideFile, symlinkFile);

    const hugeTxt = path.join(attDir, 'huge.txt');
    fs.writeFileSync(hugeTxt, 'x');
    fs.truncateSync(hugeTxt, 33 * 1024 * 1024);

    const spies = spyAllSyncFsReads();

    const txtRes = await execContentSubagentsTool(runner, 'main', 'u1', 'main', 'doc_extract_text', { path: okTxt });
    expect(txtRes?.isError).toBeFalsy();
    expect((txtRes?.output as { text: string }).text).toBe('Async doc extract content');

    const pdfRes = await execContentSubagentsTool(runner, 'main', 'u1', 'main', 'doc_extract_text', { path: magicPdf });
    expect(pdfRes?.isError).toBeFalsy();
    expect((pdfRes?.output as { text: string }).text).toContain('DOC_TOOL_OK');

    const audioRes = await execContentSubagentsTool(runner, 'main', 'u1', 'main', 'doc_extract_text', { path: fakeAudio });
    expect(audioRes?.isError).toBe(true);
    expect((audioRes?.output as { error: string }).error).toContain('TranscribeAudio');

    const symRes = await execContentSubagentsTool(runner, 'main', 'u1', 'main', 'doc_extract_text', { path: symlinkFile });
    expect(symRes?.isError).toBe(true);

    const outsideRes = await execContentSubagentsTool(runner, 'main', 'u1', 'main', 'doc_extract_text', { path: outsideFile });
    expect(outsideRes?.isError).toBe(true);

    const hugeRes = await execContentSubagentsTool(runner, 'main', 'u1', 'main', 'doc_extract_text', { path: hugeTxt });
    expect(hugeRes?.isError).toBe(true);
    expect((hugeRes?.output as { error: string }).error).toMatch(/too large/i);

    const realExistsCalls = spies.existsSync.mock.calls.filter(([p]) => !String(p).startsWith('node:'));
    expect(realExistsCalls).toEqual([]);
    expect(spies.statSync).not.toHaveBeenCalled();
    expect(spies.lstatSync).not.toHaveBeenCalled();
    expect(spies.realpathSync).not.toHaveBeenCalled();
    expect(spies.openSync).not.toHaveBeenCalled();
    expect(spies.readSync).not.toHaveBeenCalled();
    expect(spies.readFileSync).not.toHaveBeenCalled();
  });
});

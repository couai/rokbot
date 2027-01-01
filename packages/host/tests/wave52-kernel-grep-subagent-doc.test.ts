import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { computeBoxAttachmentPath } from '../src/kernel/attachment-paths.js';
import { analyzeLocalGrepRegexSafety } from '../src/kernel/tools/exec-box-cua.js';
import { execContentSubagentsTool } from '../src/kernel/tools/exec-content-subagents.js';
import type { ToolRunnerAccess } from '../src/kernel/tools/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { buildZipBuffer } from '../src/util/zip.js';

function makeDocxWithSize(label: string, payloadBytes: number): Buffer {
  const docXml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/main"><w:body><w:p><w:r><w:t>${label}</w:t></w:r></w:p></w:body></w:document>`;
  return buildZipBuffer([
    { name: 'word/document.xml', data: docXml },
    ...(payloadBytes > 0 ? [{ name: 'word/media/payload.bin', data: crypto.randomBytes(payloadBytes) }] : []),
  ]);
}

describe('Wave 52-H1: P0-2 box_grep safeLinear-only fallback, P1-5 doc-extract large-doc & abort, P1-6 ListAttachments dedup, P1-4 purgeAgent, Perf-11 inspectContext', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.doUnmock('node:worker_threads');
    vi.doUnmock('esbuild');
    vi.resetModules();
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function bootServer(boxMode: 'host' | 'none' = 'host') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w52-'));
    const wsDir = path.join(dir, 'workspace');
    fs.mkdirSync(wsDir, { recursive: true });
    const server: HostServer = createHostServer({
      dataDir: dir,
      port: 0,
      forceDemoLlm: true,
      boxMode,
      hostBoxWorkspaceDir: wsDir,
      hostBoxGuiEnabled: false,
    });
    cleanups.push(async () => {
      await server.stop().catch(() => undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    server.db.setHostSettings(admin.id, 'admin', { localToolPermission: 'always' });
    await server.start(false);
    return { server, admin, dir, wsDir };
  }

  it('P0-2: box_grep refuses main-thread in-process fallback for !safeLinear patterns when worker and grep fail, while allowing safeLinear patterns', async () => {
    for (const nonLinear of ['(?=\\w).*.*.*x', '(.+)\\1.*x']) {
      expect(analyzeLocalGrepRegexSafety(nonLinear)).toEqual({
        safeLinear: false,
        catastrophicNested: false,
      });
    }
    expect(analyzeLocalGrepRegexSafety('alpha\\s+beta')).toEqual({
      safeLinear: true,
      catastrophicNested: false,
    });

    vi.resetModules();
    vi.doMock('node:worker_threads', async () => {
      const actual = await vi.importActual<typeof import('node:worker_threads')>('node:worker_threads');
      return {
        ...actual,
        Worker: class FailingWorker extends EventEmitter {
          constructor() {
            super();
            throw new Error('worker spawn disabled');
          }
        },
      };
    });

    const { createHostServer: createMockedServer } = await import('../src/server/app.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w52-grep-'));
    const wsDir = path.join(dir, 'workspace');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'sample.txt'), 'alpha beta\nfoobar\n', 'utf8');

    const server = createMockedServer({
      dataDir: dir,
      port: 0,
      forceDemoLlm: true,
      boxMode: 'host',
      hostBoxWorkspaceDir: wsDir,
      hostBoxGuiEnabled: false,
    });
    cleanups.push(async () => {
      await server.stop().catch(() => undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    server.db.setHostSettings(admin.id, 'admin', { localToolPermission: 'always' });
    await server.start(false);

    const client = server.kernel.boxManager.getClientForAgent('main', admin.id)!;

    // 1. JS-only lookahead / backreference non-linear patterns: grep -rnE fails/rejects, must NOT fall back in-process
    for (const pattern of ['(?=\\w).*.*.*x', '(.+)\\1.*x']) {
      vi.spyOn(client, 'exec').mockResolvedValueOnce({
        id: 'grep-err',
        stdout: '',
        stderr: 'grep: invalid regex syntax',
        exitCode: 2,
        signal: null,
        timedOut: false,
        cancelled: false,
        truncated: false,
        durationMs: 1,
      });
      const res = await server.kernel.tools.execute('main', admin.id, 'box_grep', {
        pattern,
        path: 'sample.txt',
      });
      expect(res.isError).toBe(true);
      expect((res.output as { error: string }).error).toMatch(/invalid regex|refused|failed/i);

      vi.spyOn(client, 'exec').mockRejectedValueOnce(new Error('grep binary missing'));
      const execThrowRes = await server.kernel.tools.execute('main', admin.id, 'box_grep', {
        pattern,
        path: 'sample.txt',
      });
      expect(execThrowRes.isError).toBe(true);
      expect((execThrowRes.output as { error: string }).error).toMatch(/refused|grep binary missing/i);
    }

    // 2. safeLinear pattern runs in-process safely without worker or grep
    const execSpy = vi.spyOn(client, 'exec');
    const safeRes = await server.kernel.tools.execute('main', admin.id, 'box_grep', {
      pattern: 'alpha\\s+beta',
      path: 'sample.txt',
    });
    expect(safeRes.isError).toBeFalsy();
    expect((safeRes.output as { matches: string[] }).matches[0]).toContain('alpha beta');
    expect(execSpy).not.toHaveBeenCalled();
  });

  it('P1-5: extractDocumentTextAsync refuses >256 KiB main-thread sync fallback on spawn-error or missing spec, while <=256 KiB works; doc_extract_text aborts mid-chunk-read', async () => {
    const largeDocx = makeDocxWithSize('LargeDocPayload', 280 * 1024);
    const smallDocx = makeDocxWithSize('SmallDocPayload', 16 * 1024);

    // 1. Worker spawn-error on >256 KiB must throw instead of running extractDocumentText synchronously
    vi.resetModules();
    vi.doMock('node:worker_threads', async () => {
      const actual = await vi.importActual<typeof import('node:worker_threads')>('node:worker_threads');
      return {
        ...actual,
        Worker: class FailingSpawnWorker extends EventEmitter {
          constructor() {
            super();
            throw new Error('ERR_WORKER_INIT_FAILED');
          }
        },
      };
    });
    const modSpawnErr = await import('../src/util/doc-extract.js');
    const syncSpy1 = vi.spyOn(modSpawnErr, 'extractDocumentText');
    await expect(modSpawnErr.extractDocumentTextAsync(largeDocx, 'large.docx')).rejects.toThrow(/worker failed to spawn/i);
    expect(syncSpy1).not.toHaveBeenCalled();

    // <= 256 KiB still extracts safely via sync fast path
    const smallRes = await modSpawnErr.extractDocumentTextAsync(smallDocx, 'small.docx');
    expect(smallRes?.kind).toBe('text');
    expect(smallRes?.text).toContain('SmallDocPayload');
    vi.doUnmock('node:worker_threads');

    // 2. Missing worker spec (!spec) on >256 KiB must throw instead of running extractDocumentText synchronously
    vi.resetModules();
    vi.doMock('esbuild', () => ({
      build: async () => {
        throw new Error('esbuild unavailable');
      },
    }));
    const modNoSpec = await import('../src/util/doc-extract.js');
    const syncSpy2 = vi.spyOn(modNoSpec, 'extractDocumentText');
    await expect(modNoSpec.extractDocumentTextAsync(largeDocx, 'nospec.docx')).rejects.toThrow(/worker unavailable/i);
    expect(syncSpy2).not.toHaveBeenCalled();
    vi.doUnmock('esbuild');

    // 3. doc_extract_text aborts mid-chunk-read loop cleanly
    const { server, admin } = await bootServer('none');
    const attDir = path.join(server.db.agentsDir, 'main', 'attachments');
    fs.mkdirSync(attDir, { recursive: true });
    const bigTxt = path.join(attDir, 'big.txt');
    // ~900 KiB -> requires multiple 256 KiB chunk reads
    fs.writeFileSync(bigTxt, Buffer.alloc(900 * 1024, 0x61));

    const ac = new AbortController();
    const origOpen = fs.promises.open.bind(fs.promises);
    let chunkReads = 0;
    vi.spyOn(fs.promises, 'open').mockImplementation(async (...openArgs) => {
      const fh = await origOpen(...openArgs);
      const origRead = fh.read.bind(fh);
      fh.read = (async (...readArgs: Parameters<typeof fh.read>) => {
        const res = await origRead(...readArgs);
        chunkReads += 1;
        // Abort after first 256 KiB chunk read following the 16-byte header probe
        if (chunkReads >= 2) {
          ac.abort('cancelled mid-read');
        }
        return res;
      }) as typeof fh.read;
      return fh;
    });

    const runner = { db: server.db, getHooks: () => ({}) } as unknown as ToolRunnerAccess;
    await expect(
      execContentSubagentsTool(
        runner,
        'main',
        admin.id,
        'main',
        'doc_extract_text',
        { path: bigTxt },
        { signal: ac.signal },
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(chunkReads).toBe(2);
  });

  it('P1-6: ListAttachments resolves duplicate filenames for both newest and older attachments without DESC usedBoxPaths pollution', async () => {
    const { server, admin, wsDir } = await bootServer('host');
    const attDir = path.join(server.db.agentsDir, 'main', 'attachments');
    fs.mkdirSync(attDir, { recursive: true });

    const insertAttachment = (id: string, fileName: string, absPath: string, buf: Buffer, createdAtMs: number) => {
      fs.writeFileSync(absPath, buf);
      const sha = crypto.createHash('sha256').update(buf).digest('hex');
      server.db.db
        .prepare(
          `INSERT INTO attachments (id, agent_id, user_id, file_name, file_path, mime_type, size_bytes, sha256, created_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, 'main', admin.id, fileName, absPath, 'text/plain', buf.length, sha, createdAtMs);
    };

    const usedChrono = new Set<string>();
    const olderSrc = path.join(attDir, 'older-report.txt');
    const olderBuf = Buffer.from('older report content v1');
    insertAttachment('att-old', 'report.txt', olderSrc, olderBuf, 1000);
    const olderBoxPath = computeBoxAttachmentPath({
      ownerUserId: admin.id,
      conversationAgentId: 'main',
      fileName: 'report.txt',
      hostAbsPath: olderSrc,
      usedBoxPaths: usedChrono,
    });

    const newerSrc = path.join(attDir, 'newer-report.txt');
    const newerBuf = Buffer.from('newer report content v2');
    insertAttachment('att-new', 'report.txt', newerSrc, newerBuf, 2000);
    const newerBoxPath = computeBoxAttachmentPath({
      ownerUserId: admin.id,
      conversationAgentId: 'main',
      fileName: 'report.txt',
      hostAbsPath: newerSrc,
      usedBoxPaths: usedChrono,
    });
    expect(olderBoxPath).not.toBe(newerBoxPath);

    // Case 1: Only older attachment is synced on disk at plain report.txt; newer attachment was never synced.
    const olderDiskDest = path.join(wsDir, olderBoxPath.replace(/^\/workspace\//, ''));
    fs.mkdirSync(path.dirname(olderDiskDest), { recursive: true });
    fs.writeFileSync(olderDiskDest, olderBuf);

    const runner = {
      db: server.db,
      boxManager: server.kernel.boxManager,
      getHooks: () => ({}),
      getToolsForAgent: () => [],
    } as unknown as ToolRunnerAccess;

    const res1 = await execContentSubagentsTool(runner, 'main', admin.id, 'main', 'ListAttachments', { limit: 10 });
    expect(res1?.isError).toBeFalsy();
    const atts1 = (res1?.output as { attachments: Array<{ id: string; workspaceSynced: boolean; workspacePath?: string }> })
      .attachments;
    expect(atts1.map((a) => a.id)).toEqual(['att-new', 'att-old']);
    expect(atts1[0]).toMatchObject({ id: 'att-new', workspaceSynced: false });
    expect(atts1[1]).toMatchObject({ id: 'att-old', workspaceSynced: true, workspacePath: olderBoxPath });

    // Case 2: Both older (plain report.txt) and newer (hashed report_<tag>.txt) exist on disk, even with identical content!
    const identicalBuf = Buffer.from('identical duplicate payload');
    fs.writeFileSync(olderSrc, identicalBuf);
    fs.writeFileSync(newerSrc, identicalBuf);
    fs.writeFileSync(olderDiskDest, identicalBuf);
    const newerDiskDest = path.join(wsDir, newerBoxPath.replace(/^\/workspace\//, ''));
    fs.writeFileSync(newerDiskDest, identicalBuf);

    const res2 = await execContentSubagentsTool(runner, 'main', admin.id, 'main', 'ListAttachments', { limit: 10 });
    expect(res2?.isError).toBeFalsy();
    const atts2 = (res2?.output as { attachments: Array<{ id: string; workspaceSynced: boolean; workspacePath?: string }> })
      .attachments;
    expect(atts2[0]).toMatchObject({ id: 'att-new', workspaceSynced: true, workspacePath: newerBoxPath });
    expect(atts2[1]).toMatchObject({ id: 'att-old', workspaceSynced: true, workspacePath: olderBoxPath });
  });

  it('P1-4: Kernel.resetAgentRuntime(..., { deleted: true }) invokes SubagentRuntime.purgeAgent including group conversations', async () => {
    const { server } = await bootServer('none');
    const rt = server.kernel.subagents;
    const purgeSpy = vi.spyOn(rt, 'purgeAgent');

    // Completed subagent owned by speaker-1 in group-1
    const doneInGroup = rt.registerAndRun(
      {
        id: 'sub-group-done',
        parentAgentId: 'speaker-1',
        conversationAgentId: 'group-1',
        subagentType: 'worker',
        prompt: 'done job',
        background: true,
      },
      async () => ({ ok: true, result: 'finished' }),
    );
    await doneInGroup.promise;

    // Running subagent owned by speaker-1 in group-1 + waiter + steer
    const runningInGroup = rt.registerAndRun(
      {
        id: 'sub-group-run',
        parentAgentId: 'speaker-1',
        conversationAgentId: 'group-1',
        subagentType: 'worker',
        prompt: 'running job',
        background: true,
      },
      (ctx) =>
        new Promise((resolve) => {
          ctx.signal.addEventListener('abort', () => resolve({ ok: false, result: '', aborted: true }), { once: true });
        }),
    );
    expect(rt.steerSubagent('sub-group-run', 'keep going')).toMatchObject({ ok: true, queued: true });
    const waiterPromise = rt.awaitSubagent('sub-group-run');

    // Unrelated subagent for other-agent / other-group
    let finishOther!: () => void;
    const otherSub = rt.registerAndRun(
      {
        id: 'sub-other',
        parentAgentId: 'other-agent',
        conversationAgentId: 'other-group',
        subagentType: 'worker',
        prompt: 'other job',
        background: true,
      },
      () =>
        new Promise((resolve) => {
          finishOther = () => resolve({ ok: true, result: 'other-ok' });
        }),
    );

    // Deleting group-1 must purge both subagents where conversationAgentId === 'group-1' (even though parentAgentId is 'speaker-1')
    server.kernel.resetAgentRuntime('group-1', { deleted: true });
    expect(purgeSpy).toHaveBeenCalledWith('group-1');

    await expect(runningInGroup.promise).resolves.toMatchObject({ id: 'sub-group-run', status: 'aborted' });
    await expect(waiterPromise).resolves.toMatchObject({ id: 'sub-group-run', status: 'aborted' });
    expect(rt.getSubagent('sub-group-done')).toBeUndefined();
    expect(rt.getSubagent('sub-group-run')).toBeUndefined();
    expect(rt.listSubagents('speaker-1')).toEqual([]);
    await expect(rt.awaitSubagent('sub-group-run')).resolves.toBeNull();
    expect(rt.hasRunningForConversation('group-1')).toBe(false);

    // Unrelated subagent remains alive
    expect(rt.hasRunningSubagents('other-agent')).toBe(true);
    finishOther();
    await expect(otherSub.promise).resolves.toMatchObject({ id: 'sub-other', status: 'done', result: 'other-ok' });
  });

  it('Perf-11: ContextMaintenance.inspectContext does not query getTranscriptTail(..., 500) redundantly', async () => {
    const { server } = await bootServer('none');
    const tailSpy = vi.spyOn(server.db, 'getTranscriptTail');
    const activeSpy = vi.spyOn(server.db, 'getActiveTranscriptAfterSeq');

    const ctx = server.kernel.inspectContext('main');
    expect(ctx.contextWindowTokens).toBeGreaterThan(0);
    expect(tailSpy).not.toHaveBeenCalled();
    expect(activeSpy).toHaveBeenCalled();
  });
});

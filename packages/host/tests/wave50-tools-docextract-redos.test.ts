import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BOX_MUTATING_EXTRA_TOOLS,
  BOX_POLICY_EXTRA_TOOLS,
  BOX_READ_ONLY_EXTRA_TOOLS,
  isBoxPolicyKernelTool,
} from '../src/kernel/tools/policy.js';
import { execContentSubagentsTool } from '../src/kernel/tools/exec-content-subagents.js';
import type { ToolRunnerAccess } from '../src/kernel/tools/types.js';
import { createReplyBuffer } from '../src/kernel/turn-reply-buffer.js';
import { createConversationsModule } from '../src/mcp/tools/conversations.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import * as docExtract from '../src/util/doc-extract.js';
import { buildZipBuffer } from '../src/util/zip.js';

function makeLargeDocx(label = 'Wave50 Docx Line'): Buffer {
  const paragraphs: string[] = [];
  for (let i = 0; i < 60; i++) {
    paragraphs.push(`<w:p><w:r><w:t>${label} ${i}</w:t></w:r></w:p>`);
  }
  const docXml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/main"><w:body>${paragraphs.join('')}</w:body></w:document>`;
  return buildZipBuffer([
    { name: 'word/document.xml', data: docXml },
    { name: 'word/media/payload.bin', data: crypto.randomBytes(280 * 1024) },
  ]);
}

describe('Wave 50-H1: P0-1 box policy split, P1-3 doc-extract worker resilience, P1-8 box_grep ReDoS, Perf-9/10a', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.resetModules();
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function bootServer(boxMode: 'host' | 'none' = 'host') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w50-'));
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
    await server.start(false);
    return { server, admin, dir, wsDir };
  }

  it('P0-1: splits BOX_POLICY_EXTRA_TOOLS into read-only vs mutating sets and requires approval for mutating box/browser/oasis tools under ask', async () => {
    expect([...BOX_READ_ONLY_EXTRA_TOOLS].sort()).toEqual(['box_browser_snapshot', 'oasis_browse']);
    expect([...BOX_MUTATING_EXTRA_TOOLS].sort()).toEqual([
      'CopyFromBox',
      'CopyToBox',
      'box_browser_act',
      'box_browser_console',
      'box_browser_eval',
      'box_browser_navigate',
      'box_browser_tabs',
      'oasis_act',
      'oasis_print_pdf',
      'oasis_render_png',
    ]);
    expect(BOX_POLICY_EXTRA_TOOLS.size).toBe(BOX_READ_ONLY_EXTRA_TOOLS.size + BOX_MUTATING_EXTRA_TOOLS.size);
    for (const t of BOX_POLICY_EXTRA_TOOLS) {
      expect(isBoxPolicyKernelTool(t)).toBe(true);
    }

    const { server, admin } = await bootServer('host');
    server.db.setHostSettings(admin.id, 'admin', { localToolPermission: 'ask' });

    const mutatingSamples: Array<[string, Record<string, unknown>]> = [
      ['box_browser_eval', { expression: 'document.cookie' }],
      ['box_browser_navigate', { url: 'https://example.com' }],
      ['box_browser_act', { action: 'click', ref: 'e1' }],
      ['box_browser_tabs', { action: 'new', url: 'https://example.com' }],
      ['box_browser_console', { durationMs: 200 }],
      ['CopyToBox', { hostPath: 'a.txt', boxPath: '/workspace/a.txt' }],
      ['CopyFromBox', { boxPath: '/workspace/a.txt' }],
      ['oasis_act', { action: 'click', handle: '@e1', revision: 'r1' }],
      ['oasis_print_pdf', { url: 'https://example.com' }],
      ['oasis_render_png', { url: 'https://example.com' }],
    ];
    for (const [toolName, args] of mutatingSamples) {
      expect(server.kernel.tools.isReadOnlyTool('main', toolName, args), toolName).toBe(false);
      const review = server.kernel.tools.checkAutoReview('main', admin.id, toolName, args);
      expect(review.required, `${toolName} must require approval under ask`).toBe(true);
      expect(review.blocked, `${toolName} must not be blocked under ask`).not.toBe(true);
    }

    for (const [roTool, args] of [
      ['box_browser_snapshot', {}],
      ['oasis_browse', { url: 'https://example.com' }],
    ] as const) {
      expect(server.kernel.tools.isReadOnlyTool('main', roTool, args), roTool).toBe(true);
      const review = server.kernel.tools.checkAutoReview('main', admin.id, roTool, args);
      expect(review.required, `${roTool} must remain read-only under ask`).toBe(false);
      expect(review.blocked).not.toBe(true);
    }

    server.db.setHostSettings(admin.id, 'admin', { localToolPermission: 'never' });
    expect(
      server.kernel.tools.checkAutoReview('main', admin.id, 'box_browser_eval', { expression: '1+1' }).blocked,
    ).toBe(true);
  });

  it('P1-3: doc-extract rejects >256 KiB main-thread fallback on Worker/spec failure, retries after 30s cooldown, and releases slots on AbortSignal', async () => {
    const largeDocx = makeLargeDocx('SpawnFallback');
    expect(largeDocx.length).toBeGreaterThan(docExtract.DOC_EXTRACT_WORKER_THRESHOLD_BYTES);
    const smallBuf = buildZipBuffer([
      {
        name: 'word/document.xml',
        data: '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/main"><w:body><w:p><w:r><w:t>Small inline note for sync path</w:t></w:r></w:p></w:body></w:document>',
      },
    ]);
    expect(smallBuf.length).toBeLessThanOrEqual(docExtract.DOC_EXTRACT_WORKER_THRESHOLD_BYTES);

    // 1. Worker spawn failure on >256 KiB fails closed without main-thread sync parse; <=256 KiB still uses fast sync path
    vi.resetModules();
    vi.doMock('node:worker_threads', async () => {
      const actual = await vi.importActual<typeof import('node:worker_threads')>('node:worker_threads');
      return {
        ...actual,
        Worker: class ThrowingWorker {
          constructor() {
            throw new Error('ERR_WORKER_INIT_FAILED');
          }
        },
      };
    });
    const modSpawnErr = await import('../src/util/doc-extract.js');
    const syncSpy = vi.spyOn(modSpawnErr, 'extractDocumentText');
    await expect(modSpawnErr.extractDocumentTextAsync(largeDocx, 'fallback.docx')).rejects.toThrow();
    expect(syncSpy).not.toHaveBeenCalled();
    const smallRes = await modSpawnErr.extractDocumentTextAsync(smallBuf, 'small.docx');
    expect(smallRes?.text).toContain('Small inline note');
    vi.doUnmock('node:worker_threads');

    // 2. Transient esbuild failure uses 30s cooldown instead of permanently latching cachedWorkerSpec = null
    vi.resetModules();
    let failEsbuild = true;
    let esbuildCalls = 0;
    let workerSpawnCount = 0;
    vi.doMock('esbuild', async () => {
      const actual = await vi.importActual<typeof import('esbuild')>('esbuild');
      return {
        ...actual,
        build: async (opts: Parameters<typeof actual.build>[0]) => {
          esbuildCalls += 1;
          if (failEsbuild) {
            throw new Error('transient esbuild failure');
          }
          return actual.build(opts);
        },
      };
    });
    vi.doMock('node:worker_threads', async () => {
      const actual = await vi.importActual<typeof import('node:worker_threads')>('node:worker_threads');
      return {
        ...actual,
        Worker: class CountingWorker extends actual.Worker {
          constructor(filename: string | URL, options?: import('node:worker_threads').WorkerOptions) {
            workerSpawnCount += 1;
            super(filename, options);
          }
        },
      };
    });
    const modCooldown = await import('../src/util/doc-extract.js');
    let fakeNow = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

    await expect(modCooldown.extractDocumentTextAsync(largeDocx, 'cooldown.docx')).rejects.toThrow();
    expect(esbuildCalls).toBe(1);
    expect(workerSpawnCount).toBe(0);

    // Within 30s cooldown: does not re-attempt esbuild
    failEsbuild = false;
    fakeNow += 10_000;
    await expect(modCooldown.extractDocumentTextAsync(largeDocx, 'cooldown.docx')).rejects.toThrow();
    expect(esbuildCalls).toBe(1);
    expect(workerSpawnCount).toBe(0);

    // Past 30s cooldown: retries esbuild and offloads to real Worker
    fakeNow += 25_000;
    const afterCooldown = await modCooldown.extractDocumentTextAsync(largeDocx, 'cooldown.docx');
    expect(afterCooldown?.text).toContain('SpawnFallback 0');
    expect(esbuildCalls).toBe(2);
    expect(workerSpawnCount).toBe(1);
    nowSpy.mockRestore();
    vi.doUnmock('esbuild');
    vi.doUnmock('node:worker_threads');

    // 3. AbortSignal rejects pre-aborted callers, cancels queued slot waiters immediately, and terminates active workers freeing slots
    vi.resetModules();
    const { EventEmitter } = await import('node:events');
    const createdWorkers: Array<{
      terminated: boolean;
      emitResult: (text: string) => void;
    }> = [];
    vi.doMock('node:worker_threads', async () => {
      const actual = await vi.importActual<typeof import('node:worker_threads')>('node:worker_threads');
      return {
        ...actual,
        Worker: class ControlledWorker extends EventEmitter {
          terminated = false;
          constructor(_filename: string | URL, _options?: import('node:worker_threads').WorkerOptions) {
            super();
            createdWorkers.push({
              terminated: false,
              emitResult: (text: string) => {
                this.emit('message', { ok: true, result: { kind: 'text', text, truncated: false } });
              },
            });
          }
          async terminate(): Promise<number> {
            this.terminated = true;
            const idx = createdWorkers.length - 1;
            if (idx >= 0) {
              for (const w of createdWorkers) {
                if (!w.terminated) {
                  w.terminated = true;
                  break;
                }
              }
            }
            return 0;
          }
        },
      };
    });
    const modAbort = await import('../src/util/doc-extract.js');

    // Pre-aborted signal
    const preAc = new AbortController();
    preAc.abort('already cancelled');
    await expect(modAbort.extractDocumentTextAsync(largeDocx, 'pre.docx', { signal: preAc.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });

    // Occupy both worker slots (MAX_DOC_EXTRACT_WORKERS = 2)
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const ac3 = new AbortController();
    const p1 = modAbort.extractDocumentTextAsync(largeDocx, 'slot1.docx', { signal: ac1.signal });
    const p2 = modAbort.extractDocumentTextAsync(largeDocx, 'slot2.docx', { signal: ac2.signal });

    // Wait for both active workers to spawn
    await vi.waitFor(() => expect(createdWorkers.length).toBe(2));

    // Queue 3rd waiter and abort it immediately — must reject without waiting for p1/p2
    const p3 = modAbort.extractDocumentTextAsync(largeDocx, 'queued3.docx', { signal: ac3.signal });
    ac3.abort();
    await expect(p3).rejects.toMatchObject({ name: 'AbortError' });
    expect(createdWorkers.length).toBe(2);

    // Abort active worker 1 — must terminate and free its slot for a 4th extraction immediately
    ac1.abort();
    await expect(p1).rejects.toMatchObject({ name: 'AbortError' });

    const p4 = modAbort.extractDocumentTextAsync(largeDocx, 'slot4.docx');
    await vi.waitFor(() => expect(createdWorkers.length).toBe(3));
    createdWorkers[2]!.emitResult('slot4-ok');
    await expect(p4).resolves.toEqual({ kind: 'text', text: 'slot4-ok', truncated: false });

    // Finish slot 2 cleanly
    createdWorkers[1]!.emitResult('slot2-ok');
    await expect(p2).resolves.toEqual({ kind: 'text', text: 'slot2-ok', truncated: false });
    vi.doUnmock('node:worker_threads');
  });

  it('Perf-9: doc_extract_text and MCP rokbot_attachment_read use extractDocumentTextAsync', async () => {
    const { server, admin } = await bootServer('none');

    const attDir = path.join(server.db.agentsDir, 'main', 'attachments');
    fs.mkdirSync(attDir, { recursive: true });
    const largeDocx = makeLargeDocx('Perf9AsyncDoc');
    const docxPath = path.join(attDir, 'large.docx');
    fs.writeFileSync(docxPath, largeDocx);

    const asyncSpy = vi.spyOn(docExtract, 'extractDocumentTextAsync');

    // 1. doc_extract_text kernel tool calls extractDocumentTextAsync
    const runner = { db: server.db, getHooks: () => ({}) } as unknown as ToolRunnerAccess;
    const toolRes = await execContentSubagentsTool(runner, 'main', admin.id, 'main', 'doc_extract_text', {
      path: docxPath,
      maxChars: 4096,
    });
    expect(toolRes?.isError).toBeFalsy();
    expect((toolRes?.output as { text: string }).text).toContain('Perf9AsyncDoc 0');
    expect(asyncSpy).toHaveBeenCalledTimes(1);

    // 2. MCP rokbot_attachment_read calls extractDocumentTextAsync
    const mod = createConversationsModule({
      db: server.db,
      attachments: server.attachments,
      kernel: {} as never,
      boxManager: {} as never,
    } as never);
    const readTool = mod.tools.find((t) => t.name === 'rokbot_attachment_read')!;
    const ac = new AbortController();
    const mcpRes = await readTool.handler(
      { agentId: 'main', path: docxPath },
      { user: { id: admin.id, role: 'admin' }, scopes: new Set(['read']) } as never,
      { signal: ac.signal },
    );
    const payload = JSON.parse((mcpRes.content[0] as { text: string }).text) as {
      returnedAs: string;
      text: string;
    };
    expect(payload.returnedAs).toBe('extracted-text');
    expect(payload.text).toContain('Perf9AsyncDoc 0');
    expect(asyncSpy).toHaveBeenCalledTimes(2);
    expect(asyncSpy).toHaveBeenLastCalledWith(expect.any(Buffer), 'large.docx', { signal: ac.signal });
  });

  it('P1-8: box_grep isolates adversarial ReDoS patterns in a bounded worker without wedging the event loop', async () => {
    const { server, admin, wsDir } = await bootServer('host');
    server.db.setHostSettings(admin.id, 'admin', { localToolPermission: 'always' });

    fs.writeFileSync(path.join(wsDir, 'evil.txt'), `${'a'.repeat(42)}!\n`, 'utf8');
    fs.writeFileSync(path.join(wsDir, 'domains.txt'), 'before\napi.v2.example.com\nafter\n', 'utf8');

    // Measure main event loop lag while adversarial ReDoS runs
    let lastTick = performance.now();
    let maxLagMs = 0;
    let ticks = 0;
    const hb = setInterval(() => {
      const now = performance.now();
      maxLagMs = Math.max(maxLagMs, now - lastTick);
      lastTick = now;
      ticks += 1;
    }, 15);

    try {
      const redosRes = await server.kernel.tools.execute('main', admin.id, 'box_grep', {
        pattern: '(a+)+$',
        path: 'evil.txt',
      });
      expect(redosRes.isError).toBe(true);
      expect((redosRes.output as { error: string }).error).toMatch(/timed out|catastrophic/i);
    } finally {
      clearInterval(hb);
    }

    // Event loop remained unblocked (ticks continued firing, max lag << worker timeout)
    expect(ticks).toBeGreaterThan(5);
    expect(maxLagMs).toBeLessThan(500);

    // Legitimate multi-quantifier / grouped pattern executes accurately via worker with contextLines & filesOnly
    const okWorkerRes = await server.kernel.tools.execute('main', admin.id, 'box_grep', {
      pattern: '([a-z0-9-]+\\.)+[a-z]{2,}',
      path: 'domains.txt',
      contextLines: 1,
    });
    expect(okWorkerRes.isError).toBeFalsy();
    const matches = (okWorkerRes.output as { matches: string[] }).matches;
    expect(matches).toHaveLength(3);
    expect(matches[0]).toContain('-1-before');
    expect(matches[1]).toContain(':2:api.v2.example.com');
    expect(matches[2]).toContain('-3-after');

    const filesOnlyRes = await server.kernel.tools.execute('main', admin.id, 'box_grep', {
      pattern: '([a-z0-9-]+\\.)+[a-z]{2,}',
      path: '/workspace',
      filesOnly: true,
    });
    expect(filesOnlyRes.isError).toBeFalsy();
    expect((filesOnlyRes.output as { matches: string[] }).matches).toEqual([
      path.join(fs.realpathSync(wsDir), 'domains.txt'),
    ]);
  });

  it('Perf-10a: turn-reply-buffer setComposing preserves synchronous agent-upserted publication for sync callers', async () => {
    const { server } = await bootServer('none');
    const conv = server.db.getAgentRecord('main')!;

    const events: Array<{ isComposingMessage: boolean }> = [];
    const origPublish = server.bus.publish.bind(server.bus);
    vi.spyOn(server.bus, 'publish').mockImplementation(((ev: string, payload: unknown, audience?: unknown) => {
      if (ev === 'agent-upserted') {
        events.push((payload as { agent: { isComposingMessage: boolean } }).agent);
      }
      return origPublish(ev as never, payload as never, audience as never);
    }) as typeof server.bus.publish);

    const buf = createReplyBuffer(
      { db: server.db, bus: server.bus },
      {
        conversation: conv,
        requestId: 'req-sync',
        streamingRepliesEnabled: false,
        isSilenceAllowedTurn: false,
        delivery: {
          explicitDeliveries: 0,
          toolDeliveries: 0,
          workAfterDelivery: false,
          recordVisibleReply: () => {},
          alreadyDelivered: () => false,
        } as never,
        verifyingReply: false,
      },
      new AbortController().signal,
      () => {},
    );

    buf.append('hello');
    expect(events.map((e) => e.isComposingMessage)).toEqual([true]);
    buf.clearComposing();
    expect(events.map((e) => e.isComposingMessage)).toEqual([true, false]);
  });
});

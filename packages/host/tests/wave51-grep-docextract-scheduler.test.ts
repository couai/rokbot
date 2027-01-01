import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostLocalBoxClient } from '../src/box/host-local-box.js';
import { EventBus } from '../src/events/bus.js';
import { SubagentRuntime } from '../src/kernel/engine/subagent-runtime.js';
import { AutomationScheduler } from '../src/kernel/scheduler/automation-scheduler.js';
import { analyzeLocalGrepRegexSafety } from '../src/kernel/tools/exec-box-cua.js';
import { execContentSubagentsTool } from '../src/kernel/tools/exec-content-subagents.js';
import type { ToolRunnerAccess } from '../src/kernel/tools/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { HostDatabase } from '../src/storage/db.js';
import { buildZipBuffer } from '../src/util/zip.js';

function makeLargeDocx(label = 'Wave51 Docx Line'): Buffer {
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

describe('Wave 51-H1: nested ReDoS analyzer, per-batch box_grep timeout, doc-extract abort, ListAttachments async, webhook admin localhost, SubagentRuntime byParent', () => {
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
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w51-'));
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

  function setupSchedulerDb(role: 'admin' | 'member') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w51-sched-'));
    const db = new HostDatabase(dir);
    const bus = new EventBus(db);
    const now = Date.now();
    db.insertUser({
      id: 'user-1',
      username: `user-${role}`,
      displayName: `User ${role}`,
      role,
      passwordHash: 'hash',
      avatarDataUrl: null,
      createdAtMs: now,
      updatedAtMs: now,
    });
    db.insertAgent({
      id: 'bot-1',
      ownerUserId: 'user-1',
      name: 'Bot 1',
      title: 'Bot 1',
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
    const scheduler = new AutomationScheduler(db, bus);
    cleanups.push(() => {
      scheduler.stop();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    return { db, bus, scheduler };
  }

  it('P0-1: analyzeLocalGrepRegexSafety catches nested group ReDoS bypasses without false positives on benign patterns', () => {
    for (const bad of [
      '((a|aa))+',
      '((a|aa)a)+',
      '((a+)b)+',
      '((a|b)|c)+',
      '(?:(a|aa))+',
      '((a{1,2})b)+',
      '(a+)+$',
    ]) {
      expect(analyzeLocalGrepRegexSafety(bad), bad).toEqual({
        safeLinear: false,
        catastrophicNested: true,
      });
    }

    for (const benign of [
      '(foo|bar)',
      '((foo|bar))',
      '(foo|bar)?',
      'import\\s+foo',
      '(foo)(bar)+',
    ]) {
      expect(analyzeLocalGrepRegexSafety(benign), benign).toEqual({
        safeLinear: true,
        catastrophicNested: false,
      });
    }

    for (const multiQuantifier of ['import.*from.*', '\\w+\\s+\\w+']) {
      expect(analyzeLocalGrepRegexSafety(multiQuantifier), multiQuantifier).toEqual({
        safeLinear: false,
        catastrophicNested: false,
      });
    }
  });

  it('P1-2: box_grep arms 2s timeout per active grepBatch round-trip so slow walk() I/O does not starve benign multi-quantifier patterns', async () => {
    const { server, admin, wsDir } = await bootServer('host');
    const subDir = path.join(wsDir, 'deep');
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, 'sample.ts'), 'import foo from "bar";\nhello world\n', 'utf8');

    const origResolveAsync = HostLocalBoxClient.prototype.resolvePathAsync;
    let delayedOnce = false;
    vi.spyOn(HostLocalBoxClient.prototype, 'resolvePathAsync').mockImplementation(async function (
      this: HostLocalBoxClient,
      inputPath: string,
    ) {
      if (!delayedOnce && inputPath.endsWith(`${path.sep}deep`)) {
        delayedOnce = true;
        // Exceed the 2_000ms per-batch worker timeout during walk() directory traversal
        await new Promise((r) => setTimeout(r, 2_150));
      }
      return origResolveAsync.call(this, inputPath);
    });

    const res = await server.kernel.tools.execute('main', admin.id, 'box_grep', {
      pattern: '\\w+\\s+\\w+',
      path: '/workspace',
    });
    expect(delayedOnce).toBe(true);
    expect(res.isError).toBeFalsy();
    const matches = (res.output as { matches: string[] }).matches;
    expect(matches.some((m) => m.includes('import foo from "bar"'))).toBe(true);
    expect(matches.some((m) => m.includes('hello world'))).toBe(true);
  }, 15_000);

  it('P1-2: box_grep allows safe fallback on worker spawn/runtime error for !catastrophicNested, and never falls back for catastrophicNested', async () => {
    vi.resetModules();
    vi.doMock('node:worker_threads', async () => {
      const actual = await vi.importActual<typeof import('node:worker_threads')>('node:worker_threads');
      return {
        ...actual,
        Worker: class FailingWorker extends EventEmitter {
          constructor() {
            super();
            throw new Error('spawn disabled in test');
          }
        },
      };
    });

    const { createHostServer: createMockedServer } = await import('../src/server/app.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w51-fallback-'));
    const wsDir = path.join(dir, 'workspace');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'code.ts'), 'import alpha from "pkg";\nalpha beta\n', 'utf8');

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

    // 1. Catastrophic nested patterns must be rejected immediately without fallback
    for (const evil of ['((a|aa))+', '((a|aa)a)+', '((a+)b)+']) {
      const badRes = await server.kernel.tools.execute('main', admin.id, 'box_grep', {
        pattern: evil,
        path: 'code.ts',
      });
      expect(badRes.isError).toBe(true);
      expect((badRes.output as { error: string }).error).toMatch(/catastrophic backtracking/i);
    }

    // 2. Non-catastrophic multi-quantifier pattern falls back safely (via grep -E or in-process)
    const okRes = await server.kernel.tools.execute('main', admin.id, 'box_grep', {
      pattern: 'import.*from.*',
      path: 'code.ts',
    });
    expect(okRes.isError).toBeFalsy();
    expect((okRes.output as { matches: string[] }).matches[0]).toContain('import alpha from "pkg"');

    // 3. When client.exec fails, only safeLinear patterns may fall back in-process; !safeLinear fails closed without blocking main loop
    const client = server.kernel.boxManager.getClientForAgent('main', admin.id)!;
    const execSpy = vi.spyOn(client, 'exec');
    execSpy.mockRejectedValueOnce(new Error('grep binary missing'));
    const blockedNonLinear = await server.kernel.tools.execute('main', admin.id, 'box_grep', {
      pattern: '\\w+\\s+\\w+',
      path: 'code.ts',
    });
    expect(blockedNonLinear.isError).toBe(true);

    execSpy.mockRejectedValueOnce(new Error('grep binary missing'));
    const linearInProcRes = await server.kernel.tools.execute('main', admin.id, 'box_grep', {
      pattern: 'alpha\\s+beta',
      path: 'code.ts',
    });
    expect(linearInProcRes.isError).toBeFalsy();
    expect((linearInProcRes.output as { matches: string[] }).matches.some((m) => m.includes('alpha beta'))).toBe(true);
  });

  it('P1-3: extractDocumentTextAsync throws AbortError instead of synchronous fallback when aborted on worker spawn-error or null spec', async () => {
    const largeDocx = makeLargeDocx('AbortSpawnErr');

    // 1. Worker throws synchronously while signal aborts -> must reject with AbortError, not run sync extractDocumentText
    vi.resetModules();
    const ac1 = new AbortController();
    vi.doMock('node:worker_threads', async () => {
      const actual = await vi.importActual<typeof import('node:worker_threads')>('node:worker_threads');
      return {
        ...actual,
        Worker: class AbortingSpawnErrorWorker extends EventEmitter {
          constructor() {
            super();
            ac1.abort('cancelled during spawn');
            throw new Error('ERR_WORKER_INIT_FAILED');
          }
        },
      };
    });
    const mod1 = await import('../src/util/doc-extract.js');
    const syncSpy1 = vi.spyOn(mod1, 'extractDocumentText');
    await expect(
      mod1.extractDocumentTextAsync(largeDocx, 'spawn-err-abort.docx', { signal: ac1.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(syncSpy1).not.toHaveBeenCalled();
    vi.doUnmock('node:worker_threads');

    // 2. Worker emits error asynchronously after signal abort -> must reject with AbortError
    vi.resetModules();
    const ac2 = new AbortController();
    vi.doMock('node:worker_threads', async () => {
      const actual = await vi.importActual<typeof import('node:worker_threads')>('node:worker_threads');
      return {
        ...actual,
        Worker: class AsyncErrorWorker extends EventEmitter {
          constructor() {
            super();
            queueMicrotask(() => {
              ac2.abort('aborted before error');
              this.emit('error', new Error('runtime crash'));
            });
          }
          async terminate(): Promise<number> {
            return 0;
          }
        },
      };
    });
    const mod2 = await import('../src/util/doc-extract.js');
    await expect(
      mod2.extractDocumentTextAsync(largeDocx, 'async-err-abort.docx', { signal: ac2.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('Perf-9: ListAttachments uses localBoxClient.resolvePathAsync instead of synchronous resolvePath', async () => {
    const { server, admin, wsDir } = await bootServer('host');
    const attDir = path.join(server.db.agentsDir, 'main', 'attachments');
    fs.mkdirSync(attDir, { recursive: true });
    const content = Buffer.from('attachment payload for ListAttachments');
    const srcFile = path.join(attDir, 'report.txt');
    fs.writeFileSync(srcFile, content);
    const sha = crypto.createHash('sha256').update(content).digest('hex');

    const ownerSeg = admin.id.replace(/[^A-Za-z0-9._-]/g, '_');
    const expectedBoxPath = `/workspace/u_${ownerSeg}/a_main/attachments/report.txt`;
    const wsDest = path.join(wsDir, `u_${ownerSeg}/a_main/attachments/report.txt`);
    fs.mkdirSync(path.dirname(wsDest), { recursive: true });
    fs.writeFileSync(wsDest, content);

    server.db.db
      .prepare(
        `INSERT INTO attachments (id, agent_id, user_id, file_name, file_path, mime_type, size_bytes, sha256, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('att-1', 'main', admin.id, 'report.txt', srcFile, 'text/plain', content.length, sha, Date.now());

    const syncSpy = vi.spyOn(HostLocalBoxClient.prototype, 'resolvePath');
    const asyncSpy = vi.spyOn(HostLocalBoxClient.prototype, 'resolvePathAsync');

    const runner = {
      db: server.db,
      boxManager: server.kernel.boxManager,
      getHooks: () => ({}),
      getToolsForAgent: () => [],
    } as unknown as ToolRunnerAccess;

    const res = await execContentSubagentsTool(runner, 'main', admin.id, 'main', 'ListAttachments', { limit: 10 });
    expect(res?.isError).toBeFalsy();
    const out = res?.output as {
      attachments: Array<{ id: string; workspaceSynced?: boolean; workspacePath?: string }>;
    };
    expect(out.attachments).toHaveLength(1);
    expect(out.attachments[0]?.workspaceSynced).toBe(true);
    expect(out.attachments[0]?.workspacePath).toBe(expectedBoxPath);
    expect(asyncSpy).toHaveBeenCalled();
    expect(syncSpy).not.toHaveBeenCalled();
  });

  it('P1-6: AutomationScheduler.updateWebhookConfig allows 127.0.0.1 for admin owners while blocking members and metadata IPs', () => {
    const adminCtx = setupSchedulerDb('admin');
    const adminAuto = adminCtx.scheduler.createAutomation('bot-1', {
      name: 'Admin Hook',
      triggerType: 'webhook',
      cron: '',
      prompt: 'run',
    });
    const adminUpdated = adminCtx.scheduler.updateWebhookConfig('bot-1', adminAuto.id, {
      targetUrl: 'http://127.0.0.1:8080/hook',
    });
    expect(adminUpdated?.targetUrl).toBe('http://127.0.0.1:8080/hook');

    // Non-loopback private/metadata IPs remain blocked even for admins
    expect(() =>
      adminCtx.scheduler.updateWebhookConfig('bot-1', adminAuto.id, {
        targetUrl: 'http://169.254.169.254/latest/meta-data/',
      }),
    ).toThrow(/SSRF/i);

    const memberCtx = setupSchedulerDb('member');
    const memberAuto = memberCtx.scheduler.createAutomation('bot-1', {
      name: 'Member Hook',
      triggerType: 'webhook',
      cron: '',
      prompt: 'run',
    });
    expect(() =>
      memberCtx.scheduler.updateWebhookConfig('bot-1', memberAuto.id, {
        targetUrl: 'http://127.0.0.1:8080/hook',
      }),
    ).toThrow(/SSRF/i);
  });

  it('Perf-13: SubagentRuntime maintains byParent index for O(parent) operations and purgeParent cleans up parent state', async () => {
    const rt = new SubagentRuntime();

    // Create 55 completed subagents for parent p1 (should prune to 50) + 2 for parent p2
    for (let i = 0; i < 55; i++) {
      const { promise } = rt.registerAndRun(
        { id: `p1-done-${i}`, parentAgentId: 'p1', conversationAgentId: 'p1', subagentType: 'worker', prompt: `job ${i}`, background: true },
        async () => ({ ok: true, result: `res-${i}` }),
      );
      await promise;
    }
    expect(rt.listSubagents('p1')).toHaveLength(50);
    expect(rt.getSubagent('p1-done-0')).toBeUndefined();
    expect(rt.getSubagent('p1-done-54')).toBeDefined();

    // Add running subagents for p1 and p2
    let resolveP2!: () => void;
    const p1Running = rt.registerAndRun(
      { id: 'p1-run-1', parentAgentId: 'p1', conversationAgentId: 'p1', subagentType: 'worker', prompt: 'run1', background: true },
      (ctx) =>
        new Promise((resolve) => {
          ctx.signal.addEventListener('abort', () => resolve({ ok: false, result: '', aborted: true }), { once: true });
        }),
    );
    const p2Running = rt.registerAndRun(
      { id: 'p2-run-1', parentAgentId: 'p2', conversationAgentId: 'p2', subagentType: 'worker', prompt: 'run2', background: true },
      () =>
        new Promise((resolve) => {
          resolveP2 = () => resolve({ ok: true, result: 'p2-ok' });
        }),
    );

    expect(rt.hasRunningSubagents('p1')).toBe(true);
    expect(rt.hasRunningSubagents('p2')).toBe(true);

    // abortAllForParent only aborts p1
    expect(rt.abortAllForParent('p1', 'stop p1')).toBe(1);
    await expect(p1Running.promise).resolves.toMatchObject({ id: 'p1-run-1', status: 'aborted' });
    expect(rt.hasRunningSubagents('p1')).toBe(false);
    expect(rt.hasRunningSubagents('p2')).toBe(true);

    // Start another running subagent on p1 and purgeParent('p1') while it is running
    const p1PurgeTarget = rt.registerAndRun(
      { id: 'p1-run-2', parentAgentId: 'p1', conversationAgentId: 'p1', subagentType: 'worker', prompt: 'run-purge', background: true },
      (ctx) =>
        new Promise((resolve) => {
          ctx.signal.addEventListener('abort', () => resolve({ ok: false, result: '', aborted: true }), { once: true });
        }),
    );
    const purgedCount = rt.purgeParent('p1');
    expect(purgedCount).toBe(51);
    expect(rt.listSubagents('p1')).toEqual([]);
    expect(rt.hasRunningSubagents('p1')).toBe(false);
    expect(rt.getSubagent('p1-done-54')).toBeUndefined();
    expect(rt.getSubagent('p1-run-2')).toBeUndefined();

    await expect(p1PurgeTarget.promise).resolves.toMatchObject({ id: 'p1-run-2', status: 'aborted' });
    // Ensure settling after purge did not re-populate awaitSubagent / finished or byParent
    await expect(rt.awaitSubagent('p1-run-2')).resolves.toBeNull();
    expect(rt.listSubagents('p1')).toEqual([]);

    // p2 remains completely intact
    expect(rt.hasRunningSubagents('p2')).toBe(true);
    resolveP2();
    await expect(p2Running.promise).resolves.toMatchObject({ id: 'p2-run-1', status: 'done', result: 'p2-ok' });
    expect(rt.listSubagents('p2')).toHaveLength(1);
  });
});

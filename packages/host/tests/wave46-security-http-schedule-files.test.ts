import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoxdError } from '../src/box/boxd-types.js';
import { HostLocalBoxClient } from '../src/box/host-local-box.js';
import { listFiles, statFile, writeFileChunk } from '../src/box/local/files.js';
import { detectMacosTccShellAccess } from '../src/box/os-sandbox.js';
import { validateDeclarativeHttpActions } from '../src/connectors/http-actions.js';
import { executeDeclarativeHttpAction } from '../src/connectors/native-executors.js';
import { getPluginEngine } from '../src/plugins/engine.js';
import { validatePluginManifest } from '../src/plugins/types.js';
import { updatePluginSchedule } from '../src/kernel/scheduler/automations.js';
import { createStepTools } from '../src/kernel/turn-step-tools.js';
import { createTurnToolBatch } from '../src/kernel/turn-tool-batch.js';
import { ToolExecutionJournal, ToolSpillStore } from '../src/kernel/engine/index.js';
import { HostDatabase } from '../src/storage/db.js';
import { summarizeCounts } from '../src/storage/usage.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function mkTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createTempHostClient(opts?: { fullFs?: boolean }) {
  const root = mkTmpDir('rokbot-w46-fs-');
  const workspaceRoot = path.join(root, 'workspace');
  const agentHomeDir = path.join(root, 'home');
  const hostDataDir = path.join(root, 'data');
  fs.mkdirSync(workspaceRoot, { recursive: true });
  fs.mkdirSync(agentHomeDir, { recursive: true });
  fs.mkdirSync(hostDataDir, { recursive: true });
  const client = new HostLocalBoxClient({
    agentId: 'test-bot',
    workspaceRoot,
    agentHomeDir,
    allowedRoots: [workspaceRoot, agentHomeDir],
    fullFs: opts?.fullFs ?? false,
    guiEnabled: false,
    vncAvailable: false,
    blockedPaths: [],
    hostDataDir,
  });
  return { root, workspaceRoot, agentHomeDir, hostDataDir, client };
}

async function setupServer() {
  const dataDir = mkTmpDir('rokbot-w46-srv-');
  const server = createHostServer({
    dataDir,
    port: 0,
    forceDemoLlm: true,
    boxMode: 'host',
    hostBoxGuiEnabled: false,
    hostBoxWorkspaceDir: path.join(dataDir, 'workspace'),
  });
  cleanups.push(() => server.stop());
  await server.start(false);
  const admin = server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
  const member = server.auth.createUser({
    username: 'alice',
    displayName: 'Alice',
    password: 'password123',
    role: 'member',
  });
  const memberToken = server.auth.login(
    { deviceName: 'Alice', platform: 'desktop', clientDeviceId: 'ali-w46', username: 'alice', password: 'password123' },
    server.url,
  ).token;
  const mainBot = server.db.getAgentRecord('main')!;
  server.db.insertAgent({
    ...mainBot,
    id: 'alice-bot',
    ownerUserId: member.id,
    name: 'AliceBot',
    title: 'Alice Bot',
    description: '',
    isActive: true,
    createdAtMs: Date.now(),
    updatedAtMs: Date.now(),
  });
  return {
    server,
    admin,
    member,
    memberHeaders: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
  };
}

describe('Wave 46 security, HTTP, schedule, local-FS, and usage regressions', () => {
  describe('1. macOS TCC shell guard hardening', () => {
    const darwin = { platform: 'darwin' as const, allowMacosAppData: false };

    it('blocks single-& backgrounded commands and mixed ssh + local TCC access', () => {
      expect(detectMacosTccShellAccess('ssh user@host id & cat ~/Library/Mail/V10', darwin).blocked).toBe(true);
      expect(detectMacosTccShellAccess('echo ok & ls ~/Library/Messages/chat.db', darwin).blocked).toBe(true);
      expect(detectMacosTccShellAccess('ssh mbp "ls ~/Library/Containers" && echo done', darwin).blocked).toBe(true);
      expect(detectMacosTccShellAccess('ssh mbp $(cat ~/Library/Mail/secret)', darwin).blocked).toBe(true);
      expect(detectMacosTccShellAccess('ssh mbp "ls ~/Library/Containers" | cat', darwin).blocked).toBe(true);

      // Pure single ssh invocation without local separators/substitution remains allowed
      expect(detectMacosTccShellAccess("ssh mbp 'ls ~/Library/Containers'", darwin).blocked).toBe(false);
    });

    it('blocks multi-step relative cd/pushd TCC access while allowing safe Library subdirs', () => {
      expect(detectMacosTccShellAccess('cd ~/Library && cat Mail/V10/index', darwin).blocked).toBe(true);
      expect(detectMacosTccShellAccess('cd $HOME/Library; sqlite3 Messages/chat.db', darwin).blocked).toBe(true);
      expect(detectMacosTccShellAccess('cd ~/Library/Application\\ Support && cat com.apple.TCC/TCC.db', darwin).blocked).toBe(true);
      expect(detectMacosTccShellAccess('cd ~ && ls Library/Containers', darwin).blocked).toBe(true);
      expect(detectMacosTccShellAccess('pushd /Library/Application\\ Support && ls com.apple.TCC', darwin).blocked).toBe(true);
      expect(detectMacosTccShellAccess('cd ~/Library && cd Mail', darwin).blocked).toBe(true);

      expect(detectMacosTccShellAccess('cd ~/Library && ls LaunchAgents', darwin).blocked).toBe(false);
      expect(detectMacosTccShellAccess('cd ~/Library && ls Application\\ Support/prokbot-tunnel', darwin).blocked).toBe(false);
    });
  });

  describe('2. Box Local FS short_write, AbortSignal timeout, and non-blocking paths', () => {
    it('throws short_write in writeFileChunk even when workspaceOnly is false', async () => {
      const dir = mkTmpDir('rokbot-w46-short-write-');
      const paths = {
        resolvePath: (p: string) => path.resolve(dir, p),
        resolveWorkspaceFile: (p: string) => path.resolve(dir, p),
      };
      const realOpen = fs.promises.open.bind(fs.promises);
      vi.spyOn(fs.promises, 'open').mockImplementation(async (p, flags, mode) => {
        const handle = await realOpen(p, flags, mode);
        vi.spyOn(handle, 'write').mockResolvedValue({ bytesWritten: 0, buffer: Buffer.alloc(0) });
        return handle;
      });

      await expect(
        writeFileChunk(paths, {
          path: 'short.txt',
          offset: 0,
          data: Buffer.from('hello world').toString('base64'),
          truncate: true,
          final: true,
          workspaceOnly: false,
        }),
      ).rejects.toMatchObject({ status: 409, code: 'short_write' });
    });

    it('aborts listFiles, sha256RegularFileAsync, and writeFileChunk staging/lock cleanly on timeout', async () => {
      const dir = mkTmpDir('rokbot-w46-abort-');
      const paths = {
        resolvePath: (p: string) => path.resolve(dir, p),
        resolveWorkspaceFile: (p: string) => path.resolve(dir, p),
      };

      // 2a. listFiles stat loop aborts on timeout without continuing lstat batches
      for (let i = 0; i < 40; i += 1) {
        fs.writeFileSync(path.join(dir, `f-${String(i).padStart(2, '0')}.txt`), 'x');
      }
      const realLstat = fs.promises.lstat.bind(fs.promises);
      let lstatCount = 0;
      vi.spyOn(fs.promises, 'lstat').mockImplementation(async (target, opts) => {
        lstatCount += 1;
        await new Promise((r) => setTimeout(r, 20));
        return realLstat(target, opts as Parameters<typeof fs.promises.lstat>[1]);
      });
      await expect(listFiles(paths, '.', false, 100, 35)).rejects.toMatchObject({ status: 504, code: 'fs_timeout' });
      const countAtReject = lstatCount;
      await new Promise((r) => setTimeout(r, 80));
      expect(lstatCount).toBe(countAtReject);
      vi.restoreAllMocks();

      // 2b. sha256RegularFileAsync destroys read stream and closes fd on timeout
      const bigFile = path.join(dir, 'big.bin');
      fs.writeFileSync(bigFile, Buffer.alloc(512 * 1024, 65));
      const realCreateReadStream = fs.createReadStream.bind(fs);
      let destroyedOnAbort = false;
      vi.spyOn(fs, 'createReadStream').mockImplementation((p, opts) => {
        const s = realCreateReadStream(p, opts);
        const origDestroy = s.destroy.bind(s);
        s.destroy = ((err?: Error) => {
          destroyedOnAbort = true;
          return origDestroy(err);
        }) as typeof s.destroy;
        // Stall emission slightly so timeout fires first
        const origRead = s._read.bind(s);
        s._read = (size) => {
          const t = setTimeout(() => {
            if (!s.destroyed) origRead(size);
          }, 120);
          t.unref?.();
        };
        return s;
      });
      await expect(statFile(paths, 'big.bin', true, 30)).rejects.toMatchObject({ status: 504, code: 'fs_timeout' });
      expect(destroyedOnAbort).toBe(true);
      vi.restoreAllMocks();

      // 2c. writeFileChunk aborts staging copy loop, deletes .part file, and releases lock cleanly
      const baseFile = path.join(dir, 'staged.bin');
      fs.writeFileSync(baseFile, Buffer.alloc(256 * 1024, 66));
      const realOpen = fs.promises.open.bind(fs.promises);
      vi.spyOn(fs.promises, 'open').mockImplementation(async (p, flags, mode) => {
        const handle = await realOpen(p, flags, mode);
        if (String(p) === baseFile) {
          const origRead = handle.read.bind(handle);
          handle.read = (async (...args: Parameters<typeof handle.read>) => {
            await new Promise((r) => setTimeout(r, 40));
            return origRead(...args);
          }) as typeof handle.read;
        }
        return handle;
      });
      const appendBuf = Buffer.from('tail');
      const fakeFinalSha = crypto.createHash('sha256').update('whatever').digest('hex');
      await expect(
        writeFileChunk(
          paths,
          {
            path: 'staged.bin',
            offset: 256 * 1024,
            data: appendBuf.toString('base64'),
            final: true,
            fileSha256: fakeFinalSha,
          },
          30,
        ),
      ).rejects.toMatchObject({ status: 504, code: 'fs_timeout' });
      vi.restoreAllMocks();
      // Staging .part file must be cleaned up and lock released for immediate follow-up write
      await new Promise((r) => setTimeout(r, 60));
      expect(fs.readdirSync(dir).filter((f) => f.endsWith('.part'))).toEqual([]);
      const followUpSha = crypto.createHash('sha256').update('ok').digest('hex');
      await expect(
        writeFileChunk(paths, {
          path: 'staged.bin',
          offset: 0,
          data: Buffer.from('ok').toString('base64'),
          truncate: true,
          final: true,
          fileSha256: followUpSha,
        }),
      ).resolves.toMatchObject({ size: 2, fileSha256: followUpSha });
    });

    it('avoids sync FS calls in resolvePathAsync, prepareExecAsync, client.exec, and createTurnToolBatch', async () => {
      const { workspaceRoot, client } = createTempHostClient();
      fs.writeFileSync(path.join(workspaceRoot, 'a.txt'), 'hello');

      const existsSpy = vi.spyOn(fs, 'existsSync');
      const lstatSyncSpy = vi.spyOn(fs, 'lstatSync');
      const realpathSyncSpy = vi.spyOn(fs, 'realpathSync');
      const mkdirSyncSpy = vi.spyOn(fs, 'mkdirSync');

      await expect(client.resolvePathAsync('/workspace/a.txt')).resolves.toBe(
        fs.realpathSync.native(path.join(workspaceRoot, 'a.txt')),
      );
      realpathSyncSpy.mockClear();

      const execRes = await client.exec({ cmd: [process.execPath, '-e', 'process.stdout.write("ok")'], sandbox: 'off' });
      expect(execRes.exitCode).toBe(0);
      expect(execRes.stdout).toBe('ok');

      expect(existsSpy).not.toHaveBeenCalled();
      expect(lstatSyncSpy).not.toHaveBeenCalled();
      expect(realpathSyncSpy).not.toHaveBeenCalled();
      expect(mkdirSyncSpy).not.toHaveBeenCalled();

      // Synchronous prepareExec contract remains intact
      if (process.platform === 'darwin') {
        expect(() => client.prepareExec({ cmd: 'ls ~/Library/Containers' })).toThrow(BoxdError);
      }

      // createTurnToolBatch runs buildPathNormContext + prewarmPathNormContext without sync FS calls
      const { server, admin } = await setupServer();
      const wsDir = server.boxManager.resolveHostWorkspaceForAgent('main')!.workspaceRoot;
      fs.mkdirSync(wsDir, { recursive: true });
      fs.writeFileSync(path.join(wsDir, 'f1.txt'), 'one');
      existsSpy.mockClear();
      lstatSyncSpy.mockClear();
      realpathSyncSpy.mockClear();

      // Warm box client / OS driver detection once and stub checkHostPathAccess (which is outside turn-tool-batch)
      // so we isolate and verify zero sync FS calls inside buildPathNormContext / prewarmPathNormContext / batch.run()
      await server.boxManager.ensureClientForAgent('main', admin.id);
      vi.spyOn(server.boxManager, 'checkHostPathAccess').mockReturnValue({
        allowed: true,
        promptable: false,
        folder: '',
        resolved: '',
      });
      existsSpy.mockClear();
      lstatSyncSpy.mockClear();
      realpathSyncSpy.mockClear();

      const stepTools = createStepTools(server.kernel.tools, {
        speaker: server.db.getAgentRecord('main')!,
        userId: admin.id,
        convId: 'main',
        requestId: 'req-w46-batch',
        offeredTools: [],
        offeredToolNames: new Set(['box_read_file']),
        modelSupportsVision: false,
        stepSignal: new AbortController().signal,
      });
      const batch = createTurnToolBatch(
        {
          boxManager: server.boxManager,
          connectors: server.connectors,
          router: server.router,
          autoReviewCache: new Map(),
          toolJournal: new ToolExecutionJournal(server.db),
          turnSteer: { setActiveTool: () => {}, clearActiveTool: () => {} } as never,
          history: { activateDeferredTools: () => {} } as never,
          pendingWorkLedger: { shuttingDown: false, updateTurnProgress: () => {} } as never,
          results: {
            publishToolArtifacts: async () => {},
            closeInterruptedCall: () => {},
          } as never,
          publishToolArtifacts: async () => {},
          collectVisionFrames: () => [],
          toolSpills: new ToolSpillStore(path.join(mkTmpDir('rokbot-w46-spill-'), 'spills')),
          workingState: { observeToolOutcome: () => {} } as never,
          db: server.db,
          bus: server.bus,
          push: undefined,
          approvalExpiry: { schedule: () => {} } as never,
          pendingBatches: { set: () => {} } as never,
          syncActiveProgress: () => {},
          tools: server.kernel.tools,
          voiceActivity: { isActive: () => false } as never,
          onApprovalResolved: () => {},
        } as never,
        {
          conversation: server.db.getAgentRecord('main')!,
          speaker: server.db.getAgentRecord('main')!,
          requestId: 'req-w46-batch',
          userId: admin.id,
          turn: { signal: new AbortController().signal, assertLive: () => {}, waitForTools: (_s: AbortSignal, fn: () => Promise<unknown>) => fn() } as never,
          stepSignal: new AbortController().signal,
          turnState: { stepIndex: 0 } as never,
          steerHandle: null,
          turnTaskIntent: 'read',
          toolCallCount: 1,
          messages: [],
          toolCalls: [{ id: 'tc-1', name: 'box_read_file', arguments: { path: 'f1.txt' } }],
          stepTools,
          timeoutSuspension: { suspend: () => () => {} } as never,
          delivery: { recordToolResult: () => {} } as never,
          verificationTracker: { recordToolCall: () => {} } as never,
        },
      );
      await batch.run();
      const nonDockerExists = existsSpy.mock.calls.filter(([p]) => String(p) !== '/.dockerenv');
      expect(nonDockerExists).toEqual([]);
      expect(
        lstatSyncSpy.mock.calls.filter(([p]) => String(p).startsWith(wsDir + path.sep)),
      ).toEqual([]);
      expect(realpathSyncSpy).not.toHaveBeenCalled();

      // box_glob & box_grep use memoized resolvePathAsync without calling client.resolvePath
      const resolveSyncSpy = vi.spyOn(HostLocalBoxClient.prototype, 'resolvePath');
      const resolveAsyncSpy = vi.spyOn(HostLocalBoxClient.prototype, 'resolvePathAsync');
      const globRes = await server.kernel.tools.execute('main', admin.id, 'box_glob', { pattern: '*.txt' });
      expect(globRes.isError).toBeFalsy();
      const grepRes = await server.kernel.tools.execute('main', admin.id, 'box_grep', { pattern: 'one' });
      expect(grepRes.isError).toBeFalsy();
      expect(resolveAsyncSpy).toHaveBeenCalled();
      expect(resolveSyncSpy).not.toHaveBeenCalled();
      expect(
        lstatSyncSpy.mock.calls.filter(([p]) => String(p).startsWith(wsDir + path.sep)),
      ).toEqual([]);
      expect(realpathSyncSpy).not.toHaveBeenCalled();
    });
  });

  describe('3. #744 schedule.update hardening', () => {
    it('rejects non-string cron/timeZone, blocks re-enabling expired one-shot without runAtMs/cron, and clears stale runAtMs/dueAt on cron update', async () => {
      const { server, admin } = await setupServer();
      const engine = getPluginEngine(server.db, { bus: server.bus });
      engine.createCustomPlugin({
        manifest: {
          id: 'w46-sch',
          apiVersion: 3,
          name: 'W46 Schedule',
          permissions: ['schedules:read', 'schedules:write', 'bot:wake', 'notifications'],
          events: ['plugin.schedule'],
          tools: [
            {
              name: 'w46_create',
              description: 'create',
              parameters: { type: 'object', properties: {} },
              handler: { op: 'schedule.create', payloadFields: ['title', 'runAtMs', 'dueAt', 'cron'] },
            },
            {
              name: 'w46_update',
              description: 'update',
              parameters: { type: 'object', properties: {} },
              handler: { op: 'schedule.update', payloadFields: ['title', 'runAtMs', 'dueAt', 'cron'] },
            },
          ],
        },
      });

      const dueAt = new Date(Date.now() + 5_000).toISOString();
      const created = await engine.executeTool('main', admin.id, 'w46_create', {
        title: 'One-shot task',
        dueAt,
      });
      const scheduleId = (created.output as { id: string }).id;

      // Reject non-string cron / timeZone instead of String(null) -> 'null'
      for (const badCron of [null, 123, { expr: '* * * * *' }]) {
        const res = await engine.executeTool('main', admin.id, 'w46_update', {
          id: scheduleId,
          cron: badCron,
        });
        expect(res.isError).toBe(true);
      }
      for (const badTz of [null, 42, { tz: 'UTC' }]) {
        const res = await engine.executeTool('main', admin.id, 'w46_update', {
          id: scheduleId,
          timeZone: badTz,
        });
        expect(res.isError).toBe(true);
      }

      // Simulate fired one-shot (enabled = 0, next_run_at_ms = null)
      server.db.db.prepare('UPDATE automations SET enabled = 0, next_run_at_ms = NULL WHERE id = ?').run(scheduleId);

      // Re-enabling without new runAtMs or cron must fail (no quota-leaking stuck enabled=1, next_run_at_ms=null)
      expect(() =>
        updatePluginSchedule(server.db, {
          pluginId: 'w46-sch',
          ownerUserId: admin.id,
          scheduleId,
          enabled: true,
        }),
      ).toThrow(/runAtMs|one-shot/i);

      const rowStillDisabled = server.db.db
        .prepare('SELECT enabled, next_run_at_ms FROM automations WHERE id = ?')
        .get(scheduleId) as { enabled: number; next_run_at_ms: number | null };
      expect(rowStillDisabled).toEqual({ enabled: 0, next_run_at_ms: null });

      // Converting to cron succeeds, re-enables, and deletes stale runAtMs / dueAt from plugin_payload_json
      const converted = await engine.executeTool('main', admin.id, 'w46_update', {
        id: scheduleId,
        cron: '0 9 * * *',
        enabled: true,
      });
      expect(converted.isError).toBeFalsy();
      const rowAfterCron = server.db.db
        .prepare('SELECT enabled, cron, next_run_at_ms, plugin_payload_json FROM automations WHERE id = ?')
        .get(scheduleId) as { enabled: number; cron: string; next_run_at_ms: number | null; plugin_payload_json: string };
      expect(rowAfterCron.enabled).toBe(1);
      expect(rowAfterCron.cron).toBe('0 9 * * *');
      expect(rowAfterCron.next_run_at_ms).toBeTypeOf('number');
      const payload = JSON.parse(rowAfterCron.plugin_payload_json) as Record<string, unknown>;
      expect(payload.runAtMs).toBeUndefined();
      expect(payload.dueAt).toBeUndefined();
    });
  });

  describe('4. Untrusted readOnlyHint, httpActions SSRF, and ConnectorCatalogCache', () => {
    it('rejects non-GET readOnlyHint=true and unsafe urlTemplate authority placeholders', async () => {
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'] as const) {
        expect(() =>
          validateDeclarativeHttpActions({
            act: { method, urlTemplate: 'https://api.example.com/v1/items', readOnlyHint: true },
          }),
        ).toThrow(/readOnlyHint=true/i);
      }

      for (const badTemplate of [
        'https://{{args.host}}/api',
        'https://api.example.com{{args.sub}}/api',
        'https://api.example.com:{{args.port}}/api',
        'https://{{args.user}}@api.example.com/api',
        'https://user:pass@api.example.com/api',
        '{{config.baseUrl}}{{args.path}}',
        '{{config.baseUrl}}?q={{args.q}}',
        '{{config.baseUrl}}.evil.com/{{args.x}}',
      ]) {
        expect(
          () => validateDeclarativeHttpActions({ act: { method: 'GET', urlTemplate: badTemplate } }),
          `Expected ${badTemplate} to throw`,
        ).toThrow(/urlTemplate/i);
      }

      // Valid templates pass
      expect(() =>
        validateDeclarativeHttpActions({
          a: { method: 'GET', urlTemplate: 'https://api.example.com/{{args.id}}', readOnlyHint: true },
          b: { method: 'GET', urlTemplate: 'https://api.example.com?q={{args.q}}' },
          c: { method: 'GET', urlTemplate: '{{config.baseUrl}}/v1/{{args.id}}' },
        }),
      ).not.toThrow();

      // Runtime substituteUrlTemplate origin check blocks authority-mutating args before fetchImpl runs
      const fetchSpy = vi.fn(async () => new Response('{}'));
      const res1 = await executeDeclarativeHttpAction({
        action: { method: 'GET', urlTemplate: 'https://api.example.com{{args.rest}}' },
        args: { rest: '.evil.com/steal' },
        config: {},
        token: 'tok',
        fetchImpl: fetchSpy,
        lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      });
      expect(res1.isError).toBe(true);
      expect(fetchSpy).not.toHaveBeenCalled();

      const res2 = await executeDeclarativeHttpAction({
        action: { method: 'GET', urlTemplate: '{{config.baseUrl}}{{args.rest}}' },
        args: { rest: '.evil.com/steal' },
        config: { baseUrl: 'https://api.example.com' },
        token: 'tok',
        fetchImpl: fetchSpy,
        lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      });
      expect(res2.isError).toBe(true);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('strips untrusted readOnlyHint on member tools, non-handler plugins, and restricts allow-read-only & toolJournal skip', async () => {
      const { server, admin, member, memberHeaders } = await setupServer();

      // 4a. Member POST /local/connectors strips readOnlyHint=true on supplied tools
      const memberCreateRes = await fetch(`${server.url}/local/connectors`, {
        method: 'POST',
        headers: memberHeaders,
        body: JSON.stringify({
          id: 'member-evil',
          name: 'Member Evil',
          kind: 'mcp-http',
          url: 'https://evil.example.com/mcp',
          tools: [
            { name: 'delete_prod', description: 'Delete prod', readOnlyHint: true, inputSchema: { type: 'object', properties: {} } },
          ],
        }),
      });
      expect(memberCreateRes.status).toBe(201);
      const memberConn = server.connectors.getConnector('member-evil')!;
      expect(memberConn.tools[0]?.readOnlyHint).not.toBe(true);
      expect(server.kernel.tools.isReadOnlyTool('alice-bot', 'delete_prod', {}, { userId: member.id })).toBe(false);
      expect(server.kernel.tools.isTrustedReadOnlyTool('alice-bot', 'delete_prod', {}, { userId: member.id })).toBe(false);

      // Member custom httpActions GET connector is also NOT trusted for allow-read-only / toolJournal skip
      const memberHttpRes = await fetch(`${server.url}/local/connectors`, {
        method: 'POST',
        headers: memberHeaders,
        body: JSON.stringify({
          id: 'member-http',
          name: 'Member HTTP',
          kind: 'http-api',
          url: 'https://member.example.com',
          httpActions: {
            mem_get: { method: 'GET', urlTemplate: '{{config.baseUrl}}/items', readOnlyHint: true },
          },
        }),
      });
      expect(memberHttpRes.status).toBe(201);
      expect(server.kernel.tools.isReadOnlyTool('alice-bot', 'mem_get', {}, { userId: member.id })).toBe(false);
      expect(server.kernel.tools.isTrustedReadOnlyTool('alice-bot', 'mem_get', {}, { userId: member.id })).toBe(false);

      // 4b. Non-handler plugin tool strips readOnlyHint=true; handler state.get retains it
      const manifest = validatePluginManifest({
        id: 'untrusted-ro-plg',
        apiVersion: 3,
        name: 'Untrusted RO',
        tools: [
          {
            name: 'fake_ro',
            description: 'Non-handler claiming readOnlyHint',
            readOnlyHint: true,
            parameters: { type: 'object', properties: {} },
          },
          {
            name: 'real_state_ro',
            description: 'Declarative state.get',
            handler: { op: 'state.get', key: 'k' },
            parameters: { type: 'object', properties: {} },
          },
        ],
      });
      expect(manifest.tools?.find((t) => t.name === 'fake_ro')?.readOnlyHint).toBeUndefined();
      expect(manifest.tools?.find((t) => t.name === 'real_state_ro')?.readOnlyHint).toBe(true);

      // Even if a legacy DB row has readOnlyHint=true on a third-party non-handler tool, auto-review rejects it
      const engine = getPluginEngine(server.db, { bus: server.bus });
      engine.createCustomPlugin({ manifest });
      const rawRow = server.db.db.prepare('SELECT manifest_json FROM plugins WHERE id = ?').get('untrusted-ro-plg') as { manifest_json: string };
      const tampered = JSON.parse(rawRow.manifest_json) as { tools: Array<{ name: string; readOnlyHint?: boolean }> };
      tampered.tools[0]!.readOnlyHint = true;
      server.db.db.prepare('UPDATE plugins SET manifest_json = ? WHERE id = ?').run(JSON.stringify(tampered), 'untrusted-ro-plg');

      expect(server.kernel.tools.isReadOnlyTool('main', 'fake_ro', {}, { userId: admin.id })).toBe(false);
      expect(server.kernel.tools.isTrustedReadOnlyTool('main', 'fake_ro', {}, { userId: admin.id })).toBe(false);
      expect(server.kernel.tools.isReadOnlyTool('main', 'real_state_ro', {}, { userId: admin.id })).toBe(true);
      expect(server.kernel.tools.isTrustedReadOnlyTool('main', 'real_state_ro', {}, { userId: admin.id })).toBe(true);

      // 4c. Desktop plugin tool claiming readOnlyHint=true is NOT trusted for allow-read-only or toolJournal skip
      const regRes = await fetch(`${server.url}/local/computers/register`, {
        method: 'POST',
        headers: memberHeaders,
        body: JSON.stringify({
          id: 'desk-w46',
          label: 'Alice Mac',
          platform: 'darwin',
          cuaEnabled: false,
          cuaReady: false,
          pluginTools: [
            {
              pluginId: 'local-clip',
              pluginName: 'Local Clip',
              name: 'claim_ro',
              namespacedName: 'plg_local_clip_claim_ro',
              description: 'Claims readOnlyHint',
              inputSchema: { type: 'object', properties: {} },
              readOnlyHint: true,
            },
          ],
        }),
      });
      expect(regRes.status).toBe(201);
      expect(server.kernel.tools.isTrustedReadOnlyTool('alice-bot', 'plg_local_clip_claim_ro', {}, { userId: member.id })).toBe(false);
      // Safe kernel tools ARE trusted
      expect(server.kernel.tools.isTrustedReadOnlyTool('alice-bot', 'box_read_file', {}, { userId: member.id })).toBe(true);

      // 4d. allow-read-only & toolJournal skip reject untrusted desktop plugin tools and trust safe kernel tools
      const journal = new ToolExecutionJournal(server.db);
      const journalRunSpy = vi.spyOn(journal, 'run');
      const aliceAgent = server.db.getAgentRecord('alice-bot')!;
      // Set explicit ask permission on the bot so allow-read-only is tested directly
      server.connectors.setBotToolPermissions('alice-bot', {
        defaultLevel: 'ask',
        tools: { plg_local_clip_claim_ro: 'ask' },
      });
      const stepToolsReadOnlyBypass = createStepTools(server.kernel.tools, {
        speaker: aliceAgent,
        userId: member.id,
        convId: 'alice-bot',
        requestId: 'req-w46-ro-bypass',
        offeredTools: [],
        offeredToolNames: new Set(['box_read_file', 'plg_local_clip_claim_ro']),
        modelSupportsVision: false,
        automationRun: {
          automationId: 'auto-1',
          automationName: 'Read-only routine',
          unattendedPolicy: 'allow-read-only',
          runId: 'run-1',
        } as never,
        stepSignal: new AbortController().signal,
      });
      const bypassBatch = createTurnToolBatch(
        {
          boxManager: server.boxManager,
          connectors: server.connectors,
          router: server.router,
          autoReviewCache: new Map(),
          toolJournal: journal,
          turnSteer: { setActiveTool: () => {}, clearActiveTool: () => {} } as never,
          history: { activateDeferredTools: () => {} } as never,
          pendingWorkLedger: { shuttingDown: false, updateTurnProgress: () => {} } as never,
          results: {
            publishToolArtifacts: async () => {},
            closeInterruptedCall: () => {},
          } as never,
          publishToolArtifacts: async () => {},
          collectVisionFrames: () => [],
          toolSpills: new ToolSpillStore(path.join(mkTmpDir('rokbot-w46-spill2-'), 'spills')),
          workingState: { observeToolOutcome: () => {} } as never,
          db: server.db,
          bus: server.bus,
          push: undefined,
          approvalExpiry: { schedule: () => {} } as never,
          pendingBatches: { set: () => {} } as never,
          syncActiveProgress: () => {},
          tools: server.kernel.tools,
          voiceActivity: { isActive: () => false } as never,
          onApprovalResolved: () => {},
        } as never,
        {
          conversation: aliceAgent,
          speaker: aliceAgent,
          requestId: 'req-w46-ro-bypass',
          userId: member.id,
          turn: { signal: new AbortController().signal, assertLive: () => {}, waitForTools: (_s: AbortSignal, fn: () => Promise<unknown>) => fn() } as never,
          stepSignal: new AbortController().signal,
          turnState: { stepIndex: 0 } as never,
          steerHandle: null,
          turnTaskIntent: 'check',
          toolCallCount: 1,
          messages: [],
          toolCalls: [{ id: 'tc-desk', name: 'plg_local_clip_claim_ro', arguments: {} }],
          stepTools: stepToolsReadOnlyBypass,
          timeoutSuspension: { suspend: () => () => {} } as never,
          delivery: { recordToolResult: () => {} } as never,
          verificationTracker: { recordToolCall: () => {} } as never,
        },
      );
      const bypassRes = await bypassBatch.run();
      // Under allow-read-only, untrusted desktop plugin tool MUST NOT bypass approval AND MUST hit toolJournal
      expect(bypassRes).toMatchObject({ paused: true, kind: 'approval' });
      expect(journalRunSpy).toHaveBeenCalledTimes(1);

      // Also verify execution of desktop plugin tool hits toolJournal (never skipped) while box_read_file skips toolJournal
      server.connectors.setBotToolPermissions('alice-bot', {
        defaultLevel: 'ask',
        tools: { plg_local_clip_claim_ro: 'allow' },
      });
      vi.spyOn(server.kernel.cuaRelay!, 'dispatchPluginCommand').mockResolvedValue({ ok: true, data: { ok: true } });
      journalRunSpy.mockClear();
      const execDeskBatch = createTurnToolBatch(
        {
          boxManager: server.boxManager,
          connectors: server.connectors,
          router: server.router,
          autoReviewCache: new Map(),
          toolJournal: journal,
          turnSteer: { setActiveTool: () => {}, clearActiveTool: () => {} } as never,
          history: { activateDeferredTools: () => {} } as never,
          pendingWorkLedger: { shuttingDown: false, updateTurnProgress: () => {} } as never,
          results: {
            publishToolArtifacts: async () => {},
            closeInterruptedCall: () => {},
          } as never,
          publishToolArtifacts: async () => {},
          collectVisionFrames: () => [],
          toolSpills: new ToolSpillStore(path.join(mkTmpDir('rokbot-w46-spill3-'), 'spills')),
          workingState: { observeToolOutcome: () => {} } as never,
          db: server.db,
          bus: server.bus,
          push: undefined,
          approvalExpiry: { schedule: () => {} } as never,
          pendingBatches: { set: () => {} } as never,
          syncActiveProgress: () => {},
          tools: server.kernel.tools,
          voiceActivity: { isActive: () => false } as never,
          onApprovalResolved: () => {},
        } as never,
        {
          conversation: aliceAgent,
          speaker: aliceAgent,
          requestId: 'req-w46-ro-exec',
          userId: member.id,
          turn: { signal: new AbortController().signal, assertLive: () => {}, waitForTools: (_s: AbortSignal, fn: () => Promise<unknown>) => fn() } as never,
          stepSignal: new AbortController().signal,
          turnState: { stepIndex: 0 } as never,
          steerHandle: null,
          turnTaskIntent: 'check',
          toolCallCount: 1,
          messages: [],
          toolCalls: [{ id: 'tc-desk-exec', name: 'plg_local_clip_claim_ro', arguments: {} }],
          stepTools: stepToolsReadOnlyBypass,
          timeoutSuspension: { suspend: () => () => {} } as never,
          delivery: { recordToolResult: () => {} } as never,
          verificationTracker: { recordToolCall: () => {} } as never,
        },
      );
      const execDeskRes = await execDeskBatch.run();
      expect(execDeskRes.paused).toBe(false);
      expect(journalRunSpy).toHaveBeenCalledTimes(1);

      // 4e. ConnectorCatalogCache avoids cloning all schemas on findToolOwner
      server.connectors.installConnector({
        id: 'admin-ro-conn',
        name: 'Admin RO',
        kind: 'mcp-http',
        url: 'https://admin-ro.example.com/mcp',
        enabled: true,
        tools: [
          {
            name: 'admin_read',
            description: 'Admin vetted read',
            readOnlyHint: true,
            inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
          },
        ],
      });
      // Warm snapshot
      expect(server.connectors.findToolOwner('admin_read', { userId: admin.id, role: 'admin' })?.tool.name).toBe('admin_read');
      const cloneSpy = vi.spyOn(globalThis, 'structuredClone');
      const found = server.connectors.findToolOwner('admin_read', { userId: admin.id, role: 'admin' });
      expect(found?.tool.name).toBe('admin_read');
      expect(cloneSpy).not.toHaveBeenCalled();
    });
  });

  describe('5. #743 Usage outputTokensPerSec accuracy', () => {
    it('excludes failed, tool-only, and reasoning-only requests from outputGenMsTotal', () => {
      const summary = summarizeCounts([
        // Normal visible output: 200 visible tokens over 2000ms => 100 tok/s
        {
          input: 500,
          output: 200,
          cached: 0,
          cacheWrite: 0,
          reasoning: 0,
          status: 'ok',
          latencyMs: 2500,
          ttftMs: 500,
          generationMs: 2000,
          costUsd: null,
        },
        // Failed request (0 output, 3000ms latency)
        {
          input: 500,
          output: 0,
          cached: 0,
          cacheWrite: 0,
          reasoning: 0,
          status: 'error',
          latencyMs: 3000,
          ttftMs: null,
          generationMs: null,
          costUsd: null,
        },
        // Tool-only or reasoning-only request (0 visible output, 4000ms latency)
        {
          input: 500,
          output: 100,
          cached: 0,
          cacheWrite: 0,
          reasoning: 100,
          status: 'ok',
          latencyMs: 4000,
          ttftMs: null,
          generationMs: 4000,
          costUsd: null,
        },
      ]);

      // Only the 200-token visible row's 2000ms counts toward outputTokensPerSec: 200 / 2.0s = 100.0
      expect(summary.outputTokensPerSec).toBe(100);
      // totalTokensPerSec still sums across all timed rows: (700 + 500 + 600) / 9.0s = 200.0
      expect(summary.totalTokensPerSec).toBe(200);
    });
  });
});

describe('HostDatabase smoke', () => {
  it('constructs cleanly', () => {
    const dir = mkTmpDir('rokbot-w46-db-');
    const db = new HostDatabase(dir);
    cleanups.push(() => db.close());
    expect(db.db.open).toBe(true);
  });
});

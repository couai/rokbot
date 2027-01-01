import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CodingWorkbenchService, type WorkbenchEvent } from '../src/main/coding-workbench/index.js';
import {
  getGitDiff,
  parsePorcelainLine,
  parsePorcelainZOutput,
  unescapeGitCQuotedPath,
} from '../src/main/coding-workbench/workspace.js';
import {
  CUA_INDICATOR_DELAY_MS,
  CuaIndicatorVisibilityController,
  getEarliestActiveTaskStartMs,
} from '../src/main/cua-indicator-visibility.js';
import {
  clearLegacyMediaMetaCache,
  LEGACY_MEDIA_META_TTL_MS,
  serveAttachmentViaRpcChunks,
} from '../src/main/legacy-media-stream.js';
import { NotificationPreferencesStore } from '../src/main/notifications.js';
import type { CuaDriverSnapshot } from '../src/shared/desktop-bridge.js';

const execFileAsync = promisify(execFile);

const FAKE_APPROVAL_CODEX_SCRIPT = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
let activeTurn = null;
let activeThread = null;
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { userAgent: 'fake-codex/0.175.0' } });
    return;
  }
  if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
    activeThread = (msg.params && msg.params.threadId) || 'thr-w65';
    send({ id: msg.id, result: { thread: { id: activeThread } } });
    return;
  }
  if (msg.method === 'turn/start') {
    activeTurn = 'turn-w65';
    send({ id: msg.id, result: { turn: { id: activeTurn } } });
    send({ method: 'turn/started', params: { threadId: msg.params.threadId, turn: { id: activeTurn } } });
    const prompt = (msg.params.input && msg.params.input[0] && msg.params.input[0].text) || '';
    if (prompt.includes('APPROVE_HOLD')) {
      send({
        id: 'srv-w65-1',
        method: 'item/commandExecution/requestApproval',
        params: { command: ['echo', 'hold'], cwd: msg.params.cwd, reason: 'Hold for approval' },
      });
      return;
    }
    send({ method: 'item/completed', params: { item: { id: 'msg-w65', type: 'agentMessage', text: 'done:' + prompt } } });
    send({ method: 'turn/completed', params: { threadId: msg.params.threadId, turn: { id: activeTurn, status: 'completed' } } });
    return;
  }
  if (msg.id === 'srv-w65-1') {
    const decision = msg.result && msg.result.decision;
    send({ method: 'item/completed', params: { item: { id: 'msg-app', type: 'agentMessage', text: 'decision=' + decision } } });
    send({ method: 'turn/completed', params: { threadId: activeThread, turn: { id: activeTurn, status: 'completed' } } });
  }
});
`;

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 5000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = fn();
    if (v !== undefined) return v;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('waitFor timed out');
}

describe('Wave 65 Desktop Hardening', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    clearLegacyMediaMetaCache();
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }).catch(() => {});
    }
  });

  describe('P1 #1: CodingWorkbench sendTurn & revertCheckpoint guard during awaiting_approval', () => {
    it('rejects sendTurn and revertCheckpoint while thread is awaiting_approval and resumes cleanly once resolved', async () => {
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-w65-wb-data-'));
      const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-w65-wb-repo-'));
      tempDirs.push(dataDir, repoDir);

      await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir });
      await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
      await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
      await fs.writeFile(path.join(repoDir, 'a.txt'), 'v1\n', 'utf8');
      await execFileAsync('git', ['add', '-A'], { cwd: repoDir });
      await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoDir });

      const scriptPath = path.join(dataDir, 'fake-codex.cjs');
      await fs.writeFile(scriptPath, FAKE_APPROVAL_CODEX_SCRIPT, 'utf8');

      const events: WorkbenchEvent[] = [];
      const service = new CodingWorkbenchService(dataDir, (ev) => events.push(ev), {
        codexExecutable: process.execPath,
        codexArgs: [scriptPath],
      });

      try {
        const proj = await service.addProject(repoDir);
        const thread = await service.createThread({
          projectId: proj.id,
          engine: 'codex',
          permissionMode: 'acceptEdits',
        });

        await service.sendTurn({ threadId: thread.id, prompt: 'APPROVE_HOLD' });
        await waitFor(() =>
          events.find((e) => e.type === 'approval_requested' && e.threadId === thread.id),
        );

        const snapDuringApproval = await service.getSnapshot();
        const activeThread = snapDuringApproval.threads.find((t) => t.id === thread.id);
        expect(activeThread?.status).toBe('awaiting_approval');
        const cpId = activeThread?.checkpoints?.[0]?.id;
        expect(cpId).toBeTruthy();

        await expect(
          service.sendTurn({ threadId: thread.id, prompt: 'Concurrent follow-up' }),
        ).rejects.toThrow(/approval/i);

        await expect(
          service.revertCheckpoint(thread.id, cpId!),
        ).rejects.toThrow(/approval/i);

        expect(service.resolveApproval(`${thread.id}:srv-w65-1`, 'accept')).toBe(true);
        await waitFor(() =>
          events.find((e) => e.type === 'turn_completed' && e.threadId === thread.id && e.status === 'completed'),
        );

        await expect(service.revertCheckpoint(thread.id, cpId!)).resolves.toMatchObject({
          id: thread.id,
          status: 'completed',
        });
        await expect(
          service.sendTurn({ threadId: thread.id, prompt: 'After approval' }),
        ).resolves.toBeUndefined();
      } finally {
        service.dispose();
      }
    });
  });

  describe('P1 #7: legacy-media-stream TTL, totalSize invalidation, and resetCrossAccountSessionState wiring', () => {
    it('wires clearLegacyMediaMetaCache() into resetCrossAccountSessionState in index.ts', async () => {
      const indexSrc = await fs.readFile(path.resolve(process.cwd(), 'src/main/index.ts'), 'utf8');
      expect(indexSrc).toContain("import { clearLegacyMediaMetaCache, serveAttachmentViaRpcChunks } from './legacy-media-stream.js'");
      const helperIdx = indexSrc.indexOf('const resetCrossAccountSessionState = async () =>');
      const pairIdx = indexSrc.indexOf('IPC.ACCOUNTS_PAIR,');
      expect(helperIdx).toBeGreaterThan(-1);
      expect(pairIdx).toBeGreaterThan(helperIdx);
      const helperBlock = indexSrc.slice(helperIdx, pairIdx);
      expect(helperBlock).toContain('clearLegacyMediaMetaCache()');
    });

    it('expires cached metadata after LEGACY_MEDIA_META_TTL_MS and refreshes changed file size', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(1_000_000);
      clearLegacyMediaMetaCache();

      let currentPayload = Buffer.from('0123456789');
      const rpc = vi.fn(async (_method: string, args: unknown) => {
        const a = args as { offset: number; length: number };
        const slice = currentPayload.subarray(a.offset, a.offset + a.length);
        return {
          bytesBase64: slice.toString('base64'),
          totalSize: currentPayload.byteLength,
          mime: 'video/mp4',
        };
      }) as unknown as <T = unknown>(method: string, args?: unknown) => Promise<T>;

      // Initial HEAD caches totalSize=10
      const head1 = await serveAttachmentViaRpcChunks({
        rpc,
        cacheKey: 'http://legacy:8000',
        agentId: 'bot-1',
        rawPath: '/tmp/video.mp4',
        method: 'HEAD',
        rangeHeader: null,
      });
      expect(head1.headers.get('Content-Length')).toBe('10');
      expect(rpc).toHaveBeenCalledTimes(1);

      // Update file size on host while still within TTL -> HEAD still hits cache
      currentPayload = Buffer.from('0123456789ABCDEFGHIJ');
      vi.advanceTimersByTime(LEGACY_MEDIA_META_TTL_MS - 1000);
      const head2 = await serveAttachmentViaRpcChunks({
        rpc,
        cacheKey: 'http://legacy:8000',
        agentId: 'bot-1',
        rawPath: '/tmp/video.mp4',
        method: 'HEAD',
        rangeHeader: null,
      });
      expect(head2.headers.get('Content-Length')).toBe('10');
      expect(rpc).toHaveBeenCalledTimes(1);

      // Advance past TTL -> re-probes and picks up totalSize=20
      vi.advanceTimersByTime(1000);
      const head3 = await serveAttachmentViaRpcChunks({
        rpc,
        cacheKey: 'http://legacy:8000',
        agentId: 'bot-1',
        rawPath: '/tmp/video.mp4',
        method: 'HEAD',
        rangeHeader: null,
      });
      expect(head3.headers.get('Content-Length')).toBe('20');
      expect(rpc).toHaveBeenCalledTimes(2);
    });

    it('invalidates metaCache entry when an RPC chunk read observes a changed totalSize', async () => {
      clearLegacyMediaMetaCache();
      let currentPayload = Buffer.from('0123456789');
      const rpc = vi.fn(async (_method: string, args: unknown) => {
        const a = args as { offset: number; length: number };
        const slice = currentPayload.subarray(a.offset, a.offset + a.length);
        return {
          bytesBase64: slice.toString('base64'),
          totalSize: currentPayload.byteLength,
          mime: 'video/mp4',
        };
      }) as unknown as <T = unknown>(method: string, args?: unknown) => Promise<T>;

      // Probe & cache totalSize=10
      const head1 = await serveAttachmentViaRpcChunks({
        rpc,
        cacheKey: 'http://legacy:8000',
        agentId: 'bot-1',
        rawPath: '/tmp/changing.mp4',
        method: 'HEAD',
        rangeHeader: null,
      });
      expect(head1.headers.get('Content-Length')).toBe('10');

      // Grow file on host to 25 bytes before next Range GET (within TTL)
      currentPayload = Buffer.from('0123456789ABCDEFGHIJKLMNO');
      const rangeRes = await serveAttachmentViaRpcChunks({
        rpc,
        cacheKey: 'http://legacy:8000',
        agentId: 'bot-1',
        rawPath: '/tmp/changing.mp4',
        method: 'GET',
        rangeHeader: 'bytes=0-4',
      });
      expect(await rangeRes.text()).toBe('01234');

      // Subsequent HEAD (still within TTL) must see invalidated cache and re-probe totalSize=25
      const head2 = await serveAttachmentViaRpcChunks({
        rpc,
        cacheKey: 'http://legacy:8000',
        agentId: 'bot-1',
        rawPath: '/tmp/changing.mp4',
        method: 'HEAD',
        rangeHeader: null,
      });
      expect(head2.headers.get('Content-Length')).toBe('25');
    });
  });

  describe('P2 #1: NotificationPreferencesStore serialized persist() & wx tmp cleanup', () => {
    it('serializes concurrent update() calls with randomized wx tmp files and leaves no tmp debris', async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-w65-notif-'));
      tempDirs.push(dir);
      const filePath = path.join(dir, 'notifications.json');
      const store = new NotificationPreferencesStore(filePath);

      const writeSpy = vi.spyOn(fs, 'writeFile');

      await Promise.all([
        store.update({ enabled: false }),
        store.update({ playSound: false }),
        store.update({ frequency: 'task-complete' }),
        store.update({ showBadge: false }),
        store.update({ customSoundName: 'bell.wav', customSoundPath: '/tmp/bell.wav' }),
      ]);

      expect(writeSpy).toHaveBeenCalled();
      const tmpPaths = new Set<string>();
      for (const call of writeSpy.mock.calls) {
        const [tmpPath, , options] = call as [string, string, { encoding?: string; mode?: number; flag?: string }];
        expect(tmpPath).toMatch(/notifications\.json\.tmp-\d+-\d+-[0-9a-f]{8}$/);
        expect(options).toEqual({ encoding: 'utf8', mode: 0o600, flag: 'wx' });
        tmpPaths.add(tmpPath);
      }
      expect(tmpPaths.size).toBe(writeSpy.mock.calls.length);

      const entries = await fs.readdir(dir);
      expect(entries).toEqual(['notifications.json']);

      const reloaded = new NotificationPreferencesStore(filePath);
      expect(await reloaded.load()).toMatchObject({
        enabled: false,
        playSound: false,
        frequency: 'task-complete',
        showBadge: false,
        customSoundName: 'bell.wav',
        customSoundPath: '/tmp/bell.wav',
      });
    });

    it('unlinks failed tmp file and keeps persistChain healthy after a rename failure', async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-w65-notif-err-'));
      tempDirs.push(dir);
      const filePath = path.join(dir, 'notifications.json');
      const store = new NotificationPreferencesStore(filePath);

      const renameSpy = vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('simulated rename failure'));
      await expect(store.update({ enabled: false })).rejects.toThrow('simulated rename failure');
      expect(renameSpy).toHaveBeenCalledTimes(1);
      renameSpy.mockRestore();

      const entriesAfterErr = await fs.readdir(dir);
      expect(entriesAfterErr.filter((f) => f.includes('.tmp-'))).toEqual([]);

      await expect(store.update({ playSound: false })).resolves.toMatchObject({
        enabled: false,
        playSound: false,
      });

      const reloaded = new NotificationPreferencesStore(filePath);
      expect(await reloaded.load()).toMatchObject({
        enabled: false,
        playSound: false,
      });
    });
  });

  describe('P2 #2: getEarliestActiveTaskStartMs missing-timestamp anti-flash guard', () => {
    it('never returns 0 on partial running snapshots missing startedAtMs and updatedAtMs', () => {
      const partialSnap = { running: true, emergencyStopped: false } as unknown as CuaDriverSnapshot;
      const startMs = getEarliestActiveTaskStartMs(partialSnap);
      expect(startMs).not.toBe(0);
      expect(typeof startMs).toBe('number');
      expect(startMs).toBeGreaterThan(0);

      expect(getEarliestActiveTaskStartMs(partialSnap, 42_000)).toBe(42_000);
      expect(
        getEarliestActiveTaskStartMs({
          running: true,
          emergencyStopped: false,
          activeTask: { action: 'cua_click', summary: 'x', startedAtMs: Number.NaN },
          updatedAtMs: Number.NaN,
        } as unknown as CuaDriverSnapshot),
      ).toBeGreaterThan(0);
      expect(getEarliestActiveTaskStartMs({ running: false, emergencyStopped: false } as unknown as CuaDriverSnapshot)).toBeNull();
    });

    it('delays indicator visibility across repeated partial snapshots and suppresses fast partial runs', () => {
      vi.useFakeTimers();
      vi.setSystemTime(100_000);
      const onShow = vi.fn();
      const onHide = vi.fn();
      const ctrl = new CuaIndicatorVisibilityController({
        delayMs: CUA_INDICATOR_DELAY_MS,
        onShow,
        onHide,
      });

      const partialRunning = { running: true, emergencyStopped: false } as unknown as CuaDriverSnapshot;
      ctrl.update(partialRunning);
      expect(onShow).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1500);
      ctrl.update({ ...partialRunning });
      expect(onShow).not.toHaveBeenCalled();

      // Stop before delayMs -> never flashes
      ctrl.update({ running: false, emergencyStopped: false } as unknown as CuaDriverSnapshot);
      vi.advanceTimersByTime(5000);
      expect(onShow).not.toHaveBeenCalled();

      // Long-running partial snapshots -> shows only once delayMs elapses
      ctrl.update(partialRunning);
      expect(onShow).not.toHaveBeenCalled();
      vi.advanceTimersByTime(CUA_INDICATOR_DELAY_MS - 1);
      expect(onShow).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(onShow).toHaveBeenCalledTimes(1);
      expect(ctrl.isVisible()).toBe(true);
      ctrl.dispose();
    });
  });

  describe('P2 #3: NUL-delimited and C-unescaped Git porcelain paths in CodingWorkbench', () => {
    it('unescapes C-quoted octal UTF-8, escape sequences, and quoted renames in parsePorcelainLine', () => {
      expect(unescapeGitCQuotedPath('"\\344\\270\\255\\346\\226\\207\\t\\"q\\"\\\\s.txt"')).toBe(
        '中文\t"q"\\s.txt',
      );
      expect(parsePorcelainLine('?? "\\344\\270\\255\\346\\226\\207 \\"file\\".txt"')).toEqual({
        code: '?',
        relPath: '中文 "file".txt',
      });
      expect(parsePorcelainLine('R  "old -> 1.txt" -> "\\346\\226\\260\\346\\226\\207\\344\\273\\266.txt"')).toEqual({
        code: 'R',
        relPath: '新文件.txt',
      });
      expect(
        parsePorcelainZOutput('R  中文 new "file".txt\0old.txt\0?? 未跟踪 文件.txt\0'),
      ).toEqual([
        { code: 'R', relPath: '中文 new "file".txt' },
        { code: '?', relPath: '未跟踪 文件.txt' },
      ]);
    });

    it('getGitDiff handles non-ASCII UTF-8 filenames, quotes, spaces, and renames without corruption', async () => {
      const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-w65-git-utf8-'));
      tempDirs.push(repo);

      await execFileAsync('git', ['init', '-b', 'main'], { cwd: repo });
      await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
      await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: repo });
      await fs.writeFile(path.join(repo, 'old.txt'), 'before\n', 'utf8');
      await fs.writeFile(path.join(repo, '日本語.txt'), 'v1\n', 'utf8');
      await execFileAsync('git', ['add', '-A'], { cwd: repo });
      await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repo });

      // Modify tracked non-ASCII file, rename to non-ASCII + quotes, add untracked non-ASCII file
      await fs.writeFile(path.join(repo, '日本語.txt'), 'v2\n', 'utf8');
      await fs.rename(path.join(repo, 'old.txt'), path.join(repo, '重命名 "目标".txt'));
      await execFileAsync('git', ['add', '-A'], { cwd: repo });
      await fs.writeFile(path.join(repo, '未跟踪 文件.txt'), 'hello utf8\n', 'utf8');

      const diffs = await getGitDiff(repo);
      const paths = diffs.map((d) => d.path).sort();
      expect(paths).toEqual(['日本語.txt', '未跟踪 文件.txt', '重命名 "目标".txt'].sort());

      const untracked = diffs.find((d) => d.path === '未跟踪 文件.txt');
      expect(untracked?.status).toBe('?');
      expect(untracked?.patch).toContain('+hello utf8');

      const modified = diffs.find((d) => d.path === '日本語.txt');
      expect(modified?.patch).toContain('+v2');
    });
  });
});

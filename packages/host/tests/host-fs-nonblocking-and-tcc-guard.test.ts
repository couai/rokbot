import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoxdError } from '../src/box/boxd-types.js';
import { HostLocalBoxClient, assertNotProtectedHostPath, isMacosTccProtectedPath } from '../src/box/host-local-box.js';
import { withFsTimeout } from '../src/box/local/files.js';
import { detectMacosTccShellAccess } from '../src/box/os-sandbox.js';
import * as atomicFs from '../src/kernel/engine/atomic-fs.js';
import { PendingWorkLedger } from '../src/kernel/turn-continuity.js';

const cleanups: Array<() => void> = [];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

function createTempHostClient(opts?: { fullFs?: boolean }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-fs-tcc-'));
  const workspaceRoot = path.join(root, 'workspace');
  const agentHomeDir = path.join(root, 'home');
  const hostDataDir = path.join(root, 'data');
  fs.mkdirSync(workspaceRoot, { recursive: true });
  fs.mkdirSync(agentHomeDir, { recursive: true });
  fs.mkdirSync(hostDataDir, { recursive: true });
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const client = new HostLocalBoxClient({
    agentId: 'test-bot',
    workspaceRoot,
    agentHomeDir,
    allowedRoots: [workspaceRoot],
    fullFs: opts?.fullFs ?? true,
    guiEnabled: false,
    vncAvailable: false,
    blockedPaths: [],
    hostDataDir,
  });
  return { root, workspaceRoot, agentHomeDir, hostDataDir, client };
}

describe('host non-blocking local fs and macOS TCC guard', () => {
  it('blocks macOS TCC-protected app/privacy data paths without false positives', () => {
    const darwin = { platform: 'darwin' as const, allowMacosAppData: false };
    expect(isMacosTccProtectedPath('/Users/alice/Library/Containers/com.apple.Notes/Data', darwin)).toBe('Library/Containers');
    expect(isMacosTccProtectedPath('/Users/alice/library/group containers/foo', darwin)).toBe('Library/Group Containers');
    expect(isMacosTccProtectedPath('/System/Volumes/Data/Users/alice/Library/Daemon Containers/x', darwin)).toBe('Library/Daemon Containers');
    expect(isMacosTccProtectedPath('/Users/alice/Library/Messages/chat.db', darwin)).toBe('Library/Messages');
    expect(isMacosTccProtectedPath('/Users/alice/Library/Mail', darwin)).toBe('Library/Mail');
    expect(isMacosTccProtectedPath('/Users/alice/Library/Application Support/com.apple.TCC/TCC.db', darwin)).toBe('Library/Application Support/com.apple.TCC');
    expect(isMacosTccProtectedPath('/Library/Application Support/com.apple.TCC/TCC.db', darwin)).toBe('/Library/Application Support/com.apple.TCC');

    expect(() =>
      assertNotProtectedHostPath('/Users/alice/Library/Containers/com.apple.Notes/Data', [], darwin),
    ).toThrow(BoxdError);

    // Sibling names, normal App Support dirs, LaunchAgents, Caches, and external volumes remain allowed.
    expect(isMacosTccProtectedPath('/Users/alice/Library/ContainersExtra/foo', darwin)).toBeNull();
    expect(isMacosTccProtectedPath('/Users/alice/Library/Application Support/RokBotDesktop', darwin)).toBeNull();
    expect(isMacosTccProtectedPath('/Users/alice/Library/Application Support/prokbot-tunnel', darwin)).toBeNull();
    expect(isMacosTccProtectedPath('/Users/alice/Library/LaunchAgents/dev.rokbot.host-v2.plist', darwin)).toBeNull();
    expect(isMacosTccProtectedPath('/Users/alice/Library/Caches/foo', darwin)).toBeNull();
    expect(isMacosTccProtectedPath('/Volumes/ORICO/rokbot-host/workspace/a.txt', darwin)).toBeNull();

    // Respects opt-in env/flag and non-darwin platforms.
    expect(isMacosTccProtectedPath('/Users/alice/Library/Containers/foo', { platform: 'darwin', allowMacosAppData: true })).toBeNull();
    expect(isMacosTccProtectedPath('/Users/alice/Library/Containers/foo', { platform: 'linux', allowMacosAppData: false })).toBeNull();

    vi.stubEnv('ROKBOT_ALLOW_MACOS_APP_DATA', '1');
    expect(isMacosTccProtectedPath('/Users/alice/Library/Containers/foo', { platform: 'darwin' })).toBeNull();
  });

  it('denies protected paths BEFORE calling lstat/realpath/open on disk', async () => {
    const { client } = createTempHostClient({ fullFs: true });
    const target = process.platform === 'darwin'
      ? '/Users/alice/Library/Containers/com.apple.Notes/Data'
      : '/dev/tty';

    const lstatSyncSpy = vi.spyOn(fs, 'lstatSync');
    const lstatAsyncSpy = vi.spyOn(fs.promises, 'lstat');
    const openAsyncSpy = vi.spyOn(fs.promises, 'open');

    const probe = client.probePathAccess(target);
    expect(probe.allowed).toBe(false);
    expect(probe.promptable).toBe(false);
    expect(lstatSyncSpy).not.toHaveBeenCalledWith(target, expect.anything());
    expect(lstatSyncSpy).not.toHaveBeenCalledWith(target);

    await expect(client.statFile(target, true)).rejects.toMatchObject({ status: 403, code: 'path_forbidden' });
    await expect(client.readFileChunk(target, 0, 64)).rejects.toMatchObject({ status: 403, code: 'path_forbidden' });

    expect(lstatAsyncSpy).not.toHaveBeenCalled();
    expect(openAsyncSpy).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === 'win32')('does not block when stat/read/write targets a POSIX FIFO', async () => {
    const { workspaceRoot, client } = createTempHostClient({ fullFs: true });
    const fifoPath = path.join(workspaceRoot, 'hang.pipe');
    execFileSync('mkfifo', [fifoPath]);

    const t0 = Date.now();
    const stat = await client.statFile(fifoPath, true);
    expect(stat).toMatchObject({ exists: true, type: 'other' });
    expect(stat).not.toHaveProperty('sha256');

    await expect(client.readFileChunk(fifoPath, 0, 64)).rejects.toMatchObject({
      status: 400,
      code: 'bad_request',
      message: expect.stringMatching(/Not a regular file/),
    });
    await expect(
      client.writeFileChunk({ path: fifoPath, offset: 0, data: Buffer.from('x').toString('base64') }),
    ).rejects.toMatchObject({
      status: 400,
      code: 'bad_request',
      message: expect.stringMatching(/Not a regular file/),
    });

    expect(Date.now() - t0).toBeLessThan(500);
  });

  it('times out hung async fs operations without blocking the event loop', async () => {
    let tickFired = false;
    const timer = setTimeout(() => {
      tickFired = true;
    }, 10);
    try {
      await expect(
        withFsTimeout(() => new Promise<never>(() => {}), 'hung-open-test', 50),
      ).rejects.toMatchObject({
        status: 504,
        code: 'fs_timeout',
      });
      expect(tickFired).toBe(true);
    } finally {
      clearTimeout(timer);
    }
  });

  it('blocks local shell commands targeting macOS TCC paths while allowing safe/remote commands', () => {
    const darwin = { platform: 'darwin' as const, allowMacosAppData: false };
    expect(detectMacosTccShellAccess('ls ~/Library/Containers', darwin).blocked).toBe(true);
    expect(detectMacosTccShellAccess('cat "$HOME/Library/Group Containers/foo"', darwin).blocked).toBe(true);
    expect(detectMacosTccShellAccess('sqlite3 /Users/bob/Library/Messages/chat.db', darwin).blocked).toBe(true);
    expect(detectMacosTccShellAccess('cat /Library/Application\\ Support/com.apple.TCC/TCC.db', darwin).blocked).toBe(true);

    expect(detectMacosTccShellAccess('git grep "Library/Containers" packages/host/', darwin).blocked).toBe(false);
    expect(detectMacosTccShellAccess('ls ~/Library/Application Support/prokbot-tunnel', darwin).blocked).toBe(false);
    expect(detectMacosTccShellAccess('ls ~/Library/LaunchAgents', darwin).blocked).toBe(false);
    expect(detectMacosTccShellAccess("ssh mbp 'ls ~/Library/Containers'", darwin).blocked).toBe(false);
    expect(detectMacosTccShellAccess('ls ~/Library/Containers', { platform: 'darwin', allowMacosAppData: true }).blocked).toBe(false);
    expect(detectMacosTccShellAccess('ls ~/Library/Containers', { platform: 'linux', allowMacosAppData: false }).blocked).toBe(false);

    if (process.platform === 'darwin') {
      const { client } = createTempHostClient({ fullFs: true });
      expect(() => client.prepareExec({ cmd: 'ls ~/Library/Containers' })).toThrow(BoxdError);
    }
  });

  it('flushes PendingWorkLedger mirror asynchronously and coalesces rapid updates', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-ledger-async-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const mirrorPath = path.join(dir, 'pending-work-handoff.json');
    const scope = new Map<string, unknown>();
    const fakeDb = {
      dataDir: dir,
      getJsonScope: <T>(k: string, fallback: T): T => (scope.has(k) ? (scope.get(k) as T) : fallback),
      setJsonScope: (k: string, v: unknown) => {
        scope.set(k, v);
      },
    };
    const syncSpy = vi.spyOn(atomicFs, 'atomicWriteJsonSync');
    const ledger = new PendingWorkLedger(fakeDb, 'boot-async', { mirrorPath });

    const k1 = ledger.beginTurn('main', 'w1', 'first prompt', 1_000);
    ledger.updateTurnProgress(k1, { lastActivity: 'box_exec', toolCallCount: 1 }, 1_001);
    ledger.updateTurnProgress(k1, { lastActivity: 'box_read_file', toolCallCount: 2 }, 1_002);
    ledger.heartbeat(1_003);

    expect(syncSpy).not.toHaveBeenCalled();

    await ledger.drainMirror();
    const persisted = JSON.parse(fs.readFileSync(mirrorPath, 'utf8')) as {
      heartbeatAtMs: number;
      pending: Array<{ workId: string; lastActivity: string; toolCallCount: number }>;
    };
    expect(persisted.heartbeatAtMs).toBe(1_003);
    expect(persisted.pending).toHaveLength(1);
    expect(persisted.pending[0]).toMatchObject({
      workId: 'w1',
      lastActivity: 'box_read_file',
      toolCallCount: 2,
    });
    expect(fs.readdirSync(dir).filter((name) => name.startsWith('.pending-work-handoff.'))).toEqual([]);
  });
});

import type { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostCuaExecutor } from '../src/box/host-cua-driver.js';
import { createHostOsDriver, type HostOsDriver } from '../src/box/host-os-drivers.js';
import { WindowsCuaWorkerClient } from '../src/box/win-cua-worker.js';

function makeFakeOsDriver(overrides: Partial<HostOsDriver> = {}): HostOsDriver {
  return {
    platform: 'darwin',
    hasTryCuaDriver: false,
    getCapabilities: () => ({
      available: true,
      backend: 'macos',
      inputEngine: 'macos-cgevent',
    }),
    getDisplays: async () => [
      { id: 'display-1', name: 'Main', x: 0, y: 0, width: 1440, height: 900, scaleFactor: 2, isPrimary: true },
    ],
    getPermissions: async () => ({
      accessibility: 'granted',
      screenRecording: 'granted',
      platform: 'darwin',
      canPrompt: false,
    }),
    screenshot: async () => ({
      bytes: Buffer.from('img'),
      contentType: 'image/png',
      width: 1440,
      height: 900,
      logicalWidth: 1440,
      logicalHeight: 900,
      scaleFactor: 1,
      displayId: 'display-1',
    }),
    listWindows: async () => [],
    getActiveWindow: async () => null,
    focusWindow: async () => true,
    launchApp: async () => ({ launched: true, appName: 'App' }),
    getUiTree: async () => ({ appName: '', windowTitle: '', nodes: [] }),
    executeInput: async () => ({}),
    openUrl: async (url) => ({ ok: true, url }),
    clipboardGet: async () => ({ text: '' }),
    clipboardSet: async () => ({ ok: true }),
    ...overrides,
  };
}

function createFakeWinWorkerSpawn() {
  const children: Array<{
    stdinWrites: string[];
    stdout: PassThrough;
    stdin: PassThrough;
    killed: boolean;
    exitCode: number | null;
    killSignals: string[];
    emitClose: (code?: number | null) => void;
  }> = [];

  const spawnImpl = (() => {
    const child = new EventEmitter() as EventEmitter & {
      stdin: PassThrough;
      stdout: PassThrough;
      killed: boolean;
      exitCode: number | null;
      kill: (sig?: string) => boolean;
      unref: () => void;
    };
    const stdinWrites: string[] = [];
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.killed = false;
    child.exitCode = null;
    child.unref = () => {};

    const origWrite = child.stdin.write.bind(child.stdin);
    child.stdin.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      stdinWrites.push(String(chunk));
      return (origWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof child.stdin.write;

    const killSignals: string[] = [];
    const emitClose = (code: number | null = 0) => {
      child.exitCode = code;
      child.emit('close', code);
    };
    child.kill = (sig = 'SIGTERM') => {
      child.killed = true;
      killSignals.push(sig);
      return true;
    };

    children.push({
      stdinWrites,
      stdout: child.stdout,
      stdin: child.stdin,
      get killed() {
        return child.killed;
      },
      get exitCode() {
        return child.exitCode;
      },
      killSignals,
      emitClose,
    });

    return child as unknown as ReturnType<typeof spawn>;
  }) as typeof spawn;

  return { spawnImpl, children };
}

function encodeServerWsFrame(payload: Buffer, { fin = true, opcode = 0x01 }: { fin?: boolean; opcode?: number } = {}) {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = (fin ? 0x80 : 0x00) | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = (fin ? 0x80 : 0x00) | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = (fin ? 0x80 : 0x00) | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

describe('Wave 23C Box/CDP bounds, macOS launchApp flag guard, and HostCuaExecutor signal forwarding', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('1. WindowsCuaWorkerClient stdout buffer bound (16 MiB)', () => {
    it('tears down worker, kills child, and rejects pending RPC when stdout overflows 16 MiB, then recovers', async () => {
      const { spawnImpl, children } = createFakeWinWorkerSpawn();
      const worker = new WindowsCuaWorkerClient('powershell', 60_000, spawnImpl);

      try {
        // First call boots worker 0
        const call1 = worker.call({ cmd: 'ping' }, 5_000);
        const child0 = children[0]!;
        child0.stdout.write(`${JSON.stringify({ ready: true })}\n`);
        // Wait for call1 JSON request to be written to stdin
        await vi.waitFor(() => {
          expect(child0.stdinWrites.length).toBeGreaterThanOrEqual(2);
        });

        // Flood stdout with > 16 MiB without newline
        const twoMb = 'x'.repeat(2 * 1024 * 1024);
        for (let i = 0; i < 9; i += 1) {
          child0.stdout.write(twoMb);
        }

        await expect(call1).rejects.toThrow(/stdout buffer exceeded/i);
        expect(child0.killed).toBe(true);
        expect(child0.killSignals).toContain('SIGTERM');

        // Next call spawns a fresh worker and succeeds
        const call2 = worker.call({ cmd: 'ping' }, 5_000);
        expect(children).toHaveLength(2);
        const child1 = children[1]!;
        child1.stdout.write(`${JSON.stringify({ ready: true })}\n`);
        await vi.waitFor(() => {
          expect(child1.stdinWrites.length).toBeGreaterThanOrEqual(2);
        });
        const req2 = JSON.parse(child1.stdinWrites[1]!) as { id: number };
        child1.stdout.write(`${JSON.stringify({ ok: true, id: req2.id })}\n`);
        await expect(call2).resolves.toMatchObject({ ok: true, id: req2.id });
      } finally {
        worker.dispose();
      }
    });

    it('rejects startup when bootstrap stdout overflows 16 MiB before ready', async () => {
      const { spawnImpl, children } = createFakeWinWorkerSpawn();
      const worker = new WindowsCuaWorkerClient('powershell', 60_000, spawnImpl);

      try {
        const callPromise = worker.call({ cmd: 'ping' }, 5_000);
        const child0 = children[0]!;
        child0.stdout.write('z'.repeat(16 * 1024 * 1024 + 64));

        await expect(callPromise).rejects.toThrow(/stdout buffer exceeded/i);
        expect(child0.killed).toBe(true);
        expect(child0.killSignals).toContain('SIGTERM');
      } finally {
        worker.dispose();
      }
    });
  });

  describe('2. CdpClient cumulative fragmented frame bound (64 MiB)', () => {
    function createMockSocket() {
      const sock = new EventEmitter() as EventEmitter & {
        write: ReturnType<typeof vi.fn>;
        destroy: ReturnType<typeof vi.fn>;
        destroyed: boolean;
      };
      sock.destroyed = false;
      sock.write = vi.fn(() => true);
      sock.destroy = vi.fn(() => {
        sock.destroyed = true;
      });
      return sock;
    }

    it('fails pending calls and closes socket when cumulative continuation frames exceed 64 MiB', async () => {
      const { CdpClient } = (await import('../../../box/docker/stealth/cdp-ws.mjs')) as {
        CdpClient: new (sock: EventEmitter) => {
          fragBytes: number;
          fragChunks: Buffer[];
          closed: boolean;
          buf: Buffer;
          _onData(chunk: Buffer): void;
          call(method: string, params?: unknown, timeoutMs?: number): Promise<Record<string, unknown>>;
          close(): void;
        };
      };

      const sock = createMockSocket();
      const client = new CdpClient(sock);
      const pendingCall = client.call('Page.captureScreenshot', {}, 5_000);

      // Initial non-FIN frame: 32 MiB
      const chunk32 = Buffer.alloc(32 * 1024 * 1024, 0x61);
      client._onData(encodeServerWsFrame(chunk32, { fin: false, opcode: 0x01 }));
      expect(client.fragBytes).toBe(32 * 1024 * 1024);
      expect(client.closed).toBe(false);

      // Continuation frame: 20 MiB (total 52 MiB <= 64 MiB)
      const chunk20 = Buffer.alloc(20 * 1024 * 1024, 0x62);
      client._onData(encodeServerWsFrame(chunk20, { fin: false, opcode: 0x00 }));
      expect(client.fragBytes).toBe(52 * 1024 * 1024);
      expect(client.closed).toBe(false);

      // Continuation frame: 13 MiB (total 65 MiB > 64 MiB) -> must fail and close
      const chunk13 = Buffer.alloc(13 * 1024 * 1024, 0x63);
      client._onData(encodeServerWsFrame(chunk13, { fin: true, opcode: 0x00 }));

      await expect(pendingCall).rejects.toThrow(/64 MiB/i);
      expect(client.closed).toBe(true);
      expect(client.fragBytes).toBe(0);
      expect(client.fragChunks).toHaveLength(0);
      expect(sock.destroy).toHaveBeenCalledTimes(1);
    });

    it('resets fragBytes on final frame so multiple valid fragmented messages do not accumulate', async () => {
      const { CdpClient } = (await import('../../../box/docker/stealth/cdp-ws.mjs')) as {
        CdpClient: new (sock: EventEmitter) => {
          fragBytes: number;
          fragChunks: Buffer[];
          closed: boolean;
          _onData(chunk: Buffer): void;
          call(method: string, params?: unknown, timeoutMs?: number): Promise<Record<string, unknown>>;
          close(): void;
        };
      };

      const sock = createMockSocket();
      const client = new CdpClient(sock);

      // Message 1: two fragments
      const p1 = client.call('Runtime.evaluate', {}, 5_000);
      const written1 = sock.write.mock.calls[0]![0] as Buffer;
      expect(written1.length).toBeGreaterThan(0);
      const msg1 = Buffer.from(JSON.stringify({ id: 1, result: { ok: 1 } }), 'utf8');
      const half1 = Math.floor(msg1.length / 2);
      client._onData(encodeServerWsFrame(msg1.subarray(0, half1), { fin: false, opcode: 0x01 }));
      expect(client.fragBytes).toBe(half1);
      client._onData(encodeServerWsFrame(msg1.subarray(half1), { fin: true, opcode: 0x00 }));

      await expect(p1).resolves.toEqual({ ok: 1 });
      expect(client.fragBytes).toBe(0);
      expect(client.fragChunks).toHaveLength(0);
      expect(client.closed).toBe(false);

      // Message 2: also fragmented, starts clean from fragBytes = 0
      const p2 = client.call('Runtime.evaluate', {}, 5_000);
      const msg2 = Buffer.from(JSON.stringify({ id: 2, result: { ok: 2 } }), 'utf8');
      const half2 = Math.floor(msg2.length / 2);
      client._onData(encodeServerWsFrame(msg2.subarray(0, half2), { fin: false, opcode: 0x01 }));
      expect(client.fragBytes).toBe(half2);
      client._onData(encodeServerWsFrame(msg2.subarray(half2), { fin: true, opcode: 0x00 }));

      await expect(p2).resolves.toEqual({ ok: 2 });
      expect(client.fragBytes).toBe(0);
      expect(client.closed).toBe(false);
      client.close();
    });
  });

  describe('3. macOS launchApp flag-injection protection', () => {
    it('rejects opts.path or appName starting with "-" before invoking runner("open", ...)', async () => {
      const runner = vi.fn(async () => ({ stdout: '', stderr: '' }));
      const driver = createHostOsDriver({
        platform: 'darwin',
        runner,
        tryCuaClient: null,
      });

      for (const badTarget of ['-a', '--args', '-n', '-F', '  -e', '--stderr=/tmp/x']) {
        await expect(driver.launchApp({ path: badTarget })).rejects.toThrow(/Invalid launchApp target/);
        await expect(driver.launchApp({ appName: badTarget })).rejects.toThrow(/Invalid launchApp target/);
      }
      expect(runner).not.toHaveBeenCalled();

      // Normal app names and bundle paths continue working
      await expect(driver.launchApp({ appName: 'Safari' })).resolves.toEqual({ launched: true, appName: 'Safari' });
      expect(runner).toHaveBeenLastCalledWith('open', ['-a', 'Safari'], expect.objectContaining({ timeoutMs: 5000 }));

      await expect(
        driver.launchApp({ path: '/Applications/Calculator.app', args: ['--flag'] }),
      ).resolves.toEqual({ launched: true, appName: '/Applications/Calculator.app' });
      expect(runner).toHaveBeenLastCalledWith(
        'open',
        ['/Applications/Calculator.app', '--args', '--flag'],
        expect.objectContaining({ timeoutMs: 5000 }),
      );
    });
  });

  describe('4. HostCuaExecutor forwards AbortSignal to execFn', () => {
    it('passes signal to execFn in cua_local_exec and aborts cleanly', async () => {
      let receivedSignal: AbortSignal | undefined;
      const execFn = vi.fn(async (_req, signal?: AbortSignal) => {
        receivedSignal = signal;
        return await new Promise<never>((_resolve, reject) => {
          signal?.addEventListener(
            'abort',
            () => reject(new Error('exec aborted via forwarded signal')),
            { once: true },
          );
        });
      });

      const executor = new HostCuaExecutor({
        osDriver: makeFakeOsDriver(),
        execFn,
      });

      const ac = new AbortController();
      const execPromise = executor.execute(
        'cua_local_exec',
        { command: 'sleep', args: ['60'] },
        30_000,
        { signal: ac.signal },
      );

      await vi.waitFor(() => {
        expect(execFn).toHaveBeenCalledTimes(1);
      });
      expect(receivedSignal).toBeDefined();
      expect(receivedSignal?.aborted).toBe(false);

      ac.abort();
      const res = await execPromise;
      expect(receivedSignal?.aborted).toBe(true);
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/abort/i);
    });
  });
});

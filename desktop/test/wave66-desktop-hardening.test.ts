import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { spawn } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import {
  CuaDriver,
  createElectronPlatformAdapter,
  parseImageDimensions,
  type CuaPlatformAdapter,
} from '../src/main/cua-driver.js';
import { parseDeepLink } from '../src/main/deep-link.js';
import {
  MAX_STDOUT_BUFFER_BYTES,
  TryCuaDriverClient,
} from '../src/main/trycua-driver-client.js';

function makeMinimalPng(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type RGB
  const len = Buffer.alloc(4);
  len.writeUInt32BE(13, 0);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    len,
    Buffer.from('IHDR', 'ascii'),
    ihdr,
    Buffer.alloc(4), // CRC placeholder
  ]);
}

function makeMinimalJpeg(width: number, height: number): Buffer {
  const sof0 = Buffer.alloc(11);
  sof0[0] = 0xff;
  sof0[1] = 0xc0;
  sof0.writeUInt16BE(8, 2); // segment length
  sof0[4] = 8; // precision
  sof0.writeUInt16BE(height, 5);
  sof0.writeUInt16BE(width, 7);
  sof0[9] = 1; // components
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00]),
    sof0,
    Buffer.from([0xff, 0xd9]),
  ]);
}

function createFakeTryCuaSpawn() {
  const children: Array<
    EventEmitter & {
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
      killCalls: string[];
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
      kill: (sig?: NodeJS.Signals) => boolean;
    }
  > = [];

  const spawnImpl = (() => {
    const proc = new EventEmitter() as (typeof children)[number];
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.killCalls = [];
    proc.exitCode = null;
    proc.signalCode = null;
    proc.kill = (sig: NodeJS.Signals = 'SIGTERM') => {
      proc.killCalls.push(sig);
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.signalCode = sig;
        queueMicrotask(() => proc.emit('exit', null, sig));
      }
      return true;
    };
    children.push(proc);
    return proc as unknown as ReturnType<typeof spawn>;
  }) as unknown as typeof spawn;

  return { spawnImpl, children };
}

describe('Wave 66 Desktop Hardening', () => {
  describe('P1 #2: TryCuaDriverClient UTF-8 stream decoding & bounded stdoutBuf', () => {
    it('decodes multi-byte UTF-8 JSON-RPC chunks split mid-codepoint on stdout and stderr', async () => {
      const { spawnImpl, children } = createFakeTryCuaSpawn();
      const client = new TryCuaDriverClient('/fake/cua-driver', { spawnImpl });

      try {
        const readyPromise = client.ensureReady();
        const child = children[0]!;

        // Respond to initialize when written
        child.stdin.on('data', (chunk: Buffer) => {
          const lines = chunk.toString('utf8').split('\n').filter(Boolean);
          for (const line of lines) {
            const msg = JSON.parse(line) as { id?: number; method?: string };
            if (msg.method === 'initialize') {
              child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
            } else if (msg.method === 'tools/list') {
              child.stdout.write(
                `${JSON.stringify({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: { tools: [{ name: 'list_windows' }] },
                })}\n`,
              );
            }
          }
        });

        await readyPromise;

        // Send a tools/call response containing multi-byte UTF-8 ('中文🚀') split mid-codepoint
        const callPromise = client.callTool('list_windows', {});
        await new Promise((r) => setTimeout(r, 10));
        const respBuf = Buffer.from(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: 3,
            result: { content: [{ type: 'text', text: '窗口中文🚀标题' }] },
          })}\n`,
          'utf8',
        );
        const splitIdx = respBuf.indexOf(Buffer.from('中', 'utf8')) + 1;
        child.stdout.write(respBuf.subarray(0, splitIdx));
        await new Promise((r) => setTimeout(r, 5));
        child.stdout.write(respBuf.subarray(splitIdx));

        const res = await callPromise;
        expect(res.ok).toBe(true);
        expect(res.text).toBe('窗口中文🚀标题');

        // Also verify stderr split mid-codepoint preserves UTF-8 cleanly
        const stderrBuf = Buffer.from('错误日志🧪', 'utf8');
        const errSplit = stderrBuf.indexOf(Buffer.from('误', 'utf8')) + 1;
        child.stderr.write(stderrBuf.subarray(0, errSplit));
        await new Promise((r) => setTimeout(r, 5));
        child.stderr.write(stderrBuf.subarray(errSplit));
        await new Promise((r) => setTimeout(r, 5));
        expect((client as unknown as { stderrBuf: string }).stderrBuf).toBe('错误日志🧪');
      } finally {
        client.dispose();
      }
    });

    it('clears stdoutBuf, rejects pending requests explicitly, and terminates child on >16 MiB overflow', async () => {
      expect(MAX_STDOUT_BUFFER_BYTES).toBe(16 * 1024 * 1024);
      const { spawnImpl, children } = createFakeTryCuaSpawn();
      const client = new TryCuaDriverClient('/fake/cua-driver', { spawnImpl });

      try {
        const childPromise = new Promise<void>((resolve) => {
          queueMicrotask(resolve);
        });
        const initPromise = client.ensureReady();
        await childPromise;
        const child = children[0]!;

        child.stdin.on('data', (chunk: Buffer) => {
          const lines = chunk.toString('utf8').split('\n').filter(Boolean);
          for (const line of lines) {
            const msg = JSON.parse(line) as { id?: number; method?: string };
            if (msg.method === 'initialize') {
              child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
            } else if (msg.method === 'tools/list') {
              child.stdout.write(
                `${JSON.stringify({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: { tools: [{ name: 'list_windows' }] },
                })}\n`,
              );
            }
          }
        });

        await initPromise;

        const pendingCall = client.callTool('list_windows', {}, { timeoutMs: 10_000 });
        await new Promise((r) => setTimeout(r, 10));

        // Feed >16 MiB without any newline
        const oneMb = 'A'.repeat(1024 * 1024);
        for (let i = 0; i < 16; i += 1) {
          child.stdout.write(oneMb);
        }
        child.stdout.write('B'.repeat(1024));

        await expect(pendingCall).rejects.toThrow(/stdout buffer exceeded/i);
        expect((client as unknown as { stdoutBuf: string }).stdoutBuf).toBe('');
        expect(child.killCalls).toContain('SIGTERM');
      } finally {
        client.dispose();
      }
    });
  });

  describe('P1 #3: Multi-monitor captureScreen fallback & cua_scroll display center', () => {
    it('parses PNG and JPEG dimensions accurately from image headers', () => {
      expect(parseImageDimensions(makeMinimalPng(2560, 1440))).toEqual({ width: 2560, height: 1440 });
      expect(parseImageDimensions(makeMinimalJpeg(1920, 1080))).toEqual({ width: 1920, height: 1080 });
      expect(parseImageDimensions(Buffer.from('not-an-image'))).toBeNull();
    });

    it('win32 PowerShell fallback captures targetDisplay bounds and returns actual image dimensions', async () => {
      const execCalls: Array<{ file: string; args: string[]; extraEnv?: NodeJS.ProcessEnv }> = [];
      const adapter = createElectronPlatformAdapter({
        platform: 'win32',
        screen: {
          getAllDisplays: () => [
            { id: 1, label: 'Left', bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 },
            { id: 2, label: 'Right', bounds: { x: 1920, y: 0, width: 2560, height: 1440 }, scaleFactor: 1 },
          ],
          getPrimaryDisplay: () => ({ id: 1 }),
        },
        clipboard: { readText: () => '', writeText: () => undefined },
        shell: { openExternal: async () => undefined },
        execFileRunner: async (file, args, _timeout, extraEnv) => {
          execCalls.push({ file, args, extraEnv });
          await fs.writeFile(extraEnv!.ROKBOT_SHOT_PATH!, makeMinimalPng(2560, 1440));
          return { stdout: '', stderr: '' };
        },
      });

      const displays = await adapter.getDisplays();
      const shot = await adapter.captureScreen({ display: displays[1], format: 'png', quality: 90 });

      expect(execCalls).toHaveLength(1);
      const call = execCalls[0]!;
      expect(call.file).toBe('powershell');
      expect(call.extraEnv?.ROKBOT_SHOT_X).toBe('1920');
      expect(call.extraEnv?.ROKBOT_SHOT_Y).toBe('0');
      expect(call.extraEnv?.ROKBOT_SHOT_W).toBe('2560');
      expect(call.extraEnv?.ROKBOT_SHOT_H).toBe('1440');

      const ps = Buffer.from(call.args[2]!, 'base64').toString('utf16le');
      expect(ps).toContain('CopyFromScreen($x, $y, 0, 0');
      expect(shot.width).toBe(2560);
      expect(shot.height).toBe(1440);
    });

    it('linux grim/scrot fallback crops targetDisplay on multi-monitor and matches actual image dimensions', async () => {
      const execCalls: Array<{ file: string; args: string[] }> = [];
      const adapter = createElectronPlatformAdapter({
        platform: 'linux',
        screen: {
          getAllDisplays: () => [
            { id: 1, label: 'Left', bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 },
            { id: 2, label: 'Right', bounds: { x: 1920, y: 0, width: 2560, height: 1440 }, scaleFactor: 1 },
          ],
          getPrimaryDisplay: () => ({ id: 1 }),
        },
        clipboard: { readText: () => '', writeText: () => undefined },
        shell: { openExternal: async () => undefined },
        execFileRunner: async (file, args) => {
          execCalls.push({ file, args });
          const outPath = args[args.length - 1]!;
          if (file === 'grim') {
            throw new Error('grim unavailable on X11');
          }
          if (file === 'scrot' && args[0] === '-a') {
            throw new Error('old scrot without -a');
          }
          // Full virtual screen captured by plain scrot (4480x1440)
          await fs.writeFile(outPath, makeMinimalJpeg(4480, 1440));
          return { stdout: '', stderr: '' };
        },
      });

      const displays = await adapter.getDisplays();
      const shot = await adapter.captureScreen({ display: displays[1], format: 'jpeg', quality: 85 });

      expect(execCalls[0]).toEqual({
        file: 'grim',
        args: ['-g', '1920,0 2560x1440', expect.stringMatching(/shot\.jpg$/)],
      });
      expect(execCalls[1]).toEqual({
        file: 'scrot',
        args: ['-a', '1920,0,2560,1440', expect.stringMatching(/shot\.jpg$/)],
      });
      expect(execCalls[2]).toEqual({
        file: 'scrot',
        args: [expect.stringMatching(/shot\.jpg$/)],
      });
      // Outside Electron runtime (no nativeImage), returned dimensions match actual JPEG bytes
      expect(shot.width).toBe(4480);
      expect(shot.height).toBe(1440);
      expect(path.basename(execCalls[0]!.args[2]!)).toBe('shot.jpg');
    });

    it('cua_scroll defaults omitted x/y to target display center (or 500,500 in normalized space)', async () => {
      const scrollCalls: Array<[number, number, number, number]> = [];
      const adapter: CuaPlatformAdapter = {
        platform: 'darwin',
        getDisplays: () => [
          { id: 'disp-1', name: 'Primary', width: 1440, height: 900, scaleFactor: 2, x: 0, y: 0, isPrimary: true },
          { id: 'disp-2', name: 'Secondary', width: 2560, height: 1440, scaleFactor: 1, x: 1440, y: 100, isPrimary: false },
        ],
        getPermissions: () => ({ accessibility: 'granted', screenRecording: 'granted', canPrompt: false }),
        openPermissionSettings: async () => false,
        captureScreen: async () => ({ base64: '', width: 1440, height: 900, mimeType: 'image/png' }),
        getActiveWindow: async () => null,
        listWindows: async () => [],
        focusWindow: async () => true,
        launchApp: async () => ({ launched: true }),
        getUiTree: async () => ({ appName: '', windowTitle: '', nodes: [] }),
        mouseMove: async () => undefined,
        mouseClick: async () => undefined,
        mouseDrag: async () => undefined,
        mouseScroll: async (x, y, dx, dy) => {
          scrollCalls.push([x, y, dx, dy]);
        },
        typeText: async () => undefined,
        hotkey: async () => undefined,
        clipboardRead: async () => '',
        clipboardWrite: async () => undefined,
      };
      const driver = new CuaDriver({ adapter });

      // 1. Default primary display center
      const r1 = await driver.executeCommand('cua_scroll', { direction: 'down', amount: 2 });
      expect(r1).toMatchObject({ x: 720, y: 450, deltaX: 0, deltaY: -240 });

      // 2. Target secondary display center via displayId
      const r2 = await driver.executeCommand('cua_scroll', { displayId: 'disp-2', deltaY: -120 });
      expect(r2).toMatchObject({ x: 1440 + 1280, y: 100 + 720, deltaX: 0, deltaY: -120 });

      // 3. Normalized coordinateSpace defaults omitted axes to 500,500
      const r3 = await driver.executeCommand('cua_scroll', {
        displayId: 'disp-2',
        coordinateSpace: 'normalized',
        deltaY: -120,
      });
      expect(r3).toMatchObject({
        x: Math.round(1440 + (500 / 999) * 2559),
        y: Math.round(100 + (500 / 999) * 1439),
      });

      // 4. Explicit (0, 0) and partial coordinates are preserved
      const r4 = await driver.executeCommand('cua_scroll', { x: 0, y: 0, deltaY: -120 });
      expect(r4).toMatchObject({ x: 0, y: 0 });
      const r5 = await driver.executeCommand('cua_scroll', { x: 300, deltaY: -120 });
      expect(r5).toMatchObject({ x: 300, y: 450 });

      expect(scrollCalls).toHaveLength(5);
    });
  });

  describe('P2 #4: deep-link.ts alignment & security hardening', () => {
    it('rejects control characters including leading/trailing whitespace-wrapped control chars', () => {
      expect(parseDeepLink('rokbot-local://agent/main\n')).toBeNull();
      expect(parseDeepLink('\rrokbot://settings/general')).toBeNull();
      expect(parseDeepLink('rokbot://settings/general?tab=a%00b')).toBeNull();
      expect(parseDeepLink('rokbot-local://connect?url=http%3A%2F%2F127.0.0.1%3A18990&username=a%07b')).toBeNull();
    });

    it('rejects malformed % sequences in path and query parameters', () => {
      expect(parseDeepLink('rokbot://settings/general?tab=%ZZ')).toBeNull();
      expect(parseDeepLink('rokbot://settings/general?tab=%E0%A4%A')).toBeNull();
      expect(parseDeepLink('rokbot-local://connect?url=http%3A%2F%2F127.0.0.1%3A18990&tab=bad%')).toBeNull();
      expect(parseDeepLink('rokbot://plugins/agy-remote?tab=ok&extra=%2')).toBeNull();
    });

    it('rejects %5c and %2e%2e traversal before decode as well as unsafe decoded segments', () => {
      expect(parseDeepLink('rokbot://plugins/%2e%2e/secret')).toBeNull();
      expect(parseDeepLink('rokbot://plugins/%5csecret')).toBeNull();
      expect(parseDeepLink('rokbot://settings/%2e/general')).toBeNull();
      expect(parseDeepLink('rokbot://agent/bot_1/..')).toBeNull();
      expect(parseDeepLink('rokbot-local://connect?url=http%3A%2F%2F127.0.0.1%3A18990&tab=..%2Fetc')).toBeNull();
    });

    it('rejects embedded url credentials and oversized username/password in connect & template-import', () => {
      expect(
        parseDeepLink('rokbot-local://connect?url=https%3A%2F%2Fadmin%3Asecret%40host.example%2F'),
      ).toBeNull();
      expect(
        parseDeepLink('rokbot-local://connect?url=https%3A%2F%2Ftoken%40host.example%2F'),
      ).toBeNull();
      expect(
        parseDeepLink('rokbot://template/import?url=https%3A%2F%2Fuser%3Apass%40host.example%2Ft.json&id=tpl-1'),
      ).toBeNull();
      expect(
        parseDeepLink(
          `rokbot-local://connect?url=http%3A%2F%2F127.0.0.1%3A18990&username=${'u'.repeat(257)}`,
        ),
      ).toBeNull();
      expect(
        parseDeepLink(
          `rokbot-local://connect?url=http%3A%2F%2F127.0.0.1%3A18990&password=${'p'.repeat(257)}`,
        ),
      ).toBeNull();
    });

    it('rejects unbounded tab/anchor segments and excessive or prototype-polluting query pairs', () => {
      expect(parseDeepLink(`rokbot://settings/${'a'.repeat(257)}`)).toBeNull();
      expect(parseDeepLink(`rokbot://app/v1/settings?id=${'a'.repeat(257)}`)).toBeNull();
      expect(
        parseDeepLink(`rokbot-local://connect?url=http%3A%2F%2F127.0.0.1%3A18990&tab=${'t'.repeat(257)}`),
      ).toBeNull();
      expect(parseDeepLink(`rokbot://plugins/agy-remote?tab=${'t'.repeat(257)}`)).toBeNull();

      // Excessive query pairs (> 64)
      const pairs = Array.from({ length: 65 }, (_, i) => `k${i}=v`).join('&');
      expect(parseDeepLink(`rokbot://settings/general?${pairs}`)).toBeNull();

      // Oversized query key (> 128)
      expect(parseDeepLink(`rokbot://settings/general?${'k'.repeat(129)}=1`)).toBeNull();

      // Prototype-pollution keys
      expect(parseDeepLink('rokbot://settings/general?__proto__=polluted')).toBeNull();
      expect(parseDeepLink('rokbot://plugins/agy-remote?constructor=1')).toBeNull();
    });
  });
});

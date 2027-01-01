import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DesktopAgyEmbeddedProxy } from '../src/main/agy-remote.js';
import { PYTHON_PTY_SCRIPT } from '../src/main/coding-workbench/pty-manager.js';
import {
  acceptRawWebSocket,
  connectRawWebSocket,
  MAX_WS_CLOSE_REASON_BYTES,
  truncateUtf8ToMaxBytes,
} from '../src/main/raw-ws.js';

const cleanupFns: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop()!;
    await fn();
  }
});

describe('Wave 57-D P2: ensureScreenPickOverlays attaches navigation & state guards', () => {
  it('calls attachWindowNavigationAndState(win) immediately after attachAuxiliarySkipTaskbarGuards(win) in ensureScreenPickOverlays', async () => {
    const indexPath = path.resolve(process.cwd(), 'src/main/index.ts');
    const src = await fs.readFile(indexPath, 'utf8');
    const startIdx = src.indexOf('const ensureScreenPickOverlays = async');
    expect(startIdx).toBeGreaterThan(-1);
    const endIdx = src.indexOf('const hideScreenPickOverlays =', startIdx);
    const block = endIdx > startIdx ? src.slice(startIdx, endIdx) : src.slice(startIdx, startIdx + 3000);

    expect(block).toContain('attachAuxiliarySkipTaskbarGuards(win);\n        attachWindowNavigationAndState(win);');
    const navPos = block.indexOf('attachWindowNavigationAndState(win);');
    const loadPos = block.indexOf('win.loadURL(overlayUrl)');
    expect(navPos).toBeGreaterThan(-1);
    expect(loadPos).toBeGreaterThan(navPos);
  });
});

describe('Wave 57-D P2: raw-ws UTF-8 123-byte close reason truncation', () => {
  it('truncates ASCII, CJK, and emoji strings to <= 123 UTF-8 bytes without splitting codepoints or surrogate pairs', () => {
    expect(truncateUtf8ToMaxBytes('', 123)).toBe('');
    expect(truncateUtf8ToMaxBytes('hello', 0)).toBe('');

    const ascii = 'a'.repeat(200);
    const truncAscii = truncateUtf8ToMaxBytes(ascii, MAX_WS_CLOSE_REASON_BYTES);
    expect(Buffer.byteLength(truncAscii, 'utf8')).toBe(123);
    expect(truncAscii).toBe('a'.repeat(123));

    // CJK: 3 UTF-8 bytes per char -> max 41 chars = 123 bytes
    const cjk = '中'.repeat(60);
    const truncCjk = truncateUtf8ToMaxBytes(cjk, MAX_WS_CLOSE_REASON_BYTES);
    expect(Buffer.byteLength(truncCjk, 'utf8')).toBe(123);
    expect(truncCjk).toBe('中'.repeat(41));

    // 4-byte emoji (surrogate pair in UTF-16): 4 bytes each -> max 30 emojis = 120 bytes
    const emoji = '🚀'.repeat(40);
    const truncEmoji = truncateUtf8ToMaxBytes(emoji, MAX_WS_CLOSE_REASON_BYTES);
    expect(Buffer.byteLength(truncEmoji, 'utf8')).toBe(120);
    expect(truncEmoji).toBe('🚀'.repeat(30));

    // Surrogate pair straddling the 123-byte boundary (121 + 4 = 125) must NOT leave a lone high surrogate
    const boundary = 'a'.repeat(121) + '🚀';
    const truncBoundary = truncateUtf8ToMaxBytes(boundary, MAX_WS_CLOSE_REASON_BYTES);
    expect(truncBoundary).toBe('a'.repeat(121));
    expect(Buffer.byteLength(truncBoundary, 'utf8')).toBe(121);
    expect(truncBoundary.endsWith('\uD83D')).toBe(false);
    expect(Buffer.from(truncBoundary, 'utf8').toString('utf8')).toBe(truncBoundary);

    // Exact fit surrogate pair (119 + 4 = 123)
    const exactEmoji = 'a'.repeat(119) + '🚀';
    const truncExact = truncateUtf8ToMaxBytes(exactEmoji, MAX_WS_CLOSE_REASON_BYTES);
    expect(truncExact).toBe(exactEmoji);
    expect(Buffer.byteLength(truncExact, 'utf8')).toBe(123);

    // Mixed 2-byte, 3-byte, and 4-byte characters
    const mixed = 'é中🚀'.repeat(20);
    const truncMixed = truncateUtf8ToMaxBytes(mixed, MAX_WS_CLOSE_REASON_BYTES);
    expect(Buffer.byteLength(truncMixed, 'utf8')).toBeLessThanOrEqual(123);
    expect(Buffer.from(truncMixed, 'utf8').toString('utf8')).toBe(truncMixed);
  });

  it('sends a valid RFC 6455 close frame (<= 125-byte payload) over the wire for long CJK/emoji close reasons', async () => {
    const longReason = '断开原因：' + '测试'.repeat(30) + '🚀'.repeat(10);
    const expectedReason = truncateUtf8ToMaxBytes(longReason, 123);

    const server = http.createServer();
    server.on('upgrade', (req, sock, head) => {
      const ws = acceptRawWebSocket(req, sock, head, {
        onMessage: () => {},
      });
      if (ws) {
        setTimeout(() => ws.close(1000, longReason), 10);
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanupFns.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const { port } = server.address() as { port: number };

    // 1. Verify via connectRawWebSocket
    const closedByClient = await new Promise<{ code: number; reason: string }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WS close timed out')), 3000);
      connectRawWebSocket({
        url: `ws://127.0.0.1:${port}/ws`,
        onClose: (code, reason) => {
          clearTimeout(timer);
          resolve({ code, reason });
        },
        onError: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
    });
    expect(closedByClient.code).toBe(1000);
    expect(closedByClient.reason).toBe(expectedReason);
    expect(Buffer.byteLength(closedByClient.reason, 'utf8')).toBeLessThanOrEqual(123);
    expect(closedByClient.reason).not.toContain('\uFFFD');

    // 2. Verify raw RFC 6455 close frame payload length byte (must be <= 125, never 126/127)
    const rawCloseFrame = await new Promise<Buffer>((resolve, reject) => {
      const sock = net.connect(port, '127.0.0.1');
      let buf = Buffer.alloc(0);
      let upgraded = false;
      const timer = setTimeout(() => {
        sock.destroy();
        reject(new Error('raw socket close frame timed out'));
      }, 3000);
      sock.on('connect', () => {
        sock.write(
          [
            'GET /ws HTTP/1.1',
            `Host: 127.0.0.1:${port}`,
            'Upgrade: websocket',
            'Connection: Upgrade',
            'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
            'Sec-WebSocket-Version: 13',
            '\r\n',
          ].join('\r\n'),
        );
      });
      sock.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        if (!upgraded) {
          const hdrEnd = buf.indexOf('\r\n\r\n');
          if (hdrEnd === -1) return;
          upgraded = true;
          buf = buf.subarray(hdrEnd + 4);
        }
        if (buf.length >= 2) {
          const payloadLen = buf[1]! & 0x7f;
          if (buf.length >= 2 + payloadLen) {
            clearTimeout(timer);
            const frame = Buffer.from(buf.subarray(0, 2 + payloadLen));
            sock.destroy();
            resolve(frame);
          }
        }
      });
      sock.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    expect(rawCloseFrame[0]).toBe(0x88); // FIN + close opcode
    const wireLen = rawCloseFrame[1]! & 0x7f;
    expect(wireLen).toBeLessThanOrEqual(125);
    expect(rawCloseFrame.readUInt16BE(2)).toBe(1000);
    expect(rawCloseFrame.subarray(4).toString('utf8')).toBe(expectedReason);
  });
});

describe('Wave 57-D P2: DesktopAgyEmbeddedProxy.stop() closes keep-alive sockets immediately', () => {
  it('destroys idle HTTP/1.1 keep-alive connections and resolves stop() promptly (< 500ms, not 1500ms)', async () => {
    const proxy = new DesktopAgyEmbeddedProxy({ host: '127.0.0.1', port: 0, verifyDesktopProcess: false });
    await proxy.start();
    cleanupFns.push(() => proxy.stop());

    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    cleanupFns.push(() => agent.destroy());

    let trackedSocket: net.Socket | null = null;
    let socketClosed = false;
    const socketClosedPromise = new Promise<void>((resolve) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: proxy.port,
          path: '/__agy_health',
          method: 'GET',
          agent,
          headers: {
            'x-rokbot-local-token': proxy.authToken,
            connection: 'keep-alive',
          },
        },
        (res) => {
          trackedSocket = res.socket;
          trackedSocket.once('close', () => {
            socketClosed = true;
            resolve();
          });
          res.resume();
        },
      );
      req.end();
    });

    // Wait for first response to complete so the socket sits idle in the keep-alive pool
    await new Promise<void>((resolve, reject) => {
      const check = () => {
        if (trackedSocket) {
          resolve();
          return;
        }
        setTimeout(check, 5);
      };
      setTimeout(() => reject(new Error('timed out waiting for response')), 2000).unref?.();
      check();
    });
    // Ensure HTTP response body is fully drained
    await new Promise((r) => setTimeout(r, 20));

    expect(trackedSocket).not.toBeNull();
    expect(trackedSocket!.destroyed).toBe(false);
    expect(socketClosed).toBe(false);

    const t0 = performance.now();
    await proxy.stop();
    const elapsedMs = performance.now() - t0;

    await Promise.race([
      socketClosedPromise,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('keep-alive socket did not close')), 1000)),
    ]);

    expect(elapsedMs).toBeLessThan(500);
    expect(trackedSocket!.destroyed).toBe(true);
  });
});

describe('Wave 57-D P2: PYTHON_PTY_SCRIPT ChildProcessError handling', () => {
  it('catches ChildProcessError around os.waitpid(pid, os.WNOHANG) and drains remaining output cleanly', async () => {
    expect(PYTHON_PTY_SCRIPT).toContain('except ChildProcessError:');

    if (process.platform === 'win32') return;

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-w57-pty-'));
    cleanupFns.push(() => fs.rm(tmpDir, { recursive: true, force: true }));
    const scriptPath = path.join(tmpDir, 'pty_supervisor.py');
    const fakeShellPath = path.join(tmpDir, 'emit_and_exit.sh');
    await fs.writeFile(scriptPath, PYTHON_PTY_SCRIPT, 'utf8');
    await fs.writeFile(
      fakeShellPath,
      '#!/bin/sh\nprintf "PTY_DRAIN_MARKER\\n"\nexit 0\n',
      { mode: 0o755 },
    );

    // Harness loads PYTHON_PTY_SCRIPT, hooks os.waitpid(..., WNOHANG) so after the child
    // exits it reaps the child and raises ChildProcessError. Verifies PYTHON_PTY_SCRIPT
    // catches ChildProcessError, drains the remaining PTY output, and exits cleanly with 0.
    const harness = `
import os, sys, time
real_waitpid = os.waitpid
raised = False
def fake_waitpid(pid, options):
    global raised
    if options == os.WNOHANG:
        if raised:
            raise ChildProcessError(10, "No child processes")
        wpid, st = real_waitpid(pid, options)
        if wpid == 0:
            time.sleep(0.05)
            wpid, st = real_waitpid(pid, options)
        if wpid == pid:
            raised = True
            sys.stderr.write("HARNESS_RAISED_CHILD_PROCESS_ERROR\\n")
            raise ChildProcessError(10, "No child processes")
        return (wpid, st)
    return real_waitpid(pid, options)

os.waitpid = fake_waitpid
sys.argv = [${JSON.stringify(scriptPath)}, ${JSON.stringify(fakeShellPath)}, ${JSON.stringify(tmpDir)}, "80", "24"]
with open(${JSON.stringify(scriptPath)}, "r", encoding="utf-8") as f:
    code = f.read()
exec(compile(code, ${JSON.stringify(scriptPath)}, "exec"), {"__name__": "__main__"})
`;
    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn('python3', ['-u', '-c', harness], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error('python3 PTY ChildProcessError harness timed out'));
      }, 5000);
      child.stdout.on('data', (c: Buffer) => outChunks.push(c));
      child.stderr.on('data', (c: Buffer) => errChunks.push(c));
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on('exit', (code) => {
        clearTimeout(timer);
        resolve({
          code,
          stdout: Buffer.concat(outChunks).toString('utf8'),
          stderr: Buffer.concat(errChunks).toString('utf8'),
        });
      });
    });

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('PTY_DRAIN_MARKER');
    expect(result.stderr).toMatch(/ROKBOT_PTY_PID:\d+/);
    expect(result.stderr).toContain('HARNESS_RAISED_CHILD_PROCESS_ERROR');
    expect(result.stderr).not.toContain('Traceback');
    expect(result.stderr).not.toContain('ChildProcessError');
  });
});

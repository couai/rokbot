import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import type { BoxClientLike } from '../src/box/client.js';
import {
  runBoxBrowserAction,
  validateBrowserUrl,
  validateBrowserUrlAsync,
  validateSavePath,
} from '../src/kernel/box-browser.js';
import { CuaRelay } from '../src/kernel/cua-relay.js';
import { executeBoxGuiAction } from '../src/kernel/tools/box-gui.js';
import type { ToolRunnerAccess } from '../src/kernel/tools/types.js';
import { HostDatabase } from '../src/storage/db.js';

const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }];
const LOOPBACK_DNS = async () => [{ address: '127.0.0.1', family: 4 }];
const METADATA_DNS = async () => [{ address: '169.254.169.254', family: 4 }];

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function extractPythonDriverSource(): string {
  const src = fs.readFileSync(
    path.resolve(process.cwd(), 'src/kernel/box-browser.ts'),
    'utf8',
  );
  const startMarker = 'const PYTHON_CDP_DRIVER = String.raw`';
  const startIdx = src.indexOf(startMarker);
  if (startIdx < 0) throw new Error('PYTHON_CDP_DRIVER start not found');
  const bodyStart = startIdx + startMarker.length;
  const endIdx = src.indexOf('`;\n\nexport async function runBoxBrowserAction', bodyStart);
  if (endIdx < 0) throw new Error('PYTHON_CDP_DRIVER end not found');
  return src.slice(bodyStart, endIdx);
}

describe('W11 box-browser savePath, SSRF, CDP redirects, waitMs & MiniWS bounds', () => {
  it('validates and normalizes savePath strictly within /workspace/ or /home/box/', () => {
    expect(validateSavePath('/workspace/shot.png')).toBe('/workspace/shot.png');
    expect(validateSavePath('/home/box/sub/shot.png')).toBe('/home/box/sub/shot.png');
    expect(validateSavePath(' /workspace/./a/shot.png ')).toBe('/workspace/a/shot.png');

    expect(() => validateSavePath('/workspace/../etc/passwd')).toThrow(/traversal|outside/i);
    expect(() => validateSavePath('/home/box/../../tmp/evil.png')).toThrow(/traversal|outside/i);
    expect(() => validateSavePath('/tmp/evil.png')).toThrow(/outside/i);
    expect(() => validateSavePath('/workspace')).toThrow(/outside/i);
    expect(() => validateSavePath('/workspace-evil/shot.png')).toThrow(/outside/i);
    expect(() => validateSavePath('/workspace/shot\0.png')).toThrow(/Invalid savePath/i);
    expect(() => validateSavePath('relative.png')).toThrow(/outside/i);
    expect(() => validateSavePath('\\workspace\\shot.png')).toThrow(/Invalid savePath/i);
  });

  it('enforces async SSRF DNS & URL checks on navigate and tabs new, ignoring untrusted args.allowLocalhost', async () => {
    const execCalls: string[] = [];
    const mockBox = {
      exec: async (opts: { cmd: string | string[] }) => {
        execCalls.push(Array.isArray(opts.cmd) ? opts.cmd.join(' ') : opts.cmd);
        return {
          stdout: JSON.stringify({ ok: true }),
          stderr: '',
          exitCode: 0,
          timedOut: false,
          cancelled: false,
          truncated: false,
          durationMs: 1,
        };
      },
    } as unknown as BoxClientLike;

    // Blocked protocols & literal private/metadata IPs
    await expect(
      runBoxBrowserAction(mockBox, 'navigate', { action: 'goto', url: 'file:///etc/passwd' }),
    ).rejects.toThrow(/Blocked browser URL protocol/i);
    await expect(
      runBoxBrowserAction(mockBox, 'navigate', { action: 'goto', url: 'http://169.254.169.254/latest/meta-data/' }),
    ).rejects.toThrow(/SSRF/i);
    await expect(
      runBoxBrowserAction(mockBox, 'navigate', { action: 'goto', url: 'http://127.0.0.1:18990/', allowLocalhost: true }),
    ).rejects.toThrow(/SSRF/i);
    await expect(
      runBoxBrowserAction(mockBox, 'tabs', { action: 'new', url: 'http://metadata.google.internal/' }),
    ).rejects.toThrow(/SSRF/i);

    // DNS rebinding to loopback / metadata blocked
    await expect(
      runBoxBrowserAction(
        mockBox,
        'navigate',
        { action: 'goto', url: 'https://rebind.example/path' },
        { lookupFn: LOOPBACK_DNS },
      ),
    ).rejects.toThrow(/SSRF blocked resolved IP/i);
    await expect(
      runBoxBrowserAction(
        mockBox,
        'tabs',
        { action: 'new', url: 'https://rebind-meta.example/' },
        { allowLocalhost: true, lookupFn: METADATA_DNS },
      ),
    ).rejects.toThrow(/SSRF blocked resolved IP/i);

    // Unsafe screenshot savePath rejected before box exec
    await expect(
      runBoxBrowserAction(mockBox, 'act', { action: 'screenshot', savePath: '/workspace/../etc/cron.d/pwn' }),
    ).rejects.toThrow(/outside/i);
    expect(execCalls).toHaveLength(0);

    // Trusted opts.allowLocalhost permits localhost, while still rejecting metadata
    await expect(
      validateBrowserUrlAsync('http://127.0.0.1:8080/test', { allowLocalhost: true }),
    ).resolves.toBe('http://127.0.0.1:8080/test');
    await expect(
      validateBrowserUrlAsync('http://169.254.169.254/', { allowLocalhost: true }),
    ).rejects.toThrow(/SSRF/i);

    // Valid public navigate reaches boxClient.exec
    const okRes = await runBoxBrowserAction(
      mockBox,
      'navigate',
      { action: 'goto', url: 'https://example.com/ok' },
      { lookupFn: PUBLIC_DNS },
    );
    expect(okRes.isError).toBe(false);
    expect(execCalls).toHaveLength(1);
  });

  it('closes log_f after Popen and validates Python SSRF, symlink savePath, MiniWS frame cap, and waitMs clamp', () => {
    const pyDriver = extractPythonDriverSource();
    expect(pyDriver).toContain('with open(f"/tmp/chromium-cdp-{DISP_NUM}.log", "ab") as log_f:');
    expect(pyDriver).toContain('os.path.realpath(');
    expect(pyDriver).toContain('MAX_WS_MESSAGE_BYTES = 32 * 1024 * 1024');

    // Run unit checks directly against extracted Python helper functions
    const pyHarness = `
import json, os, socket, struct, tempfile, threading
ns = {}
driver_code = ${JSON.stringify(pyDriver)}
# Execute only function/class definitions by stripping __main__ block
head = driver_code.split('if __name__ == "__main__":')[0]
exec(head, ns)

# 1. URL SSRF checks
for bad in [
    "http://127.0.0.1:18990/",
    "http://[::1]:18990/",
    "http://[::ffff:127.0.0.1]/",
    "http://169.254.169.254/latest/meta-data/",
    "http://10.0.0.5/",
    "http://192.168.1.1/",
    "http://metadata.google.internal/",
    "http://db.internal/",
    "file:///etc/passwd",
]:
    try:
        ns["validate_safe_url"](bad, allow_localhost=False)
        raise AssertionError(f"Expected SSRF block for {bad}")
    except RuntimeError:
        pass

assert ns["validate_safe_url"]("http://127.0.0.1:8080/ok", allow_localhost=True) == "http://127.0.0.1:8080/ok"
try:
    ns["validate_safe_url"]("http://169.254.169.254/", allow_localhost=True)
    raise AssertionError("Metadata must be blocked even with allow_localhost=True")
except RuntimeError:
    pass

# 2. savePath checks including traversal, null bytes, and symlinked parent escape
for bad_path in ["/workspace/../etc/passwd", "/home/box/../../etc/shadow", "/tmp/evil.png", "/workspace/a\\x00b.png"]:
    try:
        ns["resolve_safe_save_path"](bad_path)
        raise AssertionError(f"Expected savePath block for {bad_path!r}")
    except RuntimeError:
        pass

orig_realpath = os.path.realpath
try:
    os.path.realpath = lambda p: "/etc/evil/shot.png" if p == "/workspace/sym/shot.png" else orig_realpath(p)
    try:
        ns["resolve_safe_save_path"]("/workspace/sym/shot.png")
        raise AssertionError("Expected symlink escape block")
    except RuntimeError:
        pass
finally:
    os.path.realpath = orig_realpath

assert ns["resolve_safe_save_path"]("/workspace/ok.png") == "/workspace/ok.png"

# 3. MiniWS._recv_message rejects oversized (>32 MiB) frame before reading payload
srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
srv.bind(("127.0.0.1", 0))
srv.listen(1)
port = srv.getsockname()[1]

def serve():
    conn, _ = srv.accept()
    req = conn.recv(4096)
    conn.sendall(
        b"HTTP/1.1 101 Switching Protocols\\r\\n"
        b"Upgrade: websocket\\r\\n"
        b"Connection: Upgrade\\r\\n"
        b"Sec-WebSocket-Accept: dummy\\r\\n\\r\\n"
    )
    # Send unmasked text frame claiming 33 MiB payload
    oversize = 33 * 1024 * 1024
    hdr = bytes([0x81, 127]) + struct.pack("!Q", oversize)
    conn.sendall(hdr)
    conn.close()
    srv.close()

t = threading.Thread(target=serve, daemon=True)
t.start()
ws = ns["MiniWS"](f"ws://127.0.0.1:{port}/devtools/page/1", timeout=3.0)
try:
    ws._recv_message()
    raise AssertionError("Expected MiniWS._recv_message to reject >32 MiB frame")
except RuntimeError as exc:
    assert "exceeds limit" in str(exc)
finally:
    ws.close()

print(json.dumps({"ok": True}))
`;
    const out = execFileSync('python3', ['-c', pyHarness], { encoding: 'utf8' });
    expect(JSON.parse(out.trim())).toEqual({ ok: true });
  });

  it('intercepts HTTP 3xx redirects and eval navigation via CDP Fetch.enable when allowLocalhost is false', async () => {
    const pyDriver = extractPythonDriverSource();
    const sentCdpMethods: string[] = [];
    let currentLocation = 'https://public.example/start';
    let pausedSent = false;

    const cdpSrv = http.createServer((req, res) => {
      if (req.url === '/json/list') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify([
            {
              id: 'tab-1',
              type: 'page',
              title: 'Start',
              url: currentLocation,
              webSocketDebuggerUrl: `ws://127.0.0.1:${cdpPort}/devtools/page/tab-1`,
            },
          ]),
        );
        return;
      }
      res.writeHead(404).end();
    });

    const wss = new WebSocketServer({ noServer: true });
    cdpSrv.on('upgrade', (req, sock, head) => {
      wss.handleUpgrade(req, sock, head, (ws) => {
        ws.on('message', (raw) => {
          const msg = JSON.parse(raw.toString()) as {
            id: number;
            method: string;
            params?: Record<string, unknown>;
          };
          sentCdpMethods.push(msg.method);
          if (msg.method === 'Page.navigate') {
            ws.send(JSON.stringify({ id: msg.id, result: { frameId: 'f1' } }));
            // Simulate Chromium pausing on initial public URL then following a 302 to 169.254.169.254
            ws.send(
              JSON.stringify({
                method: 'Fetch.requestPaused',
                params: {
                  requestId: 'req-1',
                  resourceType: 'Document',
                  request: { url: 'http://169.254.169.254/latest/meta-data/' },
                },
              }),
            );
            return;
          }
          if (msg.method === 'Fetch.failRequest') {
            pausedSent = true;
            currentLocation = 'chrome-error://chromewebdata/';
            ws.send(JSON.stringify({ id: msg.id, result: {} }));
            return;
          }
          if (msg.method === 'Runtime.evaluate') {
            const expr = String(msg.params?.expression ?? '');
            if (expr.includes('document.readyState')) {
              ws.send(JSON.stringify({ id: msg.id, result: { result: { value: 'complete' } } }));
              return;
            }
            if (expr.includes('location.href =')) {
              ws.send(JSON.stringify({ id: msg.id, result: { result: { value: 'http://127.0.0.1:18990/' } } }));
              ws.send(
                JSON.stringify({
                  method: 'Fetch.requestPaused',
                  params: {
                    requestId: 'req-eval-1',
                    resourceType: 'Document',
                    request: { url: 'http://127.0.0.1:18990/admin' },
                  },
                }),
              );
              return;
            }
            if (expr === 'location.href') {
              ws.send(JSON.stringify({ id: msg.id, result: { result: { value: currentLocation } } }));
              return;
            }
            ws.send(
              JSON.stringify({
                id: msg.id,
                result: { result: { value: { url: currentLocation, title: 'T', text: '', interactiveCount: 0, elements: [] } } },
              }),
            );
            return;
          }
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
        });
      });
    });

    await new Promise<void>((r) => cdpSrv.listen(0, '127.0.0.1', r));
    const cdpPort = (cdpSrv.address() as { port: number }).port;
    cleanups.push(async () => {
      wss.close();
      await new Promise<void>((r) => cdpSrv.close(() => r()));
    });

    const cleanPyEnv = { ...process.env, DISPLAY: ':99', CHROMIUM_CDP_PORT: String(cdpPort), NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' };
    delete cleanPyEnv.HTTP_PROXY;
    delete cleanPyEnv.HTTPS_PROXY;
    delete cleanPyEnv.ALL_PROXY;
    delete cleanPyEnv.http_proxy;
    delete cleanPyEnv.https_proxy;
    delete cleanPyEnv.all_proxy;

    const execFileAsync = promisify(execFile);
    const runDriver = async (payloadObj: Record<string, unknown>) => {
      const encodedScript = Buffer.from(pyDriver, 'utf8').toString('base64');
      const encodedPayload = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64');
      const { stdout } = await execFileAsync(
        'python3',
        [
          '-c',
          `import base64,sys; exec(base64.b64decode('${encodedScript}').decode('utf-8'))`,
          encodedPayload,
        ],
        {
          env: cleanPyEnv,
          encoding: 'utf8',
        },
      );
      return stdout;
    };
    cleanups.push(() => fs.rmSync('/tmp/rokbot-browser-active-tab-99', { force: true }));

    // 1. Navigate to public URL that redirects to 169.254.169.254 -> blocked by Fetch.requestPaused
    let navFailed = false;
    try {
      await runDriver({
        op: 'navigate',
        args: { action: 'goto', url: 'https://93.184.216.34/redirect', waitMs: -100 },
        allowLocalhost: false,
      });
    } catch (err) {
      navFailed = true;
      const stdout = (err as { stdout?: string }).stdout ?? '';
      expect(stdout).toContain('SSRF blocked');
    }
    expect(navFailed).toBe(true);
    expect(pausedSent).toBe(true);
    expect(sentCdpMethods).toContain('Fetch.enable');
    expect(sentCdpMethods).toContain('Fetch.failRequest');

    // 2. Eval attempting location.href = 'http://127.0.0.1:18990/' -> blocked by Fetch.requestPaused
    sentCdpMethods.length = 0;
    currentLocation = 'https://93.184.216.34/home';
    let evalFailed = false;
    try {
      await runDriver({
        op: 'eval',
        args: { expression: "location.href = 'http://127.0.0.1:18990/admin'" },
        allowLocalhost: false,
      });
    } catch (err) {
      evalFailed = true;
      const stdout = (err as { stdout?: string }).stdout ?? '';
      expect(stdout).toContain('SSRF blocked');
    }
    expect(evalFailed).toBe(true);
    expect(sentCdpMethods).toContain('Fetch.failRequest');

    // 3. allowLocalhost: true allows localhost navigation cleanly with negative waitMs clamped to 0
    sentCdpMethods.length = 0;
    currentLocation = 'http://127.0.0.1:8080/local';
    const localOut = await runDriver({
      op: 'navigate',
      args: { action: 'goto', url: 'http://127.0.0.1:8080/local', waitMs: -50 },
      allowLocalhost: true,
    });
    expect(JSON.parse(localOut.trim())).toMatchObject({ ok: true, url: 'http://127.0.0.1:8080/local' });
    expect(sentCdpMethods).not.toContain('Fetch.enable');
  });
});

describe('W11 box-gui open_url SSRF & CuaRelay finite timeout guards', () => {
  it('blocks disallowed protocols, metadata, private IPs, and DNS rebinding in box_gui_action open_url', async () => {
    const execCalls: Array<Record<string, unknown>> = [];
    const fakeClient = {
      screenInfo: async () => ({ display: ':1', width: 1280, height: 800 }),
      exec: async (args: Record<string, unknown>) => {
        execCalls.push(args);
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    } as unknown as BoxClientLike;
    const fakeRunner = {
      boxManager: { getScreenSeat: () => 'agent' },
    } as unknown as ToolRunnerAccess;

    for (const url of [
      'file:///etc/passwd',
      'javascript:alert(1)',
      'about:blank',
      'http://127.0.0.1:18990/admin',
      'http://localhost:3000',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.1/',
      'http://metadata.google.internal/',
    ]) {
      const res = await executeBoxGuiAction(fakeRunner, fakeClient, { action: 'open_url', url });
      expect(res.isError).toBe(true);
    }

    // Metadata IP remains blocked even when allowLocalhost is true
    const metaOptIn = await executeBoxGuiAction(
      fakeRunner,
      fakeClient,
      { action: 'open_url', url: 'http://169.254.169.254/latest/meta-data/' },
      undefined,
      undefined,
      { allowLocalhost: true },
    );
    expect(metaOptIn.isError).toBe(true);

    // DNS rebinding to loopback / metadata blocked
    const rebindRes = await executeBoxGuiAction(
      fakeRunner,
      fakeClient,
      { action: 'open_url', url: 'https://evil.example/cb' },
      undefined,
      undefined,
      { lookupFn: LOOPBACK_DNS },
    );
    expect(rebindRes.isError).toBe(true);
    expect(execCalls).toHaveLength(0);

    // Loopback allowed ONLY when allowLocalhost: true
    const localOk = await executeBoxGuiAction(
      fakeRunner,
      fakeClient,
      { action: 'open_url', url: 'http://127.0.0.1:3000/home' },
      undefined,
      undefined,
      { allowLocalhost: true },
    );
    expect(localOk.isError).toBe(false);
    expect(execCalls).toHaveLength(1);

    // Public URL allowed with public DNS
    const publicOk = await executeBoxGuiAction(
      fakeRunner,
      fakeClient,
      { action: 'open_url', url: 'https://example.com/login' },
      undefined,
      undefined,
      { lookupFn: PUBLIC_DNS },
    );
    expect(publicOk.isError).toBe(false);
    expect(execCalls).toHaveLength(2);
    expect(validateBrowserUrl('https://example.com/login')).toBe('https://example.com/login');
  });

  it('guards NaN and Infinity timeoutMs before clamping in CuaRelay.dispatchCommand & dispatchPluginCommand', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cua-timeout-'));
    const db = new HostDatabase(dir);
    cleanups.push(() => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const bus = new EventEmitter() as never;
    const relay = new CuaRelay(db, bus);
    relay.registerComputer({
      id: 'desk-1',
      label: 'Desktop 1',
      platform: 'darwin',
      cuaEnabled: true,
      userId: 'u1',
    });

    // Non-finite timeoutMs must NOT produce NaN expiresAtMs or immediate 1ms timeout
    const p1 = relay.dispatchCommand('desk-1', 'screenshot', {}, Number.NaN, { userId: 'u1', role: 'admin' });
    const pending1 = relay.pullPending('desk-1');
    expect(pending1).toHaveLength(1);
    const cmd1 = pending1[0]!;
    expect(Number.isFinite(cmd1.expiresAtMs)).toBe(true);
    const delta1 = cmd1.expiresAtMs - cmd1.createdAtMs;
    expect(delta1).toBe(15_000);
    relay.submitResult('desk-1', cmd1.requestId, { ok: true });
    await expect(p1).resolves.toMatchObject({ ok: true });

    const p2 = relay.dispatchCommand('desk-1', 'screenshot', {}, Number.POSITIVE_INFINITY, { userId: 'u1', role: 'admin' });
    const pending2 = relay.pullPending('desk-1');
    expect(pending2[0]!.expiresAtMs - pending2[0]!.createdAtMs).toBe(15_000);
    relay.submitResult('desk-1', pending2[0]!.requestId, { ok: true });
    await expect(p2).resolves.toMatchObject({ ok: true });

    // Clamping bounds 50..120_000 still enforced for finite values
    const pLow = relay.dispatchCommand('desk-1', 'screenshot', {}, 5, { userId: 'u1', role: 'admin' });
    const pendingLow = relay.pullPending('desk-1');
    expect(pendingLow[0]!.expiresAtMs - pendingLow[0]!.createdAtMs).toBe(50);
    relay.submitResult('desk-1', pendingLow[0]!.requestId, { ok: true });
    await expect(pLow).resolves.toMatchObject({ ok: true });

    // dispatchPluginCommand non-finite timeoutMs falls back to 30_000
    const pPlug = relay.dispatchPluginCommand(
      'desk-1',
      { pluginId: 'p1', command: 'tool', tool: 'ping', input: {} },
      Number.NaN,
      { userId: 'u1', role: 'admin' },
    );
    const pendingPlug = relay.pullPending('desk-1');
    expect(pendingPlug).toHaveLength(1);
    expect(Number.isFinite(pendingPlug[0]!.expiresAtMs)).toBe(true);
    expect(pendingPlug[0]!.expiresAtMs - pendingPlug[0]!.createdAtMs).toBe(30_000);
    relay.submitResult('desk-1', pendingPlug[0]!.requestId, { ok: true, data: 'pong' });
    await expect(pPlug).resolves.toMatchObject({ ok: true });
  });
});

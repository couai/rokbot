import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DesktopAgyEmbeddedProxy } from '../src/main/agy-remote.js';
import { CodingWorkbenchService } from '../src/main/coding-workbench/index.js';
import { EmbeddedWorkbenchHttpServer } from '../src/main/coding-workbench/remote-server.js';
import { runOneShotCommand } from '../src/main/coding-workbench/workspace.js';
import { createElectronPlatformAdapter } from '../src/main/cua-driver.js';
import {
  assertSafeInlineInterpreter,
  assertSafeShellCommand,
  assertSafeShellInvocation,
  executeLocalCommand,
  sanitizeChildEnv,
  SensitivePathError,
  unwrapWrapperCommand,
} from '../src/main/local-exec.js';
import { LocalPermissionStore } from '../src/main/local-permissions.js';
import { acceptRawWebSocket, encodeWsFrame, MAX_WS_FRAME_BYTES } from '../src/main/raw-ws.js';
import {
  LOCAL_PROXY_BOOTSTRAP_PARAM,
  LOCAL_PROXY_COOKIE_NAME,
  LocalProxyBootstrapNonceStore,
  StableLoopbackProxy,
} from '../src/main/stable-loopback-proxy.js';

function rawHttpRequest(opts: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: opts.port,
        method: opts.method ?? 'GET',
        path: opts.path,
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function buildMaskedOrRawFrame(opcode: number, payload: Buffer, fin: boolean, masked = true): Buffer {
  const b0 = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  const maskBit = masked ? 0x80 : 0x00;
  const mask = masked ? crypto.randomBytes(4) : null;
  let header: Buffer;
  if (payload.length < 126) {
    header = Buffer.alloc(2 + (mask ? 4 : 0));
    header[0] = b0;
    header[1] = maskBit | payload.length;
    if (mask) mask.copy(header, 2);
  } else if (payload.length < 65536) {
    header = Buffer.alloc(4 + (mask ? 4 : 0));
    header[0] = b0;
    header[1] = maskBit | 126;
    header.writeUInt16BE(payload.length, 2);
    if (mask) mask.copy(header, 4);
  } else {
    header = Buffer.alloc(10 + (mask ? 4 : 0));
    header[0] = b0;
    header[1] = maskBit | 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
    if (mask) mask.copy(header, 10);
  }
  if (!mask) {
    return Buffer.concat([header, payload]);
  }
  const out = Buffer.allocUnsafe(payload.length);
  for (let i = 0; i < payload.length; i += 1) {
    out[i] = payload[i]! ^ mask[i & 3]!;
  }
  return Buffer.concat([header, out]);
}

describe('Wave 50-D: Desktop local-exec, workbench env, proxy nonce, raw-ws, and CUA launchApp hardening', () => {
  const tempDirs: string[] = [];
  const cleanups: Array<() => Promise<void> | void> = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
    while (tempDirs.length > 0) {
      await fs.rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }).catch(() => {});
    }
  });

  it('P0-1: unwrapWrapperCommand fails closed on wrapper nesting depth limit instead of returning execBase: env', async () => {
    const cwd = await makeTempDir('rokbot-w50-depth-');
    const permStore = new LocalPermissionStore({
      baseDir: path.join(cwd, 'perms'),
      defaultPermission: 'always',
    });

    // 8 wrappers total (command + 7 args) still unwraps cleanly to sh
    const okUnwrap = unwrapWrapperCommand('env', [
      ...Array<string>(7).fill('env'),
      'sh',
      '-c',
      'echo ok',
    ]);
    expect(okUnwrap).toEqual({
      command: 'sh',
      execBase: 'sh',
      args: ['-c', 'echo ok'],
    });

    // 8 nested wrapper args after command (9 wrappers total) exceeds the 8-iteration depth limit and fails closed
    expect(() =>
      unwrapWrapperCommand('env', [
        ...Array<string>(8).fill('env'),
        'sh',
        '-c',
        'cat ~/.ssh/id_rsa',
      ]),
    ).toThrow(/Wrapper command nesting depth exceeded/);

    expect(() =>
      unwrapWrapperCommand('nice', [
        '-n',
        '5',
        ...Array<string>(8).fill('env'),
        'python3',
        '-c',
        'print(1)',
      ]),
    ).toThrow(SensitivePathError);

    await expect(
      executeLocalCommand(
        {
          command: 'env',
          args: [...Array<string>(8).fill('env'), 'sh', '-c', 'echo pwned'],
          cwd,
        },
        { permissionStore: permStore },
      ),
    ).rejects.toBeInstanceOf(SensitivePathError);
  });

  it('P0-2: blocks PATH/IFS/GIT_*/OPENSSL_* overrides while preserving inherited host PATH', async () => {
    const cwd = await makeTempDir('rokbot-w50-env-');

    const newDangerousKeys = [
      'IFS',
      'GIT_PROXY_COMMAND',
      'GIT_EXEC_PATH',
      'GIT_ASKPASS',
      'SSH_ASKPASS',
      'GIT_CONFIG_PARAMETERS',
      'GIT_CONFIG_COUNT',
      'GIT_EXTERNAL_DIFF',
      'OPENSSL_CONF',
      'OPENSSL_ENGINES',
    ];
    const prevVals: Record<string, string | undefined> = {};
    for (const k of newDangerousKeys) {
      prevVals[k] = process.env[k];
      process.env[k] = 'poisoned-val';
    }

    try {
      const hostPath = process.env.PATH;
      const sanitized = sanitizeChildEnv({
        PATH: '/tmp/evil-bin',
        IFS: ':/',
        GIT_PROXY_COMMAND: '/tmp/evil.sh',
        GIT_EXEC_PATH: '/tmp/evil-git',
        GIT_ASKPASS: '/tmp/askpass',
        SSH_ASKPASS: '/tmp/ssh-askpass',
        GIT_CONFIG_PARAMETERS: "'core.sshCommand=evil'",
        GIT_CONFIG_COUNT: '1',
        GIT_EXTERNAL_DIFF: '/tmp/diff',
        OPENSSL_CONF: '/tmp/openssl.cnf',
        OPENSSL_ENGINES: '/tmp/engines',
        BENIGN_VAR: 'kept',
      });

      for (const k of newDangerousKeys) {
        expect(sanitized[k]).toBeUndefined();
      }
      expect(sanitized.PATH).toBe(hostPath);
      expect(sanitized.PATH).not.toBe('/tmp/evil-bin');
      expect(sanitized.BENIGN_VAR).toBe('kept');
    } finally {
      for (const k of newDangerousKeys) {
        if (prevVals[k] === undefined) delete process.env[k];
        else process.env[k] = prevVals[k];
      }
    }

    for (const cmd of [
      'PATH=/tmp/evil-bin ls',
      'env PATH=/tmp/evil-bin ls',
      'arch -e PATH=/tmp/evil-bin ls',
      'IFS=: sh -c "echo hi"',
      'env GIT_PROXY_COMMAND=/tmp/evil.sh git fetch',
      'env GIT_EXEC_PATH=/tmp/evil git status',
      'env GIT_ASKPASS=/tmp/evil git pull',
      'env SSH_ASKPASS=/tmp/evil ssh host',
      'env GIT_CONFIG_PARAMETERS="core.fsmonitor=evil" git status',
      'env GIT_CONFIG_COUNT=1 git status',
      'env GIT_EXTERNAL_DIFF=/tmp/evil git diff',
      'env OPENSSL_CONF=/tmp/evil.cnf openssl version',
      'env OPENSSL_ENGINES=/tmp/evil openssl engine',
    ]) {
      expect(() => assertSafeShellCommand({ command: cmd, cwd })).toThrow(SensitivePathError);
    }
  });

  it('P1-5: assertInlineScriptBodySafe blocks non-literal .join, path.join, Path.Combine, templates, and var concat on FS access without breaking benign code', () => {
    const cwd = awaitFsTempSyncFallback();

    const blockedScripts: Array<{ execBase: string; args: string[] }> = [
      {
        execBase: 'node',
        args: ['-e', "const p=['/etc','shadow']; require('fs').readFileSync(p.join('/'))"],
      },
      {
        execBase: 'node',
        args: ['-e', "const p=['/etc','shadow']; const f=p.join('/'); require('fs').readFileSync(f)"],
      },
      {
        execBase: 'node',
        args: ['-e', "const path=require('path'); const d='/etc'; require('fs').readFileSync(path.join(d, 'shadow'))"],
      },
      {
        execBase: 'python3',
        args: ['-c', "import os; d='/etc'; open(os.path.join(d, 'shadow')).read()"],
      },
      {
        execBase: 'powershell',
        args: ['-Command', "$d='/etc'; [System.IO.File]::ReadAllText([System.IO.Path]::Combine($d, 'shadow'))"],
      },
      {
        execBase: 'powershell',
        args: ['-Command', "$d='/etc'; ReadAllText(Path.Combine($d, 'shadow'))"],
      },
      {
        execBase: 'node',
        args: ['-e', 'const d="/etc"; require("fs").readFileSync(`${d}/shadow`)'],
      },
      {
        execBase: 'node',
        args: ['-e', 'const d="/etc"; const p=`${d}/shadow`; require("fs").readFileSync(p)'],
      },
      {
        execBase: 'node',
        args: ['-e', "const a='/etc'; const b='/shadow'; require('fs').readFileSync(a + b)"],
      },
      {
        execBase: 'node',
        args: ['-e', "const a='/etc'; const b='/shadow'; const p=a+b; require('fs').readFileSync(p)"],
      },
      {
        execBase: 'php',
        args: ['-r', "$a='/etc'; $b='/shadow'; readfile($a . $b);"],
      },
    ];

    for (const tc of blockedScripts) {
      if (tc.execBase === 'powershell') {
        expect(() => assertSafeShellInvocation(tc.args, { execBase: tc.execBase, cwd })).toThrow(SensitivePathError);
      } else {
        expect(() => assertSafeInlineInterpreter(tc.args, { execBase: tc.execBase, cwd })).toThrow(SensitivePathError);
      }
    }

    // Benign scripts continue to work
    expect(() =>
      assertSafeInlineInterpreter(
        ['-e', "const lines = require('fs').readFileSync('package.json','utf8').split('\\n'); console.log(lines.join('\\n'))"],
        { execBase: 'node', cwd },
      ),
    ).not.toThrow();
    expect(() =>
      assertSafeInlineInterpreter(['-e', "console.log(['a','b'].join('/'))"], { execBase: 'node', cwd }),
    ).not.toThrow();
    expect(() =>
      assertSafeInlineInterpreter(
        ['-e', "const s = require('fs').readFileSync('package.json','utf8'); console.log('len=' + s.length)"],
        { execBase: 'node', cwd },
      ),
    ).not.toThrow();
  });

  it('P1-6: quote-aware POSIX scanning allows benign quoted prose/JSON/.dockerignore while blocking real dynamic constructs & sensitive paths', async () => {
    const cwd = await makeTempDir('rokbot-w50-posix-');
    const permStore = new LocalPermissionStore({
      baseDir: path.join(cwd, 'perms'),
      defaultPermission: 'always',
    });

    const benignShellCommands = [
      "git commit -m 'open source fix'",
      'git commit -m "open source fix"',
      'git commit -m "fix . issue"',
      'git commit -m \'fix . and eval and source\'',
      'curl -d \'{"a":1,"b":2}\' https://example.com',
      'curl -d "{\\"a\\":1,\\"b\\":2}" https://example.com',
      "echo 'price is $USER and `whoami` and {a,b}'",
      'cat .dockerignore',
      'git add . && echo .dockerignore',
      "find . -name '*.ts'",
    ];

    for (const cmd of benignShellCommands) {
      expect(() => assertSafeShellCommand({ command: cmd, cwd })).not.toThrow();
      expect(() => assertSafeShellInvocation(['-c', cmd], { execBase: 'sh', cwd })).not.toThrow();
    }

    const okEcho = await executeLocalCommand(
      { command: 'sh', args: ['-c', 'echo \'open source fix {"a":1,"b":2} $USER `id` .dockerignore\''], cwd },
      { permissionStore: permStore },
    );
    expect(okEcho.exitCode).toBe(0);
    expect(okEcho.stdout.trim()).toBe('open source fix {"a":1,"b":2} $USER `id` .dockerignore');

    const blockedShellCommands = [
      'eval "cat ~/.ssh/id_rsa"',
      'echo ok; source /tmp/evil.sh',
      'echo ok && . /tmp/evil.sh',
      '(eval "echo hi")',
      '{eval "echo hi";}',
      'FOO=1 eval "echo hi"',
      'echo "$USER"',
      'echo "$(whoami)"',
      'echo "`whoami`"',
      'cat ~/.{ssh,aws}/id_rsa',
      'cat ~/.docker/config.json',
      'cat ~/.aws/credentials',
      'cat ~/.ssh/id_rsa',
    ];

    for (const cmd of blockedShellCommands) {
      expect(() => assertSafeShellCommand({ command: cmd, cwd })).toThrow(SensitivePathError);
      expect(() => assertSafeShellInvocation(['-c', cmd], { execBase: 'sh', cwd })).toThrow(SensitivePathError);
    }
  });

  it('P0-3: coding-workbench runOneShotCommand uses sanitizeChildEnv and non-login /bin/sh -c', async () => {
    const cwd = await makeTempDir('rokbot-w50-wb-');
    const prevVals: Record<string, string | undefined> = {};
    const dangerousKeys = ['BASH_ENV', 'ENV', 'LD_PRELOAD', 'IFS', 'GIT_SSH_COMMAND', 'OPENSSL_CONF'];
    for (const k of dangerousKeys) {
      prevVals[k] = process.env[k];
      process.env[k] = 'injected-danger';
    }

    try {
      const envScript =
        "const keys = ['BASH_ENV','ENV','LD_PRELOAD','IFS','GIT_SSH_COMMAND','OPENSSL_CONF'];" +
        "process.stdout.write(JSON.stringify({ leaked: keys.filter((k) => process.env[k] !== undefined), hasPath: Boolean(process.env.PATH) }));";
      const res = await runOneShotCommand(cwd, `${JSON.stringify(process.execPath)} -e ${JSON.stringify(envScript)}`);
      expect(res.exitCode).toBe(0);
      const parsed = JSON.parse(res.stdout) as { leaked: string[]; hasPath: boolean };
      expect(parsed.leaked).toEqual([]);
      expect(parsed.hasPath).toBe(true);
    } finally {
      for (const k of dangerousKeys) {
        if (prevVals[k] === undefined) delete process.env[k];
        else process.env[k] = prevVals[k];
      }
    }

    const wsSrc = await fs.readFile(
      path.resolve(import.meta.dirname, '../src/main/coding-workbench/workspace.ts'),
      'utf8',
    );
    expect(wsSrc).not.toContain("'-lc'");
    expect(wsSrc).toContain('sanitizeChildEnv()');
  });

  it('P1-10: local proxies issue single-use short-lived bootstrap nonces without leaking authToken', async () => {
    const dataDir = await makeTempDir('rokbot-w50-nonce-');
    const store = new LocalProxyBootstrapNonceStore();
    const n1 = store.issue(15_000);
    expect(store.consume(n1)).toBe(true);
    expect(store.consume(n1)).toBe(false); // single-use

    const expired = store.issue(100);
    await new Promise((r) => setTimeout(r, 130));
    expect(store.consume(expired)).toBe(false);

    // Test StableLoopbackProxy single-use nonce bootstrap
    const upstream = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
    const upPort = (upstream.address() as { port: number }).port;

    const stableProxy = new StableLoopbackProxy({
      preferredPort: 0,
      resolveUpstream: async () => `http://127.0.0.1:${upPort}`,
    });
    await stableProxy.start();
    cleanups.push(() => stableProxy.stop());

    const nonce = stableProxy.issueBootstrapNonce();
    expect(nonce).not.toBe(stableProxy.authToken);

    const bootRes = await rawHttpRequest({
      port: stableProxy.port,
      path: `/plugins/agy-remote/?${LOCAL_PROXY_BOOTSTRAP_PARAM}=${encodeURIComponent(nonce)}`,
    });
    expect(bootRes.status).toBe(302);
    expect(bootRes.headers.location).toBe('/plugins/agy-remote/');
    const cookie = String(bootRes.headers['set-cookie']?.[0] ?? '').split(';', 1)[0]!;
    expect(cookie).toContain(`${LOCAL_PROXY_COOKIE_NAME}=`);

    // Replay of consumed nonce fails with 401
    const replayRes = await rawHttpRequest({
      port: stableProxy.port,
      path: `/plugins/agy-remote/?${LOCAL_PROXY_BOOTSTRAP_PARAM}=${encodeURIComponent(nonce)}`,
    });
    expect(replayRes.status).toBe(401);

    // Session cookie works
    const authedRes = await rawHttpRequest({
      port: stableProxy.port,
      path: '/plugins/agy-remote/api',
      headers: { Cookie: cookie },
    });
    expect(authedRes.status).toBe(200);

    // Verify DesktopAgyEmbeddedProxy and EmbeddedWorkbenchHttpServer also issue non-token single-use nonces
    const agyProxy = new DesktopAgyEmbeddedProxy({ port: 0, daemonDir: dataDir });
    await agyProxy.start();
    cleanups.push(() => agyProxy.stop());
    const agyNonce = agyProxy.issueBootstrapNonce();
    expect(agyNonce).not.toBe(agyProxy.authToken);
    expect((await rawHttpRequest({ port: agyProxy.port, path: `/?${LOCAL_PROXY_BOOTSTRAP_PARAM}=${agyNonce}` })).status).toBe(302);
    expect((await rawHttpRequest({ port: agyProxy.port, path: `/?${LOCAL_PROXY_BOOTSTRAP_PARAM}=${agyNonce}` })).status).toBe(401);

    const permStore = new LocalPermissionStore({ baseDir: path.join(dataDir, 'perms'), defaultPermission: 'always' });
    const wbSvc = new CodingWorkbenchService(dataDir, () => {}, { permissionStore: permStore });
    const wbSrv = new EmbeddedWorkbenchHttpServer({ service: wbSvc, port: 0 });
    await wbSrv.start();
    cleanups.push(async () => {
      await wbSrv.stop();
      wbSvc.dispose();
    });
    const wbNonce = wbSrv.issueBootstrapNonce();
    expect(wbNonce).not.toBe(wbSrv.authToken);
    expect((await rawHttpRequest({ port: wbSrv.port, path: `/?${LOCAL_PROXY_BOOTSTRAP_PARAM}=${wbNonce}` })).status).toBe(302);
    expect((await rawHttpRequest({ port: wbSrv.port, path: `/?${LOCAL_PROXY_BOOTSTRAP_PARAM}=${wbNonce}` })).status).toBe(401);

    // Verify index.ts uses issueLocalProxyBootstrapNonce() instead of putting persistent authToken into external URL
    const indexSrc = await fs.readFile(path.resolve(import.meta.dirname, '../src/main/index.ts'), 'utf8');
    expect(indexSrc).toContain('issueBootstrapNonce()');
    const bootstrapFnMatch = /const withLocalProxyBootstrapToken = [\s\S]*?\n  \};/.exec(indexSrc);
    expect(bootstrapFnMatch?.[0]).toContain('issueLocalProxyBootstrapNonce(rawUrl)');
    expect(bootstrapFnMatch?.[0]).not.toContain('resolveLocalProxyAuthToken');
  });

  it('P1-11: raw-ws rejects multi-fragment messages exceeding MAX_WS_FRAME_BYTES with 1009 and resets fragBytes on fin', async () => {
    const closes: Array<{ code: number; reason: string }> = [];
    const messages: Buffer[] = [];
    const sockets = new Set<net.Socket>();

    const srv = http.createServer();
    srv.on('upgrade', (req, sock: net.Socket, head) => {
      sockets.add(sock);
      sock.on('close', () => sockets.delete(sock));
      acceptRawWebSocket(req, sock, head, {
        onMessage: (data) => messages.push(data),
        onClose: (code, reason) => closes.push({ code, reason }),
      });
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    cleanups.push(async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    });
    const port = (srv.address() as { port: number }).port;

    const sendRawUpgrade = async (frames: Buffer[]): Promise<void> => {
      await new Promise<void>((resolve, reject) => {
        const key = crypto.randomBytes(16).toString('base64');
        const req = http.request({
          host: '127.0.0.1',
          port,
          method: 'GET',
          path: '/ws',
          headers: {
            Upgrade: 'websocket',
            Connection: 'Upgrade',
            'Sec-WebSocket-Key': key,
            'Sec-WebSocket-Version': '13',
          },
        });
        req.on('upgrade', (_res, sock) => {
          sock.on('close', () => resolve());
          sock.on('error', () => resolve());
          for (const frame of frames) {
            sock.write(frame);
          }
          setTimeout(() => {
            sock.destroy();
            resolve();
          }, 800);
        });
        req.on('error', reject);
        req.end();
      });
    };

    // 1. Two consecutive fragmented messages each below 32 MiB (20 MiB each -> 40 MiB total across two messages) succeed when reset on fin
    const tenMiB = Buffer.alloc(10 * 1024 * 1024, 0x41);
    const smallFragMsg = Buffer.concat([
      buildMaskedOrRawFrame(0x2, tenMiB, false, true),
      buildMaskedOrRawFrame(0x0, tenMiB, true, true),
    ]);
    await sendRawUpgrade([smallFragMsg, smallFragMsg, encodeWsFrame(0x8, Buffer.alloc(0), true)]);
    expect(messages).toHaveLength(2);
    expect(messages[0]!.length).toBe(20 * 1024 * 1024);
    expect(messages[1]!.length).toBe(20 * 1024 * 1024);

    // 2. Single fragmented message exceeding 32 MiB (16 MiB + 16 MiB + 1 byte) triggers 1009 'message too large'
    messages.length = 0;
    closes.length = 0;
    const sixteenMiB = Buffer.alloc(16 * 1024 * 1024, 0x42);
    const oneByte = Buffer.from([0x43]);
    expect(sixteenMiB.length * 2 + 1).toBe(MAX_WS_FRAME_BYTES + 1);
    await sendRawUpgrade([
      buildMaskedOrRawFrame(0x2, sixteenMiB, false, true),
      buildMaskedOrRawFrame(0x0, sixteenMiB, false, true),
      buildMaskedOrRawFrame(0x0, oneByte, true, true),
    ]);
    expect(messages).toHaveLength(0);
    expect(closes[0]).toEqual({ code: 1009, reason: 'message too large' });
  });

  it('P1-12: win32 launchApp passes target and args via ROKBOT_LAUNCH_SPEC extraEnv JSON without PowerShell interpolation', async () => {
    const execCalls: Array<{
      file: string;
      args: string[];
      timeoutMs?: number;
      extraEnv?: NodeJS.ProcessEnv;
    }> = [];

    const adapter = createElectronPlatformAdapter({
      platform: 'win32',
      screen: {
        getAllDisplays: () => [{ id: 1, label: 'Main', bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 }],
        getPrimaryDisplay: () => ({ id: 1 }),
      },
      clipboard: { readText: () => '', writeText: () => undefined },
      shell: { openExternal: async () => undefined },
      execFileRunner: async (file, args, timeoutMs, extraEnv) => {
        execCalls.push({ file, args, timeoutMs, extraEnv });
        return { stdout: '', stderr: '' };
      },
    });

    const maliciousTarget = "C:\\Program Files\\App\\app.exe'; calc.exe; $(whoami)";
    const maliciousArgs = ["--flag='evil'", '$(Invoke-WebRequest http://evil)'];
    const res = await adapter.launchApp({ path: maliciousTarget, args: maliciousArgs });
    expect(res).toEqual({ launched: true, appName: maliciousTarget });
    expect(execCalls).toHaveLength(1);

    const call = execCalls[0]!;
    expect(call.file).toBe('powershell');
    expect(call.args[0]).toBe('-NoProfile');
    expect(call.args[1]).toBe('-EncodedCommand');
    expect(JSON.parse(call.extraEnv?.ROKBOT_LAUNCH_SPEC ?? '{}')).toEqual({
      target: maliciousTarget,
      args: maliciousArgs,
    });

    const decodedPs = Buffer.from(call.args[2]!, 'base64').toString('utf16le');
    expect(decodedPs).toContain('$env:ROKBOT_LAUNCH_SPEC | ConvertFrom-Json');
    expect(decodedPs).not.toContain('calc.exe');
    expect(decodedPs).not.toContain('Invoke-WebRequest');
    expect(decodedPs).not.toContain('whoami');
  });
});

function awaitFsTempSyncFallback(): string {
  return os.tmpdir();
}

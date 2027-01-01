import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: {
    name: 'RokBot',
    getAppPath: () => process.cwd(),
    getPath: () => os.tmpdir(),
    getVersion: () => '0.3.11',
  },
  BrowserWindow: vi.fn(),
  clipboard: {},
  desktopCapturer: {},
  dialog: {},
  globalShortcut: {},
  ipcMain: { handle: vi.fn(), on: vi.fn(), removeHandler: vi.fn() },
  Menu: {},
  nativeImage: { createEmpty: () => ({ isEmpty: () => true }) },
  nativeTheme: {},
  Notification: { isSupported: () => false },
  powerMonitor: { on: vi.fn() },
  protocol: { registerSchemesAsPrivileged: vi.fn(), handle: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
  screen: {},
  session: {},
  shell: { openExternal: vi.fn() },
  systemPreferences: {},
}));

import { DiskAssetCache } from '../src/main/asset-cache.js';
import { CredentialStore, type SafeCipher } from '../src/main/credential-store.js';
import { HostBridge } from '../src/main/host-bridge.js';
import { createRokbotHostProtocolHandler, isAllowedRokbotHostMethod } from '../src/main/index.js';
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
import { DiskMediaRangeCache } from '../src/main/media-range-cache.js';
import { StableLoopbackProxy } from '../src/main/stable-loopback-proxy.js';

function rawHttpStatus(opts: { port: number; method?: string; path: string; headers?: Record<string, string> }): Promise<number> {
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
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function rawWsUpgradeStatus(opts: { port: number; path: string; headers?: Record<string, string> }): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: opts.port,
      path: opts.path,
      method: 'GET',
      headers: {
        Upgrade: 'websocket',
        Connection: 'Upgrade',
        'Sec-WebSocket-Key': Buffer.from('wave49-ws-test!!').toString('base64'),
        'Sec-WebSocket-Version': '13',
        ...(opts.headers ?? {}),
      },
    });
    req.on('upgrade', (_res, sock) => {
      sock.destroy();
      resolve(101);
    });
    req.on('response', (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

describe('Wave 49-D: Desktop local-exec, protocol forwarding, and traversal hardening', () => {
  const tempDirs: string[] = [];
  const cleanups: Array<() => Promise<void> | void> = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  async function makeCredStore(): Promise<CredentialStore> {
    const dir = await makeTempDir('rokbot-w49-store-');
    const cipher: SafeCipher = {
      isEncryptionAvailable: () => false,
      encryptString: (s) => Buffer.from(s, 'utf8'),
      decryptString: (b) => b.toString('utf8'),
    };
    return new CredentialStore({
      filePath: path.join(dir, 'accounts.json'),
      cipher,
      allowUnencryptedFallback: true,
    });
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

  it('P0-1: parses POSIX short-flag clusters, deno eval, unrecognized inline flags, and -- boundaries', async () => {
    const cwd = await makeTempDir('rokbot-w49-p01-');
    const permStore = new LocalPermissionStore({
      baseDir: path.join(cwd, 'perms'),
      defaultPermission: 'always',
    });

    const nodeObf = 'require("fs").readFileSync(String.fromCharCode(47,101,116,99,47,115,104,97,100,111,119))';
    const pyObf = 'import os; open(chr(47)+chr(101)+chr(116)+chr(99))';
    const perlObf = 'open(F, chr(47)."etc/shadow")';
    const rubyObf = 'File.read(47.chr + "etc/shadow")';
    const phpObf = 'readfile(chr(47)."etc/shadow");';
    const denoObf = 'Deno.readTextFileSync(String.fromCharCode(47,101,116,99,47,115,104,97,100,111,119))';

    const blockedInvocations: Array<{ execBase: string; args: string[] }> = [
      { execBase: 'node', args: ['-pe', nodeObf] },
      { execBase: 'node', args: [`-pe${nodeObf}`] },
      { execBase: 'node', args: ['-p', '-e', nodeObf] },
      { execBase: 'python3', args: ['-uc', pyObf] },
      { execBase: 'python3', args: [`-uc${pyObf}`] },
      { execBase: 'python3', args: ['-Bc', pyObf] },
      { execBase: 'perl', args: ['-ne', perlObf] },
      { execBase: 'ruby', args: ['-ne', rubyObf] },
      { execBase: 'php', args: ['-nr', phpObf] },
      { execBase: 'deno', args: ['eval', denoObf] },
      { execBase: 'deno', args: ['eval', '--ext=ts', denoObf] },
      { execBase: 'deno', args: ['eval', '--', denoObf] },
      { execBase: 'node', args: ['--eval-custom', nodeObf] },
      { execBase: 'node', args: ['--eval'] },
    ];

    for (const tc of blockedInvocations) {
      expect(() => assertSafeInlineInterpreter(tc.args, { execBase: tc.execBase, cwd })).toThrow(SensitivePathError);
      await expect(
        executeLocalCommand({ command: tc.execBase, args: tc.args, cwd }, { permissionStore: permStore }),
      ).rejects.toBeInstanceOf(SensitivePathError);
    }

    // Also caught inside sh -c
    expect(() => assertSafeShellCommand({ command: `sh -c 'python3 -uc "${pyObf}"'`, cwd })).toThrow(SensitivePathError);
    expect(() => assertSafeShellCommand({ command: `sh -c 'deno eval "${denoObf}"'`, cwd })).toThrow(SensitivePathError);

    // After `--` on non-eval invocations, `-e` is treated as a positional arg rather than an inline eval flag
    expect(() => assertSafeInlineInterpreter(['--', '-e', nodeObf], { execBase: 'node', cwd })).not.toThrow();

    // Benign short-flag clusters and deno eval remain allowed
    const okNodePe = await executeLocalCommand(
      { command: process.execPath, args: ['-pe', '1 + 2'], cwd },
      { permissionStore: permStore },
    );
    expect(okNodePe.exitCode).toBe(0);
    expect(okNodePe.stdout.trim()).toBe('3');
    expect(() => assertSafeInlineInterpreter(['eval', 'console.log(1 + 2)'], { execBase: 'deno', cwd })).not.toThrow();
  });

  it('P0-2: blocks (eval)/{eval}, unwrapped eval/source/., shell-targeted <<</<<, env -iS, and expanded wrappers', async () => {
    const cwd = await makeTempDir('rokbot-w49-p02-');
    const permStore = new LocalPermissionStore({
      baseDir: path.join(cwd, 'perms'),
      defaultPermission: 'always',
    });

    const blockedShellScripts = [
      '(eval "cat ~/.ssh/id_rsa")',
      '{eval "cat ~/.ssh/id_rsa";}',
      '{ eval "echo hi"; }',
      '(source /tmp/evil.sh)',
      '(. /tmp/evil.sh)',
      'env eval "echo hi"',
      'nice source /tmp/evil.sh',
      'stdbuf -o0 . /tmp/evil.sh',
      'sh <<< "cat ~/.ssh/id_rsa"',
      'bash <<< \'python3 -c "import os; open(chr(47))"\'',
      '<<< "echo hi" bash',
      'python3 << \'EOF\'\nimport os; open(chr(47))\nEOF',
      'node <<-EOF\nrequire("fs").readFileSync("/etc/shadow")\nEOF',
      'cat << \'EOF\' | bash\ncat ~/.ssh/id_rsa\nEOF',
      'env -iS\'python3 -c "import os; open(chr(47))"\'',
      'env -iS \'node -pe "require(\\"fs\\").readFileSync(String.fromCharCode(47,101,116,99,47,115,104,97,100,111,119))"\'',
      'stdbuf -o0 python3 -uc "import os; open(chr(47))"',
      'arch -arm64 node -pe "require(\'fs\').readFileSync(String.fromCharCode(47,101,116,99,47,115,104,97,100,111,119))"',
      'arch -e HOME=/tmp/evil sh -c "echo hi"',
      'setsid -f sh -c "(eval \'echo hi\')"',
      'script -q /dev/null python3 -Bc "import os; open(chr(47))"',
      'script -c "python3 -c \'import os; open(chr(47))\'" /dev/null',
      'caffeinate -dims bash -c "sh <<< \'echo hi\'"',
    ];

    for (const script of blockedShellScripts) {
      expect(() => assertSafeShellCommand({ command: script, cwd })).toThrow(SensitivePathError);
      expect(() => assertSafeShellInvocation(['-c', script], { execBase: 'sh', cwd })).toThrow(SensitivePathError);
      await expect(
        executeLocalCommand({ command: 'sh', args: ['-c', script], cwd }, { permissionStore: permStore }),
      ).rejects.toBeInstanceOf(SensitivePathError);
    }

    // Direct unwrapped commands & wrapper invocations
    expect(unwrapWrapperCommand('env', ['-iSpython3 -c "print(1)"'])).toEqual({
      command: 'python3',
      execBase: 'python3',
      args: ['-c', 'print(1)'],
    });
    expect(unwrapWrapperCommand('stdbuf', ['-o0', '-e0', 'python3', '-c', '1'])).toEqual({
      command: 'python3',
      execBase: 'python3',
      args: ['-c', '1'],
    });
    expect(unwrapWrapperCommand('arch', ['-arm64', 'node', '-pe', '1'])).toEqual({
      command: 'node',
      execBase: 'node',
      args: ['-pe', '1'],
    });
    expect(unwrapWrapperCommand('setsid', ['-f', 'bash', '-c', 'echo 1'])).toEqual({
      command: 'bash',
      execBase: 'bash',
      args: ['-c', 'echo 1'],
    });
    expect(unwrapWrapperCommand('script', ['-q', '/dev/null', 'python3', '-c', '1'])).toEqual({
      command: 'python3',
      execBase: 'python3',
      args: ['-c', '1'],
    });
    expect(unwrapWrapperCommand('script', ['-c', 'python3 -c "1"', '/dev/null'])).toEqual({
      command: 'sh',
      execBase: 'sh',
      args: ['-c', 'python3 -c "1"'],
    });
    expect(unwrapWrapperCommand('caffeinate', ['-t', '30', 'sh', '-c', 'echo 1'])).toEqual({
      command: 'sh',
      execBase: 'sh',
      args: ['-c', 'echo 1'],
    });

    await expect(
      executeLocalCommand({ command: 'eval', args: ['echo ok'], cwd }, { permissionStore: permStore }),
    ).rejects.toBeInstanceOf(SensitivePathError);
    await expect(
      executeLocalCommand(
        {
          command: 'env',
          args: [`-iS${process.execPath} -pe "require('fs').readFileSync(String.fromCharCode(47,101,116,99,47,115,104,97,100,111,119))"`],
          cwd,
        },
        { permissionStore: permStore },
      ),
    ).rejects.toBeInstanceOf(SensitivePathError);

    // Benign bitshift inside quotes, non-shell heredoc, and benign env -iS parsing remain allowed
    expect(() => assertSafeShellCommand({ command: 'node -e "console.log(1 << 2)"', cwd })).not.toThrow();
    expect(() => assertSafeShellCommand({ command: "cat << 'EOF'\nhello\nEOF", cwd })).not.toThrow();
    expect(() => assertSafeShellCommand({ command: `env -iS${process.execPath} -e "process.stdout.write('w49-is-ok')"`, cwd })).not.toThrow();
    expect(unwrapWrapperCommand('env', [`-iS${process.execPath} -e "process.stdout.write('w49-is-ok')"`])).toEqual({
      command: process.execPath,
      execBase: 'node',
      args: ['-e', "process.stdout.write('w49-is-ok')"],
    });

    // Benign env -i runs cleanly across BSD, GNU, and uutils env implementations
    const okEnvIS = await executeLocalCommand(
      {
        command: 'env',
        args: ['-i', process.execPath, '-e', "process.stdout.write('w49-is-ok')"],
        cwd,
      },
      { permissionStore: permStore },
    );
    expect(okEnvIS.exitCode).toBe(0);
    expect(okEnvIS.stdout).toBe('w49-is-ok');
  });

  it('P0-3: sanitizeChildEnv and shell/env prefixes block dangerous env keys and HOME/USERPROFILE overrides while keeping benign vars', async () => {
    const cwd = await makeTempDir('rokbot-w49-p03-');

    const prevVals: Record<string, string | undefined> = {};
    const testKeys = [
      'ZDOTDIR',
      'SHELLOPTS',
      'BASHOPTS',
      'PS4',
      'PYTHONPATH',
      'PYTHONHOME',
      'PERL5LIB',
      'RUBYLIB',
      'NODE_PATH',
      'LD_LIBRARY_PATH',
      'LD_AUDIT',
      'LD_CUSTOM_TEST',
      'DYLD_FORCE_FLAT_NAMESPACE',
      'GIT_SSH_COMMAND',
    ];
    for (const k of testKeys) {
      prevVals[k] = process.env[k];
      process.env[k] = 'injected-value';
    }

    try {
      const sanitized = sanitizeChildEnv({
        HOME: '/tmp/evil-home',
        USERPROFILE: 'C:\\evil-home',
        ZDOTDIR: '/tmp/evil-zdot',
        PYTHONPATH: '/tmp/evil-py',
        LD_PRELOAD: '/tmp/evil.so',
        LD_ANY: '1',
        DYLD_CUSTOM: '1',
        GIT_SSH_COMMAND: 'id',
        SAFE_CUSTOM_VAR: 'keep-me',
      });

      for (const k of testKeys) {
        expect(sanitized[k]).toBeUndefined();
      }
      expect(sanitized.LD_PRELOAD).toBeUndefined();
      expect(sanitized.LD_ANY).toBeUndefined();
      expect(sanitized.DYLD_CUSTOM).toBeUndefined();
      expect(sanitized.HOME).not.toBe('/tmp/evil-home');
      expect(sanitized.USERPROFILE).not.toBe('C:\\evil-home');
      expect(sanitized.SAFE_CUSTOM_VAR).toBe('keep-me');
    } finally {
      for (const k of testKeys) {
        if (prevVals[k] === undefined) delete process.env[k];
        else process.env[k] = prevVals[k];
      }
    }

    // Inline shell and `env` overrides for HOME / USERPROFILE / ZDOTDIR / GIT_SSH_COMMAND / LD_* / DYLD_* are rejected
    for (const badCmd of [
      'HOME=/tmp/evil sh -c "echo hi"',
      'USERPROFILE=/tmp/evil sh -c "echo hi"',
      'env HOME=/tmp/evil echo ok',
      'env ZDOTDIR=/tmp/evil zsh -c "echo ok"',
      'env GIT_SSH_COMMAND="cat ~/.ssh/id_rsa" git status',
      'env LD_AUDIT=/tmp/evil.so ls',
      'env DYLD_PRINT_LIBRARIES=1 ls',
    ]) {
      expect(() => assertSafeShellCommand({ command: badCmd, cwd })).toThrow(SensitivePathError);
    }
  });

  it('P1-1: blocks PowerShell [char], Text.Encoding::...GetString, and computed path joins without breaking safe scripts', async () => {
    const cwd = await makeTempDir('rokbot-w49-p11-');

    const blockedScripts: Array<{ execBase: string; args: string[] }> = [
      {
        execBase: 'powershell',
        args: ['-Command', "Get-Content ([char]47 + 'etc/' + [char]115 + 'hadow')"],
      },
      {
        execBase: 'pwsh',
        args: ['-Command', "Get-Content ([System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('L2V0Yy9zaGFkb3c=')))"],
      },
      {
        execBase: 'powershell',
        args: ['-Command', "iex ([System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('ZWNobyAx')))"],
      },
      {
        execBase: 'node',
        args: ['-e', "require('fs').readFileSync(['/etc','shadow'].join('/'))"],
      },
      {
        execBase: 'node',
        args: ['-e', "const d='/etc'; require('fs').readFileSync([d,'shadow'].join('/'))"],
      },
      {
        execBase: 'python3',
        args: ['-c', "open('/'.join(['/etc','shadow'])).read()"],
      },
      {
        execBase: 'powershell',
        args: ['-Command', "Get-Content (('/etc','shadow') -join '/')"],
      },
    ];

    for (const tc of blockedScripts) {
      if (tc.execBase === 'powershell' || tc.execBase === 'pwsh') {
        expect(() => assertSafeShellInvocation(tc.args, { execBase: tc.execBase, cwd })).toThrow(SensitivePathError);
      } else {
        expect(() => assertSafeInlineInterpreter(tc.args, { execBase: tc.execBase, cwd })).toThrow(SensitivePathError);
      }
    }

    // Legitimate scripts that do not obfuscate sensitive paths remain allowed
    expect(() =>
      assertSafeInlineInterpreter(['-e', "const lines = require('fs').readFileSync('package.json','utf8').split('\\n'); console.log(lines.join('\\n'))"], {
        execBase: 'node',
        cwd,
      }),
    ).not.toThrow();
    expect(() =>
      assertSafeInlineInterpreter(['-e', "console.log(['a','b'].join('/'))"], { execBase: 'node', cwd }),
    ).not.toThrow();
    expect(() =>
      assertSafeShellInvocation(['-Command', 'Write-Output ([char]65)'], { execBase: 'powershell', cwd }),
    ).not.toThrow();
  });

  it('P0-4a: getPluginUiRequestAuthHeaders and getVncRequestAuthHeaders reject %2e%2e traversal, backslashes, and malformed encoding', async () => {
    const store = await makeCredStore();
    await store.upsertAccount({
      gatewayUrl: 'https://host.rokbot.example',
      deviceId: 'dev-w49-plugin',
      clientDeviceId: 'cli-w49-plugin',
      token: 'P'.repeat(43),
      label: 'Host',
      makeActive: true,
    });
    const bridge = new HostBridge({
      store,
      platform: 'darwin',
      clientDeviceId: 'cli-w49-plugin',
    });

    // Valid plugin UI URLs receive auth headers
    expect(bridge.getPluginUiRequestAuthHeaders('https://host.rokbot.example/plugins/agy-remote/api')).toEqual({
      authorization: `Bearer ${'P'.repeat(43)}`,
      allowedOrigin: true,
    });
    expect(bridge.getPluginUiRequestAuthHeaders('https://host.rokbot.example/plugin-ui/demo/app.js')).toEqual({
      authorization: `Bearer ${'P'.repeat(43)}`,
      allowedOrigin: true,
    });

    // Encoded/raw traversal, backslash, null-byte, and malformed % must fail closed (null)
    for (const badUrl of [
      'https://host.rokbot.example/plugins/agy-remote/%2e%2e/%2e%2e/local/secrets',
      'https://host.rokbot.example/plugins/agy-remote/../../local/secrets',
      'https://host.rokbot.example/plugin-ui/%2e%2e/local/status',
      'https://host.rokbot.example/local/plugins/agy-remote/ui/%2e%2e/%2e%2e/secrets',
      'https://host.rokbot.example/plugins/agy-remote/%2e%2e%5clocal/secrets',
      'https://host.rokbot.example/plugins/agy-remote/..\\local/secrets',
      'https://host.rokbot.example/plugins/agy-remote/%00',
      'https://host.rokbot.example/plugins/agy-remote/%ff',
    ]) {
      expect(bridge.getPluginUiRequestAuthHeaders(badUrl)).toBeNull();
    }

    for (const badVnc of [
      'https://host.rokbot.example/vnc/desktop/%2e%2e/%2e%2e/local/secrets',
      'https://host.rokbot.example/vnc/desktop/%ff',
      'https://host.rokbot.example/vnc/desktop/%00',
    ]) {
      expect(bridge.getVncRequestAuthHeaders(badVnc)).toBeNull();
    }
  });

  it('P0-4b: resolveAssetRequest enforces asset/media prefixes + traversal checks and rokbot-host:// restricts to GET/HEAD', async () => {
    const store = await makeCredStore();
    const acc = await store.upsertAccount({
      gatewayUrl: 'https://host.rokbot.example',
      deviceId: 'dev-w49-asset',
      clientDeviceId: 'cli-w49-asset',
      token: 'A'.repeat(43),
      label: 'Host',
      makeActive: true,
    });
    const bridge = new HostBridge({
      store,
      platform: 'darwin',
      clientDeviceId: 'cli-w49-asset',
    });

    // Valid asset/media prefixes succeed
    for (const okPath of [
      '/avatars/main?v=2',
      '/local/avatars/bot-1.png',
      '/local/user/avatar',
      '/local/profile/avatar',
      '/api/avatar?id=1',
      '/local/attachments/stream?agentId=main&path=img.png',
      '/local/files/content?agentId=main&name=doc.pdf',
      '/local/voice/memo/stream?ticket=t1',
      '/local/voice/replay/stream?ticket=t2',
      '/local/audio/speech/stream?ticket=t3',
      '/canvas/app/c1',
      '/vnc/desktop/vnc.html',
      '/plugins/agy-remote/logo.png',
    ]) {
      const res = await bridge.resolveAssetRequest(`rokbot-host://${acc.id}${okPath}`);
      expect(res).toEqual({
        targetUrl: `https://host.rokbot.example${okPath}`,
        token: 'A'.repeat(43),
      });
    }

    // Disallowed non-asset Host endpoints and traversal payloads are rejected
    for (const badPath of [
      '/local/secrets',
      '/local/status',
      '/api/listAgents',
      '/admin/api/users',
      '/',
      '/avatars/../local/secrets',
      '/avatars/%2e%2e/local/secrets',
      '/avatars/%2e%2e%5clocal/secrets',
      '/avatars/..\\local/secrets',
      '/avatars/%00',
      '/avatars/%ff',
      '//evil.example/avatars/main',
    ]) {
      expect(await bridge.resolveAssetRequest(`rokbot-host://${acc.id}${badPath}`)).toBeNull();
    }

    // rokbot-host:// protocol handler only permits GET and HEAD
    expect(isAllowedRokbotHostMethod('GET')).toBe(true);
    expect(isAllowedRokbotHostMethod('HEAD')).toBe(true);
    expect(isAllowedRokbotHostMethod('POST')).toBe(false);
    expect(isAllowedRokbotHostMethod('PUT')).toBe(false);
    expect(isAllowedRokbotHostMethod('PATCH')).toBe(false);
    expect(isAllowedRokbotHostMethod('DELETE')).toBe(false);

    const cacheDir = await makeTempDir('rokbot-w49-cache-');
    const fetchSpy = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      return new Response(JSON.stringify({ method: init?.method }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const handler = createRokbotHostProtocolHandler({
      hostBridge: bridge,
      assetCache: new DiskAssetCache(path.join(cacheDir, 'assets')),
      mediaRangeCache: new DiskMediaRangeCache(path.join(cacheDir, 'range')),
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });

    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const resp = await handler(
        new Request(`rokbot-host://${acc.id}/avatars/main`, {
          method,
          body: method === 'DELETE' ? undefined : 'payload',
        }),
      );
      expect(resp.status).toBe(405);
    }
    expect(fetchSpy).not.toHaveBeenCalled();

    const blockedAssetResp = await handler(new Request(`rokbot-host://${acc.id}/local/secrets`, { method: 'GET' }));
    expect(blockedAssetResp.status).toBe(401);
    expect(fetchSpy).not.toHaveBeenCalled();

    const okGetResp = await handler(
      new Request(`rokbot-host://${acc.id}/avatars/main?v=2`, {
        method: 'GET',
        headers: {
          accept: 'image/png',
          cookie: 'should=not-forward',
          'x-codeium-csrf-token': 'should-not-forward',
        },
      }),
    );
    expect(okGetResp.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const forwardedHeaders = (fetchSpy.mock.calls[0]?.[1]?.headers as Headers);
    expect(forwardedHeaders.get('authorization')).toBe(`Bearer ${'A'.repeat(43)}`);
    expect(forwardedHeaders.get('accept')).toBe('image/png');
    expect(forwardedHeaders.get('cookie')).toBeNull();
    expect(forwardedHeaders.get('x-codeium-csrf-token')).toBeNull();
  });

  it('P1-2: StableLoopbackProxy blocks %2e%2e traversal, backslashes, and malformed % encoding on HTTP and WS', async () => {
    const upstreamSeen: string[] = [];
    const upstream = http.createServer((req, res) => {
      upstreamSeen.push(req.url || '/');
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
    const upPort = (upstream.address() as { port: number }).port;

    const proxy = new StableLoopbackProxy({
      preferredPort: 0,
      resolveUpstream: async () => `http://127.0.0.1:${upPort}`,
    });
    cleanups.push(() => proxy.stop());
    await proxy.start();

    const authHeaders = { 'x-rokbot-local-token': proxy.authToken };
    for (const badPath of [
      '/plugins/agy-remote/%2e%2e/%2e%2e/local/secrets',
      '/plugins/agy-remote/../../local/secrets',
      '/plugin-ui/%2e%2e/local/status',
      '/plugins/agy-remote/%2e%2e%5clocal/secrets',
      '/plugins/agy-remote/..\\local/secrets',
      '/plugins/agy-remote/%ff',
      '/plugins/agy-remote/%00',
      '//evil.example/plugins/agy-remote/',
    ]) {
      expect(await rawHttpStatus({ port: proxy.port, path: badPath, headers: authHeaders })).toBe(403);
      expect(await rawWsUpgradeStatus({ port: proxy.port, path: badPath, headers: authHeaders })).toBe(403);
    }
    expect(upstreamSeen).toEqual([]);

    expect(await rawHttpStatus({ port: proxy.port, path: '/plugins/agy-remote/api?ok=1', headers: authHeaders })).toBe(200);
    expect(upstreamSeen).toEqual(['/plugins/agy-remote/api?ok=1']);
  });
});

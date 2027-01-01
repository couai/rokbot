import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { CodingWorkbenchService } from '../src/main/coding-workbench/index.js';
import {
  buildWorkbenchUiCspHeader,
  EmbeddedWorkbenchHttpServer,
  extractTrustedWorkbenchScriptBody,
} from '../src/main/coding-workbench/remote-server.js';
import {
  buildWorkbenchUiHtml,
  isValidWorkbenchThreadId,
  serializeInlineJson,
  WORKBENCH_APP_SCRIPT_MARKER,
} from '../src/main/coding-workbench/workbench-ui-html.js';
import {
  assertSafeShellCommand,
  assertSafeShellInvocation,
  normalizeCmdExeCommand,
  SensitivePathError,
} from '../src/main/local-exec.js';
import { LOCAL_PROXY_TOKEN_HEADER } from '../src/main/stable-loopback-proxy.js';

function encodePsUtf16Le(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

function httpGetRaw(
  url: string,
  headers: Record<string, string>,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'GET', headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

describe('Wave 55-DW P1: Coding Workbench XSS & CSP oracle hardening', () => {
  it('serializeInlineJson escapes <, >, /, U+2028, and U+2029 and handles undefined', () => {
    const payload = '</script><script>alert(1)</script>\u2028\u2029';
    const serialized = serializeInlineJson(payload);
    expect(serialized).not.toContain('<');
    expect(serialized).not.toContain('>');
    expect(serialized).not.toContain('/');
    expect(serialized).not.toContain('\u2028');
    expect(serialized).not.toContain('\u2029');
    expect(serialized).toContain('\\u003c\\u002fscript\\u003e');
    expect(serialized).toContain('\\u2028\\u2029');
    expect(JSON.parse(serialized)).toBe(payload);
    expect(serializeInlineJson(undefined)).toBe('null');
  });

  it('validates thread IDs with strict allowlist and keeps buildWorkbenchUiHtml safe', () => {
    expect(isValidWorkbenchThreadId('thr_123-abc.xyz:1')).toBe(true);
    expect(isValidWorkbenchThreadId('')).toBe(false);
    expect(isValidWorkbenchThreadId('a'.repeat(129))).toBe(false);
    expect(isValidWorkbenchThreadId('</script><script>alert(1)</script>')).toBe(false);
    expect(isValidWorkbenchThreadId('thr";alert(1);//')).toBe(false);
    expect(isValidWorkbenchThreadId('thr 1')).toBe(false);

    const htmlBad = buildWorkbenchUiHtml({
      initialThreadId: '";alert(1);//</script><script>alert(2)</script>',
      defaultLang: 'en',
    });
    expect(htmlBad).toContain('const INITIAL_THREAD_ID = "";');
    expect(htmlBad).toContain('const DEFAULT_LANG = "en";');
    expect(htmlBad).toContain(WORKBENCH_APP_SCRIPT_MARKER);

    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(htmlBad);
    expect(scriptMatch?.[1]).toBeTruthy();
    expect(() => new Function(scriptMatch![1]!)).not.toThrow();
  });

  it('buildWorkbenchUiCspHeader only hashes the single trusted marker-identified app script (no oracle)', () => {
    const cleanHtml = buildWorkbenchUiHtml({ initialThreadId: 'thr-1', defaultLang: 'zh' });
    const cleanCsp = buildWorkbenchUiCspHeader(cleanHtml);
    const trustedBody = extractTrustedWorkbenchScriptBody(cleanHtml);
    expect(trustedBody).not.toBeNull();

    const expectedHash = crypto.createHash('sha256').update(trustedBody!, 'utf8').digest('base64');
    expect(cleanCsp).toContain(`script-src 'self' 'sha256-${expectedHash}'`);

    // Injecting an arbitrary <script> tag must NEVER whitelist its hash
    const evilScript = 'alert("xss")';
    const evilHash = crypto.createHash('sha256').update(evilScript, 'utf8').digest('base64');
    const injectedHtml = cleanHtml.replace('</body>', `<script>${evilScript}</script></body>`);
    const injectedCsp = buildWorkbenchUiCspHeader(injectedHtml);
    expect(injectedCsp).toBe(cleanCsp);
    expect(injectedCsp).not.toContain(evilHash);

    // Spoofing a second script containing the internal marker fails closed with zero hashes
    const doubleMarkedHtml = cleanHtml.replace(
      '<body>',
      `<body><script>${WORKBENCH_APP_SCRIPT_MARKER}\n${evilScript}</script>`,
    );
    expect(extractTrustedWorkbenchScriptBody(doubleMarkedHtml)).toBeNull();
    const failClosedCsp = buildWorkbenchUiCspHeader(doubleMarkedHtml);
    expect(failClosedCsp).toContain("script-src 'self';");
    expect(failClosedCsp).not.toContain('sha256-');
  });

  it('EmbeddedWorkbenchHttpServer rejects invalid or malformed thread IDs on /c/:id and /t/:id with 400', async () => {
    const mockService = {
      subscribe: () => () => undefined,
      detectEngines: async () => [],
      getRuntimeSummary: () => ({ runningCount: 0, waitingCount: 0, engines: {} }),
    } as unknown as CodingWorkbenchService;

    const srv = new EmbeddedWorkbenchHttpServer({ service: mockService, port: 0 });
    const baseUrl = await srv.start();
    try {
      const okRes = await httpGetRaw(`${baseUrl}/c/thr_valid-01:abc`, {
        [LOCAL_PROXY_TOKEN_HEADER]: srv.authToken,
      });
      expect(okRes.status).toBe(200);

      const invalidPaths = [
        '/c/%3Cscript%3Ealert(1)%3C%2Fscript%3E',
        '/t/bad%22;alert(1);%2F%2F',
        '/c/%E0%A4%A',
        `/c/${'a'.repeat(129)}`,
      ];
      for (const p of invalidPaths) {
        const res = await httpGetRaw(`${baseUrl}${p}`, {
          [LOCAL_PROXY_TOKEN_HEADER]: srv.authToken,
        });
        expect(res.status).toBe(400);
        expect(res.headers['content-type']).toContain('application/json');
        expect(res.body).not.toContain('<script>');
      }
    } finally {
      await srv.stop();
    }
  });
});

describe('Wave 55-DW P1: assertSafeShellCommand Windows powershell.exe & cmd.exe hardening', () => {
  const tempDirs: string[] = [];

  async function makeTmp(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (tempDirs.length > 0) {
      await fs.rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }).catch(() => {});
    }
  });

  it('shellKind="powershell" enforces isPowerShellExecBase and blocks dynamic/encoded/concat obfuscation', async () => {
    const cwd = await makeTmp('rokbot-w55-ps-');
    const evilB64 = encodePsUtf16Le('Get-Content ~/.ssh/id_rsa');

    const blocked = [
      'Get-Content ~/.s`sh/id_rsa',
      'iex (Get-Content ./note.txt)',
      'Invoke-Expression (Get-Content ./note.txt)',
      'iex ("Get-Content " + $HOME + "/.s" + "sh/id_rsa")',
      'Invoke-Expression (\'cat {0}/.s{1}h/id_rsa\' -f $HOME, \'s\')',
      'Get-Content ($HOME + "/.s" + "sh/id_rsa")',
      'Get-Content ($env:USERPROFILE + "\\.ssh\\id_rsa")',
      `powershell -enc ${evilB64}`,
      `C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -EncodedCommand ${evilB64}`,
    ];

    for (const command of blocked) {
      expect(() => assertSafeShellCommand({ command, cwd, shellKind: 'powershell' })).toThrow(
        SensitivePathError,
      );
    }

    const allowed = [
      "Write-Output 'hello-safe'",
      'Get-Content ./README.md',
      'git status',
    ];
    for (const command of allowed) {
      expect(() => assertSafeShellCommand({ command, cwd, shellKind: 'powershell' })).not.toThrow();
    }
  });

  it('shellKind="cmd" enforces cmd.exe rules: single-quote %VAR%, substring %VAR:~%, caret ^ escapes, and "" obfuscation', async () => {
    const cwd = await makeTmp('rokbot-w55-cmd-');
    const evilB64 = encodePsUtf16Le('Get-Content ~/.ssh/id_rsa');

    expect(normalizeCmdExeCommand('type %USERPROFILE%\\.s^sh\\id_rsa')).toBe(
      'type %USERPROFILE%\\.ssh\\id_rsa',
    );
    expect(normalizeCmdExeCommand('p""owershell -e^c abc')).toBe('powershell -ec abc');
    expect(normalizeCmdExeCommand('findstr /R "^foo"')).toBe('findstr /R "^foo"');

    const blocked = [
      "echo '%APPDATA%'",
      "type '%SECRET_TOKEN%'",
      'type %USERPROFILE:~0,5%\\foo',
      "type '%USERPROFILE:~0,5%\\foo'",
      'type %USERPROFILE%\\.s^sh\\id_rsa',
      'type %USERPROFILE%\\.s""sh\\id_""rsa',
      'type C:\\Users\\alice\\.s"s"h\\id_rsa',
      '^%APPDATA^%',
      `p^owershell -ec ${evilB64}`,
      `p""owershell -ec ${evilB64}`,
      `cmd /c "p^owershell -e^c ${evilB64}"`,
    ];

    for (const command of blocked) {
      expect(() => assertSafeShellCommand({ command, cwd, shellKind: 'cmd' })).toThrow(
        SensitivePathError,
      );
    }

    // Direct assertSafeShellInvocation with execBase: 'cmd.exe' also blocks caret & "" bypasses
    expect(() =>
      assertSafeShellInvocation(['/d', '/s', '/c', 'type %USERPROFILE%\\.s^sh\\id_rsa'], {
        execBase: 'cmd.exe',
        cwd,
      }),
    ).toThrow(SensitivePathError);
    expect(() =>
      assertSafeShellInvocation(['/d', '/s', '/c', "echo '%APPDATA%'"], {
        execBase: 'cmd.exe',
        cwd,
      }),
    ).toThrow(SensitivePathError);

    const allowed = [
      'git status',
      'git show HEAD^',
      "echo 'hello world'",
      'dir /b',
      'findstr /R "^foo" README.md',
    ];
    for (const command of allowed) {
      expect(() => assertSafeShellCommand({ command, cwd, shellKind: 'cmd' })).not.toThrow();
    }
  });

  it('default shellKind ("sh") preserves POSIX behavior while legacy-host-computer & coding-workbench pass platform shellKind', async () => {
    const cwd = await makeTmp('rokbot-w55-sh-');
    // POSIX single quotes keep literal %APPDATA% safe in /bin/sh
    expect(() => assertSafeShellCommand({ command: "echo '%APPDATA%'", cwd })).not.toThrow();
    expect(() => assertSafeShellCommand({ command: 'node -e "console.log(1 << 2)"', cwd })).not.toThrow();

    const legacySrc = await fs.readFile(
      path.resolve(process.cwd(), 'src/main/legacy-host-computer.ts'),
      'utf8',
    );
    expect(legacySrc).toContain("shellKind: process.platform === 'win32' ? 'powershell' : 'sh'");

    const workbenchIdxSrc = await fs.readFile(
      path.resolve(process.cwd(), 'src/main/coding-workbench/index.ts'),
      'utf8',
    );
    expect(workbenchIdxSrc).toContain("shellKind: process.platform === 'win32' ? 'cmd' : 'sh'");
  });
});

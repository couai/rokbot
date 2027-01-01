import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HostBridge } from '../src/main/host-bridge.js';
import {
  installLocalMcpClient,
  stripJsonc,
  tomlEscape,
} from '../src/main/mcp-installer.js';
import type { CodingWorkbenchService } from '../src/main/coding-workbench/index.js';
import {
  buildWorkbenchUiCspHeader,
  EmbeddedWorkbenchHttpServer,
} from '../src/main/coding-workbench/remote-server.js';
import {
  discardGitFile,
  getGitDiff,
} from '../src/main/coding-workbench/workspace.js';
import { LOCAL_PROXY_TOKEN_HEADER } from '../src/main/stable-loopback-proxy.js';
import {
  applyRbBundlePatch,
  applyStagedDesktopUpdate,
  buildMacAppUpdateScript,
  buildWindowsSilentZipUpdateVbs,
  buildWindowsZipUpdateScript,
  checkUpdateManifest,
  parseMacCodesignIdentity,
  resolveExpectedMacTeamId,
  ROKBOT_APPLE_TEAM_ID,
  stageDesktopUpdatePackage,
  verifyWindowsAuthenticodeSignature,
} from '../src/main/updater.js';
import { IPC } from '../src/shared/ipc-channels.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTmp(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256(buf: Buffer | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function makeFakeBundlePatchGz(opts: {
  baseFingerprint: string;
  targetFingerprint: string;
  fileRelPath: string;
  newContent: Buffer;
}): Buffer {
  const manifest = {
    format: 'RBBUNDLE1',
    fromVersion: '0.3.12',
    toVersion: '0.3.13',
    baseFingerprint: opts.baseFingerprint,
    targetFingerprint: opts.targetFingerprint,
    ops: [
      {
        op: 'replace',
        path: opts.fileRelPath,
        mode: 0o755,
        offset: 0,
        length: opts.newContent.length,
        sha256: sha256(opts.newContent),
      },
    ],
  };
  const hdrJson = Buffer.from(JSON.stringify(manifest), 'utf8');
  const prefix = Buffer.alloc(13);
  Buffer.from('RBBUNDLE1', 'ascii').copy(prefix, 0);
  prefix.writeUInt32BE(hdrJson.length, 9);
  return zlib.gzipSync(Buffer.concat([prefix, hdrJson, opts.newContent]));
}

async function createSyntheticAppBundle(appDir: string, binBytes: Buffer): Promise<string> {
  const codeRes = Buffer.from('<plist><dict/></plist>', 'utf8');
  const infoPlist = Buffer.from('<plist><dict><key>CFBundleVersion</key><string>1</string></dict></plist>', 'utf8');
  await fs.mkdir(path.join(appDir, 'Contents', '_CodeSignature'), { recursive: true });
  await fs.mkdir(path.join(appDir, 'Contents', 'MacOS'), { recursive: true });
  await fs.writeFile(path.join(appDir, 'Contents', '_CodeSignature', 'CodeResources'), codeRes);
  await fs.writeFile(path.join(appDir, 'Contents', 'Info.plist'), infoPlist);
  await fs.writeFile(path.join(appDir, 'Contents', 'MacOS', 'RokBot'), binBytes, { mode: 0o755 });
  return crypto
    .createHash('sha256')
    .update(codeRes)
    .update(Buffer.from([0x00]))
    .update(infoPlist)
    .digest('hex');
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

afterEach(async () => {
  vi.restoreAllMocks();
  vi.resetModules();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }).catch(() => undefined);
  }
});

describe('Wave 54-D P0: Updater publisher identity pinning (macOS & Windows)', () => {
  it('parses codesign identity and resolves expected macOS TeamIdentifier cleanly', async () => {
    expect(ROKBOT_APPLE_TEAM_ID).toBe('33R6USA42W');

    const devIdInfo = parseMacCodesignIdentity(
      [
        'Executable=/Applications/RokBot.app/Contents/MacOS/RokBot',
        'Authority=Developer ID Application: RokBot Inc (33R6USA42W)',
        'Authority=Developer ID Certification Authority',
        'Authority=Apple Root CA',
        'TeamIdentifier=33R6USA42W',
      ].join('\n'),
    );
    expect(devIdInfo.isDeveloperId).toBe(true);
    expect(devIdInfo.teamId).toBe('33R6USA42W');

    const adhocInfo = parseMacCodesignIdentity('Signature=adhoc\nTeamIdentifier=not set\n');
    expect(adhocInfo.isDeveloperId).toBe(false);
    expect(adhocInfo.teamId).toBeUndefined();

    // Falls back to pinned 33R6USA42W when installed app is ad-hoc / unsigned
    expect(
      await resolveExpectedMacTeamId({
        installedAppPath: '/Applications/RokBot.app',
        execFileImpl: async () => ({ stdout: '', stderr: 'Signature=adhoc\nTeamIdentifier=not set\n' }),
      }),
    ).toBe('33R6USA42W');

    // Matches installed Developer ID signed app when present
    expect(
      await resolveExpectedMacTeamId({
        installedAppPath: '/Applications/RokBot.app',
        execFileImpl: async () => ({
          stdout: '',
          stderr: 'Authority=Developer ID Application: Custom Org (ABCD123456)\nTeamIdentifier=ABCD123456\n',
        }),
      }),
    ).toBe('ABCD123456');

    // Explicit expectedTeamId wins and validates format
    expect(await resolveExpectedMacTeamId({ expectedTeamId: 'TEAM998877' })).toBe('TEAM998877');
    await expect(resolveExpectedMacTeamId({ expectedTeamId: 'bad;rm -rf /' })).rejects.toThrow(/Invalid macOS/);
  });

  it('rejects mismatched manifest.teamId on darwin manifest checks and staging', async () => {
    const dir = await makeTmp('w54-mac-team-');
    const host404 = { request: async () => ({ status: 404, headers: {}, body: {} }) } as unknown as HostBridge;

    await expect(
      checkUpdateManifest({
        currentVersion: '0.3.12',
        platform: 'darwin',
        hostBridge: host404,
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              ok: true,
              version: '0.3.13',
              teamId: 'EVILTEAM99',
              zipUrl: 'https://updates.rokbot.cosfoc.com/RokBot.zip',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
      }),
    ).rejects.toThrow(/Untrusted macOS update manifest teamId: EVILTEAM99/i);

    await expect(
      stageDesktopUpdatePackage({
        platform: 'darwin',
        outPath: path.join(dir, 'staged.zip'),
        manifest: {
          version: '0.3.13',
          teamId: 'EVILTEAM99',
          sha256: sha256('zip'),
          zipUrl: 'https://updates.rokbot.cosfoc.com/RokBot.zip',
        },
        fetchImpl: async () => new Response(Buffer.from('zip'), { status: 200 }),
      }),
    ).rejects.toThrow(/Untrusted macOS update manifest teamId/i);
  });

  it('applyRbBundlePatch enforces Developer ID Application + expected TeamIdentifier while keeping verifySignature: false working', async () => {
    const dir = await makeTmp('w54-rbbundle-');
    const baseApp = path.join(dir, 'Base.app');
    const fp = await createSyntheticAppBundle(baseApp, Buffer.from('OLD-BIN'));
    const patchPath = path.join(dir, 'patch.rbbundle.gz');
    await fs.writeFile(
      patchPath,
      makeFakeBundlePatchGz({
        baseFingerprint: fp,
        targetFingerprint: fp,
        fileRelPath: 'Contents/MacOS/RokBot',
        newContent: Buffer.from('NEW-BIN'),
      }),
    );

    // 1. verifySignature: false skips codesign for synthetic bundles
    const syntheticOut = path.join(dir, 'Synthetic.app');
    const res = await applyRbBundlePatch(baseApp, patchPath, syntheticOut, { verifySignature: false });
    expect(res.targetFingerprint).toBe(fp);
    expect((await fs.readFile(path.join(syntheticOut, 'Contents', 'MacOS', 'RokBot'))).toString()).toBe('NEW-BIN');

    // 2. Valid Developer ID Application + pinned TeamIdentifier succeeds
    const validOut = path.join(dir, 'Valid.app');
    const validCalls: string[][] = [];
    await applyRbBundlePatch(baseApp, patchPath, validOut, {
      expectedTeamId: '33R6USA42W',
      execFileImpl: async (file, args) => {
        validCalls.push([file, ...args]);
        if (file === 'codesign' && args.includes('-dv')) {
          return {
            stdout: '',
            stderr: 'Authority=Developer ID Application: RokBot (33R6USA42W)\nTeamIdentifier=33R6USA42W\n',
          };
        }
        return { stdout: '', stderr: '' };
      },
    });
    expect(validCalls.some((c) => c[0] === 'codesign' && c.includes('--verify') && c.includes('--deep'))).toBe(true);
    expect(validCalls.some((c) => c[0] === 'codesign' && c.includes('-dv') && c.includes('--verbose=4'))).toBe(true);

    // 3. Wrong TeamIdentifier rejects and deletes stagedAppPath
    const wrongTeamOut = path.join(dir, 'WrongTeam.app');
    await expect(
      applyRbBundlePatch(baseApp, patchPath, wrongTeamOut, {
        expectedTeamId: '33R6USA42W',
        execFileImpl: async (file, args) => {
          if (file === 'codesign' && args.includes('-dv')) {
            return {
              stdout: '',
              stderr: 'Authority=Developer ID Application: Attacker (ATTACKER99)\nTeamIdentifier=ATTACKER99\n',
            };
          }
          return { stdout: '', stderr: '' };
        },
      }),
    ).rejects.toThrow(/publisher mismatch/i);
    await expect(fs.access(wrongTeamOut)).rejects.toThrow();

    // 4. Non-Developer ID authority (e.g., Apple Development / self-signed) rejects even with same teamId
    const nonDevIdOut = path.join(dir, 'NonDevId.app');
    await expect(
      applyRbBundlePatch(baseApp, patchPath, nonDevIdOut, {
        expectedTeamId: '33R6USA42W',
        execFileImpl: async (file, args) => {
          if (file === 'codesign' && args.includes('-dv')) {
            return {
              stdout: '',
              stderr: 'Authority=Apple Development: Someone (33R6USA42W)\nTeamIdentifier=33R6USA42W\n',
            };
          }
          return { stdout: '', stderr: '' };
        },
      }),
    ).rejects.toThrow(/publisher mismatch/i);
    await expect(fs.access(nonDevIdOut)).rejects.toThrow();
  });

  it('buildMacAppUpdateScript verifies Developer ID Application & TeamIdentifier in both zip and bundle-delta modes before swapping $TARGET', async () => {
    for (const updateKind of ['zip-full', 'bundle-delta'] as const) {
      const script = buildMacAppUpdateScript({
        parentPid: 999999,
        stagedZipPath: '/tmp/staged',
        targetAppPath: '/Applications/RokBot.app',
        extractDir: '/tmp/extract',
        baselineZipPath: '/tmp/baseline.zip',
        updateKind,
      });
      expect(script).toContain("EXPECTED_TEAM='33R6USA42W'");
      expect(script).toContain('codesign --verify --deep --strict');
      expect(script).toContain('codesign -dv --verbose=4');
      expect(script).toContain('^Authority=Developer ID Application:');
      expect(script).toContain('^TeamIdentifier=$EXPECTED_TEAM$');
    }

    // Live POSIX sh execution test for bundle-delta with stubbed codesign/open rejecting wrong TeamIdentifier
    if (process.platform !== 'win32') {
      const dir = await makeTmp('w54-mac-sh-');
      const fakeBin = path.join(dir, 'bin');
      const targetApp = path.join(dir, 'RokBot.app');
      const stagedApp = path.join(dir, 'Staged.app');
      const extractDir = path.join(dir, 'extract');
      const baselineZip = path.join(dir, 'baseline.zip');
      const scriptFile = path.join(dir, 'swap.sh');
      await fs.mkdir(fakeBin, { recursive: true });
      await fs.mkdir(targetApp, { recursive: true });
      await fs.mkdir(stagedApp, { recursive: true });
      await fs.writeFile(path.join(targetApp, 'marker.txt'), 'ORIGINAL', 'utf8');
      await fs.writeFile(path.join(stagedApp, 'marker.txt'), 'REPLACED', 'utf8');
      await fs.writeFile(
        path.join(fakeBin, 'codesign'),
        '#!/bin/sh\necho "Authority=Developer ID Application: Evil (EVIL123456)" >&2\necho "TeamIdentifier=EVIL123456" >&2\nexit 0\n',
        { mode: 0o755 },
      );
      await fs.writeFile(path.join(fakeBin, 'open'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      await fs.writeFile(
        scriptFile,
        buildMacAppUpdateScript({
          parentPid: 99999999,
          stagedZipPath: stagedApp,
          targetAppPath: targetApp,
          extractDir,
          baselineZipPath: baselineZip,
          updateKind: 'bundle-delta',
        }),
        { mode: 0o755 },
      );
      await execFileAsync('/bin/sh', [scriptFile], {
        env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ''}` },
      });
      // Original app must remain untouched because TeamIdentifier mismatched!
      expect(await fs.readFile(path.join(targetApp, 'marker.txt'), 'utf8')).toBe('ORIGINAL');
    }
  });

  it('Windows Authenticode verification enforces SignerCertificate and publisher identity', async () => {
    // 1. PowerShell command requires SignerCertificate and checks thumbprint/subject/self-binary
    const captured: Array<{ cmd: string; env?: NodeJS.ProcessEnv }> = [];
    await verifyWindowsAuthenticodeSignature('C:\\Temp\\RokBot-Setup.exe', {
      expectedThumbprints: ['aa:bb:cc:dd'],
      expectedSubjects: ['CN=RokBot Inc, O=RokBot Inc'],
      currentExePath: 'C:\\Apps\\RokBot\\RokBot.exe',
      execFileImpl: async (_file, args, opts) => {
        captured.push({ cmd: args[args.length - 1] ?? '', env: opts?.env });
        return {
          stdout: JSON.stringify({
            status: 'Valid',
            thumbprint: 'AABBCCDD',
            subject: 'CN=RokBot Inc, O=RokBot Inc',
            selfThumbprint: 'AABBCCDD',
            selfSubject: 'CN=RokBot Inc, O=RokBot Inc',
          }),
          stderr: '',
        };
      },
    });
    expect(captured).toHaveLength(1);
    expect(captured[0]!.cmd).toContain('$sig.SignerCertificate');
    expect(captured[0]!.env?.ROKBOT_SIG_THUMBPRINTS).toBe('AABBCCDD');
    expect(captured[0]!.env?.ROKBOT_SIG_SUBJECTS).toBe('CN=RokBot Inc, O=RokBot Inc');
    expect(captured[0]!.env?.ROKBOT_SIG_SELF_PATH).toBe('C:\\Apps\\RokBot\\RokBot.exe');

    // 2. Rejects missing SignerCertificate
    await expect(
      verifyWindowsAuthenticodeSignature('C:\\Temp\\RokBot-Setup.exe', {
        execFileImpl: async () => ({
          stdout: JSON.stringify({ status: 'Valid', thumbprint: '', subject: '' }),
          stderr: '',
        }),
      }),
    ).rejects.toThrow(/SignerCertificate/i);

    // 3. Rejects mismatched thumbprint / subject / self publisher
    await expect(
      verifyWindowsAuthenticodeSignature('C:\\Temp\\RokBot-Setup.exe', {
        expectedThumbprints: ['AABBCCDD'],
        execFileImpl: async () => ({
          stdout: JSON.stringify({ status: 'Valid', thumbprint: 'DEADBEEF', subject: 'CN=Evil' }),
          stderr: '',
        }),
      }),
    ).rejects.toThrow(/thumbprint mismatch/i);

    await expect(
      verifyWindowsAuthenticodeSignature('C:\\Temp\\RokBot-Setup.exe', {
        expectedSubjects: ['CN=RokBot Inc'],
        execFileImpl: async () => ({
          stdout: JSON.stringify({ status: 'Valid', thumbprint: '1122', subject: 'CN=Other Publisher' }),
          stderr: '',
        }),
      }),
    ).rejects.toThrow(/subject mismatch/i);

    await expect(
      verifyWindowsAuthenticodeSignature('C:\\Temp\\RokBot-Setup.exe', {
        currentExePath: 'C:\\Apps\\RokBot\\RokBot.exe',
        execFileImpl: async () => ({
          stdout: JSON.stringify({
            status: 'Valid',
            thumbprint: '9999',
            subject: 'CN=Different Co',
            selfThumbprint: '1111',
            selfSubject: 'CN=RokBot Inc',
          }),
          stderr: '',
        }),
      }),
    ).rejects.toThrow(/publisher mismatch/i);

    // 4. VBS & BAT ZIP scripts also verify SignerCertificate & running exe publisher match
    const vbs = buildWindowsSilentZipUpdateVbs({
      parentPid: 123,
      stagedZipPath: 'C:\\stage\\u.zip',
      installDir: 'C:\\Apps\\RokBot',
      extractDir: 'C:\\stage\\ext',
      baselineZipPath: 'C:\\stage\\base.zip',
      version: '0.4.0',
    });
    expect(vbs).toContain('-not $sig.SignerCertificate');
    expect(vbs).toContain('ROKBOT_SELF_EXE');

    const bat = buildWindowsZipUpdateScript({
      parentPid: 123,
      stagedZipPath: 'C:\\stage\\u.zip',
      installDir: 'C:\\Apps\\RokBot',
      extractDir: 'C:\\stage\\ext',
      baselineZipPath: 'C:\\stage\\base.zip',
      version: '0.4.0',
    });
    expect(bat).toContain('-not $sig.SignerCertificate');
    expect(bat).toContain('$env:EXE');
  });
});

describe('Wave 54-D P1: onAuthInvalid preload/main payload alignment', () => {
  it('delivers { accountId, status } object from IPC.HOST_AUTH_INVALID through preload host.onAuthInvalid', async () => {
    const ipcListeners = new Map<string, (...args: unknown[]) => void>();
    let exposedBridge: {
      host: {
        onAuthInvalid?: (cb: (info: { accountId: string; status: number }) => void) => () => void;
      };
    } | null = null;

    vi.doMock('electron', () => ({
      contextBridge: {
        exposeInMainWorld: (_key: string, api: unknown) => {
          exposedBridge = api as typeof exposedBridge;
        },
      },
      ipcRenderer: {
        on: (ch: string, fn: (...args: unknown[]) => void) => {
          ipcListeners.set(ch, fn);
        },
        sendSync: () => undefined,
        invoke: vi.fn(),
        send: vi.fn(),
      },
      webUtils: {
        getPathForFile: () => '',
      },
    }));

    await import('../src/preload/index.js');
    expect(exposedBridge).not.toBeNull();

    const received: Array<{ accountId: string; status: number }> = [];
    const unsub = exposedBridge!.host.onAuthInvalid!((info) => {
      received.push(info);
    });

    const listener = ipcListeners.get(IPC.HOST_AUTH_INVALID);
    expect(listener).toBeTypeOf('function');

    listener!({}, { accountId: 'acct-1', status: 401 });
    listener!({}, 'acct-legacy');
    expect(received).toEqual([
      { accountId: 'acct-1', status: 401 },
      { accountId: 'acct-legacy', status: 401 },
    ]);

    unsub();
    listener!({}, { accountId: 'acct-after-unsub', status: 401 });
    expect(received).toHaveLength(2);

    // Confirm main/index.ts emits { accountId, status: 401 } on IPC.HOST_AUTH_INVALID
    const mainSource = await fs.readFile(path.resolve(process.cwd(), 'src/main/index.ts'), 'utf8');
    const authBroadcasts = mainSource.match(/broadcastToAllRenderers\(IPC\.HOST_AUTH_INVALID,[^)]+\)/g) ?? [];
    expect(authBroadcasts.length).toBeGreaterThanOrEqual(2);
    for (const call of authBroadcasts) {
      expect(call).toContain('{ accountId, status: 401 }');
    }
  });
});

describe('Wave 54-D P1: mcp-installer hardening (.bak mode, stripJsonc, tomlEscape)', () => {
  it('enforces 0o600 on .bak backups when creating or overwriting secret-bearing configs', async () => {
    if (process.platform === 'win32') return;
    const home = await makeTmp('w54-mcp-bak-');
    const claudeCfg = path.join(home, '.claude.json');
    const bakPath = `${claudeCfg}.bak`;

    // Pre-existing config and .bak with overly permissive 0o644 permissions
    await fs.writeFile(claudeCfg, JSON.stringify({ mcpServers: { other: { url: 'https://other.local' } } }), {
      mode: 0o644,
    });
    await fs.writeFile(bakPath, '{"old":"secret"}', { mode: 0o644 });

    installLocalMcpClient({
      toolId: 'claude-code',
      mcpUrl: 'https://127.0.0.1:8000/mcp',
      token: 'super-secret-token',
      homeDir: home,
    });

    const cfgMode = (await fs.stat(claudeCfg)).mode & 0o777;
    const bakMode = (await fs.stat(bakPath)).mode & 0o777;
    expect(cfgMode).toBe(0o600);
    expect(bakMode).toBe(0o600);
  });

  it('stripJsonc strips comments and trailing commas ONLY outside string literals', async () => {
    const jsonc = [
      '{',
      '  // line comment',
      '  "note": "keep ,] and ,} inside string",',
      '  "arr": ["x,]", "y, }", ], /* block comment */',
      '  "nested": { "k": "v", },',
      '}',
    ].join('\n');

    const stripped = stripJsonc(jsonc);
    const parsed = JSON.parse(stripped) as {
      note: string;
      arr: string[];
      nested: { k: string };
    };
    expect(parsed.note).toBe('keep ,] and ,} inside string');
    expect(parsed.arr).toEqual(['x,]', 'y, }']);
    expect(parsed.nested.k).toBe('v');

    // End-to-end install preserves JSON string literals containing ",]" or ",}"
    const home = await makeTmp('w54-mcp-jsonc-');
    const claudeCfg = path.join(home, '.claude.json');
    await fs.writeFile(claudeCfg, jsonc, 'utf8');
    installLocalMcpClient({
      toolId: 'claude-code',
      mcpUrl: 'https://127.0.0.1:8000/mcp',
      token: 'tok-1',
      homeDir: home,
    });
    const updated = JSON.parse(await fs.readFile(claudeCfg, 'utf8')) as {
      note: string;
      arr: string[];
      mcpServers: { rokbot: { url: string } };
    };
    expect(updated.note).toBe('keep ,] and ,} inside string');
    expect(updated.arr).toEqual(['x,]', 'y, }']);
    expect(updated.mcpServers.rokbot.url).toBe('https://127.0.0.1:8000/mcp');
  });

  it('tomlEscape rejects CR/LF/NUL and escapes all remaining ASCII control characters', () => {
    expect(() => tomlEscape('abc\ndef')).toThrow(/newline or NUL/i);
    expect(() => tomlEscape('abc\rdef')).toThrow(/newline or NUL/i);
    expect(() => tomlEscape('abc\0def')).toThrow(/newline or NUL/i);

    const input = 'a\\b"c\bd\te\ff\x01g\x1bh\x7fi';
    const escaped = tomlEscape(input);
    expect(escaped).toBe('a\\\\b\\"c\\bd\\te\\ff\\u0001g\\u001Bh\\u007Fi');
    expect(/[\u0000-\u001f\u007f]/.test(escaped)).toBe(false);
  });
});

describe('Wave 54-D P1 & P2: Coding Workbench CSP headers and workspace hardening', () => {
  it('EmbeddedWorkbenchHttpServer sets strict CSP, nosniff, and DENY headers on all UI HTML routes', async () => {
    const mockService = {
      subscribe: () => () => undefined,
      detectEngines: async () => [],
      getRuntimeSummary: () => ({ runningCount: 0, waitingCount: 0, engines: {} }),
    } as unknown as CodingWorkbenchService;

    const srv = new EmbeddedWorkbenchHttpServer({ service: mockService, port: 0 });
    const baseUrl = await srv.start();
    try {
      for (const routePath of ['/', '/index.html', '/c/thread-123', '/t/thread-456']) {
        const res = await httpGetRaw(`${baseUrl}${routePath}`, {
          [LOCAL_PROXY_TOKEN_HEADER]: srv.authToken,
        });
        expect(res.status).toBe(200);
        expect(res.headers['x-content-type-options']).toBe('nosniff');
        expect(res.headers['x-frame-options']).toBe('DENY');

        const csp = String(res.headers['content-security-policy'] ?? '');
        expect(csp).toContain("default-src 'self'");
        expect(csp).toContain("object-src 'none'");
        expect(csp).toContain("base-uri 'none'");
        expect(csp).toContain("frame-ancestors 'none'");
        expect(csp).toContain("img-src 'self' data: blob:");
        expect(csp).toContain("connect-src 'self' ws: wss:");
        expect(csp).toContain("style-src 'self' 'unsafe-inline'");

        // script-src must pin the inline <script> hash and NOT allow unsafe-inline
        const scriptSrcDirective = csp
          .split(';')
          .map((d) => d.trim())
          .find((d) => d.startsWith('script-src ')) ?? '';
        expect(scriptSrcDirective).not.toContain("'unsafe-inline'");
        const scriptMatch = /<script\b[^>]*>([\s\S]*?)<\/script>/i.exec(res.body);
        expect(scriptMatch).not.toBeNull();
        const expectedHash = crypto
          .createHash('sha256')
          .update((scriptMatch![1] ?? '').replace(/\r\n/g, '\n'), 'utf8')
          .digest('base64');
        expect(scriptSrcDirective).toContain(`'sha256-${expectedHash}'`);
        expect(csp).toBe(buildWorkbenchUiCspHeader(res.body));
      }
    } finally {
      await srv.stop();
    }
  });

  it('getGitDiff bounds untracked file reads to 24 KiB and detects NUL-byte binaries', async () => {
    const repo = await makeTmp('w54-git-diff-');
    await execFileAsync('git', ['init'], { cwd: repo });
    await execFileAsync('git', ['config', 'user.email', 'test@rokbot.local'], { cwd: repo });
    await execFileAsync('git', ['config', 'user.name', 'RokBot Test'], { cwd: repo });
    await fs.writeFile(path.join(repo, 'init.txt'), 'init\n', 'utf8');
    await execFileAsync('git', ['add', '-A'], { cwd: repo });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repo });

    // Large untracked text file (200 KiB)
    const largeLine = 'A'.repeat(100) + '\n';
    await fs.writeFile(path.join(repo, 'huge.txt'), largeLine.repeat(2048), 'utf8');
    // Binary untracked file containing NUL byte
    await fs.writeFile(path.join(repo, 'bin.dat'), Buffer.from([0x48, 0x65, 0x00, 0x6c, 0x6f]));

    const diffs = await getGitDiff(repo);
    const huge = diffs.find((d) => d.path === 'huge.txt');
    const bin = diffs.find((d) => d.path === 'bin.dat');
    expect(huge).toBeDefined();
    expect(huge!.patch.length).toBeLessThan(25_000);
    expect(bin).toBeDefined();
    expect(bin!.patch).toBe('(binary or unreadable new file)');
  });

  it('discardGitFile canonicalizes via realpath, blocks traversal/.git/symlink escapes, and allows filenames with .. like a..b.ts', async () => {
    const base = await makeTmp('w54-git-discard-');
    const repo = path.join(base, 'repo');
    const outside = path.join(base, 'outside.txt');
    await fs.mkdir(repo, { recursive: true });
    await fs.writeFile(outside, 'DO-NOT-DELETE', 'utf8');

    await execFileAsync('git', ['init'], { cwd: repo });
    await execFileAsync('git', ['config', 'user.email', 'test@rokbot.local'], { cwd: repo });
    await execFileAsync('git', ['config', 'user.name', 'RokBot Test'], { cwd: repo });
    await fs.writeFile(path.join(repo, 'a..b.ts'), 'export const x = 1;\n', 'utf8');
    await execFileAsync('git', ['add', '-A'], { cwd: repo });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repo });

    // Modify tracked file containing '..' in filename -> discard restores it
    await fs.writeFile(path.join(repo, 'a..b.ts'), 'export const x = 999;\n', 'utf8');
    await discardGitFile(repo, 'a..b.ts');
    expect(await fs.readFile(path.join(repo, 'a..b.ts'), 'utf8')).toBe('export const x = 1;\n');

    // Untracked file containing '..' in filename -> discard deletes it cleanly
    await fs.mkdir(path.join(repo, 'sub'), { recursive: true });
    await fs.writeFile(path.join(repo, 'sub', 'foo..bar.ts'), 'temp', 'utf8');
    await discardGitFile(repo, 'sub/foo..bar.ts');
    await expect(fs.access(path.join(repo, 'sub', 'foo..bar.ts'))).rejects.toThrow();

    // Traversal, absolute path, and .git target are rejected
    await expect(discardGitFile(repo, '../outside.txt')).rejects.toThrow(/Invalid file path/i);
    await expect(discardGitFile(repo, outside)).rejects.toThrow(/Invalid file path/i);
    await expect(discardGitFile(repo, '.git/config')).rejects.toThrow(/Invalid file path/i);
    await expect(discardGitFile(repo, '.git')).rejects.toThrow(/Invalid file path/i);

    // Symlink inside repo pointing outside repo or into .git is rejected and target untouched
    if (process.platform !== 'win32') {
      await fs.symlink(outside, path.join(repo, 'escape-link.txt'));
      await expect(discardGitFile(repo, 'escape-link.txt')).rejects.toThrow(/Invalid file path/i);
      expect(await fs.readFile(outside, 'utf8')).toBe('DO-NOT-DELETE');

      await fs.symlink(path.join(repo, '.git', 'config'), path.join(repo, 'git-cfg-link'));
      await expect(discardGitFile(repo, 'git-cfg-link')).rejects.toThrow(/Invalid file path/i);
    }
  });
});

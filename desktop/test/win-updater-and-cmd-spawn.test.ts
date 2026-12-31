import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isWindowsBatchCommand,
  probeCodexCli,
  resolveWindowsCommandSpawn,
} from '../src/main/codex-bridge.js';
import { AcpAgentClient, probeAcpEngines } from '../src/main/coding-workbench/acp-client.js';
import { probeClaudeCli, runClaudeStreamTurn } from '../src/main/coding-workbench/claude-code.js';
import { CodexAppServerClient } from '../src/main/coding-workbench/codex-app-server.js';
import type { HostBridge } from '../src/main/host-bridge.js';
import {
  UpdaterController,
  buildWindowsSilentZipUpdateVbs,
  stageDesktopUpdatePackage,
} from '../src/main/updater.js';

const tempDirs: string[] = [];

async function makeTmp(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function makeTestDelta(base: Buffer, target: Buffer): Buffer {
  const header = Buffer.alloc(44);
  Buffer.from('RBDELTA1', 'ascii').copy(header, 0);
  header.writeBigUInt64BE(BigInt(base.length), 8);
  header.writeBigUInt64BE(BigInt(target.length), 16);
  header.writeUInt32BE(2, 24);
  const copyLen = Math.min(base.length, target.length, 10);
  const insertSlice = target.subarray(copyLen);
  const opCopy = Buffer.alloc(1 + 8 + 4);
  opCopy[0] = 0x01;
  opCopy.writeBigUInt64BE(0n, 1);
  opCopy.writeUInt32BE(copyLen, 9);
  const opInsert = Buffer.alloc(1 + 4 + insertSlice.length);
  opInsert[0] = 0x02;
  opInsert.writeUInt32BE(insertSlice.length, 1);
  insertSlice.copy(opInsert, 5);
  return zlib.gzipSync(Buffer.concat([header, opCopy, opInsert, Buffer.from([0x00])]));
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    await fs.rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }).catch(() => undefined);
  }
});

describe('Windows in-app ZIP updater fallback & VBS hardening', () => {
  it('stages Windows zip-full fallback with a .zip extension when Electron ABI upgrades', async () => {
    const dir = await makeTmp('rokbot-win-zip-full-');
    const zipBytes = Buffer.from('PK\x03\x04-FULL-WINDOWS-UPDATE-ZIP-BYTES');
    const manifest = {
      version: '0.4.0',
      sha256: sha256(zipBytes),
      size: zipBytes.length,
      zipUrl: 'https://updates.invalid/RokBot-win-x64-0.4.0.zip',
      asar: {
        electronVersion: '46.0.0',
        sha256: sha256(Buffer.from('asar-46')),
        gzUrl: 'https://updates.invalid/app.asar.gz',
      },
    };

    const outBinPath = path.join(dir, 'staged-0.4.0.bin');
    const staged = await stageDesktopUpdatePackage({
      manifest,
      platform: 'win32',
      currentElectronVersion: '45.6.0',
      outPath: outBinPath,
      fetchImpl: async () => new Response(new Uint8Array(zipBytes), { status: 200 }),
    });

    expect(staged.updateKind).toBe('zip-full');
    expect(staged.usedDelta).toBe(false);
    expect(staged.outPath.toLowerCase().endsWith('.zip')).toBe(true);
    expect(staged.outPath).toBe(path.join(dir, 'staged-0.4.0.zip'));
    expect((await fs.readFile(staged.outPath)).equals(zipBytes)).toBe(true);
    await expect(fs.access(outBinPath)).rejects.toThrow();
  });

  it('stages Windows zip-delta fallback with a .zip extension when Electron ABI upgrades', async () => {
    const dir = await makeTmp('rokbot-win-zip-delta-');
    const baseZip = Buffer.from('PK\x03\x04-ROKBOT-BASE-WINDOWS-ZIP-035');
    const targetZip = Buffer.from('PK\x03\x04-ROKBOT-NEW-WINDOWS-ZIP-040-EXTRA');
    const deltaBuf = makeTestDelta(baseZip, targetZip);
    const baselinePath = path.join(dir, 'installed-baseline.zip');
    await fs.writeFile(baselinePath, baseZip);

    const manifest = {
      version: '0.4.0',
      sha256: sha256(targetZip),
      size: targetZip.length,
      zipUrl: 'https://updates.invalid/RokBot-win-x64-0.4.0.zip',
      deltas: [
        {
          fromSha256: sha256(baseZip),
          sha256: sha256(deltaBuf),
          size: deltaBuf.length,
          url: 'https://updates.invalid/win-zip.rbdelta',
        },
      ],
      asar: {
        electronVersion: '46.0.0',
        sha256: sha256(Buffer.from('asar-46')),
      },
    };

    const outBinPath = path.join(dir, 'staged-0.4.0.bin');
    const staged = await stageDesktopUpdatePackage({
      manifest,
      platform: 'win32',
      baselinePath,
      currentElectronVersion: '45.6.0',
      outPath: outBinPath,
      fetchImpl: async (input) => {
        if (String(input).endsWith('.rbdelta')) {
          return new Response(new Uint8Array(deltaBuf), { status: 200 });
        }
        return new Response('unexpected', { status: 404 });
      },
    });

    expect(staged.updateKind).toBe('zip-delta');
    expect(staged.usedDelta).toBe(true);
    expect(staged.outPath).toBe(path.join(dir, 'staged-0.4.0.zip'));
    expect((await fs.readFile(staged.outPath)).equals(targetZip)).toBe(true);
  });

  it('UpdaterController passes a .zip stagedPath to applyUpdate and awaits async onExitForUpdate', async () => {
    const dir = await makeTmp('rokbot-win-ctrl-zip-');
    const zipBytes = Buffer.from('PK\x03\x04-ELECTRON-UPGRADE-ZIP');
    const appliedCalls: Array<{ stagedPath: string; updateKind: string; version: string }> = [];
    let exitCompleted = false;

    const hostBridge = { request: async () => ({ status: 404, headers: {}, body: {} }) } as unknown as HostBridge;
    const ctrl = new UpdaterController({
      prefsFilePath: path.join(dir, 'prefs.json'),
      currentVersion: '0.3.5',
      platform: 'win32',
      hostBridge,
      manifestUrl: 'https://updates.invalid/win.json',
      stagingDir: path.join(dir, 'staging'),
      currentElectronVersion: '45.6.0',
      applyUpdate: async (params) => {
        appliedCalls.push(params);
      },
      onExitForUpdate: async () => {
        await new Promise((r) => setTimeout(r, 30));
        exitCompleted = true;
      },
      fetchImpl: async (input) => {
        if (String(input).endsWith('win.json')) {
          return new Response(
            JSON.stringify({
              ok: true,
              version: '0.4.0',
              sha256: sha256(zipBytes),
              size: zipBytes.length,
              zipUrl: 'https://updates.invalid/RokBot-win-x64-0.4.0.zip',
              asar: {
                electronVersion: '46.0.0',
                sha256: sha256(Buffer.from('asar-46')),
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(new Uint8Array(zipBytes), { status: 200 });
      },
    });

    await ctrl.checkForUpdates();
    await ctrl.installUpdate();

    expect(appliedCalls).toHaveLength(1);
    expect(appliedCalls[0]!.updateKind).toBe('zip-full');
    expect(appliedCalls[0]!.stagedPath.toLowerCase().endsWith('.zip')).toBe(true);
    expect((await fs.readFile(appliedCalls[0]!.stagedPath)).equals(zipBytes)).toBe(true);
    expect(exitCompleted).toBe(true);
  });

  it('hardens buildWindowsSilentZipUpdateVbs with synchronous PowerShell extraction, Authenticode check, robocopy exit check, and tailcat termination', () => {
    const vbs = buildWindowsSilentZipUpdateVbs({
      parentPid: 4242,
      stagedZipPath: 'C:\\Users\\test\\staged-0.4.0.zip',
      installDir: 'D:\\Apps\\RokBot',
      extractDir: 'C:\\Temp\\extract',
      baselineZipPath: 'C:\\Users\\test\\baseline.zip',
      version: '0.4.0',
    });

    expect(vbs).toContain('staged-0.4.0.zip');
    expect(vbs).not.toMatch(/^On Error Resume Next\r?$/m);
    expect(vbs).not.toContain('Shell.Application');
    expect(vbs).not.toContain('CopyHere');
    expect(vbs).toContain('[System.IO.Compression.ZipFile]::ExtractToDirectory');
    expect(vbs).toContain('Expand-Archive -LiteralPath $env:ROKBOT_ZIP -DestinationPath $env:ROKBOT_EXTRACT -Force');
    expect(vbs).toContain('Get-AuthenticodeSignature');
    expect(vbs).toContain('if ($LASTEXITCODE -ge 8) { exit $LASTEXITCODE }');
    expect(vbs).toContain('If psExit = 0 Then');
    expect(vbs).toContain('TerminateInstallTailcat');
    expect(vbs).toContain('\\rokbot-tailcat.exe');
    expect(vbs).toContain('LCase(fso.GetExtensionName(stagedPath)) <> "zip"');
    for (const banned of ['cmd.exe', 'tasklist', 'find /I', 'ping ']) {
      expect(vbs.toLowerCase()).not.toContain(banned.toLowerCase());
    }
  });
});

describe('Windows .cmd/.bat command spawn helper & Coding Workbench probes', () => {
  it('resolves non-batch and non-win32 commands directly, and wraps batch scripts safely on win32', () => {
    expect(isWindowsBatchCommand('C:\\npm\\codex.cmd')).toBe(true);
    expect(isWindowsBatchCommand('C:\\npm\\TOOL.BAT')).toBe(true);
    expect(isWindowsBatchCommand('C:\\bin\\claude.exe')).toBe(false);

    const posix = resolveWindowsCommandSpawn('/usr/local/bin/codex', ['--version'], { platform: 'linux' });
    expect(posix).toEqual({ command: '/usr/local/bin/codex', args: ['--version'] });

    const winExe = resolveWindowsCommandSpawn('C:\\bin\\claude.exe', ['--version'], { platform: 'win32' });
    expect(winExe).toEqual({ command: 'C:\\bin\\claude.exe', args: ['--version'] });

    const winCmd = resolveWindowsCommandSpawn(
      'C:\\nonexistent\\my tool.cmd',
      ['--version', 'a&echo PWNED'],
      { platform: 'win32', env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' } },
    );
    expect(winCmd.command).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(winCmd.windowsVerbatimArguments).toBe(true);
    expect(winCmd.args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
    expect(winCmd.args[3]).toContain('^&');
  });

  const runOnWin32 = process.platform === 'win32' ? it : it.skip;

  runOnWin32('probes real .cmd shims on Windows without EINVAL (codex, claude, agy, gemini)', async () => {
    const dir = await makeTmp('rokbot win cmd ');

    await fs.writeFile(path.join(dir, 'codex.cmd'), '@echo off\r\necho codex-cli 0.175.0\r\n', 'utf8');
    await fs.writeFile(path.join(dir, 'claude.cmd'), '@echo off\r\necho 2.1.0 (Claude Code)\r\n', 'utf8');
    await fs.writeFile(path.join(dir, 'agy.cmd'), '@echo off\r\necho agy 1.4.2\r\n', 'utf8');
    await fs.writeFile(path.join(dir, 'gemini.cmd'), '@echo off\r\necho gemini 0.9.1\r\n', 'utf8');

    const env: NodeJS.ProcessEnv = { PATH: dir };

    const codex = await probeCodexCli({ env, homeDir: dir });
    expect(codex.available).toBe(true);
    expect(codex.path).toBe(path.join(dir, 'codex.cmd'));
    expect(codex.version).toBe('codex-cli 0.175.0');

    const claude = await probeClaudeCli({ env, homeDir: dir });
    expect(claude.available).toBe(true);
    expect(claude.executable).toBe(path.join(dir, 'claude.cmd'));
    expect(claude.version).toBe('2.1.0 (Claude Code)');

    const acp = await probeAcpEngines({ env, homeDir: dir });
    expect(acp.agy.available).toBe(true);
    expect(acp.agy.executable).toBe(path.join(dir, 'agy.cmd'));
    expect(acp.acp.available).toBe(true);
    expect(acp.acp.executable).toBe(path.join(dir, 'gemini.cmd'));
  });

  runOnWin32('spawns CodexAppServerClient, AcpAgentClient, and runClaudeStreamTurn through real .cmd shims without EINVAL', async () => {
    const dir = await makeTmp('rokbot cmd spawn ');

    // 1. npm-style Node .cmd shim for CodexAppServerClient (verifies direct node resolution)
    const codexJs = path.join(dir, 'fake-codex-server.cjs');
    await fs.writeFile(
      codexJs,
      `const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + '\\n');
  if (msg.method === 'thread/start') process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: 'thr-win-cmd' } } }) + '\\n');
});\n`,
      'utf8',
    );
    const codexCmd = path.join(dir, 'codex.cmd');
    await fs.writeFile(
      codexCmd,
      `@ECHO off\r\n"%_prog%" "%dp0%\\fake-codex-server.cjs" %*\r\n`,
      'utf8',
    );

    const resolvedNpm = resolveWindowsCommandSpawn(codexCmd, ['app-server']);
    expect(path.basename(resolvedNpm.command).toLowerCase()).toBe('node.exe');
    expect(resolvedNpm.args).toEqual([codexJs, 'app-server']);

    const codexClient = new CodexAppServerClient({
      executable: codexCmd,
      cwd: dir,
      callbacks: {
        onNotification: () => {},
        onApprovalRequest: async () => 'decline',
        onExit: () => {},
      },
    });
    try {
      await codexClient.start();
      const threadId = await codexClient.startThread({ cwd: dir, permissionMode: 'acceptEdits' });
      expect(threadId).toBe('thr-win-cmd');
    } finally {
      codexClient.close();
    }

    // 2. Non-npm custom .cmd shim for AcpAgentClient (verifies cmd.exe /d /s /c path)
    const acpJs = path.join(dir, 'fake-acp-server.cjs');
    await fs.writeFile(
      acpJs,
      `const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { agentCapabilities: {} } }) + '\\n');
  if (msg.method === 'session/new') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-win-1' } }) + '\\n');
});\n`,
      'utf8',
    );
    const acpCmd = path.join(dir, 'custom-acp.cmd');
    await fs.writeFile(acpCmd, `@echo off\r\n"${process.execPath}" "${acpJs}" %*\r\n`, 'utf8');

    const acpClient = new AcpAgentClient({
      executable: acpCmd,
      cwd: dir,
      callbacks: {
        onTextDelta: () => {},
        onThoughtDelta: () => {},
        onToolCall: () => {},
        onApprovalRequest: async () => 'decline',
        onExit: () => {},
      },
    });
    try {
      await acpClient.start();
      const sid = await acpClient.ensureSession(dir);
      expect(sid).toBe('acp-win-1');
    } finally {
      acpClient.close();
    }

    // 3. Non-npm custom .cmd shim for runClaudeStreamTurn with shell metacharacters in prompt
    const claudeJs = path.join(dir, 'fake-claude-stream.cjs');
    await fs.writeFile(
      claudeJs,
      `const prompt = process.argv[process.argv.length - 1] || '';
process.stdout.write(JSON.stringify({ session_id: 'claude-win-1', type: 'assistant', message: { content: [{ type: 'text', text: 'ECHO:' + prompt }] } }) + '\\n');\n`,
      'utf8',
    );
    const claudeCmd = path.join(dir, 'custom-claude.cmd');
    await fs.writeFile(claudeCmd, `@echo off\r\n"${process.execPath}" "${claudeJs}" %*\r\n`, 'utf8');

    const deltas: string[] = [];
    let sessionId = '';
    const turnDone = await new Promise<{ status: string; error?: string }>((resolve) => {
      runClaudeStreamTurn({
        executable: claudeCmd,
        cwd: dir,
        prompt: 'hello & echo SHOULD_NOT_RUN "quoted"',
        permissionMode: 'acceptEdits',
        callbacks: {
          onTextDelta: (t) => deltas.push(t),
          onToolUse: () => {},
          onSessionId: (id) => {
            sessionId = id;
          },
          onComplete: (status, error) => resolve({ status, error }),
        },
      });
    });

    expect(turnDone.status).toBe('completed');
    expect(sessionId).toBe('claude-win-1');
    expect(deltas.join('')).toBe('ECHO:hello & echo SHOULD_NOT_RUN "quoted"');
  });
});

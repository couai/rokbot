import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostLocalBoxClient } from '../src/box/host-local-box.js';
import { createHostOsDriver, sanitizeHostOsEnv } from '../src/box/host-os-drivers.js';
import { createLinuxDriver } from '../src/box/os-drivers/linux.js';
import type { PlatformContext } from '../src/box/os-drivers/platform.js';

describe('Host OS Drivers Env Sanitization & Local Files Streaming/Atomic Checksum', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function mkTmpDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('scrubs Host secrets, API keys, auth tokens, and DB/signing secrets in sanitizeHostOsEnv and Linux launchApp', async () => {
    const dirtyEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: '/home/box',
      PWD: '/workspace',
      DISPLAY: ':0',
      WAYLAND_DISPLAY: 'wayland-0',
      XDG_RUNTIME_DIR: '/run/user/1000',
      ROKBOT_ADMIN_PASSWORD: 'admin-password-secret',
      ROKBOT_ADMIN_PASSWORD_FILE: '/run/secrets/admin_pw',
      ROKBOT_VAULT_KEY: 'vault-key-secret',
      ROKBOT_VAULT_MASTER_KEY: 'vault-master-secret',
      ROKBOT_BOX_TOKEN: 'box-token-secret',
      BOXD_TOKEN: 'boxd-token-secret',
      ROKBOT_JWT_SECRET: 'jwt-secret',
      ROKBOT_SIGNING_SECRET: 'signing-secret',
      ROKBOT_DB_PATH: '/data/host.db',
      ROKBOT_MCP_TOKEN: 'mcp-token',
      DATABASE_URL: 'postgres://user:pass@localhost/db',
      OPENAI_API_KEY: 'sk-openai-secret',
      ANTHROPIC_API_KEY: 'sk-ant-secret',
      GITHUB_TOKEN: 'ghp_secret',
      CUSTOM_PASSWORD: 'custom-password',
      CUSTOM_SECRET: 'custom-secret',
    };

    const scrubbed = sanitizeHostOsEnv(dirtyEnv);
    expect(scrubbed.PATH).toBe(process.env.PATH);
    expect(scrubbed.HOME).toBe('/home/box');
    expect(scrubbed.PWD).toBe('/workspace');
    expect(scrubbed.DISPLAY).toBe(':0');
    expect(scrubbed.WAYLAND_DISPLAY).toBe('wayland-0');
    expect(scrubbed.XDG_RUNTIME_DIR).toBe('/run/user/1000');
    for (const secretKey of [
      'ROKBOT_ADMIN_PASSWORD',
      'ROKBOT_ADMIN_PASSWORD_FILE',
      'ROKBOT_VAULT_KEY',
      'ROKBOT_VAULT_MASTER_KEY',
      'ROKBOT_BOX_TOKEN',
      'BOXD_TOKEN',
      'ROKBOT_JWT_SECRET',
      'ROKBOT_SIGNING_SECRET',
      'ROKBOT_DB_PATH',
      'ROKBOT_MCP_TOKEN',
      'DATABASE_URL',
      'OPENAI_API_KEY',
      'ANTHROPIC_API_KEY',
      'GITHUB_TOKEN',
      'CUSTOM_PASSWORD',
      'CUSTOM_SECRET',
    ]) {
      expect(scrubbed[secretKey]).toBeUndefined();
    }

    // Verify direct Linux driver launchApp also sanitizes env passed to detached child processes.
    const tmpDir = mkTmpDir('rokbot-linux-env-');
    const outFile = path.join(tmpDir, 'child-env.json');
    const ctx: PlatformContext = {
      env: dirtyEnv,
      runner: async () => ({ stdout: '', stderr: '' }),
      commandExists: () => true,
      isMocked: true,
      readFileAsync: async (p) => await fs.promises.readFile(p),
      getCapabilities: () => ({ available: true, backend: 'x11', display: ':0', inputEngine: 'x11-xdotool' }),
    };
    const linuxDriver = createLinuxDriver(ctx, {});
    const script = `require('node:fs').writeFileSync(${JSON.stringify(outFile)}, JSON.stringify(process.env))`;
    await linuxDriver.launchApp(process.execPath, ['-e', script], { path: process.execPath });

    const deadline = Date.now() + 5000;
    while (!fs.existsSync(outFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(fs.existsSync(outFile)).toBe(true);
    const childEnv = JSON.parse(fs.readFileSync(outFile, 'utf8')) as Record<string, string>;
    expect(childEnv.DISPLAY).toBe(':0');
    expect(childEnv.PWD).toBe('/workspace');
    expect(childEnv.ROKBOT_ADMIN_PASSWORD).toBeUndefined();
    expect(childEnv.OPENAI_API_KEY).toBeUndefined();
    expect(childEnv.DATABASE_URL).toBeUndefined();
    expect(childEnv.GITHUB_TOKEN).toBeUndefined();

    // Verify createHostOsDriver default env sanitization preserves capabilities while scrubbing secrets.
    const hostDriver = createHostOsDriver({
      platform: 'linux',
      env: dirtyEnv,
      commandExists: (cmd) => cmd === 'xdotool',
      runner: async () => ({ stdout: '', stderr: '' }),
    });
    expect(hostDriver.getCapabilities(true).available).toBe(true);
    expect(hostDriver.getCapabilities(true).display).toBe(':0');
  });

  it('streams SHA-256 in statFile and verifies fileSha256 on a .part staging file before atomic rename', async () => {
    const tmpDir = mkTmpDir('rokbot-local-files-');
    const wsDir = path.join(tmpDir, 'ws');
    const homeDir = path.join(tmpDir, 'home');
    const dataDir = path.join(tmpDir, 'data');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    const client = new HostLocalBoxClient({
      agentId: 'main',
      workspaceRoot: wsDir,
      agentHomeDir: homeDir,
      allowedRoots: [wsDir, homeDir],
      fullFs: false,
      guiEnabled: false,
      vncAvailable: false,
      blockedPaths: [],
      hostDataDir: dataDir,
    });

    const targetPath = path.join(wsDir, 'artifact.bin');
    fs.writeFileSync(targetPath, 'original-content', 'utf8');

    // 1. statFile(..., true) uses streaming hash (createReadStream) and returns accurate SHA-256.
    const streamSpy = vi.spyOn(fs, 'createReadStream');
    const readSyncSpy = vi.spyOn(fs, 'readFileSync');
    const stat = await client.statFile('/workspace/artifact.bin', true);
    expect(stat.exists).toBe(true);
    expect(stat.sha256).toBe(crypto.createHash('sha256').update('original-content').digest('hex'));
    expect(streamSpy).toHaveBeenCalled();
    expect(readSyncSpy).not.toHaveBeenCalled();

    // 2. writeFileChunk with mismatched fileSha256 leaves original file intact and cleans up .part staging file.
    const badChunk = Buffer.from('corrupted-new-content', 'utf8');
    await expect(
      client.writeFileChunk({
        path: '/workspace/artifact.bin',
        offset: 0,
        data: badChunk.toString('base64'),
        truncate: true,
        final: true,
        fileSha256: '0'.repeat(64),
      }),
    ).rejects.toMatchObject({ status: 409, code: 'checksum_mismatch' });
    expect(fs.readFileSync(targetPath, 'utf8')).toBe('original-content');
    expect(fs.readdirSync(wsDir)).toEqual(['artifact.bin']);

    // 3. writeFileChunk with matching fileSha256 verifies .part staging via stream and atomically replaces target.
    const part1 = Buffer.from('hello-', 'utf8');
    const part2 = Buffer.from('atomic-stream', 'utf8');
    const full = Buffer.concat([part1, part2]);
    const fullSha = crypto.createHash('sha256').update(full).digest('hex');

    await client.writeFileChunk({
      path: '/workspace/artifact.bin',
      offset: 0,
      data: part1.toString('base64'),
      truncate: true,
      final: false,
    });
    const res = await client.writeFileChunk({
      path: '/workspace/artifact.bin',
      offset: part1.length,
      data: part2.toString('base64'),
      final: true,
      fileSha256: fullSha,
    });
    expect(res.fileSha256).toBe(fullSha);
    expect(res.size).toBe(full.length);
    expect(fs.readFileSync(targetPath, 'utf8')).toBe('hello-atomic-stream');
    expect(fs.readdirSync(wsDir)).toEqual(['artifact.bin']);
  });
});

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const CLI_PATH = path.resolve(import.meta.dirname, '..', 'dist', 'cli.js');

const cleanupDirs: string[] = [];

function makeTmpDir(prefix = 'rokbot-r76-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function runCli(args: string[], opts: { env?: Record<string, string | undefined>; input?: string } = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, ...opts.env };
  delete env.NODE_OPTIONS;
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    env,
    input: opts.input,
    encoding: 'utf8',
    timeout: 20_000,
  });
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures
    }
  }
});

describe('r76 native CLI commands (admin, config, doctor)', () => {
  it('supports admin status/setup-token/setup/reset and refuses plaintext --password', () => {
    expect(fs.existsSync(CLI_PATH)).toBe(true);
    const dir = makeTmpDir('rokbot-r76-cli-');

    const refused = runCli(['admin', 'setup', '--data', dir, '--password', 'insecure']);
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toMatch(/plaintext --password/i);

    const statusBefore = runCli(['admin', 'status', '--data', dir, '--json']);
    expect(statusBefore.status).toBe(0);
    expect(JSON.parse(statusBefore.stdout).initialized).toBe(false);

    const tokRes = runCli(['admin', 'setup-token', '--data', dir, '--json']);
    expect(tokRes.status).toBe(0);
    const tokJson = JSON.parse(tokRes.stdout);
    expect(tokJson.token).toMatch(/^RBK-/);

    const setupRes = runCli(['admin', 'setup', '--data', dir, '--username', 'admin', '--password-stdin', '--json'], {
      input: 'CliPassword!123\n',
    });
    expect(setupRes.status).toBe(0);
    expect(JSON.parse(setupRes.stdout).ok).toBe(true);

    const statusAfter = runCli(['admin', 'status', '--data', dir, '--json']);
    expect(statusAfter.status).toBe(0);
    expect(JSON.parse(statusAfter.stdout).initialized).toBe(true);

    const resetRes = runCli(['admin', 'reset', '--data', dir, '--username', 'admin', '--password-stdin', '--json'], {
      input: 'CliPassword!456\n',
    });
    expect(resetRes.status).toBe(0);
    expect(JSON.parse(resetRes.stdout).ok).toBe(true);
  });

  it('supports config show/model/box/network, refuses plaintext --api-key, and runs doctor --json', () => {
    const dir = makeTmpDir('rokbot-r76-cfg-');

    const refusedKey = runCli([
      'config', 'model', '--data', dir, '--provider-name', 'Test', '--base-url', 'https://api.example.com/v1', '--model', 'gpt-4o', '--api-key', 'sk-plain',
    ]);
    expect(refusedKey.status).not.toBe(0);
    expect(refusedKey.stderr).toMatch(/plaintext --api-key/i);

    const cfgShow = runCli(['config', 'show', '--data', dir, '--json']);
    expect(cfgShow.status).toBe(0);
    expect(() => JSON.parse(cfgShow.stdout)).not.toThrow();

    const cfgModel = runCli(
      [
        'config', 'model', '--data', dir,
        '--provider-name', 'OpenAI Test',
        '--base-url', 'https://api.openai.com/v1',
        '--model', 'gpt-4o-mini',
        '--api-key-stdin',
        '--set-default',
        '--json',
      ],
      { input: 'sk-stdin-secret\n' },
    );
    expect(cfgModel.status).toBe(0);
    expect(JSON.parse(cfgModel.stdout).ok).toBe(true);

    const cfgBox = runCli(['config', 'box', '--data', dir, '--mode', 'host', '--json']);
    expect(cfgBox.status).toBe(0);
    expect(JSON.parse(cfgBox.stdout).mode).toBe('host');

    const cfgNet = runCli(['config', 'network', '--data', dir, '--time-zone', 'Asia/Shanghai', '--json']);
    expect(cfgNet.status).toBe(0);
    expect(JSON.parse(cfgNet.stdout).ok).toBe(true);

    const docRes = runCli(['doctor', '--data', dir, '--json']);
    expect([0, 1]).toContain(docRes.status);
    const doc = JSON.parse(docRes.stdout);
    expect(doc.checks).toHaveProperty('node');
    expect(doc.checks).toHaveProperty('sqlite');
    expect(doc.checks).toHaveProperty('admin');
    expect(doc.checks).toHaveProperty('model');
    expect(doc.checks).toHaveProperty('box');
  });
});

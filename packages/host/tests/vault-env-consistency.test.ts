import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BackgroundJobManager } from '../src/kernel/engine/background-jobs.js';
import { resolveVaultMasterKey } from '../src/util/vault-crypto.js';

describe('Vault env variable consistency (#610)', () => {
  let tmpDir: string;
  let origVaultKey: string | undefined;
  let origMasterKey: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-vault-env-'));
    origVaultKey = process.env.ROKBOT_VAULT_KEY;
    origMasterKey = process.env.ROKBOT_VAULT_MASTER_KEY;
    delete process.env.ROKBOT_VAULT_KEY;
    delete process.env.ROKBOT_VAULT_MASTER_KEY;
  });

  afterEach(() => {
    if (origVaultKey === undefined) delete process.env.ROKBOT_VAULT_KEY;
    else process.env.ROKBOT_VAULT_KEY = origVaultKey;
    if (origMasterKey === undefined) delete process.env.ROKBOT_VAULT_MASTER_KEY;
    else process.env.ROKBOT_VAULT_MASTER_KEY = origMasterKey;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('uses ROKBOT_VAULT_KEY for 64-hex and passphrase inputs', () => {
    const hex = 'a'.repeat(64);
    process.env.ROKBOT_VAULT_KEY = hex;
    expect(resolveVaultMasterKey(tmpDir)).toEqual(Buffer.from(hex, 'hex'));

    process.env.ROKBOT_VAULT_KEY = 'primary-passphrase';
    expect(resolveVaultMasterKey(tmpDir)).toEqual(
      createHash('sha256').update('primary-passphrase', 'utf8').digest(),
    );
  });

  it('falls back to ROKBOT_VAULT_MASTER_KEY when ROKBOT_VAULT_KEY is unset or blank', () => {
    const hex = 'b'.repeat(64);
    process.env.ROKBOT_VAULT_KEY = '   ';
    process.env.ROKBOT_VAULT_MASTER_KEY = hex;
    expect(resolveVaultMasterKey(tmpDir)).toEqual(Buffer.from(hex, 'hex'));
  });

  it('prefers ROKBOT_VAULT_KEY over ROKBOT_VAULT_MASTER_KEY when both are set', () => {
    const primary = '1'.repeat(64);
    const alias = '2'.repeat(64);
    process.env.ROKBOT_VAULT_KEY = primary;
    process.env.ROKBOT_VAULT_MASTER_KEY = alias;
    expect(resolveVaultMasterKey(tmpDir)).toEqual(Buffer.from(primary, 'hex'));
  });

  it('strips both ROKBOT_VAULT_KEY and ROKBOT_VAULT_MASTER_KEY from startJob and runWithAutoPromote', async () => {
    const outFile1 = path.join(tmpDir, 'start-job.txt');
    let resolveExit!: () => void;
    const exitDone = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });
    const manager = new BackgroundJobManager({
      onJobExited: () => resolveExit(),
    });
    try {
      manager.startJob({
        agentId: 'main',
        command: `printf '%s|%s|%s' "\${ROKBOT_VAULT_KEY-UNSET}" "\${ROKBOT_VAULT_MASTER_KEY-UNSET}" "\${KEEP_ME-UNSET}" > "${outFile1}"`,
        cwd: tmpDir,
        baseEnv: {
          PATH: process.env.PATH || '/usr/bin:/bin',
          ROKBOT_VAULT_KEY: 'secret-primary',
          ROKBOT_VAULT_MASTER_KEY: 'secret-alias',
          KEEP_ME: 'visible',
        },
      });
      await exitDone;
      expect(fs.readFileSync(outFile1, 'utf8')).toBe('UNSET|UNSET|visible');

      const autoRes = await manager.runWithAutoPromote({
        agentId: 'main',
        command: `printf '%s|%s|%s' "\${ROKBOT_VAULT_KEY-UNSET}" "\${ROKBOT_VAULT_MASTER_KEY-UNSET}" "\${KEEP_ME-UNSET}"`,
        cwd: tmpDir,
        promoteAfterMs: 5_000,
        baseEnv: {
          PATH: process.env.PATH || '/usr/bin:/bin',
          ROKBOT_VAULT_KEY: 'secret-primary',
          ROKBOT_VAULT_MASTER_KEY: 'secret-alias',
          KEEP_ME: 'visible',
        },
      });
      expect(autoRes.promoted).toBe(false);
      if (!autoRes.promoted) {
        expect(autoRes.exitCode).toBe(0);
        expect(autoRes.stdout).toBe('UNSET|UNSET|visible');
      }
    } finally {
      manager.shutdownAll();
    }
  });
});

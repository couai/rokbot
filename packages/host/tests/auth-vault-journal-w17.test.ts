import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToolExecutionJournal } from '../src/kernel/engine/tool-journal.js';
import { journaledToolResult } from '../src/kernel/tool-results.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { HostDatabase } from '../src/storage/db.js';
import { decryptVaultSecret, encryptVaultSecret, resolveVaultMasterKey } from '../src/util/vault-crypto.js';

describe('W17: async change password, exclusive vault.key creation, and tool-journal result_json guard', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  const origVaultKey = process.env.ROKBOT_VAULT_KEY;
  const origMasterKey = process.env.ROKBOT_VAULT_MASTER_KEY;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (origVaultKey === undefined) delete process.env.ROKBOT_VAULT_KEY;
    else process.env.ROKBOT_VAULT_KEY = origVaultKey;
    if (origMasterKey === undefined) delete process.env.ROKBOT_VAULT_MASTER_KEY;
    else process.env.ROKBOT_VAULT_MASTER_KEY = origMasterKey;
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  function mkTemp(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    cleanups.push(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
    return dir;
  }

  it('changes passwords asynchronously via /web/api/change-password, validates inputs, and revokes other devices when requested', async () => {
    const dataDir = mkTemp('rokbot-w17-auth-');
    const server: HostServer = createHostServer({ dataDir, port: 0, forceDemoLlm: true });
    await server.start(false);
    cleanups.push(() => server.stop());

    server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'initial-password-1' });
    const webDev = server.auth.login(
      { username: 'admin', password: 'initial-password-1', deviceName: 'Browser', platform: 'web', clientDeviceId: 'web-1' },
      server.url,
    );
    const otherDev = server.auth.login(
      { username: 'admin', password: 'initial-password-1', deviceName: 'Phone', platform: 'ios', clientDeviceId: 'ios-1' },
      server.url,
    );

    const badCurrent = await fetch(`${server.url}/web/api/change-password`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${webDev.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword: 'wrong-password', newPassword: 'updated-password-2' }),
    });
    expect(badCurrent.status).toBe(403);

    const shortNew = await fetch(`${server.url}/web/api/change-password`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${webDev.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword: 'initial-password-1', newPassword: 'short' }),
    });
    expect(shortNew.status).toBe(400);

    const okRes = await fetch(`${server.url}/web/api/change-password`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${webDev.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        currentPassword: 'initial-password-1',
        newPassword: 'updated-password-2',
        revokeOtherDevices: true,
      }),
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ ok: true });

    // Other device was revoked, current device remains valid
    const otherStatus = await fetch(`${server.url}/connect/status`, {
      headers: { Authorization: `Bearer ${otherDev.token}` },
    });
    expect(otherStatus.status).toBe(401);

    const currentStatus = await fetch(`${server.url}/connect/status`, {
      headers: { Authorization: `Bearer ${webDev.token}` },
    });
    expect(currentStatus.status).toBe(200);

    // Old password rejected, new password accepted
    const oldLogin = await fetch(`${server.url}/connect/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'admin',
        password: 'initial-password-1',
        deviceName: 'Laptop',
        platform: 'desktop',
      }),
    });
    expect(oldLogin.status).toBe(401);

    const newLogin = await fetch(`${server.url}/connect/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'admin',
        password: 'updated-password-2',
        deviceName: 'Laptop',
        platform: 'desktop',
      }),
    });
    expect(newLogin.status).toBe(201);
  });

  it('creates vault.key exclusively with wx flag + 0o600 mode and re-reads winning key on EEXIST race', () => {
    delete process.env.ROKBOT_VAULT_KEY;
    delete process.env.ROKBOT_VAULT_MASTER_KEY;

    // 1. Fresh directory creates vault.key with flag: 'wx', encoding: 'utf8', mode: 0o600
    const freshDir = mkTemp('rokbot-w17-vault-fresh-');
    const writeSpy = vi.spyOn(fs, 'writeFileSync');
    const createdKey = resolveVaultMasterKey(freshDir);
    const keyFile = path.join(freshDir, 'vault.key');
    expect(createdKey).toHaveLength(32);
    expect(writeSpy).toHaveBeenCalledWith(
      keyFile,
      `${createdKey.toString('hex')}\n`,
      { encoding: 'utf8', mode: 0o600, flag: 'wx' },
    );
    if (process.platform !== 'win32') {
      expect(fs.statSync(keyFile).mode & 0o777).toBe(0o600);
    }
    const sealed = encryptVaultSecret(freshDir, 'top-secret');
    expect(decryptVaultSecret(freshDir, sealed)).toBe('top-secret');
    writeSpy.mockRestore();

    // 2. Concurrent initialization race: existsSync misses before another process creates vault.key -> wx hits EEXIST
    const raceDir = mkTemp('rokbot-w17-vault-race-');
    const raceKeyFile = path.join(raceDir, 'vault.key');
    const winningHex = 'ab'.repeat(32);
    fs.writeFileSync(raceKeyFile, `${winningHex}\n`, { encoding: 'utf8', mode: 0o600 });

    const realExistsSync = fs.existsSync;
    vi.spyOn(fs, 'existsSync').mockImplementation((p) => {
      if (p === raceKeyFile) return false;
      return realExistsSync(p);
    });

    const resolved = resolveVaultMasterKey(raceDir);
    expect(resolved).toEqual(Buffer.from(winningHex, 'hex'));
    expect(fs.readFileSync(raceKeyFile, 'utf8').trim()).toBe(winningHex);

    // 3. EEXIST with a corrupted winning key fails closed rather than overwriting
    const corruptRaceDir = mkTemp('rokbot-w17-vault-corrupt-');
    const corruptKeyFile = path.join(corruptRaceDir, 'vault.key');
    fs.writeFileSync(corruptKeyFile, 'not-valid-hex\n', { encoding: 'utf8', mode: 0o600 });
    vi.spyOn(fs, 'existsSync').mockImplementation((p) => {
      if (p === corruptKeyFile) return false;
      return realExistsSync(p);
    });

    expect(() => resolveVaultMasterKey(corruptRaceDir)).toThrow(/Vault master key file is corrupted/);
    expect(fs.readFileSync(corruptKeyFile, 'utf8').trim()).toBe('not-valid-hex');
  });

  it('throws a contextual error on malformed result_json and fails closed during tool-journal replay', async () => {
    const dir = mkTemp('rokbot-w17-journal-');
    const db = new HostDatabase(dir);
    cleanups.push(() => {
      if (db.db.open) db.close();
    });
    const journal = new ToolExecutionJournal(db);

    const baseCall = {
      conversationId: 'bot-1',
      turnId: 'req-1:step-1',
      toolCallId: 'call-1',
      toolName: 'box_exec',
      args: { command: 'echo ok' },
    };

    const executed = await journal.run({
      ...baseCall,
      execute: async () => ({ output: { ok: true }, isError: false }),
    });
    expect(executed).toEqual({ status: 'executed', value: { output: { ok: true }, isError: false } });

    // Also verify null result_json stays undefined cleanly
    await journal.run({
      ...baseCall,
      toolCallId: 'call-null',
      execute: async () => undefined,
    });
    expect(journal.getRecord('bot-1', 'req-1:step-1', 'call-null')?.result).toBeUndefined();

    // Corrupt stored result_json in SQLite
    db.db
      .prepare('UPDATE tool_execution_journal SET result_json = ? WHERE conversation_id = ? AND turn_id = ? AND tool_call_id = ?')
      .run('{broken-json', 'bot-1', 'req-1:step-1', 'call-1');

    let caught: unknown;
    try {
      journal.getRecord('bot-1', 'req-1:step-1', 'call-1');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain('Invalid tool journal result_json for bot-1/req-1:step-1/call-1');
    expect((caught as Error).cause).toBeInstanceOf(SyntaxError);

    // Replaying via journal.run() must fail closed without invoking execute()
    const effect = vi.fn(async () => ({ output: { ok: true }, isError: false }));
    await expect(journal.run({ ...baseCall, execute: effect })).rejects.toMatchObject({
      name: 'ToolJournalPersistenceError',
      code: 'TOOL_JOURNAL_PERSISTENCE_FAILED',
      phase: 'intent',
      executionStatus: 'not_executed',
    });
    expect(effect).not.toHaveBeenCalled();

    // Caller wrapper journaledToolResult converts ToolJournalPersistenceError to an error tool result
    const wrapped = await journaledToolResult(journal.run({ ...baseCall, execute: effect }));
    expect(wrapped).toMatchObject({
      isError: true,
      output: {
        ok: false,
        code: 'TOOL_JOURNAL_PERSISTENCE_FAILED',
        phase: 'intent',
        executionStatus: 'not_executed',
      },
    });
    expect(effect).not.toHaveBeenCalled();
  });
});

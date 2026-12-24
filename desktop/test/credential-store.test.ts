import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CredentialStore, deriveAccountId, type SafeCipher } from '../src/main/credential-store.js';

function makeFakeCipher(available = true): SafeCipher {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (plain) => Buffer.from(`enc:${plain}`, 'utf8'),
    decryptString: (buf) => {
      const s = buf.toString('utf8');
      if (!s.startsWith('enc:')) throw new Error('Invalid ciphertext');
      return s.slice(4);
    },
  };
}

const tempDirs: string[] = [];
async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-cred-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    await fs.rm(d, { recursive: true, force: true });
  }
});

describe('CredentialStore', () => {
  it('encrypts tokens with safeStorage cipher, persists multi-account state, and switches active', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'accounts.json');

    const store1 = new CredentialStore({ filePath, cipher: makeFakeCipher(true) });
    const a1 = await store1.upsertAccount({
      gatewayUrl: 'http://127.0.0.1:18990',
      deviceId: 'dev-1',
      clientDeviceId: 'cli-1',
      token: 'secret_token_alpha_12345678901234567890',
      label: 'Local Host',
      adminTrusted: true,
    });
    expect(a1.id).toBe(deriveAccountId('http://127.0.0.1:18990', 'dev-1'));
    expect(a1.active).toBe(true);

    const a2 = await store1.upsertAccount({
      gatewayUrl: 'https://host.example.com',
      deviceId: 'dev-2',
      clientDeviceId: 'cli-1',
      token: 'secret_token_beta_123456789012345678901',
      label: 'Prod Host',
      makeActive: false,
    });
    expect(a2.active).toBe(false);

    // Raw file must never contain plaintext tokens.
    const rawDisk = await fs.readFile(filePath, 'utf8');
    expect(rawDisk).not.toContain('secret_token_alpha');
    expect(rawDisk).not.toContain('secret_token_beta');

    // Reload from disk and verify decryption & switchActive.
    const store2 = new CredentialStore({ filePath, cipher: makeFakeCipher(true) });
    const list = await store2.listAccounts();
    expect(list).toHaveLength(2);
    expect((await store2.getCredentials())?.token).toBe('secret_token_alpha_12345678901234567890');

    await store2.switchActive(a2.id);
    expect((await store2.getActiveAccount())?.id).toBe(a2.id);
    expect((await store2.getCredentials())?.token).toBe('secret_token_beta_123456789012345678901');

    const remaining = await store2.removeAccount(a2.id);
    expect(remaining?.id).toBe(a1.id);
  });

  it('fails closed by default when encryption is unavailable and refuses unencrypted disk records', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'accounts.json');
    const storeDefault = new CredentialStore({
      filePath,
      cipher: makeFakeCipher(false),
    });
    await expect(
      storeDefault.upsertAccount({
        gatewayUrl: 'http://127.0.0.1:18990',
        deviceId: 'dev-1',
        clientDeviceId: 'cli-1',
        token: 'tok-12345678901234567890123456789012',
        label: 'Local',
      }),
    ).rejects.toThrow(/unavailable/i);

    // Even if an unencrypted record exists on disk, a fail-closed store refuses to decrypt it.
    await fs.writeFile(
      filePath,
      JSON.stringify({
        version: 1,
        activeId: 'acct-1',
        accounts: [
          {
            id: 'acct-1',
            gatewayUrl: 'http://127.0.0.1:18990',
            deviceId: 'dev-1',
            clientDeviceId: 'cli-1',
            label: 'Injected',
            active: true,
            pairedAt: 1000,
            tokenEncB64: Buffer.from('plaintext-secret', 'utf8').toString('base64'),
            encrypted: false,
          },
        ],
      }),
      'utf8',
    );
    const reloadedFailClosed = new CredentialStore({
      filePath,
      cipher: makeFakeCipher(false),
    });
    await expect(reloadedFailClosed.getCredentials()).rejects.toThrow(/unencrypted/i);
  });
});

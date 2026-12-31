import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const KEY_CACHE = new Map<string, Buffer>();

function readVaultKeyFile(keyFile: string): Buffer {
  const raw = fs.readFileSync(keyFile, 'utf8').trim();
  if (/^[0-9a-f]{64}$/i.test(raw)) {
    return Buffer.from(raw, 'hex');
  }
  throw new Error(
    `Vault master key file is corrupted (${keyFile}). Refusing to overwrite it and orphan existing encrypted secrets. Restore from backup or set ROKBOT_VAULT_KEY.`,
  );
}

export function resolveVaultMasterKey(dataDir: string): Buffer {
  const envKey = process.env.ROKBOT_VAULT_KEY?.trim() || process.env.ROKBOT_VAULT_MASTER_KEY?.trim();
  if (envKey) {
    if (/^[0-9a-f]{64}$/i.test(envKey)) {
      return Buffer.from(envKey, 'hex');
    }
    return createHash('sha256').update(envKey, 'utf8').digest();
  }

  const cached = KEY_CACHE.get(dataDir);
  if (cached) return cached;

  const keyFile = path.join(dataDir, 'vault.key');
  if (fs.existsSync(keyFile)) {
    const buf = readVaultKeyFile(keyFile);
    KEY_CACHE.set(dataDir, buf);
    return buf;
  }

  fs.mkdirSync(dataDir, { recursive: true });
  const generated = randomBytes(32);
  try {
    fs.writeFileSync(keyFile, `${generated.toString('hex')}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    try {
      fs.chmodSync(keyFile, 0o600);
    } catch {
      // ignore on platforms without POSIX mode support
    }
    KEY_CACHE.set(dataDir, generated);
    return generated;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
      const winner = readVaultKeyFile(keyFile);
      KEY_CACHE.set(dataDir, winner);
      return winner;
    }
    throw err;
  }
}

export interface EncryptedSecretBlob {
  cipherText: string;
  iv: string;
  authTag: string;
  keyVersion: number;
}

export function encryptVaultSecret(dataDir: string, plaintext: string): EncryptedSecretBlob {
  const key = resolveVaultMasterKey(dataDir);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    cipherText: encrypted.toString('base64'),
    iv: iv.toString('base64'),
    authTag: authTag.toString('base64'),
    keyVersion: 1,
  };
}

export function decryptVaultSecret(dataDir: string, blob: { cipherText: string; iv: string; authTag: string }): string {
  const key = resolveVaultMasterKey(dataDir);
  const iv = Buffer.from(blob.iv, 'base64');
  const authTag = Buffer.from(blob.authTag, 'base64');
  const ciphertext = Buffer.from(blob.cipherText, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

export function scrubSecrets(input: string, secrets: readonly string[]): string {
  if (!input || secrets.length === 0) return input;
  let out = input;
  // Sort longest first so partial overlaps don't leave fragments behind.
  const unique = [...new Set(secrets.filter((s) => typeof s === 'string' && s.length >= 4))].sort(
    (a, b) => b.length - a.length,
  );
  for (const secret of unique) {
    if (out.includes(secret)) {
      out = out.split(secret).join('[REDACTED_SECRET]');
    }
  }
  return out;
}

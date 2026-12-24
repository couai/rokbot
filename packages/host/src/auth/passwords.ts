import { randomBytes, scrypt as scryptCb, scryptSync, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scryptCb) as (
  password: string | Buffer,
  salt: string | Buffer,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem: number },
) => Promise<Buffer>;

const DEFAULT_SCRYPT_N = 32768;
const LEGACY_SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LEN = 64;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

function parseStoredHash(stored: string): { N: number; salt: string; expectedHex: string } | null {
  const parts = stored.split('$');
  if (parts.length === 3 && parts[0] === 'scrypt') {
    const [, salt, expectedHex] = parts;
    if (!salt || !expectedHex) return null;
    return { N: LEGACY_SCRYPT_N, salt, expectedHex };
  }
  if (parts.length === 4 && parts[0] === 'scrypt' && parts[1]!.startsWith('n=')) {
    const nVal = Number(parts[1]!.slice(2));
    const salt = parts[2]!;
    const expectedHex = parts[3]!;
    if (!Number.isInteger(nVal) || nVal < 1024 || nVal > 131072 || !salt || !expectedHex) return null;
    return { N: nVal, salt, expectedHex };
  }
  return null;
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString('hex');
  const derived = scryptSync(password, salt, KEY_LEN, {
    N: DEFAULT_SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });
  return `scrypt$n=${DEFAULT_SCRYPT_N}$${salt}$${derived.toString('hex')}`;
}

export async function hashPasswordAsync(password: string): Promise<string> {
  const salt = randomBytes(16).toString('hex');
  const derived = await scryptAsync(password, salt, KEY_LEN, {
    N: DEFAULT_SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });
  return `scrypt$n=${DEFAULT_SCRYPT_N}$${salt}$${derived.toString('hex')}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const parsed = parseStoredHash(stored);
  if (!parsed) return false;
  try {
    const derived = scryptSync(password, parsed.salt, KEY_LEN, {
      N: parsed.N,
      r: SCRYPT_R,
      p: SCRYPT_P,
      maxmem: SCRYPT_MAXMEM,
    });
    const expected = Buffer.from(parsed.expectedHex, 'hex');
    return derived.length === expected.length && timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export async function verifyPasswordAsync(password: string, stored: string): Promise<boolean> {
  const parsed = parseStoredHash(stored);
  if (!parsed) return false;
  try {
    const derived = await scryptAsync(password, parsed.salt, KEY_LEN, {
      N: parsed.N,
      r: SCRYPT_R,
      p: SCRYPT_P,
      maxmem: SCRYPT_MAXMEM,
    });
    const expected = Buffer.from(parsed.expectedHex, 'hex');
    return derived.length === expected.length && timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

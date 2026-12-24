import { createHash, randomBytes, randomUUID, randomInt, timingSafeEqual } from 'node:crypto';

export const uuid = (): string => randomUUID();

/** 43-char base64url token (32 random bytes). */
export const newToken = (): string => randomBytes(32).toString('base64url');

export const sha256Hex = (input: string | Buffer): string =>
  createHash('sha256').update(input).digest('hex');

/** Short id safe for agent ids: `^[A-Za-z0-9_-]{1,128}$`. */
export const shortId = (prefix = ''): string =>
  `${prefix}${randomBytes(9).toString('base64url').replace(/[^A-Za-z0-9]/g, 'x')}`;

/** 6-character pairing code using digits 2-9 (a subset of [A-HJ-NP-Z2-9]). */
export const newPairingCode = (): string => {
  const alphabet = '23456789';
  let out = '';
  for (let i = 0; i < 6; i++) out += alphabet[randomInt(alphabet.length)];
  return out;
};

export const safeEqual = (a: string, b: string): boolean => {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
};

export const AGENT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
export const TOKEN_RE = /^[A-Za-z0-9_-]{32,256}$/;

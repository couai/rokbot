import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { DesktopAccount } from '../shared/desktop-bridge.js';

export interface SafeCipher {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export interface StoredSecretRecord {
  id: string;
  gatewayUrl: string;
  deviceId: string;
  clientDeviceId: string;
  label: string;
  user?: { id: string; username: string; displayName: string; role: 'admin' | 'member' } | null;
  adminTrusted?: boolean;
  tailcatLink?: string;
  publicServer?: string;
  preferTailcat?: boolean;
  active: boolean;
  pairedAt: number;
  /** Base64 ciphertext when safeStorage was available; plaintext fallback only when explicitly permitted. */
  tokenEncB64: string;
  encrypted: boolean;
}

interface StoreFileShape {
  version: 1;
  activeId: string | null;
  accounts: StoredSecretRecord[];
}

export interface CredentialStoreOptions {
  filePath: string;
  cipher: SafeCipher;
  /**
   * Explicit test-only hook allowing plaintext fallback when safeStorage is unavailable
   * in headless Vitest CI environments. Ignored outside Vitest/test environments.
   */
  allowUnencryptedFallback?: boolean;
}

export function canonicalizeGatewayUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  try {
    const u = new URL(trimmed);
    return u.origin.toLowerCase();
  } catch {
    return trimmed.toLowerCase();
  }
}

export function deriveAccountId(gatewayUrl: string, discriminator: string): string {
  const canonical = canonicalizeGatewayUrl(gatewayUrl);
  return crypto.createHash('sha256').update(`${canonical}|${discriminator}`).digest('hex').slice(0, 16);
}

function isTestEnvironment(): boolean {
  return process.env.VITEST === 'true' || process.env.NODE_ENV === 'test';
}
/** Generates an isolated per-account clientDeviceId (`desktop-acct-<24hex>`). */
export function generateAccountClientDeviceId(): string {
  return `desktop-acct-${crypto.randomBytes(12).toString('hex')}`;
}

/**
 * Encrypted multi-account credential store backed by Electron `safeStorage` (or injected cipher in tests).
 * Tokens stay in the main process and are never sent to the renderer.
 */
export class CredentialStore {
  private readonly filePath: string;
  private readonly cipher: SafeCipher;
  private readonly allowUnencryptedFallback: boolean;
  private records: StoredSecretRecord[] = [];
  private activeId: string | null = null;
  private loaded = false;
  private loadPromise: Promise<void> | null = null;
  private persistChain: Promise<void> = Promise.resolve();

  constructor(options: CredentialStoreOptions) {
    this.filePath = options.filePath;
    this.cipher = options.cipher;
    this.allowUnencryptedFallback = Boolean(options.allowUnencryptedFallback && isTestEnvironment());
  }

  async load(): Promise<void> {
    if (this.loaded) return;
    if (this.loadPromise) return this.loadPromise;
    this.loadPromise = (async () => {
      try {
        const raw = await fs.readFile(this.filePath, 'utf8');
        const parsed = JSON.parse(raw) as Partial<StoreFileShape>;
        if (parsed && parsed.version === 1 && Array.isArray(parsed.accounts)) {
          this.records = parsed.accounts.filter(
            (a): a is StoredSecretRecord =>
              Boolean(a && typeof a.id === 'string' && typeof a.gatewayUrl === 'string' && typeof a.tokenEncB64 === 'string'),
          );
          this.activeId = typeof parsed.activeId === 'string' ? parsed.activeId : null;
          if (this.activeId && !this.records.some((r) => r.id === this.activeId)) {
            this.activeId = this.records[0]?.id ?? null;
          }
          this.syncActiveFlags();
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== 'ENOENT' && !(err instanceof SyntaxError)) {
          throw err;
        }
        this.records = [];
        this.activeId = null;
      }
      this.loaded = true;
    })();
    try {
      await this.loadPromise;
    } finally {
      this.loadPromise = null;
    }
  }

  private syncActiveFlags(): void {
    for (const r of this.records) {
      r.active = r.id === this.activeId;
    }
  }

  private persist(): Promise<void> {
    const run = this.persistChain.then(async () => {
      await fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
      const data: StoreFileShape = {
        version: 1,
        activeId: this.activeId,
        accounts: this.records.map((r) => ({ ...r })),
      };
      const rand = Math.random().toString(36).slice(2, 8);
      const tmp = `${this.filePath}.tmp-${process.pid}-${Date.now()}-${rand}`;
      await fs.writeFile(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
      await fs.rename(tmp, this.filePath);
    });
    this.persistChain = run.catch(() => undefined);
    return run;
  }

  private encryptToken(token: string): { tokenEncB64: string; encrypted: boolean } {
    if (this.cipher.isEncryptionAvailable()) {
      const buf = this.cipher.encryptString(token);
      return { tokenEncB64: buf.toString('base64'), encrypted: true };
    }
    if (!this.allowUnencryptedFallback) {
      throw new Error('OS safeStorage encryption is unavailable');
    }
    return { tokenEncB64: Buffer.from(token, 'utf8').toString('base64'), encrypted: false };
  }

  private decryptToken(record: StoredSecretRecord): string {
    const buf = Buffer.from(record.tokenEncB64, 'base64');
    if (record.encrypted) {
      if (!this.cipher.isEncryptionAvailable()) {
        throw new Error('OS safeStorage decryption is unavailable');
      }
      return this.cipher.decryptString(buf);
    }
    if (!this.allowUnencryptedFallback) {
      throw new Error('Refusing to load unencrypted credential record without OS safeStorage');
    }
    return buf.toString('utf8');
  }

  private toPublic(record: StoredSecretRecord): DesktopAccount {
    return {
      id: record.id,
      gatewayUrl: record.gatewayUrl,
      deviceId: record.deviceId,
      clientDeviceId: record.clientDeviceId,
      label: record.label,
      user: record.user ?? null,
      adminTrusted: record.adminTrusted,
      ...(record.tailcatLink ? { tailcatLink: record.tailcatLink } : {}),
      ...(record.publicServer ? { publicServer: record.publicServer } : {}),
      preferTailcat: record.preferTailcat ?? true,
      active: record.id === this.activeId,
      pairedAt: record.pairedAt,
    };
  }

  async listAccounts(): Promise<DesktopAccount[]> {
    await this.load();
    return this.records.map((r) => this.toPublic(r));
  }

  async getActiveAccount(): Promise<DesktopAccount | null> {
    await this.load();
    const found = this.records.find((r) => r.id === this.activeId) ?? null;
    return found ? this.toPublic(found) : null;
  }

  getActiveAccountIdSync(): string | null {
    return this.activeId;
  }

  getActiveAccountSync(): DesktopAccount | null {
    if (!this.activeId) return null;
    const found = this.records.find((r) => r.id === this.activeId) ?? null;
    return found ? this.toPublic(found) : null;
  }

  getActiveCredentialsSync(): { account: DesktopAccount; token: string } | null {
    if (!this.activeId) return null;
    const rec = this.records.find((r) => r.id === this.activeId);
    if (!rec) return null;
    try {
      return {
        account: this.toPublic(rec),
        token: this.decryptToken(rec),
      };
    } catch {
      return null;
    }
  }

  async getCredentials(accountId?: string): Promise<{ account: DesktopAccount; token: string } | null> {
    await this.load();
    const targetId = accountId ?? this.activeId;
    if (!targetId) return null;
    const rec = this.records.find((r) => r.id === targetId);
    if (!rec) return null;
    return {
      account: this.toPublic(rec),
      token: this.decryptToken(rec),
    };
  }

  async upsertAccount(input: {
    gatewayUrl: string;
    deviceId: string;
    clientDeviceId: string;
    token: string;
    label: string;
    user?: { id: string; username: string; displayName: string; role: 'admin' | 'member' } | null;
    adminTrusted?: boolean;
    tailcatLink?: string;
    publicServer?: string;
    preferTailcat?: boolean;
    makeActive?: boolean;
  }): Promise<DesktopAccount> {
    await this.load();
    const canonicalGateway = canonicalizeGatewayUrl(input.gatewayUrl);
    const discriminator =
      (input.user?.id && input.user.id.trim()) ||
      (input.user?.username && input.user.username.trim().toLowerCase()) ||
      input.deviceId;
    const id = deriveAccountId(canonicalGateway, discriminator);
    const { tokenEncB64, encrypted } = this.encryptToken(input.token);
    const now = Date.now();
    const existingIdx = this.records.findIndex((r) => r.id === id);

    const record: StoredSecretRecord = {
      id,
      gatewayUrl: canonicalGateway,
      deviceId: input.deviceId,
      clientDeviceId: input.clientDeviceId,
      label: input.label,
      user: input.user ?? null,
      adminTrusted: input.adminTrusted,
      ...(input.tailcatLink ? { tailcatLink: input.tailcatLink } : {}),
      ...(input.publicServer ? { publicServer: input.publicServer } : {}),
      preferTailcat: input.preferTailcat ?? true,
      active: false,
      pairedAt: now,
      tokenEncB64,
      encrypted,
    };

    if (existingIdx >= 0) {
      this.records[existingIdx] = record;
    } else {
      this.records.push(record);
    }

    if (input.makeActive !== false || !this.activeId) {
      this.activeId = id;
    }
    this.syncActiveFlags();
    await this.persist();
    return this.toPublic(record);
  }

  async updateAccountTailcatLink(
    accountId: string,
    tailcatLink: string | undefined,
  ): Promise<DesktopAccount | null> {
    await this.load();
    const rec = this.records.find((r) => r.id === accountId);
    if (!rec) return null;
    const nextLink = tailcatLink?.trim() || undefined;
    if ((rec.tailcatLink || undefined) === nextLink) {
      return this.toPublic(rec);
    }
    if (nextLink) {
      rec.tailcatLink = nextLink;
    } else {
      delete rec.tailcatLink;
    }
    await this.persist();
    return this.toPublic(rec);
  }

  async switchActive(id: string): Promise<DesktopAccount> {
    await this.load();
    const rec = this.records.find((r) => r.id === id);
    if (!rec) {
      throw new Error(`Unknown account id: ${id}`);
    }
    this.activeId = id;
    this.syncActiveFlags();
    await this.persist();
    return this.toPublic(rec);
  }

  async removeAccount(id: string): Promise<DesktopAccount | null> {
    await this.load();
    const idx = this.records.findIndex((r) => r.id === id);
    if (idx < 0) return this.getActiveAccount();
    this.records.splice(idx, 1);
    if (this.activeId === id) {
      this.activeId = this.records[0]?.id ?? null;
    }
    this.syncActiveFlags();
    await this.persist();
    return this.getActiveAccount();
  }
}

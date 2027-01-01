import fs from 'node:fs';
import path from 'node:path';
import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { HostDatabase, type DeviceRow, type UserRole, type UserRow } from '../storage/db.js';
import { getEventBusForDb } from '../events/bus.js';
import { hashPassword, hashPasswordAsync, verifyPassword, verifyPasswordAsync } from './passwords.js';
import {
  AGENT_ID_RE,
  TOKEN_RE,
  newToken,
  sha256Hex,
  uuid,
} from '../util/ids.js';
import { HttpError, parseCookies } from '../util/http.js';
import { RateLimiter } from '../util/rate-limit.js';

export const ADMIN_COOKIE_NAME = 'rokbot_admin';
export const WEB_COOKIE_NAME = 'rokbot_web';
export const SETUP_TOKEN_FILE = 'setup-token';
const SETUP_TOKEN_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const SETUP_TOKEN_CANONICAL_RE = /^RBK-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/i;
const ADMIN_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MIN_PASSWORD_LEN = 8;
const PAIR_FAILURE_WINDOW_MS = 60_000;
const MAX_PAIR_FAILURE_ENTRIES = 1024;
const PAIR_FAILURE_SWEEP_INTERVAL_OPS = 64;
const PAIR_FAILURE_SWEEP_INTERVAL_MS = 60_000;
const STEP_UP_CACHE_TTL_MS = 60_000;
const MAX_STEP_UP_CACHE_ENTRIES = 256;

function generateSetupToken(): string {
  const group = (): string => {
    let out = '';
    for (let i = 0; i < 4; i++) {
      out += SETUP_TOKEN_ALPHABET[randomInt(SETUP_TOKEN_ALPHABET.length)];
    }
    return out;
  };
  return `RBK-${group()}-${group()}-${group()}`;
}

function normalizeSetupToken(raw: string): string {
  return raw.trim().toUpperCase().replace(/[\s-]+/g, '');
}

export interface AuthContext {
  user: UserRow;
  device: DeviceRow | null;
  via: 'bearer' | 'web-cookie' | 'admin-session';
  hasAdminStepUp: boolean;
}

export interface PairRequest {
  deviceName: string;
  platform: string;
  clientKind?: string;
  clientDeviceId?: string;
  bundleId?: string;
  appVersion?: string;
  pairingKey?: string;
  password?: string;
  username?: string;
  reuseDeviceId?: string;
}

export interface PairResult {
  deviceId: string;
  token: string;
  gatewayUrl: string;
  notificationUrl: string;
  platform: string;
  user: {
    id: string;
    username: string;
    displayName: string;
    role: UserRole;
  };
}

export class AuthService {
  private readonly pairFailures = new Map<string, { count: number; resetAt: number }>();
  private pairFailureOps = 0;
  private lastPairFailureSweepAtMs = 0;

  constructor(
    private readonly db: HostDatabase,
    private readonly opts: { maxDevices?: number; pairRateLimit?: number } = {},
  ) {}

  isInitialized(): boolean {
    return this.db.hasAdminUser();
  }

  getSetupTokenPath(): string {
    return path.join(this.db.dataDir, SETUP_TOKEN_FILE);
  }

  private writeSetupTokenAtomic(token: string): void {
    const target = this.getSetupTokenPath();
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.${randomInt(1_000_000)}.tmp`;
    fs.writeFileSync(tmp, `${token}\n`, { encoding: 'utf8', mode: 0o600 });
    try {
      fs.chmodSync(tmp, 0o600);
    } catch {
      // ignore chmod failures on filesystems that don't support POSIX modes
    }
    fs.renameSync(tmp, target);
    try {
      fs.chmodSync(target, 0o600);
    } catch {
      // ignore chmod failures
    }
  }

  getOrCreateSetupToken(): string {
    const target = this.getSetupTokenPath();
    try {
      if (fs.existsSync(target)) {
        const existing = fs.readFileSync(target, 'utf8').trim().toUpperCase();
        if (SETUP_TOKEN_CANONICAL_RE.test(existing)) {
          return existing;
        }
      }
    } catch {
      // fall through and regenerate
    }
    return this.regenerateSetupToken();
  }

  regenerateSetupToken(): string {
    const token = generateSetupToken();
    this.writeSetupTokenAtomic(token);
    return token;
  }

  verifySetupToken(input: string): boolean {
    if (typeof input !== 'string') return false;
    const normalizedInput = normalizeSetupToken(input);
    if (!normalizedInput) return false;
    const target = this.getSetupTokenPath();
    let storedRaw = '';
    try {
      if (!fs.existsSync(target)) return false;
      storedRaw = fs.readFileSync(target, 'utf8');
    } catch {
      return false;
    }
    const normalizedStored = normalizeSetupToken(storedRaw);
    if (!normalizedStored) return false;
    const a = Buffer.from(normalizedInput, 'utf8');
    const b = Buffer.from(normalizedStored, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
  }

  clearSetupToken(): void {
    try {
      fs.unlinkSync(this.getSetupTokenPath());
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
        throw err;
      }
    }
  }

  private revokeCredentialsAfterPasswordChange(
    userId: string,
    opts: { currentSessionId?: string; currentDeviceId?: string } = {},
  ): { clearedSessions: number; revokedDevices: number } {
    const exceptSessionHash = opts.currentSessionId ? sha256Hex(opts.currentSessionId) : null;
    const clearedSessions = this.db.deleteAdminSessionsForUser(userId, exceptSessionHash);
    const keepDeviceId = opts.currentDeviceId ?? null;
    const revokedDevices = this.db.revokeOtherDevices(userId, keepDeviceId);
    getEventBusForDb(this.db)?.disconnectOtherUserDevices(userId, keepDeviceId);
    return { clearedSessions, revokedDevices };
  }

  resetAdminPassword(
    newPassword: string,
    username?: string,
  ): { username: string; clearedSessions: number; revokedDevices: number } {
    if (!newPassword || newPassword.length < MIN_PASSWORD_LEN || newPassword.length > 128) {
      throw new HttpError(400, `password must be ${MIN_PASSWORD_LEN}..128 characters`);
    }
    const trimmedUser = typeof username === 'string' ? username.trim() : '';
    const target = trimmedUser ? this.db.getUserByUsername(trimmedUser) : this.db.getFirstAdminUser();
    if (!target) {
      throw new HttpError(404, trimmedUser ? `admin user not found: ${trimmedUser}` : 'no admin user found');
    }
    if (target.role !== 'admin') {
      throw new HttpError(400, `user is not an admin: ${target.username}`);
    }
    const now = Date.now();
    this.db.db
      .prepare('UPDATE users SET password_hash = ?, updated_at_ms = ? WHERE id = ?')
      .run(hashPassword(newPassword), now, target.id);
    const { clearedSessions, revokedDevices } = this.revokeCredentialsAfterPasswordChange(target.id);
    return { username: target.username, clearedSessions, revokedDevices };
  }

  updateAdminProfile(
    userId: string,
    patch: { displayName?: string; currentPassword?: string; newPassword?: string },
    opts: { currentSessionId?: string; currentDeviceId?: string } = {},
  ): UserRow {
    const user = this.db.getUserById(userId);
    if (!user) {
      throw new HttpError(404, `user not found: ${userId}`);
    }
    const now = Date.now();
    if (patch.newPassword !== undefined && patch.newPassword !== '') {
      const currentPw = typeof patch.currentPassword === 'string' ? patch.currentPassword : '';
      if (!currentPw || !verifyPassword(currentPw, user.passwordHash)) {
        throw new HttpError(401, 'current password is incorrect');
      }
      if (patch.newPassword.length < MIN_PASSWORD_LEN || patch.newPassword.length > 128) {
        throw new HttpError(400, `password must be ${MIN_PASSWORD_LEN}..128 characters`);
      }
      this.db.db
        .prepare('UPDATE users SET password_hash = ?, updated_at_ms = ? WHERE id = ?')
        .run(hashPassword(patch.newPassword), now, user.id);
      this.revokeCredentialsAfterPasswordChange(user.id, opts);
    }
    if (patch.displayName !== undefined) {
      const nextDisplay = patch.displayName.trim();
      if (!nextDisplay || nextDisplay.length > 80) {
        throw new HttpError(400, 'displayName must be 1..80 characters');
      }
      this.db.db
        .prepare('UPDATE users SET display_name = ?, updated_at_ms = ? WHERE id = ?')
        .run(nextDisplay, now, user.id);
    }
    return this.db.getUserById(user.id)!;
  }

  async updateAdminProfileAsync(
    userId: string,
    patch: { displayName?: string; currentPassword?: string; newPassword?: string },
    opts: { currentSessionId?: string; currentDeviceId?: string } = {},
  ): Promise<UserRow> {
    const user = this.db.getUserById(userId);
    if (!user) {
      throw new HttpError(404, `user not found: ${userId}`);
    }
    const now = Date.now();
    if (patch.newPassword !== undefined && patch.newPassword !== '') {
      const currentPw = typeof patch.currentPassword === 'string' ? patch.currentPassword : '';
      if (!currentPw || !(await verifyPasswordAsync(currentPw, user.passwordHash))) {
        throw new HttpError(401, 'current password is incorrect');
      }
      if (patch.newPassword.length < MIN_PASSWORD_LEN || patch.newPassword.length > 128) {
        throw new HttpError(400, `password must be ${MIN_PASSWORD_LEN}..128 characters`);
      }
      const nextHash = await hashPasswordAsync(patch.newPassword);
      this.db.db
        .prepare('UPDATE users SET password_hash = ?, updated_at_ms = ? WHERE id = ?')
        .run(nextHash, now, user.id);
      this.revokeCredentialsAfterPasswordChange(user.id, opts);
    }
    if (patch.displayName !== undefined) {
      const nextDisplay = patch.displayName.trim();
      if (!nextDisplay || nextDisplay.length > 80) {
        throw new HttpError(400, 'displayName must be 1..80 characters');
      }
      this.db.db
        .prepare('UPDATE users SET display_name = ?, updated_at_ms = ? WHERE id = ?')
        .run(nextDisplay, now, user.id);
    }
    return this.db.getUserById(user.id)!;
  }

  setupFirstRun(params: { username?: string; displayName?: string; password: string }): UserRow {
    if (this.isInitialized()) {
      throw new HttpError(409, 'host is already initialized');
    }
    if (!params.password || params.password.length < MIN_PASSWORD_LEN || params.password.length > 128) {
      throw new HttpError(400, `password must be ${MIN_PASSWORD_LEN}..128 characters`);
    }
    const now = Date.now();
    const username = (params.username ?? 'admin').trim() || 'admin';
    const displayName = (params.displayName ?? 'Admin').trim() || 'Admin';
    const user: UserRow = {
      id: uuid(),
      username,
      displayName,
      role: 'admin',
      passwordHash: hashPassword(params.password),
      avatarDataUrl: null,
      createdAtMs: now,
      updatedAtMs: now,
    };
    this.db.insertUser(user);
    this.ensureDefaultAgentForUser(user.id);
    this.clearSetupToken();
    return user;
  }

  validateNewUserCredentials(usernameRaw: string, password: string): { username: string } {
    const username = usernameRaw.trim();
    if (!username || username.length > 64) {
      throw new HttpError(400, 'username must be 1..64 characters');
    }
    if (!password || password.length < MIN_PASSWORD_LEN || password.length > 128) {
      throw new HttpError(400, `password must be ${MIN_PASSWORD_LEN}..128 characters`);
    }
    if (this.db.getUserByUsername(username)) {
      throw new HttpError(409, 'username already exists');
    }
    return { username };
  }

  createUserWithHash(params: {
    username: string;
    displayName?: string;
    passwordHash: string;
    role?: UserRole;
  }): UserRow {
    const username = params.username.trim();
    if (!username || username.length > 64) {
      throw new HttpError(400, 'username must be 1..64 characters');
    }
    if (!params.passwordHash) {
      throw new HttpError(400, 'passwordHash is required');
    }
    if (this.db.getUserByUsername(username)) {
      throw new HttpError(409, 'username already exists');
    }
    const now = Date.now();
    const user: UserRow = {
      id: uuid(),
      username,
      displayName: (params.displayName ?? username).trim() || username,
      role: params.role === 'admin' ? 'admin' : 'member',
      passwordHash: params.passwordHash,
      avatarDataUrl: null,
      createdAtMs: now,
      updatedAtMs: now,
    };
    this.db.insertUser(user);
    this.ensureDefaultAgentForUser(user.id);
    return user;
  }

  createUser(params: {
    username: string;
    displayName?: string;
    password: string;
    role?: UserRole;
  }): UserRow {
    const { username } = this.validateNewUserCredentials(params.username, params.password);
    return this.createUserWithHash({
      username,
      displayName: params.displayName,
      passwordHash: hashPassword(params.password),
      role: params.role,
    });
  }

  async createUserAsync(params: {
    username: string;
    displayName?: string;
    password: string;
    role?: UserRole;
  }): Promise<UserRow> {
    const { username } = this.validateNewUserCredentials(params.username, params.password);
    const passwordHash = await hashPasswordAsync(params.password);
    return this.createUserWithHash({
      username,
      displayName: params.displayName,
      passwordHash,
      role: params.role,
    });
  }

  ensureDefaultAgentForUser(userId: string): void {
    const existing = this.db.listAgentRecordsForUser(userId, 'member');
    if (existing.length > 0) return;
    const now = Date.now();
    const id = this.db.getAgentRecord('main') ? `bot-${uuid().slice(0, 8)}` : 'main';
    this.db.insertAgent({
      id,
      ownerUserId: userId,
      name: 'RokBot',
      title: 'Personal Assistant',
      description: 'RokBot personal AI assistant',
      role: 'assistant',
      avatarPath: null,
      avatarVersion: 1,
      avatarShape: 'circle',
      avatarColor: 'blue',
      isActive: id === 'main',
      isRunning: false,
      isComposingMessage: false,
      hasUnread: false,
      unreadCount: 0,
      lastViewedAtMs: now,
      lastActivityAtMs: now,
      awaitingUserResponse: null,
      activeProgress: null,
      notificationsEnabled: true,
      notifyOnUpdatesEnabled: true,
      isHiddenFromSidebar: false,
      origin: 'system',
      isGroup: false,
      voice: {},
      createdAtMs: now,
      updatedAtMs: now,
    });
  }

  private sweepExpiredPairFailures(now = Date.now()): void {
    for (const [key, rec] of this.pairFailures) {
      if (now >= rec.resetAt) {
        this.pairFailures.delete(key);
      }
    }
    this.lastPairFailureSweepAtMs = now;
  }

  private maybeSweepPairFailures(now: number): void {
    this.pairFailureOps += 1;
    if (
      this.pairFailureOps % PAIR_FAILURE_SWEEP_INTERVAL_OPS === 0 ||
      Math.abs(now - this.lastPairFailureSweepAtMs) >= PAIR_FAILURE_SWEEP_INTERVAL_MS ||
      this.pairFailures.size >= MAX_PAIR_FAILURE_ENTRIES
    ) {
      this.sweepExpiredPairFailures(now);
    }
  }

  private checkPairRateLimit(ip: string): void {
    const limit = this.opts.pairRateLimit ?? 25;
    const now = Date.now();
    this.maybeSweepPairFailures(now);
    const rec = this.pairFailures.get(ip);
    if (!rec) return;
    if (now >= rec.resetAt) {
      this.pairFailures.delete(ip);
      return;
    }
    this.pairFailures.delete(ip);
    this.pairFailures.set(ip, rec);
    if (rec.count >= limit) {
      throw new HttpError(429, 'too many pairing attempts, try again later');
    }
  }

  private recordPairFailure(ip: string): { resetAt: number } {
    const now = Date.now();
    this.maybeSweepPairFailures(now);
    const rec = this.pairFailures.get(ip);
    let next: { count: number; resetAt: number };
    if (!rec || now >= rec.resetAt) {
      next = { count: 1, resetAt: now + PAIR_FAILURE_WINDOW_MS };
    } else {
      rec.count += 1;
      next = rec;
    }
    this.pairFailures.delete(ip);
    this.pairFailures.set(ip, next);
    if (this.pairFailures.size > MAX_PAIR_FAILURE_ENTRIES) {
      this.sweepExpiredPairFailures(now);
      while (this.pairFailures.size > MAX_PAIR_FAILURE_ENTRIES) {
        const oldestKey = this.pairFailures.keys().next().value;
        if (oldestKey === undefined) break;
        this.pairFailures.delete(oldestKey);
      }
    }
    return { resetAt: next.resetAt };
  }

  private releasePairAttempt(ip: string, reservation: { resetAt: number }): void {
    const rec = this.pairFailures.get(ip);
    if (!rec || rec.resetAt !== reservation.resetAt) return;
    rec.count = Math.max(0, rec.count - 1);
    if (rec.count === 0) {
      this.pairFailures.delete(ip);
    }
  }

  pair(req: PairRequest, origin: string, remoteIp = '127.0.0.1'): PairResult {
    return this.login(req, origin, remoteIp);
  }

  private prepareLoginLookup(
    req: PairRequest,
    remoteIp: string,
  ): { user: UserRow | null; password: string; deviceName: string; reservation: { resetAt: number } } {
    this.checkPairRateLimit(remoteIp);

    if (!this.isInitialized()) {
      throw new HttpError(401, 'host not initialized');
    }

    const hasPairingKey = typeof req.pairingKey === 'string' && req.pairingKey.trim().length > 0;
    if (hasPairingKey) {
      throw new HttpError(410, 'pairing-code authentication has been removed; sign in with username and password');
    }

    const deviceName = typeof req.deviceName === 'string' ? req.deviceName.trim() : '';
    if (deviceName.length < 1 || deviceName.length > 80) {
      throw new HttpError(400, 'deviceName must be 1..80 characters');
    }

    const password = typeof req.password === 'string' ? req.password : '';
    if (!password) {
      throw new HttpError(400, 'username and password are required');
    }
    if (password.length > 128) {
      throw new HttpError(400, 'password too long');
    }

    const usernameTrimmed = typeof req.username === 'string' ? req.username.trim() : '';
    const user = usernameTrimmed.length > 0
      ? this.db.getUserByUsername(usernameTrimmed)
      : this.db.getFirstAdminUser();
    // Reserve the attempt before async password verification so concurrent bursts
    // cannot multiply guesses beyond pairRateLimit while scrypt is in flight.
    const reservation = this.recordPairFailure(remoteIp);
    return { user: user ?? null, password, deviceName, reservation };
  }

  private completeLoginForUser(user: UserRow, req: PairRequest, deviceName: string, origin: string): PairResult {
    const rawPlatform = typeof req.platform === 'string' ? req.platform.toLowerCase() : 'desktop';
    const clientKind = typeof req.clientKind === 'string' ? req.clientKind.toLowerCase() : rawPlatform;
    // Per API_CONTRACT §1.2: Android/HarmonyOS clients may send platform="desktop" with clientKind="android"/"harmonyos"
    const resolvedPlatform =
      clientKind === 'android' || clientKind === 'harmonyos'
        ? clientKind
        : ['desktop', 'android', 'ios', 'web', 'harmonyos'].includes(rawPlatform)
          ? rawPlatform
          : 'desktop';

    const clientDeviceId =
      typeof req.clientDeviceId === 'string' && req.clientDeviceId.trim().length > 0
        ? req.clientDeviceId.trim()
        : uuid();

    let existingDevice = this.db.findDeviceByInstall(resolvedPlatform, clientDeviceId, user.id);
    if (!existingDevice && resolvedPlatform === 'harmonyos') {
      const legacy = this.db.findDeviceByInstall('desktop', clientDeviceId, user.id);
      if (legacy?.clientKind === 'harmonyos') existingDevice = legacy;
    }
    if (!existingDevice && typeof req.reuseDeviceId === 'string' && req.reuseDeviceId.trim()) {
      const candidate = this.db.getDeviceById(req.reuseDeviceId.trim());
      if (candidate && candidate.userId === user.id && candidate.platform === resolvedPlatform) {
        existingDevice = candidate;
      }
    }
    const maxDevicesPerUser = this.opts.maxDevices ?? 32;
    const userDeviceCount = (
      this.db.db
        .prepare('SELECT COUNT(*) AS cnt FROM devices WHERE user_id = ? AND revoked_at_ms IS NULL')
        .get(user.id) as { cnt: number }
    ).cnt;
    if (!existingDevice && userDeviceCount >= maxDevicesPerUser) {
      throw new HttpError(409, 'device limit reached for this account');
    }

    const now = Date.now();
    const deviceId = existingDevice ? existingDevice.id : uuid();
    const token = newToken();
    const tokenHash = sha256Hex(token);

    const deviceRow: DeviceRow = {
      id: deviceId,
      userId: user.id,
      deviceName,
      platform: resolvedPlatform,
      clientKind,
      clientDeviceId,
      bundleId: typeof req.bundleId === 'string' ? req.bundleId : '',
      appVersion: typeof req.appVersion === 'string' ? req.appVersion : '',
      tokenHash,
      adminTrusted: user.role === 'admin',
      pushCapable: existingDevice?.pushCapable ?? false,
      pushConfig: existingDevice?.pushConfig ?? { provider: 'none' },
      revokedAtMs: null,
      createdAtMs: existingDevice?.createdAtMs ?? now,
      lastSeenAtMs: now,
    };

    this.db.upsertDevice(deviceRow);
    this.ensureDefaultAgentForUser(user.id);

    return {
      deviceId,
      token,
      gatewayUrl: origin,
      notificationUrl: `${origin}/notifications/events`,
      platform: resolvedPlatform,
      user: {
        id: user.id,
        username: user.username,
        displayName: user.displayName,
        role: user.role,
      },
    };
  }

  login(req: PairRequest, origin: string, remoteIp = '127.0.0.1'): PairResult {
    const { user, password, deviceName, reservation } = this.prepareLoginLookup(req, remoteIp);
    if (!user || !verifyPassword(password, user.passwordHash)) {
      throw new HttpError(401, 'invalid credentials');
    }
    this.releasePairAttempt(remoteIp, reservation);
    return this.completeLoginForUser(user, req, deviceName, origin);
  }

  async loginAsync(req: PairRequest, origin: string, remoteIp = '127.0.0.1'): Promise<PairResult> {
    const { user, password, deviceName, reservation } = this.prepareLoginLookup(req, remoteIp);
    if (!user || !(await verifyPasswordAsync(password, user.passwordHash))) {
      throw new HttpError(401, 'invalid credentials');
    }
    this.releasePairAttempt(remoteIp, reservation);
    return this.completeLoginForUser(user, req, deviceName, origin);
  }

  /* -------------------------- Request Auth Checks ------------------------- */

  private readonly stepUpLimiter = new RateLimiter();
  private readonly stepUpInFlight = new Map<string, number>();
  private readonly stepUpCacheSecret = randomBytes(32);
  private readonly stepUpCache = new Map<string, { adminHashesDigest: string; expiresAtMs: number }>();

  private releaseStepUpInFlight(keys: string[]): void {
    for (const key of keys) {
      const cur = this.stepUpInFlight.get(key) ?? 0;
      if (cur <= 1) {
        this.stepUpInFlight.delete(key);
      } else {
        this.stepUpInFlight.set(key, cur - 1);
      }
    }
  }

  private prepareStepUpCheck(
    req: IncomingMessage,
    principalKey?: string,
  ):
    | { status: 'absent' | 'blocked' }
    | { status: 'cached' }
    | {
        status: 'verify';
        pw: string;
        keys: string[];
        admins: UserRow[];
        cacheKey: string;
        adminHashesDigest: string;
      } {
    const header = req.headers['x-rokbot-admin-password'];
    const pw = Array.isArray(header) ? header[0] : header;
    if (!pw || typeof pw !== 'string') return { status: 'absent' };
    // Never trust client-controlled X-Forwarded-For for brute-force lockout buckets.
    const remoteIp = req.socket?.remoteAddress || 'unknown';
    const keys: string[] = [`stepup:ip:${remoteIp}`];
    if (principalKey) {
      keys.push(`stepup:principal:${principalKey}`);
    } else if (typeof req.headers.authorization === 'string') {
      keys.push(`stepup:auth:${sha256Hex(req.headers.authorization).slice(0, 16)}`);
    } else {
      const cookies = parseCookies(req.headers.cookie);
      const webToken = cookies[WEB_COOKIE_NAME];
      if (webToken) keys.push(`stepup:cookie:${sha256Hex(webToken).slice(0, 16)}`);
    }
    for (const key of keys) {
      const peek = this.stepUpLimiter.peek(key, 5, 15 * 60_000);
      const inFlight = this.stepUpInFlight.get(key) ?? 0;
      if (!peek.ok || inFlight >= peek.remaining) {
        this.db.recordSecurityAudit({
          eventType: 'admin_stepup_rate_limited',
          remoteIp,
          outcome: 'blocked',
        });
        return { status: 'blocked' };
      }
    }
    const admins = this.db.listUsers().filter((u) => u.role === 'admin');
    const adminHashesDigest = sha256Hex(admins.map((a) => `${a.id}:${a.passwordHash}`).join('\n'));
    const cacheKey = createHmac('sha256', this.stepUpCacheSecret).update(pw).digest('hex');
    const now = Date.now();
    const cached = this.stepUpCache.get(cacheKey);
    if (cached && cached.expiresAtMs > now && cached.adminHashesDigest === adminHashesDigest) {
      this.stepUpCache.delete(cacheKey);
      this.stepUpCache.set(cacheKey, cached);
      return { status: 'cached' };
    }
    if (cached) {
      this.stepUpCache.delete(cacheKey);
    }
    for (const key of keys) {
      this.stepUpInFlight.set(key, (this.stepUpInFlight.get(key) ?? 0) + 1);
    }
    return { status: 'verify', pw, keys, admins, cacheKey, adminHashesDigest };
  }

  private finalizeStepUpCheck(
    ok: boolean,
    keys: string[],
    cacheKey: string,
    adminHashesDigest: string,
  ): boolean {
    if (!ok) {
      for (const key of keys) {
        this.stepUpLimiter.record(key, 15 * 60_000);
      }
      return false;
    }
    const now = Date.now();
    if (this.stepUpCache.size >= MAX_STEP_UP_CACHE_ENTRIES) {
      for (const [k, entry] of this.stepUpCache) {
        if (entry.expiresAtMs <= now) this.stepUpCache.delete(k);
      }
      while (this.stepUpCache.size >= MAX_STEP_UP_CACHE_ENTRIES) {
        const oldestKey = this.stepUpCache.keys().next().value;
        if (oldestKey === undefined) break;
        this.stepUpCache.delete(oldestKey);
      }
    }
    this.stepUpCache.delete(cacheKey);
    this.stepUpCache.set(cacheKey, { adminHashesDigest, expiresAtMs: now + STEP_UP_CACHE_TTL_MS });
    return true;
  }

  hasValidAdminStepUp(req: IncomingMessage, principalKey?: string): boolean {
    const prep = this.prepareStepUpCheck(req, principalKey);
    if (prep.status !== 'verify') return prep.status === 'cached';
    try {
      const ok = prep.admins.some((a) => verifyPassword(prep.pw, a.passwordHash));
      return this.finalizeStepUpCheck(ok, prep.keys, prep.cacheKey, prep.adminHashesDigest);
    } finally {
      this.releaseStepUpInFlight(prep.keys);
    }
  }

  async hasValidAdminStepUpAsync(req: IncomingMessage, principalKey?: string): Promise<boolean> {
    const prep = this.prepareStepUpCheck(req, principalKey);
    if (prep.status !== 'verify') return prep.status === 'cached';
    try {
      let ok = false;
      for (const admin of prep.admins) {
        if (await verifyPasswordAsync(prep.pw, admin.passwordHash)) {
          ok = true;
          break;
        }
      }
      return this.finalizeStepUpCheck(ok, prep.keys, prep.cacheKey, prep.adminHashesDigest);
    } finally {
      this.releaseStepUpInFlight(prep.keys);
    }
  }

  private resolveDeviceAuthBase(req: IncomingMessage): {
    user: UserRow;
    device: DeviceRow;
    via: 'bearer' | 'web-cookie';
  } {
    const authHeader = req.headers.authorization;

    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice(7).trim();
      if (!TOKEN_RE.test(token)) {
        throw new HttpError(401, 'invalid bearer token');
      }
      const device = this.db.getDeviceByTokenHash(sha256Hex(token));
      if (!device) {
        throw new HttpError(401, 'invalid or revoked token');
      }
      const user = this.db.getUserById(device.userId);
      if (!user) {
        throw new HttpError(401, 'user not found');
      }
      if (
        user.role === 'admin' &&
        !device.adminTrusted &&
        (device.platform === 'harmonyos' || device.clientKind === 'harmonyos')
      ) {
        throw new HttpError(401, 'HarmonyOS device must sign in with username and password');
      }
      this.db.touchDevice(device.id);
      return { user, device, via: 'bearer' };
    }

    // Browser cookie auth (`rokbot_web`) + `x-rokbot-web: 1` for non-GET
    const cookies = parseCookies(req.headers.cookie);
    const webToken = cookies[WEB_COOKIE_NAME];
    if (webToken && TOKEN_RE.test(webToken)) {
      const method = (req.method ?? 'GET').toUpperCase();
      if (method !== 'GET' && method !== 'HEAD') {
        const hdr = req.headers['x-rokbot-web'];
        if (hdr !== '1') {
          throw new HttpError(403, 'missing x-rokbot-web header');
        }
      }
      const device = this.db.getDeviceByTokenHash(sha256Hex(webToken));
      if (!device) {
        throw new HttpError(401, 'invalid web session');
      }
      const user = this.db.getUserById(device.userId);
      if (!user) {
        throw new HttpError(401, 'user not found');
      }
      if (
        user.role === 'admin' &&
        !device.adminTrusted &&
        (device.platform === 'harmonyos' || device.clientKind === 'harmonyos')
      ) {
        throw new HttpError(401, 'HarmonyOS device must sign in with username and password');
      }
      this.db.touchDevice(device.id);
      return { user, device, via: 'web-cookie' };
    }

    throw new HttpError(401, 'missing authorization');
  }

  authenticateDeviceRequest(req: IncomingMessage): AuthContext {
    const base = this.resolveDeviceAuthBase(req);
    const hasAdminStepUp =
      base.user.role === 'admin' || this.hasValidAdminStepUp(req, `user:${base.user.id}`);
    return { ...base, hasAdminStepUp };
  }

  async authenticateDeviceRequestAsync(req: IncomingMessage): Promise<AuthContext> {
    const base = this.resolveDeviceAuthBase(req);
    const hasAdminStepUp =
      base.user.role === 'admin' || (await this.hasValidAdminStepUpAsync(req, `user:${base.user.id}`));
    return { ...base, hasAdminStepUp };
  }

  /* ---------------------------- Admin Sessions --------------------------- */

  private issueAdminSession(user: UserRow): { sessionId: string; user: UserRow } {
    const sessionId = newToken();
    const now = Date.now();
    this.db.db
      .prepare('INSERT INTO admin_sessions (id, user_id, expires_at_ms, created_at_ms) VALUES (?, ?, ?, ?)')
      .run(sha256Hex(sessionId), user.id, now + ADMIN_SESSION_TTL_MS, now);
    return { sessionId, user };
  }

  createAdminSession(username: string | undefined, password: string): { sessionId: string; user: UserRow } {
    const user = username ? this.db.getUserByUsername(username) : this.db.getFirstAdminUser();
    if (!user || user.role !== 'admin' || !verifyPassword(password, user.passwordHash)) {
      throw new HttpError(401, 'invalid admin credentials');
    }
    return this.issueAdminSession(user);
  }

  async createAdminSessionAsync(
    username: string | undefined,
    password: string,
  ): Promise<{ sessionId: string; user: UserRow }> {
    const user = username ? this.db.getUserByUsername(username) : this.db.getFirstAdminUser();
    if (!user || user.role !== 'admin' || !(await verifyPasswordAsync(password, user.passwordHash))) {
      throw new HttpError(401, 'invalid admin credentials');
    }
    return this.issueAdminSession(user);
  }

  authenticateAdminSession(req: IncomingMessage, requireCsrf = true): AuthContext {
    const cookies = parseCookies(req.headers.cookie);
    const sessionId = cookies[ADMIN_COOKIE_NAME];
    if (!sessionId) {
      throw new HttpError(401, 'admin session required');
    }
    const method = (req.method ?? 'GET').toUpperCase();
    if (requireCsrf && method !== 'GET' && method !== 'HEAD') {
      if (req.headers['x-rokbot-csrf'] !== '1') {
        throw new HttpError(403, 'missing x-rokbot-csrf: 1 header');
      }
    }
    const row = this.db.db
      .prepare('SELECT user_id, expires_at_ms FROM admin_sessions WHERE id = ?')
      .get(sha256Hex(sessionId)) as { user_id: string; expires_at_ms: number } | undefined;
    if (!row || row.expires_at_ms <= Date.now()) {
      throw new HttpError(401, 'admin session expired');
    }
    const user = this.db.getUserById(row.user_id);
    if (!user || user.role !== 'admin') {
      throw new HttpError(403, 'admin role required');
    }
    return { user, device: null, via: 'admin-session', hasAdminStepUp: true };
  }

  destroyAdminSession(req: IncomingMessage): void {
    const cookies = parseCookies(req.headers.cookie);
    const sessionId = cookies[ADMIN_COOKIE_NAME];
    if (!sessionId) return;
    this.db.db.prepare('DELETE FROM admin_sessions WHERE id = ?').run(sha256Hex(sessionId));
  }

  assertAgentAccess(auth: AuthContext, agentId: string) {
    if (!AGENT_ID_RE.test(agentId)) {
      throw new HttpError(400, `invalid agent id: ${agentId}`);
    }
    const rec = this.db.canUserAccessAgent(auth.user.id, auth.user.role, agentId);
    if (!rec) {
      throw new HttpError(404, 'agent not found');
    }
    return rec;
  }

  assertAdmin(auth: AuthContext): void {
    if (auth.user.role !== 'admin') {
      throw new HttpError(403, 'admin permission required');
    }
  }
}

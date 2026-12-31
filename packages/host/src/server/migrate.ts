import type { IncomingMessage, ServerResponse } from 'node:http';
import { isValidCron, type AutomationScheduler, type AutomationTriggerType } from '../kernel/scheduler.js';
import type { HostDatabase } from '../storage/db.js';
import { badRequest, HttpError, notFound, readBody, sendJson } from '../util/http.js';
import { uuid } from '../util/ids.js';
import { parseZipBuffer } from '../util/zip.js';

export const MAX_MIGRATION_PACKAGES = 20;
export const MAX_MIGRATION_UPLOAD_BYTES = 32 * 1024 * 1024;
export const MAX_MIGRATION_TOTAL_BYTES = 64 * 1024 * 1024;
export const MIGRATION_INBOX_POST_LIMIT = 10;
export const MIGRATION_INBOX_GET_LIMIT = 60;
export const MIGRATION_INBOX_RATE_WINDOW_MS = 60_000;
const MAX_INBOX_RATE_BUCKETS = 2048;

interface InboxRateBucket {
  timestamps: number[];
}

class BoundedInboxRateLimiter {
  private readonly buckets = new Map<string, InboxRateBucket>();
  private ops = 0;

  consumeOrThrow(key: string, limit: number, windowMs: number, message: string, nowMs = Date.now()): void {
    this.ops += 1;
    if (this.ops % 64 === 0 || this.buckets.size >= MAX_INBOX_RATE_BUCKETS) {
      this.pruneExpired(nowMs, windowMs);
    }
    if (!this.buckets.has(key)) {
      while (this.buckets.size >= MAX_INBOX_RATE_BUCKETS) {
        const oldestKey = this.buckets.keys().next().value;
        if (oldestKey === undefined) break;
        this.buckets.delete(oldestKey);
      }
    }

    const cutoff = nowMs - windowMs;
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { timestamps: [] };
    } else {
      // Refresh LRU insertion order on active key access.
      this.buckets.delete(key);
    }
    while (bucket.timestamps.length > 0 && bucket.timestamps[0]! <= cutoff) {
      bucket.timestamps.shift();
    }
    if (bucket.timestamps.length >= limit) {
      this.buckets.set(key, bucket);
      const oldest = bucket.timestamps[0] ?? nowMs;
      const retryAfterSec = Math.max(1, Math.ceil(Math.max(1000, windowMs - (nowMs - oldest)) / 1000));
      throw new HttpError(429, message, { 'Retry-After': String(retryAfterSec) });
    }
    bucket.timestamps.push(nowMs);
    this.buckets.set(key, bucket);
  }

  private pruneExpired(nowMs: number, windowMs: number): void {
    const cutoff = nowMs - Math.max(windowMs, MIGRATION_INBOX_RATE_WINDOW_MS);
    for (const [k, b] of this.buckets) {
      if (b.timestamps.length === 0 || b.timestamps[b.timestamps.length - 1]! <= cutoff) {
        this.buckets.delete(k);
      }
    }
  }
}

const inboxLimitersByDb = new WeakMap<HostDatabase, BoundedInboxRateLimiter>();

function getInboxLimiter(db: HostDatabase): BoundedInboxRateLimiter {
  let limiter = inboxLimitersByDb.get(db);
  if (!limiter) {
    limiter = new BoundedInboxRateLimiter();
    inboxLimitersByDb.set(db, limiter);
  }
  return limiter;
}

function getScopeJsonByteLength(db: HostDatabase, scope: string, parsedFallback: unknown): number {
  const sqlite = (db as unknown as { db?: { prepare?: (sql: string) => { get: (arg: string) => unknown } } }).db;
  if (sqlite && typeof sqlite.prepare === 'function') {
    const row = sqlite
      .prepare('SELECT LENGTH(CAST(settings_json AS BLOB)) AS bytes FROM host_settings WHERE scope = ?')
      .get(scope) as { bytes?: unknown } | undefined;
    if (row && typeof row.bytes === 'number' && Number.isFinite(row.bytes)) {
      return row.bytes;
    }
  }
  return Buffer.byteLength(JSON.stringify(parsedFallback), 'utf8');
}

/**
 * Cleanroom Migration Inbox & Package Importer.
 *
 * Handles external unauthenticated push uploads (`POST /api/migrate/inbox/:token`
 * and `GET /api/migrate/inbox/:token` status) into the owning user's
 * `migrate_packages` store, supporting raw ZIP archives (scanning `agents/`,
 * `skills/`, `USER.md`, `MEMORY.md`, `manifest.json`) as well as structured JSON
 * payloads, and selectively importing parsed bots, memories, skills, and routines.
 */

export interface ParsedMigrationBot {
  key: string;
  name: string;
  title?: string;
  description?: string;
  instructions?: string;
  memory?: string;
  messagesCount: number;
  messages: Array<{ role: string; content: string; timestampMs?: number }>;
}

export interface ParsedMigrationAutomation {
  title: string;
  prompt: string;
  cron: string;
  /** Source bot key (agents/<key> or bots[].key) this routine belongs to. */
  botKey?: string;
  timeZone?: string;
  triggerType?: AutomationTriggerType;
}

export interface ParsedMigrationPackage {
  id: string;
  tokenId: string;
  label: string;
  scope: string;
  uploadedAtMs: number;
  format: 'zip' | 'json';
  userMemory: string;
  bots: ParsedMigrationBot[];
  skills: Array<{ name: string; description: string; content: string }>;
  automations: ParsedMigrationAutomation[];
  imported: boolean;
}

export function parseMigrationPayload(rawBuf: Buffer, contentType: string, tokenId: string, scope: string, label: string): ParsedMigrationPackage {
  const pkgId = `pkg-${uuid().slice(0, 10)}`;
  const now = Date.now();
  const botsByKey = new Map<string, ParsedMigrationBot>();
  const skills: Array<{ name: string; description: string; content: string }> = [];
  const automations: ParsedMigrationAutomation[] = [];
  let userMemory = '';

  const isZip =
    contentType.includes('zip') ||
    (rawBuf.length >= 4 && rawBuf[0] === 0x50 && rawBuf[1] === 0x4b && rawBuf[2] === 0x03 && rawBuf[3] === 0x04);

  if (isZip) {
    const readZipError = (err: unknown): never => {
      if (err instanceof HttpError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      if (/limit|too large|exceeds/i.test(msg)) {
        throw new HttpError(413, msg);
      }
      throw badRequest(msg);
    };
    let entries: ReturnType<typeof parseZipBuffer>;
    try {
      entries = parseZipBuffer(rawBuf, { maxTotalUncompressedBytes: 64 * 1024 * 1024 });
    } catch (err) {
      readZipError(err);
      throw err;
    }
    for (const entry of entries) {
      const readEntryBuffer = (): Buffer => {
        try {
          return entry.readBuffer();
        } catch (err) {
          return readZipError(err);
        }
      };
      const lower = entry.name.toLowerCase();
      if (lower.endsWith('user.md') || lower === 'user_memory.md' || lower === 'memory.md') {
        const text = readEntryBuffer().toString('utf8').trim();
        if (text) userMemory = userMemory ? `${userMemory}\n\n${text}` : text;
        continue;
      }
      if (lower === 'manifest.json' || lower === 'export.json') {
        try {
          const parsed = JSON.parse(readEntryBuffer().toString('utf8')) as Record<string, unknown>;
          mergeJsonManifest(parsed, botsByKey, skills, automations, (m) => {
            if (m) userMemory = userMemory ? `${userMemory}\n\n${m}` : m;
          });
        } catch (err) {
          if (err instanceof HttpError) throw err;
          // ignore invalid json inside zip
        }
        continue;
      }
      const agentMatch = /^agents\/([^/]+)\/(.+)$/i.exec(entry.name);
      if (agentMatch) {
        const key = agentMatch[1]!;
        const rel = agentMatch[2]!.toLowerCase();
        const bot = botsByKey.get(key) ?? {
          key,
          name: key,
          messagesCount: 0,
          messages: [],
        };
        const text = readEntryBuffer().toString('utf8');
        if (rel === 'agent.json' || rel === 'bot.json') {
          try {
            const meta = JSON.parse(text) as Record<string, unknown>;
            if (typeof meta.name === 'string' && meta.name.trim()) bot.name = meta.name.trim();
            if (typeof meta.title === 'string') bot.title = meta.title;
            if (typeof meta.description === 'string') bot.description = meta.description;
            if (typeof meta.instructions === 'string') bot.instructions = meta.instructions;
          } catch {
            // ignore
          }
        } else if (rel === 'instructions.md' || rel === 'soul.md') {
          bot.instructions = text.trim();
        } else if (rel === 'memory.md') {
          bot.memory = text.trim();
        } else if (rel.endsWith('.jsonl') || rel === 'transcript.json') {
          for (const line of text.split('\n')) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try {
              const row = JSON.parse(trimmed) as Record<string, unknown>;
              if (typeof row.content === 'string') {
                bot.messages.push({
                  role: row.role === 'user' ? 'user' : 'assistant',
                  content: row.content,
                  timestampMs: typeof row.timestampMs === 'number' ? row.timestampMs : now,
                });
                bot.messagesCount += 1;
              }
            } catch {
              // skip
            }
          }
        }
        botsByKey.set(key, bot);
        continue;
      }
      const skillMatch = /^skills\/([^/]+)\.md$/i.exec(entry.name);
      if (skillMatch) {
        skills.push({
          name: skillMatch[1]!,
          description: '',
          content: readEntryBuffer().toString('utf8'),
        });
      }
    }
    return {
      id: pkgId,
      tokenId,
      label,
      scope,
      uploadedAtMs: now,
      format: 'zip',
      userMemory,
      bots: [...botsByKey.values()],
      skills,
      automations,
      imported: false,
    };
  }

  let jsonObj: Record<string, unknown>;
  try {
    jsonObj = JSON.parse(rawBuf.toString('utf8')) as Record<string, unknown>;
  } catch {
    throw badRequest('migration payload must be valid ZIP or JSON');
  }
  mergeJsonManifest(jsonObj, botsByKey, skills, automations, (m) => {
    if (m) userMemory = m;
  });
  return {
    id: pkgId,
    tokenId,
    label,
    scope,
    uploadedAtMs: now,
    format: 'json',
    userMemory,
    bots: [...botsByKey.values()],
    skills,
    automations,
    imported: false,
  };
}

function mergeJsonManifest(
  obj: Record<string, unknown>,
  botsByKey: Map<string, ParsedMigrationBot>,
  skills: Array<{ name: string; description: string; content: string }>,
  automations: ParsedMigrationAutomation[],
  onUserMemory: (m: string) => void,
): void {
  if (typeof obj.userMemory === 'string') onUserMemory(obj.userMemory);
  const rawBots = Array.isArray(obj.bots) ? obj.bots : Array.isArray(obj.agents) ? obj.agents : [];
  for (let i = 0; i < rawBots.length; i++) {
    const b = rawBots[i] as Record<string, unknown>;
    if (!b || typeof b !== 'object') continue;
    const key = String(b.id ?? b.key ?? b.name ?? `imported-${i + 1}`);
    const rawMsgs = Array.isArray(b.messages) ? b.messages : [];
    const msgs = rawMsgs
      .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === 'object' && typeof (m as Record<string, unknown>).content === 'string'))
      .map((m) => ({
        role: m.role === 'user' ? 'user' : 'assistant',
        content: String(m.content),
        timestampMs: typeof m.timestampMs === 'number' ? m.timestampMs : undefined,
      }));
    botsByKey.set(key, {
      key,
      name: typeof b.name === 'string' && b.name.trim() ? b.name.trim() : key,
      ...(typeof b.title === 'string' ? { title: b.title } : {}),
      ...(typeof b.description === 'string' ? { description: b.description } : {}),
      ...(typeof b.instructions === 'string' ? { instructions: b.instructions } : {}),
      ...(typeof b.memory === 'string' ? { memory: b.memory } : {}),
      messagesCount: msgs.length,
      messages: msgs,
    });
  }
  if (Array.isArray(obj.skills)) {
    for (const s of obj.skills as Record<string, unknown>[]) {
      if (s && typeof s.name === 'string' && typeof s.content === 'string') {
        skills.push({
          name: s.name,
          description: typeof s.description === 'string' ? s.description : '',
          content: s.content,
        });
      }
    }
  }
  if (Array.isArray(obj.automations)) {
    for (const a of obj.automations as Record<string, unknown>[]) {
      if (!a || typeof a !== 'object' || typeof a.prompt !== 'string' || !a.prompt.trim()) continue;
      const title =
        typeof a.title === 'string' && a.title.trim()
          ? a.title.trim()
          : typeof a.name === 'string' && a.name.trim()
            ? a.name.trim()
            : '';
      if (!title) continue;
      const schedule =
        a.schedule && typeof a.schedule === 'object' && !Array.isArray(a.schedule)
          ? (a.schedule as Record<string, unknown>)
          : undefined;
      const rawTrigger = typeof a.triggerType === 'string' ? a.triggerType : typeof schedule?.kind === 'string' ? schedule.kind : undefined;
      const triggerType: AutomationTriggerType =
        rawTrigger === 'webhook' || rawTrigger === 'event' || rawTrigger === 'manual' ? rawTrigger : 'cron';
      const botKeyRaw = a.ownerBotKey ?? a.botKey ?? a.agentKey ?? a.bot ?? a.agent;
      const timeZoneRaw = a.timeZone ?? a.timezone ?? schedule?.timeZone;
      automations.push({
        title,
        prompt: a.prompt,
        cron:
          triggerType !== 'cron'
            ? ''
            : typeof a.cron === 'string' && a.cron.trim()
              ? a.cron.trim()
              : typeof schedule?.cron === 'string' && schedule.cron.trim()
                ? schedule.cron.trim()
                : '0 9 * * *',
        ...(typeof botKeyRaw === 'string' && botKeyRaw.trim() ? { botKey: botKeyRaw.trim() } : {}),
        ...(typeof timeZoneRaw === 'string' && timeZoneRaw.trim() ? { timeZone: timeZoneRaw.trim() } : {}),
        triggerType,
      });
    }
  }
}

export function findMigrationTokenOwner(db: HostDatabase, tokenId: string): {
  userId: string;
  token: Record<string, unknown>;
} | null {
  if (!tokenId) return null;
  const canFilterSubstring = !/["\\\u0000-\u001f]/.test(tokenId);
  const sqlite = (db as unknown as { db?: { prepare?: (sql: string) => { all: (arg: string) => unknown[] } } }).db;
  if (sqlite && typeof sqlite.prepare === 'function') {
    const rows = sqlite
      .prepare('SELECT scope, settings_json FROM host_settings WHERE scope LIKE ?')
      .all('migrate_tokens:%') as Array<{ scope: string; settings_json: string }>;
    for (const row of rows) {
      if (typeof row.settings_json !== 'string') continue;
      if (canFilterSubstring && !row.settings_json.includes(tokenId)) continue;
      let tokens: unknown;
      try {
        tokens = JSON.parse(row.settings_json);
      } catch {
        continue;
      }
      if (!Array.isArray(tokens)) continue;
      const found = tokens.find(
        (t): t is Record<string, unknown> => Boolean(t && typeof t === 'object' && (t as Record<string, unknown>).id === tokenId),
      );
      if (found) {
        return { userId: row.scope.slice('migrate_tokens:'.length), token: found };
      }
    }
    return null;
  }

  const users = db.listUsers();
  for (const u of users) {
    const tokens = db.getJsonScope<Record<string, unknown>[]>(`migrate_tokens:${u.id}`, []);
    const found = tokens.find((t) => t.id === tokenId);
    if (found) {
      return { userId: u.id, token: found };
    }
  }
  return null;
}

export async function handlePublicMigrationInbox(
  req: IncomingMessage,
  res: ServerResponse,
  tokenId: string,
  db: HostDatabase,
): Promise<void> {
  const method = (req.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'POST') {
    throw notFound('method not allowed on migration inbox');
  }

  const ip = req.socket?.remoteAddress || 'unknown';
  const limiter = getInboxLimiter(db);
  if (method === 'GET') {
    limiter.consumeOrThrow(
      `get:ip:${ip}`,
      MIGRATION_INBOX_GET_LIMIT,
      MIGRATION_INBOX_RATE_WINDOW_MS,
      'migration inbox status rate limit exceeded',
    );
  } else {
    limiter.consumeOrThrow(
      `post:ip:${ip}`,
      MIGRATION_INBOX_POST_LIMIT,
      MIGRATION_INBOX_RATE_WINDOW_MS,
      'migration upload rate limit exceeded',
    );
    limiter.consumeOrThrow(
      `post:tok:${tokenId}`,
      MIGRATION_INBOX_POST_LIMIT,
      MIGRATION_INBOX_RATE_WINDOW_MS,
      'migration upload token rate limit exceeded',
    );
  }

  const found = findMigrationTokenOwner(db, tokenId);
  if (!found) throw notFound('migration token not found');
  const { userId, token } = found;
  if (!token.active || (typeof token.expiresAt === 'number' && token.expiresAt <= Date.now())) {
    throw notFound('migration token expired or revoked');
  }

  if (method === 'GET') {
    const packages = db.getJsonScope<ParsedMigrationPackage[]>(`migrate_packages:${userId}`, []).filter(
      (p) => p.tokenId === tokenId,
    );
    sendJson(res, 200, {
      ok: true,
      tokenId,
      label: token.label ?? 'Migration Inbox',
      scope: token.scope ?? 'single',
      uploads: packages.length,
      expiresAt: token.expiresAt ?? null,
    });
    return;
  }

  const packagesScope = `migrate_packages:${userId}`;
  const existingPackages = db.getJsonScope<ParsedMigrationPackage[]>(packagesScope, []);
  if (existingPackages.length >= MAX_MIGRATION_PACKAGES) {
    throw badRequest(`maximum stored migration packages (${MAX_MIGRATION_PACKAGES}) reached; delete old packages first`);
  }
  const existingBytes = getScopeJsonByteLength(db, packagesScope, existingPackages);
  if (existingBytes >= MAX_MIGRATION_TOTAL_BYTES) {
    throw new HttpError(413, 'migration inbox storage byte quota exceeded');
  }
  const declaredContentLength = Number(req.headers['content-length'] ?? '0');
  if (
    Number.isFinite(declaredContentLength) &&
    declaredContentLength > 0 &&
    declaredContentLength <= MAX_MIGRATION_UPLOAD_BYTES &&
    existingBytes + declaredContentLength > MAX_MIGRATION_TOTAL_BYTES
  ) {
    throw new HttpError(413, 'migration inbox storage byte quota exceeded');
  }

  const rawBuf = await readBody(req, MAX_MIGRATION_UPLOAD_BYTES);
  const ct = String(req.headers['content-type'] ?? '');
  const pkg = parseMigrationPayload(
    rawBuf,
    ct,
    tokenId,
    String(token.scope ?? 'single'),
    String(token.label ?? 'Migration Upload'),
  );
  const pkgBytes = Buffer.byteLength(JSON.stringify(pkg), 'utf8');

  // Re-read after async readBody so concurrent uploads cannot bypass count or byte quotas.
  const latestPackages = db.getJsonScope<ParsedMigrationPackage[]>(packagesScope, []);
  if (latestPackages.length >= MAX_MIGRATION_PACKAGES) {
    throw badRequest(`maximum stored migration packages (${MAX_MIGRATION_PACKAGES}) reached; delete old packages first`);
  }
  const latestBytes = getScopeJsonByteLength(db, packagesScope, latestPackages);
  if (latestBytes + pkgBytes > MAX_MIGRATION_TOTAL_BYTES) {
    throw new HttpError(413, 'migration inbox storage byte quota exceeded');
  }

  const packages = [pkg, ...latestPackages].slice(0, MAX_MIGRATION_PACKAGES);
  db.setJsonScope(packagesScope, packages);

  const tokens = db.getJsonScope<Record<string, unknown>[]>(`migrate_tokens:${userId}`, []);
  db.setJsonScope(
    `migrate_tokens:${userId}`,
    tokens.map((t) => (t.id === tokenId ? { ...t, uploads: Number(t.uploads ?? 0) + 1 } : t)),
  );

  sendJson(res, 201, {
    ok: true,
    packageId: pkg.id,
    format: pkg.format,
    botsCount: pkg.bots.length,
    skillsCount: pkg.skills.length,
    hasUserMemory: Boolean(pkg.userMemory),
  });
}

export function executeMigrationImport(
  db: HostDatabase,
  userId: string,
  pkg: ParsedMigrationPackage,
  opts: {
    mergeUserMemory?: boolean;
    selectedBotKeys?: string[];
    scheduler?: Pick<AutomationScheduler, 'createAutomation'>;
  } = {},
): {
  bots: Array<{ id: string; name: string; messagesImported: number }>;
  skillsImported: number;
  automationsImported: number;
  automations: Array<{ id: string; agentId: string; name: string; enabled: boolean }>;
  automationsSkipped: Array<{ title: string; reason: string }>;
  userMemoryUpdated: boolean;
} {
  const now = Date.now();
  const allowedKeys =
    Array.isArray(opts.selectedBotKeys) && opts.selectedBotKeys.length > 0
      ? new Set(opts.selectedBotKeys)
      : null;

  const createdBots: Array<{ id: string; name: string; messagesImported: number }> = [];
  const agentIdByBotKey = new Map<string, string>();
  for (const bot of pkg.bots) {
    if (allowedKeys && !allowedKeys.has(bot.key)) continue;
    const agentId = `mig-${uuid().slice(0, 10)}`;
    db.insertAgent({
      id: agentId,
      ownerUserId: userId,
      name: bot.name,
      title: bot.title ?? '',
      description: bot.description ?? '',
      instructions: bot.instructions ?? '',
      role: 'assistant',
      avatarPath: null,
      avatarVersion: 1,
      avatarShape: 'circle',
      avatarColor: 'blue',
      avatarStyle: 'orb',
      isActive: false,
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
      origin: 'migration',
      isGroup: false,
      voice: {},
      createdAtMs: now,
      updatedAtMs: now,
    });
    agentIdByBotKey.set(bot.key, agentId);
    if (bot.memory) {
      db.setAgentMemory(agentId, bot.memory);
    }
    let msgCount = 0;
    for (const m of bot.messages) {
      db.appendTranscriptEntry(agentId, {
        id: uuid(),
        kind: 'message',
        role: m.role === 'user' ? 'user' : 'assistant',
        content: m.content,
        timestampMs: m.timestampMs ?? now,
      });
      msgCount += 1;
    }
    createdBots.push({ id: agentId, name: bot.name, messagesImported: msgCount });
  }

  const ownerFallbackAgentId =
    createdBots[0]?.id ??
    (db.db
      .prepare('SELECT id FROM agents WHERE owner_user_id = ? ORDER BY created_at_ms ASC LIMIT 1')
      .get(userId) as { id?: string } | undefined)?.id ??
    null;
  let skillsImported = 0;
  for (const sk of pkg.skills) {
    if (!ownerFallbackAgentId) break;
    db.db
      .prepare(
        `INSERT INTO skills (id, agent_id, name, description, content, published, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(`sk-${uuid().slice(0, 10)}`, ownerFallbackAgentId, sk.name, sk.description, sk.content, now, now);
    skillsImported += 1;
  }

  // Imported routines are always created disabled: a migration package must
  // never start executing scheduled prompts on its own. The owner reviews
  // each routine in the target host and enables it explicitly.
  const automations: Array<{ id: string; agentId: string; name: string; enabled: boolean }> = [];
  const automationsSkipped: Array<{ title: string; reason: string }> = [];
  for (const auto of pkg.automations ?? []) {
    const title = auto.title?.trim() ?? '';
    const prompt = auto.prompt?.trim() ?? '';
    if (!title || !prompt) {
      automationsSkipped.push({ title: title || '(untitled)', reason: 'missing-title-or-prompt' });
      continue;
    }
    const triggerType: AutomationTriggerType =
      auto.triggerType === 'webhook' || auto.triggerType === 'event' || auto.triggerType === 'manual'
        ? auto.triggerType
        : 'cron';
    const cron = triggerType === 'cron' ? (auto.cron?.trim() ?? '') : '';
    if (triggerType === 'cron' && !isValidCron(cron)) {
      automationsSkipped.push({ title, reason: 'invalid-cron' });
      continue;
    }
    const agentId = auto.botKey ? agentIdByBotKey.get(auto.botKey) : createdBots[0]?.id;
    if (!agentId) {
      automationsSkipped.push({ title, reason: auto.botKey ? 'owner-bot-not-imported' : 'no-target-bot' });
      continue;
    }
    try {
      if (opts.scheduler) {
        const created = opts.scheduler.createAutomation(agentId, {
          name: title,
          triggerType,
          cron,
          timeZone: auto.timeZone,
          prompt,
          enabled: false,
        });
        automations.push({ id: created.id, agentId, name: title, enabled: false });
      } else {
        const id = uuid();
        db.db
          .prepare(
            `INSERT INTO automations (
               id, agent_id, name, trigger_type, cron, time_zone,
               enabled, prompt, last_run_at_ms, next_run_at_ms, last_status, webhook_id,
               created_at_ms, updated_at_ms
             ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, NULL, NULL, NULL, NULL, ?, ?)`,
          )
          .run(id, agentId, title, triggerType, cron, auto.timeZone ?? null, prompt, now, now);
        automations.push({ id, agentId, name: title, enabled: false });
      }
    } catch {
      automationsSkipped.push({ title, reason: 'create-failed' });
    }
  }

  let userMemoryUpdated = false;
  if (pkg.userMemory && opts.mergeUserMemory !== false) {
    const cur = db.getUserMemory(userId).content;
    const merged = cur.trim() ? `${cur.trim()}\n\n${pkg.userMemory}` : pkg.userMemory;
    db.setUserMemory(userId, merged);
    userMemoryUpdated = true;
  }

  // Mark package as imported
  const all = db.getJsonScope<ParsedMigrationPackage[]>(`migrate_packages:${userId}`, []);
  db.setJsonScope(
    `migrate_packages:${userId}`,
    all.map((p) => (p.id === pkg.id ? { ...p, imported: true } : p)),
  );

  return {
    bots: createdBots,
    skillsImported,
    automationsImported: automations.length,
    automations,
    automationsSkipped,
    userMemoryUpdated,
  };
}

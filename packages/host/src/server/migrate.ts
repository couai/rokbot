import type { IncomingMessage, ServerResponse } from 'node:http';
import { isValidCron, type AutomationScheduler, type AutomationTriggerType } from '../kernel/scheduler.js';
import type { HostDatabase } from '../storage/db.js';
import { badRequest, notFound, readBody, sendJson } from '../util/http.js';
import { uuid } from '../util/ids.js';
import { parseZipBuffer } from '../util/zip.js';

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
    const entries = parseZipBuffer(rawBuf, { maxTotalUncompressedBytes: 64 * 1024 * 1024 });
    for (const entry of entries) {
      const lower = entry.name.toLowerCase();
      if (lower.endsWith('user.md') || lower === 'user_memory.md' || lower === 'memory.md') {
        const text = entry.readBuffer().toString('utf8').trim();
        if (text) userMemory = userMemory ? `${userMemory}\n\n${text}` : text;
        continue;
      }
      if (lower === 'manifest.json' || lower === 'export.json') {
        try {
          const parsed = JSON.parse(entry.readBuffer().toString('utf8')) as Record<string, unknown>;
          mergeJsonManifest(parsed, botsByKey, skills, automations, (m) => {
            if (m) userMemory = userMemory ? `${userMemory}\n\n${m}` : m;
          });
        } catch {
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
        const text = entry.readBuffer().toString('utf8');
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
          content: entry.readBuffer().toString('utf8'),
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
  const found = findMigrationTokenOwner(db, tokenId);
  if (!found) throw notFound('migration token not found');
  const { userId, token } = found;
  if (!token.active || (typeof token.expiresAt === 'number' && token.expiresAt <= Date.now())) {
    throw notFound('migration token expired or revoked');
  }

  const method = (req.method ?? 'GET').toUpperCase();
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

  if (method === 'POST') {
    const rawBuf = await readBody(req, 32 * 1024 * 1024);
    const ct = String(req.headers['content-type'] ?? '');
    const pkg = parseMigrationPayload(
      rawBuf,
      ct,
      tokenId,
      String(token.scope ?? 'single'),
      String(token.label ?? 'Migration Upload'),
    );
    const packages = db.getJsonScope<ParsedMigrationPackage[]>(`migrate_packages:${userId}`, []);
    packages.unshift(pkg);
    db.setJsonScope(`migrate_packages:${userId}`, packages);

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
    return;
  }

  throw notFound('method not allowed on migration inbox');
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

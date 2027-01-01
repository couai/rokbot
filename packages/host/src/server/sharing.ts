import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuthContext, AuthService } from '../auth/service.js';
import { getEventBusForDb, type EventBus } from '../events/bus.js';
import { normalizeAvatarStyle, type HostDatabase } from '../storage/db.js';
import { badRequest, notFound, readBody, readJson, sendJson } from '../util/http.js';
import { uuid } from '../util/ids.js';
import { buildZipBuffer, parseZipBuffer, type ZipInputEntry } from '../util/zip.js';

/**
 * Cleanroom ZIP Bot/Template/Transcript Bundle Sharing Endpoints:
 * - `POST /local/share/export`: bundles an accessible bot's profile, memory,
 *   skills, and sanitized transcript into a portable ZIP archive.
 * - `POST /local/share/import`: validates a ZIP archive (with Zip-Slip guard)
 *   and imports it as a new bot owned by the authenticated user.
 */

const MAX_SHARE_IMPORT_SKILLS = 100;
const MAX_SHARE_IMPORT_SKILL_BYTES = 256 * 1024;
const MAX_SHARE_IMPORT_MESSAGES = 2000;
const MAX_SHARE_IMPORT_MESSAGE_BYTES = 256 * 1024;
const MAX_SHARE_IMPORT_MEMORY_BYTES = 1024 * 1024;

const MAX_SHARE_IMPORT_NAME_CHARS = 120;
const MAX_SHARE_IMPORT_TITLE_CHARS = 200;
const MAX_SHARE_IMPORT_DESCRIPTION_CHARS = 1000;
const MAX_SHARE_IMPORT_INSTRUCTIONS_CHARS = 32_000;

export async function handleShareRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  auth: AuthContext,
  db: HostDatabase,
  authService: AuthService,
  bus?: EventBus,
): Promise<boolean> {
  const pathname = url.pathname;
  const method = (req.method ?? 'GET').toUpperCase();

  if (pathname === '/local/share/export' && method === 'POST') {
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const agentId = String(body.agentId ?? body.id ?? '').trim();
    if (!agentId) throw badRequest('agentId is required');
    const rec = authService.assertAgentAccess(auth, agentId);
    const includeTranscript = body.includeTranscript !== false;

    const entries: ZipInputEntry[] = [
      {
        name: 'bot.json',
        data: JSON.stringify(
          {
            version: 1,
            name: rec.name,
            title: rec.title,
            description: rec.description,
            instructions: rec.instructions,
            avatarShape: rec.avatarShape,
            avatarColor: rec.avatarColor,
            avatarStyle: rec.avatarStyle,
          },
          null,
          2,
        ),
      },
      {
        name: 'memory.md',
        data: (await db.getAgentMemoryAsync(agentId)).content,
      },
    ];

    const skills = db.db
      .prepare("SELECT id, name, description, content FROM skills WHERE agent_id = ? AND status = 'active'")
      .all(agentId) as Array<{ id: string; name: string; description: string; content: string }>;
    for (const sk of skills) {
      const safeSlug = sk.name.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').slice(0, 48) || sk.id;
      entries.push({ name: `skills/${safeSlug}.md`, data: sk.content });
    }

    if (includeTranscript) {
      const tail = db.getTranscriptTail(agentId, undefined, 500).entries;
      const lines = tail
        .filter((e) => e.kind === 'message' || e.kind === 'send-message')
        .map((e) => {
          const obj = e as { role?: string; message?: { content?: string }; content?: string; timestampMs?: number };
          const role = e.kind === 'message' ? (obj.role === 'user' ? 'user' : 'assistant') : 'assistant';
          const content = e.kind === 'message' ? String(obj.content ?? '') : String(obj.message?.content ?? '');
          return JSON.stringify({ role, content, timestampMs: obj.timestampMs ?? Date.now() });
        });
      entries.push({ name: 'transcript.jsonl', data: lines.join('\n') });
    }

    const zipBuf = buildZipBuffer(entries);
    const safeFileId = rec.id.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80) || 'bot';
    const exportFileName = `${safeFileId}-bundle.zip`;
    const wantBinary = url.searchParams.get('format') === 'zip' || req.headers.accept === 'application/zip';
    if (wantBinary) {
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Length': zipBuf.length,
        'Content-Disposition': `attachment; filename="${exportFileName}"`,
      });
      res.end(zipBuf);
      return true;
    }

    sendJson(res, 200, {
      ok: true,
      agentId: rec.id,
      fileName: exportFileName,
      sizeBytes: zipBuf.length,
      zipBase64: zipBuf.toString('base64'),
    });
    return true;
  }

  if (pathname === '/local/share/import' && method === 'POST') {
    const ct = String(req.headers['content-type'] ?? '').toLowerCase();
    let zipBuf: Buffer;
    if (ct.includes('application/zip') || ct.includes('octet-stream')) {
      zipBuf = await readBody(req, 32 * 1024 * 1024);
    } else {
      const body = (await readJson(req, 42 * 1024 * 1024)) as Record<string, unknown>;
      const b64 = typeof body.zipBase64 === 'string' ? body.zipBase64 : '';
      if (!b64) throw badRequest('zipBase64 or application/zip body required');
      zipBuf = Buffer.from(b64, 'base64');
    }

    const entries = parseZipBuffer(zipBuf);
    const metaEntry = entries.find((e) => e.name === 'bot.json');
    if (!metaEntry) throw notFound('bot.json missing in bundle');
    let meta: Record<string, unknown>;
    try {
      const parsed = JSON.parse(metaEntry.readBuffer().toString('utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('invalid bot.json');
      }
      meta = parsed as Record<string, unknown>;
    } catch {
      throw badRequest('invalid bot.json in bundle');
    }

    const memEntry = entries.find((e) => e.name === 'memory.md');
    let memoryContent: string | null = null;
    if (memEntry) {
      const mem = memEntry.readBuffer().toString('utf8');
      if (Buffer.byteLength(mem, 'utf8') > MAX_SHARE_IMPORT_MEMORY_BYTES) {
        throw badRequest(`memory.md exceeds ${MAX_SHARE_IMPORT_MEMORY_BYTES} bytes`);
      }
      if (mem.trim()) memoryContent = mem;
    }

    const skillEntries = entries.filter((e) => e.name.startsWith('skills/') && e.name.endsWith('.md'));
    if (skillEntries.length > MAX_SHARE_IMPORT_SKILLS) {
      throw badRequest(`too many skills in bundle (max ${MAX_SHARE_IMPORT_SKILLS})`);
    }
    const parsedSkills: Array<{ name: string; content: string }> = [];
    for (const sk of skillEntries) {
      const content = sk.readBuffer().toString('utf8');
      if (Buffer.byteLength(content, 'utf8') > MAX_SHARE_IMPORT_SKILL_BYTES) {
        throw badRequest(`skill ${sk.name} exceeds ${MAX_SHARE_IMPORT_SKILL_BYTES} bytes`);
      }
      parsedSkills.push({
        name: sk.name.slice(7, -3) || 'Skill',
        content,
      });
    }

    const parsedMessages: Array<{ role: 'user' | 'assistant'; content: string; timestampMs?: number }> = [];
    const txEntry = entries.find((e) => e.name === 'transcript.jsonl');
    if (txEntry) {
      for (const line of txEntry.readBuffer().toString('utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const row = JSON.parse(line) as { role?: string; content?: string; timestampMs?: number };
          if (typeof row.content === 'string') {
            if (parsedMessages.length >= MAX_SHARE_IMPORT_MESSAGES) {
              throw badRequest(`too many transcript messages in bundle (max ${MAX_SHARE_IMPORT_MESSAGES})`);
            }
            if (Buffer.byteLength(row.content, 'utf8') > MAX_SHARE_IMPORT_MESSAGE_BYTES) {
              throw badRequest(`transcript message exceeds ${MAX_SHARE_IMPORT_MESSAGE_BYTES} bytes`);
            }
            parsedMessages.push({
              role: row.role === 'user' ? 'user' : 'assistant',
              content: row.content,
              timestampMs: typeof row.timestampMs === 'number' ? row.timestampMs : undefined,
            });
          }
        } catch (err) {
          if (err instanceof Error && err.name === 'HttpError') throw err;
          // ignore malformed line
        }
      }
    }

    const newId = `shr-${uuid().slice(0, 10)}`;
    const now = Date.now();
    const clampedName =
      (typeof meta.name === 'string' ? meta.name.trim().slice(0, MAX_SHARE_IMPORT_NAME_CHARS).trim() : '') ||
      'Shared Bot';
    const clampedTitle = typeof meta.title === 'string' ? meta.title.slice(0, MAX_SHARE_IMPORT_TITLE_CHARS) : '';
    const clampedDescription =
      typeof meta.description === 'string' ? meta.description.slice(0, MAX_SHARE_IMPORT_DESCRIPTION_CHARS) : '';
    const clampedInstructions =
      typeof meta.instructions === 'string' ? meta.instructions.slice(0, MAX_SHARE_IMPORT_INSTRUCTIONS_CHARS) : '';
    const runImportTx = db.db.transaction(() => {
      db.insertAgent({
        id: newId,
        ownerUserId: auth.user.id,
        name: clampedName,
        title: clampedTitle,
        description: clampedDescription,
        instructions: clampedInstructions,
        role: 'assistant',
        avatarPath: null,
        avatarVersion: 1,
        avatarShape: typeof meta.avatarShape === 'string' ? meta.avatarShape.slice(0, 40) : 'circle',
        avatarColor: typeof meta.avatarColor === 'string' ? meta.avatarColor.slice(0, 40) : 'blue',
        avatarStyle: normalizeAvatarStyle(typeof meta.avatarStyle === 'string' ? meta.avatarStyle : undefined),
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
        origin: 'share-import',
        isGroup: false,
        voice: {},
        createdAtMs: now,
        updatedAtMs: now,
      });

      const insertSkillStmt = db.db.prepare(
        'INSERT INTO skills (id, agent_id, name, description, content, published, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, 0, ?, ?)',
      );
      for (const sk of parsedSkills) {
        insertSkillStmt.run(`sk-${uuid().slice(0, 10)}`, newId, sk.name, '', sk.content, now, now);
      }

      for (const msg of parsedMessages) {
        db.appendTranscriptEntry(newId, {
          id: uuid(),
          kind: 'message',
          role: msg.role,
          content: msg.content,
          timestampMs: msg.timestampMs ?? now,
        });
      }

      if (memoryContent !== null) {
        db.setAgentMemory(newId, memoryContent);
      }
    });
    runImportTx();

    const importedRecord = db.getAgentRecord(newId);
    const eventBus = bus ?? getEventBusForDb(db);
    if (importedRecord && eventBus) {
      const summary = await db.toAgentSummaryAsync(importedRecord, false);
      eventBus.publish(
        'agent-upserted',
        { activeAgentId: newId, agent: summary },
        { ownerUserId: auth.user.id, agentId: newId },
      );
    }

    sendJson(res, 201, {
      ok: true,
      agentId: newId,
      skillsImported: parsedSkills.length,
      messagesImported: parsedMessages.length,
    });
    return true;
  }

  return false;
}

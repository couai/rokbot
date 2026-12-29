import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { mimeForFilename } from '../attachments.js';
import {
  isPlainObject,
  VALID_ID_RE,
  type LegacyAttachmentItem,
  type LegacyHostMigrationBundle,
  type LegacyTranscriptEntry,
} from './bundle.js';
import { readMemoryDir, safeReadJson, safeReadText } from './read-files.js';

function parseLegacyKvValue(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    if (/^[0-9a-f]+$/i.test(raw) && raw.length >= 2 && raw.length % 2 === 0) {
      try {
        return JSON.parse(Buffer.from(raw, 'hex').toString('utf8'));
      } catch {
        // fall through to raw string
      }
    }
    return raw;
  }
}

function isLegacyBlankDraftAgent(input: {
  agentId: string;
  isGroup: boolean;
  transcriptCount: number;
  automationsCount: number;
  attachmentsCount: number;
  assetsCount: number;
  tasksCount: number;
  voiceCallsCount: number;
  memory: string;
  instructions: string;
  hasAvatar: boolean;
  referencedAgentIds: Set<string>;
  profile: Record<string, unknown>;
  kvMeta: Record<string, unknown>;
}): boolean {
  if (input.isGroup) return false;
  if (
    input.transcriptCount > 0 ||
    input.automationsCount > 0 ||
    input.attachmentsCount > 0 ||
    input.assetsCount > 0 ||
    input.tasksCount > 0 ||
    input.voiceCallsCount > 0
  ) {
    return false;
  }
  if (input.memory.trim() || input.instructions.trim() || input.hasAvatar) return false;
  if (input.referencedAgentIds.has(input.agentId)) return false;
  const description = typeof input.profile.description === 'string' ? input.profile.description.trim() : '';
  const title = typeof input.profile.title === 'string' ? input.profile.title.trim() : '';
  if (description || title) return false;
  const namedBy = typeof input.profile.namedBy === 'string' ? input.profile.namedBy : '';
  if (namedBy === 'user') return false;
  const rawName =
    typeof input.profile.name === 'string'
      ? input.profile.name
      : typeof input.kvMeta.name === 'string'
        ? input.kvMeta.name
        : '';
  const name = rawName.trim();
  return name === '' || name === 'New Agent' || name === 'New Bot';
}

function readLegacyAgentStoreDb(
  agentDir: string,
  warnings: string[],
): { kv: Record<string, unknown>; transcriptEntries: LegacyTranscriptEntry[] } {
  const dbPath = path.join(agentDir, 'store.db');
  if (!fs.existsSync(dbPath)) return { kv: {}, transcriptEntries: [] };
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-old-agent-db-'));
  let db: Database.Database | null = null;
  try {
    fs.copyFileSync(dbPath, path.join(workDir, 'store.db'));
    for (const suffix of ['-wal', '-shm']) {
      const sidecar = dbPath + suffix;
      if (fs.existsSync(sidecar)) {
        fs.copyFileSync(sidecar, path.join(workDir, `store.db${suffix}`));
      }
    }
    db = new Database(path.join(workDir, 'store.db'));
    const kv: Record<string, unknown> = {};
    const wanted = new Set(['metadata', 'origin', 'unreadState', 'agentProfilePromptSnapshot']);
    try {
      const rows = db.prepare('SELECT key, value FROM kv').all() as Array<{ key: string; value: string }>;
      for (const row of rows) {
        if (!wanted.has(row.key)) continue;
        kv[row.key] = parseLegacyKvValue(row.value);
      }
    } catch {
      // kv table absent
    }
    const transcriptEntries: LegacyTranscriptEntry[] = [];
    try {
      const rows = db
        .prepare('SELECT seq, id, entry FROM transcript_entries ORDER BY seq ASC')
        .all() as Array<{ seq: number; id: string; entry: string }>;
      for (const row of rows) {
        try {
          const parsed = JSON.parse(row.entry) as Record<string, unknown>;
          transcriptEntries.push({
            seq: Number(row.seq),
            id: String(row.id),
            entry: parsed,
          });
        } catch {
          // skip corrupt row
        }
      }
    } catch {
      // transcript_entries table absent
    }
    return { kv, transcriptEntries };
  } catch (err) {
    warnings.push(`读取 Bot ${path.basename(agentDir)} 的 store.db 失败: ${err instanceof Error ? err.message : String(err)}`);
    return { kv: {}, transcriptEntries: [] };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

function readAgentAvatarFile(agentDir: string): { mimeType: string; base64: string } | null {
  const candidates = [
    'avatar.png',
    'avatar.webp',
    'avatar.jpg',
    'avatar.jpeg',
    path.join('assets', 'avatar.png'),
    path.join('assets', 'avatar.webp'),
    path.join('assets', 'avatar.jpg'),
    path.join('assets', 'avatar.jpeg'),
  ];
  for (const rel of candidates) {
    const full = path.join(agentDir, rel);
    try {
      if (!fs.existsSync(full)) continue;
      const lst = fs.lstatSync(full);
      if (!lst.isFile() || lst.isSymbolicLink() || lst.size <= 0 || lst.size > 5 * 1024 * 1024) continue;
      const buf = fs.readFileSync(full);
      return { mimeType: mimeForFilename(full), base64: buf.toString('base64') };
    } catch {
      // try next
    }
  }
  return null;
}

function readAgentFiles(dir: string): LegacyAttachmentItem[] {
  const files: LegacyAttachmentItem[] = [];
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return files;
  for (const name of fs.readdirSync(dir).sort()) {
    const localPath = path.join(dir, name);
    try {
      const lst = fs.lstatSync(localPath);
      if (!lst.isFile() || lst.isSymbolicLink()) continue;
      files.push({ name, sizeBytes: lst.size, mimeType: mimeForFilename(name), localPath });
    } catch {
      // Skip unreadable entries.
    }
  }
  return files;
}

export function readLegacyAgents(
  hostDataDir: string,
  bundle: LegacyHostMigrationBundle,
  ownerByAgent: ReadonlyMap<string, string>,
  hostDataSettings: unknown,
  options: { includeTranscripts: boolean; includeAttachments: boolean },
): void {
  const { includeTranscripts, includeAttachments } = options;
  const referencedAgentIds = new Set<string>();
  if (isPlainObject(hostDataSettings)) {
    if (Array.isArray(hostDataSettings.pinnedAgentIds)) {
      for (const id of hostDataSettings.pinnedAgentIds) {
        if (typeof id === 'string' && id.trim()) referencedAgentIds.add(id.trim());
      }
    }
    if (Array.isArray(hostDataSettings.sidebarSections)) {
      for (const sec of hostDataSettings.sidebarSections) {
        if (!isPlainObject(sec) || !Array.isArray(sec.agentIds)) continue;
        for (const id of sec.agentIds) {
          if (typeof id === 'string' && id.trim()) referencedAgentIds.add(id.trim());
        }
      }
    }
  }

  let skippedBlankDrafts = 0;
  const agentsRoot = path.join(hostDataDir, 'agents');
  if (fs.existsSync(agentsRoot) && fs.statSync(agentsRoot).isDirectory()) {
    for (const agentId of fs.readdirSync(agentsRoot).sort()) {
      if (!VALID_ID_RE.test(agentId)) continue;
      const agentDir = path.join(agentsRoot, agentId);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(agentDir);
      } catch {
        continue;
      }
      if (!st.isDirectory() || st.isSymbolicLink()) continue;

      const profileJson = safeReadJson(path.join(agentDir, 'profile.json'));
      const settingsJson = safeReadJson(path.join(agentDir, 'settings.json'));
      const directMem = safeReadText(path.join(agentDir, 'MEMORY.md')).trim();
      const subMem = readMemoryDir(path.join(agentDir, 'memory'));
      const memory = [directMem, subMem].filter(Boolean).join('\n\n').trim();
      const instructions =
        safeReadText(path.join(agentDir, 'instructions.md')).trim() ||
        safeReadText(path.join(agentDir, 'SOUL.md')).trim();
      const avatarImage = readAgentAvatarFile(agentDir);
      const sqliteData = includeTranscripts
        ? readLegacyAgentStoreDb(agentDir, bundle.warnings)
        : { kv: {}, transcriptEntries: [] };

      const automations: Array<Record<string, unknown>> = [];
      const autoDir = path.join(agentDir, 'automations');
      if (fs.existsSync(autoDir) && fs.statSync(autoDir).isDirectory()) {
        for (const entryName of fs.readdirSync(autoDir).sort()) {
          const entryPath = path.join(autoDir, entryName);
          let entryStat: fs.Stats;
          try {
            entryStat = fs.lstatSync(entryPath);
          } catch {
            continue;
          }
          if (entryStat.isSymbolicLink()) continue;
          if (entryStat.isFile() && entryName.endsWith('.json')) {
            const parsed = safeReadJson(entryPath);
            if (isPlainObject(parsed)) {
              automations.push({ slug: entryName.replace(/\.json$/i, ''), ...parsed });
            }
          } else if (entryStat.isDirectory()) {
            const nestedAuto = safeReadJson(path.join(entryPath, 'automation.json'));
            if (isPlainObject(nestedAuto)) {
              automations.push({ slug: entryName, ...nestedAuto });
            }
          }
        }
      }

      const attachments = includeAttachments ? readAgentFiles(path.join(agentDir, 'attachments')) : [];
      const assets = includeAttachments ? readAgentFiles(path.join(agentDir, 'assets')) : [];

      const groupJson = safeReadJson(path.join(agentDir, 'group.json'));
      const isGroup = isPlainObject(groupJson) && Array.isArray(groupJson.memberIds);
      const groupMemberIds = isGroup
        ? (groupJson.memberIds as unknown[]).map((m) => String(m).trim()).filter(Boolean)
        : undefined;

      const trackedTasksObj = safeReadJson(path.join(agentDir, 'tracked-tasks.json'));
      const tasks: Array<Record<string, unknown>> =
        isPlainObject(trackedTasksObj) && Array.isArray(trackedTasksObj.tasks)
          ? trackedTasksObj.tasks.filter(isPlainObject)
          : [];

      const voiceCalls: Array<Record<string, unknown>> = [];
      const vcDir = path.join(agentDir, 'voice-calls');
      if (fs.existsSync(vcDir) && fs.statSync(vcDir).isDirectory()) {
        for (const fname of fs.readdirSync(vcDir).filter((n) => n.endsWith('.json')).sort()) {
          const parsed = safeReadJson(path.join(vcDir, fname));
          if (isPlainObject(parsed)) voiceCalls.push(parsed);
        }
      }

      let minTs = Number.POSITIVE_INFINITY;
      let maxTs = 0;
      for (const te of sqliteData.transcriptEntries) {
        const inner = isPlainObject(te.entry) ? te.entry : te;
        const ts =
          typeof inner.timestampMs === 'number' && Number.isFinite(inner.timestampMs)
            ? inner.timestampMs
            : typeof inner.createdAtMs === 'number' && Number.isFinite(inner.createdAtMs)
              ? inner.createdAtMs
              : 0;
        if (ts > 0) {
          if (ts < minTs) minTs = ts;
          if (ts > maxTs) maxTs = ts;
        }
      }

      const kvMeta = isPlainObject(sqliteData.kv.metadata) ? sqliteData.kv.metadata : {};
      const profileObjForCheck = isPlainObject(profileJson) ? profileJson : {};
      if (
        isLegacyBlankDraftAgent({
          agentId,
          isGroup,
          transcriptCount: sqliteData.transcriptEntries.length,
          automationsCount: automations.length,
          attachmentsCount: attachments.length,
          assetsCount: assets.length,
          tasksCount: tasks.length,
          voiceCallsCount: voiceCalls.length,
          memory,
          instructions,
          hasAvatar: Boolean(avatarImage),
          referencedAgentIds,
          profile: profileObjForCheck,
          kvMeta,
        })
      ) {
        skippedBlankDrafts += 1;
        continue;
      }

      const metaCreatedMs =
        typeof kvMeta.createdAtMs === 'number' && Number.isFinite(kvMeta.createdAtMs) && kvMeta.createdAtMs > 0
          ? Math.floor(kvMeta.createdAtMs)
          : typeof kvMeta.createdAt === 'number' && Number.isFinite(kvMeta.createdAt) && kvMeta.createdAt > 0
            ? Math.floor(kvMeta.createdAt)
            : typeof kvMeta.createdAt === 'string'
              ? Date.parse(kvMeta.createdAt) || 0
              : 0;
      const unreadObj = isPlainObject(sqliteData.kv.unreadState) ? sqliteData.kv.unreadState : {};
      const unreadTs =
        typeof unreadObj.lastActivityAt === 'number' && Number.isFinite(unreadObj.lastActivityAt) && unreadObj.lastActivityAt > 0
          ? Math.floor(unreadObj.lastActivityAt)
          : typeof unreadObj.lastViewedAt === 'number' && Number.isFinite(unreadObj.lastViewedAt) && unreadObj.lastViewedAt > 0
            ? Math.floor(unreadObj.lastViewedAt)
            : 0;
      let storeMtimeMs = 0;
      if (metaCreatedMs <= 0 && unreadTs <= 0) {
        try {
          const storePath = path.join(agentDir, 'store.db');
          if (fs.existsSync(storePath)) {
            const mt = Math.floor(fs.statSync(storePath).mtimeMs);
            if (Number.isFinite(mt) && mt > 0) storeMtimeMs = mt;
          }
        } catch {
          // ignore
        }
      }
      const createdAtMs =
        Number.isFinite(minTs) && minTs > 0
          ? minTs
          : metaCreatedMs > 0
            ? metaCreatedMs
            : unreadTs > 0
              ? unreadTs
              : storeMtimeMs > 0
                ? storeMtimeMs
                : undefined;
      const lastActivityAtMs = maxTs > 0 ? maxTs : createdAtMs;

      bundle.agents.push({
        id: agentId,
        ownerUserId: ownerByAgent.get(agentId) ?? 'default',
        profile: profileObjForCheck,
        settings: isPlainObject(settingsJson) ? settingsJson : {},
        metadata: kvMeta,
        origin: typeof sqliteData.kv.origin === 'string' ? sqliteData.kv.origin : 'user',
        unreadState: sqliteData.kv.unreadState ?? null,
        instructions,
        memory,
        avatarImage,
        ...(isGroup ? { isGroup: true, groupMemberIds } : {}),
        transcriptEntries: sqliteData.transcriptEntries,
        automations,
        attachments,
        assets,
        tasks,
        voiceCalls,
        ...(createdAtMs ? { createdAtMs } : {}),
        ...(lastActivityAtMs ? { lastActivityAtMs } : {}),
      });
    }
    if (skippedBlankDrafts > 0) {
      bundle.warnings.push(`已跳过 ${skippedBlankDrafts} 个旧版空白草稿 Bot（无对话记录且未命名）`);
    }
  }
}

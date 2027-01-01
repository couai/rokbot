import type { AgentMemoryPolicy } from '@rokbot/protocol';
import type { AgentRecord, HostDatabase } from '../../storage/db.js';
import { listMemoryItemsForPrompt } from '../../storage/repos/memory-v3.js';
import { DURABLE_MEMORY_GUARD_NOTE, HybridMemoryEngine } from '../engine/memory-engine.js';
import { memoryCapabilityFor, resolvePromptMemoryContextKind } from '../engine/memory-capability.js';
import { permitsBuiltin, type AssemblePromptParams, type PromptSection } from './types.js';

const UTC_WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;

function extractDateTimeParts(
  date: Date,
  timeZone: string,
  includeTime: boolean,
): Record<string, string> {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'long',
    ...(includeTime
      ? {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          hourCycle: 'h23' as const,
        }
      : {}),
  });
  const out: Record<string, string> = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== 'literal') out[part.type] = part.value;
  }
  return out;
}

export function formatLocalDate(tsMs: number, timeZone: string): string {
  const date = new Date(tsMs);
  try {
    const p = extractDateTimeParts(date, timeZone, false);
    if (p.year && p.month && p.day && p.weekday) {
      return `${p.year}-${p.month}-${p.day} (${p.weekday})`;
    }
  } catch {
    // Fall back to UTC formatting below.
  }
  const iso = date.toISOString();
  const weekday = UTC_WEEKDAYS[date.getUTCDay()] ?? 'Sunday';
  return `${iso.slice(0, 10)} (${weekday})`;
}

export function formatLocalTimestamp(tsMs: number, timeZone: string): string {
  const date = new Date(tsMs);
  try {
    const p = extractDateTimeParts(date, timeZone, true);
    if (p.year && p.month && p.day && p.weekday && p.hour && p.minute && p.second) {
      return `${p.year}-${p.month}-${p.day} (${p.weekday}), ${p.hour}:${p.minute}:${p.second}`;
    }
  } catch {
    // Fall back to UTC formatting below.
  }
  const iso = date.toISOString();
  const weekday = UTC_WEEKDAYS[date.getUTCDay()] ?? 'Sunday';
  return `${iso.slice(0, 10)} (${weekday}), ${iso.slice(11, 19)}`;
}

/** Dynamic bot sections follow the stable prefix and precede the session and caller-supplied sections. */
export function buildRuntimeSections(
  db: HostDatabase,
  params: AssemblePromptParams,
  context: { tz: string; memoryMounts: boolean; memPolicy: AgentMemoryPolicy },
): PromptSection[] {
  const { speaker, conversation, userId } = params;
  const { tz, memoryMounts, memPolicy } = context;
  const sections: PromptSection[] = [];
  const formattedDate = formatLocalDate(Date.now(), tz);
  sections.push({
    tier: 'bot',
    key: 'timezone',
    content: `## Current date & time zone\n- Time zone: ${tz}\n- Local date: ${formattedDate}`,
  });
  if (
    params.boxMode !== 'host' &&
    !memoryMounts &&
    params.syncedAttachments &&
    params.syncedAttachments.length > 0
  ) {
    sections.push({
      tier: 'bot',
      key: 'synced_attachments',
      content: [
        '## Turn attachments synced to Box',
        ...params.syncedAttachments.map((a) => `- "${a.name}": \`${a.boxPath}\``),
      ].join('\n'),
    });
  }

  const promptMemoryCap = memoryCapabilityFor(
    resolvePromptMemoryContextKind({ role: params.role, isGroup: params.isGroup }),
  );
  if (promptMemoryCap.durable) {
    const botMem = db.getAgentMemory(speaker.id);
    const userMem = db.getUserMemory(userId);
    const memEngine = new HybridMemoryEngine(db);
    const memCfg = db.getMemoryConfigRaw();
    const useLightweightPromptList = typeof db.db?.prepare === 'function';
    const botItems = useLightweightPromptList
      ? listMemoryItemsForPrompt(db, {
          owners: [{ scope: 'agent', ownerId: speaker.id }],
          limit: 100,
        })
      : db.listMemoryItems({
          owners: [{ scope: 'agent', ownerId: speaker.id }],
          status: 'active',
          limit: 100,
        });
    const memLines: string[] = [];
    const botMemSection = memEngine.formatDurableMemoryPromptSection({
      heading: '## Memory',
      scope: 'agent',
      manualMarkdown: botMem.content.trim(),
      activeItems: botItems,
      maxChars: memCfg.agentBudgetChars,
    });
    if (botMemSection) memLines.push(botMemSection);
    if (memPolicy.sharedMemoryAccess !== 'disabled') {
      const userItems = useLightweightPromptList
        ? listMemoryItemsForPrompt(db, {
            owners: [{ scope: 'user', ownerId: userId }],
            limit: 100,
          })
        : db.listMemoryItems({
            owners: [{ scope: 'user', ownerId: userId }],
            status: 'active',
            limit: 100,
          });
      const userMemSection = memEngine.formatDurableMemoryPromptSection({
        heading: '## Shared user memory',
        scope: 'user',
        manualMarkdown: userMem.content.trim(),
        activeItems: userItems,
        maxChars: memCfg.userBudgetChars,
        ...(memPolicy.sharedMemoryAccess === 'read_only' ? { readOnlyNote: 'read-only for this Bot' } : {}),
      });
      if (userMemSection) memLines.push(userMemSection);
    }
    if (memLines.length > 0) {
      sections.push({
        tier: 'bot',
        key: 'memory',
        content: `<durable-memory-data>\n${DURABLE_MEMORY_GUARD_NOTE}\n\n${memLines.join('\n\n')}\n</durable-memory-data>`,
      });
    }
  }

  const autoRows = db.db
    .prepare(
      "SELECT id, name, trigger_type, cron, enabled FROM automations WHERE agent_id = ? AND enabled = 1 AND (trigger_type IS NULL OR trigger_type <> 'plugin') ORDER BY created_at_ms ASC",
    )
    .all(speaker.id) as Array<{ id: string; name: string; trigger_type: string; cron: string }>;
  if (autoRows.length > 0) {
    const autoLines = autoRows.map(
      (a) => `- [${a.id}] ${a.name} (${a.trigger_type}${a.cron ? `: \`${a.cron}\`` : ''})`,
    );
    sections.push({
      tier: 'bot',
      key: 'automations',
      content: `## Active routines & automations\n${autoLines.join('\n')}`,
    });
  }

  const openTasks = db
    .listAgentTasks(speaker.id)
    .filter((t) => t.status !== 'done' && t.status !== 'canceled')
    .sort(
      (a, b) =>
        Number(b.pinned) - Number(a.pinned) ||
        (a.createdAtMs ?? 0) - (b.createdAtMs ?? 0) ||
        a.id.localeCompare(b.id),
    )
    .slice(0, 20);
  if (openTasks.length > 0) {
    const taskLines = openTasks.map(
      (t) => `- [${t.key}] (${t.status}) ${t.title}${t.notes ? ` — ${t.notes.slice(0, 120)}` : ''}`,
    );
    sections.push({
      tier: 'bot',
      key: 'tasks',
      content: `## Tracked tasks\n${taskLines.join('\n')}`,
    });
  }

  const sanitizeCatalogText = (raw: string, maxLen: number): string =>
    raw.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/#{1,6}\s*/g, '').replace(/\s+/g, ' ').trim().slice(0, maxLen);

  const skillRows =
    params.skillOverride !== undefined
      ? params.skillOverride
      : (db.db
          .prepare(
            `SELECT id, name, description FROM skills
               WHERE (agent_id = ? AND status = 'active') OR (agent_id IS NULL AND published = 1 AND status = 'active')
               ORDER BY created_at_ms DESC, id ASC LIMIT 40`,
          )
          .all(speaker.id) as Array<{ id: string; name: string; description: string }>);
  if (skillRows.length > 0) {
    const skillLines = skillRows.map((s) => {
      const safeName = sanitizeCatalogText(s.name, 80);
      const safeDesc = sanitizeCatalogText(s.description, 160);
      return `- \`${s.id}\` **${safeName}**${safeDesc ? `: ${safeDesc}` : ''}`;
    });
    sections.push({
      tier: 'bot',
      key: 'skills',
      content: `## Available skills (load full steps on demand with \`load_skill\`)\n${skillLines.join('\n')}`,
    });
  }

  const canCoordinateTeammates =
    Boolean(params.isGroup) ||
    permitsBuiltin(params, 'message_agent') ||
    permitsBuiltin(params, 'ListAgents');
  const directoryEntries = canCoordinateTeammates
    ? typeof db.listAgentDirectoryEntries === 'function'
      ? db.listAgentDirectoryEntries(speaker.ownerUserId)
      : db.listAgentRecordsForUser(speaker.ownerUserId, 'member')
    : [];
  const userAgents = canCoordinateTeammates
    ? directoryEntries
        .filter((a) => !a.isGroup && a.id !== speaker.id)
        .sort((a, b) => b.createdAtMs - a.createdAtMs || a.id.localeCompare(b.id))
    : [];
  const dirLines: string[] = [];
  if (userAgents.length > 0) {
    dirLines.push(
      'Teammate bots:',
      ...userAgents.slice(0, 20).map((a) => `- ${a.name} (id: \`${a.id}\`)${a.title ? ` — ${a.title}` : ''}`),
    );
  }
  if (params.isGroup) {
    const entryById = new Map<string, { id: string; name: string }>();
    for (const entry of directoryEntries) {
      entryById.set(entry.id, entry);
    }
    const memberIds = db.getGroupMemberIds(conversation.id);
    const rosterNames = memberIds
      .map((id) => entryById.get(id) ?? db.getAgentRecord(id))
      .filter((m): m is { id: string; name: string } | AgentRecord => m !== null)
      .map((m) => `${m.name} (\`${m.id}\`)`);
    if (rosterNames.length > 0) {
      dirLines.push(`Current group chat "${conversation.name}" members: ${rosterNames.join(', ')}`);
    }
  }
  if (dirLines.length > 0) {
    sections.push({ tier: 'bot', key: 'agent_directory', content: `## Agent directory\n${dirLines.join('\n')}` });
  }
  return sections;
}

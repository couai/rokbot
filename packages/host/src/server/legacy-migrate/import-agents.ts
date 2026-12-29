import fs from 'node:fs';
import path from 'node:path';
import { isValidCron } from '../../kernel/scheduler.js';
import { uuid } from '../../util/ids.js';
import { isPlainObject, VALID_ID_RE } from './bundle.js';
import { importAgentHistory } from './import-agent-history.js';
import type { LegacyImportContext } from './import-context.js';

function parseAvatarStyle(
  v: unknown,
): 'orb' | 'chassis' | 'antenna' | 'visor' | 'pixel' | 'official' | undefined {
  if (v === 'orb' || v === 'chassis' || v === 'antenna' || v === 'visor' || v === 'pixel' || v === 'official') {
    return v;
  }
  return undefined;
}

export function importAgents(ctx: LegacyImportContext, userIdMap: ReadonlyMap<string, string>): void {
  const { deps, actorUserId, bundle, wants, selectedBots, conflictStrategy, pauseImportedAutomations, now } = ctx;
  const { restored, warnings, bumpSkip } = ctx;

  const pendingGroupMembers: Array<{ groupId: string; memberIds: string[] }> = [];
  if (wants('agents') || wants('transcripts') || wants('attachments') || wants('memories') || wants('automations')) {
    for (const ag of bundle.agents) {
      if (selectedBots && !selectedBots.has(ag.id)) continue;
      const agentId = VALID_ID_RE.test(ag.id) ? ag.id : `mig-${uuid().slice(0, 10)}`;
      const ownerUserId = userIdMap.get(ag.ownerUserId ?? 'default') ?? actorUserId;
      const prof = ag.profile ?? {};
      const meta = ag.metadata ?? {};
      const sett = ag.settings ?? {};
      const name = String(prof.name ?? meta.name ?? agentId).trim() || agentId;
      const title = String(prof.title ?? meta.title ?? '');
      const description = String(prof.description ?? meta.description ?? '');
      const instructions = ag.instructions ?? String(meta.instructions ?? '');
      const existing = deps.db.getAgentRecord(agentId);
      const agentCreatedAtMs =
        typeof ag.createdAtMs === 'number' && Number.isFinite(ag.createdAtMs) && ag.createdAtMs > 0
          ? Math.floor(ag.createdAtMs)
          : now;
      const agentLastActivityAtMs =
        typeof ag.lastActivityAtMs === 'number' && Number.isFinite(ag.lastActivityAtMs) && ag.lastActivityAtMs > 0
          ? Math.floor(ag.lastActivityAtMs)
          : agentCreatedAtMs;
      const voiceObj = isPlainObject(sett.voice)
        ? sett.voice
        : typeof sett.voiceId === 'string' && sett.voiceId.trim()
          ? { voiceId: sett.voiceId.trim() }
          : {};

      if (wants('agents')) {
        if (!existing) {
          deps.db.insertAgent(
            {
              id: agentId,
              ownerUserId,
              name,
              title,
              description,
              instructions,
              role: 'assistant',
              avatarPath: null,
              avatarVersion: 1,
              avatarShape: typeof prof.avatarShape === 'string' && prof.avatarShape ? prof.avatarShape : 'circle',
              avatarColor: typeof prof.avatarColor === 'string' && prof.avatarColor ? prof.avatarColor : 'blue',
              avatarStyle: parseAvatarStyle(prof.avatarStyle) ?? 'orb',
              isActive: false,
              isRunning: false,
              isComposingMessage: false,
              hasUnread: false,
              unreadCount: 0,
              lastViewedAtMs: agentLastActivityAtMs,
              lastActivityAtMs: agentLastActivityAtMs,
              awaitingUserResponse: null,
              activeProgress: null,
              notificationsEnabled: sett.notificationsEnabled !== false,
              notifyOnUpdatesEnabled: sett.notifyOnAgentUpdates !== false,
              isHiddenFromSidebar: Boolean(sett.hiddenFromSidebar ?? sett.isHiddenFromSidebar),
              origin: ag.origin || 'migration',
              isGroup: Boolean(ag.isGroup),
              voice: voiceObj,
              createdAtMs: agentCreatedAtMs,
              updatedAtMs: agentLastActivityAtMs,
            },
            [],
          );
          restored.agents += 1;
        } else if (conflictStrategy === 'overwrite' || conflictStrategy === 'merge') {
          deps.db.updateAgentFields(agentId, {
            name: conflictStrategy === 'overwrite' ? name : existing.name || name,
            title: conflictStrategy === 'overwrite' ? title : existing.title || title,
            description: conflictStrategy === 'overwrite' ? description : existing.description || description,
            instructions: conflictStrategy === 'overwrite' ? instructions : existing.instructions || instructions,
            ...(typeof prof.avatarShape === 'string' && prof.avatarShape ? { avatarShape: prof.avatarShape } : {}),
            ...(typeof prof.avatarColor === 'string' && prof.avatarColor ? { avatarColor: prof.avatarColor } : {}),
            ...(ag.isGroup ? { isGroup: true } : {}),
            ...(Object.keys(voiceObj).length > 0 ? { voice: voiceObj } : {}),
            ...(ag.lastActivityAtMs ? { lastActivityAtMs: agentLastActivityAtMs } : {}),
          });
          restored.agents += 1;
        } else {
          bumpSkip('agents');
        }
        if (ag.isGroup && Array.isArray(ag.groupMemberIds) && ag.groupMemberIds.length > 0) {
          pendingGroupMembers.push({ groupId: agentId, memberIds: ag.groupMemberIds });
        }
      }

      if (!deps.db.getAgentRecord(agentId)) continue;

      // Avatar bytes
      if (wants('agents') && ag.avatarImage?.base64) {
        try {
          const buf = Buffer.from(ag.avatarImage.base64, 'base64');
          if (buf.length > 0 && buf.length <= 5 * 1024 * 1024) {
            const dir = path.join(deps.db.agentsDir, agentId);
            fs.mkdirSync(dir, { recursive: true });
            const avatarPath = path.join(dir, 'avatar.png');
            fs.writeFileSync(avatarPath, buf);
            const curAg = deps.db.getAgentRecord(agentId)!;
            deps.db.updateAgentFields(agentId, { avatarPath, avatarVersion: curAg.avatarVersion + 1 });
            restored.avatars += 1;
          }
        } catch (err) {
          warnings.push(`导入 Bot ${agentId} 头像失败: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      // Agent memory
      if (wants('memories') && ag.memory?.trim()) {
        const curMem = deps.db.getAgentMemory(agentId).content;
        if (conflictStrategy === 'skip' && curMem.trim()) {
          bumpSkip('memories');
        } else {
          const next =
            conflictStrategy === 'overwrite' || !curMem.trim()
              ? ag.memory.trim()
              : curMem.includes(ag.memory.trim())
                ? curMem
                : `${curMem.trim()}\n\n${ag.memory.trim()}`;
          if (next !== curMem) {
            deps.db.setAgentMemory(agentId, next);
            restored.memories += 1;
          }
        }
      }

      importAgentHistory(ctx, { ag, agentId, ownerUserId, agentCreatedAtMs });

      // Agent automations (supports cron + webhook + manual)
      if (wants('automations') && Array.isArray(ag.automations)) {
        const existingAutos = deps.scheduler.listForAgent(agentId) as Array<{ name?: string; cron?: string; triggerType?: string }>;
        for (const auto of ag.automations) {
          const nameVal = String(auto.name ?? auto.title ?? auto.slug ?? '').trim();
          const promptVal = String(auto.prompt ?? '').trim();
          const isWebhook = isPlainObject(auto.trigger) && String(auto.trigger.type ?? '').toLowerCase() === 'webhook';
          let cronVal = isWebhook
            ? ''
            : String(
                auto.cron ??
                  (typeof auto.schedule === 'string' ? auto.schedule : '') ??
                  (isPlainObject(auto.trigger) ? auto.trigger.schedule : '') ??
                  '',
              ).trim();
          if (cronVal) {
            const everyMin = /^@every\s+(\d+)m$/i.exec(cronVal);
            const everyHr = /^@every\s+(\d+)h$/i.exec(cronVal);
            if (everyMin) {
              const n = Number(everyMin[1]);
              if (n >= 1 && n <= 59) cronVal = `*/${n} * * * *`;
            } else if (everyHr) {
              const n = Number(everyHr[1]);
              if (n >= 1 && n <= 23) cronVal = `0 */${n} * * *`;
            } else if (/^@hourly$/i.test(cronVal)) {
              cronVal = '0 * * * *';
            } else if (/^@daily$/i.test(cronVal)) {
              cronVal = '0 0 * * *';
            }
          }
          const triggerType = isWebhook ? 'webhook' : cronVal ? 'cron' : 'manual';
          if (!nameVal || !promptVal) continue;
          if (triggerType === 'cron' && !isValidCron(cronVal)) {
            warnings.push(`跳过无效 cron 表达式的定时任务 "${nameVal}": ${cronVal}`);
            continue;
          }
          if (existingAutos.some((e) => e.name === nameVal && (e.cron ?? '') === cronVal)) {
            bumpSkip('automations');
            continue;
          }
          deps.scheduler.createAutomation(agentId, {
            name: nameVal,
            triggerType,
            cron: triggerType === 'cron' ? cronVal : undefined,
            triggerPresentation:
              typeof auto.triggerPresentation === 'string' ? auto.triggerPresentation : undefined,
            prompt: promptVal,
            enabled: pauseImportedAutomations ? false : Boolean(auto.enabled ?? auto.isEnabled),
          });
          restored.automations += 1;
        }
      }
    }

    // Second pass: bind group members after all agents exist (avoids FK constraint errors)
    for (const gm of pendingGroupMembers) {
      if (!deps.db.getAgentRecord(gm.groupId)) continue;
      const validMembers = gm.memberIds.filter((mid) => Boolean(deps.db.getAgentRecord(mid)));
      if (validMembers.length > 0) {
        deps.db.setGroupMembers(gm.groupId, validMembers);
      }
    }
  }
}

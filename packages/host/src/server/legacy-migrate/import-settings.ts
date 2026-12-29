import { uuid } from '../../util/ids.js';
import { isPlainObject } from './bundle.js';
import type { LegacyImportContext } from './import-context.js';

function normalizeLegacySuggestionsSettings(raw: Record<string, unknown>): {
  enabled: boolean;
  aiEnabled: boolean;
  completionEnabled: boolean;
  learningEnabled: boolean;
  localCompletionEnabled: boolean;
  quickPhrases: Array<{ id: string; text: string }>;
  updatedAt: string;
} {
  const seen = new Set<string>();
  const quickPhrases: Array<{ id: string; text: string }> = [];
  if (Array.isArray(raw.quickPhrases)) {
    for (const item of raw.quickPhrases) {
      const rawText = typeof item === 'string' ? item : isPlainObject(item) ? item.text : undefined;
      if (typeof rawText !== 'string') continue;
      const text = rawText.replace(/\s+/g, ' ').trim();
      if (!text || text.length > 200) continue;
      const key = text.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const rawId = isPlainObject(item) && typeof item.id === 'string' ? item.id.trim() : '';
      const id = rawId && /^[A-Za-z0-9_-]{1,64}$/.test(rawId) ? rawId : `p_${uuid().slice(0, 12)}`;
      quickPhrases.push({ id, text });
      if (quickPhrases.length >= 50) break;
    }
  }
  return {
    enabled: raw.enabled !== false,
    aiEnabled: raw.aiEnabled !== false,
    completionEnabled: raw.completionEnabled !== false,
    learningEnabled: raw.learningEnabled !== false,
    localCompletionEnabled: raw.localCompletionEnabled !== false,
    quickPhrases,
    updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt.trim() ? raw.updatedAt.trim() : new Date().toISOString(),
  };
}

export function importSettings(ctx: LegacyImportContext, userIdMap: ReadonlyMap<string, string>): void {
  const { deps, actorUserId, bundle, wants, conflictStrategy, now, restored } = ctx;

  // Proactive configs
  if (wants('proactive')) {
    for (const cfg of Object.values(bundle.proactive)) {
      if (!isPlainObject(cfg)) continue;
      const agentsMap = isPlainObject(cfg.agents) ? cfg.agents : null;
      if (agentsMap) {
        for (const [aid, acfg] of Object.entries(agentsMap)) {
          if (!isPlainObject(acfg) || !deps.db.getAgentRecord(aid)) continue;
          deps.db.db
            .prepare(
              `INSERT INTO proactive_configs (agent_id, enabled, cooldown_minutes, quiet_hours_start, quiet_hours_end, time_zone, updated_at_ms)
               VALUES (?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(agent_id) DO UPDATE SET enabled = excluded.enabled, cooldown_minutes = excluded.cooldown_minutes, updated_at_ms = excluded.updated_at_ms`,
            )
            .run(
              aid,
              acfg.enabled ? 1 : 0,
              Number(acfg.cooldownMinutes ?? 60),
              typeof acfg.quietHoursStart === 'string' ? acfg.quietHoursStart : null,
              typeof acfg.quietHoursEnd === 'string' ? acfg.quietHoursEnd : null,
              typeof acfg.timeZone === 'string' ? acfg.timeZone : null,
              now,
            );
          restored.proactive += 1;
        }
      }
    }
  }

  // Settings
  if (wants('settings') && Object.keys(bundle.settings).length > 0) {
    const patch: Record<string, unknown> = {};
    const hds = isPlainObject(bundle.settings.hostDataSettings) ? bundle.settings.hostDataSettings : {};
    if (typeof hds.userTimeZone === 'string' && hds.userTimeZone.trim()) {
      patch.userTimeZone = hds.userTimeZone.trim();
    }
    if (Array.isArray(hds.pinnedAgentIds)) {
      patch.pinnedAgentIds = hds.pinnedAgentIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
    }
    if (Array.isArray(hds.sidebarSections)) {
      const normalizedSections: Array<Record<string, unknown>> = [];
      for (const sec of hds.sidebarSections) {
        if (!isPlainObject(sec)) continue;
        const secId = typeof sec.id === 'string' ? sec.id.trim() : '';
        const secAgents = Array.isArray(sec.agentIds)
          ? sec.agentIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
          : [];
        if (!secId) continue;
        if (secId === '__agents__' && secAgents.length === 0) continue;
        const rawTitle = typeof sec.title === 'string' ? sec.title : typeof sec.name === 'string' ? sec.name : '';
        const cleanTitle = rawTitle.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim();
        if (!cleanTitle) continue;
        const title = Array.from(cleanTitle).slice(0, 32).join('').trim();
        normalizedSections.push({
          id: secId,
          title,
          name: title,
          agentIds: secAgents,
          collapsed: Boolean(sec.collapsed ?? sec.isCollapsed),
        });
      }
      if (normalizedSections.length > 0) {
        patch.sidebarSections = normalizedSections;
      }
    }
    if (hds.localToolPermission === 'ask' || hds.localToolPermission === 'always' || hds.localToolPermission === 'never') {
      patch.localToolPermission = hds.localToolPermission;
    }
    if (isPlainObject(hds.localToolPermissionByMachineId)) {
      patch.localToolPermissionByMachineId = hds.localToolPermissionByMachineId;
    }
    if (typeof hds.botColorInChatEnabled === 'boolean') {
      patch.botColorInChatEnabled = hds.botColorInChatEnabled;
    }
    if (typeof hds.webauthnProxyEnabled === 'boolean') {
      patch.webauthnProxyEnabled = hds.webauthnProxyEnabled;
    }
    if (isPlainObject(hds.autoReviewInstructions)) {
      patch.autoReviewInstructions = hds.autoReviewInstructions;
    }
    if (isPlainObject(bundle.settings.notificationSettings)) patch.notifications = bundle.settings.notificationSettings;
    if (isPlainObject(bundle.settings.suggestions)) patch.suggestions = bundle.settings.suggestions;
    if (isPlainObject(bundle.settings.autoCompaction)) patch.autoCompaction = bundle.settings.autoCompaction;
    if (isPlainObject(bundle.settings.harness)) patch.harness = bundle.settings.harness;
    if (isPlainObject(bundle.settings.profile)) patch.profile = bundle.settings.profile;
    if (Object.keys(patch).length > 0) {
      deps.db.setHostSettings(actorUserId, 'admin', patch);
      restored.settings = 1;
    }
    if (isPlainObject(bundle.settings.suggestions)) {
      const normalizedSugg = normalizeLegacySuggestionsSettings(bundle.settings.suggestions);
      const isDefaultSeeded = (rawRow: { settings_json: string } | undefined): boolean => {
        if (!rawRow) return false;
        try {
          const parsed = JSON.parse(rawRow.settings_json) as Record<string, unknown>;
          const qp = Array.isArray(parsed.quickPhrases) ? (parsed.quickPhrases as Array<{ id?: unknown; text?: unknown }>) : [];
          return (
            qp.length === 2 &&
            qp[0]?.id === 'qp-1' &&
            qp[0]?.text === 'Summarize our status' &&
            qp[1]?.id === 'qp-2' &&
            qp[1]?.text === 'Run checks and report'
          );
        } catch {
          return false;
        }
      };
      const applySuggestionsScope = (scope: string, allowOverwriteSeededGlobal: boolean): void => {
        const existingRow = deps.db.db
          .prepare('SELECT settings_json FROM host_settings WHERE scope = ?')
          .get(scope) as { settings_json: string } | undefined;
        if (conflictStrategy === 'overwrite' || !existingRow) {
          deps.db.setJsonScope(scope, normalizedSugg);
          return;
        }
        if (conflictStrategy === 'skip') {
          if (allowOverwriteSeededGlobal && isDefaultSeeded(existingRow)) {
            deps.db.setJsonScope(scope, normalizedSugg);
          }
          return;
        }
        // merge: migrated quickPhrases first + existing non-default custom phrases
        let existingObj: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(existingRow.settings_json) as unknown;
          if (isPlainObject(parsed)) existingObj = parsed;
        } catch {
          existingObj = {};
        }
        const existingParsed = normalizeLegacySuggestionsSettings(existingObj);
        const existingIsDefault = isDefaultSeeded(existingRow);
        const seenTexts = new Set<string>();
        const mergedPhrases: Array<{ id: string; text: string }> = [];
        const addPhrase = (p: { id: string; text: string }) => {
          const key = p.text.toLowerCase();
          if (seenTexts.has(key) || mergedPhrases.length >= 50) return;
          seenTexts.add(key);
          mergedPhrases.push(p);
        };
        for (const p of normalizedSugg.quickPhrases) addPhrase(p);
        if (!existingIsDefault) {
          for (const p of existingParsed.quickPhrases) addPhrase(p);
        }
        deps.db.setJsonScope(scope, {
          ...normalizedSugg,
          quickPhrases: mergedPhrases,
        });
      };

      applySuggestionsScope('suggestions', true);
      const targetUserIds = new Set<string>([actorUserId]);
      for (const uid of userIdMap.values()) {
        if (uid) targetUserIds.add(uid);
      }
      for (const uid of targetUserIds) {
        applySuggestionsScope(`suggestions:${uid}`, false);
      }
      restored.settings = 1;
    }
    if (isPlainObject(bundle.settings.tenantUserSettings)) {
      for (const [oldUid, us] of Object.entries(bundle.settings.tenantUserSettings)) {
        if (!isPlainObject(us)) continue;
        const targetUid = userIdMap.get(oldUid);
        if (!targetUid || targetUid === actorUserId) continue;
        const userPatch: Record<string, unknown> = {};
        if (typeof us.userTimeZone === 'string' && us.userTimeZone.trim()) userPatch.userTimeZone = us.userTimeZone.trim();
        if (typeof us.userTimeZoneOverride === 'boolean') userPatch.userTimeZoneOverride = us.userTimeZoneOverride;
        if (Object.keys(userPatch).length > 0) {
          deps.db.setHostSettings(targetUid, 'member', userPatch);
        }
      }
    }
  }

  // Suggestion habits
  if (bundle.suggestionHabits && isPlainObject(bundle.suggestionHabits.agents)) {
    const insertHabitStmt = deps.db.db.prepare(
      `INSERT OR IGNORE INTO suggestion_habits (
         id, user_id, agent_id, normalized_key, text, tap_count, send_count, dismiss_count, last_used_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const txHabits = deps.db.db.transaction(() => {
      const agentsObj = bundle.suggestionHabits!.agents as Record<string, unknown>;
      for (const [aid, entry] of Object.entries(agentsObj)) {
        if (!isPlainObject(entry) || !isPlainObject(entry.profile)) continue;
        const frequent = Array.isArray(entry.profile.frequent) ? entry.profile.frequent : [];
        for (const f of frequent) {
          if (!isPlainObject(f)) continue;
          const text = typeof f.text === 'string' ? f.text.trim() : '';
          const key = typeof f.key === 'string' && f.key.trim() ? f.key.trim() : text.toLowerCase();
          if (!text || !key) continue;
          const count = Number(f.count ?? 1);
          const at = typeof f.at === 'number' && Number.isFinite(f.at) ? Math.floor(f.at) : now;
          const res = insertHabitStmt.run(uuid(), actorUserId, aid, key, text, 0, Math.max(0, count), 0, at);
          if (res.changes > 0) restored.suggestionHabits += 1;
        }
      }
    });
    txHabits();
  }
}

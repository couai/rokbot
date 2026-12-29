import { badRequest } from '../../util/http.js';
import { uuid } from '../../util/ids.js';
import {
  emptyBundle,
  isPlainObject,
  LEGACY_CONFIG_BACKUP_KIND,
  LEGACY_EXPORT_SCHEMA,
  type LegacyAgentEntry,
  type LegacyHostMigrationBundle,
  type LegacyMigrationSourceKind,
  type LegacyUserEntry,
} from './bundle.js';
import { normalizeModelRoutingObject } from './model-routing.js';

export function parseLegacyBundleJson(
  rawObj: Record<string, unknown>,
  sourceKind?: LegacyMigrationSourceKind,
): LegacyHostMigrationBundle {
  // Format A: rokbot-legacy-host-bundle/v1
  if (rawObj.schema === LEGACY_EXPORT_SCHEMA) {
    const bundle = emptyBundle(sourceKind ?? 'bundle-json');
    bundle.exportedAt = typeof rawObj.exportedAt === 'string' ? rawObj.exportedAt : bundle.exportedAt;
    bundle.includesCredentials = Boolean(rawObj.includesCredentials);
    bundle.modelRouting = normalizeModelRoutingObject(rawObj.modelRouting);
    if (isPlainObject(rawObj.externalServices)) {
      for (const [k, v] of Object.entries(rawObj.externalServices)) {
        if (isPlainObject(v)) bundle.externalServices[k] = v;
      }
    }
    bundle.users = Array.isArray(rawObj.users) ? (rawObj.users.filter(isPlainObject) as unknown as LegacyUserEntry[]) : [];
    if (isPlainObject(rawObj.userMemories)) {
      for (const [k, v] of Object.entries(rawObj.userMemories)) {
        if (typeof v === 'string' && v.trim()) bundle.userMemories[k] = v;
      }
    }
    bundle.agents = Array.isArray(rawObj.agents) ? (rawObj.agents.filter(isPlainObject) as unknown as LegacyAgentEntry[]) : [];
    bundle.skills = Array.isArray(rawObj.skills) ? rawObj.skills.filter(isPlainObject) : [];
    bundle.connectors = Array.isArray(rawObj.connectors) ? rawObj.connectors.filter(isPlainObject) : [];
    bundle.oauthApps = Array.isArray(rawObj.oauthApps) ? rawObj.oauthApps.filter(isPlainObject) : [];
    if (isPlainObject(rawObj.autoApprove)) {
      bundle.autoApprove = {
        mode: typeof rawObj.autoApprove.mode === 'string' ? rawObj.autoApprove.mode : 'off',
        rules: Array.isArray(rawObj.autoApprove.rules) ? rawObj.autoApprove.rules.filter(isPlainObject) : [],
      };
    }
    bundle.webhooks = Array.isArray(rawObj.webhooks) ? rawObj.webhooks.filter(isPlainObject) : [];
    if (isPlainObject(rawObj.automationWebhookCredentials)) {
      bundle.automationWebhookCredentials = rawObj.automationWebhookCredentials;
    }
    bundle.canvases = Array.isArray(rawObj.canvases) ? rawObj.canvases.filter(isPlainObject) : [];
    if (isPlainObject(rawObj.proactive)) {
      for (const [k, v] of Object.entries(rawObj.proactive)) {
        if (isPlainObject(v)) bundle.proactive[k] = v;
      }
    }
    bundle.settings = isPlainObject(rawObj.settings) ? rawObj.settings : {};
    bundle.usage = Array.isArray(rawObj.usage) ? rawObj.usage.filter(isPlainObject) : [];
    bundle.warnings = Array.isArray(rawObj.warnings) ? rawObj.warnings.map(String) : [];
    return bundle;
  }

  // Format B: rokbot-host-config-backup (redacted snapshot from old config-backup.mjs)
  if (rawObj.kind === LEGACY_CONFIG_BACKUP_KIND && isPlainObject(rawObj.sections)) {
    const secs = rawObj.sections;
    const bundle = emptyBundle('config-backup-json');
    bundle.exportedAt = typeof rawObj.exportedAt === 'string' ? rawObj.exportedAt : bundle.exportedAt;
    bundle.includesCredentials = false;
    bundle.settings = {
      ...(isPlainObject(secs.profile) ? { profile: secs.profile } : {}),
      ...(isPlainObject(secs.harness) ? { harness: secs.harness } : {}),
      ...(isPlainObject(secs.notificationSettings) ? { notificationSettings: secs.notificationSettings } : {}),
      ...(isPlainObject(secs.autoCompaction) ? { autoCompaction: secs.autoCompaction } : {}),
      ...(isPlainObject(secs.suggestions) ? { suggestions: secs.suggestions } : {}),
      ...(isPlainObject(secs.prompts) ? { prompts: secs.prompts } : {}),
    };
    if (Array.isArray(secs.skills)) {
      for (const s of secs.skills) {
        if (!isPlainObject(s)) continue;
        let content = '';
        if (Array.isArray(s.files)) {
          const md = s.files.find((f) => isPlainObject(f) && String(f.path ?? '').toLowerCase().endsWith('.md')) as
            | Record<string, unknown>
            | undefined;
          if (md && typeof md.content === 'string') {
            content = md.encoding === 'base64' ? Buffer.from(md.content, 'base64').toString('utf8') : md.content;
          }
        } else if (typeof s.content === 'string') {
          content = s.content;
        }
        bundle.skills.push({
          id: String(s.id ?? uuid().slice(0, 10)),
          name: String(s.name ?? s.id ?? 'Skill'),
          description: String(s.description ?? ''),
          content,
          enabled: s.enabled !== false,
          source: 'host',
        });
      }
    }
    if (Array.isArray(secs.connectors)) {
      bundle.connectors = secs.connectors.filter(isPlainObject);
    }
    if (Array.isArray(secs.webhooks)) {
      bundle.webhooks = secs.webhooks.filter(isPlainObject);
    }
    bundle.warnings.push('此文件为旧版脱敏配置备份（rokbot-host-config-backup），不包含模型 API Key 与聊天记录。');
    return bundle;
  }

  throw badRequest('无法识别的旧版 Host 迁移 JSON 格式');
}

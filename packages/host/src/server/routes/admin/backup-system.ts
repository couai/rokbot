import { createHash } from 'node:crypto';
import path from 'node:path';
import { validateDeclarativeHttpActions } from '../../../connectors/http-actions.js';
import { ConnectorsManager } from '../../../connectors/manager.js';
import { isValidCron } from '../../../kernel/scheduler.js';
import { readInboundWebhookHeaders, resolveInboundWebhookHeaders, type InboundWebhookHeaders } from '../../../kernel/scheduler/webhook-headers.js';
import { buildUsageReport } from '../../../storage/usage.js';
import { badRequest, readJson, sendJson } from '../../../util/http.js';
import { newToken, uuid } from '../../../util/ids.js';
import { assertSafeEndpointUrlSync } from '../../../util/ssrf.js';
import { buildLegacyMigrationPreview, importLegacyHostBundle, LEGACY_CONFIG_BACKUP_KIND, LEGACY_EXPORT_SCHEMA, parseLegacyBundleJson } from '../../legacy-migrate.js';
import { HOST_VERSION } from '../../rpc.js';
import type { AdminRouteContext } from './context.js';

const CSV_FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;
const SHELL_METACHARS_RE = /[;|&$`\r\n\0<>(){}!*?~\s]/;
const BLOCKED_STDIO_BINARIES = new Set([
  'sh',
  'bash',
  'dash',
  'zsh',
  'csh',
  'tcsh',
  'ksh',
  'fish',
  'ash',
  'cmd',
  'cmd.exe',
  'powershell',
  'powershell.exe',
  'pwsh',
  'pwsh.exe',
  'wscript',
  'cscript',
  'mshta',
  'rundll32',
  'regsvr32',
  'osascript',
  'curl',
  'wget',
  'nc',
  'ncat',
  'netcat',
  'socat',
  'telnet',
  'ftp',
  'sudo',
  'su',
  'chmod',
  'chown',
  'rm',
  'dd',
]);
const BLOCKED_STDIO_ENV_KEYS = new Set([
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'NODE_OPTIONS',
  'PYTHONSTARTUP',
  'PERL5OPT',
  'RUBYOPT',
  'BASH_ENV',
  'ENV',
  'IFS',
]);

const BACKUP_CREDENTIAL_KEY_RE = /token|secret|key|password|authorization|cookie|bearer/i;

function redactBackupValue(val: unknown, insideCredentialContainer = false): unknown {
  if (Array.isArray(val)) {
    return val.map((item) => redactBackupValue(item, insideCredentialContainer));
  }
  if (!val || typeof val !== 'object') {
    return val;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    if (BACKUP_CREDENTIAL_KEY_RE.test(k) || k.toLowerCase() === 'auth') {
      continue;
    }
    if (
      insideCredentialContainer &&
      (/auth|credential/i.test(k) ||
        (typeof v === 'string' && /^(?:Bearer|Basic)\s+/i.test(v.trim())))
    ) {
      continue;
    }
    if (k === 'headers' || k === 'env') {
      out[k] = redactBackupValue(v, true);
      continue;
    }
    out[k] = redactBackupValue(v, insideCredentialContainer);
  }
  return out;
}

function sanitizeCsvCell(val: unknown): string {
  if (val === null || val === undefined) return '""';
  if (typeof val === 'number') {
    return Number.isFinite(val) ? `"${String(val)}"` : '""';
  }
  let s = String(val);
  const trimmed = s.trimStart();
  if (s.length > 0 && (CSV_FORMULA_PREFIX_RE.test(s) || CSV_FORMULA_PREFIX_RE.test(trimmed))) {
    s = `'${s}`;
  }
  return `"${s.replace(/"/g, '""')}"`;
}

function assertSafeBackupUrl(rawUrl: string, allowLocalhost: boolean, fieldName: string): void {
  try {
    assertSafeEndpointUrlSync(rawUrl, allowLocalhost);
  } catch (err) {
    throw badRequest(`invalid ${fieldName}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function validateBackupConnectorEntry(c: unknown, allowLocalhost: boolean): void {
  if (!c || typeof c !== 'object') return;
  if (Array.isArray(c)) {
    throw badRequest('connector entry must be an object');
  }
  const obj = c as Record<string, unknown>;
  const idLabel = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : 'connector';
  if (obj.url !== undefined && obj.url !== null) {
    if (typeof obj.url !== 'string') {
      throw badRequest(`${idLabel}.url must be a string`);
    }
    if (obj.url.trim()) {
      assertSafeBackupUrl(obj.url.trim(), allowLocalhost, `${idLabel}.url`);
    }
  }
  let cfg: Record<string, unknown> | undefined;
  if (obj.config !== undefined && obj.config !== null) {
    if (typeof obj.config !== 'object' || Array.isArray(obj.config)) {
      throw badRequest(`${idLabel}.config must be a JSON object`);
    }
    cfg = obj.config as Record<string, unknown>;
  }
  for (const key of ['url', 'endpointUrl', 'mcpEndpointUrl', 'baseUrl'] as const) {
    const val = cfg?.[key];
    if (val !== undefined && val !== null) {
      if (typeof val !== 'string') {
        throw badRequest(`${idLabel}.config.${key} must be a string`);
      }
      if (val.trim()) {
        assertSafeBackupUrl(val.trim(), allowLocalhost, `${idLabel}.config.${key}`);
      }
    }
  }
  const kind = typeof obj.kind === 'string' ? obj.kind.trim().toLowerCase() : '';
  const rawCmd = cfg?.command !== undefined ? cfg.command : obj.command;
  if (kind === 'stdio' && (typeof rawCmd !== 'string' || !rawCmd.trim())) {
    throw badRequest(`${idLabel}: stdio connector requires a non-empty command`);
  }
  if (rawCmd !== undefined && rawCmd !== null) {
    if (typeof rawCmd !== 'string' || !rawCmd.trim()) {
      throw badRequest(`${idLabel}: stdio command must be a non-empty string`);
    }
    const cmd = rawCmd.trim();
    if (SHELL_METACHARS_RE.test(cmd) || cmd.split(/[/\\]+/).includes('..')) {
      throw badRequest(`${idLabel}: unsafe stdio command "${cmd}"`);
    }
    const baseName = path.basename(cmd).toLowerCase();
    if (BLOCKED_STDIO_BINARIES.has(baseName)) {
      throw badRequest(`${idLabel}: disallowed stdio command "${baseName}"`);
    }
  }
  if (cfg?.args !== undefined) {
    if (!Array.isArray(cfg.args) || cfg.args.some((a) => typeof a !== 'string' || a.includes('\0'))) {
      throw badRequest(`${idLabel}.config.args must be an array of strings without null bytes`);
    }
  }
  if (cfg?.cwd !== undefined && cfg.cwd !== null) {
    if (typeof cfg.cwd !== 'string' || cfg.cwd.includes('\0') || cfg.cwd.split(/[/\\]+/).includes('..')) {
      throw badRequest(`${idLabel}.config.cwd is invalid`);
    }
  }
  if (cfg?.env !== undefined && cfg.env !== null) {
    if (typeof cfg.env !== 'object' || Array.isArray(cfg.env)) {
      throw badRequest(`${idLabel}.config.env must be a plain object`);
    }
    for (const [k, v] of Object.entries(cfg.env as Record<string, unknown>)) {
      if (typeof v !== 'string' || v.includes('\0')) {
        throw badRequest(`${idLabel}.config.env.${k} must be a string without null bytes`);
      }
      if (BLOCKED_STDIO_ENV_KEYS.has(k.trim().toUpperCase())) {
        throw badRequest(`${idLabel}.config.env.${k} is not allowed`);
      }
    }
  }
  if (cfg?.httpActions !== undefined) {
    const actions = validateDeclarativeHttpActions(cfg.httpActions, { fieldPrefix: `${idLabel}.httpActions` });
    for (const [actName, act] of Object.entries(actions)) {
      if (/^https?:\/\//i.test(act.urlTemplate)) {
        assertSafeBackupUrl(act.urlTemplate, allowLocalhost, `${idLabel}.httpActions.${actName}.urlTemplate`);
      }
    }
  }
}

export async function handleAdminBackupRoutes(ctx: AdminRouteContext): Promise<boolean> {
  const { req, res, url, method, sub, auth, deps } = ctx;

  if (sub === '/backup/export' && (method === 'GET' || method === 'POST')) {
    let includeCreds =
      url.searchParams.get('includeCredentials') === '1' ||
      url.searchParams.get('includeCredentials') === 'true';
    if (method === 'POST') {
      const body = (await readJson(req, 32 * 1024).catch(() => ({}))) as Record<string, unknown>;
      if (typeof body.includeCredentials === 'boolean') {
        includeCreds = body.includeCredentials;
      }
    }

    const agentRecords = deps.db.listAllAgentRecords();
    const agents = agentRecords.map((a) => ({
      id: a.id,
      name: a.name,
      title: a.title,
      description: a.description,
      role: a.role,
      avatarShape: a.avatarShape,
      avatarColor: a.avatarColor,
      avatarStyle: a.avatarStyle ?? 'orb',
      isGroup: a.isGroup,
      notificationsEnabled: a.notificationsEnabled,
      notifyOnUpdatesEnabled: a.notifyOnUpdatesEnabled,
      isHiddenFromSidebar: a.isHiddenFromSidebar,
      voice: a.voice ?? {},
    }));
    const rawSettings = deps.db.getHostSettings(auth.user.id) as Record<string, unknown>;
    const settings = includeCreds
      ? rawSettings
      : (redactBackupValue(rawSettings) as Record<string, unknown>);
    const modelRouting = includeCreds
      ? deps.db.getModelConfigRow().config
      : deps.router.getPublicResponse(true).config;
    const connectors = deps.connectors.listInstalled().map((c) => ({
      id: c.id,
      catalogId: c.catalogId,
      name: c.name,
      kind: c.kind,
      category: c.category,
      url: c.url,
      enabled: c.enabled,
      disabledTools: c.disabledTools,
      config: includeCreds
        ? c.config
        : (redactBackupValue(c.config ?? {}) as Record<string, unknown>),
    }));
    const skills = deps.db.db
      .prepare('SELECT id, agent_id, name, description, content, published FROM skills')
      .all() as Record<string, unknown>[];
    const automations = deps.scheduler.listAll() as Record<string, unknown>[];
    const autoApproveRules = deps.connectors.listAutoApproveRules();
    const webhookRows = deps.db.db
      .prepare(`SELECT id, agent_id, automation_id, name, target_url, secret, enabled, created_at_ms,
        inbound_token_header, inbound_signature_header FROM webhooks ORDER BY created_at_ms DESC`)
      .all() as Record<string, unknown>[];
    const webhooks = webhookRows.map((w) => ({
      id: String(w.id),
      agentId: w.agent_id ? String(w.agent_id) : null,
      automationId: w.automation_id ? String(w.automation_id) : null,
      name: String(w.name),
      targetUrl: String(w.target_url ?? ''),
      enabled: Boolean(w.enabled),
      ...readInboundWebhookHeaders(w),
      createdAtMs: Number(w.created_at_ms),
      ...(includeCreds && typeof w.secret === 'string' ? { secret: w.secret } : {}),
    }));
    const botToolPermissions: Record<string, unknown> = {};
    for (const a of agentRecords) {
      botToolPermissions[a.id] = deps.connectors.getBotToolPermissions(a.id);
    }

    const sections = {
      agents,
      settings,
      modelRouting,
      connectors,
      skills,
      automations,
      autoApproveRules,
      webhooks,
      botToolPermissions,
    };
    const checksumSha256 = createHash('sha256').update(JSON.stringify(sections)).digest('hex');
    sendJson(res, 200, {
      version: 1,
      exportedAt: new Date().toISOString(),
      hostVersion: HOST_VERSION,
      agentsCount: agents.length,
      includesCredentials: includeCreds,
      credentialsPolicy: includeCreds ? 'included-explicit' : 'redacted',
      sections,
      checksumSha256,
    });
    return true;
  }

  if (sub === '/backup/summary' && method === 'GET') {
    const agentRecords = deps.db.listAllAgentRecords();
    const skillsCnt = (deps.db.db.prepare('SELECT COUNT(*) AS c FROM skills').get() as { c: number }).c;
    const webhooksCnt = (deps.db.db.prepare('SELECT COUNT(*) AS c FROM webhooks').get() as { c: number }).c;
    sendJson(res, 200, {
      ok: true,
      counts: {
        agents: agentRecords.length,
        connectors: deps.connectors.listInstalled().length,
        skills: skillsCnt,
        automations: deps.scheduler.listAll().length,
        autoApproveRules: deps.connectors.listAutoApproveRules().length,
        webhooks: webhooksCnt,
        users: deps.db.countUsers(),
      },
    });
    return true;
  }

  if (sub === '/usage/export.csv' && method === 'GET') {
    const tz = url.searchParams.get('timeZone') || 'UTC';
    const range = url.searchParams.get('range') || '30d';
    const filters: Record<string, string> = {};
    const agentParam = url.searchParams.get('agentId') ?? url.searchParams.get('agent');
    const modelParam = url.searchParams.get('model');
    const providerParam = url.searchParams.get('providerId') ?? url.searchParams.get('provider');
    const kindParam = url.searchParams.get('kind');
    const roleParam = url.searchParams.get('role');
    const subagentIdParam = url.searchParams.get('subagentId');
    const statusParam = url.searchParams.get('status');
    if (agentParam) filters.agent = agentParam;
    if (modelParam) filters.model = modelParam;
    if (providerParam) filters.provider = providerParam;
    if (kindParam) filters.kind = kindParam;
    if (roleParam) filters.role = roleParam;
    if (subagentIdParam) filters.subagentId = subagentIdParam;
    if (statusParam) filters.status = statusParam;
    const report = buildUsageReport(deps.db, auth.user.id, 'admin', {
      timeZone: tz,
      range,
      from: url.searchParams.get('from') ?? undefined,
      to: url.searchParams.get('to') ?? undefined,
      scope: 'all',
      filters,
      offset: 0,
      limit: 5000,
    });
    const lines = ['id,agentId,providerId,profileId,model,kind,role,subagentId,input,output,cached,reasoning,durationMs,status,createdAtMs,ttftMs,generationMs,cacheHitRate,outputTokensPerSec'];
    for (const r of report.items) {
      lines.push(
        [
          r.id,
          r.agentId,
          r.providerId,
          r.profileId,
          r.model,
          r.kind,
          r.role,
          r.subagentId ?? '',
          r.input,
          r.output,
          r.cached,
          r.reasoning,
          r.durationMs ?? '',
          r.status,
          r.createdAtMs,
          r.ttftMs ?? '',
          r.generationMs ?? '',
          r.cacheHitRate ?? '',
          r.outputTokensPerSec ?? '',
        ]
          .map(sanitizeCsvCell)
          .join(','),
      );
    }
    const csv = lines.join('\n');
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="usage-admin-export.csv"',
    });
    res.end(csv);
    return true;
  }

  if ((sub === '/backup/preview' || sub === '/backup/restore' || sub === '/backup/import') && method === 'POST') {
    const body = (await readJson(req, 32 * 1024 * 1024)) as Record<string, unknown>;
    // Auto-detect legacy Host formats (rokbot-legacy-host-bundle/v1 or rokbot-host-config-backup)
    if (body.schema === LEGACY_EXPORT_SCHEMA || body.kind === LEGACY_CONFIG_BACKUP_KIND) {
      const legacyBundle = parseLegacyBundleJson(body);
      if (sub === '/backup/preview') {
        const preview = buildLegacyMigrationPreview('inline-backup', legacyBundle);
        sendJson(res, 200, { ok: true, valid: true, legacyFormat: true, preview, summary: preview.counts });
        return true;
      }
      const resLegacy = importLegacyHostBundle(deps, auth.user.id, legacyBundle, {
        selectedSections: Array.isArray(body.selectedSections) ? body.selectedSections.map(String) : undefined,
        conflictStrategy:
          body.conflictStrategy === 'overwrite' || body.conflictStrategy === 'skip'
            ? body.conflictStrategy
            : 'merge',
        apiKeyOverrides:
          body.apiKeyOverrides && typeof body.apiKeyOverrides === 'object' && !Array.isArray(body.apiKeyOverrides)
            ? (body.apiKeyOverrides as Record<string, string>)
            : undefined,
        pauseImportedAutomations: body.pauseImportedAutomations !== false,
      });
      sendJson(res, 200, { legacyFormat: true, ...resLegacy });
      return true;
    }
    const rawSections = (body.sections && typeof body.sections === 'object' ? body.sections : body) as Record<string, unknown>;
    if (sub !== '/backup/import' && typeof body.checksumSha256 === 'string' && body.checksumSha256.trim()) {
      const actual = createHash('sha256').update(JSON.stringify(rawSections)).digest('hex');
      if (actual !== body.checksumSha256.trim()) {
        throw badRequest('backup checksumSha256 mismatch');
      }
    }
    const onlySections = Array.isArray(body.selectedSections)
      ? new Set(body.selectedSections.map(String))
      : null;
    const sectionSummary = {
      settings: Boolean(rawSections.settings && (!onlySections || onlySections.has('settings'))),
      modelRouting: Boolean(rawSections.modelRouting && (!onlySections || onlySections.has('modelRouting'))),
      agents: !onlySections || onlySections.has('agents') ? (Array.isArray(rawSections.agents) ? rawSections.agents.length : 0) : 0,
      connectors: !onlySections || onlySections.has('connectors') ? (Array.isArray(rawSections.connectors) ? rawSections.connectors.length : 0) : 0,
      skills: !onlySections || onlySections.has('skills') ? (Array.isArray(rawSections.skills) ? rawSections.skills.length : 0) : 0,
      automations: !onlySections || onlySections.has('automations') ? (Array.isArray(rawSections.automations) ? rawSections.automations.length : 0) : 0,
      autoApproveRules: !onlySections || onlySections.has('autoApproveRules') ? (Array.isArray(rawSections.autoApproveRules) ? rawSections.autoApproveRules.length : 0) : 0,
      webhooks: !onlySections || onlySections.has('webhooks') ? (Array.isArray(rawSections.webhooks) ? rawSections.webhooks.length : 0) : 0,
      botToolPermissions:
        !onlySections || onlySections.has('botToolPermissions')
          ? rawSections.botToolPermissions && typeof rawSections.botToolPermissions === 'object' && !Array.isArray(rawSections.botToolPermissions)
            ? Object.keys(rawSections.botToolPermissions).length
            : 0
          : 0,
    };
    if (sub === '/backup/preview') {
      sendJson(res, 200, { ok: true, valid: true, summary: sectionSummary });
      return true;
    }
    const sections: Record<string, unknown> = {};
    for (const k of Object.keys(rawSections)) {
      if (!onlySections || onlySections.has(k)) {
        sections[k] = rawSections[k];
      }
    }
    const allowLocalhost = auth.user.role === 'admin';
    if (Array.isArray(sections.connectors)) {
      for (const c of sections.connectors) {
        validateBackupConnectorEntry(c, allowLocalhost);
      }
    }
    const webhookRows = Array.isArray(sections.webhooks) ? sections.webhooks as Record<string, unknown>[] : [];
    const existingWebhookHeaders = deps.db.db.prepare('SELECT inbound_token_header, inbound_signature_header FROM webhooks WHERE id = ?');
    const importedWebhookHeaders = new Map<string, InboundWebhookHeaders>();
    const webhooks = webhookRows.flatMap((row) => {
      if (!row || typeof row !== 'object' || Array.isArray(row) || typeof row.name !== 'string') return [];
      const rawUrl = row.targetUrl !== undefined ? row.targetUrl : row.target_url;
      if (rawUrl !== undefined && rawUrl !== null) {
        if (typeof rawUrl !== 'string') {
          throw badRequest('webhook targetUrl must be a string');
        }
        if (rawUrl.trim()) {
          assertSafeBackupUrl(rawUrl.trim(), allowLocalhost, 'webhook.targetUrl');
        }
      }
      const id = typeof row.id === 'string' && row.id.trim() ? row.id.trim() : uuid();
      const current = importedWebhookHeaders.get(id)
        ?? readInboundWebhookHeaders(existingWebhookHeaders.get(id) as Record<string, unknown> | undefined);
      const authHeaders = resolveInboundWebhookHeaders(row, current);
      importedWebhookHeaders.set(id, authHeaders);
      return [{ row, id, authHeaders }];
    });
    const restored = {
      settings: 0,
      modelRouting: 0,
      agents: 0,
      connectors: 0,
      skills: 0,
      automations: 0,
      autoApproveRules: 0,
      webhooks: 0,
      botToolPermissions: 0,
    };
    const now = Date.now();
    let modelRoutingUpdated = false;

    deps.db.db.transaction(() => {
      if (sections.settings && typeof sections.settings === 'object') {
        deps.db.setHostSettings(auth.user.id, 'admin', sections.settings as Record<string, unknown>);
        restored.settings = 1;
      }

      if (sections.modelRouting && typeof sections.modelRouting === 'object' && !Array.isArray(sections.modelRouting)) {
        const mr = sections.modelRouting as Record<string, unknown>;
        if (mr.version === 1 && Array.isArray(mr.providers) && mr.providers.length > 0 && Array.isArray(mr.profiles) && mr.profiles.length > 0) {
          deps.router.updateConfig(mr, false);
          deps.modelOAuth?.syncMissingAccountsInModelConfig();
          modelRoutingUpdated = true;
          restored.modelRouting = 1;
        }
      }

      if (Array.isArray(sections.agents)) {
        const parseAvatarStyle = (
          v: unknown,
        ): 'orb' | 'chassis' | 'antenna' | 'visor' | 'pixel' | 'official' | undefined => {
          if (v === 'orb' || v === 'chassis' || v === 'antenna' || v === 'visor' || v === 'pixel' || v === 'official') {
            return v;
          }
          return undefined;
        };
        for (const item of sections.agents as Record<string, unknown>[]) {
          if (!item || typeof item.id !== 'string' || !item.id.trim() || typeof item.name !== 'string') continue;
          const agId = item.id.trim();
          const existing = deps.db.getAgentRecord(agId);
          const parsedStyle = parseAvatarStyle(item.avatarStyle);
          if (existing) {
            deps.db.updateAgentFields(agId, {
              name: item.name,
              title: typeof item.title === 'string' ? item.title : existing.title,
              description: typeof item.description === 'string' ? item.description : existing.description,
              avatarShape: typeof item.avatarShape === 'string' ? item.avatarShape : existing.avatarShape,
              avatarColor: typeof item.avatarColor === 'string' ? item.avatarColor : existing.avatarColor,
              avatarStyle: parsedStyle ?? existing.avatarStyle,
              notificationsEnabled:
                typeof item.notificationsEnabled === 'boolean'
                  ? item.notificationsEnabled
                  : existing.notificationsEnabled,
              notifyOnUpdatesEnabled:
                typeof item.notifyOnUpdatesEnabled === 'boolean'
                  ? item.notifyOnUpdatesEnabled
                  : existing.notifyOnUpdatesEnabled,
              isHiddenFromSidebar:
                typeof item.isHiddenFromSidebar === 'boolean'
                  ? item.isHiddenFromSidebar
                  : existing.isHiddenFromSidebar,
            });
          } else {
            deps.db.insertAgent({
              id: agId,
              ownerUserId: auth.user.id,
              name: item.name,
              title: typeof item.title === 'string' ? item.title : '',
              description: typeof item.description === 'string' ? item.description : '',
              role: typeof item.role === 'string' ? item.role : 'assistant',
              avatarPath: null,
              avatarVersion: 1,
              avatarShape: typeof item.avatarShape === 'string' ? item.avatarShape : 'circle',
              avatarColor: typeof item.avatarColor === 'string' ? item.avatarColor : 'blue',
              avatarStyle: parsedStyle ?? 'orb',
              isActive: false,
              isRunning: false,
              isComposingMessage: false,
              hasUnread: false,
              unreadCount: 0,
              lastViewedAtMs: now,
              lastActivityAtMs: now,
              awaitingUserResponse: null,
              activeProgress: null,
              notificationsEnabled: item.notificationsEnabled !== false,
              notifyOnUpdatesEnabled: item.notifyOnUpdatesEnabled !== false,
              isHiddenFromSidebar: Boolean(item.isHiddenFromSidebar),
              origin: 'backup',
              isGroup: Boolean(item.isGroup),
              voice: item.voice && typeof item.voice === 'object' ? (item.voice as Record<string, unknown>) : {},
              createdAtMs: now,
              updatedAtMs: now,
            });
          }
          restored.agents++;
        }
      }

      if (Array.isArray(sections.connectors)) {
        for (const c of sections.connectors) {
          if (c && typeof c === 'object') {
            deps.connectors.installConnector(c as Parameters<ConnectorsManager['installConnector']>[0]);
            restored.connectors++;
          }
        }
      }
      if (Array.isArray(sections.skills)) {
        for (const s of sections.skills as Record<string, unknown>[]) {
          if (!s || typeof s.name !== 'string') continue;
          const sid = typeof s.id === 'string' && s.id ? s.id : uuid();
          const agentId = typeof s.agent_id === 'string' ? s.agent_id : typeof s.agentId === 'string' ? s.agentId : null;
          if (agentId && !deps.db.getAgentRecord(agentId)) continue;
          deps.db.db
            .prepare(
              `INSERT INTO skills (id, agent_id, name, description, content, published_by_user_id, published, created_at_ms, updated_at_ms)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(id) DO UPDATE SET name = excluded.name, description = excluded.description, content = excluded.content, updated_at_ms = excluded.updated_at_ms`,
            )
            .run(sid, agentId, s.name, String(s.description ?? ''), String(s.content ?? ''), auth.user.id, s.published ? 1 : 0, now, now);
          restored.skills++;
        }
      }
      if (Array.isArray(sections.automations)) {
        const existingAutos = deps.scheduler.listAll() as Array<{ agentId?: string; name?: string; cron?: string }>;
        for (const a of sections.automations as Record<string, unknown>[]) {
          if (!a || typeof a.name !== 'string' || typeof a.cron !== 'string' || typeof a.prompt !== 'string') continue;
          const agId = typeof a.agentId === 'string' ? a.agentId : 'main';
          if (!deps.db.getAgentRecord(agId) || !isValidCron(a.cron)) continue;
          const duplicate = existingAutos.some((e) => e.agentId === agId && e.name === a.name && e.cron === a.cron);
          if (!duplicate) {
            deps.scheduler.createAutomation(agId, { name: a.name, cron: a.cron, prompt: a.prompt, enabled: Boolean(a.enabled) });
            restored.automations++;
          }
        }
      }
      if (Array.isArray(sections.autoApproveRules)) {
        const existingRules = new Map(deps.connectors.listAutoApproveRules().map((r) => [r.id, r]));
        for (const r of sections.autoApproveRules as Record<string, unknown>[]) {
          if (!r || typeof r.instruction !== 'string' || !r.instruction.trim()) continue;
          const action = r.action === 'block' || r.action === 'ask' ? r.action : 'allow';
          const rid = typeof r.id === 'string' && r.id.trim() ? r.id.trim() : undefined;
          if (rid && existingRules.has(rid)) {
            deps.connectors.updateAutoApproveRule(rid, {
              name: typeof r.name === 'string' ? r.name : undefined,
              enabled: typeof r.enabled === 'boolean' ? r.enabled : undefined,
              action,
              instruction: r.instruction.trim(),
              agentIds: Array.isArray(r.agentIds) ? r.agentIds.map(String) : undefined,
              toolNames: Array.isArray(r.toolNames) ? r.toolNames.map(String) : undefined,
              priority: typeof r.priority === 'number' ? r.priority : undefined,
            });
          } else {
            deps.connectors.createAutoApproveRule({
              name: typeof r.name === 'string' && r.name.trim() ? r.name : `${action} rule`,
              enabled: r.enabled !== false,
              action,
              instruction: r.instruction.trim(),
              agentIds: Array.isArray(r.agentIds) ? r.agentIds.map(String) : undefined,
              toolNames: Array.isArray(r.toolNames) ? r.toolNames.map(String) : undefined,
              priority: typeof r.priority === 'number' ? r.priority : 0,
            });
          }
          restored.autoApproveRules++;
        }
      }
      for (const { row, id, authHeaders } of webhooks) {
        const agentId = typeof row.agentId === 'string' ? row.agentId : typeof row.agent_id === 'string' ? row.agent_id : null;
        const safeAgentId = agentId && deps.db.getAgentRecord(agentId) ? agentId : null;
        const targetUrl = typeof row.targetUrl === 'string' ? row.targetUrl : typeof row.target_url === 'string' ? row.target_url : '';
        const secret = typeof row.secret === 'string' && row.secret ? row.secret : newToken();
        const enabled = row.enabled !== false ? 1 : 0;
        deps.db.db
          .prepare(
            `INSERT INTO webhooks (id, agent_id, owner_user_id, name, target_url, secret, enabled, inbound_token_header,
               inbound_signature_header, created_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               agent_id = excluded.agent_id,
               owner_user_id = COALESCE(webhooks.owner_user_id, excluded.owner_user_id),
               name = excluded.name,
               target_url = excluded.target_url,
               inbound_token_header = excluded.inbound_token_header,
               inbound_signature_header = excluded.inbound_signature_header,
               enabled = excluded.enabled`,
          )
          .run(id, safeAgentId, auth.user.id, row.name, targetUrl, secret, enabled,
            authHeaders.inboundTokenHeader, authHeaders.inboundSignatureHeader, now);
        restored.webhooks++;
      }
      if (sections.botToolPermissions && typeof sections.botToolPermissions === 'object' && !Array.isArray(sections.botToolPermissions)) {
        for (const [agId, permVal] of Object.entries(sections.botToolPermissions as Record<string, unknown>)) {
          if (!permVal || typeof permVal !== 'object' || !deps.db.getAgentRecord(agId)) continue;
          deps.connectors.setBotToolPermissions(
            agId,
            permVal as Parameters<ConnectorsManager['setBotToolPermissions']>[1],
          );
          restored.botToolPermissions++;
        }
      }
    })();

    if (modelRoutingUpdated) {
      deps.hotReloadConfig?.('models');
    }

    sendJson(res, 200, { ok: true, restored });
    return true;
  }


  return false;
}

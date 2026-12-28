import { createHash } from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isBlockedIpv4, isBlockedIpv6, isForbiddenHostname } from './link-preview.js';
import { hashPassword } from '../auth/passwords.js';
import { ADMIN_COOKIE_NAME, type AuthService } from '../auth/service.js';
import os from 'node:os';
import { SUPPORTED_LOCALES, normalizeLocaleCode, isSupportedLocale, parseAcceptLanguageHeader, type EffortLevel } from '@rokbot/protocol';
import { resolveModelCapabilities } from '../kernel/providers/model-policy.js';
import type { BoxManager } from '../box/client.js';
import {
  InstaboxClient,
  InstaboxError,
  onboardInstabox,
  validateInstaboxApiKey,
  validateInstaboxBaseUrl,
} from '../box/instabox.js';
import { assertNoPersistedApiKey, redactBoxSecrets } from '../box/registry.js';
import type { ComposioGatewayManager } from '../connectors/composio.js';
import type { ConnectorsManager } from '../connectors/manager.js';
import type { OAuthPkceManager } from '../connectors/oauth.js';
import { handleConnectorRoutes } from '../connectors/routes.js';
import type { EventBus } from '../events/bus.js';
import type { CuaRelay } from '../kernel/cua-relay.js';
import { deliverOutboundWebhook, type AgentKernel } from '../kernel/kernel.js';
import { ProactiveEngine } from '../kernel/proactive.js';
import { FREE_MODEL_PRESETS, quickConnectPreset, type QuickConnectBody } from '../kernel/model-presets.js';
import {
  getModelsDevCatalogMeta,
  resolveModelReference,
  syncModelsDevCatalog,
} from '../kernel/model-pricing.js';
import type { MagpiePluginHost } from '../kernel/magpie-plugin-host.js';
import {
  COMMON_PROVIDER_CATALOG,
  mergeProviderHeaders,
  resolveCommonProviderDefaultHeaders,
} from '../kernel/provider-catalog.js';
import { ProviderPluginManager } from '../kernel/provider-plugins.js';
import { sanitizeOAuthErrorMessage, type ModelOAuthManager } from '../kernel/oauth-providers.js';
import type { OAuthQuotaService, QuotaHistoryRange } from '../kernel/oauth-quota.js';
import type { ModelModality } from '@rokbot/protocol';
import {
  DEFAULT_EXTERNAL_MEMORY_BASE_URLS,
  createExternalMemoryProvider,
} from '../kernel/engine/memory-providers.js';
import { classifyModelModality } from '../kernel/model-catalog.js';
import {
  createDedicatedDecisionProvider,
  detectDecisionProviderKind,
} from '../kernel/providers/index.js';
import type { ModelRouter } from '../kernel/router.js';
import { ProviderError, type FetchLike } from '../kernel/providers/types.js';
import { isValidCron, type AutomationScheduler } from '../kernel/scheduler.js';
import type { HostDatabase, UserRole } from '../storage/db.js';
import { buildUsageOverview, buildUsageReport } from '../storage/usage.js';
import {
  assertSafeMutationOrigin,
  badRequest,
  conflict,
  cookie,
  forbidden,
  HttpError,
  isHttpsRequest,
  notFound,
  parseCookies,
  readJson,
  sendJson,
} from '../util/http.js';
import { RateLimiter } from '../util/rate-limit.js';

const adminRateLimiter = new RateLimiter();
import { newToken, uuid } from '../util/ids.js';
import type { HotReloadResult, HotReloadScope } from './app.js';
import {
  clearExternalServiceConfigCache,
  generateMediaImageDirect,
  generateMediaVideoDirect,
  readVoiceConfig,
  readWebServicesConfig,
  runWebSearchDirect,
  synthesizeSpeechDirect,
  transcribeAudioDirect,
} from './external-services.js';
import {
  MEDIA_SECTION_KEYS,
  type MediaSectionKey,
  deriveMediaEndpointForProvider,
  detectMediaProviderKind,
  getOriginOrCleanBase,
  mergeMediaSection,
  normalizeMediaConfig,
  promoteMediaConnectionToUnifiedProvider,
  redactMediaConfig,
  resolveAllAdminMediaSectionsLive,
  resolveConnectionForTest,
  resolveMediaSectionFromModelProvider,
} from './admin-media-config.js';
import {
  fetchVoicesForProvider,
  getMediaProviderDescriptor,
  getMediaShortcutPreset,
  getWebSearchProviderDescriptor,
  KEY_OPTIONAL_MEDIA_PROVIDERS,
  MEDIA_SECTION_EXTRA_ENDPOINT_KEY,
  normalizeWebSearchBaseUrl,
  resolveImageProviderEntry,
  resolveMediaProviderId,
  resolveVideoProviderEntry,
  SUPPORTED_WEB_SEARCH_ADAPTERS,
} from './media-provider-registry.js';
import { resolveActiveProviderCredentials } from '../kernel/router.js';
import type { AttachmentService } from './attachments.js';
import {
  buildLegacyMigrationPreview,
  globalLegacyMigrationStaging,
  importLegacyHostBundle,
  LEGACY_CONFIG_BACKUP_KIND,
  LEGACY_EXPORT_SCHEMA,
  parseLegacyArchiveFile,
  parseLegacyBundleJson,
  parseLegacyDataDirectory,
  pullFromLegacyHost,
  type LegacyConflictStrategy,
} from './legacy-migrate.js';
import { HOST_BOOT_ID, HOST_VERSION } from './rpc.js';
import type { HostUpdatesService } from './updates.js';
import type { BoxUpdaterService } from '../box/updater.js';
import type { TailcatNetworkService } from './tailcat.js';
import { applySkillReviewDecision, mapSkillReviewRow } from './r24-routes.js';

export interface AdminDeps {
  db: HostDatabase;
  auth: AuthService;
  bus: EventBus;
  router: ModelRouter;
  kernel?: AgentKernel;
  modelOAuth?: ModelOAuthManager;
  oauthQuota?: OAuthQuotaService;
  providerPlugins?: ProviderPluginManager;
  magpiePlugins?: MagpiePluginHost;
  hotReloadConfig?: (scope: HotReloadScope, changedAgentId?: string) => HotReloadResult;
  boxManager: BoxManager;
  scheduler: AutomationScheduler;
  connectors: ConnectorsManager;
  oauth?: OAuthPkceManager;
  composio?: ComposioGatewayManager;
  cuaRelay: CuaRelay;
  updates?: HostUpdatesService;
  boxUpdater?: BoxUpdaterService;
  tailcat?: TailcatNetworkService;
  bootId?: string;
  attachments?: AttachmentService;
  origin?: string;
  webDistDir?: string;
  fetchImpl?: FetchLike;
}

const ADMIN_BUILTIN_PLUGIN_CATALOG = [
  {
    id: 'coding-workbench',
    name: { zh: '编码工作台', en: 'Coding Workbench' },
    description: {
      zh: '经由 RokBot 反向隧道在全端并行驱动本机 Codex、Claude Code：Git Worktree 隔离、交互审批与问答、行级 Diff 批注、检查点回滚、PTY 终端与历史会话导入。',
      en: 'Remote T3 Code-style Coding Workbench over RokBot tunnel for Codex and Claude Code: Git worktrees, approvals & user-input, inline diff review comments, checkpoints, PTY terminal, and local session import.',
    },
    version: '2.0.0',
    author: 'RokBot Official',
    icon: 'terminal',
    category: 'development',
    slots: ['chat.message.actions', 'computer.node.card', 'settings.panel'],
  },
  {
    id: 'markdown-exporter',
    name: { zh: '对话 Markdown 导出', en: 'Markdown Exporter' },
    description: { zh: '在聊天顶栏添加一键导出干净 Markdown 对话记录按钮。', en: 'Adds chat.header.actions button to export clean Markdown transcripts.' },
    version: '1.0.0',
    author: 'RokBot Official',
    icon: 'file',
    category: 'productivity',
    slots: ['chat.header.actions'],
  },
  {
    id: 'webhook-automator',
    name: { zh: 'Webhook 自动化触发器', en: 'Webhook Automator' },
    description: { zh: '提供 composer 快捷触发按钮与 plugin_fire_webhook 工具。', en: 'Adds chat.composer.actions trigger button and SSRF-guarded plugin_fire_webhook tool.' },
    version: '1.0.0',
    author: 'RokBot Official',
    icon: 'webhook',
    category: 'automation',
    slots: ['chat.composer.actions'],
  },
  {
    id: 'agy-remote',
    name: { zh: '反重力远程 (Antigravity Remote)', en: 'Antigravity Remote' },
    description: {
      zh: '通过 RokBot 内网穿透/Host 通道直接转发本机 Antigravity 桌面端界面。',
      en: 'Proxies your local Antigravity Desktop UI through RokBot Host / Tailcat tunnel.',
    },
    version: '1.0.0',
    author: 'RokBot Official',
    icon: 'monitor',
    category: 'development',
    slots: ['home.banner', 'settings.panel'],
  },
];

function sanitizePluginHtml(raw: string): string {
  return raw
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
}

function getPluginTableColumns(deps: AdminDeps): Set<string> {
  const cols = deps.db.db.prepare('PRAGMA table_info(plugins)').all() as { name: string }[];
  return new Set(cols.map((c) => c.name));
}

function isMcpConnectorId(deps: AdminDeps, id: string): boolean {
  if (id === 'cua-driver') return false;
  if (id.startsWith('mcp-')) return true;
  return deps.connectors.listCatalog().some((c) => c.id === id);
}

function isLoopbackIp(raw: string): boolean {
  const cleaned = raw.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return cleaned === '127.0.0.1' || cleaned === '::1' || cleaned === '::ffff:127.0.0.1';
}

export function isLoopbackAdminRequest(req: IncomingMessage): boolean {
  const remote = req.socket?.remoteAddress ?? '';
  if (!remote || !isLoopbackIp(remote)) return false;

  const xff = req.headers['x-forwarded-for'];
  const xffRaw = Array.isArray(xff) ? xff.join(',') : xff;
  if (typeof xffRaw === 'string' && xffRaw.trim().length > 0) {
    const parts = xffRaw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.some((p) => !isLoopbackIp(p))) return false;
  }

  const xri = req.headers['x-real-ip'];
  const xriRaw = Array.isArray(xri) ? xri[0] : xri;
  if (typeof xriRaw === 'string' && xriRaw.trim().length > 0 && !isLoopbackIp(xriRaw)) {
    return false;
  }

  return true;
}

const ADMIN_DEFAULT_PROACTIVE_DEFAULTS = {
  enabled: true,
  mode: 'full' as 'off' | 'task_only' | 'full',
  personaAdapt: true,
  proactiveCallEnabled: false,
  quietHours: { enabled: true, start: '22:30', end: '08:00' },
  maxDailyPerBot: 3,
  minIntervalMinutes: 60,
  checkInIntervalMinutes: 120,
  milestoneReportMinutes: 5,
  backoffAfterUnanswered: 2,
};

function mapCanonicalProactiveMode(raw: unknown): 'inherit' | 'off' | 'task_only' | 'full' {
  if (raw === 'inherit' || raw === 'off' || raw === 'task_only' || raw === 'full') return raw;
  if (raw === 'silent') return 'off';
  if (raw === 'digest') return 'task_only';
  if (raw === 'active') return 'full';
  return 'inherit';
}

function readProactiveBotRow(
  db: HostDatabase,
  agentId: string,
  opts?: {
    row?: Record<string, unknown> | null;
    agent?: ReturnType<HostDatabase['getAgentRecord']>;
    includeDegradation?: boolean;
    history?: Array<{ agentId?: string; decision?: string; atMs?: number }>;
  },
) {
  const row =
    opts && 'row' in opts
      ? opts.row ?? undefined
      : (db.db.prepare('SELECT * FROM proactive_configs WHERE agent_id = ?').get(agentId) as
          | Record<string, unknown>
          | undefined);
  if (!row) return null;
  const mode = mapCanonicalProactiveMode(row.mode);
  const qhMode =
    row.quiet_hours_mode === 'custom' || row.quiet_hours_mode === 'off' ? row.quiet_hours_mode : 'inherit';
  const cooldownMinutes = Number(row.cooldown_minutes ?? 60);
  let degradation: ReturnType<ProactiveEngine['getBotDegradationState']> | undefined;
  if (opts?.includeDegradation !== false) {
    const ag = opts && 'agent' in opts ? opts.agent ?? null : db.getAgentRecord(agentId);
    if (ag) {
      const hasOpenTasks = db.listAgentTasks(agentId).some((t) => t.status === 'in_progress' || t.status === 'for_review');
      degradation = new ProactiveEngine(db).getBotDegradationState(
        agentId,
        ag.ownerUserId,
        cooldownMinutes,
        1,
        Date.now(),
        hasOpenTasks,
        {
          ...(opts?.history ? { history: opts.history } : {}),
          agentCreatedAtMs: ag.createdAtMs,
          configUpdatedAtMs: Number(row.updated_at_ms ?? 0),
        },
      );
    }
  }
  return {
    agentId,
    enabled: Boolean(row.enabled),
    mode,
    styleOverride: typeof row.style_override === 'string' ? row.style_override : 'auto',
    proactiveCallMode:
      row.proactive_call_mode === 'on' || row.proactive_call_mode === 'off'
        ? (row.proactive_call_mode as 'on' | 'off')
        : ('inherit' as const),
    cooldownMinutes,
    ...(degradation ? { degradation } : {}),
    quietHours: {
      mode: qhMode as 'inherit' | 'custom' | 'off',
      enabled: qhMode !== 'off',
      start: typeof row.quiet_hours_start === 'string' ? row.quiet_hours_start : undefined,
      end: typeof row.quiet_hours_end === 'string' ? row.quiet_hours_end : undefined,
    },
    quietHoursStart: typeof row.quiet_hours_start === 'string' ? row.quiet_hours_start : undefined,
    quietHoursEnd: typeof row.quiet_hours_end === 'string' ? row.quiet_hours_end : undefined,
    timeZone: typeof row.time_zone === 'string' ? row.time_zone : undefined,
    customHint: typeof row.custom_hint === 'string' ? row.custom_hint : '',
    topics: (() => {
      try {
        return JSON.parse(String(row.topics_json ?? '[]')) as string[];
      } catch {
        return [];
      }
    })(),
    maxDailyMessages: Number(row.max_daily_messages ?? 5),
    updatedAtMs: Number(row.updated_at_ms),
  };
}

function upsertProactiveBotRow(db: HostDatabase, agentId: string, patch: Record<string, unknown>) {
  const cur = readProactiveBotRow(db, agentId);
  const now = Date.now();
  const mode = patch.mode !== undefined ? mapCanonicalProactiveMode(patch.mode) : (cur?.mode ?? 'inherit');
  const enabled =
    typeof patch.enabled === 'boolean'
      ? patch.enabled
      : mode === 'off'
        ? false
        : mode === 'full' || mode === 'task_only'
          ? true
          : (cur?.enabled ?? false);
  const styleOverride =
    typeof patch.styleOverride === 'string' &&
    ['auto', 'executive', 'companion', 'coach', 'researcher', 'concise'].includes(patch.styleOverride)
      ? patch.styleOverride
      : (cur?.styleOverride ?? 'auto');
  const proactiveCallMode: 'inherit' | 'on' | 'off' =
    patch.proactiveCallMode === 'inherit' || patch.proactiveCallMode === 'on' || patch.proactiveCallMode === 'off'
      ? patch.proactiveCallMode
      : typeof patch.proactiveCallEnabled === 'boolean'
        ? (patch.proactiveCallEnabled ? 'on' : 'off')
        : (cur?.proactiveCallMode ?? 'inherit');
  const cooldownMinutes =
    typeof patch.cooldownMinutes === 'number' && Number.isFinite(patch.cooldownMinutes)
      ? Math.max(0, Math.round(patch.cooldownMinutes))
      : (cur?.cooldownMinutes ?? 60);
  const qhObj = patch.quietHours && typeof patch.quietHours === 'object' ? (patch.quietHours as Record<string, unknown>) : null;
  const quietHoursMode =
    qhObj && (qhObj.mode === 'inherit' || qhObj.mode === 'custom' || qhObj.mode === 'off')
      ? qhObj.mode
      : qhObj && qhObj.enabled === false
        ? 'off'
        : typeof patch.quietHoursStart === 'string' || typeof patch.quietHoursEnd === 'string'
          ? 'custom'
          : (cur?.quietHours.mode ?? 'inherit');
  const quietHoursStart =
    typeof qhObj?.start === 'string'
      ? qhObj.start
      : typeof patch.quietHoursStart === 'string'
        ? patch.quietHoursStart
        : (cur?.quietHoursStart ?? null);
  const quietHoursEnd =
    typeof qhObj?.end === 'string'
      ? qhObj.end
      : typeof patch.quietHoursEnd === 'string'
        ? patch.quietHoursEnd
        : (cur?.quietHoursEnd ?? null);
  const timeZone = typeof patch.timeZone === 'string' ? patch.timeZone : (cur?.timeZone ?? null);
  const customHint = typeof patch.customHint === 'string' ? patch.customHint : (cur?.customHint ?? null);
  const topics = Array.isArray(patch.topics) ? patch.topics.map(String) : (cur?.topics ?? []);
  const maxDailyMessages =
    typeof patch.maxDailyMessages === 'number' && Number.isFinite(patch.maxDailyMessages)
      ? Math.max(0, Math.round(patch.maxDailyMessages))
      : typeof patch.maxDailyPerBot === 'number' && Number.isFinite(patch.maxDailyPerBot)
        ? Math.max(0, Math.round(patch.maxDailyPerBot))
        : (cur?.maxDailyMessages ?? 5);

  db.db
    .prepare(
      `INSERT INTO proactive_configs (
         agent_id, enabled, mode, style_override, proactive_call_mode, cooldown_minutes, quiet_hours_mode, quiet_hours_start,
         quiet_hours_end, time_zone, custom_hint, topics_json, max_daily_messages, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(agent_id) DO UPDATE SET
         enabled = excluded.enabled,
         mode = excluded.mode,
         style_override = excluded.style_override,
         proactive_call_mode = excluded.proactive_call_mode,
         cooldown_minutes = excluded.cooldown_minutes,
         quiet_hours_mode = excluded.quiet_hours_mode,
         quiet_hours_start = excluded.quiet_hours_start,
         quiet_hours_end = excluded.quiet_hours_end,
         time_zone = excluded.time_zone,
         custom_hint = excluded.custom_hint,
         topics_json = excluded.topics_json,
         max_daily_messages = excluded.max_daily_messages,
         updated_at_ms = excluded.updated_at_ms`,
    )
    .run(
      agentId,
      enabled ? 1 : 0,
      mode,
      styleOverride,
      proactiveCallMode,
      cooldownMinutes,
      quietHoursMode,
      quietHoursStart,
      quietHoursEnd,
      timeZone,
      customHint,
      JSON.stringify(topics),
      maxDailyMessages,
      now,
    );
  return readProactiveBotRow(db, agentId);
}

function syncBoundMediaFromModelConfig(db: HostDatabase): void {
  const raw = db.getJsonScope<Record<string, unknown>>('media_config', {});
  const hasBoundProvider = MEDIA_SECTION_KEYS.some((key) => {
    if (key === 'webSearch') return false;
    const sec = raw[key];
    if (!sec || typeof sec !== 'object' || Array.isArray(sec)) return false;
    const rec = sec as Record<string, unknown>;
    if (typeof rec.providerId === 'string' && rec.providerId.trim()) return true;
    if (Array.isArray(rec.connections)) {
      return rec.connections.some(
        (c) => Boolean(c && typeof c === 'object' && typeof (c as Record<string, unknown>).providerId === 'string' && ((c as Record<string, unknown>).providerId as string).trim()),
      );
    }
    return false;
  });
  if (!hasBoundProvider) {
    clearExternalServiceConfigCache();
    return;
  }
  const next = { ...resolveAllAdminMediaSectionsLive(db), updatedAtMs: Date.now() };
  db.setJsonScope('media_config', next);
  syncMediaFilesFromAdminConfig(db.dataDir, next);
  clearExternalServiceConfigCache();
}

function syncMediaFilesFromAdminConfig(dataDir: string, next: Record<string, unknown>): void {
  const syncJsonFile = (filename: string, mutator: (obj: Record<string, unknown>) => void) => {
    try {
      const fp = path.join(dataDir, filename);
      const existing = fs.existsSync(fp) ? (JSON.parse(fs.readFileSync(fp, 'utf8')) as Record<string, unknown>) : {};
      mutator(existing);
      fs.writeFileSync(fp, JSON.stringify(existing, null, 2), 'utf8');
    } catch {
      // non-fatal if read-only or malformed
    }
  };

  const getSectionConns = (sec: Record<string, unknown>): Array<Record<string, unknown>> => {
    if (Array.isArray(sec.connections) && sec.connections.length > 0) {
      return sec.connections.filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object' && !Array.isArray(c)));
    }
    return [sec];
  };

  const sttCfg = next.stt && typeof next.stt === 'object' ? (next.stt as Record<string, unknown>) : null;
  if (
    sttCfg &&
    (typeof sttCfg.endpoint === 'string' ||
      typeof sttCfg.baseUrl === 'string' ||
      typeof sttCfg.model === 'string' ||
      typeof sttCfg.providerId === 'string' ||
      typeof sttCfg.oauthAccountId === 'string' ||
      Array.isArray(sttCfg.connections))
  ) {
    syncJsonFile('speech.json', (obj) => {
      if (typeof sttCfg.enabled === 'boolean') obj.enabled = sttCfg.enabled;
      if (typeof sttCfg.provider === 'string') obj.provider = sttCfg.provider;
      if (typeof sttCfg.providerId === 'string' && sttCfg.providerId.trim()) {
        obj.providerId = sttCfg.providerId.trim();
      } else {
        delete obj.providerId;
      }
      if (typeof sttCfg.oauthAccountId === 'string' && sttCfg.oauthAccountId.trim()) {
        obj.oauthAccountId = sttCfg.oauthAccountId.trim();
        delete obj.apiKey;
      } else {
        delete obj.oauthAccountId;
        if (typeof sttCfg.apiKey === 'string' && sttCfg.apiKey.trim()) {
          obj.apiKey = sttCfg.apiKey.trim();
        } else {
          delete obj.apiKey;
        }
      }
      if (sttCfg.headers && typeof sttCfg.headers === 'object' && !Array.isArray(sttCfg.headers) && Object.keys(sttCfg.headers).length > 0) {
        obj.headers = sttCfg.headers;
      } else {
        delete obj.headers;
      }
      if (typeof sttCfg.model === 'string') obj.model = sttCfg.model;
      if (typeof sttCfg.language === 'string') obj.language = sttCfg.language;
      const sttEp =
        (typeof sttCfg.endpoint === 'string' && sttCfg.endpoint.trim()) ||
        (typeof sttCfg.baseUrl === 'string' && sttCfg.baseUrl.trim()) ||
        '';
      if (sttEp) obj.endpoint = sttEp;
      else delete obj.endpoint;

      const sttFallbacks = getSectionConns(sttCfg)
        .slice(1)
        .filter((c) => c.enabled !== false)
        .map((c) => {
          const ep =
            (typeof c.endpoint === 'string' && c.endpoint.trim()) ||
            (typeof c.baseUrl === 'string' && c.baseUrl.trim()) ||
            '';
          if (!ep && !c.oauthAccountId && !c.providerId) return null;
          const fb: Record<string, unknown> = { enabled: true };
          if (typeof c.provider === 'string' && c.provider.trim()) fb.provider = c.provider.trim();
          if (typeof c.providerId === 'string' && c.providerId.trim()) fb.providerId = c.providerId.trim();
          if (typeof c.oauthAccountId === 'string' && c.oauthAccountId.trim()) {
            fb.oauthAccountId = c.oauthAccountId.trim();
          } else if (typeof c.apiKey === 'string' && c.apiKey.trim()) {
            fb.apiKey = c.apiKey.trim();
          }
          if (ep) fb.endpoint = ep;
          if (typeof c.model === 'string' && c.model.trim()) fb.model = c.model.trim();
          if (typeof c.language === 'string' && c.language.trim()) fb.language = c.language.trim();
          if (c.headers && typeof c.headers === 'object' && !Array.isArray(c.headers) && Object.keys(c.headers).length > 0) {
            fb.headers = c.headers;
          }
          return fb;
        })
        .filter((x): x is Record<string, unknown> => x !== null);
      if (sttFallbacks.length > 0) obj.fallbacks = sttFallbacks;
      else delete obj.fallbacks;
    });
  }

  const ttsCfg = next.tts && typeof next.tts === 'object' ? (next.tts as Record<string, unknown>) : null;
  const rtCfg =
    next.realtimeVoice && typeof next.realtimeVoice === 'object'
      ? (next.realtimeVoice as Record<string, unknown>)
      : null;
  if (ttsCfg || rtCfg) {
    syncJsonFile('voice.json', (obj) => {
      if (rtCfg && typeof rtCfg.enabled === 'boolean') obj.enabled = rtCfg.enabled;
      const ttsObj = obj.tts && typeof obj.tts === 'object' ? (obj.tts as Record<string, unknown>) : {};
      if (ttsCfg) {
        if (typeof ttsCfg.enabled === 'boolean') ttsObj.enabled = ttsCfg.enabled;
        if (typeof ttsCfg.provider === 'string') ttsObj.provider = ttsCfg.provider;
        if (typeof ttsCfg.providerId === 'string' && ttsCfg.providerId.trim()) {
          ttsObj.providerId = ttsCfg.providerId.trim();
        } else {
          delete ttsObj.providerId;
        }
        if (typeof ttsCfg.oauthAccountId === 'string' && ttsCfg.oauthAccountId.trim()) {
          ttsObj.oauthAccountId = ttsCfg.oauthAccountId.trim();
          delete ttsObj.apiKey;
        } else {
          delete ttsObj.oauthAccountId;
          if (typeof ttsCfg.apiKey === 'string' && ttsCfg.apiKey.trim()) {
            ttsObj.apiKey = ttsCfg.apiKey.trim();
          } else {
            delete ttsObj.apiKey;
          }
        }
        const ttsDesc = getMediaProviderDescriptor(typeof ttsCfg.provider === 'string' ? ttsCfg.provider : '');
        if (typeof ttsCfg.model === 'string') ttsObj.model = ttsCfg.model;
        if (typeof ttsCfg.voice === 'string') ttsObj.voice = ttsCfg.voice;
        if (typeof ttsCfg.referenceId === 'string' && ttsCfg.referenceId.trim()) {
          ttsObj.referenceId = ttsCfg.referenceId.trim();
        } else if (ttsDesc?.tts?.clearRedundantVoice && typeof ttsCfg.voice === 'string' && ttsCfg.voice.trim()) {
          ttsObj.referenceId = ttsCfg.voice.trim();
        } else {
          delete ttsObj.referenceId;
        }
        if (
          ttsDesc?.tts?.clearRedundantVoice &&
          typeof ttsObj.referenceId === 'string' &&
          ttsObj.referenceId.trim() &&
          (ttsObj.voice === 'alloy' || ttsObj.voice === ttsObj.referenceId)
        ) {
          ttsObj.voice = '';
        }
        if (typeof ttsCfg.speed === 'number') ttsObj.speed = ttsCfg.speed;
        if (ttsCfg.headers && typeof ttsCfg.headers === 'object' && !Array.isArray(ttsCfg.headers) && Object.keys(ttsCfg.headers).length > 0) {
          ttsObj.headers = ttsCfg.headers;
        } else {
          delete ttsObj.headers;
        }
        const ttsEp =
          (typeof ttsCfg.endpoint === 'string' && ttsCfg.endpoint.trim()) ||
          (typeof ttsCfg.baseUrl === 'string' && ttsCfg.baseUrl.trim()) ||
          '';
        if (ttsEp) ttsObj.endpoint = ttsEp;
        else delete ttsObj.endpoint;
        if (Array.isArray(ttsCfg.voiceCandidates) && ttsCfg.voiceCandidates.length > 0) {
          const cleanCandidates = ttsCfg.voiceCandidates
            .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
            .map((c) => {
              const refVal = String(c.referenceId || c.voice || c.id || '').trim();
              const id = String(c.id || refVal).trim();
              const name = String(c.name || id).trim();
              const langs = Array.isArray(c.languages) ? c.languages.map(String).filter(Boolean) : undefined;
              const tags = Array.isArray(c.tags)
                ? c.tags.map(String).filter(Boolean)
                : Array.isArray(c.keywords)
                  ? c.keywords.map(String).filter(Boolean)
                  : undefined;
              return {
                id,
                name,
                ...(c.provider || ttsCfg.provider ? { provider: String(c.provider || ttsCfg.provider) } : {}),
                ...(refVal ? { referenceId: refVal, voice: refVal } : {}),
                ...(langs && langs.length > 0 ? { languages: langs } : {}),
                ...(tags && tags.length > 0 ? { keywords: tags } : {}),
              };
            })
            .filter((c) => c.id.length > 0);
          if (cleanCandidates.length > 0) {
            obj.selection = { enabled: true, candidates: cleanCandidates };
          }
        }

        const ttsFallbacks = getSectionConns(ttsCfg)
          .slice(1)
          .filter((c) => c.enabled !== false)
          .map((c) => {
            const ep =
              (typeof c.endpoint === 'string' && c.endpoint.trim()) ||
              (typeof c.baseUrl === 'string' && c.baseUrl.trim()) ||
              '';
            if (!ep && !c.oauthAccountId && !c.providerId) return null;
            const prov = String(c.provider || 'openai').trim().toLowerCase();
            const fbDesc = getMediaProviderDescriptor(prov);
            let refId = typeof c.referenceId === 'string' ? c.referenceId.trim() : '';
            let voice = typeof c.voice === 'string' ? c.voice.trim() : '';
            if (fbDesc?.tts?.clearRedundantVoice) {
              if (!refId && voice && voice !== 'alloy') refId = voice;
              if (refId && (voice === 'alloy' || voice === refId)) voice = '';
            }
            const fb: Record<string, unknown> = { enabled: true, provider: prov, voice };
            if (typeof c.providerId === 'string' && c.providerId.trim()) fb.providerId = c.providerId.trim();
            if (typeof c.oauthAccountId === 'string' && c.oauthAccountId.trim()) {
              fb.oauthAccountId = c.oauthAccountId.trim();
            } else if (typeof c.apiKey === 'string' && c.apiKey.trim()) {
              fb.apiKey = c.apiKey.trim();
            }
            if (ep) fb.endpoint = ep;
            if (typeof c.model === 'string' && c.model.trim()) fb.model = c.model.trim();
            if (refId) fb.referenceId = refId;
            if (typeof c.speed === 'number' && Number.isFinite(c.speed)) fb.speed = c.speed;
            if (c.headers && typeof c.headers === 'object' && !Array.isArray(c.headers) && Object.keys(c.headers).length > 0) {
              fb.headers = c.headers;
            }
            return fb;
          })
          .filter((x): x is Record<string, unknown> => x !== null);
        if (ttsFallbacks.length > 0) obj.ttsFallbacks = ttsFallbacks;
        else delete obj.ttsFallbacks;
      }
      obj.tts = ttsObj;
    });
  }

  const imgCfg =
    next.imageGen && typeof next.imageGen === 'object' ? (next.imageGen as Record<string, unknown>) : null;
  if (imgCfg) {
    const imgConns = getSectionConns(imgCfg);
    const imgProvEntries: Array<Record<string, unknown>> = [];
    const imgModelEntries: Array<Record<string, unknown>> = [];
    for (let i = 0; i < imgConns.length; i++) {
      const c = imgConns[i]!;
      if (c.enabled === false) continue;
      const modelName = typeof c.model === 'string' ? c.model.trim() : '';
      const resolvedImg = resolveImageProviderEntry(c);
      const oauthAcctId = typeof c.oauthAccountId === 'string' ? c.oauthAccountId.trim() : '';
      const apiKey = typeof c.apiKey === 'string' ? c.apiKey.trim() : '';
      if (!modelName || (!resolvedImg.baseUrl && !oauthAcctId)) continue;
      const baseProvId = resolvedImg.providerId;
      const connKey = typeof c.id === 'string' && c.id.trim() ? c.id.trim() : `img-${i + 1}`;
      const mediaProvId = i === 0 && imgConns.length === 1 ? baseProvId : `${baseProvId}:${connKey}`;
      const mediaModelId =
        i === 0 && imgConns.length === 1
          ? `admin-img:${baseProvId}:${modelName}`
          : `admin-img:${connKey}:${modelName}`;
      imgProvEntries.push({
        id: mediaProvId,
        name: typeof c.providerName === 'string' ? c.providerName : String(c.provider || resolvedImg.providerKind || 'OpenAI'),
        adapter: resolvedImg.adapter,
        baseUrl: resolvedImg.baseUrl || 'https://chatgpt.com/backend-api/codex',
        enabled: imgCfg.enabled !== false && c.enabled !== false,
        ...(oauthAcctId ? { oauthAccountId: oauthAcctId } : {}),
        ...(apiKey && !oauthAcctId ? { apiKey } : {}),
        ...(c.headers && typeof c.headers === 'object' && !Array.isArray(c.headers) && Object.keys(c.headers).length > 0
          ? { headers: c.headers }
          : {}),
      });
      imgModelEntries.push({
        id: mediaModelId,
        providerId: mediaProvId,
        model: modelName,
        kind: 'image',
        enabled: imgCfg.enabled !== false && c.enabled !== false,
        name: modelName,
      });
    }
    if (imgModelEntries.length > 0) {
      const provIds = new Set(imgProvEntries.map((p) => String(p.id)));
      const modelIds = new Set(imgModelEntries.map((m) => String(m.id)));
      syncJsonFile('media.json', (obj) => {
        obj.version = 1;
        const prevProvs = Array.isArray(obj.providers) ? (obj.providers as Array<Record<string, unknown>>) : [];
        obj.providers = [...prevProvs.filter((p) => !provIds.has(String(p?.id || ''))), ...imgProvEntries];
        const prevModels = Array.isArray(obj.models) ? (obj.models as Array<Record<string, unknown>>) : [];
        obj.models = [...imgModelEntries, ...prevModels.filter((m) => !modelIds.has(String(m?.id || '')))];
        const prevDefaults = obj.defaults && typeof obj.defaults === 'object' ? (obj.defaults as Record<string, unknown>) : {};
        obj.defaults = { ...prevDefaults, image: imgModelEntries[0]!.id };
      });
    }
  }

  const vidCfg =
    next.videoGen && typeof next.videoGen === 'object' ? (next.videoGen as Record<string, unknown>) : null;
  if (vidCfg) {
    const vidConns = getSectionConns(vidCfg);
    const vidProvEntries: Array<Record<string, unknown>> = [];
    const vidModelEntries: Array<Record<string, unknown>> = [];
    for (let i = 0; i < vidConns.length; i++) {
      const c = vidConns[i]!;
      if (c.enabled === false) continue;
      const modelName = typeof c.model === 'string' ? c.model.trim() : '';
      const resolvedVid = resolveVideoProviderEntry(c);
      const apiKey = typeof c.apiKey === 'string' ? c.apiKey.trim() : '';
      if (!modelName || !resolvedVid.baseUrl) continue;
      const baseProvId = resolvedVid.providerId;
      const connKey = typeof c.id === 'string' && c.id.trim() ? c.id.trim() : `vid-${i + 1}`;
      const vidProvKey = i === 0 && vidConns.length === 1 ? `${baseProvId}:video` : `${baseProvId}:video:${connKey}`;
      const mediaModelId =
        i === 0 && vidConns.length === 1
          ? `admin-vid:${baseProvId}:${modelName}`
          : `admin-vid:${connKey}:${modelName}`;
      vidProvEntries.push({
        id: vidProvKey,
        name: typeof c.providerName === 'string' ? c.providerName : String(c.provider || resolvedVid.providerKind || 'OpenRouter'),
        adapter: resolvedVid.adapter,
        baseUrl: resolvedVid.baseUrl,
        enabled: vidCfg.enabled !== false && c.enabled !== false,
        ...(apiKey ? { apiKey } : {}),
        ...(c.headers && typeof c.headers === 'object' && !Array.isArray(c.headers) && Object.keys(c.headers).length > 0
          ? { headers: c.headers }
          : {}),
      });
      vidModelEntries.push({
        id: mediaModelId,
        providerId: vidProvKey,
        model: modelName,
        kind: 'video',
        enabled: vidCfg.enabled !== false && c.enabled !== false,
        name: modelName,
      });
    }
    if (vidModelEntries.length > 0) {
      const provIds = new Set(vidProvEntries.map((p) => String(p.id)));
      const modelIds = new Set(vidModelEntries.map((m) => String(m.id)));
      syncJsonFile('media.json', (obj) => {
        obj.version = 1;
        const prevProvs = Array.isArray(obj.providers) ? (obj.providers as Array<Record<string, unknown>>) : [];
        obj.providers = [...prevProvs.filter((p) => !provIds.has(String(p?.id || ''))), ...vidProvEntries];
        const prevModels = Array.isArray(obj.models) ? (obj.models as Array<Record<string, unknown>>) : [];
        obj.models = [...vidModelEntries, ...prevModels.filter((m) => !modelIds.has(String(m?.id || '')))];
        const prevDefaults = obj.defaults && typeof obj.defaults === 'object' ? (obj.defaults as Record<string, unknown>) : {};
        obj.defaults = { ...prevDefaults, video: vidModelEntries[0]!.id };
      });
    }
  }

  const wsCfg =
    next.webSearch && typeof next.webSearch === 'object' ? (next.webSearch as Record<string, unknown>) : null;
  if (wsCfg) {
    const wsConns = getSectionConns(wsCfg);
    syncJsonFile('web-services.json', (obj) => {
      obj.version = 1;
      const prevProvs = Array.isArray(obj.providers) ? [...(obj.providers as Array<Record<string, unknown>>)] : [];
      const activeIds: string[] = [];
      let primaryFetchId: string | undefined;
      for (let i = 0; i < wsConns.length; i++) {
        const c = wsConns[i]!;
        if (c.enabled === false) continue;
        const wsProvider = typeof c.provider === 'string' ? c.provider.trim().toLowerCase() : '';
        const wsDesc = getWebSearchProviderDescriptor(wsProvider);
        if (!wsDesc || !SUPPORTED_WEB_SEARCH_ADAPTERS.has(wsDesc.adapter)) continue;
        const wsAdapter = wsDesc.adapter;
        const rawWsBase =
          (typeof c.endpoint === 'string' && c.endpoint.trim()) ||
          (typeof c.baseUrl === 'string' && c.baseUrl.trim()) ||
          wsDesc.defaultBaseUrl ||
          '';
        const wsBase = normalizeWebSearchBaseUrl(wsAdapter, rawWsBase);
        if (!wsBase && wsDesc.needsBaseUrl) continue;
        const wsKey = typeof c.apiKey === 'string' ? c.apiKey.trim() : '';
        const wsModel = typeof c.model === 'string' ? c.model.trim() : '';
        const isDefaultDeepSeek =
          wsAdapter === 'deepseek-tools' && wsBase.toLowerCase().includes('api.deepseek.com');
        const managedId =
          wsConns.length === 1 && i === 0
            ? `admin-web-${wsAdapter}`
            : `admin-web-${wsAdapter}-${typeof c.id === 'string' && c.id.trim() ? c.id.trim() : i + 1}`;
        const matchIdx = prevProvs.findIndex(
          (p) =>
            p &&
            ((wsConns.length === 1 &&
              isDefaultDeepSeek &&
              (p.id === 'service-ef90c5d5' || String(p.baseUrl || '').toLowerCase().includes('api.deepseek.com'))) ||
              p.id === managedId ||
              (wsConns.length === 1 &&
                p.adapter === wsAdapter &&
                String(p.baseUrl || '').replace(/\/+$/, '').toLowerCase() === wsBase.toLowerCase() &&
                String(p.model || '') === wsModel)),
        );
        const existingProv = matchIdx >= 0 ? prevProvs[matchIdx]! : null;
        const targetId =
          (existingProv && typeof existingProv.id === 'string' && existingProv.id.trim()) ||
          (wsConns.length === 1 && isDefaultDeepSeek ? 'service-ef90c5d5' : managedId);
        const entry: Record<string, unknown> = {
          ...(existingProv ?? {}),
          id: targetId,
          name:
            (typeof c.label === 'string' && c.label.trim()) ||
            (existingProv && typeof existingProv.name === 'string' && existingProv.name.trim()) ||
            (wsAdapter === 'responses-search' && wsModel ? `Responses Search (${wsModel})` : wsDesc.label || wsAdapter),
          adapter: wsAdapter,
          baseUrl: wsBase,
          enabled: wsCfg.enabled !== false && c.enabled !== false,
          model: wsModel,
          ...(wsKey ? { apiKey: wsKey } : {}),
          ...(c.headers && typeof c.headers === 'object' && !Array.isArray(c.headers) && Object.keys(c.headers).length > 0
            ? { headers: c.headers }
            : {}),
        };
        if (matchIdx >= 0) prevProvs[matchIdx] = entry;
        else prevProvs.push(entry);
        if (wsCfg.enabled !== false && c.enabled !== false) {
          activeIds.push(targetId);
          if (!primaryFetchId && wsAdapter === 'deepseek-tools') primaryFetchId = targetId;
        }
      }
      obj.providers = prevProvs;
      const prevDefaults =
        obj.defaults && typeof obj.defaults === 'object' ? { ...(obj.defaults as Record<string, unknown>) } : {};
      if (activeIds.length > 0) {
        prevDefaults.search = activeIds[0];
        if (activeIds.length > 1) prevDefaults.searchFallbacks = activeIds.slice(1);
        else delete prevDefaults.searchFallbacks;
        if (primaryFetchId) prevDefaults.fetch = primaryFetchId;
      }
      obj.defaults = prevDefaults;
      if (!Array.isArray(obj.models)) obj.models = [];
    });
  }
}

const KEY_OPTIONAL_PROVIDERS = KEY_OPTIONAL_MEDIA_PROVIDERS;

async function testMediaSection(
  kind: MediaSectionKey,
  cfg: Record<string, unknown>,
  fetchImpl?: FetchLike,
): Promise<{ ok: boolean; kind: MediaSectionKey; latencyMs: number; message: string; detail: Record<string, unknown> }> {
  const fetchFn = fetchImpl ?? (globalThis.fetch as FetchLike);
  const start = Date.now();
  const provider = typeof cfg.provider === 'string' ? cfg.provider.trim().toLowerCase() : '';
  const enabled = cfg.enabled !== false;
  const rawUrl =
    (typeof cfg.endpoint === 'string' && cfg.endpoint.trim()) ||
    (typeof cfg.baseUrl === 'string' && cfg.baseUrl.trim()) ||
    (typeof cfg.url === 'string' && cfg.url.trim()) ||
    '';
  const apiKey = typeof cfg.apiKey === 'string' ? cfg.apiKey.trim() : '';

  if (!enabled) {
    return {
      ok: false,
      kind,
      latencyMs: Date.now() - start,
      message: 'Service is disabled',
      detail: { enabled: false, provider },
    };
  }

  if (!rawUrl && KEY_OPTIONAL_PROVIDERS.has(provider)) {
    return {
      ok: true,
      kind,
      latencyMs: Date.now() - start,
      message: `Built-in provider "${provider || 'default'}" ready`,
      detail: { provider: provider || 'default', hasApiKey: Boolean(apiKey) },
    };
  }

  if (rawUrl) {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return {
        ok: false,
        kind,
        latencyMs: Date.now() - start,
        message: `Invalid endpoint URL: ${rawUrl}`,
        detail: { provider, url: rawUrl },
      };
    }
    const isWs = parsed.protocol === 'ws:' || parsed.protocol === 'wss:';
    const isHttp = parsed.protocol === 'http:' || parsed.protocol === 'https:';
    if (!isHttp && !(kind === 'realtimeVoice' && isWs)) {
      return {
        ok: false,
        kind,
        latencyMs: Date.now() - start,
        message: `Unsupported URL protocol: ${parsed.protocol}`,
        detail: { provider, protocol: parsed.protocol },
      };
    }
    const isLocalHost = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1';
    const hasOAuth = typeof cfg.oauthAccountId === 'string' && cfg.oauthAccountId.trim().length > 0;
    if (apiKey && /^https?:\/\//i.test(apiKey)) {
      return {
        ok: false,
        kind,
        latencyMs: Date.now() - start,
        message: 'API Key 格式无效（检测到 URL 地址），请在「模型与路由」中填写正确的 API Key',
        detail: { provider, invalidKeyFormat: true, origin: parsed.origin },
      };
    }
    if (!apiKey && !hasOAuth && !isLocalHost && !KEY_OPTIONAL_PROVIDERS.has(provider)) {
      return {
        ok: false,
        kind,
        latencyMs: Date.now() - start,
        message: 'API key is required for this provider',
        detail: { provider, hasApiKey: false, url: parsed.origin },
      };
    }
    if (hasOAuth && !apiKey) {
      return {
        ok: true,
        kind,
        latencyMs: Date.now() - start,
        message: 'OAuth-managed provider ready',
        detail: { provider, hasOAuth: true, origin: parsed.origin },
      };
    }
    if (isWs) {
      return {
        ok: true,
        kind,
        latencyMs: Date.now() - start,
        message: 'Realtime WebSocket URL valid',
        detail: { provider, protocol: parsed.protocol, origin: parsed.host, hasApiKey: Boolean(apiKey) },
      };
    }
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 3500);
    timer.unref?.();
    try {
      const resolvedProvId = resolveMediaProviderId(provider, rawUrl);
      const probeCfg =
        kind === 'webSearch'
          ? getWebSearchProviderDescriptor(provider)?.probe
          : getMediaProviderDescriptor(resolvedProvId)?.probe;
      const isSttTranscriptionsRelay = kind === 'stt' && /\/transcriptions$/i.test(parsed.pathname);
      const headers: Record<string, string> = {};
      let probeUrl = parsed.toString();
      let probeMethod: 'HEAD' | 'GET' = 'HEAD';
      if (probeCfg?.strategy === 'openrouter-key-or-models') {
        probeUrl = apiKey
          ? `${parsed.origin}/api/v1/key`
          : kind === 'videoGen'
            ? `${parsed.origin}/api/v1/videos/models`
            : kind === 'tts'
              ? `${parsed.origin}/api/v1/audio/speech/models`
              : kind === 'stt'
                ? `${parsed.origin}/api/v1/audio/transcriptions/models`
                : `${parsed.origin}/api/v1/models`;
        probeMethod = 'GET';
        if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
      } else if (probeCfg?.strategy === 'origin-get' && probeCfg.path) {
        probeUrl = `${parsed.origin}${probeCfg.path}`;
        probeMethod = 'GET';
        if (apiKey) {
          if (probeCfg.authHeader === 'xi-api-key') headers['xi-api-key'] = apiKey;
          else headers.Authorization = `Bearer ${apiKey}`;
        }
      } else if (apiKey) {
        headers.Authorization = `Bearer ${apiKey}`;
      }
      let resp = await fetchFn(probeUrl, { method: probeMethod, headers, signal: ac.signal });
      if (probeMethod === 'HEAD' && resp.status === 405) {
        resp = await fetchFn(probeUrl, { method: 'GET', headers, signal: ac.signal });
      }
      let postRelayProbe = false;
      if (isSttTranscriptionsRelay && (resp.status === 404 || resp.status === 405)) {
        const postHeaders: Record<string, string> = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
        resp = await fetchFn(parsed.toString(), {
          method: 'POST',
          headers: postHeaders,
          body: new FormData() as unknown as RequestInit['body'],
          signal: ac.signal,
        });
        postRelayProbe = true;
      }
      const reachable = probeCfg?.require2xx
        ? (resp.status >= 200 && resp.status < 300)
        : postRelayProbe
          ? ((resp.status >= 200 && resp.status < 300) || resp.status === 400 || resp.status === 415 || resp.status === 422)
          : (resp.status > 0 && resp.status < 500 && resp.status !== 401 && resp.status !== 403);
      return {
        ok: reachable,
        kind,
        latencyMs: Date.now() - start,
        message: reachable
          ? `Endpoint reachable (HTTP ${resp.status})`
          : resp.status === 401 || resp.status === 403
            ? `Authentication failed (HTTP ${resp.status})`
            : `Endpoint returned HTTP ${resp.status}`,
        detail: { provider, status: resp.status, origin: parsed.origin, hasApiKey: Boolean(apiKey) },
      };
    } catch (err) {
      const msg = err instanceof Error ? (err.name === 'AbortError' ? 'Connection timed out (3.5s)' : err.message) : String(err);
      return {
        ok: false,
        kind,
        latencyMs: Date.now() - start,
        message: msg,
        detail: { provider, origin: parsed.origin, hasApiKey: Boolean(apiKey) },
      };
    } finally {
      clearTimeout(timer);
    }
  }

  if (!apiKey && !KEY_OPTIONAL_PROVIDERS.has(provider)) {
    return {
      ok: false,
      kind,
      latencyMs: Date.now() - start,
      message: `API key required for provider "${provider}"`,
      detail: { provider, hasApiKey: false },
    };
  }

  return {
    ok: true,
    kind,
    latencyMs: Date.now() - start,
    message: `Provider "${provider || 'default'}" configuration valid`,
    detail: { provider: provider || 'default', hasApiKey: Boolean(apiKey) },
  };
}

export async function handleAdminApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: AdminDeps,
): Promise<boolean> {
  const method = (req.method ?? 'GET').toUpperCase();
  const sub = url.pathname.slice('/admin/api'.length);

  if (method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE') {
    assertSafeMutationOrigin(req);
    if (req.headers['sec-fetch-site'] === 'cross-site') {
      throw forbidden('cross-site admin mutation forbidden');
    }
  }

  /* -------------------------- Public Admin Routes -------------------------- */
  const isLocalRequest = isLoopbackAdminRequest(req);

  if (sub === '/status' && method === 'GET') {
    const initialized = deps.auth.isInitialized();
    sendJson(res, 200, {
      ok: true,
      initialized,
      isLocalRequest,
      setupTokenRequired: !initialized && !isLocalRequest,
      hostVersion: HOST_VERSION,
      bootId: deps.bootId ?? HOST_BOOT_ID,
      demoLlm: deps.router.isDemoForced() || !deps.router.hasRealConfiguredKey(),
    });
    return true;
  }

  if (sub === '/locales' && method === 'GET') {
    sendJson(res, 200, { ok: true, locales: SUPPORTED_LOCALES });
    return true;
  }

  const localeMatch = /^\/locales\/([^/]+)$/.exec(sub);
  if (localeMatch && method === 'GET') {
    const rawCode = decodeURIComponent(localeMatch[1]!);
    const code = isSupportedLocale(rawCode) ? rawCode : normalizeLocaleCode(rawCode);
    if (code === 'en' || code === 'zh-CN') {
      sendJson(res, 200, { ok: true, code, messages: {} });
      return true;
    }
    const candidates = [
      path.resolve(process.cwd(), 'packages/host/locales', `${code}.json`),
      path.resolve(process.cwd(), 'locales', `${code}.json`),
      path.resolve(path.dirname(new URL(import.meta.url).pathname), '../locales', `${code}.json`),
      path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../locales', `${code}.json`),
    ];
    for (const file of candidates) {
      if (fs.existsSync(file)) {
        try {
          const messages = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, string>;
          sendJson(res, 200, { ok: true, code, messages });
          return true;
        } catch {
          // try next candidate
        }
      }
    }
    sendJson(res, 200, { ok: true, code, messages: {} });
    return true;
  }

  if (sub === '/setup' && method === 'POST') {
    if (req.headers['x-rokbot-csrf'] !== '1') {
      throw new HttpError(403, 'missing x-rokbot-csrf: 1 header');
    }
    const remoteIp = req.socket.remoteAddress ?? '127.0.0.1';
    adminRateLimiter.consumeOrThrow(`admin-setup:${remoteIp}`, 15, 60_000, 'too many setup attempts; retry later');
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const hdrTokRaw = req.headers['x-rokbot-setup-token'];
    const hdrTok = Array.isArray(hdrTokRaw) ? hdrTokRaw[0] : hdrTokRaw;
    const suppliedToken = (typeof body.setupToken === 'string' ? body.setupToken : typeof hdrTok === 'string' ? hdrTok : '').trim();
    if (!isLocalRequest || suppliedToken.length > 0) {
      if (!suppliedToken || !deps.auth.verifySetupToken(suppliedToken)) {
        throw forbidden('invalid or missing setup token');
      }
    }
    const user = deps.auth.setupFirstRun({
      username: typeof body.username === 'string' ? body.username : 'admin',
      displayName: typeof body.displayName === 'string' ? body.displayName : 'Admin',
      password: String(body.password ?? ''),
    });
    deps.db.recordSecurityAudit({
      eventType: 'admin_setup',
      actorUserId: user.id,
      targetId: user.id,
      remoteIp,
      outcome: 'allowed',
      detail: { username: user.username },
    });
    const { sessionId } = deps.auth.createAdminSession(user.username, String(body.password ?? ''));
    sendJson(
      res,
      201,
      {
        ok: true,
        initialized: true,
        user: { id: user.id, username: user.username, displayName: user.displayName, role: user.role },
      },
      { 'Set-Cookie': cookie(ADMIN_COOKIE_NAME, sessionId, { maxAgeSec: 7 * 86400, sameSite: 'Strict', secure: isHttpsRequest(req) }) },
    );
    return true;
  }

  if (sub === '/login' && method === 'POST') {
    if (req.headers['x-rokbot-csrf'] !== '1') {
      throw new HttpError(403, 'missing x-rokbot-csrf: 1 header');
    }
    const remoteIp = req.socket.remoteAddress ?? '127.0.0.1';
    adminRateLimiter.consumeOrThrow(`admin-login:${remoteIp}`, 25, 60_000, 'too many admin login attempts; retry later');
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const { sessionId, user } = deps.auth.createAdminSession(
      typeof body.username === 'string' ? body.username : undefined,
      String(body.password ?? ''),
    );
    deps.db.recordSecurityAudit({
      eventType: 'admin_login',
      actorUserId: user.id,
      targetId: user.id,
      remoteIp,
      outcome: 'allowed',
      detail: { username: user.username },
    });
    sendJson(
      res,
      200,
      {
        ok: true,
        user: { id: user.id, username: user.username, displayName: user.displayName, role: user.role },
      },
      { 'Set-Cookie': cookie(ADMIN_COOKIE_NAME, sessionId, { maxAgeSec: 7 * 86400, sameSite: 'Strict', secure: isHttpsRequest(req) }) },
    );
    return true;
  }

  if (sub === '/logout' && method === 'POST') {
    if (req.headers['x-rokbot-csrf'] !== '1') {
      throw new HttpError(403, 'missing x-rokbot-csrf: 1 header');
    }
    deps.auth.destroyAdminSession(req);
    sendJson(
      res,
      200,
      { ok: true },
      { 'Set-Cookie': cookie(ADMIN_COOKIE_NAME, '', { maxAgeSec: 0, sameSite: 'Strict', secure: isHttpsRequest(req) }) },
    );
    return true;
  }

  if (sub === '/session' && method === 'GET') {
    const publicUrl = deps.origin ?? `${url.protocol}//${url.host}`;
    const webLoginUrl = `${publicUrl}/web/login`;
    const webClientAvailable = Boolean(
      deps.webDistDir && fs.existsSync(path.join(deps.webDistDir, 'index.html')),
    );
    const initialized = deps.auth.isInitialized();
    const setupTokenRequired = !initialized && !isLocalRequest;
    try {
      const auth = deps.auth.authenticateAdminSession(req, false);
      sendJson(res, 200, {
        authenticated: true,
        initialized,
        isLocalRequest,
        setupTokenRequired,
        publicUrl,
        webLoginUrl,
        webClientAvailable,
        user: {
          id: auth.user.id,
          username: auth.user.username,
          displayName: auth.user.displayName,
          role: auth.user.role,
        },
      });
    } catch {
      sendJson(res, 200, {
        authenticated: false,
        initialized,
        isLocalRequest,
        setupTokenRequired,
        publicUrl,
        webLoginUrl,
        webClientAvailable,
        user: null,
      });
    }
    return true;
  }

  /* ---------------------- Authenticated Admin Routes ---------------------- */
  const auth = deps.auth.authenticateAdminSession(req, true);

  if (sub === '/pairing-keys' || /^\/pairing-keys\/[^/]+$/.test(sub)) {
    throw new HttpError(410, 'pairing-code authentication has been removed; sign in with username and password');
  }

  if (sub === '/users' && method === 'GET') {
    const userBoxes = deps.boxManager.listUserBoxes();
    const users = deps.db.listUsers().map((u) => ({
      id: u.id,
      username: u.username,
      displayName: u.displayName,
      role: u.role,
      createdAtMs: u.createdAtMs,
      boxConfig: userBoxes[u.id] ?? null,
      resolvedBox: deps.boxManager.resolveBoxForUser(u.id),
    }));
    sendJson(res, 200, { ok: true, users });
    return true;
  }

  if (sub === '/users' && method === 'POST') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const user = deps.auth.createUser({
      username: String(body.username ?? ''),
      displayName: typeof body.displayName === 'string' ? body.displayName : undefined,
      password: String(body.password ?? ''),
      role: body.role === 'admin' ? 'admin' : 'member',
    });
    if (body.box && typeof body.box === 'object' && !Array.isArray(body.box)) {
      deps.boxManager.updateUserBoxConfig(user.id, body.box as Record<string, unknown>);
    }
    sendJson(res, 201, {
      ok: true,
      user: {
        id: user.id,
        username: user.username,
        displayName: user.displayName,
        role: user.role,
        boxConfig: deps.boxManager.getUserBoxConfig(user.id),
        resolvedBox: deps.boxManager.resolveBoxForUser(user.id),
      },
    });
    return true;
  }

  const userBoxMatch = /^\/users\/([^/]+)\/box$/.exec(sub);
  if (userBoxMatch) {
    const targetId = decodeURIComponent(userBoxMatch[1]!);
    const existing = deps.db.getUserById(targetId);
    if (!existing) throw notFound(`user not found: ${targetId}`);
    if (method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        userId: targetId,
        config: deps.boxManager.getUserBoxConfig(targetId),
        resolved: deps.boxManager.resolveBoxForUser(targetId),
      });
      return true;
    }
    if (method === 'PUT' || method === 'PATCH' || method === 'POST') {
      const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
      if (body.executionBoxId === 'host' && existing.role !== 'admin') {
        throw forbidden('host execution mode is restricted to administrators');
      }
      const config = deps.boxManager.updateUserBoxConfig(targetId, body);
      deps.bus.publish('forever-box', { userId: targetId, updatedAtMs: Date.now() });
      deps.db.recordSecurityAudit({
        eventType: 'admin_user_box_updated',
        actorUserId: auth.user.id,
        targetId,
        outcome: 'allowed',
        detail: {
          executionBoxId: config.executionBoxId ?? null,
          preset: config.preset,
          enabled: config.enabled,
        },
      });
      sendJson(res, 200, {
        ok: true,
        userId: targetId,
        config,
        resolved: deps.boxManager.resolveBoxForUser(targetId),
      });
      return true;
    }
    if (method === 'DELETE') {
      deps.boxManager.clearUserBoxConfig(targetId);
      deps.bus.publish('forever-box', { userId: targetId, updatedAtMs: Date.now() });
      sendJson(res, 200, {
        ok: true,
        userId: targetId,
        config: null,
        resolved: deps.boxManager.resolveBoxForUser(targetId),
      });
      return true;
    }
  }

  const userPwMatch = /^\/users\/([^/]+)\/password$/.exec(sub);
  if (userPwMatch && method === 'POST') {
    const targetId = decodeURIComponent(userPwMatch[1]!);
    const existing = deps.db.getUserById(targetId);
    if (!existing) throw notFound(`user not found: ${targetId}`);
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const password = typeof body.password === 'string' ? body.password : '';
    if (password.length < 8 || password.length > 128) {
      throw badRequest('password must be 8..128 characters');
    }
    deps.db.updateUserPassword(targetId, hashPassword(password));
    deps.db.recordSecurityAudit({
      eventType: 'admin_user_password_reset',
      actorUserId: auth.user.id,
      targetId,
      outcome: 'allowed',
      detail: { revokeDevices: body.revokeDevices === true },
    });
    let revokedDevices = 0;
    if (body.revokeDevices === true) {
      for (const dev of deps.db.listDevices()) {
        if (dev.userId === targetId && !dev.revokedAtMs) {
          deps.db.revokeDevice(dev.id);
          deps.boxManager.revokeTicketsForDevice(dev.id);
          revokedDevices += 1;
        }
      }
      deps.boxManager.revokeTicketsForUser(targetId);
    }
    sendJson(res, 200, { ok: true, id: targetId, revokedDevices });
    return true;
  }

  const userQuotaMatch = /^\/users\/([^/]+)\/quota$/.exec(sub);
  if (userQuotaMatch) {
    const targetId = decodeURIComponent(userQuotaMatch[1]!);
    const existing = deps.db.getUserById(targetId);
    if (!existing) throw notFound(`user not found: ${targetId}`);
    if (method === 'GET') {
      const now = Date.now();
      const dayAgo = now - 86_400_000;
      const monthAgo = now - 30 * 86_400_000;
      sendJson(res, 200, {
        ok: true,
        quota: deps.db.getUserQuota(targetId),
        usage: {
          daily: deps.db.getUserSpendAndTokens(targetId, dayAgo),
          monthly: deps.db.getUserSpendAndTokens(targetId, monthAgo),
        },
      });
      return true;
    }
    if (method === 'PUT' || method === 'PATCH' || method === 'POST') {
      const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
      const optStrArr = (v: unknown) =>
        v === null ? null : Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean) : undefined;
      const optNum = (v: unknown) =>
        v === null || v === ''
          ? null
          : typeof v === 'number' && Number.isFinite(v) && v >= 0
            ? v
            : undefined;
      const quota = deps.db.setUserQuota(targetId, {
        enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
        allowedProfileIds: optStrArr(body.allowedProfileIds),
        allowedProviderIds: optStrArr(body.allowedProviderIds),
        dailySpendLimitUsd: optNum(body.dailySpendLimitUsd),
        monthlySpendLimitUsd: optNum(body.monthlySpendLimitUsd),
        dailyTokenLimit: optNum(body.dailyTokenLimit),
        concurrencyLimit: optNum(body.concurrencyLimit),
        mediaRpmLimit: optNum(body.mediaRpmLimit),
      });
      deps.db.recordSecurityAudit({
        eventType: 'admin_user_quota_updated',
        actorUserId: auth.user.id,
        targetId,
        outcome: 'allowed',
        detail: quota as unknown as Record<string, unknown>,
      });
      sendJson(res, 200, { ok: true, quota });
      return true;
    }
  }

  const userItemMatch = /^\/users\/([^/]+)$/.exec(sub);
  if (userItemMatch) {
    const targetId = decodeURIComponent(userItemMatch[1]!);
    if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
      const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
      const existing = deps.db.getUserById(targetId);
      if (!existing) throw notFound(`user not found: ${targetId}`);
      const nextRole: UserRole | undefined =
        body.role === 'admin' || body.role === 'member' ? body.role : undefined;
      if (existing.role === 'admin' && nextRole === 'member') {
        const admins = deps.db.listUsers().filter((u) => u.role === 'admin');
        if (admins.length <= 1) throw badRequest('cannot demote the last admin user');
      }
      if (typeof body.password === 'string' && body.password.length > 0) {
        if (body.password.length < 8 || body.password.length > 128) {
          throw badRequest('password must be 8..128 characters');
        }
        deps.db.updateUserPassword(targetId, hashPassword(body.password));
      }
      const updated = deps.db.updateUserAdmin(targetId, {
        displayName: typeof body.displayName === 'string' ? body.displayName : undefined,
        role: nextRole,
      })!;
      if (existing.role === 'admin' && nextRole === 'member') {
        deps.db.db.prepare('UPDATE devices SET admin_trusted = 0 WHERE user_id = ?').run(targetId);
        deps.db.deleteAdminSessionsForUser(targetId, null);
        deps.boxManager.revokeTicketsForUser(targetId);
        deps.bus.disconnectUser(targetId);
      }
      sendJson(res, 200, {
        ok: true,
        user: { id: updated.id, username: updated.username, displayName: updated.displayName, role: updated.role },
      });
      return true;
    }
    if (method === 'DELETE') {
      const existing = deps.db.getUserById(targetId);
      if (!existing) throw notFound(`user not found: ${targetId}`);
      if (existing.role === 'admin') {
        const admins = deps.db.listUsers().filter((u) => u.role === 'admin');
        if (admins.length <= 1) throw badRequest('cannot delete the last admin user');
      }
      // 1. Abort running turns for all owned agents & capture dirs
      const ownedAgents = deps.db.listOwnedAgentRecords(targetId);
      for (const ag of ownedAgents) {
        try {
          deps.kernel?.interruptAgentRun(ag.id);
        } catch {
          // ignore
        }
      }
      // 2. Disconnect active SSE streams, revoke VNC tickets, and close AGY tunnels
      deps.bus.disconnectUser(targetId);
      deps.boxManager.revokeTicketsForUser(targetId);
      // 3. Delete owned connectors, vault secrets, memory, quotas, settings, and box overrides
      try {
        deps.db.db.prepare('DELETE FROM connector_accounts WHERE owner_user_id = ?').run(targetId);
        deps.db.db.prepare('DELETE FROM connectors WHERE owner_user_id = ?').run(targetId);
        deps.db.db.prepare('DELETE FROM auto_approve_rules WHERE owner_user_id = ?').run(targetId);
        deps.db.db.prepare('DELETE FROM user_memory WHERE user_id = ?').run(targetId);
        deps.db.db.prepare('DELETE FROM user_quotas WHERE user_id = ?').run(targetId);
        deps.db.db.prepare('DELETE FROM vault_secrets WHERE user_id = ?').run(targetId);
      } catch {
        // tolerate older schemas
      }
      try {
        deps.db.db
          .prepare('DELETE FROM host_settings WHERE scope IN (?, ?, ?) OR scope LIKE ?')
          .run(`user:${targetId}`, `migrate_tokens:${targetId}`, `migrate_packages:${targetId}`, `draft:${targetId}:%`);
      } catch {
        // ignore
      }
      try {
        deps.boxManager.clearUserBoxConfig(targetId);
      } catch {
        // ignore
      }
      deps.db.deleteUser(targetId);
      // 4. Remove disk artifacts (agent dirs & user memory file)
      for (const ag of ownedAgents) {
        const agDir = path.join(deps.db.agentsDir, ag.id);
        try {
          fs.rmSync(agDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
      try {
        const memPath = deps.db.getUserMemoryPath(targetId);
        if (fs.existsSync(memPath)) fs.rmSync(memPath, { force: true });
      } catch {
        // ignore
      }
      sendJson(res, 200, { ok: true, id: targetId });
      return true;
    }
  }

  if (sub === '/devices' && method === 'GET') {
    const RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;
    const now = Date.now();
    const onlineIds = deps.bus.getOnlineDeviceIds();
    const userById = new Map(deps.db.listUsers().map((u) => [u.id, u]));
    const dupGroups = new Map<string, number>();
    let onlineCount = 0;
    let recentCount = 0;
    let idleCount = 0;
    let revokedCount = 0;

    const devices = deps.db.listDevices().map((d) => {
      const owner = userById.get(d.userId);
      const isRevoked = Boolean(d.revokedAtMs);
      const isOnline = !isRevoked && onlineIds.has(d.id);
      const sessionState: 'online' | 'recent' | 'idle' | 'revoked' = isRevoked
        ? 'revoked'
        : isOnline
          ? 'online'
          : now - d.lastSeenAtMs < RECENT_WINDOW_MS
            ? 'recent'
            : 'idle';
      if (sessionState === 'online') onlineCount += 1;
      else if (sessionState === 'recent') recentCount += 1;
      else if (sessionState === 'idle') idleCount += 1;
      else revokedCount += 1;

      if (!isRevoked) {
        const gKey = `${d.userId}|${d.platform}|${d.clientKind}|${d.deviceName.trim().toLowerCase()}`;
        dupGroups.set(gKey, (dupGroups.get(gKey) ?? 0) + 1);
      }

      return {
        id: d.id,
        userId: d.userId,
        username: owner?.username ?? null,
        displayName: owner?.displayName ?? null,
        ownerUsername: owner?.username ?? null,
        ownerDisplayName: owner?.displayName ?? null,
        deviceName: d.deviceName,
        platform: d.platform,
        clientKind: d.clientKind,
        clientDeviceId: d.clientDeviceId,
        createdAtMs: d.createdAtMs,
        revokedAtMs: d.revokedAtMs,
        lastSeenAtMs: d.lastSeenAtMs,
        online: isOnline,
        sessionState,
      };
    });

    devices.sort((a, b) => {
      if (a.online !== b.online) return a.online ? -1 : 1;
      const aRev = Boolean(a.revokedAtMs);
      const bRev = Boolean(b.revokedAtMs);
      if (aRev !== bRev) return aRev ? 1 : -1;
      return b.lastSeenAtMs - a.lastSeenAtMs;
    });

    let duplicateCount = 0;
    for (const c of dupGroups.values()) {
      if (c > 1) duplicateCount += c - 1;
    }

    sendJson(res, 200, {
      ok: true,
      devices,
      summary: {
        online: onlineCount,
        recent: recentCount,
        idle: idleCount,
        revoked: revokedCount,
        active: onlineCount + recentCount + idleCount,
        duplicates: duplicateCount,
        total: devices.length,
      },
    });
    return true;
  }

  if (sub === '/devices/deduplicate' && method === 'POST') {
    const onlineIds = deps.bus.getOnlineDeviceIds();
    const groups = new Map<string, ReturnType<typeof deps.db.listDevices>>();
    for (const d of deps.db.listDevices()) {
      if (d.revokedAtMs) continue;
      const gKey = `${d.userId}|${d.platform}|${d.clientKind}|${d.deviceName.trim().toLowerCase()}`;
      const list = groups.get(gKey) ?? [];
      list.push(d);
      groups.set(gKey, list);
    }
    let removed = 0;
    for (const list of groups.values()) {
      if (list.length <= 1) continue;
      list.sort((a, b) => {
        const ao = onlineIds.has(a.id) ? 1 : 0;
        const bo = onlineIds.has(b.id) ? 1 : 0;
        if (ao !== bo) return bo - ao;
        if (b.lastSeenAtMs !== a.lastSeenAtMs) return b.lastSeenAtMs - a.lastSeenAtMs;
        return b.createdAtMs - a.createdAtMs;
      });
      // Keep the primary (most recent / online) plus any other currently online devices.
      for (let i = 1; i < list.length; i++) {
        const d = list[i]!;
        if (onlineIds.has(d.id)) continue;
        deps.db.revokeDevice(d.id);
        deps.boxManager.revokeTicketsForDevice(d.id);
        deps.db.deleteDevice(d.id);
        removed += 1;
      }
    }
    deps.db.recordSecurityAudit({
      eventType: 'admin_devices_deduplicated',
      actorUserId: auth.user.id,
      targetId: 'devices',
      outcome: 'allowed',
      detail: { removed },
    });
    sendJson(res, 200, { ok: true, removed, remaining: deps.db.listDevices().length });
    return true;
  }

  if (sub === '/devices/cleanup' && method === 'POST') {
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const mode =
      body.mode === 'revoked' || body.mode === 'offline' || body.mode === 'stale' ? body.mode : 'stale';
    const olderThanHoursRaw = Number(body.olderThanHours ?? 24);
    const olderThanHours = Number.isFinite(olderThanHoursRaw) && olderThanHoursRaw > 0 ? olderThanHoursRaw : 24;
    const includeRecent = body.includeRecent === true;
    const cutoffMs = Date.now() - (mode === 'offline' ? (includeRecent ? 0 : 5 * 60 * 1000) : olderThanHours * 3600_000);
    const onlineIds = deps.bus.getOnlineDeviceIds();
    let removed = 0;

    if (mode === 'revoked') {
      removed = deps.db.deleteRevokedDevices();
    } else {
      for (const d of deps.db.listDevices()) {
        if (d.revokedAtMs) {
          deps.boxManager.revokeTicketsForDevice(d.id);
          if (deps.db.deleteDevice(d.id)) removed += 1;
          continue;
        }
        if (onlineIds.has(d.id)) continue;
        if (d.lastSeenAtMs < cutoffMs) {
          deps.db.revokeDevice(d.id);
          deps.boxManager.revokeTicketsForDevice(d.id);
          if (deps.db.deleteDevice(d.id)) removed += 1;
        }
      }
    }
    deps.db.recordSecurityAudit({
      eventType: 'admin_devices_cleaned',
      actorUserId: auth.user.id,
      targetId: mode,
      outcome: 'allowed',
      detail: { mode, olderThanHours, removed },
    });
    sendJson(res, 200, { ok: true, mode, removed, remaining: deps.db.listDevices().length });
    return true;
  }

  if (sub === '/devices/revoke-batch' && method === 'POST') {
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const ids = Array.isArray(body.ids) ? body.ids.map((x) => String(x).trim()).filter(Boolean) : [];
    const remove = body.remove === true;
    let revoked = 0;
    for (const id of ids) {
      if (!deps.db.getDeviceById(id)) continue;
      deps.db.revokeDevice(id);
      deps.boxManager.revokeTicketsForDevice(id);
      if (remove) deps.db.deleteDevice(id);
      revoked += 1;
    }
    deps.db.recordSecurityAudit({
      eventType: 'admin_devices_revoked_batch',
      actorUserId: auth.user.id,
      targetId: 'devices',
      outcome: 'allowed',
      detail: { revoked, remove },
    });
    sendJson(res, 200, { ok: true, revoked, remaining: deps.db.listDevices().length });
    return true;
  }

  const devDelMatch = /^\/devices\/([^/]+)\/revoke$/.exec(sub);
  if (devDelMatch && method === 'POST') {
    const devId = decodeURIComponent(devDelMatch[1]!);
    deps.db.revokeDevice(devId);
    deps.boxManager.revokeTicketsForDevice(devId);
    deps.db.recordSecurityAudit({
      eventType: 'admin_device_revoked',
      actorUserId: auth.user.id,
      targetId: devId,
      outcome: 'allowed',
    });
    sendJson(res, 200, { ok: true });
    return true;
  }

  const devItemMatch = /^\/devices\/([^/]+)$/.exec(sub);
  if (devItemMatch && method === 'DELETE') {
    const devId = decodeURIComponent(devItemMatch[1]!);
    deps.boxManager.revokeTicketsForDevice(devId);
    const deleted = deps.db.deleteDevice(devId);
    if (!deleted) throw notFound(`device not found: ${devId}`);
    deps.db.recordSecurityAudit({
      eventType: 'admin_device_deleted',
      actorUserId: auth.user.id,
      targetId: devId,
      outcome: 'allowed',
    });
    sendJson(res, 200, { ok: true, id: devId });
    return true;
  }

  if (sub === '/overview' && method === 'GET') {
    const tz = url.searchParams.get('timeZone') || 'UTC';
    const agents = deps.db.listOwnedAgentRecords(auth.user.id).map((r) => deps.db.toAgentSummary(r, true));
    const usage = buildUsageOverview(
      deps.db,
      auth.user.id,
      'admin',
      tz,
      '7d',
      (model, providerId, profileId) => deps.router.getPricingForModel(model, { providerId, profileId }),
      'all',
    );
    const todayPeriod = usage.periods.find((p) => p.id === 'today');
    const d7Period = usage.periods.find((p) => p.id === '7d');
    const d30Period = usage.periods.find((p) => p.id === '30d');
    const computers = deps.cuaRelay.listComputers();
    const installedConns = deps.connectors.listInstalled();
    const boxCfg = deps.boxManager.getPublicConfig();
    const defaultBox = deps.boxManager.getDefaultRegisteredBox();
    const boxReady =
      boxCfg.mode === 'none'
        ? false
        : boxCfg.mode === 'host'
          ? true
          : Boolean(defaultBox?.enabled || (boxCfg.remoteExecUrl && boxCfg.hasRemoteToken));
    const updatesCfg = deps.updates?.getConfig();
    const updatesStatus = deps.updates?.getStatus();
    let updatesLatest: string | null = null;
    if (updatesStatus) {
      for (const k of ['web', 'mac', 'win', 'linux', 'android', 'ios'] as const) {
        const p = updatesStatus.platforms?.[k];
        if (p?.versionName) {
          updatesLatest = `${k}: ${p.versionName}`;
          break;
        }
      }
    }
    const invites = deps.db.getJsonScope<Record<string, unknown>[]>('invite_tokens', []);
    const nowMs = Date.now();
    const invitesActiveCount = invites.filter((inv) => {
      if (inv.revokedAtMs) return false;
      const exp = Number(inv.expiresAtMs ?? 0);
      if (exp > 0 && exp <= nowMs) return false;
      const maxUses = Number(inv.maxUses ?? 1);
      const uses = Number(inv.uses ?? 0);
      return uses < maxUses;
    }).length;
    const securityAuditCount = (
      deps.db.db.prepare('SELECT COUNT(*) AS c FROM security_audit_logs').get() as { c: number } | undefined
    )?.c ?? 0;
    const skillsCount = (deps.db.db.prepare('SELECT COUNT(*) AS c FROM skills').get() as { c: number } | undefined)?.c ?? 0;
    const automationsCount = deps.scheduler.listAll(auth.user.id).length;
    const hostSettings = deps.db.getHostSettings(auth.user.id);
    const webhooksCount = (
      deps.db.db.prepare('SELECT COUNT(*) AS c FROM webhooks').get() as { c: number } | undefined
    )?.c ?? 0;
    const rawMedia = deps.db.getJsonScope<Record<string, unknown>>('media_config', {});
    const mediaConfigured = MEDIA_SECTION_KEYS.some((k) => {
      const sec = rawMedia[k];
      if (!sec || typeof sec !== 'object') return false;
      const o = sec as Record<string, unknown>;
      return Boolean(
        (typeof o.apiKey === 'string' && o.apiKey.trim()) ||
          (typeof o.endpoint === 'string' && o.endpoint.trim()) ||
          (typeof o.baseUrl === 'string' && o.baseUrl.trim()) ||
          (typeof o.url === 'string' && o.url.trim()),
      );
    });
    const webClientAvailable = Boolean(deps.webDistDir && fs.existsSync(path.join(deps.webDistDir, 'index.html')));
    const publicUrl = deps.origin ?? `${url.protocol}//${url.host}`;
    const ovOnlineIds = deps.bus.getOnlineDeviceIds();
    const ovActiveDevices = deps.db.listDevices().filter((d) => !d.revokedAtMs);
    const ovOnlineCount = ovActiveDevices.filter((d) => ovOnlineIds.has(d.id)).length;
    const ovRecentCount = ovActiveDevices.filter(
      (d) => ovOnlineIds.has(d.id) || nowMs - d.lastSeenAtMs < 24 * 60 * 60 * 1000,
    ).length;
    sendJson(res, 200, {
      ok: true,
      initialized: deps.auth.isInitialized(),
      hostVersion: HOST_VERSION,
      bootId: deps.bootId ?? HOST_BOOT_ID,
      demoLlm: deps.router.isDemoForced() || !deps.router.hasRealConfiguredKey(),
      activeBotsCount: agents.filter((a) => a.isRunning).length,
      totalBotsCount: agents.length,
      agents,
      bots: agents,
      tokenUsage: {
        today: todayPeriod,
        d7: d7Period,
        d30: d30Period,
        hourlyBuckets: todayPeriod?.buckets ?? [],
        dailyBuckets: d30Period?.buckets ?? [],
        byModel: d30Period?.models ?? [],
      },
      computers,
      connectedDesktopsCount: computers.filter((c) => c.connected).length,
      connectorsSummary: {
        total: installedConns.length,
        connected: installedConns.filter((c) => c.status === 'connected').length,
        cuaEnabled: deps.cuaRelay.isComputerControlEnabled(),
      },
      devicesCount: deps.db.countActiveDevices(),
      onlineDevicesCount: ovOnlineCount,
      recentDevicesCount: ovRecentCount,
      usersCount: deps.db.countUsers(),
      moduleSummaries: {
        boxMode: boxCfg.mode,
        defaultBox: defaultBox
          ? { id: defaultBox.id, name: defaultBox.name, kind: defaultBox.kind, status: defaultBox.status, builtin: defaultBox.builtin }
          : null,
        boxReady,
        updatesEnabled: Boolean(updatesCfg?.enabled),
        updatesLatest,
        invitesActiveCount,
        securityAuditCount,
        skillsCount,
        automationsCount,
        autoApproveEnabled: Boolean(hostSettings.autoReviewInstructions?.isEnabled),
        webhooksCount,
        mediaConfigured,
        webClientAvailable,
        publicUrl,
      },
    });
    return true;
  }

  if (sub === '/profile' && method === 'PATCH') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const cookies = parseCookies(req.headers.cookie);
    const currentSessionId = cookies[ADMIN_COOKIE_NAME];
    const changingPassword = typeof body.newPassword === 'string' && body.newPassword.length > 0;
    const updated = deps.auth.updateAdminProfile(
      auth.user.id,
      {
        displayName: typeof body.displayName === 'string' ? body.displayName : undefined,
        currentPassword: typeof body.currentPassword === 'string' ? body.currentPassword : undefined,
        newPassword: typeof body.newPassword === 'string' ? body.newPassword : undefined,
      },
      { currentSessionId },
    );
    if (changingPassword) {
      deps.db.recordSecurityAudit({
        eventType: 'admin_password_changed',
        actorUserId: auth.user.id,
        targetId: auth.user.id,
        remoteIp: req.socket.remoteAddress ?? '127.0.0.1',
        outcome: 'allowed',
        detail: { username: updated.username },
      });
    }
    sendJson(res, 200, {
      ok: true,
      user: { id: updated.id, username: updated.username, displayName: updated.displayName, role: updated.role },
    });
    return true;
  }

  if (sub === '/usage/report' && method === 'GET') {
    const tz = url.searchParams.get('timeZone') || 'UTC';
    const range = url.searchParams.get('range') || '7d';
    const offsetRaw = Number(url.searchParams.get('offset') ?? '0');
    const limitRaw = Number(url.searchParams.get('limit') ?? '50');
    const offset = Number.isFinite(offsetRaw) ? Math.max(0, Math.floor(offsetRaw)) : 0;
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(500, Math.floor(limitRaw))) : 50;
    const filters: Record<string, string> = {};
    const agentParam = url.searchParams.get('agentId') ?? url.searchParams.get('agent');
    const modelParam = url.searchParams.get('model');
    const providerParam = url.searchParams.get('providerId') ?? url.searchParams.get('provider');
    const kindParam = url.searchParams.get('kind');
    const roleParam = url.searchParams.get('role');
    const subagentIdParam = url.searchParams.get('subagentId');
    const userParam = url.searchParams.get('userId') ?? url.searchParams.get('user');
    const statusParam = url.searchParams.get('status');
    if (agentParam) filters.agent = agentParam;
    if (modelParam) filters.model = modelParam;
    if (providerParam) filters.provider = providerParam;
    if (kindParam) filters.kind = kindParam;
    if (roleParam) filters.role = roleParam;
    if (subagentIdParam) filters.subagentId = subagentIdParam;
    if (userParam) filters.user = userParam;
    if (statusParam) filters.status = statusParam;

    const report = buildUsageReport(deps.db, auth.user.id, 'admin', {
      timeZone: tz,
      range,
      from: url.searchParams.get('from') ?? undefined,
      to: url.searchParams.get('to') ?? undefined,
      scope: 'all',
      filters,
      offset,
      limit,
      resolvePrice: (model, providerId, profileId) => deps.router.getPricingForModel(model, { providerId, profileId }),
    });
    sendJson(res, 200, {
      ...report,
      filterOptions: {
        bots: report.options.agent,
        models: report.options.model,
        providers: report.options.provider,
        kinds: report.options.kind,
        roles: report.options.role,
        users: report.options.user,
      },
    });
    return true;
  }

  if (sub === '/tasks/overview' && method === 'GET') {
    const bots = deps.db.getTasksOverview(auth.user.id, 'admin');
    const runningCount = bots.filter((b) => Boolean(b.isRunning)).length;
    const defaultsKey = `proactive_defaults:${auth.user.id}`;
    const defaults = {
      ...ADMIN_DEFAULT_PROACTIVE_DEFAULTS,
      ...deps.db.getJsonScope<Partial<typeof ADMIN_DEFAULT_PROACTIVE_DEFAULTS>>(defaultsKey, {}),
    };
    const allHistory = deps.db.getJsonScope<Record<string, unknown>[]>(`proactive_history:${auth.user.id}`, []);
    const history = allHistory.slice(0, 50);
    const cfgRows = deps.db.db
      .prepare(
        `SELECT p.* FROM proactive_configs p
         INNER JOIN agents a ON a.id = p.agent_id
         WHERE a.owner_user_id = ?`,
      )
      .all(auth.user.id) as Record<string, unknown>[];
    const cfgByAgent = new Map<string, Record<string, unknown>>();
    for (const r of cfgRows) cfgByAgent.set(String(r.agent_id), r);
    const botConfigs: Record<string, unknown> = {};
    for (const ag of deps.db.listOwnedAgentRecords(auth.user.id)) {
      const cfg = readProactiveBotRow(deps.db, ag.id, {
        row: cfgByAgent.get(ag.id) ?? null,
        agent: ag,
        history: allHistory as Array<{ agentId?: string; decision?: string; atMs?: number }>,
      });
      if (cfg) botConfigs[ag.id] = cfg;
    }
    sendJson(res, 200, {
      ok: true,
      bots,
      runningCount,
      proactive: {
        settings: { ...defaults, bots: botConfigs },
        history,
      },
    });
    return true;
  }

  if (sub === '/proactive/settings' && (method === 'GET' || method === 'PUT')) {
    const defaultsKey = `proactive_defaults:${auth.user.id}`;
    let defaults = {
      ...ADMIN_DEFAULT_PROACTIVE_DEFAULTS,
      ...deps.db.getJsonScope<Partial<typeof ADMIN_DEFAULT_PROACTIVE_DEFAULTS>>(defaultsKey, {}),
    };
    if (method === 'PUT') {
      const patch = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
      const incomingRaw =
        patch.settings && typeof patch.settings === 'object' ? (patch.settings as Record<string, unknown>) : patch;
      const flatPatch: Record<string, unknown> = {};
      for (const k of [
        'enabled',
        'mode',
        'personaAdapt',
        'proactiveCallEnabled',
        'quietHours',
        'maxDailyPerBot',
        'minIntervalMinutes',
        'checkInIntervalMinutes',
        'milestoneReportMinutes',
        'backoffAfterUnanswered',
      ]) {
        if (incomingRaw[k] !== undefined) flatPatch[k] = incomingRaw[k];
      }
      if (flatPatch.quietHours === undefined && (incomingRaw.quietHoursStart !== undefined || incomingRaw.quietHoursEnd !== undefined)) {
        flatPatch.quietHours = {
          enabled: true,
          start: typeof incomingRaw.quietHoursStart === 'string' ? incomingRaw.quietHoursStart : defaults.quietHours.start,
          end: typeof incomingRaw.quietHoursEnd === 'string' ? incomingRaw.quietHoursEnd : defaults.quietHours.end,
        };
      }
      if (flatPatch.minIntervalMinutes === undefined && typeof incomingRaw.cooldownMinutes === 'number') {
        flatPatch.minIntervalMinutes = incomingRaw.cooldownMinutes;
      }
      if (flatPatch.maxDailyPerBot === undefined && typeof incomingRaw.maxPerDay === 'number') {
        flatPatch.maxDailyPerBot = incomingRaw.maxPerDay;
      }
      const dPatch =
        incomingRaw.defaults && typeof incomingRaw.defaults === 'object'
          ? { ...flatPatch, ...(incomingRaw.defaults as Record<string, unknown>) }
          : Object.keys(flatPatch).length > 0
            ? flatPatch
            : null;
      if (dPatch) {
        defaults = {
          ...defaults,
          ...(typeof dPatch.enabled === 'boolean' ? { enabled: dPatch.enabled } : {}),
          ...(dPatch.mode !== undefined
            ? {
                mode:
                  mapCanonicalProactiveMode(dPatch.mode) === 'inherit'
                    ? defaults.mode
                    : (mapCanonicalProactiveMode(dPatch.mode) as 'off' | 'task_only' | 'full'),
              }
            : {}),
          ...(typeof dPatch.personaAdapt === 'boolean' ? { personaAdapt: dPatch.personaAdapt } : {}),
          ...(typeof dPatch.proactiveCallEnabled === 'boolean' ? { proactiveCallEnabled: dPatch.proactiveCallEnabled } : {}),
          ...(dPatch.quietHours && typeof dPatch.quietHours === 'object'
            ? {
                quietHours: {
                  ...defaults.quietHours,
                  ...(dPatch.quietHours as { enabled?: boolean; start?: string; end?: string }),
                },
              }
            : {}),
          ...(typeof dPatch.maxDailyPerBot === 'number' ? { maxDailyPerBot: Math.max(0, Math.round(dPatch.maxDailyPerBot)) } : {}),
          ...(typeof dPatch.minIntervalMinutes === 'number' ? { minIntervalMinutes: Math.max(1, Math.round(dPatch.minIntervalMinutes)) } : {}),
          ...(typeof dPatch.checkInIntervalMinutes === 'number' ? { checkInIntervalMinutes: Math.max(1, Math.round(dPatch.checkInIntervalMinutes)) } : {}),
          ...(typeof dPatch.milestoneReportMinutes === 'number' ? { milestoneReportMinutes: Math.max(1, Math.round(dPatch.milestoneReportMinutes)) } : {}),
          ...(typeof dPatch.backoffAfterUnanswered === 'number' ? { backoffAfterUnanswered: Math.max(1, Math.round(dPatch.backoffAfterUnanswered)) } : {}),
        };
        deps.db.setJsonScope(defaultsKey, defaults);
      }
      if (incomingRaw.bots && typeof incomingRaw.bots === 'object') {
        for (const [botId, botCfg] of Object.entries(incomingRaw.bots as Record<string, unknown>)) {
          if (!botCfg || typeof botCfg !== 'object') continue;
          const ag = deps.db.getAgentRecord(botId);
          if (!ag || ag.ownerUserId !== auth.user.id) continue;
          upsertProactiveBotRow(deps.db, botId, botCfg as Record<string, unknown>);
        }
      }
    }
    const agents = deps.db.listOwnedAgentRecords(auth.user.id);
    const cfgRows = deps.db.db
      .prepare(
        `SELECT p.* FROM proactive_configs p
         INNER JOIN agents a ON a.id = p.agent_id
         WHERE a.owner_user_id = ?`,
      )
      .all(auth.user.id) as Record<string, unknown>[];
    const cfgByAgent = new Map<string, Record<string, unknown>>();
    for (const r of cfgRows) cfgByAgent.set(String(r.agent_id), r);
    const allHistory = deps.db.getJsonScope<Array<{ agentId?: string; decision?: string; atMs?: number }>>(
      `proactive_history:${auth.user.id}`,
      [],
    );
    const botsMap: Record<string, Record<string, unknown>> = {};
    for (const ag of agents) {
      const cfg = readProactiveBotRow(deps.db, ag.id, {
        row: cfgByAgent.get(ag.id) ?? null,
        agent: ag,
        history: allHistory,
      });
      if (cfg) botsMap[ag.id] = cfg;
    }
    sendJson(res, 200, { ok: true, defaults, settings: defaults, bots: botsMap });
    return true;
  }

  if (sub === '/proactive/history' && method === 'GET') {
    const agentId = url.searchParams.get('agentId') ?? '';
    const limitRaw = Number(url.searchParams.get('limit') ?? '50');
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(200, Math.floor(limitRaw))) : 50;
    const all = deps.db.getJsonScope<Record<string, unknown>[]>(`proactive_history:${auth.user.id}`, []);
    const entries = (agentId ? all.filter((e) => e.agentId === agentId) : all).slice(0, limit);
    sendJson(res, 200, { ok: true, entries, history: entries });
    return true;
  }

  const mapAdminSkillRow = (r: Record<string, unknown>) => {
    const id = String(r.id);
    let pendingReviewCount = 0;
    try {
      const pend = deps.db.db
        .prepare("SELECT COUNT(*) AS c FROM skill_reviews WHERE skill_id = ? AND status = 'pending'")
        .get(id) as { c: number } | undefined;
      pendingReviewCount = Number(pend?.c ?? 0);
    } catch {
      pendingReviewCount = 0;
    }
    return {
      id,
      agentId: r.agent_id ? String(r.agent_id) : null,
      name: String(r.name),
      description: String(r.description ?? ''),
      content: String(r.content ?? ''),
      published: Boolean(r.published),
      version: Number(r.version ?? 1),
      authorType: String(r.author_type ?? 'user'),
      turnId: r.turn_id ? String(r.turn_id) : null,
      pendingReviewCount,
      createdAtMs: Number(r.created_at_ms),
      updatedAtMs: Number(r.updated_at_ms),
    };
  };

  if (sub === '/skills' && (method === 'GET' || method === 'POST')) {
    if (method === 'GET') {
      const agentId = url.searchParams.get('agentId');
      if (agentId) {
        deps.auth.assertAgentAccess(auth, agentId);
        const rows = deps.db.db
          .prepare('SELECT * FROM skills WHERE agent_id = ? OR agent_id IS NULL ORDER BY updated_at_ms DESC')
          .all(agentId) as Record<string, unknown>[];
        sendJson(res, 200, { ok: true, skills: rows.map(mapAdminSkillRow) });
        return true;
      }
      const ownedAgentIds = new Set(deps.db.listOwnedAgentRecords(auth.user.id).map((a) => a.id));
      const rows = (
        deps.db.db.prepare('SELECT * FROM skills ORDER BY updated_at_ms DESC').all() as Record<string, unknown>[]
      ).filter((r) => r.agent_id == null || ownedAgentIds.has(String(r.agent_id)));
      sendJson(res, 200, { ok: true, skills: rows.map(mapAdminSkillRow) });
      return true;
    }
    const body = (await readJson(req, 256 * 1024)) as Record<string, unknown>;
    const agentId = typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : null;
    if (agentId) deps.auth.assertAgentAccess(auth, agentId);
    const id = uuid();
    const now = Date.now();
    const name = String(body.name ?? 'Skill').trim() || 'Skill';
    const description = String(body.description ?? '');
    const content = String(body.content ?? body.instructions ?? '');
    const published = body.published !== undefined ? (body.published ? 1 : 0) : (body.enabled !== undefined ? (body.enabled ? 1 : 0) : 0);
    const authorType = typeof body.authorType === 'string' ? body.authorType : 'admin';
    const turnId = typeof body.turnId === 'string' ? body.turnId : null;
    deps.db.db
      .prepare(
        'INSERT INTO skills (id, agent_id, name, description, content, published_by_user_id, published, version, author_type, turn_id, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)',
      )
      .run(id, agentId, name, description, content, auth.user.id, published, authorType, turnId, now, now);
    deps.db.db
      .prepare(
        'INSERT INTO skill_revisions (id, skill_id, version, content, summary, author_id, published, created_at_ms) VALUES (?, ?, 1, ?, ?, ?, ?, ?)',
      )
      .run(uuid(), id, content, 'Initial revision', auth.user.id, published, now);
    const created = deps.db.db.prepare('SELECT * FROM skills WHERE id = ?').get(id) as Record<string, unknown>;
    sendJson(res, 201, { ok: true, skill: mapAdminSkillRow(created) });
    return true;
  }

  if (sub === '/skills/reviews' && method === 'GET') {
    const agentId = url.searchParams.get('agentId');
    const status = url.searchParams.get('status');
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (agentId) {
      clauses.push('sr.agent_id = ?');
      params.push(agentId);
    }
    if (status) {
      clauses.push('sr.status = ?');
      params.push(status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = deps.db.db
      .prepare(
        `SELECT sr.*, CASE WHEN sr.skill_id IS NOT NULL AND s.agent_id IS NULL THEN 1 ELSE 0 END AS is_global_skill, g.name AS agent_name
         FROM skill_reviews sr
         LEFT JOIN agents g ON g.id = sr.agent_id
         LEFT JOIN skills s ON s.id = sr.skill_id
         ${where}
         ORDER BY sr.created_at_ms DESC LIMIT 200`,
      )
      .all(...params) as Record<string, unknown>[];
    sendJson(res, 200, { ok: true, reviews: rows.map(mapSkillReviewRow) });
    return true;
  }

  const adminSkillReviewActionMatch = /^\/skills\/reviews\/([^/]+)\/(approve|reject)$/.exec(sub);
  if (adminSkillReviewActionMatch && method === 'POST') {
    const reviewId = decodeURIComponent(adminSkillReviewActionMatch[1]!);
    const action = adminSkillReviewActionMatch[2] === 'approve' ? 'approved' : 'rejected';
    const review = applySkillReviewDecision(deps, reviewId, action, auth.user.id, auth.user.role);
    sendJson(res, 200, { ok: true, review });
    return true;
  }

  const skillItemMatch = /^\/skills\/([^/]+)$/.exec(sub);
  if (skillItemMatch) {
    const skillId = decodeURIComponent(skillItemMatch[1]!);
    const row = deps.db.db.prepare('SELECT * FROM skills WHERE id = ?').get(skillId) as Record<string, unknown> | undefined;
    if (!row) throw notFound(`skill not found: ${skillId}`);
    if (row.agent_id != null) deps.auth.assertAgentAccess(auth, String(row.agent_id));
    if (method === 'GET') {
      sendJson(res, 200, { ok: true, skill: mapAdminSkillRow(row) });
      return true;
    }
    if (method === 'PATCH' || method === 'PUT') {
      const body = (await readJson(req, 256 * 1024)) as Record<string, unknown>;
      const maxVer = (
        deps.db.db.prepare('SELECT COALESCE(MAX(version), 0) AS m FROM skill_revisions WHERE skill_id = ?').get(skillId) as {
          m: number;
        }
      ).m;
      const currentVer = Number(row.version ?? maxVer ?? 1);
      if (typeof body.expectedVersion === 'number' && body.expectedVersion !== currentVer) {
        throw conflict(`skill version mismatch: expected ${body.expectedVersion}, actual ${currentVer}`);
      }
      const now = Date.now();
      const nextVer = Math.max(maxVer, currentVer) + 1;
      const nextAgentId =
        body.agentId === null
          ? null
          : typeof body.agentId === 'string' && body.agentId.trim()
            ? body.agentId.trim()
            : row.agent_id
              ? String(row.agent_id)
              : null;
      if (nextAgentId) deps.auth.assertAgentAccess(auth, nextAgentId);
      const nextName = typeof body.name === 'string' ? body.name.trim() || String(row.name) : String(row.name);
      const nextDesc = typeof body.description === 'string' ? body.description : String(row.description ?? '');
      const nextContent =
        typeof body.content === 'string'
          ? body.content
          : typeof body.instructions === 'string'
            ? body.instructions
            : String(row.content ?? '');
      const nextPublished =
        body.published !== undefined
          ? (body.published ? 1 : 0)
          : body.enabled !== undefined
            ? (body.enabled ? 1 : 0)
            : Number(row.published ?? 0);
      deps.db.db
        .prepare(
          'UPDATE skills SET agent_id = ?, name = ?, description = ?, content = ?, published = ?, version = ?, updated_at_ms = ? WHERE id = ?',
        )
        .run(nextAgentId, nextName, nextDesc, nextContent, nextPublished, nextVer, now, skillId);
      deps.db.db
        .prepare(
          'INSERT INTO skill_revisions (id, skill_id, version, content, summary, author_id, published, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          uuid(),
          skillId,
          nextVer,
          nextContent,
          typeof body.summary === 'string' ? body.summary : `Updated v${nextVer}`,
          auth.user.id,
          nextPublished,
          now,
        );
      const updated = deps.db.db.prepare('SELECT * FROM skills WHERE id = ?').get(skillId) as Record<string, unknown>;
      sendJson(res, 200, { ok: true, skill: mapAdminSkillRow(updated) });
      return true;
    }
    if (method === 'DELETE') {
      deps.db.db.prepare('DELETE FROM skills WHERE id = ?').run(skillId);
      sendJson(res, 200, { ok: true, id: skillId });
      return true;
    }
  }

  if (sub === '/automations' && (method === 'GET' || method === 'POST')) {
    if (method === 'GET') {
      const agentId = url.searchParams.get('agentId');
      if (agentId) {
        deps.auth.assertAgentAccess(auth, agentId);
        sendJson(res, 200, { ok: true, automations: deps.scheduler.listForAgent(agentId) });
        return true;
      }
      sendJson(res, 200, { ok: true, automations: deps.scheduler.listAll(auth.user.id) });
      return true;
    }
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const agentId = String(body.agentId ?? 'main').trim() || 'main';
    deps.auth.assertAgentAccess(auth, agentId);
    const name = String(body.name ?? '').trim() || 'Routine';
    const rawSchedule =
      body.schedule && typeof body.schedule === 'object' && !Array.isArray(body.schedule)
        ? (body.schedule as Record<string, unknown>)
        : undefined;
    const rawTrigger =
      typeof body.triggerType === 'string'
        ? body.triggerType
        : typeof rawSchedule?.kind === 'string'
          ? rawSchedule.kind
          : undefined;
    if (
      rawTrigger !== undefined &&
      rawTrigger !== 'cron' &&
      rawTrigger !== 'webhook' &&
      rawTrigger !== 'event' &&
      rawTrigger !== 'manual'
    ) {
      throw badRequest('triggerType must be cron, webhook, event, or manual');
    }
    const triggerType = (rawTrigger ?? 'cron') as 'cron' | 'webhook' | 'event' | 'manual';
    const timeZone =
      typeof body.timeZone === 'string'
        ? body.timeZone
        : typeof rawSchedule?.timeZone === 'string'
          ? rawSchedule.timeZone
          : undefined;
    const cron =
      triggerType !== 'cron'
        ? ''
        : String(
            body.cron ??
              rawSchedule?.cron ??
              (typeof body.schedule === 'string' ? body.schedule : ''),
          ).trim();
    const prompt = String(body.prompt ?? '').trim();
    if (triggerType === 'cron' && (!cron || !isValidCron(cron))) throw badRequest('invalid cron expression');
    if (!prompt) throw badRequest('prompt is required');
    const created = deps.scheduler.createAutomation(agentId, {
      name,
      triggerType,
      cron,
      timeZone,
      scheduleMeta: body.scheduleMeta && typeof body.scheduleMeta === 'object' ? (body.scheduleMeta as Record<string, unknown>) : undefined,
      triggerPresentation: typeof body.triggerPresentation === 'string' ? body.triggerPresentation : undefined,
      triggerDescription: typeof body.triggerDescription === 'string' ? body.triggerDescription : undefined,
      eventTrigger: body.eventTrigger && typeof body.eventTrigger === 'object' ? (body.eventTrigger as Record<string, unknown>) : undefined,
      deliveryTarget: typeof body.deliveryTarget === 'string' ? body.deliveryTarget : undefined,
      prompt,
      enabled: body.enabled !== false,
    });
    sendJson(res, 201, { ok: true, automation: created });
    return true;
  }

  const autoItemMatch = /^\/automations\/([^/]+)(\/run|\/runs)?$/.exec(sub);
  if (autoItemMatch) {
    const autoId = decodeURIComponent(autoItemMatch[1]!);
    const autoSub = autoItemMatch[2] ?? '';
    const autoRow = deps.db.db.prepare('SELECT agent_id FROM automations WHERE id = ?').get(autoId) as
      | { agent_id: string }
      | undefined;
    if (!autoRow) throw notFound(`automation not found: ${autoId}`);
    deps.auth.assertAgentAccess(auth, autoRow.agent_id);
    if (autoSub === '/runs' && method === 'GET') {
      sendJson(
        res,
        200,
        deps.scheduler.listRuns(autoId, {
          cursor: url.searchParams.get('cursor') ?? undefined,
          limit: Number(url.searchParams.get('limit') ?? 30) || 30,
        }),
      );
      return true;
    }
    if (autoSub === '/run' && method === 'POST') {
      await deps.scheduler.triggerNow(autoRow.agent_id, autoId, undefined, 'manual');
      sendJson(res, 200, { ok: true, id: autoId, triggered: true });
      return true;
    }
    if (!autoSub && method === 'GET') {
      sendJson(res, 200, { ok: true, automation: deps.scheduler.getAutomation(autoRow.agent_id, autoId) });
      return true;
    }
    if (!autoSub && (method === 'PATCH' || method === 'PUT')) {
      const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
      const rawSchedule =
        body.schedule && typeof body.schedule === 'object' && !Array.isArray(body.schedule)
          ? (body.schedule as Record<string, unknown>)
          : undefined;
      const rawTrigger =
        typeof body.triggerType === 'string'
          ? body.triggerType
          : typeof rawSchedule?.kind === 'string'
            ? rawSchedule.kind
            : undefined;
      if (
        rawTrigger !== undefined &&
        rawTrigger !== 'cron' &&
        rawTrigger !== 'webhook' &&
        rawTrigger !== 'event' &&
        rawTrigger !== 'manual'
      ) {
        throw badRequest('triggerType must be cron, webhook, event, or manual');
      }
      const triggerType = rawTrigger as 'cron' | 'webhook' | 'event' | 'manual' | undefined;
      const timeZone =
        typeof body.timeZone === 'string'
          ? body.timeZone
          : typeof rawSchedule?.timeZone === 'string'
            ? rawSchedule.timeZone
            : undefined;
      const cron =
        typeof body.cron === 'string'
          ? body.cron
          : typeof rawSchedule?.cron === 'string'
            ? rawSchedule.cron
            : undefined;
      if ((triggerType === undefined || triggerType === 'cron') && typeof cron === 'string' && cron.trim().length > 0 && !isValidCron(cron)) {
        throw badRequest('invalid cron expression');
      }
      const updated = deps.scheduler.updateAutomation(autoRow.agent_id, autoId, {
        name: typeof body.name === 'string' ? body.name : undefined,
        triggerType,
        cron,
        timeZone,
        scheduleMeta: body.scheduleMeta && typeof body.scheduleMeta === 'object' ? (body.scheduleMeta as Record<string, unknown>) : undefined,
        triggerPresentation: typeof body.triggerPresentation === 'string' ? body.triggerPresentation : undefined,
        triggerDescription: typeof body.triggerDescription === 'string' ? body.triggerDescription : undefined,
        eventTrigger: body.eventTrigger && typeof body.eventTrigger === 'object' ? (body.eventTrigger as Record<string, unknown>) : undefined,
        deliveryTarget: typeof body.deliveryTarget === 'string' ? body.deliveryTarget : undefined,
        prompt: typeof body.prompt === 'string' ? body.prompt : undefined,
        enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
      });
      sendJson(res, 200, { ok: true, automation: updated });
      return true;
    }
    if (!autoSub && method === 'DELETE') {
      deps.scheduler.deleteAutomation(autoRow.agent_id, autoId);
      sendJson(res, 200, { ok: true, id: autoId });
      return true;
    }
  }

  if (sub === '/notifications/test' && method === 'POST') {
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const now = Date.now();
    const agentId = typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : 'main';
    const notif = {
      id: uuid(),
      type: 'test',
      agentId,
      title: typeof body.title === 'string' && body.title.trim() ? body.title.trim() : 'RokBot Test Notification',
      body:
        typeof body.body === 'string' && body.body.trim()
          ? body.body.trim()
          : 'This is a test notification sent from the Host Admin Console.',
      createdAt: new Date(now).toISOString(),
      deepLink: `/agents/${encodeURIComponent(agentId)}`,
    };
    const deliveredClients = deps.bus.hasForegroundClient(auth.user.id) ? 1 : 0;
    deps.bus.publishNotification(auth.user.id, notif);
    deps.bus.publish('notifications', { notification: notif, test: true }, { ownerUserId: auth.user.id, agentId });
    sendJson(res, 200, { ok: true, deliveredClients, notification: notif });
    return true;
  }

  if (sub === '/model' && method === 'GET') {
    const resp = deps.router.getPublicResponse(true);
    sendJson(res, 200, {
      ...resp,
      syncedCatalogs: deps.router.getSyncedCatalogV2(),
    });
    return true;
  }

  if (sub === '/model' && method === 'PUT') {
    const body = (await readJson(req, 512 * 1024)) as Record<string, unknown>;
    const updated = deps.router.updateConfig(body, Boolean(body.migrateLegacyRouting));
    syncBoundMediaFromModelConfig(deps.db);
    const reloaded = deps.hotReloadConfig?.('models');
    const omitCatalog = url.searchParams.get('omitCatalog') === '1';
    sendJson(res, 200, {
      ...updated,
      ...(!omitCatalog ? { syncedCatalogs: deps.router.getSyncedCatalogV2() } : {}),
      pid: reloaded?.pid ?? process.pid,
      uptimeSec: reloaded?.uptimeSec ?? Math.round(process.uptime()),
    });
    return true;
  }

  if (sub === '/model/pricing/status' && method === 'GET') {
    sendJson(res, 200, {
      ok: true,
      meta: getModelsDevCatalogMeta(deps.db.dataDir),
    });
    return true;
  }

  if (sub === '/model/pricing/sync' && method === 'POST') {
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const fetchFn = deps.fetchImpl ?? (globalThis.fetch as FetchLike);
    const result = await syncModelsDevCatalog(deps.db.dataDir, {
      fetchImpl: fetchFn as typeof fetch,
      force: body.force !== false,
    });
    if (result.ok) {
      deps.router.refreshExportedUsagePrices();
    }
    const resp = deps.router.getPublicResponse(true);
    sendJson(res, 200, {
      ok: result.ok,
      ...(result.error ? { error: result.error } : {}),
      meta: result.meta,
      config: resp.config,
      pricingCatalogMeta: resp.pricingCatalogMeta,
      syncedCatalogs: deps.router.getSyncedCatalogV2(),
    });
    return true;
  }

  if (sub === '/model/pricing/lookup' && method === 'GET') {
    const modelId = (url.searchParams.get('model') ?? '').trim();
    const providerId = (url.searchParams.get('providerId') ?? '').trim() || undefined;
    if (!modelId) throw badRequest('model is required');
    const { config } = deps.router.getPublicResponse(true);
    const provider = providerId ? config.providers.find((p) => p.id === providerId) : undefined;
    const syncedCatalogs = deps.router.getSyncedCatalogV2();
    const ref = resolveModelReference(modelId, {
      dataDir: deps.db.dataDir,
      providerId,
      provider,
      syncedCatalogs,
    });
    sendJson(res, 200, {
      ok: true,
      model: modelId,
      pricing: ref.pricing ?? null,
      contextWindowTokens: ref.contextWindowTokens ?? null,
      maxOutputTokens: ref.maxOutputTokens ?? null,
      source: ref.source ?? null,
    });
    return true;
  }

  const patchProfileMatch = /^\/model\/profiles\/([^/]+)$/.exec(sub);
  if (patchProfileMatch && method === 'PATCH') {
    const profileId = decodeURIComponent(patchProfileMatch[1]!);
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const patch: Parameters<typeof deps.router.updateProfileQuick>[1] = {};
    if (typeof body.name === 'string') patch.name = body.name;
    if (body.contextWindowTokens === null || typeof body.contextWindowTokens === 'number') {
      patch.contextWindowTokens = body.contextWindowTokens;
    }
    if (body.summaryThresholdTokens === null || typeof body.summaryThresholdTokens === 'number') {
      patch.summaryThresholdTokens = body.summaryThresholdTokens;
    }
    if (body.contextMode === 'auto' || body.contextMode === 'manual') {
      patch.contextMode = body.contextMode;
    }
    if (body.resetPricing === true || body.pricing === null) {
      patch.resetPricing = true;
    } else if (body.pricing && typeof body.pricing === 'object' && !Array.isArray(body.pricing)) {
      const po = body.pricing as Record<string, unknown>;
      patch.pricing = {
        input: Number(po.input),
        output: Number(po.output),
        ...(typeof po.cacheRead === 'number' ? { cacheRead: po.cacheRead } : {}),
        ...(typeof po.cacheWrite === 'number' ? { cacheWrite: po.cacheWrite } : {}),
        currency: po.currency === 'CNY' ? 'CNY' : 'USD',
        source: 'custom',
      };
    }
    const { profile, response } = deps.router.updateProfileQuick(profileId, patch);
    const reloaded = deps.hotReloadConfig?.('models');
    sendJson(res, 200, {
      ...response,
      profile,
      syncedCatalogs: deps.router.getSyncedCatalogV2(),
      pid: reloaded?.pid ?? process.pid,
      uptimeSec: reloaded?.uptimeSec ?? Math.round(process.uptime()),
    });
    return true;
  }

  if (sub === '/model/catalog' && method === 'POST') {
    await readJson(req, 32 * 1024);
    sendJson(res, 200, deps.router.listCatalog());
    return true;
  }

  if (sub === '/model/sync' && method === 'POST') {
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const result = await deps.router.syncCatalog({
      providerId: typeof body.providerId === 'string' ? body.providerId : undefined,
      apiFormat:
        body.apiFormat === 'openai' || body.apiFormat === 'openai-responses' || body.apiFormat === 'anthropic'
          ? body.apiFormat
          : undefined,
      baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : undefined,
      apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
      autoImportChatProfiles: Boolean(body.autoImportChatProfiles),
    });
    if (result.profilesUpdated) {
      deps.hotReloadConfig?.('models');
    }
    const syncedCatalogs = deps.router.getSyncedCatalogV2();
    sendJson(res, 200, {
      ...result,
      syncedCatalog: result.providerId ? (syncedCatalogs[result.providerId] ?? null) : null,
      ...(result.profilesUpdated ? { config: deps.router.getPublicResponse(true).config } : {}),
    });
    return true;
  }

  if (sub === '/model/providers/detect-protocol' && method === 'POST') {
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const fetchFn = deps.fetchImpl ?? (globalThis.fetch as FetchLike);
    const rawBaseUrl = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : '';
    if (!rawBaseUrl) throw badRequest('baseUrl is required');
    const cleanBase = rawBaseUrl.replace(/\/+$/, '');
    const baseNoV1 = cleanBase.replace(/\/v1$/i, '');
    const providerId = typeof body.providerId === 'string' ? body.providerId.trim() : '';
    const storedProv = providerId
      ? deps.db.getModelConfigRow().config.providers.find((p) => p.id === providerId)
      : undefined;
    const apiKey =
      (typeof body.apiKey === 'string' && body.apiKey.trim() ? body.apiKey.trim().replace(/^bearer\s+/i, '').trim() : '') ||
      (storedProv ? resolveActiveProviderCredentials(storedProv).apiKey : '') ||
      '';
    const defaultHdrs = resolveCommonProviderDefaultHeaders(cleanBase);
    if (cleanBase.toLowerCase().includes('openrouter.ai')) {
      defaultHdrs['HTTP-Referer'] ??= 'https://rokbot.dev';
      defaultHdrs['X-Title'] ??= 'RokBot';
    }
    const bodyHeaders: Record<string, string> = {};
    if (body.headers && typeof body.headers === 'object' && !Array.isArray(body.headers)) {
      for (const [hk, hv] of Object.entries(body.headers as Record<string, unknown>)) {
        const k = hk.trim();
        const v = String(hv ?? '').trim();
        if (k && v && !/[\r\n]/.test(k) && !/[\r\n]/.test(v)) bodyHeaders[k] = v;
      }
    }
    const extraHeaders = mergeProviderHeaders(defaultHdrs, bodyHeaders);

    // 1. Discover models from /models if available
    let discoveredModels: string[] = [];
    try {
      const mHeaders: Record<string, string> = { Accept: 'application/json', ...extraHeaders };
      if (apiKey) mHeaders.Authorization = `Bearer ${apiKey}`;
      const mr = await fetchFn(`${cleanBase}/models`, {
        method: 'GET',
        headers: mHeaders,
        signal: AbortSignal.timeout(5000),
      });
      if (mr.ok) {
        const mj = (await mr.json()) as { data?: Array<{ id?: unknown }>; models?: Array<{ id?: unknown } | string> };
        const arr = Array.isArray(mj.data) ? mj.data : Array.isArray(mj.models) ? mj.models : [];
        discoveredModels = arr
          .map((x) => (typeof x === 'string' ? x : String(x?.id ?? '')))
          .map((s) => s.trim())
          .filter(Boolean)
          .slice(0, 200);
      }
    } catch {
      // non-fatal
    }

    const probeModel =
      (typeof body.model === 'string' && body.model.trim()) ||
      discoveredModels[0] ||
      'gpt-4o-mini';

    const probeOne = async (
      format: 'openai' | 'openai-responses' | 'anthropic',
      url: string,
      headers: Record<string, string>,
      payload: unknown,
    ) => {
      const t0 = Date.now();
      try {
        const r = await fetchFn(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...extraHeaders, ...headers },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(6000),
        });
        const latencyMs = Date.now() - t0;
        const snippet = r.ok ? '' : (await r.text().catch(() => '')).replace(/\s+/g, ' ').trim().slice(0, 140);
        const modelErrHint = r.status === 400 && /model|not found|does not exist|unsupported/i.test(snippet);
        return { format, ok: r.ok, status: r.status, latencyMs, modelErrHint, ...(snippet ? { error: snippet } : {}) };
      } catch (err) {
        return {
          format,
          ok: false,
          status: 0,
          latencyMs: Date.now() - t0,
          modelErrHint: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    };

    const results = await Promise.all([
      probeOne(
        'openai',
        `${cleanBase}/chat/completions`,
        apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
        { model: probeModel, messages: [{ role: 'user', content: 'hi' }], max_tokens: 1, stream: false },
      ),
      probeOne(
        'openai-responses',
        `${cleanBase}/responses`,
        apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
        { model: probeModel, input: 'hi', max_output_tokens: 16, stream: false },
      ),
      probeOne(
        'anthropic',
        `${baseNoV1}/v1/messages`,
        {
          'anthropic-version': '2023-06-01',
          ...(apiKey ? { 'x-api-key': apiKey, ...(cleanBase.toLowerCase().includes('openrouter.ai') ? { Authorization: `Bearer ${apiKey}` } : {}) } : {}),
        },
        { model: probeModel, max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] },
      ),
    ]);

    const exactHit = results.find((r) => r.ok);
    const hintHit = !exactHit ? results.find((r) => r.modelErrHint) : undefined;
    const detectedFormat = exactHit?.format ?? hintHit?.format ?? null;

    sendJson(res, 200, {
      ok: Boolean(detectedFormat),
      detectedFormat,
      probeModel,
      results,
      discoveredModels,
    });
    return true;
  }

  if (sub === '/model/providers/test-models' && method === 'POST') {
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const fetchFn = deps.fetchImpl ?? (globalThis.fetch as FetchLike);
    const rawBaseUrl = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : '';
    if (!rawBaseUrl) throw badRequest('baseUrl is required');
    const cleanBase = rawBaseUrl.replace(/\/+$/, '');
    const baseNoV1 = cleanBase.replace(/\/v1$/i, '');
    const rawFmt = String(body.apiFormat ?? 'openai').trim();
    const apiFormat: 'openai' | 'openai-responses' | 'anthropic' =
      rawFmt === 'openai-responses' || rawFmt === 'anthropic' ? rawFmt : 'openai';
    const providerId = typeof body.providerId === 'string' ? body.providerId.trim() : '';
    const storedProv = providerId
      ? deps.db.getModelConfigRow().config.providers.find((p) => p.id === providerId)
      : undefined;
    const apiKey =
      (typeof body.apiKey === 'string' && body.apiKey.trim() ? body.apiKey.trim().replace(/^bearer\s+/i, '').trim() : '') ||
      (storedProv ? resolveActiveProviderCredentials(storedProv).apiKey : '') ||
      '';
    const defaultHdrs = resolveCommonProviderDefaultHeaders(cleanBase);
    if (cleanBase.toLowerCase().includes('openrouter.ai')) {
      defaultHdrs['HTTP-Referer'] ??= 'https://rokbot.dev';
      defaultHdrs['X-Title'] ??= 'RokBot';
    }
    const bodyHeaders: Record<string, string> = {};
    if (body.headers && typeof body.headers === 'object' && !Array.isArray(body.headers)) {
      for (const [hk, hv] of Object.entries(body.headers as Record<string, unknown>)) {
        const k = hk.trim();
        const v = String(hv ?? '').trim();
        if (k && v && !/[\r\n]/.test(k) && !/[\r\n]/.test(v)) bodyHeaders[k] = v;
      }
    }
    const extraHeaders = mergeProviderHeaders(defaultHdrs, bodyHeaders);
    const mergedExtraEndpoints: Record<string, string> = { ...(storedProv?.extraEndpoints ?? {}) };
    if (body.extraEndpoints && typeof body.extraEndpoints === 'object' && !Array.isArray(body.extraEndpoints)) {
      for (const [ek, ev] of Object.entries(body.extraEndpoints as Record<string, unknown>)) {
        const v = typeof ev === 'string' ? ev.trim() : '';
        if (v) mergedExtraEndpoints[ek] = v;
      }
    }
    const rawModels = Array.isArray(body.models) ? body.models.map((m) => String(m ?? '').trim()).filter(Boolean) : [];
    const models = Array.from(new Set(rawModels)).slice(0, 20);
    if (models.length === 0) throw badRequest('models must contain at least 1 model id');

    const testOne = async (model: string) => {
      const t0 = Date.now();
      const decisionKind = detectDecisionProviderKind(
        {
          apiFormat,
          baseUrl: cleanBase,
          oauthProviderId: storedProv?.oauthProviderId,
          extraEndpoints: mergedExtraEndpoints,
        },
        model,
      );
      if (decisionKind !== 'chat-classifier' || classifyModelModality(model) === 'decision') {
        if (decisionKind !== 'chat-classifier') {
          const epOverride = mergedExtraEndpoints.decision;
          const decisionProv = createDedicatedDecisionProvider(
            decisionKind,
            {
              id: providerId || 'inline-test',
              model,
              baseUrl: cleanBase,
              ...(apiKey ? { apiKey } : {}),
              ...(Object.keys(extraHeaders).length > 0 ? { headers: extraHeaders } : {}),
              ...(epOverride ? { endpointUrl: epOverride } : {}),
            },
            fetchFn,
          );
          try {
            await decisionProv.decide({
              instruction: 'Connectivity check. Reply OK.',
              input: 'Health check ping',
              candidates: ['OK', 'FAIL'],
              timeoutMs: 12_000,
            });
            return { model, ok: true, status: 200, latencyMs: Date.now() - t0 };
          } catch (err) {
            const st = err instanceof ProviderError && err.status !== null ? err.status : 0;
            const msg = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').trim().slice(0, 140);
            return { model, ok: false, status: st, latencyMs: Date.now() - t0, error: msg || 'Decision check failed' };
          }
        }
      }
      let targetUrl = `${cleanBase}/chat/completions`;
      let headers: Record<string, string> = { 'Content-Type': 'application/json', ...extraHeaders };
      let payload: unknown = { model, messages: [{ role: 'user', content: 'hi' }], max_tokens: 1, stream: false };
      if (apiFormat === 'openai-responses') {
        targetUrl = `${cleanBase}/responses`;
        if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
        payload = { model, input: 'hi', max_output_tokens: 16, stream: false };
      } else if (apiFormat === 'anthropic') {
        targetUrl = `${baseNoV1}/v1/messages`;
        headers['anthropic-version'] = '2023-06-01';
        if (apiKey) {
          headers['x-api-key'] = apiKey;
          if (cleanBase.toLowerCase().includes('openrouter.ai')) {
            headers.Authorization = `Bearer ${apiKey}`;
          }
        }
        payload = { model, max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] };
      } else if (apiKey) {
        headers.Authorization = `Bearer ${apiKey}`;
      }
      try {
        const r = await fetchFn(targetUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(12_000),
        });
        const latencyMs = Date.now() - t0;
        if (r.ok) return { model, ok: true, status: r.status, latencyMs };
        const snippet = (await r.text().catch(() => '')).replace(/\s+/g, ' ').trim().slice(0, 140);
        return { model, ok: false, status: r.status, latencyMs, error: snippet || `HTTP ${r.status}` };
      } catch (err) {
        return {
          model,
          ok: false,
          status: 0,
          latencyMs: Date.now() - t0,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    };

    const results: Array<{ model: string; ok: boolean; status: number; latencyMs: number; error?: string }> = [];
    for (let i = 0; i < models.length; i += 3) {
      const batch = await Promise.all(models.slice(i, i + 3).map(testOne));
      results.push(...batch);
    }
    sendJson(res, 200, { ok: true, results });
    return true;
  }

  if (sub === '/model/providers/fetch-icon' && method === 'POST') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const fetchFn = deps.fetchImpl ?? (globalThis.fetch as FetchLike);
    const rawBaseUrl = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : '';
    let parsed: URL;
    try {
      parsed = new URL(rawBaseUrl);
    } catch {
      sendJson(res, 200, { ok: false, error: 'Invalid baseUrl' });
      return true;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      sendJson(res, 200, { ok: false, error: 'Only http/https URLs are supported' });
      return true;
    }
    const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const isUnsafeHost = async (host: string): Promise<boolean> => {
      if (!host || isForbiddenHostname(host)) return true;
      const ipVer = net.isIP(host);
      if (ipVer === 4) return isBlockedIpv4(host);
      if (ipVer === 6) return isBlockedIpv6(host);
      if (deps.fetchImpl) return false;
      try {
        const addrs = await dns.promises.lookup(host, { all: true });
        return addrs.some((a) => (a.family === 4 ? isBlockedIpv4(a.address) : isBlockedIpv6(a.address)));
      } catch {
        return true;
      }
    };
    if (await isUnsafeHost(hostname)) {
      sendJson(res, 200, { ok: false, error: 'Private or local hostnames are blocked' });
      return true;
    }

    const MAX_ICON_BYTES = 48 * 1024;
    const tryIconUrl = async (iconUrl: string): Promise<{ dataUrl: string; sourceUrl: string } | null> => {
      try {
        const iu = new URL(iconUrl);
        if (iu.protocol !== 'http:' && iu.protocol !== 'https:') return null;
        const ih = iu.hostname.replace(/^\[|\]$/g, '').toLowerCase();
        if (ih !== hostname && (await isUnsafeHost(ih))) return null;
        const r = await fetchFn(iu.toString(), { method: 'GET', signal: AbortSignal.timeout(5000) });
        if (!r.ok) return null;
        const ct = (r.headers.get('content-type') || '').split(';')[0]!.trim().toLowerCase();
        const buf = Buffer.from(await r.arrayBuffer());
        if (buf.length === 0 || buf.length > MAX_ICON_BYTES) return null;
        const isImgCt = ct.startsWith('image/') || ct === 'image/x-icon';
        const looksPng = buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
        const looksIco = buf.length >= 4 && buf[0] === 0 && buf[1] === 0 && buf[2] === 1 && buf[3] === 0;
        const looksSvg = buf.subarray(0, 128).toString('utf8').toLowerCase().includes('<svg');
        const looksJpg = buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
        if (!isImgCt && !looksPng && !looksIco && !looksSvg && !looksJpg) return null;
        const mime = isImgCt
          ? ct
          : looksSvg
            ? 'image/svg+xml'
            : looksPng
              ? 'image/png'
              : looksJpg
                ? 'image/jpeg'
                : 'image/x-icon';
        return { dataUrl: `data:${mime};base64,${buf.toString('base64')}`, sourceUrl: iu.toString() };
      } catch {
        return null;
      }
    };

    const candidates = [
      `${parsed.origin}/favicon.svg`,
      `${parsed.origin}/apple-touch-icon.png`,
      `${parsed.origin}/favicon.ico`,
    ];
    for (const c of candidates) {
      const hit = await tryIconUrl(c);
      if (hit) {
        sendJson(res, 200, { ok: true, ...hit });
        return true;
      }
    }
    try {
      const htmlResp = await fetchFn(parsed.origin, { method: 'GET', signal: AbortSignal.timeout(5000) });
      if (htmlResp.ok) {
        const html = (await htmlResp.text()).slice(0, 64 * 1024);
        const m = /<link[^>]*rel=["'][^"']*icon[^"']*["'][^>]*href=["']([^"']+)["']/i.exec(html) ||
          /<link[^>]*href=["']([^"']+)["'][^>]*rel=["'][^"']*icon[^"']*["']/i.exec(html);
        if (m?.[1]) {
          const hit = await tryIconUrl(new URL(m[1], parsed.origin).toString());
          if (hit) {
            sendJson(res, 200, { ok: true, ...hit });
            return true;
          }
        }
      }
    } catch {
      // ignore fallback HTML fetch error
    }
    sendJson(res, 200, { ok: false, error: 'No favicon found at origin' });
    return true;
  }

  const provCreditsMatch = /^\/model\/providers\/([^/]+)\/credits$/.exec(sub);
  if (provCreditsMatch && method === 'POST') {
    const providerId = decodeURIComponent(provCreditsMatch[1]!);
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const fetchFn = deps.fetchImpl ?? (globalThis.fetch as FetchLike);
    const { config: rawCfg } = deps.db.getModelConfigRow();
    const provider = rawCfg.providers.find((p) => p.id === providerId);
    if (!provider) throw notFound(`provider not found: ${providerId}`);

    const keyId = typeof body.keyId === 'string' && body.keyId.trim() ? body.keyId.trim() : undefined;
    const matchedKeyEntry = keyId
      ? (provider.apiKeys ?? []).find((k) => k.id === keyId)
      : undefined;
    const apiKey =
      matchedKeyEntry?.apiKey?.trim() ||
      resolveActiveProviderCredentials(provider).apiKey ||
      '';
    if (!apiKey) {
      sendJson(res, 200, { ok: false, error: '未配置 API Key，无法查询余额' });
      return true;
    }
    if (/^https?:\/\//i.test(apiKey)) {
      sendJson(res, 200, { ok: false, error: '当前 API Key 误填为网址，请点击编辑替换为有效密钥 (sk-or-v1-...)' });
      return true;
    }
    const cleanBase = provider.baseUrl.replace(/\/+$/, '');
    const creditsUrl = cleanBase.includes('openrouter.ai')
      ? `${getOriginOrCleanBase(cleanBase)}/api/v1/credits`
      : `${cleanBase}/credits`;
    try {
      const r = await fetchFn(creditsUrl, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: 'application/json',
          ...resolveCommonProviderDefaultHeaders(cleanBase),
          ...(cleanBase.includes('openrouter.ai') ? { 'HTTP-Referer': 'https://rokbot.dev', 'X-Title': 'RokBot' } : {}),
        },
        signal: AbortSignal.timeout(8_000),
      });
      if (!r.ok) {
        const rawTxt = await r.text().catch(() => '');
        let errMsg = '';
        if (rawTxt) {
          try {
            const parsedErr = JSON.parse(rawTxt) as { error?: { message?: unknown } | string; message?: unknown };
            if (typeof parsedErr?.error === 'string') errMsg = parsedErr.error;
            else if (parsedErr?.error && typeof parsedErr.error === 'object' && typeof parsedErr.error.message === 'string') {
              errMsg = parsedErr.error.message;
            } else if (typeof parsedErr?.message === 'string') {
              errMsg = parsedErr.message;
            }
          } catch {
            // fallback to plain snippet
          }
        }
        sendJson(res, 200, { ok: false, status: r.status, error: (errMsg || rawTxt.slice(0, 160) || `HTTP ${r.status}`).slice(0, 200) });
        return true;
      }
      const j = (await r.json()) as {
        data?: { total_credits?: unknown; total_usage?: unknown };
        total_credits?: unknown;
        total_usage?: unknown;
      };
      const totalCredits = Number(j?.data?.total_credits ?? j?.total_credits ?? 0);
      const totalUsage = Number(j?.data?.total_usage ?? j?.total_usage ?? 0);
      const remainingCredits = Math.max(0, totalCredits - totalUsage);
      sendJson(res, 200, {
        ok: true,
        totalCredits: Number.isFinite(totalCredits) ? totalCredits : 0,
        totalUsage: Number.isFinite(totalUsage) ? totalUsage : 0,
        remainingCredits: Number.isFinite(remainingCredits) ? remainingCredits : 0,
      });
    } catch (err) {
      sendJson(res, 200, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  const provApplyDefaultMatch = /^\/model\/providers\/([^/]+)\/apply-default$/.exec(sub);
  if (provApplyDefaultMatch && method === 'POST') {
    const providerId = decodeURIComponent(provApplyDefaultMatch[1]!);
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const target = String(body.target ?? '').trim() as 'chat' | 'decision' | 'image' | 'video' | 'stt' | 'tts' | 'realtime';
    const model = String(body.model ?? '').trim();
    const displayName = typeof body.displayName === 'string' && body.displayName.trim() ? body.displayName.trim() : model;
    const voice = typeof body.voice === 'string' && body.voice.trim() ? body.voice.trim() : undefined;
    if (!['chat', 'decision', 'image', 'video', 'stt', 'tts', 'realtime'].includes(target)) {
      throw badRequest(`invalid target: ${target}`);
    }
    if (!model) throw badRequest('model is required');

    const { config: rawCfg } = deps.db.getModelConfigRow();
    const provider = rawCfg.providers.find((p) => p.id === providerId);
    if (!provider) throw notFound(`provider not found: ${providerId}`);

    if (target === 'chat') {
      let profileId = '';
      const synced = deps.router.getSyncedCatalogV2()[providerId]?.models ?? [];
      const meta = synced.find((m) => m.id === model);
      deps.db.mutateModelConfig((cfg) => {
        let prof = cfg.profiles.find((pr) => pr.providerId === providerId && pr.model === model);
        if (!prof) {
          const ctx = meta?.contextWindowTokens ?? 128_000;
          const inferredEfforts =
            meta?.efforts && meta.efforts.length > 0
              ? meta.efforts
              : resolveModelCapabilities(model).efforts;
          prof = {
            id: `prof-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
            name: `${provider.name} · ${meta?.displayName || displayName}`,
            providerId,
            model,
            efforts: (inferredEfforts.length > 0
              ? ['default', ...inferredEfforts.filter((e) => e !== 'default')]
              : ['default', 'low', 'medium', 'high']) as EffortLevel[],
            contextWindowTokens: ctx,
            summaryThresholdTokens: Math.round(ctx * 0.75),
          };
          cfg.profiles.push(prof);
        }
        profileId = prof.id;
        cfg.defaultRoute = {
          profileId: prof.id,
          effort: cfg.defaultRoute?.effort ?? 'default',
          fallbacks: cfg.defaultRoute?.fallbacks ?? [],
        };
        return { config: cfg };
      });
      const reloaded = deps.hotReloadConfig?.('models');
      const modelResp = deps.router.getPublicResponse(true);
      sendJson(res, 200, {
        ok: true,
        target: 'chat',
        providerId,
        model,
        profileId,
        config: modelResp.config,
        pid: reloaded?.pid ?? process.pid,
      });
      return true;
    }

    if (target === 'decision') {
      let profileId = '';
      const synced = deps.router.getSyncedCatalogV2()[providerId]?.models ?? [];
      const meta = synced.find((m) => m.id === model);
      deps.router.addCustomCatalogModel(providerId, {
        model,
        modality: 'decision',
        displayName: meta?.displayName || displayName,
        enableProfile: false,
      });
      deps.db.mutateModelConfig((cfg) => {
        let prof = cfg.profiles.find((pr) => pr.providerId === providerId && pr.model === model);
        if (!prof) {
          const ctx = meta?.contextWindowTokens ?? 128_000;
          prof = {
            id: `prof-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
            name: `${provider.name} · ${meta?.displayName || displayName}`,
            providerId,
            model,
            efforts: ['default', 'low', 'medium', 'high'],
            contextWindowTokens: ctx,
            summaryThresholdTokens: Math.round(ctx * 0.75),
          };
          cfg.profiles.push(prof);
        }
        profileId = prof.id;
        cfg.scenarioRoutes = {
          ...(cfg.scenarioRoutes ?? {}),
          decisionGate: {
            profileId: prof.id,
            effort: cfg.scenarioRoutes?.decisionGate?.effort ?? 'default',
          },
        };
        return { config: cfg };
      });
      const reloaded = deps.hotReloadConfig?.('models');
      const modelResp = deps.router.getPublicResponse(true);
      sendJson(res, 200, {
        ok: true,
        target: 'decision',
        providerId,
        model,
        profileId,
        config: modelResp.config,
        syncedCatalogs: deps.router.getSyncedCatalogV2(),
        pid: reloaded?.pid ?? process.pid,
      });
      return true;
    }

    const curRaw = deps.db.getJsonScope<Record<string, unknown>>('media_config', {});
    const cur = normalizeMediaConfig(curRaw);
    const next: Record<string, unknown> = { ...cur, updatedAtMs: Date.now() };
    const cleanBase = provider.baseUrl.replace(/\/+$/, '');
    const providerKind = detectMediaProviderKind(cleanBase, provider.oauthProviderId, provider.id);
    const provKey = provider.authType === 'oauth' ? '' : (resolveActiveProviderCredentials(provider).apiKey ?? '');
    const oauthAcctId = provider.authType === 'oauth' ? (provider.oauthAccountId ?? '') : '';

    if (target === 'image') {
      const derived = deriveMediaEndpointForProvider('imageGen', providerKind, cleanBase);
      next.imageGen = resolveMediaSectionFromModelProvider(deps.db, 'imageGen', cur.imageGen as Record<string, unknown>, {
        enabled: true,
        provider: providerKind,
        providerId: provider.id,
        providerName: provider.name,
        oauthAccountId: oauthAcctId,
        baseUrl: derived.baseUrl,
        endpoint: derived.endpoint,
        model,
        ...(provKey ? { apiKey: provKey } : { clearApiKey: !provKey }),
      });
    } else if (target === 'video') {
      const derived = deriveMediaEndpointForProvider('videoGen', providerKind, cleanBase);
      next.videoGen = resolveMediaSectionFromModelProvider(deps.db, 'videoGen', cur.videoGen as Record<string, unknown>, {
        enabled: true,
        provider: providerKind,
        providerId: provider.id,
        providerName: provider.name,
        oauthAccountId: oauthAcctId,
        baseUrl: derived.baseUrl,
        endpoint: derived.endpoint,
        model,
        ...(provKey ? { apiKey: provKey } : { clearApiKey: !provKey }),
      });
    } else if (target === 'stt') {
      const derived = deriveMediaEndpointForProvider('stt', providerKind, cleanBase);
      const sttEndpoint =
        providerKind === 'openai-codex' || model === 'codex-transcribe'
          ? 'https://chatgpt.com/backend-api/transcribe'
          : derived.endpoint;
      next.stt = resolveMediaSectionFromModelProvider(deps.db, 'stt', cur.stt as Record<string, unknown>, {
        enabled: true,
        provider: providerKind,
        providerId: provider.id,
        providerName: provider.name,
        oauthAccountId: oauthAcctId,
        baseUrl: derived.baseUrl,
        endpoint: sttEndpoint,
        model,
        ...(provKey ? { apiKey: provKey } : { clearApiKey: !provKey }),
      });
    } else if (target === 'tts') {
      const derived = deriveMediaEndpointForProvider('tts', providerKind, cleanBase);
      const ttsDesc = getMediaProviderDescriptor(providerKind);
      next.tts = resolveMediaSectionFromModelProvider(deps.db, 'tts', cur.tts as Record<string, unknown>, {
        enabled: true,
        provider: providerKind,
        providerId: provider.id,
        providerName: provider.name,
        oauthAccountId: oauthAcctId,
        baseUrl: derived.baseUrl,
        endpoint: derived.endpoint,
        model,
        ...(voice ? { voice, ...(ttsDesc?.tts?.clearRedundantVoice ? { referenceId: voice } : {}) } : {}),
        ...(provKey ? { apiKey: provKey } : { clearApiKey: !provKey }),
      });
    } else if (target === 'realtime') {
      const derived = deriveMediaEndpointForProvider('realtimeVoice', providerKind, cleanBase);
      next.realtimeVoice = resolveMediaSectionFromModelProvider(deps.db, 'realtimeVoice', cur.realtimeVoice as Record<string, unknown>, {
        enabled: true,
        provider: providerKind,
        providerId: provider.id,
        providerName: provider.name,
        oauthAccountId: oauthAcctId,
        baseUrl: derived.baseUrl,
        url: derived.url || derived.baseUrl,
        endpoint: derived.endpoint,
        model,
        ...(voice ? { voice } : {}),
        ...(provKey ? { apiKey: provKey } : { clearApiKey: !provKey }),
      });
    }

    deps.db.setJsonScope('media_config', next);
    syncMediaFilesFromAdminConfig(deps.db.dataDir, next);
    const reloaded = deps.hotReloadConfig?.('media');
    if (!reloaded) clearExternalServiceConfigCache();

    sendJson(res, 200, {
      ok: true,
      target,
      providerId,
      model,
      mediaConfig: redactMediaConfig(next),
      pid: reloaded?.pid ?? process.pid,
    });
    return true;
  }

  const provCustomModelMatch = /^\/model\/providers\/([^/]+)\/custom-model$/.exec(sub);
  if (provCustomModelMatch && method === 'POST') {
    const providerId = decodeURIComponent(provCustomModelMatch[1]!);
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const model = String(body.model ?? '').trim();
    const modality =
      body.modality === 'chat' ||
      body.modality === 'image' ||
      body.modality === 'stt' ||
      body.modality === 'tts' ||
      body.modality === 'realtime' ||
      body.modality === 'embedding' ||
      body.modality === 'video' ||
      body.modality === 'decision'
        ? (body.modality as ModelModality)
        : undefined;
    const resAdd = deps.router.addCustomCatalogModel(providerId, {
      model,
      modality,
      displayName: typeof body.displayName === 'string' ? body.displayName : undefined,
      contextWindowTokens: typeof body.contextWindowTokens === 'number' ? body.contextWindowTokens : undefined,
      enableProfile: Boolean(body.enableProfile),
    });
    if (resAdd.profileCreated) {
      deps.hotReloadConfig?.('models');
    }
    const syncedCatalogs = deps.router.getSyncedCatalogV2();
    sendJson(res, 200, {
      ok: true,
      entry: resAdd.entry,
      ...(resAdd.profileCreated ? { profileCreated: resAdd.profileCreated } : {}),
      syncedCatalog: syncedCatalogs[providerId] ?? null,
      config: deps.router.getPublicResponse(true).config,
    });
    return true;
  }

  if (sub === '/model/reload' && method === 'POST') {
    await readJson(req, 16 * 1024).catch(() => ({}));
    const reloaded = deps.hotReloadConfig?.('models');
    const modelResp = deps.router.getPublicResponse(true);
    sendJson(res, 200, {
      ...modelResp,
      pid: reloaded?.pid ?? process.pid,
      uptimeSec: reloaded?.uptimeSec ?? Math.round(process.uptime()),
    });
    return true;
  }

  if (sub === '/reload' && method === 'POST') {
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const rawScope = typeof body.scope === 'string' ? body.scope.trim() : 'all';
    const scope: HotReloadScope =
      rawScope === 'models' || rawScope === 'api' || rawScope === 'media' || rawScope === 'all'
        ? rawScope
        : (() => {
            throw badRequest(`invalid reload scope: ${rawScope}`);
          })();
    const changedAgentId = typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : undefined;
    if (deps.hotReloadConfig) {
      sendJson(res, 200, deps.hotReloadConfig(scope, changedAgentId));
    } else {
      const modelRes = scope === 'models' || scope === 'all' ? deps.router.reloadFromDb(changedAgentId ? { agentId: changedAgentId } : undefined) : undefined;
      if (scope === 'media' || scope === 'all') clearExternalServiceConfigCache();
      sendJson(res, 200, {
        ok: true,
        pid: process.pid,
        uptimeSec: Math.round(process.uptime()),
        scope,
        ...(modelRes ? { reload: modelRes.reload } : {}),
      });
    }
    return true;
  }

  /* -------------------------- Model OAuth Routes -------------------------- */
  if (sub === '/model/oauth/catalog' && method === 'GET') {
    if (!deps.modelOAuth) throw notFound('model OAuth manager unavailable');
    sendJson(res, 200, { ok: true, ...deps.modelOAuth.listCatalog() });
    return true;
  }

  if (sub === '/model/oauth/accounts' && method === 'GET') {
    if (!deps.modelOAuth) throw notFound('model OAuth manager unavailable');
    sendJson(res, 200, { ok: true, accounts: deps.modelOAuth.listAccounts() });
    return true;
  }

  if (sub === '/model/oauth/start' && method === 'POST') {
    if (!deps.modelOAuth) throw notFound('model OAuth manager unavailable');
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const oauthProviderId = typeof body.oauthProviderId === 'string' ? body.oauthProviderId.trim() : '';
    if (!oauthProviderId) throw badRequest('oauthProviderId is required');
    const origin = deps.origin ?? `${url.protocol}//${url.host}`;
    const result = await deps.modelOAuth.startSession({
      oauthProviderId,
      adminUserId: auth.user.id,
      origin,
      providerId: typeof body.providerId === 'string' ? body.providerId : undefined,
      providerName: typeof body.providerName === 'string' ? body.providerName : undefined,
      baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : undefined,
      apiFormat: typeof body.apiFormat === 'string' ? body.apiFormat : undefined,
      clientId: typeof body.clientId === 'string' ? body.clientId : undefined,
      clientSecret: typeof body.clientSecret === 'string' ? body.clientSecret : undefined,
      authUrl: typeof body.authUrl === 'string' ? body.authUrl : undefined,
      tokenUrl: typeof body.tokenUrl === 'string' ? body.tokenUrl : undefined,
      exchangeUrl: typeof body.exchangeUrl === 'string' ? body.exchangeUrl : undefined,
      flowType: body.flowType === 'device' || body.flowType === 'pkce' ? body.flowType : undefined,
      scopes: Array.isArray(body.scopes) ? body.scopes.map(String) : undefined,
      redirectUri: typeof body.redirectUri === 'string' ? body.redirectUri : undefined,
      autoCreateProfiles: typeof body.autoCreateProfiles === 'boolean' ? body.autoCreateProfiles : undefined,
      models: Array.isArray(body.models) ? body.models.map(String) : undefined,
    });
    sendJson(res, 200, result);
    return true;
  }

  const oauthSessMatch = /^\/model\/oauth\/sessions\/([^/]+)$/.exec(sub);
  if (oauthSessMatch && method === 'GET') {
    if (!deps.modelOAuth) throw notFound('model OAuth manager unavailable');
    const sessionId = decodeURIComponent(oauthSessMatch[1]!);
    const statusRes = await deps.modelOAuth.getSessionStatus(sessionId);
    if (statusRes.newlyCompleted) {
      deps.hotReloadConfig?.('models');
    }
    sendJson(res, 200, statusRes);
    return true;
  }

  if (sub === '/model/oauth/complete' && method === 'POST') {
    if (!deps.modelOAuth) throw notFound('model OAuth manager unavailable');
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const result = await deps.modelOAuth.completeCallbackOrManual({
      sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
      state: typeof body.state === 'string' ? body.state : undefined,
      code: typeof body.code === 'string' ? body.code : undefined,
      callbackUrl: typeof body.callbackUrl === 'string' ? body.callbackUrl : undefined,
      token: typeof body.token === 'string' ? body.token : undefined,
      accountLabel: typeof body.accountLabel === 'string' ? body.accountLabel : undefined,
      adminUserId: auth.user.id,
      models: Array.isArray(body.models) ? body.models.map(String) : undefined,
    });
    const syncedCatalog = deps.router.getSyncedCatalogV2()[result.providerId];
    const reloaded = deps.hotReloadConfig?.('models');
    sendJson(res, 200, {
      ...result,
      syncedModelsCount: syncedCatalog?.models?.length ?? 0,
      pid: reloaded?.pid ?? process.pid,
      uptimeSec: reloaded?.uptimeSec ?? Math.round(process.uptime()),
    });
    return true;
  }

  if (sub === '/model/oauth/quotas' && method === 'GET') {
    if (!deps.oauthQuota) {
      sendJson(res, 200, { ok: true, cards: [] });
      return true;
    }
    const refresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true';
    const rawRange = url.searchParams.get('range');
    const range: QuotaHistoryRange =
      rawRange === '7d' || rawRange === '30d' ? rawRange : 'cycle';
    const cards = await deps.oauthQuota.listAllQuotaCards({ refresh, range });
    sendJson(res, 200, { ok: true, cards });
    return true;
  }

  if (sub === '/model/oauth/accounts/import' && method === 'POST') {
    if (!deps.modelOAuth) throw notFound('model OAuth manager unavailable');
    const body = (await readJson(req, 128 * 1024)) as Record<string, unknown>;
    const payload =
      body.account && typeof body.account === 'object' && !Array.isArray(body.account)
        ? (body.account as Record<string, unknown>)
        : body;
    const imported = deps.modelOAuth.importAccountPayload(payload, auth.user.id);
    let syncedModelsCount = 0;
    try {
      const syncRes = await Promise.race([
        deps.router.syncCatalog({ providerId: imported.providerId, autoImportChatProfiles: true }),
        new Promise<null>((resolve) => {
          const t = setTimeout(() => resolve(null), 6_000);
          t.unref?.();
        }),
      ]);
      if (syncRes && Array.isArray(syncRes.models)) syncedModelsCount = syncRes.models.length;
    } catch {
      // non-fatal
    }
    if (deps.oauthQuota) {
      void deps.oauthQuota.fetchAndRecordQuota(imported.account.id, { force: true }).catch(() => {});
    }
    const reloaded = deps.hotReloadConfig?.('models');
    sendJson(res, 200, {
      ok: true,
      ...imported,
      syncedModelsCount,
      config: deps.router.getPublicResponse(true).config,
      pid: reloaded?.pid ?? process.pid,
    });
    return true;
  }

  const oauthQuotaMatch = /^\/model\/oauth\/accounts\/([^/]+)\/quota$/.exec(sub);
  if (oauthQuotaMatch && method === 'POST') {
    if (!deps.oauthQuota) throw notFound('OAuth quota service unavailable');
    const accountId = decodeURIComponent(oauthQuotaMatch[1]!);
    const rawRange = url.searchParams.get('range');
    const range: QuotaHistoryRange =
      rawRange === '7d' || rawRange === '30d' ? rawRange : 'cycle';
    const card = await deps.oauthQuota.fetchAndRecordQuota(accountId, { force: true, range });
    sendJson(res, 200, { ok: true, card });
    return true;
  }

  const oauthActivateMatch = /^\/model\/oauth\/accounts\/([^/]+)\/activate$/.exec(sub);
  if (oauthActivateMatch && method === 'POST') {
    if (!deps.modelOAuth) throw notFound('model OAuth manager unavailable');
    const accountId = decodeURIComponent(oauthActivateMatch[1]!);
    const account = deps.modelOAuth.activateAccount(accountId);
    const reloaded = deps.hotReloadConfig?.('models');
    sendJson(res, 200, {
      ok: true,
      account,
      config: deps.router.getPublicResponse(true).config,
      pid: reloaded?.pid ?? process.pid,
    });
    return true;
  }

  const oauthPolicyMatch = /^\/model\/oauth\/accounts\/([^/]+)\/policy$/.exec(sub);
  if (oauthPolicyMatch && (method === 'PUT' || method === 'PATCH' || method === 'POST')) {
    if (!deps.modelOAuth) throw notFound('model OAuth manager unavailable');
    const accountId = decodeURIComponent(oauthPolicyMatch[1]!);
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const policyPatch =
      body.policy && typeof body.policy === 'object' && !Array.isArray(body.policy)
        ? (body.policy as Record<string, unknown>)
        : body;
    const account = deps.modelOAuth.updateAccountPolicy(accountId, policyPatch);
    sendJson(res, 200, { ok: true, account });
    return true;
  }

  const oauthExportMatch = /^\/model\/oauth\/accounts\/([^/]+)\/export$/.exec(sub);
  if (oauthExportMatch && method === 'GET') {
    if (!deps.modelOAuth) throw notFound('model OAuth manager unavailable');
    const accountId = decodeURIComponent(oauthExportMatch[1]!);
    const payload = deps.modelOAuth.exportAccountPayload(accountId);
    if (url.searchParams.get('download') === '1') {
      const safeName = String(payload.accountLabel || accountId).replace(/[^a-zA-Z0-9._@-]+/g, '_');
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="rokbot-oauth-${safeName}.json"`,
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify(payload, null, 2));
      return true;
    }
    sendJson(res, 200, payload);
    return true;
  }

  if (sub === '/model/oauth/refresh-all' && method === 'POST') {
    if (!deps.modelOAuth) {
      sendJson(res, 503, { error: 'model OAuth manager unavailable' });
      return true;
    }
    await readJson(req, 16 * 1024).catch(() => ({}));
    const accounts = deps.modelOAuth.listAccounts();
    const results: Array<{
      id: string;
      providerId: string;
      accountLabel: string;
      ok: boolean;
      status?: string;
      expiresAtMs?: number | null;
      error?: string;
    }> = [];
    let refreshed = 0;
    let failed = 0;
    for (const acc of accounts) {
      try {
        const updated = await deps.modelOAuth.refreshAccount(acc.id);
        refreshed += 1;
        results.push({
          id: updated.id,
          providerId: updated.providerId,
          accountLabel: updated.accountLabel,
          ok: true,
          status: updated.status,
          expiresAtMs: updated.expiresAtMs,
        });
      } catch (err) {
        failed += 1;
        results.push({
          id: acc.id,
          providerId: acc.providerId,
          accountLabel: acc.accountLabel,
          ok: false,
          status: 'error',
          error: sanitizeOAuthErrorMessage(err),
        });
      }
    }
    const reloaded = refreshed > 0 ? deps.hotReloadConfig?.('models') : undefined;
    sendJson(res, 200, {
      ok: true,
      refreshed,
      failed,
      results,
      pid: reloaded?.pid ?? process.pid,
      uptimeSec: reloaded?.uptimeSec ?? Math.round(process.uptime()),
    });
    return true;
  }

  const oauthRefreshMatch = /^\/model\/oauth\/accounts\/([^/]+)\/refresh$/.exec(sub);
  if (oauthRefreshMatch && method === 'POST') {
    if (!deps.modelOAuth) throw notFound('model OAuth manager unavailable');
    await readJson(req, 16 * 1024).catch(() => ({}));
    const accountId = decodeURIComponent(oauthRefreshMatch[1]!);
    let account;
    try {
      account = await deps.modelOAuth.refreshAccount(accountId);
    } catch (err) {
      const safeMsg = sanitizeOAuthErrorMessage(err);
      if (err instanceof HttpError) {
        throw new HttpError(err.status, safeMsg);
      }
      throw new HttpError(502, safeMsg);
    }
    const reloaded = deps.hotReloadConfig?.('models');
    sendJson(res, 200, {
      ok: true,
      account,
      pid: reloaded?.pid ?? process.pid,
      uptimeSec: reloaded?.uptimeSec ?? Math.round(process.uptime()),
    });
    return true;
  }

  const oauthDelMatch = /^\/model\/oauth\/accounts\/([^/]+)$/.exec(sub);
  if (oauthDelMatch && method === 'DELETE') {
    if (!deps.modelOAuth) throw notFound('model OAuth manager unavailable');
    const accountId = decodeURIComponent(oauthDelMatch[1]!);
    const removeProvider = url.searchParams.get('removeProvider') === '1' || url.searchParams.get('removeProvider') === 'true';
    const result = deps.modelOAuth.deleteAccount(accountId, removeProvider);
    const reloaded = deps.hotReloadConfig?.('models');
    sendJson(res, 200, {
      ...result,
      pid: reloaded?.pid ?? process.pid,
      uptimeSec: reloaded?.uptimeSec ?? Math.round(process.uptime()),
    });
    return true;
  }

  if (sub === '/model/routing-log' && method === 'GET') {
    sendJson(res, 200, { ok: true, entries: deps.router.getRoutingLog() });
    return true;
  }

  if (sub === '/model/test' && method === 'POST') {
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const result = await deps.router.testProfile({
      profileId: typeof body.profileId === 'string' ? body.profileId : undefined,
      providerId: typeof body.providerId === 'string' ? body.providerId : undefined,
      apiFormat:
        body.apiFormat === 'openai' ||
        body.apiFormat === 'openai-responses' ||
        body.apiFormat === 'anthropic' ||
        body.apiFormat === 'demo'
          ? body.apiFormat
          : undefined,
      baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : undefined,
      apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
      model: typeof body.model === 'string' ? body.model : undefined,
    });
    sendJson(res, 200, result);
    return true;
  }

  if (sub === '/models/presets' && method === 'GET') {
    sendJson(res, 200, { ok: true, presets: FREE_MODEL_PRESETS });
    return true;
  }

  if (sub === '/model/providers/catalog' && method === 'GET') {
    const pluginMgr = deps.providerPlugins ?? new ProviderPluginManager(deps.db);
    const oauthInfo = deps.modelOAuth?.listCatalog() ?? { catalog: [], accounts: [] };
    const countsByOAuthId = new Map<string, number>();
    for (const acc of oauthInfo.accounts) {
      countsByOAuthId.set(acc.oauthProviderId, (countsByOAuthId.get(acc.oauthProviderId) ?? 0) + 1);
    }
    const subIconMap: Record<string, { iconKey: string; shortName: string; riskNotice?: string }> = {
      'openai-codex': { iconKey: 'openai', shortName: 'ChatGPT' },
      'anthropic-claude': { iconKey: 'claude', shortName: 'Claude', riskNotice: '有封号风险' },
      'google-gemini': { iconKey: 'geminicli', shortName: 'Gemini CLI' },
      'github-copilot': { iconKey: 'githubcopilot', shortName: 'Copilot' },
      cursor: { iconKey: 'cursor', shortName: 'Cursor' },
      'qwen-portal': { iconKey: 'qwen', shortName: 'Qwen' },
      'custom-oauth': { iconKey: 'custom-oauth', shortName: '自定义 OAuth' },
    };
    const subscriptions = oauthInfo.catalog.map((tpl) => {
      const meta = subIconMap[tpl.oauthProviderId] ?? { iconKey: tpl.oauthProviderId, shortName: tpl.displayName };
      return {
        ...tpl,
        iconKey: meta.iconKey,
        shortName: meta.shortName,
        ...(meta.riskNotice ? { riskNotice: meta.riskNotice } : {}),
        connectedCount: countsByOAuthId.get(tpl.oauthProviderId) ?? 0,
      };
    });

    const installedPlugins = pluginMgr.listInstalled();
    for (const inst of installedPlugins) {
      if (inst.enabled && inst.manifest.authType === 'oauth' && inst.manifest.oauth) {
        subscriptions.push({
          oauthProviderId: inst.manifest.id,
          displayName: inst.manifest.nameZh || inst.manifest.name,
          shortName: inst.manifest.nameZh || inst.manifest.name,
          iconKey: inst.manifest.iconKey || inst.manifest.id,
          flowType: inst.manifest.oauth.flowType,
          apiFormat: inst.manifest.apiFormat,
          defaultBaseUrl: inst.manifest.baseUrl,
          suggestedModels: inst.manifest.defaultModels,
          supportsManualPaste: true,
          supportsCustomEndpoints: true,
          supportsClientSecret: false,
          defaultScopes: inst.manifest.oauth.scopes ?? [],
          ...(inst.manifest.riskNotice ? { riskNotice: inst.manifest.riskNotice } : {}),
          connectedCount: countsByOAuthId.get(inst.manifest.id) ?? 0,
        });
      }
    }

    const magpieInstalledPlugins = deps.magpiePlugins ? deps.magpiePlugins.listInstalled() : [];
    const magpieMarketplace = deps.magpiePlugins ? await deps.magpiePlugins.listMarketplace() : [];
    if (deps.magpiePlugins) {
      for (const mpSub of deps.magpiePlugins.listInstalledSubscriptionProviders()) {
        subscriptions.push({
          ...mpSub,
          connectedCount: countsByOAuthId.get(mpSub.oauthProviderId) ?? 0,
        });
      }
    }

    sendJson(res, 200, {
      ok: true,
      subscriptions,
      commonProviders: COMMON_PROVIDER_CATALOG,
      installedPlugins,
      pluginMarketplace: pluginMgr.listMarketplace(),
      magpieInstalledPlugins,
      magpieMarketplace,
    });
    return true;
  }

  // ---- Native Magpie / OpenCode 1.x provider plugins ----
  if (sub === '/model/magpie-plugins' && method === 'GET') {
    if (!deps.magpiePlugins) {
      sendJson(res, 200, { ok: true, installed: [], marketplace: [] });
      return true;
    }
    const refresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true';
    const [marketplace] = await Promise.all([deps.magpiePlugins.listMarketplace({ refresh })]);
    sendJson(res, 200, {
      ok: true,
      installed: deps.magpiePlugins.listInstalled(),
      marketplace,
    });
    return true;
  }

  if (sub === '/model/magpie-plugins/install' && method === 'POST') {
    if (!deps.magpiePlugins) throw badRequest('Magpie plugin host is unavailable');
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const pkgSpec = typeof body.package === 'string' ? body.package.trim() : '';
    if (!pkgSpec) throw badRequest('package is required');
    const plugin = await deps.magpiePlugins.installPackage(pkgSpec);
    const marketplace = await deps.magpiePlugins.listMarketplace();
    deps.hotReloadConfig?.('models');
    sendJson(res, 200, {
      ok: true,
      plugin,
      installed: deps.magpiePlugins.listInstalled(),
      marketplace,
    });
    return true;
  }

  if (sub === '/model/magpie-plugins/toggle' && method === 'POST') {
    if (!deps.magpiePlugins) throw badRequest('Magpie plugin host is unavailable');
    const body = (await readJson(req, 16 * 1024)) as Record<string, unknown>;
    const pkgName = typeof body.package === 'string' ? body.package.trim() : '';
    if (!pkgName) throw badRequest('package is required');
    const plugin = deps.magpiePlugins.togglePlugin(pkgName, Boolean(body.enabled));
    const marketplace = await deps.magpiePlugins.listMarketplace();
    sendJson(res, 200, {
      ok: true,
      plugin,
      installed: deps.magpiePlugins.listInstalled(),
      marketplace,
    });
    return true;
  }

  if (sub === '/model/magpie-plugins/uninstall' && method === 'POST') {
    if (!deps.magpiePlugins) throw badRequest('Magpie plugin host is unavailable');
    const body = (await readJson(req, 16 * 1024)) as Record<string, unknown>;
    const pkgName = typeof body.package === 'string' ? body.package.trim() : '';
    if (!pkgName) throw badRequest('package is required');
    const out = deps.magpiePlugins.uninstallPlugin(pkgName);
    const marketplace = await deps.magpiePlugins.listMarketplace();
    sendJson(res, 200, {
      ...out,
      installed: deps.magpiePlugins.listInstalled(),
      marketplace,
    });
    return true;
  }

  const mpMethodsMatch = /^\/model\/magpie-plugins\/providers\/([^/]+)\/methods$/.exec(sub);
  if (mpMethodsMatch && method === 'GET') {
    if (!deps.magpiePlugins) throw badRequest('Magpie plugin host is unavailable');
    const providerId = decodeURIComponent(mpMethodsMatch[1]!);
    const methods = await deps.magpiePlugins.getAuthMethods(providerId);
    sendJson(res, 200, { ok: true, providerId, methods });
    return true;
  }

  const mpAuthStartMatch = /^\/model\/magpie-plugins\/providers\/([^/]+)\/auth\/start$/.exec(sub);
  if (mpAuthStartMatch && method === 'POST') {
    if (!deps.magpiePlugins) throw badRequest('Magpie plugin host is unavailable');
    const providerId = decodeURIComponent(mpAuthStartMatch[1]!);
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const methodIndex = typeof body.methodIndex === 'number' && Number.isFinite(body.methodIndex) ? body.methodIndex : 0;
    const rawInputs = body.inputs && typeof body.inputs === 'object' && !Array.isArray(body.inputs)
      ? (body.inputs as Record<string, unknown>)
      : {};
    const inputs: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawInputs)) {
      if (v !== undefined && v !== null) inputs[k] = String(v);
    }
    const result = await deps.magpiePlugins.startAuth(providerId, methodIndex, inputs);
    if (result.status === 'completed') deps.hotReloadConfig?.('models');
    sendJson(res, 200, result);
    return true;
  }

  const mpAuthSessCompleteMatch = /^\/model\/magpie-plugins\/auth\/sessions\/([^/]+)\/complete$/.exec(sub);
  if (mpAuthSessCompleteMatch && method === 'POST') {
    if (!deps.magpiePlugins) throw badRequest('Magpie plugin host is unavailable');
    const sessionId = decodeURIComponent(mpAuthSessCompleteMatch[1]!);
    const body = (await readJson(req, 16 * 1024)) as Record<string, unknown>;
    const code = typeof body.code === 'string' ? body.code.trim() : '';
    const result = await deps.magpiePlugins.completeAuth(sessionId, code);
    deps.hotReloadConfig?.('models');
    sendJson(res, 200, result);
    return true;
  }

  const mpAuthSessCancelMatch = /^\/model\/magpie-plugins\/auth\/sessions\/([^/]+)\/cancel$/.exec(sub);
  if (mpAuthSessCancelMatch && method === 'POST') {
    if (!deps.magpiePlugins) throw badRequest('Magpie plugin host is unavailable');
    const sessionId = decodeURIComponent(mpAuthSessCancelMatch[1]!);
    sendJson(res, 200, deps.magpiePlugins.cancelAuthSession(sessionId));
    return true;
  }

  const mpAuthSessGetMatch = /^\/model\/magpie-plugins\/auth\/sessions\/([^/]+)$/.exec(sub);
  if (mpAuthSessGetMatch && method === 'GET') {
    if (!deps.magpiePlugins) throw badRequest('Magpie plugin host is unavailable');
    const sessionId = decodeURIComponent(mpAuthSessGetMatch[1]!);
    sendJson(res, 200, deps.magpiePlugins.getAuthSession(sessionId));
    return true;
  }

  const mpToggleParamMatch = /^\/model\/magpie-plugins\/([^/]+)\/toggle$/.exec(sub);
  if (mpToggleParamMatch && (method === 'POST' || method === 'PUT')) {
    if (!deps.magpiePlugins) throw badRequest('Magpie plugin host is unavailable');
    const pkgName = decodeURIComponent(mpToggleParamMatch[1]!);
    const body = (await readJson(req, 16 * 1024)) as Record<string, unknown>;
    const plugin = deps.magpiePlugins.togglePlugin(pkgName, Boolean(body.enabled));
    sendJson(res, 200, { ok: true, plugin });
    return true;
  }

  const mpDelParamMatch = /^\/model\/magpie-plugins\/([^/]+)$/.exec(sub);
  if (mpDelParamMatch && method === 'DELETE') {
    if (!deps.magpiePlugins) throw badRequest('Magpie plugin host is unavailable');
    const pkgName = decodeURIComponent(mpDelParamMatch[1]!);
    const out = deps.magpiePlugins.uninstallPlugin(pkgName);
    const marketplace = await deps.magpiePlugins.listMarketplace();
    sendJson(res, 200, {
      ...out,
      installed: deps.magpiePlugins.listInstalled(),
      marketplace,
    });
    return true;
  }

  if (sub === '/model/provider-plugins' && method === 'GET') {
    const pluginMgr = deps.providerPlugins ?? new ProviderPluginManager(deps.db);
    sendJson(res, 200, {
      ok: true,
      installed: pluginMgr.listInstalled(),
      marketplace: pluginMgr.listMarketplace(),
    });
    return true;
  }

  if (sub === '/model/provider-plugins/install' && method === 'POST') {
    const pluginMgr = deps.providerPlugins ?? new ProviderPluginManager(deps.db);
    const body = (await readJson(req, 256 * 1024)) as Record<string, unknown>;
    let plugin;
    if (typeof body.pluginId === 'string' && body.pluginId.trim() && !body.manifest) {
      plugin = pluginMgr.installFromMarketplace(body.pluginId.trim());
    } else if (typeof body.url === 'string' && body.url.trim()) {
      plugin = await pluginMgr.installFromUrl(body.url.trim());
    } else {
      const rawManifest = body.manifest ?? body;
      plugin = pluginMgr.installFromManifest(rawManifest, 'custom-json');
    }
    sendJson(res, 200, {
      ok: true,
      plugin,
      installed: pluginMgr.listInstalled(),
      marketplace: pluginMgr.listMarketplace(),
    });
    return true;
  }

  const provPlugToggleMatch = /^\/model\/provider-plugins\/([^/]+)\/toggle$/.exec(sub);
  if (provPlugToggleMatch && (method === 'POST' || method === 'PUT')) {
    const pluginMgr = deps.providerPlugins ?? new ProviderPluginManager(deps.db);
    const pluginId = decodeURIComponent(provPlugToggleMatch[1]!);
    const body = (await readJson(req, 16 * 1024)) as Record<string, unknown>;
    const plugin = pluginMgr.toggle(pluginId, Boolean(body.enabled));
    sendJson(res, 200, { ok: true, plugin });
    return true;
  }

  const provPlugDelMatch = /^\/model\/provider-plugins\/([^/]+)$/.exec(sub);
  if (provPlugDelMatch && method === 'DELETE') {
    const pluginMgr = deps.providerPlugins ?? new ProviderPluginManager(deps.db);
    const pluginId = decodeURIComponent(provPlugDelMatch[1]!);
    const out = pluginMgr.uninstall(pluginId);
    sendJson(res, 200, {
      ...out,
      installed: pluginMgr.listInstalled(),
      marketplace: pluginMgr.listMarketplace(),
    });
    return true;
  }

  if (sub === '/models/quick-connect' && method === 'POST') {
    const body = (await readJson(req, 64 * 1024)) as QuickConnectBody & { autoSync?: boolean };
    const result = quickConnectPreset(deps.db, body);
    const reloaded = deps.hotReloadConfig?.('models');
    if (!reloaded) deps.router.reloadFromDb();
    let syncedModelsCount = 0;
    if (body.autoSync === true) {
      try {
        const sr = await Promise.race([
          deps.router.syncCatalog({ providerId: result.providerId, autoImportChatProfiles: false }),
          new Promise<null>((resolve) => {
            const t = setTimeout(() => resolve(null), 5_000);
            t.unref?.();
          }),
        ]);
        if (sr && Array.isArray(sr.models)) syncedModelsCount = sr.models.length;
      } catch {
        // non-fatal
      }
    }
    sendJson(res, 200, {
      ...result,
      syncedCatalogs: deps.router.getSyncedCatalogV2(),
      ...(syncedModelsCount ? { syncedModelsCount } : {}),
      pid: reloaded?.pid ?? process.pid,
      uptimeSec: reloaded?.uptimeSec ?? Math.round(process.uptime()),
    });
    return true;
  }

  if (sub === '/plugins' && method === 'GET') {
    const rows = deps.db.db.prepare('SELECT * FROM plugins ORDER BY name ASC').all() as Record<string, unknown>[];
    const plugins = rows
      .filter((r) => String(r.id) !== 'cua-driver' && !isMcpConnectorId(deps, String(r.id)))
      .map((r) => {
        let manifest: Record<string, unknown> | null = null;
        if (typeof r.manifest_json === 'string' && r.manifest_json.trim() && r.manifest_json !== '{}') {
          try {
            manifest = JSON.parse(r.manifest_json) as Record<string, unknown>;
          } catch {
            manifest = null;
          }
        }
        let capabilities: string[] = [];
        try {
          capabilities = JSON.parse(String(r.capabilities_json ?? '[]')) as string[];
        } catch {
          capabilities = [];
        }
        return {
          id: String(r.id),
          name: String(r.name),
          description: String(r.description ?? ''),
          icon: String(r.icon ?? 'puzzle'),
          category: String(r.category ?? 'general'),
          version: String(r.version ?? '0.1.0'),
          removable: Boolean(r.removable ?? 1),
          enabled: Boolean(r.enabled),
          running: Boolean(r.running),
          hasUi: Boolean(r.has_ui),
          source: typeof r.source === 'string' ? r.source : 'marketplace',
          capabilities,
          ...(manifest ? { manifest } : {}),
        };
      });
    sendJson(res, 200, { ok: true, plugins });
    return true;
  }

  if (sub === '/plugins/marketplace' && method === 'GET') {
    const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
    const cat = (url.searchParams.get('category') ?? 'all').trim().toLowerCase();
    const installedRows = deps.db.db.prepare('SELECT * FROM plugins').all() as Record<string, unknown>[];
    const installedById = new Map(installedRows.map((r) => [String(r.id), r]));

    const items = ADMIN_BUILTIN_PLUGIN_CATALOG.filter((item) => {
      if (isMcpConnectorId(deps, item.id)) return false;
      if (cat && cat !== 'all' && item.category !== cat) return false;
      if (q) {
        const hay = `${item.id} ${item.name.en} ${item.name.zh} ${item.description.en} ${item.description.zh}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    }).map((item) => {
      const inst = installedById.get(item.id);
      return {
        ...item,
        installed: Boolean(inst),
        enabled: inst ? Boolean(inst.enabled) : false,
      };
    });

    sendJson(res, 200, {
      ok: true,
      items,
      categories: ['all', 'ui', 'productivity', 'development', 'automation', 'ai'],
    });
    return true;
  }

  if ((sub === '/plugins/install' || sub === '/plugins/custom') && method === 'POST') {
    const body = (await readJson(req, 256 * 1024)) as Record<string, unknown>;
    const rawManifest =
      body.manifest && typeof body.manifest === 'object' && !Array.isArray(body.manifest)
        ? (body.manifest as Record<string, unknown>)
        : body;
    const isCustom = sub === '/plugins/custom' || Boolean(body.manifest);
    const pluginId = String(rawManifest.id ?? body.pluginId ?? '').trim();
    if (!pluginId) throw badRequest('plugin id is required');
    if (isMcpConnectorId(deps, pluginId)) {
      throw badRequest('MCP connectors belong in Connectors & CUA, not Plugins Marketplace');
    }

    const catEntry = ADMIN_BUILTIN_PLUGIN_CATALOG.find((c) => c.id === pluginId);
    const nameObj = rawManifest.name && typeof rawManifest.name === 'object' ? (rawManifest.name as Record<string, unknown>) : null;
    const descObj =
      rawManifest.description && typeof rawManifest.description === 'object'
        ? (rawManifest.description as Record<string, unknown>)
        : null;
    const pluginName =
      typeof rawManifest.name === 'string'
        ? rawManifest.name.trim()
        : nameObj
          ? String(nameObj.zh ?? nameObj.en ?? pluginId)
          : catEntry
            ? catEntry.name.zh
            : pluginId;
    const pluginDesc =
      typeof rawManifest.description === 'string'
        ? rawManifest.description.trim()
        : descObj
          ? String(descObj.zh ?? descObj.en ?? '')
          : catEntry
            ? catEntry.description.zh
            : 'Custom RokBot plugin';
    const version = typeof rawManifest.version === 'string' && rawManifest.version.trim() ? rawManifest.version.trim() : '1.0.0';
    const category =
      typeof rawManifest.category === 'string' && rawManifest.category.trim()
        ? rawManifest.category.trim()
        : catEntry?.category ?? 'ui';
    const icon = typeof rawManifest.icon === 'string' && rawManifest.icon.trim() ? rawManifest.icon.trim() : catEntry?.icon ?? 'puzzle';

    const sanitizedManifest: Record<string, unknown> = { ...rawManifest, id: pluginId };
    if (sanitizedManifest.ui && typeof sanitizedManifest.ui === 'object' && !Array.isArray(sanitizedManifest.ui)) {
      const uiObj = { ...(sanitizedManifest.ui as Record<string, unknown>) };
      if (typeof uiObj.panelHtml === 'string') {
        uiObj.panelHtml = sanitizePluginHtml(uiObj.panelHtml);
      }
      sanitizedManifest.ui = uiObj;
    }

    const uiRaw = sanitizedManifest.ui as Record<string, unknown> | undefined;
    const hasUi = Boolean(uiRaw && (uiRaw.slots || uiRaw.themeTokens || uiRaw.panelHtml));
    const caps: string[] = [];
    if (uiRaw?.slots && Array.isArray(uiRaw.slots)) caps.push('ui-slots');
    if (uiRaw?.themeTokens) caps.push('theme-tokens');
    if (Array.isArray(sanitizedManifest.tools) && sanitizedManifest.tools.length > 0) caps.push('tools');
    if (Array.isArray(sanitizedManifest.slashCommands) && sanitizedManifest.slashCommands.length > 0) {
      caps.push('slash-commands');
    }

    const now = Date.now();
    const cols = getPluginTableColumns(deps);
    if (cols.has('manifest_json') && cols.has('source')) {
      deps.db.db
        .prepare(
          `INSERT INTO plugins (id, machine_id, name, description, icon, category, version, removable, enabled, available, running, has_ui, ui_json, capabilities_json, manifest_json, source, created_at_ms, updated_at_ms)
           VALUES (?, 'local', ?, ?, ?, ?, ?, 1, 1, 1, 1, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             name = excluded.name,
             description = excluded.description,
             category = excluded.category,
             version = excluded.version,
             enabled = 1,
             has_ui = excluded.has_ui,
             ui_json = excluded.ui_json,
             capabilities_json = excluded.capabilities_json,
             manifest_json = excluded.manifest_json,
             source = excluded.source,
             updated_at_ms = excluded.updated_at_ms`,
        )
        .run(
          pluginId,
          pluginName,
          pluginDesc,
          icon,
          category,
          version,
          hasUi ? 1 : 0,
          uiRaw ? JSON.stringify(uiRaw) : null,
          JSON.stringify(caps),
          JSON.stringify(sanitizedManifest),
          isCustom ? 'custom' : 'marketplace',
          now,
          now,
        );
    } else {
      deps.db.db
        .prepare(
          `INSERT INTO plugins (id, machine_id, name, description, icon, category, version, removable, enabled, available, running, has_ui, ui_json, capabilities_json, created_at_ms)
           VALUES (?, 'local', ?, ?, ?, ?, ?, 1, 1, 1, 1, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             name = excluded.name,
             description = excluded.description,
             category = excluded.category,
             version = excluded.version,
             enabled = 1,
             has_ui = excluded.has_ui,
             ui_json = excluded.ui_json,
             capabilities_json = excluded.capabilities_json`,
        )
        .run(
          pluginId,
          pluginName,
          pluginDesc,
          icon,
          category,
          version,
          hasUi ? 1 : 0,
          uiRaw ? JSON.stringify(uiRaw) : null,
          JSON.stringify(caps),
          now,
        );
    }

    deps.bus.publishPluginEvent({ ok: true, installed: pluginId });
    sendJson(res, 200, { ok: true, id: pluginId, manifest: sanitizedManifest });
    return true;
  }

  if (sub === '/plugins/toggle' && method === 'POST') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const pluginId = String(body.pluginId ?? '').trim();
    if (!pluginId) throw badRequest('pluginId is required');
    const enabled = body.enabled ? 1 : 0;
    const upd = deps.db.db.prepare('UPDATE plugins SET enabled = ? WHERE id = ?').run(enabled, pluginId);
    if (upd.changes === 0) throw notFound(`plugin not found: ${pluginId}`);
    deps.bus.publishPluginEvent({ ok: true, toggled: pluginId, enabled: Boolean(enabled) });
    sendJson(res, 200, { ok: true, id: pluginId, enabled: Boolean(enabled) });
    return true;
  }

  if (sub === '/plugins/uninstall' && method === 'POST') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const pluginId = String(body.pluginId ?? '').trim();
    if (!pluginId) throw badRequest('pluginId is required');
    deps.db.db.prepare('DELETE FROM plugins WHERE id = ? AND removable = 1').run(pluginId);
    deps.bus.publishPluginEvent({ ok: true, uninstalled: pluginId });
    sendJson(res, 200, { ok: true, id: pluginId });
    return true;
  }

  if (sub === '/connectors' || sub.startsWith('/connectors/')) {
    const connSub = sub.slice('/connectors'.length);
    const handled = await handleConnectorRoutes(req, res, url, connSub, deps.connectors, deps.cuaRelay, {
      oauth: deps.oauth,
      composio: deps.composio,
      bus: deps.bus,
      userId: auth.user.id,
      role: auth.user.role,
      origin: deps.origin,
    });
    if (handled) return true;
  }

  const agentPermMatch = /^\/agents\/([^/]+)\/tool-permissions$/.exec(sub);
  if (agentPermMatch) {
    const agentId = decodeURIComponent(agentPermMatch[1]!);
    deps.auth.assertAgentAccess(auth, agentId);
    if (method === 'GET') {
      sendJson(res, 200, deps.connectors.getBotToolPermissions(agentId));
      return true;
    }
    if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
      const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
      sendJson(
        res,
        200,
        deps.connectors.setBotToolPermissions(
          agentId,
          body as Parameters<ConnectorsManager['setBotToolPermissions']>[1],
        ),
      );
      return true;
    }
  }

  if (sub === '/auto-approve' && (method === 'GET' || method === 'PUT')) {
    if (method === 'GET') {
      const settings = deps.db.getHostSettings(auth.user.id);
      sendJson(res, 200, {
        ok: true,
        enabled: Boolean(settings.autoReviewInstructions?.isEnabled),
        allowInstructions: settings.autoReviewInstructions?.allowInstructions ?? [],
        blockInstructions: settings.autoReviewInstructions?.blockInstructions ?? [],
        rules: deps.connectors.listAutoApproveRules(),
        audit: deps.connectors.listAutoApproveAudit(undefined, 100),
      });
      return true;
    }
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const cur = deps.db.getHostSettings(auth.user.id);
    const nextAuto = {
      isEnabled: body.enabled !== undefined ? Boolean(body.enabled) : Boolean(cur.autoReviewInstructions?.isEnabled),
      allowInstructions: Array.isArray(body.allowInstructions)
        ? body.allowInstructions.map(String)
        : cur.autoReviewInstructions?.allowInstructions ?? [],
      blockInstructions: Array.isArray(body.blockInstructions)
        ? body.blockInstructions.map(String)
        : cur.autoReviewInstructions?.blockInstructions ?? [],
    };
    deps.db.setHostSettings(auth.user.id, 'admin', { autoReviewInstructions: nextAuto });
    sendJson(res, 200, {
      ok: true,
      enabled: nextAuto.isEnabled,
      allowInstructions: nextAuto.allowInstructions,
      blockInstructions: nextAuto.blockInstructions,
      rules: deps.connectors.listAutoApproveRules(),
    });
    return true;
  }

  if (sub === '/auto-approve/rules' && (method === 'GET' || method === 'POST')) {
    if (method === 'GET') {
      sendJson(res, 200, { ok: true, rules: deps.connectors.listAutoApproveRules() });
      return true;
    }
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const action = body.action === 'block' || body.action === 'ask' ? body.action : 'allow';
    const instruction = String(body.instruction ?? '').trim();
    if (!instruction) throw badRequest('instruction is required');
    const rule = deps.connectors.createAutoApproveRule({
      name: typeof body.name === 'string' && body.name.trim() ? body.name : `${action} rule`,
      enabled: body.enabled !== false,
      action,
      instruction,
      agentIds: Array.isArray(body.agentIds) ? body.agentIds.map(String) : undefined,
      toolNames: Array.isArray(body.toolNames) ? body.toolNames.map(String) : undefined,
      priority: typeof body.priority === 'number' ? body.priority : 0,
    });
    sendJson(res, 201, { ok: true, rule });
    return true;
  }

  const aaRuleMatch = /^\/auto-approve\/rules\/([^/]+)$/.exec(sub);
  if (aaRuleMatch) {
    const ruleId = decodeURIComponent(aaRuleMatch[1]!);
    if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
      const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
      const rule = deps.connectors.updateAutoApproveRule(
        ruleId,
        body as Parameters<ConnectorsManager['updateAutoApproveRule']>[1],
      );
      sendJson(res, 200, { ok: true, rule });
      return true;
    }
    if (method === 'DELETE') {
      const deleted = deps.connectors.deleteAutoApproveRule(ruleId);
      if (!deleted) throw notFound(`rule not found: ${ruleId}`);
      sendJson(res, 200, { ok: true, id: ruleId });
      return true;
    }
  }

  if (sub === '/auto-approve/audit' && method === 'GET') {
    const agentId = url.searchParams.get('agentId') ?? undefined;
    const limit = Number(url.searchParams.get('limit') ?? '100') || 100;
    sendJson(res, 200, { ok: true, entries: deps.connectors.listAutoApproveAudit(agentId, limit) });
    return true;
  }

  if (sub === '/media-config/voices' && method === 'GET') {
    const cache = deps.db.getJsonScope<Record<string, unknown>>('media_fetched_voices', {});
    const stored = normalizeMediaConfig(deps.db.getJsonScope<Record<string, unknown>>('media_config', {}));
    const ttsStored = (stored.tts ?? {}) as Record<string, unknown>;
    const activeProvider = String(ttsStored.provider || 'default');
    const activeKey = String(ttsStored.providerId || ttsStored.provider || 'default');
    const hydrateFallbackVoices = () => {
      const fromMedia = Array.isArray(ttsStored.voiceCandidates) ? ttsStored.voiceCandidates : [];
      const voiceCfg = fromMedia.length === 0 ? readVoiceConfig(deps.db.dataDir) : null;
      const cands = fromMedia.length > 0
        ? (fromMedia as Array<Record<string, unknown>>)
        : (Array.isArray(voiceCfg?.selection?.candidates)
            ? (voiceCfg!.selection!.candidates as unknown as Array<Record<string, unknown>>)
            : []);
      if (cands.length === 0) return [];
      return cands
        .filter((c) => Boolean(c && (c.referenceId || c.voice || c.id)))
        .map((c) => {
          const refId = String(c.referenceId || c.voice || c.id).trim();
          const vid = String(c.id || refId).trim();
          return {
            id: vid,
            referenceId: refId,
            voice: String(c.voice || refId).trim(),
            name: String(c.name || refId).trim(),
            ...(Array.isArray(c.languages) && c.languages.length > 0 ? { languages: c.languages } : {}),
            ...(Array.isArray(c.keywords) && c.keywords.length > 0
              ? { tags: c.keywords }
              : Array.isArray(c.tags) && c.tags.length > 0
                ? { tags: c.tags }
                : {}),
            ...(c.provider ? { provider: String(c.provider) } : {}),
            isSelf: true,
          };
        });
    };
    const existingActive = cache[activeKey] as { voices?: unknown[] } | undefined;
    if (!existingActive || !Array.isArray(existingActive.voices) || existingActive.voices.length === 0) {
      const fallbackVoices = hydrateFallbackVoices();
      if (fallbackVoices.length > 0) {
        const entry = { cacheKey: activeKey, provider: activeProvider, voices: fallbackVoices, fetchedAtMs: Date.now() };
        cache[activeKey] = entry;
      }
    }
    const providerIdFilter = (url.searchParams.get('providerId') || '').trim();
    if (providerIdFilter) {
      const entry = cache[providerIdFilter] ?? null;
      sendJson(res, 200, { ok: true, providerId: providerIdFilter, entry, cache });
      return true;
    }
    sendJson(res, 200, { ok: true, cache });
    return true;
  }

  if (sub === '/media-config/voices/fetch' && method === 'POST') {
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const fetchFn = deps.fetchImpl ?? (globalThis.fetch as FetchLike);
    const stored = normalizeMediaConfig(deps.db.getJsonScope<Record<string, unknown>>('media_config', {}));
    const ttsStored = (stored.tts ?? {}) as Record<string, unknown>;

    const reqProviderId = typeof body.providerId === 'string' ? body.providerId.trim() : '';
    const linkedProv = reqProviderId
      ? deps.db.getModelConfigRow().config.providers.find((p) => p.id === reqProviderId)
      : undefined;
    const baseUrl =
      (typeof body.baseUrl === 'string' && body.baseUrl.trim()) ||
      linkedProv?.baseUrl ||
      (typeof ttsStored.baseUrl === 'string' && ttsStored.baseUrl.trim()) ||
      '';
    const apiKey =
      (typeof body.apiKey === 'string' && body.apiKey.trim() && body.apiKey.trim() !== '••••••••' ? body.apiKey.trim() : '') ||
      (linkedProv ? resolveActiveProviderCredentials(linkedProv).apiKey : '') ||
      (typeof ttsStored.apiKey === 'string' ? ttsStored.apiKey.trim() : '');
    const rawExplicitProv = typeof body.provider === 'string' ? body.provider.trim().toLowerCase() : '';
    const providerHint = resolveMediaProviderId(
      rawExplicitProv || (linkedProv ? '' : String(ttsStored.provider || '').trim()),
      baseUrl,
      linkedProv?.oauthProviderId,
      linkedProv?.id || String(ttsStored.providerId || ''),
    );
    const scope = body.scope === 'self' || body.scope === 'popular' ? body.scope : 'all';
    const query = typeof body.query === 'string' ? body.query.trim() : '';
    const language = typeof body.language === 'string' ? body.language.trim() : '';
    const sortBy = body.sortBy === 'score' ? 'score' : 'task_count';
    const pageSize = Math.max(1, Math.min(50, Number(body.pageSize) || 24));
    const commit = body.commit === true;
    const targetModel =
      typeof body.model === 'string' && body.model.trim()
        ? body.model.trim()
        : String(ttsStored.model || '');
    const syncedModels = reqProviderId ? (deps.router.getSyncedCatalogV2()[reqProviderId]?.models ?? []) : [];
    const fromSynced = syncedModels.find(
      (m) => m.id === targetModel && Array.isArray(m.supportedVoices) && m.supportedVoices.length > 0,
    );

    let fetchResult;
    try {
      fetchResult = await fetchVoicesForProvider({
        providerKind: providerHint,
        baseUrl,
        apiKey,
        model: targetModel,
        syncedSupportedVoices: fromSynced?.supportedVoices,
        scope,
        query,
        language,
        sortBy,
        pageSize,
        fetchImpl: fetchFn,
      });
    } catch (err) {
      throw badRequest(err instanceof Error ? err.message : String(err));
    }

    const cacheKey = reqProviderId || fetchResult.provider || 'default';
    const fetchedAtMs = Date.now();
    if (commit) {
      const cache = deps.db.getJsonScope<Record<string, unknown>>('media_fetched_voices', {});
      cache[cacheKey] = {
        cacheKey,
        provider: fetchResult.provider,
        voices: fetchResult.voices,
        fetchedAtMs,
      };
      deps.db.setJsonScope('media_fetched_voices', cache);
    }

    sendJson(res, 200, {
      ok: true,
      cacheKey,
      provider: fetchResult.provider,
      language: language || null,
      committed: commit,
      supportsVoiceFetch: fetchResult.supportsVoiceFetch,
      supportsManualInput: fetchResult.supportsManualInput,
      ...(fetchResult.manualReason ? { manualReason: fetchResult.manualReason } : {}),
      voices: fetchResult.voices,
      fetchedAtMs,
    });
    return true;
  }

  if (sub === '/media-config/voices/save' && method === 'POST') {
    const body = (await readJson(req, 256 * 1024)) as Record<string, unknown>;
    const stored = normalizeMediaConfig(deps.db.getJsonScope<Record<string, unknown>>('media_config', {}));
    const ttsStored = (stored.tts ?? {}) as Record<string, unknown>;
    const reqProviderId = typeof body.providerId === 'string' ? body.providerId.trim() : '';
    const providerHint =
      (typeof body.provider === 'string' && body.provider.trim().toLowerCase()) ||
      String(ttsStored.provider || 'openai').trim().toLowerCase();
    const cacheKey =
      (typeof body.cacheKey === 'string' && body.cacheKey.trim()) ||
      reqProviderId ||
      String(ttsStored.providerId || '') ||
      providerHint ||
      'default';
    const mode = body.mode === 'remove' || body.mode === 'replace' ? body.mode : 'merge';

    const cache = deps.db.getJsonScope<Record<string, { cacheKey?: string; provider?: string; voices?: Array<Record<string, unknown>>; fetchedAtMs?: number }>>('media_fetched_voices', {});
    const prevEntry = cache[cacheKey] ?? (providerHint === 'fish' ? cache.fish : undefined);
    const existingList = Array.isArray(prevEntry?.voices)
      ? [...prevEntry!.voices!]
      : Array.isArray(ttsStored.voiceCandidates)
        ? [...(ttsStored.voiceCandidates as Array<Record<string, unknown>>)]
        : [];
    const keyOf = (v: Record<string, unknown>) => String(v.referenceId || v.voice || v.id || '').trim();

    let nextList: Array<Record<string, unknown>> = existingList;
    let addedCount = 0;
    let removedCount = 0;

    if (mode === 'remove') {
      const targetId = String(body.voiceId || '').trim();
      if (!targetId) throw badRequest('voiceId is required for remove mode');
      nextList = existingList.filter((v) => {
        const match =
          String(v.id || '').trim() === targetId ||
          String(v.referenceId || '').trim() === targetId ||
          String(v.voice || '').trim() === targetId;
        if (match) removedCount++;
        return !match;
      });
    } else {
      const incoming = Array.isArray(body.voices)
        ? body.voices.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
        : [];
      const normalizeVoice = (v: Record<string, unknown>) => {
        const refId = keyOf(v);
        if (!refId) return null;
        const vid = String(v.id || refId).trim();
        return {
          id: vid,
          referenceId: refId,
          voice: typeof v.voice === 'string' && v.voice.trim() ? v.voice.trim() : refId,
          name: String(v.name || refId).trim(),
          ...(typeof v.description === 'string' && v.description.trim() ? { description: v.description.trim().slice(0, 120) } : {}),
          ...(Array.isArray(v.languages) && v.languages.length > 0 ? { languages: v.languages.map(String).filter(Boolean) } : {}),
          ...(Array.isArray(v.tags) && v.tags.length > 0 ? { tags: v.tags.map(String).filter(Boolean).slice(0, 6) } : {}),
          ...(typeof v.author === 'string' && v.author.trim() ? { author: v.author.trim() } : {}),
          ...(typeof v.previewUrl === 'string' && v.previewUrl.trim() ? { previewUrl: v.previewUrl.trim() } : {}),
          ...(v.isSelf ? { isSelf: true } : {}),
          ...(v.provider || providerHint ? { provider: String(v.provider || providerHint) } : {}),
        };
      };

      if (mode === 'replace') {
        const seen = new Set<string>();
        nextList = [];
        for (const raw of incoming) {
          const norm = normalizeVoice(raw);
          if (norm && !seen.has(norm.id)) {
            seen.add(norm.id);
            nextList.push(norm);
          }
        }
        addedCount = nextList.length;
      } else {
        const seen = new Set(existingList.map(keyOf).filter(Boolean));
        nextList = [...existingList];
        for (const raw of incoming) {
          const norm = normalizeVoice(raw);
          if (norm && !seen.has(keyOf(norm))) {
            seen.add(keyOf(norm));
            nextList.push(norm);
            addedCount++;
          }
        }
      }
    }

    const now = Date.now();
    const savedEntry = {
      cacheKey,
      provider: providerHint,
      voices: nextList,
      fetchedAtMs: now,
    };
    cache[cacheKey] = savedEntry;
    if (providerHint === 'fish' || cacheKey === 'prov-fish-audio') {
      cache.fish = { ...savedEntry, cacheKey: 'fish' };
    }
    deps.db.setJsonScope('media_fetched_voices', cache);

    // Keep media_config.tts.voiceCandidates synced so switching primary TTS connection preserves the shared candidate library
    const nextMedia = {
      ...stored,
      tts: {
        ...ttsStored,
        voiceCandidates: nextList.slice(0, 60),
      },
      updatedAtMs: now,
    };
    deps.db.setJsonScope('media_config', nextMedia);

    // Sync selection.candidates in /data/voice.json (provider-agnostic, no hardcoded fish endpoint)
    try {
      const vp = path.join(deps.db.dataDir, 'voice.json');
      const existingVoice = fs.existsSync(vp) ? (JSON.parse(fs.readFileSync(vp, 'utf8')) as Record<string, unknown>) : { version: 1, enabled: true };
      const candidates = nextList.map((v) => {
        const refId = keyOf(v);
        const vid = String(v.id || refId).trim();
        return {
          id: vid,
          name: String(v.name || refId),
          ...(v.provider || providerHint ? { provider: String(v.provider || providerHint) } : {}),
          referenceId: refId,
          voice: typeof v.voice === 'string' && v.voice.trim() ? v.voice.trim() : refId,
          ...(Array.isArray(v.languages) && v.languages.length > 0 ? { languages: v.languages } : {}),
          ...(Array.isArray(v.tags) && v.tags.length > 0 ? { keywords: v.tags } : {}),
        };
      });
      existingVoice.selection = { enabled: true, candidates };
      fs.writeFileSync(vp, JSON.stringify(existingVoice, null, 2), 'utf8');
      const reloaded = deps.hotReloadConfig?.('media');
      if (!reloaded) clearExternalServiceConfigCache();
    } catch {
      // non-fatal
    }

    sendJson(res, 200, {
      ok: true,
      cacheKey,
      mode,
      addedCount,
      removedCount,
      totalCount: nextList.length,
      voices: nextList,
      fetchedAtMs: now,
    });
    return true;
  }

  if (sub === '/media-config/test-tts' && method === 'POST') {
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const stored = normalizeMediaConfig(deps.db.getJsonScope<Record<string, unknown>>('media_config', {}));
    const overrideSec =
      body.config && typeof body.config === 'object' && !Array.isArray(body.config)
        ? (body.config as Record<string, unknown>)
        : {};
    const merged = resolveConnectionForTest(
      deps.db,
      'tts',
      stored,
      typeof body.connectionId === 'string' ? body.connectionId : undefined,
      overrideSec,
    );
    const text =
      (typeof body.text === 'string' && body.text.trim()) ||
      '你好，欢迎使用 RokBot 语音合成，当前正在试听音色效果。';
    const reqVoice =
      (typeof body.voice === 'string' && body.voice.trim()) ||
      (typeof body.referenceId === 'string' && body.referenceId.trim()) ||
      (typeof merged.referenceId === 'string' && merged.referenceId.trim()) ||
      (typeof merged.voice === 'string' && merged.voice.trim()) ||
      '';
    const reqSpeed =
      typeof body.speed === 'number' && Number.isFinite(body.speed)
        ? body.speed
        : typeof merged.speed === 'number' && Number.isFinite(merged.speed)
          ? merged.speed
          : 1.0;
    const endpoint = String(merged.endpoint || merged.baseUrl || '').trim();
    const providerKind = resolveMediaProviderId(
      typeof merged.provider === 'string' ? merged.provider : '',
      endpoint,
      undefined,
      typeof merged.providerId === 'string' ? merged.providerId : undefined,
    );
    const ttsDesc = getMediaProviderDescriptor(providerKind);
    const start = Date.now();
    const ttsRes = await synthesizeSpeechDirect(
      {
        version: 1,
        enabled: true,
        tts: {
          provider: providerKind,
          endpoint,
          model: String(merged.model || ttsDesc?.defaultModels?.tts || 'tts-1'),
          referenceId: ttsDesc?.tts?.clearRedundantVoice ? reqVoice : String(merged.referenceId || ''),
          voice: reqVoice,
          apiKey: typeof merged.apiKey === 'string' ? merged.apiKey : '',
          oauthAccountId: typeof merged.oauthAccountId === 'string' ? merged.oauthAccountId : undefined,
          speed: reqSpeed,
          latency: typeof merged.latency === 'string' ? merged.latency : 'balanced',
          timeoutMs: 30_000,
          ...(merged.headers && typeof merged.headers === 'object' && !Array.isArray(merged.headers)
            ? { headers: merged.headers as Record<string, string> }
            : {}),
        },
      },
      {
        text,
        voice: reqVoice || undefined,
        speed: reqSpeed,
        fetchImpl: deps.fetchImpl,
        resolveOAuthToken: deps.modelOAuth
          ? (acctId) => deps.modelOAuth!.resolveAccessTokenWithMeta(acctId)
          : undefined,
        dataDir: deps.db.dataDir,
      },
    );
    const latencyMs = Date.now() - start;
    if (!ttsRes.ok) {
      sendJson(res, 200, { ok: false, latencyMs, error: ttsRes.error });
      return true;
    }
    sendJson(res, 200, {
      ok: true,
      audioBase64: ttsRes.buffer.toString('base64'),
      contentType: ttsRes.contentType,
      bytes: ttsRes.buffer.length,
      latencyMs,
      voice: ttsRes.voice,
      model: ttsRes.model,
    });
    return true;
  }

  if (sub === '/media-config/test-stt' && method === 'POST') {
    const body = (await readJson(req, 12 * 1024 * 1024)) as Record<string, unknown>;
    const stored = normalizeMediaConfig(deps.db.getJsonScope<Record<string, unknown>>('media_config', {}));
    const overrideStt =
      body.config && typeof body.config === 'object' && !Array.isArray(body.config)
        ? (body.config as Record<string, unknown>)
        : {};
    const mergedStt = resolveConnectionForTest(
      deps.db,
      'stt',
      stored,
      typeof body.connectionId === 'string' ? body.connectionId : undefined,
      overrideStt,
    );
    const start = Date.now();

    let audioBuf: Buffer | null = null;
    let mimeType = (typeof body.mimeType === 'string' && body.mimeType.trim()) || 'audio/wav';
    let filename = (typeof body.filename === 'string' && body.filename.trim()) || 'recording.wav';
    let usedAutoSample = false;
    let expectedText: string | undefined;

    if (typeof body.audioBase64 === 'string' && body.audioBase64.trim()) {
      const cleanedB64 = body.audioBase64.replace(/^data:[^;]+;base64,/, '').trim();
      audioBuf = Buffer.from(cleanedB64, 'base64');
    } else if (typeof body.autoSampleText === 'string' && body.autoSampleText.trim()) {
      usedAutoSample = true;
      expectedText = body.autoSampleText.trim();
      const ttsStored = resolveMediaSectionFromModelProvider(
        deps.db,
        'tts',
        (stored.tts ?? {}) as Record<string, unknown>,
        {},
      );
      const ttsEp = String(ttsStored.endpoint || ttsStored.baseUrl || '').trim();
      const ttsProvider = resolveMediaProviderId(
        typeof ttsStored.provider === 'string' ? ttsStored.provider : '',
        ttsEp,
      );
      const ttsSampleDesc = getMediaProviderDescriptor(ttsProvider);
      const ttsSample = await synthesizeSpeechDirect(
        {
          version: 1,
          enabled: true,
          tts: {
            provider: ttsProvider,
            endpoint: ttsEp,
            model: String(ttsStored.model || ttsSampleDesc?.defaultModels?.tts || 'tts-1'),
            referenceId: String(ttsStored.referenceId || ''),
            voice: String(ttsStored.voice || ''),
            apiKey: typeof ttsStored.apiKey === 'string' ? ttsStored.apiKey : '',
            oauthAccountId: typeof ttsStored.oauthAccountId === 'string' ? ttsStored.oauthAccountId : undefined,
            speed: typeof ttsStored.speed === 'number' ? ttsStored.speed : 1.0,
            latency: typeof ttsStored.latency === 'string' ? ttsStored.latency : 'balanced',
            timeoutMs: 30_000,
            ...(ttsStored.headers && typeof ttsStored.headers === 'object' && !Array.isArray(ttsStored.headers)
              ? { headers: ttsStored.headers as Record<string, string> }
              : {}),
          },
        },
        {
          text: expectedText,
          fetchImpl: deps.fetchImpl,
          resolveOAuthToken: deps.modelOAuth
            ? (acctId) => deps.modelOAuth!.resolveAccessTokenWithMeta(acctId)
            : undefined,
          dataDir: deps.db.dataDir,
        },
      );
      if (!ttsSample.ok) {
        sendJson(res, 200, {
          ok: false,
          latencyMs: Date.now() - start,
          usedAutoSample: true,
          error: `TTS sample generation failed: ${ttsSample.error}`,
        });
        return true;
      }
      audioBuf = ttsSample.buffer;
      mimeType = ttsSample.contentType;
      filename = mimeType.includes('wav') ? 'sample.wav' : 'sample.mp3';
    }

    if (!audioBuf || audioBuf.length === 0) {
      throw badRequest('audioBase64 or autoSampleText is required');
    }

    const sttRes = await transcribeAudioDirect(
      {
        version: 1,
        enabled: true,
        provider: String(mergedStt.provider || 'openai'),
        endpoint: String(mergedStt.endpoint || mergedStt.baseUrl || ''),
        apiKey: typeof mergedStt.apiKey === 'string' ? mergedStt.apiKey : '',
        oauthAccountId: typeof mergedStt.oauthAccountId === 'string' ? mergedStt.oauthAccountId : undefined,
        model: String(mergedStt.model || 'whisper-1'),
        language: String(mergedStt.language || 'auto'),
        timeoutMs: 45_000,
        ...(mergedStt.headers && typeof mergedStt.headers === 'object' && !Array.isArray(mergedStt.headers)
          ? { headers: mergedStt.headers as Record<string, string> }
          : {}),
      },
      {
        audio: audioBuf,
        mimeType,
        filename,
        language: typeof body.language === 'string' && body.language.trim() ? body.language.trim() : undefined,
        fetchImpl: deps.fetchImpl,
        resolveOAuthToken: deps.modelOAuth
          ? (acctId) => deps.modelOAuth!.resolveAccessTokenWithMeta(acctId)
          : undefined,
        dataDir: deps.db.dataDir,
      },
    );
    const latencyMs = Date.now() - start;
    if (!sttRes.ok) {
      sendJson(res, 200, { ok: false, latencyMs, usedAutoSample, ...(expectedText ? { expectedText } : {}), error: sttRes.error });
      return true;
    }
    sendJson(res, 200, {
      ok: true,
      text: sttRes.text,
      language: sttRes.language,
      provider: sttRes.provider,
      latencyMs,
      usedAutoSample,
      ...(expectedText ? { expectedText } : {}),
    });
    return true;
  }

  if (sub === '/media-config/test-image' && method === 'POST') {
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const stored = normalizeMediaConfig(deps.db.getJsonScope<Record<string, unknown>>('media_config', {}));
    const overrideImg =
      body.config && typeof body.config === 'object' && !Array.isArray(body.config)
        ? (body.config as Record<string, unknown>)
        : {};
    const mergedImg = resolveConnectionForTest(
      deps.db,
      'imageGen',
      stored,
      typeof body.connectionId === 'string' ? body.connectionId : undefined,
      overrideImg,
    );
    const prompt =
      (typeof body.prompt === 'string' && body.prompt.trim()) ||
      '一只戴着墨镜在海边喝冰美式的柴犬，胶片摄影风格，阳光明媚，高清细节';
    const size = (typeof body.size === 'string' && body.size.trim()) || String(mergedImg.size || '1024x1024');
    const resolvedImg = resolveImageProviderEntry(mergedImg);
    const modelName = String(mergedImg.model || resolvedImg.defaultModel).trim();
    const start = Date.now();
    const imgRes = await generateMediaImageDirect({
      provider: {
        id: resolvedImg.providerId,
        name: String(mergedImg.providerName || mergedImg.provider || resolvedImg.providerKind || 'OpenAI'),
        adapter: resolvedImg.adapter,
        baseUrl: resolvedImg.baseUrl,
        enabled: true,
        ...(typeof mergedImg.apiKey === 'string' && mergedImg.apiKey.trim() ? { apiKey: mergedImg.apiKey.trim() } : {}),
        ...(typeof mergedImg.oauthAccountId === 'string' && mergedImg.oauthAccountId.trim()
          ? { oauthAccountId: mergedImg.oauthAccountId.trim() }
          : {}),
        ...(mergedImg.headers && typeof mergedImg.headers === 'object' && !Array.isArray(mergedImg.headers)
          ? { headers: mergedImg.headers as Record<string, string> }
          : {}),
      },
      model: modelName,
      prompt,
      size,
      timeoutMs: 60_000,
      fetchImpl: deps.fetchImpl,
      resolveOAuthToken: deps.modelOAuth
        ? (acctId) => deps.modelOAuth!.resolveAccessTokenWithMeta(acctId)
        : undefined,
      dataDir: deps.db.dataDir,
    });
    const latencyMs = Date.now() - start;
    if (!imgRes.ok) {
      sendJson(res, 200, { ok: false, latencyMs, model: modelName, error: imgRes.error });
      return true;
    }
    sendJson(res, 200, {
      ok: true,
      imageBase64: imgRes.buffer.toString('base64'),
      mimeType: imgRes.mimeType,
      bytes: imgRes.buffer.length,
      model: imgRes.model,
      providerId: imgRes.providerId,
      latencyMs,
    });
    return true;
  }

  if (sub === '/media-config/test-video' && method === 'POST') {
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const stored = normalizeMediaConfig(deps.db.getJsonScope<Record<string, unknown>>('media_config', {}));
    const overrideVid =
      body.config && typeof body.config === 'object' && !Array.isArray(body.config)
        ? (body.config as Record<string, unknown>)
        : {};
    const mergedVid = resolveConnectionForTest(
      deps.db,
      'videoGen',
      stored,
      typeof body.connectionId === 'string' ? body.connectionId : undefined,
      overrideVid,
    );
    const prompt =
      (typeof body.prompt === 'string' && body.prompt.trim()) ||
      '阳光洒在海面上的缓慢航拍镜头，海浪轻拍金色沙滩，电影感画质';
    const resolvedVid = resolveVideoProviderEntry(mergedVid);
    const modelName = String(mergedVid.model || resolvedVid.defaultModel).trim();
    const duration = Number(body.duration || mergedVid.duration || 5) || 5;
    const resolution = String(body.resolution || mergedVid.resolution || '720p').trim();
    const aspectRatio = String(body.aspectRatio || mergedVid.aspectRatio || '16:9').trim();
    const generateAudio = typeof body.generateAudio === 'boolean'
      ? body.generateAudio
      : mergedVid.generateAudio !== false;
    const start = Date.now();
    const vidRes = await generateMediaVideoDirect({
      provider: {
        id: resolvedVid.providerId,
        name: String(mergedVid.providerName || mergedVid.provider || resolvedVid.providerKind || 'OpenRouter'),
        adapter: resolvedVid.adapter,
        baseUrl: resolvedVid.baseUrl,
        enabled: true,
        ...(typeof mergedVid.apiKey === 'string' && mergedVid.apiKey.trim() ? { apiKey: mergedVid.apiKey.trim() } : {}),
        ...(mergedVid.headers && typeof mergedVid.headers === 'object' && !Array.isArray(mergedVid.headers)
          ? { headers: mergedVid.headers as Record<string, string> }
          : {}),
      },
      model: modelName,
      prompt,
      duration,
      resolution,
      aspectRatio,
      generateAudio,
      waitForCompletion: body.waitForCompletion !== false,
      timeoutMs: 90_000,
      fetchImpl: deps.fetchImpl,
      dataDir: deps.db.dataDir,
    });
    const latencyMs = Date.now() - start;
    if (!vidRes.ok) {
      sendJson(res, 200, { ok: false, latencyMs, model: modelName, error: vidRes.error });
      return true;
    }
    sendJson(res, 200, {
      ok: true,
      jobId: vidRes.jobId,
      status: vidRes.status,
      videoUrl: vidRes.videoUrl,
      pollingUrl: vidRes.pollingUrl,
      model: vidRes.model,
      providerId: vidRes.providerId,
      latencyMs,
    });
    return true;
  }

  if (sub === '/media-config/test-web-search' && method === 'POST') {
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const stored = normalizeMediaConfig(deps.db.getJsonScope<Record<string, unknown>>('media_config', {}));
    const overrideWs =
      body.config && typeof body.config === 'object' && !Array.isArray(body.config)
        ? (body.config as Record<string, unknown>)
        : {};
    const mergedWs = resolveConnectionForTest(
      deps.db,
      'webSearch',
      stored,
      typeof body.connectionId === 'string' ? body.connectionId : undefined,
      overrideWs,
    );
    const query = (typeof body.query === 'string' && body.query.trim()) || '今日 AI 科技新闻';
    const maxResults = Math.min(10, Math.max(1, Number(body.maxResults || mergedWs.maxResults || 5)));
    const rawAdapter = String(mergedWs.provider || 'duckduckgo').trim().toLowerCase();
    const wsDesc = getWebSearchProviderDescriptor(rawAdapter);
    const adapter = wsDesc?.adapter ?? (rawAdapter === 'custom' ? 'http-json' : rawAdapter);
    const rawBaseUrl = String(mergedWs.endpoint || mergedWs.baseUrl || '').trim();
    let baseUrl = normalizeWebSearchBaseUrl(adapter, rawBaseUrl);
    let apiKey = typeof mergedWs.apiKey === 'string' ? mergedWs.apiKey.trim() : '';
    let model = typeof mergedWs.model === 'string' ? mergedWs.model.trim() : '';

    if (!apiKey || (!baseUrl && wsDesc?.needsBaseUrl)) {
      const wsFile = readWebServicesConfig(deps.db.dataDir);
      const match = (wsFile?.providers ?? []).find(
        (p) => p && p.adapter === adapter && p.enabled !== false && (!model || p.model === model),
      );
      if (match) {
        if (!apiKey && match.apiKey) apiKey = match.apiKey;
        if (!baseUrl && match.baseUrl) baseUrl = match.baseUrl;
        if (!model && match.model) model = match.model;
      }
    }

    const start = Date.now();
    const wsRes = await runWebSearchDirect(
      {
        id: 'admin-web-search-test',
        adapter,
        baseUrl,
        apiKey,
        model,
        enabled: true,
        ...(mergedWs.headers && typeof mergedWs.headers === 'object' && !Array.isArray(mergedWs.headers)
          ? { headers: mergedWs.headers as Record<string, string> }
          : {}),
      },
      query,
      maxResults,
      deps.fetchImpl,
    );
    const latencyMs = Date.now() - start;
    sendJson(res, 200, {
      ok: wsRes.ok,
      answer: wsRes.answer,
      results: wsRes.results,
      provider: adapter,
      latencyMs,
      ...(wsRes.error ? { error: wsRes.error } : {}),
    });
    return true;
  }

  if (sub === '/media-config/test' && method === 'POST') {
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const rawKind = typeof body.kind === 'string' ? body.kind.trim() : '';
    if (!(MEDIA_SECTION_KEYS as readonly string[]).includes(rawKind)) {
      throw badRequest(`invalid media config kind: ${rawKind}`);
    }
    const kind = rawKind as MediaSectionKey;
    const stored = normalizeMediaConfig(deps.db.getJsonScope<Record<string, unknown>>('media_config', {}));
    const overrideSec =
      body.config && typeof body.config === 'object' && !Array.isArray(body.config)
        ? (body.config as Record<string, unknown>)
        : {};
    const mergedSec = resolveConnectionForTest(
      deps.db,
      kind,
      stored,
      typeof body.connectionId === 'string' ? body.connectionId : undefined,
      overrideSec,
    );
    const result = await testMediaSection(kind, mergedSec, deps.fetchImpl);
    sendJson(res, 200, result);
    return true;
  }

  if (sub === '/media-config/apply-shortcut' && method === 'POST') {
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const shortcutId = typeof body.shortcutId === 'string' ? body.shortcutId.trim() : '';
    const preset = getMediaShortcutPreset(shortcutId);
    if (!preset) {
      throw badRequest(`unknown media shortcut preset: ${shortcutId || '(empty)'}`);
    }
    const baseUrl = (typeof body.baseUrl === 'string' && body.baseUrl.trim()) || preset.baseUrl;
    const apiKey = typeof body.apiKey === 'string' && body.apiKey.trim() ? body.apiKey.trim() : undefined;
    const qc = quickConnectPreset(deps.db, {
      presetId: preset.catalogPresetId,
      ...(apiKey ? { apiKey } : {}),
      baseUrl,
      models: [],
      setAsDefault: false,
    });

    const extraEpsPatch: Record<string, string> = { ...(preset.extraEndpoints ?? {}) };
    if (body.extraEndpoints && typeof body.extraEndpoints === 'object' && !Array.isArray(body.extraEndpoints)) {
      for (const [k, v] of Object.entries(body.extraEndpoints as Record<string, unknown>)) {
        if (typeof v === 'string' && v.trim()) extraEpsPatch[k] = v.trim();
      }
    }
    if (Object.keys(extraEpsPatch).length > 0) {
      deps.db.mutateModelConfig((cfg) => {
        const prov = cfg.providers.find((p) => p.id === qc.providerId);
        if (prov) {
          prov.extraEndpoints = { ...extraEpsPatch, ...(prov.extraEndpoints ?? {}) };
          for (const [k, v] of Object.entries(extraEpsPatch)) {
            if (!prov.extraEndpoints[k]) prov.extraEndpoints[k] = v;
          }
        }
        return { config: cfg };
      });
    }
    const reloadedModels = deps.hotReloadConfig?.('models');
    if (!reloadedModels) deps.router.reloadFromDb();

    const requestedSections = Array.isArray(body.sections)
      ? new Set(body.sections.map((s) => String(s).trim()))
      : null;
    const selectedBindings = preset.bindings.filter(
      (b) => !requestedSections || requestedSections.size === 0 || requestedSections.has(b.section),
    );
    const bindingsToApply = selectedBindings.length > 0 ? selectedBindings : preset.bindings;

    const curRaw = deps.db.getJsonScope<Record<string, unknown>>('media_config', {});
    const cur = normalizeMediaConfig(curRaw);
    const next: Record<string, unknown> = { ...cur, updatedAtMs: Date.now() };
    const boundSections: MediaSectionKey[] = [];

    for (const binding of bindingsToApply) {
      const secKey = binding.section;
      const curSec =
        next[secKey] && typeof next[secKey] === 'object' && !Array.isArray(next[secKey])
          ? (next[secKey] as Record<string, unknown>)
          : {};
      const existingConns = Array.isArray(curSec.connections)
        ? (curSec.connections as Array<Record<string, unknown>>).filter((c) => c && typeof c === 'object')
        : [];
      const epKey = MEDIA_SECTION_EXTRA_ENDPOINT_KEY[secKey];
      const epOverride =
        extraEpsPatch[epKey] ||
        binding.endpoint ||
        '';
      const existingMatch = existingConns.find((c) => String(c.providerId || '').trim() === qc.providerId);
      const connId =
        (existingMatch && typeof existingMatch.id === 'string' && existingMatch.id.trim()) ||
        `conn-${qc.providerId}-${secKey}`;
      const incomingConn: Record<string, unknown> = {
        ...(existingMatch ?? {}),
        id: connId,
        enabled: true,
        provider: preset.providerKind,
        providerId: qc.providerId,
        model: binding.model,
        ...(epOverride ? { endpoint: epOverride } : {}),
        ...(binding.voice ? { voice: binding.voice } : {}),
        ...(binding.language ? { language: binding.language } : {}),
        ...(binding.size ? { size: binding.size } : {}),
        ...(binding.resolution ? { resolution: binding.resolution } : {}),
        ...(binding.aspectRatio ? { aspectRatio: binding.aspectRatio } : {}),
        ...(typeof binding.duration === 'number' ? { duration: binding.duration } : {}),
      };
      const others = existingConns.filter((c) => String(c.id || '') !== connId && String(c.providerId || '').trim() !== qc.providerId);
      next[secKey] = resolveMediaSectionFromModelProvider(deps.db, secKey, curSec, {
        enabled: true,
        activeConnectionId: connId,
        connections: [incomingConn, ...others],
      });
      boundSections.push(secKey);
    }

    deps.db.setJsonScope('media_config', next);
    syncMediaFilesFromAdminConfig(deps.db.dataDir, next);
    const reloadedMedia = deps.hotReloadConfig?.('media');
    if (!reloadedMedia) clearExternalServiceConfigCache();

    const liveConfig = resolveAllAdminMediaSectionsLive(deps.db);
    let voicesFetch: Record<string, unknown> | undefined;
    if (body.autoFetchVoices === true && boundSections.includes('tts')) {
      const ttsLive =
        liveConfig.tts && typeof liveConfig.tts === 'object' ? (liveConfig.tts as Record<string, unknown>) : {};
      try {
        const fetched = await fetchVoicesForProvider({
          providerKind: String(ttsLive.provider || preset.providerKind || ''),
          apiKey: typeof ttsLive.apiKey === 'string' ? ttsLive.apiKey : '',
          baseUrl: String(ttsLive.baseUrl || baseUrl || ''),
          model: String(ttsLive.model || ''),
          query: typeof body.voiceQuery === 'string' ? body.voiceQuery : '',
          language: typeof body.language === 'string' ? body.language : 'zh',
          fetchImpl: deps.fetchImpl ?? (globalThis.fetch as unknown as FetchLike),
        });
        voicesFetch = { ok: true, ...fetched } as unknown as Record<string, unknown>;
      } catch (err) {
        voicesFetch = { ok: false, error: err instanceof Error ? err.message : String(err), voices: [] };
      }
    }

    sendJson(res, 200, {
      ok: true,
      shortcutId: preset.id,
      providerId: qc.providerId,
      boundSections,
      config: redactMediaConfig(liveConfig),
      modelConfig: deps.router.getPublicResponse(true).config,
      ...(voicesFetch ? { voicesFetch } : {}),
    });
    return true;
  }

  if (sub === '/media-config/promote-provider' && method === 'POST') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const rawKind = typeof body.kind === 'string' ? body.kind.trim() : '';
    if (!(MEDIA_SECTION_KEYS as readonly string[]).includes(rawKind)) {
      throw badRequest(`invalid media config kind: ${rawKind}`);
    }
    const result = promoteMediaConnectionToUnifiedProvider(
      deps.db,
      rawKind as MediaSectionKey,
      typeof body.connectionId === 'string' ? body.connectionId : undefined,
      typeof body.name === 'string' ? body.name : undefined,
    );
    syncMediaFilesFromAdminConfig(deps.db.dataDir, result.mediaConfig);
    const reloadedModels = deps.hotReloadConfig?.('models');
    if (!reloadedModels) deps.router.reloadFromDb();
    const reloadedMedia = deps.hotReloadConfig?.('media');
    if (!reloadedMedia) clearExternalServiceConfigCache();
    sendJson(res, 200, {
      ok: true,
      providerId: result.providerId,
      providerName: result.providerName,
      config: redactMediaConfig(resolveAllAdminMediaSectionsLive(deps.db)),
      modelConfig: deps.router.getPublicResponse(true).config,
    });
    return true;
  }

  if (sub === '/media-config' && (method === 'GET' || method === 'PUT' || method === 'POST')) {
    const curRaw = deps.db.getJsonScope<Record<string, unknown>>('media_config', {});
    const cur = normalizeMediaConfig(curRaw);
    if (method === 'GET') {
      sendJson(res, 200, { ok: true, config: redactMediaConfig(resolveAllAdminMediaSectionsLive(deps.db)) });
      return true;
    }
    const patch = (await readJson(req, 128 * 1024)) as Record<string, unknown>;
    const payload =
      patch.config && typeof patch.config === 'object' && !Array.isArray(patch.config)
        ? (patch.config as Record<string, unknown>)
        : patch;
    const next: Record<string, unknown> = { ...cur, updatedAtMs: Date.now() };
    for (const key of MEDIA_SECTION_KEYS) {
      if (payload[key] && typeof payload[key] === 'object' && !Array.isArray(payload[key])) {
        next[key] = resolveMediaSectionFromModelProvider(
          deps.db,
          key,
          cur[key] as Record<string, unknown>,
          payload[key] as Record<string, unknown>,
        );
      }
    }
    deps.db.setJsonScope('media_config', next);

    // Sync Admin Media Config changes to voice.json / speech.json / media.json so external-services.ts picks them up live.
    syncMediaFilesFromAdminConfig(deps.db.dataDir, next);
    const reloaded = deps.hotReloadConfig?.('media');
    if (!reloaded) clearExternalServiceConfigCache();

    sendJson(res, 200, {
      ok: true,
      config: redactMediaConfig(next),
      pid: reloaded?.pid ?? process.pid,
      uptimeSec: reloaded?.uptimeSec ?? Math.round(process.uptime()),
    });
    return true;
  }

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
    const settings = deps.db.getHostSettings(auth.user.id) as Record<string, unknown>;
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
        : Object.fromEntries(
            Object.entries(c.config ?? {}).filter(([k]) => !/token|secret|key|password/i.test(k)),
          ),
    }));
    const skills = deps.db.db
      .prepare('SELECT id, agent_id, name, description, content, published FROM skills')
      .all() as Record<string, unknown>[];
    const automations = deps.scheduler.listAll() as Record<string, unknown>[];
    const autoApproveRules = deps.connectors.listAutoApproveRules();
    const webhookRows = deps.db.db
      .prepare('SELECT id, agent_id, automation_id, name, target_url, secret, enabled, created_at_ms FROM webhooks ORDER BY created_at_ms DESC')
      .all() as Record<string, unknown>[];
    const webhooks = webhookRows.map((w) => ({
      id: String(w.id),
      agentId: w.agent_id ? String(w.agent_id) : null,
      automationId: w.automation_id ? String(w.automation_id) : null,
      name: String(w.name),
      targetUrl: String(w.target_url ?? ''),
      enabled: Boolean(w.enabled),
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
          .map((v) => `"${String(v).replace(/"/g, '""')}"`)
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

    if (sections.settings && typeof sections.settings === 'object') {
      deps.db.setHostSettings(auth.user.id, 'admin', sections.settings as Record<string, unknown>);
      restored.settings = 1;
    }

    if (sections.modelRouting && typeof sections.modelRouting === 'object' && !Array.isArray(sections.modelRouting)) {
      const mr = sections.modelRouting as Record<string, unknown>;
      if (mr.version === 1 && Array.isArray(mr.providers) && mr.providers.length > 0 && Array.isArray(mr.profiles) && mr.profiles.length > 0) {
        deps.router.updateConfig(mr, false);
        deps.modelOAuth?.syncMissingAccountsInModelConfig();
        deps.hotReloadConfig?.('models');
        restored.modelRouting = 1;
      }
    }

    if (Array.isArray(sections.agents)) {
      const parseAvatarStyle = (v: unknown): 'orb' | 'chassis' | 'antenna' | 'visor' | 'pixel' | undefined => {
        if (v === 'orb' || v === 'chassis' || v === 'antenna' || v === 'visor' || v === 'pixel') return v;
        if (v === 'official') return 'orb';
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
    if (Array.isArray(sections.webhooks)) {
      for (const w of sections.webhooks as Record<string, unknown>[]) {
        if (!w || typeof w.name !== 'string') continue;
        const wid = typeof w.id === 'string' && w.id.trim() ? w.id.trim() : uuid();
        const agentId = typeof w.agentId === 'string' ? w.agentId : typeof w.agent_id === 'string' ? w.agent_id : null;
        const safeAgentId = agentId && deps.db.getAgentRecord(agentId) ? agentId : null;
        const targetUrl = typeof w.targetUrl === 'string' ? w.targetUrl : typeof w.target_url === 'string' ? w.target_url : '';
        const secret = typeof w.secret === 'string' && w.secret ? w.secret : newToken();
        const enabled = w.enabled !== false ? 1 : 0;
        deps.db.db
          .prepare(
            `INSERT INTO webhooks (id, agent_id, name, target_url, secret, enabled, created_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               agent_id = excluded.agent_id,
               name = excluded.name,
               target_url = excluded.target_url,
               enabled = excluded.enabled`,
          )
          .run(wid, safeAgentId, w.name, targetUrl, secret, enabled, now);
        restored.webhooks++;
      }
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

    sendJson(res, 200, { ok: true, restored });
    return true;
  }

  if (sub === '/computers' && method === 'GET') {
    const enabled = deps.cuaRelay.isComputerControlEnabled();
    sendJson(res, 200, {
      ok: true,
      computerControlEnabled: enabled,
      cuaPluginEnabled: enabled,
      computers: deps.cuaRelay.listComputersWithHost(),
    });
    return true;
  }

  if (sub === '/computers/cua/settings' && (method === 'PATCH' || method === 'POST' || method === 'PUT')) {
    const body = (await readJson(req, 16 * 1024)) as Record<string, unknown>;
    const enabled = body.enabled !== false;
    deps.cuaRelay.setComputerControlEnabled(enabled);
    sendJson(res, 200, { ok: true, enabled });
    return true;
  }

  const adminCuaStopMatch = /^\/computers\/([^/]+)\/cua\/stop$/.exec(sub);
  if (adminCuaStopMatch && method === 'POST') {
    const compId = decodeURIComponent(adminCuaStopMatch[1]!);
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    sendJson(
      res,
      200,
      deps.cuaRelay.emergencyStopComputer(compId, typeof body.reason === 'string' ? body.reason : undefined),
    );
    return true;
  }

  const adminCuaResetStopMatch = /^\/computers\/([^/]+)\/cua\/reset-stop$/.exec(sub);
  if (adminCuaResetStopMatch && method === 'POST') {
    const compId = decodeURIComponent(adminCuaResetStopMatch[1]!);
    sendJson(res, 200, deps.cuaRelay.resetEmergencyStopComputer(compId));
    return true;
  }

  const computerItemMatch = /^\/computers\/([^/]+)$/.exec(sub);
  if (computerItemMatch) {
    const compId = decodeURIComponent(computerItemMatch[1]!);
    if (method === 'PATCH' || method === 'PUT') {
      const existing = deps.cuaRelay.getComputer(compId);
      if (!existing) throw notFound(`computer not found: ${compId}`);
      const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
      const nextLabel = typeof body.label === 'string' && body.label.trim() ? body.label.trim() : existing.label;
      const nextCuaEnabled = typeof body.cuaEnabled === 'boolean' ? (body.cuaEnabled ? 1 : 0) : existing.cuaEnabled ? 1 : 0;
      const nextCuaReady = nextCuaEnabled ? (existing.connected ? 1 : 0) : 0;
      deps.db.db
        .prepare('UPDATE registered_computers SET label = ?, cua_enabled = ?, cua_ready = ? WHERE id = ?')
        .run(nextLabel, nextCuaEnabled, nextCuaReady, compId);
      sendJson(res, 200, { ok: true, computer: deps.cuaRelay.getComputer(compId) });
      return true;
    }
    if (method === 'DELETE') {
      const resDel = deps.db.db.prepare('DELETE FROM registered_computers WHERE id = ?').run(compId);
      if (resDel.changes === 0) throw notFound(`computer not found: ${compId}`);
      sendJson(res, 200, { ok: true, id: compId });
      return true;
    }
  }

  const adminCuaMatch = /^\/computers\/([^/]+)\/cua$/.exec(sub);
  if (adminCuaMatch && method === 'POST') {
    const compId = decodeURIComponent(adminCuaMatch[1]!);
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const action = String(body.action ?? body.command ?? 'screenshot');
    const result = await deps.cuaRelay.dispatchCommand(
      compId,
      action,
      body,
      typeof body.timeoutMs === 'number' ? body.timeoutMs : 15_000,
      { role: 'admin' },
    );
    sendJson(res, 200, result);
    return true;
  }

  if (sub === '/tenant-box-policy' && method === 'GET') {
    sendJson(res, 200, { ok: true, policy: deps.boxManager.getTenantBoxPolicy() });
    return true;
  }

  if (sub === '/tenant-box-policy' && (method === 'PUT' || method === 'POST' || method === 'PATCH')) {
    const body = await readJson(req, 64 * 1024);
    const policy = deps.boxManager.updateTenantBoxPolicy(body);
    deps.bus.publish('host-settings', { fields: ['tenantBoxPolicy'] });
    deps.db.recordSecurityAudit({
      eventType: 'admin_tenant_box_policy_updated',
      actorUserId: auth.user.id,
      targetId: policy.mode,
      outcome: 'allowed',
      detail: { mode: policy.mode },
    });
    sendJson(res, 200, { ok: true, policy });
    return true;
  }

  if (sub === '/boxes' && method === 'GET') {
    const regBoxes = deps.boxManager.listRegisteredBoxes();
    const defaultBox = regBoxes.find((b) => b.isDefault && b.enabled) ?? regBoxes.find((b) => b.enabled) ?? null;
    sendJson(res, 200, {
      ok: true,
      mode: deps.boxManager.getMode(),
      defaultBoxId: defaultBox?.id ?? null,
      providerKinds: ['local', 'remote', 'instabox'],
      boxes: regBoxes,
      bindings: deps.boxManager.listBotBindings(),
      botWorkspaceDirs: deps.boxManager.listBotWorkspaceDirs(),
      userBoxes: deps.boxManager.listUserBoxes(),
      tenantBoxPolicy: deps.boxManager.getTenantBoxPolicy(),
      runtimeBoxes: deps.boxManager.listBoxes().map(({ token, ...rest }) => ({
        ...rest,
        hasToken: Boolean(token),
      })),
    });
    return true;
  }

  if (sub === '/boxes' && method === 'POST') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const box = deps.boxManager.addRegisteredBox(body);
    deps.bus.publish('forever-box', { boxId: box.id, updatedAtMs: Date.now() });
    deps.db.recordSecurityAudit({
      eventType: 'admin_box_registered',
      actorUserId: auth.user.id,
      targetId: box.id,
      outcome: 'allowed',
      detail: { kind: box.kind, name: box.name, isDefault: box.isDefault },
    });
    sendJson(res, 201, { ok: true, box });
    return true;
  }

  if (sub === '/boxes/instabox/machines' && method === 'POST') {
    const body = (await readJson(req, 16 * 1024)) as Record<string, unknown>;
    try {
      const apiKey = validateInstaboxApiKey(body.apiKey);
      const baseUrl =
        typeof body.baseUrl === 'string' && body.baseUrl.trim()
          ? validateInstaboxBaseUrl(body.baseUrl.trim(), body.allowInsecureForTest === true)
          : undefined;
      const client = new InstaboxClient({
        apiKey,
        baseUrl,
        allowInsecureForTest: body.allowInsecureForTest === true,
        fetchImpl: deps.boxManager.getFetchImpl(),
      });
      const machines = await client.listMachines();
      sendJson(res, 200, { ok: true, machines });
    } catch (err) {
      if (err instanceof InstaboxError) {
        sendJson(res, err.status, {
          ok: false,
          code: err.code,
          error: redactBoxSecrets(err.message),
          ...(err.detail ? { detail: err.detail } : {}),
        });
        return true;
      }
      throw err;
    }
    return true;
  }

  if ((sub === '/boxes/instabox' || sub === '/execution/instabox') && method === 'POST') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    try {
      // API key stays strictly in memory for the duration of this request.
      const apiKey = validateInstaboxApiKey(body.apiKey);
      const specRaw = body.spec && typeof body.spec === 'object' ? (body.spec as Record<string, unknown>) : undefined;
      const result = await onboardInstabox(
        {
          apiKey,
          baseUrl: typeof body.baseUrl === 'string' && body.baseUrl.trim() ? body.baseUrl.trim() : undefined,
          name: typeof body.name === 'string' ? body.name.trim() : undefined,
          machineId: typeof body.machineId === 'string' ? body.machineId.trim() : undefined,
          snapshotId: typeof body.snapshotId === 'string' ? body.snapshotId.trim() : undefined,
          templateId: typeof body.templateId === 'string' ? body.templateId.trim() : undefined,
          boxImage: typeof body.boxImage === 'string' && body.boxImage.trim() ? body.boxImage.trim() : undefined,
          spec: specRaw
            ? {
                ...(specRaw.vcpus !== undefined ? { vcpus: Number(specRaw.vcpus) } : {}),
                ...(specRaw.memMiB !== undefined ? { memMiB: Number(specRaw.memMiB) } : {}),
                ...(specRaw.rootDiskGiB !== undefined ? { rootDiskGiB: Number(specRaw.rootDiskGiB) } : {}),
                ...(specRaw.persistentDiskGiB !== undefined
                  ? { persistentDiskGiB: Number(specRaw.persistentDiskGiB) }
                  : {}),
              }
            : undefined,
          gatewayPort: body.gatewayPort !== undefined ? Number(body.gatewayPort) : undefined,
          desktopPort: body.desktopPort !== undefined ? Number(body.desktopPort) : undefined,
          rotateToken: body.rotateToken === true,
          verifyHealth: body.verifyHealth !== false,
          healthAttempts: body.healthAttempts !== undefined ? Number(body.healthAttempts) : undefined,
          healthRetryDelayMs: body.healthRetryDelayMs !== undefined ? Number(body.healthRetryDelayMs) : undefined,
          allowInsecureForTest: body.allowInsecureForTest === true,
        },
        { fetchImpl: deps.boxManager.getFetchImpl() },
      );

      const box = deps.boxManager.upsertInstaboxRegisteredBox({
        machineId: result.machine.id,
        name: result.machine.name,
        endpointUrl: result.endpoint,
        nodeToken: result.nodeToken,
        edgeCookie: result.edgeCookie,
        gatewayPort: result.gatewayPort,
        desktopReady: result.desktopReady,
        ok: result.ok,
        lastError: result.ok ? null : (typeof result.health?.error === 'string' ? result.health.error : 'Health check pending'),
        setAsDefault: body.setAsDefault === true,
      });

      if (typeof body.assignBotId === 'string' && body.assignBotId.trim()) {
        deps.boxManager.setBotBinding(body.assignBotId.trim(), box.id);
      }
      if (typeof body.assignUserId === 'string' && body.assignUserId.trim()) {
        deps.boxManager.updateUserBoxConfig(body.assignUserId.trim(), { executionBoxId: box.id, enabled: true });
      }

      deps.bus.publish('forever-box', { boxId: box.id, updatedAtMs: Date.now() });
      deps.db.recordSecurityAudit({
        eventType: 'admin_instabox_onboarded',
        actorUserId: auth.user.id,
        targetId: box.id,
        outcome: result.ok ? 'allowed' : 'error',
        detail: {
          boxId: box.id,
          machineId: result.machine.id,
          created: result.created,
          ok: result.ok,
          desktopReady: result.desktopReady,
          setAsDefault: body.setAsDefault === true,
        },
      });
      sendJson(res, 200, {
        ok: result.ok,
        created: result.created,
        source: result.source,
        machine: result.machine,
        endpoint: result.endpoint,
        access: result.access,
        gatewayPort: result.gatewayPort,
        rotated: result.rotated,
        desktopReady: result.desktopReady,
        health: result.health,
        box,
      });
    } catch (err) {
      if (err instanceof InstaboxError) {
        sendJson(res, err.status, {
          ok: false,
          code: err.code,
          error: redactBoxSecrets(err.message),
          ...(err.detail ? { detail: err.detail } : {}),
        });
        return true;
      }
      throw err;
    }
    return true;
  }

  const boxItemMatch = /^\/boxes\/([^/]+)(?:\/(default|test))?$/.exec(sub);
  if (boxItemMatch) {
    const boxId = decodeURIComponent(boxItemMatch[1]!);
    const action = boxItemMatch[2];
    if (!action) {
      if (method === 'GET') {
        const box = deps.boxManager.getRegisteredBox(boxId);
        if (!box) throw notFound(`box not found: ${boxId}`);
        sendJson(res, 200, { ok: true, box });
        return true;
      }
      if (method === 'PUT' || method === 'PATCH') {
        const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
        assertNoPersistedApiKey(body, 'box');
        const box = deps.boxManager.updateRegisteredBox(boxId, body);
        deps.bus.publish('forever-box', { boxId: box.id, updatedAtMs: Date.now() });
        sendJson(res, 200, { ok: true, box });
        return true;
      }
      if (method === 'DELETE') {
        const deleted = deps.boxManager.removeRegisteredBox(boxId);
        deps.bus.publish('forever-box', { boxId, removed: true, updatedAtMs: Date.now() });
        sendJson(res, 200, deleted);
        return true;
      }
    }
    if (action === 'default' && method === 'POST') {
      const box = deps.boxManager.setDefaultRegisteredBox(boxId);
      deps.bus.publish('forever-box', { defaultBoxId: box.id, updatedAtMs: Date.now() });
      sendJson(res, 200, { ok: true, defaultBoxId: box.id, box });
      return true;
    }
    if (action === 'test' && method === 'POST') {
      const tested = await deps.boxManager.testRegisteredBox(boxId);
      sendJson(res, 200, tested);
      return true;
    }
  }

  const botBoxMatch = /^\/(?:bots|agents)\/([^/]+)\/box$/.exec(sub);
  if (botBoxMatch) {
    const botId = decodeURIComponent(botBoxMatch[1]!);
    deps.auth.assertAgentAccess(auth, botId);
    if (method === 'GET') {
      const caps = deps.boxManager.resolveExecutionCapabilitiesForAgent(botId);
      sendJson(res, 200, {
        ok: true,
        botId,
        executionBoxId: deps.boxManager.getBotBinding(botId),
        workspaceDir: deps.boxManager.getBotWorkspaceDir(botId),
        effectiveWorkspaceRoot: caps.workspaceRoot ?? null,
        resolved: caps.resolved,
      });
      return true;
    }
    if (method === 'PUT' || method === 'POST' || method === 'PATCH') {
      const body = (await readJson(req, 16 * 1024)) as Record<string, unknown>;
      const hasExecutionBoxId = Object.prototype.hasOwnProperty.call(body, 'executionBoxId');
      const hasWorkspaceDir = Object.prototype.hasOwnProperty.call(body, 'workspaceDir');
      if (body.executionBoxId === 'host') {
        const ag = deps.db.getAgentRecord(botId);
        const ownerRole = ag ? deps.db.getUserById(ag.ownerUserId)?.role : undefined;
        if (ownerRole !== 'admin') {
          throw forbidden('host execution mode is restricted to admin-owned bots');
        }
      }
      if (hasWorkspaceDir && body.workspaceDir !== null && body.workspaceDir !== '') {
        const ag = deps.db.getAgentRecord(botId);
        const ownerRole = ag ? deps.db.getUserById(ag.ownerUserId)?.role : undefined;
        if (ownerRole !== 'admin') {
          throw forbidden('host workspaceDir override is restricted to admin-owned bots');
        }
      }
      const updated = deps.boxManager.updateBotBoxConfig(botId, {
        ...(hasExecutionBoxId ? { executionBoxId: body.executionBoxId } : {}),
        ...(hasWorkspaceDir ? { workspaceDir: body.workspaceDir } : {}),
      });
      deps.bus.publish('forever-box', {
        agentId: botId,
        executionBoxId: updated.executionBoxId,
        workspaceDir: updated.workspaceDir,
        updatedAtMs: Date.now(),
      });
      const caps = deps.boxManager.resolveExecutionCapabilitiesForAgent(botId);
      sendJson(res, 200, {
        ok: true,
        ...updated,
        effectiveWorkspaceRoot: caps.workspaceRoot ?? null,
        resolved: caps.resolved,
      });
      return true;
    }
    if (method === 'DELETE') {
      const cleared = deps.boxManager.clearBotBinding(botId);
      deps.bus.publish('forever-box', {
        agentId: botId,
        executionBoxId: null,
        workspaceDir: null,
        updatedAtMs: Date.now(),
      });
      const caps = deps.boxManager.resolveExecutionCapabilitiesForAgent(botId);
      sendJson(res, 200, {
        ok: true,
        ...cleared,
        effectiveWorkspaceRoot: caps.workspaceRoot ?? null,
        resolved: caps.resolved,
      });
      return true;
    }
  }

  if (sub === '/box/config' && method === 'GET') {
    const defaultBox = deps.boxManager.getDefaultRegisteredBox();
    sendJson(res, 200, {
      ok: true,
      mode: deps.boxManager.getMode(),
      defaultBoxId: defaultBox?.id ?? null,
      defaultBox,
      config: deps.boxManager.getPublicConfig(),
      runtime: {
        hostname: os.hostname(),
        platform: process.platform,
        arch: process.arch,
      },
    });
    return true;
  }

  if (sub === '/box/config' && (method === 'PUT' || method === 'POST')) {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const next = deps.boxManager.updateConfig(body as Parameters<typeof deps.boxManager.updateConfig>[0]);
    deps.bus.publish('host-settings', { fields: ['boxMode', 'boxConfig'] });
    deps.bus.publish('forever-box', { mode: next.mode, updatedAtMs: Date.now() });
    deps.db.recordSecurityAudit({
      eventType: 'admin_box_config_updated',
      actorUserId: auth.user.id,
      targetId: next.mode,
      outcome: 'allowed',
      detail: {
        mode: next.mode,
        hostFullFs: next.hostFullFs,
        hostGuiEnabled: next.hostGuiEnabled,
        hostWorkspaceIsolation: next.hostWorkspaceIsolation,
      },
    });
    sendJson(res, 200, {
      ok: true,
      mode: deps.boxManager.getMode(),
      config: deps.boxManager.getPublicConfig(),
    });
    return true;
  }

  if (sub === '/box/doctor' && method === 'POST') {
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const agentId = typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : 'main';
    const boxId = typeof body.boxId === 'string' && body.boxId.trim() ? body.boxId.trim() : undefined;
    const doctor = await deps.boxManager.doctor(agentId, boxId);
    sendJson(res, 200, { ok: true, mode: deps.boxManager.getMode(), doctor });
    return true;
  }

  if (sub === '/webhooks' && method === 'GET') {
    const ownedAgentIds = new Set(deps.db.listOwnedAgentRecords(auth.user.id).map((a) => a.id));
    const rows = (
      deps.db.db
        .prepare('SELECT id, agent_id, automation_id, name, direction, target_url, events_json, enabled, last_delivery_at_ms, last_status, created_at_ms FROM webhooks ORDER BY created_at_ms DESC')
        .all() as Record<string, unknown>[]
    ).filter((w) => w.agent_id == null || ownedAgentIds.has(String(w.agent_id)));
    sendJson(res, 200, { ok: true, webhooks: rows });
    return true;
  }

  if (sub === '/webhooks' && method === 'POST') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const id = uuid();
    const secret = newToken();
    const name = String(body.name ?? 'Webhook');
    const targetUrl = String(body.targetUrl ?? '');
    const agentId = typeof body.agentId === 'string' && body.agentId ? body.agentId : null;
    if (agentId) deps.auth.assertAgentAccess(auth, agentId);
    const direction =
      body.direction === 'outbound' || body.direction === 'inbound' || body.direction === 'both'
        ? body.direction
        : targetUrl
          ? 'both'
          : 'inbound';
    const eventsJson = Array.isArray(body.events)
      ? JSON.stringify(body.events.map(String))
      : JSON.stringify(['*']);
    deps.db.db
      .prepare('INSERT INTO webhooks (id, agent_id, name, direction, target_url, events_json, secret, enabled, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)')
      .run(id, agentId, name, direction, targetUrl, eventsJson, secret, Date.now());
    sendJson(res, 201, { ok: true, id, secret });
    return true;
  }

  const webhookLogsMatch = /^\/webhooks\/([^/]+)\/logs$/.exec(sub);
  if (webhookLogsMatch && method === 'GET') {
    const webhookId = decodeURIComponent(webhookLogsMatch[1]!);
    const hook = deps.db.db.prepare('SELECT id, agent_id FROM webhooks WHERE id = ?').get(webhookId) as
      | { id: string; agent_id?: string | null }
      | undefined;
    if (!hook) throw notFound(`webhook not found: ${webhookId}`);
    if (hook.agent_id != null) deps.auth.assertAgentAccess(auth, String(hook.agent_id));
    const rows = deps.db.db
      .prepare('SELECT * FROM webhook_deliveries WHERE webhook_id = ? ORDER BY received_at_ms DESC LIMIT 100')
      .all(webhookId) as Record<string, unknown>[];
    sendJson(res, 200, {
      ok: true,
      logs: rows.map((r) => ({
        id: String(r.id),
        webhookId: String(r.webhook_id),
        automationId: r.automation_id ? String(r.automation_id) : null,
        statusCode: Number(r.status_code),
        ok: Boolean(r.ok),
        sourceIp: r.source_ip ? String(r.source_ip) : null,
        signatureValid: r.signature_valid !== null && r.signature_valid !== undefined ? Boolean(r.signature_valid) : null,
        latencyMs: r.latency_ms !== null && r.latency_ms !== undefined ? Number(r.latency_ms) : null,
        error: r.error ? String(r.error) : null,
        receivedAtMs: Number(r.received_at_ms),
      })),
    });
    return true;
  }

  const webhookTestMatch = /^\/webhooks\/([^/]+)\/test$/.exec(sub);
  if (webhookTestMatch && method === 'POST') {
    const webhookId = decodeURIComponent(webhookTestMatch[1]!);
    const hook = deps.db.db.prepare('SELECT * FROM webhooks WHERE id = ?').get(webhookId) as
      | Record<string, unknown>
      | undefined;
    if (!hook) throw notFound(`webhook not found: ${webhookId}`);
    if (hook.agent_id != null) deps.auth.assertAgentAccess(auth, String(hook.agent_id));
    if (hook.target_url) {
      const hookOwnerId = hook.owner_user_id
        ? String(hook.owner_user_id)
        : hook.agent_id
          ? deps.db.getAgentRecord(String(hook.agent_id))?.ownerUserId
          : auth.user.id;
      const hookOwnerRole = hookOwnerId ? deps.db.getUserById(hookOwnerId)?.role : 'admin';
      const delivery = await deliverOutboundWebhook(
        deps.db,
        {
          id: webhookId,
          automation_id: hook.automation_id,
          target_url: String(hook.target_url),
          secret: String(hook.secret),
        },
        'test',
        { test: true },
        undefined,
        { allowLocalhost: hookOwnerRole === 'admin' },
      );
      sendJson(res, 200, { ok: delivery.ok, delivery });
      return true;
    }
    const start = Date.now();
    deps.db.db
      .prepare('UPDATE webhooks SET last_delivery_at_ms = ?, last_status = 200 WHERE id = ?')
      .run(start, webhookId);
    const deliveryId = uuid();
    deps.db.db
      .prepare(
        `INSERT INTO webhook_deliveries (id, webhook_id, automation_id, status_code, ok, signature_valid, latency_ms, error, received_at_ms)
         VALUES (?, ?, ?, 200, 1, 1, 1, NULL, ?)`,
      )
      .run(deliveryId, webhookId, hook.automation_id ? String(hook.automation_id) : null, start);
    sendJson(res, 200, { ok: true, delivery: { id: deliveryId, webhookId, statusCode: 200, ok: true, latencyMs: 1, error: null } });
    return true;
  }

  const webhookItemMatch = /^\/webhooks\/([^/]+)$/.exec(sub);
  if (webhookItemMatch) {
    const webhookId = decodeURIComponent(webhookItemMatch[1]!);
    if (method === 'PATCH' || method === 'PUT') {
      const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
      const cur = deps.db.db.prepare('SELECT * FROM webhooks WHERE id = ?').get(webhookId) as Record<string, unknown> | undefined;
      if (!cur) throw notFound(`webhook not found: ${webhookId}`);
      if (cur.agent_id != null) deps.auth.assertAgentAccess(auth, String(cur.agent_id));
      deps.db.db
        .prepare('UPDATE webhooks SET name = ?, target_url = ?, enabled = ? WHERE id = ?')
        .run(
          typeof body.name === 'string' ? body.name : String(cur.name),
          typeof body.targetUrl === 'string' ? body.targetUrl : String(cur.target_url),
          body.enabled !== undefined ? (body.enabled ? 1 : 0) : Number(cur.enabled),
          webhookId,
        );
      sendJson(res, 200, { ok: true, id: webhookId });
      return true;
    }
    if (method === 'DELETE') {
      const cur = deps.db.db.prepare('SELECT id, agent_id FROM webhooks WHERE id = ?').get(webhookId) as
        | { id: string; agent_id?: string | null }
        | undefined;
      if (!cur) throw notFound(`webhook not found: ${webhookId}`);
      if (cur.agent_id != null) deps.auth.assertAgentAccess(auth, String(cur.agent_id));
      deps.db.db.prepare('DELETE FROM webhooks WHERE id = ?').run(webhookId);
      sendJson(res, 200, { ok: true, id: webhookId });
      return true;
    }
  }

  if (sub === '/diagnostics' && method === 'GET') {
    const accounts = deps.modelOAuth?.listAccounts() ?? [];
    const oauthHealth = {
      total: accounts.length,
      connected: accounts.filter((a) => a.status === 'connected' || a.status === 'expiring').length,
      expired: accounts.filter((a) => a.status === 'expired').length,
      error: accounts.filter((a) => a.status === 'error').length,
    };
    sendJson(res, 200, {
      ok: true,
      hostVersion: HOST_VERSION,
      nodeVersion: process.version,
      pid: process.pid,
      uptimeSec: Math.round(process.uptime()),
      users: deps.db.countUsers(),
      activeDevices: deps.db.countActiveDevices(),
      demoLlm: deps.router.isDemoForced() || !deps.router.hasRealConfiguredKey(),
      boxMode: deps.boxManager.getMode(),
      oauthHealth,
    });
    return true;
  }

  if (sub === '/tenant-settings' && (method === 'GET' || method === 'PUT')) {
    const buildTenantSettingsResponse = () => {
      const globalRaw = deps.db.getJsonScope<Record<string, unknown>>('global', {});
      const merged = deps.db.getHostSettings(auth.user.id) as unknown as Record<string, unknown>;
      const resolvedTz =
        (typeof globalRaw.userTimeZone === 'string' && globalRaw.userTimeZone.trim()) ||
        (typeof merged.userTimeZone === 'string' && merged.userTimeZone.trim()) ||
        'Asia/Shanghai';
      const globalNotifs =
        globalRaw.notifications && typeof globalRaw.notifications === 'object'
          ? (globalRaw.notifications as Record<string, unknown>)
          : merged.notifications && typeof merged.notifications === 'object'
            ? (merged.notifications as Record<string, unknown>)
            : { isEnabled: true };
      const sugRaw = deps.db.getJsonScope<Record<string, unknown>>('suggestions', {
        enabled: true,
        aiEnabled: true,
      });
      return {
        ...merged,
        dualBrainFrontdesk: merged.dualBrainFrontdesk === true,
        dualBrainFrontdeskEnvForced: process.env.ROKBOT_DUAL_BRAIN_FRONTDESK === '1',
        userTimeZone: resolvedTz,
        timeZone: resolvedTz,
        notifications: globalNotifs,
        suggestions: {
          enabled: sugRaw.enabled !== false,
          aiEnabled: sugRaw.aiEnabled !== false,
          completionEnabled: sugRaw.completionEnabled !== false,
          learningEnabled: sugRaw.learningEnabled !== false,
          localCompletionEnabled: sugRaw.localCompletionEnabled !== false,
        },
      };
    };

    if (method === 'GET') {
      sendJson(res, 200, buildTenantSettingsResponse());
      return true;
    }

    const patch = (await readJson(req, 128 * 1024)) as Record<string, unknown>;
    const changedFields: string[] = [];
    const globalRaw = deps.db.getJsonScope<Record<string, unknown>>('global', {});
    let globalChanged = false;

    const tzInput =
      (typeof patch.userTimeZone === 'string' && patch.userTimeZone.trim()) ||
      (typeof patch.timeZone === 'string' && patch.timeZone.trim()) ||
      '';
    if (tzInput) {
      globalRaw.userTimeZone = tzInput;
      delete globalRaw.timeZone;
      globalChanged = true;
      changedFields.push('userTimeZone');
      // Keep admin's own non-overridden user scope in sync so getHostSettings(admin) reflects the new tenant default.
      const adminUserRaw = deps.db.getJsonScope<Record<string, unknown>>(`user:${auth.user.id}`, {});
      if (adminUserRaw.userTimeZone !== undefined && adminUserRaw.userTimeZoneOverride !== true) {
        delete adminUserRaw.userTimeZone;
        deps.db.setJsonScope(`user:${auth.user.id}`, adminUserRaw);
      }
    }

    if (patch.notifications && typeof patch.notifications === 'object' && !Array.isArray(patch.notifications)) {
      const prevNotif =
        globalRaw.notifications && typeof globalRaw.notifications === 'object'
          ? (globalRaw.notifications as Record<string, unknown>)
          : {};
      globalRaw.notifications = {
        ...prevNotif,
        ...(patch.notifications as Record<string, unknown>),
      };
      globalChanged = true;
      changedFields.push('notifications');
    }

    if (patch.suggestions && typeof patch.suggestions === 'object' && !Array.isArray(patch.suggestions)) {
      const prevSug = deps.db.getJsonScope<Record<string, unknown>>('suggestions', {
        enabled: true,
        aiEnabled: true,
        completionEnabled: true,
        learningEnabled: true,
        localCompletionEnabled: true,
      });
      deps.db.setJsonScope('suggestions', {
        ...prevSug,
        ...(patch.suggestions as Record<string, unknown>),
        updatedAt: new Date().toISOString(),
      });
      delete globalRaw.suggestions;
      globalChanged = true;
      changedFields.push('suggestions');
    }

    if (globalChanged) {
      deps.db.setJsonScope('global', globalRaw);
    }

    const restPatch: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(patch)) {
      if (k === 'timeZone' || k === 'userTimeZone' || k === 'notifications' || k === 'suggestions') continue;
      restPatch[k] = v;
    }
    if (Object.keys(restPatch).length > 0) {
      const { fields } = deps.db.setHostSettings(auth.user.id, 'admin', restPatch);
      changedFields.push(...fields);
    }

    deps.bus.publish('host-settings', { fields: [...new Set(changedFields)] });
    deps.hotReloadConfig?.('api');
    sendJson(res, 200, buildTenantSettingsResponse());
    return true;
  }

  if (sub === '/agents' && method === 'GET') {
    const recs = deps.db.listOwnedAgentRecords(auth.user.id);
    sendJson(res, 200, { ok: true, agents: recs.map((r) => deps.db.toAgentSummary(r, true)) });
    return true;
  }

  const adminVncTicketMatch = /^\/agents\/([^/]+)\/vnc-ticket$/.exec(sub);
  if (adminVncTicketMatch && method === 'POST') {
    const agentId = decodeURIComponent(adminVncTicketMatch[1]!);
    const ag = deps.auth.assertAgentAccess(auth, agentId);
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const slot: 'desktop' | 'fork' = body.slot === 'fork' ? 'fork' : 'desktop';
    const boxRow = deps.db.db.prepare('SELECT vnc_token FROM boxes WHERE agent_id = ?').get(agentId) as
      | { vnc_token?: string | null }
      | undefined;
    const vncToken = boxRow?.vnc_token ? String(boxRow.vnc_token) : '1';
    const resolved = deps.boxManager.resolveBoxForAgent(agentId, ag.ownerUserId);
    const ticket = deps.boxManager.issueVncTicket(agentId, slot, vncToken, {
      userId: auth.user.id,
      ...(resolved.boxId ? { boxId: resolved.boxId } : {}),
    });
    const wsPath =
      slot === 'fork' && vncToken
        ? `vnc/${slot}/websockify?ticket=${encodeURIComponent(ticket)}&token=${encodeURIComponent(vncToken)}`
        : `vnc/${slot}/websockify?ticket=${encodeURIComponent(ticket)}`;
    const vncUrl = `/vnc/${slot}/vnc.html?path=${encodeURIComponent(wsPath)}&autoconnect=true&resize=scale`;
    sendJson(res, 200, {
      ok: true,
      agentId,
      slot,
      ticket,
      vncUrl,
      viewerUrl: vncUrl,
      url: vncUrl,
    });
    return true;
  }

  if (sub === '/vnc/viewer' && method === 'GET') {
    sendJson(res, 200, { ok: true, viewers: deps.boxManager.listVncViewers() });
    return true;
  }

  if (sub === '/security/audit' && method === 'GET') {
    const limitRaw = Number(url.searchParams.get('limit') ?? '100');
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(500, limitRaw)) : 100;
    sendJson(res, 200, { ok: true, entries: deps.db.listSecurityAuditLogs(limit) });
    return true;
  }

  if (sub === '/invites' && method === 'GET') {
    const invites = deps.db.getJsonScope<Record<string, unknown>[]>('invite_tokens', []);
    sendJson(res, 200, { ok: true, invites });
    return true;
  }

  if (sub === '/invites' && method === 'POST') {
    const body = (await readJson(req, 32 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const invites = deps.db.getJsonScope<Record<string, unknown>[]>('invite_tokens', []);
    const id = `inv-${uuid().slice(0, 10)}`;
    const token = newToken();
    const now = Date.now();
    const ttlHours = typeof body.ttlHours === 'number' && body.ttlHours > 0 ? Math.min(720, body.ttlHours) : 72;
    const item = {
      id,
      token,
      label: typeof body.label === 'string' && body.label.trim() ? body.label.trim() : 'Account Invite',
      role: body.role === 'admin' ? 'admin' : 'member',
      maxUses: typeof body.maxUses === 'number' && body.maxUses > 0 ? Math.floor(body.maxUses) : 1,
      uses: 0,
      createdByUserId: auth.user.id,
      createdAtMs: now,
      expiresAtMs: now + ttlHours * 3600_000,
      revokedAtMs: null,
    };
    invites.unshift(item);
    deps.db.setJsonScope('invite_tokens', invites);
    deps.db.recordSecurityAudit({
      eventType: 'admin_invite_created',
      actorUserId: auth.user.id,
      targetId: id,
      outcome: 'allowed',
      detail: { role: item.role, maxUses: item.maxUses },
    });
    const publicBase = (deps.origin ?? `${url.protocol}//${url.host}`).replace(/\/+$/, '');
    sendJson(res, 201, { ok: true, invite: item, inviteUrl: `${publicBase}/invite/${token}` });
    return true;
  }

  const inviteDelMatch = /^\/invites\/([^/]+)$/.exec(sub);
  if (inviteDelMatch && method === 'DELETE') {
    const targetId = decodeURIComponent(inviteDelMatch[1]!);
    const invites = deps.db.getJsonScope<Record<string, unknown>[]>('invite_tokens', []);
    const next = invites.map((i) => (i.id === targetId ? { ...i, revokedAtMs: Date.now() } : i));
    deps.db.setJsonScope('invite_tokens', next);
    sendJson(res, 200, { ok: true, id: targetId });
    return true;
  }

  if (sub === '/network' && method === 'GET') {
    if (!deps.tailcat) throw new HttpError(503, 'tailcat service unavailable');
    sendJson(res, 200, { ok: true, ...deps.tailcat.getConfig() });
    return true;
  }

  if (sub === '/network' && (method === 'PUT' || method === 'POST')) {
    if (!deps.tailcat) throw new HttpError(503, 'tailcat service unavailable');
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const cfg = await deps.tailcat.saveConfig(body ?? {});
    deps.db.recordSecurityAudit({
      eventType: 'tailcat_network_update',
      actorUserId: auth.user.id,
      targetId: 'tailcat',
      remoteIp: req.socket.remoteAddress ?? '127.0.0.1',
      outcome: 'allowed',
      detail: { enabled: cfg.enabled, external: cfg.external, relay: cfg.relay || null, rotate: body.rotate === true },
    });
    sendJson(res, 200, { ok: true, ...cfg });
    return true;
  }

  if (sub === '/network/link' && method === 'POST') {
    if (!deps.tailcat) throw new HttpError(503, 'tailcat service unavailable');
    sendJson(res, 200, deps.tailcat.getLink());
    return true;
  }

  if (sub === '/network/test' && method === 'POST') {
    if (!deps.tailcat) throw new HttpError(503, 'tailcat service unavailable');
    const result = await deps.tailcat.testConnection();
    sendJson(res, 200, result);
    return true;
  }

  if (sub === '/updates/config' && method === 'GET') {
    if (!deps.updates) throw new HttpError(503, 'updates service unavailable');
    sendJson(res, 200, {
      ok: true,
      canEdit: true,
      config: deps.updates.getConfig(),
      status: deps.updates.getStatus(),
    });
    return true;
  }

  if (sub === '/updates/config' && (method === 'PUT' || method === 'POST')) {
    if (!deps.updates) throw new HttpError(503, 'updates service unavailable');
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const config = deps.updates.updateConfig(body ?? {});
    sendJson(res, 200, {
      ok: true,
      canEdit: true,
      config,
      status: deps.updates.getStatus(),
    });
    return true;
  }

  if (sub === '/updates/sync' && method === 'POST') {
    if (!deps.updates) throw new HttpError(503, 'updates service unavailable');
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const result = await deps.updates.syncNow({
      notify: body.notify === true,
      platforms: Array.isArray(body.platforms)
        ? body.platforms.filter((p): p is string => typeof p === 'string' && Boolean(p.trim()))
        : undefined,
    });
    sendJson(res, 200, { ok: true, ...result });
    return true;
  }

  if (sub === '/updates/notify' && method === 'POST') {
    if (!deps.updates) throw new HttpError(503, 'updates service unavailable');
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const platform = typeof body.platform === 'string' && body.platform.trim() ? body.platform.trim() : 'all';
    const rawAccept = req.headers['accept-language'];
    const fallbackLocale =
      typeof body.locale === 'string' && body.locale.trim()
        ? body.locale.trim()
        : parseAcceptLanguageHeader(Array.isArray(rawAccept) ? rawAccept.join(',') : rawAccept);
    const result = await deps.updates.broadcastUpdateNotification(platform, undefined, {
      force: body.force !== false,
      fallbackLocale,
    });
    sendJson(res, 200, { ok: true, ...result, status: deps.updates.getStatus() });
    return true;
  }

  if (sub === '/updates/overview' && method === 'GET') {
    if (!deps.updates) throw new HttpError(503, 'updates service unavailable');
    const refresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true';
    if (refresh) {
      await deps.updates.syncNow({ notify: false }).catch(() => null);
      if (deps.boxUpdater) {
        await deps.boxUpdater.checkForUpdates({ refresh: true }).catch(() => null);
      }
    }
    const overview = deps.updates.getAdminOverview({
      hostVersion: HOST_VERSION,
      computers: deps.cuaRelay.listComputers(),
    });
    const box = deps.boxUpdater ? await deps.boxUpdater.getStatus({ refresh: false }).catch(() => null) : null;
    sendJson(res, 200, {
      ok: true,
      bootId: deps.bootId ?? HOST_BOOT_ID,
      ...overview,
      box,
    });
    return true;
  }

  if (sub === '/updates/apply-host' && method === 'POST') {
    if (!deps.updates) throw new HttpError(503, 'updates service unavailable');
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const result = await deps.updates.applyHostUpdate({
      refresh: body.refresh !== false,
      track: typeof body.track === 'string' ? body.track : undefined,
      skipNpmInstall: body.skipNpmInstall === true,
    });
    deps.db.recordSecurityAudit({
      eventType: 'host_self_update',
      actorUserId: auth.user.id,
      targetId: result.version,
      remoteIp: req.socket.remoteAddress ?? '127.0.0.1',
      outcome: 'allowed',
      detail: {
        previousVersion: result.previousVersion,
        version: result.version,
        webUpdated: result.webUpdated,
        restarting: result.restarting,
      },
    });
    sendJson(res, 200, { ...result, bootId: deps.bootId ?? HOST_BOOT_ID });
    return true;
  }

  if (sub === '/updates/apply-web' && method === 'POST') {
    if (!deps.updates) throw new HttpError(503, 'updates service unavailable');
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const result = await deps.updates.applyWebUpdate({
      refresh: body.refresh !== false,
      track: typeof body.track === 'string' ? body.track : undefined,
    });
    deps.db.recordSecurityAudit({
      eventType: 'web_self_update',
      actorUserId: auth.user.id,
      targetId: result.version,
      remoteIp: req.socket.remoteAddress ?? '127.0.0.1',
      outcome: 'allowed',
      detail: { previousVersion: result.previousVersion, version: result.version },
    });
    sendJson(res, 200, result);
    return true;
  }

  if (sub === '/updates/box/status' && method === 'GET') {
    if (!deps.boxUpdater) throw new HttpError(503, 'box updater unavailable');
    const refresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true';
    const box = await deps.boxUpdater.getStatus({ refresh });
    sendJson(res, 200, { ok: true, box, config: deps.boxUpdater.getConfig() });
    return true;
  }

  if (sub === '/updates/box/config' && (method === 'PUT' || method === 'POST')) {
    if (!deps.boxUpdater) throw new HttpError(503, 'box updater unavailable');
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const config = deps.boxUpdater.updateConfig({
      upstreamImage: typeof body.upstreamImage === 'string' ? body.upstreamImage : undefined,
      containerName: typeof body.containerName === 'string' ? body.containerName : undefined,
      autoCheck: typeof body.autoCheck === 'boolean' ? body.autoCheck : undefined,
    });
    const box = await deps.boxUpdater.checkForUpdates({ refresh: true });
    sendJson(res, 200, { ok: true, config, box });
    return true;
  }

  if (sub === '/updates/box/check' && method === 'POST') {
    if (!deps.boxUpdater) throw new HttpError(503, 'box updater unavailable');
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const box = await deps.boxUpdater.checkForUpdates({
      refresh: true,
      image: typeof body.image === 'string' && body.image.trim() ? body.image.trim() : undefined,
    });
    sendJson(res, 200, { ok: true, box, config: deps.boxUpdater.getConfig() });
    return true;
  }

  if (sub === '/updates/apply-box' && method === 'POST') {
    if (!deps.boxUpdater) throw new HttpError(503, 'box updater unavailable');
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const result = await deps.boxUpdater.applyBoxUpdate({
      image: typeof body.image === 'string' && body.image.trim() ? body.image.trim() : undefined,
      force: body.force === true,
      pull: body.pull !== false,
    });
    deps.db.recordSecurityAudit({
      eventType: 'box_image_update',
      actorUserId: auth.user.id,
      targetId: result.containerName,
      remoteIp: req.socket.remoteAddress ?? '127.0.0.1',
      outcome: 'allowed',
      detail: {
        targetImage: result.targetImage,
        previousImageId: result.previousImageId,
        newImageId: result.newImageId,
        newDigest: result.newDigest,
        pulled: result.pulled,
      },
    });
    sendJson(res, 200, result);
    return true;
  }

  /* -------------------- Legacy Host One-Click Migration -------------------- */
  if (sub.startsWith('/migrate/legacy/') && method === 'POST') {
    const MAX_ARCHIVE_UPLOAD_BYTES = 512 * 1024 * 1024;
    const parseImportOpts = (b: Record<string, unknown>) => ({
      selectedSections: Array.isArray(b.selectedSections) ? b.selectedSections.map(String) : undefined,
      selectedBotIds: Array.isArray(b.selectedBotIds) ? b.selectedBotIds.map(String) : undefined,
      conflictStrategy: (b.conflictStrategy === 'overwrite' || b.conflictStrategy === 'skip'
        ? b.conflictStrategy
        : 'merge') as LegacyConflictStrategy,
      apiKeyOverrides:
        b.apiKeyOverrides && typeof b.apiKeyOverrides === 'object' && !Array.isArray(b.apiKeyOverrides)
          ? (b.apiKeyOverrides as Record<string, string>)
          : undefined,
      pauseImportedAutomations: b.pauseImportedAutomations !== false,
      includeDevices: Boolean(b.includeDevices),
      rewriteDockerInternalHost: Boolean(b.rewriteDockerInternalHost),
    });

    if (sub === '/migrate/legacy/remote/preview') {
      if (!adminRateLimiter.check(`legacy-mig-remote:${auth.user.id}`, 10, 60_000).ok) {
        throw new HttpError(429, 'too many migration requests, please retry shortly');
      }
      const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
      const baseUrl = String(body.baseUrl ?? '').trim();
      const password = String(body.password ?? '');
      const username = typeof body.username === 'string' ? body.username : undefined;
      if (!baseUrl || !password) throw badRequest('请填写旧版 Host 地址与管理员密码');
      const { bundle, tempDirs } = await pullFromLegacyHost({
        baseUrl,
        username,
        password,
        includeCredentials: body.includeCredentials !== false,
        includeTranscripts: body.includeTranscripts !== false,
        includeAttachments: body.includeAttachments !== false,
        includeUsage: Boolean(body.includeUsage),
      });
      const previewId = globalLegacyMigrationStaging.put(auth.user.id, bundle, tempDirs);
      sendJson(res, 200, { ok: true, preview: buildLegacyMigrationPreview(previewId, bundle) });
      return true;
    }

    if (sub === '/migrate/legacy/remote/execute') {
      if (!adminRateLimiter.check(`legacy-mig-remote:${auth.user.id}`, 10, 60_000).ok) {
        throw new HttpError(429, 'too many migration requests, please retry shortly');
      }
      const body = (await readJson(req, 256 * 1024)) as Record<string, unknown>;
      const previewId = typeof body.previewId === 'string' ? body.previewId.trim() : '';
      if (previewId) {
        const staged = globalLegacyMigrationStaging.get(previewId, auth.user.id);
        if (!staged) throw badRequest('迁移预览已过期或不存在，请重新连接并预览');
        try {
          const result = importLegacyHostBundle(deps, auth.user.id, staged.bundle, parseImportOpts(body));
          sendJson(res, 200, result);
          return true;
        } finally {
          globalLegacyMigrationStaging.remove(previewId);
        }
      }
      const baseUrl = String(body.baseUrl ?? '').trim();
      const password = String(body.password ?? '');
      const username = typeof body.username === 'string' ? body.username : undefined;
      if (!baseUrl || !password) throw badRequest('请填写旧版 Host 地址与管理员密码');
      const { bundle, tempDirs } = await pullFromLegacyHost({
        baseUrl,
        username,
        password,
        includeCredentials: body.includeCredentials !== false,
        includeTranscripts: body.includeTranscripts !== false,
        includeAttachments: body.includeAttachments !== false,
        includeUsage: Boolean(body.includeUsage),
      });
      try {
        const result = importLegacyHostBundle(deps, auth.user.id, bundle, parseImportOpts(body));
        sendJson(res, 200, result);
        return true;
      } finally {
        for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
      }
    }

    if (sub === '/migrate/legacy/archive/preview') {
      if (!adminRateLimiter.check(`legacy-mig-archive:${auth.user.id}`, 10, 60_000).ok) {
        throw new HttpError(429, 'too many migration uploads, please retry shortly');
      }
      const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
      if (contentType.startsWith('application/json')) {
        const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
        const localPath = String(body.localPath ?? '').trim();
        if (!localPath) throw badRequest('请提供有效的备份文件路径或数据目录路径');
        const resolved = path.resolve(localPath);
        if (!fs.existsSync(resolved)) throw badRequest(`路径不存在: ${resolved}`);
        const st = fs.statSync(resolved);
        const tempDirs: string[] = [];
        const bundle = st.isDirectory()
          ? await parseLegacyDataDirectory(resolved, {
              includeTranscripts: body.includeTranscripts !== false,
              includeAttachments: body.includeAttachments !== false,
              includeUsage: Boolean(body.includeUsage),
              tempDirsToCleanup: tempDirs,
            })
          : await (async () => {
              const r = await parseLegacyArchiveFile(resolved, path.basename(resolved), {
                includeTranscripts: body.includeTranscripts !== false,
                includeAttachments: body.includeAttachments !== false,
                includeUsage: Boolean(body.includeUsage),
              });
              tempDirs.push(...r.tempDirs);
              return r.bundle;
            })();
        const previewId = globalLegacyMigrationStaging.put(auth.user.id, bundle, tempDirs);
        sendJson(res, 200, { ok: true, preview: buildLegacyMigrationPreview(previewId, bundle) });
        return true;
      }

      const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-mig-upload-'));
      let uploadedFilename = url.searchParams.get('filename') || 'legacy-backup.tgz';
      const uploadFile = path.join(uploadDir, 'upload.bin');
      try {
        const chunks: Buffer[] = [];
        let total = 0;
        const outStream = contentType.startsWith('multipart/form-data') ? null : fs.createWriteStream(uploadFile);
        for await (const chunk of req) {
          const buf = chunk as Buffer;
          total += buf.length;
          if (total > MAX_ARCHIVE_UPLOAD_BYTES) {
            outStream?.destroy();
            throw new HttpError(413, '上传文件超过 512 MiB 限制，请使用服务端本地路径导入');
          }
          if (outStream) {
            if (!outStream.write(buf)) {
              await new Promise<void>((resolve) => outStream.once('drain', resolve));
            }
          } else {
            chunks.push(buf);
          }
        }
        if (outStream) {
          await new Promise<void>((resolve, reject) => {
            outStream.end(() => resolve());
            outStream.on('error', reject);
          });
        } else {
          const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(String(req.headers['content-type'] ?? ''));
          if (!boundaryMatch) throw badRequest('缺少 multipart boundary');
          const marker = Buffer.from(`--${boundaryMatch[1] ?? boundaryMatch[2]!.trim()}`);
          const full = Buffer.concat(chunks);
          let found = false;
          for (let at = full.indexOf(marker); at >= 0; ) {
            const next = full.indexOf(marker, at + marker.length);
            if (next < 0) break;
            const part = full.subarray(at + marker.length, next);
            const split = part.indexOf('\r\n\r\n');
            if (split > 0) {
              const hdr = part.subarray(0, split).toString('utf8');
              const fnMatch = /filename="([^"]+)"/i.exec(hdr);
              if (fnMatch) uploadedFilename = path.basename(fnMatch[1]!);
              if (/content-disposition:[^\r\n]*\b(?:filename=|name="(?:file|bundle|data)")/i.test(hdr)) {
                fs.writeFileSync(uploadFile, part.subarray(split + 4, part.length - 2));
                found = true;
                break;
              }
            }
            at = next;
          }
          if (!found) throw badRequest('表单中未找到备份文件');
        }

        const { bundle, tempDirs } = await parseLegacyArchiveFile(uploadFile, uploadedFilename, {
          includeTranscripts: url.searchParams.get('includeTranscripts') !== '0',
          includeAttachments: url.searchParams.get('includeAttachments') !== '0',
          includeUsage: url.searchParams.get('includeUsage') === '1',
        });
        const previewId = globalLegacyMigrationStaging.put(auth.user.id, bundle, [uploadDir, ...tempDirs]);
        sendJson(res, 200, { ok: true, preview: buildLegacyMigrationPreview(previewId, bundle) });
        return true;
      } catch (err) {
        fs.rmSync(uploadDir, { recursive: true, force: true });
        throw err;
      }
    }

    if (sub === '/migrate/legacy/archive/execute') {
      const body = (await readJson(req, 256 * 1024)) as Record<string, unknown>;
      const previewId = typeof body.previewId === 'string' ? body.previewId.trim() : '';
      if (!previewId) throw badRequest('缺少 previewId，请先上传或解析备份文件');
      const staged = globalLegacyMigrationStaging.get(previewId, auth.user.id);
      if (!staged) throw badRequest('迁移预览已过期或不存在，请重新上传或解析');
      try {
        const result = importLegacyHostBundle(deps, auth.user.id, staged.bundle, parseImportOpts(body));
        sendJson(res, 200, result);
        return true;
      } finally {
        globalLegacyMigrationStaging.remove(previewId);
      }
    }
  }

  /* ---------------------- Memory v2 Config & External Provider ---------------------- */
  if (sub === '/memory/config') {
    if (method === 'GET') {
      const cfg = deps.db.getMemoryConfigPublic();
      const stats = deps.db.getMemoryStats();
      const modelCfg = deps.db.getModelConfigRow().config;
      const memoryRoute = modelCfg.scenarioRoutes?.memory ?? null;
      const profile = memoryRoute
        ? modelCfg.profiles.find((p) => p.id === memoryRoute.profileId) ?? null
        : null;
      sendJson(res, 200, {
        ok: true,
        config: cfg,
        stats,
        defaultBaseUrls: DEFAULT_EXTERNAL_MEMORY_BASE_URLS,
        scenarioRoute: memoryRoute
          ? {
              profileId: memoryRoute.profileId,
              profileName: profile?.name ?? memoryRoute.profileId,
              model: profile?.model ?? '',
              effort: memoryRoute.effort,
            }
          : null,
      });
      return true;
    }
    if (method === 'PUT' || method === 'PATCH') {
      const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
      const extRaw = body.externalProvider && typeof body.externalProvider === 'object'
        ? (body.externalProvider as Record<string, unknown>)
        : undefined;
      const validProviders = new Set(['none', 'mem0', 'supermemory', 'honcho', 'hindsight']);
      const extProvider = extRaw?.provider !== undefined ? String(extRaw.provider) : undefined;
      if (extProvider !== undefined && !validProviders.has(extProvider)) {
        throw badRequest(`invalid external memory provider: ${extProvider}`);
      }
      if (extRaw?.baseUrl && typeof extRaw.baseUrl === 'string' && extRaw.baseUrl.trim()) {
        try {
          const u = new URL(extRaw.baseUrl.trim());
          if (u.protocol !== 'http:' && u.protocol !== 'https:') {
            throw new Error('unsupported protocol');
          }
        } catch {
          throw badRequest('invalid external memory provider baseUrl');
        }
      }
      const saved = deps.db.saveMemoryConfig({
        ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
        ...(typeof body.fallbackToChatModel === 'boolean' ? { fallbackToChatModel: body.fallbackToChatModel } : {}),
        ...(typeof body.extractFromCron === 'boolean' ? { extractFromCron: body.extractFromCron } : {}),
        ...(typeof body.extractFromGroupChat === 'boolean' ? { extractFromGroupChat: body.extractFromGroupChat } : {}),
        ...(typeof body.minNewTurns === 'number' ? { minNewTurns: body.minNewTurns } : {}),
        ...(typeof body.idleSeconds === 'number' ? { idleSeconds: body.idleSeconds } : {}),
        ...(typeof body.preCompactionFlush === 'boolean' ? { preCompactionFlush: body.preCompactionFlush } : {}),
        ...(typeof body.autoDreamEnabled === 'boolean' ? { autoDreamEnabled: body.autoDreamEnabled } : {}),
        ...(typeof body.dreamIdleMinutes === 'number' ? { dreamIdleMinutes: body.dreamIdleMinutes } : {}),
        ...(typeof body.dreamIntervalHours === 'number' ? { dreamIntervalHours: body.dreamIntervalHours } : {}),
        ...(typeof body.dreamMinNewItems === 'number' ? { dreamMinNewItems: body.dreamMinNewItems } : {}),
        ...(typeof body.promptBudgetChars === 'number' ? { promptBudgetChars: body.promptBudgetChars } : {}),
        ...(extRaw
          ? {
              externalProvider: {
                ...(extProvider !== undefined
                  ? { provider: extProvider as 'none' | 'mem0' | 'supermemory' | 'honcho' | 'hindsight' }
                  : {}),
                ...(extRaw.mode === 'recall_and_write' || extRaw.mode === 'recall_only'
                  ? { mode: extRaw.mode }
                  : {}),
                ...(typeof extRaw.baseUrl === 'string' ? { baseUrl: extRaw.baseUrl } : {}),
                ...(typeof extRaw.apiKey === 'string' ? { apiKey: extRaw.apiKey } : {}),
                ...(extRaw.clearApiKey === true ? { clearApiKey: true } : {}),
                ...(typeof extRaw.namespace === 'string' ? { namespace: extRaw.namespace } : {}),
                ...(typeof extRaw.timeoutMs === 'number' ? { timeoutMs: extRaw.timeoutMs } : {}),
                ...(typeof extRaw.allowLocalhost === 'boolean' ? { allowLocalhost: extRaw.allowLocalhost } : {}),
              },
            }
          : {}),
      });
      sendJson(res, 200, { ok: true, config: saved, stats: deps.db.getMemoryStats() });
      return true;
    }
  }

  if (sub === '/memory/provider/test' && method === 'POST') {
    const body = (await readJson(req, 32 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const saved = deps.db.getMemoryConfigPublic().externalProvider;
    const validProviders = new Set(['none', 'mem0', 'supermemory', 'honcho', 'hindsight']);
    const provider = typeof body.provider === 'string' && validProviders.has(body.provider)
      ? (body.provider as 'none' | 'mem0' | 'supermemory' | 'honcho' | 'hindsight')
      : saved.provider;
    if (provider === 'none') {
      sendJson(res, 200, { ok: false, latencyMs: 0, detail: 'No external memory provider selected' });
      return true;
    }
    const requestedBaseUrl = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : saved.baseUrl;
    const sameOriginAsSaved = (() => {
      try {
        if (!saved.baseUrl?.trim()) return false;
        const a = new URL(requestedBaseUrl || saved.baseUrl);
        const b = new URL(saved.baseUrl);
        return a.origin === b.origin && provider === saved.provider;
      } catch {
        return false;
      }
    })();
    const providedApiKey = typeof body.apiKey === 'string' && body.apiKey.trim() ? body.apiKey.trim() : null;
    const apiKey = providedApiKey ?? (sameOriginAsSaved ? deps.db.getExternalMemoryApiKey() : null);
    const adapter = createExternalMemoryProvider(
      {
        provider,
        mode: body.mode === 'recall_and_write' ? 'recall_and_write' : saved.mode,
        baseUrl: requestedBaseUrl,
        hasApiKey: Boolean(apiKey),
        apiKeyMasked: '',
        namespace: typeof body.namespace === 'string' ? body.namespace : saved.namespace,
        timeoutMs: typeof body.timeoutMs === 'number' ? body.timeoutMs : saved.timeoutMs,
        allowLocalhost: typeof body.allowLocalhost === 'boolean' ? body.allowLocalhost : saved.allowLocalhost,
        headers: sameOriginAsSaved ? saved.headers : {},
      },
      apiKey,
    );
    if (!adapter) {
      sendJson(res, 200, { ok: false, latencyMs: 0, detail: 'Provider adapter unavailable' });
      return true;
    }
    const result = await adapter.testConnection();
    sendJson(res, 200, result);
    return true;
  }

  if (sub === '/memory/dream' && method === 'POST') {
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const agentId = typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : undefined;
    if (!deps.kernel) {
      throw new HttpError(503, 'agent kernel unavailable');
    }
    const result = await deps.kernel.memoryExtractor.runDreamConsolidation({
      agentId,
      force: true,
    });
    sendJson(res, 200, { ...result, stats: deps.db.getMemoryStats() });
    return true;
  }

  void badRequest;
  throw notFound(`unknown admin route: ${sub}`);
}

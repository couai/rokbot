import { createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  EffortLevelSchema,
  isEntryDeletable,
  NOTIFICATION_SOUND_IDS,
  parseAcceptLanguageHeader,
  RouteFallbackSchema,
  type EffortLevel,
  type ModelRoute,
  type NotificationSound,
  type RouteFallback,
  type ScenarioRoute,
  type TolerantTranscriptEntry,
} from '@rokbot/protocol';
import { hashPassword, verifyPassword } from '../auth/passwords.js';
import { ADMIN_COOKIE_NAME, type AuthContext, type AuthService } from '../auth/service.js';
import type { BoxManager } from '../box/client.js';
import { HostLocalBoxClient } from '../box/host-local-box.js';
import { HOST_LOCAL_COMPUTER_ID } from '../box/host-cua-driver.js';
import {
  cleanAllowedHosts,
  syncSharedBrowserInContainerBox,
  syncSharedBrowserOnHost,
  validateSharedBrowserPayload,
} from './shared-browser-sync.js';
import { detectHostGuiCapabilities } from '../box/host-os-drivers.js';
import { CUA_DRIVER_TOOLS } from '../connectors/catalog.js';
import type { ComposioGatewayManager } from '../connectors/composio.js';
import type { ConnectorsManager } from '../connectors/manager.js';
import type { OAuthPkceManager } from '../connectors/oauth.js';
import { resolveModelCapabilities } from '../kernel/providers/model-policy.js';
import { handleConnectorRoutes } from '../connectors/routes.js';
import { getPluginEngine } from '../plugins/engine.js';
import { ProactiveEngine, resolveEffectiveProactiveCallEnabled } from '../kernel/proactive.js';
import type { AgyRuntimeContext } from '../plugins/agy-remote.js';
import type { CodingWorkbenchRuntimeContext } from '../plugins/coding-workbench-remote.js';
import { handlePluginRoutes } from '../plugins/routes.js';
import type { EventBus } from '../events/bus.js';
import type { CuaRelay } from '../kernel/cua-relay.js';
import { isUserVoiceHabitCandidate, type AgentKernel } from '../kernel/kernel.js';
import { sanitizeOAuthErrorMessage, type ModelOAuthManager } from '../kernel/oauth-providers.js';
import { stripThinkTagBlocks } from '../kernel/providers/think-tag-filter.js';
import type { FetchLike } from '../kernel/providers/types.js';
import type { ModelRouter } from '../kernel/router.js';
import { isValidCron, type AutomationScheduler } from '../kernel/scheduler.js';
import { buildWidgetDeck } from '../kernel/widget-deck.js';
import { normalizeAvatarStyle, resolveLocalToolPermission, type AgentRecord, type HostDatabase } from '../storage/db.js';
import { buildUsageOverview, buildUsageReport } from '../storage/usage.js';
import { badRequest, conflict, forbidden, HttpError, notFound, parseCookies, readBody, readJson, sendJson } from '../util/http.js';
import { newToken, sha256Hex, uuid } from '../util/ids.js';
import { RateLimiter } from '../util/rate-limit.js';
const migrateUploadLimiter = new RateLimiter();
const mediaQuotaLimiter = new RateLimiter();

function startOfUtcDayMs(nowMs = Date.now()): number {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

function enforceMemberMediaQuota(
  db: HostDatabase,
  auth: AuthContext,
  group: 'search' | 'suggestions' | 'voice' | 'avatar',
  opts?: { checkDailySpend?: boolean },
): void {
  if (auth.user.role === 'admin') return;
  const quota = db.getUserQuota(auth.user.id);
  if (!quota.enabled) {
    throw forbidden('account quota disabled by admin');
  }
  const rpmLimit = quota.mediaRpmLimit != null && quota.mediaRpmLimit > 0 ? quota.mediaRpmLimit : 30;
  const rate = mediaQuotaLimiter.check(`${auth.user.id}:${group}`, rpmLimit, 60_000);
  if (!rate.ok) {
    throw new HttpError(429, `rate limit exceeded for ${group} (${rpmLimit}/min)`, {
      'Retry-After': String(rate.retryAfterSec),
    });
  }
  if (opts?.checkDailySpend !== false && quota.dailySpendLimitUsd != null && quota.dailySpendLimitUsd > 0) {
    const spent = db.getUserSpendAndTokens(auth.user.id, startOfUtcDayMs()).spendUsd;
    if (spent >= quota.dailySpendLimitUsd) {
      throw new HttpError(429, 'daily spend quota exceeded');
    }
  }
}
import { generateArtisticAvatarPng } from '../util/png.js';
import type { HotReloadResult, HotReloadScope } from './app.js';
import {
  computeFileEtag,
  resolveScaledImageThumbnail,
  serveRangeFile,
  type AttachmentService,
} from './attachments.js';
import { compileCanvasTsx } from './canvas-compiler.js';

const KNOWN_CONNECTOR_IDS = new Set([
  'gmail',
  'google-calendar',
  'google-drive',
  'slack',
  'notion',
  'github',
  'gitlab',
  'linear',
  'jira',
  'figma',
  'stripe',
  'discord',
  'airtable',
  'asana',
  'trello',
  'hubspot',
  'salesforce',
  'shopify',
  'zendesk',
  'dropbox',
  'x',
  'telegram',
  'feishu',
  'dingtalk',
]);

export function detectCanvasRequiredConnectors(
  sourceTsx?: string | null,
  html?: string | null,
): string[] {
  const combined = `${sourceTsx ?? ''}\n${html ?? ''}`;
  if (!combined.trim()) return [];
  const found = new Set<string>();
  const addId = (raw: string) => {
    const clean = raw.trim().toLowerCase().replace(/^['"]|['"]$/g, '');
    if (KNOWN_CONNECTOR_IDS.has(clean)) found.add(clean);
  };
  for (const m of combined.matchAll(/data-(?:rokbot-)?connector=["']([a-z0-9_-]+)["']/gi)) {
    if (m[1]) addId(m[1]);
  }
  for (const m of combined.matchAll(/requiredConnectors\s*[:=]\s*\[([^\]]+)\]/gi)) {
    if (m[1]) {
      for (const item of m[1].split(',')) addId(item);
    }
  }
  for (const m of combined.matchAll(/useConnector\(\s*["']([a-z0-9_-]+)["']/gi)) {
    if (m[1]) addId(m[1]);
  }
  for (const m of combined.matchAll(/\/local\/connectors\/([a-z0-9_-]+)/gi)) {
    if (m[1]) addId(m[1]);
  }
  return Array.from(found);
}
import { generateMediaImage, getVoiceOptions, transcribeAudio } from './external-services.js';
import { handleFederationLocalRoutes } from './federation.js';
import type { LinkPreviewService } from './link-preview.js';
import type { PushDispatcher } from '../notifications/push.js';
import { handleLocalExecRoutes, type LocalExecBridge } from './local-exec.js';
import { executeMigrationImport, parseMigrationPayload, type ParsedMigrationPackage } from './migrate.js';
import { handleShareRoutes } from './sharing.js';
import { HOST_VERSION, type RpcRouter } from './rpc.js';
import type { HostUpdatesService } from './updates.js';
import * as voiceModule from './voice.js';
import { handleR24ParityRoute } from './r24-routes.js';
import { normalizeVoicePreference, synthesizeDemoWav, type VoiceGateway } from './voice.js';

type SynthesizeSpeechAudioFn = (opts: {
  text: string;
  voice?: string;
  speed?: number;
  dataDir?: string;
  fetchImpl?: FetchLike;
}) => Promise<{ buffer: Buffer; contentType: string; isFallback: boolean }>;

export interface LocalDeps {
  db: HostDatabase;
  auth: AuthService;
  bus: EventBus;
  router: ModelRouter;
  kernel: AgentKernel;
  hotReloadConfig?: (scope: HotReloadScope, changedAgentId?: string) => HotReloadResult;
  boxManager: BoxManager;
  connectors: ConnectorsManager;
  cuaRelay: CuaRelay;
  scheduler: AutomationScheduler;
  attachments: AttachmentService;
  voice: VoiceGateway;
  localExec?: LocalExecBridge;
  agyRuntime?: AgyRuntimeContext;
  workbenchRuntime?: CodingWorkbenchRuntimeContext;
  oauth?: OAuthPkceManager;
  composio?: ComposioGatewayManager;
  modelOAuth?: ModelOAuthManager;
  linkPreview: LinkPreviewService;
  updates?: HostUpdatesService;
  rpc: RpcRouter;
  push?: PushDispatcher;
  fetchImpl?: FetchLike;
}

const DEFAULT_SUGGESTIONS_SETTINGS = {
  enabled: true,
  aiEnabled: true,
  completionEnabled: true,
  learningEnabled: true,
  localCompletionEnabled: true,
  quickPhrases: [
    { id: 'qp-1', text: 'Summarize our status' },
    { id: 'qp-2', text: 'Run checks and report' },
  ],
};

interface SuggestionsCacheEntry {
  expiresAtMs: number;
  aiSuggestions: string[];
}

const suggestionsMemoryCache = new Map<string, SuggestionsCacheEntry>();
const passwordFailureTracker = new Map<string, { count: number; resetAtMs: number }>();

const DEFAULT_PROACTIVE_DEFAULTS = {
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

function sanitizeUserVoiceText(raw: string): string {
  const cleaned = raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  if (!isUserVoiceHabitCandidate(cleaned)) return '';
  return cleaned;
}

function isZhLocale(locale: string): boolean {
  return locale.toLowerCase().startsWith('zh');
}

function getUserSuggestionsSettings(db: HostDatabase, userId: string): {
  enabled: boolean;
  aiEnabled: boolean;
  completionEnabled: boolean;
  learningEnabled: boolean;
  localCompletionEnabled: boolean;
  quickPhrases: { id: string; text: string }[];
  updatedAt: string | null;
} {
  const scope = `suggestions:${userId}`;
  const existing = db.db.prepare('SELECT settings_json FROM host_settings WHERE scope = ?').get(scope) as
    | { settings_json: string }
    | undefined;
  const globalExisting = !existing
    ? (db.db.prepare('SELECT settings_json FROM host_settings WHERE scope = ?').get('suggestions') as
        | { settings_json: string }
        | undefined)
    : undefined;
  const effectiveScope = existing ? scope : globalExisting ? 'suggestions' : null;
  if (!effectiveScope) {
    return {
      ...DEFAULT_SUGGESTIONS_SETTINGS,
      quickPhrases: DEFAULT_SUGGESTIONS_SETTINGS.quickPhrases.map((p) => ({ ...p })),
      updatedAt: null,
    };
  }
  const cur = db.getJsonScope<Record<string, unknown>>(effectiveScope, DEFAULT_SUGGESTIONS_SETTINGS);
  const phrases = Array.isArray(cur.quickPhrases)
    ? (cur.quickPhrases as { id?: unknown; text?: unknown }[])
        .filter((p) => p && typeof p.id === 'string' && typeof p.text === 'string' && p.text.trim())
        .map((p) => ({ id: String(p.id), text: String(p.text).trim() }))
    : [];
  return {
    enabled: cur.enabled !== false,
    aiEnabled: cur.aiEnabled !== false,
    completionEnabled: cur.completionEnabled !== false,
    learningEnabled: cur.learningEnabled !== false,
    localCompletionEnabled: cur.localCompletionEnabled !== false,
    quickPhrases: phrases,
    updatedAt: typeof cur.updatedAt === 'string' ? cur.updatedAt : null,
  };
}

function buildSmartSuggestions(
  locale: string,
  agent: AgentRecord | null,
  lastContextText: string,
  quotes: string[],
): string[] {
  const zh = isZhLocale(locale);
  const context = `${lastContextText} ${quotes.join(' ')}`.toLowerCase();
  let candidates: string[];
  if (zh) {
    if (/报错|错误|bug|失败|异常|error/.test(context)) {
      candidates = ['定位根因并给出修复方案', '检查相关日志和复现步骤', '补一个回归测试验证修复'];
    } else if (/计划|方案|设计|需求|架构/.test(context)) {
      candidates = ['拆解成可执行步骤和优先级', '列出主要风险与备选方案', '先从第一步开始实施'];
    } else if (/代码|实现|重构|pr|提交/.test(context)) {
      candidates = ['跑一下测试确认没有回归', '总结这次改动的核心要点', '检查边界条件和错误处理'];
    } else {
      const botRef = agent?.name ? `给 ${agent.name}：` : '';
      candidates = [
        `${botRef}总结一下当前进度和下一步`,
        '列出待办事项并按优先级排序',
        '帮我快速检查一下关键细节',
      ];
    }
  } else {
    if (/error|bug|fail|crash|exception/.test(context)) {
      candidates = ['Find the root cause and propose a fix', 'Check logs and reproduction steps', 'Add a regression test for this'];
    } else if (/plan|design|spec|architecture/.test(context)) {
      candidates = ['Break this into actionable next steps', 'List key risks and trade-offs', 'Start implementing step 1'];
    } else if (/code|commit|test|refactor|pr/.test(context)) {
      candidates = ['Run the test suite and report results', 'Summarize the key changes', 'Check edge cases and error handling'];
    } else {
      candidates = ['Summarize our current progress', 'List open tasks by priority', 'Run a quick status check'];
    }
  }
  return candidates.map(sanitizeUserVoiceText).filter(Boolean).slice(0, 3);
}

function buildSmartCompletion(
  text: string,
  locale: string,
  habitTexts: string[],
  localCompletionEnabled: boolean,
): { completion: string; source: string } {
  const trimmed = text.trim();
  const lower = trimmed.toLowerCase();
  if (localCompletionEnabled) {
    for (const h of habitTexts) {
      if (h.toLowerCase().startsWith(lower) && h.length > trimmed.length) {
        const suffix = h.slice(trimmed.length);
        if (suffix.trim()) {
          return { completion: suffix, source: 'habit' };
        }
      }
    }
  }
  const zh = isZhLocale(locale) || /[\u4e00-\u9fff]/.test(trimmed);
  let suffix = '';
  if (zh) {
    if (/总结|汇总/.test(trimmed)) suffix = '目前的进展和下一步计划';
    else if (/检查|排查/.test(trimmed)) suffix = '相关日志和边界条件';
    else if (/帮我/.test(trimmed)) suffix = '整理关键要点并给出建议';
    else suffix = '，并列出关键结论';
  } else {
    if (/\bsummar/i.test(trimmed)) suffix = ' the key progress and next steps.';
    else if (/\bcheck\b|\bverify\b|\btest\b/i.test(trimmed)) suffix = ' and report any issues found.';
    else if (/\bplease\b|\bhelp\b/i.test(trimmed)) suffix = ' outline the next actionable steps.';
    else suffix = ' and highlight the key takeaways.';
  }
  // Ensure completion doesn't sound like an assistant offer
  if (!isUserVoiceHabitCandidate(trimmed + suffix)) {
    return { completion: '', source: 'filtered' };
  }
  return { completion: suffix, source: 'model' };
}

function getUserNotificationSettings(db: HostDatabase, userId: string): {
  frequency: 'every-reply' | 'task-complete' | 'action-needed';
  sound: NotificationSound;
  playSound: boolean;
} {
  const key = `notif_settings:${userId}`;
  const raw = db.getJsonScope<Record<string, unknown>>(key, {});
  const freq =
    raw.frequency === 'task-complete' || raw.frequency === 'action-needed' ? raw.frequency : 'every-reply';
  const sound: NotificationSound =
    typeof raw.sound === 'string' && (NOTIFICATION_SOUND_IDS as readonly string[]).includes(raw.sound)
      ? (raw.sound as NotificationSound)
      : 'ping-1-open-blip';
  const playSound = typeof raw.playSound === 'boolean' ? raw.playSound : true;
  return { frequency: freq, sound, playSound };
}

function buildUserProfilePayload(user: {
  id: string;
  username: string;
  displayName: string;
  role: string;
  avatarDataUrl: string | null;
  updatedAtMs: number;
}) {
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    role: user.role,
    hostName: os.hostname(),
    avatarDataUrl: user.avatarDataUrl,
    updatedAt: new Date(user.updatedAtMs).toISOString(),
    updatedAtMs: user.updatedAtMs,
  };
}

function inferPersonaArchetype(ag: AgentRecord, styleOverride?: string): {
  archetype: 'executive' | 'companion' | 'coach' | 'researcher' | 'concise';
  labelZh: string;
  labelEn: string;
  toneZh: string;
  toneEn: string;
} {
  const catalog = {
    executive: {
      archetype: 'executive' as const,
      labelZh: '执行助理',
      labelEn: 'Executive Assistant',
      toneZh: '条理清晰、精炼高效',
      toneEn: 'Clear, structured, and concise',
    },
    companion: {
      archetype: 'companion' as const,
      labelZh: '贴心伙伴',
      labelEn: 'Companion',
      toneZh: '温和自然、主动关心',
      toneEn: 'Warm, conversational, and supportive',
    },
    coach: {
      archetype: 'coach' as const,
      labelZh: '效率教练',
      labelEn: 'Coach',
      toneZh: '目标导向、积极推进',
      toneEn: 'Goal-oriented and motivating',
    },
    researcher: {
      archetype: 'researcher' as const,
      labelZh: '研究分析',
      labelEn: 'Researcher',
      toneZh: '严谨深入、结构化洞察',
      toneEn: 'Analytical, thorough, and evidence-based',
    },
    concise: {
      archetype: 'concise' as const,
      labelZh: '极简速报',
      labelEn: 'Concise',
      toneZh: '短句直达重点',
      toneEn: 'Ultra-brief bullet points',
    },
  };
  if (styleOverride && styleOverride in catalog) {
    return catalog[styleOverride as keyof typeof catalog];
  }
  const hay = `${ag.name} ${ag.title} ${ag.description}`.toLowerCase();
  if (/research|analyst|study|data|研究|分析|调研/.test(hay)) return catalog.researcher;
  if (/coach|mentor|trainer|fitness|教练|督促/.test(hay)) return catalog.coach;
  if (/friend|companion|chat|life|伙伴|陪伴|生活/.test(hay)) return catalog.companion;
  if (/brief|concise|quick|ops|alert|速报|监控/.test(hay)) return catalog.concise;
  return catalog.executive;
}

function isWithinQuietHours(startStr: string, endStr: string, now = new Date()): boolean {
  const parseHm = (s: string): number | null => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
    if (!m) return null;
    const h = Number(m[1]);
    const min = Number(m[2]);
    if (h < 0 || h > 23 || min < 0 || min > 59) return null;
    return h * 60 + min;
  };
  const s = parseHm(startStr);
  const e = parseHm(endStr);
  if (s === null || e === null || s === e) return false;
  const cur = now.getHours() * 60 + now.getMinutes();
  return s < e ? cur >= s && cur < e : cur >= s || cur < e;
}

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
    agent?: AgentRecord | null;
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
  return readProactiveBotRow(db, agentId)!;
}

function normalizeDeletableText(entry: TolerantTranscriptEntry): {
  role: 'user' | 'assistant';
  text: string;
} {
  let role: 'user' | 'assistant' = 'assistant';
  let text = '';
  if (entry.kind === 'message') {
    role = (entry as { role?: string }).role === 'user' ? 'user' : 'assistant';
    text = String((entry as { content?: string }).content ?? '');
  } else if (entry.kind === 'send-message') {
    const msg = (entry as { message?: Record<string, unknown> }).message ?? {};
    const t = String(msg.type ?? 'text');
    if (t === 'image') text = `[图片] ${String(msg.content ?? msg.caption ?? '')}`.trim();
    else text = String(msg.content ?? msg.text ?? msg.title ?? '');
  } else if (entry.kind === 'agent-message') {
    text = String((entry as { content?: string }).content ?? '');
  } else if (entry.kind === 'user-attachment') {
    role = 'user';
    const fn = String((entry as { file_name?: string }).file_name ?? 'file');
    const mime = String((entry as { mimeType?: string }).mimeType ?? '');
    const tag = mime.startsWith('image/')
      ? '[图片]'
      : mime.startsWith('video/')
        ? '[视频]'
        : mime.startsWith('audio/')
          ? '[语音]'
          : '[附件]';
    text = `${tag} ${fn}`;
  }
  const normalized = text.replace(/\s+/g, ' ').trim();
  return { role, text: (normalized || '[消息]').slice(0, 500) };
}

function validateTimeZone(tz: string): boolean {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export async function handleLocalRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  auth: AuthContext,
  deps: LocalDeps,
  origin: string,
): Promise<boolean> {
  const method = (req.method ?? 'GET').toUpperCase();
  const pathname = url.pathname;

  /* ---------------------------- 1. Status ---------------------------- */
  if (pathname === '/local/status' && method === 'GET') {
    sendJson(res, 200, {
      ok: true,
      initialized: deps.auth.isInitialized(),
      needsModel: deps.router.needsModel(),
      canConfigureModel: auth.hasAdminStepUp,
      hostVersion: HOST_VERSION,
      defaultMachineId: 'local',
      role: auth.user.role,
      user: {
        id: auth.user.id,
        username: auth.user.username,
        displayName: auth.user.displayName,
        role: auth.user.role,
      },
    });
    return true;
  }

  if (await handleR24ParityRoute(req, res, url, pathname, method, origin, auth, deps)) {
    return true;
  }

  /* ---------------------------- 1b. Search & Link Preview ---------------------------- */
  if (pathname === '/local/search' && method === 'POST') {
    enforceMemberMediaQuota(deps.db, auth, 'search', { checkDailySpend: false });
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    sendJson(res, 200, deps.rpc.runSearchMessages(body, 'searchMessages', auth, false));
    return true;
  }

  if (pathname === '/local/search' && method === 'GET') {
    enforceMemberMediaQuota(deps.db, auth, 'search', { checkDailySpend: false });
    const q = url.searchParams.get('q') ?? url.searchParams.get('query') ?? '';
    const agentId = url.searchParams.get('agentId') ?? undefined;
    const limitParam = url.searchParams.get('limit');
    const cursor = url.searchParams.get('cursor') ?? undefined;
    const includeBotsParam = url.searchParams.get('includeBots');
    const args: Record<string, unknown> = {
      query: q,
      ...(agentId ? { agentId } : {}),
      ...(limitParam ? { limit: Number(limitParam) || 50 } : {}),
      ...(cursor ? { cursor } : {}),
      ...(includeBotsParam !== null ? { includeBots: includeBotsParam !== '0' && includeBotsParam !== 'false' } : {}),
    };
    sendJson(res, 200, deps.rpc.runSearchMessages(args, 'searchMessages', auth, false));
    return true;
  }

  if (pathname === '/local/link-preview' && method === 'POST') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const rawUrl = typeof body.url === 'string' ? body.url : '';
    const result = await deps.linkPreview.unfurl({
      url: rawUrl,
      userId: auth.user.id,
      cacheOnly: body.cacheOnly === true,
    });
    sendJson(res, 200, result);
    return true;
  }

  if (pathname === '/local/link-preview' && method === 'GET') {
    const rawUrl = url.searchParams.get('url') ?? '';
    const cacheOnly = url.searchParams.get('cacheOnly') === '1' || url.searchParams.get('cacheOnly') === 'true';
    const result = await deps.linkPreview.unfurl({
      url: rawUrl,
      userId: auth.user.id,
      cacheOnly,
    });
    sendJson(res, 200, result);
    return true;
  }

  /* ---------------------------- 2-6. Model ---------------------------- */
  if (pathname === '/local/model/summary' && method === 'GET') {
    const canEditDefaultRoute = auth.user.role === 'admin' || auth.hasAdminStepUp;
    const isAdminViewer = auth.user.role === 'admin' || auth.hasAdminStepUp;
    const ownedAgentIds = new Set(deps.db.listOwnedAgentRecords(auth.user.id).map((a) => a.id));
    const pub = deps.router.getPublicResponse(canEditDefaultRoute);
    const cfg = pub.config;
    const provMap = new Map(cfg.providers.map((p) => [p.id, p]));
    const profiles = cfg.profiles.map((pr) => {
      const prov = provMap.get(pr.providerId);
      const rawOAuthStatus = prov?.oauthStatus as string | undefined;
      let oauthStatus =
        rawOAuthStatus === 'connected' ||
        rawOAuthStatus === 'expiring' ||
        rawOAuthStatus === 'expired' ||
        rawOAuthStatus === 'error'
          ? (rawOAuthStatus === 'expiring' ? 'connected' : rawOAuthStatus)
          : undefined;
      if (
        (rawOAuthStatus === 'connected' || rawOAuthStatus === 'expiring') &&
        typeof prov?.oauthExpiresAtMs === 'number' &&
        prov.oauthExpiresAtMs <= Date.now()
      ) {
        oauthStatus = 'expired';
      }
      return {
        id: pr.id,
        name: pr.name,
        providerId: pr.providerId,
        providerName: prov?.name ?? pr.providerId,
        model: pr.model,
        authType: prov?.authType ?? ('api-key' as const),
        ...(isAdminViewer && prov?.accountLabel ? { accountLabel: prov.accountLabel } : {}),
        ...(isAdminViewer && oauthStatus ? { oauthStatus } : {}),
        ...(isAdminViewer && typeof prov?.oauthExpiresAtMs === 'number'
          ? { oauthExpiresAtMs: prov.oauthExpiresAtMs }
          : {}),
        ...(pr.efforts && pr.efforts.length > 0
          ? { efforts: pr.efforts }
          : (() => {
              const inferred = resolveModelCapabilities(pr.model).efforts;
              return {
                efforts: (inferred.length > 0
                  ? ['default', ...inferred]
                  : ['default', 'low', 'medium', 'high']) as EffortLevel[],
              };
            })()),
        ...(pr.contextWindowTokens !== undefined ? { contextWindowTokens: pr.contextWindowTokens } : {}),
        ...(pr.summaryThresholdTokens !== undefined ? { summaryThresholdTokens: pr.summaryThresholdTokens } : {}),
      };
    });
    const scopedBotRoutes: Record<string, ModelRoute> = {};
    for (const [aid, route] of Object.entries(cfg.botRoutes ?? {})) {
      if (ownedAgentIds.has(aid) && route) {
        scopedBotRoutes[aid] = route;
      }
    }
    const scopedBotVoiceRoutes: Record<string, ScenarioRoute> = {};
    for (const [aid, route] of Object.entries(cfg.botVoiceRoutes ?? {})) {
      if (ownedAgentIds.has(aid) && route) {
        scopedBotVoiceRoutes[aid] = route;
      }
    }
    sendJson(res, 200, {
      ok: true,
      revision: pub.reload.revision,
      defaultRoute: cfg.defaultRoute,
      botRoutes: scopedBotRoutes,
      voiceCallRoute: cfg.scenarioRoutes?.voiceCall ?? null,
      botVoiceRoutes: scopedBotVoiceRoutes,
      profiles,
      canEditDefaultRoute,
    });
    return true;
  }

  if (pathname === '/local/model/default-route' && method === 'POST') {
    if (auth.user.role !== 'admin' && !auth.hasAdminStepUp) {
      throw forbidden('admin authorization required');
    }
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    if (!('profileId' in body)) {
      throw badRequest('profileId is required (string or null)');
    }
    const profileId = body.profileId === null ? null : typeof body.profileId === 'string' ? body.profileId.trim() : undefined;
    if (profileId === undefined || profileId === '') {
      throw badRequest('profileId must be a non-empty string or null');
    }
    let effort: EffortLevel = 'default';
    if (body.effort !== undefined) {
      const parsedEffort = EffortLevelSchema.safeParse(body.effort);
      if (!parsedEffort.success) {
        throw badRequest(`invalid effort level: ${String(body.effort)}`);
      }
      effort = parsedEffort.data;
    }

    const mutated = deps.db.mutateModelConfig<ModelRoute | null>((cfg) => {
      if (profileId !== null && !cfg.profiles.some((p) => p.id === profileId)) {
        throw badRequest(`unknown profileId: ${profileId}`);
      }
      const nextDefaultRoute: ModelRoute | null =
        profileId === null
          ? null
          : {
              profileId,
              effort: body.effort !== undefined ? effort : cfg.defaultRoute?.effort ?? 'default',
              fallbacks: cfg.defaultRoute?.fallbacks ?? [],
            };
      cfg.defaultRoute = nextDefaultRoute;
      return { config: cfg, result: nextDefaultRoute };
    });

    deps.hotReloadConfig?.('models');
    sendJson(res, 200, {
      ok: true,
      defaultRoute: mutated.result,
      revision: String(mutated.revision),
    });
    return true;
  }

  if (pathname === '/local/model/voice-call-route' && method === 'POST') {
    if (auth.user.role !== 'admin' && !auth.hasAdminStepUp) {
      throw forbidden('admin authorization required');
    }
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    if (!('profileId' in body)) {
      throw badRequest('profileId is required (string or null)');
    }
    const profileId =
      body.profileId === null
        ? null
        : typeof body.profileId === 'string'
          ? body.profileId.trim()
          : undefined;
    if (profileId === undefined || profileId === '') {
      throw badRequest('profileId must be a non-empty string or null');
    }
    let effort: EffortLevel = 'default';
    if (body.effort !== undefined) {
      const parsedEffort = EffortLevelSchema.safeParse(body.effort);
      if (!parsedEffort.success) {
        throw badRequest(`invalid effort level: ${String(body.effort)}`);
      }
      effort = parsedEffort.data;
    }

    const mutated = deps.db.mutateModelConfig<ScenarioRoute | null>((cfg) => {
      if (profileId !== null && !cfg.profiles.some((p) => p.id === profileId)) {
        throw badRequest(`unknown profileId: ${profileId}`);
      }
      cfg.scenarioRoutes = cfg.scenarioRoutes ?? {};
      if (profileId === null) {
        delete cfg.scenarioRoutes.voiceCall;
        return { config: cfg, result: null };
      }
      const nextRoute: ScenarioRoute = {
        profileId,
        effort: body.effort !== undefined ? effort : cfg.scenarioRoutes.voiceCall?.effort ?? 'default',
      };
      cfg.scenarioRoutes.voiceCall = nextRoute;
      return { config: cfg, result: nextRoute };
    });

    deps.hotReloadConfig?.('models');
    deps.bus.publish('model-config', {
      revision: String(mutated.revision),
      updatedAt: mutated.updatedAt,
      scope: 'models',
    });
    sendJson(res, 200, {
      ok: true,
      voiceCallRoute: mutated.result,
      revision: String(mutated.revision),
    });
    return true;
  }

  if (pathname === '/local/model/oauth/refresh' && method === 'POST') {
    if (auth.user.role !== 'admin' && !auth.hasAdminStepUp) {
      throw forbidden('admin access required');
    }
    if (!deps.modelOAuth) {
      sendJson(res, 503, { error: 'model OAuth manager unavailable' });
      return true;
    }
    const body = (await readJson(req, 32 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const profileId = typeof body.profileId === 'string' ? body.profileId.trim() : '';
    const providerId = typeof body.providerId === 'string' ? body.providerId.trim() : '';
    const directAccountId = typeof body.oauthAccountId === 'string' ? body.oauthAccountId.trim() : '';
    if (!profileId && !providerId && !directAccountId) {
      throw badRequest('profileId, providerId, or oauthAccountId is required');
    }

    const cfg = deps.router.getPublicResponse(true).config;
    let resolvedAccountId = directAccountId;
    if (!resolvedAccountId && profileId) {
      const prof = cfg.profiles.find((p) => p.id === profileId);
      if (!prof) throw notFound(`profile not found: ${profileId}`);
      const prov = cfg.providers.find((p) => p.id === prof.providerId);
      if (!prov) throw notFound(`provider not found: ${prof.providerId}`);
      if (prov.authType !== 'oauth' || !prov.oauthAccountId) {
        throw badRequest(`profile ${profileId} does not use OAuth`);
      }
      resolvedAccountId = prov.oauthAccountId;
    } else if (!resolvedAccountId && providerId) {
      const prov = cfg.providers.find((p) => p.id === providerId);
      if (!prov) throw notFound(`provider not found: ${providerId}`);
      if (prov.authType !== 'oauth' || !prov.oauthAccountId) {
        throw badRequest(`provider ${providerId} does not use OAuth`);
      }
      resolvedAccountId = prov.oauthAccountId;
    }

    let account;
    try {
      account = await deps.modelOAuth.refreshAccount(resolvedAccountId);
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
      revision: deps.router.getPublicResponse(true).reload.revision,
      pid: reloaded?.pid ?? process.pid,
      uptimeSec: reloaded?.uptimeSec ?? Math.round(process.uptime()),
    });
    return true;
  }

  if (pathname === '/local/model' && method === 'GET') {
    if (!auth.hasAdminStepUp) throw forbidden('admin authorization required');
    sendJson(res, 200, deps.router.getPublicResponse(true));
    return true;
  }

  if (pathname === '/local/model' && method === 'PUT') {
    if (!auth.hasAdminStepUp) throw forbidden('admin authorization required');
    const body = (await readJson(req, 512 * 1024)) as Record<string, unknown>;
    const migrate = Boolean(body?.migrateLegacyRouting);
    const updated = deps.router.updateConfig(body, migrate);
    const reloaded = deps.hotReloadConfig?.('models');
    sendJson(res, 200, {
      ...updated,
      pid: reloaded?.pid ?? process.pid,
      uptimeSec: reloaded?.uptimeSec ?? Math.round(process.uptime()),
    });
    return true;
  }

  if (pathname === '/local/model/catalog' && method === 'POST') {
    await readJson(req, 64 * 1024);
    sendJson(res, 200, deps.router.listCatalog());
    return true;
  }

  if (pathname === '/local/model/sync' && method === 'POST') {
    if (!auth.hasAdminStepUp) throw forbidden('admin authorization required');
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const result = await deps.router.syncCatalog({
      providerId: typeof body.providerId === 'string' ? body.providerId : undefined,
      apiFormat:
        body.apiFormat === 'openai' || body.apiFormat === 'openai-responses' || body.apiFormat === 'anthropic'
          ? body.apiFormat
          : undefined,
      baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : undefined,
      apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
    });
    sendJson(res, 200, result);
    return true;
  }

  if (pathname === '/local/model/test' && method === 'POST') {
    if (!auth.hasAdminStepUp) throw forbidden('admin authorization required');
    const body = (await readJson(req, 256 * 1024)) as Record<string, unknown>;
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

  if (pathname === '/local/model/reload/force' && method === 'POST') {
    deps.auth.assertAdmin(auth);
    await readJson(req, 32 * 1024);
    const reloaded = deps.hotReloadConfig?.('models');
    if (reloaded?.reload) {
      sendJson(res, 202, {
        ok: true,
        reload: reloaded.reload,
        pid: reloaded.pid,
        uptimeSec: reloaded.uptimeSec,
      });
    } else {
      const row = deps.db.getModelConfigRow();
      const reload = deps.db.saveModelConfig(row.config, 'ok', null);
      sendJson(res, 202, { ok: true, reload, pid: process.pid, uptimeSec: Math.round(process.uptime()) });
    }
    return true;
  }

  /* ---------------------------- 7-9. Context ---------------------------- */
  if (pathname === '/local/context/overview' && method === 'GET') {
    sendJson(res, 200, deps.rpc.internalLocalApplicationRpc('rokbot.context.overview', {}, auth));
    return true;
  }

  const ctxWorkerMatch = /^\/local\/context\/([^/]+)\/workers\/(?:([^/]+)\/)?(compact|reset)$/.exec(pathname);
  if (ctxWorkerMatch && method === 'POST') {
    const agentId = decodeURIComponent(ctxWorkerMatch[1]!);
    const subagentId = ctxWorkerMatch[2] ? decodeURIComponent(ctxWorkerMatch[2]) : undefined;
    const action = ctxWorkerMatch[3]!;
    deps.auth.assertAgentAccess(auth, agentId);
    if (action === 'compact') {
      if (!subagentId) {
        sendJson(res, 200, await deps.kernel.compactAllWorkers(agentId));
        return true;
      }
      sendJson(res, 200, await deps.kernel.compactWorkerContext(agentId, subagentId));
      return true;
    }
    sendJson(res, 200, deps.kernel.resetWorkerContext(agentId, subagentId));
    return true;
  }

  const ctxMatch = /^\/local\/context\/([^/]+)(\/compact|\/slim)?$/.exec(pathname);
  if (ctxMatch) {
    const agentId = decodeURIComponent(ctxMatch[1]!);
    if (ctxMatch[2] === '/compact' && method === 'POST') {
      const body = (await readJson(req, 32 * 1024).catch(() => ({}))) as Record<string, unknown>;
      deps.auth.assertAgentAccess(auth, agentId);
      const rawScope = typeof body.scope === 'string' ? body.scope : 'main';
      const scope = rawScope === 'workers' || rawScope === 'all' ? rawScope : 'main';
      sendJson(
        res,
        200,
        await deps.kernel.compactScopedContext(agentId, scope, {
          force: body.force !== false,
          ...(typeof body.resetIdleWorkers === 'boolean' ? { resetIdleWorkers: body.resetIdleWorkers } : {}),
        }),
      );
      return true;
    }
    if (ctxMatch[2] === '/slim' && method === 'POST') {
      const body = (await readJson(req, 32 * 1024).catch(() => ({}))) as Record<string, unknown>;
      deps.auth.assertAgentAccess(auth, agentId);
      sendJson(
        res,
        200,
        await deps.kernel.slimLegacyContext(agentId, {
          ...(typeof body.keepRecentMessages === 'number'
            ? { keepRecentMessages: body.keepRecentMessages }
            : {}),
          ...(typeof body.archiveToSubagentHistory === 'boolean'
            ? { archiveToSubagentHistory: body.archiveToSubagentHistory }
            : {}),
        }),
      );
      return true;
    }
    if (!ctxMatch[2] && method === 'GET') {
      const includeItems = url.searchParams.get('includeItems') === '1';
      const category = url.searchParams.get('category') ?? 'all';
      const workerId = url.searchParams.get('workerId') ?? undefined;
      sendJson(
        res,
        200,
        deps.rpc.internalLocalApplicationRpc(
          'rokbot.context.inspect',
          { agentId, includeItems, category, ...(workerId ? { workerId } : {}) },
          auth,
        ),
      );
      return true;
    }
  }

  /* ------------------------- 10-21. Suggestions ------------------------- */
  if (pathname === '/local/suggestions' && method === 'POST') {
    enforceMemberMediaQuota(deps.db, auth, 'suggestions');
    const body = (await readJson(req, 128 * 1024)) as Record<string, unknown>;
    const agentId = String(body.agentId ?? '');
    const agentRec = agentId ? deps.auth.assertAgentAccess(auth, agentId) : null;
    const requestId = typeof body.requestId === 'string' ? body.requestId : uuid();
    const lang = typeof body.locale === 'string' && body.locale.trim() ? body.locale.trim() : 'en';
    const quotes = Array.isArray(body.quotes) ? body.quotes.map(String).filter(Boolean).slice(0, 8) : [];
    const cfg = getUserSuggestionsSettings(deps.db, auth.user.id);
    const phrases = cfg.quickPhrases;

    // Extract recent transcript context + lastEntryId for cache key
    const tail = agentId ? deps.db.getTranscriptTail(agentId, undefined, 12).entries : [];
    const lastEntryId =
      (typeof body.lastEntryId === 'string' && body.lastEntryId.trim()) ||
      (tail.length > 0 ? String(tail[tail.length - 1]?.id ?? '') : '');
    const lastContextText = tail
      .slice(-4)
      .map((e) => {
        if (e.kind === 'message') return String((e as { content?: string }).content ?? '');
        if (e.kind === 'send-message') {
          const m = (e as { message?: Record<string, unknown> }).message;
          return String(m?.content ?? m?.text ?? '');
        }
        return '';
      })
      .filter(Boolean)
      .join(' ');
    const quoteHash = sha256Hex(quotes.join('\0')).slice(0, 12);
    const cacheKey = `${auth.user.id}:${agentId}:${lastEntryId}:${quoteHash}:${lang}`;

    if (body.prefetch === true) {
      if (cfg.enabled && cfg.aiEnabled && !(agentRec?.isRunning || agentRec?.isComposingMessage)) {
        const computed = buildSmartSuggestions(lang, agentRec, lastContextText, quotes);
        suggestionsMemoryCache.set(cacheKey, { expiresAtMs: Date.now() + 5 * 60_000, aiSuggestions: computed });
        if (!deps.router.isDemoForced() && deps.router.hasRealConfiguredKey()) {
          void (async () => {
            try {
              let raw = '';
              for await (const { event } of deps.router.streamWithFallback(
                agentId || 'main',
                {
                  messages: [
                    {
                      role: 'system',
                      content: `Generate 3 concise next-turn reply suggestions written in the USER's voice (what the user might type next, NOT assistant offers). Language: ${lang}. Return ONLY a JSON array of 3 strings.`,
                    },
                    { role: 'user', content: `Recent context:\n${lastContextText || '(new conversation)'}\nQuotes: ${quotes.join('; ')}` },
                  ],
                  signal: AbortSignal.timeout(4000),
                },
                'suggestions',
              )) {
                if (event.type === 'discard-prefix-as-reasoning') raw = '';
                else if (event.type === 'text') raw += event.delta;
              }
              const m = /\[[\s\S]*\]/.exec(stripThinkTagBlocks(raw));
              if (m) {
                const arr = JSON.parse(m[0]) as unknown[];
                const cleaned = arr.map((x) => sanitizeUserVoiceText(String(x ?? ''))).filter(Boolean).slice(0, 3);
                if (cleaned.length > 0) {
                  suggestionsMemoryCache.set(cacheKey, { expiresAtMs: Date.now() + 5 * 60_000, aiSuggestions: cleaned });
                }
              }
            } catch {
              // ignore background prefetch errors
            }
          })();
        }
      }
      sendJson(res, 202, { accepted: true, agentId, requestId });
      return true;
    }

    const habits = cfg.learningEnabled ? deps.db.listSuggestionHabits(auth.user.id, agentId || undefined, 60) : [];
    const frequentSuggestions = cfg.learningEnabled
      ? habits
          .filter((h) => h.sendCount + h.tapCount > h.dismissCount)
          .map((h) => h.text)
          .slice(0, 5)
      : [];
    const completionCandidates = cfg.learningEnabled ? habits.map((h) => h.text).slice(0, 60) : [];

    const isBusy = Boolean(agentRec && (agentRec.isRunning || agentRec.isComposingMessage));
    let aiSuggestions: string[] = [];
    let source = 'disabled';
    let cached = false;

    if (!cfg.enabled) {
      source = 'disabled';
    } else if (isBusy) {
      source = 'busy';
    } else if (cfg.aiEnabled) {
      const hit = suggestionsMemoryCache.get(cacheKey);
      if (hit && hit.expiresAtMs > Date.now()) {
        aiSuggestions = hit.aiSuggestions;
        cached = true;
      } else {
        if (!deps.router.isDemoForced() && deps.router.hasRealConfiguredKey()) {
          try {
            let raw = '';
            for await (const { event } of deps.router.streamWithFallback(
              agentId || 'main',
              {
                messages: [
                  {
                    role: 'system',
                    content: `Generate 3 concise next-turn reply suggestions written in the USER's voice (what the user might type next, NOT assistant offers). Language: ${lang}. Return ONLY a JSON array of 3 strings.`,
                  },
                  { role: 'user', content: `Recent context:\n${lastContextText || '(new conversation)'}\nQuotes: ${quotes.join('; ')}` },
                ],
                signal: AbortSignal.timeout(4000),
              },
              'suggestions',
            )) {
              if (event.type === 'discard-prefix-as-reasoning') raw = '';
              else if (event.type === 'text') raw += event.delta;
            }
            const m = /\[[\s\S]*\]/.exec(stripThinkTagBlocks(raw));
            if (m) {
              const arr = JSON.parse(m[0]) as unknown[];
              aiSuggestions = arr.map((x) => sanitizeUserVoiceText(String(x ?? ''))).filter(Boolean).slice(0, 3);
            }
          } catch {
            aiSuggestions = [];
          }
        }
        if (aiSuggestions.length === 0) {
          aiSuggestions = buildSmartSuggestions(lang, agentRec, lastContextText, quotes);
        }
        suggestionsMemoryCache.set(cacheKey, { expiresAtMs: Date.now() + 5 * 60_000, aiSuggestions });
      }
      source = 'model';
    } else {
      source = 'phrases-only';
    }

    const items = [
      ...phrases.map((p) => ({ type: 'phrase' as const, id: p.id, text: p.text })),
      ...frequentSuggestions.map((t) => ({ type: 'frequent' as const, text: t })),
      ...aiSuggestions.map((t) => ({ type: 'ai' as const, text: t })),
    ];

    sendJson(res, 200, {
      enabled: cfg.enabled,
      aiEnabled: cfg.aiEnabled,
      quickPhrases: phrases,
      aiSuggestions,
      frequentSuggestions,
      completionCandidates,
      learningEnabled: cfg.learningEnabled,
      localCompletionEnabled: cfg.localCompletionEnabled,
      suggestions: items.map((i) => i.text),
      items,
      source,
      cached,
      lang,
      agentId,
      requestId,
      historyId: uuid(),
    });
    return true;
  }

  if (pathname === '/local/suggestions/complete' && method === 'POST') {
    enforceMemberMediaQuota(deps.db, auth, 'suggestions');
    const ac = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) ac.abort();
    };
    res.once('close', onClose);
    try {
      const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
      const agentId = typeof body.agentId === 'string' ? body.agentId : '';
      if (agentId) deps.auth.assertAgentAccess(auth, agentId);
      const text = String(body.text ?? '');
      const lang = typeof body.locale === 'string' && body.locale.trim() ? body.locale.trim() : 'en';
      const cfg = getUserSuggestionsSettings(deps.db, auth.user.id);

      if (!cfg.enabled || !cfg.completionEnabled) {
        sendJson(res, 200, {
          enabled: false,
          text,
          completion: '',
          source: 'disabled',
          cached: false,
          lang,
        });
        return true;
      }

      if (text.trim().length < 2) {
        sendJson(res, 200, {
          enabled: true,
          text,
          completion: '',
          source: 'too-short',
          cached: false,
          lang,
        });
        return true;
      }

      if (ac.signal.aborted) return true;

      const habits = cfg.learningEnabled ? deps.db.listSuggestionHabits(auth.user.id, agentId || undefined, 60) : [];
      const habitTexts = habits.map((h) => h.text);
      let completion = '';
      let source = '';
      if (cfg.localCompletionEnabled) {
        const lower = text.trim().toLowerCase();
        for (const h of habitTexts) {
          if (h.toLowerCase().startsWith(lower) && h.length > text.trim().length) {
            const suffix = h.slice(text.trim().length);
            if (suffix.trim()) {
              completion = suffix;
              source = 'habit';
              break;
            }
          }
        }
      }
      if (!completion && !deps.router.isDemoForced() && deps.router.hasRealConfiguredKey()) {
        try {
          let raw = '';
          const sig = AbortSignal.any([ac.signal, AbortSignal.timeout(4000)]);
          for await (const { event } of deps.router.streamWithFallback(
            agentId || 'main',
            {
              messages: [
                {
                  role: 'system',
                  content: `Complete the user's partial message draft in the user's voice (${lang}). Output ONLY the short continuation suffix to append directly after their text (no quotes, no explanation).`,
                },
                { role: 'user', content: text },
              ],
              signal: sig,
            },
            'suggestions',
          )) {
            if (event.type === 'discard-prefix-as-reasoning') raw = '';
            else if (event.type === 'text') raw += event.delta;
          }
          const suffix = stripThinkTagBlocks(raw).replace(/[\r\n]+/g, ' ').slice(0, 80);
          if (suffix.trim() && isUserVoiceHabitCandidate(text.trim() + suffix)) {
            completion = suffix;
            source = 'model';
          }
        } catch {
          completion = '';
        }
      }
      if (!completion) {
        const fb = buildSmartCompletion(text, lang, habitTexts, cfg.localCompletionEnabled);
        completion = fb.completion;
        source = fb.source;
      }
      sendJson(res, 200, {
        enabled: true,
        text,
        completion,
        source,
        cached: false,
        lang,
      });
      return true;
    } finally {
      res.off('close', onClose);
    }
  }

  if (pathname === '/local/suggestions/settings' && (method === 'GET' || method === 'PUT')) {
    const scope = `suggestions:${auth.user.id}`;
    const cur = getUserSuggestionsSettings(deps.db, auth.user.id);
    if (method === 'GET') {
      sendJson(res, 200, cur);
      return true;
    }
    const patch = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const next = { ...cur };
    if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
    if (typeof patch.aiEnabled === 'boolean') next.aiEnabled = patch.aiEnabled;
    if (typeof patch.completionEnabled === 'boolean') next.completionEnabled = patch.completionEnabled;
    if (typeof patch.learningEnabled === 'boolean') next.learningEnabled = patch.learningEnabled;
    if (typeof patch.localCompletionEnabled === 'boolean') next.localCompletionEnabled = patch.localCompletionEnabled;
    if (patch.quickPhrases !== undefined) {
      if (!Array.isArray(patch.quickPhrases)) throw badRequest('quickPhrases must be an array');
      if (patch.quickPhrases.length > 50) throw badRequest('quickPhrases max count is 50');
      const seenTexts = new Set<string>();
      const cleaned: { id: string; text: string }[] = [];
      for (const item of patch.quickPhrases) {
        if (!item || typeof item !== 'object') continue;
        const p = item as Record<string, unknown>;
        const text = typeof p.text === 'string' ? p.text.replace(/\s+/g, ' ').trim() : '';
        if (!text || text.length > 200) throw badRequest('quickPhrase text must be 1..200 chars');
        const key = text.toLowerCase();
        if (seenTexts.has(key)) continue;
        seenTexts.add(key);
        const id = typeof p.id === 'string' && p.id.trim() ? p.id.trim() : `qp-${uuid().slice(0, 8)}`;
        cleaned.push({ id, text });
      }
      next.quickPhrases = cleaned;
    }
    next.updatedAt = new Date().toISOString();
    deps.db.setJsonScope(scope, next);
    sendJson(res, 200, next);
    return true;
  }

  if (pathname === '/local/suggestions/phrases' && method === 'GET') {
    const cur = getUserSuggestionsSettings(deps.db, auth.user.id);
    sendJson(res, 200, { ok: true, quickPhrases: cur.quickPhrases, updatedAt: cur.updatedAt });
    return true;
  }

  if (pathname === '/local/suggestions/phrases' && method === 'POST') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const text = String(body.text ?? '').replace(/\s+/g, ' ').trim();
    if (!text) throw badRequest('phrase text required');
    if (text.length > 200) throw badRequest('phrase text must be <= 200 chars');
    const scope = `suggestions:${auth.user.id}`;
    const cur = getUserSuggestionsSettings(deps.db, auth.user.id);
    if (cur.quickPhrases.length >= 50) throw badRequest('maximum 50 quick phrases reached');
    if (cur.quickPhrases.some((p) => p.text.toLowerCase() === text.toLowerCase())) {
      throw new HttpError(409, 'duplicate quick phrase');
    }
    const phrase = { id: `qp-${uuid().slice(0, 8)}`, text };
    const phrases = [...cur.quickPhrases, phrase];
    const updatedAt = new Date().toISOString();
    deps.db.setJsonScope(scope, { ...cur, quickPhrases: phrases, updatedAt });
    sendJson(res, 200, { ok: true, phrase, quickPhrases: phrases, updatedAt });
    return true;
  }

  if (pathname === '/local/suggestions/phrases/reorder' && (method === 'PUT' || method === 'POST')) {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    if (!Array.isArray(body.ids) || body.ids.length > 50) {
      throw badRequest('ids must be an array of up to 50 phrase ids');
    }
    const ids = body.ids.map(String);
    const scope = `suggestions:${auth.user.id}`;
    const cur = getUserSuggestionsSettings(deps.db, auth.user.id);
    const phrases = cur.quickPhrases;
    const byId = new Map(phrases.map((p) => [p.id, p]));
    const reordered = ids.map((id) => byId.get(id)).filter((p): p is { id: string; text: string } => Boolean(p));
    for (const p of phrases) {
      if (!ids.includes(p.id)) reordered.push(p);
    }
    const updatedAt = new Date().toISOString();
    deps.db.setJsonScope(scope, { ...cur, quickPhrases: reordered, updatedAt });
    sendJson(res, 200, { ok: true, quickPhrases: reordered, updatedAt });
    return true;
  }

  const phraseMatch = /^\/local\/suggestions\/phrases\/([^/]+)$/.exec(pathname);
  if (phraseMatch) {
    const id = decodeURIComponent(phraseMatch[1]!);
    const scope = `suggestions:${auth.user.id}`;
    const cur = getUserSuggestionsSettings(deps.db, auth.user.id);
    const phrases = [...cur.quickPhrases];
    const idx = phrases.findIndex((p) => p.id === id);
    if (idx === -1) throw notFound(`quick phrase not found: ${id}`);
    if (method === 'DELETE') {
      const filtered = phrases.filter((p) => p.id !== id);
      const updatedAt = new Date().toISOString();
      deps.db.setJsonScope(scope, { ...cur, quickPhrases: filtered, updatedAt });
      sendJson(res, 200, { ok: true, quickPhrases: filtered, updatedAt });
      return true;
    }
    if (method === 'PUT' || method === 'PATCH') {
      const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
      const text = String(body.text ?? '').replace(/\s+/g, ' ').trim();
      if (!text || text.length > 200) throw badRequest('phrase text must be 1..200 chars');
      if (phrases.some((p, i) => i !== idx && p.text.toLowerCase() === text.toLowerCase())) {
        throw new HttpError(409, 'duplicate quick phrase');
      }
      const updated = phrases.map((p) => (p.id === id ? { ...p, text } : p));
      const updatedAt = new Date().toISOString();
      deps.db.setJsonScope(scope, { ...cur, quickPhrases: updated, updatedAt });
      sendJson(res, 200, { ok: true, quickPhrases: updated, updatedAt });
      return true;
    }
  }

  if (pathname === '/local/suggestions/feedback' && method === 'POST') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const cfg = getUserSuggestionsSettings(deps.db, auth.user.id);
    const action = body.action === 'dismiss' ? 'dismiss' : 'tap';
    const agentId = typeof body.agentId === 'string' ? body.agentId : '';
    if (agentId) deps.auth.assertAgentAccess(auth, agentId);
    let recordedCount = 0;
    if (cfg.learningEnabled) {
      if (typeof body.text === 'string' && isUserVoiceHabitCandidate(body.text)) {
        deps.db.recordSuggestionHabit(auth.user.id, agentId, body.text, action);
        recordedCount += 1;
      }
      if (action === 'dismiss' && Array.isArray(body.shown)) {
        for (const s of body.shown.slice(0, 10)) {
          if (typeof s === 'string' && isUserVoiceHabitCandidate(s)) {
            deps.db.recordSuggestionHabit(auth.user.id, agentId, s, 'dismiss');
            recordedCount += 1;
          }
        }
      }
    }
    sendJson(res, 200, { ok: true, recorded: true, recordedCount });
    return true;
  }

  if (pathname === '/local/suggestions/habits' && method === 'GET') {
    const agentId = url.searchParams.get('agentId') ?? undefined;
    if (agentId) deps.auth.assertAgentAccess(auth, agentId);
    const items = deps.db.listSuggestionHabits(auth.user.id, agentId);
    sendJson(res, 200, { ok: true, items, total: items.length });
    return true;
  }

  if ((pathname === '/local/suggestions/habits' && method === 'DELETE') || (pathname === '/local/suggestions/habits/clear' && method === 'POST')) {
    deps.db.clearSuggestionHabits(auth.user.id);
    sendJson(res, 200, { ok: true, cleared: true });
    return true;
  }

  /* ---------------------- 22-24. Messages & Delete ---------------------- */
  if (pathname === '/local/messages' && method === 'GET') {
    const agentId = url.searchParams.get('agentId') ?? '';
    const limit = Math.max(1, Math.min(500, Number(url.searchParams.get('limit') ?? '200') || 200));
    deps.auth.assertAgentAccess(auth, agentId);
    const all = deps.db.getTranscriptTail(agentId, undefined, 500).entries;
    const deletable = all
      .filter((e) => isEntryDeletable(e))
      .reverse()
      .slice(0, limit)
      .map((e) => {
        const norm = normalizeDeletableText(e);
        return {
          id: e.id,
          kind: e.kind,
          role: norm.role,
          text: norm.text,
          timestampMs: e.timestampMs,
          ...(e.senderName ? { senderName: e.senderName } : {}),
        };
      });
    sendJson(res, 200, { ok: true, agentId, messages: deletable });
    return true;
  }

  if (pathname === '/local/messages/list' && method === 'POST') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const agentId = String(body.agentId ?? '');
    const limit = Math.max(1, Math.min(500, Number(body.limit ?? 200) || 200));
    deps.auth.assertAgentAccess(auth, agentId);
    const all = deps.db.getTranscriptTail(agentId, undefined, 500).entries;
    const deletable = all
      .filter((e) => isEntryDeletable(e))
      .reverse()
      .slice(0, limit)
      .map((e) => {
        const norm = normalizeDeletableText(e);
        return {
          id: e.id,
          kind: e.kind,
          role: norm.role,
          text: norm.text,
          timestampMs: e.timestampMs,
          ...(e.senderName ? { senderName: e.senderName } : {}),
        };
      });
    sendJson(res, 200, { ok: true, agentId, messages: deletable });
    return true;
  }

  if (pathname === '/local/messages/delete' && method === 'POST') {
    const body = (await readJson(req, 128 * 1024)) as Record<string, unknown>;
    const agentId = String(body.agentId ?? '');
    const rec = deps.auth.assertAgentAccess(auth, agentId);
    const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
    if (ids.length < 1 || ids.length > 500) {
      throw badRequest('ids must contain 1..500 entries');
    }
    const allowedIds: string[] = [];
    for (const id of ids) {
      const entry = deps.db.getTranscriptEntry(agentId, id);
      if (entry && isEntryDeletable(entry)) allowedIds.push(id);
    }
    const deletedIds = deps.db.deleteTranscriptEntries(agentId, allowedIds);
    if (deletedIds.length > 0) {
      deps.kernel.invalidateSentPrefixState(agentId);
    }
    const remainingCount = deps.db.countTranscriptEntries(agentId);
    const updatedRec = deps.db.recomputeLastActivityAt(agentId) ?? rec;

    if (deletedIds.length > 0) {
      deps.bus.publish(
        'transcript',
        { type: 'removed', agentId, entryIds: deletedIds },
        { ownerUserId: rec.ownerUserId, agentId },
      );
    }
    deps.bus.publish(
      'agent-upserted',
      { activeAgentId: agentId, agent: deps.db.toAgentSummary(updatedRec, false) },
      { ownerUserId: updatedRec.ownerUserId, agentId },
    );
    sendJson(res, 200, { ok: true, agentId, deletedIds, remainingCount });
    return true;
  }

  if (pathname === '/local/messages/edit' && method === 'POST') {
    const body = (await readJson(req, 300 * 1024)) as Record<string, unknown>;
    const result = await deps.rpc.dispatch('editMessage', body, auth, req);
    sendJson(res, 200, result);
    return true;
  }

  if (pathname === '/local/messages/regenerate' && method === 'POST') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const result = await deps.rpc.dispatch('regenerateMessage', body, auth, req);
    sendJson(res, 200, result);
    return true;
  }

  const msgEditMatch = /^\/local\/messages\/([^/]+)$/.exec(pathname);
  if (msgEditMatch && (method === 'PATCH' || method === 'PUT')) {
    const entryId = decodeURIComponent(msgEditMatch[1]!);
    const body = (await readJson(req, 300 * 1024)) as Record<string, unknown>;
    const result = await deps.rpc.dispatch('editMessage', { ...body, entryId }, auth, req);
    sendJson(res, 200, result);
    return true;
  }

  if (pathname === '/local/conversations/branch' && method === 'POST') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const result = await deps.rpc.dispatch('branchConversation', body, auth, req);
    sendJson(res, 200, result);
    return true;
  }

  /* ------------------------- 25-28. Library Files ------------------------- */
  if (pathname === '/local/files' && method === 'GET') {
    const agentId = url.searchParams.get('agentId') ?? '';
    deps.auth.assertAgentAccess(auth, agentId);
    const listing = deps.attachments.listLibraryFiles(agentId);
    const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
    const limitParam = Number(url.searchParams.get('limit') ?? 0);
    const cursor = Number(url.searchParams.get('cursor') ?? 0) || 0;
    const filtered = q ? listing.files.filter((f) => f.name.toLowerCase().includes(q) || f.contentType.toLowerCase().includes(q)) : listing.files;
    if (limitParam > 0) {
      const limit = Math.min(200, Math.max(1, limitParam));
      const slice = filtered.slice(cursor, cursor + limit);
      const nextCursor = cursor + slice.length < filtered.length ? String(cursor + slice.length) : null;
      sendJson(res, 200, { ...listing, files: slice, total: filtered.length, nextCursor });
      return true;
    }
    sendJson(res, 200, { ...listing, files: filtered, total: filtered.length });
    return true;
  }

  if (pathname === '/local/files' && method === 'POST') {
    const body = (await readJson(req, 28 * 1024 * 1024)) as Record<string, unknown>;
    const agentId = String(body.agentId ?? '');
    deps.auth.assertAgentAccess(auth, agentId);
    const fileName = String(body.fileName ?? '');
    const base64 = String(body.base64 ?? '');
    const contentType = typeof body.contentType === 'string' ? body.contentType : undefined;
    sendJson(res, 200, deps.attachments.saveLibraryFile(agentId, fileName, base64, contentType));
    return true;
  }

  if (pathname === '/local/files' && method === 'DELETE') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const agentId = String(body.agentId ?? '');
    deps.auth.assertAgentAccess(auth, agentId);
    const name = String(body.name ?? '');
    deps.attachments.deleteLibraryFile(agentId, name);
    sendJson(res, 200, { ok: true });
    return true;
  }

  if (pathname === '/local/files/content' && (method === 'GET' || method === 'HEAD')) {
    const agentId = url.searchParams.get('agentId') ?? '';
    const name = url.searchParams.get('name') ?? '';
    deps.auth.assertAgentAccess(auth, agentId);
    const file = deps.attachments.resolveLibraryFile(agentId, name);
    const inline = url.searchParams.get('inline') === '1' || url.searchParams.get('disposition') === 'inline';
    const st = fs.statSync(file.absPath);
    const etag = computeFileEtag(file.absPath, file.size, st.mtimeMs);
    serveRangeFile(req, res, {
      absPath: file.absPath,
      size: file.size,
      contentType: file.contentType,
      name: file.name,
      disposition: inline ? 'inline' : 'attachment',
      cacheControl: 'private, max-age=300',
      etag,
    });
    return true;
  }

  if (pathname === '/local/audio/ticket' && method === 'POST') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const agentId = String(body.agentId ?? '');
    const rawPath = String(body.path ?? '');
    deps.auth.assertAgentAccess(auth, agentId);
    deps.attachments.resolveAttachmentFile(agentId, rawPath);
    let secret = deps.db.getJsonScope<{ key?: string }>('audio_ticket_secret', {}).key;
    if (!secret) {
      secret = newToken();
      deps.db.setJsonScope('audio_ticket_secret', { key: secret });
    }
    const exp = String(Date.now() + 5 * 60 * 1000);
    const ticket = createHmac('sha256', secret).update(`${agentId}|${rawPath}|${exp}`).digest('hex');
    const streamUrl = `/local/attachments/stream?agentId=${encodeURIComponent(agentId)}&path=${encodeURIComponent(rawPath)}&exp=${exp}&ticket=${encodeURIComponent(ticket)}`;
    sendJson(res, 200, { ok: true, ticket, exp: Number(exp), streamUrl });
    return true;
  }

  if (pathname === '/local/attachments/stream' && (method === 'GET' || method === 'HEAD')) {
    const agentId = url.searchParams.get('agentId') ?? '';
    const rawPath = url.searchParams.get('path') ?? '';
    deps.auth.assertAgentAccess(auth, agentId);
    const file = deps.attachments.resolveAttachmentFile(agentId, rawPath);
    const download = url.searchParams.get('download') === '1' || url.searchParams.get('disposition') === 'attachment';
    const st = fs.statSync(file.absPath);
    let servePath = file.absPath;
    let serveSize = file.size;
    let serveType = file.contentType;
    let serveEtag = computeFileEtag(file.absPath, file.size, st.mtimeMs);
    const maxW = Number(url.searchParams.get('w'));
    const qVal = Number(url.searchParams.get('q'));
    if (!download && Number.isFinite(maxW) && maxW >= 128 && file.contentType.startsWith('image/')) {
      const thumb = await resolveScaledImageThumbnail({
        absPath: file.absPath,
        size: file.size,
        mtimeMs: st.mtimeMs,
        contentType: file.contentType,
        maxWidth: maxW,
        quality: Number.isFinite(qVal) ? qVal : undefined,
        cacheDir: path.join(deps.attachments.dataDir, 'thumb-cache'),
      });
      if (thumb) {
        servePath = thumb.absPath;
        serveSize = thumb.size;
        serveType = thumb.contentType;
        serveEtag = thumb.etag;
      }
    }
    serveRangeFile(req, res, {
      absPath: servePath,
      size: serveSize,
      contentType: serveType,
      name: file.name,
      disposition: download ? 'attachment' : 'inline',
      cacheControl: 'private, max-age=86400, immutable',
      etag: serveEtag,
    });
    return true;
  }

  /* ------------------------- 28b. Library Pins & Docs ------------------------- */
  if (pathname === '/local/library/pins' && method === 'GET') {
    const agentId = url.searchParams.get('agentId') ?? '';
    deps.auth.assertAgentAccess(auth, agentId);
    sendJson(res, 200, { ok: true, pins: deps.db.listLibraryPins(agentId) });
    return true;
  }

  if (pathname === '/local/library/pins' && (method === 'PUT' || method === 'POST')) {
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const agentId = String(body.agentId ?? '');
    deps.auth.assertAgentAccess(auth, agentId);
    const targetKind = String(body.targetKind ?? '');
    if (!['file', 'doc', 'canvas', 'message', 'link'].includes(targetKind)) {
      throw badRequest('targetKind must be one of: file, doc, canvas, message, link');
    }
    const targetId = String(body.targetId ?? '').trim();
    if (!targetId) throw badRequest('targetId is required');
    const pinned = body.pinned !== false;
    const result = deps.db.setLibraryPin({
      agentId,
      userId: auth.user.id,
      targetKind: targetKind as 'file' | 'doc' | 'canvas' | 'message' | 'link',
      targetId,
      pinned,
      title: typeof body.title === 'string' ? body.title : undefined,
      subtitle: typeof body.subtitle === 'string' ? body.subtitle : undefined,
      metadata: body.metadata && typeof body.metadata === 'object' && !Array.isArray(body.metadata)
        ? (body.metadata as Record<string, unknown>)
        : undefined,
    });
    sendJson(res, 200, { ok: true, ...result });
    return true;
  }

  const pinDelMatch = /^\/local\/library\/pins\/([^/]+)$/.exec(pathname);
  if (pinDelMatch && method === 'DELETE') {
    const pinId = decodeURIComponent(pinDelMatch[1]!);
    const existing = deps.db.db.prepare('SELECT agent_id FROM library_pins WHERE id = ?').get(pinId) as
      | { agent_id: string }
      | undefined;
    if (!existing) throw notFound('library pin not found');
    deps.auth.assertAgentAccess(auth, existing.agent_id);
    deps.db.deleteLibraryPin(pinId);
    sendJson(res, 200, { ok: true, id: pinId });
    return true;
  }

  if (pathname === '/local/docs' && method === 'GET') {
    const agentId = url.searchParams.get('agentId') ?? '';
    deps.auth.assertAgentAccess(auth, agentId);
    const allDocs = deps.db.listLibraryDocs(agentId);
    const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
    const limitParam = Number(url.searchParams.get('limit') ?? 0);
    const cursor = Number(url.searchParams.get('cursor') ?? 0) || 0;
    const filtered = q ? allDocs.filter((d) => d.title.toLowerCase().includes(q) || (d.content ?? '').toLowerCase().includes(q)) : allDocs;
    if (limitParam > 0) {
      const limit = Math.min(200, Math.max(1, limitParam));
      const slice = filtered.slice(cursor, cursor + limit);
      const nextCursor = cursor + slice.length < filtered.length ? String(cursor + slice.length) : null;
      sendJson(res, 200, { ok: true, docs: slice, total: filtered.length, nextCursor });
      return true;
    }
    sendJson(res, 200, { ok: true, docs: filtered, total: filtered.length });
    return true;
  }

  if (pathname === '/local/docs' && method === 'POST') {
    const body = (await readJson(req, 2 * 1024 * 1024)) as Record<string, unknown>;
    const agentId = String(body.agentId ?? '');
    deps.auth.assertAgentAccess(auth, agentId);
    const title = String(body.title ?? '').trim();
    if (!title || title.length > 200) throw badRequest('title must be 1..200 chars');
    const content = typeof body.content === 'string' ? body.content : '';
    const format = typeof body.format === 'string' && body.format.trim() ? body.format.trim() : 'markdown';
    const doc = deps.db.createLibraryDoc({ agentId, userId: auth.user.id, title, content, format });
    sendJson(res, 201, { ok: true, doc });
    return true;
  }

  const docMatch = /^\/local\/docs\/([^/]+)$/.exec(pathname);
  if (docMatch) {
    const docId = decodeURIComponent(docMatch[1]!);
    const existing = deps.db.getLibraryDoc(docId);
    if (!existing) throw notFound('doc not found');
    deps.auth.assertAgentAccess(auth, existing.agentId);
    if (method === 'GET') {
      sendJson(res, 200, { ok: true, doc: existing });
      return true;
    }
    if (method === 'PUT' || method === 'PATCH') {
      const body = (await readJson(req, 2 * 1024 * 1024)) as Record<string, unknown>;
      const title = typeof body.title === 'string' ? body.title.trim() : undefined;
      if (title !== undefined && (!title || title.length > 200)) throw badRequest('title must be 1..200 chars');
      const content = typeof body.content === 'string' ? body.content : undefined;
      const format = typeof body.format === 'string' && body.format.trim() ? body.format.trim() : undefined;
      const updated = deps.db.updateLibraryDoc(docId, { title, content, format })!;
      sendJson(res, 200, { ok: true, doc: updated });
      return true;
    }
    if (method === 'DELETE') {
      deps.db.deleteLibraryDoc(docId);
      sendJson(res, 200, { ok: true, id: docId });
      return true;
    }
  }

  /* ------------------------- 29-33. Canvases ------------------------- */
  const mapCanvasRow = (r: Record<string, unknown>) => {
    const id = String(r.id);
    const publicToken = r.public_token ? String(r.public_token) : null;
    const visibility = String(r.visibility);
    const srcTsx = typeof r.source_tsx === 'string' ? r.source_tsx : null;
    const htmlStr = typeof r.html === 'string' ? r.html : '';
    const requiredConnectors = detectCanvasRequiredConnectors(srcTsx, htmlStr);
    return {
      id,
      agentId: String(r.agent_id),
      title: String(r.title),
      html: htmlStr,
      visibility,
      publicToken,
      version: Number(r.version ?? 1),
      publishedAtMs: r.published_at_ms !== null && r.published_at_ms !== undefined ? Number(r.published_at_ms) : null,
      hasSourceTsx: Boolean(srcTsx),
      requiredConnectors,
      appUrl: `${origin}/canvas/app/${encodeURIComponent(id)}`,
      publicUrl: visibility === 'public' && publicToken ? `${origin}/canvas/${publicToken}` : null,
      createdAtMs: Number(r.created_at_ms),
      updatedAtMs: Number(r.updated_at_ms),
    };
  };

  if (pathname === '/local/canvases' && method === 'GET') {
    const agentId = url.searchParams.get('agentId') ?? '';
    if (agentId) deps.auth.assertAgentAccess(auth, agentId);
    const rows = agentId
      ? (deps.db.db.prepare('SELECT * FROM canvases WHERE agent_id = ? ORDER BY updated_at_ms DESC').all(agentId) as Record<string, unknown>[])
      : (deps.db.db.prepare('SELECT * FROM canvases WHERE user_id = ? ORDER BY updated_at_ms DESC').all(auth.user.id) as Record<string, unknown>[]);
    const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
    const mapped = rows.map(mapCanvasRow).filter((c) => !q || c.title.toLowerCase().includes(q));
    const limitParam = Number(url.searchParams.get('limit') ?? 0);
    const cursor = Number(url.searchParams.get('cursor') ?? 0) || 0;
    if (limitParam > 0) {
      const limit = Math.min(200, Math.max(1, limitParam));
      const slice = mapped.slice(cursor, cursor + limit);
      const nextCursor = cursor + slice.length < mapped.length ? String(cursor + slice.length) : null;
      sendJson(res, 200, { canvases: slice, total: mapped.length, nextCursor });
      return true;
    }
    sendJson(res, 200, {
      canvases: mapped,
      total: mapped.length,
    });
    return true;
  }

  if (pathname === '/local/canvases' && method === 'POST') {
    const body = (await readJson(req, 4 * 1024 * 1024)) as Record<string, unknown>;
    const agentId = String(body.agentId ?? '');
    deps.auth.assertAgentAccess(auth, agentId);
    const title = String(body.title ?? '').trim() || 'Untitled Canvas';
    const sourceTsx = typeof body.sourceTsx === 'string' ? body.sourceTsx : typeof body.tsx === 'string' ? body.tsx : null;
    let html = typeof body.html === 'string' ? body.html : '';
    if (sourceTsx) {
      const compiled = await compileCanvasTsx(sourceTsx, title);
      html = compiled.html;
    }
    const vis = body.visibility === 'public' ? 'public' : 'private';
    const settings = deps.db.getHostSettings(auth.user.id) as Record<string, unknown>;
    if (vis === 'public' && settings.publicCanvasSharingEnabled === false) {
      throw forbidden('public canvas sharing disabled');
    }
    const id = `cnv-${uuid().slice(0, 12)}`;
    const now = Date.now();
    const token = vis === 'public' ? newToken() : null;
    const publishedAtMs = vis === 'public' ? now : null;
    deps.db.db
      .prepare(
        `INSERT INTO canvases (id, agent_id, user_id, title, html, source_tsx, version, published_at_ms, visibility, public_token, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
      )
      .run(id, agentId, auth.user.id, title, html, sourceTsx, publishedAtMs, vis, token, now, now);
    const created = deps.db.db.prepare('SELECT * FROM canvases WHERE id = ?').get(id) as Record<string, unknown>;
    const ag = deps.db.getAgentRecord(agentId);
    deps.bus.publish(
      'task-progress',
      {
        agentId,
        snapshot: deps.db.getAgentProgressSnapshot(agentId),
        canvasUpdated: { id, title, version: 1, visibility: vis, updatedAtMs: now },
      },
      { ownerUserId: ag?.ownerUserId ?? auth.user.id, agentId },
    );
    sendJson(res, 201, { ok: true, canvas: mapCanvasRow(created) });
    return true;
  }

  const canvasAnnMatch = /^\/local\/canvases\/([^/]+)\/annotations(?:\/([^/]+))?$/.exec(pathname);
  if (canvasAnnMatch) {
    const canvasId = decodeURIComponent(canvasAnnMatch[1]!);
    const annId = canvasAnnMatch[2] ? decodeURIComponent(canvasAnnMatch[2]) : '';
    const row = deps.db.db.prepare('SELECT * FROM canvases WHERE id = ?').get(canvasId) as Record<string, unknown> | undefined;
    if (!row) throw notFound('canvas not found');
    const targetAgentId = String(row.agent_id);
    deps.auth.assertAgentAccess(auth, targetAgentId);

    if (!annId && method === 'GET') {
      sendJson(res, 200, { ok: true, annotations: deps.db.listCanvasAnnotations(canvasId) });
      return true;
    }
    if (!annId && method === 'POST') {
      const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
      const xPct = Number(body.xPct);
      const yPct = Number(body.yPct);
      if (!Number.isFinite(xPct) || xPct < 0 || xPct > 100 || !Number.isFinite(yPct) || yPct < 0 || yPct > 100) {
        throw badRequest('xPct and yPct must be numbers between 0 and 100');
      }
      const comment = typeof body.comment === 'string' ? body.comment.trim() : '';
      if (!comment || comment.length > 2000) {
        throw badRequest('comment must be 1 to 2000 characters');
      }
      const selector = typeof body.selector === 'string' ? body.selector.trim().slice(0, 240) : '';
      const annotation = deps.db.createCanvasAnnotation({
        canvasId,
        userId: auth.user.id,
        xPct,
        yPct,
        selector,
        comment,
      });
      const sendToBot = body.sendToBot === true;
      if (sendToBot) {
        const title = String(row.title ?? 'Canvas');
        const locPart = selector ? `selector "${selector}"` : `position (${xPct.toFixed(1)}%, ${yPct.toFixed(1)}%)`;
        const prompt = `[Canvas Feedback] Canvas "${title}" (${canvasId}) at ${locPart}:\n${comment}\n\nPlease update the canvas accordingly.`;
        deps.kernel.sendPrompt({
          agentId: targetAgentId,
          userId: auth.user.id,
          clientNonce: uuid(),
          prompt,
          recordHabit: false,
        });
      }
      sendJson(res, 201, { ok: true, annotation, sentToBot: sendToBot });
      return true;
    }
    if (annId && (method === 'PATCH' || method === 'PUT')) {
      const body = (await readJson(req, 16 * 1024)) as Record<string, unknown>;
      const status = body.status === 'resolved' ? 'resolved' : body.status === 'open' ? 'open' : null;
      if (!status) throw badRequest('status must be open or resolved');
      const updated = deps.db.updateCanvasAnnotationStatus(canvasId, annId, status);
      if (!updated) throw notFound('annotation not found');
      sendJson(res, 200, { ok: true, annotation: updated });
      return true;
    }
    if (annId && method === 'DELETE') {
      const deleted = deps.db.deleteCanvasAnnotation(canvasId, annId);
      if (!deleted) throw notFound('annotation not found');
      sendJson(res, 200, { ok: true, id: annId });
      return true;
    }
  }

  const canvasMatch = /^\/local\/canvases\/([^/]+)(\/visibility|\/link)?$/.exec(pathname);
  if (canvasMatch) {
    const canvasId = decodeURIComponent(canvasMatch[1]!);
    const sub = canvasMatch[2];
    const row = deps.db.db.prepare('SELECT * FROM canvases WHERE id = ?').get(canvasId) as Record<string, unknown> | undefined;
    if (!row) throw notFound('canvas not found');
    deps.auth.assertAgentAccess(auth, String(row.agent_id));
    const emitCanvasUpdate = (updatedRow: Record<string, unknown>) => {
      const targetAgentId = String(updatedRow.agent_id);
      const ag = deps.db.getAgentRecord(targetAgentId);
      deps.bus.publish(
        'task-progress',
        {
          agentId: targetAgentId,
          snapshot: deps.db.getAgentProgressSnapshot(targetAgentId),
          canvasUpdated: {
            id: String(updatedRow.id),
            title: String(updatedRow.title ?? 'Canvas'),
            version: Number(updatedRow.version ?? 1),
            visibility: String(updatedRow.visibility ?? 'private'),
            updatedAtMs: Number(updatedRow.updated_at_ms ?? Date.now()),
          },
        },
        { ownerUserId: ag?.ownerUserId ?? auth.user.id, agentId: targetAgentId },
      );
    };

    if (!sub && method === 'GET') {
      sendJson(res, 200, { canvas: mapCanvasRow(row) });
      return true;
    }
    if (!sub && (method === 'PUT' || method === 'PATCH')) {
      const body = (await readJson(req, 4 * 1024 * 1024)) as Record<string, unknown>;
      const nextTitle = typeof body.title === 'string' && body.title.trim() ? body.title.trim() : String(row.title);
      const nextSourceTsx =
        typeof body.sourceTsx === 'string'
          ? body.sourceTsx
          : typeof body.tsx === 'string'
            ? body.tsx
            : row.source_tsx
              ? String(row.source_tsx)
              : null;
      let nextHtml = typeof body.html === 'string' ? body.html : String(row.html);
      if (typeof body.sourceTsx === 'string' || typeof body.tsx === 'string') {
        const compiled = await compileCanvasTsx(nextSourceTsx ?? '', nextTitle);
        nextHtml = compiled.html;
      }
      deps.db.db
        .prepare('UPDATE canvases SET title = ?, html = ?, source_tsx = ?, version = COALESCE(version, 1) + 1, updated_at_ms = ? WHERE id = ?')
        .run(nextTitle, nextHtml, nextSourceTsx, Date.now(), canvasId);
      const updated = deps.db.db.prepare('SELECT * FROM canvases WHERE id = ?').get(canvasId) as Record<string, unknown>;
      emitCanvasUpdate(updated);
      sendJson(res, 200, { ok: true, canvas: mapCanvasRow(updated) });
      return true;
    }
    if (!sub && method === 'DELETE') {
      deps.db.db.prepare('DELETE FROM canvases WHERE id = ?').run(canvasId);
      sendJson(res, 200, { ok: true, canvasId });
      return true;
    }
    if (sub === '/visibility' && method === 'POST') {
      const body = (await readJson(req, 16 * 1024)) as Record<string, unknown>;
      const vis = String(body.visibility ?? 'private');
      if (vis !== 'private' && vis !== 'public') throw badRequest('invalid visibility');
      const settings = deps.db.getHostSettings(auth.user.id) as Record<string, unknown>;
      if (vis === 'public' && settings.publicCanvasSharingEnabled === false) {
        throw forbidden('public canvas sharing disabled');
      }
      const token = vis === 'public' ? (row.public_token ? String(row.public_token) : newToken()) : null;
      const pubAt = vis === 'public' ? (row.published_at_ms ? Number(row.published_at_ms) : Date.now()) : null;
      deps.db.db
        .prepare('UPDATE canvases SET visibility = ?, public_token = ?, published_at_ms = ?, updated_at_ms = ? WHERE id = ?')
        .run(vis, token, pubAt, Date.now(), canvasId);
      const updated = deps.db.db.prepare('SELECT * FROM canvases WHERE id = ?').get(canvasId) as Record<string, unknown>;
      emitCanvasUpdate(updated);
      sendJson(res, 200, { canvas: mapCanvasRow(updated) });
      return true;
    }
    if (sub === '/link' && method === 'POST') {
      const settings = deps.db.getHostSettings(auth.user.id) as Record<string, unknown>;
      if (settings.publicCanvasSharingEnabled === false) {
        throw forbidden('public canvas sharing disabled');
      }
      const now = Date.now();
      const token = newToken();
      deps.db.db
        .prepare("UPDATE canvases SET visibility = 'public', public_token = ?, published_at_ms = COALESCE(published_at_ms, ?), updated_at_ms = ? WHERE id = ?")
        .run(token, now, now, canvasId);
      const updated = deps.db.db.prepare('SELECT * FROM canvases WHERE id = ?').get(canvasId) as Record<string, unknown>;
      emitCanvasUpdate(updated);
      sendJson(res, 200, { canvas: mapCanvasRow(updated) });
      return true;
    }
  }

  /* ------------------------- 34-43. Plugins ------------------------- */
  if (
    pathname === '/local/plugins' ||
    pathname.startsWith('/local/plugins/') ||
    pathname.startsWith('/plugin-ui/')
  ) {
    const handled = await handlePluginRoutes(req, res, url, auth, {
      db: deps.db,
      bus: deps.bus,
      cuaRelay: deps.cuaRelay,
      auth: deps.auth,
      agyRuntime: deps.agyRuntime,
      workbenchRuntime: deps.workbenchRuntime,
    });
    if (handled) return true;
  }

  /* ------------------------- 44-47. Profile, Avatar, Password & Self-Devices ------------------------- */
  if (pathname === '/local/profile' && method === 'GET') {
    sendJson(res, 200, buildUserProfilePayload(auth.user));
    return true;
  }

  if (pathname === '/local/profile' && method === 'PUT') {
    const body = (await readJson(req, 4 * 1024 * 1024)) as Record<string, unknown>;
    const patch: { displayName?: string; avatarDataUrl?: string | null } = {};
    if ('displayName' in body && body.displayName !== undefined) {
      if (typeof body.displayName !== 'string') throw badRequest('displayName must be a string');
      const trimmed = body.displayName.trim();
      if (trimmed.length < 1 || trimmed.length > 80) throw badRequest('displayName must be 1..80 characters');
      patch.displayName = trimmed;
    }
    if ('avatarDataUrl' in body && body.avatarDataUrl !== undefined) {
      if (body.avatarDataUrl === null) {
        patch.avatarDataUrl = null;
      } else if (typeof body.avatarDataUrl === 'string') {
        const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(body.avatarDataUrl.trim());
        if (!m) throw badRequest('avatarDataUrl must be data-url(png|jpeg|webp) or null');
        const decodedBytes = Buffer.from(m[2]!, 'base64');
        if (decodedBytes.length > 3 * 1024 * 1024) throw new HttpError(413, 'avatar exceeds 3 MiB');
        patch.avatarDataUrl = body.avatarDataUrl.trim();
      } else {
        throw badRequest('avatarDataUrl must be data-url(png|jpeg|webp) or null');
      }
    }
    const updated = deps.db.updateUserProfile(auth.user.id, patch)!;
    const profile = buildUserProfilePayload(updated);
    deps.bus.publish('profile', profile, { ownerUserId: auth.user.id });
    sendJson(res, 200, profile);
    return true;
  }

  if (pathname === '/local/profile/avatar' && method === 'POST') {
    const body = (await readJson(req, 4 * 1024 * 1024)) as Record<string, unknown>;
    let dataUrl = '';
    if (typeof body.avatarDataUrl === 'string' && body.avatarDataUrl.trim()) {
      dataUrl = body.avatarDataUrl.trim();
    } else if (typeof body.bytesBase64 === 'string' && body.bytesBase64.trim()) {
      const mime =
        typeof body.mimeType === 'string' && /^image\/(png|jpeg|webp)$/i.test(body.mimeType.trim())
          ? body.mimeType.trim().toLowerCase()
          : 'image/png';
      dataUrl = `data:${mime};base64,${body.bytesBase64.trim().replace(/^data:image\/[^;]+;base64,/i, '')}`;
    } else {
      throw badRequest('avatarDataUrl or bytesBase64 is required');
    }
    const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
    if (!m) throw badRequest('avatar must be png, jpeg, or webp');
    const decoded = Buffer.from(m[2]!, 'base64');
    if (decoded.length > 3 * 1024 * 1024) throw new HttpError(413, 'avatar exceeds 3 MiB');
    const updated = deps.db.updateUserProfile(auth.user.id, { avatarDataUrl: dataUrl })!;
    const profile = buildUserProfilePayload(updated);
    deps.bus.publish('profile', profile, { ownerUserId: auth.user.id });
    sendJson(res, 200, { ok: true, profile });
    return true;
  }

  if (pathname === '/local/profile/avatar' && method === 'DELETE') {
    const updated = deps.db.updateUserProfile(auth.user.id, { avatarDataUrl: null })!;
    const profile = buildUserProfilePayload(updated);
    deps.bus.publish('profile', profile, { ownerUserId: auth.user.id });
    sendJson(res, 200, { ok: true, profile });
    return true;
  }

  if (pathname === '/local/profile/avatar' && method === 'GET') {
    if (!auth.user.avatarDataUrl) {
      throw notFound('user avatar not set');
    }
    const m = /^data:([^;]+);base64,(.+)$/.exec(auth.user.avatarDataUrl);
    if (!m) {
      throw notFound('user avatar not set');
    }
    const etag = `"uav-${auth.user.updatedAtMs}"`;
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, {
        ETag: etag,
        'Cache-Control': 'private, max-age=3600',
      });
      res.end();
      return true;
    }
    const buf = Buffer.from(m[2]!, 'base64');
    res.writeHead(200, {
      'Content-Type': m[1]!,
      'Content-Length': buf.length,
      ETag: etag,
      'Cache-Control': 'private, max-age=3600',
    });
    res.end(buf);
    return true;
  }

  if (pathname === '/local/account/password' && method === 'POST') {
    const remoteIp = req.socket.remoteAddress ?? '127.0.0.1';
    const rlKey = `${remoteIp}:${auth.user.id}`;
    const now = Date.now();
    const rlRec = passwordFailureTracker.get(rlKey);
    if (rlRec && now < rlRec.resetAtMs && rlRec.count >= 10) {
      throw new HttpError(429, 'too many failed password attempts, try again later');
    }

    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const currentPassword = String(body.currentPassword ?? '');
    const newPassword = String(body.newPassword ?? '');
    if (!verifyPassword(currentPassword, auth.user.passwordHash)) {
      if (!rlRec || now >= rlRec.resetAtMs) {
        passwordFailureTracker.set(rlKey, { count: 1, resetAtMs: now + 15 * 60_000 });
      } else {
        rlRec.count += 1;
      }
      throw new HttpError(401, 'currentPassword is incorrect');
    }
    passwordFailureTracker.delete(rlKey);
    if (newPassword.length < 8 || newPassword.length > 128) {
      throw badRequest('newPassword must be 8..128 characters');
    }
    deps.db.updateUserPassword(auth.user.id, hashPassword(newPassword));

    // Invalidate admin_sessions for this user (except current admin cookie if present)
    const cookies = parseCookies(req.headers.cookie);
    const currentAdminCookie = cookies[ADMIN_COOKIE_NAME];
    deps.db.deleteAdminSessionsForUser(
      auth.user.id,
      auth.via === 'admin-session' && currentAdminCookie ? sha256Hex(currentAdminCookie) : null,
    );

    let revokedDevicesCount = 0;
    if (body.revokeOtherDevices === true) {
      revokedDevicesCount = deps.db.revokeOtherDevices(auth.user.id, auth.device?.id ?? null);
    }
    sendJson(res, 200, { ok: true, revokedDevicesCount });
    return true;
  }

  if (pathname === '/local/devices' && method === 'GET') {
    const devices = deps.db.listDevices(auth.user.id).map((d) => ({
      id: d.id,
      deviceName: d.deviceName,
      platform: d.platform,
      clientKind: d.clientKind,
      isCurrent: d.id === auth.device?.id,
      revokedAtMs: d.revokedAtMs,
      createdAtMs: d.createdAtMs,
      lastSeenAtMs: d.lastSeenAtMs,
    }));
    sendJson(res, 200, { ok: true, devices });
    return true;
  }

  const selfDevRevokeMatch = /^\/local\/devices\/([^/]+)\/revoke$/.exec(pathname);
  if (selfDevRevokeMatch && method === 'POST') {
    const targetId = decodeURIComponent(selfDevRevokeMatch[1]!);
    const dev = deps.db.getDeviceById(targetId);
    if (!dev || dev.userId !== auth.user.id) {
      throw notFound(`device not found: ${targetId}`);
    }
    deps.db.revokeDevice(targetId);
    sendJson(res, 200, { ok: true, deviceId: targetId });
    return true;
  }

  /* ------------------------- 48-49. Usage ------------------------- */
  if (pathname === '/local/usage' && method === 'GET') {
    const tz = url.searchParams.get('timeZone') || 'UTC';
    if (!validateTimeZone(tz)) throw badRequest('invalid timeZone');
    const period = url.searchParams.get('period') || '7d';
    sendJson(res, 200, buildUsageOverview(deps.db, auth.user.id, auth.user.role, tz, period));
    return true;
  }

  if (pathname === '/local/usage/report' && method === 'GET') {
    const tz = url.searchParams.get('timeZone') || 'UTC';
    if (!validateTimeZone(tz)) throw badRequest('invalid timeZone');
    const range = url.searchParams.get('range') || '7d';
    const from = url.searchParams.get('from') ?? undefined;
    const to = url.searchParams.get('to') ?? undefined;
    const scope = url.searchParams.get('scope') ?? undefined;
    const filters: Record<string, string> = {};
    for (const k of ['model', 'provider', 'profile', 'kind', 'role', 'subagentId', 'agent', 'user', 'status']) {
      const v = url.searchParams.get(k);
      if (v) filters[k] = v;
    }
    const isExportCsv = url.searchParams.get('export') === 'csv';
    const offset = isExportCsv ? 0 : Number(url.searchParams.get('offset') ?? '0') || 0;
    const limit = isExportCsv ? 10_000 : Math.min(500, Number(url.searchParams.get('limit') ?? '100') || 100);

    const report = buildUsageReport(deps.db, auth.user.id, auth.user.role, {
      timeZone: tz,
      range,
      from,
      to,
      scope,
      filters,
      offset,
      limit,
    });

    if (isExportCsv) {
      const csvCell = (val: unknown): string => {
        if (val === null || val === undefined) return '';
        const s = String(val);
        return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
      };
      const headers = [
        'id',
        'agentId',
        'providerId',
        'profileId',
        'model',
        'input',
        'output',
        'reasoning',
        'createdAtMs',
        'at',
        'kind',
        'status',
        'agent',
        'userId',
        'user',
        'provider',
        'profile',
        'cached',
        'cacheWrite',
        'total',
        'durationMs',
        'ttftMs',
        'generationMs',
        'cacheHitRate',
        'outputTokensPerSec',
        'totalTokensPerSec',
        'subagentId',
      ];
      const lines = [headers.join(',')];
      for (const r of report.requests.items) {
        lines.push(headers.map((h) => csvCell((r as Record<string, unknown>)[h])).join(','));
      }
      const csv = `\uFEFF${lines.join('\n')}`;
      const filename = 'usage-report.csv';
      const accept = String(req.headers.accept ?? '').toLowerCase();
      if (accept.includes('application/json') && !accept.includes('text/csv')) {
        sendJson(res, 200, {
          ok: true,
          filename,
          csv,
          count: report.requests.items.length,
        });
        return true;
      }
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}"`,
      });
      res.end(csv);
      return true;
    }

    sendJson(res, 200, report);
    return true;
  }

  /* ------------------------- 50. Computers & Desktop CUA Relay ------------------------- */
  if ((pathname === '/local/computers/cua/settings' || pathname === '/local/computers/cua/toggle') && (method === 'PATCH' || method === 'POST' || method === 'PUT')) {
    if (auth.user.role !== 'admin') {
      throw forbidden('admin permission required');
    }
    const body = (await readJson(req, 16 * 1024)) as Record<string, unknown>;
    const enabled = body.enabled !== false;
    deps.cuaRelay.setComputerControlEnabled(enabled);
    sendJson(res, 200, { ok: true, enabled });
    return true;
  }

  const cuaStopMatch = /^\/local\/computers\/([^/]+)\/cua\/stop$/.exec(pathname);
  if (cuaStopMatch && method === 'POST') {
    const compId = decodeURIComponent(cuaStopMatch[1]!);
    if (compId === HOST_LOCAL_COMPUTER_ID && auth.user.role !== 'admin') {
      throw forbidden('access denied to computer');
    }
    const comp = deps.cuaRelay.getComputer(compId);
    if (!comp) throw notFound(`computer not found: ${compId}`);
    if (auth.user.role !== 'admin' && (!comp.userId || comp.userId !== auth.user.id)) {
      throw forbidden('access denied to computer');
    }
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const out = deps.cuaRelay.emergencyStopComputer(
      compId,
      typeof body.reason === 'string' ? body.reason : undefined,
    );
    sendJson(res, 200, out);
    return true;
  }

  const cuaResetStopMatch = /^\/local\/computers\/([^/]+)\/cua\/reset-stop$/.exec(pathname);
  if (cuaResetStopMatch && method === 'POST') {
    const compId = decodeURIComponent(cuaResetStopMatch[1]!);
    if (compId === HOST_LOCAL_COMPUTER_ID && auth.user.role !== 'admin') {
      throw forbidden('access denied to computer');
    }
    const comp = deps.cuaRelay.getComputer(compId);
    if (!comp) throw notFound(`computer not found: ${compId}`);
    if (auth.user.role !== 'admin' && (!comp.userId || comp.userId !== auth.user.id)) {
      throw forbidden('access denied to computer');
    }
    sendJson(res, 200, deps.cuaRelay.resetEmergencyStopComputer(compId));
    return true;
  }

  const localCompItemMatch = /^\/local\/computers\/([^/]+)$/.exec(pathname);
  if (localCompItemMatch && (method === 'PATCH' || method === 'PUT')) {
    const compId = decodeURIComponent(localCompItemMatch[1]!);
    if (compId === HOST_LOCAL_COMPUTER_ID) {
      if (auth.user.role !== 'admin') throw forbidden('access denied to computer');
      const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
      if (typeof body.cuaEnabled === 'boolean') {
        deps.cuaRelay.setComputerControlEnabled(body.cuaEnabled);
      }
      sendJson(res, 200, { ok: true, computer: deps.cuaRelay.getComputer(compId) });
      return true;
    }
    const comp = deps.cuaRelay.getComputer(compId);
    if (!comp) throw notFound(`computer not found: ${compId}`);
    if (auth.user.role !== 'admin' && (!comp.userId || comp.userId !== auth.user.id)) {
      throw forbidden('access denied to computer');
    }
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const nextLabel = typeof body.label === 'string' && body.label.trim() ? body.label.trim() : comp.label;
    const nextCuaEnabled = typeof body.cuaEnabled === 'boolean' ? (body.cuaEnabled ? 1 : 0) : comp.cuaEnabled ? 1 : 0;
    const nextCuaReady = nextCuaEnabled ? (comp.connected ? 1 : 0) : 0;
    deps.db.db
      .prepare('UPDATE registered_computers SET label = ?, cua_enabled = ?, cua_ready = ? WHERE id = ?')
      .run(nextLabel, nextCuaEnabled, nextCuaReady, compId);
    sendJson(res, 200, { ok: true, computer: deps.cuaRelay.getComputer(compId) });
    return true;
  }

  if (pathname === '/local/computers/register' && method === 'POST') {
    const body = (await readJson(req, 128 * 1024)) as Record<string, unknown>;
    const computer = deps.cuaRelay.registerComputer(
      body as Parameters<CuaRelay['registerComputer']>[0],
      auth.user.id,
    );
    sendJson(res, 201, { ok: true, computer });
    return true;
  }

  const cuaPendingMatch = /^\/local\/computers\/([^/]+)\/cua\/pending$/.exec(pathname);
  if (cuaPendingMatch && method === 'GET') {
    const compId = decodeURIComponent(cuaPendingMatch[1]!);
    const comp = deps.cuaRelay.getComputer(compId);
    if (!comp) throw notFound(`computer not found: ${compId}`);
    if (auth.user.role !== 'admin' && (!comp.userId || comp.userId !== auth.user.id)) {
      throw forbidden('access denied to computer');
    }
    const rawWait = Number(url.searchParams.get('waitMs') ?? 0);
    const waitMs = Number.isFinite(rawWait) && rawWait > 0 ? Math.min(25_000, Math.round(rawWait)) : 0;
    if (waitMs > 0) {
      const ac = new AbortController();
      const onClose = () => ac.abort();
      req.once('close', onClose);
      try {
        const commands = await deps.cuaRelay.waitForPending(compId, waitMs, ac.signal);
        if (res.writableEnded || req.destroyed) return true;
        sendJson(res, 200, { ok: true, computerId: compId, commands });
      } finally {
        req.off('close', onClose);
      }
      return true;
    }
    const commands = deps.cuaRelay.pullPending(compId);
    sendJson(res, 200, { ok: true, computerId: compId, commands });
    return true;
  }

  const cuaResultMatch = /^\/local\/computers\/([^/]+)\/cua\/result$/.exec(pathname);
  if (cuaResultMatch && method === 'POST') {
    const compId = decodeURIComponent(cuaResultMatch[1]!);
    const comp = deps.cuaRelay.getComputer(compId);
    if (!comp) throw notFound(`computer not found: ${compId}`);
    if (auth.user.role !== 'admin' && (!comp.userId || comp.userId !== auth.user.id)) {
      throw forbidden('access denied to computer');
    }
    const body = (await readJson(req, 16 * 1024 * 1024)) as Record<string, unknown>;
    const requestId = String(body.requestId ?? body.commandId ?? '');
    if (!requestId) throw badRequest('requestId is required');
    const nestedResult =
      body.result && typeof body.result === 'object' && !Array.isArray(body.result)
        ? (body.result as Record<string, unknown>)
        : null;
    const resultObj: Record<string, unknown> = nestedResult ? { ...nestedResult } : { ...body };
    // Desktop clients also place the full output in top-level metadata for
    // legacy consumers. Carry it into submitResult when the nested result has
    // no metadata of its own; submitResult keeps only distinct entries, so
    // the duplicate copy (including any screenshot) is not forwarded twice.
    if (
      body.metadata &&
      typeof body.metadata === 'object' &&
      !Array.isArray(body.metadata) &&
      resultObj.metadata === undefined
    ) {
      resultObj.metadata = body.metadata;
    }
    sendJson(res, 200, deps.cuaRelay.submitResult(compId, requestId, resultObj));
    return true;
  }

  const cuaExecMatch = /^\/local\/computers\/([^/]+)\/cua$/.exec(pathname);
  if (cuaExecMatch && method === 'POST') {
    const compId = decodeURIComponent(cuaExecMatch[1]!);
    if (compId === HOST_LOCAL_COMPUTER_ID && auth.user.role !== 'admin') {
      throw forbidden('access denied to computer');
    }
    const comp = deps.cuaRelay.getComputer(compId);
    if (!comp) throw notFound(`computer not found: ${compId}`);
    if (auth.user.role !== 'admin' && (!comp.userId || comp.userId !== auth.user.id)) {
      throw forbidden('access denied to computer');
    }
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const action = String(body.action ?? body.command ?? 'screenshot');
    const timeoutMs = typeof body.timeoutMs === 'number' ? body.timeoutMs : 15_000;
    const { action: _a, command: _c, timeoutMs: _t, args: rawArgs, ...rest } = body;
    const dispatchArgs =
      rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
        ? { ...rest, ...(rawArgs as Record<string, unknown>) }
        : rest;
    const result = await deps.cuaRelay.dispatchCommand(compId, action, dispatchArgs, timeoutMs, {
      userId: auth.user.id,
      role: auth.user.role,
    });
    sendJson(res, 200, result);
    return true;
  }

  if (pathname === '/local/computers' && method === 'GET') {
    const endpoint = deps.boxManager.getDefaultEndpoint();
    const isHostMode = deps.boxManager.getMode() === 'host';
    const settings = deps.db.getHostSettings(auth.user.id);
    const registered = deps.cuaRelay.listComputers(auth.user.id, auth.user.role);

    const extraComputers: Record<string, unknown>[] = [];
    if (isHostMode) {
      if (auth.user.role === 'admin') {
        const hostComp = deps.cuaRelay.getHostComputer();
        if (hostComp) {
          extraComputers.push({
            ...hostComp,
            updatedAtMs: Date.now(),
            localToolPermission: resolveLocalToolPermission(settings, HOST_LOCAL_COMPUTER_ID),
          });
        } else {
          const hostCap = detectHostGuiCapabilities(deps.boxManager.getConfig().hostGuiEnabled);
          extraComputers.push({
            id: HOST_LOCAL_COMPUTER_ID,
            label: `${os.hostname()} (Host)`,
            hostname: os.hostname(),
            connected: true,
            online: true,
            platform: `${process.platform}/${process.arch}`,
            cuaEnabled: hostCap.available,
            cuaReady: hostCap.available,
            updatedAtMs: Date.now(),
            capabilities: hostCap.available
              ? ['cua', 'cua-v2', 'screen', 'input', 'accessibility', 'gui', 'exec', 'files']
              : ['exec', 'files'],
            tools: CUA_DRIVER_TOOLS,
            localToolPermission: resolveLocalToolPermission(settings, HOST_LOCAL_COMPUTER_ID),
          });
        }
      }
    } else {
      let boxConnected = !endpoint;
      let boxCuaReady = false;
      let boxPlatform: string = process.platform;
      if (endpoint) {
        try {
          const boxClient = deps.boxManager.getClientForAgent('main');
          const h = boxClient ? await boxClient.health(Boolean(endpoint.token), 1500) : null;
          boxConnected = Boolean(h?.ready);
          const services = h?.services as { window?: { available?: boolean } } | undefined;
          boxCuaReady = Boolean(services?.window?.available ?? h?.ready);
          if (typeof h?.os === 'string') {
            boxPlatform = typeof h.arch === 'string' ? `${h.os}/${h.arch}` : h.os;
          }
        } catch {
          boxConnected = false;
          boxCuaReady = false;
        }
      }
      const boxComputerId = endpoint ? 'boxd-primary' : 'local-virtual';
      extraComputers.push({
        id: boxComputerId,
        label: endpoint ? 'BoxD Execution Computer' : 'Local Host Computer',
        connected: boxConnected,
        platform: boxPlatform,
        cuaEnabled: Boolean(endpoint),
        cuaReady: boxCuaReady,
        updatedAtMs: Date.now(),
        capabilities: endpoint ? ['gui', 'exec', 'files', 'vnc'] : ['gui', 'exec'],
        localToolPermission: resolveLocalToolPermission(settings, boxComputerId),
      });
    }

    const computerControlEnabled = deps.cuaRelay.isComputerControlEnabled();
    sendJson(res, 200, {
      available: true,
      computerControlEnabled,
      cuaPluginEnabled: computerControlEnabled,
      hostLocalAvailable: auth.user.role === 'admin' ? deps.cuaRelay.isHostCuaAvailable() : false,
      computers: [
        ...registered.map((c) => ({
          ...c,
          localToolPermission: resolveLocalToolPermission(settings, c.id),
        })),
        ...extraComputers,
      ],
    });
    return true;
  }

  /* ---------------------- 51-54. Device & Push ---------------------- */
  if (pathname === '/local/device' && method === 'GET') {
    const dev = auth.device;
    sendJson(res, 200, {
      deviceId: dev?.id ?? 'admin-session',
      name: dev?.deviceName ?? auth.user.displayName,
      kind: dev?.clientKind ?? 'web',
      pushCapable: dev?.pushCapable ?? false,
      push: dev?.pushConfig ?? { provider: 'none' },
      locale: dev ? (deps.db.getDeviceLocale(dev.id) ?? null) : null,
    });
    return true;
  }

  if (pathname === '/local/device' && method === 'PUT') {
    if (!auth.device) throw badRequest('no device bound to request');
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const push = (body.push as Record<string, unknown> | undefined) ?? auth.device.pushConfig;
    const provider = String(push.provider ?? 'none');
    if (provider !== 'none') {
      const hasTarget = Boolean(push.barkUrl || push.fcmToken || push.ntfyUrl || push.endpoint || push.webhookUrl || push.deviceToken);
      if (!hasTarget) throw badRequest(`push provider ${provider} requires a token or URL`);
    }
    if (typeof body.locale === 'string' && body.locale.trim().length > 0 && body.locale.trim().length <= 32) {
      deps.db.setDeviceLocale(auth.device.id, body.locale.trim());
    }
    deps.db.db
      .prepare(
        `UPDATE devices SET device_name = ?, client_kind = ?, bundle_id = ?, app_version = ?, push_capable = ?, push_config_json = ? WHERE id = ?`,
      )
      .run(
        typeof body.name === 'string' ? body.name : auth.device.deviceName,
        typeof body.kind === 'string' ? body.kind : auth.device.clientKind,
        typeof body.bundleId === 'string' ? body.bundleId : auth.device.bundleId,
        typeof body.appVersion === 'string' ? body.appVersion : auth.device.appVersion,
        body.pushCapable !== undefined ? (body.pushCapable ? 1 : 0) : auth.device.pushCapable ? 1 : 0,
        JSON.stringify(push),
        auth.device.id,
      );
    const updated = deps.db.getDeviceById(auth.device.id)!;
    sendJson(res, 200, {
      deviceId: updated.id,
      name: updated.deviceName,
      kind: updated.clientKind,
      pushCapable: updated.pushCapable,
      push: updated.pushConfig,
      locale: deps.db.getDeviceLocale(updated.id) ?? null,
    });
    return true;
  }

  if (pathname === '/local/device/push/test' && method === 'POST') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const rawAgentId = typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : '';
    let agentId = rawAgentId;
    if (agentId) {
      deps.auth.assertAgentAccess(auth, agentId);
    } else {
      const owned = deps.db.db
        .prepare('SELECT id FROM agents WHERE owner_user_id = ? ORDER BY created_at_ms ASC LIMIT 1')
        .get(auth.user.id) as { id?: string } | undefined;
      agentId = owned?.id ?? '';
    }
    const bypassForeground = body.bypassForeground !== false;
    const fg = deps.bus.hasForegroundClient(auth.user.id);
    const suppressed = fg && !bypassForeground;
    const notificationId = uuid();
    const createdAt = new Date().toISOString();
    const notif = {
      id: notificationId,
      type: 'test',
      agentId,
      title: 'Test Notification',
      body: 'Push delivery check from RokBot Host',
      createdAt,
      deepLink: `rokbot-local://agent/${agentId}`,
    };
    deps.db.db
      .prepare(
        'INSERT INTO notifications (id, user_id, agent_id, type, title, body, deep_link, created_at_iso, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(notificationId, auth.user.id, agentId, 'test', notif.title, notif.body, notif.deepLink, createdAt, Date.now());
    deps.bus.publishNotification(auth.user.id, notif);
    const pushResults = suppressed || !deps.push
      ? []
      : await deps.push.dispatchToUserDevices(auth.user.id, notif);
    sendJson(res, 200, {
      ok: true,
      delivered: !suppressed,
      suppressed,
      ...(suppressed ? { reason: 'foreground' } : {}),
      provider: String(auth.device?.pushConfig?.provider ?? 'sse'),
      ...(pushResults.length > 0 ? { pushResults } : {}),
      notificationId,
    });
    return true;
  }

  if (pathname === '/local/device/revoke' && method === 'POST') {
    if (!auth.device) throw badRequest('no device bound');
    deps.db.revokeDevice(auth.device.id);
    sendJson(res, 200, { ok: true, deviceId: auth.device.id });
    return true;
  }

  /* ------------------ 55-56. Notification Settings ------------------ */
  if (pathname === '/local/notification-settings' && (method === 'GET' || method === 'PUT')) {
    const key = `notif_settings:${auth.user.id}`;
    const cur = getUserNotificationSettings(deps.db, auth.user.id);
    if (method === 'GET') {
      sendJson(res, 200, cur);
      return true;
    }
    const body = (await readJson(req, 16 * 1024)) as Record<string, unknown>;
    let frequency = cur.frequency;
    if (body.frequency !== undefined) {
      if (
        body.frequency !== 'every-reply' &&
        body.frequency !== 'task-complete' &&
        body.frequency !== 'action-needed'
      ) {
        throw badRequest('frequency must be every-reply | task-complete | action-needed');
      }
      frequency = body.frequency;
    }
    let sound = cur.sound;
    if (body.sound !== undefined) {
      if (typeof body.sound !== 'string' || !(NOTIFICATION_SOUND_IDS as readonly string[]).includes(body.sound)) {
        throw badRequest(`sound must be one of: ${NOTIFICATION_SOUND_IDS.join(', ')}`);
      }
      sound = body.sound as NotificationSound;
    }
    let playSound = cur.playSound;
    if (body.playSound !== undefined) {
      if (typeof body.playSound !== 'boolean') throw badRequest('playSound must be boolean');
      playSound = body.playSound;
    }
    const next = { frequency, sound, playSound };
    deps.db.setJsonScope(key, next);
    deps.bus.publishNotificationSettingsEvent(auth.user.id, next);
    sendJson(res, 200, next);
    return true;
  }

  if (pathname === '/local/notification-settings/events' && method === 'GET') {
    const initial = getUserNotificationSettings(deps.db, auth.user.id);
    deps.bus.subscribeSimpleStream('notification-settings', res, auth.user.id, initial);
    return true;
  }

  const notifSoundMatch = /^\/local\/notification-sounds\/([^/]+)\.wav$/.exec(pathname);
  if (notifSoundMatch && method === 'GET') {
    const soundId = decodeURIComponent(notifSoundMatch[1]!);
    if (!(NOTIFICATION_SOUND_IDS as readonly string[]).includes(soundId) || soundId === 'none') {
      throw notFound(`unknown notification sound: ${soundId}`);
    }
    const { wav } = synthesizeDemoWav(`notification:${soundId}`, { voiceId: 'nova', speed: 1.5 });
    res.writeHead(200, {
      'Content-Type': 'audio/wav',
      'Content-Length': wav.length,
      'Cache-Control': 'public, max-age=86400',
    });
    res.end(wav);
    return true;
  }

  /* ------------------------- 57-63. Audio & Voice ------------------------- */
  if (pathname === '/local/audio/transcriptions' && method === 'POST') {
    const contentType = String(req.headers['content-type'] ?? '');
    let lang = '';
    let audioBuf: Buffer | null = null;
    let mimeType = 'audio/wav';
    let filename = 'recording.wav';

    if (contentType.toLowerCase().includes('multipart/form-data')) {
      const rawBody = await readBody(req, 26 * 1024 * 1024);
      const webReq = new Request('http://localhost/local/audio/transcriptions', {
        method: 'POST',
        headers: { 'content-type': contentType },
        body: new Uint8Array(rawBody),
      });
      const form = await webReq.formData();
      const langField = form.get('language');
      if (typeof langField === 'string' && langField.trim()) lang = langField.trim();
      const fileField = form.get('file');
      if (fileField instanceof Blob) {
        audioBuf = Buffer.from(await fileField.arrayBuffer());
        if (fileField.type) mimeType = fileField.type;
        if ('name' in fileField && typeof (fileField as File).name === 'string' && (fileField as File).name) {
          filename = (fileField as File).name;
        }
      }
    } else {
      const body = (await readJson(req, 26 * 1024 * 1024)) as Record<string, unknown>;
      lang = typeof body.language === 'string' && body.language.trim() ? body.language.trim() : '';
      const b64 =
        typeof body.audioBase64 === 'string'
          ? body.audioBase64
          : typeof body.audio === 'string'
            ? body.audio
            : '';
      if (b64.trim()) {
        audioBuf = Buffer.from(b64.trim(), 'base64');
      }
      if (typeof body.mimeType === 'string' && body.mimeType.trim()) {
        mimeType = body.mimeType.trim();
      }
      if (typeof body.filename === 'string' && body.filename.trim()) {
        filename = body.filename.trim();
      }
    }

    if (audioBuf && audioBuf.length > 0) {
      const stt = await transcribeAudio(deps.db.dataDir, {
        audio: audioBuf,
        mimeType,
        filename,
        language: lang || undefined,
        fetchImpl: deps.fetchImpl,
      });
      if (stt) {
        const resolvedLang = stt.language ?? (lang || undefined);
        sendJson(res, 200, {
          ok: true,
          text: stt.text,
          ...(resolvedLang ? { language: resolvedLang } : {}),
          provider: stt.provider,
        });
        return true;
      }
    }

    if (deps.kernel?.isDemoLlmMode() || process.env.ROKBOT_ALLOW_DEMO_STT === '1') {
      sendJson(res, 200, { text: 'Transcribed audio sample.', duration: 1.2, language: lang || 'en' });
      return true;
    }
    sendJson(res, 503, {
      ok: false,
      error: 'Speech transcription failed or STT provider is not configured',
    });
    return true;
  }

  if (pathname === '/local/audio/speech' && method === 'POST') {
    const body = (await readJson(req, 256 * 1024)) as Record<string, unknown>;
    const rawText = typeof body.text === 'string' ? body.text : typeof body.input === 'string' ? body.input : '';
    const text = rawText.trim();
    const agentId = typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : undefined;
    if (agentId) {
      deps.auth.assertAgentAccess(auth, agentId);
    }
    const agentVoice = agentId ? deps.db.getAgentRecord(agentId)?.voice : undefined;
    const requestedVoice =
      typeof body.voice === 'string' && body.voice.trim()
        ? body.voice.trim()
        : typeof body.voiceId === 'string' && body.voiceId.trim()
          ? body.voiceId.trim()
          : typeof agentVoice?.voiceId === 'string' && agentVoice.voiceId.trim()
            ? agentVoice.voiceId.trim()
            : undefined;
    const rawSpeed = typeof body.speed === 'number' && Number.isFinite(body.speed)
      ? body.speed
      : typeof agentVoice?.speed === 'number' && Number.isFinite(agentVoice.speed)
        ? agentVoice.speed
        : undefined;
    const speed = rawSpeed !== undefined ? Math.max(0.25, Math.min(4.0, rawSpeed)) : undefined;

    const voiceExports = voiceModule as Record<string, unknown>;
    const synth = typeof voiceExports['synthesizeSpeechAudio'] === 'function'
      ? (voiceExports['synthesizeSpeechAudio'] as SynthesizeSpeechAudioFn)
      : undefined;
    let audioBuffer: Buffer;
    let contentType: string;
    if (typeof synth === 'function') {
      const result = await synth({
        text: text || ' ',
        voice: requestedVoice,
        speed,
        dataDir: deps.db.dataDir,
        fetchImpl: deps.fetchImpl,
      });
      audioBuffer = result.buffer;
      contentType = result.contentType || 'audio/mpeg';
    } else {
      const demo = synthesizeDemoWav(text || ' ', { voiceId: requestedVoice, speed });
      audioBuffer = demo.wav;
      contentType = 'audio/wav';
    }

    if ((req.headers.accept ?? '').includes('application/json')) {
      sendJson(res, 200, { audio: audioBuffer.toString('base64'), mimeType: contentType });
    } else {
      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Length': audioBuffer.length,
        'Cache-Control': 'no-store',
      });
      res.end(audioBuffer);
    }
    return true;
  }

  if (pathname === '/local/voice/session' && method === 'POST') {
    enforceMemberMediaQuota(deps.db, auth, 'voice');
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const agentId = String(body.agentId ?? '');
    deps.auth.assertAgentAccess(auth, agentId);
    const incomingCallId =
      typeof body.incomingCallId === 'string' && body.incomingCallId.trim()
        ? body.incomingCallId.trim()
        : undefined;
    const sess = deps.voice.createSession({
      agentId,
      userId: auth.user.id,
      deviceId: auth.device?.id ?? null,
      audioProcessing: typeof body.audioProcessing === 'string' ? body.audioProcessing : 'native-aec-v1',
      voice: body.voice,
      origin,
      incomingCallId,
    });
    sendJson(res, 200, sess);
    return true;
  }

  if (pathname === '/local/voice/incoming' && method === 'GET') {
    sendJson(res, 200, { ok: true, call: deps.voice.getActiveIncomingCallForUser(auth.user.id) });
    return true;
  }

  const incRespMatch = /^\/local\/voice\/incoming\/([^/]+)\/respond$/.exec(pathname);
  if (incRespMatch && method === 'POST') {
    const callId = decodeURIComponent(incRespMatch[1]!);
    const body = (await readJson(req, 8 * 1024)) as Record<string, unknown>;
    const action = body.action === 'accept' || body.action === 'decline' ? body.action : null;
    if (!action) throw badRequest('action must be "accept" or "decline"');
    const result = deps.voice.respondToIncomingCall({
      callId,
      userId: auth.user.id,
      action,
      deviceId: auth.device?.id ?? null,
    });
    if (!result.ok) {
      throw new HttpError(result.status, result.error);
    }
    sendJson(res, 200, {
      ok: true,
      callId: result.call.callId,
      status: result.call.status,
      alreadyResolved: result.alreadyResolved,
      call: result.call,
    });
    return true;
  }

  if (pathname === '/local/voice/status' && method === 'GET') {
    sendJson(res, 200, deps.voice.getStatus());
    return true;
  }

  if (pathname === '/local/voice/options' && method === 'GET') {
    sendJson(res, 200, getVoiceOptions(deps.db.dataDir));
    return true;
  }

  if (pathname === '/local/voice/preference' && method === 'PUT') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const agentId = String(body.agentId ?? '');
    const rec = deps.auth.assertAgentAccess(auth, agentId);
    const voiceInput =
      body.voice && typeof body.voice === 'object' ? (body.voice as Record<string, unknown>) : body;
    const voice = normalizeVoicePreference(voiceInput, normalizeVoicePreference(rec.voice));
    deps.db.updateAgentFields(agentId, { voice: { ...voice } });
    const applied = deps.voice.updateActiveSessionVoice(agentId, voice);
    sendJson(res, 200, { ok: true, applied, voice });
    return true;
  }

  if (pathname === '/local/voice/replay' && method === 'POST') {
    enforceMemberMediaQuota(deps.db, auth, 'voice');
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const agentId = String(body.agentId ?? '');
    deps.auth.assertAgentAccess(auth, agentId);
    const speaker = body.speaker === 'user' ? 'user' : 'assistant';
    const text = String(body.text ?? '');
    const replay = await deps.voice.replayTurnAsync({
      agentId,
      speaker,
      text,
      voice: body.voice,
      callId: typeof body.callId === 'string' ? body.callId : undefined,
    });
    sendJson(res, 200, replay);
    return true;
  }

  if (pathname === '/local/voice/memo/retry' && method === 'POST') {
    enforceMemberMediaQuota(deps.db, auth, 'voice');
    const body = (await readJson(req, 16 * 1024)) as Record<string, unknown>;
    const agentId = typeof body.agentId === 'string' ? body.agentId.trim() : '';
    const entryId = typeof body.entryId === 'string' ? body.entryId.trim() : '';
    if (!agentId || !entryId) {
      sendJson(res, 400, { ok: false, error: 'agentId and entryId are required' });
      return true;
    }
    deps.auth.assertAgentAccess(auth, agentId);
    const result = deps.kernel.tools.retryVoiceMemoSynthesis(agentId, entryId, auth.user.id);
    if (!result.ok) {
      sendJson(res, result.statusCode ?? 400, { ok: false, error: result.error ?? 'Retry failed' });
      return true;
    }
    sendJson(res, 200, { ok: true, status: result.status, entry: result.entry });
    return true;
  }

  /* ------------------------- 65. Avatar Generate ------------------------- */
  if (pathname === '/local/avatar/generate' && method === 'POST') {
    enforceMemberMediaQuota(deps.db, auth, 'avatar');
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const prompt = String(body.prompt ?? '').trim();
    if (!prompt) {
      sendJson(res, 400, { error: { error: 'prompt required' } }, { 'x-rokbot-avatar-failure': 'invalid' });
      return true;
    }
    const generated = await generateMediaImage(deps.db.dataDir, {
      prompt,
      size: typeof body.size === 'string' ? body.size : undefined,
      fetchImpl: deps.fetchImpl,
    });
    if (generated) {
      const imageBase64 = generated.buffer.toString('base64');
      sendJson(res, 200, {
        ok: true,
        imageBase64,
        dataUrl: `data:${generated.mimeType};base64,${imageBase64}`,
        model: generated.model,
      });
      return true;
    }
    const png = generateArtisticAvatarPng(prompt, 256);
    const imageBase64 = png.toString('base64');
    sendJson(res, 200, { ok: true, imageBase64, dataUrl: `data:image/png;base64,${imageBase64}` });
    return true;
  }

  /* ------------------------- 65b. Mobile Widget Deck ------------------------- */
  if (pathname === '/local/widget/deck' && method === 'GET') {
    const rawLimit = Number(url.searchParams.get('limit'));
    const deck = buildWidgetDeck(deps.db, {
      userId: auth.user.id,
      role: auth.user.role,
      timeZone: url.searchParams.get('tz') ?? url.searchParams.get('timeZone'),
      context: url.searchParams.get('ctx') ?? url.searchParams.get('context'),
      limit: Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : undefined,
    });
    sendJson(res, 200, deck);
    return true;
  }

  /* ------------------------- 66-72. Tasks & Proactive ------------------------- */
  if (pathname === '/local/tasks/overview' && method === 'GET') {
    const allItems = deps.db.getTasksOverview(auth.user.id, auth.user.role);
    const filter = (url.searchParams.get('filter') ?? '').toLowerCase();
    const agentId = url.searchParams.get('agentId') ?? '';
    const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
    const items = allItems.filter((it) => {
      if (agentId && it.agentId !== agentId) return false;
      if (q && !String(it.name ?? '').toLowerCase().includes(q)) return false;
      if (filter === 'open') return Number(it.openTaskCount ?? 0) > 0;
      if (filter === 'blocked' || filter === 'review') return Number(it.blockedTaskCount ?? 0) > 0;
      if (filter === 'running') return Boolean(it.isRunning);
      return true;
    });
    sendJson(res, 200, { ok: true, items });
    return true;
  }

  const tasksMatch = /^\/local\/tasks\/([^/]+)(\/mutate|\/nudge)?$/.exec(pathname);
  if (tasksMatch) {
    const agentId = decodeURIComponent(tasksMatch[1]!);
    const rec = deps.auth.assertAgentAccess(auth, agentId);
    if (!tasksMatch[2] && method === 'GET') {
      sendJson(res, 200, { ok: true, snapshot: deps.db.getAgentProgressSnapshot(agentId) });
      return true;
    }
    if (tasksMatch[2] === '/mutate' && method === 'POST') {
      const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
      const snapshot = deps.db.mutateAgentTask(agentId, {
        op: String(body.op ?? ''),
        id: typeof body.id === 'string' ? body.id : undefined,
        key: typeof body.key === 'string' ? body.key : undefined,
        title: typeof body.title === 'string' ? body.title : undefined,
        status: typeof body.status === 'string' ? body.status : undefined,
        notes: typeof body.notes === 'string' ? body.notes : undefined,
        done: typeof body.done === 'boolean' ? body.done : undefined,
        read: typeof body.read === 'boolean' ? body.read : undefined,
        pinned: typeof body.pinned === 'boolean' ? body.pinned : undefined,
      });
      deps.bus.publish('task-progress', { agentId, snapshot }, { ownerUserId: rec.ownerUserId, agentId });
      deps.bus.publish('todos', { agentId, items: snapshot.tasks }, { ownerUserId: rec.ownerUserId, agentId });
      const updated = deps.db.getAgentRecord(agentId);
      if (updated) {
        deps.bus.publish(
          'agent-upserted',
          { activeAgentId: agentId, agent: deps.db.toAgentSummary(updated, false) },
          { ownerUserId: updated.ownerUserId, agentId },
        );
      }
      sendJson(res, 200, { ok: true, snapshot });
      return true;
    }
    if (tasksMatch[2] === '/nudge' && method === 'POST') {
      const body = (await readJson(req, 32 * 1024).catch(() => ({}))) as Record<string, unknown>;
      const snapshot = deps.db.getAgentProgressSnapshot(agentId)!;
      const openTasks = snapshot.tasks.filter((t) => !t.done && t.status !== 'canceled');
      const customNote =
        (typeof body.note === 'string' && body.note.trim()) ||
        (typeof body.prompt === 'string' && body.prompt.trim());
      const nudgePrompt =
        customNote ||
        (openTasks.length > 0
          ? `Task check-in: please update status on ${openTasks.map((t) => `"${t.title}" (${t.status})`).slice(0, 5).join(', ')}.`
          : `Status check-in for ${rec.name}.`);
      deps.kernel.sendPrompt({
        agentId,
        userId: auth.user.id,
        clientNonce: uuid(),
        prompt: nudgePrompt,
        recordHabit: false,
      });
      sendJson(res, 200, { ok: true, nudged: true, snapshot });
      return true;
    }
  }

  if (pathname === '/local/proactive/settings' && (method === 'GET' || method === 'PUT')) {
    const defaultsKey = `proactive_defaults:${auth.user.id}`;
    let defaults = {
      ...DEFAULT_PROACTIVE_DEFAULTS,
      ...deps.db.getJsonScope<Partial<typeof DEFAULT_PROACTIVE_DEFAULTS>>(defaultsKey, {}),
    };

    if (method === 'PUT') {
      const patch = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
      const incomingRaw =
        patch.settings && typeof patch.settings === 'object' ? (patch.settings as Record<string, unknown>) : patch;
      const flatDefaultsPatch: Record<string, unknown> = {};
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
        if (incomingRaw[k] !== undefined) flatDefaultsPatch[k] = incomingRaw[k];
      }
      const dPatch =
        incomingRaw.defaults && typeof incomingRaw.defaults === 'object'
          ? { ...flatDefaultsPatch, ...(incomingRaw.defaults as Record<string, unknown>) }
          : Object.keys(flatDefaultsPatch).length > 0
            ? flatDefaultsPatch
            : null;
      const incoming = incomingRaw;
      if (dPatch) {
        defaults = {
          ...defaults,
          ...(typeof dPatch.enabled === 'boolean' ? { enabled: dPatch.enabled } : {}),
          ...(dPatch.mode !== undefined
            ? { mode: mapCanonicalProactiveMode(dPatch.mode) === 'inherit' ? defaults.mode : (mapCanonicalProactiveMode(dPatch.mode) as 'off' | 'task_only' | 'full') }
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
      if (incoming.bots && typeof incoming.bots === 'object') {
        for (const [botId, botCfg] of Object.entries(incoming.bots as Record<string, unknown>)) {
          if (!botCfg || typeof botCfg !== 'object') continue;
          const accessible = deps.db.canUserAccessAgent(auth.user.id, auth.user.role, botId);
          if (!accessible) continue;
          upsertProactiveBotRow(deps.db, botId, botCfg as Record<string, unknown>);
        }
      }
    }

    const agents = deps.db.listAgentRecordsForUser(auth.user.id, auth.user.role);
    const cfgRows = deps.db.db
      .prepare(
        `SELECT p.* FROM proactive_configs p
         INNER JOIN agents a ON a.id = p.agent_id
         WHERE a.owner_user_id = ?`,
      )
      .all(auth.user.id) as Record<string, unknown>[];
    const cfgByAgent = new Map<string, Record<string, unknown>>();
    for (const r of cfgRows) cfgByAgent.set(String(r.agent_id), r);

    const history = deps.db.getJsonScope<Record<string, unknown>[]>(`proactive_history:${auth.user.id}`, []);
    const sentByAgent = new Map<string, number[]>();
    for (const h of history) {
      if (h.decision !== 'sent') continue;
      const aid = typeof h.agentId === 'string' ? h.agentId : '';
      if (!aid) continue;
      let list = sentByAgent.get(aid);
      if (!list) {
        list = [];
        sentByAgent.set(aid, list);
      }
      list.push(Number(h.atMs ?? 0));
    }

    const proactiveEngine = new ProactiveEngine(deps.db);
    const startOfTodayMs = new Date().setHours(0, 0, 0, 0);
    const botsMap: Record<string, Record<string, unknown>> = {};
    const botsList = agents.map((ag) => {
      const botCfg = readProactiveBotRow(deps.db, ag.id, {
        row: cfgByAgent.get(ag.id) ?? null,
        agent: ag,
        includeDegradation: false,
      });
      if (botCfg) {
        botsMap[ag.id] = {
          enabled: botCfg.enabled,
          mode: botCfg.mode,
          styleOverride: botCfg.styleOverride,
          proactiveCallMode: botCfg.proactiveCallMode,
          quietHours: botCfg.quietHours,
          customHint: botCfg.customHint,
          maxDailyMessages: botCfg.maxDailyMessages,
          cooldownMinutes: botCfg.cooldownMinutes,
          topics: botCfg.topics,
          updatedAtMs: botCfg.updatedAtMs,
        };
      }
      const persona = inferPersonaArchetype(ag, botCfg?.styleOverride !== 'auto' ? botCfg?.styleOverride : undefined);
      const effectiveMode =
        !defaults.enabled ? 'off' : !botCfg || botCfg.mode === 'inherit' ? defaults.mode : botCfg.mode;
      const effectiveProactiveCallEnabled = ag.isGroup
        ? false
        : botCfg?.proactiveCallMode === 'on'
          ? true
          : botCfg?.proactiveCallMode === 'off'
            ? false
            : Boolean(defaults.proactiveCallEnabled);
      const effectiveMaxDaily = botCfg ? botCfg.maxDailyMessages : defaults.maxDailyPerBot;
      const qhEnabled =
        botCfg?.quietHours.mode === 'off'
          ? false
          : botCfg?.quietHours.mode === 'custom'
            ? true
            : defaults.quietHours.enabled;
      const qhStart =
        botCfg?.quietHours.mode === 'custom' && botCfg.quietHours.start
          ? botCfg.quietHours.start
          : defaults.quietHours.start;
      const qhEnd =
        botCfg?.quietHours.mode === 'custom' && botCfg.quietHours.end
          ? botCfg.quietHours.end
          : defaults.quietHours.end;
      const inQuietHours = qhEnabled ? isWithinQuietHours(qhStart, qhEnd) : false;

      const sentTimes = sentByAgent.get(ag.id);
      const dailySentCount = sentTimes ? sentTimes.filter((t) => t >= startOfTodayMs).length : 0;
      const unansweredCount =
        sentTimes && sentTimes.length > 0
          ? (() => {
              const lastUserAtMs = proactiveEngine.getLastUserInteractionAtMs(ag.id);
              return sentTimes.filter((t) => t > lastUserAtMs).length;
            })()
          : 0;
      const backedOff = unansweredCount >= defaults.backoffAfterUnanswered;

      return {
        agentId: ag.id,
        name: ag.name,
        persona,
        effective: {
          mode: effectiveMode,
          proactiveCallEnabled: effectiveProactiveCallEnabled,
          maxDaily: effectiveMaxDaily,
          quietHours: { enabled: qhEnabled, start: qhStart, end: qhEnd },
        },
        state: {
          dailySentCount,
          unansweredCount,
          inQuietHours,
          backedOff,
        },
      };
    });

    sendJson(res, 200, {
      ok: true,
      settings: { defaults, bots: botsMap },
      bots: botsList,
    });
    return true;
  }

  if (pathname === '/local/proactive/history' && method === 'GET') {
    const agentFilter = url.searchParams.get('agentId') ?? '';
    const limit = Math.min(100, Number(url.searchParams.get('limit') ?? '25') || 25);
    const items = deps.db
      .getJsonScope<Record<string, unknown>[]>(`proactive_history:${auth.user.id}`, [])
      .filter((it) => !agentFilter || it.agentId === agentFilter)
      .slice(0, limit);
    sendJson(res, 200, { ok: true, items });
    return true;
  }

  const proMatch = /^\/local\/proactive\/([^/]+)\/trigger$/.exec(pathname);
  if (proMatch && method === 'POST') {
    const agentId = decodeURIComponent(proMatch[1]!);
    const rec = deps.auth.assertAgentAccess(auth, agentId);
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const botCfg = readProactiveBotRow(deps.db, agentId, { includeDegradation: false });
    const persona = inferPersonaArchetype(rec, botCfg?.styleOverride !== 'auto' ? botCfg?.styleOverride : undefined);
    const resolvedHint =
      (typeof body.promptHint === 'string' && body.promptHint.trim()) ||
      (typeof body.hint === 'string' && body.hint.trim()) ||
      (typeof body.prompt === 'string' && body.prompt.trim()) ||
      (botCfg?.customHint && botCfg.customHint.trim()) ||
      `Check-in from ${rec.name}`;
    const decision: 'sent' | 'silent' | 'superseded' =
      rec.isRunning ? 'superseded' : body.dryRun === true ? 'silent' : 'sent';
    const atMs = Date.now();
    const histKey = `proactive_history:${auth.user.id}`;
    const curHist = deps.db.getJsonScope<Record<string, unknown>[]>(histKey, []);
    curHist.unshift({
      agentId,
      botName: rec.name,
      trigger: 'manual',
      archetype: persona.archetype,
      decision,
      preview: resolvedHint,
      manualTest: true,
      atMs,
    });
    deps.db.setJsonScope(histKey, curHist.slice(0, 100));
    if (decision === 'sent') {
      deps.rpc.internalLocalApplicationRpc(
        'rokbot.proactive.trigger',
        { agentId, promptHint: resolvedHint },
        auth,
      );
    }
    sendJson(res, 200, { ok: true, triggered: decision === 'sent', decision, preview: resolvedHint, archetype: persona.archetype, atMs });
    return true;
  }

  /* ---------------------- 73-75. Speedtest ---------------------- */
  if (pathname === '/local/speedtest/ping' && method === 'GET') {
    sendJson(res, 200, { ok: true, at: Date.now() });
    return true;
  }

  if (pathname === '/local/speedtest/download' && method === 'GET') {
    const bytes = Math.max(0, Math.min(16 * 1024 * 1024, Number(url.searchParams.get('bytes') ?? '65536') || 65536));
    const buf = randomBytes(bytes);
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': buf.length });
    res.end(buf);
    return true;
  }

  if (pathname === '/local/speedtest/upload' && method === 'POST') {
    const start = Date.now();
    const buf = await readBody(req, 32 * 1024 * 1024);
    sendJson(res, 200, { bytes: buf.length, ms: Math.max(1, Date.now() - start) });
    return true;
  }

  /* ---------------------- 76-82. Updates, Migrate, Agents, Skills, Automations, Connectors, RPC bridges ---------------------- */
  if (pathname === '/local/updates/config' && method === 'GET') {
    if (!deps.updates) throw new HttpError(503, 'updates service unavailable');
    sendJson(res, 200, {
      ok: true,
      canEdit: auth.user.role === 'admin',
      config: deps.updates.getConfig(),
      status: deps.updates.getStatus(),
    });
    return true;
  }

  if (pathname === '/local/updates/config' && (method === 'PUT' || method === 'POST')) {
    if (!deps.updates) throw new HttpError(503, 'updates service unavailable');
    if (auth.user.role !== 'admin') throw forbidden('admin role required to modify update configuration');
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

  if (pathname === '/local/updates/sync' && method === 'POST') {
    if (!deps.updates) throw new HttpError(503, 'updates service unavailable');
    if (auth.user.role !== 'admin') throw forbidden('admin role required to sync updates');
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const notify = body.notify === true;
    const platforms = Array.isArray(body.platforms)
      ? body.platforms.filter((p): p is string => typeof p === 'string' && Boolean(p.trim()))
      : undefined;
    const result = await deps.updates.syncNow({ notify, platforms });
    sendJson(res, 200, { ok: true, ...result });
    return true;
  }

  if (pathname === '/local/updates/notify' && method === 'POST') {
    if (!deps.updates) throw new HttpError(503, 'updates service unavailable');
    if (auth.user.role !== 'admin') throw forbidden('admin role required to push update notifications');
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const platform = typeof body.platform === 'string' && body.platform.trim() ? body.platform.trim() : 'all';
    const force = body.force !== false;
    const rawAccept = req.headers['accept-language'];
    const fallbackLocale =
      typeof body.locale === 'string' && body.locale.trim()
        ? body.locale.trim()
        : parseAcceptLanguageHeader(Array.isArray(rawAccept) ? rawAccept.join(',') : rawAccept);
    const result = await deps.updates.broadcastUpdateNotification(platform, undefined, { force, fallbackLocale });
    sendJson(res, 200, { ok: true, ...result, status: deps.updates.getStatus() });
    return true;
  }

  if (pathname === '/local/updates/fetch' && (method === 'GET' || method === 'HEAD')) {
    if (!deps.updates) throw new HttpError(503, 'updates service unavailable');
    const targetUrl = url.searchParams.get('url') ?? '';
    await deps.updates.proxyDownload(req, res, targetUrl);
    return true;
  }

  const updateManifestMatch = /^\/local\/updates\/([a-z0-9_-]+)\.json$/i.exec(pathname);
  if (updateManifestMatch && method === 'GET') {
    if (!deps.updates) throw new HttpError(503, 'updates service unavailable');
    const platform = updateManifestMatch[1]!;
    const refresh = url.searchParams.get('refresh') === '1' || url.searchParams.has('t');
    const track = url.searchParams.get('track') ?? undefined;
    const fetched = await deps.updates.getManifest(platform, { refresh, track });
    sendJson(res, 200, fetched.stale ? { ...fetched.manifest, stale: true } : fetched.manifest, {
      'Cache-Control': 'no-store',
    });
    return true;
  }

  if (pathname === '/local/updates/apply-web' && method === 'POST') {
    if (!deps.updates) throw new HttpError(503, 'updates service unavailable');
    if (auth.user.role !== 'admin') throw forbidden('admin role required to update Web UI');
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const track = typeof body.track === 'string' && body.track.trim() ? body.track.trim() : undefined;
    const result = await deps.updates.applyWebUpdate({ refresh: true, track });
    deps.bus.publish('web-updated', { version: result.version, previousVersion: result.previousVersion, appliedAt: result.appliedAt });
    sendJson(res, 200, result);
    return true;
  }

  if (pathname === '/local/updates/overview' && method === 'GET') {
    if (!deps.updates) throw new HttpError(503, 'updates service unavailable');
    if (auth.user.role !== 'admin') throw forbidden('admin role required to view remote update center');
    if (url.searchParams.get('refresh') === '1') {
      await deps.updates.syncNow({ notify: false }).catch(() => undefined);
    }
    const overview = deps.updates.getAdminOverview({
      hostVersion: HOST_VERSION,
      computers: deps.cuaRelay.listComputers(),
    });
    sendJson(res, 200, { ok: true, canEdit: true, ...overview });
    return true;
  }

  if (pathname === '/local/updates/apply-host' && method === 'POST') {
    if (!deps.updates) throw new HttpError(503, 'updates service unavailable');
    if (auth.user.role !== 'admin') throw forbidden('admin role required to update Host');
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const track = typeof body.track === 'string' && body.track.trim() ? body.track.trim() : undefined;
    const result = await deps.updates.applyHostUpdate({ refresh: true, track });
    sendJson(res, 200, result);
    return true;
  }

  const computerUpdateApplyMatch = /^\/local\/updates\/computers\/([^/]+)\/apply$/.exec(pathname);
  if (computerUpdateApplyMatch && method === 'POST') {
    if (auth.user.role !== 'admin') throw forbidden('admin role required to remotely update desktop computers');
    const compId = decodeURIComponent(computerUpdateApplyMatch[1]!);
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const targetVersion = typeof body.targetVersion === 'string' ? body.targetVersion.trim() : undefined;
    const autoRestart = body.autoRestart !== false;
    const { command, computer } = deps.cuaRelay.queueComputerUpdateCommand(compId, {
      requestedBy: auth.user.id,
      targetVersion,
      autoRestart,
    });
    deps.bus.publish('desktop-update-command', {
      commandId: command.commandId,
      computerId: compId,
      targetVersion: command.targetVersion,
      autoRestart: command.autoRestart,
      requestedAtMs: command.requestedAtMs,
    });
    deps.bus.publish('desktop-update-status', {
      computerId: compId,
      state: computer.updateState,
      progress: computer.updateProgress,
      appVersion: computer.appVersion,
      latestVersion: computer.latestVersion,
      error: computer.updateError,
    });
    sendJson(res, 200, { ok: true, command, computer });
    return true;
  }

  const computerUpdatePendingMatch = /^\/local\/updates\/computers\/([^/]+)\/pending$/.exec(pathname);
  if (computerUpdatePendingMatch && method === 'GET') {
    const compId = decodeURIComponent(computerUpdatePendingMatch[1]!);
    const comp = deps.cuaRelay.getComputer(compId);
    if (!comp) throw notFound(`computer not found: ${compId}`);
    if (!comp.userId || comp.userId !== auth.user.id) {
      if (auth.user.role !== 'admin' || (comp.userId && comp.userId !== auth.user.id)) {
        throw forbidden('access denied to computer');
      }
    }
    const command = deps.cuaRelay.getPendingComputerUpdateCommand(compId, { markDispatched: true });
    sendJson(res, 200, { ok: true, command });
    return true;
  }

  const computerUpdateStatusMatch = /^\/local\/updates\/computers\/([^/]+)\/status$/.exec(pathname);
  if (computerUpdateStatusMatch && method === 'POST') {
    const compId = decodeURIComponent(computerUpdateStatusMatch[1]!);
    const existingComp = deps.cuaRelay.getComputer(compId);
    if (!existingComp) throw notFound(`computer not found: ${compId}`);
    if (!existingComp.userId || existingComp.userId !== auth.user.id) {
      if (auth.user.role !== 'admin' || (existingComp.userId && existingComp.userId !== auth.user.id)) {
        throw forbidden('access denied to computer');
      }
    }
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const computer = deps.cuaRelay.recordComputerUpdateStatus(compId, {
      state: typeof body.state === 'string' ? body.state : undefined,
      progress: typeof body.progress === 'number' ? body.progress : undefined,
      appVersion: typeof body.appVersion === 'string' ? body.appVersion : undefined,
      latestVersion: typeof body.latestVersion === 'string' ? body.latestVersion : undefined,
      error: body.error === null ? null : typeof body.error === 'string' ? body.error : undefined,
      commandId: typeof body.commandId === 'string' ? body.commandId : undefined,
    });
    deps.bus.publish(
      'desktop-update-status',
      {
        computerId: compId,
        state: computer.updateState,
        progress: computer.updateProgress,
        appVersion: computer.appVersion,
        latestVersion: computer.latestVersion,
        error: computer.updateError,
      },
      existingComp.userId ? { ownerUserId: String(existingComp.userId) } : undefined,
    );
    sendJson(res, 200, { ok: true, computer });
    return true;
  }

  if (pathname.startsWith('/local/updates/')) {
    throw notFound('no update manifest published');
  }

  if (pathname === '/local/migrate' && method === 'GET') {
    const tokens = deps.db.getJsonScope<unknown[]>(`migrate_tokens:${auth.user.id}`, []);
    const packages = deps.db.getJsonScope<unknown[]>(`migrate_packages:${auth.user.id}`, []);
    sendJson(res, 200, { ok: true, tokens, packages });
    return true;
  }

  if (pathname === '/local/migrate/tokens' && method === 'POST') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const tokens = deps.db.getJsonScope<Record<string, unknown>[]>(`migrate_tokens:${auth.user.id}`, []);
    const id = `mig-${newToken()}`;
    const now = Date.now();
    const scope = typeof body.scope === 'string' ? body.scope : 'single';
    const prompt = `Export your ${scope} RokBot memory, skills, and routines to ${origin}/local/migrate/upload/${id}`;
    const tokenObj = {
      id,
      label: typeof body.label === 'string' && body.label.trim() ? body.label.trim() : 'Migration URL',
      scope,
      active: true,
      uploads: 0,
      createdAt: now,
      expiresAt: now + 24 * 3600_000,
      revokedAt: null,
      prompt,
    };
    tokens.unshift(tokenObj);
    deps.db.setJsonScope(`migrate_tokens:${auth.user.id}`, tokens);
    sendJson(res, 201, { ok: true, token: tokenObj, prompt });
    return true;
  }

  if (pathname === '/local/migrate/prompt' && method === 'GET') {
    const scope = url.searchParams.get('scope') ?? 'single';
    const tokenId = url.searchParams.get('tokenId') ?? 'manual';
    sendJson(res, 200, {
      ok: true,
      prompt: `Export your ${scope} RokBot profile, memories, skills, and routines to ${origin}/local/migrate/upload/${tokenId}`,
    });
    return true;
  }

  const migTokDel = /^\/local\/migrate\/tokens\/([^/]+)$/.exec(pathname);
  if (migTokDel && method === 'DELETE') {
    const tid = decodeURIComponent(migTokDel[1]!);
    const tokens = deps.db.getJsonScope<Record<string, unknown>[]>(`migrate_tokens:${auth.user.id}`, []);
    const next = tokens.map((t) => (t.id === tid ? { ...t, active: false, revokedAt: Date.now() } : t));
    deps.db.setJsonScope(`migrate_tokens:${auth.user.id}`, next);
    sendJson(res, 200, { ok: true });
    return true;
  }

  const migUploadMatch = /^\/local\/migrate\/upload\/([^/]+)$/.exec(pathname);
  if (migUploadMatch && method === 'POST') {
    const ip = req.socket?.remoteAddress || 'unknown';
    migrateUploadLimiter.consumeOrThrow(`mig-up:${auth.user.id}:${ip}`, 10, 60_000, 'migration upload rate limit exceeded');
    const tokenId = decodeURIComponent(migUploadMatch[1]!);
    const tokens = deps.db.getJsonScope<Record<string, unknown>[]>(`migrate_tokens:${auth.user.id}`, []);
    const tok = tokens.find((t) => t.id === tokenId);
    if (!tok || tok.active === false || (typeof tok.expiresAt === 'number' && tok.expiresAt <= Date.now())) {
      throw notFound('invalid or expired migration token');
    }
    const existingPackages = deps.db.getJsonScope<ParsedMigrationPackage[]>(`migrate_packages:${auth.user.id}`, []);
    if (existingPackages.length >= 20) {
      throw badRequest('maximum stored migration packages (20) reached; delete old packages first');
    }
    const rawBuf = await readBody(req, 32 * 1024 * 1024);
    const pkg = parseMigrationPayload(
      rawBuf,
      String(req.headers['content-type'] ?? ''),
      tokenId,
      String(tok.scope ?? 'single'),
      String(tok.label ?? 'Uploaded Migration Package'),
    );
    const packages = [pkg, ...existingPackages].slice(0, 20);
    deps.db.setJsonScope(`migrate_packages:${auth.user.id}`, packages);
    deps.db.setJsonScope(
      `migrate_tokens:${auth.user.id}`,
      tokens.map((t) => (t.id === tokenId ? { ...t, uploads: Number(t.uploads ?? 0) + 1 } : t)),
    );
    sendJson(res, 201, { ok: true, package: pkg });
    return true;
  }

  const migPkgMatch = /^\/local\/migrate\/packages\/([^/]+)(\/import)?$/.exec(pathname);
  if (migPkgMatch) {
    const pkgId = decodeURIComponent(migPkgMatch[1]!);
    const packages = deps.db.getJsonScope<ParsedMigrationPackage[]>(`migrate_packages:${auth.user.id}`, []);
    const pkg = packages.find((p) => p.id === pkgId);
    if (!pkg) throw notFound(`migration package not found: ${pkgId}`);
    if (migPkgMatch[2] === '/import' && method === 'POST') {
      const body = (await readJson(req, 256 * 1024).catch(() => ({}))) as Record<string, unknown>;
      const result = executeMigrationImport(deps.db, auth.user.id, pkg, {
        mergeUserMemory: body.mergeUserMemory !== false,
        selectedBotKeys: Array.isArray(body.selectedBotKeys) ? body.selectedBotKeys.map(String) : undefined,
        scheduler: deps.scheduler,
      });
      deps.bus.publishAgentsSnapshot(auth.user.id);
      sendJson(res, 200, { ok: true, id: pkgId, ...result, secrets: [] });
      return true;
    }
    if (method === 'GET') {
      sendJson(res, 200, pkg);
      return true;
    }
    if (method === 'DELETE') {
      deps.db.setJsonScope(`migrate_packages:${auth.user.id}`, packages.filter((p) => p.id !== pkgId));
      sendJson(res, 200, { ok: true });
      return true;
    }
  }

  /* ---------------------- Shared Memory & Prompt Settings ---------------------- */
  if (pathname === '/local/memory') {
    if (method === 'GET') {
      const mem = deps.db.getUserMemory(auth.user.id);
      const items = deps.db.listMemoryItems({
        owners: [{ scope: 'user', ownerId: auth.user.id }],
        status: 'all',
        limit: 200,
      });
      const activeCount = items.filter((i) => i.status === 'active').length;
      const archivedCount = items.filter((i) => i.status === 'archived' || i.status === 'superseded').length;
      const pubCfg = deps.db.getMemoryConfigPublic();
      sendJson(res, 200, {
        ok: true,
        userId: auth.user.id,
        content: mem.content,
        entries: items,
        activeCount,
        archivedCount,
        settings: {
          enabled: pubCfg.enabled,
          autoDreamEnabled: pubCfg.autoDreamEnabled,
          externalProviderKind: pubCfg.externalProvider.provider,
          externalProviderMode: pubCfg.externalProvider.mode,
        },
        updatedAtMs: mem.updatedAtMs,
      });
      return true;
    }
    if (method === 'PUT' || method === 'POST' || method === 'PATCH') {
      const body = (await readJson(req, 512 * 1024)) as Record<string, unknown>;
      const content = typeof body.content === 'string' ? body.content : typeof body.memory === 'string' ? body.memory : null;
      if (content === null) throw badRequest('content must be a string');
      const saved = deps.db.setUserMemory(auth.user.id, content);
      const items = deps.db.listMemoryItems({
        owners: [{ scope: 'user', ownerId: auth.user.id }],
        status: 'all',
        limit: 200,
      });
      sendJson(res, 200, {
        ok: true,
        userId: auth.user.id,
        content: saved.content,
        entries: items,
        activeCount: items.filter((i) => i.status === 'active').length,
        archivedCount: items.filter((i) => i.status === 'archived' || i.status === 'superseded').length,
        updatedAtMs: saved.updatedAtMs,
      });
      return true;
    }
  }

  if (pathname === '/local/memory/dream' && method === 'POST') {
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const agentId = typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : undefined;
    if (agentId) deps.auth.assertAgentAccess(auth, agentId);
    const result = await deps.kernel.memoryExtractor.runDreamConsolidation({
      agentId,
      userId: auth.user.id,
      force: body.force !== false,
    });
    sendJson(res, 200, result);
    return true;
  }

  if (pathname === '/local/memory/items') {
    if (method === 'GET') {
      const scopeParam = url.searchParams.get('scope');
      const agentId = url.searchParams.get('agentId');
      const statusParam = url.searchParams.get('status') ?? 'all';
      const categoryParam = url.searchParams.get('category') ?? undefined;
      const limit = Math.min(300, Math.max(1, Number(url.searchParams.get('limit') ?? 200) || 200));
      const owners: Array<{ scope: 'agent' | 'user'; ownerId: string }> = [];
      if (agentId) {
        deps.auth.assertAgentAccess(auth, agentId);
        if (scopeParam !== 'user') owners.push({ scope: 'agent', ownerId: agentId });
      }
      if (scopeParam !== 'agent' || !agentId) {
        owners.push({ scope: 'user', ownerId: auth.user.id });
      }
      const items = deps.db.listMemoryItems({
        owners,
        status: statusParam === 'active' || statusParam === 'archived' || statusParam === 'superseded' || statusParam === 'rejected'
          ? statusParam
          : 'all',
        category: categoryParam,
        limit,
      });
      sendJson(res, 200, { ok: true, items });
      return true;
    }
    if (method === 'POST') {
      const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
      const content = typeof body.content === 'string' ? body.content.trim() : '';
      if (!content) throw badRequest('content is required');
      const scope: 'agent' | 'user' = body.scope === 'user' ? 'user' : 'agent';
      const agentId = typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : '';
      if (scope === 'agent') {
        if (!agentId) throw badRequest('agentId is required for agent-scoped memory item');
        deps.auth.assertAgentAccess(auth, agentId);
      }
      const validCats = new Set(['profile', 'preference', 'feedback', 'project', 'fact', 'reference']);
      const category = typeof body.category === 'string' && validCats.has(body.category)
        ? (body.category as 'profile' | 'preference' | 'feedback' | 'project' | 'fact' | 'reference')
        : scope === 'user' ? 'preference' : 'fact';
      const item = deps.kernel.memoryEngine.upsertItem({
        scope,
        ownerId: scope === 'user' ? auth.user.id : agentId,
        category,
        title: typeof body.title === 'string' ? body.title : '',
        content,
        tags: Array.isArray(body.tags) ? body.tags.filter((t): t is string => typeof t === 'string') : [],
        importance: typeof body.importance === 'number' ? body.importance : 1.0,
        confidence: 1.0,
        pinned: Boolean(body.pinned),
        source: 'manual',
      });
      sendJson(res, 201, { ok: true, item });
      return true;
    }
  }

  const memItemMatch = /^\/local\/memory\/items\/([^/]+)$/.exec(pathname);
  if (memItemMatch) {
    const itemId = decodeURIComponent(memItemMatch[1]!);
    const existing = deps.db.getMemoryItemById(itemId);
    if (!existing) throw notFound(`memory item not found: ${itemId}`);
    if (existing.scope === 'user') {
      if (existing.ownerId !== auth.user.id && auth.user.role !== 'admin') throw forbidden('access denied');
    } else {
      deps.auth.assertAgentAccess(auth, existing.ownerId);
    }
    if (method === 'PATCH' || method === 'PUT') {
      const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
      const validCats = new Set(['profile', 'preference', 'feedback', 'project', 'fact', 'reference']);
      const validStatuses = new Set(['active', 'superseded', 'archived', 'rejected']);
      const updated = deps.db.updateMemoryItem(itemId, {
        ...(typeof body.title === 'string' ? { title: body.title } : {}),
        ...(typeof body.content === 'string' && body.content.trim() ? { content: body.content.trim() } : {}),
        ...(typeof body.category === 'string' && validCats.has(body.category)
          ? { category: body.category as 'profile' | 'preference' | 'feedback' | 'project' | 'fact' | 'reference' }
          : {}),
        ...(typeof body.status === 'string' && validStatuses.has(body.status)
          ? { status: body.status as 'active' | 'superseded' | 'archived' | 'rejected' }
          : {}),
        ...(Array.isArray(body.tags) ? { tags: body.tags.filter((t): t is string => typeof t === 'string') } : {}),
        ...(typeof body.importance === 'number' ? { importance: body.importance } : {}),
        ...(typeof body.pinned === 'boolean' ? { pinned: body.pinned } : {}),
      });
      sendJson(res, 200, { ok: true, item: updated });
      return true;
    }
    if (method === 'DELETE') {
      deps.db.deleteMemoryItem(itemId);
      sendJson(res, 200, { ok: true, id: itemId });
      return true;
    }
  }

  if (pathname === '/local/prompts' && method === 'GET') {
    sendJson(res, 200, { ok: true, prompts: deps.kernel.prompts.settingsStore.list() });
    return true;
  }

  const promptItemMatch = /^\/local\/prompts\/([^/]+)$/.exec(pathname);
  if (promptItemMatch) {
    const id = decodeURIComponent(promptItemMatch[1]!);
    if (method === 'GET') {
      sendJson(res, 200, { ok: true, ...deps.kernel.prompts.settingsStore.get(id) });
      return true;
    }
    if (method === 'PUT') {
      if (auth.user.role !== 'admin' && !auth.hasAdminStepUp) {
        throw forbidden('admin authorization required');
      }
      const body = (await readJson(req, 256 * 1024)) as Record<string, unknown>;
      const saved = deps.kernel.prompts.settingsStore.save(id, body);
      sendJson(res, 200, { ok: true, ...saved });
      return true;
    }
  }

  /* ---------------------- Activity Inbox ---------------------- */
  if (pathname === '/local/activity-inbox' && method === 'GET') {
    const rawStatus = url.searchParams.get('status')?.trim() || undefined;
    if (
      rawStatus !== undefined &&
      rawStatus !== 'unread' &&
      rawStatus !== 'read' &&
      rawStatus !== 'resolved' &&
      rawStatus !== 'unresolved'
    ) {
      throw badRequest(`invalid activity status filter: ${rawStatus}`);
    }
    const agentId = url.searchParams.get('agentId')?.trim() || undefined;
    if (agentId) {
      deps.auth.assertAgentAccess(auth, agentId);
    }
    const rawLimit = url.searchParams.get('limit');
    const limit = rawLimit ? Math.max(1, Math.min(200, Number(rawLimit) || 50)) : 50;
    const items = deps.db.listActivityInbox(auth.user.id, { status: rawStatus, agentId, limit });
    const unreadCount = deps.db.listActivityInbox(auth.user.id, { status: 'unread', limit: 200 }).length;
    sendJson(res, 200, { ok: true, items, unreadCount });
    return true;
  }

  if (pathname === '/local/activity-inbox/read-all' && method === 'POST') {
    const updated = deps.db.markActivityRead(auth.user.id);
    if (updated > 0) {
      deps.bus.publish(
        'activity-inbox',
        { action: 'read-all' },
        { ownerUserId: auth.user.id },
      );
    }
    sendJson(res, 200, { ok: true, updated });
    return true;
  }

  const activityStateMatch = /^\/local\/activity-inbox\/([^/]+)\/state$/.exec(pathname);
  if (activityStateMatch && method === 'POST') {
    const itemId = decodeURIComponent(activityStateMatch[1]!);
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const rawState = typeof body.state === 'string' ? body.state.trim() : '';
    if (rawState !== 'unread' && rawState !== 'read' && rawState !== 'resolved') {
      throw badRequest('state must be unread, read, or resolved');
    }
    const resolution = typeof body.resolution === 'string' ? body.resolution.trim().slice(0, 500) : undefined;
    const item = deps.db.setActivityItemState(auth.user.id, itemId, rawState, resolution);
    if (!item) {
      throw notFound(`activity item not found: ${itemId}`);
    }
    deps.bus.publish(
      'activity-inbox',
      { action: 'updated', itemId: item.id, agentId: item.agentId },
      { ownerUserId: auth.user.id, ...(item.agentId ? { agentId: item.agentId } : {}) },
    );
    sendJson(res, 200, { ok: true, item });
    return true;
  }

  /* ---------------------- Agents Bulk Read & PATCH, Model, Memory, Tool Permissions, Voice Nudge & Proactive ---------------------- */
  if (pathname === '/local/agents/read-all' && method === 'POST') {
    const resRpc = (await deps.rpc.dispatch('markAllAgentsRead', {}, auth, req)) as { ok: true; cleared: number };
    sendJson(res, 200, resRpc);
    return true;
  }

  const sharedBrowserMatch = /^\/local\/agents\/([^/]+)\/box\/shared-browser\/(export|import)$/.exec(pathname);
  if (sharedBrowserMatch && method === 'POST') {
    const agentId = decodeURIComponent(sharedBrowserMatch[1]!);
    const action = sharedBrowserMatch[2]! as 'export' | 'import';
    deps.auth.assertAgentAccess(auth, agentId);
    const body = (await readJson(req, action === 'import' ? 6 * 1024 * 1024 : 64 * 1024)) as Record<string, unknown>;

    let cleanedHosts: string[];
    try {
      cleanedHosts = cleanAllowedHosts(body.allowedHosts);
    } catch (err) {
      throw badRequest(err instanceof Error ? err.message : 'invalid allowedHosts');
    }

    const boxClient = deps.boxManager.getClientForAgent(agentId, auth.user.id);
    if (!boxClient) {
      throw new HttpError(409, 'box is not available for this agent');
    }

    if (action === 'export') {
      try {
        const result =
          boxClient instanceof HostLocalBoxClient
            ? await syncSharedBrowserOnHost({
                action: 'export',
                hostDataDir: deps.db.dataDir,
                agentId,
                ownerUserId: auth.user.id,
                allowedHosts: cleanedHosts,
                guiAvailable: boxClient.getGuiCapability().available,
              })
            : await syncSharedBrowserInContainerBox(boxClient, 'export', { allowedHosts: cleanedHosts });
        sendJson(res, 200, result);
        return true;
      } catch (err) {
        throw new HttpError(502, (err instanceof Error ? err.message : 'shared browser export failed').slice(0, 500));
      }
    }

    let validated;
    try {
      validated = validateSharedBrowserPayload({
        allowedHosts: cleanedHosts,
        cookies: body.cookies,
        storage: body.storage,
      });
    } catch (err) {
      throw badRequest(err instanceof Error ? err.message : 'invalid shared browser payload');
    }

    try {
      const result =
        boxClient instanceof HostLocalBoxClient
          ? await syncSharedBrowserOnHost({
              action: 'import',
              hostDataDir: deps.db.dataDir,
              agentId,
              ownerUserId: auth.user.id,
              allowedHosts: validated.allowedHosts,
              cookies: validated.cookies,
              storage: validated.storage,
              guiAvailable: boxClient.getGuiCapability().available,
            })
          : await syncSharedBrowserInContainerBox(boxClient, 'import', validated);
      sendJson(res, 200, result);
      return true;
    } catch (err) {
      throw new HttpError(502, (err instanceof Error ? err.message : 'shared browser import failed').slice(0, 500));
    }
  }

  const agentSubMatch = /^\/local\/agents\/([^/]+)(\/model|\/voice-model|\/memory(?:\/extract|\/settings)?|\/tool-permissions|\/voice-nudge|\/proactive-call|\/draft|\/proactive(?:\/test)?)?$/.exec(pathname);
  if (agentSubMatch) {
    const agentId = decodeURIComponent(agentSubMatch[1]!);
    const sub = agentSubMatch[2] ?? '';
    const rec = deps.auth.assertAgentAccess(auth, agentId);

    if (sub === '/model' && (method === 'POST' || method === 'PUT')) {
      if (rec.isGroup) {
        throw badRequest("Group chats inherit the speaking bot's model route");
      }
      const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
      if (!('profileId' in body)) {
        throw badRequest('profileId is required (string or null)');
      }
      const profileId =
        body.profileId === null
          ? null
          : typeof body.profileId === 'string'
            ? body.profileId.trim()
            : undefined;
      if (profileId === undefined || profileId === '') {
        throw badRequest('profileId must be a non-empty string or null');
      }

      let effort: EffortLevel = 'default';
      if (body.effort !== undefined) {
        const parsedEffort = EffortLevelSchema.safeParse(body.effort);
        if (!parsedEffort.success) {
          throw badRequest(`invalid effort level: ${String(body.effort)}`);
        }
        effort = parsedEffort.data;
      }

      let fallbacks: RouteFallback[] = [];
      if (body.fallbacks !== undefined) {
        if (!Array.isArray(body.fallbacks) || body.fallbacks.length > 12) {
          throw badRequest('fallbacks must be an array of at most 12 items');
        }
        fallbacks = body.fallbacks.map((fb) => {
          const parsedFb = RouteFallbackSchema.safeParse(fb);
          if (!parsedFb.success) {
            throw badRequest('invalid fallback route entry');
          }
          return parsedFb.data;
        });
      }

      const wasBusy = deps.kernel.isAgentBusy(agentId);

      const mutated = deps.db.mutateModelConfig<ModelRoute | null>((cfg) => {
        if (profileId !== null && !cfg.profiles.some((p) => p.id === profileId)) {
          throw badRequest(`unknown profileId: ${profileId}`);
        }
        for (const fb of fallbacks) {
          if (!cfg.profiles.some((p) => p.id === fb.profileId)) {
            throw badRequest(`unknown fallback profileId: ${fb.profileId}`);
          }
        }
        if (auth.user.role !== 'admin') {
          const quota = deps.db.getUserQuota(auth.user.id);
          if (!quota.enabled) {
            throw forbidden('account model usage is disabled by administrator');
          }
          const checkProfileAllowed = (pid: string) => {
            const prof = cfg.profiles.find((p) => p.id === pid);
            if (!prof) return;
            if (quota.allowedProfileIds && quota.allowedProfileIds.length > 0 && !quota.allowedProfileIds.includes(pid)) {
              throw forbidden(`model profile "${pid}" is not permitted for this account`);
            }
            if (quota.allowedProviderIds && quota.allowedProviderIds.length > 0 && !quota.allowedProviderIds.includes(prof.providerId)) {
              throw forbidden(`model provider "${prof.providerId}" is not permitted for this account`);
            }
          };
          if (profileId !== null) checkProfileAllowed(profileId);
          for (const fb of fallbacks) checkProfileAllowed(fb.profileId);
        }
        cfg.botRoutes = cfg.botRoutes ?? {};
        if (profileId === null) {
          delete cfg.botRoutes[agentId];
          return { config: cfg, result: null };
        }
        const prevRoute = cfg.botRoutes[agentId];
        const nextRoute: ModelRoute = {
          profileId,
          effort: body.effort !== undefined ? effort : prevRoute?.effort ?? 'default',
          fallbacks: body.fallbacks !== undefined ? fallbacks : prevRoute?.fallbacks ?? [],
        };
        cfg.botRoutes[agentId] = nextRoute;
        return { config: cfg, result: nextRoute };
      });

      const revision = String(mutated.revision);
      if (!wasBusy) {
        deps.hotReloadConfig?.('models', agentId);
        deps.bus.publish(
          'agent-upserted',
          { activeAgentId: agentId, agent: deps.db.toAgentSummary(rec, false) },
          { ownerUserId: rec.ownerUserId, agentId },
        );
        sendJson(res, 200, {
          ok: true,
          agentId,
          applied: 'immediate',
          wasBusy: false,
          route: mutated.result,
          revision,
        });
      } else {
        deps.bus.publish('model-config', {
          revision,
          updatedAt: mutated.updatedAt,
          changedAgentId: agentId,
          scope: 'models',
        });
        sendJson(res, 200, {
          ok: true,
          agentId,
          applied: 'next_turn',
          wasBusy: true,
          route: mutated.result,
          revision,
        });
      }
      return true;
    }

    if (sub === '/voice-model' && method === 'POST') {
      const rec = deps.db.getAgentRecord(agentId);
      if (!rec) throw notFound(`agent not found: ${agentId}`);
      if (rec.ownerUserId !== auth.user.id && auth.user.role !== 'admin') {
        throw forbidden('cannot configure voice model for another user bot');
      }
      const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
      if (!('profileId' in body)) {
        throw badRequest('profileId is required (string or null)');
      }
      const profileId =
        body.profileId === null
          ? null
          : typeof body.profileId === 'string'
            ? body.profileId.trim()
            : undefined;
      if (profileId === undefined || profileId === '') {
        throw badRequest('profileId must be a non-empty string or null');
      }
      let effort: EffortLevel = 'default';
      if (body.effort !== undefined) {
        const parsedEffort = EffortLevelSchema.safeParse(body.effort);
        if (!parsedEffort.success) {
          throw badRequest(`invalid effort level: ${String(body.effort)}`);
        }
        effort = parsedEffort.data;
      }

      const mutated = deps.db.mutateModelConfig<ScenarioRoute | null>((cfg) => {
        if (profileId !== null && !cfg.profiles.some((p) => p.id === profileId)) {
          throw badRequest(`unknown profileId: ${profileId}`);
        }
        if (auth.user.role !== 'admin') {
          const quota = deps.db.getUserQuota(auth.user.id);
          if (!quota.enabled) {
            throw forbidden('account model usage is disabled by administrator');
          }
          if (profileId !== null) {
            const prof = cfg.profiles.find((p) => p.id === profileId);
            if (prof) {
              if (quota.allowedProfileIds && quota.allowedProfileIds.length > 0 && !quota.allowedProfileIds.includes(profileId)) {
                throw forbidden(`model profile "${profileId}" is not permitted for this account`);
              }
              if (quota.allowedProviderIds && quota.allowedProviderIds.length > 0 && !quota.allowedProviderIds.includes(prof.providerId)) {
                throw forbidden(`model provider "${prof.providerId}" is not permitted for this account`);
              }
            }
          }
        }
        cfg.botVoiceRoutes = cfg.botVoiceRoutes ?? {};
        if (profileId === null) {
          delete cfg.botVoiceRoutes[agentId];
          return { config: cfg, result: null };
        }
        const prevRoute = cfg.botVoiceRoutes[agentId];
        const nextRoute: ScenarioRoute = {
          profileId,
          effort: body.effort !== undefined ? effort : prevRoute?.effort ?? 'default',
        };
        cfg.botVoiceRoutes[agentId] = nextRoute;
        return { config: cfg, result: nextRoute };
      });

      const revision = String(mutated.revision);
      deps.hotReloadConfig?.('models', agentId);
      deps.bus.publish('model-config', {
        revision,
        updatedAt: mutated.updatedAt,
        changedAgentId: agentId,
        scope: 'models',
      });
      sendJson(res, 200, {
        ok: true,
        agentId,
        route: mutated.result,
        revision,
      });
      return true;
    }

    if (sub === '/memory') {
      if (method === 'GET') {
        const mem = deps.db.getAgentMemory(agentId);
        const items = deps.db.listMemoryItems({
          owners: [{ scope: 'agent', ownerId: agentId }],
          status: 'all',
          limit: 200,
        });
        const cursor = deps.db.getMemoryExtractionCursor(agentId);
        const activeCount = items.filter((i) => i.status === 'active').length;
        const archivedCount = items.filter((i) => i.status === 'archived' || i.status === 'superseded').length;
        sendJson(res, 200, {
          ok: true,
          agentId,
          content: mem.content,
          entries: items,
          activeCount,
          archivedCount,
          learnEnabled: deps.db.isAgentMemoryLearnEnabled(agentId),
          lastExtractedAtMs: cursor.lastExtractedAtMs || null,
          lastDreamAtMs: cursor.lastDreamAtMs || null,
          updatedAtMs: mem.updatedAtMs,
        });
        return true;
      }
      if (method === 'PUT' || method === 'POST' || method === 'PATCH') {
        const body = (await readJson(req, 512 * 1024)) as Record<string, unknown>;
        const content = typeof body.content === 'string' ? body.content : typeof body.memory === 'string' ? body.memory : null;
        if (content === null) throw badRequest('content must be a string');
        const saved = deps.db.setAgentMemory(agentId, content);
        const items = deps.db.listMemoryItems({
          owners: [{ scope: 'agent', ownerId: agentId }],
          status: 'all',
          limit: 200,
        });
        const cursor = deps.db.getMemoryExtractionCursor(agentId);
        sendJson(res, 200, {
          ok: true,
          agentId,
          content: saved.content,
          entries: items,
          activeCount: items.filter((i) => i.status === 'active').length,
          archivedCount: items.filter((i) => i.status === 'archived' || i.status === 'superseded').length,
          learnEnabled: deps.db.isAgentMemoryLearnEnabled(agentId),
          lastExtractedAtMs: cursor.lastExtractedAtMs || null,
          lastDreamAtMs: cursor.lastDreamAtMs || null,
          updatedAtMs: saved.updatedAtMs,
        });
        return true;
      }
    }

    if (sub === '/memory/extract' && method === 'POST') {
      const result = await deps.kernel.memoryExtractor.extractIncrementalForAgent(agentId, {
        force: true,
        source: 'manual_extract',
      });
      sendJson(res, 200, result);
      return true;
    }

    if (sub === '/memory/settings' && (method === 'PATCH' || method === 'PUT')) {
      const body = (await readJson(req, 16 * 1024)) as Record<string, unknown>;
      if (typeof body.learnEnabled !== 'boolean') {
        throw badRequest('learnEnabled must be a boolean');
      }
      deps.db.setAgentMemoryLearnEnabled(agentId, body.learnEnabled);
      sendJson(res, 200, { ok: true, agentId, learnEnabled: deps.db.isAgentMemoryLearnEnabled(agentId) });
      return true;
    }

    if (!sub && method === 'PATCH') {
      const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
      const patch: Partial<AgentRecord> = {};
      if (typeof body.name === 'string' && body.name.trim()) patch.name = body.name.trim();
      if (typeof body.title === 'string') patch.title = body.title;
      if (typeof body.description === 'string') patch.description = body.description;
      if (typeof body.instructions === 'string') patch.instructions = body.instructions;
      if (typeof body.avatarShape === 'string') patch.avatarShape = body.avatarShape;
      if (typeof body.avatarColor === 'string') patch.avatarColor = body.avatarColor;
      if (typeof body.avatarStyle === 'string') patch.avatarStyle = normalizeAvatarStyle(body.avatarStyle);
      const updated = deps.db.updateAgentFields(agentId, patch)!;
      const summary = deps.db.toAgentSummary(updated, false);
      deps.bus.publish('agent-upserted', { activeAgentId: agentId, agent: summary }, { ownerUserId: updated.ownerUserId, agentId });
      sendJson(res, 200, { ok: true, agent: summary });
      return true;
    }

    if (sub === '/tool-permissions') {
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

    if (sub === '/draft') {
      const draftScope = `draft:${auth.user.id}:${agentId}`;
      if (method === 'GET') {
        const draft = deps.db.getJsonScope<{ text?: string; replyTo?: string | null; updatedAtMs?: number }>(
          draftScope,
          { text: '', replyTo: null, updatedAtMs: 0 },
        );
        sendJson(res, 200, {
          ok: true,
          agentId,
          text: draft.text ?? '',
          replyTo: draft.replyTo ?? null,
          updatedAtMs: draft.updatedAtMs ?? 0,
        });
        return true;
      }
      if (method === 'PUT') {
        const body = (await readJson(req, 128 * 1024)) as Record<string, unknown>;
        if (typeof body.text !== 'string') {
          throw badRequest('text must be a string');
        }
        if (Buffer.byteLength(body.text, 'utf8') > 64 * 1024) {
          throw badRequest('draft text exceeds 64 KB');
        }
        if (body.replyTo !== undefined && body.replyTo !== null && typeof body.replyTo !== 'string') {
          throw badRequest('replyTo must be a string or null');
        }
        const replyTo =
          typeof body.replyTo === 'string' && body.replyTo.trim()
            ? body.replyTo.trim().slice(0, 256)
            : null;
        const draft = {
          agentId,
          text: body.text,
          replyTo,
          updatedAtMs: Date.now(),
        };
        deps.db.setJsonScope(draftScope, draft);
        sendJson(res, 200, { ok: true, draft });
        return true;
      }
      if (method === 'DELETE') {
        deps.db.setJsonScope(draftScope, {
          agentId,
          text: '',
          replyTo: null,
          updatedAtMs: Date.now(),
        });
        sendJson(res, 200, { ok: true, agentId });
        return true;
      }
    }

    if (sub === '/voice-nudge' && method === 'POST') {
      if (rec.isGroup) {
        throw badRequest('Voice nudge is only supported for individual bots');
      }
      const body = (await readJson(req, 16 * 1024)) as Record<string, unknown>;
      const rawReason = typeof body.reason === 'string' ? body.reason.trim() : 'nudge';
      if (rawReason.length > 120) {
        throw badRequest('reason must be at most 120 characters');
      }
      const reason = rawReason || 'nudge';
      let label: string | undefined;
      if (body.label !== undefined) {
        if (typeof body.label !== 'string') throw badRequest('label must be a string');
        const trimmedLabel = body.label.trim();
        if (trimmedLabel.length > 120) throw badRequest('label must be at most 120 characters');
        if (trimmedLabel) label = trimmedLabel;
      }
      let callId: string | undefined;
      if (body.callId !== undefined) {
        if (typeof body.callId !== 'string') throw badRequest('callId must be a string');
        const trimmedCallId = body.callId.trim();
        if (trimmedCallId.length > 128) throw badRequest('callId must be at most 128 characters');
        if (trimmedCallId) callId = trimmedCallId;
      }
      deps.bus.publish(
        'voice-call-nudge',
        {
          agentId,
          ...(callId ? { callId } : {}),
          reason,
          ...(label ? { label } : {}),
        },
        { ownerUserId: auth.user.id, agentId },
      );
      sendJson(res, 200, {
        ok: true,
        agentId,
        reason,
        ...(label ? { label } : {}),
        ...(callId ? { callId } : {}),
      });
      return true;
    }

    if (sub === '/proactive-call' && method === 'POST') {
      if (rec.isGroup) {
        throw badRequest('Proactive voice calls are only supported for individual bots');
      }
      const body = (await readJson(req, 16 * 1024)) as Record<string, unknown>;
      const isTest = body.test === true;
      if (!isTest && !resolveEffectiveProactiveCallEnabled(deps.db, agentId, auth.user.id)) {
        throw new HttpError(403, 'Proactive Bot calls are disabled in settings');
      }
      const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : undefined;
      const openingLine =
        typeof body.openingLine === 'string' && body.openingLine.trim()
          ? body.openingLine.trim()
          : undefined;
      const urgent = body.urgent === true;
      const result = deps.voice.initiateIncomingCall({
        agentId,
        userId: auth.user.id,
        reason: reason ?? (isTest ? `${rec.name} 正在向你发起测试通话` : undefined),
        openingLine: openingLine ?? (isTest ? `你好，我是 ${rec.name}，这是一次主动来电测试，有什么我可以帮你的吗？` : undefined),
        urgent,
      });
      if (!result.ok) {
        throw new HttpError(result.status, result.error);
      }
      sendJson(res, 200, { ok: true, call: result.call });
      return true;
    }

    if (sub === '/proactive') {
      if (method === 'GET') {
        const cfg = readProactiveBotRow(deps.db, agentId);
        sendJson(res, 200, {
          ok: true,
          config: cfg ?? {
            agentId,
            enabled: false,
            mode: 'inherit',
            styleOverride: 'auto',
            proactiveCallMode: 'inherit',
            cooldownMinutes: 60,
            quietHours: { mode: 'inherit', enabled: true },
            customHint: '',
            topics: [],
            maxDailyMessages: 5,
          },
        });
        return true;
      }
      if (method === 'PUT' || method === 'PATCH') {
        const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
        const updated = upsertProactiveBotRow(deps.db, agentId, body);
        sendJson(res, 200, { ok: true, agentId, config: updated, updatedAtMs: updated.updatedAtMs });
        return true;
      }
    }

    if (sub === '/proactive/test' && method === 'POST') {
      const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
      const botCfg = readProactiveBotRow(deps.db, agentId, { includeDegradation: false });
      const persona = inferPersonaArchetype(rec, botCfg?.styleOverride !== 'auto' ? botCfg?.styleOverride : undefined);
      const preview =
        (typeof body.promptHint === 'string' && body.promptHint.trim()) ||
        (typeof body.hint === 'string' && body.hint.trim()) ||
        (typeof body.prompt === 'string' && body.prompt.trim()) ||
        `Proactive test from ${rec.name}`;
      const decision: 'sent' | 'silent' | 'superseded' = rec.isRunning ? 'superseded' : 'sent';
      const atMs = Date.now();
      const histKey = `proactive_history:${auth.user.id}`;
      const curHist = deps.db.getJsonScope<Record<string, unknown>[]>(histKey, []);
      curHist.unshift({
        agentId,
        botName: rec.name,
        trigger: 'manual',
        archetype: persona.archetype,
        decision,
        preview,
        manualTest: true,
        atMs,
      });
      deps.db.setJsonScope(histKey, curHist.slice(0, 100));
      if (decision === 'sent') {
        deps.rpc.internalLocalApplicationRpc('rokbot.proactive.trigger', { agentId, promptHint: preview }, auth);
      }
      sendJson(res, 200, { ok: true, agentId, decision, preview, archetype: persona.archetype, atMs });
      return true;
    }
  }

  /* ---------------------- Skills & Revisions ---------------------- */
  const mapSkillRow = (r: Record<string, unknown>) => {
    const id = String(r.id);
    const pend = deps.db.db
      .prepare("SELECT COUNT(*) AS c FROM skill_reviews WHERE skill_id = ? AND status = 'pending'")
      .get(id) as { c: number } | undefined;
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
      pendingReviewCount: Number(pend?.c ?? 0),
      createdAtMs: Number(r.created_at_ms),
      updatedAtMs: Number(r.updated_at_ms),
    };
  };

  if (pathname === '/local/skills' && (method === 'GET' || method === 'POST')) {
    if (method === 'GET') {
      const agentId = url.searchParams.get('agentId');
      if (agentId) deps.auth.assertAgentAccess(auth, agentId);
      const rows = agentId
        ? (deps.db.db.prepare('SELECT * FROM skills WHERE agent_id = ? OR (agent_id IS NULL AND published = 1) ORDER BY updated_at_ms DESC').all(agentId) as Record<string, unknown>[])
        : auth.user.role === 'admin'
          ? (deps.db.db.prepare('SELECT * FROM skills ORDER BY updated_at_ms DESC').all() as Record<string, unknown>[])
          : (deps.db.db
              .prepare(
                `SELECT s.* FROM skills s
                 LEFT JOIN agents a ON a.id = s.agent_id
                 WHERE s.published = 1 OR a.owner_user_id = ?
                 ORDER BY s.updated_at_ms DESC`,
              )
              .all(auth.user.id) as Record<string, unknown>[]);
      sendJson(res, 200, {
        ok: true,
        skills: rows.map(mapSkillRow),
      });
      return true;
    }
    const body = (await readJson(req, 256 * 1024)) as Record<string, unknown>;
    const agentId = typeof body.agentId === 'string' && body.agentId ? body.agentId : null;
    if (agentId) {
      deps.auth.assertAgentAccess(auth, agentId);
    } else if (auth.user.role !== 'admin') {
      throw forbidden('admin role required for global skills');
    }
    const id = uuid();
    const now = Date.now();
    const name = String(body.name ?? 'Skill').trim() || 'Skill';
    const description = String(body.description ?? '');
    const content = String(body.content ?? '');
    const authorType = typeof body.authorType === 'string' ? body.authorType : 'user';
    const turnId = typeof body.turnId === 'string' ? body.turnId : null;
    deps.db.db
      .prepare(
        'INSERT INTO skills (id, agent_id, name, description, content, published_by_user_id, published, version, author_type, turn_id, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, 0, 1, ?, ?, ?, ?)',
      )
      .run(id, agentId, name, description, content, auth.user.id, authorType, turnId, now, now);
    deps.db.db
      .prepare(
        'INSERT INTO skill_revisions (id, skill_id, version, content, summary, author_id, published, created_at_ms) VALUES (?, ?, 1, ?, ?, ?, 0, ?)',
      )
      .run(uuid(), id, content, 'Initial revision', auth.user.id, now);
    sendJson(res, 201, {
      ok: true,
      skill: {
        id,
        agentId,
        name,
        description,
        content,
        published: false,
        version: 1,
        authorType,
        turnId,
        pendingReviewCount: 0,
        createdAtMs: now,
        updatedAtMs: now,
      },
    });
    return true;
  }

  const skillMatch = /^\/local\/skills\/([^/]+)(\/revisions|\/restore)?$/.exec(pathname);
  if (skillMatch) {
    const skillId = decodeURIComponent(skillMatch[1]!);
    const sub = skillMatch[2] ?? '';
    const row = deps.db.db.prepare('SELECT * FROM skills WHERE id = ?').get(skillId) as Record<string, unknown> | undefined;
    if (!row) throw notFound(`skill not found: ${skillId}`);
    if (row.agent_id) {
      deps.auth.assertAgentAccess(auth, String(row.agent_id));
    } else if (method !== 'GET' && auth.user.role !== 'admin') {
      throw forbidden('admin role required to modify global skill');
    } else if (method === 'GET' && !row.published && auth.user.role !== 'admin') {
      throw forbidden('access denied to unpublished global skill');
    }

    if (sub === '/revisions' && method === 'GET') {
      const revs = deps.db.db
        .prepare('SELECT * FROM skill_revisions WHERE skill_id = ? ORDER BY version DESC')
        .all(skillId) as Record<string, unknown>[];
      sendJson(res, 200, {
        ok: true,
        revisions: revs.map((r) => ({
          id: String(r.id),
          skillId: String(r.skill_id),
          version: Number(r.version),
          content: String(r.content),
          summary: String(r.summary),
          authorId: r.author_id ? String(r.author_id) : undefined,
          published: Boolean(r.published),
          createdAtMs: Number(r.created_at_ms),
        })),
      });
      return true;
    }

    if (sub === '/restore' && method === 'POST') {
      const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
      const rev = typeof body.revisionId === 'string'
        ? (deps.db.db.prepare('SELECT * FROM skill_revisions WHERE id = ? AND skill_id = ?').get(body.revisionId, skillId) as Record<string, unknown> | undefined)
        : typeof body.version === 'number'
          ? (deps.db.db.prepare('SELECT * FROM skill_revisions WHERE version = ? AND skill_id = ?').get(body.version, skillId) as Record<string, unknown> | undefined)
          : undefined;
      if (!rev) throw notFound('skill revision not found');
      const now = Date.now();
      const maxVer = (deps.db.db.prepare('SELECT COALESCE(MAX(version), 0) AS m FROM skill_revisions WHERE skill_id = ?').get(skillId) as { m: number }).m;
      const nextContent = String(rev.content);
      deps.db.db.prepare('UPDATE skills SET content = ?, updated_at_ms = ? WHERE id = ?').run(nextContent, now, skillId);
      deps.db.db
        .prepare('INSERT INTO skill_revisions (id, skill_id, version, content, summary, author_id, published, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(uuid(), skillId, maxVer + 1, nextContent, `Restored from v${rev.version}`, auth.user.id, Number(row.published), now);
      sendJson(res, 200, { ok: true, id: skillId, version: maxVer + 1, content: nextContent });
      return true;
    }

    if (!sub && method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        skill: mapSkillRow(row),
      });
      return true;
    }
    if (!sub && (method === 'PUT' || method === 'PATCH')) {
      const body = (await readJson(req, 256 * 1024)) as Record<string, unknown>;
      const maxVer = (deps.db.db.prepare('SELECT COALESCE(MAX(version), 0) AS m FROM skill_revisions WHERE skill_id = ?').get(skillId) as { m: number }).m;
      const currentVer = Number(row.version ?? maxVer ?? 1);
      if (typeof body.expectedVersion === 'number' && body.expectedVersion !== currentVer) {
        throw conflict(`skill version mismatch: expected ${body.expectedVersion}, actual ${currentVer}`);
      }
      const now = Date.now();
      const nextVer = Math.max(maxVer, currentVer) + 1;
      const nextName = typeof body.name === 'string' ? body.name : String(row.name);
      const nextDesc = typeof body.description === 'string' ? body.description : String(row.description);
      const nextContent = typeof body.content === 'string' ? body.content : String(row.content);
      const nextAuthorType = typeof body.authorType === 'string' ? body.authorType : String(row.author_type ?? 'user');
      const nextTurnId = typeof body.turnId === 'string' ? body.turnId : row.turn_id ? String(row.turn_id) : null;
      deps.db.db
        .prepare('UPDATE skills SET name = ?, description = ?, content = ?, version = ?, author_type = ?, turn_id = ?, updated_at_ms = ? WHERE id = ?')
        .run(nextName, nextDesc, nextContent, nextVer, nextAuthorType, nextTurnId, now, skillId);
      deps.db.db
        .prepare('INSERT INTO skill_revisions (id, skill_id, version, content, summary, author_id, published, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(uuid(), skillId, nextVer, nextContent, typeof body.summary === 'string' ? body.summary : `Updated v${nextVer}`, auth.user.id, Number(row.published), now);
      sendJson(res, 200, {
        ok: true,
        id: skillId,
        version: nextVer,
        name: nextName,
        description: nextDesc,
        content: nextContent,
        authorType: nextAuthorType,
        turnId: nextTurnId,
        updatedAtMs: now,
      });
      return true;
    }
    if (!sub && method === 'DELETE') {
      deps.db.db.prepare('DELETE FROM skills WHERE id = ?').run(skillId);
      sendJson(res, 200, { ok: true, id: skillId });
      return true;
    }
  }

  /* ---------------------- Automations CRUD + Run ---------------------- */
  if (pathname === '/local/automations' && (method === 'GET' || method === 'POST')) {
    if (method === 'GET') {
      const agentId = url.searchParams.get('agentId');
      if (agentId) {
        deps.auth.assertAgentAccess(auth, agentId);
        sendJson(res, 200, { ok: true, automations: deps.scheduler.listForAgent(agentId) });
      } else {
        sendJson(res, 200, { ok: true, automations: deps.scheduler.listAll(auth.user.id) });
      }
      return true;
    }
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const agentId = String(body.agentId ?? '');
    deps.auth.assertAgentAccess(auth, agentId);
    const name = String(body.name ?? '').trim() || 'Routine';
    const rawSchedule = body.schedule && typeof body.schedule === 'object' && !Array.isArray(body.schedule)
      ? (body.schedule as Record<string, unknown>)
      : undefined;
    const rawTrigger = typeof body.triggerType === 'string'
      ? body.triggerType
      : typeof rawSchedule?.kind === 'string'
        ? rawSchedule.kind
        : undefined;
    if (rawTrigger !== undefined && rawTrigger !== 'cron' && rawTrigger !== 'webhook' && rawTrigger !== 'event' && rawTrigger !== 'manual') {
      throw badRequest('triggerType must be cron, webhook, event, or manual');
    }
    const triggerType = (rawTrigger ?? 'cron') as 'cron' | 'webhook' | 'event' | 'manual';
    const timeZone = typeof body.timeZone === 'string' ? body.timeZone : typeof rawSchedule?.timeZone === 'string' ? rawSchedule.timeZone : undefined;
    const cron =
      triggerType !== 'cron'
        ? ''
        : String(body.cron ?? rawSchedule?.cron ?? '').trim();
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

  const autoMatch = /^\/local\/automations\/([^/]+)(\/run|\/rerun|\/runs|\/webhook)?$/.exec(pathname);
  if (autoMatch) {
    const autoId = decodeURIComponent(autoMatch[1]!);
    const sub = autoMatch[2] ?? '';
    const row = deps.db.db.prepare('SELECT agent_id FROM automations WHERE id = ?').get(autoId) as { agent_id: string } | undefined;
    if (!row) throw notFound(`automation not found: ${autoId}`);
    deps.auth.assertAgentAccess(auth, row.agent_id);

    if (sub === '/runs' && method === 'GET') {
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
    if ((sub === '/run' || sub === '/rerun') && method === 'POST') {
      await deps.scheduler.triggerNow(row.agent_id, autoId, undefined, sub === '/rerun' ? 'rerun' : 'manual');
      sendJson(res, 200, { ok: true, id: autoId, triggered: true });
      return true;
    }
    if (sub === '/webhook' && method === 'GET') {
      const cred = deps.scheduler.getWebhookCredential(row.agent_id, autoId);
      if (!cred) throw notFound(`webhook not found for automation: ${autoId}`);
      sendJson(res, 200, { ok: true, ...cred });
      return true;
    }
    if (sub === '/webhook' && (method === 'PATCH' || method === 'PUT')) {
      const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
      const updated = deps.scheduler.updateWebhookConfig(row.agent_id, autoId, {
        ...(typeof body.targetUrl === 'string' ? { targetUrl: body.targetUrl } : {}),
        ...(body.headers !== undefined && typeof body.headers === 'object' && body.headers !== null && !Array.isArray(body.headers)
          ? { headers: body.headers as Record<string, string> }
          : {}),
        ...(body.rotateSecret === true ? { rotateSecret: true } : {}),
      });
      if (!updated) throw notFound(`webhook not found for automation: ${autoId}`);
      sendJson(res, 200, { ok: true, ...updated });
      return true;
    }
    if (!sub && (method === 'PUT' || method === 'PATCH')) {
      const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
      const rawSchedule = body.schedule && typeof body.schedule === 'object' && !Array.isArray(body.schedule)
        ? (body.schedule as Record<string, unknown>)
        : undefined;
      const rawTrigger = typeof body.triggerType === 'string'
        ? body.triggerType
        : typeof rawSchedule?.kind === 'string'
          ? rawSchedule.kind
          : undefined;
      if (rawTrigger !== undefined && rawTrigger !== 'cron' && rawTrigger !== 'webhook' && rawTrigger !== 'event' && rawTrigger !== 'manual') {
        throw badRequest('triggerType must be cron, webhook, event, or manual');
      }
      const triggerType = rawTrigger as 'cron' | 'webhook' | 'event' | 'manual' | undefined;
      const timeZone = typeof body.timeZone === 'string' ? body.timeZone : typeof rawSchedule?.timeZone === 'string' ? rawSchedule.timeZone : undefined;
      const cron =
        typeof body.cron === 'string'
          ? body.cron
          : typeof rawSchedule?.cron === 'string'
            ? rawSchedule.cron
            : undefined;
      if ((triggerType === undefined || triggerType === 'cron') && typeof cron === 'string' && cron.trim().length > 0 && !isValidCron(cron)) {
        throw badRequest('invalid cron expression');
      }
      const updated = deps.scheduler.updateAutomation(row.agent_id, autoId, {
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
    if (!sub && method === 'DELETE') {
      deps.scheduler.deleteAutomation(row.agent_id, autoId);
      sendJson(res, 200, { ok: true, id: autoId });
      return true;
    }
  }

  /* ---------------------- Connectors ---------------------- */
  if (pathname === '/local/connectors' || pathname.startsWith('/local/connectors/')) {
    const sub = pathname.slice('/local/connectors'.length);
    const handled = await handleConnectorRoutes(req, res, url, sub, deps.connectors, deps.cuaRelay, {
      oauth: deps.oauth,
      composio: deps.composio,
      bus: deps.bus,
      userId: auth.user.id,
      role: auth.user.role,
      origin,
    });
    if (handled) return true;
  }

  const mobileRpcMatch = /^\/local\/mobile-rpc\/([^/]+)$/.exec(pathname);
  if (mobileRpcMatch && method === 'POST') {
    const body = (await readJson(req, 4 * 1024 * 1024)) as Record<string, unknown>;
    const rpcMethod = decodeURIComponent(mobileRpcMatch[1]!);
    if (rpcMethod === 'ListMarketplaces') {
      const mkt = getPluginEngine(deps.db, { bus: deps.bus }).listMarketplace();
      sendJson(res, 200, { marketplaces: mkt.items, registries: mkt.registries, categories: mkt.categories });
      return true;
    }
    if (rpcMethod === 'GetEffectiveUserPlugins') {
      const plugins = getPluginEngine(deps.db, { bus: deps.bus }).getEffectiveUserPlugins();
      sendJson(res, 200, { plugins });
      return true;
    }
    if (rpcMethod === 'GetAvailableMcpServers') {
      sendJson(res, 200, { servers: deps.connectors.listInstalled() });
      return true;
    }
    if (rpcMethod === 'SetRokBotMcpToolPermissions') {
      const agentId = typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : 'main';
      deps.auth.assertAgentAccess(auth, agentId);
      const permissions = deps.connectors.setBotToolPermissions(
        agentId,
        body as Parameters<ConnectorsManager['setBotToolPermissions']>[1],
      );
      sendJson(res, 200, { ok: true, permissions });
      return true;
    }
    if (rpcMethod === 'GetRokBotMcpToolPermissions') {
      const agentId = typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : 'main';
      deps.auth.assertAgentAccess(auth, agentId);
      const permissions = deps.connectors.getBotToolPermissions(agentId);
      sendJson(res, 200, { ok: true, permissions });
      return true;
    }
    if (rpcMethod === 'ListRokBotLibraryPins') {
      const resData = await deps.rpc.dispatch('listLibraryPins', body, auth, req);
      sendJson(res, 200, resData);
      return true;
    }
    if (rpcMethod === 'SetRokBotLibraryPin') {
      const resData = await deps.rpc.dispatch('setLibraryPin', body, auth, req);
      sendJson(res, 200, resData);
      return true;
    }
    if (rpcMethod === 'GetDocumentPayload') {
      const resData = await deps.rpc.dispatch('getDocumentPayload', body, auth, req);
      sendJson(res, 200, resData);
      return true;
    }
    if (rpcMethod === 'GetCanvasPayload') {
      const canvasId = String(body.canvasId ?? body.id ?? '');
      if (!canvasId) throw badRequest('canvasId required');
      const row = deps.db.db.prepare('SELECT * FROM canvases WHERE id = ?').get(canvasId) as Record<string, unknown> | undefined;
      if (!row) throw notFound('canvas not found');
      deps.auth.assertAgentAccess(auth, String(row.agent_id));
      sendJson(res, 200, { ok: true, canvas: mapCanvasRow(row) });
      return true;
    }
    if (rpcMethod === 'ListRokBotAgentTasks') {
      const resData = await deps.rpc.dispatch('getAgentTasks', body, auth, req);
      sendJson(res, 200, resData);
      return true;
    }
    if (rpcMethod === 'MarkRokBotAgentTaskDone') {
      await deps.rpc.dispatch('markAgentTaskDone', body, auth, req);
      sendJson(res, 200, { ok: true });
      return true;
    }
    if (rpcMethod === 'MarkRokBotAgentTaskRead') {
      await deps.rpc.dispatch('markAgentTaskRead', body, auth, req);
      sendJson(res, 200, { ok: true });
      return true;
    }
    if (rpcMethod === 'RecordRokBotVoiceCall') {
      const resData = await deps.rpc.dispatch('recordVoiceCall', body, auth, req);
      sendJson(res, 200, resData);
      return true;
    }
    if (rpcMethod === 'GetRokBotVoiceCall') {
      const resData = await deps.rpc.dispatch('getVoiceCall', body, auth, req);
      sendJson(res, 200, resData);
      return true;
    }
    if (rpcMethod === 'UploadUserProfilePicture') {
      let dataUrl = '';
      if (typeof body.avatarDataUrl === 'string' && body.avatarDataUrl.trim()) {
        dataUrl = body.avatarDataUrl.trim();
      } else if (typeof body.bytesBase64 === 'string' && body.bytesBase64.trim()) {
        const mime =
          typeof body.mimeType === 'string' && /^image\/(png|jpeg|webp)$/i.test(body.mimeType.trim())
            ? body.mimeType.trim().toLowerCase()
            : 'image/png';
        dataUrl = `data:${mime};base64,${body.bytesBase64.trim().replace(/^data:image\/[^;]+;base64,/i, '')}`;
      } else {
        throw badRequest('avatarDataUrl or bytesBase64 required');
      }
      const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
      if (!m) throw badRequest('invalid image format');
      if (Buffer.from(m[2]!, 'base64').length > 3 * 1024 * 1024) throw new HttpError(413, 'avatar exceeds 3 MiB');
      const updated = deps.db.updateUserProfile(auth.user.id, { avatarDataUrl: dataUrl })!;
      const profile = buildUserProfilePayload(updated);
      deps.bus.publish('profile', profile, { ownerUserId: auth.user.id });
      sendJson(res, 200, { ok: true, profile });
      return true;
    }
    if (rpcMethod === 'DeleteRokBotUserProfilePhoto') {
      const updated = deps.db.updateUserProfile(auth.user.id, { avatarDataUrl: null })!;
      const profile = buildUserProfilePayload(updated);
      deps.bus.publish('profile', profile, { ownerUserId: auth.user.id });
      sendJson(res, 200, { ok: true, profile });
      return true;
    }
    throw notFound(`unknown mobile-rpc method: ${rpcMethod}`);
  }

  if (pathname === '/local/app-intents' && method === 'GET') {
    sendJson(res, 200, {
      ok: true,
      intents: [
        { name: 'ListRokBotAgents', description: 'List accessible bots and status summaries' },
        { name: 'UpdateRokBotAgent', description: 'Update bot title, instructions, or notification flags' },
        { name: 'SendRokBotUserMessage', description: 'Send a prompt message to a bot' },
        { name: 'GetRokBotSendStatus', description: 'Check prompt acceptance status by clientNonce' },
        { name: 'RunRokBotRoutine', description: 'Trigger an automation routine by agentId and automationId' },
        { name: 'StartRokBotVoiceCall', description: 'Return voice call URL & state for a bot' },
      ],
    });
    return true;
  }

  const appIntentMatch = /^\/local\/app-intents\/([^/]+)$/.exec(pathname);
  if (appIntentMatch && method === 'POST') {
    const intentParam = decodeURIComponent(appIntentMatch[1]!);
    const body = (await readJson(req, 128 * 1024)) as Record<string, unknown>;
    const intentMethod = intentParam === 'execute' && typeof body.intent === 'string' ? body.intent : intentParam;
    if (intentMethod === 'ListRokBotAgents') {
      const recs = deps.db.listAgentRecordsForUser(auth.user.id, auth.user.role);
      sendJson(res, 200, { agents: recs.map((r) => deps.db.toAgentSummary(r, true)) });
      return true;
    }
    if (intentMethod === 'UpdateRokBotAgent') {
      const resData = await deps.rpc.dispatch('updateAgent', body, auth, req);
      sendJson(res, 200, resData);
      return true;
    }
    if (intentMethod === 'SendRokBotUserMessage') {
      const resData = await deps.rpc.dispatch('sendPrompt', body, auth, req);
      sendJson(res, 200, resData);
      return true;
    }
    if (intentMethod === 'GetRokBotSendStatus') {
      const resData = await deps.rpc.dispatch('promptAcceptanceStatus', body, auth, req);
      sendJson(res, 200, resData);
      return true;
    }
    if (intentMethod === 'RunRokBotRoutine') {
      const resData = await deps.rpc.dispatch('runAgentAutomationNow', body, auth, req);
      sendJson(res, 200, resData ?? { ok: true });
      return true;
    }
    if (intentMethod === 'StartRokBotVoiceCall') {
      const agentId = String(body.agentId ?? body.id ?? 'main');
      deps.auth.assertAgentAccess(auth, agentId);
      sendJson(res, 200, { ok: true, agentId, wsPath: `/local/voice/realtime?agentId=${encodeURIComponent(agentId)}` });
      return true;
    }
    throw notFound(`unknown app-intent method: ${intentMethod}`);
  }

  if (deps.localExec && pathname.startsWith('/local/exec/')) {
    const handled = await handleLocalExecRoutes(req, res, url, auth, deps.localExec, deps.auth);
    if (handled) return true;
  }

  if (pathname.startsWith('/local/federation/')) {
    const handled = await handleFederationLocalRoutes(req, res, url, auth, deps.db, deps.fetchImpl);
    if (handled) return true;
  }

  if (pathname.startsWith('/local/share/')) {
    const handled = await handleShareRoutes(req, res, url, auth, deps.db, deps.auth);
    if (handled) return true;
  }

  if (deps.oauth && pathname.startsWith('/local/oauth/')) {
    if (pathname === '/local/oauth/start' && method === 'POST') {
      const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
      const connectorId = String(body.connectorId ?? '').trim();
      const authorizeUrl = String(body.authorizeUrl ?? '').trim();
      const clientId = String(body.clientId ?? '').trim();
      const redirectUri = String(body.redirectUri ?? `${origin}/oauth/callback`).trim();
      if (!connectorId || !authorizeUrl || !clientId) {
        throw badRequest('connectorId, authorizeUrl, and clientId are required');
      }
      sendJson(
        res,
        200,
        deps.oauth.startAuthorization({
          userId: auth.user.id,
          connectorId,
          authorizeUrl,
          tokenUrl: typeof body.tokenUrl === 'string' ? body.tokenUrl : undefined,
          clientId,
          redirectUri,
          scopes: Array.isArray(body.scopes) ? body.scopes.map(String) : undefined,
        }),
      );
      return true;
    }
    if (pathname === '/local/oauth/callback' && method === 'POST') {
      const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
      const result = await deps.oauth.completeCallback({
        state: String(body.state ?? ''),
        code: String(body.code ?? ''),
        label: typeof body.label === 'string' ? body.label : undefined,
      });
      sendJson(res, 200, result);
      return true;
    }
    if (pathname === '/local/oauth/refresh' && method === 'POST') {
      const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
      const result = await deps.oauth.refreshAccountToken({
        userId: auth.user.id,
        connectorId: String(body.connectorId ?? ''),
        accountId: String(body.accountId ?? ''),
      });
      sendJson(res, 200, result);
      return true;
    }
  }

  return false;
}

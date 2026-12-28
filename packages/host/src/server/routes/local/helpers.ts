import os from 'node:os';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { NOTIFICATION_SOUND_IDS, type NotificationSound, type TolerantTranscriptEntry } from '@rokbot/protocol';
import type { AuthContext } from '../../../auth/service.js';
import { isUserVoiceHabitCandidate } from '../../../kernel/kernel.js';
import type { FetchLike } from '../../../kernel/providers/types.js';
import type { AgentRecord, HostDatabase } from '../../../storage/db.js';
import { forbidden, HttpError } from '../../../util/http.js';
import { RateLimiter } from '../../../util/rate-limit.js';
import type { LocalDeps } from '../../local-routes.js';

export interface LocalRouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  pathname: string;
  method: string;
  auth: AuthContext;
  deps: LocalDeps;
  origin: string;
}

export const migrateUploadLimiter = new RateLimiter();
export const mediaQuotaLimiter = new RateLimiter();

export function startOfUtcDayMs(nowMs = Date.now()): number {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

export function enforceMemberMediaQuota(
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
export type SynthesizeSpeechAudioFn = (opts: {
  text: string;
  voice?: string;
  speed?: number;
  dataDir?: string;
  fetchImpl?: FetchLike;
}) => Promise<{ buffer: Buffer; contentType: string; isFallback: boolean }>;


export const DEFAULT_SUGGESTIONS_SETTINGS = {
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

export interface SuggestionsCacheEntry {
  expiresAtMs: number;
  aiSuggestions: string[];
}

export const suggestionsMemoryCache = new Map<string, SuggestionsCacheEntry>();
export const passwordFailureTracker = new Map<string, { count: number; resetAtMs: number }>();

export function sanitizeUserVoiceText(raw: string): string {
  const cleaned = raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  if (!isUserVoiceHabitCandidate(cleaned)) return '';
  return cleaned;
}

export function isZhLocale(locale: string): boolean {
  return locale.toLowerCase().startsWith('zh');
}

export function getUserSuggestionsSettings(db: HostDatabase, userId: string): {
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

export function buildSmartSuggestions(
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

export function buildSmartCompletion(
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

export function getUserNotificationSettings(db: HostDatabase, userId: string): {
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

export function buildUserProfilePayload(user: {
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

export function inferPersonaArchetype(ag: AgentRecord, styleOverride?: string): {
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

export function isWithinQuietHours(startStr: string, endStr: string, now = new Date()): boolean {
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


export function normalizeDeletableText(entry: TolerantTranscriptEntry): {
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

export function validateTimeZone(tz: string): boolean {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function mapCanvasRow(r: Record<string, unknown>, origin: string) {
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
}


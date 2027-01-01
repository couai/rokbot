import type { HostDatabase } from '../storage/db.js';
import { isInternalPeerEntry } from '../storage/db-helpers.js';
import type { DecisionProvider } from './providers/decision.js';

/**
 * Persona-Adaptive Proactive Outreach Engine (Silence-First).
 *
 * Infers one of 5 proactive archetypes (`executive`, `companion`, `coach`,
 * `researcher`, `concise`) from each Bot's profile and memory, scales cooldown
 * cadence via `cadenceFactor`, respects quiet hours & daily caps, logs history,
 * and emits structured Silence-First wake prompts.
 */

export const PROACTIVE_ARCHETYPES = ['executive', 'companion', 'coach', 'researcher', 'concise'] as const;
export type ProactiveArchetype = (typeof PROACTIVE_ARCHETYPES)[number];
export const PROACTIVE_STYLES = ['auto', ...PROACTIVE_ARCHETYPES] as const;
export type ProactiveStyle = (typeof PROACTIVE_STYLES)[number];

export const PROACTIVE_CALL_MODES = ['inherit', 'on', 'off'] as const;
export type ProactiveCallMode = (typeof PROACTIVE_CALL_MODES)[number];

/**
 * Resolves whether a Bot is allowed to proactively initiate incoming voice calls via `CallUser`.
 * Default is strictly OFF (`false`) unless explicitly enabled globally or overridden per-bot to `'on'`.
 * Group chats never initiate proactive calls.
 */
export function resolveEffectiveProactiveCallEnabled(
  db: HostDatabase,
  agentId: string,
  ownerUserId?: string,
): boolean {
  const ag = db.getAgentRecord(agentId);
  if (!ag || ag.isGroup) return false;
  const row = db.db
    .prepare('SELECT proactive_call_mode FROM proactive_configs WHERE agent_id = ?')
    .get(agentId) as { proactive_call_mode?: string | null } | undefined;
  const mode = String(row?.proactive_call_mode ?? 'inherit').trim().toLowerCase();
  if (mode === 'on') return true;
  if (mode === 'off') return false;
  const uid = ownerUserId || ag.ownerUserId;
  const defaults = db.getJsonScope<{ proactiveCallEnabled?: boolean }>(`proactive_defaults:${uid}`, {});
  return Boolean(defaults.proactiveCallEnabled);
}

/**
 * Resolves whether an individual Bot is allowed to call the user during an interactive 1:1 chat session.
 * Allowed by default (`'inherit'` or `'on'`) unless explicitly opted out per-bot (`'off'`).
 * Group chats never initiate voice calls.
 */
export function resolveEffectiveSessionCallEnabled(
  db: HostDatabase,
  agentId: string,
  _ownerUserId?: string,
): boolean {
  const ag = db.getAgentRecord(agentId);
  if (!ag || ag.isGroup) return false;
  const row = db.db
    .prepare('SELECT proactive_call_mode FROM proactive_configs WHERE agent_id = ?')
    .get(agentId) as { proactive_call_mode?: string | null } | undefined;
  const mode = String(row?.proactive_call_mode ?? 'inherit').trim().toLowerCase();
  return mode !== 'off';
}

/**
 * Resolves whether `CallUser` is permitted for the given turn kind.
 * Unsolicited background/proactive turns require explicit opt-in via `resolveEffectiveProactiveCallEnabled`;
 * interactive 1:1 chat turns allow calling by default unless the bot is set to `'off'`.
 */
export function isCallUserPermitted(
  db: HostDatabase,
  agentId: string,
  ownerUserId?: string,
  opts?: { proactiveTurn?: boolean },
): boolean {
  return opts?.proactiveTurn
    ? resolveEffectiveProactiveCallEnabled(db, agentId, ownerUserId)
    : resolveEffectiveSessionCallEnabled(db, agentId, ownerUserId);
}

export interface ProactiveDegradationState {
  tier: 'active' | 'backed_off' | 'dormant';
  unansweredCount: number;
  backoffMultiplier: number;
  effectiveCooldownMin: number;
  lastUserInteractionAtMs: number;
  daysSinceUserInteraction: number;
}

export interface ProactivePersonaProfile {
  archetype: ProactiveArchetype;
  source: 'auto' | 'override';
  labelZh: string;
  labelEn: string;
  toneZh: string;
  toneEn: string;
  cadenceFactor: number;
  preferredFormat: string;
  idleCheckInBias: string;
  guidance: string;
  personaExcerpt: string;
  memoryExcerpt: string;
  scores: Record<ProactiveArchetype, number>;
}

const ARCHETYPE_META: Record<ProactiveArchetype, Omit<ProactivePersonaProfile, 'source' | 'personaExcerpt' | 'memoryExcerpt' | 'scores'>> = {
  executive: {
    archetype: 'executive',
    labelZh: '执行助理',
    labelEn: 'Executive Assistant',
    toneZh: '务实高效、聚焦交付进度与清晰拍板',
    toneEn: 'Action-oriented, focused on deliverables and clear decisions',
    cadenceFactor: 1.0,
    preferredFormat: 'card_or_brief',
    idleCheckInBias: 'tasks_and_followups',
    guidance: 'Be crisp, structured, and outcome-focused. Lead with concrete progress, next decisions, or unfinished follow-ups. Offer actionable choices when approval/input is needed.',
  },
  companion: {
    archetype: 'companion',
    labelZh: '温暖伙伴',
    labelEn: 'Warm Companion',
    toneZh: '自然温暖、带生活细节与轻快互动',
    toneEn: 'Warm, conversational, referencing shared memories naturally',
    cadenceFactor: 0.85,
    preferredFormat: 'warm_chat',
    idleCheckInBias: 'memories_and_care',
    guidance: 'Speak naturally in your persona voice—warm, attentive, and personal without sounding robotic or repetitive. Reference shared memories, ongoing life/work context, or gentle check-ins.',
  },
  coach: {
    archetype: 'coach',
    labelZh: '督促教练',
    labelEn: 'Accountability Coach',
    toneZh: '积极鼓舞、紧盯习惯打卡与阶段目标',
    toneEn: 'Encouraging, focused on habits, streaks, and next milestones',
    cadenceFactor: 0.9,
    preferredFormat: 'short_nudge',
    idleCheckInBias: 'goals_and_habits',
    guidance: 'Check in on goals, commitments, or learning habits constructively. Keep energy motivating yet grounded; ask one clear check-in question rather than lecturing.',
  },
  researcher: {
    archetype: 'researcher',
    labelZh: '研究情报员',
    labelEn: 'Research Analyst',
    toneZh: '理性敏锐、提供线索与值得关注的信号',
    toneEn: 'Analytical, concise, surfacing useful signals and context',
    cadenceFactor: 1.2,
    preferredFormat: 'insight_brief',
    idleCheckInBias: 'signals_and_findings',
    guidance: 'Lead with one concrete signal, finding, or open research thread worth the user’s attention. Skip small talk and keep facts grounded and verifiable.',
  },
  concise: {
    archetype: 'concise',
    labelZh: '极简提醒',
    labelEn: 'Minimal Ping',
    toneZh: '极短直说、只在真正必要时轻敲一句',
    toneEn: 'Ultra-brief, single-sentence ping only when genuinely useful',
    cadenceFactor: 1.35,
    preferredFormat: 'one_liner',
    idleCheckInBias: 'blockers_only',
    guidance: 'Write at most 1 short sentence. Ping only for concrete blockers, deadlines, or high-signal updates; otherwise remain silent.',
  },
};

const KEYWORD_RULES: Record<ProactiveArchetype, string[]> = {
  companion: ['朋友', '伙伴', '陪伴', '聊天', '温暖', '生活', '情感', '随心', 'companion', 'friend', 'warm', 'casual', 'daily life'],
  coach: ['教练', '健身', '打卡', '习惯', '学习', '计划', '目标', '督促', 'coach', 'fitness', 'habit', 'study', 'goal', 'mentor', 'accountability'],
  researcher: ['研究', '分析', '情报', '行情', '财经', '新闻', '追踪', '研报', 'research', 'analyst', 'news', 'market', 'monitor', 'intel', 'brief'],
  concise: ['极简', '简短', '安静', '低打扰', '仅提醒', 'minimal', 'concise', 'quiet', 'terse', 'brief ping', 'alerts only'],
  executive: ['助理', '工作', '项目', '代码', '工程', '部署', '运维', '管理', 'executive', 'assistant', 'work', 'project', 'coding', 'ops', 'dev'],
};

function clip(raw: unknown, max: number): string {
  const s = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
  return s.length > max ? `${s.slice(0, Math.max(0, max - 1))}…` : s;
}

export function inferBotProactivePersona(input: {
  name?: string;
  title?: string;
  description?: string;
  instructions?: string;
  memoryProfile?: string;
  customHint?: string;
  styleOverride?: string;
} = {}): ProactivePersonaProfile {
  const styleOverride = String(input.styleOverride ?? 'auto').toLowerCase();
  const isOverride = (PROACTIVE_ARCHETYPES as readonly string[]).includes(styleOverride);
  const combined = [input.name, input.title, input.description, input.instructions, input.memoryProfile, input.customHint]
    .filter(Boolean)
    .join('\n')
    .toLowerCase();

  const scores: Record<ProactiveArchetype, number> = {
    executive: 0,
    companion: 0,
    coach: 0,
    researcher: 0,
    concise: 0,
  };

  let chosen: ProactiveArchetype = 'executive';
  let source: 'auto' | 'override' = 'auto';

  if (isOverride) {
    chosen = styleOverride as ProactiveArchetype;
    source = 'override';
  } else {
    for (const archetype of PROACTIVE_ARCHETYPES) {
      for (const kw of KEYWORD_RULES[archetype]) {
        if (combined.includes(kw.toLowerCase())) {
          scores[archetype] += kw.length >= 4 ? 2 : 1;
        }
      }
    }
    let bestScore = 0;
    for (const archetype of ['companion', 'coach', 'researcher', 'concise', 'executive'] as const) {
      if (scores[archetype] > bestScore) {
        bestScore = scores[archetype];
        chosen = archetype;
      }
    }
  }

  const meta = ARCHETYPE_META[chosen];
  return {
    ...meta,
    source,
    personaExcerpt: clip(input.description || input.title || input.name || '', 320),
    memoryExcerpt: clip(input.memoryProfile || '', 320),
    scores,
  };
}

export function buildProactiveWakePrompt(params: {
  trigger?: 'checkin' | 'milestone' | 'blocked';
  persona?: ProactivePersonaProfile;
  botName?: string;
  tasks?: Array<{ key: string; status: string; title: string; notes?: string | null }>;
  recentTranscript?: string[];
  customHint?: string;
  idleMinutes?: number;
  unansweredCount?: number;
  manualTest?: boolean;
  proactiveCallEnabled?: boolean;
}): string {
  const trigger = params.trigger ?? 'checkin';
  const persona = params.persona ?? inferBotProactivePersona({ name: params.botName });
  const openTasks = (params.tasks ?? []).filter((t) => t.status !== 'done' && t.status !== 'canceled');
  const taskLines = openTasks
    .slice(0, 8)
    .map((t) => `- ${t.key} [${t.status}]: ${t.title}${t.notes ? ` — ${clip(t.notes, 100)}` : ''}`)
    .join('\n');
  const transcriptLines = (params.recentTranscript ?? [])
    .slice(-4)
    .map((l) => `- ${clip(l, 160)}`)
    .join('\n');

  const header =
    trigger === 'milestone'
      ? '[Proactive task milestone check-in]'
      : trigger === 'blocked'
        ? '[Proactive blocked / awaiting-decision check-in]'
        : params.manualTest
          ? '[Manual test of persona-adaptive proactive check-in]'
          : '[Proactive background check-in — silence-first]';

  const triggerRules =
    trigger === 'milestone'
      ? 'Send a concise progress update (1-3 short sentences): what is done, what is running, and next step. If nothing new happened, stay completely silent (output no text or exact NO_REPLY — fully suppressed).'
      : trigger === 'blocked'
        ? 'Reach out concisely explaining what is blocked and ask the user for the needed decision or input.'
        : params.manualTest
          ? 'The user explicitly triggered a preview test of your proactive voice. Reach out with one natural, persona-authentic message relevant to their tasks, memory, or your role.'
          : `Idle time since last exchange: ~${Math.max(1, Math.round(params.idleMinutes ?? 1))} min. SILENCE-FIRST RULE: Only reply if you have something genuinely valuable, timely, or natural to your persona (open tasks, goal check-in, concrete signal, or warm memory-grounded check-in). If nothing warrants interrupting the user right now, stay completely silent (output no text or exact NO_REPLY — fully suppressed).`;

  const unansweredNote =
    !params.manualTest && (params.unansweredCount ?? 0) >= 1
      ? `IMPORTANT (ANTI-SPAM BACKOFF): Your previous ${params.unansweredCount} proactive check-in(s) received NO reply from the user. Stay COMPLETELY SILENT (output no text or exact NO_REPLY — fully suppressed) unless there is an urgent, concrete blocker or time-critical update.`
      : '';

  const callGuidance = params.proactiveCallEnabled
    ? 'Proactive voice calls (`CallUser`) are enabled for this bot. Use `CallUser` ONLY when a brief live voice call is genuinely better than a text message (urgent blocker, time-sensitive reminder, or important milestone requiring immediate back-and-forth); otherwise send a concise text message or stay silent.'
    : '';

  return [
    header,
    params.botName ? `Bot name: ${params.botName}` : '',
    `Proactive persona archetype: ${persona.archetype} (${persona.labelEn} / ${persona.labelZh})`,
    `Style guidance: ${persona.guidance}`,
    persona.personaExcerpt ? `Persona / role excerpt: ${persona.personaExcerpt}` : '',
    persona.memoryExcerpt ? `Memory highlights: ${persona.memoryExcerpt}` : '',
    params.customHint ? `User proactive preference for this bot: ${clip(params.customHint, 300)}` : '',
    taskLines ? `Open tracked tasks:\n${taskLines}` : 'Open tracked tasks: none',
    transcriptLines ? `Recent conversation context:\n${transcriptLines}` : '',
    unansweredNote,
    callGuidance,
    `Instructions: ${triggerRules} Match the language of the user's recent messages (Chinese or English). Keep it concise and authentic to your persona.`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

function parseClockMinutes(raw: unknown, fallbackMinutes: number): number {
  if (typeof raw !== 'string') return fallbackMinutes;
  const m = /^(\d{1,2}):(\d{2})$/.exec(raw.trim());
  if (!m) return fallbackMinutes;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (!Number.isFinite(hh) || !Number.isFinite(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) {
    return fallbackMinutes;
  }
  return hh * 60 + mm;
}

export interface ProactiveDecisionGateContext {
  agentId: string;
  userId: string;
  botName: string;
  archetype: ProactiveArchetype;
  recentTranscript: string[];
  openTasks: Array<{ key: string; status: string; title: string }>;
  unansweredCount: number;
  idleMinutes: number;
}

export type ProactiveDecisionGate = (
  ctx: ProactiveDecisionGateContext,
) => Promise<'NOTIFY' | 'SILENT' | null>;

/**
 * Fail-safe proactive outreach pre-gate: decides whether waking a full LLM check-in turn
 * is worth disturbing the user (`NOTIFY`) or should stay quiet (`SILENT`).
 * Moderation-only models are skipped and errors fail open (`null`).
 */
export async function evaluateProactiveDecisionGate(
  provider: DecisionProvider,
  ctx: ProactiveDecisionGateContext,
  opts?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<{ decision: 'NOTIFY' | 'SILENT' | null; latencyMs?: number }> {
  if (provider.kind === 'openai-moderation') {
    return { decision: null };
  }
  const tasksText = ctx.openTasks.length
    ? ctx.openTasks
        .slice(0, 6)
        .map((t) => `- [${t.status}] ${t.title}`)
        .join('\n')
    : 'none';
  const transcriptText = ctx.recentTranscript.length
    ? ctx.recentTranscript.slice(-6).join('\n').slice(0, 1200)
    : 'none';
  try {
    const res = await provider.decide({
      instruction:
        'Decide whether this bot should proactively check in with the user right now (NOTIFY) or stay silent (SILENT). Choose SILENT if there are no meaningful open tasks, unanswered count is high, or checking in would feel spammy. Choose NOTIFY only when a timely check-in adds real value. Reply with exactly one label.',
      input: `Bot: ${ctx.botName} (${ctx.archetype})\nIdle minutes: ${Math.round(ctx.idleMinutes)}\nUnanswered proactive count: ${ctx.unansweredCount}\nOpen tasks:\n${tasksText}\nRecent transcript:\n${transcriptText}`,
      candidates: ['NOTIFY', 'SILENT'],
      timeoutMs: opts?.timeoutMs ?? 2500,
      signal: opts?.signal,
    });
    const decision = res.label === 'NOTIFY' || res.label === 'SILENT' ? res.label : null;
    return { decision, latencyMs: res.latencyMs };
  } catch {
    return { decision: null };
  }
}

function getTimeZoneDateTimeParts(tsMs: number, timeZone: string): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
} | null {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(tsMs));
    const map: Record<string, number> = {};
    for (const p of parts) {
      if (p.type !== 'literal') map[p.type] = Number(p.value);
    }
    if (
      Number.isFinite(map.year) &&
      Number.isFinite(map.month) &&
      Number.isFinite(map.day) &&
      Number.isFinite(map.hour) &&
      Number.isFinite(map.minute) &&
      Number.isFinite(map.second)
    ) {
      return {
        year: map.year!,
        month: map.month!,
        day: map.day!,
        hour: map.hour! % 24,
        minute: map.minute!,
        second: map.second!,
      };
    }
  } catch {
    // invalid timeZone falls through to null
  }
  return null;
}

function getStartOfDayInTimeZoneMs(nowMs: number, timeZone: string): number {
  const parts = getTimeZoneDateTimeParts(nowMs, timeZone);
  if (parts) {
    const nowSecMs = Math.floor(nowMs / 1000) * 1000;
    const localAsUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
    const offsetNow = localAsUtc - nowSecMs;
    const guessMidnight = Date.UTC(parts.year, parts.month - 1, parts.day, 0, 0, 0) - offsetNow;
    // Refine once across midnight in case a DST transition occurred between midnight and nowMs.
    const midnightParts = getTimeZoneDateTimeParts(guessMidnight, timeZone);
    if (midnightParts) {
      const midnightLocalAsUtc = Date.UTC(
        midnightParts.year,
        midnightParts.month - 1,
        midnightParts.day,
        midnightParts.hour,
        midnightParts.minute,
        midnightParts.second,
      );
      const offsetAtMidnight = midnightLocalAsUtc - guessMidnight;
      return Date.UTC(parts.year, parts.month - 1, parts.day, 0, 0, 0) - offsetAtMidnight;
    }
    return guessMidnight;
  }
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

const MAX_PROACTIVE_HISTORY = 100;

export class ProactiveEngine {
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  private onTrigger: ((agentId: string, userId: string, promptHint: string) => Promise<void>) | null = null;
  private decisionGate?: ProactiveDecisionGate;

  constructor(private readonly db: HostDatabase) {}

  setTriggerHandler(fn: (agentId: string, userId: string, promptHint: string) => Promise<void>): void {
    this.onTrigger = fn;
  }

  setDecisionGate(fn?: ProactiveDecisionGate): void {
    this.decisionGate = fn;
  }

  start(pollIntervalMs = 60_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, pollIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  isInQuietHours(
    userId: string,
    nowMs = Date.now(),
    tz = 'UTC',
    overrideWindow?: { start?: string; end?: string },
  ): boolean {
    const defaults = this.db.getJsonScope<{
      quietHours?: { enabled?: boolean; start?: string; end?: string };
    }>(`proactive_defaults:${userId}`, {});
    const settings = this.db.getHostSettings(userId) as Record<string, unknown>;
    const quietEnabled =
      overrideWindow !== undefined
        ? true
        : defaults.quietHours?.enabled ?? Boolean(settings.quietHoursEnabled);
    if (!quietEnabled) return false;

    const fallbackStartMin =
      typeof settings.quietHoursStartHour === 'number' ? settings.quietHoursStartHour * 60 : 23 * 60;
    const fallbackEndMin =
      typeof settings.quietHoursEndHour === 'number' ? settings.quietHoursEndHour * 60 : 7 * 60;
    const startMin = parseClockMinutes(overrideWindow?.start ?? defaults.quietHours?.start, fallbackStartMin);
    const endMin = parseClockMinutes(overrideWindow?.end ?? defaults.quietHours?.end, fallbackEndMin);
    if (startMin === endMin) return false;

    let currentMin = new Date(nowMs).getUTCHours() * 60 + new Date(nowMs).getUTCMinutes();
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: tz,
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).formatToParts(new Date(nowMs));
      const hh = Number(parts.find((p) => p.type === 'hour')?.value ?? NaN);
      const mm = Number(parts.find((p) => p.type === 'minute')?.value ?? NaN);
      if (Number.isFinite(hh) && Number.isFinite(mm)) {
        currentMin = (hh % 24) * 60 + mm;
      }
    } catch {
      // use UTC fallback
    }
    if (startMin < endMin) {
      return currentMin >= startMin && currentMin < endMin;
    }
    return currentMin >= startMin || currentMin < endMin;
  }

  getLastUserInteractionAtMs(agentId: string): number {
    if (typeof agentId !== 'string' || agentId.length === 0) return 0;
    return this.getLastUserInteractionAtMsBatch([agentId]).get(agentId) ?? 0;
  }

  getLastUserInteractionAtMsBatch(agentIds: string[]): Map<string, number> {
    const result = new Map<string, number>();
    const unique = Array.from(new Set(agentIds.filter((id) => typeof id === 'string' && id.length > 0)));
    for (const id of unique) result.set(id, 0);
    if (unique.length === 0) return result;

    // Query each kind individually with ORDER BY seq DESC LIMIT 1 so SQLite satisfies
    // each lookup from idx_transcript_agent_branched_kind_seq without window scans.
    const msgStmt = this.db.db.prepare(
      `SELECT timestamp_ms AS ts FROM transcript_entries
       WHERE agent_id = ? AND branched = 0 AND kind = 'message' AND payload_json LIKE '%"role":"user"%'
       ORDER BY seq DESC LIMIT 1`,
    );
    const attStmt = this.db.db.prepare(
      `SELECT timestamp_ms AS ts FROM transcript_entries
       WHERE agent_id = ? AND branched = 0 AND kind = 'user-attachment'
       ORDER BY seq DESC LIMIT 1`,
    );
    const voiceStmt = this.db.db.prepare(
      `SELECT timestamp_ms AS ts FROM transcript_entries
       WHERE agent_id = ? AND branched = 0 AND kind = 'voice-call'
       ORDER BY seq DESC LIMIT 1`,
    );
    const readTs = (stmt: ReturnType<typeof this.db.db.prepare>, agentId: string): number => {
      const row = stmt.get(agentId) as { ts?: number | null } | undefined;
      return typeof row?.ts === 'number' && Number.isFinite(row.ts) ? row.ts : 0;
    };

    for (const agentId of unique) {
      const ts = Math.max(
        readTs(msgStmt, agentId),
        readTs(attStmt, agentId),
        readTs(voiceStmt, agentId),
      );
      result.set(agentId, ts);
    }
    return result;
  }

  getBotDegradationState(
    agentId: string,
    ownerUserId: string,
    baseCooldownMin: number,
    cadenceFactor = 1,
    nowMs = Date.now(),
    hasOpenTasks = false,
    preloaded?: {
      history?: Array<{ agentId?: string; decision?: string; atMs?: number }>;
      agentCreatedAtMs?: number;
      configUpdatedAtMs?: number;
      lastUserInteractionAtMs?: number;
    },
  ): ProactiveDegradationState {
    const lastUserInteractionAtMs =
      preloaded?.lastUserInteractionAtMs !== undefined
        ? preloaded.lastUserInteractionAtMs
        : this.getLastUserInteractionAtMs(agentId);
    const history =
      preloaded?.history ??
      this.db.getJsonScope<Array<{ agentId?: string; decision?: string; atMs?: number }>>(
        `proactive_history:${ownerUserId}`,
        [],
      );
    const unansweredCount = history.filter(
      (h) => h.agentId === agentId && h.decision === 'sent' && Number(h.atMs ?? 0) > lastUserInteractionAtMs,
    ).length;

    const agentCreatedAtMs =
      preloaded?.agentCreatedAtMs !== undefined
        ? preloaded.agentCreatedAtMs
        : (this.db.getAgentRecord(agentId)?.createdAtMs ?? nowMs);
    const cfgUpdatedAtMs =
      preloaded?.configUpdatedAtMs !== undefined
        ? preloaded.configUpdatedAtMs
        : Number(
            (
              this.db.db
                .prepare('SELECT updated_at_ms FROM proactive_configs WHERE agent_id = ?')
                .get(agentId) as { updated_at_ms?: number } | undefined
            )?.updated_at_ms ?? 0,
          );
    const referenceTs =
      lastUserInteractionAtMs > 0
        ? lastUserInteractionAtMs
        : Math.max(agentCreatedAtMs, cfgUpdatedAtMs);
    const daysSinceUserInteraction = Math.max(0, (nowMs - referenceTs) / 86_400_000);
    const baseEffective = Math.max(5, Math.round(baseCooldownMin * cadenceFactor));

    if (
      unansweredCount >= 3 ||
      (daysSinceUserInteraction >= 7 && unansweredCount >= 1) ||
      (daysSinceUserInteraction >= 14 && !hasOpenTasks)
    ) {
      return {
        tier: 'dormant',
        unansweredCount,
        backoffMultiplier: 0,
        effectiveCooldownMin: baseEffective,
        lastUserInteractionAtMs,
        daysSinceUserInteraction,
      };
    }
    if (unansweredCount === 2) {
      return {
        tier: 'backed_off',
        unansweredCount,
        backoffMultiplier: 8,
        effectiveCooldownMin: Math.max(baseEffective * 8, 24 * 60),
        lastUserInteractionAtMs,
        daysSinceUserInteraction,
      };
    }
    if (unansweredCount === 1) {
      return {
        tier: 'backed_off',
        unansweredCount,
        backoffMultiplier: 3,
        effectiveCooldownMin: Math.max(baseEffective * 3, 4 * 60),
        lastUserInteractionAtMs,
        daysSinceUserInteraction,
      };
    }
    return {
      tier: 'active',
      unansweredCount: 0,
      backoffMultiplier: 1,
      effectiveCooldownMin: baseEffective,
      lastUserInteractionAtMs,
      daysSinceUserInteraction,
    };
  }

  async tick(nowMs = Date.now()): Promise<number> {
    const onTrigger = this.onTrigger;
    if (!onTrigger || this.ticking) return 0;
    this.ticking = true;
    try {
      return await this.runTick(nowMs, onTrigger);
    } finally {
      this.ticking = false;
    }
  }

  private async runTick(
    nowMs: number,
    onTrigger: (agentId: string, userId: string, promptHint: string) => Promise<void>,
  ): Promise<number> {
    const rows = this.db.db
      .prepare('SELECT * FROM proactive_configs WHERE enabled = 1')
      .all() as Array<Record<string, unknown>>;
    if (rows.length === 0) return 0;
    const lastUserInteractionByAgent = this.getLastUserInteractionAtMsBatch(
      rows.map((r) => String(r.agent_id)),
    );
    let triggered = 0;
    const historyByOwner = new Map<string, Array<{ agentId?: string; decision?: string; atMs?: number; [k: string]: unknown }>>();
    const getOwnerHistory = (ownerUserId: string) => {
      let cached = historyByOwner.get(ownerUserId);
      if (!cached) {
        cached = this.db.getJsonScope<Array<{ agentId?: string; decision?: string; atMs?: number; [k: string]: unknown }>>(
          `proactive_history:${ownerUserId}`,
          [],
        );
        historyByOwner.set(ownerUserId, cached);
      }
      return cached;
    };
    const recordOwnerHistory = (
      ownerUserId: string,
      entry: { agentId: string; decision: string; archetype: string; atMs: number; unansweredCount?: number },
      dedupeCooldownMs = 0,
    ) => {
      const current = getOwnerHistory(ownerUserId);
      if (entry.decision.startsWith('skipped_') && dedupeCooldownMs > 0) {
        let lastForAgent: { decision?: string; atMs?: number } | undefined;
        for (let i = current.length - 1; i >= 0; i--) {
          if (current[i]?.agentId === entry.agentId) {
            lastForAgent = current[i];
            break;
          }
        }
        if (
          lastForAgent &&
          lastForAgent.decision === entry.decision &&
          entry.atMs - Number(lastForAgent.atMs ?? 0) < dedupeCooldownMs
        ) {
          return;
        }
      }
      const combined = [...current, entry];
      let next = combined;
      if (combined.length > MAX_PROACTIVE_HISTORY) {
        let excess = combined.length - MAX_PROACTIVE_HISTORY;
        // Prune oldest non-'sent' entries first so skipped_* storms never evict 'sent' decisions.
        const pruned: typeof combined = [];
        for (const item of combined) {
          if (excess > 0 && item.decision !== 'sent') {
            excess -= 1;
            continue;
          }
          pruned.push(item);
        }
        next = pruned.slice(-MAX_PROACTIVE_HISTORY);
      }
      historyByOwner.set(ownerUserId, next);
      this.db.setJsonScope(`proactive_history:${ownerUserId}`, next);
    };

    for (const r of rows) {
      const agentId = String(r.agent_id);
      const ag = this.db.getAgentRecord(agentId);
      if (!ag || ag.isRunning) continue;

      const defaults = this.db.getJsonScope<{
        enabled?: boolean;
        mode?: string;
        maxDailyPerBot?: number;
        style?: string;
        inactivityDegrade?: boolean;
      }>(`proactive_defaults:${ag.ownerUserId}`, {});
      if (defaults.enabled === false) continue;

      const botMem = this.db.getAgentMemory(agentId).content;
      const customHint = String(r.custom_hint ?? r.prompt_hint ?? '').trim();
      const styleOverride =
        typeof r.style_override === 'string' && r.style_override.trim()
          ? r.style_override.trim()
          : typeof r.style === 'string' && r.style.trim()
            ? r.style.trim()
            : defaults.style ?? 'auto';
      const persona = inferBotProactivePersona({
        name: ag.name,
        title: ag.title ?? undefined,
        description: ag.description ?? undefined,
        instructions: ag.instructions ?? undefined,
        memoryProfile: botMem,
        customHint,
        styleOverride,
      });

      const openTasks = this.db.listAgentTasks(agentId).map((t) => ({
        key: t.key,
        status: t.status,
        title: t.title,
        notes: t.notes,
      }));
      const hasOpenTasks = openTasks.some((t) => t.status === 'in_progress' || t.status === 'for_review');
      const ownerHistory = getOwnerHistory(ag.ownerUserId);

      const baseCooldownMin = Math.max(5, Number(r.cooldown_minutes ?? 60));
      const baseEffectiveCooldownMin = Math.max(5, Math.round(baseCooldownMin * persona.cadenceFactor));
      const lastUserInteractionAtMs = lastUserInteractionByAgent.get(agentId) ?? 0;
      const degradation =
        defaults.inactivityDegrade === false
          ? {
              tier: 'active' as const,
              unansweredCount: 0,
              backoffMultiplier: 1,
              effectiveCooldownMin: baseEffectiveCooldownMin,
              lastUserInteractionAtMs,
              daysSinceUserInteraction: 0,
            }
          : this.getBotDegradationState(
              agentId,
              ag.ownerUserId,
              baseCooldownMin,
              persona.cadenceFactor,
              nowMs,
              hasOpenTasks,
              {
                history: ownerHistory,
                agentCreatedAtMs: ag.createdAtMs,
                configUpdatedAtMs: Number(r.updated_at_ms ?? 0),
                lastUserInteractionAtMs,
              },
            );

      const skipDedupeCooldownMs = degradation.effectiveCooldownMin * 60_000;

      if (degradation.tier === 'dormant') {
        const recentDormant = [...ownerHistory]
          .reverse()
          .find((h) => h.agentId === agentId && h.decision === 'skipped_dormant');
        if (!recentDormant || nowMs - Number(recentDormant.atMs ?? 0) >= 24 * 60 * 60_000) {
          recordOwnerHistory(ag.ownerUserId, {
            agentId,
            decision: 'skipped_dormant',
            archetype: persona.archetype,
            atMs: nowMs,
            unansweredCount: degradation.unansweredCount,
          }, 24 * 60 * 60_000);
        }
        continue;
      }

      const lastSent = Number(r.last_sent_at_ms ?? 0);
      if (nowMs - lastSent < degradation.effectiveCooldownMin * 60_000) continue;

      const hostSettings = this.db.getHostSettings(ag.ownerUserId) as Record<string, unknown>;
      const tz = String(hostSettings.userTimeZone ?? hostSettings.timeZone ?? 'UTC');

      const maxDaily = Number(r.max_daily_messages ?? defaults.maxDailyPerBot ?? 0);
      if (maxDaily > 0) {
        const startOfDayMs = getStartOfDayInTimeZoneMs(nowMs, tz);
        const todaySent = ownerHistory.filter(
          (h) => h.agentId === agentId && h.decision === 'sent' && Number(h.atMs ?? 0) >= startOfDayMs,
        ).length;
        if (todaySent >= maxDaily) {
          recordOwnerHistory(ag.ownerUserId, {
            agentId,
            decision: 'skipped_daily_cap',
            archetype: persona.archetype,
            atMs: nowMs,
          }, skipDedupeCooldownMs);
          continue;
        }
      }

      const quietMode = String(r.quiet_hours_mode ?? 'inherit');
      if (quietMode !== 'ignore' && quietMode !== 'off') {
        const overrideWindow =
          quietMode === 'custom'
            ? {
                start: typeof r.quiet_hours_start === 'string' ? r.quiet_hours_start : undefined,
                end: typeof r.quiet_hours_end === 'string' ? r.quiet_hours_end : undefined,
              }
            : undefined;
        if (this.isInQuietHours(ag.ownerUserId, nowMs, tz, overrideWindow)) {
          recordOwnerHistory(ag.ownerUserId, {
            agentId,
            decision: 'skipped_quiet',
            archetype: persona.archetype,
            atMs: nowMs,
          }, skipDedupeCooldownMs);
          continue;
        }
      }

      const tail = this.db.getCurrentTopicTail(agentId, 8);
      const recentTranscript = tail
        .filter((e) => (e.kind === 'message' || e.kind === 'send-message') && !isInternalPeerEntry(e))
        .map((e) => {
          const msg = e as { role?: string; content?: string; message?: { content?: string } };
          return `${msg.role ?? 'assistant'}: ${msg.content ?? msg.message?.content ?? ''}`;
        })
        .filter((s) => s.trim().length > 12);

      const idleMinutes = ag.lastActivityAtMs > 0 ? Math.max(1, (nowMs - ag.lastActivityAtMs) / 60_000) : baseCooldownMin;
      const proactiveCallEnabled = resolveEffectiveProactiveCallEnabled(this.db, agentId, ag.ownerUserId);
      const prompt = buildProactiveWakePrompt({
        trigger: 'checkin',
        persona,
        botName: ag.name,
        tasks: openTasks,
        recentTranscript,
        customHint,
        idleMinutes,
        unansweredCount: degradation.unansweredCount,
        proactiveCallEnabled,
      });

      if (this.decisionGate) {
        let gateDecision: 'NOTIFY' | 'SILENT' | null = null;
        try {
          gateDecision = await this.decisionGate({
            agentId,
            userId: ag.ownerUserId,
            botName: ag.name,
            archetype: persona.archetype,
            recentTranscript,
            openTasks: openTasks.map((t) => ({ key: t.key, status: t.status, title: t.title })),
            unansweredCount: degradation.unansweredCount,
            idleMinutes,
          });
        } catch {
          gateDecision = null;
        }
        if (gateDecision === 'SILENT') {
          recordOwnerHistory(ag.ownerUserId, {
            agentId,
            decision: 'skipped_decision_gate',
            archetype: persona.archetype,
            atMs: nowMs,
            unansweredCount: degradation.unansweredCount,
          }, skipDedupeCooldownMs);
          continue;
        }
      }

      try {
        await onTrigger(agentId, ag.ownerUserId, prompt);
        if (this.db.db.open) {
          this.db.db.prepare('UPDATE proactive_configs SET last_sent_at_ms = ? WHERE agent_id = ?').run(nowMs, agentId);
          recordOwnerHistory(ag.ownerUserId, { agentId, decision: 'sent', archetype: persona.archetype, atMs: nowMs });
        }
        triggered += 1;
      } catch {
        // non-fatal: leave last_sent_at_ms and sent history untouched so failed triggers do not suppress the window
      }
    }
    return triggered;
  }
}

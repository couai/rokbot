import type {
  AgentSummary,
  WidgetDeckContext,
  WidgetDeckItem,
  WidgetDeckProgress,
  WidgetDeckReasonCode,
  WidgetDeckResponse,
  WidgetDeckStatusKind,
  WidgetDeckTier,
  WidgetDeckTimeBucket,
} from '@rokbot/protocol';
import type { HostDatabase, UserRole } from '../storage/db.js';

export interface BuildWidgetDeckOptions {
  userId: string;
  role: UserRole;
  nowMs?: number;
  timeZone?: string | null;
  context?: string | null;
  limit?: number;
}

const DEFAULT_LIMIT = 6;
const MAX_LIMIT = 12;
const QUICK_JUMP_COUNT = 3;
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const ROUTINE_HORIZON_MS = 30 * 60 * 1000;
const DESKTOP_ACTIVE_WINDOW_MS = 10 * 60 * 1000;

export function normalizeWidgetDeckContext(raw?: string | null): WidgetDeckContext {
  const s = (raw ?? '').trim().toLowerCase();
  if (s === 'audio' || s === 'voice' || s === 'commute') return 'audio';
  if (s === 'work_focus' || s === 'work' || s === 'focus') return 'work_focus';
  return 'default';
}

export function resolveLocalHourAndBucket(
  nowMs: number,
  timeZone?: string | null,
): { hour: number; timeBucket: WidgetDeckTimeBucket } {
  const d = new Date(nowMs);
  let hour = d.getHours();
  if (timeZone && timeZone.trim()) {
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: timeZone.trim(),
        hour: 'numeric',
        hourCycle: 'h23',
      }).formatToParts(d);
      const hrPart = parts.find((p) => p.type === 'hour')?.value;
      const parsed = hrPart !== undefined ? Number(hrPart) : NaN;
      if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 23) {
        hour = parsed;
      }
    } catch {
      // Invalid IANA timezone string: fall back to host local hour.
    }
  }
  const timeBucket: WidgetDeckTimeBucket =
    hour >= 6 && hour < 11
      ? 'morning'
      : hour >= 11 && hour < 19
        ? 'workday'
        : hour >= 19 && hour < 23
          ? 'evening'
          : 'night';
  return { hour, timeBucket };
}

function circularHourDistance(a: number, b: number): number {
  const diff = Math.abs(a - b) % 24;
  return Math.min(diff, 24 - diff);
}

function resolveHourInTimeZone(timestampMs: number, timeZone?: string | null): number {
  const d = new Date(timestampMs);
  if (timeZone && timeZone.trim()) {
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: timeZone.trim(),
        hour: 'numeric',
        hourCycle: 'h23',
      }).formatToParts(d);
      const hr = Number(parts.find((p) => p.type === 'hour')?.value);
      if (Number.isFinite(hr) && hr >= 0 && hr <= 23) return hr;
    } catch {
      // ignore
    }
  }
  return d.getHours();
}

const WIDGET_PROSODY_WORDS =
  'whisper|whispering|soft|softly|gentle|gently|happy|cheerful|excited|laugh|laughing|chuckle|chuckling|giggle|sigh|sighing|sad|angry|calm|serious|nervous|surprised|sarcastic|playful|tired|warm|warmly|pause|break|gasp|sob|yawn|hum|singing';

const WIDGET_VOICE_PREFIX_RE =
  /^\[(?:voice\s*note|voice\s*memo|voice|audio|语音|语音条|语音消息)\]\s*[:：]?\s*/i;

const WIDGET_PROSODY_TAG_RE = new RegExp(
  `\\[[\\u4e00-\\u9fff]{1,6}\\](?!\\()|\\[(?:${WIDGET_PROSODY_WORDS})\\](?!\\()|\\((?:${WIDGET_PROSODY_WORDS})\\)`,
  'gi',
);

export function stripMarkdownForWidgetPreview(raw?: string | null): string {
  if (!raw) return '';
  let text = raw
    .replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, ' ')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)\n]*$/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*>\s+/gm, '')
    .replace(/[*_~]{1,3}([^*_~]+)[*_~]{1,3}/g, '$1')
    .replace(WIDGET_VOICE_PREFIX_RE, '')
    .replace(WIDGET_PROSODY_TAG_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length > 140) {
    text = `${text.slice(0, 139).trimEnd()}…`;
  }
  return text;
}

const GENERIC_WIDGET_PROGRESS_RE =
  /^(?:working|idle|处理中|进行中|推进中|任务进行中|实时执行|live step|运行脚本|running script|执行命令|running command|在远程电脑运行脚本|执行操作|running action|目标轮次\s*\d+\s*\/\s*\d+|goal round\s*\d+\s*\/\s*\d+|第\s*\d+\s*[轮步].*|step\s*#?\d+)$/i;

function cleanWidgetProgressText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw
    .replace(/^(?:第\s*\d+\s*[轮步]|step\s*#?\d+|round\s*\d+(?:\s*\/\s*\d+)?)\s*(?:[·•:：\-]\s*)/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!trimmed || GENERIC_WIDGET_PROGRESS_RE.test(trimmed)) return '';
  return trimmed;
}

function extractProgress(summary: AgentSummary): WidgetDeckProgress | null {
  const raw = summary.activeProgress;
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const rawDone = Number(obj.done ?? obj.completedCount ?? 0);
  const rawTotal = Number(obj.total ?? obj.totalCount ?? 0);
  const rawOpen = obj.open !== undefined ? Number(obj.open) : undefined;
  const hasGenuineRatio =
    Number.isFinite(rawTotal) &&
    rawTotal > 0 &&
    Number.isFinite(rawDone) &&
    Math.max(0, Math.floor(rawDone)) < Math.floor(rawTotal) &&
    (rawOpen === undefined || !Number.isFinite(rawOpen) || rawOpen > 0);
  const done = hasGenuineRatio ? Math.max(0, Math.floor(rawDone)) : 0;
  const total = hasGenuineRatio ? Math.floor(rawTotal) : 0;
  const runningWorkers = Number(obj.runningWorkers ?? 0);
  const runningJobs = Number(obj.runningJobs ?? 0);
  const goalRound = typeof obj.goalRound === 'number' && Number.isFinite(obj.goalRound) ? Math.max(0, Math.floor(obj.goalRound)) : undefined;
  const goalMaxRounds = typeof obj.goalMaxRounds === 'number' && Number.isFinite(obj.goalMaxRounds) ? Math.max(0, Math.floor(obj.goalMaxRounds)) : undefined;
  const liveStepObj = obj.liveStep && typeof obj.liveStep === 'object' ? (obj.liveStep as Record<string, unknown>) : null;
  const startedAtMs =
    liveStepObj && typeof liveStepObj.startedAtMs === 'number' && Number.isFinite(liveStepObj.startedAtMs)
      ? Math.max(0, Math.floor(liveStepObj.startedAtMs))
      : undefined;
  const rawKind = typeof obj.kind === 'string' ? obj.kind : undefined;
  const kind =
    rawKind === 'needs_you' ||
    rawKind === 'goal' ||
    rawKind === 'plan' ||
    rawKind === 'workers' ||
    rawKind === 'live_step' ||
    rawKind === 'tasks' ||
    rawKind === 'idle'
      ? rawKind
      : undefined;
  const rawLane = typeof obj.lane === 'string' ? obj.lane : undefined;
  const lane = rawLane === 'main' || rawLane === 'worker' || rawLane === 'hybrid' ? rawLane : undefined;
  const workerModel =
    typeof obj.workerModel === 'string' && obj.workerModel.trim() ? obj.workerModel.trim() : undefined;
  const planStatus =
    typeof obj.planStatus === 'string' && obj.planStatus.trim() ? obj.planStatus.trim() : undefined;
  const workersPreview = Array.isArray(obj.workersPreview)
    ? (obj.workersPreview as Array<Record<string, unknown>>)
    : [];
  const primaryTitle =
    cleanWidgetProgressText(obj.goalObjective) ||
    cleanWidgetProgressText(obj.planTitle) ||
    cleanWidgetProgressText(obj.title) ||
    cleanWidgetProgressText(workersPreview[0]?.title);
  const primaryAction =
    cleanWidgetProgressText(obj.currentStep) ||
    cleanWidgetProgressText(obj.step) ||
    cleanWidgetProgressText(workersPreview[0]?.activity) ||
    cleanWidgetProgressText(obj.summary);
  const currentStep =
    primaryTitle && primaryAction && primaryTitle !== primaryAction
      ? `${primaryTitle} · ${primaryAction}`.slice(0, 72)
      : primaryTitle || primaryAction || null;
  const hasRichSignal =
    runningWorkers > 0 ||
    runningJobs > 0 ||
    Boolean(planStatus) ||
    Boolean(goalMaxRounds && goalMaxRounds > 0) ||
    Boolean(kind && kind !== 'idle');
  if (!Number.isFinite(rawTotal) || (total <= 0 && !currentStep && !hasRichSignal)) {
    return null;
  }
  return {
    done,
    total,
    currentStep,
    ...(kind ? { kind } : {}),
    ...(lane ? { lane } : {}),
    ...(Number.isFinite(runningWorkers) && runningWorkers > 0 ? { runningWorkers: Math.floor(runningWorkers) } : {}),
    ...(Number.isFinite(runningJobs) && runningJobs > 0 ? { runningJobs: Math.floor(runningJobs) } : {}),
    ...(workerModel ? { workerModel } : {}),
    ...(startedAtMs !== undefined ? { startedAtMs } : {}),
    ...(planStatus ? { planStatus } : {}),
    ...(goalRound !== undefined ? { goalRound } : {}),
    ...(goalMaxRounds !== undefined ? { goalMaxRounds } : {}),
  };
}

type PersonaKind = 'executive' | 'researcher' | 'coach' | 'companion' | 'concise';

function inferLightweightPersona(summary: AgentSummary, styleOverride?: string | null): PersonaKind {
  const ov = (styleOverride ?? '').trim().toLowerCase();
  if (ov === 'executive' || ov === 'researcher' || ov === 'coach' || ov === 'companion' || ov === 'concise') {
    return ov;
  }
  const haystack = `${summary.name} ${summary.title ?? ''} ${summary.description ?? ''}`.toLowerCase();
  if (/(code|coding|dev|engineer|ops|devops|terminal|git|bug|代码|编程|开发|运维|电脑|工位|助理|exec|work|工作)/.test(haystack)) {
    return 'executive';
  }
  if (/(research|news|brief|digest|scout|monitor|intel|早报|简报|资讯|研究|调研|监控|情报)/.test(haystack)) {
    return 'researcher';
  }
  if (/(coach|english|study|learn|fitness|habit|speaking|口语|英语|学习|打卡|教练|健身)/.test(haystack)) {
    return 'coach';
  }
  if (/(companion|friend|chat|diary|life|mood|陪伴|聊天|生活|树洞|日记|晚安)/.test(haystack)) {
    return 'companion';
  }
  return 'concise';
}

function isWorkFocusedBot(summary: AgentSummary, persona: PersonaKind, hasActiveBox: boolean): boolean {
  if (hasActiveBox) return true;
  if (persona === 'executive' || persona === 'researcher') return true;
  const haystack = `${summary.name} ${summary.title ?? ''} ${summary.description ?? ''}`.toLowerCase();
  return /(code|coding|dev|git|box|server|work|代码|编程|开发|工作|云电脑)/.test(haystack);
}

function buildDeepLink(agentId: string, reasonCode: WidgetDeckReasonCode, voice = false): string {
  const encodedId = encodeURIComponent(agentId);
  if (voice) {
    return `rokbot-local://agent/${encodedId}?voice=1&from=widget&reason=${encodeURIComponent(reasonCode)}`;
  }
  return `rokbot-local://agent/${encodedId}?from=widget&reason=${encodeURIComponent(reasonCode)}`;
}

export function buildWidgetDeck(db: HostDatabase, opts: BuildWidgetDeckOptions): WidgetDeckResponse {
  const nowMs = opts.nowMs ?? Date.now();
  const limit = Math.max(1, Math.min(MAX_LIMIT, Math.floor(opts.limit ?? DEFAULT_LIMIT)));
  const context = normalizeWidgetDeckContext(opts.context);
  const hostSettings = db.getHostSettings(opts.userId);
  const effectiveTimeZone =
    (opts.timeZone && opts.timeZone.trim()) || hostSettings.userTimeZone || undefined;
  const { hour: currentHour, timeBucket } = resolveLocalHourAndBucket(nowMs, effectiveTimeZone);

  const rawRecords = db.listAgentRecordsForUser(opts.userId, opts.role);
  const summaries = rawRecords
    .map((rec) => db.toAgentSummary(rec, true))
    .filter((agent) => !agent.isHiddenFromSidebar);

  if (summaries.length === 0) {
    return {
      ok: true,
      v: 1,
      generatedAtMs: nowMs,
      suggestedRefreshSec: 1800,
      context,
      timeBucket,
      desktopActive: false,
      counts: { total: 0, attention: 0, running: 0, unread: 0 },
      hero: null,
      quickJump: [],
      items: [],
    };
  }

  const agentIds = summaries.map((a) => a.id);
  const agentIdSet = new Set(agentIds);
  const pinOrder = new Map<string, number>();
  (hostSettings.pinnedAgentIds ?? []).forEach((id, idx) => {
    if (!pinOrder.has(id)) pinOrder.set(id, idx);
  });

  // 1. Time-of-day habit + 7-day activity from transcript_entries (user turns)
  const sameHourHits = new Map<string, number>();
  const recent7dHits = new Map<string, number>();
  try {
    const cutoff30d = nowMs - THIRTY_DAYS_MS;
    const cutoff7d = nowMs - SEVEN_DAYS_MS;
    const rows = db.db
      .prepare(
        `SELECT agent_id, timestamp_ms, kind, payload_json
         FROM transcript_entries
         WHERE branched = 0
           AND timestamp_ms >= ?
           AND kind IN ('message', 'user-attachment')
         ORDER BY timestamp_ms DESC
         LIMIT 2000`,
      )
      .all(cutoff30d) as Array<{
      agent_id: string;
      timestamp_ms: number;
      kind: string;
      payload_json: string;
    }>;

    for (const row of rows) {
      if (!agentIdSet.has(row.agent_id)) continue;
      if (row.kind === 'message') {
        if (!row.payload_json.includes('"role":"user"') && !row.payload_json.includes('"role": "user"')) {
          continue;
        }
      }
      if (row.timestamp_ms >= cutoff7d) {
        recent7dHits.set(row.agent_id, (recent7dHits.get(row.agent_id) ?? 0) + 1);
      }
      const entryHour = resolveHourInTimeZone(row.timestamp_ms, effectiveTimeZone);
      if (circularHourDistance(entryHour, currentHour) <= 1.5) {
        sameHourHits.set(row.agent_id, (sameHourHits.get(row.agent_id) ?? 0) + 1);
      }
    }
  } catch {
    // Graceful fallback if table unavailable in minimal test DB
  }

  // 2. Voice call affinity (last 30 days)
  const voiceCallsByAgent = new Map<string, number>();
  try {
    const cutoff30d = nowMs - THIRTY_DAYS_MS;
    const rows = db.db
      .prepare(
        `SELECT agent_id, COUNT(*) AS cnt
         FROM voice_calls
         WHERE user_id = ? AND started_at_ms >= ?
         GROUP BY agent_id`,
      )
      .all(opts.userId, cutoff30d) as Array<{ agent_id: string; cnt: number }>;
    for (const row of rows) {
      if (agentIdSet.has(row.agent_id)) {
        voiceCallsByAgent.set(row.agent_id, Number(row.cnt) || 0);
      }
    }
  } catch {
    // ignore
  }

  // 3. Desktop online status & active boxes
  let desktopActive = false;
  try {
    const desktopCutoff = nowMs - DESKTOP_ACTIVE_WINDOW_MS;
    const row = db.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM registered_computers
         WHERE connected = 1
           AND last_seen_at_ms >= ?
           AND (user_id IS NULL OR user_id = ?)`,
      )
      .get(desktopCutoff, opts.userId) as { cnt: number } | undefined;
    desktopActive = (row?.cnt ?? 0) > 0;
  } catch {
    // ignore
  }

  const activeBoxAgents = new Set<string>();
  const handoffBoxAgents = new Set<string>();
  try {
    const rows = db.db
      .prepare(`SELECT agent_id, state, handoff_json FROM boxes WHERE agent_id IS NOT NULL`)
      .all() as Array<{ agent_id: string; state: string; handoff_json: string | null }>;
    for (const row of rows) {
      if (!agentIdSet.has(row.agent_id)) continue;
      if (row.state === 'running' || row.state === 'starting') {
        activeBoxAgents.add(row.agent_id);
      }
      if (row.handoff_json && row.handoff_json.trim() && row.handoff_json !== 'null') {
        handoffBoxAgents.add(row.agent_id);
      }
    }
  } catch {
    // ignore
  }

  // 4. Upcoming automations (next 30 minutes)
  const upcomingRoutineByAgent = new Map<string, { name: string; nextRunAtMs: number }>();
  try {
    const horizon = nowMs + ROUTINE_HORIZON_MS;
    const rows = db.db
      .prepare(
        `SELECT agent_id, name, next_run_at_ms
         FROM automations
         WHERE enabled = 1
           AND next_run_at_ms IS NOT NULL
           AND next_run_at_ms >= ?
           AND next_run_at_ms <= ?
         ORDER BY next_run_at_ms ASC`,
      )
      .all(nowMs, horizon) as Array<{ agent_id: string; name: string; next_run_at_ms: number }>;
    for (const row of rows) {
      if (agentIdSet.has(row.agent_id) && !upcomingRoutineByAgent.has(row.agent_id)) {
        upcomingRoutineByAgent.set(row.agent_id, { name: row.name, nextRunAtMs: row.next_run_at_ms });
      }
    }
  } catch {
    // ignore
  }

  // 5. Proactive persona style overrides
  const styleOverrides = new Map<string, string>();
  try {
    const rows = db.db
      .prepare(`SELECT agent_id, style_override FROM proactive_configs`)
      .all() as Array<{ agent_id: string; style_override: string }>;
    for (const row of rows) {
      if (agentIdSet.has(row.agent_id) && row.style_override) {
        styleOverrides.set(row.agent_id, row.style_override);
      }
    }
  } catch {
    // ignore
  }

  let attentionCount = 0;
  let runningCount = 0;
  let unreadCountTotal = 0;

  const scoredItems: WidgetDeckItem[] = summaries.map((agent) => {
    const progress = extractProgress(agent);
    const apObj =
      agent.activeProgress && typeof agent.activeProgress === 'object'
        ? (agent.activeProgress as Record<string, unknown>)
        : null;
    const planStatus = typeof apObj?.planStatus === 'string' ? apObj.planStatus : undefined;
    const goalStatus = typeof apObj?.goalStatus === 'string' ? apObj.goalStatus : undefined;
    const pendingApprovals = Number(apObj?.pendingApprovals ?? 0);
    const runningWorkersCount = Math.max(0, Number(apObj?.runningWorkers ?? 0));
    const runningJobsCount = Math.max(0, Number(apObj?.runningJobs ?? 0));
    const activeBgCount = runningWorkersCount + runningJobsCount;

    const isPlanAwaitingApproval = planStatus === 'awaiting_approval';
    const isGoalBlocked = goalStatus === 'blocked';
    const isPendingAction = agent.pendingAction != null || pendingApprovals > 0 || isPlanAwaitingApproval || isGoalBlocked;
    const isHandoff = agent.awaitingUserResponse != null || handoffBoxAgents.has(agent.id);
    const isPending = isPendingAction || isHandoff;
    const isRunning = Boolean(
      agent.isRunning ||
        agent.isComposingMessage ||
        activeBgCount > 0 ||
        goalStatus === 'active',
    );
    const lastMessageAt = agent.lastMessageAt ?? 0;
    const botSpokeLast =
      agent.lastMessageAuthorId !== 'user' && agent.lastMessagePreviewSource !== 'user';
    const isUnread =
      !isPending &&
      !isRunning &&
      (Boolean(agent.hasUnread) ||
        (agent.unreadCount ?? 0) > 0 ||
        (lastMessageAt > (agent.lastViewedAt ?? 0) && botSpokeLast && lastMessageAt > 0));

    if (isPending) attentionCount += 1;
    else if (isRunning) runningCount += 1;
    else if (isUnread) unreadCountTotal += 1;

    const persona = inferLightweightPersona(agent, styleOverrides.get(agent.id));
    const hasActiveBox = activeBoxAgents.has(agent.id);
    const workFocused = isWorkFocusedBot(agent, persona, hasActiveBox);

    const lastActivityAtMs = Math.max(
      agent.lastMessageAt ?? 0,
      agent.lastActivityAt ?? 0,
      agent.updatedAtMs ?? 0,
    );
    const ageHours = Math.max(0, (nowMs - lastActivityAtMs) / (60 * 60 * 1000));
    const recencyBonus = lastActivityAtMs > 0 ? Math.max(0, 40 - Math.min(40, ageHours * 0.6)) : 0;
    const pinIdx = pinOrder.get(agent.id);
    const pinBonus = pinIdx !== undefined ? Math.max(10, 35 - pinIdx * 4) : 0;

    const hourHits = sameHourHits.get(agent.id) ?? 0;
    const weekHits = recent7dHits.get(agent.id) ?? 0;
    const voiceCount = voiceCallsByAgent.get(agent.id) ?? 0;
    const upcomingRoutine = upcomingRoutineByAgent.get(agent.id);

    let tier: WidgetDeckTier;
    let statusKind: WidgetDeckStatusKind;
    let reasonCode: WidgetDeckReasonCode;
    let reasonLabelZh: string;
    let reasonLabelEn: string;
    let score: number;
    let relevanceScore: number;

    if (isPending) {
      tier = 'attention';
      statusKind = 'pending';
      if (isPlanAwaitingApproval) {
        reasonCode = 'pending_approval';
        reasonLabelZh = '计划待确认';
        reasonLabelEn = 'Review plan';
      } else if (isGoalBlocked) {
        reasonCode = 'pending_question';
        reasonLabelZh = '目标受阻';
        reasonLabelEn = 'Goal blocked';
      } else if (agent.pendingAction?.kind === 'approval' || pendingApprovals > 0) {
        reasonCode = 'pending_approval';
        reasonLabelZh = '待确认';
        reasonLabelEn = 'Needs approval';
      } else if (isHandoff) {
        reasonCode = 'box_handoff';
        reasonLabelZh = '待接管';
        reasonLabelEn = 'Needs takeover';
      } else {
        reasonCode = 'pending_question';
        reasonLabelZh = '等你回复';
        reasonLabelEn = 'Waiting for you';
      }
      score = 1000 + recencyBonus + pinBonus;
      relevanceScore = 100;
    } else if (isRunning) {
      tier = 'running';
      statusKind = 'running';
      reasonCode = 'running';
      if (activeBgCount > 0 && !agent.isRunning) {
        reasonLabelZh = `后台 ${activeBgCount} · 主聊可用`;
        reasonLabelEn = `${activeBgCount} bg · Chat ready`;
      } else if (activeBgCount > 0) {
        reasonLabelZh = `处理中 · +${activeBgCount}`;
        reasonLabelEn = `Working +${activeBgCount}`;
      } else if (progress?.goalMaxRounds && progress.goalMaxRounds > 0) {
        reasonLabelZh = '推进目标';
        reasonLabelEn = 'Working on goal';
      } else if (progress && progress.total > 0 && progress.done < progress.total) {
        reasonLabelZh = `进行中 ${progress.done}/${progress.total}`;
        reasonLabelEn = `Running ${progress.done}/${progress.total}`;
      } else {
        reasonLabelZh = '处理中';
        reasonLabelEn = 'Working';
      }
      const progressBonus = progress && (progress.total > 0 || activeBgCount > 0 || progress.goalMaxRounds) ? 25 : 0;
      score = 750 + progressBonus + recencyBonus + pinBonus;
      relevanceScore = 85;
    } else if (isUnread) {
      tier = 'unread';
      statusKind = 'unread';
      reasonCode = 'unread';
      const cnt = Math.max(1, agent.unreadCount ?? 0);
      reasonLabelZh = cnt > 1 ? `${cnt} 条未读` : '未读';
      reasonLabelEn = cnt > 1 ? `${cnt} unread` : 'Unread';
      score = 550 + Math.min(40, cnt * 8) + recencyBonus + pinBonus;
      relevanceScore = 72;
    } else {
      statusKind = 'idle';
      // P2 Scene recognition vs P3 Frequent fallback
      let sceneScore = 0;
      let chosenReason: WidgetDeckReasonCode | null = null;
      let labelZh = '常用';
      let labelEn = 'Frequent';

      if (upcomingRoutine) {
        sceneScore += 130;
        chosenReason = 'routine_soon';
        labelZh = '即将运行';
        labelEn = 'Up next';
      }

      if (context === 'audio' && !agent.isGroup) {
        if (voiceCount > 0) {
          sceneScore += 135 + Math.min(105, voiceCount * 35);
          chosenReason = 'audio_voice';
          labelZh = '语音常用';
          labelEn = 'Voice ready';
        } else if (persona === 'companion' || persona === 'coach') {
          sceneScore += 55;
          if (!chosenReason) {
            chosenReason = 'audio_voice';
            labelZh = '语音推荐';
            labelEn = 'Voice ready';
          }
        }
      } else if (context === 'work_focus') {
        if (workFocused) {
          sceneScore += 110;
          if (!chosenReason) {
            chosenReason = 'desktop_work';
            labelZh = '工作专注';
            labelEn = 'Work focus';
          }
        } else if (persona === 'companion') {
          sceneScore -= 60;
        }
      }

      if (desktopActive && workFocused) {
        sceneScore += 75;
        if (!chosenReason) {
          chosenReason = 'desktop_work';
          labelZh = '工位常用';
          labelEn = 'At desk';
        }
      }

      if (hourHits >= 2) {
        sceneScore += Math.min(110, 45 + hourHits * 15);
        if (!chosenReason) {
          chosenReason = 'time_habit';
          labelZh =
            timeBucket === 'morning'
              ? '早间常用'
              : timeBucket === 'workday'
                ? '此时常用'
                : timeBucket === 'evening'
                  ? '晚间常用'
                  : '夜间常用';
          labelEn =
            timeBucket === 'morning'
              ? 'Morning pick'
              : timeBucket === 'workday'
                ? 'Usually now'
                : timeBucket === 'evening'
                  ? 'Evening pick'
                  : 'Late night';
        }
      } else {
        // Cold-start persona alignment by timeBucket
        const personaMatchesBucket =
          (timeBucket === 'morning' && (persona === 'researcher' || persona === 'executive' || persona === 'coach')) ||
          (timeBucket === 'workday' && (persona === 'executive' || persona === 'researcher')) ||
          ((timeBucket === 'evening' || timeBucket === 'night') && (persona === 'companion' || persona === 'coach'));
        if (personaMatchesBucket) {
          sceneScore += 40;
          if (!chosenReason) {
            chosenReason = 'persona_slot';
            labelZh =
              timeBucket === 'morning'
                ? '早间推荐'
                : timeBucket === 'workday'
                  ? '工作推荐'
                  : '晚间推荐';
            labelEn =
              timeBucket === 'morning'
                ? 'Morning'
                : timeBucket === 'workday'
                  ? 'Workday'
                  : 'Evening';
          }
        }
      }

      if (chosenReason && sceneScore >= 40) {
        tier = 'scene';
        reasonCode = chosenReason;
        reasonLabelZh = labelZh;
        reasonLabelEn = labelEn;
        score = 260 + sceneScore + Math.min(50, weekHits * 5) + recencyBonus + pinBonus;
        relevanceScore = 45;
      } else {
        tier = 'frequent';
        reasonCode = pinIdx !== undefined ? 'pinned' : 'recent';
        reasonLabelZh = pinIdx !== undefined ? '置顶' : '常用';
        reasonLabelEn = pinIdx !== undefined ? 'Pinned' : 'Recent';
        score = 80 + Math.min(60, weekHits * 6) + recencyBonus + pinBonus;
        relevanceScore = 25;
      }
    }

    const rawPreview =
      ((isRunning || isPending) && progress?.currentStep) ||
      (upcomingRoutine && !isPending && !isRunning && !isUnread ? `即将运行：${upcomingRoutine.name}` : null) ||
      stripMarkdownForWidgetPreview(agent.lastMessagePreview) ||
      (agent.title?.trim() ? agent.title.trim() : '');

    const preview =
      rawPreview ||
      (isRunning
        ? '正在处理中…'
        : isPending
          ? '等待你的确认'
          : '点按开始对话');

    const voiceEnabled = !agent.isGroup;

    return {
      agentId: agent.id,
      name: agent.name?.trim() || agent.id,
      title: agent.title?.trim() || '',
      isGroup: Boolean(agent.isGroup),
      avatarShape: agent.avatarShape?.trim() || 'blob',
      avatarColor: agent.avatarColor?.trim() || 'blue',
      avatarUrl: agent.avatarUrl ?? null,
      tier,
      statusKind,
      reasonCode,
      reasonLabelZh,
      reasonLabelEn,
      preview,
      score: Math.round(score * 10) / 10,
      relevanceScore,
      progress,
      unreadCount: Math.max(0, agent.unreadCount ?? 0),
      lastActivityAtMs,
      voiceEnabled,
      deepLink: buildDeepLink(agent.id, reasonCode, false),
      voiceDeepLink: voiceEnabled ? buildDeepLink(agent.id, reasonCode, true) : null,
    };
  });

  scoredItems.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.lastActivityAtMs !== a.lastActivityAtMs) return b.lastActivityAtMs - a.lastActivityAtMs;
    return a.agentId.localeCompare(b.agentId);
  });

  const items = scoredItems.slice(0, limit);
  const hero = items[0] ?? null;
  const quickJump = items.slice(1, 1 + QUICK_JUMP_COUNT);

  const suggestedRefreshSec =
    attentionCount > 0 || runningCount > 0 ? 180 : unreadCountTotal > 0 ? 300 : 1200;

  return {
    ok: true,
    v: 1,
    generatedAtMs: nowMs,
    suggestedRefreshSec,
    context,
    timeBucket,
    desktopActive,
    counts: {
      total: summaries.length,
      attention: attentionCount,
      running: runningCount,
      unread: unreadCountTotal,
    },
    hero,
    quickJump,
    items,
  };
}

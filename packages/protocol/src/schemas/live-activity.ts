import { z } from 'zod';

export const LiveActivityKindSchema = z.enum(['voice_call', 'agent_run', 'approval']);
export type LiveActivityKind = z.infer<typeof LiveActivityKindSchema>;

export const LiveActivityPhaseSchema = z.enum([
  'listening',
  'speaking',
  'muted',
  'reconnecting',
  'thinking',
  'tool',
  'subagents',
  'waiting_approval',
  'done',
  'error',
]);
export type LiveActivityPhase = z.infer<typeof LiveActivityPhaseSchema>;

export const LiveActivityProgressSchema = z.object({
  done: z.number().int().min(0),
  total: z.number().int().min(0),
  percent: z.number().min(0).max(100).optional(),
});
export type LiveActivityProgress = z.infer<typeof LiveActivityProgressSchema>;

export const LiveActivityApprovalSchema = z.object({
  entryId: z.string().min(1),
  toolName: z.string().min(1),
  summary: z.string(),
});
export type LiveActivityApproval = z.infer<typeof LiveActivityApprovalSchema>;

export const LiveActivitySnapshotSchema = z.object({
  activityId: z.string().min(1),
  kind: LiveActivityKindSchema,
  agentId: z.string().min(1),
  agentName: z.string().min(1),
  avatarShape: z.string().optional(),
  avatarColor: z.string().optional(),
  phase: LiveActivityPhaseSchema,
  shortText: z.string().max(12),
  headline: z.string().max(160),
  caption: z.string().max(240).optional(),
  progress: LiveActivityProgressSchema.optional(),
  runningWorkers: z.number().int().min(0).optional(),
  lane: z.enum(['main', 'worker', 'hybrid']).optional(),
  badgeLabel: z.string().max(40).optional(),
  workerModel: z.string().max(80).optional(),
  canSkipStep: z.boolean().optional(),
  pendingApproval: LiveActivityApprovalSchema.optional(),
  startedAtMs: z.number().int().nonnegative(),
  updatedAtMs: z.number().int().nonnegative(),
  deepLink: z.string().min(1),
  dismissAfterSec: z.number().int().min(0).max(14400).optional(),
});
export type LiveActivitySnapshot = z.infer<typeof LiveActivitySnapshotSchema>;

/** Max UTF-8 bytes allowed inside an APNs Live Activity payload (Apple enforces 4096 bytes). */
export const APNS_LIVE_ACTIVITY_MAX_BYTES = 4096;

/** Truncates a capsule label to the Android 16 / Dynamic Island compact budget (<= 7 chars). */
export function formatLiveActivityShortText(raw: string, maxChars = 7): string {
  const cleaned = raw.trim().replace(/\s+/g, ' ');
  if (!cleaned) return '';
  const chars = Array.from(cleaned);
  if (chars.length <= maxChars) return cleaned;
  return chars.slice(0, Math.max(1, maxChars)).join('');
}

export function buildLiveActivityDeepLink(agentId: string): string {
  return `rokbot-local://agent/${encodeURIComponent(agentId)}`;
}

export function buildRunLiveActivitySnapshot(input: {
  agentId: string;
  agentName: string;
  avatarShape?: string;
  avatarColor?: string;
  summary?: string;
  caption?: string;
  phase?: string;
  done?: number;
  total?: number;
  runningWorkers?: number;
  runningJobs?: number;
  lane?: 'main' | 'worker' | 'hybrid';
  badgeLabel?: string;
  workerModel?: string;
  canSkipStep?: boolean;
  goalRound?: number;
  goalMaxRounds?: number;
  isRunning: boolean;
  startedAtMs: number;
  updatedAtMs?: number;
}): LiveActivitySnapshot {
  const done = Math.max(0, Math.floor(input.done ?? 0));
  const total = Math.max(0, Math.floor(input.total ?? 0));
  const runningWorkers = Math.max(0, Math.floor(input.runningWorkers ?? 0));
  const runningJobs = Math.max(0, Math.floor(input.runningJobs ?? 0));
  const activeWorkers = runningWorkers + runningJobs;
  const hasRatio = total > 0;
  const hasGoalRatio =
    !hasRatio &&
    typeof input.goalRound === 'number' &&
    typeof input.goalMaxRounds === 'number' &&
    input.goalMaxRounds > 0;
  const percent = hasRatio ? Math.min(100, Math.round((done / total) * 100)) : undefined;

  const rawPhase = (input.phase ?? '').toLowerCase();
  const phase: LiveActivityPhase =
    !input.isRunning && activeWorkers === 0
      ? rawPhase === 'error'
        ? 'error'
        : 'done'
      : rawPhase === 'waiting_approval'
        ? 'waiting_approval'
        : activeWorkers > 0
          ? 'subagents'
          : rawPhase.includes('tool') || rawPhase.includes('exec') || rawPhase.includes('cmd') || rawPhase.includes('live_step')
            ? 'tool'
            : 'thinking';

  const shortText =
    phase === 'done'
      ? '已完成'
      : phase === 'error'
        ? '出错了'
        : phase === 'waiting_approval'
          ? '待确认'
          : hasRatio
            ? formatLiveActivityShortText(`${done}/${total}`)
            : hasGoalRatio
              ? formatLiveActivityShortText(`${Math.max(0, Math.floor(input.goalRound!))}/${Math.floor(input.goalMaxRounds!)}`)
              : activeWorkers > 0
                ? formatLiveActivityShortText(`${activeWorkers} 后台`)
                : '运行中';

  const headline = (input.summary?.trim() || (phase === 'done' ? '任务已完成' : '正在处理中…')).slice(0, 160);
  const resolvedLane =
    input.lane ??
    (input.isRunning && activeWorkers > 0
      ? 'hybrid'
      : activeWorkers > 0
        ? 'worker'
        : 'main');
  const resolvedBadge =
    input.badgeLabel?.trim() ||
    (phase === 'waiting_approval'
      ? '待你确认'
      : resolvedLane === 'worker'
        ? '后台执行 · 主聊可用'
        : resolvedLane === 'hybrid'
          ? '主聊 + 后台协同'
          : phase === 'tool'
            ? '实时执行'
            : hasGoalRatio
              ? `目标 ${Math.max(0, Math.floor(input.goalRound!))}/${Math.floor(input.goalMaxRounds!)}`
              : undefined);

  return {
    activityId: `run:${input.agentId}`,
    kind: phase === 'waiting_approval' ? 'approval' : 'agent_run',
    agentId: input.agentId,
    agentName: input.agentName || input.agentId,
    ...(input.avatarShape ? { avatarShape: input.avatarShape } : {}),
    ...(input.avatarColor ? { avatarColor: input.avatarColor } : {}),
    phase,
    shortText,
    headline,
    ...(input.caption?.trim() ? { caption: input.caption.trim().slice(0, 240) } : {}),
    ...(hasRatio ? { progress: { done, total, percent } } : {}),
    ...(activeWorkers > 0 ? { runningWorkers: activeWorkers } : {}),
    lane: resolvedLane,
    ...(resolvedBadge ? { badgeLabel: resolvedBadge.slice(0, 40) } : {}),
    ...(input.workerModel?.trim() ? { workerModel: input.workerModel.trim().slice(0, 80) } : {}),
    ...(typeof input.canSkipStep === 'boolean' ? { canSkipStep: input.canSkipStep } : {}),
    startedAtMs: Math.max(0, Math.floor(input.startedAtMs)),
    updatedAtMs: Math.max(0, Math.floor(input.updatedAtMs ?? Date.now())),
    deepLink: buildLiveActivityDeepLink(input.agentId),
    ...(phase === 'done' || phase === 'error' ? { dismissAfterSec: 60 } : {}),
  };
}

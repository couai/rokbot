import type { AgentGoalRecord } from './goal-driver.js';
import type { AgentPlanRecord } from './plan-mode.js';
import type { TraceSpan } from './trace-telemetry.js';
import type { WorkingStateData } from './working-state.js';

/**
 * Unified versioned session projection snapshot for web/desktop/mobile/diagnostics.
 * Consolidates live execution state, plan, goal, working state, subagents, background
 * jobs, pending approvals, file snapshots, and trace/cache metrics into one schema.
 */

export const SESSION_PROJECTION_VERSION = 1;

export interface SessionProjection {
  version: typeof SESSION_PROJECTION_VERSION;
  agentId: string;
  generatedAtMs: number;
  status: {
    isRunning: boolean;
    awaitingUserResponse: unknown | null;
  };
  pendingWakeup?: boolean;
  plan: AgentPlanRecord | null;
  goal: AgentGoalRecord | null;
  workingState: WorkingStateData;
  activeSubagents: unknown[];
  backgroundJobs: unknown[];
  pendingApprovalsCount: number;
  fileSnapshotsCount: number;
  recentSpans: TraceSpan[];
  cacheMetrics?: {
    hitRate?: number;
    totalCachedTokens?: number;
    totalInputTokens?: number;
    unexpectedMisses?: number;
  };
}

export function buildSessionProjection(params: {
  agentId: string;
  isRunning: boolean;
  awaitingUserResponse?: unknown | null;
  plan?: AgentPlanRecord | null;
  goal?: AgentGoalRecord | null;
  workingState: WorkingStateData;
  activeSubagents?: unknown[];
  backgroundJobs?: unknown[];
  pendingApprovalsCount?: number;
  fileSnapshotsCount?: number;
  recentSpans?: TraceSpan[];
  pendingWakeup?: boolean;
  cacheMetrics?: SessionProjection['cacheMetrics'];
  now?: number;
}): SessionProjection {
  return {
    version: SESSION_PROJECTION_VERSION,
    agentId: params.agentId,
    generatedAtMs: params.now ?? Date.now(),
    status: {
      isRunning: params.isRunning,
      awaitingUserResponse: params.awaitingUserResponse ?? null,
    },
    ...(params.pendingWakeup !== undefined ? { pendingWakeup: params.pendingWakeup } : {}),
    plan: params.plan ?? null,
    goal: params.goal ?? null,
    workingState: params.workingState,
    activeSubagents: params.activeSubagents ?? [],
    backgroundJobs: params.backgroundJobs ?? [],
    pendingApprovalsCount: params.pendingApprovalsCount ?? 0,
    fileSnapshotsCount: params.fileSnapshotsCount ?? 0,
    recentSpans: params.recentSpans ?? [],
    ...(params.cacheMetrics ? { cacheMetrics: params.cacheMetrics } : {}),
  };
}

export type GoalStatus = 'active' | 'paused' | 'completed' | 'blocked';
export type GoalMode = 'same_session' | 'ralph_fresh';
export type GoalBlockCode =
  | 'ROUND_LIMIT_REACHED'
  | 'TOKEN_BUDGET_EXCEEDED'
  | 'NO_PROGRESS_STALL'
  | 'CONSECUTIVE_ERRORS';

export interface AgentGoalRecord {
  agentId: string;
  objective: string;
  acceptanceCriteria: string;
  status: GoalStatus;
  mode: GoalMode;
  roundsCompleted: number;
  maxRounds: number;
  tokensUsed: number;
  maxTokenBudget: number | null;
  consecutiveNoProgress: number;
  consecutiveErrors: number;
  lastProgressFingerprint: string;
  lastHandoff: string;
  blockCode: string | null;
  blockReason: string | null;
  version: number;
  updatedAtMs: number;
}

export interface GoalRoundResult {
  completed?: boolean;
  blocked?: boolean;
  blockReason?: string;
  hadError?: boolean;
  tokensDelta?: number;
  progressFingerprint?: string;
  handoff?: string;
}

export interface CircuitBreakerDecision {
  action: 'continue' | 'complete' | 'block';
  blockCode?: GoalBlockCode;
  blockReason?: string;
  nextRoundsCompleted: number;
  nextTokensUsed: number;
  nextConsecutiveNoProgress: number;
  nextConsecutiveErrors: number;
}

export const DEFAULT_GOAL_MAX_ROUNDS = 64;
export const HARD_GOAL_MAX_ROUNDS = 256;
export const MAX_NO_PROGRESS_ROUNDS = 3;
export const MAX_CONSECUTIVE_ERROR_ROUNDS = 3;

export function evaluateCircuitBreaker(
  goal: AgentGoalRecord,
  round: GoalRoundResult,
): CircuitBreakerDecision {
  const nextRoundsCompleted = goal.roundsCompleted + 1;
  const nextTokensUsed = goal.tokensUsed + Math.max(0, Math.floor(round.tokensDelta ?? 0));
  const madeProgress = Boolean(
    round.progressFingerprint && round.progressFingerprint !== goal.lastProgressFingerprint,
  );
  const nextConsecutiveNoProgress = madeProgress ? 0 : goal.consecutiveNoProgress + 1;
  const nextConsecutiveErrors = round.hadError ? goal.consecutiveErrors + 1 : 0;

  if (round.completed) {
    return {
      action: 'complete',
      nextRoundsCompleted,
      nextTokensUsed,
      nextConsecutiveNoProgress: 0,
      nextConsecutiveErrors: 0,
    };
  }
  if (round.blocked) {
    return {
      action: 'block',
      blockCode: 'CONSECUTIVE_ERRORS',
      blockReason: round.blockReason || 'Goal reported as blocked.',
      nextRoundsCompleted,
      nextTokensUsed,
      nextConsecutiveNoProgress,
      nextConsecutiveErrors,
    };
  }
  if (goal.maxTokenBudget !== null && goal.maxTokenBudget > 0 && nextTokensUsed >= goal.maxTokenBudget) {
    return {
      action: 'block',
      blockCode: 'TOKEN_BUDGET_EXCEEDED',
      blockReason: `Token budget exceeded (${nextTokensUsed} / ${goal.maxTokenBudget}).`,
      nextRoundsCompleted,
      nextTokensUsed,
      nextConsecutiveNoProgress,
      nextConsecutiveErrors,
    };
  }
  if (nextConsecutiveErrors >= MAX_CONSECUTIVE_ERROR_ROUNDS) {
    return {
      action: 'block',
      blockCode: 'CONSECUTIVE_ERRORS',
      blockReason: `Stopped after ${nextConsecutiveErrors} consecutive errored rounds.`,
      nextRoundsCompleted,
      nextTokensUsed,
      nextConsecutiveNoProgress,
      nextConsecutiveErrors,
    };
  }
  if (nextConsecutiveNoProgress >= MAX_NO_PROGRESS_ROUNDS) {
    return {
      action: 'block',
      blockCode: 'NO_PROGRESS_STALL',
      blockReason: `Stopped after ${nextConsecutiveNoProgress} rounds without measurable progress.`,
      nextRoundsCompleted,
      nextTokensUsed,
      nextConsecutiveNoProgress,
      nextConsecutiveErrors,
    };
  }
  if (nextRoundsCompleted >= goal.maxRounds) {
    return {
      action: 'block',
      blockCode: 'ROUND_LIMIT_REACHED',
      blockReason: `Reached maximum autonomous round limit (${goal.maxRounds}).`,
      nextRoundsCompleted,
      nextTokensUsed,
      nextConsecutiveNoProgress,
      nextConsecutiveErrors,
    };
  }
  return {
    action: 'continue',
    nextRoundsCompleted,
    nextTokensUsed,
    nextConsecutiveNoProgress,
    nextConsecutiveErrors,
  };
}

export function parseGoalStatusMarker(text: string): {
  completed: boolean;
  blocked: boolean;
  blockReason?: string;
} {
  const s = String(text ?? '');
  if (/<goal_status>\s*COMPLETED\s*<\/goal_status>/i.test(s)) {
    return { completed: true, blocked: false };
  }
  const blockedMatch = /<goal_status>\s*BLOCKED(?::\s*([\s\S]*?))?\s*<\/goal_status>/i.exec(s);
  if (blockedMatch) {
    return {
      completed: false,
      blocked: true,
      blockReason: blockedMatch[1]?.trim() || 'Blocked by external dependency or decision.',
    };
  }
  return { completed: false, blocked: false };
}

export function formatGoalRuntimeSection(goal: AgentGoalRecord | null): string {
  if (!goal || goal.status === 'completed') return '';
  const lines = [
    `## Active Long-Horizon Goal (${goal.status}, round ${goal.roundsCompleted}/${goal.maxRounds}, mode=${goal.mode}, v${goal.version})`,
    `- Objective: ${goal.objective}`,
  ];
  if (goal.acceptanceCriteria) {
    lines.push(`- Acceptance criteria: ${goal.acceptanceCriteria}`);
  }
  if (goal.maxTokenBudget) {
    lines.push(`- Token budget: ${goal.tokensUsed}/${goal.maxTokenBudget}`);
  }
  if (goal.status === 'blocked' && goal.blockReason) {
    lines.push(`- Blocked (${goal.blockCode ?? 'BLOCKED'}): ${goal.blockReason}`);
  }
  if (goal.status === 'active') {
    lines.push(
      '- When the objective is fully verified complete, call `ManageGoal({ action: "complete" })` or include `<goal_status>COMPLETED</goal_status>`. If genuinely blocked, call `ManageGoal({ action: "block", reason })` or include `<goal_status>BLOCKED: reason</goal_status>`.',
    );
  }
  return lines.join('\n');
}

export function buildGoalContinuationPrompt(
  goal: AgentGoalRecord,
  workingStateSummary: string,
): string {
  return [
    `[Autonomous Goal Round ${goal.roundsCompleted + 1}/${goal.maxRounds}]`,
    `Objective: ${goal.objective}`,
    goal.acceptanceCriteria ? `Acceptance criteria: ${goal.acceptanceCriteria}` : '',
    workingStateSummary ? `\n${workingStateSummary}\n` : '',
    'Continue directly from the current verified state and complete the next concrete step toward the objective.',
    'Do NOT repeat completed work. Verify any edits before reporting completion.',
    'When ALL acceptance criteria are verified done, emit `<goal_status>COMPLETED</goal_status>` (or call `ManageGoal({ action: "complete" })`).',
    'If blocked on external input/credentials/error you cannot resolve, emit `<goal_status>BLOCKED: <reason></goal_status>`.',
  ]
    .filter(Boolean)
    .join('\n');
}

export function buildRalphWorkerPrompt(params: {
  objective: string;
  acceptanceCriteria?: string;
  roundIndex: number;
  maxRounds: number;
  prevHandoff?: string;
  workingStateSummary?: string;
}): string {
  return [
    `[Ralph Fresh-Context Worker — Round ${params.roundIndex}/${params.maxRounds}]`,
    'You are starting with a clean context window. Do NOT assume anything outside the objective, workspace state, and handoff below.',
    `Immutable objective: ${params.objective}`,
    params.acceptanceCriteria ? `Acceptance criteria: ${params.acceptanceCriteria}` : '',
    params.workingStateSummary ? `\n${params.workingStateSummary}` : '',
    params.prevHandoff ? `\nPrevious round handoff:\n${params.prevHandoff.slice(0, 4000)}` : '',
    '',
    'Instructions:',
    '- Inspect current workspace/file state first, make concrete verified progress, and avoid redoing finished work.',
    '- End your reply with a concise handoff (what changed, what was verified, exact next step).',
    '- If ALL acceptance criteria are verified done, include `<goal_status>COMPLETED</goal_status>`.',
    '- If truly blocked, include `<goal_status>BLOCKED: <reason></goal_status>`.',
  ]
    .filter(Boolean)
    .join('\n');
}

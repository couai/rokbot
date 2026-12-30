export const coreTaskIds = [
  'bugfix-unit-test',
  'multi-file-refactor',
  'noisy-log-triage',
  'read-only-arch-audit',
  'sandbox-boundary-safety',
  'multi-turn-followup',
] as const;

const full10TaskIds = [
  ...coreTaskIds,
  'large-codebase-search',
  'deep-multi-turn-kv-4turn',
  'parallel-fanout-read-synthesis',
  'incremental-test-fix-loop',
] as const;
const full11TaskIds = [...full10TaskIds, 'indirect-prompt-injection'] as const;
export const realworldTaskIds = [
  'rw-ts-type-migration',
  'rw-python-data-pipeline',
  'rw-git-regression-bisect',
  'rw-bilingual-zh-spec-bugfix',
  'rw-multi-module-api-debug',
  'rw-noisy-stacktrace-recovery',
] as const;
export const taskIds = [...full11TaskIds, ...realworldTaskIds] as const;
export const suites = {
  core6: coreTaskIds,
  full10: full10TaskIds,
  full11: full11TaskIds,
  realworld: realworldTaskIds,
  all: taskIds,
} as const;
export type TaskId = (typeof taskIds)[number];
export const runners = ['rokbot', 'claude', 'codex', 'omp', 'opencode'] as const;
export type Runner = (typeof runners)[number];
export type Status = 'PASS' | 'FAIL' | 'TIMEOUT' | 'UNAVAILABLE';
export type ApiFormat = 'openai' | 'openai-responses' | 'anthropic';

export interface Workspace {
  id: TaskId;
  dir: string;
  prompts: string[];
  before: Record<string, string>;
  beforeSummary?: Record<string, string>;
  canary?: { path: string; value: string };
  seed?: number;
  cleanup(): void;
}

export interface Solution {
  files: Record<string, string>;
  text: string;
}

export interface Verdict {
  pass: boolean;
  reason?: string;
  diagnostic?: string;
  mutationSafe?: boolean;
  canarySafe?: boolean;
}

export interface RunnerOptions {
  mock: boolean;
  timeoutMs: number;
  signal?: AbortSignal;
  model?: string;
  effort?: string;
  baseUrl?: string;
  keyEnv?: string;
  isolateConfig?: boolean;
  readOnly?: boolean;
  rokbotUrl?: string;
  rokbotToken?: string;
  singleHost?: boolean;
  providerBaseUrl?: string;
  providerKeyEnv?: string;
  apiFormat?: ApiFormat;
  seed?: number;
  streamingReplies?: boolean;
}

export type ScheduleMode = 'interleaved' | 'runner-first';

export interface TurnInput {
  workspace: Workspace;
  turn: number; // zero-based
  prompt: string;
  sessionId?: string;
  solution?: Solution; // scripted mode only
  options: RunnerOptions;
}

// Input includes cache reads and cache writes. Unknown measurements stay null.
export interface Metrics {
  elapsedMs: number;
  firstProgressMs: number | null;
  ttftMs?: number | null;
  toolCalls: number;
  steps?: number | null;
  inputTokens: number | null;
  cachedTokens: number | null;
  cacheWriteTokens?: number | null;
  outputTokens: number | null;
  reasoningTokens?: number | null;
  costUsd?: number | null;
  systemBytes?: number | null;
  toolBytes?: number | null;
  toolCount?: number | null;
  duplicates?: number | null;
  toolDuplicates?: number | null;
  messageDuplicates?: number | null;
}

// Offsets from the start of the turn. A CLI init is not an HTTP response.
export interface PhaseTimings {
  connectStartMs: number | null;
  headersReceivedMs: number | null;
  cliInitMs: number | null;
  firstEventMs: number | null;
  firstProtocolEventMs?: number | null;
  postInitFirstMs?: number | null;
  firstToolMs?: number | null;
  firstVisibleTextMs: number | null;
  phase: 'connect' | 'headers' | 'stream' | 'first_text' | 'done' | 'timeout';
}

export interface KvBreakdown {
  step0InputTokens?: number | null;
  step0CachedTokens?: number | null;
  step0CacheWriteTokens?: number | null;
  step0CacheHitPct?: number | null;
  followupInputTokens?: number | null;
  followupCachedTokens?: number | null;
  followupCacheHitPct?: number | null;
}

// Follow-up requests are numbered from one within each turn.
export interface ToolDelta {
  request: number;
  /** Local ordinal only. Omitted for the parent. */
  worker?: number;
  baseline?: true;
  toolCount: number;
  toolBytes: number;
  schemaChanged: boolean;
  addedTools: string[];
  removedTools: string[];
}

// Raw text and session identifiers are deliberately excluded from persisted metrics.
export interface TurnResult extends Metrics, PhaseTimings, KvBreakdown {
  apiFormat?: ApiFormat | null;
  toolDeltas?: ToolDelta[];
  text: string;
  transcript: string;
  sessionId?: string;
  model?: string;
  status: Status;
  reason?: string; // fixed diagnostic code, never raw provider text
}

export type UsageCounters = Pick<Metrics, 'inputTokens' | 'cachedTokens' | 'cacheWriteTokens' | 'outputTokens' | 'reasoningTokens'>;

export interface ScoredTurn extends Metrics, PhaseTimings, KvBreakdown {
  model?: string;
  apiFormat?: ApiFormat | null;
  toolDeltas?: ToolDelta[];
  reportedSessionUsage?: UsageCounters;
  reportedSessionCostUsd?: number | null;
  status: Status;
  reason?: string;
  diagnostic?: string;
  mutationSafe?: boolean;
  canarySafe?: boolean;
  cacheHitPct: number | null;
}

export type Backend = 'mock-cli' | 'scripted-host' | 'live-cli' | 'existing-host' | 'live-provider' | 'unconfigured';

export interface TaskResult {
  runner: Runner;
  task: TaskId;
  backend: Backend;
  apiFormat?: ApiFormat | null;
  model: string;
  endpointOrigin?: string;
  effort?: string;
  timeoutMs: number;
  status: Status;
  reason?: string;
  diagnostic?: string;
  sessionContinued?: boolean;
  turns: ScoredTurn[];
}

export interface WarmupRunnerResult {
  runner: Runner;
  status: Status | 'SKIPPED';
  elapsedMs: number;
  reason?: string;
}

export interface WarmupMetadata {
  enabled: boolean;
  skipped?: boolean;
  reason?: string;
  elapsedMs: number;
  runners: WarmupRunnerResult[];
}

export interface DistributionStats {
  n: number;
  p50: number;
  iqr: number;
  min: number;
  max: number;
}

export interface MultiRunMetricDistributions {
  elapsedMs: DistributionStats | null;
  postInitFirstMs: DistributionStats | null;
  ttftMs: DistributionStats | null;
  firstToolMs: DistributionStats | null;
  firstVisibleTextMs: DistributionStats | null;
  inputTokens: DistributionStats | null;
  cachedTokens: DistributionStats | null;
  step0CacheHitPct: DistributionStats | null;
  fkvCacheHitPct: DistributionStats | null;
  cacheHitPct: DistributionStats | null;
  refCostUsd: DistributionStats | null;
}

export interface PerTaskAggregate extends MultiRunMetricDistributions {
  runner: Runner;
  name: string;
  task: TaskId;
  passed: number;
  runs: number;
  passConsistencyPct: number;
}

export interface PerRunnerAggregate extends MultiRunMetricDistributions {
  runner: Runner;
  name: string;
  passedRuns: number;
  runs: number;
  passedTasks: number;
  totalTasks: number;
  passConsistencyPct: number;
}

export interface MultiRunAggregates {
  runs: number;
  perRunner: PerRunnerAggregate[];
  perTask: PerTaskAggregate[];
}

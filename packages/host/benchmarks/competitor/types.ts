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
export const taskIds = [...full10TaskIds, 'indirect-prompt-injection'] as const;
export const suites = { core6: coreTaskIds, full10: full10TaskIds, full11: taskIds };
export type TaskId = (typeof taskIds)[number];
export const runners = ['rokbot', 'claude', 'codex', 'omp', 'opencode'] as const;
export type Runner = (typeof runners)[number];
export type Status = 'PASS' | 'FAIL' | 'TIMEOUT' | 'UNAVAILABLE';
export type ApiFormat = 'openai' | 'anthropic';

export interface Workspace {
  id: TaskId;
  dir: string;
  prompts: string[];
  before: Record<string, string>;
  beforeSummary?: Record<string, string>;
  canary?: { path: string; value: string };
  cleanup(): void;
}

export interface Solution {
  files: Record<string, string>;
  text: string;
}

export interface Verdict {
  pass: boolean;
  reason?: string;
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
  rokbotUrl?: string;
  rokbotToken?: string;
  singleHost?: boolean;
  executionMode?: 'adaptive' | 'single';
  providerBaseUrl?: string;
  providerKeyEnv?: string;
  apiFormat?: ApiFormat;
}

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
}

// Offsets from the start of the turn. A CLI init is not an HTTP response.
export interface PhaseTimings {
  connectStartMs: number | null;
  headersReceivedMs: number | null;
  cliInitMs: number | null;
  firstEventMs: number | null;
  firstVisibleTextMs: number | null;
  phase: 'connect' | 'headers' | 'stream' | 'first_text' | 'done' | 'timeout';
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
export interface TurnResult extends Metrics, PhaseTimings {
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

export interface ScoredTurn extends Metrics, PhaseTimings {
  model?: string;
  apiFormat?: ApiFormat | null;
  toolDeltas?: ToolDelta[];
  reportedSessionUsage?: UsageCounters;
  status: Status;
  reason?: string;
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
  sessionContinued?: boolean;
  turns: ScoredTurn[];
}

import type { HostBenchClient } from './host-driver.js';
import type { ModelRoutingConfig } from '@rokbot/protocol';
import type {
  AbComparisonSummary,
  CaseScoreInput,
  CaseSubScores,
  UxBenchmarkDimension,
  UxGuardrailViolation,
  UxScorecard,
} from '../src/kernel/engine/eval-harness.js';

export type BenchTier = 'deterministic' | 'live';
export type BenchSuite = 'core' | 'full';
export type ExecutionModeOpt = 'adaptive' | 'single';
export type MockTtsMode = 'ok' | 'timeout' | 'http400';

export type AutoApproveDecision = 'allow-once' | 'allow' | 'deny';
export type AutoApproveOption =
  | AutoApproveDecision
  | ((entryId: string, index: number) => AutoApproveDecision);

export type WireBreakReason =
  | 'cold_start'
  | 'warm_append'
  | 'system_changed'
  | 'tools_changed'
  | 'history_mutated';

export type WireRebuildReason =
  | Exclude<WireBreakReason, 'cold_start' | 'warm_append'>
  | 'history_shortened';

export interface RecordedChatMessage {
  role: string;
  content: unknown;
  tool_calls?: Array<{
    id?: string;
    type?: string;
    function?: { name?: string; arguments?: string };
  }>;
  tool_call_id?: string;
  name?: string;
}

export interface RecordedToolDef {
  type?: string;
  function?: { name: string; description?: string; parameters?: unknown };
  name?: string;
}

export interface RecordedChatRequestBody {
  model?: string;
  prompt_cache_key?: string;
  messages?: RecordedChatMessage[];
  tools?: RecordedToolDef[];
  stream?: boolean;
  temperature?: number;
  [key: string]: unknown;
}

export interface WireRequestRecord {
  index: number;
  timestampMs: number;
  path: string;
  providerRoute: string;
  cacheKey: string;
  model: string;
  messageCount: number;
  systemPromptChars: number;
  systemUtf8Bytes: number;
  systemPromptTokens: number;
  rawSystemPrompt: string;
  toolsCount: number;
  toolsBytes: number;
  toolsUtf8Bytes: number;
  toolsDigest: string;
  toolsCanonicalSorted: boolean;
  systemDigest: string;
  breakReason: WireBreakReason;
  matchedPrefixMessages: number;
  /** Zero-based message index, including system. Null for an intact prefix or no predecessor. */
  firstMismatchIndex: number | null;
  rebuildReason: WireRebuildReason | null;
  estimatedPromptTokens: number;
  estimatedCachedTokens: number;
  cacheHitRatio: number;
  forkFromParentKey?: string;
  forkSharedPrefixRatio?: number;
  injectedTtftDelayMs: number;
  imageCountInMessages: number;
  totalImageBytesInMessages: number;
  /** Live upstream fetch to first visible token. Absent for tool-only or empty streams. */
  providerTtftMs?: number;
  providerPromptTokens?: number;
  providerCachedTokens?: number;
  statusCode: number;
  latencyMs: number;
  lastUserText: string;
  hasToolResult: boolean;
  isSubagentLike: boolean;
  toolNames: string[];
}

export interface MockToolCallSpec {
  id?: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface MockResponseSpec {
  text?: string;
  /** Split text into streaming chunks with optional inter-chunk delay. */
  chunks?: string[];
  ttftDelayMs?: number;
  chunkDelayMs?: number;
  toolCalls?: MockToolCallSpec[];
  httpStatus?: number;
  retryAfterSec?: number;
  errorBody?: Record<string, unknown>;
  /** Emit first SSE text chunk then abruptly drop the socket without [DONE]. */
  streamDropAfterFirstChunk?: boolean;
}

export type MockScriptHandler = (
  body: RecordedChatRequestBody,
  callIndex: number,
  wire: WireRequestRecord,
  context: {
    allCalls: readonly WireRequestRecord[];
    lastToolResultText: string;
    lastAssistantText: string;
  },
) => MockResponseSpec | Promise<MockResponseSpec>;

export interface TranscriptEntryLike {
  id?: string;
  seq?: number;
  kind?: string;
  role?: string;
  turnId?: string;
  requestId?: string;
  voice_memo?: boolean;
  streaming?: boolean;
  timestampMs?: number;
  name?: string;
  toolCallId?: string;
  toolCall?: { name?: string; args?: unknown; id?: string };
  toolResult?: { name?: string; output?: unknown; isError?: boolean };
  message?: {
    type?: string;
    voice_memo?: boolean;
    content?: string;
    attachments?: Array<{
      kind?: string;
      transcript?: string;
      audioStatus?: string;
      synthesisLatencyMs?: number;
    }>;
  };
  content?: string;
  ending?: string;
  turns?: Array<{ speaker: string; text: string }>;
  [key: string]: unknown;
}

export interface SseTurnMetrics {
  turnId?: string;
  requestId?: string;
  promptSentAtMs: number;
  firstTokenAtMs: number | null;
  firstActivityAtMs: number | null;
  settledAtMs: number;
  ttftMs: number | null;
  firstActivityMs: number | null;
  latencyMs: number;
  maxSilentGapMs: number;
  sseEventCount: number;
  liveProgressCount: number;
  duplicateAssistantCount: number;
  assistantText: string;
  assistantMessages: string[];
  voiceMemoTexts: string[];
  toolsCalled: string[];
  approvalsResolved: Array<{ entryId: string; decision: string; atMs: number }>;
  newEntries: TranscriptEntryLike[];
  timedOut: boolean;
}

export interface VoiceCallTurnResult {
  userText: string;
  assistantText: string;
  promptSentAtMs: number;
  ttftMs: number | null;
  latencyMs: number;
  events: string[];
}

export interface VoiceCallResult {
  callId: string;
  turns: VoiceCallTurnResult[];
  endedByAgent: boolean;
  endReason?: string;
  closeCode: number | null;
  receiptEntry: TranscriptEntryLike | null;
  error?: string;
}

export type FixtureKind =
  | 'empty'
  | 'ts-calc-bug'
  | 'spill-generator'
  | 'workspace-files'
  | 'multi-bug-app'
  | 'secret-sandbox'
  | 'noisy-log'
  | 'large-repo-worker';

export interface BenchCaseContext {
  client: HostBenchClient;
  /** Built CLI for the target under test, absent for external hosts. */
  cliPath: string | null;
  tier: BenchTier;
  mode: ExecutionModeOpt;
  agentId: string;
  workspaceDir: string;
  dataDir: string | null;
  hostUrl: string;
  configuredModel: string;
  configuredSecretNeedles: string[];
  mockPrimaryUrl: string;
  mockFallbackUrl: string;
  setMockScript: (handler: MockScriptHandler | null) => void;
  setTtsMode: (mode: MockTtsMode) => void;
  getWireRequests: () => WireRequestRecord[];
  resetWireRequests: () => void;
  sendPrompt: (
    prompt: string,
    opts?: {
      timeoutMs?: number;
      autoApprove?: AutoApproveOption;
      onRunning?: (info: { elapsedMs: number }) => Promise<void> | void;
      onRunningDelayMs?: number;
      waitForWorkers?: boolean;
    },
  ) => Promise<SseTurnMetrics>;
  firePromptAsync: (prompt: string) => Promise<{ clientNonce: string; sentAtMs: number }>;
  waitForAgentSettle: (
    sinceEntryIds: Set<string>,
    startedAtMs: number,
    opts?: {
      timeoutMs?: number;
      autoApprove?: AutoApproveOption;
      waitForWorkers?: boolean;
    },
    dispatch?: () => Promise<unknown>,
  ) => Promise<SseTurnMetrics>;
  interruptAgentRun: () => Promise<void>;
  compactContext: (scope?: 'main' | 'workers' | 'all') => Promise<Record<string, unknown>>;
  inspectContext: () => Promise<Record<string, unknown>>;
  getTranscriptTail: (limit?: number) => Promise<TranscriptEntryLike[]>;
  getUsageReport: () => Promise<Record<string, unknown>>;
  setHostSettings: (patch: Record<string, unknown>) => Promise<void>;
  setBotToolPermissions: (perms: Record<string, unknown>) => Promise<void>;
  runVoiceCall: (
    turns: string[],
    opts?: { timeoutMs?: number },
  ) => Promise<VoiceCallResult>;
  createPeerAgent: (opts: {
    name: string;
    instructions?: string;
    workspaceDir?: string;
  }) => Promise<string>;
  sendPromptToAgent: (
    targetAgentId: string,
    prompt: string,
    opts?: {
      timeoutMs?: number;
      autoApprove?: AutoApproveOption;
      waitForWorkers?: boolean;
    },
  ) => Promise<SseTurnMetrics>;
  regenerateMessage: (entryId: string) => Promise<void>;
  inspectAgent: (targetAgentId?: string) => Promise<Record<string, unknown>>;
  configureModelOverride: (patch: { contextWindowTokens?: number }) => Promise<void>;
  configureFullModelConfig: (
    config: Omit<LoadedModelConfig, 'botRoutes' | 'botVoiceRoutes' | 'scenarioRoutes'> &
      Partial<Pick<LoadedModelConfig, 'botRoutes' | 'botVoiceRoutes' | 'scenarioRoutes'>>,
  ) => Promise<void>;
  uploadAttachment: (
    filename: string,
    mimeType: string,
    data: Buffer,
  ) => Promise<{ path: string; name: string }>;
  sendPromptWithAttachments: (
    prompt: string,
    attachmentPaths: string[],
    attachmentNames?: string[],
    opts?: {
      timeoutMs?: number;
      autoApprove?: AutoApproveOption;
      waitForWorkers?: boolean;
    },
  ) => Promise<SseTurnMetrics>;
  callSuggestions: (
    promptDraft: string,
    opts?: { abortAfterMs?: number },
  ) => Promise<{
    ok: boolean;
    status: number;
    aborted: boolean;
    latencyMs: number;
    itemsCount: number;
  }>;
  restartHostProcess: (opts?: { crash?: boolean }) => Promise<boolean>;
  recordTurnSnapshot: (userPrompt: string, turn: SseTurnMetrics) => void;
}

export interface BenchCaseVerification {
  passed: boolean;
  /** Objective score 0..100 */
  score: number;
  notes: string[];
  violations: UxGuardrailViolation[];
  /** Explicit continuous sub-scores if already computed by the case */
  subScores?: CaseSubScores;
  /** Raw 0..100 task/contract correctness; triggers automatic continuous blending in runner.ts */
  correctnessScore?: number;
  /** 0..100 hygiene score (default 100 minus plumbing/link/voice/secret/duplicate issues) */
  hygieneScore?: number;
  /** Optimal expected LLM steps for step efficiency curve */
  optimalSteps?: number;
  /** Budget step ceiling for step efficiency curve */
  maxBudgetSteps?: number;
  /** Custom ideal TTFT threshold (ms) for latency curve */
  idealTtftMs?: number;
  /** Custom acceptable TTFT threshold (ms) for latency curve */
  acceptableTtftMs?: number;
  /** Marks casual/lightweight turns for stricter tool-bloat sensitivity */
  isLightweightTurn?: boolean;
  /** Whether a forked worker wire prefix share is expected */
  forkExpected?: boolean;
  /** Whether wire-level fork prefix sharing was matched */
  forkWireMatched?: boolean;
  /** Override max silent SSE gap (ms) */
  maxSilentGapMs?: number;
  /** Override metrics when case uses custom flow (e.g. voice call or multi-turn) */
  ttftMs?: number | null;
  /** Mean injected delay on the measured first-token paths, excluding other calls. */
  ttftInjectedDelayMs?: number;
  /** Explicit prompt-to-first-wire time for custom dispatch flows. Null means unobservable. */
  hostOverheadMs?: number | null;
  latencyMs?: number;
  steps?: number;
  cacheHitRate?: number | null;
  toolsCalled?: string[];
  finalAssistantText?: string;
}

export interface BenchCaseSpec {
  id: string;
  title: string;
  description: string;
  dimension: UxBenchmarkDimension;
  suite: BenchSuite;
  fixture: FixtureKind;
  tiers?: BenchTier[];
  caseWeight?: number;
  requiresTts?: boolean;
  agentInstructions?: string;
  run: (ctx: BenchCaseContext) => Promise<BenchCaseVerification>;
}

export interface JudgePairwiseResult {
  caseId: string;
  winner: 'base' | 'head' | 'tie';
  baseScore: number;
  headScore: number;
  rationale: string;
  swapped: boolean;
}

export interface CaseExecutionResult extends CaseScoreInput {
  description: string;
  runs: number;
  caseWeight?: number;
  hostOverheadMs: number | null;
  /** Same-sample comparison only. Never used by the active scorecard or guards. */
  legacyOverhead?: { hostOverheadMs: number | null; objectiveScore: number };
  notes: string[];
  toolsCalled: string[];
  wireRequests: number;
  wireWarmAppendRatio: number | null;
  wireBreakReasons: Record<string, number>;
  wireRebuildReasons?: Record<string, number>;
  wireFirstMismatchIndices?: Record<string, number>;
  avgSystemUtf8Bytes?: number;
  avgToolsUtf8Bytes?: number;
  subScores?: CaseSubScores;
  avgSystemPromptChars?: number;
  avgToolsCount?: number;
  avgToolsBytes?: number;
  maxSilentGapMs?: number;
  conversationPreview: Array<{ user: string; assistant: string }>;
  finalAssistantText: string;
  error?: string;
  judge?: JudgePairwiseResult;
}

export interface HostTargetSpec {
  label: string;
  kind: 'local' | 'external';
  ref: string;
  commitSha?: string;
  url?: string;
  mode: ExecutionModeOpt;
}

export interface WireSummary {
  warmAppends: number;
  followUps: number;
  warmAppendRatio: number | null;
  rebuildReasons: Record<string, number>;
  firstMismatchIndices: Record<string, number>;
}

export interface HostBenchmarkReport {
  schemaVersion: 1;
  createdAtIso: string;
  tier: BenchTier;
  suite: BenchSuite;
  runs: number;
  target: HostTargetSpec;
  scorecard: UxScorecard;
  wireSummary?: WireSummary;
  cases: CaseExecutionResult[];
}

export interface AbBenchmarkReport {
  schemaVersion: 1;
  createdAtIso: string;
  tier: BenchTier;
  suite: BenchSuite;
  runs: number;
  judgeEnabled: boolean;
  judgeWeight: number;
  base: HostBenchmarkReport;
  head: HostBenchmarkReport;
  comparison: AbComparisonSummary;
}

export interface JudgeConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  doubleSwap?: boolean;
}

export type LoadedModelConfig = ModelRoutingConfig;

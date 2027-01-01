import type { ScenarioKey } from '@rokbot/protocol';
import type { ConnectorsManager } from '../../connectors/manager.js';
import type { HostDatabase } from '../../storage/db.js';
import type { ApprovalCoordinator } from '../approval-coordinator.js';
import type { AutoReviewCacheEntry } from '../auto-review.js';
import type { ChatHistory, ResolvePromptBoxEnv } from '../chat-history.js';
import type { ContextObservations } from '../context-observations.js';
import type { SentPrefixState, ContextPlan } from '../context-planner.js';
import type {
  ContextCacheTracker, PeerDelegationMeta, SubagentRecord, SubagentRuntime, SummarizationOrchestrator,
  ToolExecutionJournal, ToolSpillStore, WorkingStateProjector, WorktreeInfo,
} from '../engine/index.js';
import type { PromptAssembler, PromptRole } from '../prompt-assembler.js';
import type { ChatMessage, ToolSpec } from '../providers/types.js';
import type { ModelRouter, TurnRouteSnapshot } from '../router.js';
import type { AutomationRunContext } from '../scheduler/types.js';
import type { SummaryStreams } from '../summary-streams.js';
import type { ToolResultCompressor, ToolResultPublisher } from '../tool-results.js';
import type { ToolRunner } from '../tools.js';
import type { TurnAttachments } from '../turn-attachments.js';
import type { PendingWorkLedger } from '../turn-continuity.js';
import type { WorkerActivity, VoiceActivity } from '../worker-activity.js';

export interface WorkerLoopDeps {
  db: HostDatabase;
  router: ModelRouter;
  connectors: ConnectorsManager | undefined;
  observations: ContextObservations;
  workerActivity: WorkerActivity;
  voiceActivity: VoiceActivity;
  prompts: PromptAssembler;
  tools: ToolRunner;
  pendingWorkLedger: PendingWorkLedger;
  toolJournal: ToolExecutionJournal;
  subagents: SubagentRuntime;
  summarizer: SummarizationOrchestrator;
  contextCacheTracker: ContextCacheTracker;
  toolSpills: ToolSpillStore;
  /** Optional model-backed compression for tool output above the semantic threshold (demo-gated by the kernel). */
  compressToolResult?: ToolResultCompressor;
  workingState: WorkingStateProjector;
  autoReviewCache: Map<string, AutoReviewCacheEntry>;
  isDemoLlmMode: () => boolean;
  getSentPrefixState: (key: string) => SentPrefixState | null;
  resolvePromptBoxEnv: ResolvePromptBoxEnv;
  syncActiveProgress: (agentId: string, opts?: { publish?: boolean }) => void;
  planRequestContext: (agentId: string, messages: ChatMessage[], previous: SentPrefixState | null,
    maxContextTokens: number, signal: AbortSignal, scope: string, retentionMs: number, compactionSeq?: number) => Promise<ContextPlan>;
  results: ToolResultPublisher;
  turnAttachments: TurnAttachments;
  history: ChatHistory;
  summaries: SummaryStreams;
  approvals: ApprovalCoordinator;
}

export interface WorkerParams {
  parentAgentId: string;
  conversationAgentId: string;
  userId: string;
  prompt: string;
  subagentType: PromptRole;
  role?: PromptRole;
  automationRun?: AutomationRunContext;
  maxSteps?: number;
  background: boolean;
  wakeParent?: boolean;
  fork?: boolean;
  worktree?: boolean;
  bubbleApprovals?: boolean;
  resumeSessionId?: string;
  resumeOriginalPrompt?: string;
  resumeMessages?: ChatMessage[];
  existingWorktree?: WorktreeInfo;
  pinnedModelOverride?: string;
  maxTokenBudget?: number;
  timeoutMs?: number;
  origin?: 'chat' | 'voice';
  voiceCallId?: string;
  peerDelegation?: PeerDelegationMeta;
  /** Optional explicit routing scenario override (e.g. 'review' for independent model reviews). */
  scenario?: ScenarioKey;
  initialImages?: Array<{ mimeType: string; base64: string }>;
  /** Originating user message entry ID for non-fork workers (prevents tail guesses in group chats). */
  sourceUserEntryId?: string;
  /** Set false for autonomous non-user loops (e.g. Ralph/Workflow) that should not quote a prior user turn. */
  attachSourceUserContext?: boolean;
  /** Seamless hand-off originated from an unanswered user turn: wakeup MUST deliver a visible reply. */
  requireParentReport?: boolean;
  /** User explicitly asked to be told the outcome once the background worker finishes. */
  notifyOnComplete?: boolean;
  targetUserEntryId?: string;
  targetUserSeq?: number;
  targetUserPrompt?: string;
  originRequestIds?: string[];
  /** Cooperative abort signal propagated from caller (e.g. RunRalphLoop / parent turn). */
  signal?: AbortSignal;
  /** Seamless main-turn hand-off state (preserves messages, tools, route, and warm KV cache prefix). */
  handoff?: {
    messages: ChatMessage[];
    sentState: SentPrefixState | null;
    tools: ToolSpec[];
    routeSnapshot: TurnRouteSnapshot;
    providerId?: string;
    profileId?: string;
    model?: string;
    maxRemainingSteps: number;
  };
}

export interface WorkerHandle {
  record: SubagentRecord;
  promise: Promise<{
    ok: boolean;
    result: string;
    error?: string;
    subagentId: string;
    tokensUsed?: number;
    worktreePath?: string;
    worktreeBranch?: string;
    changedFiles?: string[];
    diffStat?: string;
  }>;
}

import type { SendToUserReason } from '@rokbot/protocol';
import { sha256Hex } from '../../util/ids.js';
import type { AcpKernelRunner } from '../acp/runner.js';
import type { AutomationRunContext } from '../scheduler/types.js';
import type { MemoryContextKind } from '../engine/memory-capability.js';
import { computeToolFingerprint } from '../engine/tool-journal.js';
import { CUA_TOOL_PREFIX } from './specs.js';
import path from 'node:path';
import type { BoxClientLike, BoxManager } from '../../box/client.js';
import { CUA_DRIVER_TOOLS } from '../../connectors/catalog.js';
import type { ConnectorsManager } from '../../connectors/manager.js';
import type { HostDatabase } from '../../storage/db.js';
import type { CuaRelay } from '../cua-relay.js';
import type { BackgroundJobManager, PersistentShellTracker } from '../engine/background-jobs.js';
import type { MemoryExtractionController } from '../engine/memory-extractor.js';
import type { MemoryRuntimeManager } from '../engine/memory-manager.js';
import type { PlanModeManager } from '../engine/plan-mode.js';
import type { ToolSpillStore } from '../engine/tool-spill.js';
import type { WorkingStateProjector } from '../engine/working-state.js';
import type { FileObservationGuard } from '../engine/fs-guard.js';
import type { WorkflowResult, WorkflowSpec } from '../engine/workflow-engine.js';
import type { PromptLocale, PromptRole } from '../prompt-assembler.js';
import type { FetchLike, ToolSpec } from '../providers/types.js';
import type { AutomationScheduler } from '../scheduler.js';
import type { LiveAudioBuffer } from '../../server/voice/live-audio-stream.js';
import type { ToolExecutionResult } from './result.js';

export type { ToolExecutionResult, VisionImageRef } from './result.js';

export function evalArithmetic(expr: string): number {
  const cleaned = expr.replace(/\s+/g, '');
  if (!/^[0-9+\-*/().]+$/.test(cleaned) || cleaned.length > 64) {
    throw new Error('invalid arithmetic expression');
  }
  let pos = 0;
  function parseExpr(): number {
    let val = parseTerm();
    while (pos < cleaned.length && (cleaned[pos] === '+' || cleaned[pos] === '-')) {
      const op = cleaned[pos++];
      const rhs = parseTerm();
      val = op === '+' ? val + rhs : val - rhs;
    }
    return val;
  }
  function parseTerm(): number {
    let val = parseFactor();
    while (pos < cleaned.length && (cleaned[pos] === '*' || cleaned[pos] === '/')) {
      const op = cleaned[pos++];
      const rhs = parseFactor();
      if (op === '/' && rhs === 0) throw new Error('division by zero');
      val = op === '*' ? val * rhs : val / rhs;
    }
    return val;
  }
  function parseFactor(): number {
    if (cleaned[pos] === '(') {
      pos++;
      const val = parseExpr();
      if (cleaned[pos] !== ')') throw new Error('unbalanced parens');
      pos++;
      return val;
    }
    if (cleaned[pos] === '-') {
      pos++;
      return -parseFactor();
    }
    const start = pos;
    while (pos < cleaned.length && /[0-9.]/.test(cleaned[pos]!)) pos++;
    if (pos === start) throw new Error('unexpected token');
    const n = Number(cleaned.slice(start, pos));
    if (!Number.isFinite(n)) throw new Error('invalid number');
    return n;
  }
  const result = parseExpr();
  if (pos !== cleaned.length) throw new Error('trailing characters');
  return result;
}

export interface ApprovalCheck {
  required: boolean;
  blocked?: boolean;
  approvalType: 'auto-review-approval' | 'local-tool-permission' | 'connector-grant';
  actionSignature: string;
  reason?: string;
}

export interface AgentMessageDispatchParams {
  fromAgentId: string;
  userId: string;
  toAgentId?: string;
  toAgentName?: string;
  message: string;
  fallbackContent?: string;
  dispatchTurn?: boolean;
  /** Where the sender is working; a group when it takes its turn there. */
  conversationAgentId?: string;
  /** Run the target bot silently while recording private exchange history (`internal-peer`) without polluting target chat bubbles, LLM context, unread state, or push notifications. */
  internal?: boolean;
  /** Wait for completion (including background workers spawned by the target) and return the final result. */
  awaitResult?: boolean;
  /** Optional wait timeout in milliseconds (clamped 50..300_000, default 60_000). */
  timeoutMs?: number;
  /** Optional intent (e.g. 'review' triggers independent reviewer model check & audit). */
  purpose?: 'delegate' | 'review' | 'notify' | string;
  /** Active caller model info captured from the emitting turn step. */
  callerModel?: { providerId: string; model: string; profileId?: string };
  /** Cooperative abort signal from the outer tool execution context. */
  signal?: AbortSignal;
}

export interface AgentMessageDispatchResult {
  ok: boolean;
  error?: string;
  fromAgentId?: string;
  toAgentId?: string;
  senderEntryId?: string;
  recipientEntryId?: string;
  dispatched?: boolean;
  groupRelay?: boolean;
  internal?: boolean;
  status?: 'completed' | 'pending' | 'error';
  subagentId?: string;
  result?: string;
  note?: string;
  warning?: string;
  sameModelReview?: boolean;
  builderModel?: { providerId: string; model: string };
  reviewerModel?: { providerId: string; model: string };
}

export type AgentMessageDispatchFn = (params: AgentMessageDispatchParams) => AgentMessageDispatchResult;

export type AgentMessageAsyncDispatchFn = (params: AgentMessageDispatchParams) => Promise<AgentMessageDispatchResult>;

export type SendToUserFn = (params: {
  agentId: string;
  userId: string;
  content: string;
  requestId?: string;
  author?: { id: string; name: string; kind: 'agent' };
  replyTo?: string;
  defaultReplyTo?: string;
  isHiddenTurn?: boolean;
  requireVisibleReply?: boolean;
  reason?: SendToUserReason;
}) => {
  ok: boolean;
  entryId?: string;
  suppressedSilent?: boolean;
  endTurn?: boolean;
  reason?: SendToUserReason;
  error?: string;
};

export type RunSubagentFn = (params: {
  parentAgentId: string;
  conversationAgentId: string;
  userId: string;
  prompt: string;
  subagentType: PromptRole;
  role?: PromptRole;
  automationRun?: AutomationRunContext;
  maxSteps?: number;
  fork?: boolean;
  worktree?: boolean;
  bubbleApprovals?: boolean;
  sourceUserEntryId?: string;
  attachSourceUserContext?: boolean;
}) => Promise<{
  ok: boolean;
  result: string;
  error?: string;
  subagentId?: string;
  worktreePath?: string;
  worktreeBranch?: string;
  changedFiles?: string[];
  diffStat?: string;
}>;

export type SpawnBackgroundSubagentFn = (params: {
  parentAgentId: string;
  conversationAgentId: string;
  userId: string;
  prompt: string;
  subagentType: PromptRole;
  role?: PromptRole;
  automationRun?: AutomationRunContext;
  maxSteps?: number;
  fork?: boolean;
  worktree?: boolean;
  bubbleApprovals?: boolean;
  sourceUserEntryId?: string;
  attachSourceUserContext?: boolean;
  notifyOnComplete?: boolean;
}) => { ok: boolean; subagentId?: string; status?: 'running'; error?: string };

export interface ToolRunnerHooks {
  scheduler?: AutomationScheduler;
  acpRunner?: AcpKernelRunner;
  sendToUserFn?: SendToUserFn;
  isDuplicateHiddenReply?: (agentId: string, text: string) => boolean;
  onTranscriptAppended?: (agentId: string, ownerUserId: string, entry: unknown) => void;
  onTranscriptUpdated?: (agentId: string, ownerUserId: string, entry: unknown) => void;
  isDemoLlmMode?: () => boolean;
  transferVoiceCallFn?: (params: {
    fromAgentId: string;
    userId: string;
    toAgentId?: string;
    toAgentName?: string;
    reason?: string;
  }) => {
    ok: boolean;
    error?: string;
    callId?: string;
    fromAgentId?: string;
    toAgentId?: string;
    toAgentName?: string;
    handoffGreeting?: string;
  };
  endVoiceCallFn?: (params: {
    agentId: string;
    userId: string;
    reason?: string;
    farewell?: string;
  }) => {
    ok: boolean;
    error?: string;
    callId?: string;
    agentId?: string;
    ending?: string;
    reason?: string;
  };
  initiateIncomingCallFn?: (params: {
    agentId: string;
    userId: string;
    reason?: string;
    openingLine?: string;
    urgent?: boolean;
  }) => { ok: true; call: { callId: string; agentId: string; status: string; reason?: string; expiresAtMs: number } } | { ok: false; status: number; error: string };
  runSubagentFn?: RunSubagentFn;
  spawnBackgroundSubagentFn?: SpawnBackgroundSubagentFn;
  awaitSubagentFn?: (subagentId: string, timeoutMs?: number, parentAgentId?: string) => Promise<unknown>;
  steerSubagentFn?: (subagentId: string, message: string, parentAgentId?: string) => { ok: boolean; queued: boolean; reason?: string };
  stopSubagentFn?: (subagentId: string, reason?: string, parentAgentId?: string) => boolean;
  listSubagentsFn?: (parentAgentId: string) => unknown[];
  messageSubagentFn?: (params: {
    subagentId: string;
    message: string;
    parentAgentId: string;
    conversationAgentId: string;
    userId: string;
    role?: PromptRole;
    automationRun?: AutomationRunContext;
    awaitResult?: boolean;
    timeoutMs?: number;
    bubbleApprovals?: boolean;
  }) => Promise<Record<string, unknown>>;
  dispatchWorkerTaskFn?: (params: {
    parentAgentId: string;
    conversationAgentId: string;
    userId: string;
    prompt: string;
    subagentType: PromptRole;
    role?: PromptRole;
    automationRun?: AutomationRunContext;
    fork?: boolean;
    worktree?: boolean;
    background?: boolean;
    reuseSticky?: boolean;
    maxSteps?: number;
    bubbleApprovals?: boolean;
    sourceUserEntryId?: string;
    notifyOnComplete?: boolean;
  }) => Promise<Record<string, unknown>>;
  checkWorkerStatusFn?: (params: {
    parentAgentId: string;
    conversationAgentId: string;
    subagentId?: string;
  }) => Record<string, unknown>;
  messageWorkerFn?: (params: {
    parentAgentId: string;
    conversationAgentId: string;
    userId: string;
    role?: PromptRole;
    automationRun?: AutomationRunContext;
    subagentId?: string;
    message: string;
    awaitResult?: boolean;
    timeoutMs?: number;
    bubbleApprovals?: boolean;
  }) => Promise<Record<string, unknown>>;
  cancelWorkerFn?: (params: {
    parentAgentId: string;
    conversationAgentId: string;
    subagentId?: string;
    reason?: string;
  }) => Record<string, unknown>;
  runRalphLoopFn?: (params: {
    agentId: string;
    conversationAgentId: string;
    userId: string;
    role?: PromptRole;
    automationRun?: AutomationRunContext;
    objective: string;
    acceptanceCriteria?: string;
    maxRounds?: number;
    maxTokenBudget?: number;
    signal?: AbortSignal;
  }) => Promise<Record<string, unknown>>;
  toolSpills?: ToolSpillStore;
  backgroundJobs?: BackgroundJobManager;
  shellSessions?: PersistentShellTracker;
  planMode?: PlanModeManager;
  workingState?: WorkingStateProjector;
  memoryExtractor?: MemoryExtractionController;
  memoryManager?: MemoryRuntimeManager;
  fsGuard?: FileObservationGuard;
  runWorkflowFn?: (params: {
    agentId: string;
    conversationAgentId: string;
    userId: string;
    role?: PromptRole;
    automationRun?: AutomationRunContext;
    spec: WorkflowSpec;
    signal?: AbortSignal;
  }) => Promise<WorkflowResult>;
  activateDeferredToolsFn?: (convId: string, toolNames: string[]) => void;
  getActivatedDeferredToolsFn?: (conversationAgentId: string) => ReadonlySet<string>;
  dispatchAgentMessageAsyncFn?: AgentMessageAsyncDispatchFn;
  onGoalUpdated?: (agentId: string) => void;
  onProgressStateChanged?: (agentId: string) => void;
  onTasksChanged?: (agentId: string) => void;
  onMemoryUpdated?: (evt: { agentId: string; userId: string; scope: 'agent' | 'user'; action: string }) => void;
  onSkillReview?: (agentId: string, reviewId: string) => void;
  onCanvasUpdated?: (evt: {
    agentId: string;
    userId: string;
    canvasId: string;
    title: string;
    version: number;
    visibility: string;
    updatedAtMs: number;
  }) => void;
  createAgentFn?: (params: {
    userId: string;
    callerAgentId?: string;
    workspaceDir?: string | null;
    name: string;
    title?: string;
    description?: string;
    instructions?: string;
    avatarShape?: string;
    avatarColor?: string;
    avatarStyle?: string;
    kickstart?: boolean;
  }) => {
    ok: boolean;
    agent?: Record<string, unknown>;
    error?: string;
    duplicateOf?: string;
    workspaceDir?: string | null;
    warnings?: string[];
  };
  updateAgentFn?: (params: {
    userId: string;
    callerAgentId?: string;
    workspaceDir?: string | null;
    agentId: string;
    name?: string;
    title?: string;
    description?: string;
    instructions?: string;
    avatarShape?: string;
    avatarColor?: string;
    avatarStyle?: string;
    voiceId?: string;
    voiceSpeed?: number;
    voiceLanguage?: string;
    notifyOnUpdatesEnabled?: boolean;
    isHiddenFromSidebar?: boolean;
  }) => {
    ok: boolean;
    agent?: Record<string, unknown>;
    error?: string;
    workspaceDir?: string | null;
    warnings?: string[];
  };
  deleteAgentFn?: (params: {
    userId: string;
    agentId: string;
  }) => { ok: boolean; deleted?: boolean; error?: string };
  updateAvatarFn?: (params: {
    userId: string;
    agentId: string;
    imageBytes: Buffer;
    mimeType: string;
  }) => { ok: boolean; avatarVersion?: number; error?: string };
  createGroupFn?: (params: {
    userId: string;
    name: string;
    description?: string;
    memberAgentIds: string[];
  }) => { ok: boolean; group?: Record<string, unknown>; error?: string };
  manageGroupMembersFn?: (params: {
    userId: string;
    groupId: string;
    action: 'add' | 'remove' | 'set';
    memberAgentIds: string[];
  }) => { ok: boolean; memberIds?: string[]; error?: string };
  postToGroupFn?: (params: {
    fromAgentId: string;
    userId: string;
    groupId: string;
    message: string;
    replyTo?: string;
    triggerReplies?: boolean;
    conversationAgentId?: string;
  }) => { ok: boolean; entryId?: string; error?: string };
  onSkillsChanged?: (agentId: string, ownerUserId: string) => void;
  getModelSummaryLabel?: (agentId: string) => string;
  getPromptLocale?: () => PromptLocale;
  getSyncedBoxAttachmentPath?: (conversationAgentId: string, hostAbsPath: string) => string | undefined;
  fetchImpl?: FetchLike;
}

export const DEMO_ONLY_TOOL_NAMES = new Set(['demo_calculator', 'generate_demo_image']);

function isCompoundOrRedirectedShellCommand(command: string): boolean {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (ch === '\r' || ch === '\n' || ch === '\0') {
      return true;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') {
        i += 1;
        if (i >= command.length) return true;
        const next = command[i]!;
        if (next === '\r' || next === '\n' || next === '\0') return true;
        continue;
      }
      if (ch === '"') {
        quote = null;
        continue;
      }
      if (ch === '`') return true;
      if (ch === '$' && command[i + 1] === '(') return true;
      continue;
    }
    if (ch === '\\') {
      i += 1;
      if (i >= command.length) return true;
      const next = command[i]!;
      if (next === '\r' || next === '\n' || next === '\0') return true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (
      ch === ';' ||
      ch === '&' ||
      ch === '|' ||
      ch === '`' ||
      ch === '<' ||
      ch === '>' ||
      ch === '(' ||
      ch === ')'
    ) {
      return true;
    }
    if (ch === '$' && command[i + 1] === '(') {
      return true;
    }
  }
  return quote !== null;
}

export function extractCommandBinary(command: string): string {
  const tokens = command.trim().split(/\s+/).filter(Boolean);
  for (const tok of tokens) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) continue;
    const base = path.posix.basename(tok.replace(/^["']|["']$/g, ''));
    return base || 'exec';
  }
  return 'exec';
}

export function buildActionSignature(toolName: string, args: Record<string, unknown>): string {
  if (toolName === 'box_read_files' || toolName === 'box_apply_edits') {
    return `${toolName}:${computeToolFingerprint(toolName, args)}`;
  }
  if (toolName === 'request_approval') {
    const innerTool = String(args.toolName ?? 'box_exec');
    return buildActionSignature(innerTool, {
      command: args.command,
      action: args.action,
      ...(Array.isArray(args.actions) ? { actions: args.actions } : {}),
      path: args.path,
    });
  }
  if (toolName === 'box_exec' || toolName === 'await_shell') {
    const rawCmd = String(args.command ?? '').trim();
    if (isCompoundOrRedirectedShellCommand(rawCmd)) {
      return `${toolName}:compound:${sha256Hex(rawCmd).slice(0, 16)}`;
    }
    return `${toolName}:${extractCommandBinary(rawCmd)}`;
  }
  if (toolName === 'box_gui_action') {
    if (Array.isArray(args.actions)) {
      const normalizedActions = args.actions.map((step) =>
        step && typeof step === 'object'
          ? String((step as Record<string, unknown>).action ?? '').trim().toLowerCase() || 'unknown'
          : 'invalid',
      );
      return `box_gui_action:batch:${sha256Hex(JSON.stringify(normalizedActions)).slice(0, 16)}`;
    }
    return `box_gui_action:${String(args.action ?? 'default')}`;
  }
  if (
    toolName === 'box_write_file' ||
    toolName === 'box_edit_file' ||
    toolName === 'box_mkdir' ||
    toolName === 'box_read_file' ||
    toolName === 'box_list_files' ||
    toolName === 'box_glob' ||
    toolName === 'box_grep'
  ) {
    const rawPath = String(args.path ?? '/workspace').trim() || '/workspace';
    const normalizedPath = path.posix.normalize(rawPath.replace(/\\/g, '/'));
    const dir = path.posix.dirname(normalizedPath) || '/';
    return `${toolName}:${dir}`;
  }
  if (toolName.startsWith(CUA_TOOL_PREFIX) || CUA_DRIVER_TOOLS.some((t) => t.name === toolName)) {
    return toolName;
  }
  if (typeof args.action === 'string' && args.action.trim()) {
    return `${toolName}:${args.action.trim()}`;
  }
  return toolName;
}

export interface ToolExecOpts {
  conversationAgentId?: string;
  /** Keep shell execution foreground (used by silent internal peer delegations). */
  disableBackgroundShell?: boolean;
  /** Streamed ToolSearch is speculative. The owning loop activates results in replay order. */
  sessionTools?: readonly ToolSpec[];
  /** Discovery follows the same external vision filter as the live catalog. */
  modelSupportsVision?: boolean;
  /** Marks unsolicited background/proactive turns that enforce opt-in CallUser settings. */
  proactiveTurn?: boolean;
  /** Tools disabled by the calling worker are also unavailable for discovery. */
  excludedTools?: ReadonlySet<string>;
  requestId?: string;
  author?: { id: string; name: string; kind: 'agent' };
  isHiddenTurn?: boolean;
  requireVisibleReply?: boolean;
  defaultReplyTo?: string;
  targetUserEntryId?: string;
  hostApproved?: boolean;
  /** Worker runs inside an isolated git worktree where main-workspace synced attachments are absent. */
  isolatedWorktree?: boolean;
  /** Owning prompt role (e.g. 'automation') for policy inheritance across delegated workers. */
  role?: PromptRole;
  /** True when executing inside a worker/subagent session (enforces read-only memory capability). */
  isWorker?: boolean;
  /** Explicit memory capability context override for tool execution checks. */
  memoryContextKind?: MemoryContextKind;
  /** Metadata for the owning routine run when executing under AutomationScheduler (#628). */
  automationRun?: AutomationRunContext;
  /** Set after a routine approval card already expired, preventing re-prompt loops (#628). */
  approvalExpiredFallback?: boolean;
  /** Active model candidate info from the current LLM step (used by no-self-review checks). */
  activeModel?: { providerId: string; model: string; profileId?: string };
  /** Active routing scenario key for this turn/step (e.g. 'chat', 'subagent', 'automation'). */
  scenario?: string;
  signal?: AbortSignal;
  /** Optional signal to promote a running foreground shell command to background early (e.g. on user interjection). */
  promoteSignal?: AbortSignal;
  timeoutMs?: number;
}

export interface ToolRunnerAccess {
  readonly db: HostDatabase;
  readonly boxManager: BoxManager;
  readonly connectors?: ConnectorsManager;
  readonly cuaRelay?: CuaRelay;
  readonly agentMessageFn?: AgentMessageDispatchFn;
  getHooks(): ToolRunnerHooks;
  readonly pendingVoiceSyntheses: Map<string, { promise: Promise<void>; abort: AbortController }>;
  readonly liveVoiceMemoStreams: Map<string, { buffer: LiveAudioBuffer; cleanupTimer?: ReturnType<typeof setTimeout> }>;
  getToolsForAgent(agentId: string, opts?: { conversationAgentId?: string; userId?: string; modelSupportsVision?: boolean; proactiveTurn?: boolean }): ToolSpec[];
  isCuaToolName(toolName: string): boolean;
  normalizeCuaAction(toolName: string): string;
  hasConfiguredTtsEndpoint(): boolean;
  startVoiceMemoSynthesis(params: {
    convId: string;
    userId: string;
    ownerUserId: string;
    entryId: string;
    spokenText: string;
    requestedVoice?: string;
    speed?: number;
    hasConfiguredTts: boolean;
    fetchImpl?: FetchLike;
  }): Promise<void>;
  saveImageAttachment(agentId: string, userId: string, fileName: string, buf: Buffer, mimeType?: string, width?: number, height?: number, caption?: string): Promise<NonNullable<ToolExecutionResult['imageAttachment']>>;
  ensureBoxClient(agentId: string, userId?: string): Promise<BoxClientLike | null>;
  withBoxClientRetry<T>(agentId: string, userId: string | undefined, fn: (client: BoxClientLike) => Promise<T>): Promise<{ missing: true } | { missing: false; value: T }>;
  executeBoxGuiAction(client: BoxClientLike, args: Record<string, unknown>, convId?: string, userId?: string): Promise<ToolExecutionResult>;
}

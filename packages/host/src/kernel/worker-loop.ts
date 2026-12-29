import path from 'node:path';
import type { ScenarioKey } from '@rokbot/protocol';
import type { ConnectorsManager } from '../connectors/manager.js';
import type { HostDatabase } from '../storage/db.js';
import { uuid } from '../util/ids.js';
import { planContextImages } from './engine/image-context.js';
import { classifyAutoReviewAction, type AutoReviewAppliedRule, type AutoReviewCacheEntry } from './auto-review.js';
import { computeUsageCostUsd } from './model-pricing.js';
import { autoCompactionThreshold, compactMessagesInPlaceForOverflow } from './compaction.js';
import { stablePrefixMessageDigest, type SentPrefixState, type ContextPlan } from './context-planner.js';
import {
  checkForAgentMessageLooping,
  createLoopReminderMessage,
  createMaxStepsWrapUpPrompt,
  createSubagentMaxStepsFallbackText,
  classifyWorkerToolDomain,
  compareToolNames,
  createIsolatedWorktree,
  estimateChatMessagesSize,
  BROWSER_USE_SPECIALIST_TOOLS,
  COMPUTER_USE_SPECIALIST_TOOLS,
  executeToolBatch,
  filterToolsForWorkerDomain,
  formatSemanticToolStep,
  partitionDeferredTools,
  rebaseWorktreePath,
  rebaseWorktreeToolArgs,
  StreamingToolPrefetcher,
  summarizeToolDetail,
  summarizeWorktreeDiff,
  TurnStateHandle,
  WorktreePathEscapeError,
  type ContextCacheTracker,
  type SubagentRuntime,
  type SummarizationOrchestrator,
  type ToolExecutionJournal,
  type ToolSpillStore,
  type WorkingStateProjector,
  type SubagentRecord,
  type WorktreeInfo,
} from './engine/index.js';

export { rebaseWorktreePath, rebaseWorktreeToolArgs, WorktreePathEscapeError };
import { buildByteExactForkMessages, computeToolsSchemaDigest, verifyForkPrefixParity } from './engine/fork-prefix.js';
import type { PromptAssembler, PromptRole, ExecutionPromptEnv } from './prompt-assembler.js';
import { isInputTokenLimitError } from './providers/index.js';
import { ThinkTagSplitter } from './providers/think-tag-filter.js';
import type { ChatMessage, ToolCall, ToolSpec } from './providers/types.js';
import type { ModelRouter } from './router.js';
import { buildActionSignature, type ToolRunner, type ToolExecutionResult } from './tools.js';
import type { PendingWorkLedger } from './turn-continuity.js';
import type { ContextObservations } from './context-observations.js';
import type { WorkerActivity, VoiceActivity } from './worker-activity.js';
import { capToolResultContent, journaledToolResult, type ToolResultPublisher } from './tool-results.js';
import type { TurnAttachments, VisionFrame } from './turn-attachments.js';
import type { ChatHistory } from './chat-history.js';
import type { SummaryStreams } from './summary-streams.js';
import type { ApprovalCoordinator, SubagentApprovalDecision } from './approval-coordinator.js';
import { resolvePromptCacheRetentionMs } from './prompt-retention.js';

const MAX_CONCURRENT_SUBAGENTS_PER_PARENT = Math.max(
  1,
  Math.min(32, Number.parseInt(process.env.ROKBOT_MAX_CONCURRENT_SUBAGENTS ?? '8', 10) || 8),
);

// A fork inherits the parent's selection and byte ordering, never its authorization.
// Rebind selected names to current schemas after a policy, connector or plugin update.
function refreshWorkerSchemas(selected: ToolSpec[], permitted: ToolSpec[]): ToolSpec[] {
  const current = new Map(permitted.map(tool => [tool.name, tool]));
  const result: ToolSpec[] = [];
  for (const prior of selected) {
    const tool = current.get(prior.name);
    if (tool && tool.source === prior.source) result.push(tool);
  }
  return result;
}

interface WorkerLoopDeps {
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
  workingState: WorkingStateProjector;
  autoReviewCache: Map<string, AutoReviewCacheEntry>;
  isDemoLlmMode: () => boolean;
  isDualBrainFrontdeskEnabled: (userId: string, agentId?: string) => boolean;
  getSentPrefixState: (key: string) => SentPrefixState | null;
  resolvePromptBoxEnv: (agentId: string, userId?: string) => ExecutionPromptEnv;
  syncActiveProgress: (agentId: string, opts?: { publish?: boolean }) => void;
  planRequestContext: (agentId: string, messages: ChatMessage[], previous: SentPrefixState | null,
    maxContextTokens: number, signal: AbortSignal, scope: string, retentionMs: number, compactionSeq?: number) => Promise<ContextPlan>;
  results: ToolResultPublisher;
  turnAttachments: TurnAttachments;
  history: ChatHistory;
  summaries: SummaryStreams;
  approvals: ApprovalCoordinator;
}

/** Run one isolated or forked worker, including the model loop, tool journal and session checkpoints. */
export class WorkerLoop {
  constructor(private readonly deps: WorkerLoopDeps) {}

  executeSubagentLoop(params: {
    parentAgentId: string;
    conversationAgentId: string;
    userId: string;
    prompt: string;
    subagentType: PromptRole;
    maxSteps?: number;
    background: boolean;
    wakeParent?: boolean;
    fork?: boolean;
    worktree?: boolean;
    bubbleApprovals?: boolean;
    resumeSessionId?: string;
    resumeMessages?: ChatMessage[];
    existingWorktree?: WorktreeInfo;
    pinnedModelOverride?: string;
    maxTokenBudget?: number;
    timeoutMs?: number;
    origin?: 'chat' | 'voice';
    voiceCallId?: string;
    initialImages?: Array<{ mimeType: string; base64: string }>;
  }): {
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
  } {
    const speaker = this.deps.db.getAgentRecord(params.parentAgentId) ?? this.deps.db.getAgentRecord(params.conversationAgentId);
    if (!speaker) {
      const missingId = `sub-missing-${uuid().slice(0, 8)}`;
      const fallbackRec: SubagentRecord = {
        id: missingId,
        parentAgentId: params.parentAgentId,
        conversationAgentId: params.conversationAgentId,
        subagentType: params.subagentType,
        prompt: params.prompt,
        status: 'error',
        startedAtMs: Date.now(),
        endedAtMs: Date.now(),
        stepsCompleted: 0,
        error: `unknown agent: ${params.parentAgentId}`,
        background: params.background,
      };
      return {
        record: fallbackRec,
        promise: Promise.resolve({
          ok: false,
          result: '',
          error: fallbackRec.error,
          subagentId: missingId,
        }),
      };
    }

    if (
      !params.resumeSessionId &&
      this.deps.subagents.listRunningSubagents(params.parentAgentId).length >= MAX_CONCURRENT_SUBAGENTS_PER_PARENT
    ) {
      const limitId = `sub-limit-${uuid().slice(0, 8)}`;
      const limitErr = `Concurrent subagent limit reached (${MAX_CONCURRENT_SUBAGENTS_PER_PARENT} running for this agent). Wait for an active subagent to finish first.`;
      const limitRec: SubagentRecord = {
        id: limitId,
        parentAgentId: params.parentAgentId,
        conversationAgentId: params.conversationAgentId,
        subagentType: params.subagentType,
        prompt: params.prompt,
        status: 'error',
        startedAtMs: Date.now(),
        endedAtMs: Date.now(),
        stepsCompleted: 0,
        error: limitErr,
        background: params.background,
      };
      return {
        record: limitRec,
        promise: Promise.resolve({
          ok: false,
          result: '',
          error: limitErr,
          subagentId: limitId,
        }),
      };
    }

    const conv = this.deps.db.getAgentRecord(params.conversationAgentId) ?? speaker;
    const isFork = params.fork === true;
    const configuredCuaRoute = this.deps.db.getModelConfigRow().config.scenarioRoutes?.computerUse;
    const subScenario: ScenarioKey | undefined = isFork
      ? undefined
      : params.subagentType === 'computerUse' && configuredCuaRoute?.profileId
        ? 'computerUse'
        : 'subagent';
    let routeSnapshot = this.deps.router.snapshotRoute(speaker.id, subScenario);
    let subCandidate = this.deps.router.resolveCandidates(speaker.id, subScenario, routeSnapshot)[0];
    const cachedForkParent = isFork ? this.deps.getSentPrefixState(`${conv.id}:${speaker.id}:chat`) : null;
    let pinnedModel =
      params.pinnedModelOverride ?? (isFork && cachedForkParent?.model ? cachedForkParent.model : subCandidate?.model);
    const computeSubFastEffortOverride = (cand: typeof subCandidate): string | undefined => {
      if (isFork) return undefined;
      if (params.subagentType !== 'computerUse' || process.env.ROKBOT_CUA_FAST_EFFORT === '0') return undefined;
      if (subScenario === 'computerUse' && configuredCuaRoute?.effort && configuredCuaRoute.effort !== 'default') {
        return undefined;
      }
      const curEffort = String(cand?.effort ?? '').toLowerCase();
      // Respect explicit user-selected effort (e.g. medium/high/xhigh/max/ultra/persistent) unless force-overridden.
      if (
        process.env.ROKBOT_CUA_FAST_EFFORT !== 'force' &&
        curEffort !== '' &&
        curEffort !== 'default' &&
        curEffort !== 'auto'
      ) {
        return undefined;
      }
      if (curEffort === 'none' || curEffort === 'minimal' || curEffort === 'low') return undefined;
      if (cand?.efforts?.includes('low')) return 'low';
      return undefined;
    };
    let subFastEffortOverride: string | undefined = computeSubFastEffortOverride(subCandidate);
    const excludedTools = new Set([
      'Task',
      'spawn_subagent',
      'await_subagent',
      'steer_subagent',
      'stop_subagent',
      'DispatchWorkerTask',
      'MessageWorker',
      'CancelWorker',
      'emit_widget',
      'emit_user_form',
      'RunRalphLoop',
    ]);
    let subToolCount = 0;
    let totalSubTokens = 0;
    let subStepsCompleted = 0;
    const subStartedAtMs = Date.now();
    let activeWorktree: WorktreeInfo | undefined = params.existingWorktree;
    let worktreeMainWorkspaceRoot: string | undefined;
    let worktreeDiff: { changedFiles: string[]; diffStat: string } | undefined;
    const worktreeArgs = ({ name, arguments: args }: ToolCall) => {
      const root = activeWorktree?.worktreePath;
      if (!root) return args;
      return rebaseWorktreeToolArgs(name, args, root, {
        ...(worktreeMainWorkspaceRoot ? { mainWorkspaceRoot: worktreeMainWorkspaceRoot } : {}),
      });
    };

    const persistSession = (
      subId: string,
      startedAtMs: number,
      status: string,
      msgs: ChatMessage[],
      stepsCompleted: number,
      extra?: { result?: string; error?: string; endedAtMs?: number },
    ) => {
      if (!this.deps.db.db.open) return;
      try {
        const persistedMsgs = msgs.length > 160 ? [msgs[0]!, ...msgs.slice(-159)] : msgs;
        this.deps.db.upsertSubagentSession({
          id: subId,
          parentAgentId: params.parentAgentId,
          conversationAgentId: conv.id,
          subagentType: params.subagentType,
          prompt: params.prompt,
          status,
          ...(pinnedModel ? { model: pinnedModel } : {}),
          messagesJson: JSON.stringify(persistedMsgs),
          ...(extra?.result !== undefined ? { result: extra.result.slice(0, 64_000) } : {}),
          ...(extra?.error !== undefined ? { error: extra.error.slice(0, 4_000) } : {}),
          stepsCompleted,
          tokensUsed: totalSubTokens,
          ...(activeWorktree
            ? {
                worktreePath: activeWorktree.worktreePath,
                worktreeBranch: activeWorktree.branch,
                baseCommit: activeWorktree.baseCommit,
              }
            : {}),
          background: params.background,
          startedAtMs,
          ...(extra?.endedAtMs !== undefined ? { endedAtMs: extra.endedAtMs } : {}),
        });
        if (status !== 'running') {
          this.deps.db.pruneOldSubagentSessions(params.parentAgentId, 50);
        }
      } catch {
        // best-effort persistence
      }
    };

    const { record, promise } = this.deps.subagents.registerAndRun(
      {
        ...(params.resumeSessionId ? { id: params.resumeSessionId } : {}),
        parentAgentId: params.parentAgentId,
        conversationAgentId: conv.id,
        subagentType: params.subagentType,
        prompt: params.prompt,
        model: pinnedModel,
        background: params.background,
        ...(params.origin ? { origin: params.origin } : {}),
        ...(params.voiceCallId ? { voiceCallId: params.voiceCallId } : {}),
      },
      async (ctx) => {
        const shouldAdaptRoute =
          !isFork && !params.resumeSessionId && !params.pinnedModelOverride && subScenario !== 'computerUse';
        const shouldPreclassifyDomain =
          !(params.resumeMessages && params.resumeMessages.length > 0) &&
          (!isFork || (this.deps.isDualBrainFrontdeskEnabled(params.userId, conv.id) && !conv.isGroup));
        const [adaptedSnapshotRes, preclassifiedDomain] = await Promise.all([
          shouldAdaptRoute
            ? this.deps.router
                .resolveWorkerAdaptiveRouteSnapshot(speaker.id, params.prompt, {
                  baseScenario: subScenario,
                  signal: ctx.signal,
                  timeoutMs: 600,
                })
                .catch(() => null)
            : Promise.resolve(null),
          shouldPreclassifyDomain
            ? (async () => {
                const domainGate =
                  !this.deps.isDemoLlmMode() &&
                  this.deps.db.getModelConfigRow().config.scenarioRoutes?.decisionGate?.profileId
                    ? await this.deps.router.resolveDecisionProvider({ scenario: 'decisionGate' }).catch(() => null)
                    : null;
                return await classifyWorkerToolDomain({
                  promptText: params.prompt,
                  subagentType: params.subagentType,
                  decisionProvider: domainGate?.provider ?? null,
                  timeoutMs: 450,
                  signal: ctx.signal,
                });
              })()
            : Promise.resolve('GENERAL' as const),
        ]);
        if (adaptedSnapshotRes?.adaptiveTier) {
          routeSnapshot = adaptedSnapshotRes;
          subCandidate = this.deps.router.resolveCandidates(speaker.id, subScenario, routeSnapshot)[0];
          pinnedModel = subCandidate?.model ?? pinnedModel;
          subFastEffortOverride = computeSubFastEffortOverride(subCandidate);
          record.model = pinnedModel;
        }
        const boxEnv = this.deps.resolvePromptBoxEnv(conv.id, params.userId);
        const subVisionSupported = subCandidate?.supportsVision === true;
        const timeoutMs = params.timeoutMs ?? (params.background ? 600_000 : 300_000);
        const shouldBubbleApprovals = params.bubbleApprovals === true;
        let deadlineMs = Date.now() + Math.max(5_000, timeoutMs);

        if (params.worktree === true && !activeWorktree && boxEnv.boxWorkspaceRoot) {
          try {
            activeWorktree = await createIsolatedWorktree(boxEnv.boxWorkspaceRoot, ctx.subagentId);
          } catch {
            // Non-git workspace or worktree error: fall back cleanly to normal workspace
          }
        }
        if (activeWorktree) {
          worktreeMainWorkspaceRoot =
            activeWorktree.repoRoot &&
            path.resolve(activeWorktree.repoRoot) !== path.resolve(activeWorktree.worktreePath)
              ? activeWorktree.repoRoot
              : boxEnv.boxWorkspaceRoot;
        }

        const worktreeNotice = activeWorktree
          ? `\n\n[Isolated git worktree active: path=\`${activeWorktree.worktreePath}\`, branch=\`${activeWorktree.branch}\`. Make edits inside this worktree so you do not conflict with sibling agents.]`
          : '';

        let messages: ChatMessage[];
        let tools: ToolSpec[];
        let initialForkSentState: SentPrefixState | null = null;
        let shareParentCacheKey = false;
        const readPermitted = () => this.deps.tools.getToolsForAgent(speaker.id, {
          conversationAgentId: conv.id,
          userId: params.userId,
          modelSupportsVision: subVisionSupported,
        });
        let allPermitted = readPermitted();
        const buildWorkerCandidateTools = (useDomainFilter: boolean): ToolSpec[] => {
          const base = allPermitted.filter((t) => !excludedTools.has(t.name));
          if (!useDomainFilter) return base;
          const filtered = filterToolsForWorkerDomain(base, preclassifiedDomain);
          const toolSearchSpec = base.find((t) => t.name === 'ToolSearch');
          if (toolSearchSpec && !filtered.some((t) => t.name === 'ToolSearch')) {
            return [...filtered, toolSearchSpec];
          }
          return filtered;
        };
        const getWorkerActivatedTools = (): Set<string> => {
          const activated = this.deps.history.getEffectiveActivatedTools(conv.id);
          if (params.subagentType === 'computerUse') {
            for (const name of COMPUTER_USE_SPECIALIST_TOOLS) activated.add(name);
          } else if (params.subagentType === 'browserUse') {
            for (const name of BROWSER_USE_SPECIALIST_TOOLS) activated.add(name);
          }
          return activated;
        };
        if (params.resumeMessages && params.resumeMessages.length > 0) {
          messages = params.resumeMessages.map((m) => ({ ...m }));
          // Restore discoveries from the worker's own retained tool results.
          // Rebind names to current permissions, never replay stored schemas.
          const activated = isFork ? this.deps.history.getEffectiveActivatedTools(conv.id) : getWorkerActivatedTools();
          for (const message of messages) {
            if (message.role !== 'tool' || message.name !== 'ToolSearch' || message.isError) continue;
            try {
              const result = JSON.parse(message.content);
              if (result?.ok && Array.isArray(result.activated)) {
                for (const name of result.activated) {
                  if (typeof name === 'string' && !excludedTools.has(name)) activated.add(name);
                }
              }
            } catch { /* A truncated or spilled result can be looked up again. */ }
          }
          tools = partitionDeferredTools(
            isFork ? allPermitted : buildWorkerCandidateTools(false),
            activated,
            this.deps.history.getDeferredPartitionOptions(conv.id, speaker),
          ).activeTools;
        } else if (isFork) {
          const parentDualBrain = this.deps.isDualBrainFrontdeskEnabled(params.userId, conv.id) && !conv.isGroup;
          const cachedParent = this.deps.getSentPrefixState(`${conv.id}:${speaker.id}:chat`);
          const parentMsgs =
            cachedParent && cachedParent.messages.length > 0
              ? cachedParent.messages.map((m) => ({ ...m }))
              : planContextImages(this.deps.history.buildChatHistory(conv.id, speaker, {
                  role: 'parent',
                  userId: params.userId,
                  includeUserTimestamps: true,
                  pinSystemBaseline: true,
                  deferImageReads: true,
                }));
          if (parentDualBrain) {
            // In Dual-Brain mode the parent prompt carries DUAL_BRAIN_FRONTDESK_DIRECTIVE and a slimmed toolset;
            // assemble a proper worker prompt with a concise recent text tail instead of inheriting mismatched schemas.
            const assembled = this.deps.prompts.assemble({
              role: params.subagentType,
              speaker,
              conversation: conv,
              userId: params.userId,
              isGroup: false,
              scenario: subScenario,
              modelSupportsVision: subVisionSupported,
              ...boxEnv,
              permittedTools: allPermitted,
            });
            const recentTail = parentMsgs
              .filter(
                (m) =>
                  (m.role === 'user' || m.role === 'assistant') &&
                  typeof m.content === 'string' &&
                  m.content.trim().length > 0 &&
                  !(m.role === 'assistant' && Array.isArray(m.toolCalls) && m.toolCalls.length > 0),
              )
              .slice(-8)
              .map((m) => ({ role: m.role, content: m.content } as ChatMessage));
            const initialImgs =
              subVisionSupported && Array.isArray(params.initialImages) && params.initialImages.length > 0
                ? params.initialImages.slice(-2)
                : undefined;
            messages = [
              { role: 'system', content: assembled.prompt },
              ...recentTail,
              {
                role: 'user',
                content: `[Forked worker task — complete ONLY this focused subtask directly and return a concise result. Do not spawn further subagents.]${worktreeNotice}\n\n${params.prompt}`,
                ...(initialImgs ? { images: initialImgs } : {}),
              },
            ];
            tools = filterToolsForWorkerDomain(
              allPermitted.filter((t) => !excludedTools.has(t.name)),
              preclassifiedDomain,
            ).sort(compareToolNames);
          } else {
            const initialImgs =
              subVisionSupported && Array.isArray(params.initialImages) && params.initialImages.length > 0
                ? params.initialImages.slice(-2)
                : undefined;
            messages = buildByteExactForkMessages({
              parentMessages: parentMsgs,
              taskPrompt: params.prompt,
              worktreeNotice,
              ...(initialImgs ? { initialImages: initialImgs } : {}),
            });
            // Keep the parent's recursive tools masked at execution, preserving a warm fork when policy is unchanged.
            const fallbackParentTools = partitionDeferredTools(
              allPermitted,
              this.deps.history.getEffectiveActivatedTools(conv.id),
              this.deps.history.getDeferredPartitionOptions(conv.id, speaker),
            ).activeTools;
            tools =
              cachedParent?.tools && cachedParent.tools.length > 0
                ? refreshWorkerSchemas(cachedParent.tools, allPermitted)
                : fallbackParentTools;
            const parity = verifyForkPrefixParity({
              parentMessages: parentMsgs,
              forkMessages: messages,
              parentTools: cachedParent?.tools && cachedParent.tools.length > 0 ? cachedParent.tools : fallbackParentTools,
              forkTools: tools,
            });
            this.deps.observations.lastForkParityByAgent.set(conv.id, {
              ...parity,
              atMs: Date.now(),
              subagentId: ctx.subagentId,
            });
            shareParentCacheKey = parity.parityOk;
            if (cachedParent && cachedParent.messages.length > 0) {
              initialForkSentState = {
                sourceHashes: cachedParent.messages.map(stablePrefixMessageDigest),
                messages: cachedParent.messages.map((m) => ({ ...m })),
                rebuiltTokens: cachedParent.rebuiltTokens,
                appends: cachedParent.appends,
                ...(cachedParent.tools ? { tools } : {}),
                ...(cachedParent.model ? { model: cachedParent.model } : {}),
                ...(cachedParent.providerId ? { providerId: cachedParent.providerId } : {}),
              };
            }
          }
        } else {
          const workerPartitioned = partitionDeferredTools(
            buildWorkerCandidateTools(true),
            getWorkerActivatedTools(),
            this.deps.history.getDeferredPartitionOptions(conv.id, speaker),
          );
          const assembled = this.deps.prompts.assemble({
            role: params.subagentType,
            speaker,
            conversation: conv,
            userId: params.userId,
            isGroup: false,
            scenario: subScenario,
            modelSupportsVision: subVisionSupported,
            ...boxEnv,
            permittedTools: allPermitted,
            extraRuntimeSections: this.deps.history.buildExtraRuntimeSections(conv.id, workerPartitioned.deferredCatalog, {
              speaker,
            }),
          });
          const initialImgs =
            subVisionSupported && Array.isArray(params.initialImages) && params.initialImages.length > 0
              ? params.initialImages.slice(-2)
              : undefined;
          messages = [
            { role: 'system', content: assembled.prompt },
            {
              role: 'user',
              content: `${params.prompt}${worktreeNotice}`,
              ...(initialImgs ? { images: initialImgs } : {}),
            },
          ];
          tools = workerPartitioned.activeTools;
        }

        const maxSteps = Math.max(1, Math.min(64, params.maxSteps ?? 24));
        const subWindowLimit = subCandidate?.contextWindowTokens ?? 128_000;
        const autoCompactWorker = autoCompactionThreshold(subCandidate) > 0;
        const turnState = new TurnStateHandle({ maxSteps });
        let finalText = '';
        let loopBrokeEarly = false;
        let lastStepExecutedToolCalls = false;
        let lastCandidateInfo = {
          providerId: subCandidate?.providerId ?? 'prov-default',
          profileId: subCandidate?.profileId ?? 'prof-default',
          model: pinnedModel ?? 'unknown',
        };
        persistSession(ctx.subagentId, subStartedAtMs, 'running', messages, 0);

        // Pre-step semantic compaction when resuming a heavy sticky worker (> 70% window).
        if (
          autoCompactWorker &&
          params.resumeMessages &&
          params.resumeMessages.length > 0 &&
          estimateChatMessagesSize(messages).tokens >= Math.floor(subWindowLimit * 0.7)
        ) {
          const preCompacted = await compactMessagesInPlaceForOverflow({
            agentId: conv.id,
            messages,
            attempt: 1,
            summarizer: this.deps.summarizer,
            useLlm: !this.deps.isDemoLlmMode(),
            streamSummaryFn: this.deps.isDemoLlmMode() ? undefined : (p) => this.deps.summaries.streamSummaryText(p),
          });
          if (preCompacted) {
            messages.splice(0, messages.length, ...preCompacted.messages);
            this.deps.observations.lastObservedWorkerContext.delete(ctx.subagentId);
            persistSession(ctx.subagentId, subStartedAtMs, 'running', messages, 0);
          }
        }

        let workerOverflowRetries = 0;
        const MAX_WORKER_OVERFLOW_RETRIES = 2;
        let workerSentState: SentPrefixState | null = initialForkSentState;
        let workerCompactionSeq = 0;
        const subApiFormat = subCandidate?.provider?.apiFormat ?? subCandidate?.providerConfig?.apiFormat ?? '';
        const planWorker = () => this.deps.planRequestContext(
          conv.id, messages, workerSentState, subWindowLimit, ctx.signal,
          `${lastCandidateInfo.providerId}\n${lastCandidateInfo.model}`,
          resolvePromptCacheRetentionMs(subApiFormat, lastCandidateInfo.model), workerCompactionSeq,
        );
        for (turnState.stepIndex = 0; turnState.stepIndex < turnState.maxSteps; turnState.stepIndex++) {
          lastStepExecutedToolCalls = false;
          if (ctx.signal.aborted) {
            persistSession(ctx.subagentId, subStartedAtMs, 'aborted', messages, subStepsCompleted, {
              endedAtMs: Date.now(),
            });
            return { ok: false, result: '', aborted: true };
          }
          if (Date.now() > deadlineMs) {
            const msg = `Subagent exceeded wall-clock timeout (${Math.round(timeoutMs / 1000)}s).`;
            persistSession(ctx.subagentId, subStartedAtMs, 'error', messages, subStepsCompleted, {
              error: msg,
              endedAtMs: Date.now(),
            });
            return { ok: false, result: finalText, error: msg };
          }
          if (params.maxTokenBudget && totalSubTokens >= params.maxTokenBudget) {
            const msg = `Subagent exceeded token budget (${totalSubTokens} / ${params.maxTokenBudget}).`;
            persistSession(ctx.subagentId, subStartedAtMs, 'error', messages, subStepsCompleted, {
              error: msg,
              endedAtMs: Date.now(),
            });
            return { ok: false, result: finalText, error: msg };
          }
          const steers = ctx.drainSteers();
          for (const steerText of steers) {
            messages.push({
              role: 'user',
              content: `[Steering instruction from parent]: ${steerText}`,
            });
          }

          let textAccum = '';
          let sawUsage = false;
          const stepStartMs = Date.now();
          let stepFirstTokenMs: number | null = null;
          const toolCalls: ToolCall[] = [];
          const subThinkSplitter = new ThinkTagSplitter();
          const subPrefetcher = new StreamingToolPrefetcher<ToolExecutionResult>({
            maxConcurrency: 8,
            isReadOnly: (tc) =>
              !excludedTools.has(tc.name) &&
              this.deps.tools.isReadOnlyTool(speaker.id, tc.name, tc.arguments, { userId: params.userId }),
          });
          let workerPlan = await planWorker();
          if (autoCompactWorker && estimateChatMessagesSize(workerPlan.messages).tokens >= Math.floor(subWindowLimit * 0.78)) {
            const compacted = await compactMessagesInPlaceForOverflow({
              agentId: conv.id,
              messages: workerPlan.messages,
              attempt: 1,
              summarizer: this.deps.summarizer,
              useLlm: !this.deps.isDemoLlmMode(),
              streamSummaryFn: this.deps.isDemoLlmMode() ? undefined : (p) => this.deps.summaries.streamSummaryText(p),
            });
            if (compacted) {
              messages.splice(0, messages.length, ...compacted.messages);
              workerCompactionSeq++;
              workerPlan = await planWorker();
              this.deps.observations.lastObservedWorkerContext.delete(ctx.subagentId);
            }
          }
          const current = readPermitted();
          if (current.length !== allPermitted.length || current.some((tool, i) => tool !== allPermitted[i])) {
            allPermitted = current;
            const refreshed = refreshWorkerSchemas(tools, current);
            // A catalog eviction can change object identities without changing
            // the wire schema. Only a real change ends parent cache sharing.
            if (shareParentCacheKey && computeToolsSchemaDigest(refreshed) !== computeToolsSchemaDigest(tools)) {
              shareParentCacheKey = false;
            }
            tools = refreshed;
          }
          const prevWorkerObs = this.deps.observations.lastObservedWorkerContext.get(ctx.subagentId);
          if (prevWorkerObs) {
            this.deps.observations.lastObservedWorkerContext.set(ctx.subagentId, { ...prevWorkerObs, inFlight: true });
          } else {
            this.deps.observations.lastObservedWorkerContext.set(ctx.subagentId, {
              inputTokens: estimateChatMessagesSize(workerPlan.messages).tokens,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              outputTokens: 0,
              contextWindowTokens: subWindowLimit,
              model: lastCandidateInfo.model,
              providerId: lastCandidateInfo.providerId,
              observedAtMs: Date.now(),
              inFlight: true,
            });
          }
          try {
            for await (const { event, candidate } of this.deps.router.streamWithFallback(
              speaker.id,
              {
                messages: workerPlan.messages,
                tools,
                toolOrder: 'session',
                ...(subFastEffortOverride ? { effort: subFastEffortOverride } : {}),
                signal: ctx.signal,
                metadata: {
                  agentId: conv.id,
                  botId: speaker.id,
                  botName: speaker.name,
                  subagentType: params.subagentType,
                  subagentId: ctx.subagentId,
                  ...(shareParentCacheKey ? { forkShareParentCache: true } : {}),
                },
              },
              subScenario,
              routeSnapshot,
              workerPlan.selectMessagesForProvider,
            )) {
              lastCandidateInfo = {
                providerId: candidate.providerId,
                profileId: candidate.profileId,
                model: candidate.model,
              };
              if (event.type === 'discard-prefix-as-reasoning') {
                textAccum = '';
              } else if (event.type === 'text') {
                if (stepFirstTokenMs === null && event.delta.length > 0) stepFirstTokenMs = Date.now();
                for (const part of subThinkSplitter.push(event.delta)) {
                  if (part.type === 'discard-prefix-as-reasoning') textAccum = '';
                  else if (part.type === 'text') textAccum += part.delta;
                }
              } else if (event.type === 'tool-call') {
                if (stepFirstTokenMs === null) stepFirstTokenMs = Date.now();
                for (const part of subThinkSplitter.finish()) {
                  if (part.type === 'discard-prefix-as-reasoning') textAccum = '';
                  else if (part.type === 'text') textAccum += part.delta;
                }
                toolCalls.push(event.call);
                if (!excludedTools.has(event.call.name)) {
                  let pfArgs: Record<string, unknown> | null = null;
                  try {
                    pfArgs = worktreeArgs(event.call);
                  } catch {
                    // Reject escaping worktree paths cleanly during tool execution.
                  }
                  if (pfArgs) {
                    const preRev = this.deps.tools.checkAutoReview(
                      speaker.id,
                      params.userId,
                      event.call.name,
                      pfArgs,
                    );
                    const canPf = !preRev.required && !preRev.blocked && !ctx.signal.aborted;
                    const argsForPrefetch = pfArgs;
                    subPrefetcher.maybePrefetch(event.call, canPf, () =>
                      this.deps.tools.execute(speaker.id, params.userId, event.call.name, argsForPrefetch, {
                        conversationAgentId: conv.id,
                        sessionTools: tools,
                        hostApproved: true,
                        signal: ctx.signal,
                      }),
                    );
                  }
                }
              } else if (event.type === 'usage') {
                sawUsage = true;
                const u = event.usage;
                totalSubTokens +=
                  u.input + u.output + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0) + (u.reasoning ?? 0);
                this.deps.observations.lastObservedWorkerContext.set(ctx.subagentId, {
                  inputTokens: u.input,
                  cacheReadTokens: u.cacheRead ?? 0,
                  cacheWriteTokens: u.cacheWrite ?? 0,
                  outputTokens: u.output,
                  contextWindowTokens: subWindowLimit,
                  model: lastCandidateInfo.model,
                  providerId: lastCandidateInfo.providerId,
                  observedAtMs: Date.now(),
                  inFlight: true,
                });
                const costUsd = computeUsageCostUsd(
                  {
                    inputTokens: u.input,
                    outputTokens: u.output,
                    cachedTokens: u.cacheRead,
                    cacheWriteTokens: u.cacheWrite,
                  },
                  this.deps.router.getPricingForModel(lastCandidateInfo.model, {
                    providerId: lastCandidateInfo.providerId,
                    profileId: lastCandidateInfo.profileId,
                  }),
                );
                this.deps.db.recordUsage({
                  userId: params.userId,
                  agentId: conv.id,
                  subagentId: ctx.subagentId,
                  providerId: lastCandidateInfo.providerId,
                  profileId: lastCandidateInfo.profileId,
                  model: lastCandidateInfo.model,
                  kind: 'subagent',
                  input: u.input,
                  output: u.output,
                  cacheRead: u.cacheRead,
                  cacheWrite: u.cacheWrite,
                  reasoning: u.reasoning,
                  latencyMs: Math.max(1, Date.now() - stepStartMs),
                  ttftMs: stepFirstTokenMs !== null ? Math.max(0, stepFirstTokenMs - stepStartMs) : undefined,
                  generationMs: stepFirstTokenMs !== null ? Math.max(1, Date.now() - stepFirstTokenMs) : undefined,
                  ...(costUsd !== null ? { costUsd } : {}),
                });
              }
            }
          } catch (streamErr) {
            subPrefetcher.discardAll();
            if (ctx.signal.aborted) {
              persistSession(ctx.subagentId, subStartedAtMs, 'aborted', messages, subStepsCompleted, {
                endedAtMs: Date.now(),
              });
              return { ok: false, result: '', aborted: true };
            }
            const errMsg = streamErr instanceof Error ? streamErr.message : String(streamErr);
            const errStatus =
              streamErr && typeof streamErr === 'object' && 'status' in streamErr
                ? Number((streamErr as { status?: unknown }).status)
                : undefined;
            const errCode =
              streamErr && typeof streamErr === 'object' && 'code' in streamErr
                ? String((streamErr as { code?: unknown }).code ?? '')
                : undefined;
            if (
              textAccum.trim().length === 0 &&
              toolCalls.length === 0 &&
              autoCompactWorker &&
              workerOverflowRetries < MAX_WORKER_OVERFLOW_RETRIES &&
              isInputTokenLimitError({ status: errStatus, code: errCode, message: errMsg })
            ) {
              workerOverflowRetries += 1;
              const compacted = await compactMessagesInPlaceForOverflow({
                agentId: conv.id,
                messages,
                attempt: workerOverflowRetries,
                summarizer: this.deps.summarizer,
                useLlm: !this.deps.isDemoLlmMode(),
                streamSummaryFn: this.deps.isDemoLlmMode() ? undefined : (p) => this.deps.summaries.streamSummaryText(p),
              });
              if (compacted) {
                messages.splice(0, messages.length, ...compacted.messages);
                workerSentState = null;
                workerCompactionSeq++;
                this.deps.observations.lastObservedWorkerContext.delete(ctx.subagentId);
                persistSession(ctx.subagentId, subStartedAtMs, 'running', messages, subStepsCompleted);
                turnState.stepIndex = Math.max(-1, turnState.stepIndex - 1);
                continue;
              }
            }
            persistSession(ctx.subagentId, subStartedAtMs, 'error', messages, subStepsCompleted, {
              error: errMsg,
              endedAtMs: Date.now(),
            });
            return { ok: false, result: finalText, error: errMsg };
          }
          for (const part of subThinkSplitter.finish()) {
            if (part.type === 'discard-prefix-as-reasoning') textAccum = '';
            else if (part.type === 'text') textAccum += part.delta;
          }
          if (!sawUsage && (textAccum.length > 0 || toolCalls.length > 0)) {
            const estIn = Math.max(16, Math.ceil(estimateChatMessagesSize(workerPlan.messages).tokens));
            const estOut = Math.max(8, Math.ceil(textAccum.length / 4));
            totalSubTokens += estIn + estOut;
            this.deps.db.recordUsage({
              userId: params.userId,
              agentId: conv.id,
              subagentId: ctx.subagentId,
              providerId: lastCandidateInfo.providerId,
              profileId: lastCandidateInfo.profileId,
              model: lastCandidateInfo.model,
              kind: 'subagent',
              input: estIn,
              output: estOut,
              latencyMs: Math.max(1, Date.now() - stepStartMs),
              ttftMs: stepFirstTokenMs !== null ? Math.max(0, stepFirstTokenMs - stepStartMs) : undefined,
              generationMs: stepFirstTokenMs !== null ? Math.max(1, Date.now() - stepFirstTokenMs) : undefined,
            });
          }

          workerSentState = workerPlan.nextSentState;
          this.deps.contextCacheTracker.record(
            { scope: `${lastCandidateInfo.providerId}\n${lastCandidateInfo.model}`, prefixMessages: workerPlan.messages },
            this.deps.observations.lastObservedWorkerContext.get(ctx.subagentId)?.cacheReadTokens,
          );
          ctx.recordStep();
          subStepsCompleted += 1;
          if (textAccum.trim()) finalText = textAccum.trim();
          if (toolCalls.length === 0 || ctx.signal.aborted) {
            subPrefetcher.discardAll();
            loopBrokeEarly = true;
            break;
          }

          messages.push({ role: 'assistant', content: textAccum, toolCalls });
          const subVisionFrames: VisionFrame[] = [];
          const subJournalTurnId = `${ctx.subagentId}:step-${turnState.stepIndex}`;

          try {
            await executeToolBatch<{ execRes: ToolExecutionResult }>(toolCalls, {
              maxConcurrency: 8,
              isConcurrentSafe: (tc) => {
                if (excludedTools.has(tc.name)) return false;
                let effArgs: Record<string, unknown>;
                try {
                  effArgs = worktreeArgs(tc);
                } catch {
                  return false;
                }
                if (!this.deps.tools.isReadOnlyTool(speaker.id, tc.name, effArgs, { userId: params.userId })) {
                  return false;
                }
                const pre = this.deps.tools.checkAutoReview(speaker.id, params.userId, tc.name, effArgs);
                return !pre.required && !pre.blocked;
              },
              executeOne: async (tc) => {
                if (ctx.signal.aborted) {
                  return {
                    status: 'completed',
                    outcome: {
                      toolCall: tc,
                      index: 0,
                      result: {
                        execRes: {
                          output: { error: 'Subagent aborted', aborted: true, toolName: tc.name },
                          isError: true,
                        },
                      },
                      isError: true,
                      classification: 'aborted',
                    },
                  };
                }
                if (excludedTools.has(tc.name)) {
                  return {
                    status: 'completed',
                    outcome: {
                      toolCall: tc,
                      index: 0,
                      result: {
                        execRes: {
                          output: { error: `Tool ${tc.name} is disabled inside ${isFork ? 'forked subagents' : 'subagents'}` },
                          isError: true,
                        },
                      },
                      isError: true,
                      classification: 'permission',
                    },
                  };
                }
                let effectiveArgs: Record<string, unknown>;
                try {
                  effectiveArgs = worktreeArgs(tc);
                } catch (err) {
                  return {
                    status: 'completed',
                    outcome: {
                      toolCall: tc,
                      index: 0,
                      result: {
                        execRes: {
                          output: {
                            error: err instanceof Error ? err.message : String(err),
                            code: err instanceof WorktreePathEscapeError ? err.code : 'invalid_worktree_path',
                            toolName: tc.name,
                          },
                          isError: true,
                        },
                      },
                      isError: true,
                      classification: 'permission',
                    },
                  };
                }
                let review = this.deps.tools.checkAutoReview(speaker.id, params.userId, tc.name, effectiveArgs);
                let reviewMeta:
                  | {
                      blockedEffect?: string;
                      actionDescription?: string;
                      proposedAllowRule?: string;
                      proposedAllowRuleReplaces?: string;
                      appliedRules?: AutoReviewAppliedRule[];
                    }
                  | undefined;
                const isReadOnlyBoxGuiSub =
                  tc.name === 'box_gui_action' &&
                  !Array.isArray(effectiveArgs?.actions) &&
                  ['screen', 'windows', 'active_window', 'ui_tree'].includes(String(effectiveArgs?.action ?? ''));
                if (
                  !review.required &&
                  !review.blocked &&
                  (tc.name === 'box_exec' ||
                    tc.name === 'await_shell' ||
                    tc.name === 'box_write_file' ||
                    tc.name === 'box_edit_file' ||
                    tc.name === 'box_apply_patch' ||
                    tc.name === 'box_apply_edits' ||
                    (tc.name === 'box_gui_action' && !isReadOnlyBoxGuiSub))
                ) {
                  const llmReview = await classifyAutoReviewAction({
                    db: this.deps.db,
                    connectors: this.deps.connectors,
                    router: this.deps.router,
                    agentId: speaker.id,
                    userId: params.userId,
                    toolName: tc.name,
                    args: effectiveArgs,
                    cache: this.deps.autoReviewCache,
                  });
                  if (llmReview.decision === 'block') {
                    review = {
                      required: false,
                      blocked: true,
                      approvalType: 'auto-review-approval',
                      actionSignature: '',
                      reason: llmReview.reason,
                    };
                  } else if (llmReview.source === 'heuristic' || llmReview.source === 'llm') {
                    review = {
                      required: llmReview.decision === 'ask',
                      blocked: false,
                      approvalType: 'auto-review-approval',
                      actionSignature: buildActionSignature(tc.name, effectiveArgs),
                      reason: llmReview.reason,
                    };
                    reviewMeta = {
                      ...(llmReview.blockedEffect ? { blockedEffect: llmReview.blockedEffect } : {}),
                      ...(llmReview.actionDescription ? { actionDescription: llmReview.actionDescription } : {}),
                      ...(llmReview.proposedAllowRule ? { proposedAllowRule: llmReview.proposedAllowRule } : {}),
                      ...(llmReview.proposedAllowRuleReplaces
                        ? { proposedAllowRuleReplaces: llmReview.proposedAllowRuleReplaces }
                        : {}),
                      ...(llmReview.appliedRules && llmReview.appliedRules.length > 0
                        ? { appliedRules: llmReview.appliedRules }
                        : {}),
                    };
                  }
                }
                if (review.blocked) {
                  return {
                    status: 'completed',
                    outcome: {
                      toolCall: tc,
                      index: 0,
                      result: {
                        execRes: {
                          output: {
                            error: review.reason ?? 'Blocked',
                            toolName: tc.name,
                          },
                          isError: true,
                        },
                      },
                      isError: true,
                      classification: 'permission',
                    },
                  };
                }
                if (review.required) {
                  if (shouldBubbleApprovals) {
                    // Drop unconsumed read-only prefetches; already-running read-only calls stay tied to ctx.signal.
                    subPrefetcher.discardAll();
                    const approvalTc = effectiveArgs === tc.arguments ? tc : { ...tc, arguments: effectiveArgs };
                    const { cardId, approvalTargetId } = this.deps.approvals.emitApprovalRequest({
                      conv,
                      speaker,
                      userId: params.userId,
                      requestId: ctx.subagentId,
                      journalTurnId: subJournalTurnId,
                      tc: approvalTc,
                      review: {
                        approvalType: review.approvalType,
                        actionSignature: review.actionSignature,
                        reason: review.reason ?? String(effectiveArgs.reason ?? ''),
                        ...(reviewMeta?.blockedEffect ? { blockedEffect: reviewMeta.blockedEffect } : {}),
                        ...(reviewMeta?.actionDescription ? { actionDescription: reviewMeta.actionDescription } : {}),
                        ...(reviewMeta?.proposedAllowRule ? { proposedAllowRule: reviewMeta.proposedAllowRule } : {}),
                        ...(reviewMeta?.proposedAllowRuleReplaces
                          ? { proposedAllowRuleReplaces: reviewMeta.proposedAllowRuleReplaces }
                          : {}),
                        ...(reviewMeta?.appliedRules && reviewMeta.appliedRules.length > 0
                          ? { appliedRules: reviewMeta.appliedRules }
                          : {}),
                      },
                      subagentApproval: {
                        subagentId: ctx.subagentId,
                        subagentType: params.subagentType,
                        background: params.background,
                      },
                      suppressVoiceNotice: params.origin === 'voice',
                    });
                    const waitStartMs = Date.now();
                    const waitDetail = summarizeToolDetail(tc.name, effectiveArgs);
                    const waitActivity = formatSemanticToolStep(tc.name, waitDetail, 'zh', effectiveArgs);
                    this.deps.workerActivity.subagentLiveActivity.set(ctx.subagentId, {
                      activity: `等待审批：${waitActivity}`,
                      toolName: tc.name,
                      startedAtMs: waitStartMs,
                    });
                    this.deps.syncActiveProgress(approvalTargetId, { publish: true });
                    if (approvalTargetId !== conv.id) {
                      this.deps.syncActiveProgress(conv.id, { publish: true });
                    }
                    if (params.background) {
                      this.deps.pendingWorkLedger.updateSubagentProgress(conv.id, ctx.subagentId, {
                        awaitingApproval: true,
                        lastActivity: `等待审批：${tc.name}`,
                      });
                    }
                    let decision: SubagentApprovalDecision;
                    try {
                      decision = await this.deps.approvals.waitForSubagentApproval(
                        approvalTargetId, cardId, ctx.subagentId, ctx.signal,
                      );
                    } finally {
                      this.deps.workerActivity.subagentLiveActivity.delete(ctx.subagentId);
                      if (this.deps.db.db.open) {
                        this.deps.syncActiveProgress(conv.id, { publish: true });
                        if (approvalTargetId !== conv.id) {
                          this.deps.syncActiveProgress(approvalTargetId, { publish: true });
                        }
                      }
                      deadlineMs += Math.max(0, Date.now() - waitStartMs);
                      if (params.background) {
                        this.deps.pendingWorkLedger.updateSubagentProgress(conv.id, ctx.subagentId, {
                          awaitingApproval: false,
                          lastActivity: tc.name,
                        });
                      }
                    }
                    if (decision === 'deny') {
                      return {
                        status: 'completed',
                        outcome: {
                          toolCall: tc,
                          index: 0,
                          result: {
                            execRes: {
                              output: { error: 'User denied approval', denied: true, decision: 'deny', toolName: tc.name },
                              isError: true,
                            },
                          },
                          isError: true,
                          classification: 'permission',
                        },
                      };
                    }
                    if (decision === 'expire') {
                      return {
                        status: 'completed',
                        outcome: {
                          toolCall: tc,
                          index: 0,
                          result: {
                            execRes: {
                              output: { error: 'Approval request expired', expired: true, toolName: tc.name },
                              isError: true,
                            },
                          },
                          isError: true,
                          classification: 'permission',
                        },
                      };
                    }
                    if (decision === 'abort') {
                      return {
                        status: 'completed',
                        outcome: {
                          toolCall: tc,
                          index: 0,
                          result: {
                            execRes: {
                              output: {
                                error: 'Subagent aborted while waiting for approval',
                                aborted: true,
                                toolName: tc.name,
                              },
                              isError: true,
                            },
                          },
                          isError: true,
                          classification: 'aborted',
                        },
                      };
                    }
                    if (tc.name === 'request_approval') {
                      return {
                        status: 'completed',
                        outcome: {
                          toolCall: tc,
                          index: 0,
                          result: {
                            execRes: {
                              output: {
                                approved: true,
                                decision,
                                command: effectiveArgs.command ?? null,
                              },
                              isError: false,
                            },
                          },
                          isError: false,
                          classification: 'none',
                        },
                      };
                    }
                    // allow / allow-once / always fall through to execute the tool exactly once below.
                  } else {
                    if (params.origin === 'voice') {
                      try {
                        this.deps.voiceActivity.onVoiceMainThreadNotice?.({
                          agentId: conv.id,
                          userId: params.userId,
                          kind: 'approval-needed',
                          summary: (review.reason || tc.name).slice(0, 140),
                          subagentId: ctx.subagentId,
                          origin: 'voice',
                        });
                      } catch {
                        // non-fatal voice approval notice
                      }
                    }
                    return {
                      status: 'completed',
                      outcome: {
                        toolCall: tc,
                        index: 0,
                        result: {
                          execRes: {
                            output: {
                              error: review.reason ?? 'Tool requires interactive approval',
                              requiresApproval: true,
                              toolName: tc.name,
                            },
                            isError: true,
                          },
                        },
                        isError: true,
                        classification: 'permission',
                      },
                    };
                  }
                }
                const subDetail = summarizeToolDetail(tc.name, effectiveArgs);
                const subActivity = formatSemanticToolStep(tc.name, subDetail, 'zh', effectiveArgs);
                this.deps.workerActivity.subagentLiveActivity.set(ctx.subagentId, {
                  activity: subActivity,
                  toolName: tc.name,
                  startedAtMs: Date.now(),
                });
                this.deps.syncActiveProgress(conv.id, { publish: true });
                const readOnly = this.deps.tools.isReadOnlyTool(speaker.id, tc.name, effectiveArgs, {
                  userId: params.userId,
                });
                let execRes: ToolExecutionResult;
                if (readOnly) {
                  const prefetched = subPrefetcher.take(tc.id);
                  execRes = prefetched
                    ? await prefetched
                    : await this.deps.tools.execute(speaker.id, params.userId, tc.name, effectiveArgs, {
                        conversationAgentId: conv.id,
                        sessionTools: tools,
                        hostApproved: true,
                        signal: ctx.signal,
                      });
                } else {
                  execRes = await journaledToolResult(this.deps.toolJournal.run<ToolExecutionResult>({
                    conversationId: conv.id,
                    turnId: subJournalTurnId,
                    toolCallId: tc.id,
                    toolName: tc.name,
                    args: effectiveArgs,
                    signal: ctx.signal,
                    execute: () =>
                      this.deps.tools.execute(speaker.id, params.userId, tc.name, effectiveArgs, {
                        conversationAgentId: conv.id,
                        sessionTools: tools,
                        hostApproved: true,
                        signal: ctx.signal,
                      }),
                  }));
                }
                return {
                  status: 'completed',
                  outcome: {
                    toolCall: tc,
                    index: 0,
                    result: { execRes },
                    isError: Boolean(execRes.isError),
                    classification: execRes.isError ? 'unknown' : 'none',
                  },
                };
              },
              onOutcome: async (outcome) => {
                const { tc, execRes } = { tc: outcome.toolCall, execRes: outcome.result.execRes };
                if (tc.name === 'ToolSearch' && !execRes.isError) {
                  const out = execRes.output as { activated?: unknown } | undefined;
                  const activatedNames = Array.isArray(out?.activated) ? out.activated.map(String) : [];
                  if (activatedNames.length > 0) {
                    const available = readPermitted();
                    const currentNames = new Set(tools.map((t) => t.name));
                    for (const activatedName of activatedNames) {
                      if (currentNames.has(activatedName) || excludedTools.has(activatedName)) continue;
                      const spec = available.find((t) => t.name === activatedName);
                      if (spec) {
                        tools.push(spec);
                        currentNames.add(spec.name);
                        shareParentCacheKey = false;
                      }
                    }
                  }
                }
                if (params.background) {
                  subToolCount += 1;
                  this.deps.pendingWorkLedger.updateSubagentProgress(conv.id, ctx.subagentId, {
                    toolCallCount: subToolCount,
                    lastActivity: tc.name,
                  });
                }
                this.deps.workingState.observeToolOutcome(conv.id, tc.name, tc.arguments, Boolean(execRes.isError), execRes.output);
                if (
                  !execRes.isError &&
                  params.origin !== 'voice' &&
                  (execRes.imageAttachment ||
                    execRes.fileAttachment ||
                    execRes.voiceAttachment ||
                    execRes.videoAttachment ||
                    execRes.handoffCard ||
                    execRes.renderedCard)
                ) {
                  const subAuthor = conv.isGroup
                    ? { id: speaker.id, name: speaker.name, kind: 'agent' as const }
                    : undefined;
                  await this.deps.results.publishToolArtifacts(conv.id, conv.ownerUserId, ctx.subagentId, execRes, subAuthor);
                  this.deps.db.updateAgentFields(conv.id, { lastActivityAtMs: Date.now() });
                }
                const collectedVision = this.deps.turnAttachments.collectVisionFrames(execRes);
                if (collectedVision.length > 0) {
                  subVisionFrames.push(...collectedVision);
                }
                messages.push({
                  role: 'tool',
                  toolCallId: tc.id,
                  name: tc.name,
                  content: capToolResultContent(execRes.output, {
                    spillStore: this.deps.toolSpills,
                    agentId: conv.id,
                    toolName: tc.name,
                  }),
                  isError: execRes.isError,
                });
              },
            });
          } finally {
            subPrefetcher.discardAll();
          }
          if (subVisionFrames.length > 0) {
            const observation = this.deps.turnAttachments.buildVisionObservationMessage(subVisionFrames, workerPlan.messages);
            if (observation) messages.push(observation);
          }

          persistSession(ctx.subagentId, subStartedAtMs, 'running', messages, subStepsCompleted);
          lastStepExecutedToolCalls = toolCalls.length > 0;
          const loopCheck = checkForAgentMessageLooping({
            currentMessages: messages,
            isToolCall: true,
            minRepetitions: 3,
            shouldOnlyCheckToolArgs: true,
          });
          if (loopCheck.loopDetected) {
            if (turnState.onMultiMessageLoopDetected() === 'nudge') {
              messages.push(
                createLoopReminderMessage({
                  kind: loopCheck.loopKind,
                  evidenceFingerprint: loopCheck.evidenceFingerprint,
                }),
              );
            } else {
              loopBrokeEarly = true;
              break;
            }
          }
        }

        if (ctx.signal.aborted) {
          persistSession(ctx.subagentId, subStartedAtMs, 'aborted', messages, subStepsCompleted, {
            endedAtMs: Date.now(),
          });
          return { ok: false, result: '', aborted: true };
        }
        if (!loopBrokeEarly && lastStepExecutedToolCalls) {
          messages.push({ role: 'user', content: createMaxStepsWrapUpPrompt(maxSteps) });
          let wrapUpText = '';
          const wrapThinkSplitter = new ThinkTagSplitter();
          try {
            const wrapPlan = await planWorker();
            for await (const { event } of this.deps.router.streamWithFallback(
              speaker.id,
              {
                messages: wrapPlan.messages,
                tools: [],
                signal: ctx.signal,
                metadata: {
                  agentId: conv.id,
                  botId: speaker.id,
                  botName: speaker.name,
                  subagentType: params.subagentType,
                },
              },
              'subagent',
              routeSnapshot,
              wrapPlan.selectMessagesForProvider,
            )) {
              if (event.type === 'discard-prefix-as-reasoning') {
                wrapUpText = '';
              } else if (event.type === 'text') {
                for (const part of wrapThinkSplitter.push(event.delta)) {
                  if (part.type === 'discard-prefix-as-reasoning') wrapUpText = '';
                  else if (part.type === 'text') wrapUpText += part.delta;
                }
              } else if (event.type === 'usage') {
                const u = event.usage;
                totalSubTokens +=
                  u.input + u.output + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0) + (u.reasoning ?? 0);
                this.deps.db.recordUsage({
                  userId: params.userId,
                  agentId: conv.id,
                  subagentId: ctx.subagentId,
                  providerId: lastCandidateInfo.providerId,
                  profileId: lastCandidateInfo.profileId,
                  model: lastCandidateInfo.model,
                  kind: 'subagent',
                  input: u.input,
                  output: u.output,
                  cacheRead: u.cacheRead,
                  cacheWrite: u.cacheWrite,
                  reasoning: u.reasoning,
                });
              }
            }
            ctx.signal.throwIfAborted();
            workerSentState = wrapPlan.nextSentState;
            this.deps.contextCacheTracker.record({
              scope: `${lastCandidateInfo.providerId}\n${lastCandidateInfo.model}`, prefixMessages: wrapPlan.messages,
            });
            for (const part of wrapThinkSplitter.finish()) {
              if (part.type === 'discard-prefix-as-reasoning') wrapUpText = '';
              else if (part.type === 'text') wrapUpText += part.delta;
            }
          } catch {
            if (ctx.signal.aborted) {
              persistSession(ctx.subagentId, subStartedAtMs, 'aborted', messages, subStepsCompleted, {
                endedAtMs: Date.now(),
              });
              return { ok: false, result: '', aborted: true };
            }
          }
          if (ctx.signal.aborted) {
            persistSession(ctx.subagentId, subStartedAtMs, 'aborted', messages, subStepsCompleted, {
              endedAtMs: Date.now(),
            });
            return { ok: false, result: '', aborted: true };
          }
          const trimmed = wrapUpText.trim();
          finalText = trimmed || createSubagentMaxStepsFallbackText(maxSteps);
        }
        if (activeWorktree) {
          worktreeDiff = await summarizeWorktreeDiff(activeWorktree.worktreePath, activeWorktree.baseCommit);
          if (worktreeDiff?.changedFiles && worktreeDiff.changedFiles.length > 0) {
            this.deps.workerActivity.workerChangedFiles.set(ctx.subagentId, worktreeDiff.changedFiles.slice(0, 12));
          }
        }
        const finalResult = finalText || 'Subagent task completed.';
        persistSession(ctx.subagentId, subStartedAtMs, 'done', messages, subStepsCompleted, {
          result: finalResult,
          endedAtMs: Date.now(),
        });
        return { ok: true, result: finalResult };
      },
    );

    if (params.background) {
      if (params.wakeParent === false) {
        this.deps.workerActivity.backgroundWakeSkip.add(record.id);
      }
      this.deps.pendingWorkLedger.armSubagent(conv.id, record.id, {
        title: params.prompt.slice(0, 120),
        prompt: params.prompt,
        subagentType: params.subagentType,
        ...(conv.isGroup && params.parentAgentId !== conv.id ? { speakerIds: [params.parentAgentId] } : {}),
      });
      this.deps.syncActiveProgress(conv.id, { publish: true });
    }

    const mapped = promise.then((outcome) => ({
      ok: outcome.status === 'done',
      result: outcome.result,
      ...(outcome.error ? { error: outcome.error } : {}),
      subagentId: record.id,
      tokensUsed: totalSubTokens,
      ...(activeWorktree
        ? {
            worktreePath: activeWorktree.worktreePath,
            worktreeBranch: activeWorktree.branch,
            ...(worktreeDiff ? { changedFiles: worktreeDiff.changedFiles, diffStat: worktreeDiff.diffStat } : {}),
          }
        : {}),
    }));
    return { record, promise: mapped };
  }
}

import path from 'node:path';
import type { ScenarioKey, TolerantTranscriptEntry } from '@rokbot/protocol';
import type { EventBus } from '../events/bus.js';
import type { BoxManager } from '../box/client.js';
import type { ConnectorsManager } from '../connectors/manager.js';
import type { PushDispatcher } from '../notifications/push.js';
import { getPluginEngine } from '../plugins/engine.js';
import { getDecryptedEnvForAgent } from '../storage/vault.js';
import {
  type AgentRecord,
  type HostDatabase,
} from '../storage/db.js';
import type { LiveWorkerSummary } from '../storage/repos/context.js';
import { uuid } from '../util/ids.js';
import { resolveHostVersion } from '../util/host-version.js';
import { DiagnosticScheduler } from './diagnostics/scheduler.js';
import { CompactionHistory } from './compaction-history.js';
import { TurnLifecycle, type TurnGeneration } from './turn-lifecycle.js';
import { promptAcceptanceStatus, type SendPromptInput } from './prompt-admission.js';
import { dispatchPrompt } from './prompt-dispatch.js';
import { formatReplyToContext } from './reply-context.js';
import { ApprovalExpirySweeper } from './approval-expiry.js';
import type { AutoReviewCacheEntry } from './auto-review.js';
import type { TeachSynthesisInput } from './teach.js';
import { evaluateSkillAblation, type SkillEvalReplayFn, type SkillEvalResult } from './skill-eval.js';
import { AutoCompactionController } from './compaction.js';
import type { SentPrefixState } from './context-planner.js';
import {
  getSentPrefixState, invalidatePrefixCaches, planRequestContext, rememberPrefixEntry, trimPrefixEntries,
} from './prefix-cache.js';
import type { CuaRelay } from './cua-relay.js';
import { resolvePromptBoxEnv, rollbackFilesForRequests } from './box-runtime.js';
import { cancelScheduledGoalRound, controlGoal, scheduleGoalRound } from './goal-rounds.js';
import {
  ContextCacheTracker,
  BackgroundJobManager,
  drainPendingWrites,
  FileObservationGuard,
  FireAndForgetCheckpointWrites,
  HybridMemoryEngine,
  IdleCompactionScheduler,
  MemoryExtractionController,
  MemoryLifecycleScheduler,
  MemoryRuntimeManager,
  ModelObservationRecorder,
  PendingToolBatchStore,
  PersistentShellTracker,
  PlanModeManager,
  SpanCollector,
  SubagentRuntime,
  SummarizationOrchestrator,
  ToolExecutionJournal,
  ToolSpillStore,
  TurnSteerController,
  WorkingStateProjector,
  WorkerResourceLock,
  type SessionProjection,
  type SubagentRecord,
} from './engine/index.js';
import { GroupOrchestrator } from './group-orchestrator.js';
import { AgentMessages } from './agent-messages.js';
import { GroupTurns } from './group-turns.js';
import type { TurnOptions } from './turn-options.js';
import { ProactiveEngine } from './proactive.js';
import { PromptAssembler, type PromptRole } from './prompt-assembler.js';
import type { ChatMessage, FetchLike, ToolSpec, Usage } from './providers/types.js';
import type { ModelRouter } from './router.js';
import type { AutomationRunContext, AutomationScheduler } from './scheduler.js';
import { AcpAgentRegistry } from './acp/registry.js';
import { AcpKernelRunner } from './acp/runner.js';
import { ToolRunner, type ToolExecutionResult } from './tools.js';
import {
  BackgroundWorkWatchdog,
  PendingWorkLedger,
  type PendingWorkEntry,
} from './turn-continuity.js';
import { isSilentSentinelText } from '../util/silent-reply.js';
import {
  ContextObservations,
  // Preserve the named type in the inferred public context and compaction results.
  type PrefixBreakReason,
  type RequestFingerprint,
} from './context-observations.js';
import { WorkerActivity, VoiceActivity } from './worker-activity.js';
import { WebhookDispatcher, type WebhookEventName } from './webhooks.js';
import { ToolResultPublisher, toolResultCompressorFrom, type ToolResultCompressor } from './tool-results.js';
import { TurnAttachments, type VisionFrame, type AttachmentReader } from './turn-attachments.js';
import { ChatHistory } from './chat-history.js';
import { SummaryStreams } from './summary-streams.js';
import { ApprovalCoordinator } from './approval-coordinator.js';
import { WorkerCompletion } from './worker-completion.js';
import { WorkerLoop } from './worker-loop.js';
import { WorkerDelegation } from './worker-delegation.js';
import { ScreenIntelligence } from './screen-intelligence.js';
import { VoiceBridge } from './voice-bridge.js';
import { ContextMaintenance } from './context-maintenance.js';
import { createAgentToolHooks } from './agent-tool-hooks.js';
import { createToolEventHooks } from './tool-event-hooks.js';
import { attachLiveProgress, getSessionProjection, syncActiveProgress } from './live-progress.js';
import { createApprovalExpiry, createBackgroundServices, createIdleCompaction, createProactiveEngine } from './runtime-services.js';
import type { BackgroundJobWakeups } from './background-completion.js';
import { isDuplicateOfRecentBotReply } from './turn-delivery.js';
import { queueFollowUpTurn, queueGroupRoutine, queueHiddenTurn } from './turn-queue.js';
import { runTurn } from './turn-execution.js';
import { runBotLoop } from './bot-loop.js';
import type { TurnToolBatchDeps } from './turn-tool-batch.js';

export type { PrefixCacheStatus, WorkerContextSnapshot } from './context-observations.js';
export type { PrefixBreakReason };
export type { AttachmentReader } from './turn-attachments.js';
export { computeActiveTranscriptWindow } from './chat-history.js';
export { WEBHOOK_EVENT_NAMES, validateWebhookTargetUrl, deliverOutboundWebhook, type WebhookEventName } from './webhooks.js';
export { stablePrefixMessageDigest } from './context-planner.js';

export { isSilentSentinelText };

export function isAgentGoneForeignKeyError(err: unknown): boolean {
  if (!err) return false;
  const rec = typeof err === 'object' ? (err as { code?: unknown; message?: unknown }) : null;
  const code = typeof rec?.code === 'string' ? rec.code : '';
  const message = err instanceof Error ? err.message : String(rec?.message ?? err);
  return code === 'SQLITE_CONSTRAINT_FOREIGNKEY' || message.includes('SQLITE_CONSTRAINT_FOREIGNKEY');
}

export type { SendPromptInput } from './prompt-admission.js';

export { isUserVoiceHabitCandidate, stripVoiceEchoWrapper, stripVoiceProsodyTagsForDedupe, isLongTaskToolName } from './turn-delivery.js';

export const LOCAL_ONBOARDING_KICKSTART_PROMPT = [
  '[首次启动] 这是你的第一轮对话。用户刚刚创建了你，还没有发送消息；这条提示只是让你主动开场，不要在回复中提及或复述它。',
  '请主动向用户打招呼并开启对话：先用简短自然的中文问候（你的名称和简介已在上方 Bot profile 中，不要照本宣科地背诵），也不要为了确认配置去读取 profile 文件。',
  '如果上方 Bot profile 没有具体任务说明（Description 为空），说明用户还没交代具体事项：像自然聊天一样逐步了解他们希望你帮什么、偏好怎样的工作方式和表达风格、常用资料或工作区在哪里；每次只问最关键的一个问题，不要做成问卷表单。一旦用户给出真实任务，就停止寒暄并直接开始执行。',
  '如果上方 Bot profile 的 Description 已经给出了明确的具体任务，就把它当作用户创建你来做的事：跳过引导提问，先简短说明你将立即着手处理，然后马上开始执行，并在拿到结果或需要确认时第一时间发给用户。',
  '不要罗列你的工具列表，也不要向用户复述这些内部说明。如果后续任务需要连接外部服务，先按当前已配置的能力处理，或引导用户在本地设置中配置，不要凭空编造外部连接链接。',
  '直接回复简短自然的问候；如果需要提供选项，可以调用 emit_widget（问题放在 prompt）。不要提及这条首次启动提示或你收到了引导指令。',
  '发送问候后请直接结束本轮，不要在工具返回后再额外输出纯文本回复。',
].join('\n');

export class AgentKernel {
  private readonly observations = new ContextObservations();
  private readonly voiceActivity = new VoiceActivity();
  private readonly workerActivity = new WorkerActivity();
  private readonly webhooks: WebhookDispatcher;
  private readonly results: ToolResultPublisher;
  private readonly turnAttachments: TurnAttachments;
  private readonly history: ChatHistory;
  private readonly summaries: SummaryStreams;
  private readonly approvals: ApprovalCoordinator;
  private readonly workerCompletion: WorkerCompletion;
  private readonly workerLoop: WorkerLoop;
  private readonly delegation: WorkerDelegation;
  private readonly screens: ScreenIntelligence;
  private readonly voice: VoiceBridge;
  private readonly maintenance: ContextMaintenance;
  private readonly agentMessages: AgentMessages;
  private readonly groupTurns: GroupTurns;
  private readonly toolBatchDeps: TurnToolBatchDeps;

  // Preserve the existing diagnostics and test hooks without shadow copies.
  private get lastObservedContext() { return this.observations.lastObservedContext; }
  private get lastStickyWorkerByConv() { return this.workerActivity.lastStickyWorkerByConv; }
  private get subagentLiveActivity() { return this.workerActivity.subagentLiveActivity; }
  private get pendingSubagentApprovals() { return this.approvals.pendingSubagentApprovals; }

  private readonly turns = new TurnLifecycle(() => {
    this.trimPrefixCaches();
    this.compactTimestamps.trim();
  });
  private readonly compactTimestamps = new CompactionHistory((id) => this.turns.busy(id));
  private autoOnboardingEnabled = false;
  private readonly onboardingInFlight = new Set<string>();
  private static readonly MAX_SENT_PREFIX_CACHE_ENTRIES = 64;
  private static readonly MAX_REQUEST_FINGERPRINT_ENTRIES = 128;
  private readonly sentPrefixStates = new Map<string, SentPrefixState>();
  private readonly lastRequestFingerprints = new Map<string, RequestFingerprint>();
  private readonly onboardingSuppressed = new Set<string>();
  private readonly onboardingScheduledOnce = new Set<string>();
  readonly tools: ToolRunner;
  readonly acpRegistry: AcpAgentRegistry;
  readonly acpRunner: AcpKernelRunner;
  readonly prompts: PromptAssembler;
  readonly compactor: AutoCompactionController;
  readonly groupOrchestrator: GroupOrchestrator;
  readonly proactive: ProactiveEngine;
  readonly subagents: SubagentRuntime;
  readonly summarizer: SummarizationOrchestrator;
  readonly approvalExpiry: ApprovalExpirySweeper;
  readonly pendingBatches: PendingToolBatchStore;
  readonly checkpointWrites: FireAndForgetCheckpointWrites;
  readonly contextCacheTracker: ContextCacheTracker;
  readonly pendingWorkLedger: PendingWorkLedger;
  readonly toolJournal: ToolExecutionJournal;
  readonly turnSteer: TurnSteerController;
  readonly backgroundWatchdog: BackgroundWorkWatchdog;
  readonly toolSpills: ToolSpillStore;
  readonly backgroundJobs: BackgroundJobManager;
  readonly backgroundWakeups: BackgroundJobWakeups;
  readonly shellSessions: PersistentShellTracker;
  readonly planMode: PlanModeManager;
  readonly workingState: WorkingStateProjector;
  readonly memoryEngine: HybridMemoryEngine;
  readonly memoryManager: MemoryRuntimeManager;
  readonly memoryExtractor: MemoryExtractionController;
  readonly memoryScheduler: MemoryLifecycleScheduler;
  readonly fsGuard: FileObservationGuard;
  readonly idleCompaction: IdleCompactionScheduler;
  readonly diagnosticScheduler: DiagnosticScheduler;
  readonly hostVersion: string;
  readonly modelObserver: ModelObservationRecorder;
  readonly tracer: SpanCollector;
  readonly workerResourceLock = new WorkerResourceLock();
  private readonly goalContinuationTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly autoReviewCache = new Map<string, AutoReviewCacheEntry>();
  private readonly externalWorkerProviders: Array<(agentId: string) => LiveWorkerSummary[]> = [];

  constructor(
    private readonly db: HostDatabase,
    private readonly bus: EventBus,
    private readonly router: ModelRouter,
    private readonly boxManager: BoxManager,
    private readonly connectors?: ConnectorsManager,
    private readonly cuaRelay?: CuaRelay,
    private readonly attachments?: AttachmentReader,
    private readonly webhookFetchImpl?: FetchLike,
    private readonly push?: PushDispatcher,
    kernelOpts?: { hostVersion?: string },
  ) {
    this.hostVersion = resolveHostVersion(kernelOpts?.hostVersion);
    this.prompts = new PromptAssembler(db);
    this.summarizer = new SummarizationOrchestrator(id => db.getAgentRecord(id)?.isGroup === true);
    this.pendingBatches = new PendingToolBatchStore();
    this.approvalExpiry = createApprovalExpiry(db, (agentId, entryId) =>
      this.resolveApproval({ agentId, entryId, decision: 'expire' }));
    this.checkpointWrites = new FireAndForgetCheckpointWrites();
    this.contextCacheTracker = new ContextCacheTracker();
    this.pendingWorkLedger = new PendingWorkLedger(db);
    this.toolJournal = new ToolExecutionJournal(db);
    this.turnSteer = new TurnSteerController();
    this.toolSpills = new ToolSpillStore(path.join(db.dataDir, 'tool-spills'));
    this.shellSessions = new PersistentShellTracker();
    this.planMode = new PlanModeManager(db);
    this.workingState = new WorkingStateProjector(db);
    this.memoryEngine = new HybridMemoryEngine(db);
    this.acpRegistry = new AcpAgentRegistry(db);
    this.acpRunner = new AcpKernelRunner(db, this.acpRegistry, {
      onProgressChanged: (agentId) => this.syncActiveProgress(agentId, { publish: true }),
    });
    this.externalWorkerProviders.push((agentId) => this.acpRunner.getLiveWorkers(agentId));
    const fetchImpl: typeof fetch | undefined = webhookFetchImpl
      ? (input, init) => webhookFetchImpl(String(input), init ?? {})
      : undefined;
    const getVaultPlaintexts = (userId: string, agentId: string) => {
      try {
        return getDecryptedEnvForAgent(db, userId, agentId).plaintexts;
      } catch {
        return [];
      }
    };
    const pluginEngine = getPluginEngine(db);
    if (connectors) {
      pluginEngine.attachConnectorsManager(connectors);
    }
    this.memoryManager = new MemoryRuntimeManager({
      db, bus, pluginEngine, connectorsManager: connectors, getVaultPlaintexts, fetchImpl,
    });
    this.memoryExtractor = new MemoryExtractionController({
      db, bus, memoryEngine: this.memoryEngine, memoryManager: this.memoryManager, getVaultPlaintexts, fetchImpl,
      streamMemoryLlmFn: (p) => this.summaries.streamMemoryText(p),
      isDemoLlmMode: () => this.isDemoLlmMode(),
    });
    this.memoryScheduler = new MemoryLifecycleScheduler(this.memoryExtractor, this.memoryManager);
    this.fsGuard = new FileObservationGuard();
    this.modelObserver = new ModelObservationRecorder(db.dataDir);
    this.tracer = new SpanCollector();
    this.idleCompaction = createIdleCompaction({
      db, router, turns: this.turns, toolSpills: this.toolSpills,
      observations: this.observations, memoryExtractor: this.memoryExtractor,
      compactIfNeededAsync: (args) => this.compactor.compactIfNeededAsync({
        ...args,
        useLlm: !this.isDemoLlmMode(),
        warmPrefix: this.isDemoLlmMode() ? undefined : this.buildWarmCompactionPrefix(args.agentId),
        streamSummaryFn: (p) => this.summaries.streamSummaryText(p),
      }),
      invalidateSentPrefixState: (id) => this.invalidateSentPrefixState(id),
      compactIdleWorkersForAgent: (...args) => this.compactIdleWorkersForAgent(...args),
    });
    const { backgroundJobs, backgroundWatchdog, backgroundWakeups } = createBackgroundServices({
      db, bus, turns: this.turns, toolSpills: this.toolSpills, pendingWorkLedger: this.pendingWorkLedger,
      syncActiveProgress: (...args) => this.syncActiveProgress(...args),
      runHiddenTurn: (...args) => this.runHiddenTurn(...args),
    });
    this.backgroundJobs = backgroundJobs;
    this.backgroundWatchdog = backgroundWatchdog;
    this.backgroundWakeups = backgroundWakeups;
    this.diagnosticScheduler = new DiagnosticScheduler(db, {
      hostVersion: this.hostVersion,
      onGrantsExpired: (agentIds) => {
        for (const id of agentIds) this.tools.invalidateToolLookup(id);
      },
    });
    this.compactor = new AutoCompactionController(db, bus, this.summarizer);
    this.subagents = new SubagentRuntime({
      db,
      onSettled: (record, outcome) => this.workerCompletion.settle(record, outcome),
    });
    this.workerCompletion = new WorkerCompletion({
      db, bus, subagents: this.subagents, pendingWorkLedger: this.pendingWorkLedger,
      idleCompaction: this.idleCompaction, memoryExtractor: this.memoryExtractor,
      workerResourceLock: this.workerResourceLock,
      toolSpills: this.toolSpills, observations: this.observations,
      workerActivity: this.workerActivity, voiceActivity: this.voiceActivity,
      turns: this.turns,
      getLastUserMessageAtMs: (id) => this.backgroundWakeups.getLastUserTurnAtMs(id),
      syncActiveProgress: (...args) => this.syncActiveProgress(...args),
      runHiddenTurn: (...args) => this.runHiddenTurn(...args),
    });
    attachLiveProgress({
      db, subagents: this.subagents, pendingWorkLedger: this.pendingWorkLedger,
      subagentLiveActivity: this.subagentLiveActivity, backgroundJobs: this.backgroundJobs, turnSteer: this.turnSteer,
      getExternalWorkers: (agentId) =>
        this.externalWorkerProviders.flatMap((fn) => {
          try {
            return fn(agentId);
          } catch {
            return [];
          }
        }),
    });
    this.groupOrchestrator = new GroupOrchestrator(db);
    this.agentMessages = new AgentMessages({
      db, bus, turns: this.turns, router, connectors,
      lastObservedContext: this.observations.lastObservedContext,
      runHiddenTurn: (...args) => this.runHiddenTurn(...args),
      runFollowUpTurn: (...args) => this.runFollowUpTurn(...args),
      executeSubagentLoop: (...args) => this.executeSubagentLoop(...args),
      subagents: this.subagents,
      workerActivity: this.workerActivity,
      backgroundJobs: this.backgroundJobs,
      drainAgent: (id) => this.drainAgent(id),
      hasPendingWakeup: (id) => this.hasPendingBackgroundWakeup(id),
      isAgentBusy: (id) => this.isAgentBusy(id),
    });
    this.groupTurns = new GroupTurns({
      db, router, groupOrchestrator: this.groupOrchestrator, turns: this.turns,
      pendingWorkLedger: this.pendingWorkLedger,
      isDemoLlmMode: () => this.isDemoLlmMode(),
      runBotLoop: (...args) => this.runBotLoop(...args),
      executeTurn: (...args) => this.executeTurn(...args),
    });
    this.proactive = createProactiveEngine({
      db, router, runHiddenTurn: (...args) => this.runHiddenTurn(...args),
      drainAgent: (id) => this.drainAgent(id), isDemoLlmMode: () => this.isDemoLlmMode(),
    });
    this.tools = new ToolRunner(
      db,
      boxManager,
      connectors,
      cuaRelay,
      (params) => this.sendAgentMessage(params),
      {
        fetchImpl,
        ...createToolEventHooks({
          db, bus, turns: this.turns, agentMessages: this.agentMessages, groupOrchestrator: this.groupOrchestrator,
          cancelScheduledGoalRound: (id) => this.cancelScheduledGoalRound(id),
          syncActiveProgress: (...args) => this.syncActiveProgress(...args),
          runHiddenTurn: (...args) => this.runHiddenTurn(...args),
          isDuplicateHiddenReply: (agentId, text) =>
            isDuplicateOfRecentBotReply(db, agentId, text, this.backgroundWakeups.getLastUserTurnAtMs(agentId)),
        }),
        runSubagentFn: (params) => this.runSubagent(params),
        spawnBackgroundSubagentFn: (params) => this.spawnBackgroundSubagent(params),
        awaitSubagentFn: (subagentId, timeoutMs, parentAgentId) =>
          this.awaitSubagent(subagentId, timeoutMs, parentAgentId, { suppressWakeup: true }),
        steerSubagentFn: (subagentId, message, parentAgentId) => this.steerSubagent(subagentId, message, parentAgentId),
        stopSubagentFn: (subagentId, reason, parentAgentId) => this.stopSubagent(subagentId, reason, parentAgentId),
        listSubagentsFn: (parentAgentId) => this.listSubagents(parentAgentId),
        messageSubagentFn: (params) => this.messageSubagent(params),
        dispatchWorkerTaskFn: (params) => this.dispatchWorkerTask(params),
        checkWorkerStatusFn: (params) => this.checkWorkerStatus(params),
        messageWorkerFn: (params) => this.messageWorker(params),
        cancelWorkerFn: (params) => this.cancelWorker(params),
        runRalphLoopFn: (params) => this.runRalphLoop(params),
        toolSpills: this.toolSpills,
        backgroundJobs: this.backgroundJobs,
        shellSessions: this.shellSessions,
        planMode: this.planMode,
        workingState: this.workingState,
        memoryExtractor: this.memoryExtractor,
        memoryManager: this.memoryManager,
        fsGuard: this.fsGuard,
        runWorkflowFn: (params) => this.runWorkflow(params),
        activateDeferredToolsFn: (convId, names) => this.history.activateDeferredTools(convId, names),
        getActivatedDeferredToolsFn: (convId) =>
          this.history.getEffectiveActivatedTools(convId, undefined, { includeBgControls: false }),
        dispatchAgentMessageAsyncFn: (params) => this.agentMessages.dispatchAsync(params),
        ...createAgentToolHooks({
          db, bus, boxManager,
          resetAgentRuntime: (...args) => this.resetAgentRuntime(...args),
          interruptAgentRun: (...args) => this.interruptAgentRun(...args),
          scheduleOnboarding: (...args) => this.scheduleOnboarding(...args),
          forgetDeletedAgentMemory: (agentId, ownerUserId) => {
            void this.memoryManager.forgetOwner({ scope: 'agent', ownerId: agentId, userId: ownerUserId });
          },
        }),
        getModelSummaryLabel: (agentId) => {
          const c = this.router.resolveCandidates(agentId)[0];
          return c ? `${c.providerId}/${c.model}` : 'default';
        },
        getPromptLocale: () => this.prompts.settingsStore.getLocale(),
        getSyncedBoxAttachmentPath: (convId, hostAbsPath) => this.turnAttachments.getSyncedBoxPath(convId, hostAbsPath),
        isDemoLlmMode: () => this.isDemoLlmMode(),
        acpRunner: this.acpRunner,
      },
    );
    this.webhooks = new WebhookDispatcher({
      db, webhookFetchImpl,
    });
    this.results = new ToolResultPublisher({
      db, bus, boxManager,
    });
    this.turnAttachments = new TurnAttachments({
      db, boxManager, attachments,
    });
    const origWithBoxClientRetry = this.tools.withBoxClientRetry.bind(this.tools);
    this.tools.withBoxClientRetry = async (agentId, userId, fn) => {
      await this.turnAttachments.awaitPendingBoxSync(agentId);
      return origWithBoxClientRetry(agentId, userId, fn);
    };
    const origToolExecute = this.tools.execute.bind(this.tools);
    this.tools.execute = async (agentId, userId, toolName, args, opts) => {
      if (toolName === 'ListAttachments' || toolName.startsWith('box_') || toolName === 'await_shell') {
        await this.turnAttachments.awaitPendingBoxSync(opts?.conversationAgentId ?? agentId, opts?.signal);
      }
      return origToolExecute(agentId, userId, toolName, args, opts);
    };
    this.history = new ChatHistory({
      db, router, boxManager, prompts: this.prompts, tools: this.tools, planMode: this.planMode,
      workingState: this.workingState,
      getSentPrefixState: (...args) => this.getSentPrefixState(...args),
      resolvePromptBoxEnv: (...args) => this.resolvePromptBoxEnv(...args),
      turnAttachments: this.turnAttachments,
    });
    this.summaries = new SummaryStreams({
      db, router,
    });
    this.approvals = new ApprovalCoordinator({
      boxManager, db, bus, router, push, voiceActivity: this.voiceActivity, turns: this.turns, tools: this.tools,
      pendingBatches: this.pendingBatches, pendingWorkLedger: this.pendingWorkLedger,
      toolJournal: this.toolJournal, approvalExpiry: this.approvalExpiry,
      syncActiveProgress: (...args) => this.syncActiveProgress(...args),
      runHiddenTurn: (...args) => this.runHiddenTurn(...args),
      runFollowUpTurn: (...args) => this.runFollowUpTurn(...args),
      resumeAfterCard: (...args) => this.resumeAfterCard(...args),
      webhooks: this.webhooks, results: this.results,
    });
    this.acpRunner.setApprovalBridge({
      requestApproval: async (req) => {
        const conv = this.db.getAgentRecord(req.conversationAgentId) ?? this.db.getAgentRecord(req.agentId);
        const speaker = this.db.getAgentRecord(req.agentId) ?? conv;
        if (!conv || !speaker) return 'deny';
        const emitted = this.approvals.emitApprovalRequest({
          conv,
          speaker,
          userId: req.userId,
          requestId: req.requestId,
          journalTurnId: `${req.requestId}:acp`,
          tc: {
            id: `acp-${uuid().slice(0, 8)}`,
            name: req.toolName,
            arguments: {
              toolName: req.toolName,
              title: req.title,
              subtitle: req.subtitle,
              command: req.command,
              reason: req.reason,
            },
          },
          review: {
            approvalType: 'auto-review-approval',
            actionSignature: `acp:${req.toolName}`,
            reason: req.reason,
          },
          subagentApproval: {
            subagentId: req.subagentId,
            subagentType: 'generalPurpose',
            background: true,
          },
          automationRun: req.automationRun,
        });
        const decision = await this.approvals.waitForSubagentApproval(
          emitted.approvalTargetId,
          emitted.cardId,
          req.subagentId,
          req.signal,
          { expiresAtMs: emitted.expiresAtMs },
        );
        return decision === 'allow-once' ? 'allow' : decision === 'timeout' ? 'expire' : decision;
      },
      requestElicitation: async ({ agentId, conversationAgentId, requestId, profileName, req, signal }) => {
        const conv = this.db.getAgentRecord(conversationAgentId) ?? this.db.getAgentRecord(agentId);
        if (!conv) return { action: 'cancel' };
        const props =
          req.requestedSchema && typeof req.requestedSchema.properties === 'object' && req.requestedSchema.properties
            ? (req.requestedSchema.properties as Record<string, Record<string, unknown>>)
            : {};
        const requiredSet = new Set(
          Array.isArray(req.requestedSchema?.required) ? req.requestedSchema!.required.map(String) : [],
        );
        const fields = Object.entries(props).map(([name, schema]) => ({
          name,
          label: typeof schema?.title === 'string' ? schema.title : name,
          type: Array.isArray(schema?.enum) ? 'select' : typeof schema?.type === 'string' ? schema.type : 'text',
          required: requiredSet.has(name),
          ...(Array.isArray(schema?.enum) ? { options: schema.enum.map(String) } : {}),
        }));
        const emitted = this.approvals.emitElicitationForm({
          conv,
          requestId,
          title: `ACP (${profileName})`,
          description: req.message,
          fields: fields.length > 0 ? fields : [{ name: 'response', label: req.message, type: 'text', required: true }],
          url: req.url,
        });
        const res = await this.approvals.waitForElicitationResponse(emitted.targetAgentId, emitted.entryId, signal);
        if (res.status === 'submitted') return { action: 'accept', content: res.values };
        if (res.status === 'dismissed') return { action: 'decline' };
        return { action: 'cancel' };
      },
      recordAudit: (audit) => {
        this.connectors?.recordAudit(audit);
      },
    });
    const streamCompress = toolResultCompressorFrom((p) => this.summaries.streamSummaryText(p));
    // Demo mode streams canned text, so only a real model may compress tool output.
    const compressToolResult: ToolResultCompressor = async (input) => this.isDemoLlmMode() ? null : streamCompress(input);
    this.toolBatchDeps = {
      boxManager, db, bus, connectors, router,
      autoReviewCache: this.autoReviewCache, toolJournal: this.toolJournal, turnSteer: this.turnSteer,
      history: this.history, pendingWorkLedger: this.pendingWorkLedger, results: this.results,
      toolSpills: this.toolSpills, workingState: this.workingState,
      compressToolResult,
      approvals: this.approvals, pendingBatches: this.pendingBatches,
      publishToolArtifacts: (...args) => this.publishToolArtifacts(...args),
      prewarmHeicForToolResult: (result) => this.turnAttachments.prewarmHeicForToolResult(result),
      collectVisionFrames: (result) => this.collectVisionFrames(result),
    };
    this.workerLoop = new WorkerLoop({
      db, router, connectors, observations: this.observations, workerActivity: this.workerActivity,
      voiceActivity: this.voiceActivity, prompts: this.prompts, tools: this.tools,
      pendingWorkLedger: this.pendingWorkLedger, toolJournal: this.toolJournal, subagents: this.subagents,
      summarizer: this.summarizer, contextCacheTracker: this.contextCacheTracker, toolSpills: this.toolSpills,
      workingState: this.workingState, autoReviewCache: this.autoReviewCache,
      isDemoLlmMode: () => this.isDemoLlmMode(),
      compressToolResult,
      getSentPrefixState: (...args) => this.getSentPrefixState(...args),
      resolvePromptBoxEnv: (...args) => this.resolvePromptBoxEnv(...args),
      syncActiveProgress: (...args) => this.syncActiveProgress(...args),
      planRequestContext: (...args) => this.planRequestContext(...args),
      results: this.results, turnAttachments: this.turnAttachments, history: this.history,
      summaries: this.summaries, approvals: this.approvals,
    });
    this.delegation = new WorkerDelegation({
      db, workerActivity: this.workerActivity, pendingWorkLedger: this.pendingWorkLedger,
      subagents: this.subagents, workerResourceLock: this.workerResourceLock, workingState: this.workingState,
      syncActiveProgress: (...args) => this.syncActiveProgress(...args),
      executeSubagentLoop: (...args) => this.executeSubagentLoop(...args),
      turnAttachments: this.turnAttachments,
    });
    this.screens = new ScreenIntelligence({
      db, router,
      isDemoLlmMode: () => this.isDemoLlmMode(),
    });
    this.voice = new VoiceBridge({
      db, router, voiceActivity: this.voiceActivity, turns: this.turns, tools: this.tools,
      subagents: this.subagents, workerResourceLock: this.workerResourceLock,
      isDemoLlmMode: () => this.isDemoLlmMode(),
      isAgentBusy: (...args) => this.isAgentBusy(...args),
      interruptAgentRun: (...args) => this.interruptAgentRun(...args),
      executeSubagentLoop: (...args) => this.executeSubagentLoop(...args),
      history: this.history, delegation: this.delegation, screens: this.screens,
    });
    this.maintenance = new ContextMaintenance({
      db, bus, router, observations: this.observations, workerActivity: this.workerActivity,
      prompts: this.prompts, tools: this.tools, subagents: this.subagents,
      workerResourceLock: this.workerResourceLock, memoryExtractor: this.memoryExtractor,
      summarizer: this.summarizer, compactTimestamps: this.compactTimestamps,
      isDemoLlmMode: () => this.isDemoLlmMode(),
      resolvePromptBoxEnv: (...args) => this.resolvePromptBoxEnv(...args),
      invalidateSentPrefixState: (...args) => this.invalidateSentPrefixState(...args),
      interruptAgentRun: (...args) => this.interruptAgentRun(...args),
      history: this.history, summaries: this.summaries, delegation: this.delegation,
    });
    this.db.onTaskCompleted = (agentId, task) => {
      this.emitWebhookEvent(agentId, 'task.completed', { agentId, task });
    };
  }

  setScheduler(scheduler: AutomationScheduler): void {
    this.tools.setHooks({ scheduler });
  }

  setVoiceMainThreadNoticeHandler(
    handler: (notice: {
      agentId: string;
      userId: string;
      kind: 'approval-needed' | 'task-completed' | 'task-failed';
      summary: string;
      subagentId?: string;
      origin?: 'voice' | 'main';
    }) => void,
  ): void {
    this.voiceActivity.onVoiceMainThreadNotice = handler;
  }

  isDemoLlmMode(): boolean {
    return this.router.isDemoForced() || !this.router.hasRealConfiguredKey();
  }

  isDemoVoiceRoute(agentId: string): boolean {
    return this.router.isDemoForAgent(agentId, 'voiceCall');
  }

  async stopAll(): Promise<void> {
    this.tools.abortAllVoiceSyntheses();
    this.approvalExpiry.stop();
    this.backgroundWatchdog.stop();
    this.idleCompaction.stop();
    this.memoryScheduler.stop();
    this.memoryExtractor.stop();
    this.diagnosticScheduler.stop();
    this.pendingWorkLedger.shuttingDown = true;
    for (const timer of this.goalContinuationTimers.values()) {
      clearTimeout(timer);
    }
    this.goalContinuationTimers.clear();
    this.workerCompletion.stop();
    this.backgroundWakeups.stop();
    this.agentMessages.stop();
    this.backgroundJobs.shutdownAll();
    this.subagents.abortAll('Host shutting down');
    const stopping = this.turns.shutdown();
    await Promise.race([
      stopping,
      new Promise<void>((resolve) => setTimeout(resolve, 5000).unref?.()),
    ]);
    await Promise.all([this.drainWebhooks(), this.pendingWorkLedger.drainMirror()]);
  }

  setAutoOnboardingEnabled(enabled: boolean): void {
    this.autoOnboardingEnabled = enabled;
  }

  suppressOnboarding(agentId: string): void {
    this.onboardingSuppressed.add(agentId);
    this.cancelOnboarding(agentId);
  }

  cancelOnboarding(agentId: string): boolean {
    if (!this.onboardingInFlight.has(agentId)) return false;
    this.onboardingInFlight.delete(agentId);
    this.turns.current(agentId)?.cancel();
    return true;
  }

  forgetOnboarding(agentId: string): void {
    this.cancelOnboarding(agentId);
    this.onboardingSuppressed.delete(agentId);
    this.onboardingScheduledOnce.delete(agentId);
  }

  scheduleOnboarding(
    agentId: string,
    userId: string,
    opts?: { force?: boolean; prompt?: string },
  ): { isIntroductionInFlight: boolean } {
    if (!opts?.force && !this.autoOnboardingEnabled) return { isIntroductionInFlight: false };
    if (this.onboardingInFlight.has(agentId)) return { isIntroductionInFlight: true };
    if (this.onboardingSuppressed.has(agentId)) return { isIntroductionInFlight: false };
    if (!opts?.force && this.onboardingScheduledOnce.has(agentId)) return { isIntroductionInFlight: false };
    const agent = this.db.getAgentRecord(agentId);
    if (!agent || agent.isGroup) return { isIntroductionInFlight: false };
    if (this.db.hasVisibleConversationEntries(agentId)) {
      return { isIntroductionInFlight: false };
    }
    this.onboardingScheduledOnce.add(agentId);
    this.onboardingInFlight.add(agentId);
    void this.runHiddenTurn(agentId, userId, opts?.prompt ?? LOCAL_ONBOARDING_KICKSTART_PROMPT, {
      isOnboarding: true,
    });
    return { isIntroductionInFlight: true };
  }

  /** Attempt to steer an in-flight turn for `agentId` (preempting any idle model sample). */
  steerActiveTurn(agentId: string, prompt: string): { steered: boolean; preemptedIdleSample: boolean } {
    return this.turnSteer.trySteer(agentId, { text: prompt });
  }

  sendAgentMessage(params: {
    fromAgentId: string;
    userId: string;
    toAgentId?: string;
    toAgentName?: string;
    message: string;
    fallbackContent?: string;
    dispatchTurn?: boolean;
    /** Where the sender is working; a group when it takes its turn there. */
    conversationAgentId?: string;
  }): {
    ok: boolean;
    error?: string;
    fromAgentId?: string;
    toAgentId?: string;
    senderEntryId?: string;
    recipientEntryId?: string;
    dispatched?: boolean;
  } {
    return this.agentMessages.sendAgentMessage(params);
  }

  sendPrompt(input: SendPromptInput): { accepted: true; entries?: TolerantTranscriptEntry[] } {
    return dispatchPrompt({
      db: this.db, bus: this.bus, turns: this.turns,
      pendingWorkLedger: this.pendingWorkLedger, turnSteer: this.turnSteer,
      onboardingInFlight: this.onboardingInFlight,
      executeTurn: (...args) => this.executeTurn(...args),
      cancelOnboarding: (id) => this.cancelOnboarding(id),
      emitWebhookEvent: (...args) => this.emitWebhookEvent(...args),
      onUserTurnAdmitted: (id) => this.backgroundWakeups.noteUserTurn(id),
    }, input);
  }

  /** Enqueues a turn without appending a new user message (used by editMessage rerun and regenerateMessage). */
  runFollowUpTurn(
    agentId: string,
    userId: string,
    promptText: string,
    opts: {
      regeneratedFromEntryId?: string;
      preserveUnread?: boolean;
      groupSpeakerIds?: string[];
      role?: PromptRole;
      scenario?: ScenarioKey;
      automationRun?: AutomationRunContext;
      approvalExpiredFallback?: boolean;
    } = {},
  ): void {
    queueFollowUpTurn({
      db: this.db, bus: this.bus, pendingWorkLedger: this.pendingWorkLedger,
      approvals: this.approvals, executeTurn: (...args) => this.executeTurn(...args),
    }, agentId, userId, promptText, opts);
  }

  /**
   * One run of a routine that belongs to a group. The routine speaks in the group like a user message,
   * so every member a relay reaches later can read the task, and the user can follow the run there.
   */
  runGroupRoutine(
    groupId: string,
    userId: string,
    promptText: string,
    name = 'Routine',
    automationRun?: AutomationRunContext,
  ): void {
    queueGroupRoutine({
      db: this.db, bus: this.bus, pendingWorkLedger: this.pendingWorkLedger,
      executeTurn: (...args) => this.executeTurn(...args),
    }, groupId, userId, promptText, name, automationRun);
  }

  /** Enqueues a hidden system-initiated turn (automation/proactive/onboarding) without adding a visible user message. */
  async runHiddenTurn(
    agentId: string,
    userId: string,
    promptText: string,
    opts: {
      role?: PromptRole; isOnboarding?: boolean; proactiveTurn?: boolean; resumeAttempts?: number; groupSpeakerIds?: string[];
      recoveredEntries?: PendingWorkEntry[]; contextNotice?: boolean; backgroundJobId?: string;
      automationRun?: AutomationRunContext; approvalExpiredFallback?: boolean;
      targetUserSeq?: number; targetUserEntryId?: string;
      originRequestIds?: string[]; originSubagentIds?: string[];
      requireVisibleReply?: boolean;
      sourceActivityIds?: string[];
    } = {},
  ): Promise<void> {
    queueHiddenTurn({
      db: this.db, bus: this.bus, pendingWorkLedger: this.pendingWorkLedger,
      onboardingInFlight: this.onboardingInFlight, executeTurn: (...args) => this.executeTurn(...args),
    }, agentId, userId, promptText, opts);
  }

  getPromptAcceptanceStatus(clientNonce: string, userId: string, agentId?: string): { accepted: boolean; entries?: TolerantTranscriptEntry[] } | null {
    return promptAcceptanceStatus(this.db, clientNonce, userId, agentId);
  }

  registerExternalWorkerProvider(provider: (agentId: string) => LiveWorkerSummary[]): () => void {
    this.externalWorkerProviders.push(provider);
    return () => {
      const idx = this.externalWorkerProviders.indexOf(provider);
      if (idx >= 0) this.externalWorkerProviders.splice(idx, 1);
    };
  }

  syncActiveProgress(agentId: string, opts: { publish?: boolean } = {}): AgentRecord | null {
    return syncActiveProgress(this.db, this.bus, this.planMode, agentId, opts);
  }

  interruptAgentRun(agentId: string, opts: { discardSteers?: boolean } = {}): { accepted: true } {
    this.turns.interrupt(agentId, opts.discardSteers);
    this.onboardingInFlight.delete(agentId);
    this.cancelScheduledGoalRound(agentId);
    this.subagents.abortAllForConversation(agentId, 'Parent run interrupted');
    this.summarizer.abortForAgent(agentId);
    this.idleCompaction.abortAgent(agentId);
    void drainPendingWrites(this.checkpointWrites);
    // Expire the interrupted conversation's cards without running the denial follow-up.
    const pending = this.db.db.prepare(
      "SELECT entry_id FROM approvals WHERE agent_id = ? AND status = 'pending'",
    ).all(agentId) as Array<{ entry_id: string }>;
    for (const card of pending) this.cancelPendingSubagentApproval(agentId, card.entry_id, 'Run interrupted');
    const updated = this.db.updateAgentFields(agentId, {
      isRunning: this.turns.queued(agentId) > 0,
      isComposingMessage: false,
    });
    const synced = this.syncActiveProgress(agentId) ?? updated;
    if (synced) {
      this.bus.publish(
        'agent-upserted',
        { activeAgentId: agentId, agent: this.db.toAgentSummary(synced, false) },
        { ownerUserId: synced.ownerUserId, agentId },
      );
    }
    return { accepted: true };
  }

  private isAgentAlive(agentId: string): boolean {
    return this.db.db.open && Boolean(this.db.getAgentRecord(agentId));
  }

  /** Preserve visibility of per-conversation maps after moving the FIFO into TurnLifecycle. */
  getTurnLifecycleSizes() { return this.turns.sizes(); }

  /** Returns true if this specific agent currently has an active/queued turn. */
  isAgentBusy(agentId: string): boolean {
    const agent = this.db.getAgentRecord(agentId);
    return this.turns.busy(agentId) || Boolean(agent?.isRunning);
  }

  /** Wait until all queued turns for an agent finish (useful in tests). */
  async drainAgent(agentId: string): Promise<void> {
    if (this.backgroundWakeups.hasPending(agentId)) {
      const hasRunningJobs = this.backgroundJobs.listJobs(agentId).some((j) => j.status === 'running');
      if (!hasRunningJobs) this.backgroundWakeups.flushPending(agentId);
    }
    await this.turns.drain(agentId);
    if (this.workerCompletion.hasPendingWakeup(agentId)) {
      const hasRunningWorkers = this.subagents
        .listSubagents(agentId)
        .some((w) => w.conversationAgentId === agentId && w.status === 'running');
      if (!hasRunningWorkers) {
        this.workerCompletion.flushReadyForDrain(agentId);
        await this.turns.drain(agentId);
      }
    }
  }

  private executeTurn(
    agentId: string,
    userId: string,
    promptText: string,
    regeneratedFromEntryId?: string,
    turnOpts?: TurnOptions,
  ): Promise<void> {
    this.idleCompaction.abortAgent(agentId);
    if (!turnOpts?.hiddenPrompt) {
      this.backgroundWakeups.noteUserTurn(agentId);
    }
    const priority = turnOpts?.priority ?? (turnOpts?.hiddenPrompt || turnOpts?.role === 'automation' ? 'background' : 'user');
    return this.turns.enqueue(agentId, (turn) =>
      this.runTurn(turn, agentId, userId, promptText, regeneratedFromEntryId, turnOpts), () => {
        if (turnOpts?.pendingWorkKey) this.pendingWorkLedger.endTurn(turnOpts.pendingWorkKey);
      }, turnOpts?.backgroundJobId, { priority });
  }

  private runTurn(
    turn: TurnGeneration,
    agentId: string,
    userId: string,
    promptText: string,
    regeneratedFromEntryId?: string,
    turnOpts?: TurnOptions,
  ): Promise<void> {
    return runTurn({
      db: this.db, bus: this.bus, router: this.router, push: this.push, turns: this.turns,
      pendingWorkLedger: this.pendingWorkLedger, onboardingInFlight: this.onboardingInFlight,
      groupTurns: this.groupTurns, results: this.results, lastObservedContext: this.lastObservedContext,
      compactor: this.compactor, memoryExtractor: this.memoryExtractor, idleCompaction: this.idleCompaction, summaries: this.summaries,
      runBotLoop: (...args) => this.runBotLoop(...args),
      isAgentAlive: (id) => this.isAgentAlive(id), isAgentGoneForeignKeyError,
      syncActiveProgress: (id) => this.syncActiveProgress(id),
      emitWebhookEvent: (...args) => this.emitWebhookEvent(...args),
      inspectContext: (id) => this.inspectContext(id),
      isDemoLlmMode: () => this.isDemoLlmMode(),
      buildWarmCompactionPrefix: (id) => this.buildWarmCompactionPrefix(id),
      invalidateSentPrefixState: (id) => this.invalidateSentPrefixState(id),
    }, turn, agentId, userId, promptText, regeneratedFromEntryId, turnOpts);
  }

  private resolvePromptBoxEnv(agentId: string, userId: string, permittedTools: readonly ToolSpec[]) {
    return resolvePromptBoxEnv(this.db, this.boxManager, this.cuaRelay, agentId, userId, permittedTools);
  }

  private getSentPrefixState(key: string): SentPrefixState | null {
    return getSentPrefixState(this.sentPrefixStates, key);
  }

  private setSentPrefixState(key: string, state: SentPrefixState): void {
    rememberPrefixEntry(this.sentPrefixStates, key, state);
    this.trimPrefixCaches();
  }

  /** Never discard a running conversation's exact prefix or its diagnostic fingerprint.
   * If every entry is pinned, the last queued generation trims again on settlement. */
  private trimPrefixCaches(): void {
    trimPrefixEntries(this.sentPrefixStates, AgentKernel.MAX_SENT_PREFIX_CACHE_ENTRIES, this.turns);
    trimPrefixEntries(this.lastRequestFingerprints, AgentKernel.MAX_REQUEST_FINGERPRINT_ENTRIES, this.turns);
  }

  private async planRequestContext(
    agentId: string, messages: ChatMessage[], previous: SentPrefixState | null,
    maxContextTokens: number, signal: AbortSignal, scope: string, retentionMs: number,
    compactionSeq = 0,
  ) {
    await this.turnAttachments.prewarmHeicForMessages(messages, { previous, compactionSeq, signal });
    return planRequestContext(this.contextCacheTracker, this.toolSpills, agentId, messages, previous,
      maxContextTokens, signal, scope, retentionMs, compactionSeq);
  }

  private cancelScheduledGoalRound(agentId: string): void {
    cancelScheduledGoalRound(this.goalContinuationTimers, agentId);
  }

  /** A new transcript or deletion ends the compaction window. Routine prefix
   * invalidation (including compaction itself) must preserve the rate limit.
   * Opening a new topic (`topicReset`) clears prefix/compaction caches while
   * preserving active working state, sticky routes, and background continuations. */
  resetAgentRuntime(agentId: string, opts: { deleted?: boolean; topicReset?: boolean } = {}): void {
    this.invalidateSentPrefixState(agentId);
    this.compactTimestamps.delete(agentId);
    this.summarizer.abortForAgent(agentId);
    this.idleCompaction.abortAgent(agentId);
    if (!opts.topicReset) {
      if (opts.deleted) {
        this.subagents.purgeAgent(agentId);
      } else {
        this.subagents.abortAllForConversation(agentId, 'Agent runtime reset');
      }
      this.cancelScheduledGoalRound(agentId);
      this.fsGuard.clearAgent(agentId);
      this.memoryExtractor.pruneAgent(agentId);
      this.workerCompletion.cancelWakeup(agentId);
      this.backgroundWakeups.cancelAgent(agentId);
      this.agentMessages.invalidateAgent(agentId);
      this.lastStickyWorkerByConv.delete(agentId);
      this.voiceActivity.lastStickyVoiceWorkerByConv.delete(agentId);
      this.voiceActivity.voiceDispatchedAgents.delete(agentId);
      this.voiceActivity.recentVoiceWorkerOutcomesByAgent.delete(agentId);
      this.router.clearAgentPins(agentId);
    }
    this.idleCompaction.forgetAgent(agentId);
    this.lastObservedContext.delete(agentId);
    this.observations.lastMicroCompactionByAgent.delete(agentId);
    this.observations.lastForkParityByAgent.delete(agentId);
    this.turnAttachments.clear(agentId);
    this.tools.invalidateToolLookup(agentId);
    if (opts.deleted) {
      this.forgetOnboarding(agentId);
      this.boxManager.releaseHostClient(agentId);
    }
  }

  invalidateSentPrefixState(agentId: string, reason: 'reset' | 'overflow' = 'reset'): void {
    invalidatePrefixCaches(agentId, this.sentPrefixStates, this.lastRequestFingerprints, this.history, this.db, reason);
  }

  private setLastRequestFingerprint(key: string, fp: RequestFingerprint): void {
    rememberPrefixEntry(this.lastRequestFingerprints, key, fp);
    this.trimPrefixCaches();
  }

  private runBotLoop(
    conversation: AgentRecord,
    speaker: AgentRecord,
    userId: string,
    requestId: string,
    turn: TurnGeneration,
    isGroup: boolean,
    regeneratedFromEntryId?: string,
    turnOpts?: TurnOptions,
  ): Promise<Usage> {
    const turnSummarizer = new Proxy(this.summarizer, {
      get: (target, prop, receiver) => {
        if (prop === 'maybeStartBackgroundSummarization') {
          return (p: Parameters<SummarizationOrchestrator['maybeStartBackgroundSummarization']>[0]) =>
            target.maybeStartBackgroundSummarization({ signal: turn.signal, ...p });
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === 'function' ? val.bind(target) : val;
      },
    });
    return runBotLoop({
      ...this.toolBatchDeps, turns: this.turns, tools: this.tools, summaries: this.summaries,
      summarizer: turnSummarizer, backgroundJobs: this.backgroundJobs, contextCacheTracker: this.contextCacheTracker,
      lastObservedContext: this.lastObservedContext, lastRequestFingerprints: this.lastRequestFingerprints,
      tracer: this.tracer, modelObserver: this.modelObserver, isAgentGoneForeignKeyError,
      hostVersion: this.hostVersion,
      isAgentAlive: (id) => this.isAgentAlive(id),
      isDemoLlmMode: () => this.isDemoLlmMode(),
      getSentPrefixState: (key) => this.getSentPrefixState(key),
      setSentPrefixState: (key, state) => this.setSentPrefixState(key, state),
      setLastRequestFingerprint: (key, fp) => this.setLastRequestFingerprint(key, fp),
      invalidateSentPrefixState: (id, reason) => this.invalidateSentPrefixState(id, reason),
      planRequestContext: (...args) => this.planRequestContext(...args),
      buildWarmCompactionPrefix: (id) => this.buildWarmCompactionPrefix(id),
      buildVisionObservationMessage: (...args) => this.buildVisionObservationMessage(...args),
      appendReplyToPrompt: (...args) => this.appendReplyToPrompt(...args),
      executeTurn: (...args) => this.executeTurn(...args),
      getLastUserTurnAtMs: (id) => this.backgroundWakeups.getLastUserTurnAtMs(id),
      onBackgroundJobReported: (id, jobId) => this.backgroundWakeups.markJobReported(id, jobId),
      listSubagents: (id) => this.listSubagents(id),
      getSubagent: (id) => this.subagents.getSubagent(id),
      idleCompaction: this.idleCompaction, memoryExtractor: this.memoryExtractor, memoryManager: this.memoryManager,
      voice: this.voice, voiceActivity: this.voiceActivity,
      scheduleGoalRound: (...args) => this.scheduleGoalRound(...args),
      cancelScheduledGoalRound: (id) => this.cancelScheduledGoalRound(id),
      syncTurnAttachmentsToBox: (conversationAgentId, tail) =>
        this.syncTurnAttachmentsToBox(conversationAgentId, tail, { deferUploads: true }),
      prewarmTranscriptAttachments: (...args) => this.prewarmTranscriptAttachments(...args),
      buildChatHistory: (...args) => this.buildChatHistory(...args),
      handOffMainTurnToBackground: (params) => this.handOffMainTurnToBackground(params),
      requeueHiddenTurn: (id, uid, text, opts) => void this.runHiddenTurn(id, uid, text, opts),
    }, conversation, speaker, userId, requestId, turn, isGroup, regeneratedFromEntryId, turnOpts);
  }

  /**
   * Continue after the user answered a form or widget. In a group only the member that asked goes on,
   * behind whatever runs there now; a 1:1 chat that is already busy reads the answer in that turn.
   */
  private resumeAfterCard(agent: AgentRecord, card: TolerantTranscriptEntry, promptText: string): void {
    const authorId = (card as { author?: { id?: string } }).author?.id;
    const sm = card as { message?: { widget?: { groupRoomId?: string }; form?: { groupRoomId?: string } } };
    const originGroupId = sm.message?.widget?.groupRoomId ?? sm.message?.form?.groupRoomId;
    if (originGroupId && !agent.isGroup) {
      this.runFollowUpTurn(originGroupId, agent.ownerUserId, promptText, { groupSpeakerIds: [agent.id] });
      return;
    }
    if (agent.isGroup && authorId) {
      this.runFollowUpTurn(agent.id, agent.ownerUserId, promptText, { groupSpeakerIds: [authorId] });
    } else if (!this.turns.busy(agent.id)) {
      this.runFollowUpTurn(agent.id, agent.ownerUserId, promptText);
    }
  }

  private scheduleGoalRound(convId: string, userId: string, expectedVersion: number): void {
    scheduleGoalRound({
      db: this.db, timers: this.goalContinuationTimers, pendingWorkLedger: this.pendingWorkLedger,
      workingState: this.workingState, cancelScheduledGoalRound: (id) => this.cancelScheduledGoalRound(id),
      runHiddenTurn: (...args) => this.runHiddenTurn(...args),
    }, convId, userId, expectedVersion);
  }

  evaluateDraftSkill(
    skillId: string,
    agentId: string,
    userId?: string,
    opts?: { maxCases?: number; replayFn?: SkillEvalReplayFn; signal?: AbortSignal },
  ): Promise<SkillEvalResult> {
    return evaluateSkillAblation(
      {
        db: this.db,
        bus: this.bus,
        prompts: this.prompts,
        router: this.router,
        tools: this.tools,
        connectors: this.connectors,
      },
      {
        skillId,
        agentId,
        userId,
        maxCases: opts?.maxCases,
        replayFn: opts?.replayFn,
        signal: opts?.signal,
      },
    );
  }

  rollbackFilesForRequests(
    agentId: string,
    userId: string,
    requestIds: readonly string[],
  ): Promise<{ restored: string[]; removed: string[]; errors: Array<{ path: string; error: string }> }> {
    return rollbackFilesForRequests(this.db, this.boxManager, agentId, userId, requestIds);
  }

  hasPendingBackgroundWakeup(agentId: string): boolean {
    return this.workerCompletion.hasPendingWakeup(agentId) || this.backgroundWakeups.hasPending(agentId);
  }

  getSessionProjection(agentId: string): SessionProjection {
    return getSessionProjection({
      db: this.db, turns: this.turns, planMode: this.planMode, workingState: this.workingState,
      listSubagents: (id) => this.subagents.listRunningForConversation(id, { excludeOrigin: 'voice' }),
      subagentLiveActivity: this.subagentLiveActivity,
      backgroundJobs: this.backgroundJobs, tracer: this.tracer,
      hasPendingWakeup: (id) => this.hasPendingBackgroundWakeup(id),
    }, agentId);
  }

  listSubagents(parentAgentId: string): SubagentRecord[] {
    return this.subagents.listSubagents(parentAgentId);
  }

  private appendReplyToPrompt(agentId: string, text: string, replyTo?: string): string {
    const rid = typeof replyTo === 'string' ? replyTo.trim() : '';
    if (!rid) return text;
    const note = formatReplyToContext(this.db, agentId, rid);
    return text ? `${text}\n\n${note}` : note;
  }

  cancelActiveTool(agentId: string): { ok: boolean; cancelled: boolean } {
    const cancelled = this.turnSteer.cancelActiveTool(agentId);
    if (cancelled) {
      this.syncActiveProgress(agentId, { publish: true });
    }
    return { ok: true, cancelled };
  }

  stopBackgroundJob(agentId: string, jobId: string) {
    const res = this.backgroundJobs.stopJob(agentId, jobId);
    this.syncActiveProgress(agentId, { publish: true });
    return res;
  }

  async resolvePlanDecision(
    agentId: string,
    userId: string,
    decision: 'approve' | 'reject' | 'exit',
    feedback = '',
  ) {
    const plan =
      decision === 'approve'
        ? this.planMode.approve(agentId, feedback)
        : decision === 'reject'
          ? this.planMode.reject(agentId, feedback)
          : this.planMode.exit(agentId);
    this.syncActiveProgress(agentId, { publish: true });
    if (decision === 'approve') {
      const prompt = feedback.trim()
        ? `计划已确认，请按计划开始执行。补充说明：${feedback.trim()}`
        : '计划已确认，请按计划开始执行。';
      await this.sendPrompt({ agentId, userId, prompt, clientNonce: `plan-approve-${uuid().slice(0, 12)}` });
    }
    return { ok: true, plan };
  }

  controlGoal(agentId: string, action: 'pause' | 'resume' | 'clear') {
    return controlGoal({
      db: this.db, cancelScheduledGoalRound: (id) => this.cancelScheduledGoalRound(id),
      scheduleGoalRound: (...args) => this.scheduleGoalRound(...args),
      syncActiveProgress: (...args) => this.syncActiveProgress(...args),
    }, agentId, action);
  }

  async runVoiceTurn(
    agentId: string,
    userId: string,
    userText: string,
    signal?: AbortSignal,
  ): Promise<{ text: string; ok: boolean }> {
    return this.streamVoiceTurn(agentId, userId, userText, () => {}, signal);
  }

  emitWebhookEvent(agentId: string | null, eventName: WebhookEventName, payload: Record<string, unknown>) {
    return this.webhooks.emitWebhookEvent(agentId, eventName, payload);
  }

  drainWebhooks() {
    return this.webhooks.drainWebhooks();
  }

  private publishToolArtifacts(...args: Parameters<ToolResultPublisher['publishToolArtifacts']>) {
    return this.results.publishToolArtifacts(...args);
  }

  private syncTurnAttachmentsToBox(
    conversationAgentId: string,
    tail: TolerantTranscriptEntry[],
    opts?: { deferUploads?: boolean },
  ) {
    return this.turnAttachments.syncTurnAttachmentsToBox(conversationAgentId, tail, opts);
  }

  private prewarmTranscriptAttachments(conversationAgentId: string, entries: readonly TolerantTranscriptEntry[]) {
    return this.turnAttachments.prewarmTranscriptAttachments(conversationAgentId, entries);
  }

  private collectVisionFrames(execRes: ToolExecutionResult) {
    return this.turnAttachments.collectVisionFrames(execRes);
  }

  private buildVisionObservationMessage(frames: VisionFrame[], sent: ChatMessage[]) {
    return this.turnAttachments.buildVisionObservationMessage(frames, sent);
  }

  private buildWarmCompactionPrefix(agentId: string) {
    return this.history.buildWarmCompactionPrefix(agentId);
  }

  private buildChatHistory(...args: Parameters<ChatHistory['buildChatHistory']>) {
    return this.history.buildChatHistory(...args);
  }

  setMcpQuestionResolutionHook(handler: Parameters<ApprovalCoordinator['setMcpQuestionResolutionHook']>[0]) {
    return this.approvals.setMcpQuestionResolutionHook(handler);
  }

  private subagentApprovalWaiterKey(agentId: string, entryId: string) {
    return this.approvals.subagentApprovalWaiterKey(agentId, entryId);
  }

  private cancelPendingSubagentApproval(approvalTargetId: string, entryId: string, reason: string) {
    return this.approvals.cancelPendingSubagentApproval(approvalTargetId, entryId, reason);
  }

  resolveApproval(params: Parameters<ApprovalCoordinator['resolveApproval']>[0]) {
    return this.approvals.resolveApproval(params);
  }

  hasPendingApprovalsForAutomationRun(runId: string) {
    return this.approvals.hasPendingApprovalsForAutomationRun(runId);
  }

  waitForAutomationApprovalSettlement(runId: string) {
    return this.approvals.waitForAutomationApprovalSettlement(runId);
  }

  consumeAutomationApprovalOutcome(runId: string) {
    return this.approvals.consumeAutomationApprovalOutcome(runId);
  }

  expirePendingApprovalsForAutomationRun(runId: string, reason?: string) {
    return this.approvals.expirePendingApprovalsForAutomationRun(runId, reason);
  }

  submitUserForm(agentId: string, entryId: string, values: Record<string, unknown>) {
    return this.approvals.submitUserForm(agentId, entryId, values);
  }

  dismissUserForm(agentId: string, entryId: string) {
    return this.approvals.dismissUserForm(agentId, entryId);
  }

  respondToWidget(agentId: string, entryId: string, value: unknown) {
    return this.approvals.respondToWidget(agentId, entryId, value);
  }

  dismissWidget(agentId: string, entryId: string) {
    return this.approvals.dismissWidget(agentId, entryId);
  }

  private executeSubagentLoop(params: Parameters<WorkerLoop['executeSubagentLoop']>[0]) {
    return this.workerLoop.executeSubagentLoop(params);
  }

  runSubagent(params: Parameters<WorkerDelegation['runSubagent']>[0]) {
    return this.delegation.runSubagent(params);
  }

  spawnBackgroundSubagent(params: Parameters<WorkerDelegation['spawnBackgroundSubagent']>[0]) {
    return this.delegation.spawnBackgroundSubagent(params);
  }

  handOffMainTurnToBackground(params: Parameters<WorkerDelegation['handOffMainTurnToBackground']>[0]) {
    return this.delegation.handOffMainTurnToBackground(params);
  }

  messageSubagent(params: Parameters<WorkerDelegation['messageSubagent']>[0]) {
    return this.delegation.messageSubagent(params);
  }

  runRalphLoop(params: Parameters<WorkerDelegation['runRalphLoop']>[0]) {
    return this.delegation.runRalphLoop(params);
  }

  runWorkflow(params: Parameters<WorkerDelegation['runWorkflow']>[0]) {
    return this.delegation.runWorkflow(params);
  }

  getRecentStickyWorker(convId: string) {
    return this.delegation.getRecentStickyWorker(convId);
  }

  dispatchWorkerTask(params: Parameters<WorkerDelegation['dispatchWorkerTask']>[0]) {
    return this.delegation.dispatchWorkerTask(params);
  }

  checkWorkerStatus(params: Parameters<WorkerDelegation['checkWorkerStatus']>[0]) {
    return this.delegation.checkWorkerStatus(params);
  }

  messageWorker(params: Parameters<WorkerDelegation['messageWorker']>[0]) {
    return this.delegation.messageWorker(params);
  }

  cancelWorker(params: Parameters<WorkerDelegation['cancelWorker']>[0]) {
    return this.delegation.cancelWorker(params);
  }

  awaitSubagent(...args: Parameters<WorkerDelegation['awaitSubagent']>) {
    return this.delegation.awaitSubagent(...args);
  }

  steerSubagent(subagentId: string, message: string, parentAgentId?: string) {
    return this.delegation.steerSubagent(subagentId, message, parentAgentId);
  }

  stopSubagent(subagentId: string, reason?: string, parentAgentId?: string) {
    return this.delegation.stopSubagent(subagentId, reason, parentAgentId);
  }

  createVoiceScreenTimeline(agentId: string, userId: string, callId: string) {
    return this.screens.createVoiceScreenTimeline(agentId, userId, callId);
  }

  synthesizeTeachSkill(agentId: string, userId: string, input: TeachSynthesisInput) {
    return this.screens.synthesizeTeachSkill(agentId, userId, input);
  }

  getMainThreadVoiceStatus(agentId: string) {
    return this.voice.getMainThreadVoiceStatus(agentId);
  }

  getVoiceWorkerStatus(agentId: string) {
    return this.voice.getVoiceWorkerStatus(agentId);
  }

  cancelVoiceTasks(agentId: string, reason?: string) {
    return this.voice.cancelVoiceTasks(agentId, reason);
  }

  private dispatchVoiceWorkerTask(params: Parameters<VoiceBridge['dispatchVoiceWorkerTask']>[0]) {
    return this.voice.dispatchVoiceWorkerTask(params);
  }

  streamVoiceTurn(...args: Parameters<VoiceBridge['streamVoiceTurn']>) {
    return this.voice.streamVoiceTurn(...args);
  }

  inspectContext(...args: Parameters<ContextMaintenance['inspectContext']>) {
    return this.maintenance.inspectContext(...args);
  }

  /**
   * Non-destructively split & slim heavy historical tool-call / tool-result bursts
   * out of a Bot's live main-thread context while preserving all visual chat history.
   */
  slimLegacyContext(...args: Parameters<ContextMaintenance['slimLegacyContext']>) {
    return this.maintenance.slimLegacyContext(...args);
  }

  /**
   * Compact a persisted worker/sticky-subagent session independently of the main thread.
   */
  compactWorkerContext(agentId: string, subagentId: string, opts?: { useLlm?: boolean }) {
    return this.maintenance.compactWorkerContext(agentId, subagentId, opts);
  }

  compactIdleWorkersForAgent(...args: Parameters<ContextMaintenance['compactIdleWorkersForAgent']>) {
    return this.maintenance.compactIdleWorkersForAgent(...args);
  }

  compactAllWorkers(agentId: string, opts?: { useLlm?: boolean }) {
    return this.maintenance.compactAllWorkers(agentId, opts);
  }

  compactScopedContext(...args: Parameters<ContextMaintenance['compactScopedContext']>) {
    return this.maintenance.compactScopedContext(...args);
  }

  /** Retire a worker session or clear the conversation's sticky worker binding. */
  resetWorkerContext(agentId: string, subagentId?: string) {
    return this.maintenance.resetWorkerContext(agentId, subagentId);
  }

  compactContext(...args: Parameters<ContextMaintenance['compactContext']>) {
    return this.maintenance.compactContext(...args);
  }
}

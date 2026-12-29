import type { HostDatabase } from '../storage/db.js';
import type { TurnLifecycle } from './turn-lifecycle.js';
import { type VoiceCallTurnInput, type VoiceSidecarState } from './voice-tools.js';
import { type VoiceScreenTimeline, type SubagentRuntime, type WorkerResourceLock } from './engine/index.js';
import type { PromptRole } from './prompt-assembler.js';
import type { ModelRouter } from './router.js';
import type { ToolRunner } from './tools.js';
import type { VoiceActivity } from './worker-activity.js';
import type { ChatHistory } from './chat-history.js';
import type { WorkerLoop } from './worker-loop.js';
import type { WorkerDelegation } from './worker-delegation.js';
import type { ScreenIntelligence } from './screen-intelligence.js';
import { VoiceReply } from './voice-bridge/reply.js';
import { buildVoiceRequest, resolveVoiceRoute } from './voice-bridge/request.js';
import {
  formatMainThreadVoiceStatusBlock,
  formatVoiceCallStatusBlock,
  getLatestVisibleNonVoiceReplyPreview,
  getMainThreadVoiceStatus,
  getVoiceWorkerStatus,
  readPendingApprovals,
} from './voice-bridge/status.js';
import { streamVoiceStep } from './voice-bridge/stream-step.js';
import { executeVoiceTools } from './voice-bridge/tool-calls.js';
import { prepareVoiceVision } from './voice-bridge/vision.js';
import {
  cancelVoiceTasks,
  findReusableVoiceWorker,
  inferVoiceSubagentType,
  startVoiceWorkerTask,
} from './voice-bridge/workers.js';

interface VoiceBridgeDeps {
  db: HostDatabase;
  router: ModelRouter;
  voiceActivity: VoiceActivity;
  turns: TurnLifecycle;
  tools: ToolRunner;
  subagents: SubagentRuntime;
  workerResourceLock: WorkerResourceLock;
  isDemoLlmMode: () => boolean;
  isAgentBusy: (agentId: string) => boolean;
  interruptAgentRun: (agentId: string) => void;
  executeSubagentLoop: WorkerLoop['executeSubagentLoop'];
  history: ChatHistory;
  delegation: WorkerDelegation;
  screens: ScreenIntelligence;
}

/** Bridge the voice sidecar to chat and its isolated workers without taking ownership of chat turns. */
export class VoiceBridge {
  constructor(private readonly deps: VoiceBridgeDeps) {}

  getLatestVisibleNonVoiceReplyPreview(agentId: string, maxChars = 160): string | null {
    return getLatestVisibleNonVoiceReplyPreview(this.deps, agentId, maxChars);
  }

  private readPendingApprovals(agentId: string) {
    return readPendingApprovals(this.deps, agentId);
  }

  getMainThreadVoiceStatus(agentId: string): {
    busy: boolean;
    queuedTurns: number;
    awaitingUserResponse: unknown;
    pendingApprovals: Array<{ id: string; approvalType: string; toolName: string; createdAtMs: number }>;
    openTasks: Array<{ title: string; status: string }>;
    runningWorkers: Array<{ id: string; subagentType: string; prompt: string; elapsedSec: number }>;
    latestReplyPreview: string | null;
  } {
    return getMainThreadVoiceStatus(
      this.deps,
      agentId,
      () => this.readPendingApprovals(agentId),
      () => this.getLatestVisibleNonVoiceReplyPreview(agentId),
    );
  }

  private inferVoiceSubagentType(task: string, includeLiveScreen: boolean): PromptRole {
    return inferVoiceSubagentType(task, includeLiveScreen);
  }

  getVoiceWorkerStatus(agentId: string): {
    runningWorkers: Array<{ subagentId: string; subagentType: string; elapsedSec: number; stepsCompleted: number; prompt: string }>;
    recentOutcomes: Array<{ subagentId: string; task: string; status: 'done' | 'error' | 'aborted'; summary: string; atMs: number }>;
    pendingApprovals: Array<{ id: string; approvalType: string; toolName: string; createdAtMs: number }>;
    stickyVoiceWorkerId: string | null;
    mainThreadBusy: boolean;
  } {
    return getVoiceWorkerStatus(this.deps, agentId, () => this.readPendingApprovals(agentId));
  }

  private formatVoiceCallStatusBlock(status: ReturnType<VoiceBridge['getVoiceWorkerStatus']>): string {
    return formatVoiceCallStatusBlock(status);
  }

  cancelVoiceTasks(agentId: string, reason?: string): { cancelled: boolean; cancelledWorkers: number } {
    return cancelVoiceTasks(this.deps, agentId, reason);
  }

  async dispatchVoiceWorkerTask(params: {
    agentId: string;
    userId: string;
    task: string;
    includeLiveScreen: boolean;
    interruptCurrent: boolean;
    reuseCurrentTask: boolean;
    visionImages: Array<{ mimeType: string; base64: string }>;
    visionNote: string;
  }): Promise<Record<string, unknown>> {
    if (params.interruptCurrent) {
      this.cancelVoiceTasks(params.agentId, 'Replaced by new voice request');
    }
    if (params.reuseCurrentTask) {
      const targetId = findReusableVoiceWorker(this.deps, params.agentId);
      if (targetId) {
        return await this.deps.delegation.messageSubagent({
          subagentId: targetId,
          message: params.task,
          parentAgentId: params.agentId,
          conversationAgentId: params.agentId,
          userId: params.userId,
          awaitResult: false,
          origin: 'voice',
          bubbleApprovals: false,
        });
      }
    }

    const subagentType = this.inferVoiceSubagentType(params.task, params.includeLiveScreen);
    return startVoiceWorkerTask(this.deps, params, subagentType);
  }

  private formatMainThreadVoiceStatusBlock(status: ReturnType<VoiceBridge['getMainThreadVoiceStatus']>): string {
    return formatMainThreadVoiceStatusBlock(status);
  }

  async streamVoiceTurn(
    agentId: string,
    userId: string,
    userText: string,
    onTextDelta: (delta: string) => void,
    signal?: AbortSignal,
    priorCallTurns?: VoiceCallTurnInput[],
    visionContext?: {
      images?: Array<{ mimeType: string; base64: string }>;
      note?: string;
      capturedAtMs?: number;
      seq?: number;
      screenVisionActive?: boolean;
      timeline?: VoiceScreenTimeline;
      requestFreshFrame?: (reason: string) => Promise<
        | {
            images?: Array<{ mimeType: string; base64: string }>;
            note?: string;
            capturedAtMs?: number;
            seq?: number;
          }
        | undefined
      >;
    },
    live?: { responseId: string; session: VoiceSidecarState; caller: VoiceCallTurnInput },
  ): Promise<{
    text: string;
    ok: boolean;
    error?: string;
    errorCode?: string;
    dispatchedToMainThread?: boolean;
    dispatchedVoiceTask?: boolean;
    voiceWorkerId?: string;
    mainThreadPrompt?: string;
    endVoiceCall?: boolean;
    endVoiceCallReason?: string;
  }> {
    const agent = this.deps.db.getAgentRecord(agentId);
    if (!agent) return { text: '', ok: false, errorCode: 'agent_not_found', error: 'Agent not found' };

    const input = { agentId, userId, userText, onTextDelta, signal, priorCallTurns, live };
    const route = resolveVoiceRoute(this.deps.router, agentId);
    const vision = await prepareVoiceVision(this.deps, input, route.voiceVisionSupported, visionContext);
    if (signal?.aborted) return { text: '', ok: false, errorCode: 'aborted' };

    const turn = buildVoiceRequest(
      this.deps, agent, input, route, vision,
      () => this.formatVoiceCallStatusBlock(this.getVoiceWorkerStatus(agentId)),
    );
    const reply = new VoiceReply();
    try {
      let stepTools = turn.voiceOrchestrationTools;
      for (let step = 0; step < 2; step++) {
        if (signal?.aborted) break;
        const result = await streamVoiceStep(this.deps, turn, stepTools, step, reply.textAccum);
        const { stepText, stepCalls } = result;
        stepTools = result.stepTools;
        reply.sawReasoning ||= result.sawReasoning;
        reply.textAccum += stepText;
        if (step >= 1 || stepCalls.length === 0 || signal?.aborted) break;

        const { alreadySpoke, needsFollowupStep } = await executeVoiceTools(this.deps, this, turn, reply, result);
        // Avoid a redundant step-1 confirmation round-trip (and stuttering TTS) when step 0 already spoke naturally.
        const spokeByEndOfStep = alreadySpoke || reply.textAccum.trim().length > 0;
        if (step === 0 && !needsFollowupStep && spokeByEndOfStep) break;
        if (reply.endVoiceCallRequested) stepTools = [];
      }
      return reply.finish(turn);
    } catch (err) {
      return reply.fail(turn, err);
    }
  }
}

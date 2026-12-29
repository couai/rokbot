import { stripMarkdownForSpeech } from '../../server/voice-synthesis.js';
import type { SubagentRuntime } from '../engine/index.js';
import type { ToolCall } from '../providers/types.js';
import type { ToolRunner } from '../tools.js';
import type { VoiceActivity } from '../worker-activity.js';
import type { WorkerDelegation } from '../worker-delegation.js';
import type { VoiceReply } from './reply.js';
import type { PreparedVoiceTurn } from './request.js';
import type { getVoiceWorkerStatus } from './status.js';
import { filterValidImages } from './vision.js';
import type { VoiceWorkerTask } from './workers.js';

interface ToolDeps {
  subagents: SubagentRuntime;
  voiceActivity: VoiceActivity;
  delegation: WorkerDelegation;
  tools: ToolRunner;
  isAgentBusy: (agentId: string) => boolean;
  interruptAgentRun: (agentId: string) => void;
}

interface VoiceActions {
  dispatchVoiceWorkerTask(params: VoiceWorkerTask): Promise<Record<string, unknown>>;
  getVoiceWorkerStatus: (agentId: string) => ReturnType<typeof getVoiceWorkerStatus>;
  cancelVoiceTasks(agentId: string, reason?: string): { cancelled: boolean; cancelledWorkers: number };
}

export async function executeVoiceTools(
  deps: ToolDeps,
  actions: VoiceActions,
  turn: PreparedVoiceTurn,
  reply: VoiceReply,
  { stepText, stepCalls }: { stepText: string; stepCalls: ToolCall[] },
) {
  const { agentId, userId, userText, onTextDelta, signal, messages, vision } = turn;
  const { activeVision } = vision;
  let { visionImages, visionNote } = vision;
  const { executedToolNames } = reply;
  const alreadySpoke = stepText.trim().length > 0;
  const followUpNote = alreadySpoke
    ? 'You already spoke to the caller before this tool finished. Only add genuinely new info; do NOT repeat your earlier sentence.'
    : 'Confirm briefly and naturally in plain spoken text (no dispatch/main-thread jargon).';
  let needsFollowupStep = false;

  messages.push({ role: 'assistant', content: stepText, toolCalls: stepCalls });
  for (const tc of stepCalls) {
    if (signal?.aborted) break;
    const args = tc.arguments && typeof tc.arguments === 'object' ? tc.arguments : {};
    if (tc.name === 'RunVoiceTask' || tc.name === 'DispatchToMainThread') {
      const task = (typeof args.task === 'string' && args.task.trim()) || userText.trim();
      if (
        args.includeLiveScreen !== false &&
        activeVision?.requestFreshFrame &&
        (!activeVision.capturedAtMs || Date.now() - activeVision.capturedAtMs > 1_500)
      ) {
        const refreshed = await activeVision.requestFreshFrame('run_voice_task').catch(() => undefined);
        if (refreshed) {
          const pulledImgs = filterValidImages(refreshed.images);
          if (pulledImgs.length > 0) {
            activeVision.images = pulledImgs;
            visionImages = [pulledImgs[pulledImgs.length - 1]!];
          }
          if (typeof refreshed.note === 'string' && refreshed.note.trim()) {
            visionNote = refreshed.note.trim().slice(0, 4000);
            activeVision.note = visionNote;
          }
          if (refreshed.capturedAtMs !== undefined) {
            activeVision.capturedAtMs = refreshed.capturedAtMs;
          }
          if (refreshed.seq !== undefined) {
            activeVision.seq = refreshed.seq;
          }
        }
      }
      if (signal?.aborted) break;
      const workerRes = await actions.dispatchVoiceWorkerTask({
        agentId,
        userId,
        task,
        includeLiveScreen: args.includeLiveScreen !== false,
        interruptCurrent: args.interruptCurrent === true,
        reuseCurrentTask: args.reuseCurrentTask === true,
        visionImages: visionImages.slice(-1),
        visionNote,
      });
      const ok = workerRes.ok === true;
      if (ok) {
        reply.dispatchedVoiceTask = true;
        if (typeof workerRes.subagentId === 'string') reply.voiceWorkerId = workerRes.subagentId;
        executedToolNames.push(tc.name);
      } else {
        needsFollowupStep = true;
      }
      messages.push({
        role: 'tool',
        toolCallId: tc.id,
        name: tc.name,
        content: JSON.stringify({
          ...workerRes,
          note: ok
            ? followUpNote
            : 'Task could not start. Briefly explain why to the caller in plain spoken text.',
        }),
        ...(ok ? {} : { isError: true }),
      });
    } else if (tc.name === 'SteerVoiceTask') {
      const instruction =
        (typeof args.instruction === 'string' && args.instruction.trim()) || userText.trim();
      const runningVoice = deps.subagents
        .listRunningSubagents(agentId)
        .find((r) => r.origin === 'voice');
      const sticky = deps.voiceActivity.lastStickyVoiceWorkerByConv.get(agentId);
      const targetId =
        runningVoice?.id ??
        (sticky && Date.now() - sticky.settledAtMs <= 15 * 60_000 ? sticky.subagentId : undefined);
      if (!targetId) {
        needsFollowupStep = true;
        messages.push({
          role: 'tool',
          toolCallId: tc.id,
          name: tc.name,
          content: JSON.stringify({
            ok: false,
            error: 'No active or recent voice task to adjust.',
            note: 'Let the caller know naturally that no voice task is currently running.',
          }),
          isError: true,
        });
      } else {
        const res = await deps.delegation.messageSubagent({
          subagentId: targetId,
          message: instruction,
          parentAgentId: agentId,
          conversationAgentId: agentId,
          userId,
          awaitResult: false,
          origin: 'voice',
        });
        const ok = res.ok === true;
        if (ok) {
          reply.steeredVoiceTask = true;
          reply.voiceWorkerId = targetId;
          executedToolNames.push(tc.name);
        } else {
          needsFollowupStep = true;
        }
        messages.push({
          role: 'tool',
          toolCallId: tc.id,
          name: tc.name,
          content: JSON.stringify({ ...res, note: followUpNote }),
          ...(ok ? {} : { isError: true }),
        });
      }
    } else if (tc.name === 'CheckVoiceTaskStatus' || tc.name === 'CheckMainThreadStatus') {
      needsFollowupStep = true;
      const freshVoiceStatus = actions.getVoiceWorkerStatus(agentId);
      executedToolNames.push(tc.name);
      messages.push({
        role: 'tool',
        toolCallId: tc.id,
        name: tc.name,
        content: JSON.stringify({
          ...freshVoiceStatus,
          note: alreadySpoke
            ? 'You already spoke before checking. Only report the new status info without repeating yourself.'
            : 'Briefly share the status in natural spoken text.',
        }),
      });
    } else if (tc.name === 'CancelVoiceTask') {
      const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : undefined;
      const res = actions.cancelVoiceTasks(agentId, reason);
      reply.cancelledVoiceTask = true;
      executedToolNames.push(tc.name);
      messages.push({
        role: 'tool',
        toolCallId: tc.id,
        name: tc.name,
        content: JSON.stringify({
          ok: true,
          ...res,
          ...(reason ? { reason } : {}),
          note: followUpNote,
        }),
      });
    } else if (tc.name === 'CancelMainThreadTask') {
      const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : undefined;
      const voiceRes = actions.cancelVoiceTasks(agentId, reason);
      let mainCancelled = false;
      if (voiceRes.cancelledWorkers === 0 && deps.isAgentBusy(agentId)) {
        deps.interruptAgentRun(agentId);
        deps.voiceActivity.voiceDispatchedAgents.delete(agentId);
        mainCancelled = true;
      }
      reply.cancelledVoiceTask = true;
      executedToolNames.push(tc.name);
      messages.push({
        role: 'tool',
        toolCallId: tc.id,
        name: tc.name,
        content: JSON.stringify({
          ok: true,
          cancelled: voiceRes.cancelled || mainCancelled,
          cancelledWorkers: voiceRes.cancelledWorkers,
          ...(reason ? { reason } : {}),
          note: followUpNote,
        }),
      });
    } else if (tc.name === 'TransferVoiceCall') {
      const res = await deps.tools.execute(agentId, userId, 'TransferVoiceCall', args, {
        conversationAgentId: agentId,
      });
      if (!res.isError) executedToolNames.push(tc.name);
      else needsFollowupStep = true;
      messages.push({
        role: 'tool',
        toolCallId: tc.id,
        name: tc.name,
        content: typeof res.output === 'string' ? res.output : JSON.stringify(res.output),
        isError: res.isError,
      });
    } else if (
      tc.name === 'EndVoiceCall' ||
      tc.name === 'end_voice_call' ||
      tc.name === 'hang_up_voice_call' ||
      tc.name === 'hangup_voice_call' ||
      tc.name === 'hang_up'
    ) {
      const reason =
        typeof args.reason === 'string' && args.reason.trim()
          ? args.reason.trim().slice(0, 240)
          : undefined;
      const rawFarewell =
        typeof args.farewell === 'string' && args.farewell.trim()
          ? stripMarkdownForSpeech(args.farewell).trim().slice(0, 600)
          : '';
      reply.endVoiceCallRequested = true;
      if (reason) reply.endVoiceCallReason = reason;
      executedToolNames.push('EndVoiceCall');
      if (!alreadySpoke && rawFarewell) {
        reply.textAccum += rawFarewell;
        try {
          onTextDelta(rawFarewell);
        } catch {
          // ignore delta listener errors
        }
      }
      messages.push({
        role: 'tool',
        toolCallId: tc.id,
        name: tc.name,
        content: JSON.stringify({
          ok: true,
          ending: 'agent-ended',
          ...(reason ? { reason } : {}),
          note:
            alreadySpoke || rawFarewell
              ? 'The call will hang up cleanly right after your goodbye finishes playing.'
              : 'Say one very brief natural goodbye in plain spoken text; the call will hang up right after it finishes playing.',
        }),
      });
    } else {
      needsFollowupStep = true;
      messages.push({
        role: 'tool',
        toolCallId: tc.id,
        name: tc.name,
        content:
          'Unsupported tool in voice mode. Use RunVoiceTask to execute actions in your isolated voice worker.',
        isError: true,
      });
    }
  }

  return { alreadySpoke, needsFollowupStep };
}

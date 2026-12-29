import type { SubagentRuntime, WorkerResourceLock } from '../engine/index.js';
import type { PromptRole } from '../prompt-assembler.js';
import type { VoiceActivity } from '../worker-activity.js';
import type { WorkerLoop } from '../worker-loop.js';

interface WorkerDeps {
  subagents: SubagentRuntime;
  voiceActivity: VoiceActivity;
  workerResourceLock: WorkerResourceLock;
  executeSubagentLoop: WorkerLoop['executeSubagentLoop'];
}

export interface VoiceWorkerTask {
  agentId: string;
  userId: string;
  task: string;
  includeLiveScreen: boolean;
  interruptCurrent: boolean;
  reuseCurrentTask: boolean;
  visionImages: Array<{ mimeType: string; base64: string }>;
  visionNote: string;
}

export function inferVoiceSubagentType(task: string, includeLiveScreen: boolean): PromptRole {
  if (
    /(?:desktop|screen|window|click|mouse|keyboard|browser|safari|chrome|wechat|weixin|app|gui|open|launch|close|switch|type|scroll|桌面|屏幕|窗口|应用|浏览器|微信|打开|点|点击|关闭|切换|输入|滚动)/i.test(
      task,
    )
  ) {
    return 'computerUse';
  }
  if (includeLiveScreen && /(?:open|click|launch|close|switch|type|打开|点|关闭|切|搜|输入)/i.test(task)) {
    return 'computerUse';
  }
  return 'generalPurpose';
}

export function cancelVoiceTasks(deps: WorkerDeps, agentId: string, reason?: string) {
  const running = deps.subagents
    .listRunningSubagents(agentId)
    .filter((r) => r.origin === 'voice');
  let cancelledWorkers = 0;
  for (const r of running) {
    const stopped = deps.subagents.abortSubagent(r.id, reason || 'Cancelled from voice call', agentId);
    if (stopped) {
      deps.workerResourceLock.release(r.id);
      cancelledWorkers += 1;
    }
  }
  const sticky = deps.voiceActivity.lastStickyVoiceWorkerByConv.get(agentId);
  if (sticky && running.some((r) => r.id === sticky.subagentId)) {
    deps.voiceActivity.lastStickyVoiceWorkerByConv.delete(agentId);
  }
  return { cancelled: cancelledWorkers > 0, cancelledWorkers };
}

export function findReusableVoiceWorker(deps: WorkerDeps, agentId: string) {
  const runningVoice = deps.subagents
    .listRunningSubagents(agentId)
    .find((r) => r.origin === 'voice');
  const sticky = deps.voiceActivity.lastStickyVoiceWorkerByConv.get(agentId);
  const stickyValid = sticky && Date.now() - sticky.settledAtMs <= 15 * 60_000 ? sticky.subagentId : undefined;
  return runningVoice?.id ?? stickyValid;
}

export function startVoiceWorkerTask(deps: WorkerDeps, params: VoiceWorkerTask, subagentType: PromptRole): Record<string, unknown> {
  const lockKey = subagentType === 'computerUse' ? `${params.userId}:desktop-gui` : null;
  if (lockKey) {
    const holder = deps.workerResourceLock.getHolder(lockKey);
    if (holder && deps.subagents.getSubagent(holder)?.status === 'running') {
      return {
        ok: false,
        status: 'locked',
        resource: 'desktop-gui',
        holderId: holder,
        error: `Desktop or workspace resource "desktop-gui" is currently busy with another running task.`,
      };
    }
  }

  const latestFrame = params.includeLiveScreen ? params.visionImages.slice(-1) : [];
  const workerPrompt = [
    params.task,
    '',
    '[Voice call execution context — your result will be spoken concisely to the caller, so keep the final summary brief and plain-text.]',
    ...(params.includeLiveScreen && params.visionNote ? ['', `[Screen context]\n${params.visionNote}`] : []),
  ].join('\n');

  const { record } = deps.executeSubagentLoop({
    parentAgentId: params.agentId,
    conversationAgentId: params.agentId,
    userId: params.userId,
    prompt: workerPrompt,
    subagentType,
    background: true,
    origin: 'voice',
    bubbleApprovals: false,
    ...(latestFrame.length > 0 ? { initialImages: latestFrame } : {}),
  });
  if (record.status === 'error') {
    return { ok: false, subagentId: record.id, error: record.error ?? 'Voice worker rejected' };
  }
  if (lockKey) {
    const lockRes = deps.workerResourceLock.acquire(lockKey, record.id);
    if (!lockRes.acquired) {
      deps.subagents.abortSubagent(record.id, `Resource lock contention: ${lockKey}`);
      return {
        ok: false,
        status: 'locked',
        resource: 'desktop-gui',
        holderId: lockRes.holderId,
        error: `Desktop or workspace resource "desktop-gui" is currently busy with another running task.`,
      };
    }
  }
  return {
    ok: true,
    subagentId: record.id,
    status: 'running',
    subagentType,
    attachedScreenFrames: latestFrame.length,
  };
}

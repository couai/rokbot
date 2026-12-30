import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import type { HostDatabase } from '../../storage/db.js';
import { isInternalPeerEntry } from '../../storage/db-helpers.js';
import type { SubagentRuntime } from '../engine/index.js';
import { stripThinkTagBlocks } from '../providers/think-tag-filter.js';
import type { TurnLifecycle } from '../turn-lifecycle.js';
import type { VoiceActivity } from '../worker-activity.js';

interface StatusDeps {
  db: HostDatabase;
  subagents: SubagentRuntime;
  turns: TurnLifecycle;
  voiceActivity: VoiceActivity;
  isAgentBusy: (agentId: string) => boolean;
}

export function getLatestVisibleNonVoiceReplyPreview(deps: StatusDeps, agentId: string, maxChars: number): string | null {
  try {
    const tail = deps.db.getTranscriptTail(agentId, undefined, 24).entries;
    for (let i = tail.length - 1; i >= 0; i--) {
      const e = tail[i] as Record<string, unknown>;
      if (!e || e.branched) continue;
      if (e.kind === 'send-message') {
        const msg = e.message as { type?: string; content?: string; text?: string; channel?: string } | undefined;
        if (msg?.channel === 'voice' || e.voiceCallId) continue;
        const raw = typeof msg?.content === 'string' ? msg.content : typeof msg?.text === 'string' ? msg.text : '';
        const cleaned = stripThinkTagBlocks(raw).replace(/\s+/g, ' ').trim();
        if (cleaned) return cleaned.slice(0, maxChars);
      } else if (e.kind === 'message' && e.role === 'assistant') {
        if (e.channel === 'voice' || e.voiceCallId || e.fromAgent || e.toAgent || isInternalPeerEntry(e as TolerantTranscriptEntry)) continue;
        const raw = typeof e.content === 'string' ? e.content : '';
        const cleaned = stripThinkTagBlocks(raw).replace(/\s+/g, ' ').trim();
        if (cleaned) return cleaned.slice(0, maxChars);
      }
    }
  } catch {
    // ignore read errors
  }
  return null;
}

export function readPendingApprovals(deps: StatusDeps, agentId: string) {
  try {
    const rows = deps.db.db
      .prepare(
        `SELECT id, approval_type, tool_name, created_at_ms
           FROM approvals
           WHERE agent_id = ? AND status = 'pending'
           ORDER BY created_at_ms DESC
           LIMIT 3`,
      )
      .all(agentId) as Array<{ id: string; approval_type: string; tool_name: string; created_at_ms: number }>;
    return rows.map((r) => ({
      id: r.id,
      approvalType: r.approval_type,
      toolName: r.tool_name,
      createdAtMs: r.created_at_ms,
    }));
  } catch {
    return [];
  }
}

export function getMainThreadVoiceStatus(
  deps: StatusDeps,
  agentId: string,
  readApprovals: () => ReturnType<typeof readPendingApprovals>,
  latestReply: () => string | null,
) {
  const agent = deps.db.getAgentRecord(agentId);
  const now = Date.now();
  const pendingApprovals = readApprovals();
  let openTasks: Array<{ title: string; status: string }> = [];
  try {
    openTasks = deps.db
      .listAgentTasks(agentId)
      .filter((t) => {
        const st = String(t.status ?? '').toLowerCase();
        return st !== 'completed' && st !== 'cancelled' && st !== 'canceled' && st !== 'done';
      })
      .slice(0, 3)
      .map((t) => ({
        title: String(t.title ?? '').trim().slice(0, 100),
        status: String(t.status ?? 'pending'),
      }));
  } catch {
    // ignore
  }
  let runningWorkers: Array<{ id: string; subagentType: string; prompt: string; elapsedSec: number }> = [];
  try {
    runningWorkers = deps.subagents.listRunningSubagents(agentId).map((r) => ({
      id: r.id,
      subagentType: String(r.subagentType ?? 'generalPurpose'),
      prompt: String(r.prompt ?? '').replace(/\s+/g, ' ').trim().slice(0, 80),
      elapsedSec: Math.max(0, Math.round((now - r.startedAtMs) / 1000)),
    }));
  } catch {
    // ignore
  }
  return {
    busy: deps.isAgentBusy(agentId),
    queuedTurns: deps.turns.queued(agentId),
    awaitingUserResponse: agent?.awaitingUserResponse ?? null,
    pendingApprovals,
    openTasks,
    runningWorkers,
    latestReplyPreview: latestReply(),
  };
}

export function getVoiceWorkerStatus(
  deps: StatusDeps,
  agentId: string,
  readApprovals: () => ReturnType<typeof readPendingApprovals>,
) {
  const now = Date.now();
  const runningWorkers = deps.subagents
    .listRunningSubagents(agentId)
    .filter((r) => r.origin === 'voice')
    .map((r) => ({
      subagentId: r.id,
      subagentType: r.subagentType,
      elapsedSec: Math.max(0, Math.round((now - r.startedAtMs) / 1000)),
      stepsCompleted: r.stepsCompleted,
      prompt: r.prompt.slice(0, 120),
    }));
  const recentOutcomes = (deps.voiceActivity.recentVoiceWorkerOutcomesByAgent.get(agentId) ?? [])
    .filter((o) => now - o.atMs <= 15 * 60_000)
    .slice(-3);
  const sticky = deps.voiceActivity.lastStickyVoiceWorkerByConv.get(agentId);
  const stickyVoiceWorkerId = sticky && now - sticky.settledAtMs <= 15 * 60_000 ? sticky.subagentId : null;
  const pendingApprovals = readApprovals();
  return {
    runningWorkers,
    recentOutcomes,
    pendingApprovals,
    stickyVoiceWorkerId,
    mainThreadBusy: deps.isAgentBusy(agentId),
  };
}

export function formatVoiceCallStatusBlock(status: ReturnType<typeof getVoiceWorkerStatus>): string {
  const lines: string[] = ['[Voice call live status]'];
  if (status.pendingApprovals.length > 0) {
    const tools = status.pendingApprovals.map((a) => a.toolName).join(', ');
    lines.push(`- State: waiting for user approval (${tools})`);
  } else if (status.runningWorkers.length > 0) {
    lines.push(
      `- Running voice tasks: ${status.runningWorkers
        .map((w) => `${w.prompt} (${w.elapsedSec}s, ${w.stepsCompleted} steps)`)
        .join('; ')}`,
    );
  } else {
    lines.push('- State: idle');
  }
  if (status.recentOutcomes.length > 0) {
    lines.push(
      `- Recent voice results: ${status.recentOutcomes
        .map((o) => `[${o.status}] ${o.summary}`)
        .join('; ')}`,
    );
  }
  return lines.join('\n');
}

export function formatMainThreadVoiceStatusBlock(
  status: Omit<ReturnType<typeof getMainThreadVoiceStatus>, 'awaitingUserResponse'>,
): string {
  const lines: string[] = ['[Main thread live status]'];
  if (status.pendingApprovals.length > 0) {
    const tools = status.pendingApprovals.map((a) => a.toolName).join(', ');
    lines.push(`- State: waiting for user approval (${tools})`);
  } else if (status.busy) {
    lines.push(`- State: busy running a background task${status.queuedTurns > 0 ? ` (${status.queuedTurns} queued)` : ''}`);
  } else {
    lines.push('- State: idle');
  }
  if (status.runningWorkers.length > 0) {
    lines.push(
      `- Running workers: ${status.runningWorkers
        .map((w) => `${w.id.slice(-6)} (${w.subagentType}, ${w.elapsedSec}s): ${w.prompt}`)
        .join('; ')}`,
    );
  }
  if (status.openTasks.length > 0) {
    lines.push(`- Open tasks: ${status.openTasks.map((t) => `${t.title} [${t.status}]`).join('; ')}`);
  }
  if (status.latestReplyPreview) {
    lines.push(`- Latest main-thread reply: ${status.latestReplyPreview}`);
  }
  return lines.join('\n');
}

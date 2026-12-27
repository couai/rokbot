import { useEffect, useState } from 'react';
import type {
  TolerantTranscriptEntry,
  ToolCallTranscriptEntry,
  ToolResultTranscriptEntry,
} from '@rokbot/protocol';
import type { CuaActiveTaskSnapshot, CuaDriverSnapshot } from '@/transport/desktop-bridge';

/**
 * Only CUA operations running for at least this duration surface in the bottom
 * floating indicator and to the right of the active bot's header capsule, so
 * brief CUA calls never cause flickering.
 */
export const CUA_LONG_RUNNING_THRESHOLD_MS = 3000;

const LEGACY_CUA_TOOL_NAMES = new Set([
  'screenshot',
  'click',
  'double_click',
  'right_click',
  'move',
  'mouse_move',
  'drag',
  'scroll',
  'type',
  'type_text',
  'key',
  'hotkey',
  'clipboard_read',
  'clipboard_write',
  'local_exec',
  'ui_tree',
  'list_windows',
  'active_window',
  'focus_window',
  'launch_app',
  'displays',
  'permissions',
  'batch',
]);

/**
 * Match local Desktop CUA tool names while excluding cloud sandbox `box_*` tools.
 */
export function isCuaToolName(toolName: string | undefined): boolean {
  if (!toolName) return false;
  const norm = toolName.trim().toLowerCase();
  if (!norm) return false;
  if (norm.startsWith('box_')) return false;
  if (norm.startsWith('computer_')) return true;
  if (norm.startsWith('cua_')) return true;
  if (norm.startsWith('plg_cua_driver_')) return true;
  return LEGACY_CUA_TOOL_NAMES.has(norm);
}

/**
 * Detect whether the given conversation transcript tail currently has an
 * unfinished CUA tool call (fallback attribution for legacy Hosts that do not
 * send `agentId` / `conversationAgentId` on CUA relay commands).
 */
export function hasInFlightCuaToolCall(
  entries: readonly TolerantTranscriptEntry[],
  nowMs = Date.now(),
): boolean {
  const completedIds = new Set<string>();
  for (const e of entries) {
    if (e.kind === 'tool-result') {
      const tr = e as ToolResultTranscriptEntry;
      const key = tr.toolCallId ?? tr.callId;
      if (key) completedIds.add(key);
    }
  }
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const e = entries[i]!;
    if (e.kind === 'turn-ended') return false;
    if (e.kind === 'message' && (e as { role?: string }).role === 'user') break;
    if (e.kind === 'tool-call') {
      const tc = e as ToolCallTranscriptEntry;
      const rec = tc as { name?: string; toolName?: string };
      const toolName = rec.name ?? rec.toolName;
      if (!isCuaToolName(toolName)) continue;
      const key = tc.toolCallId ?? tc.callId ?? tc.id;
      const status = String(tc.status ?? '').toLowerCase();
      const done =
        status === 'done' ||
        status === 'completed' ||
        status === 'error' ||
        status === 'failed' ||
        status === 'cancelled' ||
        (key ? completedIds.has(key) : false);
      if (!done) {
        if (status === 'running' || status === 'pending' || status === 'in_progress') {
          return true;
        }
        if (typeof tc.timestampMs === 'number' && nowMs - tc.timestampMs < 10 * 60 * 1000) {
          return true;
        }
      }
    }
  }
  return false;
}

export function getActiveCuaTasks(
  status: CuaDriverSnapshot | null | undefined,
): CuaActiveTaskSnapshot[] {
  if (!status || !status.running || status.emergencyStopped) {
    return [];
  }
  if (Array.isArray(status.activeTasks) && status.activeTasks.length > 0) {
    return [...status.activeTasks].sort((a, b) => a.startedAtMs - b.startedAtMs);
  }
  if (status.activeTask) {
    return [status.activeTask];
  }
  return [];
}

export function selectGlobalCuaTask(
  status: CuaDriverSnapshot | null | undefined,
): CuaActiveTaskSnapshot | null {
  const tasks = getActiveCuaTasks(status);
  return tasks[0] ?? null;
}

/**
 * Select the earliest active CUA task belonging to `agentId`.
 * - If `conversationAgentId` is present, matches strictly on `conversationAgentId === agentId`
 *   so group chat CUA runs stay in the group chat and do not leak into member DMs.
 * - Else if `agentId` is present, matches strictly on `task.agentId === agentId`.
 * - Else (legacy Host without attribution), matches only if `entries` shows an in-flight CUA tool call.
 */
export function selectBotCuaTask(params: {
  status: CuaDriverSnapshot | null | undefined;
  agentId: string | null | undefined;
  entries?: readonly TolerantTranscriptEntry[];
  nowMs?: number;
}): CuaActiveTaskSnapshot | null {
  const { status, agentId, entries, nowMs = Date.now() } = params;
  if (!agentId) return null;
  const tasks = getActiveCuaTasks(status);
  if (tasks.length === 0) return null;

  let matching: CuaActiveTaskSnapshot[] = [];
  let hasInFlightFallback: boolean | undefined;

  for (const task of tasks) {
    if (task.conversationAgentId) {
      if (task.conversationAgentId === agentId) {
        matching.push(task);
      }
    } else if (task.agentId) {
      if (task.agentId === agentId) {
        matching.push(task);
      }
    } else if (entries) {
      if (hasInFlightFallback === undefined) {
        hasInFlightFallback = hasInFlightCuaToolCall(entries, nowMs);
      }
      if (hasInFlightFallback) {
        matching.push(task);
      }
    }
  }

  if (matching.length === 0) return null;
  matching.sort((a, b) => a.startedAtMs - b.startedAtMs);
  return matching[0]!;
}

/**
 * Return `task` only after it has been running continuously for at least `thresholdMs`.
 * Keyed on `task.startedAtMs` so step/progress updates never reset the delay timer.
 */
export function useLongRunningCuaTask(
  task: CuaActiveTaskSnapshot | null,
  thresholdMs = CUA_LONG_RUNNING_THRESHOLD_MS,
): CuaActiveTaskSnapshot | null {
  const startedAtMs = task?.startedAtMs ?? null;
  const [elapsedReachedForStartMs, setElapsedReachedForStartMs] = useState<number | null>(() => {
    if (startedAtMs === null) return null;
    return Date.now() - startedAtMs >= thresholdMs ? startedAtMs : null;
  });

  useEffect(() => {
    if (startedAtMs === null) {
      setElapsedReachedForStartMs(null);
      return;
    }
    const elapsed = Date.now() - startedAtMs;
    if (elapsed >= thresholdMs) {
      setElapsedReachedForStartMs(startedAtMs);
      return;
    }
    setElapsedReachedForStartMs(null);
    const remaining = Math.max(0, thresholdMs - elapsed);
    const timer = setTimeout(() => {
      setElapsedReachedForStartMs(startedAtMs);
    }, remaining);
    return () => clearTimeout(timer);
  }, [startedAtMs, thresholdMs]);

  if (!task || startedAtMs === null) {
    return null;
  }
  if (Date.now() - startedAtMs >= thresholdMs || elapsedReachedForStartMs === startedAtMs) {
    return task;
  }
  return null;
}

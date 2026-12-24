/**
 * Trimmed port of `@anysphere/agent` `pending-tool-call-contract.js` (from `7891cb0`).
 *
 * Strips Cursor `providerOptions.cursor` envelopes and dynamic namespace metadata
 * while preserving:
 * - Deterministic FNV-1a `pendingToolCallsHash`.
 * - Identity validation against paused/resumed tool calls.
 * - Parking & restoration of remaining sibling tool calls across approval pauses
 *   (both in-memory and JSON-serializable for `approvals.tool_args_json.parkedBatch`).
 */

import type { ToolCall } from '../providers/types.js';

export interface PendingToolExecutionContract {
  toolCallId: string;
  outerToolName: string;
  arguments: Record<string, unknown>;
  index: number;
}

export interface ParkedToolBatch {
  batchHash: string;
  requestId: string;
  speakerId: string;
  userId: string;
  pausedToolCallId: string;
  remainingCalls: PendingToolExecutionContract[];
  createdAtMs: number;
}

/** FNV-1a 32-bit hash over sorted tool call IDs (matching upstream `pendingToolCallsHash`). */
export function pendingToolCallsHash(calls: Array<{ toolCallId?: string; id?: string }>): string {
  const ids: string[] = [];
  for (const call of calls) {
    const id = call.toolCallId ?? call.id;
    if (typeof id === 'string' && id.length > 0) ids.push(id);
  }
  const uniqueSorted = [...new Set(ids)].sort().join(',');
  let hash = 2166136261;
  for (let i = 0; i < uniqueSorted.length; i++) {
    hash = Math.imul(hash ^ uniqueSorted.charCodeAt(i), 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function buildPendingToolBatch(params: {
  requestId: string;
  speakerId: string;
  userId: string;
  pausedToolCallId: string;
  remainingToolCalls: ToolCall[];
  startIndex?: number;
  nowMs?: number;
}): ParkedToolBatch {
  const baseIdx = params.startIndex ?? 0;
  const remainingCalls: PendingToolExecutionContract[] = params.remainingToolCalls.map((tc, i) => ({
    toolCallId: tc.id,
    outerToolName: tc.name,
    arguments: tc.arguments && typeof tc.arguments === 'object' ? tc.arguments : {},
    index: baseIdx + i,
  }));
  return {
    batchHash: pendingToolCallsHash([{ toolCallId: params.pausedToolCallId }, ...remainingCalls]),
    requestId: params.requestId,
    speakerId: params.speakerId,
    userId: params.userId,
    pausedToolCallId: params.pausedToolCallId,
    remainingCalls,
    createdAtMs: params.nowMs ?? Date.now(),
  };
}

export function validatePendingToolContractIdentity(
  contract: PendingToolExecutionContract,
  call: ToolCall,
): { ok: true } | { ok: false; reason: string } {
  if (contract.toolCallId !== call.id) {
    return {
      ok: false,
      reason: `Pending tool contract mismatch: expected id ${contract.toolCallId}, got ${call.id}`,
    };
  }
  if (contract.outerToolName !== call.name) {
    return {
      ok: false,
      reason: `Pending tool contract mismatch for ${call.id}: expected tool ${contract.outerToolName}, got ${call.name}`,
    };
  }
  return { ok: true };
}

export function serializeParkedBatch(batch: ParkedToolBatch): Record<string, unknown> {
  return {
    batchHash: batch.batchHash,
    requestId: batch.requestId,
    speakerId: batch.speakerId,
    userId: batch.userId,
    pausedToolCallId: batch.pausedToolCallId,
    remainingCalls: batch.remainingCalls.map((c) => ({
      toolCallId: c.toolCallId,
      outerToolName: c.outerToolName,
      arguments: c.arguments,
      index: c.index,
    })),
    createdAtMs: batch.createdAtMs,
  };
}

export function parseParkedBatch(raw: unknown): ParkedToolBatch | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.batchHash !== 'string' ||
    typeof obj.requestId !== 'string' ||
    typeof obj.speakerId !== 'string' ||
    typeof obj.userId !== 'string' ||
    typeof obj.pausedToolCallId !== 'string' ||
    !Array.isArray(obj.remainingCalls)
  ) {
    return null;
  }
  const remainingCalls: PendingToolExecutionContract[] = [];
  for (const item of obj.remainingCalls) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.toolCallId !== 'string' || typeof rec.outerToolName !== 'string') continue;
    const args =
      rec.arguments && typeof rec.arguments === 'object' && !Array.isArray(rec.arguments)
        ? (rec.arguments as Record<string, unknown>)
        : {};
    remainingCalls.push({
      toolCallId: rec.toolCallId,
      outerToolName: rec.outerToolName,
      arguments: args,
      index: typeof rec.index === 'number' ? rec.index : remainingCalls.length,
    });
  }
  return {
    batchHash: obj.batchHash,
    requestId: obj.requestId,
    speakerId: obj.speakerId,
    userId: obj.userId,
    pausedToolCallId: obj.pausedToolCallId,
    remainingCalls,
    createdAtMs: typeof obj.createdAtMs === 'number' ? obj.createdAtMs : Date.now(),
  };
}

export class PendingToolBatchStore {
  private readonly batches = new Map<string, ParkedToolBatch>();

  private key(agentId: string, entryId: string): string {
    return `${agentId}:${entryId}`;
  }

  park(agentId: string, entryId: string, batch: ParkedToolBatch): void {
    this.batches.set(this.key(agentId, entryId), batch);
  }

  get(agentId: string, entryId: string): ParkedToolBatch | undefined {
    return this.batches.get(this.key(agentId, entryId));
  }

  consume(agentId: string, entryId: string): ParkedToolBatch | undefined {
    const k = this.key(agentId, entryId);
    const existing = this.batches.get(k);
    if (existing) this.batches.delete(k);
    return existing;
  }

  clearForAgent(agentId: string): void {
    const prefix = `${agentId}:`;
    for (const k of this.batches.keys()) {
      if (k.startsWith(prefix)) this.batches.delete(k);
    }
  }
}

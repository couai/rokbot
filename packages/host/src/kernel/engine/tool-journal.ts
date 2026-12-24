/**
 * Durable/in-memory tool execution idempotency journal.
 * Prevents duplicate execution of side-effecting calls after crashes or replays
 * using canonical JSON SHA-256 argument fingerprinting and `intent` -> `completed` / `deferred` states.
 *
 * Ported and trimmed from `host/runtime/reliability/tool-journal.mjs`.
 */

import { createHash } from 'node:crypto';

export interface ToolJournalStorage {
  getJsonScope<T>(scope: string, fallback: T): T;
  setJsonScope(scope: string, value: unknown): void;
}

export type ToolJournalEntryState = 'intent' | 'deferred' | 'completed';

export interface ToolJournalRecord<T = unknown> {
  version: 1;
  conversationId: string;
  turnId: string;
  toolCallId: string;
  toolName: string;
  fingerprint: string;
  state: ToolJournalEntryState;
  startedAtMs: number;
  completedAtMs?: number;
  result?: T;
}

export interface UnknownOutcomeResult {
  executionStatus: 'unknown';
  automaticReplayBlocked: true;
  message: string;
}

export type ToolJournalRunResult<T> =
  | { status: 'executed'; value: T }
  | { status: 'replayed'; value: T }
  | { status: 'unknown'; value: UnknownOutcomeResult };

const JOURNAL_SCOPE = 'tool_execution_journal';
const MAX_JOURNAL_ENTRIES = 1000;

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(rec).sort()) {
      if (rec[k] !== undefined) out[k] = canonicalize(rec[k]);
    }
    return out;
  }
  return value;
}

export function computeToolFingerprint(toolName: string, args: unknown): string {
  const payload = JSON.stringify({ name: toolName, args: canonicalize(args ?? {}) });
  return createHash('sha256').update(payload).digest('hex');
}

function unknownOutcome(reason: string): UnknownOutcomeResult {
  return {
    executionStatus: 'unknown',
    automaticReplayBlocked: true,
    message:
      `Tool execution outcome is UNKNOWN. ${reason} ` +
      'This call was not automatically repeated. Inspect real state before deciding on a new action.',
  };
}

export class ToolExecutionJournal {
  private readonly entries = new Map<string, ToolJournalRecord>();
  private readonly active = new Map<string, Promise<unknown>>();

  constructor(private readonly storage?: ToolJournalStorage) {
    if (storage) {
      try {
        const persisted = storage.getJsonScope<Record<string, ToolJournalRecord>>(JOURNAL_SCOPE, {});
        for (const [k, v] of Object.entries(persisted)) {
          if (v && v.version === 1 && v.fingerprint) {
            this.entries.set(k, v);
          }
        }
      } catch {
        // start empty if scope unreadable
      }
    }
  }

  private keyFor(conversationId: string, turnId: string, toolCallId: string): string {
    return `${conversationId}\0${turnId}\0${toolCallId}`;
  }

  private persist(): void {
    if (!this.storage) return;
    while (this.entries.size > MAX_JOURNAL_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    try {
      this.storage.setJsonScope(JOURNAL_SCOPE, Object.fromEntries(this.entries));
    } catch {
      // non-fatal persistence failure
    }
  }

  getRecord(conversationId: string, turnId: string, toolCallId: string): ToolJournalRecord | undefined {
    return this.entries.get(this.keyFor(conversationId, turnId, toolCallId));
  }

  clearForConversation(conversationId: string): number {
    let removed = 0;
    for (const [key, rec] of [...this.entries.entries()]) {
      if (rec.conversationId === conversationId) {
        this.entries.delete(key);
        removed++;
      }
    }
    if (removed > 0) this.persist();
    return removed;
  }

  async run<T>(params: {
    conversationId: string;
    turnId: string;
    toolCallId: string;
    toolName: string;
    args: unknown;
    signal?: AbortSignal;
    isDeferred?: (err: unknown) => boolean;
    execute: () => Promise<T>;
  }): Promise<ToolJournalRunResult<T>> {
    const key = this.keyFor(params.conversationId, params.turnId, params.toolCallId);
    const fingerprint = computeToolFingerprint(params.toolName, params.args);
    const activeKey = `${key}:${fingerprint}`;

    if (this.active.has(activeKey)) {
      const value = (await this.active.get(activeKey)) as T;
      return { status: 'replayed', value };
    }

    const existing = this.entries.get(key);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        return {
          status: 'unknown',
          value: unknownOutcome('This tool-call ID already belongs to different arguments.'),
        };
      }
      if (existing.state === 'completed') {
        return { status: 'replayed', value: existing.result as T };
      }
      if (existing.state === 'intent') {
        return {
          status: 'unknown',
          value: unknownOutcome('A prior execution started but has no durable completed result.'),
        };
      }
      // state === 'deferred': atomically claim resume by transitioning to 'intent'.
      this.entries.set(key, { ...existing, state: 'intent', startedAtMs: Date.now() });
      this.persist();
    } else {
      if (params.signal?.aborted) {
        const res = unknownOutcome('Cancellation was observed before invoking the tool body.');
        this.entries.set(key, {
          version: 1,
          conversationId: params.conversationId,
          turnId: params.turnId,
          toolCallId: params.toolCallId,
          toolName: params.toolName,
          fingerprint,
          state: 'completed',
          startedAtMs: Date.now(),
          completedAtMs: Date.now(),
          result: res,
        });
        this.persist();
        return { status: 'unknown', value: res };
      }
      this.entries.set(key, {
        version: 1,
        conversationId: params.conversationId,
        turnId: params.turnId,
        toolCallId: params.toolCallId,
        toolName: params.toolName,
        fingerprint,
        state: 'intent',
        startedAtMs: Date.now(),
      });
      this.persist();
    }

    const op = params.execute();
    this.active.set(activeKey, op);
    try {
      const value = await op;
      const cur = this.entries.get(key);
      if (cur) {
        this.entries.set(key, {
          ...cur,
          state: 'completed',
          completedAtMs: Date.now(),
          result: value,
        });
        this.persist();
      }
      return { status: 'executed', value };
    } catch (err) {
      if (params.isDeferred?.(err)) {
        const cur = this.entries.get(key);
        if (cur) {
          this.entries.set(key, { ...cur, state: 'deferred' });
          this.persist();
        }
      }
      throw err;
    } finally {
      this.active.delete(activeKey);
    }
  }
}

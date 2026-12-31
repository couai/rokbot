import path from 'node:path';
import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import type { EventBus } from '../events/bus.js';
import type { HostDatabase } from '../storage/db.js';
import { hasUnresolvedToolIntent } from '../storage/repos/tool-journal.js';
import { uuid } from '../util/ids.js';
import { atomicWriteJsonSync, publishJsonSnapshot } from './engine/atomic-fs.js';

/**
 * Restart-safe tracking of interrupted turns and background work, plus startup recovery.
 *
 * Ported and trimmed from `host/runtime/background-recovery.mjs`, backed by
 * `host-native`'s SQLite JSON scope (`pending_work_ledger`).
 */

export const PENDING_WORK_SCOPE = 'pending_work_ledger';
export const DEFAULT_STALL_MS = 15 * 60_000;
export const DEFAULT_WATCHDOG_TICK_MS = 60_000;
export const DEFAULT_MAX_STALL_NOTICES = 3;
export const DEFAULT_MAX_RESUME_ATTEMPTS = 3;
export const DEFAULT_STALE_MS = 48 * 60 * 60_000;
export const DEFAULT_MIRROR_DEBOUNCE_MS = 150;

export type PendingWorkKind = 'turn' | 'subagent' | 'shell';
export type WorkSideEffectClass = 'read-only' | 'mutating' | 'unknown';

export interface PendingWorkEntry {
  agentId: string;
  kind: PendingWorkKind;
  workId: string;
  /** Same identity as the parent tool journal, allocated before dispatch. */
  requestId?: string;
  admitted?: boolean;
  title: string;
  prompt?: string;
  userId?: string;
  role?: 'parent' | 'automation' | 'subagent';
  resumeAttempts?: number;
  subagentType?: string;
  /** In a group room: the members doing this work. A notice about it wakes them, not the whole room. */
  speakerIds?: string[];
  status: 'running' | 'settled';
  hostBootId: string;
  /** Optional runner instance identifier for orphan detection across crashes/workers. */
  runnerId?: string;
  /** Classification controlling auto-redispatch vs verify-first recovery. */
  sideEffectClass?: WorkSideEffectClass;
  markedAtMs: number;
  startedAtMs: number;
  lastProgressAtMs: number;
  lastSeenAtMs: number;
  toolCallCount?: number;
  lastActivity?: string;
  /** Worker is blocked waiting for the user to settle an interactive approval card. */
  awaitingApproval?: boolean;
  interruptedAtMs?: number;
  interruptedReason?: string;
  stallNotices?: number;
  nextStallNoticeAtMs?: number;
}

const MUTATING_ACTIVITY_RE =
  /\b(?:box_write_file|box_edit_file|box_apply_patch|box_apply_edits|box_mkdir|box_exec|await_shell|DeleteNote|DeleteAgent|DeleteSkill|DeleteRoutine|WriteNote|UpdateMemory|PostToGroupChat|SendToUser|send_file|box_send_file|plugin_fire_webhook)\b/i;
const READ_ONLY_ACTIVITY_RE =
  /\b(?:box_read_files?|box_glob|box_grep|box_list_files|WebSearch|WebFetch|RecallMemory|search_transcripts|ListNotes|ReadNote|SearchNotes|ListAgents|ListTrackedTasks|ListAttachments|ReadSpilledOutput|doc_extract_text)\b/i;

export function classifyWorkSideEffect(entry: Pick<PendingWorkEntry, 'sideEffectClass' | 'lastActivity' | 'toolCallCount'>): WorkSideEffectClass {
  if (entry.sideEffectClass) return entry.sideEffectClass;
  const act = entry.lastActivity ?? '';
  if (MUTATING_ACTIVITY_RE.test(act)) return 'mutating';
  if (READ_ONLY_ACTIVITY_RE.test(act) && (entry.toolCallCount ?? 0) >= 0) return 'read-only';
  if ((entry.toolCallCount ?? 0) === 0) return 'read-only';
  return 'unknown';
}

export function isAutoRedispatchRecommended(entry: PendingWorkEntry): boolean {
  return classifyWorkSideEffect(entry) === 'read-only';
}

interface TurnLedgerOptions {
  recoveredEntries?: readonly PendingWorkEntry[];
  requestId?: string;
  userId?: string;
  role?: 'parent' | 'automation' | 'subagent';
  resumeAttempts?: number;
  speakerIds?: string[];
  runnerId?: string;
  sideEffectClass?: WorkSideEffectClass;
}

interface PendingWorkFileState {
  version: 1;
  heartbeatAtMs?: number;
  pending: PendingWorkEntry[];
}

function workKey(agentId: string, kind: PendingWorkKind, workId: string): string {
  return `${agentId}\0${kind}\0${workId}`;
}

function clip(text: unknown, max: number): string {
  const s = String(text ?? '').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export function formatWorkDuration(ms: number): string {
  const value = Math.max(0, Math.round(Number(ms) || 0));
  const minutes = Math.floor(value / 60_000);
  if (minutes < 1) return `${Math.max(1, Math.round(value / 1000))}s`;
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h ${minutes % 60} min`;
  return `${Math.floor(hours / 24)} days ${hours % 24} h`;
}

export type InterruptedNoticeType = 'interrupted' | 'stale' | 'stall' | 'vanished';

/** Human- and model-readable recovery notice for an interrupted or stalled piece of work. */
export function describeInterruptedWork(
  entry: PendingWorkEntry,
  notice: { type: InterruptedNoticeType; atMs?: number; idleMs?: number; elapsedMs?: number; reason?: string },
  now = Date.now(),
): string {
  const lines: string[] = [];
  const label = `"${clip(entry.title || entry.prompt || entry.workId, 160)}" (${entry.workId})`;

  if (notice.type === 'interrupted') {
    if (entry.kind === 'turn') {
      lines.push(
        `Previous turn ${label} was cut off by a Host restart (started ${formatWorkDuration(now - (entry.startedAtMs || entry.markedAtMs))} ago).`,
      );
      if (entry.prompt) {
        lines.push(`- Answering: "${clip(entry.prompt, 400)}"`);
      }
      if (entry.toolCallCount) {
        lines.push(`- Tool calls finished before restart: ${entry.toolCallCount}`);
      }
      if (entry.lastActivity) {
        lines.push(`- Last action: ${clip(entry.lastActivity, 300)}`);
      }
      lines.push(
        'Inspect what already completed in this conversation. If the remaining work is safe to continue (reading, checking, monitoring, researching, answering), continue immediately and finish the task. Before repeating any side-effecting action (writes, deploys, sends, deletions), verify the real state first instead of repeating blindly.',
      );
    } else {
      lines.push(`Background task ${label} was interrupted by a Host restart and will not report back.`);
      if (entry.toolCallCount) {
        lines.push(`- Tool calls finished before restart: ${entry.toolCallCount}`);
      }
      if (entry.lastActivity) lines.push(`- Last action: ${clip(entry.lastActivity, 300)}`);
      lines.push(
        'Do not re-run it blindly: verify what it already changed before deciding whether to restart it.',
      );
    }
  } else if (notice.type === 'stale') {
    lines.push(`Background task ${label} is too old to resume automatically after restart.`);
  } else if (notice.type === 'stall') {
    lines.push(
      `Background task ${label} has made no progress for ${formatWorkDuration(notice.idleMs ?? 0)} (running ${formatWorkDuration(notice.elapsedMs ?? 0)}).`,
    );
  } else {
    lines.push(`Background task ${label} stopped without delivering a result.`);
    if (notice.reason) lines.push(`- Reason: ${clip(notice.reason, 300)}`);
  }

  return lines.join('\n');
}

/** Persistent ledger for in-flight turns and background subagents/shells. */
export class PendingWorkLedger {
  public readonly bootId: string;
  private readonly entries = new Map<string, PendingWorkEntry>();
  private readonly mirrorPath: string | null;
  private readonly mirrorDebounceMs: number;
  private admissionSnapshot?: PendingWorkFileState;
  private mirrorTimer?: ReturnType<typeof setTimeout>;
  private mirrorTask?: Promise<void>;
  private previousHeartbeatAtMs?: number;
  private heartbeatAtMs?: number;
  public shuttingDown = false;

  constructor(
    private readonly db: Pick<HostDatabase, 'getJsonScope' | 'setJsonScope'> & { dataDir?: string },
    bootId = uuid(),
    opts?: { mirrorPath?: string | null; mirrorDebounceMs?: number },
  ) {
    this.bootId = bootId;
    this.mirrorPath =
      opts?.mirrorPath !== undefined
        ? opts.mirrorPath
        : db.dataDir
          ? path.join(db.dataDir, 'pending-work-handoff.json')
          : null;
    this.mirrorDebounceMs = Math.max(0, opts?.mirrorDebounceMs ?? DEFAULT_MIRROR_DEBOUNCE_MS);
    try {
      const saved = db.getJsonScope<PendingWorkFileState>(PENDING_WORK_SCOPE, {
        version: 1,
        pending: [],
      });
      this.previousHeartbeatAtMs = saved.heartbeatAtMs;
      if (Array.isArray(saved.pending)) {
        for (const item of saved.pending) {
          if (item && item.agentId && item.kind && item.workId) {
            this.entries.set(workKey(item.agentId, item.kind, item.workId), item);
          }
        }
      }
    } catch {
      // start fresh if unreadable
    }
  }

  getMirrorPath(): string | null {
    return this.mirrorPath;
  }

  private snapshot(): PendingWorkFileState {
    return {
      version: 1,
      ...(this.heartbeatAtMs ? { heartbeatAtMs: this.heartbeatAtMs } : {}),
      pending: [...this.entries.values()],
    };
  }

  private flush(opts?: { debounceMirrorMs?: number }): void {
    const payload = this.snapshot();
    try {
      this.db.setJsonScope(PENDING_WORK_SCOPE, payload);
    } catch {
      // ignore persistence failure when DB is closing
    }
    this.scheduleMirrorFlush(payload, opts?.debounceMirrorMs ?? 0);
  }

  private writeMirror(payload: PendingWorkFileState): void {
    if (this.mirrorTimer) {
      clearTimeout(this.mirrorTimer);
      this.mirrorTimer = undefined;
    }
    this.admissionSnapshot = undefined;
    if (this.mirrorPath) {
      try {
        atomicWriteJsonSync(this.mirrorPath, payload);
      } catch {
        // best-effort atomic mirror flush during shutdown
      }
    }
  }

  /** Schedule a coalesced async file-mirror write without blocking the event loop. */
  private scheduleMirrorFlush(payload: PendingWorkFileState, debounceMs = 0): void {
    if (!this.mirrorPath) return;
    this.admissionSnapshot = payload;
    if (this.shuttingDown || debounceMs <= 0) {
      if (this.mirrorTimer) {
        clearTimeout(this.mirrorTimer);
        this.mirrorTimer = undefined;
      }
      this.mirrorTask ??= this.publishAdmissions(this.mirrorPath);
      return;
    }
    if (!this.mirrorTimer && !this.mirrorTask) {
      this.mirrorTimer = setTimeout(() => {
        this.mirrorTimer = undefined;
        if (this.mirrorPath && this.admissionSnapshot) {
          this.mirrorTask ??= this.publishAdmissions(this.mirrorPath);
        }
      }, debounceMs);
      this.mirrorTimer.unref?.();
    }
  }

  // Recovery reads the committed SQLite ledger. Keep at most one mirror write
  // in flight and one replacement, even when many prompts arrive together.
  private async publishAdmissions(mirrorPath: string): Promise<void> {
    try {
      while (this.admissionSnapshot) {
        const snapshot = this.admissionSnapshot;
        const current = () => this.admissionSnapshot === snapshot;
        await publishJsonSnapshot(mirrorPath, snapshot, current).catch(() => {});
        if (current()) this.admissionSnapshot = undefined;
      }
    } finally {
      this.mirrorTask = undefined;
    }
  }

  /** Flush any pending debounced mirror snapshot synchronously (for explicit teardown/tests). */
  flushMirrorSync(): void {
    this.writeMirror(this.snapshot());
  }

  async drainMirror(): Promise<void> {
    if (this.mirrorTimer) {
      clearTimeout(this.mirrorTimer);
      this.mirrorTimer = undefined;
      if (this.mirrorPath && this.admissionSnapshot) {
        this.mirrorTask ??= this.publishAdmissions(this.mirrorPath);
      }
    }
    while (this.mirrorTask) {
      await this.mirrorTask;
    }
  }

  heartbeat(now = Date.now()): void {
    this.heartbeatAtMs = now;
    this.flush({ debounceMirrorMs: this.mirrorDebounceMs });
  }

  listLiveWork(agentId?: string): PendingWorkEntry[] {
    const out: PendingWorkEntry[] = [];
    for (const entry of this.entries.values()) {
      if (entry.hostBootId !== this.bootId || entry.status !== 'running') continue;
      if (agentId && entry.agentId !== agentId) continue;
      out.push({ ...entry });
    }
    return out;
  }

  /** Write through the caller's admission transaction. Only install the in-memory
   * entry and update the best-effort handoff file after the outer COMMIT succeeds. */
  stageAdmittedTurn(agentId: string, userId: string, prompt: string, now: number) {
    if (this.shuttingDown) throw new Error('Host is shutting down');
    const workId = `queued-${uuid().slice(0, 12)}`;
    const key = workKey(agentId, 'turn', workId);
    const entry = this.turnEntry(agentId, workId, prompt, now, { userId, role: 'parent' });
    entry.admitted = true;
    const payload = this.snapshot();
    payload.pending.push(entry);
    this.db.setJsonScope(PENDING_WORK_SCOPE, payload, { requireWrite: true });
    return {
      key,
      commit: () => {
        this.entries.set(key, entry);
        this.scheduleMirrorFlush(payload, 0);
      },
    };
  }

  beginTurn(
    agentId: string,
    workId: string,
    prompt: string,
    now = Date.now(),
    opts: TurnLedgerOptions = {},
  ): string {
    const key = workKey(agentId, 'turn', workId);
    if (this.shuttingDown) return key;
    const entry = this.turnEntry(agentId, workId, prompt, now, opts);
    if (opts.recoveredEntries?.length) {
      // The pending row remains durable during the startup delay. Replace it
      // with its successor in a single SQLite write before starting the queue.
      if (opts.recoveredEntries.some((e) => e.admitted)) entry.admitted = true;
      this.finishRecovery(opts.recoveredEntries, entry);
    } else {
      this.entries.set(key, entry);
      this.flush();
    }
    return key;
  }

  requestIdFor(key: string): string | undefined {
    return this.entries.get(key)?.requestId;
  }

  finishRecovery(previous: readonly PendingWorkEntry[], successor?: PendingWorkEntry): void {
    const keys = new Set<string>();
    for (const e of previous) {
      const key = workKey(e.agentId, e.kind, e.workId);
      if (e.hostBootId !== this.bootId && this.entries.get(key)?.hostBootId === e.hostBootId) keys.add(key);
    }
    if (!keys.size && !successor) return;
    const payload = this.snapshot();
    payload.pending = payload.pending.filter((e) => !keys.has(workKey(e.agentId, e.kind, e.workId)));
    if (successor) payload.pending.push(successor);
    this.db.setJsonScope(PENDING_WORK_SCOPE, payload, { requireWrite: true });
    for (const key of keys) this.entries.delete(key);
    if (successor) this.entries.set(workKey(successor.agentId, successor.kind, successor.workId), successor);
    this.scheduleMirrorFlush(payload, 0);
  }

  private turnEntry(
    agentId: string,
    workId: string,
    prompt: string,
    now: number,
    opts: TurnLedgerOptions,
  ): PendingWorkEntry {
    return {
      agentId,
      kind: 'turn',
      workId,
      requestId: opts.requestId ?? `req-${uuid().slice(0, 12)}`,
      title: clip(prompt, 200),
      prompt: clip(prompt, 1500),
      ...(opts.userId ? { userId: opts.userId } : {}),
      ...(opts.role ? { role: opts.role } : {}),
      ...(opts.speakerIds ? { speakerIds: opts.speakerIds } : {}),
      ...(opts.runnerId ? { runnerId: opts.runnerId } : {}),
      sideEffectClass: opts.sideEffectClass ?? 'read-only',
      resumeAttempts: opts.resumeAttempts ?? 0,
      status: 'running',
      hostBootId: this.bootId,
      markedAtMs: now,
      startedAtMs: now,
      lastProgressAtMs: now,
      lastSeenAtMs: now,
      toolCallCount: 0,
    };
  }

  /** Note which group members are working in this turn now. */
  setTurnSpeakers(key: string, speakerIds: string[]): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.set(key, { ...entry, speakerIds });
    this.flush();
  }

  updateTurnProgress(
    key: string,
    update: { lastActivity?: string; toolCallCount?: number; sideEffectClass?: WorkSideEffectClass },
    now = Date.now(),
  ): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    const derivedClass =
      update.sideEffectClass ??
      (update.lastActivity && MUTATING_ACTIVITY_RE.test(update.lastActivity)
        ? 'mutating'
        : entry.sideEffectClass);
    this.entries.set(key, {
      ...entry,
      lastProgressAtMs: now,
      lastSeenAtMs: now,
      ...(derivedClass ? { sideEffectClass: derivedClass } : {}),
      ...(update.lastActivity !== undefined ? { lastActivity: clip(update.lastActivity, 600) } : {}),
      ...(update.toolCallCount !== undefined ? { toolCallCount: update.toolCallCount } : {}),
    });
    this.flush({ debounceMirrorMs: this.mirrorDebounceMs });
  }

  /** Detect live entries whose `runnerId` is no longer present in `activeRunnerIds`. */
  detectOrphanedEntries(activeRunnerIds: ReadonlySet<string>): Array<{
    entry: PendingWorkEntry;
    sideEffectClass: WorkSideEffectClass;
    autoRedispatchRecommended: boolean;
  }> {
    const orphans: Array<{
      entry: PendingWorkEntry;
      sideEffectClass: WorkSideEffectClass;
      autoRedispatchRecommended: boolean;
    }> = [];
    for (const entry of this.entries.values()) {
      if (entry.status !== 'running') continue;
      if (!entry.runnerId) continue;
      if (activeRunnerIds.has(entry.runnerId)) continue;
      const sideEffectClass = classifyWorkSideEffect(entry);
      orphans.push({
        entry: { ...entry },
        sideEffectClass,
        autoRedispatchRecommended: sideEffectClass === 'read-only',
      });
    }
    return orphans;
  }

  endTurn(key: string, opts: { interrupted?: boolean; reason?: string; now?: number } = {}): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    if (this.shuttingDown || opts.interrupted) {
      const now = opts.now ?? Date.now();
      this.entries.set(key, {
        ...entry,
        interruptedAtMs: entry.interruptedAtMs ?? now,
        interruptedReason: entry.interruptedReason ?? opts.reason ?? 'host-stop',
        lastSeenAtMs: now,
      });
    } else {
      this.entries.delete(key);
    }
    this.flush();
  }

  armSubagent(
    agentId: string,
    workId: string,
    meta: { title?: string; prompt?: string; subagentType?: string; speakerIds?: string[] },
    now = Date.now(),
  ): void {
    const key = workKey(agentId, 'subagent', workId);
    this.entries.set(key, {
      agentId,
      kind: 'subagent',
      workId,
      title: clip(meta.title ?? meta.prompt ?? workId, 200),
      ...(meta.prompt ? { prompt: clip(meta.prompt, 2000) } : {}),
      ...(meta.subagentType ? { subagentType: meta.subagentType } : {}),
      ...(meta.speakerIds ? { speakerIds: meta.speakerIds } : {}),
      status: 'running',
      hostBootId: this.bootId,
      markedAtMs: now,
      startedAtMs: now,
      lastProgressAtMs: now,
      lastSeenAtMs: now,
      toolCallCount: 0,
    });
    this.flush();
  }

  updateSubagentProgress(
    agentId: string,
    workId: string,
    update: { lastActivity?: string; toolCallCount?: number; awaitingApproval?: boolean },
    now = Date.now(),
  ): void {
    const key = workKey(agentId, 'subagent', workId);
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.set(key, {
      ...entry,
      lastProgressAtMs: now,
      lastSeenAtMs: now,
      ...(update.lastActivity !== undefined ? { lastActivity: clip(update.lastActivity, 600) } : {}),
      ...(update.toolCallCount !== undefined ? { toolCallCount: update.toolCallCount } : {}),
      ...(update.awaitingApproval !== undefined ? { awaitingApproval: update.awaitingApproval } : {}),
    });
    this.flush({ debounceMirrorMs: this.mirrorDebounceMs });
  }

  disarmSubagent(agentId: string, workId: string): void {
    const key = workKey(agentId, 'subagent', workId);
    if (this.entries.delete(key)) {
      this.flush();
    }
  }

  /** Startup may retain entries until its delayed queue handoff actually commits. */
  collectPreviousBootInterrupted(now = Date.now(), staleMs = DEFAULT_STALE_MS, retain = false): Array<{
    entry: PendingWorkEntry;
    noticeType: 'interrupted' | 'stale';
    atMs: number;
    sideEffectClass: WorkSideEffectClass;
    autoRedispatchRecommended: boolean;
  }> {
    const results: Array<{
      entry: PendingWorkEntry;
      noticeType: 'interrupted' | 'stale';
      atMs: number;
      sideEffectClass: WorkSideEffectClass;
      autoRedispatchRecommended: boolean;
    }> = [];
    let changed = false;
    for (const [key, entry] of [...this.entries.entries()]) {
      if (entry.hostBootId === this.bootId) continue;
      if (!retain) {
        this.entries.delete(key);
        changed = true;
      }
      const atMs = entry.interruptedAtMs ?? entry.lastSeenAtMs ?? this.previousHeartbeatAtMs ?? now;
      const isStale = now - (entry.markedAtMs || entry.startedAtMs || 0) > staleMs;
      const sideEffectClass = classifyWorkSideEffect(entry);
      results.push({
        entry,
        noticeType: isStale ? 'stale' : 'interrupted',
        atMs,
        sideEffectClass,
        autoRedispatchRecommended: !isStale && sideEffectClass === 'read-only',
      });
    }
    if (changed) this.flush();
    return results;
  }

  markStallNoticed(entry: PendingWorkEntry, nextAtMs: number): void {
    const key = workKey(entry.agentId, entry.kind, entry.workId);
    const cur = this.entries.get(key);
    if (!cur) return;
    this.entries.set(key, {
      ...cur,
      stallNotices: (cur.stallNotices ?? 0) + 1,
      nextStallNoticeAtMs: nextAtMs,
    });
    this.flush();
  }
}

/** Periodic stall watchdog for long-running background subagents/shells. */
export class BackgroundWorkWatchdog {
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly stallMs: number;
  private readonly tickMs: number;
  private readonly maxStallNotices: number;

  constructor(
    private readonly ledger: PendingWorkLedger,
    private readonly onStall: (entry: PendingWorkEntry, idleMs: number, elapsedMs: number) => void,
    opts: { stallMs?: number; tickMs?: number; maxStallNotices?: number } = {},
  ) {
    this.stallMs = opts.stallMs ?? DEFAULT_STALL_MS;
    this.tickMs = opts.tickMs ?? DEFAULT_WATCHDOG_TICK_MS;
    this.maxStallNotices = opts.maxStallNotices ?? DEFAULT_MAX_STALL_NOTICES;
  }

  start(): void {
    if (this.timer || this.stallMs <= 0) return;
    this.timer = setInterval(() => {
      this.tick();
    }, this.tickMs);
    this.timer.unref?.();
  }

  tick(now = Date.now()): number {
    this.ledger.heartbeat(now);
    let noticed = 0;
    for (const entry of this.ledger.listLiveWork()) {
      if (entry.kind === 'turn') continue;
      // Approval waits can last up to the 30-minute card TTL; they are not a stalled worker.
      if (entry.awaitingApproval) continue;
      if ((entry.stallNotices ?? 0) >= this.maxStallNotices) continue;
      if (entry.nextStallNoticeAtMs && now < entry.nextStallNoticeAtMs) continue;
      const idleMs = Math.max(0, now - (entry.lastProgressAtMs || entry.startedAtMs || now));
      if (idleMs >= this.stallMs) {
        const elapsedMs = Math.max(0, now - (entry.startedAtMs || now));
        const backoff = this.stallMs * Math.pow(2, entry.stallNotices ?? 0);
        this.ledger.markStallNoticed(entry, now + backoff);
        this.onStall(entry, idleMs, elapsedMs);
        noticed++;
      }
    }
    return noticed;
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

/**
 * Recovers dangling `isRunning` / `isComposingMessage` agent states, repairs cut-off
 * `tool-call` rows, and optionally resumes interrupted turns/tasks persisted in
 * `PendingWorkLedger` after a crash or restart.
 */
function recoverStaleVoiceSyntheses(db: HostDatabase, bus: EventBus): void {
  const rows = db.db
    .prepare(
      `SELECT agent_id, payload_json
       FROM transcript_entries
       WHERE kind = 'send-message' AND payload_json LIKE '%"synthesizing"%'`,
    )
    .all() as Array<{ agent_id: string; payload_json: string }>;

  for (const row of rows) {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(row.payload_json) as Record<string, unknown>;
    } catch {
      continue;
    }
    const msg =
      parsed.message && typeof parsed.message === 'object' && !Array.isArray(parsed.message)
        ? (parsed.message as Record<string, unknown>)
        : null;
    if (!parsed.voice_memo && !msg?.voice_memo) continue;
    const rawAtts = Array.isArray(msg?.attachments) ? (msg.attachments as Record<string, unknown>[]) : null;
    if (!rawAtts || rawAtts.length === 0) continue;

    let changed = false;
    const nextAtts = rawAtts.map((att) => {
      if (!att || typeof att !== 'object') return att;
      const hasPath = typeof att.path === 'string' && att.path.trim().length > 0;
      if (att.audioStatus === 'synthesizing' && !hasPath) {
        changed = true;
        return {
          ...att,
          audioStatus: 'failed',
          audioError: 'Voice synthesis was interrupted by host restart.',
        };
      }
      return att;
    });
    if (!changed || !msg) continue;

    const nextEntry = {
      ...parsed,
      message: {
        ...msg,
        attachments: nextAtts,
      },
    } as unknown as TolerantTranscriptEntry;
    const updated = db.updateTranscriptEntry(row.agent_id, nextEntry);
    const agent = db.getAgentRecord(row.agent_id);
    bus.publish(
      'transcript',
      { type: 'updated', agentId: row.agent_id, activeAgentId: row.agent_id, entry: updated },
      { ownerUserId: agent?.ownerUserId, agentId: row.agent_id },
    );
  }
}

export function recoverInterruptedRuns(
  db: HostDatabase,
  bus: EventBus,
  opts: {
    ledger?: PendingWorkLedger;
    resumeAgent?: (params: {
      agentId: string;
      userId: string;
      prompt: string;
      role: 'parent' | 'automation';
      resumeAttempts: number;
      interruptedEntries: PendingWorkEntry[];
    }) => void | Promise<void>;
    maxResumeAttempts?: number;
    staleMs?: number;
  } = {},
): number {
  recoverStaleVoiceSyntheses(db, bus);
  const agents = db.listAllAgentRecords();
  const recoveredAgentIds = new Set<string>();
  const now = Date.now();
  const maxResumeAttempts = opts.maxResumeAttempts ?? DEFAULT_MAX_RESUME_ATTEMPTS;
  const staleMs = opts.staleMs ?? DEFAULT_STALE_MS;

  const ledger = opts.ledger ?? new PendingWorkLedger(db);
  const previousWork = ledger.collectPreviousBootInterrupted(now, staleMs, true);
  const awaitingHandoff = new Set<PendingWorkEntry>();
  const itemsByAgent = new Map<string, typeof previousWork>();
  for (const item of previousWork) {
    const arr = itemsByAgent.get(item.entry.agentId) ?? [];
    arr.push(item);
    itemsByAgent.set(item.entry.agentId, arr);
  }

  for (const ag of agents) {
    const items = itemsByAgent.get(ag.id);
    if (!ag.isRunning && !ag.isComposingMessage && !items) {
      if (ag.activeProgress && typeof ag.activeProgress === 'object') {
        const ap = ag.activeProgress as Record<string, unknown>;
        const noOpenTasks = Number(ap.open ?? 0) <= 0 && Number(ap.blocked ?? 0) <= 0;
        const legacyCounterSummary =
          typeof ap.summary === 'string' && /^\d+\s*\/\s*\d+\s+tasks?\s+done/i.test(ap.summary);
        const missingTitle = typeof ap.title !== 'string' || !ap.title.trim();
        if (
          ap.phase === 'working' ||
          Number(ap.runningWorkers ?? 0) > 0 ||
          noOpenTasks ||
          legacyCounterSummary ||
          missingTitle
        ) {
          db.recomputeActiveProgress(ag.id);
        }
      }
      continue;
    }

    // 1. Repair dangling tool-call entries left in running status or without a matching tool-result
    const tailEntries = db.getTranscriptTail(ag.id, undefined, 40).entries.filter(
      (e) => !(e as { branched?: boolean }).branched,
    );
    let sliceStart = 0;
    for (let i = tailEntries.length - 1; i >= 0; i -= 1) {
      if (tailEntries[i]!.kind === 'turn-started') {
        sliceStart = i;
        break;
      }
    }
    const recentSlice = tailEntries.slice(sliceStart);
    const resultToolCallIds = new Set<string>();
    for (const e of recentSlice) {
      if (e.kind === 'tool-result') {
        const tcId = (e as { toolCallId?: unknown }).toolCallId;
        if (typeof tcId === 'string' && tcId) resultToolCallIds.add(tcId);
      }
    }
    const interruptedToolSummaries: string[] = [];
    let unsafeDanglingCall = false;
    for (const e of recentSlice) {
      if (e.kind !== 'tool-call') continue;
      const tc = e as {
        id?: string;
        toolCallId?: string;
        name?: string;
        status?: string;
        input?: Record<string, unknown>;
        requestId?: string;
      };
      const toolCallId = tc.toolCallId ?? '';
      const isRunning = tc.status === 'running';
      const missingResult = Boolean(toolCallId) && !resultToolCallIds.has(toolCallId);
      if (!isRunning && !missingResult) continue;
      // Legacy rows can predate the journal or the first progress update.
      if (classifyWorkSideEffect({ lastActivity: tc.name, toolCallCount: 1 }) !== 'read-only') {
        unsafeDanglingCall = true;
      }

      if (tc.id) {
        const tcUpdated = db.updateTranscriptEntry(ag.id, {
          ...e,
          status: 'error',
        } as unknown as TolerantTranscriptEntry);
        bus.publish(
          'transcript',
          { type: 'updated', agentId: ag.id, entry: tcUpdated },
          { ownerUserId: ag.ownerUserId, agentId: ag.id },
        );
      }
      if (missingResult && toolCallId) {
        const trEntry = db.appendTranscriptEntry(ag.id, {
          kind: 'tool-result',
          id: `tr-rec-${uuid().slice(0, 8)}`,
          ...(e.groupSpeakerId ? { groupSpeakerId: e.groupSpeakerId } : {}),
          toolCallId,
          output: {
            ok: false,
            interrupted: true,
            error: 'Host restarted while this tool call was running. Verify actual state before retrying.',
          },
          isError: true,
          ...(tc.requestId ? { requestId: tc.requestId } : {}),
          timestampMs: now,
        } as unknown as TolerantTranscriptEntry);
        bus.publish(
          'transcript',
          { type: 'appended', agentId: ag.id, entry: trEntry },
          { ownerUserId: ag.ownerUserId, agentId: ag.id },
        );
        resultToolCallIds.add(toolCallId);
      }
      const cmdOrPath =
        typeof tc.input?.command === 'string'
          ? tc.input.command
          : typeof tc.input?.path === 'string'
            ? tc.input.path
            : '';
      interruptedToolSummaries.push(
        cmdOrPath ? `- ${tc.name ?? 'tool'}: ${clip(cmdOrPath, 240)}` : `- ${tc.name ?? 'tool'}`,
      );
    }

    // 2. Build notes & append recovery turn-ended only if latest turn lifecycle entry isn't already turn-ended
    const notes = items
      ? items.map((item) => describeInterruptedWork(item.entry, { type: item.noticeType, atMs: item.atMs }, now))
      : null;

    const latestLifecycleRow = db.db
      .prepare(
        "SELECT kind FROM transcript_entries WHERE agent_id = ? AND branched = 0 AND kind IN ('turn-started', 'turn-ended') ORDER BY seq DESC LIMIT 1",
      )
      .get(ag.id) as { kind: string } | undefined;
    const needsTurnEnded = !latestLifecycleRow || latestLifecycleRow.kind !== 'turn-ended';

    // Progress is published after a tool returns. A crash during the very first
    // side effect can therefore leave a misleading 'read-only' ledger entry.
    // Check the durable intent independently, including the no-ledger fallback.
    const interrupted = (items ?? []).filter((item) => item.noticeType === 'interrupted');
    const unsafe = unsafeDanglingCall || interrupted.some((item) =>
      !item.autoRedispatchRecommended ||
      hasUnresolvedToolIntent(db.db, ag.id, item.entry.requestId ??
        (item.entry.kind === 'subagent' ? item.entry.workId : undefined)) ||
      hasUnresolvedToolIntent(db.db, ag.id, item.entry.workId)) ||
      (!items && hasUnresolvedToolIntent(db.db, ag.id));
    // A resume combines the entire conversation, so a safe sibling must not
    // implicitly re-dispatch a blocked action in the same recovery prompt.
    const resumable = unsafe ? [] : interrupted;
    let resumeCandidate: {
      userId: string;
      prompt: string;
      role: 'parent' | 'automation';
      resumeAttempts: number;
      interruptedEntries: PendingWorkEntry[];
    } | null = null;
    let crashLoopBlocked = false;

    if (opts.resumeAgent) {
      if (resumable.length > 0) {
        const maxPrevAttempts = Math.max(0, ...resumable.map((i) => i.entry.resumeAttempts ?? 0));
        if (maxPrevAttempts >= maxResumeAttempts) {
          crashLoopBlocked = true;
          console.warn(
            `[rokbot-host] Skipping auto-resume for agent ${ag.id}: reached max resume attempts (${maxPrevAttempts}/${maxResumeAttempts})`,
          );
        } else {
          const primary = resumable.find((i) => i.entry.kind === 'turn')?.entry ?? resumable[0]!.entry;
          const promptLines = [
            '[Host restarted — resume interrupted task]',
            ...resumable.map((item) =>
              describeInterruptedWork(item.entry, { type: item.noticeType, atMs: item.atMs }, now),
            ),
          ];
          if (interruptedToolSummaries.length > 0) {
            promptLines.push(
              'Tool call(s) cut off mid-flight (verify actual state before retrying):',
              ...interruptedToolSummaries,
            );
          }
          promptLines.push('Continue the interrupted task now and finish it cleanly.');
          resumeCandidate = {
            userId: primary.userId || ag.ownerUserId,
            prompt: promptLines.join('\n\n'),
            role: primary.role === 'automation' ? 'automation' : 'parent',
            resumeAttempts: maxPrevAttempts + 1,
            interruptedEntries: resumable.map((i) => i.entry),
          };
        }
      } else if (!items && !unsafe) {
        // Fallback when process crashed with is_running=1 before ledger flush
        const recentTail = db.getTranscriptTail(ag.id, undefined, 100).entries.filter(
          (e) => !(e as { branched?: boolean }).branched,
        );
        const lastUserMsg = [...recentTail]
          .reverse()
          .find((e) => e.kind === 'message' && (e as { role?: string }).role === 'user') as
          | { content?: string; timestampMs?: number }
          | undefined;
        const lastEndedAfterUser =
          lastUserMsg &&
          recentTail.some(
            (e) =>
              e.kind === 'turn-ended' &&
              (e as { status?: string }).status === 'completed' &&
              Number(e.timestampMs ?? 0) >= Number(lastUserMsg.timestampMs ?? 0),
          );
        if (
          lastUserMsg &&
          !lastEndedAfterUser &&
          typeof lastUserMsg.timestampMs === 'number' &&
          now - lastUserMsg.timestampMs <= staleMs
        ) {
          const promptLines = [
            '[Host restarted — resume interrupted task]',
            `Previous turn answering "${clip(lastUserMsg.content ?? '', 400)}" was cut off by a Host restart.`,
          ];
          if (interruptedToolSummaries.length > 0) {
            promptLines.push(
              'Tool call(s) cut off mid-flight (verify actual state before retrying):',
              ...interruptedToolSummaries,
            );
          }
          promptLines.push('Continue the interrupted task now and finish it cleanly.');
          resumeCandidate = {
            userId: ag.ownerUserId,
            prompt: promptLines.join('\n\n'),
            role: 'parent',
            resumeAttempts: 1,
            interruptedEntries: [],
          };
        }
      }
    }

    const updated = db.updateAgentFields(ag.id, {
      isRunning: false,
      isComposingMessage: false,
    });
    const syncedUpdated =
      updated && (updated.activeProgress !== null || db.listAgentTasks(ag.id).length > 0)
        ? (db.recomputeActiveProgress(ag.id), db.getAgentRecord(ag.id) ?? updated)
        : updated;

    if (needsTurnEnded) {
      const suffix = unsafe
        ? '\n\nAuto-resume blocked. Verify the outcome of previous actions before retrying.'
        : crashLoopBlocked ? `\n\nAuto-resume skipped after ${maxResumeAttempts} attempts.` : '';
      const errorText = notes
        ? `Host restarted while run was in progress:\n${notes.join('\n\n')}${suffix}`
        : `Host restarted while run was in progress${suffix}`;
      const entry = db.appendTranscriptEntry(ag.id, {
        kind: 'turn-ended',
        id: `te-rec-${uuid().slice(0, 8)}`,
        status: 'interrupted',
        error: errorText,
        durationMs: 0,
        timestampMs: now,
      } as unknown as TolerantTranscriptEntry);
      bus.publish(
        'transcript',
        { type: 'appended', agentId: ag.id, entry },
        { ownerUserId: ag.ownerUserId, agentId: ag.id },
      );
    }

    if (syncedUpdated) {
      bus.publish(
        'agent-upserted',
        { activeAgentId: ag.id, agent: db.toAgentSummary(syncedUpdated, true) },
        { ownerUserId: ag.ownerUserId, agentId: ag.id },
      );
    }

    if (resumeCandidate && opts.resumeAgent) {
      for (const entry of resumeCandidate.interruptedEntries) awaitingHandoff.add(entry);
      void Promise.resolve(
        opts.resumeAgent({
          agentId: ag.id,
          ...resumeCandidate,
        }),
      ).catch((err) => {
        console.warn(`[rokbot-host] Failed to schedule resume for ${ag.id}:`, err);
      });
    }

    recoveredAgentIds.add(ag.id);
  }

  ledger.finishRecovery(previousWork.map(({ entry }) => entry).filter((entry) => !awaitingHandoff.has(entry)));
  return recoveredAgentIds.size;
}

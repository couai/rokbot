import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import type { EventBus } from '../events/bus.js';
import type { HostDatabase } from '../storage/db.js';
import { uuid } from '../util/ids.js';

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
export const DEFAULT_STALE_MS = 48 * 60 * 60_000;

export type PendingWorkKind = 'turn' | 'subagent' | 'shell';

export interface PendingWorkEntry {
  agentId: string;
  kind: PendingWorkKind;
  workId: string;
  title: string;
  prompt?: string;
  subagentType?: string;
  status: 'running' | 'settled';
  hostBootId: string;
  markedAtMs: number;
  startedAtMs: number;
  lastProgressAtMs: number;
  lastSeenAtMs: number;
  toolCallCount?: number;
  lastActivity?: string;
  interruptedAtMs?: number;
  interruptedReason?: string;
  stallNotices?: number;
  nextStallNoticeAtMs?: number;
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
      lines.push(
        'Check real state before repeating any side-effecting action (writes, deploys, messages).',
      );
    } else {
      lines.push(`Background task ${label} was interrupted by a Host restart and will not report back.`);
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
  private previousHeartbeatAtMs?: number;
  private heartbeatAtMs?: number;
  public shuttingDown = false;

  constructor(
    private readonly db: Pick<HostDatabase, 'getJsonScope' | 'setJsonScope'>,
    bootId = uuid(),
  ) {
    this.bootId = bootId;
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

  private flush(): void {
    try {
      const payload: PendingWorkFileState = {
        version: 1,
        ...(this.heartbeatAtMs ? { heartbeatAtMs: this.heartbeatAtMs } : {}),
        pending: [...this.entries.values()],
      };
      this.db.setJsonScope(PENDING_WORK_SCOPE, payload);
    } catch {
      // ignore persistence failure when DB is closing
    }
  }

  heartbeat(now = Date.now()): void {
    this.heartbeatAtMs = now;
    this.flush();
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

  beginTurn(agentId: string, workId: string, prompt: string, now = Date.now()): string {
    const key = workKey(agentId, 'turn', workId);
    if (this.shuttingDown) return key;
    this.entries.set(key, {
      agentId,
      kind: 'turn',
      workId,
      title: clip(prompt, 200),
      prompt: clip(prompt, 1500),
      status: 'running',
      hostBootId: this.bootId,
      markedAtMs: now,
      startedAtMs: now,
      lastProgressAtMs: now,
      lastSeenAtMs: now,
    });
    this.flush();
    return key;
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
    meta: { title?: string; prompt?: string; subagentType?: string },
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
    update: { lastActivity?: string; toolCallCount?: number },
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
    });
    this.flush();
  }

  disarmSubagent(agentId: string, workId: string): void {
    const key = workKey(agentId, 'subagent', workId);
    if (this.entries.delete(key)) {
      this.flush();
    }
  }

  /** Drain and remove entries left behind by any previous Host boot. */
  collectPreviousBootInterrupted(now = Date.now(), staleMs = DEFAULT_STALE_MS): Array<{
    entry: PendingWorkEntry;
    noticeType: 'interrupted' | 'stale';
    atMs: number;
  }> {
    const results: Array<{
      entry: PendingWorkEntry;
      noticeType: 'interrupted' | 'stale';
      atMs: number;
    }> = [];
    let changed = false;
    for (const [key, entry] of [...this.entries.entries()]) {
      if (entry.hostBootId === this.bootId) continue;
      this.entries.delete(key);
      changed = true;
      const atMs = entry.interruptedAtMs ?? entry.lastSeenAtMs ?? this.previousHeartbeatAtMs ?? now;
      const isStale = entry.kind !== 'turn' && now - (entry.markedAtMs || 0) > staleMs;
      results.push({ entry, noticeType: isStale ? 'stale' : 'interrupted', atMs });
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
 * Recovers dangling `isRunning` / `isComposingMessage` agent states and any
 * previous-boot entries persisted in `PendingWorkLedger` after a crash or restart.
 */
export function recoverInterruptedRuns(
  db: HostDatabase,
  bus: EventBus,
  opts: { ledger?: PendingWorkLedger } = {},
): number {
  const agents = db.listAgentRecordsForUser('', 'admin');
  const recoveredAgentIds = new Set<string>();
  const now = Date.now();

  const ledger = opts.ledger ?? new PendingWorkLedger(db);
  const previousWork = ledger.collectPreviousBootInterrupted(now);
  const notesByAgent = new Map<string, string[]>();
  for (const item of previousWork) {
    const arr = notesByAgent.get(item.entry.agentId) ?? [];
    arr.push(describeInterruptedWork(item.entry, { type: item.noticeType, atMs: item.atMs }, now));
    notesByAgent.set(item.entry.agentId, arr);
  }

  for (const ag of agents) {
    const notes = notesByAgent.get(ag.id);
    if (!ag.isRunning && !ag.isComposingMessage && !notes) continue;
    const updated = db.updateAgentFields(ag.id, {
      isRunning: false,
      isComposingMessage: false,
    });
    const errorText = notes
      ? `Host restarted while run was in progress:\n${notes.join('\n\n')}`
      : 'Host restarted while run was in progress';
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
    if (updated) {
      bus.publish(
        'agent-upserted',
        { activeAgentId: ag.id, agent: db.toAgentSummary(updated, true) },
        { ownerUserId: ag.ownerUserId, agentId: ag.id },
      );
    }
    recoveredAgentIds.add(ag.id);
  }

  return recoveredAgentIds.size;
}

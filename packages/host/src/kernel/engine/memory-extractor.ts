import type { MemoryCategory } from '@rokbot/protocol';
import type { EventBus } from '../../events/bus.js';
import type { HostDatabase, MemoryItemRow } from '../../storage/db.js';
import { scrubSecrets } from '../../util/vault-crypto.js';
import { truncateUtf16Safe } from '../../util/text-safe.js';
import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import { EXCLUDE_INTERNAL_PEER_SQL, filterModelVisibleTranscriptEntries } from '../transcript-filter.js';
import type { HybridMemoryEngine, HybridMemoryHit } from './memory-engine.js';
import { containsSensitiveCredential, evaluateMemoryWrite, sanitizeExternalMemoryHits } from './memory-guard.js';
import type { MemoryRuntimeManager } from './memory-manager.js';
import {
  createExternalMemoryProvider,
  type ExternalMemoryHit,
  type ExternalMemoryRetainItem,
} from './memory-providers.js';

export { containsSensitiveCredential };

const EXPLICIT_MEMORY_SIGNAL_RE =
  /(?:记住|以后都|以后请|永远不要|不要再|我更喜欢|我偏好|我的(?:时区|名字|语言|邮箱|职业|习惯)|请始终|remember\s+(?:that|to)|always\s+|never\s+|prefer\s+|my\s+(?:timezone|name|language|email|role)\s+is)/i;

export interface MemoryOperation {
  op: 'ADD' | 'SUPERSEDE' | 'REINFORCE' | 'ARCHIVE';
  targetId?: string;
  scope?: 'agent' | 'user';
  category?: MemoryCategory;
  title?: string;
  content?: string;
  importance?: number;
  confidence?: number;
  pinned?: boolean;
  tags?: string[];
}

export interface MemoryExtractResult {
  ok: boolean;
  added: number;
  superseded: number;
  reinforced: number;
  archived: number;
  skippedReason?: string;
}

export interface MemoryDreamResult {
  ok: boolean;
  scannedAgents: number;
  merged: number;
  superseded: number;
  archived: number;
  skippedReason?: string;
}

export interface MemoryLlmStreamParams {
  agentId: string;
  systemPrompt: string;
  userPrompt: string;
  signal: AbortSignal;
  fallbackToChatModel: boolean;
}

function parseOperationsJson(raw: string): MemoryOperation[] {
  let cleaned = String(raw ?? '').trim();
  if (!cleaned) return [];
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(cleaned);
  if (fenceMatch?.[1]) cleaned = fenceMatch[1].trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start >= 0 && end > start) cleaned = cleaned.slice(start, end + 1);
  try {
    const parsed = JSON.parse(cleaned) as { operations?: unknown[]; memories?: unknown[] };
    const arr = Array.isArray(parsed.operations)
      ? parsed.operations
      : Array.isArray(parsed.memories)
        ? parsed.memories
        : [];
    const validOps = new Set(['ADD', 'SUPERSEDE', 'REINFORCE', 'ARCHIVE']);
    const validCats = new Set<MemoryCategory>(['profile', 'preference', 'feedback', 'project', 'fact', 'reference']);
    const out: MemoryOperation[] = [];
    for (const item of arr) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const rawOp = String(obj.op ?? obj.action ?? 'ADD').toUpperCase();
      if (!validOps.has(rawOp)) continue;
      const catRaw = String(obj.category ?? 'fact').toLowerCase() as MemoryCategory;
      out.push({
        op: rawOp as MemoryOperation['op'],
        ...(typeof obj.targetId === 'string' && obj.targetId.trim() ? { targetId: obj.targetId.trim() } : {}),
        ...(obj.scope === 'user' || obj.scope === 'agent' ? { scope: obj.scope } : {}),
        category: validCats.has(catRaw) ? catRaw : 'fact',
        ...(typeof obj.title === 'string' ? { title: obj.title.trim() } : {}),
        ...(typeof obj.content === 'string' ? { content: obj.content.trim() } : {}),
        ...(typeof obj.importance === 'number' && Number.isFinite(obj.importance) ? { importance: obj.importance } : {}),
        ...(typeof obj.confidence === 'number' && Number.isFinite(obj.confidence) ? { confidence: obj.confidence } : {}),
        ...(typeof obj.pinned === 'boolean' ? { pinned: obj.pinned } : {}),
        ...(Array.isArray(obj.tags) ? { tags: obj.tags.filter((t): t is string => typeof t === 'string').slice(0, 8) } : {}),
      });
    }
    return out;
  } catch {
    return [];
  }
}

function buildLocalDateString(nowMs = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function sanitizeMemoryWarning(err: unknown): string {
  const e = err as { code?: string; cause?: { code?: string }; name?: string; message?: string };
  const tag = e?.code ?? e?.cause?.code ?? e?.name ?? 'error';
  return `[memory] ${tag}`;
}

const MAX_TRACKED_AGENTS = 512;

function isAbortError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { name?: unknown }).name === 'AbortError');
}

async function raceWithAbort<T>(
  work: Promise<T>,
  signal: AbortSignal,
): Promise<{ aborted: true } | { aborted: false; value: T }> {
  if (signal.aborted) return { aborted: true };
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      work.then((value) => ({ aborted: false as const, value })),
      new Promise<{ aborted: true }>((resolve) => {
        onAbort = () => resolve({ aborted: true });
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

export class MemoryExtractionController {
  private readonly inFlightExtract = new Map<string, Promise<MemoryExtractResult>>();
  private readonly inFlightDream = new Map<string, Promise<void>>();
  private readonly userScopeLocks = new Map<string, Promise<void>>();
  private readonly activeControllers = new Map<string, Set<AbortController>>();
  private readonly debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly turnsSinceExtract = new Map<string, number>();
  private readonly lastActivityAt = new Map<string, number>();
  private readonly dreamBackoffByAgent = new Map<string, { failures: number; nextRetryAtMs: number }>();
  private stopped = false;

  constructor(
    private readonly deps: {
      db: HostDatabase;
      bus: EventBus;
      memoryEngine: HybridMemoryEngine;
      memoryManager?: MemoryRuntimeManager;
      streamMemoryLlmFn: (params: MemoryLlmStreamParams) => Promise<string | null>;
      isDemoLlmMode: () => boolean;
      getVaultPlaintexts: (userId: string, agentId: string) => string[];
      fetchImpl?: typeof fetch;
    },
  ) {}

  private isDbOpen(): boolean {
    const sqlite = (this.deps.db as { db?: { open?: boolean } }).db;
    return sqlite ? sqlite.open !== false : true;
  }

  private trackController(agentId: string, ac: AbortController): () => void {
    let set = this.activeControllers.get(agentId);
    if (!set) {
      set = new Set<AbortController>();
      this.activeControllers.set(agentId, set);
    }
    set.add(ac);
    return () => {
      const cur = this.activeControllers.get(agentId);
      if (!cur) return;
      cur.delete(ac);
      if (cur.size === 0) this.activeControllers.delete(agentId);
    };
  }

  private abortAgentControllers(agentId: string, reason: string): void {
    const set = this.activeControllers.get(agentId);
    if (!set) return;
    this.activeControllers.delete(agentId);
    for (const ac of set) {
      ac.abort(new DOMException(reason, 'AbortError'));
    }
  }

  private setBounded<V>(map: Map<string, V>, key: string, value: V): void {
    map.delete(key);
    map.set(key, value);
    if (map.size <= MAX_TRACKED_AGENTS) return;
    for (const oldestKey of map.keys()) {
      if (map.size <= MAX_TRACKED_AGENTS) break;
      if (
        oldestKey === key ||
        this.inFlightExtract.has(oldestKey) ||
        this.inFlightDream.has(oldestKey) ||
        this.debounceTimers.has(oldestKey)
      ) {
        continue;
      }
      map.delete(oldestKey);
    }
    while (map.size > MAX_TRACKED_AGENTS) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined || oldestKey === key) break;
      map.delete(oldestKey);
    }
  }

  pruneAgent(agentId: string): void {
    const timer = this.debounceTimers.get(agentId);
    if (timer) {
      clearTimeout(timer);
      this.debounceTimers.delete(agentId);
    }
    this.abortAgentControllers(agentId, 'Agent memory pruned');
    this.turnsSinceExtract.delete(agentId);
    this.lastActivityAt.delete(agentId);
    this.dreamBackoffByAgent.delete(agentId);
  }

  private async withUserScopeLock<T>(userId: string, fn: () => T | Promise<T>): Promise<T> {
    const prev = this.userScopeLocks.get(userId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => next, () => next);
    this.userScopeLocks.set(userId, tail);
    try {
      await prev;
      return await fn();
    } finally {
      release();
      if (this.userScopeLocks.get(userId) === tail) {
        this.userScopeLocks.delete(userId);
      }
    }
  }

  stop(): void {
    this.stopped = true;
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();
    for (const agentId of [...this.activeControllers.keys()]) {
      this.abortAgentControllers(agentId, 'Memory extractor stopped');
    }
  }

  noteTurnCompleted(params: {
    agentId: string;
    userId: string;
    isCronTurn?: boolean;
    isGroupChat?: boolean;
    userText?: string;
  }): void {
    if (this.stopped || !this.isDbOpen()) return;
    const cfg = this.deps.db.getMemoryConfigRaw();
    const policy = this.deps.db.getAgentMemoryPolicy(params.agentId);
    if (!policy.learnEnabled) return;
    if (params.isCronTurn && !cfg.extractFromCron) return;
    if (params.isGroupChat && !cfg.extractFromGroupChat) return;

    this.setBounded(this.lastActivityAt, params.agentId, Date.now());
    const nextTurns = (this.turnsSinceExtract.get(params.agentId) ?? 0) + 1;
    this.setBounded(this.turnsSinceExtract, params.agentId, nextTurns);

    // Memory v3: NEVER fall back to blind regex auto-capture in demo mode either.
    if (this.deps.isDemoLlmMode()) return;

    const hasExplicitSignal = Boolean(params.userText && EXPLICIT_MEMORY_SIGNAL_RE.test(params.userText));
    if (!hasExplicitSignal && nextTurns < cfg.minNewTurns) return;

    const existingTimer = this.debounceTimers.get(params.agentId);
    if (existingTimer) clearTimeout(existingTimer);

    const delayMs = hasExplicitSignal
      ? Math.min(15_000, cfg.idleSeconds * 1000)
      : cfg.idleSeconds * 1000;

    const timer = setTimeout(() => {
      this.debounceTimers.delete(params.agentId);
      if (this.stopped || !this.isDbOpen()) return;
      void this.extractIncrementalForAgent(params.agentId, { source: 'auto_extract' }).catch(() => {});
    }, delayMs);
    timer.unref?.();
    this.debounceTimers.set(params.agentId, timer);
  }

  private collectTranscriptDelta(
    agentId: string,
    afterSeq: number,
    topicEpoch?: number,
  ): { lines: string[]; maxSeq: number; entryIds: string[]; meaningfulChars: number } {
    const TARGET_VISIBLE = 40;
    const PAGE_SIZE = 100;
    const MAX_SCAN_ROWS = 5000;

    const toCandidate = (
      e: TolerantTranscriptEntry,
    ): { seq: number; line: string; id?: string; chars: number } | null => {
      if (e.kind === 'runtime-context' || e.kind === 'thinking' || e.kind === 'reasoning' || e.kind === 'tool-result') {
        return null;
      }
      const seq = typeof e.seq === 'number' ? e.seq : 0;
      if (e.kind === 'message') {
        const msg = e as { id?: string; role?: string; content?: unknown };
        const role = msg.role === 'assistant' ? 'assistant' : 'user';
        const text = typeof msg.content === 'string' ? msg.content.trim() : '';
        if (!text) return null;
        return { seq, line: `${role}: ${truncateUtf16Safe(text, 800)}`, id: msg.id, chars: text.length };
      }
      if (e.kind === 'send-message') {
        const sm = e as { id?: string; message?: { content?: unknown; text?: unknown } };
        const text = String(sm.message?.content ?? sm.message?.text ?? '').trim();
        if (!text) return null;
        return { seq, line: `assistant: ${truncateUtf16Safe(text, 800)}`, id: sm.id, chars: text.length };
      }
      return null;
    };

    const sqlite = (this.deps.db as {
      db?: {
        prepare: (sql: string) => {
          all: (...params: unknown[]) => Array<{ seq: number; payload_json: string }>;
        };
      };
    }).db;

    if (!sqlite) {
      const rawEntries = this.deps.db.getActiveTranscriptAfterSeq(agentId, afterSeq, 60);
      let maxSeq = afterSeq;
      for (const e of rawEntries) {
        const seq = typeof e.seq === 'number' ? e.seq : 0;
        if (seq > maxSeq) maxSeq = seq;
      }
      const entries = filterModelVisibleTranscriptEntries(rawEntries);
      const lines: string[] = [];
      const entryIds: string[] = [];
      let meaningfulChars = 0;
      for (const e of entries.slice(0, TARGET_VISIBLE)) {
        const cand = toCandidate(e);
        if (!cand) continue;
        lines.push(cand.line);
        if (cand.id) entryIds.push(cand.id);
        meaningfulChars += cand.chars;
      }
      return { lines, maxSeq, entryIds: entryIds.slice(-10), meaningfulChars };
    }

    const candidates: Array<{ seq: number; line: string; id?: string; chars: number }> = [];
    let scanAfterSeq = afterSeq;
    let inspectedMaxSeq = afterSeq;
    let scannedRows = 0;
    let rawBatch: TolerantTranscriptEntry[] = [];

    const stmt = sqlite.prepare(
      topicEpoch !== undefined
        ? `SELECT seq, payload_json FROM transcript_entries
           WHERE agent_id = ?
             AND topic_epoch = ?
             AND branched = 0 AND seq > ?
             AND kind NOT IN ('reasoning', 'thinking', 'context-compaction', 'topic-divider')
             AND ${EXCLUDE_INTERNAL_PEER_SQL}
           ORDER BY seq ASC
           LIMIT ?`
        : `SELECT seq, payload_json FROM transcript_entries
           WHERE agent_id = ?
             AND topic_epoch = COALESCE((SELECT current_topic_epoch FROM agents WHERE id = ?), 0)
             AND branched = 0 AND seq > ?
             AND kind NOT IN ('reasoning', 'thinking', 'context-compaction', 'topic-divider')
             AND ${EXCLUDE_INTERNAL_PEER_SQL}
           ORDER BY seq ASC
           LIMIT ?`,
    );

    const findSafePrefixLen = (entries: readonly TolerantTranscriptEntry[]): number => {
      const openReqIds = new Set<string>();
      let lastClosed = 0;
      for (let i = 0; i < entries.length; i += 1) {
        const e = entries[i]!;
        const reqId = (e as { requestId?: unknown }).requestId;
        if (typeof reqId === 'string' && reqId) {
          if (e.kind === 'turn-started') {
            openReqIds.add(reqId);
          } else if (e.kind === 'turn-ended') {
            openReqIds.delete(reqId);
          }
        }
        if (openReqIds.size === 0) {
          lastClosed = i + 1;
        }
      }
      return lastClosed;
    };

    while (scannedRows < MAX_SCAN_ROWS && candidates.length < TARGET_VISIBLE) {
      const rows = stmt.all(agentId, topicEpoch !== undefined ? topicEpoch : agentId, scanAfterSeq, PAGE_SIZE);
      const hasMore = rows.length === PAGE_SIZE;
      scannedRows += rows.length;
      if (rows.length > 0) {
        scanAfterSeq = rows[rows.length - 1]!.seq;
        for (const r of rows) {
          rawBatch.push(JSON.parse(r.payload_json) as TolerantTranscriptEntry);
        }
      }

      if (rawBatch.length === 0) break;

      const hitScanCap = scannedRows >= MAX_SCAN_ROWS;
      const safePrefixLen = hasMore && !hitScanCap ? findSafePrefixLen(rawBatch) : rawBatch.length;
      if (safePrefixLen === 0 && hasMore && !hitScanCap) {
        // Still inside an unclosed turn; fetch the next page before filtering.
        continue;
      }

      const safeRaw = rawBatch.slice(0, safePrefixLen);
      rawBatch = rawBatch.slice(safePrefixLen);

      const safeEndSeq = safeRaw.reduce(
        (m, item) => (typeof item.seq === 'number' && item.seq > m ? item.seq : m),
        inspectedMaxSeq,
      );
      const filtered = filterModelVisibleTranscriptEntries(safeRaw);
      let overflowed = false;
      for (const e of filtered) {
        const cand = toCandidate(e);
        if (!cand) continue;
        if (candidates.length >= TARGET_VISIBLE) {
          overflowed = true;
          break;
        }
        candidates.push(cand);
      }

      if (overflowed) {
        // Advance strictly to the last included candidate so remaining entries are extracted next time.
        inspectedMaxSeq = candidates[candidates.length - 1]!.seq;
        break;
      }
      inspectedMaxSeq = safeEndSeq;
      if (!hasMore) break;
    }

    const lines: string[] = [];
    const entryIds: string[] = [];
    let meaningfulChars = 0;
    for (const c of candidates) {
      lines.push(c.line);
      if (c.id) entryIds.push(c.id);
      meaningfulChars += c.chars;
    }
    return {
      lines,
      maxSeq: inspectedMaxSeq,
      entryIds: entryIds.slice(-10),
      meaningfulChars,
    };
  }

  private applyOperations(params: {
    ops: MemoryOperation[];
    agentId: string;
    userId: string;
    source: string;
    entryIds: string[];
    vaultSecrets: string[];
    existingIds: Set<string>;
    existingSnapshot?: Map<string, MemoryItemRow>;
    isGroup?: boolean;
    allowUserWrite?: boolean;
    writeGuardEnabled?: boolean;
  }): {
    added: number;
    superseded: number;
    reinforced: number;
    archived: number;
    touchedAgentScope: boolean;
    touchedUserScope: boolean;
    retainedAgent: ExternalMemoryRetainItem[];
    retainedUser: ExternalMemoryRetainItem[];
    forgotten: Array<{ scope: 'agent' | 'user'; itemId: string; content: string }>;
  } {
    let added = 0;
    let superseded = 0;
    let reinforced = 0;
    let archived = 0;
    let touchedAgentScope = false;
    let touchedUserScope = false;
    const retainedAgent: ExternalMemoryRetainItem[] = [];
    const retainedUser: ExternalMemoryRetainItem[] = [];
    const forgotten: Array<{ scope: 'agent' | 'user'; itemId: string; content: string }> = [];
    const now = Date.now();
    const guardEnabled = params.writeGuardEnabled !== false;

    const runOps = () => {
      for (const op of params.ops.slice(0, 16)) {
        if (op.op === 'REINFORCE' && op.targetId && params.existingIds.has(op.targetId)) {
          const target = this.deps.db.getMemoryItemById(op.targetId);
          const snap = params.existingSnapshot?.get(op.targetId);
          if (
            !target ||
            target.status !== 'active' ||
            (snap && (target.updatedAtMs !== snap.updatedAtMs || target.content !== snap.content))
          ) {
            continue;
          }
          const updated = this.deps.db.reinforceMemoryItem(op.targetId, now, params.entryIds);
          if (updated) reinforced += 1;
          continue;
        }

        if (op.op === 'ARCHIVE' && op.targetId && params.existingIds.has(op.targetId)) {
          const target = this.deps.db.getMemoryItemById(op.targetId);
          const snap = params.existingSnapshot?.get(op.targetId);
          if (
            !target ||
            target.status !== 'active' ||
            (snap && (target.updatedAtMs !== snap.updatedAtMs || target.content !== snap.content))
          ) {
            continue;
          }
          // Only explicitly pinned manual items are protected from automated archiving;
          // stale feedback rules CAN be archived/superseded so bad rules never lock permanently.
          if (!(target.pinned && target.source === 'manual')) {
            const updated = this.deps.db.updateMemoryItem(op.targetId, { status: 'archived', invalidAtMs: now });
            if (updated) {
              archived += 1;
              if (target.scope === 'user') touchedUserScope = true;
              else touchedAgentScope = true;
              forgotten.push({ scope: target.scope, itemId: target.id, content: target.content });
            }
          }
          continue;
        }

        if ((op.op === 'ADD' || op.op === 'SUPERSEDE') && op.content) {
          const verdict = evaluateMemoryWrite({
            content: op.content,
            title: op.title,
            ...(op.tags !== undefined ? { tags: op.tags } : {}),
            source: params.source,
            vaultPlaintexts: params.vaultSecrets,
            enforceAntiPoisoning: guardEnabled,
          });
          if (!verdict.allowed) continue;

          let supersedeTarget: MemoryItemRow | null = null;
          if (op.op === 'SUPERSEDE' && op.targetId && params.existingIds.has(op.targetId)) {
            supersedeTarget = this.deps.db.getMemoryItemById(op.targetId);
            const snap = params.existingSnapshot?.get(op.targetId);
            if (
              !supersedeTarget ||
              supersedeTarget.status !== 'active' ||
              (snap && (supersedeTarget.updatedAtMs !== snap.updatedAtMs || supersedeTarget.content !== snap.content))
            ) {
              continue;
            }
          }

          const category = op.category ?? 'fact';
          let scope: 'agent' | 'user' =
            op.scope ?? (category === 'profile' || category === 'preference' ? 'user' : 'agent');
          // Never allow group chats or read-only Bots to pollute cross-Bot global user memory
          if (scope === 'user' && (params.isGroup || params.allowUserWrite === false)) {
            scope = 'agent';
          }
          const ownerId = scope === 'user' ? params.userId : params.agentId;
          const saved = this.deps.memoryEngine.upsertItem({
            scope,
            ownerId,
            category,
            title: verdict.sanitizedTitle,
            content: verdict.sanitizedContent,
            tags: verdict.sanitizedTags ?? [],
            importance: Math.min(1.5, op.importance ?? 1.0),
            confidence: op.confidence ?? 0.85,
            // Never allow background extractors to auto-pin items
            pinned: false,
            source: params.source,
            sourceEntryIds: params.entryIds,
          });
          if (!saved || saved.status === 'rejected') continue;
          if (supersedeTarget) {
            if (supersedeTarget.pinned && supersedeTarget.source === 'manual') {
              added += 1;
            } else {
              const ok = this.deps.db.supersedeMemoryItem(supersedeTarget.id, saved.id, now);
              if (ok) {
                superseded += 1;
                if (supersedeTarget.scope === 'user') touchedUserScope = true;
                else touchedAgentScope = true;
                if (supersedeTarget.id !== saved.id) {
                  forgotten.push({
                    scope: supersedeTarget.scope,
                    itemId: supersedeTarget.id,
                    content: supersedeTarget.content,
                  });
                }
              } else {
                added += 1;
              }
            }
          } else {
            added += 1;
          }
          if (scope === 'user') touchedUserScope = true;
          else touchedAgentScope = true;
          const retainItem: ExternalMemoryRetainItem = {
            id: saved.id,
            content: saved.content,
            category: saved.category,
            ...(saved.title ? { title: saved.title } : {}),
            ...(saved.tags.length > 0 ? { tags: saved.tags } : {}),
          };
          if (scope === 'user') retainedUser.push(retainItem);
          else retainedAgent.push(retainItem);
        }
      }
    };

    const sqlite = (this.deps.db as { db?: { transaction?: (fn: () => void) => () => void } }).db;
    if (typeof sqlite?.transaction === 'function') {
      sqlite.transaction(runOps)();
    } else {
      runOps();
    }

    return {
      added,
      superseded,
      reinforced,
      archived,
      touchedAgentScope,
      touchedUserScope,
      retainedAgent,
      retainedUser,
      forgotten,
    };
  }

  private async retainExternalBestEffort(
    agentId: string,
    userId: string,
    retainedAgent: ExternalMemoryRetainItem[],
    retainedUser: ExternalMemoryRetainItem[],
    isGroup?: boolean,
  ): Promise<void> {
    if ((retainedAgent.length === 0 && retainedUser.length === 0) || !this.isDbOpen()) return;
    if (this.deps.memoryManager) {
      await Promise.allSettled([
        retainedAgent.length > 0
          ? this.deps.memoryManager.retainBestEffort({ agentId, userId, scope: 'agent', items: retainedAgent, isGroup })
          : Promise.resolve(),
        retainedUser.length > 0
          ? this.deps.memoryManager.retainBestEffort({ agentId, userId, scope: 'user', items: retainedUser, isGroup })
          : Promise.resolve(),
      ]);
      return;
    }
    const cfg = this.deps.db.getMemoryConfigPublic().externalProvider;
    if (cfg.provider === 'none' || cfg.mode !== 'recall_and_write') return;
    const adapter = createExternalMemoryProvider(cfg, this.deps.db.getExternalMemoryApiKey(), this.deps.fetchImpl);
    if (!adapter) return;
    await Promise.allSettled([
      retainedAgent.length > 0 ? adapter.retain({ userId, agentId, scope: 'agent', items: retainedAgent }) : Promise.resolve(),
      retainedUser.length > 0 ? adapter.retain({ userId, agentId, scope: 'user', items: retainedUser }) : Promise.resolve(),
    ]);
  }

  private async forgetExternalBestEffort(
    agentId: string,
    userId: string,
    forgotten: Array<{ scope: 'agent' | 'user'; itemId: string; content: string }>,
  ): Promise<void> {
    if (forgotten.length === 0 || !this.isDbOpen()) return;
    if (this.deps.memoryManager) {
      await Promise.allSettled(
        forgotten.map((item) =>
          this.deps.memoryManager!.propagateForget({
            agentId,
            userId,
            scope: item.scope,
            itemId: item.itemId,
            content: item.content,
          }),
        ),
      );
      return;
    }
    const cfg = this.deps.db.getMemoryConfigPublic().externalProvider;
    if (cfg.provider === 'none' || cfg.mode !== 'recall_and_write' || !cfg.forgetEnabled) return;
    const adapter = createExternalMemoryProvider(cfg, this.deps.db.getExternalMemoryApiKey(), this.deps.fetchImpl);
    if (!adapter?.forget) return;
    await Promise.allSettled(
      forgotten.map((item) =>
        adapter.forget!({
          userId,
          agentId,
          scope: item.scope,
          itemId: item.itemId,
          content: item.content,
        }),
      ),
    );
  }

  private async syncExternalBestEffort(
    agentId: string,
    userId: string,
    applied: {
      forgotten: Array<{ scope: 'agent' | 'user'; itemId: string; content: string }>;
      retainedAgent: ExternalMemoryRetainItem[];
      retainedUser: ExternalMemoryRetainItem[];
    },
    isGroup?: boolean,
  ): Promise<void> {
    if (!this.isDbOpen()) return;
    // Forget archived/superseded items before retaining replacements so deletes cannot race with writes.
    if (applied.forgotten.length > 0) {
      await this.forgetExternalBestEffort(agentId, userId, applied.forgotten);
    }
    if (!this.isDbOpen()) return;
    if (applied.retainedAgent.length > 0 || applied.retainedUser.length > 0) {
      await this.retainExternalBestEffort(agentId, userId, applied.retainedAgent, applied.retainedUser, isGroup);
    }
  }

  async extractIncrementalForAgent(
    agentId: string,
    opts: { force?: boolean; source?: 'auto_extract' | 'pre_compaction' | 'manual_extract'; topicEpoch?: number; signal?: AbortSignal } = {},
  ): Promise<MemoryExtractResult> {
    if (this.stopped || opts.signal?.aborted) {
      return { ok: false, added: 0, superseded: 0, reinforced: 0, archived: 0, skippedReason: this.stopped ? 'stopped' : 'aborted' };
    }
    if (this.inFlightExtract.has(agentId) || this.inFlightDream.has(agentId)) {
      return { ok: true, added: 0, superseded: 0, reinforced: 0, archived: 0, skippedReason: 'in_flight' };
    }
    if (!this.isDbOpen()) {
      return { ok: false, added: 0, superseded: 0, reinforced: 0, archived: 0, skippedReason: 'db_closed' };
    }
    const agent = this.deps.db.getAgentRecord(agentId);
    if (!agent) {
      this.pruneAgent(agentId);
      return { ok: false, added: 0, superseded: 0, reinforced: 0, archived: 0, skippedReason: 'agent_not_found' };
    }
    const cfg = this.deps.db.getMemoryConfigRaw();
    const policy = this.deps.db.getAgentMemoryPolicy(agentId);
    if (!opts.force && !policy.learnEnabled) {
      return { ok: true, added: 0, superseded: 0, reinforced: 0, archived: 0, skippedReason: 'disabled' };
    }

    const ac = new AbortController();
    const untrack = this.trackController(agentId, ac);
    let timedOut = false;
    const isExpectedAbort = () => Boolean(opts.signal?.aborted || (ac.signal.aborted && !timedOut));

    let promise: Promise<MemoryExtractResult> | undefined;
    const run = async (): Promise<MemoryExtractResult> => {
      try {
        const cursor = this.deps.db.getMemoryExtractionCursor(agentId);
        const delta = this.collectTranscriptDelta(agentId, cursor.lastExtractedSeq, opts.topicEpoch);
        if (delta.lines.length === 0 || delta.maxSeq <= cursor.lastExtractedSeq) {
          if (isExpectedAbort()) {
            return { ok: false, added: 0, superseded: 0, reinforced: 0, archived: 0, skippedReason: 'aborted' };
          }
          if (delta.maxSeq > cursor.lastExtractedSeq && this.isDbOpen() && this.deps.db.getAgentRecord(agentId)) {
            const nextSeq = Math.max(this.deps.db.getMemoryExtractionCursor(agentId).lastExtractedSeq, delta.maxSeq);
            this.deps.db.upsertMemoryExtractionCursor(agentId, { lastExtractedSeq: nextSeq });
          }
          return { ok: true, added: 0, superseded: 0, reinforced: 0, archived: 0, skippedReason: 'no_new_messages' };
        }

        const combinedText = delta.lines.join('\n');
        const hasExplicit = EXPLICIT_MEMORY_SIGNAL_RE.test(combinedText);
        if (!opts.force && delta.meaningfulChars < 24 && !hasExplicit) {
          if (isExpectedAbort()) {
            return { ok: false, added: 0, superseded: 0, reinforced: 0, archived: 0, skippedReason: 'aborted' };
          }
          if (this.isDbOpen() && this.deps.db.getAgentRecord(agentId)) {
            const nextSeq = Math.max(this.deps.db.getMemoryExtractionCursor(agentId).lastExtractedSeq, delta.maxSeq);
            this.deps.db.upsertMemoryExtractionCursor(agentId, { lastExtractedSeq: nextSeq });
            this.setBounded(this.turnsSinceExtract, agentId, 0);
          }
          return { ok: true, added: 0, superseded: 0, reinforced: 0, archived: 0, skippedReason: 'noise_gate' };
        }

        const vaultSecrets = this.deps.getVaultPlaintexts(agent.ownerUserId, agentId);
        const scrubbedTranscript = scrubSecrets(combinedText, vaultSecrets);
        const agentItems = this.deps.db.listMemoryItems({
          owners: [{ scope: 'agent', ownerId: agentId }],
          status: 'active',
          limit: 25,
        });
        const userItems = this.deps.db.listMemoryItems({
          owners: [{ scope: 'user', ownerId: agent.ownerUserId }],
          status: 'active',
          limit: 25,
        });
        const existingList = [...agentItems, ...userItems];
        const existingIds = new Set(existingList.map((i) => i.id));
        const existingSnapshot = new Map(existingList.map((i) => [i.id, i]));

        const formatExisting = (items: MemoryItemRow[]) =>
          items.length === 0
            ? '(none)'
            : items.map((i) => `- [${i.id}] (${i.scope}/${i.category}) ${truncateUtf16Safe(i.content, 200)}`).join('\n');

        const today = buildLocalDateString();
        const systemPrompt = [
          'You are RokBot\'s background long-term memory extractor (strict JSON only).',
          `Today\'s absolute date is ${today}. Convert relative dates like "tomorrow"/"yesterday"/"next week" into absolute YYYY-MM-DD.`,
          'Extract ONLY durable, reusable knowledge explicitly worth remembering across future sessions:',
          '- profile / preference (scope="user"): user identity, language, timezone, communication style, lasting habits.',
          '- feedback (scope="agent"): explicit user style corrections or approved workflows (NOT tool errors or platform limits).',
          '- project / fact / reference (scope="agent"): enduring architecture decisions, active deadlines, external system pointers.',
          'STRICTLY FORBIDDEN (never store):',
          '- Negative claims about RokBot capabilities, built-in tools (box_exec, box_browser, CUA, computer_act, voice, etc.), or "never call tool X".',
          '- Transient runtime/network errors (timeouts, HTTP 5xx/429, connection refused, sandbox glitches, permission-not-yet-granted).',
          '- API keys, passwords, tokens, ephemeral debugging logs, raw tool dumps, greetings, or unconfirmed guesses.',
          'Default to scope="agent" unless a fact clearly applies across ALL Bots for this user. Never set pinned=true.',
          'Resolve pronouns to concrete entities. Prefer SUPERSEDE over duplicating when a fact changes. Use REINFORCE when an existing memory is confirmed again.',
          'Respond ONLY with JSON: {"operations":[{"op":"ADD"|"SUPERSEDE"|"REINFORCE"|"ARCHIVE","targetId":"optional existing id","scope":"user"|"agent","category":"profile"|"preference"|"feedback"|"project"|"fact"|"reference","content":"concise single fact","importance":0.5..1.5,"confidence":0.5..1.0}]}',
          'If nothing durable should be saved, return {"operations":[]}.',
        ].join('\n');

        const userPrompt = [
          '## Existing active memories',
          formatExisting(existingList),
          '',
          '## New conversation excerpt to inspect',
          truncateUtf16Safe(scrubbedTranscript, 12_000),
        ].join('\n');

        let rawReply: string | null = null;
        if (!this.deps.isDemoLlmMode()) {
          const timeout = setTimeout(() => {
            timedOut = true;
            ac.abort(new Error('memory extraction timeout'));
          }, 30_000);
          timeout.unref?.();
          const onOuterAbort = () => ac.abort(opts.signal?.reason ?? new DOMException('memory extraction aborted', 'AbortError'));
          if (opts.signal) {
            if (opts.signal.aborted) onOuterAbort();
            else opts.signal.addEventListener('abort', onOuterAbort, { once: true });
          }
          try {
            rawReply = await this.deps.streamMemoryLlmFn({
              agentId,
              systemPrompt,
              userPrompt,
              signal: ac.signal,
              fallbackToChatModel: cfg.fallbackToChatModel,
            });
          } finally {
            clearTimeout(timeout);
            opts.signal?.removeEventListener('abort', onOuterAbort);
          }
        }

        if (this.stopped || isExpectedAbort() || ac.signal.aborted) {
          if (this.stopped || isExpectedAbort()) {
            return { ok: false, added: 0, superseded: 0, reinforced: 0, archived: 0, skippedReason: this.stopped ? 'stopped' : 'aborted' };
          }
          if (this.isDbOpen() && this.deps.db.getAgentRecord(agentId)) {
            this.deps.db.upsertMemoryExtractionCursor(agentId, { lastError: '[memory] TimeoutError' });
          }
          return { ok: false, added: 0, superseded: 0, reinforced: 0, archived: 0, skippedReason: '[memory] TimeoutError' };
        }

        if (!this.isDbOpen() || !this.deps.db.getAgentRecord(agentId)) {
          this.pruneAgent(agentId);
          return { ok: false, added: 0, superseded: 0, reinforced: 0, archived: 0, skippedReason: 'agent_not_found' };
        }

        if (rawReply === null) {
          // Memory v3: do NOT fall back to noisy regex extraction when the LLM route is unavailable.
          const nextSeq = Math.max(this.deps.db.getMemoryExtractionCursor(agentId).lastExtractedSeq, delta.maxSeq);
          this.deps.db.upsertMemoryExtractionCursor(agentId, {
            lastExtractedSeq: nextSeq,
            lastExtractedAtMs: Date.now(),
            lastError: null,
          });
          this.setBounded(this.turnsSinceExtract, agentId, 0);
          return { ok: true, added: 0, superseded: 0, reinforced: 0, archived: 0, skippedReason: 'llm_unavailable_fallback' };
        }

        const ops = parseOperationsJson(rawReply);
        const committed = await this.withUserScopeLock(agent.ownerUserId, () => {
          if (this.stopped || isExpectedAbort()) {
            return { kind: 'aborted' as const };
          }
          if (!this.isDbOpen() || !this.deps.db.getAgentRecord(agentId)) {
            return { kind: 'gone' as const };
          }
          const applied = this.applyOperations({
            ops,
            agentId,
            userId: agent.ownerUserId,
            source: opts.source ?? 'auto_extract',
            entryIds: delta.entryIds,
            vaultSecrets,
            existingIds,
            existingSnapshot,
            isGroup: Boolean(agent.isGroup),
            allowUserWrite: policy.sharedMemoryAccess === 'read_write',
            writeGuardEnabled: cfg.writeGuardEnabled,
          });

          const latestCursor = this.deps.db.getMemoryExtractionCursor(agentId);
          this.deps.db.upsertMemoryExtractionCursor(agentId, {
            lastExtractedSeq: Math.max(latestCursor.lastExtractedSeq, delta.maxSeq),
            lastExtractedAtMs: Date.now(),
            itemsSinceDream: latestCursor.itemsSinceDream + applied.added + applied.superseded,
            lastError: null,
          });
          this.setBounded(this.turnsSinceExtract, agentId, 0);

          if (applied.added + applied.superseded + applied.archived > 0) {
            // Keep active system prompts pinned. The next turn appends changes
            // to the memory runtime section, including removals.
            if (applied.touchedAgentScope) {
              this.deps.memoryEngine.materializeItemsToMarkdown('agent', agentId);
            }
            if (applied.touchedUserScope) {
              this.deps.memoryEngine.materializeItemsToMarkdown('user', agent.ownerUserId);
            }
          }
          return { kind: 'ok' as const, applied };
        });

        if (committed.kind === 'aborted') {
          return { ok: false, added: 0, superseded: 0, reinforced: 0, archived: 0, skippedReason: this.stopped ? 'stopped' : 'aborted' };
        }
        if (committed.kind === 'gone') {
          this.pruneAgent(agentId);
          return { ok: false, added: 0, superseded: 0, reinforced: 0, archived: 0, skippedReason: 'agent_not_found' };
        }

        const { applied } = committed;
        if (applied.added + applied.superseded + applied.reinforced + applied.archived > 0) {
          this.deps.bus.publish(
            'memory-updated',
            { agentId, userId: agent.ownerUserId, source: opts.source ?? 'auto_extract' },
            { ownerUserId: agent.ownerUserId, agentId },
          );
          void this.syncExternalBestEffort(agentId, agent.ownerUserId, applied, Boolean(agent.isGroup)).catch(() => {});
        }

        return {
          ok: true,
          added: applied.added,
          superseded: applied.superseded,
          reinforced: applied.reinforced,
          archived: applied.archived,
        };
      } catch (err) {
        if (isExpectedAbort() || isAbortError(err)) {
          return { ok: false, added: 0, superseded: 0, reinforced: 0, archived: 0, skippedReason: 'aborted' };
        }
        const msg = sanitizeMemoryWarning(err);
        console.warn(msg);
        if (this.isDbOpen() && this.deps.db.getAgentRecord(agentId)) {
          this.deps.db.upsertMemoryExtractionCursor(agentId, { lastError: msg });
        }
        return { ok: false, added: 0, superseded: 0, reinforced: 0, archived: 0, skippedReason: msg };
      } finally {
        untrack();
        if (promise !== undefined && this.inFlightExtract.get(agentId) === promise) {
          this.inFlightExtract.delete(agentId);
        }
      }
    };

    promise = run();
    this.inFlightExtract.set(agentId, promise);
    return promise;
  }

  async flushBeforeCompaction(agentId: string, opts?: { signal?: AbortSignal }): Promise<void> {
    if (this.stopped || opts?.signal?.aborted || !this.isDbOpen()) return;
    const cfg = this.deps.db.getMemoryConfigRaw();
    const policy = this.deps.db.getAgentMemoryPolicy(agentId);
    if (!policy.learnEnabled || !cfg.preCompactionFlush) return;
    const ac = new AbortController();
    const untrack = this.trackController(agentId, ac);
    const onExternalAbort = () => ac.abort(opts?.signal?.reason ?? new DOMException('Flush aborted', 'AbortError'));
    opts?.signal?.addEventListener('abort', onExternalAbort, { once: true });
    const t = setTimeout(() => ac.abort(new DOMException('Flush timed out', 'TimeoutError')), 15_000);
    t.unref?.();
    try {
      while (!this.stopped && !ac.signal.aborted) {
        const pending = this.inFlightExtract.get(agentId) ?? this.inFlightDream.get(agentId);
        if (!pending) break;
        const waited = await raceWithAbort(pending.then(() => undefined, () => undefined), ac.signal);
        if (waited.aborted) return;
      }
      if (this.stopped || ac.signal.aborted || !this.isDbOpen()) return;
      await raceWithAbort(
        this.extractIncrementalForAgent(agentId, { force: true, source: 'pre_compaction', signal: ac.signal }),
        ac.signal,
      );
    } catch {
      // Never block compaction on memory flush failures
    } finally {
      clearTimeout(t);
      untrack();
      opts?.signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  async flushArchivedTopic(
    agentId: string,
    archivedEpoch: number,
    opts?: { signal?: AbortSignal },
  ): Promise<MemoryExtractResult | void> {
    const pendingTimer = this.debounceTimers.get(agentId);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      this.debounceTimers.delete(agentId);
    }
    this.setBounded(this.turnsSinceExtract, agentId, 0);

    if (this.stopped || opts?.signal?.aborted || !this.isDbOpen()) return;
    const agent = this.deps.db.getAgentRecord(agentId);
    if (!agent) return;
    const cfg = this.deps.db.getMemoryConfigRaw();
    const policy = this.deps.db.getAgentMemoryPolicy(agentId);
    if (!policy.learnEnabled || (agent.isGroup && !cfg.extractFromGroupChat) || this.deps.isDemoLlmMode()) {
      return;
    }

    const ac = new AbortController();
    const untrack = this.trackController(agentId, ac);
    const onExternalAbort = () => ac.abort(opts?.signal?.reason ?? new DOMException('Topic archive flush aborted', 'AbortError'));
    opts?.signal?.addEventListener('abort', onExternalAbort, { once: true });
    const t = setTimeout(() => ac.abort(new DOMException('Topic archive flush timed out', 'TimeoutError')), 30_000);
    t.unref?.();
    try {
      while (!this.stopped && !ac.signal.aborted) {
        const pending = this.inFlightExtract.get(agentId) ?? this.inFlightDream.get(agentId);
        if (!pending) break;
        const waited = await raceWithAbort(pending.then(() => undefined, () => undefined), ac.signal);
        if (waited.aborted) return;
      }
      if (this.stopped || ac.signal.aborted || !this.isDbOpen()) return;
      const outcome = await raceWithAbort(
        this.extractIncrementalForAgent(agentId, {
          force: true,
          source: 'auto_extract',
          topicEpoch: archivedEpoch,
          signal: ac.signal,
        }),
        ac.signal,
      );
      return outcome.aborted ? undefined : outcome.value;
    } catch {
      // Never fail topic archiving on background memory flush errors
      return;
    } finally {
      clearTimeout(t);
      untrack();
      opts?.signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  async runDreamConsolidation(
    params: { agentId?: string; userId?: string; force?: boolean } = {},
  ): Promise<MemoryDreamResult> {
    if (this.stopped || !this.isDbOpen()) {
      return { ok: true, scannedAgents: 0, merged: 0, superseded: 0, archived: 0, skippedReason: this.stopped ? 'stopped' : 'db_closed' };
    }
    const cfg = this.deps.db.getMemoryConfigRaw();
    if (!params.force && !cfg.autoDreamEnabled) {
      return { ok: true, scannedAgents: 0, merged: 0, superseded: 0, archived: 0, skippedReason: 'disabled' };
    }

    const allAgents = this.deps.db
      .listAllAgentRecords(params.userId ? { ownerUserId: params.userId } : undefined)
      .filter((a) => !a.isGroup && (!params.agentId || a.id === params.agentId));

    const now = Date.now();
    let scannedAgents = 0;
    let totalMerged = 0;
    let totalSuperseded = 0;
    let totalArchived = 0;

    for (const agent of allAgents) {
      if (this.stopped || !this.isDbOpen()) break;
      if (this.inFlightDream.has(agent.id) || this.inFlightExtract.has(agent.id)) {
        if (!params.force) continue;
        while (!this.stopped && (this.inFlightDream.has(agent.id) || this.inFlightExtract.has(agent.id))) {
          const pending = this.inFlightDream.get(agent.id) ?? this.inFlightExtract.get(agent.id);
          if (!pending) break;
          await pending.catch(() => undefined);
        }
        if (this.stopped || !this.isDbOpen()) break;
        if (this.inFlightDream.has(agent.id) || this.inFlightExtract.has(agent.id)) continue;
      }
      if (!params.force) {
        const backoff = this.dreamBackoffByAgent.get(agent.id);
        if (backoff && now < backoff.nextRetryAtMs) continue;
      }
      const cursor = this.deps.db.getMemoryExtractionCursor(agent.id);
      const lastAct = this.lastActivityAt.get(agent.id) ?? agent.updatedAtMs ?? 0;
      const idleMinutes = (now - lastAct) / 60_000;
      const elapsedHours = (now - cursor.lastDreamAtMs) / 3_600_000;

      if (!params.force) {
        const idleOk = idleMinutes >= cfg.dreamIdleMinutes;
        const thresholdOk = elapsedHours >= cfg.dreamIntervalHours || cursor.itemsSinceDream >= cfg.dreamMinNewItems;
        if (!idleOk || !thresholdOk) continue;
      }

      const agentItems = this.deps.db.listMemoryItems({
        owners: [{ scope: 'agent', ownerId: agent.id }],
        status: 'active',
        limit: 80,
      });
      const userItems = this.deps.db.listMemoryItems({
        owners: [{ scope: 'user', ownerId: agent.ownerUserId }],
        status: 'active',
        limit: 60,
      });
      const combined = [...agentItems, ...userItems];
      if (combined.length < (params.force ? 2 : 4)) continue;

      scannedAgents += 1;
      const ac = new AbortController();
      const untrack = this.trackController(agent.id, ac);
      let timedOut = false;

      let dreamPromise!: Promise<void>;
      dreamPromise = (async () => {
        try {
          const existingIds = new Set(combined.map((i) => i.id));
          const existingSnapshot = new Map(combined.map((i) => [i.id, i]));
          const vaultSecrets = this.deps.getVaultPlaintexts(agent.ownerUserId, agent.id);
          const today = buildLocalDateString(now);
          const systemPrompt = [
            'You are RokBot\'s Auto Dream sleep-time memory consolidator (strict JSON only).',
            `Today is ${today}. Review existing active memories to:`,
            '1. Merge duplicate/redundant facts using SUPERSEDE (keep one crisp canonical line referencing the old targetId).',
            '2. Resolve contradictions by superseding the older conflicting fact.',
            '3. ARCHIVE stale, temporary, completed one-off notes, transient tool/network error notes, OR negative claims about RokBot capabilities (only explicitly pinned manual items are protected; stale feedback items SHOULD be archived).',
            '4. Normalize relative dates to absolute YYYY-MM-DD.',
            'Respond ONLY with JSON: {"operations":[{"op":"SUPERSEDE"|"ARCHIVE"|"REINFORCE","targetId":"existing id","scope":"user"|"agent","category":"profile"|"preference"|"feedback"|"project"|"fact"|"reference","content":"consolidated fact for SUPERSEDE","importance":0.5..1.5,"confidence":0.5..1.0}]}',
            'If memory is already clean, return {"operations":[]}.',
          ].join('\n');

          const userPrompt = combined
            .map((i) => `- [${i.id}] (${i.scope}/${i.category}, pinned=${i.pinned}, evidence=${i.evidenceCount}, source=${i.source}) ${truncateUtf16Safe(i.content, 240)}`)
            .join('\n');

          let rawReply: string | null = null;
          if (!this.deps.isDemoLlmMode()) {
            const timeout = setTimeout(() => {
              timedOut = true;
              ac.abort(new Error('dream consolidation timeout'));
            }, 30_000);
            timeout.unref?.();
            try {
              rawReply = await this.deps.streamMemoryLlmFn({
                agentId: agent.id,
                systemPrompt,
                userPrompt,
                signal: ac.signal,
                fallbackToChatModel: cfg.fallbackToChatModel,
              });
            } finally {
              clearTimeout(timeout);
            }
          }

          if (this.stopped || (ac.signal.aborted && !timedOut)) return;
          if (!this.isDbOpen() || !this.deps.db.getAgentRecord(agent.id)) {
            this.pruneAgent(agent.id);
            return;
          }

          let shouldPublish = false;
          let dreamApplied: {
            forgotten: Array<{ scope: 'agent' | 'user'; itemId: string; content: string }>;
            retainedAgent: ExternalMemoryRetainItem[];
            retainedUser: ExternalMemoryRetainItem[];
          } | null = null;
          const committed = await this.withUserScopeLock(agent.ownerUserId, () => {
            if (this.stopped || (ac.signal.aborted && !timedOut)) return false;
            if (!this.isDbOpen() || !this.deps.db.getAgentRecord(agent.id)) {
              this.pruneAgent(agent.id);
              return false;
            }
            if (rawReply) {
              const ops = parseOperationsJson(rawReply);
              const policy = this.deps.db.getAgentMemoryPolicy(agent.id);
              const applied = this.applyOperations({
                ops,
                agentId: agent.id,
                userId: agent.ownerUserId,
                source: 'dream_consolidation',
                entryIds: [],
                vaultSecrets,
                existingIds,
                existingSnapshot,
                isGroup: Boolean(agent.isGroup),
                allowUserWrite: policy.sharedMemoryAccess === 'read_write',
                writeGuardEnabled: cfg.writeGuardEnabled,
              });
              totalMerged += applied.added;
              totalSuperseded += applied.superseded;
              totalArchived += applied.archived;
              if (applied.added + applied.superseded + applied.archived > 0) {
                if (applied.touchedAgentScope) {
                  this.deps.memoryEngine.materializeItemsToMarkdown('agent', agent.id);
                }
                if (applied.touchedUserScope) {
                  this.deps.memoryEngine.materializeItemsToMarkdown('user', agent.ownerUserId);
                }
                dreamApplied = {
                  forgotten: applied.forgotten,
                  retainedAgent: applied.retainedAgent,
                  retainedUser: applied.retainedUser,
                };
                shouldPublish = true;
              }
            }

            this.dreamBackoffByAgent.delete(agent.id);
            this.deps.db.upsertMemoryExtractionCursor(agent.id, {
              lastDreamAtMs: Date.now(),
              itemsSinceDream: 0,
              lastError: null,
            });
            return true;
          });

          if (committed && shouldPublish) {
            this.deps.bus.publish(
              'memory-updated',
              { agentId: agent.id, userId: agent.ownerUserId, source: 'dream_consolidation' },
              { ownerUserId: agent.ownerUserId, agentId: agent.id },
            );
            if (dreamApplied) {
              void this.syncExternalBestEffort(agent.id, agent.ownerUserId, dreamApplied, Boolean(agent.isGroup)).catch(() => {});
            }
          }
        } catch (err) {
          if ((ac.signal.aborted && !timedOut) || isAbortError(err)) {
            return;
          }
          if (!this.isDbOpen() || !this.deps.db.getAgentRecord(agent.id)) {
            this.pruneAgent(agent.id);
            return;
          }
          const msg = sanitizeMemoryWarning(err);
          console.warn(msg);
          const prevFail = this.dreamBackoffByAgent.get(agent.id)?.failures ?? 0;
          const failures = Math.min(prevFail + 1, 6);
          const delayMs = Math.min(6 * 60 * 60_000, 10 * 60_000 * Math.pow(2, failures - 1));
          this.setBounded(this.dreamBackoffByAgent, agent.id, { failures, nextRetryAtMs: Date.now() + delayMs });
          this.deps.db.upsertMemoryExtractionCursor(agent.id, { lastError: msg });
        } finally {
          untrack();
          if (this.inFlightDream.get(agent.id) === dreamPromise) {
            this.inFlightDream.delete(agent.id);
          }
        }
      })();
      this.inFlightDream.set(agent.id, dreamPromise);
      await dreamPromise;
    }

    if (!this.stopped && !params.agentId && !params.userId) {
      const liveAgentIds = new Set(allAgents.map((a) => a.id));
      for (const trackedId of new Set([
        ...this.turnsSinceExtract.keys(),
        ...this.lastActivityAt.keys(),
        ...this.dreamBackoffByAgent.keys(),
      ])) {
        if (!liveAgentIds.has(trackedId) && !this.inFlightExtract.has(trackedId) && !this.inFlightDream.has(trackedId)) {
          this.pruneAgent(trackedId);
        }
      }
    }

    return {
      ok: true,
      scannedAgents,
      merged: totalMerged,
      superseded: totalSuperseded,
      archived: totalArchived,
    };
  }

  async recallWithExternalProvider(params: {
    scope?: 'agent' | 'user' | 'all';
    agentId: string;
    userId: string;
    query: string;
    limit?: number;
    includeArchived?: boolean;
    category?: MemoryCategory | string;
  }): Promise<{ localItems: HybridMemoryHit[]; externalItems: ExternalMemoryHit[] }> {
    const localItems = this.deps.memoryEngine.search(params);
    const policy = this.deps.db.getAgentMemoryPolicy(params.agentId);
    if (!policy.externalProviderEnabled) {
      return { localItems, externalItems: [] };
    }
    if (this.deps.memoryManager) {
      const extHits = await this.deps.memoryManager.recall({
        scope: policy.sharedMemoryAccess === 'disabled' ? 'agent' : params.scope ?? 'all',
        agentId: params.agentId,
        userId: params.userId,
        query: params.query,
        limit: Math.min(10, params.limit ?? 8),
      });
      const seen = new Set(localItems.map((i) => i.content.toLowerCase().trim()));
      const deduped = extHits.filter((h) => {
        const key = h.content.toLowerCase().trim();
        if (!key || seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      return { localItems, externalItems: deduped };
    }
    const extCfg = this.deps.db.getMemoryConfigPublic().externalProvider;
    if (!params.query.trim() || extCfg.provider === 'none') {
      return { localItems, externalItems: [] };
    }
    const adapter = createExternalMemoryProvider(extCfg, this.deps.db.getExternalMemoryApiKey(), this.deps.fetchImpl);
    if (!adapter) return { localItems, externalItems: [] };
    const extHits = await adapter.recall({
      userId: params.userId,
      agentId: params.agentId,
      scope: policy.sharedMemoryAccess === 'disabled' ? 'agent' : params.scope ?? 'all',
      query: params.query,
      limit: Math.min(10, params.limit ?? 8),
    });
    const cleanHits = sanitizeExternalMemoryHits(extHits, {
      enforceAntiPoisoning: this.deps.db.getMemoryConfigRaw().writeGuardEnabled,
    });
    const seen = new Set(localItems.map((i) => i.content.toLowerCase().trim()));
    const deduped = cleanHits.filter((h) => {
      const key = h.content.toLowerCase().trim();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return { localItems, externalItems: deduped };
  }
}

export class MemoryLifecycleScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly controller: MemoryExtractionController,
    private readonly memoryManager?: MemoryRuntimeManager,
  ) {}

  start(intervalMs = 5 * 60_000): void {
    if (this.timer) return;
    if (process.env.ROKBOT_MEMORY_SCHEDULER === '0') return;
    void this.memoryManager?.flushPendingForgets({ ignoreBackoff: true }).catch(() => {});
    this.timer = setInterval(() => {
      void this.controller.runDreamConsolidation().catch(() => {});
      void this.memoryManager?.flushPendingForgets().catch(() => {});
    }, intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

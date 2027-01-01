import path from 'node:path';
import type { ScenarioKey, TolerantTranscriptEntry } from '@rokbot/protocol';
import type { BoxManager } from '../box/client.js';
import type { AgentRecord, HostDatabase } from '../storage/db.js';
import { isInternalPeerEntry } from '../storage/db-helpers.js';
import { extractSendMessageRelayText, type TurnMarkerRow } from '../storage/repos/transcript.js';
import { uuid } from '../util/ids.js';
import {
  overflowSummaryMessage,
  prepareAutoCompactionPlan,
  resolveWarmPrefixArchiveCutIndex,
} from './compaction.js';
import { planContextImages } from './engine/image-context.js';
import type { VoiceSidecarState } from './voice-tools.js';
import { isSyntheticTimeAnchor, markSyntheticTimeAnchor, turnReminder, type SentPrefixState } from './context-planner.js';
import {
  appendDegradedToolSummary,
  CORE_ALWAYS_ON_TOOLS,
  formatDegradedHistoricalToolCall,
  estimateChatMessagesSize,
  formatCompactionSummaryForInjection,
  formatDeferredToolCatalog,
  formatGoalRuntimeSection,
  pairToolResults,
  partitionDeferredTools,
  WORKSPACE_ON_DEMAND,
  type DeferredPartitionOptions,
  type HistoricalToolResult,
  type PlanModeManager,
  type WorkingStateProjector,
} from './engine/index.js';
import { inferBotProactivePersona, resolveEffectiveProactiveCallEnabled, resolveEffectiveSessionCallEnabled } from './proactive.js';
import {
  buildAutomationTailReminder,
  formatAutomationRunIdentityHint,
  formatLocalDate,
  formatLocalTimestamp,
  formatRuntimeContextDeltaReminder,
  hasEmbeddedVolatileSection,
  splitCrossTaskPrompt,
  type PromptAssembler,
  type PromptRole,
  type RuntimeContextSection,
  type ExecutionPromptEnv,
} from './prompt-assembler.js';
import { RUNTIME_CONTEXT_SECTION_KEYS, systemPromptMessage } from './prompt/sections.js';
import { stripThinkTagBlocks } from './providers/think-tag-filter.js';
import { formatReplyToContext } from './reply-context.js';
import type { ChatMessage, ToolCall, ToolSpec } from './providers/types.js';
import type { ModelRouter } from './router.js';
import type { AutomationRunContext } from './scheduler/types.js';
import {
  formatCardAssistantPrompt,
  formatFormSubmissionPrompt,
  formatWidgetSelectionPrompt,
} from './widget-selection.js';
import { DEMO_ONLY_TOOL_NAMES, type ToolRunner } from './tools.js';
import { formatHistoricalToolStub } from './tool-results.js';
import { loadModelVisibleActiveTranscript } from './transcript-filter.js';
import type { TurnAttachments, RawAttachmentRef } from './turn-attachments.js';

const RUNTIME_SECTION_PRESENCE_MARKERS: ReadonlyArray<readonly [string, RegExp]> = [
  ['timezone', /^## Current date & time zone$/m],
  ['synced_attachments', /^## Turn attachments synced to Box$/m],
  ['memory', /^<durable-memory-data>$/m],
  ['automations', /^## Active routines & automations$/m],
  ['tasks', /^## Tracked tasks$/m],
  ['skills', /^## Available skills \(load full steps on demand with `load_skill`\)$/m],
  ['agent_directory', /^## Agent directory$/m],
  ['deferred_tools', /^## Additional tools \(\d+ on demand\)$/m],
  ['active_plan', /^## Active Plan Mode \(/m],
  ['active_goal', /^## Active Long-Horizon Goal \(/m],
  ['working_state', /^<working-state>$/m],
  ['external_memory', /^<external-memory-data\b/m],
];

function containsExactPromptSection(text: string, sectionContent: string): boolean {
  if (!text || !sectionContent) return false;
  if (text === sectionContent) return true;
  let idx = text.indexOf(sectionContent);
  while (idx !== -1) {
    const beforeOk = idx === 0 || text.slice(idx - 2, idx) === '\n\n';
    const end = idx + sectionContent.length;
    const afterOk = end === text.length || text.slice(end, end + 2) === '\n\n';
    if (beforeOk && afterOk) return true;
    idx = text.indexOf(sectionContent, idx + 1);
  }
  return false;
}

/** Reconstruct baseline runtime sections from the pinned system messages so
 * post-compaction snapshot reminders only re-emit sections that changed or were
 * removed relative to what is already pinned in `msgs[0]` / `pinnedVolatileReminder`. */
function extractBaselineRuntimeSections(
  pinnedSystemPrompt: string,
  pinnedVolatileReminder: string | null,
  currentSections: ReadonlyArray<RuntimeContextSection>,
): RuntimeContextSection[] {
  const baselinePrompts = pinnedVolatileReminder
    ? [pinnedSystemPrompt, pinnedVolatileReminder]
    : [pinnedSystemPrompt];
  const matchedKeys = new Set<string>();
  const baselineSections: RuntimeContextSection[] = [];
  for (const sec of currentSections) {
    if (baselinePrompts.some((prompt) => containsExactPromptSection(prompt, sec.content))) {
      baselineSections.push({ key: sec.key, content: sec.content });
      matchedKeys.add(sec.key);
    }
  }
  const currentKeys = new Set(currentSections.map((s) => s.key));
  for (const [key, marker] of RUNTIME_SECTION_PRESENCE_MARKERS) {
    if (matchedKeys.has(key) || currentKeys.has(key)) continue;
    if (baselinePrompts.some((prompt) => marker.test(prompt))) {
      baselineSections.push({ key, content: '' });
    }
  }
  return baselineSections;
}

export function computeActiveTranscriptWindow(
  contextWindowTokens?: number,
  opts?: { voiceCallMode?: boolean },
): { limit: number; windowStride: number } {
  if (opts?.voiceCallMode) {
    return { limit: 200, windowStride: 64 };
  }
  const win =
    typeof contextWindowTokens === 'number' && Number.isFinite(contextWindowTokens) && contextWindowTokens > 0
      ? contextWindowTokens
      : 128_000;
  if (win >= 256_000) return { limit: 1200, windowStride: 320 };
  if (win >= 128_000) return { limit: 600, windowStride: 160 };
  return { limit: 300, windowStride: 80 };
}

export function loadActiveTranscriptWindow(
  db: HostDatabase,
  conversationAgentId: string,
  contextWindowTokens: number | undefined,
  opts?: { voiceCallMode?: boolean; maxUserSeq?: number; reorderMidTurn?: boolean },
): { entries: TolerantTranscriptEntry[]; windowStepped: boolean; latestCmp: ReturnType<HostDatabase['getLatestActiveCompaction']> } {
  const latestCmp = db.getLatestActiveCompaction?.(conversationAgentId) ?? null;
  const afterSeq = latestCmp ? (latestCmp.compactedThroughSeq ?? latestCmp.seq) : 0;
  const transcriptWin = computeActiveTranscriptWindow(contextWindowTokens, {
    voiceCallMode: opts?.voiceCallMode,
  });
  let windowStepped = false;
  const rawEntries = loadModelVisibleActiveTranscript(
    db,
    conversationAgentId,
    afterSeq,
    transcriptWin.limit,
    {
      windowStride: transcriptWin.windowStride,
      excludeTurnMarkers: true,
      onWindowStepped: () => { windowStepped = true; },
    },
  );
  const baseEntries = (() => {
    if (opts?.reorderMidTurn === false) return rawEntries;
    const firstSeq = rawEntries[0]?.seq;
    const markers =
      typeof firstSeq === 'number' && typeof db.getTurnMarkersInRange === 'function'
        ? db.getTurnMarkersInRange(conversationAgentId, firstSeq, Number.MAX_SAFE_INTEGER)
        : [];
    return reorderUnsteeredMidTurnEntries(rawEntries, markers);
  })();
  const maxUserSeq = opts?.maxUserSeq;
  if (typeof maxUserSeq !== 'number' || maxUserSeq <= 0) {
    return { entries: baseEntries, windowStepped, latestCmp };
  }
  const excludedUserIds = new Set<string>();
  for (const e of baseEntries) {
    if (typeof e.seq !== 'number' || e.seq <= maxUserSeq) continue;
    if (e.kind === 'message' && !isInternalPeerEntry(e)) {
      const msg = e as { role?: string; fromAgent?: unknown };
      if ((msg.role === 'user' || msg.fromAgent) && e.id) excludedUserIds.add(e.id);
    }
  }
  const entries = baseEntries.filter((e) => {
    if (typeof e.seq === 'number' && e.seq > maxUserSeq) {
      if (e.kind === 'user-attachment') return false;
      if (e.kind === 'message' && !isInternalPeerEntry(e)) {
        const msg = e as { role?: string; fromAgent?: unknown };
        if (msg.role === 'user' || msg.fromAgent) return false;
      }
    }
    if (e.kind === 'runtime-context') {
      const anchor = (e as { anchorEntryId?: unknown }).anchorEntryId;
      if (typeof anchor === 'string' && excludedUserIds.has(anchor)) return false;
    }
    if (e.kind === 'send-message' && typeof e.id === 'string' && (e.id.startsWith('status-') || e.id.startsWith('side-'))) {
      const targetId =
        (typeof (e as { interjectionTargetId?: unknown }).interjectionTargetId === 'string' &&
          (e as { interjectionTargetId: string }).interjectionTargetId) ||
        (typeof (e as { replyTo?: unknown }).replyTo === 'string' && (e as { replyTo: string }).replyTo) ||
        '';
      if (targetId && excludedUserIds.has(targetId)) return false;
    }
    return true;
  });
  return { entries, windowStepped, latestCmp };
}

function stripEphemeralReasoningForPrefixCache(messages: ChatMessage[]): ChatMessage[] {
  return messages.map((msg) => {
    if (msg.role !== 'assistant') return msg;
    // Preserve signed/encrypted/redacted thinking blocks when the wire prefix preserves them.
    const signedBlocks = msg.thinkingBlocks?.filter((tb) => Boolean(tb.signature || tb.redactedData));
    const keptBlocks = signedBlocks && signedBlocks.length > 0 ? signedBlocks : undefined;
    if (
      msg.reasoning === undefined &&
      msg.reasoningOrigin === undefined &&
      (keptBlocks?.length ?? 0) === (msg.thinkingBlocks?.length ?? 0)
    ) {
      return msg;
    }
    return {
      role: 'assistant',
      content: msg.content,
      ...(msg.toolCalls ? { toolCalls: msg.toolCalls } : {}),
      ...(keptBlocks ? { thinkingBlocks: keptBlocks } : {}),
    };
  });
}

export type ResolvePromptBoxEnv = (
  agentId: string, userId: string, permittedTools: readonly ToolSpec[],
) => ExecutionPromptEnv;

interface ChatHistoryDeps {
  db: HostDatabase;
  router: ModelRouter;
  boxManager: BoxManager;
  prompts: PromptAssembler;
  tools: ToolRunner;
  planMode: PlanModeManager;
  workingState: WorkingStateProjector;
  getSentPrefixState: (key: string) => SentPrefixState | null;
  resolvePromptBoxEnv: ResolvePromptBoxEnv;
  turnAttachments: TurnAttachments;
}

const MAX_HYDRATED_DEFERRED_TOOLS = 32;

export function isSyntheticTimeAnchorMessage(msg: ChatMessage): boolean {
  return isSyntheticTimeAnchor(msg);
}

function createSyntheticTimeAnchor(content: string): ChatMessage {
  return markSyntheticTimeAnchor({ role: 'user', content });
}

/** Project transcript entries and runtime sections into a prompt. The context planner alone chooses the sent prefix. */
/**
 * Re-anchor mid-turn user admissions (and their paired attachments/status/sidecar replies)
 * that were NOT steered into an enclosing turn so they appear cleanly after that turn completes.
 * Preserves exact chronological order for normal turns and steered messages.
 */
export function reorderUnsteeredMidTurnEntries(
  entries: readonly TolerantTranscriptEntry[],
  markers: readonly TurnMarkerRow[],
): TolerantTranscriptEntry[] {
  if (entries.length < 2 || markers.length === 0) return entries as TolerantTranscriptEntry[];

  type TurnSpan = {
    requestId: string;
    startSeq: number;
    endSeq: number;
    closed: boolean;
    tracked: boolean;
    steeredIds: Set<string>;
  };

  const turnByReq = new Map<string, TurnSpan>();
  for (const m of markers) {
    if (!m.requestId) continue;
    let span = turnByReq.get(m.requestId);
    const hasTargetUserSeq = typeof m.targetUserSeq === 'number' && m.targetUserSeq > 0;
    const fencedStart = hasTargetUserSeq
      ? m.kind === 'turn-started'
        ? Math.min(m.seq, m.targetUserSeq!)
        : m.targetUserSeq!
      : m.kind === 'turn-started'
        ? m.seq
        : Infinity;
    if (!span) {
      span = {
        requestId: m.requestId,
        startSeq: fencedStart,
        endSeq: m.seq,
        closed: m.kind === 'turn-ended',
        tracked: false,
        steeredIds: new Set(),
      };
      turnByReq.set(m.requestId, span);
    } else if (m.kind === 'turn-started') {
      span.startSeq = Math.min(span.startSeq, fencedStart);
    } else {
      if (hasTargetUserSeq) {
        span.startSeq = Math.min(span.startSeq, m.targetUserSeq!);
      }
      span.endSeq = Math.max(span.endSeq, m.seq);
      span.closed = true;
    }
    if (Array.isArray(m.steeredEntryIds)) {
      span.tracked = true;
      for (const id of m.steeredEntryIds) span.steeredIds.add(id);
    }
  }

  for (const e of entries) {
    const reqId = (e as { requestId?: unknown }).requestId;
    const seq = e.seq;
    if (typeof reqId === 'string' && reqId && typeof seq === 'number') {
      const span = turnByReq.get(reqId);
      // Treat turn-ended as a hard boundary so delayed approval results reusing requestId cannot extend an already-closed span.
      if (span && !span.closed) span.endSeq = Math.max(span.endSeq, seq);
    }
  }

  const trackedTurns = [...turnByReq.values()].filter(
    (t) => t.tracked && Number.isFinite(t.startSeq) && Number.isFinite(t.endSeq) && t.endSeq > t.startSeq,
  );
  if (trackedTurns.length === 0) return entries as TolerantTranscriptEntry[];

  const attachedToUserId = new Map<string, number[]>();
  const claimed = new Set<number>();
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    if (e.kind === 'runtime-context') {
      const anchor = (e as { anchorEntryId?: unknown }).anchorEntryId;
      if (typeof anchor === 'string' && anchor) {
        const list = attachedToUserId.get(anchor) ?? [];
        list.push(i);
        attachedToUserId.set(anchor, list);
      }
    } else if (
      e.kind === 'send-message' &&
      typeof e.id === 'string' &&
      (e.id.startsWith('status-') || e.id.startsWith('side-'))
    ) {
      const targetId =
        (typeof (e as { interjectionTargetId?: unknown }).interjectionTargetId === 'string' &&
          (e as { interjectionTargetId: string }).interjectionTargetId) ||
        (typeof (e as { replyTo?: unknown }).replyTo === 'string' && (e as { replyTo: string }).replyTo) ||
        '';
      if (targetId) {
        const list = attachedToUserId.get(targetId) ?? [];
        list.push(i);
        attachedToUserId.set(targetId, list);
      }
    }
  }

  type UserUnit = { indices: number[]; firstSeq: number; userEntryId?: string };
  const units: UserUnit[] = [];
  for (let i = 0; i < entries.length; i++) {
    if (claimed.has(i)) continue;
    const e = entries[i]!;
    if (isInternalPeerEntry(e)) continue;
    if (e.kind === 'user-attachment') {
      const firstAtt = e as { batchId?: string; clientNonce?: string; seq?: number };
      if (typeof firstAtt.seq !== 'number') continue;
      const unitIndices: number[] = [i];
      claimed.add(i);
      let batchId = firstAtt.batchId;
      let clientNonce = firstAtt.clientNonce;
      let userEntryId: string | undefined;
      for (let j = i + 1; j < entries.length; j++) {
        const next = entries[j]!;
        if (next.kind === 'user-attachment') {
          const att = next as { batchId?: string; clientNonce?: string };
          const same =
            (!batchId || !att.batchId || batchId === att.batchId) &&
            (!clientNonce || !att.clientNonce || clientNonce === att.clientNonce);
          if (!same) break;
          batchId ??= att.batchId;
          clientNonce ??= att.clientNonce;
          unitIndices.push(j);
          claimed.add(j);
          continue;
        }
        if (next.kind === 'message' && !isInternalPeerEntry(next)) {
          const msg = next as { role?: string; fromAgent?: unknown; batchId?: string; clientNonce?: string };
          if (msg.role === 'user' || msg.fromAgent) {
            const same =
              (!batchId || !msg.batchId || batchId === msg.batchId) &&
              (!clientNonce || !msg.clientNonce || clientNonce === msg.clientNonce);
            if (same) {
              unitIndices.push(j);
              claimed.add(j);
              if (next.id) userEntryId = next.id;
            }
          }
        }
        break;
      }
      if (userEntryId) {
        for (const extraIdx of attachedToUserId.get(userEntryId) ?? []) {
          if (!claimed.has(extraIdx)) {
            unitIndices.push(extraIdx);
            claimed.add(extraIdx);
          }
        }
      }
      units.push({ indices: unitIndices, firstSeq: firstAtt.seq, userEntryId });
      continue;
    }
    if (e.kind === 'message') {
      const msg = e as { role?: string; fromAgent?: unknown; seq?: number };
      if ((msg.role === 'user' || msg.fromAgent) && typeof msg.seq === 'number') {
        const unitIndices: number[] = [i];
        claimed.add(i);
        const userEntryId = e.id;
        if (userEntryId) {
          for (const extraIdx of attachedToUserId.get(userEntryId) ?? []) {
            if (!claimed.has(extraIdx)) {
              unitIndices.push(extraIdx);
              claimed.add(extraIdx);
            }
          }
        }
        units.push({ indices: unitIndices, firstSeq: msg.seq, userEntryId });
      }
    }
  }

  const moved = new Set<number>();
  const deferredByTargetSeq = new Map<number, TolerantTranscriptEntry[]>();
  for (const unit of units) {
    let targetEndSeq: number | null = null;
    for (const span of trackedTurns) {
      if (
        span.startSeq < unit.firstSeq &&
        unit.firstSeq < span.endSeq &&
        (!unit.userEntryId || !span.steeredIds.has(unit.userEntryId))
      ) {
        if (targetEndSeq === null || span.endSeq > targetEndSeq) {
          targetEndSeq = span.endSeq;
        }
      }
    }
    if (targetEndSeq === null) continue;
    const sortedIndices = [...unit.indices].sort((a, b) => a - b);
    for (const idx of sortedIndices) moved.add(idx);
    const bucket = deferredByTargetSeq.get(targetEndSeq) ?? [];
    for (const idx of sortedIndices) bucket.push(entries[idx]!);
    deferredByTargetSeq.set(targetEndSeq, bucket);
  }

  if (moved.size === 0) return entries as TolerantTranscriptEntry[];

  const unmovedIndices: number[] = [];
  for (let i = 0; i < entries.length; i++) {
    if (!moved.has(i)) unmovedIndices.push(i);
  }
  const sortedTargets = [...deferredByTargetSeq.keys()].sort((a, b) => a - b);
  let targetCursor = 0;
  const result: TolerantTranscriptEntry[] = [];
  for (let ui = 0; ui < unmovedIndices.length; ui++) {
    const idx = unmovedIndices[ui]!;
    result.push(entries[idx]!);
    const nextUnmovedSeq =
      ui + 1 < unmovedIndices.length && typeof entries[unmovedIndices[ui + 1]!]!.seq === 'number'
        ? entries[unmovedIndices[ui + 1]!]!.seq!
        : Infinity;
    while (targetCursor < sortedTargets.length && sortedTargets[targetCursor]! < nextUnmovedSeq) {
      const bucket = deferredByTargetSeq.get(sortedTargets[targetCursor]!);
      if (bucket) result.push(...bucket);
      targetCursor++;
    }
  }
  while (targetCursor < sortedTargets.length) {
    const bucket = deferredByTargetSeq.get(sortedTargets[targetCursor]!);
    if (bucket) result.push(...bucket);
    targetCursor++;
  }
  return result;
}

const pendingDeferredToolCommits = new WeakMap<object, () => void>();

/** Stage deferred-tool activation commit until turn exclusion is finalized. */
export function registerPendingDeferredToolCommit(turnOutcomeKey: object, commit: () => void): void {
  pendingDeferredToolCommits.set(turnOutcomeKey, commit);
}

/** Commit staged deferred-tool activations only when the turn is NOT excluded from context. */
export function settlePendingDeferredToolCommit(turnOutcomeKey: object, exclude: boolean): void {
  const commit = pendingDeferredToolCommits.get(turnOutcomeKey);
  if (!commit) return;
  pendingDeferredToolCommits.delete(turnOutcomeKey);
  if (!exclude) commit();
}

const VOLATILE_TAIL_SECTION_ORDER = [
  'remote_box',
  'timezone',
  'synced_attachments',
  'agent_directory',
  'current_session',
] as const;

function reconstructVolatileTailFromBaseline(
  volatileSections: ReadonlyArray<{ key: string; content: string }>,
  initialRuntimeSectionsJson: string | null | undefined,
  lastRuntimeSectionsJson?: string,
  opts?: { boxMode?: string },
): string | null {
  const sectionsJson =
    initialRuntimeSectionsJson && initialRuntimeSectionsJson.trim().length > 0
      ? initialRuntimeSectionsJson
      : lastRuntimeSectionsJson;
  if (!sectionsJson) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(sectionsJson);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;

  const baselineRuntimeByKey = new Map<string, string>();
  for (const item of parsed) {
    if (item && typeof item === 'object') {
      const rec = item as { key?: unknown; content?: unknown };
      if (typeof rec.key === 'string' && typeof rec.content === 'string' && rec.content.trim()) {
        baselineRuntimeByKey.set(rec.key, rec.content);
      }
    }
  }

  const partsByKey = new Map<string, string>();
  const extraStaticKeys: string[] = [];
  for (const sec of volatileSections) {
    if (!RUNTIME_CONTEXT_SECTION_KEYS.has(sec.key)) {
      partsByKey.set(sec.key, sec.content);
      if (!(VOLATILE_TAIL_SECTION_ORDER as readonly string[]).includes(sec.key)) {
        extraStaticKeys.push(sec.key);
      }
    }
  }
  for (const key of VOLATILE_TAIL_SECTION_ORDER) {
    if (key === 'remote_box' && opts?.boxMode === 'none') continue;
    if (RUNTIME_CONTEXT_SECTION_KEYS.has(key)) {
      const saved = baselineRuntimeByKey.get(key);
      if (saved) partsByKey.set(key, saved);
    }
  }

  const orderedParts: string[] = [];
  for (const key of [...VOLATILE_TAIL_SECTION_ORDER, ...extraStaticKeys]) {
    const content = partsByKey.get(key);
    if (content) orderedParts.push(content);
  }
  return orderedParts.length > 0 ? orderedParts.join('\n\n') : null;
}

export class ChatHistory {
  // A plan/goal can expose a schema before ToolSearch. Record its position
  // until that mode ends, unless an explicit lookup pins it for the session.
  private readonly activatedDeferredTools = new Map<string, Map<string, 'explicit' | 'automatic'>>();
  private readonly hydratedActivatedTools = new Set<string>();
  private readonly pinnedRuntimeTails = new Map<string, string | null>();

  constructor(private readonly deps: ChatHistoryDeps) {}

  private activatedToolsKey(convId: string, speakerId?: string): string {
    return speakerId && speakerId !== convId ? `${convId}:${speakerId}` : convId;
  }

  clearActivatedTools(agentId: string): void {
    const prefix = `${agentId}:`;
    for (const key of this.activatedDeferredTools.keys()) {
      if (key === agentId || key.startsWith(prefix)) this.activatedDeferredTools.delete(key);
    }
    for (const key of this.hydratedActivatedTools.keys()) {
      if (key === agentId || key.startsWith(prefix)) this.hydratedActivatedTools.delete(key);
    }
    for (const key of this.pinnedRuntimeTails.keys()) {
      if (key === agentId || key.startsWith(prefix)) this.pinnedRuntimeTails.delete(key);
    }
  }

  private hydrateActivatedDeferredTools(
    convId: string,
    speakerId?: string,
    preloadedEntries?: readonly TolerantTranscriptEntry[],
  ): void {
    const scopedSpeakerId = speakerId && speakerId !== convId ? speakerId : undefined;
    const key = this.activatedToolsKey(convId, scopedSpeakerId);
    if (this.hydratedActivatedTools.has(key)) return;
    this.hydratedActivatedTools.add(key);
    if (!this.deps.db.db?.open) return;
    try {
      const entries =
        preloadedEntries ??
        (() => {
          const latestCmp = this.deps.db.getLatestActiveCompaction(convId);
          const afterSeq = latestCmp ? (latestCmp.compactedThroughSeq ?? latestCmp.seq) : 0;
          return loadModelVisibleActiveTranscript(this.deps.db, convId, afterSeq, 1200, {
            excludeTurnMarkers: true,
          });
        })();
      const isGroup = Boolean(scopedSpeakerId || this.deps.db.getAgentRecord(convId)?.isGroup);
      const seen = new Map<string, { firstIdx: number; lastIdx: number }>();
      const record = (rawName: string, idx: number) => {
        const name = rawName.trim();
        if (!name || (CORE_ALWAYS_ON_TOOLS.has(name) && !WORKSPACE_ON_DEMAND.has(name))) return;
        const prev = seen.get(name);
        if (prev) {
          prev.lastIdx = idx;
        } else {
          seen.set(name, { firstIdx: idx, lastIdx: idx });
        }
      };
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]!;
        if (isGroup && (entry.kind === 'tool-call' || entry.kind === 'tool-result')) {
          if (!scopedSpeakerId || entry.groupSpeakerId !== scopedSpeakerId) continue;
        }
        if (entry.kind === 'tool-result' && !entry.isError) {
          const out = (entry as { output?: unknown }).output;
          if (out && typeof out === 'object' && Array.isArray((out as { activated?: unknown }).activated)) {
            for (const item of (out as { activated: unknown[] }).activated) {
              if (typeof item === 'string') record(item, i);
            }
          }
        } else if (entry.kind === 'tool-call') {
          const name = typeof (entry as { name?: unknown }).name === 'string'
            ? (entry as { name: string }).name.trim()
            : '';
          if (name === 'ManagePlan' || name === 'ManageGoal') continue;
          record(name, i);
        }
      }
      if (seen.size === 0) return;
      const kept = [...seen.entries()]
        .sort((a, b) => b[1].lastIdx - a[1].lastIdx)
        .slice(0, MAX_HYDRATED_DEFERRED_TOOLS)
        .sort((a, b) => a[1].firstIdx - b[1].firstIdx);
      const merged = new Map<string, 'explicit' | 'automatic'>();
      for (const [name] of kept) {
        merged.set(name, 'explicit');
      }
      const existing = this.activatedDeferredTools.get(key);
      if (existing) {
        for (const [name, mode] of existing) {
          merged.set(name, mode);
        }
      }
      this.activatedDeferredTools.set(key, merged);
    } catch {
      // non-fatal during shutdown/tests with closed DB
    }
  }

  activateDeferredTools(convId: string, names: string[], speakerId?: string): void {
    const key = this.activatedToolsKey(convId, speakerId);
    const active = this.activatedDeferredTools.get(key) ?? new Map<string, 'explicit' | 'automatic'>();
    for (const name of names) {
      if (name) active.set(name, 'explicit');
    }
    this.activatedDeferredTools.set(key, active);
  }

  isCompanionOrConciseBot(speaker: AgentRecord): boolean {
    const persona = inferBotProactivePersona({
      name: speaker.name,
      title: speaker.title,
      description: speaker.description,
      instructions: speaker.instructions,
    });
    return persona.archetype === 'companion' || persona.archetype === 'concise';
  }

  private hasActiveEngineeringState(convId: string): boolean {
    const plan = this.deps.planMode.get(convId);
    if (plan.status !== 'inactive') return true;
    const goal = this.deps.db.getAgentGoal(convId);
    if (goal && (goal.status === 'active' || goal.status === 'paused')) return true;
    return false;
  }

  getEffectiveActivatedTools(
    convId: string,
    speakerId?: string,
    opts?: { includeBgControls?: boolean },
  ): Set<string> {
    const key = this.activatedToolsKey(convId, speakerId);
    this.hydrateActivatedDeferredTools(convId, speakerId);
    const planActive = this.deps.planMode.get(convId).status !== 'inactive';
    const goal = this.deps.db.getAgentGoal(convId);
    const goalActive = goal?.status === 'active' || goal?.status === 'paused';
    const checkBg = !speakerId && opts?.includeBgControls !== false;
    const hasRunningWorkers = checkBg && (this.deps.db.getLiveWorkersForAgent?.(convId)?.length ?? 0) > 0;
    const hasRunningBgJobs =
      checkBg &&
      (this.deps.db.getLiveBackgroundJobsForAgent?.(convId)?.some((j) => j.status === 'running') ?? false);
    let active = this.activatedDeferredTools.get(key);
    if (!active) {
      if (!planActive && !goalActive && !hasRunningWorkers && !hasRunningBgJobs) return new Set();
      active = new Map();
      this.activatedDeferredTools.set(key, active);
    }
    const sync = (name: string, enabled: boolean) => {
      if (active.get(name) === 'explicit') return;
      if (enabled) active.set(name, 'automatic');
      else active.delete(name);
    };
    const activateSticky = (name: string, enabled: boolean) => {
      if (!enabled) return;
      if (active.get(name) === 'explicit') return;
      active.set(name, 'automatic');
    };
    sync('ManagePlan', planActive);
    sync('ManageGoal', goalActive);
    if (checkBg) {
      activateSticky('CheckWorkerStatus', hasRunningWorkers);
      activateSticky('MessageWorker', hasRunningWorkers);
      activateSticky('CancelWorker', hasRunningWorkers);
      activateSticky('StopBackgroundJob', hasRunningBgJobs);
    }
    return new Set(active.keys());
  }

  getDeferredPartitionOptions(
    convId: string,
    speaker: AgentRecord,
    voiceCallMode?: boolean,
    userId = speaker.ownerUserId,
  ): DeferredPartitionOptions {
    const boxAgentId = speaker.id !== convId && Boolean(this.deps.db.getAgentRecord(convId)?.isGroup) ? speaker.id : convId;
    const boxMode = this.deps.boxManager.resolveBoxForAgent(boxAgentId).mode;
    const hideHeavyTools =
      boxMode === 'none' &&
      this.isCompanionOrConciseBot(speaker) &&
      !this.hasActiveEngineeringState(convId);
    return {
      enabled: !voiceCallMode && process.env.ROKBOT_DEFERRED_TOOLS !== '0',
      hideHeavyTools,
      managedShell: boxMode === 'host',
      isGroup: speaker.isGroup || speaker.id !== convId,
      // Mounted memory remains directly readable even with automatic learning off.
      memoryEnabled: process.env.ROKBOT_HOST_MEMORY_MOUNTS === '1' || this.deps.db.isAgentMemoryLearnEnabled(speaker.id),
    };
  }

  buildExtraRuntimeSections(
    convId: string,
    deferredCatalog: ReadonlyArray<{ name: string; summary: string }> = [],
    opts?: { voiceCallMode?: boolean; speaker?: AgentRecord; externalMemorySection?: string | null },
  ): Array<{ key: string; content: string }> {
    if (opts?.voiceCallMode) return [];
    const out: Array<{ key: string; content: string }> = [];
    if (deferredCatalog.length > 0) {
      const text = formatDeferredToolCatalog(deferredCatalog);
      if (text) out.push({ key: 'deferred_tools', content: text });
    }
    const planText = this.deps.planMode.formatRuntimeSection(convId);
    if (planText) out.push({ key: 'active_plan', content: planText });
    const goalText = formatGoalRuntimeSection(this.deps.db.getAgentGoal(convId));
    if (goalText) out.push({ key: 'active_goal', content: goalText });
    const speakerId = opts?.speaker && opts.speaker.id !== convId ? opts.speaker.id : undefined;
    const wsText = this.deps.workingState.formatForPrompt(convId, {
      force: this.hasActiveEngineeringState(convId) || Boolean(this.deps.db.getLatestActiveCompaction(convId)),
      maxAgeMs: 24 * 60 * 60_000,
      ...(speakerId ? { speakerId } : {}),
    });
    if (wsText) out.push({ key: 'working_state', content: wsText });
    if (opts?.externalMemorySection && opts.externalMemorySection.trim()) {
      out.push({ key: 'external_memory', content: opts.externalMemorySection.trim() });
    }
    return out;
  }

  private persistRuntimeContextEntry(
    conversationAgentId: string,
    slice: TolerantTranscriptEntry[],
    params: {
      baselineKey: string;
      staticDigest: string;
      isGroup: boolean;
      digest: string;
      content: string;
      allowAnchor: boolean;
      turnContinuation?: boolean;
      readOnly?: boolean;
    },
  ): { anchorEntryId?: string; coalesced: boolean } {
    let anchorEntryId: string | undefined;
    let existingDeltaIdx = -1;
    if (params.allowAnchor) {
      for (let k = slice.length - 1; k >= 0; k--) {
        const cand = slice[k]!;
        if (
          cand.kind === 'message' &&
          !isInternalPeerEntry(cand) &&
          ((cand as { role?: string }).role === 'user' || Boolean((cand as { fromAgent?: unknown }).fromAgent)) &&
          cand.id
        ) {
          anchorEntryId = cand.id;
          break;
        }
        if (cand.kind === 'send-message' || cand.kind === 'tool-result') break;
      }
      if (anchorEntryId) {
        for (let k = slice.length - 1; k >= 0; k--) {
          const cand = slice[k]!;
          if (cand.kind === 'send-message' || cand.kind === 'tool-result') break;
          if (
            cand.kind === 'runtime-context' &&
            (cand as { anchorEntryId?: string }).anchorEntryId === anchorEntryId &&
            cand.id &&
            !cand.id.startsWith('lane-')
          ) {
            existingDeltaIdx = k;
            break;
          }
        }
      }
    }
    const dbOpen = !this.deps.db.db || this.deps.db.db.open;
    if (existingDeltaIdx >= 0) {
      const existingEntry = slice[existingDeltaIdx]!;
      const coalescedEntry = {
        ...existingEntry,
        digest: params.digest,
        content: params.content,
        ...(params.turnContinuation ? { turnContinuation: true } : {}),
        timestampMs: Date.now(),
      } as unknown as TolerantTranscriptEntry;
      if (!params.readOnly && dbOpen && typeof this.deps.db.updateTranscriptEntry === 'function') {
        try {
          this.deps.db.updateTranscriptEntry(conversationAgentId, coalescedEntry);
        } catch {
          // non-fatal in mocked/read-only DB tests
        }
      }
      slice[existingDeltaIdx] = coalescedEntry;
      return { anchorEntryId, coalesced: true };
    }
    if (!params.readOnly && dbOpen && typeof this.deps.db.appendTranscriptEntry === 'function') {
      try {
        this.deps.db.appendTranscriptEntry(conversationAgentId, {
          kind: 'runtime-context',
          id: `rctx-${uuid().slice(0, 10)}`,
          ...(params.isGroup ? { baselineKey: params.baselineKey, staticDigest: params.staticDigest } : {}),
          digest: params.digest,
          content: params.content,
          ...(anchorEntryId ? { anchorEntryId } : {}),
          ...(params.turnContinuation ? { turnContinuation: true } : {}),
          timestampMs: Date.now(),
        } as unknown as TolerantTranscriptEntry);
      } catch {
        // non-fatal in mocked/read-only DB tests
      }
    }
    return { anchorEntryId, coalesced: false };
  }

  buildWarmCompactionPrefix(
    agentId: string,
    opts?: { keepRecentEntries?: number; assertLive?: () => void },
  ): { messages: ChatMessage[]; tools?: ToolSpec[]; baseToolCount?: number } | undefined {
    opts?.assertLive?.();
    const chatCandidate = this.deps.router.resolveCandidates(agentId)[0];
    const compactionCandidate = this.deps.router.resolveCandidates(agentId, 'compaction')[0];
    if (compactionCandidate && chatCandidate && compactionCandidate.profileId !== chatCandidate.profileId) {
      return undefined;
    }
    const agent = this.deps.db.getAgentRecord(agentId);
    // Room summaries are shared across members with different memory access.
    // Only use the public transcript, never an agent's live prompt.
    if (!agent || agent.isGroup) return undefined;
    const cached = this.deps.getSentPrefixState(`${agentId}:${agentId}:chat`);
    const hasWarmCache = Boolean(cached && cached.messages.length >= 2);
    let warmMessages = hasWarmCache
      ? cached!.messages
      : planContextImages(this.buildChatHistory(agentId, agent, {
          role: 'parent',
          userId: agent.ownerUserId,
          includeUserTimestamps: true,
          pinSystemBaseline: true,
          readOnlyBaseline: true,
          deferImageReads: true,
          preserveBaselineExternalMemory: true,
          ...(opts?.assertLive ? { assertLive: opts.assertLive } : {}),
        }));
    if (
      typeof this.deps.db.getLatestActiveCompaction === 'function' &&
      typeof this.deps.db.getActiveTranscriptAfterSeq === 'function'
    ) {
      const plan = prepareAutoCompactionPlan(this.deps.db, agentId, opts?.keepRecentEntries);
      if (plan.toArchive.length > 0) {
        const cutIdx = resolveWarmPrefixArchiveCutIndex(warmMessages, plan.tail, plan.toArchive.length);
        if (cutIdx !== undefined) {
          warmMessages = warmMessages.slice(0, cutIdx);
        }
      }
    }
    if (warmMessages.length < 2) return undefined;
    const windowLimit = chatCandidate?.contextWindowTokens ?? 128_000;
    if (estimateChatMessagesSize(warmMessages).tokens >= Math.floor(windowLimit * 0.92)) {
      return undefined;
    }
    let tools: ToolSpec[] | undefined;
    let baseToolCount: number | undefined;
    if (hasWarmCache && cached!.tools) {
      tools = cached!.tools;
      baseToolCount = cached!.baseToolCount;
    } else {
      const allTools = this.deps.tools.getToolsForAgent(agentId, {
        conversationAgentId: agentId,
        userId: agent.ownerUserId,
        modelSupportsVision: chatCandidate?.supportsVision === true,
      });
      const activatedSet = this.getEffectiveActivatedTools(agentId, undefined, { includeBgControls: false });
      const partitioned = partitionDeferredTools(
        allTools,
        activatedSet,
        this.getDeferredPartitionOptions(agentId, agent),
      );
      tools = partitioned.activeTools;
      baseToolCount = partitioned.baseToolCount;
    }
    return {
      messages: stripEphemeralReasoningForPrefixCache(warmMessages),
      tools,
      ...(typeof baseToolCount === 'number' ? { baseToolCount } : {}),
    };
  }

  canAutomationShareParentPrefix(
    conversationAgentId: string,
    speaker: AgentRecord,
    opts?: { userId?: string; voiceCallMode?: boolean; isOnboarding?: boolean },
  ): boolean {
    if (opts?.voiceCallMode) return false;
    if (this.deps.prompts.settingsStore.getActiveBasePrompt('automation').modified) {
      return false;
    }
    if (
      this.deps.router.isDemoForAgent(speaker.id) ||
      this.deps.router.isDemoForAgent(speaker.id, 'automation')
    ) {
      return false;
    }
    const modelCfg = this.deps.db.getModelConfigRow().config;
    const validProfiles = new Map(modelCfg.profiles.map((p) => [p.id, p]));
    const baseRoute = modelCfg.botRoutes?.[speaker.id] ?? modelCfg.defaultRoute;
    const autoRoute = modelCfg.scenarioRoutes?.automation;
    const baseProfileId = baseRoute?.profileId;
    const autoScenarioProfileId = autoRoute?.profileId;
    if (autoScenarioProfileId && validProfiles.has(autoScenarioProfileId) && autoScenarioProfileId !== baseProfileId) {
      const baseProf = baseProfileId ? validProfiles.get(baseProfileId) : undefined;
      const autoProf = validProfiles.get(autoScenarioProfileId)!;
      if (!baseProf || baseProf.providerId !== autoProf.providerId || baseProf.model !== autoProf.model) {
        return false;
      }
    }
    const baseCandidate = this.deps.router.resolveCandidates(speaker.id)[0];
    const autoCandidate = this.deps.router.resolveCandidates(speaker.id, 'automation')[0];
    if (baseCandidate?.visionCapability !== autoCandidate?.visionCapability) {
      return false;
    }
    if ((autoCandidate?.effort ?? 'default') !== (baseCandidate?.effort ?? 'default')) {
      return false;
    }
    if (autoRoute && (autoRoute.effort ?? 'default') !== (baseRoute?.effort ?? 'default')) {
      return false;
    }
    return true;
  }

  buildChatHistory(
    conversationAgentId: string,
    speaker: AgentRecord,
    opts?: {
      role?: PromptRole;
      userId?: string;
      voiceCallMode?: boolean;
      onVoiceRuntime?: (delta: string | null) => void;
      voiceSession?: VoiceSidecarState;
      scenario?: ScenarioKey;
      syncedAttachments?: Array<{ name: string; hostPath: string; boxPath: string }>;
      injectedUserPrompt?: string;
      includeUserTimestamps?: boolean;
      pinSystemBaseline?: boolean;
      readOnlyBaseline?: boolean;
      deferImageReads?: boolean;
      isOnboarding?: boolean;
      proactiveTurn?: boolean;
      externalMemorySection?: string | null;
      preserveBaselineExternalMemory?: boolean;
      maxUserSeq?: number;
      assertLive?: () => void;
      preloadedTranscriptWindow?: {
        contextWindowTokens: number | undefined;
        maxUserSeq: number | undefined;
        window: ReturnType<typeof loadActiveTranscriptWindow>;
      };
      automationRun?: AutomationRunContext;
    },
  ): ChatMessage[] {
    const conversation = this.deps.db.getAgentRecord(conversationAgentId) ?? speaker;
    const effectiveUserId = opts?.userId ?? speaker.ownerUserId;
    const shareParentPrefixForAutomation =
      opts?.role === 'automation' &&
      Boolean(opts?.pinSystemBaseline) &&
      this.canAutomationShareParentPrefix(conversationAgentId, speaker, {
        userId: effectiveUserId,
        voiceCallMode: opts?.voiceCallMode,
        isOnboarding: opts?.isOnboarding,
      });
    const isProactiveTurn = Boolean(
      opts?.proactiveTurn || opts?.role === 'automation' || opts?.isOnboarding,
    );
    const shareParentPrefixForProactiveOrOnboarding =
      !opts?.voiceCallMode &&
      (opts?.role === undefined || opts?.role === 'parent') &&
      !opts?.readOnlyBaseline;
    const shareParentPrefix = shareParentPrefixForAutomation || shareParentPrefixForProactiveOrOnboarding;
    const toolListingProactiveTurn = isProactiveTurn && !shareParentPrefix;
    const effectiveProactiveCallEnabled =
      !conversation.isGroup &&
      resolveEffectiveProactiveCallEnabled(this.deps.db, speaker.id, effectiveUserId);
    const effectiveSessionCallEnabled =
      !conversation.isGroup &&
      !toolListingProactiveTurn &&
      resolveEffectiveSessionCallEnabled(this.deps.db, speaker.id, effectiveUserId);
    const effectiveRole: PromptRole = shareParentPrefixForAutomation ? 'parent' : (opts?.role ?? 'parent');
    const effectiveScenario: ScenarioKey | undefined = shareParentPrefixForAutomation ? undefined : opts?.scenario;
    const autoBase = this.deps.prompts.settingsStore.getActiveBasePrompt('automation');
    const disableProactiveCallInTail =
      isProactiveTurn && !effectiveProactiveCallEnabled && !conversation.isGroup && shareParentPrefix;
    const automationTailReminder = shareParentPrefixForAutomation
      ? buildAutomationTailReminder(autoBase, {
          disableCallUser: !effectiveProactiveCallEnabled,
          automationRun: opts?.automationRun,
        })
      : (opts?.role === 'automation' || Boolean(opts?.automationRun))
        ? formatAutomationRunIdentityHint(autoBase.locale, opts?.automationRun)
        : disableProactiveCallInTail
          ? (autoBase.locale === 'zh'
              ? '- 本轮为主动/引导触发回合，主动来电已关闭，请勿调用 `CallUser`。'
              : '- Proactive voice calls are disabled for this turn; do NOT call `CallUser`.')
          : null;
    const activeVisionCandidate = this.deps.router.resolveCandidates(speaker.id, effectiveScenario)[0];
    const preloaded = opts?.preloadedTranscriptWindow;
    const canReusePreloaded =
      Boolean(preloaded) &&
      !opts?.voiceCallMode &&
      preloaded!.contextWindowTokens === activeVisionCandidate?.contextWindowTokens &&
      preloaded!.maxUserSeq === opts?.maxUserSeq;
    const { entries, windowStepped, latestCmp } = canReusePreloaded
      ? preloaded!.window
      : loadActiveTranscriptWindow(
          this.deps.db,
          conversationAgentId,
          activeVisionCandidate?.contextWindowTokens,
          { voiceCallMode: opts?.voiceCallMode, maxUserSeq: opts?.maxUserSeq },
        );
    if (!opts?.voiceCallMode) {
      this.hydrateActivatedDeferredTools(
        conversationAgentId,
        speaker.id !== conversationAgentId ? speaker.id : undefined,
        entries,
      );
    }
    const allPermittedForPrompt = this.deps.tools.getToolsForAgent(speaker.id, {
      conversationAgentId,
      userId: effectiveUserId,
      modelSupportsVision: activeVisionCandidate?.supportsVision === true,
      proactiveTurn: toolListingProactiveTurn,
    });
    // Describe the permitted on-demand catalog, not the shrinking set of
    // unloaded tools. ToolSearch already sends the selected schemas. Loading
    // one must not replay the entire catalog as a new runtime reminder.
    const activatedForPrompt = new Set<string>();
    const partitionedForPrompt = partitionDeferredTools(
      allPermittedForPrompt,
      activatedForPrompt,
      this.getDeferredPartitionOptions(conversationAgentId, speaker, opts?.voiceCallMode, effectiveUserId),
    );
    // Static replay allowlist (independent of ToolSearch's per-turn deferred expansion) so the
    // historical prefix never rewrites mid-conversation and KV Cache prefixes stay stable.
    const allowedHistoricalToolNames = new Set([
      ...allPermittedForPrompt.map((t) => t.name),
      // Demo-only built-ins are hidden from real-provider tool specs but stay replayable in
      // demo test flows.
      ...DEMO_ONLY_TOOL_NAMES,
    ]);
    const promptBoxEnv = this.deps.resolvePromptBoxEnv(
      conversation.isGroup && speaker.id !== conversationAgentId ? speaker.id : conversationAgentId,
      effectiveUserId,
      allPermittedForPrompt,
    );
    const baselineKey = `${conversationAgentId}:${speaker.id}:${effectiveRole}:${opts?.voiceCallMode ? 'voice' : 'chat'}`;
    let activeBaseline: ReturnType<HostDatabase['getPromptBaseline']> =
      opts?.pinSystemBaseline ? this.deps.db.getPromptBaseline(baselineKey) : null;
    const shouldPreserveBaselineExternalMemory =
      Boolean(opts?.pinSystemBaseline) &&
      !opts?.voiceCallMode &&
      (Boolean(opts?.preserveBaselineExternalMemory) || shareParentPrefixForAutomation) &&
      (opts?.externalMemorySection === undefined || opts?.externalMemorySection === null);
    let preservedExternalMemory: string | null = null;
    if (shouldPreserveBaselineExternalMemory && activeBaseline?.lastRuntimeSectionsJson) {
      try {
        const parsed = JSON.parse(activeBaseline.lastRuntimeSectionsJson);
        if (Array.isArray(parsed)) {
          const sec = (parsed as RuntimeContextSection[]).find(
            (s) => s?.key === 'external_memory' && typeof s.content === 'string' && s.content.trim(),
          );
          if (sec) preservedExternalMemory = sec.content.trim();
        }
      } catch {
        // ignore malformed baseline JSON
      }
    }
    const effectiveExternalMemorySection = opts?.externalMemorySection ?? preservedExternalMemory;
    const assembleWithExternalMemory = (extMem: string | null | undefined) =>
      this.deps.prompts.assemble({
        role: effectiveRole,
        speaker,
        conversation,
        userId: effectiveUserId,
        isGroup: conversation.isGroup,
        voiceCallMode: opts?.voiceCallMode,
        proactiveCallEnabled: effectiveProactiveCallEnabled,
        sessionCallEnabled: effectiveSessionCallEnabled,
        scenario: effectiveScenario,
        modelSupportsVision: activeVisionCandidate?.supportsVision === true,
        ...promptBoxEnv,
        syncedAttachments: opts?.syncedAttachments,
        extraRuntimeSections: this.buildExtraRuntimeSections(
          conversationAgentId,
          partitionedForPrompt.deferredCatalog,
          { voiceCallMode: opts?.voiceCallMode, speaker, externalMemorySection: extMem },
        ),
      });
    let assembled = assembleWithExternalMemory(effectiveExternalMemorySection);
    if (preservedExternalMemory && activeBaseline && activeBaseline.staticDigest !== assembled.staticDigest) {
      // Static baseline invalidated and will be re-pinned; avoid carrying stale external_memory into the new baseline.
      assembled = assembleWithExternalMemory(opts?.externalMemorySection);
    }

    // A room shares posts, not private tool exchanges or runtime updates. Filter
    // before pairing calls or coalescing deltas. Legacy unowned rows are ambiguous.
    const slice = conversation.isGroup ? entries.filter(e => {
      if (e.kind === 'runtime-context') {
        return Boolean((e as { topicSeed?: boolean }).topicSeed) ||
          (e.baselineKey === baselineKey && e.staticDigest === assembled.staticDigest);
      }
      if (e.kind === 'tool-call' || e.kind === 'tool-result') return e.groupSpeakerId === speaker.id;
      return true;
    }) : (opts?.readOnlyBaseline ? [...entries] : entries);
    const splitVolatileTail = Boolean(opts?.pinSystemBaseline && !opts.voiceCallMode);
    const promptSplit = splitVolatileTail
      ? splitCrossTaskPrompt(assembled, {
          boxMode: promptBoxEnv.boxMode,
          isGroup: conversation.isGroup,
          voiceCallMode: opts?.voiceCallMode,
        })
      : null;
    let effectiveSystemPrompt = promptSplit ? promptSplit.staticPrompt : assembled.prompt;
    let pinnedVolatileReminder: string | null = promptSplit?.volatileReminder ?? null;
    let pendingAnchoredRuntimeDelta: { anchorEntryId?: string; content: string } | null = null;
    if (opts?.pinSystemBaseline) {
      const session = opts.voiceSession;
      // A new socket has no prior private reminders. Pin the current runtime once
      // at this cold boundary, including sections removed since the last call.
      const coldVoice = session && !session.chat;
      if (!activeBaseline || activeBaseline.staticDigest !== assembled.staticDigest ||
          (coldVoice && activeBaseline.initialRuntimeDigest !== assembled.runtimeContext.digest)) {
        opts.assertLive?.();
        if (!opts.readOnlyBaseline) {
          if (session) {
            session.chat = undefined;
            session.initialSections = assembled.runtimeContext.sections;
          }
          const serializedRuntime = JSON.stringify(assembled.runtimeContext.sections);
          this.deps.db.upsertPromptBaseline({
            cacheKey: baselineKey,
            agentId: conversationAgentId,
            staticDigest: assembled.staticDigest,
            pinnedSystemPrompt: promptSplit ? promptSplit.staticPrompt : assembled.prompt,
            initialRuntimeDigest: assembled.runtimeContext.digest,
            initialRuntimeSectionsJson: serializedRuntime,
            lastRuntimeSectionsJson: serializedRuntime,
            lastRuntimeDigest: assembled.runtimeContext.digest,
          });
          if (splitVolatileTail) {
            this.pinnedRuntimeTails.set(baselineKey, promptSplit!.volatileReminder);
          }
          activeBaseline = this.deps.db.getPromptBaseline(baselineKey);
        }
      } else {
        effectiveSystemPrompt = activeBaseline.pinnedSystemPrompt;
        if (splitVolatileTail && promptSplit) {
          if (this.pinnedRuntimeTails.has(baselineKey)) {
            pinnedVolatileReminder = this.pinnedRuntimeTails.get(baselineKey) ?? null;
          } else if (
            // Legacy baseline created before volatile sections moved to the tail reminder.
            hasEmbeddedVolatileSection(activeBaseline.pinnedSystemPrompt, {
              boxMode: promptBoxEnv.boxMode,
              isGroup: conversation.isGroup,
              voiceCallMode: opts?.voiceCallMode,
            })
          ) {
            pinnedVolatileReminder = null;
            if (!opts.readOnlyBaseline) {
              this.pinnedRuntimeTails.set(baselineKey, null);
            }
          } else {
            // Reconstruct deterministically from the persisted immutable initial baseline runtime
            // sections (falling back to lastRuntimeSectionsJson only for legacy rows) +
            // static volatile sections so DB reloads never shift msgs[1] and bust KV cache.
            pinnedVolatileReminder = reconstructVolatileTailFromBaseline(
              promptSplit.volatileSections,
              activeBaseline.initialRuntimeSectionsJson,
              activeBaseline.lastRuntimeSectionsJson,
              { boxMode: promptBoxEnv.boxMode },
            );
            if (!opts.readOnlyBaseline) {
              this.pinnedRuntimeTails.set(baselineKey, pinnedVolatileReminder);
            }
          }
        }
        if (session && coldVoice) session.initialSections = assembled.runtimeContext.sections;
        const restoreVoice = session && session.lastRuntimeDigest !== activeBaseline.lastRuntimeDigest;
        if (restoreVoice) {
          opts.onVoiceRuntime?.(formatRuntimeContextDeltaReminder(session.initialSections ?? [], assembled.runtimeContext.sections));
        }
        if (assembled.runtimeContext.digest !== activeBaseline.lastRuntimeDigest) {
          let prevSections: RuntimeContextSection[] = [];
          try {
            const parsed = JSON.parse(activeBaseline.lastRuntimeSectionsJson);
            if (Array.isArray(parsed)) prevSections = parsed as RuntimeContextSection[];
          } catch {
            prevSections = [];
          }
          const deltaText = formatRuntimeContextDeltaReminder(
            prevSections,
            assembled.runtimeContext.sections,
          );
          if (deltaText) {
            if (opts.voiceCallMode) {
              if (!restoreVoice) {
                opts.onVoiceRuntime?.(deltaText);
              }
            } else {
              opts.assertLive?.();
              // Anchor the delta immediately before the latest user message (if present)
              // so the user's prompt stays final on this turn and the sequence stays
              // byte-identical on all future turns. Coalesce rapid updates for the same
              // anchorEntryId in place instead of appending stacked <system-reminder> blocks.
              const { anchorEntryId, coalesced } = this.persistRuntimeContextEntry(conversationAgentId, slice, {
                baselineKey,
                staticDigest: assembled.staticDigest,
                isGroup: conversation.isGroup,
                digest: assembled.runtimeContext.digest,
                content: deltaText,
                allowAnchor: true,
                readOnly: opts.readOnlyBaseline,
              });
              if (!coalesced) {
                pendingAnchoredRuntimeDelta = { anchorEntryId, content: deltaText };
              }
            }
            if (!opts.readOnlyBaseline) {
              opts.assertLive?.();
              this.deps.db.upsertPromptBaseline({
                cacheKey: baselineKey,
                agentId: conversationAgentId,
                staticDigest: activeBaseline.staticDigest,
                pinnedSystemPrompt: activeBaseline.pinnedSystemPrompt,
                initialRuntimeDigest: activeBaseline.initialRuntimeDigest,
                initialRuntimeSectionsJson:
                  activeBaseline.initialRuntimeSectionsJson ??
                  (activeBaseline.lastRuntimeDigest === activeBaseline.initialRuntimeDigest
                    ? activeBaseline.lastRuntimeSectionsJson
                    : undefined),
                lastRuntimeSectionsJson: JSON.stringify(assembled.runtimeContext.sections),
                lastRuntimeDigest: assembled.runtimeContext.digest,
              });
              activeBaseline = this.deps.db.getPromptBaseline(baselineKey);
            }
          }
        }
      }
    }

    const msgs: ChatMessage[] = [systemPromptMessage(assembled, effectiveSystemPrompt)];
    if (pinnedVolatileReminder) {
      // Mark the volatile tail so providers can emit it as a leading `<system-reminder>`
      // inside the first user message (avoiding DeepSeek tools-cache invalidation from a
      // second system message) while overflow compaction and worker truncation still
      // preserve it with all leading system messages.
      msgs.push({ role: 'system', content: pinnedVolatileReminder, volatileTail: true });
    }

    const userTz = opts?.includeUserTimestamps
      ? this.deps.db.getHostSettings(effectiveUserId).userTimeZone || 'Asia/Shanghai'
      : '';

    // Load latest unbranched compaction summary directly so it is never pushed out of a fixed tail window,
    // and retain active unbranched entries after `compactedThroughSeq` (never silently dropping retained turns).
    const canSearchTranscripts = allPermittedForPrompt.some((t) => t.name === 'search_transcripts');
    const injectedSummary = latestCmp ? formatCompactionSummaryForInjection(latestCmp).trim() : '';
    const inlineSummary = Boolean(injectedSummary && latestCmp?.inlineSummary && !opts?.voiceCallMode);
    if (injectedSummary && latestCmp) {
      const searchHint = canSearchTranscripts
        ? 'Earlier turns before this summary are searchable via `search_transcripts`.\n'
        : '';
      const cmpHeader =
        opts?.includeUserTimestamps && typeof latestCmp.timestampMs === 'number' && latestCmp.timestampMs > 0
          ? `Prior conversation summary (as of ${formatLocalTimestamp(latestCmp.timestampMs, userTz)} (${userTz})):\n${searchHint}`
          : `Prior conversation summary:\n${searchHint}`;
      msgs.push(inlineSummary
        ? overflowSummaryMessage(injectedSummary)
        : { role: 'system', content: `${cmpHeader}${injectedSummary}` });
    }
    if (opts?.voiceSession) {
      opts?.assertLive?.();
      opts.voiceSession.lastRuntimeDigest = assembled.runtimeContext.digest;
      // The socket already owns a sanitized snapshot of pre-call chat. Avoid
      // rebuilding its tools and reading attachments on every spoken turn.
      if (opts.voiceSession.chat) return msgs;
    }
    const historyStartIdx = msgs.length;
    const anchoredDeltasByEntryId = new Map<string, Array<{ content: string; turnContinuation: boolean }>>();
    const presentEntryIds = new Set<string>();
    const entryById = new Map<string, TolerantTranscriptEntry>();
    for (const e of slice) {
      if (e.id) {
        presentEntryIds.add(e.id);
        entryById.set(e.id, e);
      }
    }
    for (const e of slice) {
      if (e.kind === 'runtime-context') {
        const anchor = (e as { anchorEntryId?: string }).anchorEntryId;
        const content = String((e as { content?: string }).content ?? '');
        if (anchor && presentEntryIds.has(anchor) && content.trim()) {
          const list = anchoredDeltasByEntryId.get(anchor) ?? [];
          list.push({
            content,
            turnContinuation: Boolean((e as { turnContinuation?: boolean }).turnContinuation),
          });
          anchoredDeltasByEntryId.set(anchor, list);
        }
      }
    }
    if (pendingAnchoredRuntimeDelta?.anchorEntryId && presentEntryIds.has(pendingAnchoredRuntimeDelta.anchorEntryId)) {
      const list = anchoredDeltasByEntryId.get(pendingAnchoredRuntimeDelta.anchorEntryId) ?? [];
      list.push({ content: pendingAnchoredRuntimeDelta.content, turnContinuation: false });
      anchoredDeltasByEntryId.set(pendingAnchoredRuntimeDelta.anchorEntryId, list);
    }
    const formatEntryTimestampSuffix = (tsMs: unknown): string => {
      if (!opts?.includeUserTimestamps || typeof tsMs !== 'number' || tsMs <= 0) return '';
      return `\n\n[Local time: ${formatLocalTimestamp(tsMs, userTz)} (${userTz})]`;
    };
    const STANDALONE_ASSISTANT_ANCHOR_GAP_MS = 5 * 60_000;
    let lastAnchoredTsMs: number | null = null;
    let lastAnchoredLocalDate: string | null = null;
    let lastAssistantRequestId: string | undefined;
    const recordTimeAnchor = (tsMs: unknown) => {
      if (!opts?.includeUserTimestamps || typeof tsMs !== 'number' || tsMs <= 0) return;
      lastAnchoredTsMs = tsMs;
      lastAnchoredLocalDate = formatLocalDate(tsMs, userTz);
    };
    const maybeAnchorStandaloneAssistantTurn = (
      tsMs: unknown,
      kind: 'message' | 'tool',
      entryRequestId?: string,
    ) => {
      if (!opts?.includeUserTimestamps || typeof tsMs !== 'number' || tsMs <= 0) return;
      const isSameTurn = Boolean(
        entryRequestId && lastAssistantRequestId && entryRequestId === lastAssistantRequestId,
      );
      if (isSameTurn) return;
      const entryDate = formatLocalDate(tsMs, userTz);
      const needsGapOrDayAnchor =
        lastAnchoredTsMs === null ||
        entryDate !== lastAnchoredLocalDate ||
        tsMs - lastAnchoredTsMs >= STANDALONE_ASSISTANT_ANCHOR_GAP_MS;
      if (kind === 'message') {
        if (lastAssistantHasDegradedToolNote) return;
        // Keep inline overflow summaries byte-identical to the live retry prefix.
        const isHistoryLeading = msgs.length === historyStartIdx && (!inlineSummary || windowStepped);
        const prev = msgs[msgs.length - 1];
        const followsAssistant =
          msgs.length > historyStartIdx &&
          prev?.role === 'assistant' &&
          (!prev.toolCalls || prev.toolCalls.length === 0);
        if (isHistoryLeading || (followsAssistant && needsGapOrDayAnchor)) {
          msgs.push(createSyntheticTimeAnchor(
            `<system-reminder>Prior assistant message below was sent at ${formatLocalTimestamp(tsMs, userTz)} (${userTz}).</system-reminder>`,
          ));
          lastAnchoredTsMs = tsMs;
          lastAnchoredLocalDate = entryDate;
          lastAssistantHasDegradedToolNote = false;
          lastAssistantRequestId = undefined;
        }
        return;
      }
      // For tool turns, never insert ahead of historyStartIdx so leading orphan tool turns
      // remain eligible for cleanup; only separate a new autonomous/delayed turn from a prior assistant reply.
      const prev = msgs[msgs.length - 1];
      const followsAssistant =
        msgs.length > historyStartIdx &&
        prev?.role === 'assistant' &&
        (!prev.toolCalls || prev.toolCalls.length === 0);
      if (followsAssistant && needsGapOrDayAnchor) {
        msgs.push(createSyntheticTimeAnchor(
          `<system-reminder>Prior assistant turn below started at ${formatLocalTimestamp(tsMs, userTz)} (${userTz}).</system-reminder>`,
        ));
        lastAnchoredTsMs = tsMs;
        lastAnchoredLocalDate = entryDate;
        lastAssistantHasDegradedToolNote = false;
        lastAssistantRequestId = undefined;
      }
    };
    const toolResults = pairToolResults(slice);

    // Only legacy, unplanned views (including voice) need early image loading.
    // Planned chat retains every eligible reference until the final wire pass.
    const skipAgedImages = !opts?.deferImageReads && process.env.ROKBOT_IMAGE_OPTIMIZE !== '0';
    const recentUserIndices = new Set<number>();
    const recentAttUserIndices = new Set<number>();
    if (skipAgedImages) {
      for (let idx = slice.length - 1; idx >= 0; idx--) {
        const cand = slice[idx] as Record<string, unknown>;
        if (cand.branched || isInternalPeerEntry(slice[idx])) continue;
        if (cand.kind === 'message' && (cand.role === 'user' || cand.fromAgent)) {
          if (recentUserIndices.size < 4) recentUserIndices.add(idx);
          const hasAtt =
            (Array.isArray(cand.attachments) && cand.attachments.length > 0) ||
            (Array.isArray(cand.attachmentPaths) && cand.attachmentPaths.length > 0);
          if (hasAtt && recentAttUserIndices.size < 4) recentAttUserIndices.add(idx);
        } else if (cand.kind === 'user-attachment') {
          if (recentAttUserIndices.size < 4) recentAttUserIndices.add(idx);
        }
        if (recentUserIndices.size >= 4 && recentAttUserIndices.size >= 4) break;
      }
    }
    const shouldSkipImageAt = (idx: number): boolean =>
      skipAgedImages && !recentUserIndices.has(idx) && !recentAttUserIndices.has(idx);

    let pendingRefs: RawAttachmentRef[] = [];
    let pendingAttachmentText = '';
    let pendingReplyTo: string | undefined;
    let pendingBatchId: string | undefined;
    let pendingClientNonce: string | undefined;
    let pendingTimestampMs: number | undefined;
    let pendingSkipImageLoad = false;
    type PendingCall = { call: ToolCall; result: HistoricalToolResult; order: number };
    type PendingWorkerDelivery = {
      author?: { id?: string; name?: string };
      text: string;
      timestampMs?: unknown;
      requestId?: string;
    };
    let pendingToolCalls: PendingCall[] = [];
    let pendingToolCallDeliveries: PendingWorkerDelivery[] = [];
    let pendingToolBatch: string | undefined;
    let pendingToolTimestampMs: number | undefined;
    let pendingToolRequestId: string | undefined;
    const degradedAssistantMsgs = new WeakSet<ChatMessage>();
    const assistantContentSegments = new WeakMap<
      ChatMessage,
      Array<{ kind: 'prose' | 'degraded'; text: string }>
    >();
    const getAssistantContentSegments = (
      msg: ChatMessage,
    ): Array<{ kind: 'prose' | 'degraded'; text: string }> => {
      let segments = assistantContentSegments.get(msg);
      if (!segments) {
        segments = msg.content ? [{ kind: 'prose', text: msg.content }] : [];
        assistantContentSegments.set(msg, segments);
      }
      return segments;
    };
    const composeAssistantContent = (
      msg: ChatMessage,
      segments: Array<{ kind: 'prose' | 'degraded'; text: string }>,
    ) => {
      msg.content = segments
        .filter((s) => Boolean(s.text))
        .map((s) => s.text)
        .join('\n\n');
    };
    const appendAssistantProse = (msg: ChatMessage, text: string) => {
      const segments = getAssistantContentSegments(msg);
      const last = segments[segments.length - 1];
      if (last && last.kind === 'prose') {
        last.text = last.text ? `${last.text}\n\n${text}` : text;
      } else {
        segments.push({ kind: 'prose', text });
      }
      composeAssistantContent(msg, segments);
      if (segments.some((s) => s.kind === 'prose' && s.text)) {
        degradedAssistantMsgs.delete(msg);
      }
    };
    const appendAssistantDegradedSummary = (msg: ChatMessage, degradedText: string) => {
      const segments = getAssistantContentSegments(msg);
      const last = segments[segments.length - 1];
      if (last && last.kind === 'degraded') {
        last.text = appendDegradedToolSummary(last.text, degradedText);
      } else {
        segments.push({ kind: 'degraded', text: degradedText });
      }
      composeAssistantContent(msg, segments);
      // Only pure degraded summaries count as disposable orphan tool turns; once normal prose is
      // present the message contains user-visible content and must never be dropped as a tool turn.
      if (segments.some((s) => s.kind === 'prose' && s.text)) {
        degradedAssistantMsgs.delete(msg);
      } else {
        degradedAssistantMsgs.add(msg);
      }
    };
    let lastAssistantHasDegradedToolNote = false;
    // Share one cumulative excerpt budget (bytes + rich-doc scan cap) chronologically across assembled history
    const sharedExcerptBudget = { bytes: 48 * 1024, docReads: 16 };

    // An incoming post starts a turn even when nobody has spoken as a human
    // yet. Keep the speaker's own prose byte-identical to the live tool loop.
    const appendPost = (
      author: { id?: string; name?: string } | undefined,
      text: string,
      tsMs?: unknown,
      entryRequestId?: string,
    ) => {
      if (conversation.isGroup && author?.id && author.id !== speaker.id) {
        msgs.push({ role: 'user', content: `[Message from ${author.name?.trim() || author.id}]: ${text}` });
        recordTimeAnchor(tsMs);
        lastAssistantRequestId = undefined;
      } else {
        maybeAnchorStandaloneAssistantTurn(tsMs, 'message', entryRequestId);
        const legacyName = conversation.isGroup && !author?.id && author?.name?.trim();
        const content = legacyName ? `[${legacyName}]: ${text}` : text;
        const prev = msgs.at(-1);
        if (lastAssistantHasDegradedToolNote && prev?.role === 'assistant' && !prev.toolCalls?.length) {
          appendAssistantProse(prev, content);
        } else {
          msgs.push({ role: 'assistant', content });
        }
        lastAssistantRequestId = entryRequestId;
      }
      lastAssistantHasDegradedToolNote = false;
    };

    const flushPending = () => {
      if (pendingRefs.length === 0) return;
      const replyNote = pendingReplyTo
        ? formatReplyToContext(this.deps.db, conversationAgentId, pendingReplyTo, { entryById })
        : '';
      const baseText = pendingAttachmentText && replyNote
        ? `${pendingAttachmentText}\n\n${replyNote}`
        : pendingAttachmentText || replyNote;
      const textWithTs = `${baseText}${formatEntryTimestampSuffix(pendingTimestampMs)}`;
      msgs.push(
        this.deps.turnAttachments.buildUserChatMessage(
          conversationAgentId,
          textWithTs,
          pendingRefs,
          { skipImageLoad: pendingSkipImageLoad, deferImageReads: opts?.deferImageReads, excerptBudget: sharedExcerptBudget },
        ),
      );
      recordTimeAnchor(pendingTimestampMs);
      pendingRefs = [];
      pendingAttachmentText = '';
      pendingReplyTo = undefined;
      pendingBatchId = undefined;
      pendingClientNonce = undefined;
      pendingTimestampMs = undefined;
      pendingSkipImageLoad = false;
      lastAssistantHasDegradedToolNote = false;
      lastAssistantRequestId = undefined;
    };

    const flushToolCalls = () => {
      if (pendingToolCalls.length === 0) return;
      const calls = pendingToolCalls;
      const toolBatchTsMs = pendingToolTimestampMs;
      const toolBatchRequestId = pendingToolRequestId;
      if (pendingToolBatch) {
        calls.sort((a, b) => a.order - b.order);
        pendingToolBatch = undefined;
      }
      pendingToolCalls = [];
      pendingToolTimestampMs = undefined;
      pendingToolRequestId = undefined;
      maybeAnchorStandaloneAssistantTurn(toolBatchTsMs, 'tool', toolBatchRequestId);
      const kept: PendingCall[] = [];
      const degradedCalls: PendingCall[] = [];
      for (const item of calls) {
        if (allowedHistoricalToolNames.has(item.call.name)) kept.push(item);
        else degradedCalls.push(item);
      }
      if (degradedCalls.length > 0) {
        let degradedText = '';
        for (const { call, result } of degradedCalls) {
          const line = formatDegradedHistoricalToolCall(call, result);
          degradedText = appendDegradedToolSummary(degradedText, line);
        }
        if (degradedText) {
          const prev = msgs[msgs.length - 1];
          if (prev && prev.role === 'assistant' && (!prev.toolCalls || prev.toolCalls.length === 0)) {
            appendAssistantDegradedSummary(prev, degradedText);
          } else {
            const msg: ChatMessage = { role: 'assistant', content: degradedText };
            assistantContentSegments.set(msg, [{ kind: 'degraded', text: degradedText }]);
            msgs.push(msg);
            degradedAssistantMsgs.add(msg);
          }
          lastAssistantHasDegradedToolNote = true;
          lastAssistantRequestId = toolBatchRequestId;
        }
      }
      if (kept.length > 0) {
        const keptCalls = kept.map(item => item.call);
        const prev = msgs[msgs.length - 1];
        if (prev && prev.role === 'assistant' && (!prev.toolCalls || prev.toolCalls.length === 0)) {
          prev.toolCalls = keptCalls;
        } else {
          msgs.push({ role: 'assistant', content: '', toolCalls: keptCalls });
        }
        for (const { call: tc, result: res } of kept) {
          msgs.push({
            role: 'tool',
            toolCallId: tc.id,
            name: tc.name,
            // Earlier turns already consumed this output. Replay a stable pointer instead
            // of the live preview so old payloads never re-enter the context each turn;
            // command digests are already small and replay byte-for-byte.
            content: formatHistoricalToolStub(res.output, {
              toolName: tc.name,
              agentId: conversationAgentId,
              spillStore: this.deps.tools.getHooks().toolSpills,
              isError: res.isError,
            }),
            ...(res.isError ? { isError: true } : {}),
          });
        }
        lastAssistantHasDegradedToolNote = false;
        lastAssistantRequestId = undefined;
      }
      const queuedDeliveries = pendingToolCallDeliveries;
      pendingToolCallDeliveries = [];
      for (const delivery of queuedDeliveries) {
        appendPost(delivery.author, delivery.text, delivery.timestampMs, delivery.requestId);
      }
    };

    const toolRequestIds = new Set<string>();
    for (const [callEntry, res] of toolResults) {
      const callReqId = (callEntry as { requestId?: unknown }).requestId;
      if (typeof callReqId === 'string' && callReqId) toolRequestIds.add(callReqId);
      const resReqId = (res.entry as { requestId?: unknown }).requestId;
      if (typeof resReqId === 'string' && resReqId) toolRequestIds.add(resReqId);
    }

    for (let i = 0; i < slice.length; i++) {
      const e = slice[i]!;
      if ((e as { branched?: boolean }).branched) continue;

      if (e.kind === 'tool-call') {
        flushPending();
        const tc = e as {
          toolCallId?: string; name?: string; input?: Record<string, unknown>;
          toolBatchId?: string; toolBatchIndex?: number;
        };
        // Sequential execution can interleave result rows with later calls from
        // the same assistant message. Keep that original group and model order.
        const batch = opts?.voiceCallMode ? undefined : tc.toolBatchId;
        const tcReqId =
          typeof (e as { requestId?: unknown }).requestId === 'string' &&
          (e as { requestId: string }).requestId
            ? (e as { requestId: string }).requestId
            : undefined;
        if (pendingToolBatch !== batch || (pendingToolRequestId && tcReqId && pendingToolRequestId !== tcReqId)) {
          flushToolCalls();
        }
        const result = toolResults.get(e);
        if (tc.toolCallId && tc.name && result) {
          pendingToolBatch = batch;
          const tcTs = (e as { timestampMs?: unknown }).timestampMs;
          if (pendingToolTimestampMs === undefined && typeof tcTs === 'number' && tcTs > 0) {
            pendingToolTimestampMs = tcTs;
          }
          if (!pendingToolRequestId && tcReqId) pendingToolRequestId = tcReqId;
          pendingToolCalls.push({
            result, order: tc.toolBatchIndex ?? 0,
            call: {
              id: tc.toolCallId,
              name: tc.name,
              arguments: tc.input && typeof tc.input === 'object' ? tc.input : {},
            },
          });
        }
        continue;
      }

      if (e.kind === 'tool-result') {
        // Old rows have no step identity. Preserve their legacy grouping.
        if (!pendingToolBatch && pendingToolCalls.some(c => c.result.entry === e)) {
          flushToolCalls();
        }
        continue;
      }

      if (e.kind === 'send-message') {
        flushPending();
        if (typeof e.id === 'string' && e.id.startsWith('err-')) {
          flushToolCalls();
          continue;
        }
        const sm = e as {
          author?: { id?: string; name?: string };
          voice_memo?: boolean;
          requestId?: unknown;
          message?: {
            type?: string;
            content?: string;
            text?: string;
            widget?: Record<string, unknown>;
            form?: Record<string, unknown>;
            attachments?: Array<{ kind?: string; transcript?: string; mimeType?: string; fileName?: string; file_name?: string }>;
          };
          respondedValue?: unknown;
          formResolution?: Record<string, unknown> | null;
          widgetDismissed?: boolean;
        };
        if (sm.message?.type === 'widget' || sm.message?.type === 'user-form') {
          flushToolCalls();
          const card =
            sm.message.type === 'widget'
              ? (sm.message.widget ?? (sm.message as Record<string, unknown>))
              : (sm.message.form ?? (sm.message as Record<string, unknown>));
          const assistantCardText = formatCardAssistantPrompt(card);
          const prevMsg = msgs[msgs.length - 1];
          if (prevMsg && prevMsg.role === 'assistant' && (!prevMsg.toolCalls || prevMsg.toolCalls.length === 0)) {
            appendAssistantProse(prevMsg, assistantCardText);
          } else {
            msgs.push({ role: 'assistant', content: assistantCardText });
          }
          if (!sm.widgetDismissed && sm.respondedValue !== null && sm.respondedValue !== undefined) {
            msgs.push({ role: 'user', content: formatWidgetSelectionPrompt(card, sm.respondedValue) });
            lastAssistantHasDegradedToolNote = false;
          } else if (sm.formResolution && sm.formResolution.status === 'submitted') {
            const rawVals = sm.formResolution.values ?? sm.formResolution;
            const vals =
              rawVals && typeof rawVals === 'object' && !Array.isArray(rawVals)
                ? (rawVals as Record<string, unknown>)
                : { value: rawVals };
            msgs.push({ role: 'user', content: formatFormSubmissionPrompt(card, vals) });
            lastAssistantHasDegradedToolNote = false;
          } else if (sm.widgetDismissed || sm.formResolution?.status === 'dismissed') {
            msgs.push({ role: 'user', content: '[User dismissed selection card]' });
            lastAssistantHasDegradedToolNote = false;
          }
          continue;
        }
        const txt = sm.message?.content ?? sm.message?.text;
        const isPeerGroupPost = Boolean(conversation.isGroup && sm.author?.id && sm.author.id !== speaker.id);
        const smReqId = typeof sm.requestId === 'string' && sm.requestId ? sm.requestId : undefined;
        let resolvedTxt = '';
        let isWorkerDelivery = false;
        if (isPeerGroupPost) {
          resolvedTxt = extractSendMessageRelayText(sm);
        } else if (typeof txt === 'string' && txt.trim()) {
          resolvedTxt = txt;
        } else if (Array.isArray(sm.message?.attachments)) {
          const validAtts = sm.message.attachments.filter((a) => {
            if (!a || typeof a !== 'object' || Array.isArray(a)) return false;
            const rec = a as Record<string, unknown>;
            return [
              'fileName',
              'file_name',
              'name',
              'path',
              'filePath',
              'file_path',
              'uri',
              'url',
              'imageUrl',
              'image_url',
              'dataUrl',
              'audioUrl',
              'videoUrl',
              'transcript',
            ].some(
              (field) => typeof rec[field] === 'string' && (rec[field] as string).trim().length > 0,
            );
          });
          const voiceTranscripts = validAtts
            .filter((a): a is { transcript: string } => typeof a.transcript === 'string' && a.transcript.trim().length > 0)
            .map((a) => a.transcript.trim());
          if (voiceTranscripts.length > 0) {
            resolvedTxt = `[Voice note]: ${voiceTranscripts.join(' ')}`;
          } else if (
            validAtts.length > 0 &&
            Boolean(smReqId) &&
            !toolRequestIds.has(smReqId!) &&
            (!conversation.isGroup || (sm.author?.id === speaker.id && smReqId!.startsWith('sub-')))
          ) {
            // Preserve unrepresented worker-delivered artifacts in parent/group speaker history while suppressing parent tool duplicates and ordinary self-media.
            isWorkerDelivery = true;
            resolvedTxt = validAtts
              .map((a) => {
                const kind = typeof a.kind === 'string' && a.kind.trim() ? a.kind.trim() : 'file';
                const fn =
                  (typeof a.fileName === 'string' && a.fileName.trim()) ||
                  (typeof a.file_name === 'string' && a.file_name.trim()) ||
                  '';
                return fn ? `[Delivered ${kind}: ${fn}]` : `[Delivered ${kind}]`;
              })
              .join(' ');
          }
        }
        const cleanedTxt = resolvedTxt ? stripThinkTagBlocks(resolvedTxt) : '';
        if (!cleanedTxt.trim()) {
          // Skip flushing pending tool calls on ignorable captionless self-media so multi-file tool batches match live execution.
          continue;
        }
        const replyToId =
          conversation.isGroup &&
          !(typeof e.id === 'string' && e.id.startsWith('status-')) &&
          typeof (sm as { replyTo?: unknown }).replyTo === 'string' &&
          (sm as { replyTo: string }).replyTo.trim()
            ? (sm as { replyTo: string }).replyTo.trim()
            : '';
        const replyContext = replyToId
          ? formatReplyToContext(this.deps.db, conversationAgentId, replyToId, {
              entryById,
              currentEntryId: e.id,
            })
          : '';
        const formatted = replyContext ? `${cleanedTxt}\n\n${replyContext}` : cleanedTxt;
        if (isWorkerDelivery && pendingToolCalls.length > 0) {
          pendingToolCallDeliveries.push({
            author: sm.author,
            text: formatted,
            timestampMs: (e as { timestampMs?: unknown }).timestampMs,
            requestId: smReqId,
          });
          continue;
        }
        flushToolCalls();
        appendPost(sm.author, formatted, (e as { timestampMs?: unknown }).timestampMs, smReqId);
        continue;
      }

      flushToolCalls();

      if (e.kind === 'user-attachment') {
        const att = e as {
          file_path?: string;
          path?: string;
          file_name?: string;
          fileName?: string;
          name?: string;
          mimeType?: string;
          mime_type?: string;
          sizeBytes?: number;
          batchId?: string;
          clientNonce?: string;
          replyTo?: string;
          content?: string;
          caption?: string;
        };
        const attPath = att.file_path ?? att.path ?? '';
        if (!attPath) continue;

        const sameBatch =
          pendingRefs.length === 0 ||
          ((!pendingBatchId || !att.batchId || pendingBatchId === att.batchId) &&
            (!pendingClientNonce || !att.clientNonce || pendingClientNonce === att.clientNonce));
        if (!sameBatch) {
          flushPending();
        }
        if (!pendingBatchId && att.batchId) pendingBatchId = att.batchId;
        if (!pendingClientNonce && att.clientNonce) pendingClientNonce = att.clientNonce;
        if (!pendingReplyTo && typeof att.replyTo === 'string' && att.replyTo.trim()) {
          pendingReplyTo = att.replyTo.trim();
        }
        const attTs = (e as { timestampMs?: unknown }).timestampMs;
        if (pendingTimestampMs === undefined && typeof attTs === 'number' && attTs > 0) {
          pendingTimestampMs = attTs;
        }
        const attText = (typeof att.content === 'string' && att.content.trim())
          ? att.content.trim()
          : (typeof att.caption === 'string' && att.caption.trim() ? att.caption.trim() : '');
        if (attText && !pendingAttachmentText) {
          pendingAttachmentText = attText;
        }
        pendingRefs.push({
          path: attPath,
          name: att.file_name ?? att.fileName ?? att.name,
          mimeType: att.mimeType ?? att.mime_type,
          sizeBytes: att.sizeBytes,
        });
        pendingSkipImageLoad = pendingRefs.length === 1 ? shouldSkipImageAt(i) : pendingSkipImageLoad && shouldSkipImageAt(i);
        continue;
      }

      if (e.kind === 'runtime-context') {
        const anchor = (e as { anchorEntryId?: string }).anchorEntryId;
        if (anchor && presentEntryIds.has(anchor)) {
          continue;
        }
        flushToolCalls();
        flushPending();
        const content = String((e as { content?: string }).content ?? '');
        if (content.trim()) {
          const msg: ChatMessage = { role: 'user', content };
          msgs.push((e as { turnContinuation?: boolean }).turnContinuation ? turnReminder(msg) : msg);
          lastAssistantHasDegradedToolNote = false;
          lastAssistantRequestId = undefined;
        }
        continue;
      }

      if (e.kind === 'message') {
        if (isInternalPeerEntry(e)) continue;
        const m = e as {
          role: 'user' | 'assistant' | 'system';
          content: string;
          fromAgent?: { id?: string; name?: string };
          author?: { id?: string; name?: string };
          batchId?: string;
          clientNonce?: string;
        } & Record<string, unknown>;
        if (m.role === 'user' || m.fromAgent) {
          const sameBatch =
            pendingRefs.length > 0 &&
            (!pendingBatchId || !m.batchId || pendingBatchId === m.batchId) &&
            (!pendingClientNonce || !m.clientNonce || pendingClientNonce === m.clientNonce);
          let combinedRefs: RawAttachmentRef[] = [];
          let carriedAttachmentText = '';
          let carriedReplyTo: string | undefined;
          if (sameBatch) {
            combinedRefs = [...pendingRefs];
            carriedAttachmentText = pendingAttachmentText;
            carriedReplyTo = pendingReplyTo;
            pendingRefs = [];
            pendingAttachmentText = '';
            pendingReplyTo = undefined;
            pendingBatchId = undefined;
            pendingClientNonce = undefined;
            pendingTimestampMs = undefined;
          } else {
            flushPending();
          }
          const anchoredDeltas = e.id ? anchoredDeltasByEntryId.get(e.id) : undefined;
          if (anchoredDeltas && anchoredDeltas.length > 0) {
            for (const delta of anchoredDeltas) {
              const msg: ChatMessage = { role: 'user', content: delta.content };
              msgs.push(delta.turnContinuation ? turnReminder(msg) : msg);
              lastAssistantHasDegradedToolNote = false;
            }
          }
          combinedRefs.push(...this.deps.turnAttachments.extractInlineMessageAttachments(m));
          const rawMsgText = m.content || carriedAttachmentText;
          const peerSenderLabel = m.fromAgent?.name ?? m.fromAgent?.id ?? 'peer agent';
          const peerTargetArg = m.fromAgent?.name
            ? `toAgentName="${m.fromAgent.name}"`
            : m.fromAgent?.id
              ? `toAgentId="${m.fromAgent.id}"`
              : '';
          const peerReplyHint =
            conversation.isGroup || !peerTargetArg
              ? ''
              : `\n(Peer-bot message: your chat replies are not delivered to ${peerSenderLabel}. If a reply is needed, call message_agent with ${peerTargetArg} and put your final reply in message; skip replying if no further response is needed, to avoid ping-pong loops.)`;
          const rawReplyTo =
            typeof m.replyTo === 'string' && m.replyTo.trim() ? m.replyTo.trim() : carriedReplyTo;
          const replyContext = rawReplyTo
            ? formatReplyToContext(this.deps.db, conversationAgentId, rawReplyTo, {
                entryById,
                currentEntryId: e.id,
              })
            : '';
          const authoredText = m.fromAgent
            ? `[Message from ${peerSenderLabel}]: ${rawMsgText}${peerReplyHint}`
            : rawMsgText;
          const baseMsgText = replyContext
            ? (authoredText ? `${authoredText}\n\n${replyContext}` : replyContext)
            : authoredText;
          const entryTsMs = (e as { timestampMs?: unknown }).timestampMs;
          const msgText = `${baseMsgText}${formatEntryTimestampSuffix(entryTsMs)}`;
          const skipImgLoad =
            sameBatch && !recentUserIndices.has(i) && !recentAttUserIndices.has(i)
              ? pendingSkipImageLoad
              : shouldSkipImageAt(i);
          msgs.push(
            this.deps.turnAttachments.buildUserChatMessage(
              conversationAgentId,
              msgText,
              combinedRefs,
              { skipImageLoad: skipImgLoad, deferImageReads: opts?.deferImageReads, excerptBudget: sharedExcerptBudget },
            ),
          );
          recordTimeAnchor(entryTsMs);
          lastAssistantHasDegradedToolNote = false;
          lastAssistantRequestId = undefined;
        } else if (m.role === 'assistant') {
          flushPending();
          const cleanedContent = stripThinkTagBlocks(m.content);
          if (!cleanedContent.trim()) continue;
          const mReqId = typeof m.requestId === 'string' ? m.requestId : undefined;
          appendPost(m.author, cleanedContent, (e as { timestampMs?: unknown }).timestampMs, mReqId);
        }
        continue;
      }

      // captionless send-message handled above before flushToolCalls

      if (e.kind === 'voice-call') {
        flushPending();
        const vc = e as {
          summary?: string;
          turns?: Array<{ speaker?: string; text?: string; modelFacingText?: string }>;
          durationMs?: number;
        };
        const turnLines = Array.isArray(vc.turns)
          ? vc.turns
              .filter((t) => typeof t?.text === 'string' && t.text.trim() && t.modelFacingText !== '')
              .slice(-12)
              .map((t) => t.speaker === 'user'
                ? `User: ${t.text!.trim()}`
                : `${speaker.name}: ${(t.modelFacingText ?? t.text!).trim()}`)
          : [];
        const summaryLine = vc.summary || `Voice call (${Math.round((vc.durationMs ?? 0) / 1000)}s)`;
        const content =
          turnLines.length > 0
            ? `[Voice call receipt: ${summaryLine}]\n${turnLines.join('\n')}`
            : `[Voice call receipt: ${summaryLine}]`;
        const prevAssistant = msgs[msgs.length - 1];
        if (
          lastAssistantHasDegradedToolNote &&
          prevAssistant &&
          prevAssistant.role === 'assistant' &&
          (!prevAssistant.toolCalls || prevAssistant.toolCalls.length === 0)
        ) {
          appendAssistantProse(prevAssistant, content);
        } else {
          msgs.push({ role: 'assistant', content });
        }
        lastAssistantHasDegradedToolNote = false;
        lastAssistantRequestId = undefined;
        continue;
      }

      flushPending();
    }

    flushToolCalls();
    flushPending();
    const appendTrailingReminder = (msg: ChatMessage) => {
      // Keep an attachment-only or trailing user turn final by placing the reminder just before it.
      const lastMsg = msgs[msgs.length - 1];
      const relayFollows = conversation.isGroup && opts?.injectedUserPrompt;
      if (lastMsg?.role === 'user' && msgs.length > historyStartIdx && !relayFollows) {
        msgs.splice(msgs.length - 1, 0, msg);
      } else {
        msgs.push(msg);
      }
    };
    if (pendingAnchoredRuntimeDelta && !pendingAnchoredRuntimeDelta.anchorEntryId) {
      appendTrailingReminder(turnReminder({ role: 'user', content: pendingAnchoredRuntimeDelta.content }));
    } else if (
      opts?.pinSystemBaseline &&
      !opts.voiceCallMode &&
      activeBaseline &&
      activeBaseline.staticDigest === assembled.staticDigest &&
      activeBaseline.lastRuntimeDigest !== activeBaseline.initialRuntimeDigest
    ) {
      const hasLatestRuntimeEntry =
        pendingAnchoredRuntimeDelta !== null ||
        slice.some(
          (e) =>
            e.kind === 'runtime-context' &&
            (e as { digest?: string }).digest === assembled.runtimeContext.digest,
        );
      if (!hasLatestRuntimeEntry) {
        const baselineSections = extractBaselineRuntimeSections(
          activeBaseline.pinnedSystemPrompt,
          pinnedVolatileReminder,
          assembled.runtimeContext.sections,
        );
        const snapshotReminder = formatRuntimeContextDeltaReminder(
          baselineSections,
          assembled.runtimeContext.sections,
        );
        if (snapshotReminder) {
          opts?.assertLive?.();
          appendTrailingReminder(turnReminder({ role: 'user', content: snapshotReminder }));
          if (!opts?.readOnlyBaseline) {
            this.persistRuntimeContextEntry(conversationAgentId, slice, {
              baselineKey,
              staticDigest: assembled.staticDigest,
              isGroup: conversation.isGroup,
              digest: assembled.runtimeContext.digest,
              content: snapshotReminder,
              allowAnchor: !(conversation.isGroup && opts?.injectedUserPrompt),
              turnContinuation: true,
            });
          }
        }
      }
    }
    if (opts?.injectedUserPrompt && opts.injectedUserPrompt.trim()) {
      const bodyWithContract = automationTailReminder
        ? `${opts.injectedUserPrompt}\n\n<system-reminder>\n${automationTailReminder}\n</system-reminder>`
        : opts.injectedUserPrompt;
      const injectedContent = opts.includeUserTimestamps
        ? `${bodyWithContract}\n\n[Current local time: ${formatLocalTimestamp(Date.now(), userTz)} (${userTz})]`
        : bodyWithContract;
      msgs.push({ role: 'user', content: injectedContent });
    } else if (automationTailReminder) {
      appendTrailingReminder(
        turnReminder({
          role: 'user',
          content: `<system-reminder>\n${automationTailReminder}\n</system-reminder>`,
        }),
      );
    }
    const firstUserIdx = msgs.findIndex(
      (m, idx) => idx >= historyStartIdx && m.role === 'user' && !isSyntheticTimeAnchorMessage(m),
    );
    const prefixEnd = firstUserIdx >= 0 ? firstUserIdx : msgs.length;
    const hasLeadingOrphanToolTurn = msgs
      .slice(historyStartIdx, prefixEnd)
      .some(
        (m) =>
          m.role === 'tool' ||
          (m.role === 'assistant' &&
            ((Array.isArray(m.toolCalls) && m.toolCalls.length > 0) || degradedAssistantMsgs.has(m))),
      );
    // An inline handoff anchors its retained tool batches just like the live retry.
    // Once the window steps past the checkpoint, ordinary orphan filtering applies.
    if (hasLeadingOrphanToolTurn && (!inlineSummary || windowStepped)) {
      msgs.splice(historyStartIdx, prefixEnd - historyStartIdx);
    }
    return msgs;
  }
}

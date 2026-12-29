import path from 'node:path';
import type { ScenarioKey, TolerantTranscriptEntry } from '@rokbot/protocol';
import type { BoxManager } from '../box/client.js';
import type { AgentRecord, HostDatabase } from '../storage/db.js';
import { uuid } from '../util/ids.js';
import { planContextImages } from './engine/image-context.js';
import type { VoiceSidecarState } from './voice-tools.js';
import type { SentPrefixState } from './context-planner.js';
import {
  appendDegradedToolSummary,
  CORE_ALWAYS_ON_TOOLS,
  formatDegradedHistoricalToolCall,
  estimateChatMessagesSize,
  formatDeferredToolCatalog,
  formatGoalRuntimeSection,
  FRONTDESK_ON_DEMAND_TOOLS,
  FRONTDESK_SLIM_TOOLS,
  partitionDeferredTools,
  sessionToolOrder,
  type PlanModeManager,
  type WorkingStateProjector,
} from './engine/index.js';
import { inferBotProactivePersona, resolveEffectiveProactiveCallEnabled } from './proactive.js';
import {
  formatLocalTimestamp,
  formatRuntimeContextDeltaReminder,
  type PromptAssembler,
  type PromptRole,
  type RuntimeContextSection,
  type ExecutionPromptEnv,
} from './prompt-assembler.js';
import { stripThinkTagBlocks } from './providers/think-tag-filter.js';
import { formatReplyToContext } from './reply-context.js';
import type { ChatMessage, ToolCall, ToolSpec } from './providers/types.js';
import type { ModelRouter } from './router.js';
import {
  formatCardAssistantPrompt,
  formatFormSubmissionPrompt,
  formatWidgetSelectionPrompt,
} from './widget-selection.js';
import { DEMO_ONLY_TOOL_NAMES, type ToolRunner } from './tools.js';
import { capToolResultContent } from './tool-results.js';
import type { TurnAttachments, RawAttachmentRef } from './turn-attachments.js';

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

function stripEphemeralReasoningForPrefixCache(messages: ChatMessage[]): ChatMessage[] {
  return messages.map((msg) => {
    if (
      msg.role === 'assistant' &&
      (msg.reasoning !== undefined || msg.reasoningOrigin !== undefined || msg.thinkingBlocks !== undefined)
    ) {
      return {
        role: 'assistant',
        content: msg.content,
        ...(msg.toolCalls ? { toolCalls: msg.toolCalls } : {}),
      };
    }
    return msg;
  });
}

interface ChatHistoryDeps {
  db: HostDatabase;
  router: ModelRouter;
  boxManager: BoxManager;
  prompts: PromptAssembler;
  tools: ToolRunner;
  planMode: PlanModeManager;
  workingState: WorkingStateProjector;
  isDualBrainFrontdeskEnabled: (userId: string, agentId?: string) => boolean;
  getSentPrefixState: (key: string) => SentPrefixState | null;
  resolvePromptBoxEnv: (agentId: string, userId?: string) => ExecutionPromptEnv;
  turnAttachments: TurnAttachments;
}

const MAX_HYDRATED_DEFERRED_TOOLS = 32;

/** Project transcript entries and runtime sections into a prompt. The context planner alone chooses the sent prefix. */
export class ChatHistory {
  // A plan/goal can expose a schema before ToolSearch. Record its position
  // until that mode ends, unless an explicit lookup pins it for the session.
  private readonly activatedDeferredTools = new Map<string, Map<string, 'explicit' | 'automatic'>>();
  private readonly hydratedActivatedTools = new Set<string>();

  constructor(private readonly deps: ChatHistoryDeps) {}

  clearActivatedTools(agentId: string): void {
    this.activatedDeferredTools.delete(agentId);
    this.hydratedActivatedTools.delete(agentId);
  }

  private hydrateActivatedDeferredTools(convId: string): void {
    if (this.hydratedActivatedTools.has(convId)) return;
    this.hydratedActivatedTools.add(convId);
    if (!this.deps.db.db?.open) return;
    try {
      const latestCmp = this.deps.db.getLatestActiveCompaction(convId);
      const afterSeq = latestCmp ? (latestCmp.compactedThroughSeq ?? latestCmp.seq) : 0;
      const entries = this.deps.db.getActiveTranscriptAfterSeq(convId, afterSeq, 1200, {
        excludeTurnMarkers: true,
      });
      const seen = new Map<string, { firstIdx: number; lastIdx: number }>();
      const record = (rawName: string, idx: number) => {
        const name = rawName.trim();
        if (!name || CORE_ALWAYS_ON_TOOLS.has(name)) return;
        const prev = seen.get(name);
        if (prev) {
          prev.lastIdx = idx;
        } else {
          seen.set(name, { firstIdx: idx, lastIdx: idx });
        }
      };
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]!;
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
      const existing = this.activatedDeferredTools.get(convId);
      if (existing) {
        for (const [name, mode] of existing) {
          merged.set(name, mode);
        }
      }
      this.activatedDeferredTools.set(convId, merged);
    } catch {
      // non-fatal during shutdown/tests with closed DB
    }
  }

  activateDeferredTools(convId: string, names: string[]): void {
    const active = this.activatedDeferredTools.get(convId) ?? new Map<string, 'explicit' | 'automatic'>();
    for (const name of names) {
      if (name) active.set(name, 'explicit');
    }
    this.activatedDeferredTools.set(convId, active);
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

  resolveDualBrainFrontdeskTools(
    allPermittedTools: ToolSpec[],
    activatedSet: ReadonlySet<string>,
    deferredCatalog: ReadonlyArray<{ name: string; summary: string }>,
  ): {
    offeredTools: ToolSpec[];
    offeredToolNames: Set<string>;
    onDemandCatalog: Array<{ name: string; summary: string }>;
  } {
    const base: ToolSpec[] = [];
    const onDemand = new Map<string, ToolSpec>();
    for (const tool of allPermittedTools) {
      if (FRONTDESK_SLIM_TOOLS.has(tool.name)) base.push(tool);
      else if (FRONTDESK_ON_DEMAND_TOOLS.has(tool.name)) onDemand.set(tool.name, tool);
    }
    const offeredToolNames = new Set([...base.map(t => t.name), ...onDemand.keys()]);
    const offeredTools = sessionToolOrder(base, activatedSet, onDemand);
    const onDemandCatalog = deferredCatalog.filter(
      (e) => FRONTDESK_ON_DEMAND_TOOLS.has(e.name) && !activatedSet.has(e.name),
    );
    return { offeredTools, offeredToolNames, onDemandCatalog };
  }

  getEffectiveActivatedTools(convId: string): Set<string> {
    this.hydrateActivatedDeferredTools(convId);
    const planActive = this.deps.planMode.get(convId).status !== 'inactive';
    const goal = this.deps.db.getAgentGoal(convId);
    const goalActive = goal?.status === 'active' || goal?.status === 'paused';
    let active = this.activatedDeferredTools.get(convId);
    if (!active) {
      if (!planActive && !goalActive) return new Set();
      active = new Map();
      this.activatedDeferredTools.set(convId, active);
    }
    const sync = (name: string, enabled: boolean) => {
      if (active.get(name) === 'explicit') return;
      if (enabled) active.set(name, 'automatic');
      else active.delete(name);
    };
    sync('ManagePlan', planActive);
    sync('ManageGoal', goalActive);
    return new Set(active.keys());
  }

  getDeferredPartitionOptions(
    convId: string,
    speaker: AgentRecord,
    voiceCallMode?: boolean,
  ): { enabled: boolean; hideHeavyTools: boolean; managedShell: boolean } {
    const boxMode = this.deps.boxManager.resolveBoxForAgent(convId).mode;
    const hideHeavyTools =
      boxMode === 'none' &&
      this.isCompanionOrConciseBot(speaker) &&
      !this.hasActiveEngineeringState(convId);
    return {
      enabled: !voiceCallMode && process.env.ROKBOT_DEFERRED_TOOLS !== '0',
      hideHeavyTools,
      managedShell: boxMode === 'host',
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
    const wsText = this.deps.workingState.formatForPrompt(convId, {
      force: this.hasActiveEngineeringState(convId) || Boolean(this.deps.db.getLatestActiveCompaction(convId)),
      maxAgeMs: 24 * 60 * 60_000,
    });
    if (wsText) out.push({ key: 'working_state', content: wsText });
    if (opts?.externalMemorySection && opts.externalMemorySection.trim()) {
      out.push({ key: 'external_memory', content: opts.externalMemorySection.trim() });
    }
    return out;
  }

  buildWarmCompactionPrefix(
    agentId: string,
  ): { messages: ChatMessage[]; tools?: ToolSpec[] } | undefined {
    const cfg = this.deps.db.getModelConfigRow().config;
    const compactionOverride = cfg.scenarioRoutes?.compaction?.profileId;
    const chatCandidate = this.deps.router.resolveCandidates(agentId)[0];
    if (compactionOverride && chatCandidate && compactionOverride !== chatCandidate.profileId) {
      return undefined;
    }
    const agent = this.deps.db.getAgentRecord(agentId);
    if (!agent) return undefined;
    const cached = this.deps.getSentPrefixState(`${agentId}:${agentId}:chat`);
    const warmMessages =
      cached && cached.messages.length >= 2
        ? cached.messages
        : planContextImages(this.buildChatHistory(agentId, agent, {
            role: 'parent',
            userId: agent.ownerUserId,
            includeUserTimestamps: true,
            pinSystemBaseline: true,
            deferImageReads: true,
          }));
    if (warmMessages.length < 2) return undefined;
    const windowLimit = chatCandidate?.contextWindowTokens ?? 128_000;
    if (estimateChatMessagesSize(warmMessages).tokens >= Math.floor(windowLimit * 0.92)) {
      return undefined;
    }
    const allTools = this.deps.tools.getToolsForAgent(agentId, {
      conversationAgentId: agentId,
      userId: agent.ownerUserId,
      modelSupportsVision: chatCandidate?.supportsVision === true,
    });
    const activatedSet = this.getEffectiveActivatedTools(agentId);
    const partitioned = partitionDeferredTools(
      allTools,
      activatedSet,
      this.getDeferredPartitionOptions(agentId, agent),
    );
    const dualBrainEnabled = this.deps.isDualBrainFrontdeskEnabled(agent.ownerUserId, agentId) && !agent.isGroup;
    const tools = dualBrainEnabled
      ? this.resolveDualBrainFrontdeskTools(allTools, activatedSet, partitioned.deferredCatalog).offeredTools
      : partitioned.activeTools;
    return {
      messages: stripEphemeralReasoningForPrefixCache(warmMessages),
      tools,
    };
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
      deferImageReads?: boolean;
      isOnboarding?: boolean;
      externalMemorySection?: string | null;
    },
  ): ChatMessage[] {
    const conversation = this.deps.db.getAgentRecord(conversationAgentId) ?? speaker;
    const effectiveUserId = opts?.userId ?? speaker.ownerUserId;
    const dualBrainFrontdesk =
      this.deps.isDualBrainFrontdeskEnabled(effectiveUserId, conversationAgentId) &&
      !conversation.isGroup &&
      !opts?.voiceCallMode &&
      !opts?.isOnboarding &&
      opts?.role !== 'automation';
    const boxEnv = this.deps.resolvePromptBoxEnv(conversationAgentId, effectiveUserId);
    const activeVisionCandidate = this.deps.router.resolveCandidates(speaker.id, opts?.scenario)[0];
    const allPermittedForPrompt = this.deps.tools.getToolsForAgent(speaker.id, {
      conversationAgentId,
      userId: effectiveUserId,
      modelSupportsVision: activeVisionCandidate?.supportsVision === true,
    });
    // Describe the permitted on-demand catalog, not the shrinking set of
    // unloaded tools. ToolSearch already sends the selected schemas. Loading
    // one must not replay the entire catalog as a new runtime reminder.
    const activatedForPrompt = new Set<string>();
    const partitionedForPrompt = partitionDeferredTools(
      allPermittedForPrompt,
      activatedForPrompt,
      this.getDeferredPartitionOptions(conversationAgentId, speaker, opts?.voiceCallMode),
    );
    const frontdeskForPrompt = dualBrainFrontdesk
      ? this.resolveDualBrainFrontdeskTools(
          allPermittedForPrompt,
          activatedForPrompt,
          partitionedForPrompt.deferredCatalog,
        )
      : null;
    // Static replay allowlist (independent of ToolSearch's per-turn deferred expansion) so the
    // historical prefix never rewrites mid-conversation and KV Cache prefixes stay stable.
    // Dual-brain frontdesk reuses the static offeredToolNames (SLIM ∪ ON_DEMAND ∩ permitted).
    const allowedHistoricalToolNames = new Set(
      dualBrainFrontdesk
        ? [...frontdeskForPrompt!.offeredToolNames]
        : [
            ...allPermittedForPrompt.map((t) => t.name),
            // Demo-only built-ins are hidden from real-provider tool specs but stay replayable in
            // single-brain/demo test flows.
            ...DEMO_ONLY_TOOL_NAMES,
          ],
    );
    const assembled = this.deps.prompts.assemble({
      role: opts?.role ?? 'parent',
      speaker,
      conversation,
      userId: effectiveUserId,
      isGroup: conversation.isGroup,
      voiceCallMode: opts?.voiceCallMode,
      dualBrainFrontdesk,
      proactiveCallEnabled:
        !conversation.isGroup &&
        resolveEffectiveProactiveCallEnabled(this.deps.db, speaker.id, effectiveUserId),
      scenario: opts?.scenario,
      modelSupportsVision: activeVisionCandidate?.supportsVision === true,
      ...boxEnv,
      permittedTools: allPermittedForPrompt,
      syncedAttachments: opts?.syncedAttachments,
      extraRuntimeSections: this.buildExtraRuntimeSections(
        conversationAgentId,
        frontdeskForPrompt ? frontdeskForPrompt.onDemandCatalog : partitionedForPrompt.deferredCatalog,
        { voiceCallMode: opts?.voiceCallMode, speaker, externalMemorySection: opts?.externalMemorySection },
      ),
    });

    const latestCmp = this.deps.db.getLatestActiveCompaction(conversationAgentId);
    const afterSeq = latestCmp ? (latestCmp.compactedThroughSeq ?? latestCmp.seq) : 0;

    const transcriptWin = computeActiveTranscriptWindow(activeVisionCandidate?.contextWindowTokens, {
      voiceCallMode: opts?.voiceCallMode,
    });
    const slice = this.deps.db.getActiveTranscriptAfterSeq(conversationAgentId, afterSeq, transcriptWin.limit, {
      windowStride: transcriptWin.windowStride,
      excludeTurnMarkers: true,
    });
    let effectiveSystemPrompt = assembled.prompt;
    let pendingAnchoredRuntimeDelta: { anchorEntryId?: string; content: string } | null = null;
    let activeBaseline: ReturnType<HostDatabase['getPromptBaseline']> = null;
    if (opts?.pinSystemBaseline) {
      const baselineKey = `${conversationAgentId}:${speaker.id}:${opts?.role ?? 'parent'}:${opts?.voiceCallMode ? 'voice' : 'chat'}`;
      activeBaseline = this.deps.db.getPromptBaseline(baselineKey);
      const session = opts.voiceSession;
      // A new socket has no prior private reminders. Pin the current runtime once
      // at this cold boundary, including sections removed since the last call.
      const coldVoice = session && !session.chat;
      if (!activeBaseline || activeBaseline.staticDigest !== assembled.staticDigest ||
          (coldVoice && activeBaseline.initialRuntimeDigest !== assembled.runtimeContext.digest)) {
        if (session) {
          session.chat = undefined;
          session.initialSections = assembled.runtimeContext.sections;
        }
        const serializedRuntime = JSON.stringify(assembled.runtimeContext.sections);
        this.deps.db.upsertPromptBaseline({
          cacheKey: baselineKey,
          agentId: conversationAgentId,
          staticDigest: assembled.staticDigest,
          pinnedSystemPrompt: assembled.prompt,
          initialRuntimeDigest: assembled.runtimeContext.digest,
          lastRuntimeSectionsJson: serializedRuntime,
          lastRuntimeDigest: assembled.runtimeContext.digest,
        });
        activeBaseline = this.deps.db.getPromptBaseline(baselineKey);
      } else {
        effectiveSystemPrompt = activeBaseline.pinnedSystemPrompt;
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
              // Anchor the delta immediately before the latest user message (if present)
              // so the user's prompt stays final on this turn and the sequence stays
              // byte-identical on all future turns. Coalesce rapid updates for the same
              // anchorEntryId in place instead of appending stacked <system-reminder> blocks.
              let anchorEntryId: string | undefined;
              let existingDeltaIdx = -1;
              for (let k = slice.length - 1; k >= 0; k--) {
                const cand = slice[k]!;
                if (cand.kind === 'message' && (cand as { role?: string }).role === 'user' && cand.id) {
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
              if (existingDeltaIdx >= 0) {
                const existingEntry = slice[existingDeltaIdx]!;
                const coalescedEntry = {
                  ...existingEntry,
                  digest: assembled.runtimeContext.digest,
                  content: deltaText,
                  timestampMs: Date.now(),
                } as unknown as TolerantTranscriptEntry;
                this.deps.db.updateTranscriptEntry(conversationAgentId, coalescedEntry);
                slice[existingDeltaIdx] = coalescedEntry;
              } else {
                this.deps.db.appendTranscriptEntry(conversationAgentId, {
                  kind: 'runtime-context',
                  id: `rctx-${uuid().slice(0, 10)}`,
                  digest: assembled.runtimeContext.digest,
                  content: deltaText,
                  ...(anchorEntryId ? { anchorEntryId } : {}),
                  timestampMs: Date.now(),
                } as unknown as TolerantTranscriptEntry);
                pendingAnchoredRuntimeDelta = { anchorEntryId, content: deltaText };
              }
            }
            this.deps.db.upsertPromptBaseline({
              cacheKey: baselineKey,
              agentId: conversationAgentId,
              staticDigest: activeBaseline.staticDigest,
              pinnedSystemPrompt: activeBaseline.pinnedSystemPrompt,
              initialRuntimeDigest: activeBaseline.initialRuntimeDigest,
              lastRuntimeSectionsJson: JSON.stringify(assembled.runtimeContext.sections),
              lastRuntimeDigest: assembled.runtimeContext.digest,
            });
            activeBaseline = this.deps.db.getPromptBaseline(baselineKey);
          }
        }
      }
    }

    const msgs: ChatMessage[] = [
      {
        role: 'system',
        content: effectiveSystemPrompt,
      },
    ];

    // Load latest unbranched compaction summary directly so it is never pushed out of a fixed tail window,
    // and retain active unbranched entries after `compactedThroughSeq` (never silently dropping retained turns).
    if (latestCmp?.summary) {
      msgs.push({ role: 'system', content: `Prior conversation summary:\n${latestCmp.summary}` });
    }
    if (opts?.voiceSession) {
      opts.voiceSession.lastRuntimeDigest = assembled.runtimeContext.digest;
      // The socket already owns a sanitized snapshot of pre-call chat. Avoid
      // rebuilding its tools and reading attachments on every spoken turn.
      if (opts.voiceSession.chat) return msgs;
    }
    const historyStartIdx = msgs.length;
    const anchoredDeltasByEntryId = new Map<string, string[]>();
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
          list.push(content);
          anchoredDeltasByEntryId.set(anchor, list);
        }
      }
    }
    if (pendingAnchoredRuntimeDelta?.anchorEntryId && presentEntryIds.has(pendingAnchoredRuntimeDelta.anchorEntryId)) {
      const list = anchoredDeltasByEntryId.get(pendingAnchoredRuntimeDelta.anchorEntryId) ?? [];
      list.push(pendingAnchoredRuntimeDelta.content);
      anchoredDeltasByEntryId.set(pendingAnchoredRuntimeDelta.anchorEntryId, list);
    }
    const userTz = opts?.includeUserTimestamps
      ? this.deps.db.getHostSettings(effectiveUserId).userTimeZone || 'Asia/Shanghai'
      : '';
    const formatEntryTimestampSuffix = (tsMs: unknown): string => {
      if (!opts?.includeUserTimestamps || typeof tsMs !== 'number' || tsMs <= 0) return '';
      return `\n\n[Local time: ${formatLocalTimestamp(tsMs, userTz)} (${userTz})]`;
    };
    const toolResultById = new Map<string, { output: unknown; isError: boolean }>();
    for (const e of slice) {
      if (e.kind === 'tool-result') {
        const tr = e as { toolCallId?: string; output?: unknown; isError?: boolean };
        if (tr.toolCallId) {
          toolResultById.set(tr.toolCallId, { output: tr.output, isError: Boolean(tr.isError) });
        }
      }
    }

    // Only legacy, unplanned views (including voice) need early image loading.
    // Planned chat retains every eligible reference until the final wire pass.
    const skipAgedImages = !opts?.deferImageReads && process.env.ROKBOT_IMAGE_OPTIMIZE !== '0';
    const recentUserIndices = new Set<number>();
    const recentAttUserIndices = new Set<number>();
    if (skipAgedImages) {
      for (let idx = slice.length - 1; idx >= 0; idx--) {
        const cand = slice[idx] as Record<string, unknown>;
        if (cand.branched) continue;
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
    let pendingToolCalls: ToolCall[] = [];
    let pendingToolBatch: string | undefined;
    const pendingToolOrder = new Map<string, number>();
    const emittedToolResultIds = new Set<string>();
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
          { skipImageLoad: pendingSkipImageLoad, deferImageReads: opts?.deferImageReads },
        ),
      );
      pendingRefs = [];
      pendingAttachmentText = '';
      pendingReplyTo = undefined;
      pendingBatchId = undefined;
      pendingClientNonce = undefined;
      pendingTimestampMs = undefined;
      pendingSkipImageLoad = false;
      lastAssistantHasDegradedToolNote = false;
    };

    const flushToolCalls = () => {
      if (pendingToolCalls.length === 0) return;
      const calls = pendingToolCalls;
      if (pendingToolBatch) {
        calls.sort((a, b) => (pendingToolOrder.get(a.id) ?? 0) - (pendingToolOrder.get(b.id) ?? 0));
        pendingToolOrder.clear();
        pendingToolBatch = undefined;
      }
      pendingToolCalls = [];
      const keptCalls: ToolCall[] = [];
      const degradedCalls: ToolCall[] = [];
      for (const tc of calls) {
        if (allowedHistoricalToolNames.has(tc.name)) keptCalls.push(tc);
        else degradedCalls.push(tc);
      }
      if (degradedCalls.length > 0) {
        let degradedText = '';
        for (const tc of degradedCalls) {
          emittedToolResultIds.add(tc.id);
          const res = toolResultById.get(tc.id);
          if (!res) continue;
          const line = formatDegradedHistoricalToolCall(tc, res);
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
        }
      }
      if (keptCalls.length > 0) {
        const prev = msgs[msgs.length - 1];
        if (prev && prev.role === 'assistant' && (!prev.toolCalls || prev.toolCalls.length === 0)) {
          prev.toolCalls = keptCalls;
        } else {
          msgs.push({ role: 'assistant', content: '', toolCalls: keptCalls });
        }
        for (const tc of keptCalls) {
          const res = toolResultById.get(tc.id)!;
          emittedToolResultIds.add(tc.id);
          msgs.push({
            role: 'tool',
            toolCallId: tc.id,
            name: tc.name,
            content: capToolResultContent(res.output),
            ...(res.isError ? { isError: true } : {}),
          });
        }
        lastAssistantHasDegradedToolNote = false;
      }
    };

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
        if (pendingToolBatch !== batch) flushToolCalls();
        if (tc.toolCallId && tc.name && toolResultById.has(tc.toolCallId)) {
          pendingToolBatch = batch;
          if (batch) pendingToolOrder.set(tc.toolCallId, tc.toolBatchIndex ?? 0);
          pendingToolCalls.push({
            id: tc.toolCallId,
            name: tc.name,
            arguments: tc.input && typeof tc.input === 'object' ? tc.input : {},
          });
        }
        continue;
      }

      if (e.kind === 'tool-result') {
        const tr = e as { toolCallId?: string; output?: unknown; isError?: boolean };
        if (tr.toolCallId && emittedToolResultIds.has(tr.toolCallId)) {
          continue;
        }
        // Old rows have no step identity. Preserve their legacy grouping.
        if (!pendingToolBatch && pendingToolCalls.some((c) => c.id === tr.toolCallId)) {
          flushToolCalls();
          continue;
        }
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
          msgs.push({ role: 'user', content });
          lastAssistantHasDegradedToolNote = false;
        }
        continue;
      }

      if (e.kind === 'message') {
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
            for (const dText of anchoredDeltas) {
              msgs.push({ role: 'user', content: dText });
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
              { skipImageLoad: skipImgLoad, deferImageReads: opts?.deferImageReads },
            ),
          );
          lastAssistantHasDegradedToolNote = false;
        } else if (m.role === 'assistant') {
          flushPending();
          const cleanedContent = stripThinkTagBlocks(m.content);
          if (!cleanedContent.trim()) continue;
          const authorName = m.author?.name?.trim();
          const content = authorName && conversation.isGroup ? `[${authorName}]: ${cleanedContent}` : cleanedContent;
          const prevAssistant = msgs[msgs.length - 1];
          if (
            lastAssistantHasDegradedToolNote &&
            prevAssistant &&
            prevAssistant.role === 'assistant' &&
            (!prevAssistant.toolCalls || prevAssistant.toolCalls.length === 0)
          ) {
            appendAssistantProse(prevAssistant, content);
            lastAssistantHasDegradedToolNote = false;
          } else {
            msgs.push({ role: m.role, content });
          }
        }
        continue;
      }

      if (e.kind === 'send-message') {
        flushPending();
        if (typeof e.id === 'string' && e.id.startsWith('err-')) continue;
        const sm = e as {
          author?: { id?: string; name?: string };
          voice_memo?: boolean;
          message?: {
            type?: string;
            content?: string;
            text?: string;
            widget?: Record<string, unknown>;
            form?: Record<string, unknown>;
            attachments?: Array<{ kind?: string; transcript?: string; mimeType?: string }>;
          };
          respondedValue?: unknown;
          formResolution?: Record<string, unknown> | null;
          widgetDismissed?: boolean;
        };
        if (sm.message?.type === 'widget' || sm.message?.type === 'user-form') {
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
        const voiceTranscripts = Array.isArray(sm.message?.attachments)
          ? sm.message.attachments
              .filter((a) => typeof a?.transcript === 'string' && a.transcript.trim().length > 0)
              .map((a) => a.transcript!.trim())
          : [];
        const resolvedTxt = txt?.trim()
          ? txt
          : voiceTranscripts.length > 0
            ? `[Voice note]: ${voiceTranscripts.join(' ')}`
            : '';
        const cleanedTxt = resolvedTxt ? stripThinkTagBlocks(resolvedTxt) : '';
        if (cleanedTxt.trim()) {
          const authorName = sm.author?.name?.trim();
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
          const authored = authorName && conversation.isGroup ? `[${authorName}]: ${cleanedTxt}` : cleanedTxt;
          const formatted = replyContext ? `${authored}\n\n${replyContext}` : authored;
          const prevAssistant = msgs[msgs.length - 1];
          if (
            lastAssistantHasDegradedToolNote &&
            prevAssistant &&
            prevAssistant.role === 'assistant' &&
            (!prevAssistant.toolCalls || prevAssistant.toolCalls.length === 0)
          ) {
            appendAssistantProse(prevAssistant, formatted);
            lastAssistantHasDegradedToolNote = false;
          } else {
            msgs.push({ role: 'assistant', content: formatted });
          }
        }
        continue;
      }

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
        continue;
      }

      flushPending();
    }

    flushToolCalls();
    flushPending();
    if (pendingAnchoredRuntimeDelta && !pendingAnchoredRuntimeDelta.anchorEntryId) {
      // Keep an attachment-only or trailing user turn final by placing the runtime reminder just before it.
      const lastMsg = msgs[msgs.length - 1];
      if (lastMsg && lastMsg.role === 'user' && msgs.length > historyStartIdx) {
        msgs.splice(msgs.length - 1, 0, { role: 'user', content: pendingAnchoredRuntimeDelta.content });
      } else {
        msgs.push({ role: 'user', content: pendingAnchoredRuntimeDelta.content });
      }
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
        const snapshotReminder = formatRuntimeContextDeltaReminder(
          [],
          assembled.runtimeContext.sections,
        );
        if (snapshotReminder) {
          msgs.push({ role: 'user', content: snapshotReminder });
        }
      }
    }
    if (opts?.injectedUserPrompt && opts.injectedUserPrompt.trim()) {
      const injectedContent = opts.includeUserTimestamps
        ? `${opts.injectedUserPrompt}\n\n[Current local time: ${formatLocalTimestamp(Date.now(), userTz)} (${userTz})]`
        : opts.injectedUserPrompt;
      msgs.push({ role: 'user', content: injectedContent });
    }
    const firstUserIdx = msgs.findIndex((m, idx) => idx >= historyStartIdx && m.role === 'user');
    const prefixEnd = firstUserIdx >= 0 ? firstUserIdx : msgs.length;
    const hasLeadingOrphanToolTurn = msgs
      .slice(historyStartIdx, prefixEnd)
      .some(
        (m) =>
          m.role === 'tool' ||
          (m.role === 'assistant' &&
            ((Array.isArray(m.toolCalls) && m.toolCalls.length > 0) || degradedAssistantMsgs.has(m))),
      );
    if (hasLeadingOrphanToolTurn) {
      msgs.splice(historyStartIdx, prefixEnd - historyStartIdx);
    }
    return msgs;
  }
}

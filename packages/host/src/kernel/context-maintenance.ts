import type { AnchoredCompactionSummary, TolerantTranscriptEntry } from '@rokbot/protocol';
import type { EventBus } from '../events/bus.js';
import type { HostDatabase } from '../storage/db.js';
import { HttpError } from '../util/http.js';
import { uuid } from '../util/ids.js';
import type { CompactionHistory } from './compaction-history.js';
import { autoCompactionThreshold, compactMessagesInPlaceForOverflow } from './compaction.js';
import type { ContextRebuildReason } from './context-planner.js';
import {
  analyzeLegacyToolBloat,
  buildAnchoredFallbackResult,
  buildSlimmedHistorySummary,
  estimateChatMessagesSize,
  estimateTextTokens,
  findSafeSlimSplitSeq,
  formatCompactionSummaryForInjection,
  partitionDeferredTools,
  type LegacyToolBloatStats,
  type MemoryExtractionController,
  type SubagentRuntime,
  type SummarizationOrchestrator,
  type WorkerResourceLock,
  type SummarizableEntry,
} from './engine/index.js';
import type { PromptAssembler } from './prompt-assembler.js';
import type { ChatMessage } from './providers/types.js';
import type { ModelRouter } from './router.js';
import type { ToolRunner } from './tools.js';
import type {
  ContextObservations,
  PrefixCacheStatus,
  PrefixBreakReason,
  WorkerContextSnapshot,
} from './context-observations.js';
import type { WorkerActivity } from './worker-activity.js';
import { computeActiveTranscriptWindow, type ChatHistory, type ResolvePromptBoxEnv } from './chat-history.js';
import type { SummaryStreams } from './summary-streams.js';
import { loadModelVisibleActiveTranscript } from './transcript-filter.js';
import type { WorkerDelegation } from './worker-delegation.js';

interface ContextMaintenanceDeps {
  db: HostDatabase;
  bus: EventBus;
  router: ModelRouter;
  observations: ContextObservations;
  workerActivity: WorkerActivity;
  prompts: PromptAssembler;
  tools: ToolRunner;
  subagents: SubagentRuntime;
  workerResourceLock: WorkerResourceLock;
  memoryExtractor: MemoryExtractionController;
  summarizer: SummarizationOrchestrator;
  compactTimestamps: CompactionHistory;
  isDemoLlmMode: () => boolean;
  resolvePromptBoxEnv: ResolvePromptBoxEnv;
  invalidateSentPrefixState: (agentId: string) => void;
  interruptAgentRun: (agentId: string) => void;
  history: ChatHistory;
  summaries: SummaryStreams;
  delegation: WorkerDelegation;
}

/** Inspect context usage and compact main or worker history through the shared summarizer. */
export class ContextMaintenance {
  constructor(private readonly deps: ContextMaintenanceDeps) {}

  /* ------------------------- Context Inspection -------------------------- */

  inspectContext(agentId: string, includeItems = false, category = 'all', opts?: { workerId?: string }) {
    const candidates = this.deps.router.resolveCandidates(agentId);
    const contextWindowTokens = candidates[0]?.contextWindowTokens ?? 128_000;
    const summaryThresholdTokens = autoCompactionThreshold(candidates[0], this.deps.router.getCompactionDefaults?.());
    const allEntries = this.deps.db.getTranscriptTail(agentId, undefined, 500).entries;
    const agent = this.deps.db.getAgentRecord(agentId);

    const allPermittedTools = this.deps.tools.getToolsForAgent(agentId, {
      conversationAgentId: agentId,
      userId: agent?.ownerUserId,
    });
    const activated = this.deps.history.getEffectiveActivatedTools(agentId, undefined, { includeBgControls: false });
    const options = agent
      ? this.deps.history.getDeferredPartitionOptions(agentId, agent, false)
      : { enabled: process.env.ROKBOT_DEFERRED_TOOLS !== '0', hideHeavyTools: false };
    const partitionedTools = partitionDeferredTools(allPermittedTools, activated, options);
    const catalog = activated.size
      ? partitionDeferredTools(allPermittedTools, new Set(), options).deferredCatalog
      : partitionedTools.deferredCatalog;
    const offeredTools = partitionedTools.activeTools;
    const deferredCount = partitionedTools.deferredTools.length;

    // 1) Measure real assembled system prompt tokens + active offered tool schema tokens
    let systemPromptTokens = 0;
    if (agent) {
      const assembled = this.deps.prompts.assemble({
        role: 'parent',
        speaker: agent,
        conversation: agent,
        userId: agent.ownerUserId,
        isGroup: agent.isGroup,
        ...this.deps.resolvePromptBoxEnv(agentId, agent.ownerUserId, allPermittedTools),
        extraRuntimeSections: this.deps.history.buildExtraRuntimeSections(agentId, catalog, {
          speaker: agent,
        }),
      });
      systemPromptTokens = estimateTextTokens(assembled.prompt);
    }

    const toolSchemaTokens = offeredTools.length > 0 ? estimateTextTokens(JSON.stringify(offeredTools)) : 0;

    const latestCmp = this.deps.db.getLatestActiveCompaction(agentId);
    const lastCompactionAtMs = latestCmp?.timestampMs ?? null;
    const activeEntries = loadModelVisibleActiveTranscript(
      this.deps.db,
      agentId,
      latestCmp ? (latestCmp.compactedThroughSeq ?? latestCmp.seq) : 0,
      Math.max(500, computeActiveTranscriptWindow(contextWindowTokens).limit),
    );

    let systemTokens = systemPromptTokens;
    let conversationTokens = 0;
    let toolResultTokens = 0;
    let reasoningTokens = 0;
    let visibleEntryCount = 0;
    const items: { id: string; kind: string; category: string; tokens: number; preview: string }[] = [];

    if (includeItems && (category === 'all' || category === 'system') && systemPromptTokens > 0) {
      items.push({
        id: 'system-prompt',
        kind: 'system-prompt',
        category: 'system',
        tokens: systemPromptTokens,
        preview: 'Assembled system prompt (role, policy, profile, memory, skills, environment)',
      });
    }
    if (includeItems && (category === 'all' || category === 'tools') && toolSchemaTokens > 0) {
      items.push({
        id: 'tool-schemas',
        kind: 'tool-schemas',
        category: 'tools',
        tokens: toolSchemaTokens,
        preview:
          deferredCount > 0
            ? `工具定义 (${offeredTools.length} active / ${allPermittedTools.length} total, ${deferredCount} deferred): ${offeredTools.slice(0, 12).map((t) => t.name).join(', ')}${offeredTools.length > 12 ? ', ...' : ''}`
            : `工具定义 (${offeredTools.length}): ${offeredTools.slice(0, 12).map((t) => t.name).join(', ')}${offeredTools.length > 12 ? ', ...' : ''}`,
      });
    }

    if (latestCmp) {
      const sumText = formatCompactionSummaryForInjection(latestCmp);
      const cmpTok = Math.max(1, estimateTextTokens(sumText));
      systemTokens += cmpTok;
      if (includeItems && (category === 'all' || category === 'system')) {
        items.push({
          id: latestCmp.id ?? '',
          kind: 'context-compaction',
          category: 'system',
          tokens: cmpTok,
          preview: sumText.slice(0, 120),
        });
      }
    }

    for (const e of activeEntries) {
      if ((e as { branched?: boolean }).branched) continue;
      if (e.kind === 'turn-started' || e.kind === 'turn-ended' || e.kind === 'runtime-context') continue;
      visibleEntryCount += 1;
      const jsonStr = JSON.stringify(e);
      let tok = Math.max(1, estimateTextTokens(jsonStr));
      let cat = 'other';
      if (e.kind === 'message') {
        const role = (e as { role?: string }).role;
        if (role === 'system') {
          systemTokens += tok;
          cat = 'system';
        } else {
          conversationTokens += tok;
          cat = 'conversation';
        }
      } else if (e.kind === 'send-message' || e.kind === 'agent-message' || e.kind === 'voice-call') {
        conversationTokens += tok;
        cat = 'conversation';
      } else if (e.kind === 'user-attachment') {
        const uAtt = e as { mimeType?: unknown; mime_type?: unknown; attachment?: { mimeType?: unknown; mime_type?: unknown } };
        const mime = String(uAtt.mimeType ?? uAtt.mime_type ?? uAtt.attachment?.mimeType ?? uAtt.attachment?.mime_type ?? '');
        if (mime.startsWith('image/')) tok += 1024;
        conversationTokens += tok;
        cat = 'conversation';
      } else if (e.kind === 'tool-call' || e.kind === 'tool-result') {
        toolResultTokens += tok;
        cat = 'toolResults';
      } else if (e.kind === 'reasoning') {
        reasoningTokens += tok;
        cat = 'reasoning';
      }

      if (includeItems && (category === 'all' || category === cat)) {
        items.push({
          id: e.id ?? '',
          kind: e.kind,
          category: cat,
          tokens: tok,
          preview: jsonStr.slice(0, 120),
        });
      }
    }

    const estTotal = systemTokens + toolSchemaTokens + conversationTokens + toolResultTokens + reasoningTokens;
    const obs = this.deps.observations.lastObservedContext.get(agentId);
    const minPlausibleLiveTokens = Math.floor((systemPromptTokens + toolSchemaTokens) * 0.5);
    const useLive =
      Boolean(obs && obs.inputTokens > 0 && obs.inputTokens >= minPlausibleLiveTokens) &&
      (lastCompactionAtMs === null || (obs?.observedAtMs ?? 0) >= lastCompactionAtMs);

    let outSystem = systemTokens;
    let outTools = toolSchemaTokens;
    let outConversation = conversationTokens;
    let outToolResults = toolResultTokens;
    let outReasoning = reasoningTokens;
    let usedTokens = estTotal;
    let source: 'live' | 'estimated' = 'estimated';
    let observedAt: number | null = null;
    let promptCache: {
      supported: boolean;
      hitRatePercent: number;
      uncachedInputTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
      hitRatio: number;
      status?: PrefixCacheStatus;
      breakReason?: PrefixBreakReason;
      rebuildReason?: ContextRebuildReason;
    } = {
      supported: false,
      hitRatePercent: 0,
      uncachedInputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      hitRatio: 0,
    };

    if (useLive && obs) {
      usedTokens = obs.inputTokens;
      source = 'live';
      observedAt = obs.observedAtMs;
      const hitRatio = obs.inputTokens > 0 ? Number((obs.cacheReadTokens / obs.inputTokens).toFixed(4)) : 0;
      promptCache = {
        supported: obs.cacheReadTokens > 0 || obs.cacheWriteTokens > 0 || obs.inputTokens > 0,
        hitRatePercent: Number((hitRatio * 100).toFixed(1)),
        uncachedInputTokens: Math.max(0, obs.inputTokens - obs.cacheReadTokens),
        cacheReadTokens: obs.cacheReadTokens,
        cacheWriteTokens: obs.cacheWriteTokens,
        hitRatio,
        ...(obs.cacheStatus !== undefined ? { status: obs.cacheStatus } : {}),
        ...(obs.cacheBreakReason !== undefined ? { breakReason: obs.cacheBreakReason } : {}),
        ...(obs.rebuildReason ? { rebuildReason: obs.rebuildReason } : {}),
      };
      const buckets: Array<{ key: 'system' | 'tools' | 'conversation' | 'toolResults' | 'reasoning'; est: number }> = [
        { key: 'system', est: systemTokens },
        { key: 'tools', est: toolSchemaTokens },
        { key: 'conversation', est: conversationTokens },
        { key: 'toolResults', est: toolResultTokens },
        { key: 'reasoning', est: reasoningTokens },
      ];
      const activeBuckets = buckets.filter((b) => b.est > 0);
      if (estTotal > 0 && activeBuckets.length > 0) {
        const allocated = activeBuckets.map((b) => {
          const exact = (b.est / estTotal) * obs.inputTokens;
          const floor = Math.floor(exact);
          return { key: b.key, val: floor, rem: exact - floor };
        });
        let leftover = obs.inputTokens - allocated.reduce((s, a) => s + a.val, 0);
        allocated.sort((a, b) => b.rem - a.rem);
        for (let i = 0; i < allocated.length && leftover > 0; i++) {
          allocated[i]!.val += 1;
          leftover -= 1;
        }
        outSystem = 0;
        outTools = 0;
        outConversation = 0;
        outToolResults = 0;
        outReasoning = 0;
        for (const a of allocated) {
          if (a.key === 'system') outSystem = a.val;
          else if (a.key === 'tools') outTools = a.val;
          else if (a.key === 'conversation') outConversation = a.val;
          else if (a.key === 'toolResults') outToolResults = a.val;
          else if (a.key === 'reasoning') outReasoning = a.val;
        }
      } else {
        outSystem = obs.inputTokens;
        outTools = 0;
        outConversation = 0;
        outToolResults = 0;
        outReasoning = 0;
      }
    }

    const effectiveWindow = useLive && obs?.contextWindowTokens ? obs.contextWindowTokens : contextWindowTokens;
    const usagePercent = effectiveWindow > 0 ? Math.min(100, Math.round((usedTokens / effectiveWindow) * 100)) : 0;
    const health: 'ok' | 'warn' | 'critical' =
      usagePercent >= 90 ? 'critical' : usagePercent >= 75 ? 'warn' : 'ok';
    const primary = candidates[0];
    const model = obs?.model || primary?.model || '';
    const providerName = obs?.providerName || primary?.providerConfig?.name || primary?.providerId || '';
    const apiFormat = obs?.apiFormat || primary?.providerConfig?.apiFormat || primary?.provider?.apiFormat || '';

    const legacyToolBloat: LegacyToolBloatStats = analyzeLegacyToolBloat(activeEntries);
    const stickyWorker = this.deps.delegation.getRecentStickyWorker(agentId);
    const stickyWorkerId = stickyWorker?.subagentId ?? null;
    const workerMap = new Map<string, WorkerContextSnapshot>();
    const liveSubs = this.deps.subagents
      .listSubagents(agentId)
      .concat(
        this.deps.subagents
          .listRunningForConversation(agentId, { excludeOrigin: 'voice' })
          .filter((r) => r.parentAgentId !== agentId),
      );
    const persistedSubs = this.deps.db.db.open
      ? this.deps.db.listSubagentSessionsForConversation(agentId, 16)
      : [];
    const workerCandidates = this.deps.router.resolveCandidates(agentId, 'subagent');
    const autoCompactWorker = autoCompactionThreshold(workerCandidates[0], this.deps.router.getCompactionDefaults?.()) > 0;
    const resolveWorkerWindow = (modelName: string | undefined): number => {
      if (modelName) {
        const matched = workerCandidates.find((c) => c.model === modelName);
        if (matched?.contextWindowTokens) return matched.contextWindowTokens;
      }
      return candidates[0]?.contextWindowTokens ?? 128_000;
    };

    const subUsageMap = this.deps.db.db.open ? this.deps.db.getSubagentUsageTotals(agentId) : new Map();
    const analyzeWorkerMessages = (
      msgs: ChatMessage[],
      wantItems: boolean,
      catFilter: string,
    ): {
      breakdown: { system: number; tools: number; conversation: number; toolResults: number };
      items: Array<{
        id: string;
        category: string;
        title: string;
        subtitle: string;
        tokens: number;
        charCount: number;
        truncated: boolean;
        preview: string;
        content: string;
      }>;
    } => {
      let wSys = 0;
      let wConv = 0;
      let wToolRes = 0;
      const wItems: Array<{
        id: string;
        category: string;
        title: string;
        subtitle: string;
        tokens: number;
        charCount: number;
        truncated: boolean;
        preview: string;
        content: string;
      }> = [];
      msgs.forEach((m, idx) => {
        const text = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '');
        const tok = Math.max(1, estimateTextTokens(text));
        const cat =
          m.role === 'system'
            ? 'system'
            : m.role === 'tool'
              ? 'toolResults'
              : 'conversation';
        if (cat === 'system') wSys += tok;
        else if (cat === 'toolResults') wToolRes += tok;
        else wConv += tok;
        if (wantItems && (catFilter === 'all' || catFilter === cat)) {
          const preview = text.replace(/\s+/g, ' ').trim().slice(0, 180);
          wItems.push({
            id: `wmsg-${idx}`,
            category: cat,
            title:
              m.role === 'system'
                ? 'System Prompt'
                : m.role === 'tool'
                  ? `Tool Result`
                  : m.role === 'assistant'
                    ? 'Assistant'
                    : 'User',
            subtitle: m.role,
            tokens: tok,
            charCount: text.length,
            truncated: text.length > 4000,
            preview,
            content: text.slice(0, 4000),
          });
        }
      });
      return {
        breakdown: {
          system: wSys,
          tools: 0,
          conversation: wConv,
          toolResults: wToolRes,
        },
        items: wItems,
      };
    };

    let selectedWorkerItems:
      | Array<{
          id: string;
          category: string;
          title: string;
          subtitle: string;
          tokens: number;
          charCount: number;
          truncated: boolean;
          preview: string;
          content: string;
        }>
      | undefined;

    for (const s of persistedSubs) {
      let msgCount = 0;
      let estTokens = 0;
      let parsedMsgs: ChatMessage[] = [];
      if (s.messagesJson && s.messagesJson.length > 2) {
        try {
          const parsed = JSON.parse(s.messagesJson) as unknown;
          if (Array.isArray(parsed)) {
            parsedMsgs = parsed as ChatMessage[];
            msgCount = parsedMsgs.length;
            estTokens = estimateChatMessagesSize(parsedMsgs).tokens;
          }
        } catch {
          msgCount = 0;
          estTokens = 0;
        }
      }
      const wantItems = Boolean(includeItems && opts?.workerId && opts.workerId === s.id);
      const analyzed = analyzeWorkerMessages(parsedMsgs, wantItems, category);
      if (wantItems) {
        selectedWorkerItems = analyzed.items;
      }
      const usageTotals = subUsageMap.get(s.id);
      const wObs = this.deps.observations.lastObservedWorkerContext.get(s.id);
      const win = wObs?.contextWindowTokens || resolveWorkerWindow(s.model);
      const used = wObs?.inputTokens && wObs.inputTokens > 0 ? wObs.inputTokens : estTokens;
      const pct = win > 0 ? Math.min(100, Math.round((used / win) * 100)) : 0;
      const cacheRead = wObs?.cacheReadTokens ?? 0;
      const cacheWrite = wObs?.cacheWriteTokens ?? 0;
      workerMap.set(s.id, {
        subagentId: s.id,
        subagentType: s.subagentType,
        status: s.status,
        isSticky: stickyWorkerId === s.id,
        model: wObs?.model || s.model || '',
        usedTokens: used,
        contextWindowTokens: win,
        remainingTokens: Math.max(0, win - used),
        usagePercent: pct,
        health: pct >= 90 ? 'critical' : pct >= 75 ? 'warn' : 'ok',
        source: wObs && wObs.inputTokens > 0 ? 'live' : 'estimated',
        inFlight: Boolean(wObs?.inFlight || s.status === 'running'),
        stepsCompleted: s.stepsCompleted,
        messageCount: msgCount,
        promptPreview: s.prompt.replace(/\s+/g, ' ').trim().slice(0, 100),
        promptCache: {
          cacheReadTokens: cacheRead,
          cacheWriteTokens: cacheWrite,
          hitRatio: used > 0 && cacheRead > 0 ? Number((cacheRead / used).toFixed(4)) : 0,
        },
        breakdown: analyzed.breakdown,
        ...(usageTotals ? { usageTotals } : {}),
        ...(s.worktreeBranch ? { worktreeBranch: s.worktreeBranch } : {}),
        startedAtMs: s.startedAtMs,
        ...(s.endedAtMs ? { endedAtMs: s.endedAtMs } : {}),
        updatedAtMs: s.updatedAtMs,
      });
    }

    for (const r of liveSubs) {
      const existing = workerMap.get(r.id);
      const wObs = this.deps.observations.lastObservedWorkerContext.get(r.id);
      const win = wObs?.contextWindowTokens || existing?.contextWindowTokens || resolveWorkerWindow(r.model);
      const used = wObs?.inputTokens && wObs.inputTokens > 0 ? wObs.inputTokens : existing?.usedTokens ?? 0;
      const pct = win > 0 ? Math.min(100, Math.round((used / win) * 100)) : 0;
      const cacheRead = wObs?.cacheReadTokens ?? existing?.promptCache.cacheReadTokens ?? 0;
      const cacheWrite = wObs?.cacheWriteTokens ?? existing?.promptCache.cacheWriteTokens ?? 0;
      workerMap.set(r.id, {
        subagentId: r.id,
        subagentType: r.subagentType,
        status: r.status,
        isSticky: stickyWorkerId === r.id,
        model: wObs?.model || r.model || existing?.model || '',
        usedTokens: used,
        contextWindowTokens: win,
        remainingTokens: Math.max(0, win - used),
        usagePercent: pct,
        health: pct >= 90 ? 'critical' : pct >= 75 ? 'warn' : 'ok',
        source: wObs && wObs.inputTokens > 0 ? 'live' : existing?.source ?? 'estimated',
        inFlight: Boolean(r.status === 'running' || wObs?.inFlight),
        stepsCompleted: Math.max(r.stepsCompleted, existing?.stepsCompleted ?? 0),
        messageCount: existing?.messageCount ?? 0,
        promptPreview: r.prompt.replace(/\s+/g, ' ').trim().slice(0, 100),
        promptCache: {
          cacheReadTokens: cacheRead,
          cacheWriteTokens: cacheWrite,
          hitRatio: used > 0 && cacheRead > 0 ? Number((cacheRead / used).toFixed(4)) : 0,
        },
        ...(existing?.breakdown ? { breakdown: existing.breakdown } : {}),
        ...(existing?.usageTotals ? { usageTotals: existing.usageTotals } : {}),
        ...(existing?.worktreeBranch ? { worktreeBranch: existing.worktreeBranch } : {}),
        startedAtMs: r.startedAtMs,
        ...(r.endedAtMs ? { endedAtMs: r.endedAtMs } : {}),
        updatedAtMs: Math.max(existing?.updatedAtMs ?? 0, r.endedAtMs ?? r.startedAtMs),
      });
    }

    const workers = [...workerMap.values()]
      .sort((a, b) => {
        if (a.status === 'running' && b.status !== 'running') return -1;
        if (b.status === 'running' && a.status !== 'running') return 1;
        if (a.isSticky && !b.isSticky) return -1;
        if (b.isSticky && !a.isSticky) return 1;
        return b.updatedAtMs - a.updatedAtMs;
      })
      .slice(0, 12);

    const maxWorker = workers.reduce<WorkerContextSnapshot | null>(
      (best, w) => (!best || w.usagePercent > best.usagePercent ? w : best),
      null,
    );
    const maxWorkerUsagePercent = maxWorker?.usagePercent ?? 0;
    const maxUsagePercent = Math.max(usagePercent, maxWorkerUsagePercent);
    const aggregate = {
      mainUsagePercent: usagePercent,
      mainHealth: health,
      workerCount: workers.length,
      activeWorkerCount: workers.filter((w) => w.status === 'running').length,
      stickyWorkerCount: workers.filter((w) => w.isSticky).length,
      maxWorkerUsagePercent,
      maxUsagePercent,
      totalUsedTokens: usedTokens + workers.reduce((s, w) => s + w.usedTokens, 0),
      overallHealth: (maxUsagePercent >= 90 ? 'critical' : maxUsagePercent >= 75 ? 'warn' : 'ok') as
        | 'ok'
        | 'warn'
        | 'critical',
      highestWorkerId: maxWorker?.subagentId ?? null,
    };

    return {
      agentId,
      usedTokens,
      contextWindowTokens: effectiveWindow,
      remainingTokens: Math.max(0, effectiveWindow - usedTokens),
      usagePercent,
      health,
      source,
      observedAt,
      inFlight: Boolean(obs?.inFlight),
      model,
      providerName,
      apiFormat,
      promptCache,
      breakdown: {
        system: outSystem,
        tools: outTools,
        conversation: outConversation,
        toolResults: outToolResults,
        ...(outReasoning > 0 ? { reasoning: outReasoning } : {}),
      },
      compaction: {
        lastCompactedAtMs: lastCompactionAtMs,
        entryCount: visibleEntryCount,
        thresholdTokens: summaryThresholdTokens,
        workerPolicy: {
          resumeThresholdPercent: 70,
          stepThresholdPercent: 78,
          idleCompactionEnabled: summaryThresholdTokens > 0 && autoCompactWorker,
          overflowRetryEnabled: autoCompactWorker,
        },
      },
      aggregate,
      legacyToolBloat,
      stickyWorkerId,
      workers,
      lastForkParity: this.deps.observations.lastForkParityByAgent.get(agentId) ?? null,
      microCompaction: this.deps.observations.lastMicroCompactionByAgent.get(agentId) ?? null,
      ...(opts?.workerId ? { selectedWorkerId: opts.workerId } : {}),
      ...(selectedWorkerItems ? { workerItems: selectedWorkerItems } : {}),
      ...(includeItems ? { items } : {}),
    };
  }

  /**
   * Non-destructively split & slim heavy historical tool-call / tool-result bursts
   * out of a Bot's live main-thread context while preserving all visual chat history.
   */
  async slimLegacyContext(
    agentId: string,
    opts?: { keepRecentMessages?: number; archiveToSubagentHistory?: boolean },
  ) {
    return this.deps.compactTimestamps.run(agentId, async (now, record) => {
      const agent = this.deps.db.getAgentRecord(agentId);
      if (!agent) throw new HttpError(404, `unknown agent: ${agentId}`);

      const before = this.inspectContext(agentId, false);
      const latestCmp = this.deps.db.getLatestActiveCompaction(agentId);
      const boundary = latestCmp ? (latestCmp.compactedThroughSeq ?? latestCmp.seq) : 0;
      const activeEntries = loadModelVisibleActiveTranscript(this.deps.db, agentId, boundary, 2000);
      const keepRecentMessages = opts?.keepRecentMessages ?? 12;
      const splitSeq = findSafeSlimSplitSeq(activeEntries, keepRecentMessages);

      if (splitSeq <= 0) {
        return {
          ok: true,
          slimmed: false,
          reason: 'already-slim',
          archivedEntriesCount: 0,
          archivedToolEntries: 0,
          tokensBefore: before.usedTokens,
          tokensAfter: before.usedTokens,
          savedTokens: 0,
          snapshot: before,
        };
      }

      record();

      const archived = activeEntries.filter((e) => typeof e.seq === 'number' && e.seq <= splitSeq);
      const priorSummary = latestCmp?.summary?.trim() || undefined;
      const priorAnchored = latestCmp?.anchoredSummary;
      const det = buildSlimmedHistorySummary(archived, { priorSummary });
      const fallbackAnchored = priorAnchored
        ? buildAnchoredFallbackResult({
            extractiveBody: buildSlimmedHistorySummary(archived).summary,
            priorSummary,
            priorAnchored,
          })
        : null;
      let summary = fallbackAnchored ? fallbackAnchored.summary : det.summary;
      let anchoredSummary: AnchoredCompactionSummary | undefined = fallbackAnchored?.anchoredSummary;
      if (!this.deps.isDemoLlmMode() && archived.length >= 8) {
        try {
          const res = await this.deps.summarizer.summarizeNow({
            agentId,
            entries: archived as unknown as SummarizableEntry[],
            ...(priorSummary ? { priorSummary } : {}),
            ...(priorAnchored ? { priorAnchored } : {}),
            tokensBefore: before.usedTokens,
            useLlm: true,
            warmPrefix: this.deps.history.buildWarmCompactionPrefix(agentId),
            streamSummaryFn: (p) => this.deps.summaries.streamSummaryText(p),
            fallbackSummary: summary,
            ...(anchoredSummary ? { fallbackAnchored: anchoredSummary } : {}),
          });
          if (res.summary?.trim()) {
            summary = res.summary.trim();
            anchoredSummary = res.anchoredSummary;
          }
        } catch {
          // Keep computed fallback summary & anchoredSummary.
        }
      }

      if (opts?.archiveToSubagentHistory !== false && det.archivedToolEntries > 0 && this.deps.db.db.open) {
        this.deps.db.upsertSubagentSession({
          id: `sub-archived-${uuid().slice(0, 8)}`,
          parentAgentId: agentId,
          conversationAgentId: agentId,
          subagentType: 'generalPurpose',
          prompt: '[Archived main-thread tool history]',
          status: 'archived',
          messagesJson: '[]',
          result: summary.slice(0, 16_000),
          stepsCompleted: det.archivedToolEntries,
          tokensUsed: before.breakdown.toolResults,
          background: true,
          startedAtMs: now,
          endedAtMs: now,
        });
      }

      const tokensAfterEstimate = Math.max(200, Math.ceil(summary.length / 4) + 180);
      const entry = this.deps.db.appendTranscriptEntry(agentId, {
        kind: 'context-compaction',
        id: `slim-${uuid().slice(0, 12)}`,
        summary,
        ...(anchoredSummary ? { anchoredSummary } : {}),
        isSummary: true,
        compactedThroughSeq: splitSeq,
        slimmedTools: true,
        archivedToolEntries: det.archivedToolEntries,
        compactedEntriesCount: archived.length,
        tokensBefore: before.usedTokens,
        tokensAfter: tokensAfterEstimate,
        forced: true,
        timestampMs: now,
      } as unknown as TolerantTranscriptEntry);

      this.deps.observations.lastObservedContext.delete(agentId);
      this.deps.invalidateSentPrefixState(agentId);
      this.deps.bus.publish(
        'transcript',
        { type: 'appended', agentId, entry },
        { ownerUserId: agent.ownerUserId, agentId },
      );

      const after = this.inspectContext(agentId, false);
      return {
        ok: true,
        slimmed: true,
        splitSeq,
        archivedEntriesCount: archived.length,
        archivedToolEntries: det.archivedToolEntries,
        tokensBefore: before.usedTokens,
        tokensAfter: after.usedTokens,
        savedTokens: Math.max(0, before.usedTokens - after.usedTokens),
        snapshot: after,
        message: summary,
      };
    });
  }

  /**
   * Compact a persisted worker/sticky-subagent session independently of the main thread.
   */
  async compactWorkerContext(
    agentId: string,
    subagentId: string,
    opts?: { useLlm?: boolean },
  ) {
    const live = this.deps.subagents.getSubagent(subagentId);
    if (live && live.status === 'running') {
      throw new HttpError(409, `worker ${subagentId} is currently running; stop it before compacting`);
    }
    const session = this.deps.db.getSubagentSession(subagentId);
    if (!session) throw new HttpError(404, `worker session not found: ${subagentId}`);
    if (session.conversationAgentId !== agentId && session.parentAgentId !== agentId) {
      throw new HttpError(403, 'forbidden');
    }
    if (session.status === 'running') {
      throw new HttpError(409, `worker ${subagentId} is currently running; stop it before compacting`);
    }

    let msgs: ChatMessage[] = [];
    try {
      const parsed = JSON.parse(session.messagesJson) as unknown;
      if (Array.isArray(parsed)) msgs = parsed as ChatMessage[];
    } catch {
      msgs = [];
    }
    const tokensBefore = estimateChatMessagesSize(msgs).tokens;
    if (msgs.length <= 5) {
      return {
        ok: true,
        subagentId,
        compacted: false,
        reason: 'too-short',
        tokensBefore,
        tokensAfter: tokensBefore,
        messageCountBefore: msgs.length,
        messageCountAfter: msgs.length,
        snapshot: this.inspectContext(agentId, false),
      };
    }

    const useLlm = opts?.useLlm ?? !this.deps.isDemoLlmMode();
    const compacted = await compactMessagesInPlaceForOverflow({
      agentId,
      messages: msgs,
      attempt: 1,
      summarizer: this.deps.summarizer,
      useLlm,
      streamSummaryFn: useLlm ? (p) => this.deps.summaries.streamSummaryText(p) : undefined,
    });

    if (!compacted) {
      return {
        ok: true,
        subagentId,
        compacted: false,
        reason: 'no-op',
        tokensBefore,
        tokensAfter: tokensBefore,
        messageCountBefore: msgs.length,
        messageCountAfter: msgs.length,
        snapshot: this.inspectContext(agentId, false),
      };
    }

    const tokensAfter = estimateChatMessagesSize(compacted.messages).tokens;
    this.deps.db.upsertSubagentSession({
      id: session.id,
      parentAgentId: session.parentAgentId,
      conversationAgentId: session.conversationAgentId,
      subagentType: session.subagentType,
      prompt: session.prompt,
      status: session.status,
      ...(session.model ? { model: session.model } : {}),
      messagesJson: JSON.stringify(compacted.messages),
      ...(session.result !== undefined ? { result: session.result } : {}),
      ...(session.error !== undefined ? { error: session.error } : {}),
      stepsCompleted: session.stepsCompleted,
      tokensUsed: tokensAfter,
      ...(session.worktreePath ? { worktreePath: session.worktreePath } : {}),
      ...(session.worktreeBranch ? { worktreeBranch: session.worktreeBranch } : {}),
      ...(session.baseCommit ? { baseCommit: session.baseCommit } : {}),
      background: session.background,
      startedAtMs: session.startedAtMs,
      ...(session.endedAtMs !== undefined ? { endedAtMs: session.endedAtMs } : {}),
    });
    this.deps.observations.lastObservedWorkerContext.delete(subagentId);

    return {
      ok: true,
      subagentId,
      compacted: true,
      tokensBefore,
      tokensAfter,
      messageCountBefore: msgs.length,
      messageCountAfter: compacted.messages.length,
      snapshot: this.inspectContext(agentId, false),
    };
  }

  /**
   * Reset/retire a specific worker session (or clear the conversation's sticky worker binding).
   */
  async compactIdleWorkersForAgent(agentId: string, thresholdPercent = 65): Promise<number> {
    if (!this.deps.db.db.open) return 0;
    const persisted = this.deps.db.listSubagentSessionsForConversation(agentId, 20);
    let compactedCount = 0;
    for (const s of persisted) {
      if (s.status === 'running') continue;
      const live = this.deps.subagents.getSubagent(s.id);
      if (live && live.status === 'running') continue;
      let msgs: ChatMessage[] = [];
      try {
        const parsed = JSON.parse(s.messagesJson) as unknown;
        if (Array.isArray(parsed)) msgs = parsed as ChatMessage[];
      } catch {
        continue;
      }
      if (msgs.length <= 5) continue;
      const workerCandidates = this.deps.router.resolveCandidates(agentId, 'subagent');
      const candidate = workerCandidates.find((c) => c.model === s.model) ?? workerCandidates[0];
      if (autoCompactionThreshold(candidate, this.deps.router.getCompactionDefaults?.()) === 0) continue;
      const win = candidate?.contextWindowTokens ?? 128_000;
      const est = estimateChatMessagesSize(msgs).tokens;
      const pct = win > 0 ? (est / win) * 100 : 0;
      if (pct < thresholdPercent) continue;
      try {
        const res = await this.compactWorkerContext(agentId, s.id, { useLlm: !this.deps.isDemoLlmMode() });
        if (res.compacted) compactedCount += 1;
      } catch {
        // non-fatal
      }
    }
    return compactedCount;
  }

  async compactAllWorkers(agentId: string, opts?: { useLlm?: boolean }) {
    const persisted = this.deps.db.db.open ? this.deps.db.listSubagentSessionsForConversation(agentId, 24) : [];
    let compactedCount = 0;
    let skippedCount = 0;
    const results: Array<{ subagentId: string; compacted: boolean; reason?: string }> = [];
    for (const s of persisted) {
      const live = this.deps.subagents.getSubagent(s.id);
      if (s.status === 'running' || live?.status === 'running') {
        skippedCount += 1;
        results.push({ subagentId: s.id, compacted: false, reason: 'running' });
        continue;
      }
      try {
        const res = await this.compactWorkerContext(agentId, s.id, opts);
        if (res.compacted) compactedCount += 1;
        else skippedCount += 1;
        results.push({
          subagentId: s.id,
          compacted: res.compacted,
          ...(res.reason ? { reason: res.reason } : {}),
        });
      } catch {
        skippedCount += 1;
        results.push({ subagentId: s.id, compacted: false, reason: 'error' });
      }
    }
    return {
      ok: true,
      compactedCount,
      skippedCount,
      results,
      snapshot: this.inspectContext(agentId, false),
    };
  }

  async compactScopedContext(
    agentId: string,
    scope: 'main' | 'workers' | 'all' = 'main',
    opts?: { force?: boolean; resetIdleWorkers?: boolean },
  ) {
    if (scope === 'workers') {
      return await this.compactAllWorkers(agentId);
    }
    const mainRes = await this.compactContext(agentId, opts?.force !== false);
    if (scope === 'all') {
      let resetWorkersCount = 0;
      if (opts?.resetIdleWorkers !== false && this.deps.db.db.open) {
        const persisted = this.deps.db.listSubagentSessionsForConversation(agentId, 40);
        for (const s of persisted) {
          const live = this.deps.subagents.getSubagent(s.id);
          if (s.status === 'running' || live?.status === 'running') continue;
          this.deps.workerResourceLock.release(s.id);
          this.deps.observations.lastObservedWorkerContext.delete(s.id);
          this.deps.db.deleteSubagentSession(s.id);
          resetWorkersCount += 1;
        }
        this.deps.workerActivity.lastStickyWorkerByConv.delete(agentId);
      }
      return {
        ...mainRes,
        scope: 'all' as const,
        resetWorkersCount,
        snapshot: this.inspectContext(agentId, false),
      };
    }
    return {
      ...mainRes,
      scope: 'main' as const,
    };
  }

  resetWorkerContext(agentId: string, subagentId?: string) {
    if (subagentId) {
      const live = this.deps.subagents.getSubagent(subagentId);
      if (live && live.conversationAgentId !== agentId && live.parentAgentId !== agentId) {
        throw new HttpError(403, 'forbidden');
      }
      const session = this.deps.db.getSubagentSession(subagentId);
      if (session && session.conversationAgentId !== agentId && session.parentAgentId !== agentId) {
        throw new HttpError(403, 'forbidden');
      }
      if (live && live.status === 'running') {
        this.deps.subagents.abortSubagent(subagentId, 'worker context reset', agentId);
      }
      this.deps.workerResourceLock.release(subagentId);
      this.deps.observations.lastObservedWorkerContext.delete(subagentId);
      this.deps.db.deleteSubagentSession(subagentId);
      const sticky = this.deps.workerActivity.lastStickyWorkerByConv.get(agentId);
      if (sticky?.subagentId === subagentId) {
        this.deps.workerActivity.lastStickyWorkerByConv.delete(agentId);
      }
    } else {
      this.deps.workerActivity.lastStickyWorkerByConv.delete(agentId);
    }

    return {
      ok: true,
      resetSubagentId: subagentId ?? null,
      snapshot: this.inspectContext(agentId, false),
    };
  }

  async compactContext(agentId: string, force = true) {
    return this.deps.compactTimestamps.run(agentId, async (now, record) => {
      const agent = this.deps.db.getAgentRecord(agentId);
      if (!agent) throw new HttpError(404, `unknown agent: ${agentId}`);

      record();
      let interruptedActiveRun = false;
      if (agent.isRunning) {
        this.deps.interruptAgentRun(agentId);
        interruptedActiveRun = true;
      }

      const before = this.inspectContext(agentId, false);
      await this.deps.memoryExtractor.flushBeforeCompaction(agentId);
      const latestCmp = this.deps.db.getLatestActiveCompaction(agentId);
      const boundary = latestCmp ? (latestCmp.compactedThroughSeq ?? latestCmp.seq) : 0;
      const entries = loadModelVisibleActiveTranscript(this.deps.db, agentId, boundary, 500, {
        excludeTurnMarkers: true,
      });
      if (entries.length === 0) {
        return {
          ok: true,
          compacted: false,
          interruptedActiveRun,
          snapshot: before,
          message: latestCmp?.summary ?? '',
        };
      }
      const compactedThroughSeq = entries.reduce(
        (maxSeq, item) => (typeof item.seq === 'number' && item.seq > maxSeq ? item.seq : maxSeq),
        boundary,
      );
      const priorSummary = latestCmp?.summary?.trim() || undefined;
      const priorAnchored = latestCmp?.anchoredSummary;
      const fallbackResult = buildAnchoredFallbackResult({
        extractiveBody: `Compacted ${entries.length} ${priorSummary || priorAnchored ? 'additional ' : ''}entries (${before.usedTokens} tokens).`,
        priorSummary,
        priorAnchored,
      });
      const { summary, anchoredSummary } = await this.deps.summarizer.summarizeNow({
        agentId,
        entries: entries as unknown as SummarizableEntry[],
        ...(priorSummary ? { priorSummary } : {}),
        ...(priorAnchored ? { priorAnchored } : {}),
        tokensBefore: before.usedTokens,
        useLlm: !this.deps.isDemoLlmMode(),
        warmPrefix: this.deps.isDemoLlmMode() ? undefined : this.deps.history.buildWarmCompactionPrefix(agentId),
        streamSummaryFn: (p) => this.deps.summaries.streamSummaryText(p),
        fallbackSummary: fallbackResult.summary,
        ...(fallbackResult.anchoredSummary ? { fallbackAnchored: fallbackResult.anchoredSummary } : {}),
      });

      const tokensAfter = Math.max(200, Math.ceil(summary.length / 4) + 180);

      const entry = this.deps.db.appendTranscriptEntry(agentId, {
        kind: 'context-compaction',
        id: `cmp-${uuid().slice(0, 12)}`,
        summary,
        ...(anchoredSummary ? { anchoredSummary } : {}),
        isSummary: true,
        compactedEntriesCount: entries.length,
        ...(compactedThroughSeq > 0 ? { compactedThroughSeq } : {}),
        tokensBefore: before.usedTokens,
        tokensAfter,
        forced: force,
        timestampMs: now,
      });
      this.deps.observations.lastObservedContext.delete(agentId);
      this.deps.invalidateSentPrefixState(agentId);
      this.deps.bus.publish(
        'transcript',
        { type: 'appended', agentId, entry },
        { ownerUserId: agent.ownerUserId, agentId },
      );

      const snapshot = this.inspectContext(agentId, false);
      return {
        ok: true,
        compacted: true,
        interruptedActiveRun,
        snapshot,
        message: summary,
      };
    });
  }
}

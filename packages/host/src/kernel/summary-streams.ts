import type { ScenarioKey } from '@rokbot/protocol';
import type { HostDatabase } from '../storage/db.js';
import { computeUsageCostUsd } from './model-pricing.js';
import { ThinkTagSplitter } from './providers/think-tag-filter.js';
import type { ChatMessage, ToolSpec } from './providers/types.js';
import type { ModelRouter } from './router.js';

interface SummaryStreamsDeps {
  db: HostDatabase;
  router: ModelRouter;
}

/** Run memory and compaction requests, including the warm-prefix attempt and usage accounting. */
export class SummaryStreams {
  constructor(private readonly deps: SummaryStreamsDeps) {}

  async streamMemoryText(params: {
    agentId: string;
    systemPrompt: string;
    userPrompt: string;
    signal: AbortSignal;
    fallbackToChatModel: boolean;
  }): Promise<string | null> {
    const modelCfg = this.deps.db.getModelConfigRow().config;
    const hasMemoryRoute = Boolean(modelCfg.scenarioRoutes?.memory?.profileId);
    if (!hasMemoryRoute && !params.fallbackToChatModel) {
      return null;
    }
    const ownerUserId = this.deps.db.getAgentRecord(params.agentId)?.ownerUserId ?? '';
    let out = '';
    const thinkSplitter = new ThinkTagSplitter();
    for await (const { event, candidate } of this.deps.router.streamWithFallback(
      params.agentId,
      {
        messages: [
          { role: 'system', content: params.systemPrompt },
          { role: 'user', content: params.userPrompt },
        ],
        signal: params.signal,
        metadata: { agentId: params.agentId, scenario: 'memory' },
      },
      hasMemoryRoute ? 'memory' : undefined,
    )) {
      if (event.type === 'discard-prefix-as-reasoning') {
        out = '';
      } else if (event.type === 'text') {
        for (const part of thinkSplitter.push(event.delta)) {
          if (part.type === 'discard-prefix-as-reasoning') out = '';
          else if (part.type === 'text') out += part.delta;
        }
      } else if (event.type === 'usage') {
        const memCostUsd = computeUsageCostUsd(
          {
            inputTokens: event.usage.input,
            outputTokens: event.usage.output,
            cachedTokens: event.usage.cacheRead,
            cacheWriteTokens: event.usage.cacheWrite,
          },
          this.deps.router.getPricingForModel(candidate.model, {
            providerId: candidate.providerId,
            profileId: candidate.profileId,
          }),
        );
        try {
          this.deps.db.recordUsage({
            userId: ownerUserId,
            agentId: params.agentId,
            providerId: candidate.providerId,
            profileId: candidate.profileId,
            model: candidate.model,
            kind: 'memory',
            input: event.usage.input,
            output: event.usage.output,
            cacheRead: event.usage.cacheRead,
            cacheWrite: event.usage.cacheWrite,
            reasoning: event.usage.reasoning,
            ...(memCostUsd !== null ? { costUsd: memCostUsd } : {}),
          });
        } catch {
          // non-fatal usage accounting
        }
      }
    }
    for (const part of thinkSplitter.finish()) {
      if (part.type === 'discard-prefix-as-reasoning') out = '';
      else if (part.type === 'text') out += part.delta;
    }
    return out.trim() || null;
  }

  async streamSummaryText(params: {
    agentId: string;
    botId?: string;
    ownerUserId?: string;
    systemPrompt: string;
    transcriptText: string;
    signal: AbortSignal;
    warmPrefix?: { messages: ChatMessage[]; tools?: ToolSpec[]; baseToolCount?: number };
  }): Promise<string> {
    const ownerUserId =
      (typeof params.ownerUserId === 'string' && params.ownerUserId.trim()
        ? params.ownerUserId.trim()
        : undefined) ??
      this.deps.db.getAgentRecord(params.agentId)?.ownerUserId ??
      '';
    const runAttempt = async (attemptParams: {
      messages: ChatMessage[];
      tools?: ToolSpec[];
      baseToolCount?: number;
      scenario: ScenarioKey | undefined;
    }): Promise<string> => {
      let llmSummary = '';
      const thinkSplitter = new ThinkTagSplitter();
      const isWarmAttempt = attemptParams.scenario === undefined;
      for await (const { event, candidate } of this.deps.router.streamWithFallback(
        params.botId ?? params.agentId,
        {
          messages: attemptParams.messages,
          ...(attemptParams.tools ? { tools: attemptParams.tools, toolOrder: 'session' as const } : {}),
          ...(attemptParams.tools && typeof attemptParams.baseToolCount === 'number'
            ? { baseToolCount: attemptParams.baseToolCount }
            : {}),
          signal: params.signal,
          metadata: {
            agentId: params.agentId,
            ...(params.botId ? { botId: params.botId } : {}),
            ...(isWarmAttempt
              ? { ...(ownerUserId ? { tenantKey: ownerUserId } : {}) }
              : { scenario: 'compaction' }),
          },
        },
        attemptParams.scenario,
      )) {
        if (event.type === 'discard-prefix-as-reasoning') {
          llmSummary = '';
        } else if (event.type === 'text') {
          for (const part of thinkSplitter.push(event.delta)) {
            if (part.type === 'discard-prefix-as-reasoning') llmSummary = '';
            else if (part.type === 'text') llmSummary += part.delta;
          }
        } else if (event.type === 'usage') {
          const sumCostUsd = computeUsageCostUsd(
            {
              inputTokens: event.usage.input,
              outputTokens: event.usage.output,
              cachedTokens: event.usage.cacheRead,
              cacheWriteTokens: event.usage.cacheWrite,
            },
            this.deps.router.getPricingForModel(candidate.model, {
              providerId: candidate.providerId,
              profileId: candidate.profileId,
            }),
          );
          try {
            this.deps.db.recordUsage({
              userId: ownerUserId,
              agentId: params.agentId,
              providerId: candidate.providerId,
              profileId: candidate.profileId,
              model: candidate.model,
              kind: 'summary',
              input: event.usage.input,
              output: event.usage.output,
              cacheRead: event.usage.cacheRead,
              cacheWrite: event.usage.cacheWrite,
              reasoning: event.usage.reasoning,
              ...(sumCostUsd !== null ? { costUsd: sumCostUsd } : {}),
            });
          } catch {
            // non-fatal usage accounting
          }
        }
      }
      for (const part of thinkSplitter.finish()) {
        if (part.type === 'discard-prefix-as-reasoning') llmSummary = '';
        else if (part.type === 'text') llmSummary += part.delta;
      }
      return llmSummary;
    };

    if (params.warmPrefix && params.warmPrefix.messages.length >= 2) {
      try {
        const warmInstruction = `${params.systemPrompt}\n\nSummarize the conversation ABOVE (preserving prior Sections 1–3 via incremental ops and writing fresh Sections 4–7 in \`recent\`) into the structured 7-section handoff note. Output ONLY the summary JSON — do NOT call any tools.`;
        const warmText = await runAttempt({
          messages: [...params.warmPrefix.messages, { role: 'user', content: warmInstruction }],
          tools: params.warmPrefix.tools,
          ...(typeof params.warmPrefix.baseToolCount === 'number'
            ? { baseToolCount: params.warmPrefix.baseToolCount }
            : {}),
          scenario: undefined,
        });
        if (warmText.trim()) return warmText;
      } catch (err) {
        if (params.signal.aborted) throw err;
        // Fall back to compact text-only summarization below.
      }
    }

    return await runAttempt({
      messages: [
        { role: 'system', content: params.systemPrompt },
        { role: 'user', content: params.transcriptText },
      ],
      scenario: 'compaction',
    });
  }
}

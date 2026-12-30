import type { ScenarioKey } from '@rokbot/protocol';
import type { EventBus } from '../events/bus.js';
import type { AgentRecord, HostDatabase } from '../storage/db.js';
import { uuid } from '../util/ids.js';
import { hasVisibleText, isSilentSentinelText } from '../util/silent-reply.js';
import { estimateChatMessagesSize, estimateTextTokens } from './engine/index.js';
import { computeUsageCostUsd } from './model-pricing.js';
import { stripThinkTagBlocks } from './providers/think-tag-filter.js';
import type { ChatMessage, Usage } from './providers/types.js';
import { formatReplyToContext } from './reply-context.js';
import type { ModelRouter } from './router.js';

interface SidecarDeps {
  db: HostDatabase;
  bus: EventBus;
  router: ModelRouter;
  isDemoLlmMode: () => boolean;
  appendReplyToPrompt: (agentId: string, text: string, replyTo?: string) => string;
}

/** Answer an interjection without extending or re-planning the active model thread. */
export async function runSidecarQuickReply(
  deps: SidecarDeps,
  agent: AgentRecord,
  userId: string,
  promptText: string,
  signal?: AbortSignal,
  liveStatusContext?: string,
  replyTo?: string,
  interjectionTargetId?: string,
): Promise<boolean> {
  if (deps.isDemoLlmMode() || !deps.db.db.open) return false;
  try {
    const hasSummRoute = Boolean(
      deps.db.getModelConfigRow().config.scenarioRoutes?.summarization?.profileId,
    );
    const summCand = hasSummRoute ? deps.router.resolveCandidates(agent.id, 'summarization')[0] : undefined;
    const useSidecarScenario: ScenarioKey | undefined =
      summCand && summCand.providerId !== 'prov-demo' ? 'summarization' : undefined;
    const candidate = useSidecarScenario ? summCand! : deps.router.resolveCandidates(agent.id)[0];
    if (!candidate || candidate.providerId === 'prov-demo') return false;
    const recentEntries = deps.db.getTranscriptTail(agent.id, undefined, 24).entries;
    const entryById = new Map(recentEntries.filter((e) => e.id).map((e) => [e.id!, e]));
    const visible: ChatMessage[] = [];
    for (const e of recentEntries) {
      if (e.kind === 'message' && (e as { role?: string }).role === 'user') {
        const content = String((e as { content?: string }).content ?? '').trim();
        const rid = typeof (e as { replyTo?: unknown }).replyTo === 'string'
          ? (e as { replyTo: string }).replyTo.trim()
          : '';
        const replyNote = rid
          ? formatReplyToContext(deps.db, agent.id, rid, { entryById, currentEntryId: e.id })
          : '';
        const full = [content, replyNote].filter(Boolean).join('\n\n');
        if (full) visible.push({ role: 'user', content: full });
      } else if (e.kind === 'send-message') {
        if (typeof e.id === 'string' && (e.id.startsWith('status-') || e.id.startsWith('kickoff-'))) continue;
        const msg = (e as { message?: { type?: string; content?: string } }).message;
        if (msg?.type === 'text' && msg.content?.trim()) {
          visible.push({ role: 'assistant', content: msg.content.trim() });
        }
      }
    }
    const tail6 = visible.slice(-6);
    const personaHeader = [
      `You are ${agent.name}.`,
      agent.instructions ? agent.instructions.slice(0, 600) : '',
      liveStatusContext ? `Live execution status right now: ${liveStatusContext}` : '',
      'A task is currently running for the user, so reply briefly and naturally (1-3 sentences) in first person ("我" / "I") to the user\'s message without claiming the active task is finished. Speak naturally like "我还在查…" / "我正在处理…" — never mention "子任务", "后台任务", "子线程", "我让人", or "worker/subagent" unless the user explicitly asks about internal technical mechanics. If the user asks about progress, answer accurately from the live status above. CRITICAL: The listed running background worker(s) are ONLY performing the exact quoted task(s) — never assume a different bot, tool, person, or project mentioned by the user (e.g. "反重力") is the running worker, and never invent answers about unrelated subjects. Never recite robotic status templates or instruct the user to type keyword commands like 「停」 or 「换方式」.',
    ]
      .filter(Boolean)
      .join('\n\n');
    const userSidecarContent = deps.appendReplyToPrompt(agent.id, promptText, replyTo);
    const messages: ChatMessage[] = [
      { role: 'system', content: personaHeader },
      ...tail6,
      { role: 'user', content: userSidecarContent },
    ];
    let text = '';
    const sideStartMs = Date.now();
    let sideFirstTokenMs: number | null = null;
    let sideUsage: Usage | null = null;
    let lastCandInfo = {
      providerId: candidate.providerId,
      profileId: candidate.profileId,
      model: candidate.model,
    };
    const sidecarEffort = candidate.efforts?.includes('minimal')
      ? 'minimal'
      : candidate.efforts?.includes('low')
        ? 'low'
        : undefined;
    for await (const { event, candidate: streamCand } of deps.router.streamWithFallback(
      agent.id,
      {
        messages,
        tools: [],
        ...(sidecarEffort ? { effort: sidecarEffort } : {}),
        signal,
        metadata: { agentId: agent.id, botId: agent.id, sidecar: true },
      },
      useSidecarScenario,
    )) {
      if (streamCand) {
        lastCandInfo = {
          providerId: streamCand.providerId,
          profileId: streamCand.profileId,
          model: streamCand.model,
        };
      }
      if (event.type === 'text') {
        if (sideFirstTokenMs === null && event.delta.length > 0) sideFirstTokenMs = Date.now();
        text += event.delta;
      } else if (event.type === 'usage') {
        sideUsage = event.usage;
      }
    }
    const cleaned = stripThinkTagBlocks(text).trim();
    if (!hasVisibleText(cleaned) || isSilentSentinelText(cleaned) || signal?.aborted || !deps.db.db.open) return false;
    const inTok = sideUsage ? sideUsage.input : Math.max(16, estimateChatMessagesSize(messages).tokens);
    const outTok = sideUsage ? sideUsage.output : Math.max(4, estimateTextTokens(cleaned));
    const sideCostUsd = computeUsageCostUsd(
      {
        inputTokens: inTok,
        outputTokens: outTok,
        cachedTokens: sideUsage?.cacheRead,
        cacheWriteTokens: sideUsage?.cacheWrite,
      },
      deps.router.getPricingForModel(lastCandInfo.model, {
        providerId: lastCandInfo.providerId,
        profileId: lastCandInfo.profileId,
      }),
    );
    try {
      deps.db.recordUsage({
        userId: agent.ownerUserId ?? userId,
        agentId: agent.id,
        providerId: lastCandInfo.providerId,
        profileId: lastCandInfo.profileId,
        model: lastCandInfo.model,
        kind: 'sidecar',
        status: 'ok',
        input: inTok,
        output: outTok,
        cacheRead: sideUsage?.cacheRead ?? 0,
        cacheWrite: sideUsage?.cacheWrite ?? 0,
        reasoning: sideUsage?.reasoning ?? 0,
        latencyMs: Math.max(1, Date.now() - sideStartMs),
        ...(sideFirstTokenMs !== null
          ? {
              ttftMs: Math.max(0, sideFirstTokenMs - sideStartMs),
              generationMs: Math.max(1, Date.now() - sideFirstTokenMs),
            }
          : {}),
        ...(sideCostUsd !== null ? { costUsd: sideCostUsd } : {}),
      });
    } catch {
      // best-effort usage recording
    }
    const entry = deps.db.appendTranscriptEntry(agent.id, {
      kind: 'send-message',
      id: `side-${uuid().slice(0, 12)}`,
      streaming: false,
      ...(interjectionTargetId ? { interjectionTargetId } : {}),
      message: { type: 'text', content: cleaned },
      timestampMs: Date.now(),
    });
    deps.bus.publish(
      'transcript',
      { type: 'appended', agentId: agent.id, entry },
      { ownerUserId: agent.ownerUserId ?? userId, agentId: agent.id },
    );
    return true;
  } catch {
    return false;
  }
}

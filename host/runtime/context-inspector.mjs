import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { check } from '../server/security.mjs';
import { loadAutoCompactionConfigSync, resolveAutoCompactionThreshold } from './auto-compaction.mjs';
import { estimateTextTokens } from './context-cache-tracker.mjs';
import { estimateImageTokens, extractImagePayload } from './image-context.mjs';
import { fileKind, toolSchema } from './model-common.mjs';
import { contextCacheFilePath, readContextCacheSync, resolveEffectiveContext } from './model-context-cache.mjs';

const AGENT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_PERSIST_BYTES = 256 * 1024;
const DEFAULT_MAX_ITEM_CHARS = 24_000;
const DEFAULT_MAX_ITEMS = 200;

export function redactContextSecrets(text) {
  if (typeof text !== 'string' || !text) return '';
  return text
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[redacted]')
    .replace(/\b(sk-(?:ant-|proj-|svcacct-)?[A-Za-z0-9_-]{12,})\b/g, '[redacted-key]')
    .replace(/("(?:api[_-]?key|token|secret|password|authorization)"\s*:\s*")([^"]{6,})(")/gi, '$1[redacted]$3');
}

function safeJson(value) {
  if (value === undefined) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2) ?? '';
  } catch {
    return String(value ?? '');
  }
}

function makePreview(text, maxChars = 240) {
  const cleaned = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars - 1)}…`;
}

function truncateText(text, maxChars = DEFAULT_MAX_ITEM_CHARS) {
  const redacted = redactContextSecrets(String(text ?? ''));
  if (redacted.length <= maxChars) {
    return { content: redacted, truncated: false, charCount: redacted.length };
  }
  return {
    content: `${redacted.slice(0, maxChars)}\n…[已截断 / truncated ${redacted.length - maxChars} chars]`,
    truncated: true,
    charCount: redacted.length,
  };
}

function sanitizeImagePart(part) {
  if (part?.type === 'image-ref') {
    return {
      type: 'image-ref',
      mimeType: part.mimeType || 'image/png',
      byteLength: part.byteLength ?? 0,
      estimatedTokens: part.estimatedTokens ?? 1024,
    };
  }
  const payload = extractImagePayload(part);
  if (payload) {
    return {
      type: 'image-ref',
      mimeType: payload.mimeType || 'image/png',
      byteLength: payload.bytes?.byteLength ?? 0,
      estimatedTokens: estimateImageTokens(payload.bytes),
    };
  }
  return {
    type: 'image-ref',
    mimeType: typeof part?.mimeType === 'string' ? part.mimeType : 'image/*',
    byteLength: 0,
    estimatedTokens: 1024,
  };
}

function sanitizePartForSnapshot(part) {
  if (!part || typeof part !== 'object') return part;
  if (part.type === 'text') {
    return { type: 'text', text: redactContextSecrets(String(part.text ?? '')) };
  }
  if (part.type === 'reasoning') {
    return { type: 'reasoning', text: redactContextSecrets(String(part.text ?? '')) };
  }
  if (part.type === 'image') {
    return sanitizeImagePart(part);
  }
  if (part.type === 'file') {
    const kind = fileKind(part);
    if (kind === 'image') return sanitizeImagePart(part);
    const rawData = typeof part.data === 'string' ? part.data : typeof part.url === 'string' ? part.url : '';
    const isInlineBase64 = /^data:[^;]+;base64,/i.test(rawData) || rawData.length > 4096;
    if (isInlineBase64) {
      return {
        type: 'file-ref',
        filename: part.filename || 'file',
        mimeType: part.mimeType || 'application/octet-stream',
        estimatedTokens: Math.min(8192, Math.max(64, Math.ceil(rawData.length / 6))),
      };
    }
    return {
      type: 'file',
      filename: part.filename,
      mimeType: part.mimeType,
      url: redactContextSecrets(rawData),
    };
  }
  if (part.type === 'tool-call') {
    return {
      type: 'tool-call',
      toolCallId: part.toolCallId,
      toolName: part.toolName,
      args: part.args,
    };
  }
  if (part.type === 'tool-result') {
    const exp = Array.isArray(part.experimental_content)
      ? part.experimental_content.map((item) => (item?.type === 'image' ? sanitizeImagePart(item) : item))
      : undefined;
    return {
      type: 'tool-result',
      toolCallId: part.toolCallId,
      toolName: part.toolName,
      isError: part.isError === true,
      result: part.result,
      ...(exp ? { experimental_content: exp } : {}),
    };
  }
  return part;
}

function sanitizeMessageForSnapshot(message) {
  if (!message || typeof message !== 'object') return null;
  if (typeof message.content === 'string') {
    return {
      role: message.role,
      content: redactContextSecrets(message.content),
    };
  }
  if (Array.isArray(message.content)) {
    return {
      role: message.role,
      content: message.content.map(sanitizePartForSnapshot),
    };
  }
  return { role: message.role, content: '' };
}

function normalizeToolDef(tool) {
  if (!tool || typeof tool !== 'object') return null;
  try {
    const schema = toolSchema(tool);
    return {
      name: schema.name,
      description: redactContextSecrets(String(schema.description ?? '')),
      parameters: schema.parameters,
    };
  } catch {
    if (typeof tool.name !== 'string' || !tool.name) return null;
    return {
      name: tool.name,
      description: redactContextSecrets(String(tool.description ?? '')),
      parameters: tool.parameters?.jsonSchema ?? tool.parameters ?? {},
    };
  }
}

/** Build a lightweight, credential-free, binary-free context snapshot for one turn. */
export function buildSessionContextSnapshot({
  messages = [],
  tools = [],
  candidate = null,
  reportedModel = null,
  requestContext = null,
  usage = null,
  inFlight = false,
  observedAt = Date.now(),
  source = null,
  beforeCompactionTokens = null,
} = {}) {
  const safeMessages = Array.isArray(messages) ? messages.map(sanitizeMessageForSnapshot).filter(Boolean) : [];
  const safeTools = Array.isArray(tools) ? tools.map(normalizeToolDef).filter(Boolean) : [];
  const explicitSummaryThresholdTokens =
    Number.isSafeInteger(candidate?.summaryThresholdTokens) && candidate.summaryThresholdTokens > 0
      ? candidate.summaryThresholdTokens
      : 0;
  return {
    version: 1,
    source: source ?? (inFlight ? 'live' : 'live'),
    inFlight: Boolean(inFlight),
    observedAt,
    ...(beforeCompactionTokens != null ? { beforeCompactionTokens } : {}),
    model: candidate?.model ?? null,
    reportedModel: reportedModel ?? null,
    providerId: candidate?.providerId ?? null,
    providerName: candidate?.providerName ?? null,
    profileId: candidate?.profileId ?? null,
    profileName: candidate?.profileName ?? null,
    apiFormat: candidate?.apiFormat ?? null,
    contextWindowTokens: Number.isSafeInteger(requestContext?.contextWindowTokens) ? requestContext.contextWindowTokens : 0,
    summaryThresholdTokens: Number.isSafeInteger(requestContext?.summaryThresholdTokens) ? requestContext.summaryThresholdTokens : 0,
    explicitSummaryThresholdTokens,
    usage: usage
      ? {
          inputTokens: Number(usage.inputTokens) || 0,
          outputTokens: Number(usage.outputTokens) || 0,
          cacheReadTokens: Number(usage.cacheReadTokens) || 0,
          cacheWriteTokens: Number(usage.cacheWriteTokens) || 0,
          maxTokens: Number(usage.maxTokens) || 0,
        }
      : null,
    messages: safeMessages,
    tools: safeTools,
  };
}

function estimateSinglePartTokens(part) {
  if (!part || typeof part !== 'object') return 0;
  if (part.type === 'text' || part.type === 'reasoning') {
    return estimateTextTokens(String(part.text ?? ''));
  }
  if (part.type === 'image-ref') {
    return Number.isFinite(part.estimatedTokens) && part.estimatedTokens > 0 ? part.estimatedTokens : 1024;
  }
  if (part.type === 'image') {
    const payload = extractImagePayload(part);
    return estimateImageTokens(payload?.bytes);
  }
  if (part.type === 'file-ref') {
    return Number.isFinite(part.estimatedTokens) && part.estimatedTokens > 0 ? part.estimatedTokens : 256;
  }
  if (part.type === 'file') {
    if (fileKind(part) === 'image') {
      const payload = extractImagePayload(part);
      return estimateImageTokens(payload?.bytes);
    }
    return estimateTextTokens(safeJson(part));
  }
  if (part.type === 'tool-result') {
    let tok = part.result !== undefined ? estimateTextTokens(safeJson(part.result)) : 0;
    if (Array.isArray(part.experimental_content)) {
      for (const item of part.experimental_content) {
        tok += estimateSinglePartTokens(item);
      }
    }
    return tok;
  }
  return estimateTextTokens(safeJson(part));
}

function formatMessageTextParts(content, { includeToolCalls = true } = {}) {
  if (typeof content === 'string') {
    return { text: content, tokens: estimateTextTokens(content) + 4 };
  }
  if (!Array.isArray(content)) {
    return { text: '', tokens: 4 };
  }
  const sections = [];
  let tokens = 4;
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    tokens += estimateSinglePartTokens(part);
    if (part.type === 'text') {
      if (part.text) sections.push(String(part.text));
    } else if (part.type === 'reasoning') {
      if (part.text) sections.push(`[Thinking]\n${part.text}`);
    } else if (part.type === 'image-ref' || part.type === 'image') {
      const ref = part.type === 'image-ref' ? part : sanitizeImagePart(part);
      sections.push(`[Image: ${ref.mimeType}, ~${ref.estimatedTokens} tokens]`);
    } else if (part.type === 'file-ref') {
      sections.push(`[File: ${part.filename || 'attachment'} (${part.mimeType}), ~${part.estimatedTokens} tokens]`);
    } else if (part.type === 'file') {
      sections.push(`[File: ${part.filename || 'attachment'} (${part.mimeType || 'file'})]`);
    } else if (part.type === 'tool-call' && includeToolCalls) {
      sections.push(`[Tool Call: ${part.toolName || 'tool'}]\n${safeJson(part.args ?? {})}`);
    } else if (part.type !== 'tool-result') {
      sections.push(safeJson(part));
    }
  }
  return { text: sections.join('\n\n'), tokens };
}

/**
 * Categorize messages + tools into Magpie's 4 active context categories:
 * `system`, `tools`, `tool_results`, `conversation`.
 */
export function categorizeContextPayload({
  messages = [],
  tools = [],
  maxItemChars = DEFAULT_MAX_ITEM_CHARS,
  maxItems = DEFAULT_MAX_ITEMS,
} = {}) {
  const toolCallNames = new Map();
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object' || !Array.isArray(msg.content)) continue;
    for (const part of msg.content) {
      if (part?.type === 'tool-call' && part.toolCallId && part.toolName) {
        toolCallNames.set(part.toolCallId, part.toolName);
      }
    }
  }

  const counts = { system: 0, tools: 0, toolResults: 0, conversation: 0 };
  const rawTokens = { system: 0, tools: 0, toolResults: 0, conversation: 0 };
  const items = [];

  const pushItem = (category, title, subtitle, text, tokens) => {
    const trimmed = truncateText(text, maxItemChars);
    items.push({
      id: `${category}-${items.length}`,
      category,
      title,
      subtitle,
      tokens: Math.max(0, Math.round(tokens)),
      charCount: trimmed.charCount,
      truncated: trimmed.truncated,
      preview: makePreview(trimmed.content),
      content: trimmed.content,
    });
  };

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg || typeof msg !== 'object') continue;
    const role = msg.role;
    if (role === 'system' || role === 'developer') {
      const { text, tokens } = formatMessageTextParts(msg.content);
      counts.system += 1;
      rawTokens.system += tokens;
      pushItem('system', role === 'developer' ? '开发者提示词' : '系统提示词', role, text, tokens);
      continue;
    }
    if (role === 'tool') {
      const parts = Array.isArray(msg.content) ? msg.content : [{ type: 'tool-result', result: msg.content }];
      for (const part of parts) {
        if (!part || typeof part !== 'object') continue;
        const toolName = part.toolName || toolCallNames.get(part.toolCallId) || 'Tool';
        const lines = [];
        if (part.result !== undefined) lines.push(safeJson(part.result));
        if (Array.isArray(part.experimental_content)) {
          for (const extra of part.experimental_content) {
            if (extra?.type === 'text' && extra.text) lines.push(extra.text);
            else if (extra?.type === 'image-ref' || extra?.type === 'image') {
              const ref = extra.type === 'image-ref' ? extra : sanitizeImagePart(extra);
              lines.push(`[Image: ${ref.mimeType}, ~${ref.estimatedTokens} tokens]`);
            }
          }
        }
        const tokens = estimateSinglePartTokens(part) + 4;
        counts.toolResults += 1;
        rawTokens.toolResults += tokens;
        pushItem('tool_results', toolName, part.isError ? 'tool · error' : 'tool', lines.join('\n\n'), tokens);
      }
      continue;
    }
    if (role === 'user' || role === 'assistant') {
      const { text, tokens } = formatMessageTextParts(msg.content);
      counts.conversation += 1;
      rawTokens.conversation += tokens;
      const title = role === 'user' ? '用户消息' : '助手消息';
      pushItem('conversation', title, role, text, tokens);
    }
  }

  for (const rawTool of tools) {
    const tool = normalizeToolDef(rawTool);
    if (!tool) continue;
    const schemaText = safeJson({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    });
    const tokens = estimateTextTokens(schemaText) + 8;
    counts.tools += 1;
    rawTokens.tools += tokens;
    pushItem(
      'tools',
      tool.name,
      'tool-schema',
      `${tool.description ? `${tool.description}\n\n` : ''}Parameters:\n${safeJson(tool.parameters)}`,
      tokens,
    );
  }

  const truncatedItems = items.length > maxItems ? items.slice(0, maxItems) : items;
  return {
    counts,
    rawTokens,
    totalEstimatedTokens: rawTokens.system + rawTokens.tools + rawTokens.toolResults + rawTokens.conversation,
    items: truncatedItems,
    totalItemCount: items.length,
  };
}

/**
 * Scale raw category estimates proportionally to match observed provider `inputTokens`
 * using largest-remainder rounding so components sum exactly to `observedInputTokens`.
 */
export function reconcileCategoryTokens(rawCounts, observedInputTokens) {
  const keys = ['system', 'tools', 'toolResults', 'conversation'];
  const rawTotal = keys.reduce((sum, key) => sum + Math.max(0, Number(rawCounts?.[key]) || 0), 0);
  if (!Number.isFinite(observedInputTokens) || observedInputTokens <= 0 || rawTotal <= 0) {
    return {
      system: Math.max(0, Math.round(rawCounts?.system ?? 0)),
      tools: Math.max(0, Math.round(rawCounts?.tools ?? 0)),
      toolResults: Math.max(0, Math.round(rawCounts?.toolResults ?? 0)),
      conversation: Math.max(0, Math.round(rawCounts?.conversation ?? 0)),
    };
  }
  const target = Math.round(observedInputTokens);
  const exact = keys.map((key) => ({
    key,
    val: (Math.max(0, Number(rawCounts?.[key]) || 0) / rawTotal) * target,
  }));
  const floored = Object.fromEntries(exact.map((item) => [item.key, Math.floor(item.val)]));
  let remainder = target - Object.values(floored).reduce((a, b) => a + b, 0);
  const sortedByFrac = [...exact].sort((a, b) => (b.val - Math.floor(b.val)) - (a.val - Math.floor(a.val)));
  for (let i = 0; i < sortedByFrac.length && remainder > 0; i++) {
    floored[sortedByFrac[i].key] += 1;
    remainder -= 1;
  }
  return floored;
}

/** Convert stored transcript entries (after the latest summary checkpoint if any) into CoreMessage-like objects. */
export function transcriptEntriesToMessages(entries = []) {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  let startIdx = 0;
  let latestSummaryText = '';
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (!entry || typeof entry !== 'object') continue;
    const isSummary =
      entry.kind === 'summary' ||
      entry.type === 'summary' ||
      entry.kind === 'compaction' ||
      entry.kind === 'conversation-summary';
    if (isSummary) {
      startIdx = i + 1;
      latestSummaryText =
        typeof entry.summary === 'string'
          ? entry.summary
          : typeof entry.content === 'string'
            ? entry.content
            : safeJson(entry.summary ?? entry.content ?? '');
      break;
    }
  }
  const messages = [];
  if (latestSummaryText.trim()) {
    messages.push({
      role: 'user',
      content: `[上下文压缩摘要 / Conversation Summary]\n${latestSummaryText.trim()}`,
    });
  }
  for (let i = startIdx; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry || typeof entry !== 'object') continue;
    if (entry.kind === 'message') {
      const role = entry.role === 'assistant' ? 'assistant' : entry.role === 'system' ? 'system' : 'user';
      if (typeof entry.content === 'string' && entry.content.trim()) {
        messages.push({ role, content: entry.content });
      } else if (Array.isArray(entry.content)) {
        messages.push({ role, content: entry.content });
      }
    } else if (entry.kind === 'send-message') {
      const text = typeof entry.message?.content === 'string'
        ? entry.message.content
        : typeof entry.content === 'string'
          ? entry.content
          : '';
      if (text.trim()) messages.push({ role: 'assistant', content: text });
    }
  }
  return messages;
}

function clampObservedInputTokens(usage) {
  if (!usage) return 0;
  const input = Number.isFinite(usage.inputTokens) && usage.inputTokens >= 0 ? usage.inputTokens : 0;
  const cacheRead = Number.isFinite(usage.cacheReadTokens) && usage.cacheReadTokens >= 0 ? usage.cacheReadTokens : 0;
  if (input <= 0) return cacheRead;
  return cacheRead > input ? input + cacheRead : input;
}

function computeHealth(usedTokens, contextWindowTokens, thresholdTokens) {
  if (usedTokens <= 0) return contextWindowTokens > 0 ? 'healthy' : 'unknown';
  if (Number.isSafeInteger(thresholdTokens) && thresholdTokens > 0) {
    if (usedTokens >= thresholdTokens) return 'over_threshold';
    if (usedTokens >= thresholdTokens * 0.8) return 'near_threshold';
  }
  if (Number.isSafeInteger(contextWindowTokens) && contextWindowTokens > 0 && usedTokens >= contextWindowTokens * 0.6) {
    return 'elevated';
  }
  return 'healthy';
}

export function buildContextInspectResult({
  agent,
  liveSnapshot = null,
  persistedSnapshot = null,
  transcriptEntries = null,
  autoCompactionConfig,
  autoCompactionAgentState = null,
  routeSummary = null,
  contextCache = null,
  isRunning = false,
  includeItems = true,
  category = 'all',
} = {}) {
  const snapshot = liveSnapshot ?? persistedSnapshot ?? null;
  let source = 'empty';
  let messages = [];
  let tools = [];
  if (snapshot) {
    source = snapshot.source === 'post-compaction' ? 'post-compaction' : liveSnapshot ? 'live' : 'cached';
    messages = Array.isArray(snapshot.messages) ? snapshot.messages : [];
    tools = Array.isArray(snapshot.tools) ? snapshot.tools : [];
  } else if (Array.isArray(transcriptEntries) && transcriptEntries.length > 0) {
    source = 'transcript';
    messages = transcriptEntriesToMessages(transcriptEntries);
  }

  const categorized = categorizeContextPayload({ messages, tools });
  const observedTokens =
    clampObservedInputTokens(snapshot?.usage) ||
    (Number.isFinite(autoCompactionAgentState?.inputTokens) ? autoCompactionAgentState.inputTokens : 0);

  const usedTokens =
    source === 'post-compaction'
      ? categorized.totalEstimatedTokens
      : observedTokens > 0
        ? observedTokens
        : categorized.totalEstimatedTokens;

  const reconciled = reconcileCategoryTokens(categorized.rawTokens, usedTokens);

  const primaryRoute = routeSummary?.primary ?? null;
  const model =
    snapshot?.model ??
    autoCompactionAgentState?.model ??
    primaryRoute?.model ??
    null;
  const reportedModel = snapshot?.reportedModel ?? null;
  const providerName = snapshot?.providerName ?? primaryRoute?.providerName ?? null;
  const apiFormat = snapshot?.apiFormat ?? primaryRoute?.apiFormat ?? null;

  let contextWindowTokens =
    (Number.isSafeInteger(snapshot?.contextWindowTokens) && snapshot.contextWindowTokens > 0 ? snapshot.contextWindowTokens : 0) ||
    (Number.isSafeInteger(autoCompactionAgentState?.contextWindowTokens) && autoCompactionAgentState.contextWindowTokens > 0
      ? autoCompactionAgentState.contextWindowTokens
      : 0);

  let explicitSummaryThresholdTokens =
    (Number.isSafeInteger(snapshot?.explicitSummaryThresholdTokens) && snapshot.explicitSummaryThresholdTokens > 0
      ? snapshot.explicitSummaryThresholdTokens
      : 0) ||
    (Number.isSafeInteger(primaryRoute?.summaryThresholdTokens) && primaryRoute.summaryThresholdTokens > 0
      ? primaryRoute.summaryThresholdTokens
      : 0);

  if (!contextWindowTokens && primaryRoute?.model && primaryRoute?.apiFormat && primaryRoute?.baseUrl) {
    const eff = resolveEffectiveContext(primaryRoute, { cache: contextCache ?? undefined });
    contextWindowTokens = eff.contextWindowTokens ?? 0;
    if (!explicitSummaryThresholdTokens) explicitSummaryThresholdTokens = eff.summaryThresholdTokens ?? 0;
  } else if (!contextWindowTokens && Number.isSafeInteger(primaryRoute?.contextWindowTokens) && primaryRoute.contextWindowTokens > 0) {
    contextWindowTokens = primaryRoute.contextWindowTokens;
  }

  const resolvedCompaction = resolveAutoCompactionThreshold({
    config: autoCompactionConfig,
    contextWindowTokens,
    modelSummaryThresholdTokens: explicitSummaryThresholdTokens,
    apiFormat: apiFormat ?? undefined,
    model: reportedModel ?? model ?? undefined,
  });

  const remainingTokens = contextWindowTokens > 0 ? Math.max(0, contextWindowTokens - usedTokens) : 0;
  const usagePercent =
    contextWindowTokens > 0 ? Math.min(100, Math.round((usedTokens / contextWindowTokens) * 1000) / 10) : 0;
  const thresholdPercentOfWindow =
    contextWindowTokens > 0 && resolvedCompaction.threshold
      ? Math.round((resolvedCompaction.threshold / contextWindowTokens) * 1000) / 10
      : null;

  // Estimate remaining turns conservatively from conversation size or default 4K per turn.
  const convMsgs = Math.max(1, categorized.counts.conversation);
  const avgTurnTokens = Math.max(1_500, Math.round((reconciled.conversation + reconciled.toolResults) / Math.max(1, convMsgs / 2)));
  const estimatedRemainingRequests = remainingTokens > 0 ? Math.max(0, Math.floor(remainingTokens / avgTurnTokens)) : null;

  const cacheReadTokens = Number(snapshot?.usage?.cacheReadTokens) || 0;
  const cacheWriteTokens = Number(snapshot?.usage?.cacheWriteTokens) || 0;
  const rawInputTokens = Number(snapshot?.usage?.inputTokens) || 0;
  const cacheDenom = Math.max(rawInputTokens, cacheReadTokens + cacheWriteTokens);
  const promptCache = {
    supported: cacheReadTokens > 0 || cacheWriteTokens > 0,
    hitRatePercent: cacheDenom > 0 ? Math.min(100, Math.round((cacheReadTokens / cacheDenom) * 1000) / 10) : 0,
    cacheReadTokens,
    cacheWriteTokens,
    uncachedInputTokens: Math.max(0, rawInputTokens - cacheReadTokens - cacheWriteTokens),
  };

  const validCategory = ['all', 'system', 'tools', 'tool_results', 'conversation'].includes(category) ? category : 'all';
  const filteredItems = validCategory === 'all'
    ? categorized.items
    : categorized.items.filter((item) => item.category === validCategory);

  const health = computeHealth(usedTokens, contextWindowTokens, resolvedCompaction.threshold);

  return {
    ok: true,
    agentId: agent?.id ?? '',
    agentName: agent?.name ?? agent?.id ?? '',
    isGroup: Boolean(agent?.isGroup),
    isRunning: Boolean(isRunning),
    inFlight: Boolean(snapshot?.inFlight),
    source,
    observedAt: snapshot?.observedAt ?? null,
    model,
    reportedModel,
    providerName,
    apiFormat,
    usedTokens,
    contextWindowTokens,
    usagePercent,
    remainingTokens,
    estimatedRemainingRequests,
    health,
    promptCache,
    compaction: {
      enabled: resolvedCompaction.enabled,
      thresholdTokens: resolvedCompaction.threshold,
      rawThresholdTokens: resolvedCompaction.rawThreshold,
      thresholdPercentOfWindow,
      thresholdSource: resolvedCompaction.source,
      capTokens: resolvedCompaction.cap,
      capSource: resolvedCompaction.capSource,
      capped: resolvedCompaction.capped,
      outputReserve: resolvedCompaction.outputReserve,
      inputBudget: resolvedCompaction.inputBudget,
      idleMs: autoCompactionConfig?.idleMs ?? null,
      minGrowthTokens: autoCompactionConfig?.minGrowthTokens ?? null,
      compacting: Boolean(autoCompactionAgentState?.compacting),
      lastCompacted: autoCompactionAgentState?.lastCompacted ?? (snapshot?.beforeCompactionTokens != null
        ? { at: snapshot.observedAt, inputTokensAtCompaction: snapshot.beforeCompactionTokens, source: 'manual' }
        : null),
      config: autoCompactionConfig ?? null,
    },
    breakdown: {
      systemTokens: reconciled.system,
      toolsTokens: reconciled.tools,
      toolResultsTokens: reconciled.toolResults,
      conversationTokens: reconciled.conversation,
      remainingTokens,
      systemCount: categorized.counts.system,
      toolsCount: categorized.counts.tools,
      toolResultsCount: categorized.counts.toolResults,
      conversationCount: categorized.counts.conversation,
    },
    ...(includeItems ? { items: filteredItems, totalItemCount: categorized.totalItemCount } : {}),
  };
}

function isBackgroundSessionOptions(options) {
  return Boolean(options?.isSubagent || options?.isSummarizationSession || options?.modelId === 'sand-memory-extraction');
}

function isAgentRunning(host, agentId) {
  const lifecycle = host?.transcript?.runLifecycle;
  if (!lifecycle) return false;
  if (lifecycle.runningAgentIds?.()?.has?.(agentId)) return true;
  const sessions = host?.transcript?.sessions;
  const session = sessions?.activeSession?.id === agentId ? sessions.activeSession : sessions?.liveSessions?.get?.(agentId);
  return Boolean(session && lifecycle.inFlightRunCounts?.has?.(session));
}

function readTranscriptForAgent(host, agentId) {
  const tm = host?.transcript;
  if (!tm) return null;
  if (tm.sessions?.activeSession?.id === agentId && typeof tm.sessions?.getEntries === 'function') {
    const entries = tm.sessions.getEntries();
    if (Array.isArray(entries) && entries.length > 0) return entries;
  }
  const live = tm.sessions?.liveSessions?.get?.(agentId);
  if (live && typeof live.db?.getTranscriptEntries === 'function') {
    const entries = live.db.getTranscriptEntries();
    if (Array.isArray(entries) && entries.length > 0) return entries;
  }
  const session = tm.sessions?.activeSession?.id === agentId ? tm.sessions.activeSession : live;
  const state = session?.agentStore?.getConversationStateStructure?.();
  if (state && Array.isArray(state.turns) && state.turns.length > 0) {
    const fallback = [];
    for (const turn of state.turns) {
      if (typeof turn?.userMessage?.text === 'string' && turn.userMessage.text.trim()) {
        fallback.push({ role: 'user', text: turn.userMessage.text });
      }
      if (typeof turn?.assistantText === 'string' && turn.assistantText.trim()) {
        fallback.push({ role: 'assistant', text: turn.assistantText });
      }
    }
    if (fallback.length > 0) return fallback;
  }
  return null;
}

/**
 * Host-side live & persisted context window inspector.
 * Wraps per-Bot inference sessions to capture actual prompts, tools, and token usage
 * without retaining raw image bytes.
 */
export function createContextInspector({
  host,
  dataDir,
  env = process.env,
  getModelRouteSummary = null,
  getAutoCompactionConfig = null,
} = {}) {
  const snapshots = new Map();
  const lastSummaries = new Map();
  const snapshotDir = dataDir ? join(dataDir, 'context-snapshots') : null;
  let disposed = false;

  const snapshotPathFor = (agentId) => (snapshotDir && AGENT_ID_RE.test(agentId) ? join(snapshotDir, `${agentId}.json`) : null);

  const persistSnapshot = (agentId, snapshot) => {
    const target = snapshotPathFor(agentId);
    if (!target || disposed) return;
    try {
      mkdirSync(snapshotDir, { recursive: true, mode: 0o700 });
      let serialized = JSON.stringify(snapshot);
      if (Buffer.byteLength(serialized, 'utf8') > MAX_PERSIST_BYTES) {
        // Trim oldest messages/tools so persisted snapshot stays <= 256 KB.
        const trimmed = {
          ...snapshot,
          messages: (snapshot.messages ?? []).slice(-40).map((m) =>
            typeof m.content === 'string' && m.content.length > 4000
              ? { ...m, content: `${m.content.slice(0, 4000)}\n…[truncated]` }
              : m,
          ),
          tools: (snapshot.tools ?? []).map((t) => ({ name: t.name, description: (t.description ?? '').slice(0, 400), parameters: {} })),
        };
        serialized = JSON.stringify(trimmed);
      }
      if (Buffer.byteLength(serialized, 'utf8') > MAX_PERSIST_BYTES) return;
      const tmp = `${target}.${process.pid}.tmp`;
      writeFileSync(tmp, serialized, { mode: 0o600 });
      renameSync(tmp, target);
    } catch {
      // Persistence failure never breaks inference.
    }
  };

  const readPersistedSnapshot = (agentId) => {
    const target = snapshotPathFor(agentId);
    if (!target || !existsSync(target)) return null;
    try {
      const raw = JSON.parse(readFileSync(target, 'utf8'));
      return raw && typeof raw === 'object' ? raw : null;
    } catch {
      return null;
    }
  };

  const recordSnapshot = (agentId, snapshot) => {
    if (!agentId || !snapshot || disposed) return;
    snapshots.set(agentId, snapshot);
    if (!snapshot.inFlight) {
      persistSnapshot(agentId, snapshot);
    }
  };

  const resolveCompactionCfg = () => {
    if (typeof getAutoCompactionConfig === 'function') return getAutoCompactionConfig();
    return loadAutoCompactionConfigSync({ dataDir, env });
  };

  const extractSummaryText = (response) => {
    const msgs = response?.messages;
    if (!Array.isArray(msgs)) return '';
    const chunks = [];
    for (const msg of msgs) {
      if (typeof msg?.content === 'string') chunks.push(msg.content);
      else if (Array.isArray(msg?.content)) {
        for (const p of msg.content) {
          if (p?.type === 'text' && p.text) chunks.push(p.text);
        }
      }
    }
    return chunks.join('\n').trim();
  };

  return {
    wrapInference(agentId, port) {
      if (!port || typeof port.createSession !== 'function' || !agentId) return port;
      return {
        ...port,
        createSession(onRequestId, options) {
          const session = port.createSession(onRequestId, options);
          if (!session) return session;

          if (options?.isSummarizationSession) {
            const wrapExec = (exec) => {
              if (!exec || typeof exec.stream !== 'function') return exec;
              const origStream = exec.stream.bind(exec);
              exec.stream = (...args) => {
                const res = origStream(...args);
                res?.response?.then?.((r) => {
                  const text = extractSummaryText(r);
                  if (text) lastSummaries.set(agentId, text);
                })?.catch?.(() => {});
                return res;
              };
              return exec;
            };
            return {
              ...session,
              ...(typeof session.getExecutor === 'function' ? { getExecutor: (...a) => wrapExec(session.getExecutor(...a)) } : {}),
              ...(typeof session.getExecutorWithoutResolvedModelTracking === 'function'
                ? { getExecutorWithoutResolvedModelTracking: (...a) => wrapExec(session.getExecutorWithoutResolvedModelTracking(...a)) }
                : {}),
            };
          }

          if (isBackgroundSessionOptions(options)) return session;

          if (typeof session.setContextSnapshotObserver === 'function') {
            session.setContextSnapshotObserver((snap) => recordSnapshot(agentId, snap));
          }
          const wrapPrimaryExec = (exec) => {
            if (!exec || typeof exec.stream !== 'function') return exec;
            const origStream = exec.stream.bind(exec);
            exec.stream = (...args) => {
              const streamRes = origStream(...args);
              const syncFromSession = () => {
                const snap = session.getContextSnapshot?.();
                if (snap) recordSnapshot(agentId, snap);
              };
              queueMicrotask(syncFromSession);
              streamRes?.response?.then?.(() => syncFromSession(), () => syncFromSession());
              return streamRes;
            };
            return exec;
          };
          return {
            ...session,
            ...(typeof session.getExecutor === 'function' ? { getExecutor: (...a) => wrapPrimaryExec(session.getExecutor(...a)) } : {}),
          };
        },
      };
    },

    recordSnapshot,

    getUsedTokens(agentId) {
      const live = snapshots.get(agentId) ?? readPersistedSnapshot(agentId);
      const acState = host?.transcript?.rokbotAutoCompaction?.getStatus?.()?.agents?.[agentId];
      return clampObservedInputTokens(live?.usage) || acState?.inputTokens || 0;
    },

    noteCompacted(agentId, { source = 'manual', beforeTokens = null } = {}) {
      if (!agentId) return;
      const existing = snapshots.get(agentId) ?? readPersistedSnapshot(agentId);
      const summaryText = lastSummaries.get(agentId);
      const prevSystem = (existing?.messages ?? []).filter((m) => m?.role === 'system' || m?.role === 'developer');
      const summaryMsg = {
        role: 'user',
        content: summaryText
          ? `[上下文压缩摘要 (${source})]\n${summaryText}`
          : `[上下文已完成压缩 (${source}) — 历史对话已折叠为摘要，下一轮请求将按压缩后上下文发送]`,
      };
      const nextSnapshot = buildSessionContextSnapshot({
        messages: [...prevSystem, summaryMsg],
        tools: existing?.tools ?? [],
        candidate: existing
          ? {
              model: existing.model,
              providerId: existing.providerId,
              providerName: existing.providerName,
              profileId: existing.profileId,
              profileName: existing.profileName,
              apiFormat: existing.apiFormat,
              summaryThresholdTokens: existing.explicitSummaryThresholdTokens,
            }
          : null,
        reportedModel: existing?.reportedModel ?? null,
        requestContext: existing
          ? {
              contextWindowTokens: existing.contextWindowTokens,
              summaryThresholdTokens: existing.summaryThresholdTokens,
            }
          : null,
        usage: null,
        inFlight: false,
        source: 'post-compaction',
        beforeCompactionTokens: beforeTokens ?? clampObservedInputTokens(existing?.usage),
      });
      recordSnapshot(agentId, nextSnapshot);
    },

    async inspect(agentId, { includeItems = true, category = 'all' } = {}) {
      check(typeof agentId === 'string' && AGENT_ID_RE.test(agentId), 400, 'Bot ID 无效');
      const agents = host?.transcript?.listAgentsSync?.() ?? [];
      const agent = agents.find((item) => item?.id === agentId);
      check(agent, 404, 'Bot 不存在');

      const liveSnapshot = snapshots.get(agentId) ?? null;
      const persistedSnapshot = liveSnapshot ? null : readPersistedSnapshot(agentId);
      let transcriptEntries = null;
      if (!liveSnapshot && !persistedSnapshot) {
        transcriptEntries = readTranscriptForAgent(host, agentId);
        if (!transcriptEntries && typeof host?.transcript?.sessions?.resolveBackgroundSession === 'function') {
          try {
            const bg = await host.transcript.sessions.resolveBackgroundSession(agentId);
            transcriptEntries = bg?.db?.getTranscriptEntries?.() ?? null;
          } catch {
            transcriptEntries = null;
          }
        }
      }

      const acStatus = host?.transcript?.rokbotAutoCompaction?.getStatus?.();
      const autoCompactionConfig = acStatus?.config ?? resolveCompactionCfg();
      const autoCompactionAgentState = acStatus?.agents?.[agentId] ?? null;
      const routeSummary = typeof getModelRouteSummary === 'function' ? getModelRouteSummary(agentId) : null;
      const cachePath = dataDir ? contextCacheFilePath(dataDir) : null;
      const contextCache = cachePath ? readContextCacheSync(cachePath) : null;

      return buildContextInspectResult({
        agent,
        liveSnapshot,
        persistedSnapshot,
        transcriptEntries,
        autoCompactionConfig,
        autoCompactionAgentState,
        routeSummary,
        contextCache,
        isRunning: isAgentRunning(host, agentId),
        includeItems: includeItems !== false,
        category,
      });
    },

    async overview(agentIds) {
      const agents = host?.transcript?.listAgentsSync?.() ?? [];
      const wanted = Array.isArray(agentIds) && agentIds.length > 0 ? new Set(agentIds) : null;
      const results = [];
      for (const agent of agents) {
        if (!agent?.id || agent.isGroup) continue;
        if (wanted && !wanted.has(agent.id)) continue;
        try {
          results.push(await this.inspect(agent.id, { includeItems: false }));
        } catch {
          // Skip unavailable agents in overview.
        }
      }
      return results;
    },

    dispose() {
      disposed = true;
    },
  };
}

/** Attach one context inspector per TranscriptManager (`tm.rokbotContextInspector`). */
export function installContextInspector(tm, { dataDir, env = process.env, getModelRouteSummary, getAutoCompactionConfig } = {}) {
  if (!tm) return undefined;
  if (tm.rokbotContextInspector) return tm.rokbotContextInspector;
  const inspector = createContextInspector({
    host: { transcript: tm },
    dataDir,
    env,
    getModelRouteSummary,
    getAutoCompactionConfig,
  });
  tm.rokbotContextInspector = inspector;
  return inspector;
}

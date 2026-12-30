import { createHash } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { ThinkTagSplitter } from '../src/kernel/providers/think-tag-filter.js';
import type {
  MockResponseSpec,
  MockScriptHandler,
  MockTtsMode,
  RecordedChatMessage,
  RecordedChatRequestBody,
  WireBreakReason,
  WireRequestRecord,
} from './types.js';

const RAW_SYSTEM_PROMPT_LIMIT = 32_000;

function sha256Short(input: string): string {
  return createHash('sha256').update(input).digest('hex').slice(0, 16);
}

function approxTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let ascii = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) cjk += 1;
    else ascii += 1;
  }
  return Math.max(1, Math.ceil(cjk * 1.15 + ascii / 3.8));
}

function extractTextContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && 'text' in part) {
          return String((part as { text?: unknown }).text ?? '');
        }
        return '';
      })
      .join('\n');
  }
  return content ? JSON.stringify(content) : '';
}

function estimateBase64Bytes(raw: string): number {
  const commaIdx = raw.indexOf(',');
  const payload = raw.startsWith('data:') && commaIdx >= 0 ? raw.slice(commaIdx + 1) : raw;
  const trimmed = payload.trim();
  if (!trimmed) return 0;
  return Math.max(1, Math.floor((trimmed.length * 3) / 4));
}

function countImagesInMessages(msgs: readonly RecordedChatMessage[]): {
  count: number;
  totalBytes: number;
} {
  let count = 0;
  let totalBytes = 0;

  for (const m of msgs) {
    if (!Array.isArray(m.content)) continue;
    for (const part of m.content) {
      if (!part || typeof part !== 'object') continue;
      const rec = part as Record<string, unknown>;
      const type = typeof rec.type === 'string' ? rec.type : '';
      if (type === 'image_url' || type === 'input_image' || type === 'image') {
        count += 1;
        if (typeof rec.image_url === 'string') {
          totalBytes += rec.image_url.startsWith('data:')
            ? estimateBase64Bytes(rec.image_url)
            : Buffer.byteLength(rec.image_url, 'utf8');
        } else if (rec.image_url && typeof rec.image_url === 'object') {
          const url = String((rec.image_url as { url?: unknown }).url ?? '');
          totalBytes += url.startsWith('data:')
            ? estimateBase64Bytes(url)
            : Buffer.byteLength(url, 'utf8');
        } else if (rec.source && typeof rec.source === 'object') {
          const data = String((rec.source as { data?: unknown }).data ?? '');
          totalBytes += data ? estimateBase64Bytes(data) : Buffer.byteLength(JSON.stringify(rec), 'utf8');
        } else {
          totalBytes += Buffer.byteLength(JSON.stringify(rec), 'utf8');
        }
      }
    }
  }

  return { count, totalBytes };
}

function normalizeRequestMessages(body: RecordedChatRequestBody): RecordedChatMessage[] {
  // 1) OpenAI Chat Completions & Anthropic Messages (array `messages`)
  if (Array.isArray(body.messages)) {
    const msgs = [...body.messages];
    // Anthropic sends system prompt in top-level `body.system`
    if (body.system !== undefined && body.system !== null && msgs[0]?.role !== 'system') {
      msgs.unshift({ role: 'system', content: body.system });
    }
    return msgs;
  }

  // 2) OpenAI Responses API (`instructions` + `input` array)
  const synthesized: RecordedChatMessage[] = [];
  if (typeof body.instructions === 'string' && body.instructions.length > 0) {
    synthesized.push({ role: 'system', content: body.instructions });
  }
  if (Array.isArray(body.input)) {
    for (const rawItem of body.input) {
      if (typeof rawItem === 'string') {
        synthesized.push({ role: 'user', content: rawItem });
        continue;
      }
      if (!rawItem || typeof rawItem !== 'object') continue;
      const item = rawItem as Record<string, unknown>;
      const type = typeof item.type === 'string' ? item.type : '';
      if (type === 'function_call') {
        synthesized.push({
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: typeof item.call_id === 'string' ? item.call_id : undefined,
              type: 'function',
              function: {
                name: typeof item.name === 'string' ? item.name : undefined,
                arguments: typeof item.arguments === 'string' ? item.arguments : undefined,
              },
            },
          ],
        });
      } else if (type === 'function_call_output') {
        synthesized.push({
          role: 'tool',
          tool_call_id: typeof item.call_id === 'string' ? item.call_id : undefined,
          content: item.output ?? '',
        });
      } else if (typeof item.role === 'string') {
        synthesized.push({
          role: item.role,
          content: item.content ?? '',
        });
      } else {
        synthesized.push({
          role: type || 'user',
          content: item,
        });
      }
    }
  }
  return synthesized;
}

/** Ignore role, reasoning, tool arguments and usage frames when timing user-visible text. */
export function hasVisibleSseDelta(event: Record<string, unknown>, splitter: ThinkTagSplitter): boolean {
  const visible = (value: unknown) =>
    typeof value === 'string' &&
    splitter.push(value).some((part) => part.type === 'text' && part.delta.trim().length > 0);
  if (event.type === 'response.output_text.delta' || event.type === 'response.refusal.delta') {
    return visible(event.delta);
  }
  if (event.type === 'content_block_delta') {
    const delta = event.delta as Record<string, unknown> | undefined;
    return delta?.type === 'text_delta' && visible(delta.text);
  }
  if (event.type === 'content_block_start') {
    const block = event.content_block as Record<string, unknown> | undefined;
    return block?.type === 'text' && visible(block.text);
  }
  const choice = Array.isArray(event.choices) ? event.choices[0] : undefined;
  const delta = choice?.delta ?? choice?.message;
  if (Array.isArray(delta?.content)) {
    return delta.content.some((part: unknown) => {
      if (typeof part === 'string') return visible(part);
      const block = part as Record<string, unknown> | null;
      return block?.thought !== true && (block?.type === 'text' || block?.type === 'output_text') &&
        visible(block.text);
    });
  }
  return visible(delta?.content) || visible(delta?.refusal);
}

function extractProviderUsageFromSseEvent(
  json: Record<string, unknown>,
): { promptTokens?: number; cachedTokens?: number } | null {
  const numOrUndef = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;

  // OpenAI Chat Completions & DeepSeek: { usage: { prompt_tokens, prompt_tokens_details: { cached_tokens }, prompt_cache_hit_tokens } }
  const topUsage = json.usage as Record<string, unknown> | undefined;
  if (topUsage && typeof topUsage === 'object') {
    const promptTokens =
      numOrUndef(topUsage.prompt_tokens) ?? numOrUndef(topUsage.input_tokens);
    const details = (topUsage.prompt_tokens_details ?? topUsage.input_tokens_details) as
      | Record<string, unknown>
      | undefined;
    const cachedTokens =
      numOrUndef(details?.cached_tokens) ??
      numOrUndef(topUsage.prompt_cache_hit_tokens) ??
      numOrUndef(topUsage.cache_read_input_tokens);
    const cacheCreate = numOrUndef(topUsage.cache_creation_input_tokens) ?? 0;
    const totalInput =
      promptTokens !== undefined
        ? numOrUndef(topUsage.cache_read_input_tokens) !== undefined
          ? promptTokens + (cachedTokens ?? 0) + cacheCreate
          : promptTokens
        : undefined;
    if (totalInput !== undefined || cachedTokens !== undefined) {
      return { promptTokens: totalInput, cachedTokens };
    }
  }

  // OpenAI Responses API: { response: { usage: { input_tokens, input_tokens_details: { cached_tokens } } } }
  const respObj = json.response as Record<string, unknown> | undefined;
  const respUsage = respObj?.usage as Record<string, unknown> | undefined;
  if (respUsage && typeof respUsage === 'object') {
    const promptTokens = numOrUndef(respUsage.input_tokens) ?? numOrUndef(respUsage.prompt_tokens);
    const details = (respUsage.input_tokens_details ?? respUsage.prompt_tokens_details) as
      | Record<string, unknown>
      | undefined;
    const cachedTokens = numOrUndef(details?.cached_tokens);
    if (promptTokens !== undefined || cachedTokens !== undefined) {
      return { promptTokens, cachedTokens };
    }
  }

  // Anthropic message_start: { message: { usage: { input_tokens, cache_read_input_tokens, cache_creation_input_tokens } } }
  const msgObj = json.message as Record<string, unknown> | undefined;
  const msgUsage = msgObj?.usage as Record<string, unknown> | undefined;
  if (msgUsage && typeof msgUsage === 'object') {
    const inp = numOrUndef(msgUsage.input_tokens) ?? 0;
    const cacheRead = numOrUndef(msgUsage.cache_read_input_tokens) ?? 0;
    const cacheCreate = numOrUndef(msgUsage.cache_creation_input_tokens) ?? 0;
    const total = inp + cacheRead + cacheCreate;
    if (total > 0 || cacheRead > 0) {
      return { promptTokens: total, cachedTokens: cacheRead };
    }
  }

  return null;
}

function canonicalMessageHash(msg: RecordedChatMessage): string {
  return sha256Short(JSON.stringify(msg));
}

function canonicalToolsDigest(tools: RecordedChatRequestBody['tools']): {
  count: number;
  bytes: number;
  digest: string;
  names: string[];
  canonicalSorted: boolean;
} {
  if (!Array.isArray(tools) || tools.length === 0) {
    return { count: 0, bytes: 0, digest: 'empty', names: [], canonicalSorted: true };
  }
  const names = tools.map((t) => t.function?.name ?? t.name ?? '').filter(Boolean);
  const canonicalSorted = names.every((n, i) => i === 0 || names[i - 1]! <= n);
  const serialized = JSON.stringify(tools);
  return {
    count: tools.length,
    bytes: Buffer.byteLength(serialized, 'utf8'),
    digest: sha256Short(serialized),
    names,
    canonicalSorted,
  };
}

function extractLeadingVolatileReminderText(msgs: readonly RecordedChatMessage[]): string {
  const firstUser = msgs.find((m) => m.role === 'user');
  if (!firstUser) return '';
  const text = extractTextContent(firstUser.content);
  const match = /^\s*<system-reminder>\s*([\s\S]*?)<\/system-reminder>/.exec(text);
  return match?.[1]?.trim() ?? '';
}

function extractBotIdentityFromSystemPrompt(systemText: string): string | null {
  if (!systemText) return null;
  const dmMatch = /Mode:\s*Direct Message with [^\n`]+?\(`([^`\n]+)`\)/.exec(systemText);
  if (dmMatch?.[1]) return `bot:${dmMatch[1]}`;
  const groupMatch = /Mode:\s*Group Chat \("[^"\n]*",\s*id:\s*`([^`\n]+)`\)(?:\.\s*You are speaking as [^\n`]+?\(`([^`\n]+)`\))?/.exec(systemText);
  if (groupMatch?.[1]) {
    return groupMatch[2] ? `group:${groupMatch[1]}:${groupMatch[2]}` : `group:${groupMatch[1]}`;
  }
  return null;
}

function readBenchWireMetaHeaders(headers: IncomingMessage['headers']): {
  benchRole?: string;
  benchAgent?: string;
} {
  const roleRaw = headers['x-rokbot-bench-role'];
  const agentRaw = headers['x-rokbot-bench-agent'];
  const role =
    typeof roleRaw === 'string'
      ? roleRaw.trim()
      : Array.isArray(roleRaw)
        ? roleRaw[0]?.trim()
        : undefined;
  const agent =
    typeof agentRaw === 'string'
      ? agentRaw.trim()
      : Array.isArray(agentRaw)
        ? agentRaw[0]?.trim()
        : undefined;
  return {
    ...(role ? { benchRole: role } : {}),
    ...(agent ? { benchAgent: agent } : {}),
  };
}

function isVoiceCallRequest(fullSystemText: string, toolNames: readonly string[]): boolean {
  return (
    toolNames.includes('EndVoiceCall') ||
    fullSystemText.includes('Mode: Live Voice Call') ||
    fullSystemText.includes('During an active voice call')
  );
}

function isEphemeralSidecarRequest(params: {
  fullSystemText: string;
  toolsCount: number;
  toolNames: readonly string[];
  messageCount: number;
  looksLikeFork: boolean;
  hasExistingMainAgentStream: boolean;
}): boolean {
  if (params.looksLikeFork || params.toolsCount > 0) return false;
  if (isVoiceCallRequest(params.fullSystemText, params.toolNames)) return false;
  const sys = params.fullSystemText;
  if (
    sys.includes('A task is currently running for the user') ||
    sys.includes("Classify the user's new message") ||
    sys.includes('Classify the worker task tool domain') ||
    sys.includes('Classify the user task difficulty') ||
    sys.includes('Classify the delegated worker task difficulty') ||
    sys.includes('Classify their utterance into exactly ONE label') ||
    sys.includes("next-turn reply suggestions written in the USER's voice") ||
    sys.includes('background long-term memory extractor') ||
    sys.includes('Auto Dream sleep-time memory consolidator') ||
    sys.includes('silent background screen observer') ||
    sys.includes('real-time screen reader helper')
  ) {
    return true;
  }
  // Fallback for short ephemeral tools=[] sidecar calls interleaving a live main-agent stream
  if (
    params.hasExistingMainAgentStream &&
    sys.length > 0 &&
    sys.length < 4000 &&
    params.messageCount <= 4 &&
    extractBotIdentityFromSystemPrompt(sys) === null
  ) {
    return true;
  }
  return false;
}

function isForkedSubagentRequest(msgs: readonly RecordedChatMessage[], cacheKey: string): boolean {
  if (cacheKey.includes(':sub:') || cacheKey.includes('subagent')) {
    return true;
  }
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]!;
    const txt = extractTextContent(m.content);
    if (
      m.role === 'tool' &&
      (txt.includes('Forked task delegated to parallel subagent') ||
        txt.includes('FORK_PLACEHOLDER_RESULT'))
    ) {
      return true;
    }
    if (
      m.role === 'user' &&
      (txt.includes('[Forked subagent task') ||
        txt.includes('FORK_PLACEHOLDER_RESULT') ||
        txt.includes('you inherit the parent conversation above') ||
        /^\[Subagent/i.test(txt.trim()))
    ) {
      return true;
    }
  }
  return false;
}

function countSharedPrefix(a: readonly string[], b: readonly string[]): number {
  const limit = Math.min(a.length, b.length);
  let matched = 0;
  while (matched < limit && a[matched] === b[matched]) {
    matched += 1;
  }
  return matched;
}

function makeFakeWavBuffer(pcmBytes = 1600): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcmBytes, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(32000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcmBytes, 40);
  return Buffer.concat([header, Buffer.alloc(pcmBytes)]);
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((r) => setTimeout(r, ms));
}

interface PrefixState {
  recordIndex: number;
  cacheKey: string;
  providerRoute: string;
  systemDigest: string;
  toolsDigest: string;
  systemPromptChars: number;
  toolsCount: number;
  messageHashes: string[];
  messageTokens: number[];
  toolsTokens: number;
  isFork: boolean;
  isSidecar: boolean;
  failed: boolean;
  previousByKeyState?: PrefixState;
  hadByKeyEntry: boolean;
}

export class PrefixContinuityTracker {
  private readonly byKey = new Map<string, PrefixState>();
  private readonly history: PrefixState[] = [];
  readonly records: WireRequestRecord[] = [];

  reset(): void {
    this.byKey.clear();
    this.history.length = 0;
    this.records.length = 0;
  }

  /**
   * Update statusCode and injectedTtftDelayMs after handler finishes.
   * Failed HTTP >= 400 responses are marked failed and rolled back from byKey
   * so retry/failover requests are not falsely treated as warm cache hits against errors.
   */
  finalizeRecord(
    record: WireRequestRecord,
    opts: { statusCode: number; injectedTtftDelayMs?: number; latencyMs?: number },
  ): void {
    record.statusCode = opts.statusCode;
    if (opts.injectedTtftDelayMs !== undefined) {
      record.injectedTtftDelayMs = Math.max(0, opts.injectedTtftDelayMs);
    }
    if (opts.latencyMs !== undefined) {
      record.latencyMs = opts.latencyMs;
    }
    // An aborted request from a previous case may finish after reset() reused its index.
    if (opts.statusCode >= 400 && this.records[record.index] === record) {
      const state = this.history.find((h) => h.recordIndex === record.index);
      if (state) {
        state.failed = true;
        if (this.byKey.get(state.cacheKey) === state) {
          if (state.hadByKeyEntry && state.previousByKeyState) {
            this.byKey.set(state.cacheKey, state.previousByKeyState);
          } else {
            this.byKey.delete(state.cacheKey);
          }
        }
      }
    }
  }

  record(
    reqPath: string,
    body: RecordedChatRequestBody,
    opts: {
      statusCode: number;
      latencyMs: number;
      timestampMs?: number;
      providerRoute?: string;
      injectedTtftDelayMs?: number;
      benchRole?: string;
      benchAgent?: string;
    },
  ): WireRequestRecord {
    const msgs = normalizeRequestMessages(body);
    const providerRoute = opts.providerRoute ?? 'default';
    const hasExplicitCacheKey =
      typeof body.prompt_cache_key === 'string' && body.prompt_cache_key.trim().length > 0;
    const rawCacheKey = hasExplicitCacheKey ? body.prompt_cache_key!.trim() : 'default';
    const leadingSystemMsgs: RecordedChatMessage[] = [];
    for (const msg of msgs) {
      if (msg.role !== 'system' && msg.role !== 'developer') break;
      if (/^Prior conversation summary(?::| \(as of )/.test(extractTextContent(msg.content))) break;
      leadingSystemMsgs.push(msg);
    }
    const fullSystemText = leadingSystemMsgs.map((m) => extractTextContent(m.content)).filter(Boolean).join('\n\n');
    const leadingVolatileText = extractLeadingVolatileReminderText(msgs);
    const headerAgent = opts.benchAgent?.trim() || '';
    const botIdentity = headerAgent
      ? headerAgent.startsWith('bot:') || headerAgent.startsWith('group:')
        ? headerAgent
        : `bot:${headerAgent}`
      : (extractBotIdentityFromSystemPrompt(fullSystemText) ??
          extractBotIdentityFromSystemPrompt(leadingVolatileText));
    const systemPromptChars = fullSystemText.length;
    const systemPromptTokens = fullSystemText ? approxTokens(fullSystemText) : 0;
    const rawSystemPrompt = fullSystemText.slice(0, RAW_SYSTEM_PROMPT_LIMIT);
    const systemDigest =
      leadingSystemMsgs.length === 0
        ? 'none'
        : leadingSystemMsgs.length === 1
          ? canonicalMessageHash(leadingSystemMsgs[0]!)
          : sha256Short(JSON.stringify(leadingSystemMsgs));
    const toolsMeta = canonicalToolsDigest(body.tools);
    const imageMeta = countImagesInMessages(msgs);
    const msgHashes = msgs.map(canonicalMessageHash);
    const msgTokens = msgs.map((m) => approxTokens(JSON.stringify(m)) + 4);
    const toolsTokens = Math.ceil(toolsMeta.bytes / 4);
    const totalPromptTokens = toolsTokens + msgTokens.reduce((s, t) => s + t, 0);

    const benchRole = opts.benchRole?.trim() || undefined;
    const looksLikeFork =
      benchRole === 'subagent' || isForkedSubagentRequest(msgs, rawCacheKey);
    const isVoiceCall = benchRole
      ? benchRole === 'voiceCall'
      : isVoiceCallRequest(fullSystemText, toolsMeta.names);
    const hasExistingMainAgentStream = [...this.byKey.values()].some(
      (s) => !s.isSidecar && !s.failed && s.toolsCount > 0 && s.systemPromptChars > 4000,
    );
    const isSidecar = benchRole
      ? benchRole === 'sidecar'
      : botIdentity === null &&
        isEphemeralSidecarRequest({
          fullSystemText,
          toolsCount: toolsMeta.count,
          toolNames: toolsMeta.names,
          messageCount: msgs.length,
          looksLikeFork,
          hasExistingMainAgentStream,
        });

    const routePrefix = providerRoute === 'default' ? '' : `${providerRoute}:`;
    let cacheKey = hasExplicitCacheKey && botIdentity
      ? `${routePrefix}${rawCacheKey}:${botIdentity}`
      : `${routePrefix}${rawCacheKey}`;
    if (isSidecar) {
      cacheKey = `sidecar:${this.records.length}:${systemDigest}`;
    } else if (!hasExplicitCacheKey) {
      if (isVoiceCall) {
        // Persistent voice-call stream key (deliberately excludes systemDigest so voice
        // system prompt mutations / tool changes / history mutations between turns are strictly caught).
        cacheKey = `${routePrefix}default:voice:${botIdentity ?? 'active'}`;
      } else {
        if (botIdentity) {
          cacheKey = `${routePrefix}default:${botIdentity}`;
        } else {
          const defaultKey = `${routePrefix}default`;
          const defaultPrev = this.byKey.get(defaultKey);
          if (defaultPrev && !looksLikeFork && defaultPrev.systemDigest !== systemDigest) {
            let resumedKey: string | undefined;
            for (let i = this.history.length - 1; i >= 0; i--) {
              const h = this.history[i]!;
              if (h.isFork || h.isSidecar || h.failed || h.providerRoute !== providerRoute) continue;
              if (h.systemDigest === systemDigest && h.toolsDigest === toolsMeta.digest) {
                resumedKey = h.cacheKey;
                break;
              }
            }
            if (resumedKey) {
              cacheKey = resumedKey;
            } else if (
              msgs.length <= 2 &&
              defaultPrev.messageHashes.length >= 2 &&
              msgs[1]?.role !== 'system' &&
              msgs[1]?.role !== 'developer' &&
              msgHashes[1] !== defaultPrev.messageHashes[1]
            ) {
              cacheKey = `${routePrefix}peer:${systemDigest}`;
            }
          }
        }
      }
    }

    const nonSidecarHistory = this.history.filter(
      (h) => !h.isSidecar && !h.failed && h.providerRoute === providerRoute,
    );
    let prev = isSidecar ? undefined : this.byKey.get(cacheKey);
    let forkFromParentKey: string | undefined;
    let forkSharedPrefixRatio: number | undefined;

    const findBestPrefixMatch = (candidates: readonly PrefixState[], minMessages: number) => {
      let bestState: PrefixState | undefined;
      let bestMatched = 0;
      let bestTokens = 0;
      let bestIsFullPrefix = false;

      for (const state of candidates) {
        if (state.systemDigest !== systemDigest || state.toolsDigest !== toolsMeta.digest) continue;
        const matched = countSharedPrefix(state.messageHashes, msgHashes);
        if (matched < minMessages) continue;
        const matchedTok = toolsTokens + msgTokens.slice(0, matched).reduce((s, t) => s + t, 0);
        const isFullPrefix = matched === state.messageHashes.length;
        if (
          matchedTok > bestTokens ||
          (matchedTok === bestTokens && isFullPrefix && !bestIsFullPrefix)
        ) {
          bestState = state;
          bestMatched = matched;
          bestTokens = matchedTok;
          bestIsFullPrefix = isFullPrefix;
        }
      }
      return bestState
        ? {
            state: bestState,
            matched: bestMatched,
            matchedTokens: bestTokens,
            isFullPrefix: bestIsFullPrefix,
          }
        : null;
    };

    // Case 1: Brand-new cacheKey matching an earlier prefix (cross-key fork sharing)
    if (!isSidecar && !prev && nonSidecarHistory.length > 0) {
      const minMatched = looksLikeFork ? 1 : 2;
      const match = findBestPrefixMatch(nonSidecarHistory, minMatched);
      if (match) {
        prev = match.state;
        forkFromParentKey = match.state.cacheKey;
        forkSharedPrefixRatio =
          totalPromptTokens > 0
            ? Number(Math.min(1, match.matchedTokens / totalPromptTokens).toFixed(4))
            : 0;
      }
    } else if (!isSidecar && prev && looksLikeFork && nonSidecarHistory.length > 0) {
      // Case 2: Forked subagent reuses the parent's exact prompt_cache_key (e.g., #494 shared fork cache key
      // or loopback where prompt_cache_key defaults to 'default'). Match against prior non-fork parent prefixes
      // so we detect real fork prefix sharing even if parent already advanced concurrently.
      const parentCandidates = nonSidecarHistory.filter((h) => !h.isFork);
      const parentMatch =
        findBestPrefixMatch(parentCandidates, 2) ?? findBestPrefixMatch(parentCandidates, 1);
      if (parentMatch) {
        forkFromParentKey = parentMatch.state.cacheKey;
        forkSharedPrefixRatio =
          totalPromptTokens > 0
            ? Number(Math.min(1, parentMatch.matchedTokens / totalPromptTokens).toFixed(4))
            : 0;
      }

      // For prefix continuity scoring on a fork call, compare against the best prior history prefix
      // (either an earlier step of this fork or the parent state it branched from).
      const bestHistoryMatch = findBestPrefixMatch(nonSidecarHistory, 1);
      if (bestHistoryMatch) {
        prev = bestHistoryMatch.state;
      }
    }

    let breakReason: WireBreakReason = 'cold_start';
    const matchedPrefixMessages = prev ? countSharedPrefix(prev.messageHashes, msgHashes) : 0;
    const firstMismatchIndex = prev && matchedPrefixMessages < prev.messageHashes.length
      ? matchedPrefixMessages
      : null;
    let estimatedCachedTokens = 0;

    if (prev) {
      if (prev.systemDigest !== systemDigest) {
        breakReason = 'system_changed';
      } else if (prev.toolsDigest !== toolsMeta.digest) {
        breakReason = 'tools_changed';
        // System prompt still precedes tools in many providers, count partial conservatively as 0
        estimatedCachedTokens = 0;
      } else {
        const exactFullMatchAnyParent =
          Boolean(forkFromParentKey) &&
          nonSidecarHistory.some(
            (h) =>
              h.systemDigest === systemDigest &&
              h.toolsDigest === toolsMeta.digest &&
              h.messageHashes.length > 0 &&
              countSharedPrefix(h.messageHashes, msgHashes) === h.messageHashes.length,
          );
        const isWarmPrefix =
          matchedPrefixMessages === prev.messageHashes.length ||
          (msgHashes.length >= prev.messageHashes.length && exactFullMatchAnyParent);
        if (isWarmPrefix) {
          breakReason = 'warm_append';
        } else {
          breakReason = 'history_mutated';
        }
        estimatedCachedTokens =
          toolsTokens + msgTokens.slice(0, matchedPrefixMessages).reduce((s, t) => s + t, 0);
      }
    }

    const recordIndex = this.records.length;
    const hadByKeyEntry = this.byKey.has(cacheKey);
    const previousByKeyState = this.byKey.get(cacheKey);

    const nextState: PrefixState = {
      recordIndex,
      cacheKey,
      providerRoute,
      systemDigest,
      toolsDigest: toolsMeta.digest,
      systemPromptChars,
      toolsCount: toolsMeta.count,
      messageHashes: msgHashes,
      messageTokens: msgTokens,
      toolsTokens,
      isFork: Boolean(forkFromParentKey) || looksLikeFork,
      isSidecar,
      failed: opts.statusCode >= 400,
      previousByKeyState,
      hadByKeyEntry,
    };
    this.history.push(nextState);

    // Do not clobber an existing parent cacheKey trajectory with ephemeral sidecars, failed calls, or concurrent forks
    if (!isSidecar && !nextState.failed && (!looksLikeFork || !this.byKey.has(cacheKey))) {
      this.byKey.set(cacheKey, nextState);
    }

    const lastUser = [...msgs].reverse().find((m) => m.role === 'user');
    const rawLastUserText = extractTextContent(lastUser?.content ?? '');
    const strippedLastUserText = rawLastUserText.replace(/^\s*<system-reminder>[\s\S]*?<\/system-reminder>\s*/, '');
    const lastUserText = strippedLastUserText || rawLastUserText;
    const hasToolResult = msgs.some((m) => m.role === 'tool');
    const cacheHitRatio =
      totalPromptTokens > 0
        ? Number(Math.min(1, estimatedCachedTokens / totalPromptTokens).toFixed(4))
        : 0;

    const record: WireRequestRecord = {
      index: recordIndex,
      timestampMs: opts.timestampMs ?? Date.now(),
      path: reqPath,
      providerRoute,
      cacheKey,
      model: String(body.model ?? ''),
      messageCount: msgs.length,
      systemPromptChars,
      systemUtf8Bytes: Buffer.byteLength(fullSystemText),
      systemPromptTokens,
      rawSystemPrompt,
      toolsCount: toolsMeta.count,
      toolsBytes: toolsMeta.bytes,
      // Keep the legacy scoring input (zero for both absent tools and []).
      toolsUtf8Bytes: body.tools?.length === 0 ? 2 : toolsMeta.bytes,
      toolsDigest: toolsMeta.digest,
      toolsCanonicalSorted: toolsMeta.canonicalSorted,
      systemDigest,
      breakReason,
      rebuildReason: breakReason === 'cold_start' || breakReason === 'warm_append'
        ? null
        : breakReason === 'history_mutated' && prev && msgs.length < prev.messageHashes.length
          ? 'history_shortened'
          : breakReason,
      matchedPrefixMessages,
      firstMismatchIndex,
      estimatedPromptTokens: totalPromptTokens,
      estimatedCachedTokens,
      cacheHitRatio,
      ...(forkFromParentKey ? { forkFromParentKey } : {}),
      ...(forkSharedPrefixRatio !== undefined ? { forkSharedPrefixRatio } : {}),
      injectedTtftDelayMs: Math.max(0, opts.injectedTtftDelayMs ?? 0),
      imageCountInMessages: imageMeta.count,
      totalImageBytesInMessages: imageMeta.totalBytes,
      statusCode: opts.statusCode,
      latencyMs: opts.latencyMs,
      lastUserText: lastUserText.slice(0, 240),
      hasToolResult,
      isSubagentLike:
        Boolean(forkFromParentKey) ||
        looksLikeFork ||
        rawCacheKey.includes(':sub:') ||
        rawCacheKey.includes('subagent'),
      toolNames: toolsMeta.names,
    };
    const resolvedRole = benchRole ?? (isSidecar ? 'sidecar' : undefined);
    if (resolvedRole) Object.assign(record, { role: resolvedRole });
    this.records.push(record);
    return record;
  }
}

export interface MockLlmServerHandle {
  url: string;
  primaryUrl: string;
  fallbackUrl: string;
  ttsUrl: string;
  tracker: PrefixContinuityTracker;
  setScript: (handler: MockScriptHandler | null) => void;
  setTtsMode: (mode: MockTtsMode) => void;
  reset: () => void;
  close: () => Promise<void>;
}

function defaultMockScript(body: RecordedChatRequestBody): MockResponseSpec {
  const msgs = Array.isArray(body.messages) ? body.messages : [];
  const lastUser = [...msgs].reverse().find((m) => m.role === 'user');
  const txt = extractTextContent(lastUser?.content ?? '');
  return {
    text: `收到：${txt.slice(0, 80)}`,
    ttftDelayMs: 15,
  };
}

async function writeOpenAiSseResponse(
  res: ServerResponse,
  spec: MockResponseSpec,
  usage: { promptTokens: number; cachedTokens: number; reasoningTokens?: number },
  signal: { closed: boolean },
): Promise<void> {
  if (spec.httpStatus && spec.httpStatus >= 400) {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (spec.retryAfterSec !== undefined) headers['Retry-After'] = String(spec.retryAfterSec);
    res.writeHead(spec.httpStatus, headers);
    res.end(
      JSON.stringify(spec.errorBody ?? { error: { message: `Simulated HTTP ${spec.httpStatus}` } }),
    );
    return;
  }

  if (spec.ttftDelayMs && spec.ttftDelayMs > 0) {
    await sleep(spec.ttftDelayMs);
    if (signal.closed || res.writableEnded) return;
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  res.flushHeaders?.();

  const chunks =
    spec.chunks && spec.chunks.length > 0 ? spec.chunks : spec.text ? [spec.text] : [];

  if (spec.streamDropAfterFirstChunk) {
    const firstChunk = chunks[0] ?? 'partial';
    res.write(
      `data: ${JSON.stringify({
        id: 'chatcmpl-bench-drop',
        object: 'chat.completion.chunk',
        choices: [
          {
            index: 0,
            delta: { role: 'assistant', content: firstChunk },
            finish_reason: null,
          },
        ],
      })}\n\n`,
    );
    await sleep(15);
    if (!signal.closed && !res.writableEnded) {
      res.on('error', () => {
        // swallow intentional drop error
      });
      res.socket?.destroy();
      res.destroy();
    }
    return;
  }

  for (let i = 0; i < chunks.length; i++) {
    if (signal.closed || res.writableEnded) return;
    if (i > 0 && spec.chunkDelayMs && spec.chunkDelayMs > 0) {
      await sleep(spec.chunkDelayMs);
      if (signal.closed || res.writableEnded) return;
    }
    res.write(
      `data: ${JSON.stringify({
        id: 'chatcmpl-bench',
        object: 'chat.completion.chunk',
        choices: [
          {
            index: 0,
            delta: { ...(i === 0 ? { role: 'assistant' } : {}), content: chunks[i] },
            finish_reason: null,
          },
        ],
      })}\n\n`,
    );
  }

  const toolCalls = spec.toolCalls ?? [];
  if (toolCalls.length > 0) {
    res.write(
      `data: ${JSON.stringify({
        id: 'chatcmpl-bench-tc',
        object: 'chat.completion.chunk',
        choices: [
          {
            index: 0,
            delta: {
              ...(chunks.length === 0 ? { role: 'assistant' } : {}),
              tool_calls: toolCalls.map((tc, i) => ({
                index: i,
                id: tc.id ?? `call_bench_${Date.now()}_${i}`,
                type: 'function',
                function: {
                  name: tc.name,
                  arguments: JSON.stringify(tc.arguments),
                },
              })),
            },
            finish_reason: null,
          },
        ],
      })}\n\n`,
    );
  }

  const finishReason = toolCalls.length > 0 ? 'tool_calls' : 'stop';
  const completionTokens = Math.max(4, approxTokens(chunks.join('')) + toolCalls.length * 12);
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-bench-end',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
      usage: {
        prompt_tokens: usage.promptTokens,
        completion_tokens: completionTokens,
        ...(usage.reasoningTokens != null ? { completion_tokens_details: { reasoning_tokens: usage.reasoningTokens } } : {}),
        total_tokens: usage.promptTokens + completionTokens,
        prompt_tokens_details: {
          cached_tokens: usage.cachedTokens,
        },
      },
    })}\n\n`,
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

/** Scripted Messages endpoint for the offline competitor benchmark. */
function writeAnthropicSseResponse(
  res: ServerResponse, spec: MockResponseSpec, wire: WireRequestRecord, reasoningTokens?: number,
): void {
  const emit = (type: string, fields: Record<string, unknown> = {}) =>
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
  emit('message_start', { message: {
    id: 'msg_bench', type: 'message', role: 'assistant', model: wire.model, content: [],
    usage: {
      input_tokens: wire.estimatedPromptTokens - wire.estimatedCachedTokens,
      cache_read_input_tokens: wire.estimatedCachedTokens, cache_creation_input_tokens: 0, output_tokens: 0,
    },
  } });
  let index = 0;
  const text = spec.chunks?.join('') ?? spec.text ?? '';
  if (text) {
    emit('content_block_start', { index, content_block: { type: 'text', text: '' } });
    emit('content_block_delta', { index, delta: { type: 'text_delta', text } });
    emit('content_block_stop', { index: index++ });
  }
  const calls = spec.toolCalls ?? [];
  for (const call of calls) {
    emit('content_block_start', { index, content_block: {
      type: 'tool_use', id: call.id ?? `toolu_bench_${index}`, name: call.name, input: {},
    } });
    emit('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(call.arguments) } });
    emit('content_block_stop', { index: index++ });
  }
  emit('message_delta', {
    delta: { stop_reason: calls.length ? 'tool_use' : 'end_turn' },
    usage: { output_tokens: Math.max(4, approxTokens(text) + calls.length * 12), reasoning_tokens: reasoningTokens },
  });
  emit('message_stop');
  res.end();
}

function classifyChatRoute(reqUrl: string): { isChat: boolean; providerRoute: string; reqPath: string } {
  const reqPath = reqUrl.split('?')[0] ?? reqUrl;
  if (reqPath === '/primary/v1/chat/completions' || reqPath.startsWith('/primary/v1/chat/completions')) {
    return { isChat: true, providerRoute: 'primary', reqPath };
  }
  if (reqPath === '/fallback/v1/chat/completions' || reqPath.startsWith('/fallback/v1/chat/completions')) {
    return { isChat: true, providerRoute: 'fallback', reqPath };
  }
  if (reqPath === '/v1/messages' || reqPath === '/v1/chat/completions' || reqPath.startsWith('/v1/chat/completions')) {
    return { isChat: true, providerRoute: 'default', reqPath };
  }
  return { isChat: false, providerRoute: 'default', reqPath };
}

export async function startMockLlmServer(options: { reasoningTokens?: number } = {}): Promise<MockLlmServerHandle> {
  const tracker = new PrefixContinuityTracker();
  let activeScript: MockScriptHandler | null = null;
  let ttsMode: MockTtsMode = 'ok';
  let callIndex = 0;
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();

  const server = http.createServer(async (req, res) => {
    const reqUrl = req.url ?? '/';
    const reqPath = reqUrl.split('?')[0] ?? reqUrl;

    if (
      req.method === 'GET' &&
      (reqPath.startsWith('/v1/models') ||
        reqPath.startsWith('/primary/v1/models') ||
        reqPath.startsWith('/fallback/v1/models'))
    ) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'bench-gpt' }] }));
      return;
    }

    if (
      req.method === 'POST' &&
      (reqPath.startsWith('/v1/audio/speech') ||
        reqPath.startsWith('/primary/v1/audio/speech') ||
        reqPath.startsWith('/fallback/v1/audio/speech'))
    ) {
      for await (const _chunk of req) {
        // discard
      }
      if (ttsMode === 'http400') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'Reference not found', status: 400 }));
        return;
      }
      if (ttsMode === 'timeout') {
        await new Promise<void>((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            activeTimers.delete(timer);
            resolve();
          };
          const timer = setTimeout(() => {
            if (!res.writableEnded && !res.headersSent) {
              res.writeHead(504, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: { message: 'Simulated TTS timeout' } }));
            }
            finish();
          }, 12_000);
          activeTimers.add(timer);
          req.once('close', finish);
          res.once('close', finish);
        });
        return;
      }
      await sleep(15);
      if (res.writableEnded) return;
      res.writeHead(200, { 'Content-Type': 'audio/wav' });
      res.end(makeFakeWavBuffer(1600));
      return;
    }

    const chatRoute = classifyChatRoute(reqUrl);
    if (req.method === 'POST' && chatRoute.isChat) {
      const startMs = Date.now();
      const chunks: Buffer[] = [];
      for await (const ch of req) chunks.push(ch as Buffer);
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = (raw ? JSON.parse(raw) : {}) as RecordedChatRequestBody;
      const msgs = Array.isArray(body.messages) ? body.messages : [];
      const anthropic = reqPath === '/v1/messages';
      const lastToolMsg = anthropic
        ? msgs.flatMap(m => m.role === 'user' && Array.isArray(m.content) ? m.content : [])
          .findLast(block => block?.type === 'tool_result')
        : [...msgs].reverse().find((m) => m.role === 'tool');
      const lastAssistantMsg = [...msgs].reverse().find((m) => m.role === 'assistant');

      const wire = tracker.record(chatRoute.reqPath, body, {
        timestampMs: startMs,
        statusCode: 200,
        latencyMs: 0,
        providerRoute: chatRoute.providerRoute,
        injectedTtftDelayMs: 0,
        ...readBenchWireMetaHeaders(req.headers),
      });
      const idx = callIndex++;

      const signal = { closed: false };
      res.on('close', () => {
        signal.closed = true;
      });

      try {
        const handler = activeScript ?? defaultMockScript;
        const spec = await handler(body, idx, wire, {
          allCalls: tracker.records,
          lastToolResultText: extractTextContent(lastToolMsg?.content ?? ''),
          lastAssistantText: extractTextContent(lastAssistantMsg?.content ?? ''),
        });
        const finalStatus = spec.httpStatus ?? 200;
        const injectedDelay = Math.max(0, spec.ttftDelayMs ?? 0);
        tracker.finalizeRecord(wire, {
          statusCode: finalStatus,
          injectedTtftDelayMs: injectedDelay,
        });
        if (anthropic && finalStatus === 200) {
          writeAnthropicSseResponse(res, spec, wire, options.reasoningTokens);
        } else {
          await writeOpenAiSseResponse(
            res,
            spec,
            {
              promptTokens: Math.max(32, wire.estimatedPromptTokens),
              cachedTokens: wire.estimatedCachedTokens,
              reasoningTokens: options.reasoningTokens,
            },
            signal,
          );
        }
        wire.latencyMs = Date.now() - startMs;
      } catch (err) {
        tracker.finalizeRecord(wire, {
          statusCode: 500,
          latencyMs: Date.now() - startMs,
        });
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              error: { message: err instanceof Error ? err.message : String(err) },
            }),
          );
        }
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({ error: { message: `Unhandled mock route: ${req.method} ${reqUrl}` } }),
    );
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const origin = `http://127.0.0.1:${addr.port}`;
  const base = `${origin}/v1`;

  return {
    url: base,
    primaryUrl: `${origin}/primary/v1`,
    fallbackUrl: `${origin}/fallback/v1`,
    ttsUrl: `${base}/audio/speech`,
    tracker,
    setScript(handler) {
      activeScript = handler;
      callIndex = 0;
    },
    setTtsMode(mode) {
      ttsMode = mode;
    },
    reset() {
      tracker.reset();
      callIndex = 0;
      activeScript = null;
      ttsMode = 'ok';
    },
    close() {
      for (const t of activeTimers) clearTimeout(t);
      activeTimers.clear();
      return new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    },
  };
}

export interface RecordingProxyHandle {
  url: string;
  tracker: PrefixContinuityTracker;
  reset: () => void;
  close: () => Promise<void>;
}

/**
 * Transparent streaming proxy for Tier 2 live LLM runs.
 * Forwards requests to upstream baseUrl without buffering SSE chunks or logging secrets.
 * Preserves arbitrary base paths (`/v1`, `/api/v1`, or bare origin) and passively extracts
 * provider-reported prompt/cached token usage from OpenAI Chat, Responses, and Anthropic SSE streams.
 */
export async function startRecordingProxy(upstreamBaseUrl: string): Promise<RecordingProxyHandle> {
  const tracker = new PrefixContinuityTracker();
  const normalizedUpstream = upstreamBaseUrl.trim().replace(/\/+$/, '');
  const parsedUpstream = new URL(normalizedUpstream);
  const basePath = parsedUpstream.pathname.replace(/\/+$/, '');

  const server = http.createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const startMs = Date.now();
    const reqUrl = req.url ?? '/';

    let targetUrl: string;
    if (basePath && (reqUrl === basePath || reqUrl.startsWith(`${basePath}/`) || reqUrl.startsWith(`${basePath}?`))) {
      const rel = reqUrl.slice(basePath.length);
      targetUrl = `${normalizedUpstream}${rel}`;
    } else if (basePath && reqUrl.startsWith('/v1/') && basePath.endsWith('/v1')) {
      targetUrl = `${normalizedUpstream}${reqUrl.slice(3)}`;
    } else if (
      reqUrl.startsWith('/chat/completions') ||
      reqUrl.startsWith('/responses') ||
      reqUrl.startsWith('/messages') ||
      reqUrl.startsWith('/models')
    ) {
      targetUrl = `${normalizedUpstream}${reqUrl}`;
    } else {
      targetUrl = `${parsedUpstream.origin}${reqUrl.startsWith('/') ? reqUrl : `/${reqUrl}`}`;
    }

    const chunks: Buffer[] = [];
    for await (const ch of req) chunks.push(ch as Buffer);
    const bodyBuf = Buffer.concat(chunks);

    let parsedBody: RecordedChatRequestBody | null = null;
    const isPost = (req.method ?? 'GET').toUpperCase() === 'POST';
    if (isPost && bodyBuf.length > 0) {
      try {
        parsedBody = JSON.parse(bodyBuf.toString('utf8')) as RecordedChatRequestBody;
      } catch {
        parsedBody = null;
      }
    }

    const forwardHeaders = new Headers();
    for (const [key, val] of Object.entries(req.headers)) {
      const lower = key.toLowerCase();
      if (
        lower === 'host' ||
        lower === 'content-length' ||
        lower === 'connection' ||
        lower === 'accept-encoding' ||
        lower === 'x-rokbot-bench-role' ||
        lower === 'x-rokbot-bench-agent'
      ) {
        continue;
      }
      if (val === undefined) continue;
      forwardHeaders.set(key, Array.isArray(val) ? val.join(', ') : val);
    }

    const ac = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) ac.abort();
    });

    // Reserve the request at ingress, including when fetch fails before headers.
    const wire =
      parsedBody &&
      (reqUrl.includes('/chat/completions') || reqUrl.includes('/responses') || reqUrl.includes('/messages'))
        ? tracker.record(reqUrl.split('?')[0] ?? reqUrl, parsedBody, {
            timestampMs: startMs,
            statusCode: 200,
            latencyMs: 0,
            ...readBenchWireMetaHeaders(req.headers),
          })
        : null;
    let statusCode = 502;
    let sawTerminalEvent = false;
    const upstreamStartMs = Date.now();
    try {
      const upstreamResp = await fetch(targetUrl, {
        method: req.method ?? 'GET',
        headers: forwardHeaders,
        ...(isPost && bodyBuf.length > 0 ? { body: bodyBuf } : {}),
        signal: ac.signal,
      });

      statusCode = upstreamResp.status;
      const respHeaders: Record<string, string> = {};
      upstreamResp.headers.forEach((v, k) => {
        const lk = k.toLowerCase();
        if (lk === 'transfer-encoding' || lk === 'content-length' || lk === 'content-encoding')
          return;
        respHeaders[k] = v;
      });
      res.writeHead(upstreamResp.status, respHeaders);
      res.flushHeaders?.();

      const isSse = (upstreamResp.headers.get('content-type') ?? '').toLowerCase().includes('text/event-stream');
      const decoder = wire ? new TextDecoder() : null;
      const splitter = new ThinkTagSplitter();
      let sseTail = '';
      let eventName = '';
      const nonSseChunks: Buffer[] | null = wire && !isSse ? [] : null;
      const observe = (payload: string, receivedAtMs: number) => {
        if (!wire || !payload) return;
        if (payload === '[DONE]') {
          sawTerminalEvent = true;
          return;
        }
        try {
          const parsed = JSON.parse(payload) as Record<string, unknown>;
          parsed.type ??= eventName;
          if (parsed.type === 'response.completed' || parsed.type === 'message_stop') {
            sawTerminalEvent = true;
          }
          if (wire.providerTtftMs === undefined && hasVisibleSseDelta(parsed, splitter)) {
            wire.providerTtftMs = Math.max(0, receivedAtMs - upstreamStartMs);
            wire.injectedTtftDelayMs = wire.providerTtftMs;
          }
          const usage = extractProviderUsageFromSseEvent(parsed);
          if (usage?.promptTokens !== undefined) wire.providerPromptTokens = usage.promptTokens;
          if (usage?.cachedTokens !== undefined) wire.providerCachedTokens = usage.cachedTokens;
        } catch {
          // A non-JSON provider frame must not interrupt forwarding.
        }
      };

      if (upstreamResp.body) {
        const reader = upstreamResp.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const receivedAtMs = Date.now();
          const buf = Buffer.from(value);
          // Zero-buffer immediate forward to Host
          if (!res.writableEnded) res.write(buf);

          // Passive timing and usage tap, after forwarding the original bytes.
          if (wire && decoder) {
            if (isSse) {
              sseTail += decoder.decode(buf, { stream: true });
              const lines = sseTail.split(/\r?\n/);
              sseTail = lines.pop() ?? '';
              for (const line of lines) {
                if (line === '') eventName = '';
                else if (line.startsWith('event:')) eventName = line.slice(6).trim();
                else if (line.startsWith('data:')) observe(line.slice(5).trim(), receivedAtMs);
              }
            } else if (nonSseChunks) {
              nonSseChunks.push(buf);
            }
          }
        }
      }
      if (!res.writableEnded) res.end();

      if (nonSseChunks?.length && upstreamResp.ok) {
        observe(Buffer.concat(nonSseChunks).toString('utf8'), Date.now());
      } else if (sseTail.startsWith('data:')) {
        observe(sseTail.slice(5).trim(), Date.now());
      }
    } catch (err) {
      // A consumer may stop reading immediately at [DONE], before HTTP EOF.
      // Keep that completed request successful; roll back an actual mid-stream failure.
      if (!sawTerminalEvent && statusCode < 400) statusCode = 502;
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              message: `Proxy upstream error: ${err instanceof Error ? err.message : String(err)}`,
            },
          }),
        );
      } else if (!res.writableEnded) {
        res.end();
      }
    } finally {
      if (wire) tracker.finalizeRecord(wire, { statusCode, latencyMs: Date.now() - startMs });
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const proxyUrl = `http://127.0.0.1:${addr.port}${basePath}`;

  return {
    url: proxyUrl,
    tracker,
    reset() {
      tracker.reset();
    },
    close() {
      return new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    },
  };
}

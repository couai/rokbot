import { createHash } from 'node:crypto';
import type { ChatMessage, ToolSpec } from '../providers/types.js';
import { canonicalizeJson } from '../providers/canonical-json.js';

export const FORK_PLACEHOLDER_RESULT =
  '[Forked task delegated to parallel subagent — parent tool call continues independently]';

export interface ForkPrefixParityResult {
  parityOk: boolean;
  sharedPrefixCount: number;
  sharedPrefixChars: number;
  toolsParityOk: boolean;
  parentToolsDigest: string;
  forkToolsDigest: string;
  mismatchReason?: string;
}

function stableDigest(value: unknown): string {
  const canonical = JSON.stringify(canonicalizeJson(value));
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

export function computeToolsSchemaDigest(tools: readonly ToolSpec[]): string {
  const normalized = tools.map((t) => ({
    name: t.name,
    description: t.description ?? '',
    parameters: t.parameters ?? null,
  }));
  return stableDigest(normalized);
}

function normalizeMessageForParity(msg: ChatMessage): Record<string, unknown> {
  if (msg.role === 'assistant') {
    return {
      role: msg.role,
      content: msg.content ?? '',
      ...(msg.toolCalls && msg.toolCalls.length > 0 ? { toolCalls: msg.toolCalls } : {}),
    };
  }
  if (msg.role === 'tool') {
    return {
      role: msg.role,
      toolCallId: msg.toolCallId ?? '',
      name: msg.name ?? '',
      content: msg.content ?? '',
    };
  }
  return {
    role: msg.role,
    content: msg.content ?? '',
  };
}

export function computeMessagesPrefixDigest(messages: readonly ChatMessage[]): string {
  return stableDigest(messages.map(normalizeMessageForParity));
}

function estimateMsgChars(msg: ChatMessage): number {
  let n = typeof msg.content === 'string' ? msg.content.length : 0;
  if (msg.role === 'assistant' && Array.isArray(msg.toolCalls)) {
    n += JSON.stringify(msg.toolCalls).length;
  }
  return n;
}

/**
 * Build child subagent messages that share a byte-identical prefix with the parent's
 * already-sent request (`parentMessages`).
 *
 * Mirrors Claude Code's fork-subagent invariant:
 * - Never re-renders or mutates `system` or historical turns.
 * - Closes any trailing unmatched assistant `toolCalls` with deterministic
 *   `FORK_PLACEHOLDER_RESULT` entries so concurrent forks share identical prefix bytes
 *   and satisfy strict Anthropic/OpenAI tool-call adjacency.
 * - Appends a single focused subtask user message at the very end.
 */
export function buildByteExactForkMessages(params: {
  parentMessages: readonly ChatMessage[];
  taskPrompt: string;
  worktreeNotice?: string;
  initialImages?: { mimeType: string; base64: string }[];
  cloneMessage?: (msg: ChatMessage) => ChatMessage;
}): ChatMessage[] {
  const clone = params.cloneMessage ?? ((m: ChatMessage) => ({ ...m }));
  const cloned: ChatMessage[] = params.parentMessages.map(clone);

  // Collect any unmatched tool_call IDs in the trailing assistant turn
  const answeredIds = new Set<string>();
  let lastAssistantWithCallsIdx = -1;
  for (let i = cloned.length - 1; i >= 0; i--) {
    const m = cloned[i]!;
    if (m.role === 'tool' && m.toolCallId) {
      answeredIds.add(m.toolCallId);
      continue;
    }
    if (m.role === 'assistant' && Array.isArray(m.toolCalls) && m.toolCalls.length > 0) {
      lastAssistantWithCallsIdx = i;
      break;
    }
    if (m.role === 'user' || m.role === 'system') {
      break;
    }
  }
  if (lastAssistantWithCallsIdx >= 0) {
    const asst = cloned[lastAssistantWithCallsIdx]!;
    if (asst.role === 'assistant') {
      for (const tc of asst.toolCalls ?? []) {
        if (!tc.id || answeredIds.has(tc.id)) continue;
        cloned.push({
          role: 'tool',
          toolCallId: tc.id,
          name: tc.name,
          content: FORK_PLACEHOLDER_RESULT,
        });
      }
    }
  }

  const notice = params.worktreeNotice ?? '';
  const imgs =
    Array.isArray(params.initialImages) && params.initialImages.length > 0
      ? params.initialImages.slice(-2)
      : undefined;

  cloned.push({
    role: 'user',
    turnContinuation: true,
    content: `[Forked subagent task — you inherit the parent conversation above. Complete ONLY this focused subtask directly and return a concise result. Do not spawn further subagents.]${notice}\n\n${params.taskPrompt}`,
    ...(imgs ? { images: imgs } : {}),
  });

  return cloned;
}

/**
 * Verify that a forked subagent preserves byte-exact parity with its parent's
 * message prefix and exact ordered tool schema array.
 */
export function verifyForkPrefixParity(params: {
  parentMessages: readonly ChatMessage[];
  forkMessages: readonly ChatMessage[];
  parentTools: readonly ToolSpec[];
  forkTools: readonly ToolSpec[];
}): ForkPrefixParityResult {
  const parentToolsDigest = computeToolsSchemaDigest(params.parentTools);
  const forkToolsDigest = computeToolsSchemaDigest(params.forkTools);
  const toolsParityOk = parentToolsDigest === forkToolsDigest;

  const maxLen = Math.min(params.parentMessages.length, params.forkMessages.length);
  let sharedPrefixCount = 0;
  let sharedPrefixChars = 0;
  let mismatchReason: string | undefined;

  for (let i = 0; i < maxLen; i++) {
    const pDigest = stableDigest(normalizeMessageForParity(params.parentMessages[i]!));
    const fDigest = stableDigest(normalizeMessageForParity(params.forkMessages[i]!));
    if (pDigest !== fDigest) {
      mismatchReason = `message[${i}] diverged (${params.parentMessages[i]!.role} vs ${params.forkMessages[i]!.role})`;
      break;
    }
    sharedPrefixCount += 1;
    sharedPrefixChars += estimateMsgChars(params.parentMessages[i]!);
  }

  const allParentMatched = sharedPrefixCount === params.parentMessages.length;
  if (!allParentMatched && !mismatchReason) {
    mismatchReason = `fork shorter than parent (${params.forkMessages.length} < ${params.parentMessages.length})`;
  }
  if (!toolsParityOk && !mismatchReason) {
    mismatchReason = `tools schema digest diverged (${parentToolsDigest} != ${forkToolsDigest})`;
  }

  return {
    parityOk: allParentMatched && toolsParityOk,
    sharedPrefixCount,
    sharedPrefixChars,
    toolsParityOk,
    parentToolsDigest,
    forkToolsDigest,
    ...(mismatchReason ? { mismatchReason } : {}),
  };
}

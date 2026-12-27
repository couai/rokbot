import { stripThinkTagBlocks } from './providers/think-tag-filter.js';
import type { ChatMessage, ToolSpec } from './providers/types.js';

export interface VoiceCallTurnInput {
  speaker: 'user' | 'assistant';
  text: string;
}

export interface NormalizeVoiceSidecarMessagesParams {
  rawMessages: ChatMessage[];
  priorCallTurns?: VoiceCallTurnInput[];
  voicePrompt: string;
  visionImages?: Array<{ mimeType: string; base64: string }>;
  modelSupportsVision?: boolean;
  maxTextLen?: number;
  maxHistoryTurns?: number;
  maxCallTurns?: number;
}

/**
 * Sanitize and normalize conversation messages for the live voice frontdesk:
 * - Preserves system messages untouched.
 * - Drops all tool messages and tool-only/empty assistant messages.
 * - Strips `<think>` / reasoning blocks from historical assistant turns.
 * - Truncates historical turns and replaces historical image payloads with a short note.
 * - Ensures strict user/assistant role alternation (drops leading assistant turns, merges adjacent same-role turns with '\n\n').
 * - Only attaches live screen `visionImages` onto the final user message when the active voice model supports vision.
 */
function sliceSteppedTail<T>(items: readonly T[], maxItems: number): T[] {
  if (items.length <= maxItems) return items.slice();
  const stride = Math.max(2, Math.floor(maxItems / 2));
  const dropCount = Math.ceil((items.length - maxItems) / stride) * stride;
  return items.slice(Math.min(dropCount, Math.max(0, items.length - 1)));
}

export function normalizeVoiceSidecarMessages(
  params: NormalizeVoiceSidecarMessagesParams,
): ChatMessage[] {
  const maxTextLen = params.maxTextLen ?? 2000;
  const maxHistoryTurns = params.maxHistoryTurns ?? 12;
  const maxCallTurns = params.maxCallTurns ?? 16;

  const capText = (raw: string): string =>
    raw.length > maxTextLen ? `${raw.slice(0, maxTextLen)}...[truncated]` : raw;

  const sysMsgs: ChatMessage[] = [];
  const convMsgs: Array<{ role: 'user' | 'assistant'; content: string }> = [];

  for (const m of params.rawMessages) {
    if (m.role === 'system') {
      sysMsgs.push(m);
      continue;
    }
    if (m.role === 'tool') continue;
    if (m.role === 'user') {
      const base = capText((m.content ?? '').trim());
      const imgNote =
        Array.isArray(m.images) && m.images.length > 0
          ? `[${m.images.length} image(s) omitted]`
          : '';
      const combined = [base, imgNote].filter(Boolean).join('\n');
      if (!combined) continue;
      convMsgs.push({ role: 'user', content: combined });
      continue;
    }
    if (m.role === 'assistant') {
      const stripped = stripThinkTagBlocks(m.content ?? '').trim();
      const text = capText(stripped);
      if (!text) continue;
      convMsgs.push({ role: 'assistant', content: text });
    }
  }

  const turnMsgs: Array<{ role: 'user' | 'assistant'; content: string }> = sliceSteppedTail(
    convMsgs,
    maxHistoryTurns,
  );
  if (Array.isArray(params.priorCallTurns) && params.priorCallTurns.length > 0) {
    for (const turn of sliceSteppedTail(params.priorCallTurns, maxCallTurns)) {
      const text = typeof turn.text === 'string' ? turn.text.trim() : '';
      if (!text) continue;
      turnMsgs.push({
        role: turn.speaker === 'user' ? 'user' : 'assistant',
        content: text,
      });
    }
  }
  turnMsgs.push({ role: 'user', content: params.voicePrompt });

  let firstUserIdx = 0;
  while (firstUserIdx < turnMsgs.length && turnMsgs[firstUserIdx]!.role !== 'user') {
    firstUserIdx++;
  }
  const normalizedTurns: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  for (let i = firstUserIdx; i < turnMsgs.length; i++) {
    const cur = turnMsgs[i]!;
    const prev = normalizedTurns[normalizedTurns.length - 1];
    if (prev && prev.role === cur.role) {
      prev.content = `${prev.content}\n\n${cur.content}`;
    } else {
      normalizedTurns.push({ role: cur.role, content: cur.content });
    }
  }

  const messages: ChatMessage[] = [...sysMsgs, ...normalizedTurns];
  if (
    params.modelSupportsVision === true &&
    Array.isArray(params.visionImages) &&
    params.visionImages.length > 0 &&
    messages.length > 0
  ) {
    const last = messages[messages.length - 1];
    if (last && last.role === 'user') {
      messages[messages.length - 1] = { ...last, images: params.visionImages };
    }
  }
  return messages;
}

/**
 * Lower reasoning effort automatically for low-latency spoken voice turns unless the user
 * explicitly configured an effort on a dedicated voice call route.
 */
export function capVoiceReasoningEffort(
  candEffort: string | undefined,
  supportedEfforts: readonly string[] | undefined,
  isExplicitVoiceEffort: boolean,
  opts?: { preserveDefaultEffort?: boolean },
): string | undefined {
  if (isExplicitVoiceEffort) {
    return candEffort;
  }
  if (opts?.preserveDefaultEffort) {
    if (
      candEffort === 'high' ||
      candEffort === 'xhigh' ||
      candEffort === 'max' ||
      candEffort === 'medium'
    ) {
      return 'low';
    }
    return candEffort ?? 'default';
  }
  if (Array.isArray(supportedEfforts) && supportedEfforts.length > 0) {
    for (const candidate of ['none', 'minimal', 'low'] as const) {
      if (supportedEfforts.includes(candidate)) {
        return candidate;
      }
    }
    return 'default';
  }
  if (
    candEffort === 'high' ||
    candEffort === 'xhigh' ||
    candEffort === 'max' ||
    candEffort === 'medium'
  ) {
    return 'low';
  }
  return 'default';
}

export function buildVoiceOrchestrationTools(opts: { includeTransfer: boolean }): ToolSpec[] {
  const tools: ToolSpec[] = [
    {
      name: 'RunVoiceTask',
      description:
        'Run an action or multi-step task (desktop/app control, clicking UI, browser automation, web search, shell/code execution, or file edits) in an isolated background worker dedicated to this voice call, without posting into text chat or blocking text conversations.',
      parameters: {
        type: 'object',
        properties: {
          task: {
            type: 'string',
            description: 'Clear, self-contained description of what to do.',
          },
          includeLiveScreen: {
            type: 'boolean',
            description: 'Pass the latest 1 live screen frame in memory to the worker (default true).',
          },
          interruptCurrent: {
            type: 'boolean',
            description:
              'Stop the currently running voice-call task first if replacing it (does NOT affect text chat).',
          },
          reuseCurrentTask: {
            type: 'boolean',
            description:
              'Continue or follow up inside the active voice-call worker instead of starting a fresh one.',
          },
        },
        required: ['task'],
      },
    },
    {
      name: 'SteerVoiceTask',
      description:
        "Send a mid-task adjustment or follow-up instruction to the currently running voice-call task without restarting it (e.g., \"don't click that\", \"open Safari instead\").",
      parameters: {
        type: 'object',
        properties: {
          instruction: {
            type: 'string',
            description: 'The adjustment or follow-up instruction for the running voice-call task.',
          },
        },
        required: ['instruction'],
      },
    },
    {
      name: 'CheckVoiceTaskStatus',
      description:
        'Check live progress, recent results, and any permission prompts for tasks started in this voice call.',
      parameters: {
        type: 'object',
        properties: {},
      },
    },
    {
      name: 'CancelVoiceTask',
      description:
        'Immediately stop the currently running task started from this voice call (does NOT interrupt unrelated text chat work).',
      parameters: {
        type: 'object',
        properties: {
          reason: {
            type: 'string',
            description: 'Short reason for cancellation.',
          },
        },
      },
    },
  ];

  if (opts.includeTransfer) {
    tools.push({
      name: 'TransferVoiceCall',
      description: 'Transfer the active live voice call to another Bot (by toAgentId or exact toAgentName).',
      parameters: {
        type: 'object',
        properties: {
          toAgentId: { type: 'string', description: 'Target bot agent ID.' },
          toAgentName: { type: 'string', description: 'Target bot exact display name.' },
          reason: { type: 'string', description: 'Short reason for transferring the call.' },
        },
      },
    });
  }

  return tools;
}

export function isToolsRejected400Error(err: unknown): boolean {
  const status = (err as { status?: number | null } | null)?.status;
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const looks400 = status === 400 || /\b400\b/.test(msg);
  if (!looks400) return false;
  return /\btools?\b|\bfunction[_ ]?call|\btool_choice\b|does not support tools/i.test(msg);
}

function normalizeVoiceSpeechForDedupe(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .trim();
}

function splitSpeechClausesWithDelims(raw: string): string[] {
  const parts = raw.match(/[^。！？!?.,，；;、\n]+[。！？!?.,，；;、\n]*/gu);
  return parts ? parts.filter((p) => p.length > 0) : raw ? [raw] : [];
}

/**
 * Strip duplicated leading sentence(s)/clause(s) from a voice tool follow-up step
 * so TTS and call transcripts never stutter (e.g. "好，停了。" + "好，停了，不点了，听你的。").
 */
export function dedupeVoiceStepContinuation(priorSpoken: string, nextStepText: string): string {
  const prior = priorSpoken.trim();
  const next = nextStepText.trimStart();
  if (!prior || !next) return nextStepText;

  const normPrior = normalizeVoiceSpeechForDedupe(prior);
  const normNext = normalizeVoiceSpeechForDedupe(next);
  if (!normPrior || !normNext) return nextStepText;
  if (normNext === normPrior) return '';

  const priorClauses = splitSpeechClausesWithDelims(prior)
    .map((c) => normalizeVoiceSpeechForDedupe(c))
    .filter(Boolean);
  const nextClauses = splitSpeechClausesWithDelims(next);
  if (nextClauses.length === 0) return nextStepText;

  // Build candidate prior suffixes (full prior + final sentence/clauses) to match against leading prefix of next.
  const normPriorCandidates = new Set<string>([normPrior]);
  let suffix = '';
  for (let i = priorClauses.length - 1; i >= 0; i--) {
    suffix = priorClauses[i]! + suffix;
    if (suffix.length >= 2) normPriorCandidates.add(suffix);
  }
  const priorSentences = (prior.match(/[^。！？!?\n]+[。！？!?\n]*/gu) ?? [prior])
    .map((s) => normalizeVoiceSpeechForDedupe(s))
    .filter(Boolean);
  if (priorSentences.length > 0) {
    normPriorCandidates.add(priorSentences[priorSentences.length - 1]!);
  }

  let bestDropCount = 0;
  let prefixAcc = '';
  for (let i = 0; i < nextClauses.length; i++) {
    prefixAcc += normalizeVoiceSpeechForDedupe(nextClauses[i]!);
    if (!prefixAcc) continue;
    if (normPriorCandidates.has(prefixAcc)) {
      bestDropCount = i + 1;
    } else if (
      prefixAcc.length >= 4 &&
      (normPrior.startsWith(prefixAcc) || (priorSentences.length > 0 && priorSentences[priorSentences.length - 1]!.startsWith(prefixAcc)))
    ) {
      // Partial prefix still matching; keep checking until full match or mismatch
      continue;
    } else {
      break;
    }
  }

  if (bestDropCount > 0) {
    return nextClauses
      .slice(bestDropCount)
      .join('')
      .replace(/^[\s.,，。；;、！？!?:：]+/u, '')
      .trimStart();
  }

  // Fallback: direct normalized prefix strip if prior ended without clause delimiter matching cleanly.
  const trimmedMatchTarget = priorSentences.length > 0 ? priorSentences[priorSentences.length - 1]! : normPrior;
  if (normNext.startsWith(trimmedMatchTarget) && trimmedMatchTarget.length >= 2) {
    let seen = 0;
    let cutIdx = 0;
    while (cutIdx < next.length && seen < trimmedMatchTarget.length) {
      const ch = next[cutIdx]!;
      const normCh = normalizeVoiceSpeechForDedupe(ch);
      if (normCh) seen += normCh.length;
      cutIdx += 1;
    }
    if (seen === trimmedMatchTarget.length) {
      return next
        .slice(cutIdx)
        .replace(/^[\s.,，。；;、！？!?:：]+/u, '')
        .trimStart();
    }
  }

  return nextStepText;
}

export function buildVoiceToolFallbackConfirmation(
  toolNames: string[],
  userText: string,
  dispatched?: boolean,
  cancelled?: boolean,
  steered?: boolean,
): string {
  const isChinese = /[\u4e00-\u9fff]/.test(userText);
  if (dispatched) {
    return isChinese
      ? '好，我这就帮你办，你继续说就行。'
      : 'Got it, on it now — keep talking.';
  }
  if (cancelled) {
    return isChinese
      ? '好，已经停了。'
      : 'Okay, stopped it.';
  }
  if (steered) {
    return isChinese
      ? '好，我按你说的改了。'
      : 'Got it, adjusting now.';
  }
  if (toolNames.includes('TransferVoiceCall')) {
    return isChinese
      ? '好，我帮你转过去。'
      : 'Sure, transferring you now.';
  }
  if (toolNames.includes('CheckVoiceTaskStatus') || toolNames.includes('CheckMainThreadStatus')) {
    return isChinese
      ? '我刚看了下进度。'
      : 'I just checked on the progress.';
  }
  return isChinese ? '好了。' : 'Done.';
}

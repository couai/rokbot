import { planContextImages } from './engine/image-context.js';
import { stripThinkTagBlocks } from './providers/think-tag-filter.js';
import type { RuntimeContextSection } from './prompt-assembler.js';
import type { ChatMessage, ToolSpec } from './providers/types.js';

export interface VoiceCallTurnInput {
  speaker: 'user' | 'assistant';
  /** Display transcript. The live caller envelope must never be written into this field. */
  text: string;
  modelFacingText?: string;
}

type CallerMessage = Extract<ChatMessage, { role: 'user' }>;
type VoiceTextTurn = CallerMessage | { role: 'assistant'; content: string };
const MAX_CALL_TURNS = 16;

/** Private to the socket. No live instructions or pixels on public transcript records. */
export class VoiceSidecarState {
  chat?: VoiceTextTurn[];
  initialSections?: RuntimeContextSection[];
  lastRuntimeDigest?: string;
  readonly callers = new Map<VoiceCallTurnInput, CallerMessage>();

  prepare(prior: VoiceCallTurnInput[]): void {
    const retained = new Set(sliceSteppedTail(prior, MAX_CALL_TURNS));
    for (const [turn, message] of this.callers) {
      if (retained.has(turn)) continue;
      this.callers.delete(turn);
      // An evicted reminder (or a failed request) needs a fresh snapshot at the new tail.
      if (message.content.startsWith('<system-reminder>')) this.lastRuntimeDigest = undefined;
    }
  }

  remember(caller: VoiceCallTurnInput, content: string, images?: CallerMessage['images']): void {
    this.callers.set(caller, { role: 'user', content, ...(images?.length ? { images } : {}) });
    if (!images?.length) return;
    // Apply the ordinary eight-image stepped budget once. Evicted frames cannot reappear.
    const turns = [...this.callers.keys()];
    const planned = planContextImages([...this.callers.values()]);
    planned.forEach((message, i) => {
      if (message.role === 'user') this.callers.set(turns[i]!, message);
    });
  }

  clearFrames(): void {
    for (const message of this.callers.values()) delete message.images;
  }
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
  session?: VoiceSidecarState;
}

/**
 * Sanitize and normalize conversation messages for the live voice frontdesk:
 * - Preserves system messages untouched.
 * - Drops all tool messages and tool-only/empty assistant messages.
 * - Strips `<think>` / reasoning blocks from historical assistant turns.
 * - Truncates historical turns and replaces historical image payloads with a short note.
 * - Ensures strict user/assistant role alternation (drops leading assistant turns, merges adjacent same-role turns with '\n\n').
 * - Replays the original caller envelope (including any screen frames) within the bounded call window.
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
  const maxCallTurns = params.maxCallTurns ?? MAX_CALL_TURNS;

  const capText = (raw: string): string =>
    raw.length > maxTextLen ? `${raw.slice(0, maxTextLen)}...[truncated]` : raw;

  const sysMsgs: ChatMessage[] = [];
  const convMsgs: VoiceTextTurn[] = [];

  for (const m of params.rawMessages) {
    if (m.role === 'system') {
      sysMsgs.push(m);
      continue;
    }
    if (m.role === 'tool' || params.session?.chat) continue;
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

  // A text-chat update during a call must not get inserted before already-sent speech.
  const chat = params.session?.chat ?? sliceSteppedTail(convMsgs, maxHistoryTurns);
  if (params.session) params.session.chat = chat;
  const turnMsgs = chat.map((turn) => ({ ...turn }));
  if (Array.isArray(params.priorCallTurns) && params.priorCallTurns.length > 0) {
    for (const turn of sliceSteppedTail(params.priorCallTurns, maxCallTurns)) {
      const original = params.session?.callers.get(turn);
      if (original) {
        turnMsgs.push({
          role: 'user', content: original.content,
          ...(params.modelSupportsVision && original.images ? { images: original.images } : {}),
        });
        continue;
      }
      const text = turn.modelFacingText ?? turn.text?.trim();
      if (!text) continue;
      turnMsgs.push({
        role: turn.speaker === 'user' ? 'user' : 'assistant',
        content: text,
      });
    }
  }
  turnMsgs.push({
    role: 'user', content: params.voicePrompt,
    ...(params.modelSupportsVision && params.visionImages?.length ? { images: params.visionImages } : {}),
  });

  let firstUserIdx = 0;
  while (firstUserIdx < turnMsgs.length && turnMsgs[firstUserIdx]!.role !== 'user') {
    firstUserIdx++;
  }
  const normalizedTurns: VoiceTextTurn[] = [];
  for (let i = firstUserIdx; i < turnMsgs.length; i++) {
    const cur = turnMsgs[i]!;
    const prev = normalizedTurns[normalizedTurns.length - 1];
    if (prev && prev.role === cur.role) {
      prev.content = `${prev.content}\n\n${cur.content}`;
      if (prev.role === 'user' && cur.role === 'user' && cur.images) {
        prev.images = [...(prev.images ?? []), ...cur.images];
      }
    } else {
      normalizedTurns.push(cur);
    }
  }

  return [...sysMsgs, ...normalizedTurns];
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

  tools.push({
    name: 'EndVoiceCall',
    description:
      'Gracefully hang up the active live voice call after saying a brief natural goodbye when the caller says bye, asks to hang up, or the conversation is clearly wrapped up. Never hang up abruptly mid-conversation.',
    parameters: {
      type: 'object',
      properties: {
        reason: {
          type: 'string',
          description: 'Short reason for ending the call (max 240 chars).',
        },
        farewell: {
          type: 'string',
          description:
            'Optional brief spoken goodbye (plain natural speech, no markdown, max 600 chars) if you did not already speak a farewell in this turn.',
        },
      },
    },
  });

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
  if (toolNames.includes('EndVoiceCall')) {
    return isChinese ? '好的，那先挂啦，拜拜。' : 'Alright, talk to you later — bye!';
  }
  return isChinese ? '好了。' : 'Done.';
}

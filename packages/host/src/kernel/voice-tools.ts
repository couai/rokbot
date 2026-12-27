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

  const turnMsgs: Array<{ role: 'user' | 'assistant'; content: string }> = convMsgs.slice(
    -maxHistoryTurns,
  );
  if (Array.isArray(params.priorCallTurns) && params.priorCallTurns.length > 0) {
    for (const turn of params.priorCallTurns.slice(-maxCallTurns)) {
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
): string | undefined {
  if (isExplicitVoiceEffort) {
    return candEffort;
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
      name: 'DispatchToMainThread',
      description:
        "Hand off any action/execution task (computer/desktop control, browser automation, file edits, shell/code execution, web research, generating files/cards, or multi-step work) to this Bot's main thread so it runs asynchronously with full tools and approval UI without blocking the live voice call.",
      parameters: {
        type: 'object',
        properties: {
          task: {
            type: 'string',
            description:
              'Clear, self-contained task instruction for the main thread, including user intent and relevant details.',
          },
          includeLiveScreen: {
            type: 'boolean',
            description: 'Attach latest live screen snapshot(s) and window info if available (default true).',
          },
          interruptCurrent: {
            type: 'boolean',
            description:
              'Only set true if the caller explicitly asked to cancel/replace the currently running main-thread task.',
          },
        },
        required: ['task'],
      },
    },
    {
      name: 'CheckMainThreadStatus',
      description:
        'Check real-time main-thread execution status, active tasks, pending user approvals, and latest visible main-thread reply.',
      parameters: {
        type: 'object',
        properties: {},
      },
    },
    {
      name: 'CancelMainThreadTask',
      description:
        "Cancel/stop the currently running background task on this Bot's main thread when the caller asks to stop.",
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

export function buildVoiceToolFallbackConfirmation(
  toolNames: string[],
  userText: string,
  dispatched?: boolean,
  cancelled?: boolean,
): string {
  const isChinese = /[\u4e00-\u9fff]/.test(userText);
  if (dispatched) {
    return isChinese
      ? '好的，我已经把这个任务派发到主线程在后台处理了，你可以继续和我说话。'
      : 'Got it, I have handed that task off to the main thread in the background. Feel free to keep talking.';
  }
  if (cancelled) {
    return isChinese
      ? '好的，我已经帮你停止主线程上正在运行的任务了。'
      : 'Okay, I have stopped the running task on the main thread.';
  }
  if (toolNames.includes('TransferVoiceCall')) {
    return isChinese
      ? '好的，正在为你转接通话。'
      : 'Sure, transferring your call now.';
  }
  if (toolNames.includes('CheckMainThreadStatus')) {
    return isChinese
      ? '我已经帮你检查了主线程的当前状态。'
      : 'I have checked the current main-thread status for you.';
  }
  return isChinese ? '好的，已经处理好了。' : 'Done, that has been handled.';
}

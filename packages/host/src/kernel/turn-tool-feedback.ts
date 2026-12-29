import { isAnyComputerControlToolName } from './computer-tools.js';
import { createUnofferedToolCallsReminder, type RepeatToolReminderTracker, type TurnStateHandle } from './engine/index.js';
import type { ChatMessage, ToolCall } from './providers/types.js';
import type { TurnAttachments, VisionFrame } from './turn-attachments.js';
import type { ToolReceipts } from './turn-delivery.js';
import type { TurnToolResult } from './turn-tool-batch.js';

/** Preserve tool-call/result adjacency. Add observations first, then recovery and repetition hints. */
export function appendToolFeedback(params: {
  batch: ToolReceipts & { visionFrames: VisionFrame[] };
  batchResult: Extract<TurnToolResult, { paused: false }>;
  toolCalls: ToolCall[];
  offeredToolNames: ReadonlySet<string>;
  turnState: TurnStateHandle;
  repeatTracker: RepeatToolReminderTracker;
  messages: ChatMessage[];
  sentMessages: ChatMessage[];
  buildVisionObservationMessage: TurnAttachments['buildVisionObservationMessage'];
  addReminder: (message: ChatMessage) => void;
}): { cuaVisual: boolean; repeatHardBreak: number } {
  const {
    batch, batchResult, toolCalls, offeredToolNames, turnState, repeatTracker, messages, sentMessages,
    buildVisionObservationMessage, addReminder,
  } = params;
  const { visionFrames, toolOutcomeOkById, toolOutcomeRawById } = batch;
  let cuaVisual = false;
  if (visionFrames.length > 0) {
    const observation = buildVisionObservationMessage(visionFrames, sentMessages);
    if (observation) messages.push(observation);
    cuaVisual = toolCalls.some(
      (tc) =>
        isAnyComputerControlToolName(tc.name) ||
        tc.name === 'box_screenshot' ||
        tc.name === 'box_gui_action',
    );
  }

  // Recover from hallucinated/unoffered tool calls ONLY after all role:'tool' results
  // (and any vision observation) so strict tool_use -> tool_result adjacency is preserved.
  const unofferedCalls: string[] = [];
  for (const outcome of batchResult.outcomes) {
    if (outcome.result.kind !== 'executed') continue;
    if (offeredToolNames.has(outcome.toolCall.name)) continue;
    const execOut = outcome.result.execRes.output;
    const errText =
      typeof execOut === 'string'
        ? execOut
        : execOut && typeof execOut === 'object' && 'error' in execOut
          ? String((execOut as { error?: unknown }).error ?? '')
          : '';
    if (outcome.result.execRes.isError && /unknown tool:/i.test(errText)) {
      unofferedCalls.push(outcome.toolCall.name);
    }
  }
  if (unofferedCalls.length > 0 && turnState.canRetryUnofferedTools()) {
    turnState.recordUnofferedToolRetry();
    addReminder(createUnofferedToolCallsReminder(unofferedCalls, [...offeredToolNames]));
  }

  // Allow a change of approach after the third-call advisory. Stop earlier
  // only for consecutive, single-command failures with identical output.
  let repeatHardBreak = 0;
  for (const tc of toolCalls) {
    const failure = toolCalls.length === 1 && toolOutcomeOkById.get(tc.id) === false
      ? toolOutcomeRawById.get(tc.id) : undefined;
    const rep = repeatTracker.observe(tc.name, tc.arguments, failure);
    if (rep.reminder) {
      addReminder({ role: 'user', content: rep.reminder });
    }
    if (rep.shouldBreak) {
      repeatHardBreak = rep.count;
      break;
    }
  }
  return { cuaVisual, repeatHardBreak };
}

export function recentToolSteps(messages: ChatMessage[]): string[] {
  return messages
    .filter((m) => m.role === 'assistant' || m.role === 'tool')
    .slice(-6)
    .map((m) => {
      if (m.role === 'tool') {
        return `tool(${m.name || 'result'}): ${String(m.content ?? '').slice(0, 300)}`;
      }
      const tc = (m.toolCalls ?? []).map((c) => `${c.name}(${JSON.stringify(c.arguments ?? {}).slice(0, 120)})`).join(', ');
      return `assistant: ${String(m.content ?? '').slice(0, 180)}${tc ? ` [calls: ${tc}]` : ''}`;
    });
}

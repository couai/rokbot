import type { PromptRole } from './prompt/types.js';
import type { AutomationRunContext } from './scheduler/types.js';
import { StreamingToolPrefetcher } from './engine/tool-framework.js';
import { pathAccessApprovalReview } from './path-access-approval.js';
import type { ToolCall, ToolSpec } from './providers/types.js';
import { isToolDeniedByRolePolicy } from './tools/role-policy.js';
import type { ToolExecutionResult, ToolRunner } from './tools.js';
import type { ToolInteraction } from './turn-tool-pause.js';

interface StepToolContext extends Pick<ToolInteraction, 'speaker' | 'userId' | 'requestId' | 'author'> {
  convId: string;
  isHiddenTurn?: boolean;
  requireVisibleReply?: boolean;
  defaultReplyTo?: string | (() => string | undefined);
  targetUserEntryId?: string;
  offeredTools: ToolSpec[];
  modelSupportsVision: boolean;
  proactiveTurn?: boolean;
  role?: PromptRole;
  scenario?: string;
  automationRun?: AutomationRunContext;
  approvalExpiredFallback?: boolean;
  offeredToolNames: ReadonlySet<string>;
  stepSignal: AbortSignal;
  promoteSignal?: AbortSignal;
}

const USER_DELIVERY_TOOLS = new Set([
  'SendToUser',
  'SendVoiceNote',
  'send_voice_note',
  'CallUser',
  'call_user',
  'EndVoiceCall',
  'end_voice_call',
]);

/** Use one execution context for streamed reads, normal reads and journaled writes.
 * Permission checks are repeated at execution time, even for prefetched reads. */
export function createStepTools(tools: ToolRunner, context: StepToolContext) {
  const { speaker, userId, convId, requestId, author, isHiddenTurn, offeredTools, offeredToolNames, stepSignal } = context;
  const isReadOnly = (tc: ToolCall) => tools.isReadOnlyTool(speaker.id, tc.name, tc.arguments, { userId });
  const isTrustedReadOnly = (tc: ToolCall) => tools.isTrustedReadOnlyTool(speaker.id, tc.name, tc.arguments, { userId });
  const checkAutoReview = (tc: ToolCall) => tools.checkAutoReview(speaker.id, userId, tc.name, tc.arguments, requestId);
  const getMemberAllowAllExclusion = (tc: ToolCall) => tools.getMemberAllowAllExclusion(userId, tc.name);
  const prefetcher = new StreamingToolPrefetcher<ToolExecutionResult>({ maxConcurrency: 8, isReadOnly: isTrustedReadOnly });
  let activeModel: { providerId: string; model: string; profileId?: string } | undefined;

  function executeApproved(tc: ToolCall, signal: AbortSignal) {
    const resolvedDefaultReplyTo = USER_DELIVERY_TOOLS.has(tc.name)
      ? typeof context.defaultReplyTo === 'function'
        ? context.defaultReplyTo()
        : context.defaultReplyTo
      : undefined;
    return tools.execute(speaker.id, userId, tc.name, tc.arguments, {
      conversationAgentId: convId,
      requestId,
      author,
      isHiddenTurn,
      ...(context.requireVisibleReply ? { requireVisibleReply: true } : {}),
      ...(resolvedDefaultReplyTo ? { defaultReplyTo: resolvedDefaultReplyTo } : {}),
      ...(context.targetUserEntryId ? { targetUserEntryId: context.targetUserEntryId } : {}),
      hostApproved: true,
      sessionTools: offeredTools,
      modelSupportsVision: context.modelSupportsVision,
      proactiveTurn: context.proactiveTurn,
      ...(context.role ? { role: context.role } : {}),
      ...(context.scenario ? { scenario: context.scenario } : {}),
      automationRun: context.automationRun,
      approvalExpiredFallback: context.approvalExpiredFallback,
      ...(activeModel ? { activeModel } : {}),
      ...(context.promoteSignal ? { promoteSignal: context.promoteSignal } : {}),
      signal,
    });
  }

  return {
    isReadOnly,
    isTrustedReadOnly,
    checkAutoReview,
    getMemberAllowAllExclusion,
    executeApproved,
    setActiveModel(model?: { providerId: string; model: string; profileId?: string }) {
      activeModel = model;
    },
    prefetch(tc: ToolCall) {
      if (!offeredToolNames.has(tc.name) || !isTrustedReadOnly(tc)) return;
      if (isToolDeniedByRolePolicy(tc.name, context.role, context.automationRun, tc.arguments)) return;
      const review = checkAutoReview(tc);
      const allowed = !review.required && !review.blocked && !stepSignal.aborted &&
        !pathAccessApprovalReview(tools, speaker.id, userId, tc.name, tc.arguments);
      prefetcher.maybePrefetch(tc, allowed, () => executeApproved(tc, stepSignal));
    },
    read(tc: ToolCall, signal: AbortSignal) {
      return prefetcher.take(tc.id) ?? executeApproved(tc, signal);
    },
    discardAll: () => prefetcher.discardAll(),
  };
}

export type StepTools = ReturnType<typeof createStepTools>;

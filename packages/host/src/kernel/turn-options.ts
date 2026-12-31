import type { SendToUserReason } from '@rokbot/protocol';
import type { PromptRole } from './prompt-assembler.js';
import type { AutomationRunContext } from './scheduler/types.js';

/** A group relay that made way for a newer turn: who is still addressed, and what it has spent. */
export interface GroupRelay {
  wave: Array<{ speakerId: string; hop: number; addressedBy: string[] }>;
  posts: number;
  /** Members that posted after this entry have seen the message that addressed them. */
  afterSeq: number;
}

export interface TurnOptions {
  hiddenPrompt?: string;
  /** Host completion/recovery notices have no separate user transcript entry. */
  contextNotice?: boolean;
  backgroundJobId?: string;
  role?: PromptRole;
  isOnboarding?: boolean;
  /** Marks unsolicited background/proactive wakes that must enforce opt-in CallUser settings. */
  proactiveTurn?: boolean;
  /** Metadata for the owning routine run when this turn runs under AutomationScheduler. */
  automationRun?: AutomationRunContext;
  /** Set on continuation turns after a routine approval card already expired, preventing re-prompt loops. */
  approvalExpiredFallback?: boolean;
  pendingWorkKey?: string;
  /** Transcript seq of this turn's `turn-started` row; fences startup history from concurrent admissions. */
  turnStartSeq?: number;
  /** Transcript seq of the triggering user/attachment entry; fences queued turns from seeing later queued turns. */
  targetUserSeq?: number;
  /** Transcript entry ID of the triggering user message (used for delayed/catch-up replyTo attribution). */
  targetUserEntryId?: string;
  /** Request IDs of ancestor turns that handed off to background (so their own opening prose isn't treated as intervening). */
  originRequestIds?: string[];
  /** Subagent IDs whose completion triggered this wake turn (so their own emitted messages aren't treated as intervening). */
  originSubagentIds?: string[];
  /** Handed-off or catch-up turn that MUST deliver a visible user-facing reply (NO_REPLY forbidden). */
  requireVisibleReply?: boolean;
  /** Activity inbox item IDs whose completion triggered this hidden wake turn. */
  sourceActivityIds?: string[];
  /** Scheduling priority inside per-conversation turn queue ('user' jumps ahead of queued background turns). */
  priority?: 'user' | 'background';
  resumeAttempts?: number;
  /** In a group: the members this turn is for, instead of those its prompt mentions. */
  groupSpeakerIds?: string[];
  groupRelay?: GroupRelay;
  /** Mutable outcome populated by `runBotLoop` so turn settlement knows whether every executed tool was read-only and any SendToUser reason. */
  turnOutcome?: { allToolsReadOnly: boolean; sendToUserReason?: SendToUserReason };
}

import type { PromptRole } from './prompt-assembler.js';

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
  pendingWorkKey?: string;
  resumeAttempts?: number;
  /** In a group: the members this turn is for, instead of those its prompt mentions. */
  groupSpeakerIds?: string[];
  groupRelay?: GroupRelay;
}

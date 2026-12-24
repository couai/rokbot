import type { AgentRecord, HostDatabase } from '../storage/db.js';

/**
 * Multi-Bot Group Chat Orchestrator with:
 * - `@mention` / `@everyone` routing & anti-loop hop bound
 * - Concurrent wave planning & deterministic member-order delivery
 * - Silent `(pass)` / `(no reply needed)` reply suppression
 * - Per-user-message post cap
 */

export const MAX_GROUP_INITIAL_SPEAKERS = 8;
export const MAX_GROUP_POSTS_PER_USER_MESSAGE = 10;
export const MAX_GROUP_WAVE_PARALLEL = 3;

const EVERYONE_MENTION_RE = /(^|[\s([{"'：:，,。!?！？]|[^\x00-\x7F])@(?:everyone|all|所有人)(?=$|[\s)\]}"'：:，,。!?！？]|[^\x00-\x7F])/i;
const SILENT_GROUP_REPLY_RE = /^(?:\(\s*(?:pass|no reply needed|silent|skip)\s*\)|no_reply|\[silent\]|略过|无需回复)$/i;

export function isSilentGroupReply(text: string): boolean {
  const trimmed = (text ?? '').trim();
  if (!trimmed) return true;
  return SILENT_GROUP_REPLY_RE.test(trimmed);
}

/** Splits speakers into bounded concurrent wave batches preserving member order. */
export function planWaveBatches<T>(items: T[], maxParallel = MAX_GROUP_WAVE_PARALLEL): T[][] {
  const width = Math.max(1, Math.min(8, Math.floor(maxParallel)));
  const waves: T[][] = [];
  for (let i = 0; i < items.length; i += width) {
    waves.push(items.slice(i, i + width));
  }
  return waves;
}

/**
 * Runs a wave of speaker tasks concurrently while collecting results in deterministic
 * member dispatch order — a speaker parked for 1:1 approval never blocks siblings.
 */
export async function runOrderedWave<TInput, TResult>(
  speakers: TInput[],
  worker: (speaker: TInput, index: number) => Promise<TResult>,
): Promise<Array<{ speaker: TInput; index: number; ok: true; value: TResult } | { speaker: TInput; index: number; ok: false; error: unknown }>> {
  const settled = await Promise.allSettled(speakers.map((s, idx) => worker(s, idx)));
  return settled.map((res, idx) => {
    const speaker = speakers[idx]!;
    if (res.status === 'fulfilled') {
      return { speaker, index: idx, ok: true as const, value: res.value };
    }
    return { speaker, index: idx, ok: false as const, error: res.reason };
  });
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findMentionedMembers(text: string, members: AgentRecord[]): AgentRecord[] {
  const hits: Array<{ member: AgentRecord; index: number }> = [];
  const lowerMembers = [...members].sort(
    (a, b) => Math.max(b.name.length, b.id.length) - Math.max(a.name.length, a.id.length),
  );
  const occupiedRanges: Array<[number, number]> = [];
  for (const m of lowerMembers) {
    const tokens = [m.name.trim(), m.id.trim()].filter((v, idx, arr) => v.length > 0 && arr.indexOf(v) === idx);
    let bestIdx = -1;
    for (const tok of tokens) {
      const re = new RegExp(`(^|[\\s([{\"'：:，,。!?！？])@${escapeRegex(tok)}(?=$|[\\s)\\]}\"'：:，,。!?！？])`, 'i');
      const match = re.exec(text);
      if (match) {
        const atPos = match.index + match[1]!.length;
        const endPos = atPos + 1 + tok.length;
        const overlaps = occupiedRanges.some(([s, e]) => atPos < e && endPos > s);
        if (!overlaps) {
          occupiedRanges.push([atPos, endPos]);
          if (bestIdx === -1 || atPos < bestIdx) bestIdx = atPos;
        }
      }
    }
    if (bestIdx >= 0) hits.push({ member: m, index: bestIdx });
  }
  hits.sort((a, b) => a.index - b.index);
  return hits.map((h) => h.member);
}

export class GroupOrchestrator {
  readonly maxHops: number;
  readonly maxPostsPerTurn: number;

  constructor(
    private readonly db: HostDatabase,
    maxHops = 4,
    maxPostsPerTurn = MAX_GROUP_POSTS_PER_USER_MESSAGE,
  ) {
    this.maxHops = Math.max(1, maxHops);
    this.maxPostsPerTurn = Math.max(1, maxPostsPerTurn);
  }

  selectInitialSpeakers(group: AgentRecord, promptText: string): AgentRecord[] {
    const memberIds = this.db.getGroupMemberIds(group.id);
    const members = memberIds
      .map((id) => this.db.getAgentRecord(id))
      .filter((m): m is AgentRecord => m !== null && !m.isGroup);
    if (members.length === 0) return [];

    const mentioned = findMentionedMembers(promptText, members);
    if (EVERYONE_MENTION_RE.test(promptText)) {
      const mentionedIds = new Set(mentioned.map((m) => m.id));
      const ordered = [...mentioned, ...members.filter((m) => !mentionedIds.has(m.id))];
      return ordered.slice(0, MAX_GROUP_INITIAL_SPEAKERS);
    }
    if (mentioned.length > 0) return mentioned;
    return members.slice(0, Math.min(3, members.length));
  }

  extractFollowUpMentions(
    group: AgentRecord,
    fromSpeakerId: string,
    replyText: string,
    alreadySpokenIds: Set<string>,
    currentHop: number,
  ): AgentRecord[] {
    if (currentHop >= this.maxHops || !replyText.trim() || isSilentGroupReply(replyText)) return [];
    const memberIds = this.db.getGroupMemberIds(group.id);
    const members = memberIds
      .map((id) => this.db.getAgentRecord(id))
      .filter((m): m is AgentRecord => m !== null && !m.isGroup && m.id !== fromSpeakerId && !alreadySpokenIds.has(m.id));

    return findMentionedMembers(replyText, members);
  }
}

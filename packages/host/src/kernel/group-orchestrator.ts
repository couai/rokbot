import type { AgentRecord, HostDatabase } from '../storage/db.js';
import { isSilentSentinelText } from '../util/silent-reply.js';
import type { DecisionProvider } from './providers/decision.js';

/**
 * Multi-Bot Group Chat Orchestrator with:
 * - `@mention` / `@everyone` routing; members may address each other back and forth
 * - Relay bounds per user message (hops and posts) as the anti-loop guard
 * - Concurrent wave planning & deterministic member-order delivery
 * - Silent `(pass)` / `(no reply needed)` reply suppression
 * - Per-user-message post cap
 */

export const MAX_GROUP_INITIAL_SPEAKERS = 8;
/**
 * Relay bounds per user message, the same as on the legacy Host (3 rounds and 10 posts per run, up to
 * 8 continued runs). A lead that hands out and reviews each step of a six-member workflow speaks after
 * every member, so a bound near the member count stops the work half way.
 */
export const MAX_GROUP_RELAY_HOPS = 27;
export const MAX_GROUP_POSTS_PER_USER_MESSAGE = 90;
export const MAX_GROUP_WAVE_PARALLEL = 3;

const EVERYONE_MENTION_RE = /(^|[\s([{"'：:，,。!?！？]|[^\x00-\x7F])@(?:everyone|all|所有人)(?=$|[\s)\]}"'：:，,。!?！？]|[^\x00-\x7F])/i;

export function isSilentGroupReply(text: string): boolean {
  return isSilentSentinelText(text, { silenceAllowed: true });
}

/** The post itself is already in the room. Only the addressing notice is ephemeral. */
export function groupRelayNotice(addressedBy: string[]): string {
  return `[Group relay] ${addressedBy.join(', ')} addressed you in this group. Take your step from the latest messages above. If nothing is left for you to do, stay silent with empty text or exact NO_REPLY.`;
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

const GENERIC_NAME_WORDS = new Set(['bot', 'the', 'agent', 'assistant', 'helper', 'ai']);

/**
 * What each member answers to after an `@`: its id, its name (with or without spaces) and each word of
 * the name no other member shares. A shared word ("Minecraft" in "Minecraft 资讯收集" and
 * "Minecraft 资料归档") addresses nobody. Longest first, so a name wins over a shorter one inside it.
 */
function mentionAliases(members: AgentRecord[]): Array<{ alias: string; member: AgentRecord }> {
  const wordsOf = (m: AgentRecord) => m.name.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const wordOwners = new Map<string, number>();
  for (const m of members) {
    for (const word of new Set(wordsOf(m))) wordOwners.set(word, (wordOwners.get(word) ?? 0) + 1);
  }
  const out: Array<{ alias: string; member: AgentRecord }> = [];
  for (const member of members) {
    const words = wordsOf(member);
    const aliases = new Set([member.id.trim().toLowerCase(), words.join(' '), words.join('')].filter(Boolean));
    if (words.length > 1) {
      for (const word of words) {
        if (word.length >= 2 && wordOwners.get(word) === 1 && !GENERIC_NAME_WORDS.has(word)) aliases.add(word);
      }
    }
    for (const alias of aliases) out.push({ alias, member });
  }
  return out.sort((a, b) => b.alias.length - a.alias.length);
}

/** Members addressed with `@` in `text`, in the order they are first mentioned. */
function findMentionedMembers(text: string, members: AgentRecord[]): AgentRecord[] {
  return findMembers(text, mentionAliases(members), '@');
}

/** Members called by their full name without an `@` ("李特助，进度如何？"). */
function findNamedMembers(text: string, members: AgentRecord[]): AgentRecord[] {
  const names = members
    .map((member) => ({ alias: member.name.trim().toLowerCase().replace(/\s+/g, ' '), member }))
    .filter(({ alias }) => alias.length >= 2)
    .sort((a, b) => b.alias.length - a.alias.length);
  return findMembers(text, names, '');
}

function findMembers(
  text: string,
  aliases: Array<{ alias: string; member: AgentRecord }>,
  prefix: '@' | '',
): AgentRecord[] {
  const firstIndex = new Map<AgentRecord, number>();
  const occupiedRanges: Array<[number, number]> = [];
  for (const { alias, member } of aliases) {
    // Only Latin letters and digits continue a name: "@李特助请看" and "请@李特助" have no spaces around
    // the mention, while "@Bot10" is not "@Bot1" and "me@alpha.com" is an address.
    const re = new RegExp(`(?<![a-z0-9_.+-])${prefix}${escapeRegex(alias).replace(/ /g, '\\s+')}(?![a-z0-9_])`, 'gi');
    for (const match of text.matchAll(re)) {
      const start = match.index;
      const end = start + match[0].length;
      if (occupiedRanges.some(([s, e]) => start < e && end > s)) continue;
      occupiedRanges.push([start, end]);
      firstIndex.set(member, Math.min(firstIndex.get(member) ?? start, start));
    }
  }
  return [...firstIndex].sort((a, b) => a[1] - b[1]).map(([member]) => member);
}

export class GroupOrchestrator {
  readonly maxHops: number;
  readonly maxPostsPerTurn: number;

  constructor(
    private readonly db: HostDatabase,
    maxHops = MAX_GROUP_RELAY_HOPS,
    maxPostsPerTurn = MAX_GROUP_POSTS_PER_USER_MESSAGE,
  ) {
    this.maxHops = Math.max(1, maxHops);
    this.maxPostsPerTurn = Math.max(1, maxPostsPerTurn);
  }

  private members(group: AgentRecord): AgentRecord[] {
    return this.db
      .getGroupMemberIds(group.id)
      .map((id) => this.db.getAgentRecord(id))
      .filter((m): m is AgentRecord => m !== null && !m.isGroup);
  }

  /** The given Bots that are (still) in the group, in member order. */
  selectMembers(group: AgentRecord, memberIds: string[]): AgentRecord[] {
    return this.members(group).filter((m) => memberIds.includes(m.id));
  }

  selectInitialSpeakersWithMeta(
    group: AgentRecord,
    promptText: string,
  ): { speakers: AgentRecord[]; members: AgentRecord[]; explicit: boolean } {
    const members = this.members(group);
    if (members.length === 0) return { speakers: [], members: [], explicit: false };

    const mentioned = findMentionedMembers(promptText, members);
    if (EVERYONE_MENTION_RE.test(promptText)) {
      const mentionedIds = new Set(mentioned.map((m) => m.id));
      const ordered = [...mentioned, ...members.filter((m) => !mentionedIds.has(m.id))];
      return { speakers: ordered.slice(0, MAX_GROUP_INITIAL_SPEAKERS), members, explicit: true };
    }
    if (mentioned.length > 0) return { speakers: mentioned, members, explicit: true };
    const named = findNamedMembers(promptText, members);
    if (named.length > 0) return { speakers: named, members, explicit: true };
    return { speakers: members.slice(0, Math.min(3, members.length)), members, explicit: false };
  }

  selectInitialSpeakers(group: AgentRecord, promptText: string): AgentRecord[] {
    return this.selectInitialSpeakersWithMeta(group, promptText).speakers;
  }

  /** Members to answer a post that asks for replies: those it mentions, else the first few others. */
  selectRepliers(group: AgentRecord, fromSpeakerId: string, text: string): AgentRecord[] {
    const mentioned = this.extractFollowUpMentions(group, fromSpeakerId, text, 0);
    if (mentioned.length > 0) return mentioned;
    return this.members(group)
      .filter((m) => m.id !== fromSpeakerId)
      .slice(0, 3);
  }

  /**
   * Members a reply hands the work to. A member that already spoke can be addressed again: a lead
   * reviews each step and hands out the next one. `maxHops` and `maxPostsPerTurn` end a loop.
   */
  extractFollowUpMentions(
    group: AgentRecord,
    fromSpeakerId: string,
    replyText: string,
    currentHop: number,
  ): AgentRecord[] {
    if (currentHop >= this.maxHops || !replyText.trim() || isSilentGroupReply(replyText)) return [];
    // Match against every member, so a mention of the speaker's own name is not read as another's.
    return findMentionedMembers(replyText, this.members(group)).filter((m) => m.id !== fromSpeakerId);
  }
}

export interface GroupSpeakerArbitrationResult {
  action: 'speak' | 'silent' | 'fallback';
  speakers: AgentRecord[];
  label: string | null;
  latencyMs?: number;
}

/**
 * Uses a fast decision model to choose which group member(s) should respond to an
 * unmentioned user message (or stay `SILENT`). Always fails safe to the default
 * first-3 speakers on error, timeout, ambiguous output, or moderation-only models.
 */
export async function arbitrateUnmentionedGroupSpeakers(
  provider: DecisionProvider,
  params: {
    members: AgentRecord[];
    promptText: string;
    recentContext?: string;
    maxSpeakers?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
  },
): Promise<GroupSpeakerArbitrationResult> {
  const maxSpeakers = Math.max(1, params.maxSpeakers ?? 3);
  const fallbackSpeakers = params.members.slice(0, Math.min(maxSpeakers, params.members.length));
  if (params.members.length === 0 || provider.kind === 'openai-moderation') {
    return { action: 'fallback', speakers: fallbackSpeakers, label: null };
  }

  const candidates = [...params.members.map((m) => m.id), 'ALL', 'SILENT'];
  const roster = params.members
    .map((m) => {
      const desc = [m.title, m.description].filter(Boolean).join(' — ').slice(0, 120);
      return `- ${m.id}: ${m.name}${desc ? ` (${desc})` : ''}`;
    })
    .join('\n');
  const input = [
    `Members:\n${roster}`,
    params.recentContext?.trim() ? `Recent messages:\n${params.recentContext.slice(0, 1200)}` : '',
    `User message:\n${params.promptText.slice(0, 1200)}`,
  ]
    .filter(Boolean)
    .join('\n\n');

  try {
    const res = await provider.decide({
      instruction:
        'Pick who should reply to the latest unmentioned user message in this multi-bot group chat. Return one member ID if a specific bot is best suited, ALL if multiple bots should weigh in, or SILENT if no bot needs to reply (e.g. simple acknowledgment/closing). Reply with exactly one candidate.',
      input,
      candidates,
      timeoutMs: params.timeoutMs ?? 2500,
      signal: params.signal,
    });
    const label = res.label;
    if (label === 'SILENT') {
      return { action: 'silent', speakers: [], label: 'SILENT', latencyMs: res.latencyMs };
    }
    if (label === 'ALL') {
      return { action: 'speak', speakers: fallbackSpeakers, label: 'ALL', latencyMs: res.latencyMs };
    }
    if (label) {
      const matched = params.members.find((m) => m.id === label);
      if (matched) {
        return { action: 'speak', speakers: [matched], label: matched.id, latencyMs: res.latencyMs };
      }
    }
    return { action: 'fallback', speakers: fallbackSpeakers, label: null, latencyMs: res.latencyMs };
  } catch {
    return { action: 'fallback', speakers: fallbackSpeakers, label: null };
  }
}

/**
 * Message reaction helpers (pure, framework-free so they are trivially unit-testable).
 *
 * Canonical persisted shape on a transcript entry:
 *   reactions:   Record<emoji, count>
 *   myReactions: string[]            (emojis the current user has applied)
 * The reader is tolerant of a few alternative wire shapes sent by hosts.
 */

export const QUICK_REACTIONS = ['👍', '👎', '❤️', '😂', '🎉', '😮'] as const;

export const PICKER_REACTIONS = [
  '👍', '👎', '❤️', '🔥', '😂', '😮', '😢', '😡',
  '🎉', '👏', '🙏', '💯', '🤔', '😍', '😎', '🥳',
  '🤯', '😅', '🙌', '💪', '👀', '✅', '❌', '⭐',
  '🚀', '💡', '😴', '🤝',
] as const;

export type EmojiCategoryId = 'all' | 'recent' | 'faces' | 'gestures' | 'symbols' | 'objects';

export interface EmojiCatalogEntry {
  emoji: string;
  category: Exclude<EmojiCategoryId, 'all' | 'recent'>;
  keywords: string;
}

export const EMOJI_CATALOG: EmojiCatalogEntry[] = [
  { emoji: '👍', category: 'gestures', keywords: 'thumbs up like approve yes ok 赞 同意' },
  { emoji: '👎', category: 'gestures', keywords: 'thumbs down dislike no bad 踩 反对' },
  { emoji: '❤️', category: 'symbols', keywords: 'heart love red like 爱心 喜欢' },
  { emoji: '🔥', category: 'symbols', keywords: 'fire hot lit flame 火 热' },
  { emoji: '😂', category: 'faces', keywords: 'joy laugh tears haha funny 笑哭 哈哈' },
  { emoji: '😮', category: 'faces', keywords: 'wow surprised open mouth shock 惊讶 哇' },
  { emoji: '😢', category: 'faces', keywords: 'cry sad tear 哭 难过' },
  { emoji: '😡', category: 'faces', keywords: 'angry mad rage 生气 愤怒' },
  { emoji: '🎉', category: 'objects', keywords: 'party tada celebrate congrats 庆祝 礼花' },
  { emoji: '👏', category: 'gestures', keywords: 'clap applause bravo 鼓掌' },
  { emoji: '🙏', category: 'gestures', keywords: 'pray please thanks thanks 谢谢 拜托' },
  { emoji: '💯', category: 'symbols', keywords: '100 hundred perfect score 满分' },
  { emoji: '🤔', category: 'faces', keywords: 'think hmm question 思考 疑惑' },
  { emoji: '😍', category: 'faces', keywords: 'heart eyes love adore 花痴 喜爱' },
  { emoji: '😎', category: 'faces', keywords: 'cool sunglasses awesome 酷' },
  { emoji: '🥳', category: 'faces', keywords: 'party celebrate birthday 派对' },
  { emoji: '🤯', category: 'faces', keywords: 'mind blown shocked 震撼' },
  { emoji: '😅', category: 'faces', keywords: 'sweat smile nervous awkward 尴尬 汗' },
  { emoji: '🙌', category: 'gestures', keywords: 'hands up hooray yay 举手 欢呼' },
  { emoji: '💪', category: 'gestures', keywords: 'muscle strong flex power 加油 力量' },
  { emoji: '👀', category: 'faces', keywords: 'eyes look watching see 围观 看' },
  { emoji: '✅', category: 'symbols', keywords: 'check done yes complete 完成 对勾' },
  { emoji: '❌', category: 'symbols', keywords: 'cross wrong no cancel 错误 叉' },
  { emoji: '⭐', category: 'symbols', keywords: 'star favorite 星星 收藏' },
  { emoji: '🚀', category: 'objects', keywords: 'rocket launch ship fast 火箭 发布' },
  { emoji: '💡', category: 'objects', keywords: 'bulb idea light 灵感 灯泡' },
  { emoji: '😴', category: 'faces', keywords: 'sleep tired zzz 困 睡觉' },
  { emoji: '🤝', category: 'gestures', keywords: 'handshake deal agree 握手 合作' },
];

export const EMOJI_CATEGORIES: Array<{ id: EmojiCategoryId; labelZh: string; labelEn: string }> = [
  { id: 'all', labelZh: '全部', labelEn: 'All' },
  { id: 'recent', labelZh: '最近', labelEn: 'Recent' },
  { id: 'faces', labelZh: '表情', labelEn: 'Faces' },
  { id: 'gestures', labelZh: '手势', labelEn: 'Hands' },
  { id: 'symbols', labelZh: '符号', labelEn: 'Symbols' },
  { id: 'objects', labelZh: '物品', labelEn: 'Objects' },
];

const RECENT_EMOJIS_KEY = 'rokbot:recent-emojis';

export function readRecentEmojis(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_EMOJIS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function recordRecentEmoji(emoji: string): string[] {
  const prev = readRecentEmojis().filter((e) => e !== emoji);
  const next = [emoji, ...prev].slice(0, 14);
  try {
    localStorage.setItem(RECENT_EMOJIS_KEY, JSON.stringify(next));
  } catch {
    // ignore
  }
  return next;
}

export interface ReactionPill {
  emoji: string;
  count: number;
  mine: boolean;
}

type ReactionHolder = {
  reactions?: unknown;
  myReactions?: unknown;
};

/** Placeholder identity used when the signed-in user id is not known. */
export const SELF_REACTOR = '__me__';

function asStringArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

/**
 * Normalise whatever the wire gave us into an ordered list of pills.
 * Host-native persists `reactions: Record<emoji, userId[]>`; `Record<emoji, count>`,
 * `[{emoji,count,mine}]` and a sibling `myReactions: string[]` are also tolerated.
 */
export function getReactionPills(entry: unknown, userId?: string | null): ReactionPill[] {
  const holder = (entry ?? {}) as ReactionHolder;
  const raw = holder.reactions;
  const mineSet = new Set(asStringArray(holder.myReactions));
  const out: ReactionPill[] = [];

  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const r = item as { emoji?: unknown; reaction?: unknown; count?: unknown; mine?: unknown; reacted?: unknown; byMe?: unknown };
      const emoji = typeof r.emoji === 'string' ? r.emoji : typeof r.reaction === 'string' ? r.reaction : '';
      const count = typeof r.count === 'number' ? r.count : 1;
      if (!emoji || count <= 0) continue;
      out.push({ emoji, count, mine: mineSet.has(emoji) || Boolean(r.mine ?? r.reacted ?? r.byMe) });
    }
  } else if (raw && typeof raw === 'object') {
    for (const [emoji, v] of Object.entries(raw as Record<string, unknown>)) {
      if (Array.isArray(v)) {
        const users = asStringArray(v);
        if (users.length === 0) continue;
        const mine =
          mineSet.has(emoji) || users.includes(SELF_REACTOR) || (userId ? users.includes(userId) : false);
        out.push({ emoji, count: users.length, mine });
      } else if (typeof v === 'number' && v > 0) {
        out.push({ emoji, count: v, mine: mineSet.has(emoji) });
      }
    }
  }
  return out;
}

export function hasReacted(entry: unknown, emoji: string, userId?: string | null): boolean {
  return getReactionPills(entry, userId).some((p) => p.emoji === emoji && p.mine);
}

/** Returns a new entry with `emoji` toggled for the current user (optimistic). */
export function applyReactionToggle<T extends object>(entry: T, emoji: string, userId?: string | null): T {
  const uid = userId || SELF_REACTOR;
  const raw = (entry as ReactionHolder).reactions;
  const numeric =
    raw && typeof raw === 'object' && !Array.isArray(raw) &&
    Object.values(raw as Record<string, unknown>).some((v) => typeof v === 'number');
  const legacy = Array.isArray(raw) || numeric || (entry as ReactionHolder).myReactions !== undefined;

  if (legacy) {
    const pills = getReactionPills(entry, userId);
    const reactions: Record<string, number> = {};
    const mine = new Set<string>();
    for (const p of pills) {
      reactions[p.emoji] = p.count;
      if (p.mine) mine.add(p.emoji);
    }
    if (mine.has(emoji)) {
      mine.delete(emoji);
      const next = (reactions[emoji] ?? 1) - 1;
      if (next <= 0) delete reactions[emoji];
      else reactions[emoji] = next;
    } else {
      mine.add(emoji);
      reactions[emoji] = (reactions[emoji] ?? 0) + 1;
    }
    return { ...entry, reactions, myReactions: [...mine] };
  }

  const reactions: Record<string, string[]> = {};
  if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const users = asStringArray(v);
      if (users.length) reactions[k] = users;
    }
  }
  const users = reactions[emoji] ?? [];
  const has = users.includes(uid) || users.includes(SELF_REACTOR);
  const next = users.filter((u) => u !== uid && u !== SELF_REACTOR);
  if (!has) next.push(uid);
  if (next.length > 0) reactions[emoji] = next;
  else delete reactions[emoji];
  return { ...entry, reactions };
}

export interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width?: number;
  height?: number;
}

export interface PopoverPosition {
  left: number;
  top: number;
  /** Whether the popover was flipped above its anchor. */
  placement: 'below' | 'above';
}

/**
 * Anchor a popover of `size` to `anchor`, clamped inside the viewport with `margin` padding.
 * Prefers below the anchor, flips above when there is no room.
 * `align` decides which anchor edge the popover lines up with.
 */
export function computePopoverPosition(
  anchor: Rect,
  size: { width: number; height: number },
  viewport: { width: number; height: number },
  opts: { margin?: number; gap?: number; align?: 'start' | 'end' } = {},
): PopoverPosition {
  const margin = opts.margin ?? 8;
  const gap = opts.gap ?? 6;
  const align = opts.align ?? 'start';

  let left = align === 'end' ? anchor.right - size.width : anchor.left;
  left = Math.max(margin, Math.min(left, viewport.width - size.width - margin));

  let placement: 'below' | 'above' = 'below';
  let top = anchor.bottom + gap;
  if (top + size.height > viewport.height - margin) {
    const above = anchor.top - gap - size.height;
    if (above >= margin) {
      top = above;
      placement = 'above';
    } else {
      top = Math.max(margin, viewport.height - size.height - margin);
    }
  }
  return { left, top, placement };
}

/** A point (e.g. right-click) is just a zero-size anchor. */
export function pointAnchor(x: number, y: number): Rect {
  return { left: x, right: x, top: y, bottom: y, width: 0, height: 0 };
}

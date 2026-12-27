import { createHash } from 'node:crypto';
import type { HostDatabase, MemoryItemRow } from '../../storage/db.js';
import { truncateUtf16Safe } from '../../util/text-safe.js';

export interface HybridMemoryHit extends MemoryItemRow {
  score: number;
}

const MS_PER_DAY = 24 * 60 * 60_000;

function normalizeForHash(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

export function computeMemoryContentHash(content: string): string {
  return createHash('sha256').update(normalizeForHash(content)).digest('hex').slice(0, 24);
}

function extractBigramsAndTokens(text: string): Set<string> {
  const cleaned = text.toLowerCase().replace(/[^\p{L}\p{N}\s]+/gu, ' ').trim();
  const out = new Set<string>();
  if (!cleaned) return out;
  for (const part of cleaned.split(/\s+/)) {
    if (!part) continue;
    if (part.length >= 2) out.add(part);
    // Add CJK / word character bigrams for robust Chinese + partial matching
    if (/[\u4e00-\u9fff]/.test(part) || part.length >= 4) {
      for (let i = 0; i < part.length - 1; i++) {
        out.add(part.slice(i, i + 2));
      }
    }
  }
  return out;
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const tok of a) {
    if (b.has(tok)) inter += 1;
  }
  if (inter === 0) return 0;
  return inter / (a.size + b.size - inter);
}

export function extractMarkdownMemoryBullets(markdown: string): Array<{ title: string; content: string; pinned: boolean }> {
  const items: Array<{ title: string; content: string; pinned: boolean }> = [];
  let currentHeading = '';
  for (const rawLine of String(markdown ?? '').split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^#{1,4}\s+/.test(line)) {
      currentHeading = line.replace(/^#{1,4}\s+/, '').trim();
      continue;
    }
    const bullet = line.replace(/^[-*•]\s+/, '').trim();
    if (bullet.length < 4) continue;
    const pinned = /\[pinned\]|置顶|必须|always|never/i.test(bullet);
    items.push({
      title: currentHeading,
      content: bullet,
      pinned,
    });
  }
  return items;
}

const DURABLE_FACT_RE =
  /(?:记住|以后都|以后请|永远不要|不要再|我更喜欢|我偏好|我的(?:时区|名字|语言|邮箱)|请始终|always\s+\w+|never\s+\w+|remember\s+(?:that|to)|prefer\s+\w+|my\s+(?:timezone|name|language|email)\s+is)/i;

export class HybridMemoryEngine {
  constructor(private readonly db: HostDatabase) {}

  upsertItem(params: {
    scope: 'agent' | 'user';
    ownerId: string;
    title?: string;
    content: string;
    tags?: string[];
    importance?: number;
    pinned?: boolean;
    source?: string;
  }): MemoryItemRow | null {
    const content = String(params.content ?? '').trim();
    if (!content) return null;
    const contentHash = computeMemoryContentHash(content);
    return this.db.upsertMemoryItem({
      scope: params.scope,
      ownerId: params.ownerId,
      title: truncateUtf16Safe((params.title ?? '').trim(), 160),
      content: truncateUtf16Safe(content, 2000),
      tags: params.tags ?? [],
      importance: Math.max(0.1, Math.min(2.0, params.importance ?? 1.0)),
      pinned: Boolean(params.pinned),
      source: params.source ?? 'manual',
      contentHash,
    });
  }

  syncMarkdown(scope: 'agent' | 'user', ownerId: string, markdown: string, source = 'markdown'): void {
    const bullets = extractMarkdownMemoryBullets(markdown);
    for (const b of bullets.slice(0, 150)) {
      this.upsertItem({
        scope,
        ownerId,
        title: b.title,
        content: b.content,
        pinned: b.pinned,
        source,
      });
    }
  }

  search(params: {
    scope?: 'agent' | 'user' | 'all';
    agentId: string;
    userId: string;
    query: string;
    limit?: number;
  }): HybridMemoryHit[] {
    const limit = Math.max(1, Math.min(50, Math.floor(params.limit ?? 12)));
    const scope = params.scope ?? 'all';
    const query = String(params.query ?? '').trim();
    const owners: Array<{ scope: 'agent' | 'user'; ownerId: string }> = [];
    if (scope !== 'user') owners.push({ scope: 'agent', ownerId: params.agentId });
    if (scope !== 'agent') owners.push({ scope: 'user', ownerId: params.userId });

    const candidates = this.db.listMemoryItemsForOwners(owners, 250);
    if (candidates.length === 0) return [];
    if (!query) {
      return candidates
        .map((item) => ({
          ...item,
          score: (item.pinned ? 10 : 0) + item.importance + Math.exp(-(Date.now() - item.updatedAtMs) / (30 * MS_PER_DAY)),
        }))
        .sort((a, b) => b.score - a.score)
        .slice(0, limit);
    }

    const ftsRanks = this.db.searchMemoryItemsFts(owners, query, 60);
    const queryLower = query.toLowerCase();
    const queryTerms = extractBigramsAndTokens(query);
    const now = Date.now();

    const hits: HybridMemoryHit[] = [];
    for (const item of candidates) {
      const text = `${item.title} ${item.content} ${item.tags.join(' ')}`;
      const textLower = text.toLowerCase();
      const ftsScore = ftsRanks.get(item.id) ?? 0;
      const substringBoost = textLower.includes(queryLower) ? 1.0 : 0;
      const sim = jaccardSimilarity(queryTerms, extractBigramsAndTokens(text));
      const relevance = ftsScore * 1.5 + substringBoost + sim * 2.0;
      if (relevance <= 0) continue;
      const ageDays = Math.max(0, (now - item.updatedAtMs) / MS_PER_DAY);
      const recency = Math.exp(-ageDays / 30);
      const score = relevance * (0.65 + 0.35 * recency) * item.importance + (item.pinned ? 0.5 : 0);
      hits.push({ ...item, score: Number(score.toFixed(4)) });
    }
    hits.sort((a, b) => b.score - a.score || b.updatedAtMs - a.updatedAtMs);
    return hits.slice(0, limit);
  }

  formatBoundedPromptMemory(
    fullMarkdown: string,
    items: readonly MemoryItemRow[],
    maxChars = 4_000,
  ): string {
    const trimmed = String(fullMarkdown ?? '').trim();
    if (trimmed.length <= maxChars) return trimmed;
    if (items.length === 0) {
      return `${truncateUtf16Safe(trimmed, maxChars - 100)}\n...\n[Memory truncated to ${maxChars} chars. Use RecallMemory({ query }) to search full history.]`;
    }
    const ordered = [...items].sort(
      (a, b) => Number(b.pinned) - Number(a.pinned) || b.importance - a.importance || b.updatedAtMs - a.updatedAtMs,
    );
    const lines: string[] = [];
    let chars = 0;
    const footer = '\n[Use RecallMemory({ query }) to retrieve archived memory details.]';
    const budget = Math.max(200, maxChars - footer.length);
    for (const item of ordered) {
      const prefix = item.pinned ? '- [pinned] ' : '- ';
      const entry = `${prefix}${item.title ? `${item.title}: ` : ''}${item.content}`;
      if (chars + entry.length + 1 > budget) break;
      lines.push(entry);
      chars += entry.length + 1;
    }
    return `${lines.join('\n')}${footer}`;
  }

  consolidateTurnFacts(params: {
    agentId: string;
    userId: string;
    userText: string;
    assistantText?: string;
  }): number {
    const userText = String(params.userText ?? '').trim();
    if (!userText || userText.length > 2000) return 0;
    let added = 0;
    const sentences = userText.split(/[\n。！？!?]+/).map((s) => s.trim()).filter((s) => s.length >= 6 && s.length <= 220);
    for (const s of sentences) {
      if (!DURABLE_FACT_RE.test(s)) continue;
      const scope: 'agent' | 'user' = /(?:我更喜欢|我偏好|我的(?:时区|名字|语言|邮箱)|my\s+(?:timezone|name|language|email))/i.test(s)
        ? 'user'
        : 'agent';
      const ownerId = scope === 'user' ? params.userId : params.agentId;
      const item = this.upsertItem({
        scope,
        ownerId,
        title: 'Auto-consolidated',
        content: s,
        pinned: /永远不要|必须|always\s+|never\s+/i.test(s),
        source: 'auto-consolidation',
      });
      if (item) added += 1;
      if (added >= 3) break;
    }
    return added;
  }
}

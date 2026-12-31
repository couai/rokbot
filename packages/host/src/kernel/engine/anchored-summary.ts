import type { AnchoredCompactionSummary } from '@rokbot/protocol';
import { truncateUtf16Safe } from '../../util/text-safe.js';

export type AnchoredSectionKey = 'standing' | 'decisions' | 'facts';

export type AnchoredSummaryOp =
  | { op: 'add'; section: AnchoredSectionKey; text: string }
  | { op: 'supersede'; section: AnchoredSectionKey; target: string; text: string }
  | { op: 'drop'; section: AnchoredSectionKey; target: string };

export interface AnchoredSummaryDelta {
  ops: AnchoredSummaryOp[];
  recent: string;
}

export const ANCHORED_SUMMARY_LIMITS = {
  maxItemChars: 360,
  maxItemsPerSection: {
    standing: 30,
    decisions: 30,
    facts: 45,
  } as const satisfies Record<AnchoredSectionKey, number>,
  maxSectionChars: {
    standing: 3_500,
    decisions: 3_500,
    facts: 5_000,
  } as const satisfies Record<AnchoredSectionKey, number>,
  maxRecentChars: 6_000,
  maxTotalChars: 16_000,
} as const;

const SECTION_PREFIX: Record<AnchoredSectionKey, 'S' | 'D' | 'F'> = {
  standing: 'S',
  decisions: 'D',
  facts: 'F',
};

const PLACEHOLDER_ITEMS = new Set([
  'none',
  '(none)',
  'n/a',
  'na',
  'null',
  '-',
  '无',
  '暂无',
  '没有',
]);

const SECTION_HEADINGS: Record<AnchoredSectionKey, string> = {
  standing: '## 1. Standing User Rules & Preferences',
  decisions: '## 2. Agreed Decisions & Rejected Options',
  facts: '## 3. Exact Facts, Accounts, Paths & IDs',
};

const STANDING_HEADING_RE = /^#{1,4}\s*(?:1\.?\s*)?Standing User Rules\b/i;
const DECISIONS_HEADING_RE = /^#{1,4}\s*(?:2\.?\s*)?Agreed Decisions\b/i;
const FACTS_HEADING_RE = /^#{1,4}\s*(?:3\.?\s*)?Exact Facts\b/i;
const RECENT_HEADING_RE =
  /^#{1,4}\s*(?:[4-7]\.?\s*)?(?:Recent Dated State|Key User Requests|Work Done|Current Work)\b/i;

export function emptyAnchoredSummary(): AnchoredCompactionSummary {
  return { standing: [], decisions: [], facts: [], recent: '' };
}

export function normalizeAnchoredItemText(raw: string): string {
  const collapsed = String(raw ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[-*•]\s+/, '')
    .replace(/^\[[SDF]\d+\]\s*/i, '')
    .trim();
  if (!collapsed) return '';
  if (PLACEHOLDER_ITEMS.has(collapsed.toLowerCase())) return '';
  return truncateUtf16Safe(collapsed, ANCHORED_SUMMARY_LIMITS.maxItemChars);
}

function dedupKey(text: string): string {
  return normalizeAnchoredItemText(text).toLowerCase();
}

export function dedupeAnchoredItems(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const clean = normalizeAnchoredItemText(raw);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

export function enforceSectionBudget(
  section: AnchoredSectionKey,
  items: readonly string[],
  limits = ANCHORED_SUMMARY_LIMITS,
): string[] {
  const deduped = dedupeAnchoredItems(items);
  const maxItems = limits.maxItemsPerSection[section];
  const maxChars = limits.maxSectionChars[section];
  const sliced = deduped.length > maxItems ? deduped.slice(-maxItems) : deduped;

  // Evict oldest items first when total section character budget is exceeded.
  const kept: string[] = [];
  let charCount = 0;
  for (let i = sliced.length - 1; i >= 0; i--) {
    const item = sliced[i]!;
    const cost = item.length + 3;
    if (kept.length > 0 && charCount + cost > maxChars) break;
    kept.push(item);
    charCount += cost;
  }
  kept.reverse();
  return kept;
}

export function enforceAnchoredBudget(
  input: AnchoredCompactionSummary,
  limits = ANCHORED_SUMMARY_LIMITS,
): AnchoredCompactionSummary {
  const standing = enforceSectionBudget('standing', input.standing, limits);
  const decisions = enforceSectionBudget('decisions', input.decisions, limits);
  const facts = enforceSectionBudget('facts', input.facts, limits);
  let recent = truncateUtf16Safe(String(input.recent ?? '').trim(), limits.maxRecentChars);

  const measureTotal = () =>
    standing.reduce((n, s) => n + s.length + 3, 0) +
    decisions.reduce((n, s) => n + s.length + 3, 0) +
    facts.reduce((n, s) => n + s.length + 3, 0) +
    recent.length;

  // Evict oldest items across sections (facts -> decisions -> standing) if combined total still exceeds budget.
  const evictOrder: Array<{ arr: string[] }> = [{ arr: facts }, { arr: decisions }, { arr: standing }];
  while (measureTotal() > limits.maxTotalChars) {
    let evicted = false;
    for (const bucket of evictOrder) {
      if (bucket.arr.length > 1) {
        bucket.arr.shift();
        evicted = true;
        break;
      }
    }
    if (!evicted) {
      const remaining = Math.max(0, limits.maxTotalChars - (measureTotal() - recent.length));
      recent = truncateUtf16Safe(recent, remaining);
      break;
    }
  }

  return { standing, decisions, facts, recent };
}

export function hasAnchoredPersistentItems(anchored?: AnchoredCompactionSummary | null): boolean {
  if (!anchored) return false;
  return anchored.standing.length > 0 || anchored.decisions.length > 0 || anchored.facts.length > 0;
}

export function parseStoredAnchoredSummary(raw: unknown): AnchoredCompactionSummary | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const toStrings = (val: unknown): string[] =>
    Array.isArray(val) ? val.filter((v): v is string => typeof v === 'string') : [];
  if (
    !Array.isArray(obj.standing) &&
    !Array.isArray(obj.decisions) &&
    !Array.isArray(obj.facts) &&
    typeof obj.recent !== 'string'
  ) {
    return undefined;
  }
  return enforceAnchoredBudget({
    standing: toStrings(obj.standing),
    decisions: toStrings(obj.decisions),
    facts: toStrings(obj.facts),
    recent: typeof obj.recent === 'string' ? obj.recent : '',
  });
}

export function parseAnchoredSummaryFromMarkdown(raw?: string): AnchoredCompactionSummary | null {
  const text = String(raw ?? '').trim();
  if (!text) return null;

  const lines = text.split(/\r?\n/);
  let current: AnchoredSectionKey | 'recent' | null = null;
  let matchedHeading = false;
  const standing: string[] = [];
  const decisions: string[] = [];
  const facts: string[] = [];
  const recentLines: string[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (STANDING_HEADING_RE.test(trimmed)) {
      current = 'standing';
      matchedHeading = true;
      continue;
    }
    if (DECISIONS_HEADING_RE.test(trimmed)) {
      current = 'decisions';
      matchedHeading = true;
      continue;
    }
    if (FACTS_HEADING_RE.test(trimmed)) {
      current = 'facts';
      matchedHeading = true;
      continue;
    }
    if (RECENT_HEADING_RE.test(trimmed)) {
      current = 'recent';
      matchedHeading = true;
      recentLines.push(line);
      continue;
    }

    if (current === 'recent') {
      recentLines.push(line);
    } else if (current === 'standing' || current === 'decisions' || current === 'facts') {
      const item = normalizeAnchoredItemText(trimmed);
      if (item) {
        if (current === 'standing') standing.push(item);
        else if (current === 'decisions') decisions.push(item);
        else facts.push(item);
      }
    }
  }

  if (!matchedHeading) return null;
  return enforceAnchoredBudget({
    standing,
    decisions,
    facts,
    recent: recentLines.join('\n').trim(),
  });
}

function parseSectionKey(raw: unknown): AnchoredSectionKey | null {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'standing' || s === 'rules' || s === 'preferences' || s === '1') return 'standing';
  if (s === 'decisions' || s === 'decision' || s === '2') return 'decisions';
  if (s === 'facts' || s === 'fact' || s === '3') return 'facts';
  return null;
}

function tryParseJsonObjectSlice(text: string): Record<string, unknown> | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const val = JSON.parse(text.slice(start, end + 1)) as unknown;
    return val && typeof val === 'object' && !Array.isArray(val)
      ? (val as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function parseAnchoredDeltaJson(raw: string): AnchoredSummaryDelta | null {
  const cleaned = String(raw ?? '').trim();
  if (!cleaned) return null;

  // Try parsing the outermost `{...}` JSON candidate first so fenced code blocks inside
  // `"recent"` never truncate the JSON. Only strip outer fences when direct parsing fails.
  let parsed = tryParseJsonObjectSlice(cleaned);
  if (!parsed && cleaned.startsWith('```')) {
    const anchoredFence = /^```(?:json)?\s*([\s\S]*)\s*```$/i.exec(cleaned);
    if (anchoredFence?.[1]) {
      parsed = tryParseJsonObjectSlice(anchoredFence[1].trim());
    }
  }
  if (!parsed) {
    const greedyFence = /```(?:json)?\s*([\s\S]*)```/i.exec(cleaned);
    if (greedyFence?.[1]) {
      parsed = tryParseJsonObjectSlice(greedyFence[1].trim());
    }
  }
  if (!parsed) {
    const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(cleaned);
    if (fenceMatch?.[1]) {
      parsed = tryParseJsonObjectSlice(fenceMatch[1].trim());
    }
  }
  if (!parsed) return null;

  const rawOps = Array.isArray(parsed.ops)
    ? parsed.ops
    : Array.isArray(parsed.operations)
      ? parsed.operations
      : null;

  const hasSectionArrays =
    Array.isArray(parsed.standing) || Array.isArray(parsed.decisions) || Array.isArray(parsed.facts);
  const hasRecent = typeof parsed.recent === 'string';

  if (!rawOps && !hasSectionArrays && !hasRecent) return null;

  const ops: AnchoredSummaryOp[] = [];
  if (rawOps) {
    for (const item of rawOps) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const obj = item as Record<string, unknown>;
      const rawOp = String(obj.op ?? obj.action ?? '').trim().toLowerCase();
      const section = parseSectionKey(obj.section);
      if (!section) continue;

      if (rawOp === 'add') {
        const text = typeof obj.text === 'string' ? obj.text : typeof obj.content === 'string' ? obj.content : '';
        const clean = normalizeAnchoredItemText(text);
        if (clean) ops.push({ op: 'add', section, text: clean });
      } else if (rawOp === 'supersede' || rawOp === 'update' || rawOp === 'replace') {
        const target =
          typeof obj.target === 'string'
            ? obj.target.trim()
            : typeof obj.targetId === 'string'
              ? obj.targetId.trim()
              : '';
        const text = typeof obj.text === 'string' ? obj.text : typeof obj.content === 'string' ? obj.content : '';
        const clean = normalizeAnchoredItemText(text);
        if (target && clean) {
          ops.push({ op: 'supersede', section, target, text: clean });
        } else if (target && !clean) {
          ops.push({ op: 'drop', section, target });
        } else if (clean) {
          ops.push({ op: 'add', section, text: clean });
        }
      } else if (rawOp === 'drop' || rawOp === 'remove' || rawOp === 'delete') {
        const target =
          typeof obj.target === 'string'
            ? obj.target.trim()
            : typeof obj.targetId === 'string'
              ? obj.targetId.trim()
              : typeof obj.text === 'string'
                ? obj.text.trim()
                : '';
        if (target) ops.push({ op: 'drop', section, target });
      }
    }
  } else if (hasSectionArrays) {
    for (const sec of ['standing', 'decisions', 'facts'] as const) {
      const arr = parsed[sec];
      if (!Array.isArray(arr)) continue;
      for (const entry of arr) {
        if (typeof entry !== 'string') continue;
        const clean = normalizeAnchoredItemText(entry);
        if (clean) ops.push({ op: 'add', section: sec, text: clean });
      }
    }
  }

  return {
    ops,
    recent: typeof parsed.recent === 'string' ? parsed.recent.trim() : '',
  };
}

interface Slot {
  tag: string | null;
  text: string;
  alive: boolean;
}

function resolveTargetSlot(slots: Slot[], target: string, prefix: 'S' | 'D' | 'F'): Slot | null {
  const cleanedTarget = target.trim().replace(/^\[|\]$/g, '').trim();
  if (!cleanedTarget) return null;

  // 1. Tag match against initial snapshot (immune to earlier drops/adds in the same batch).
  const tagMatch = /^([SDF])(\d+)$/i.exec(cleanedTarget);
  if (tagMatch && tagMatch[1]!.toUpperCase() === prefix) {
    const tag = `${prefix}${Number(tagMatch[2])}`;
    const found = slots.find((s) => s.tag === tag && s.alive);
    if (found) return found;
  }

  // 2. Exact normalized match among live slots.
  const targetKey = dedupKey(cleanedTarget);
  if (!targetKey) return null;
  const exact = slots.find((s) => s.alive && dedupKey(s.text) === targetKey);
  if (exact) return exact;

  // 3. Unique case-insensitive substring match for targets >= 3 chars.
  if (targetKey.length >= 3) {
    const subMatches = slots.filter((s) => s.alive && dedupKey(s.text).includes(targetKey));
    if (subMatches.length === 1) return subMatches[0]!;
  }

  return null;
}

export function applyAnchoredDelta(
  prior: AnchoredCompactionSummary | null | undefined,
  delta: AnchoredSummaryDelta,
  limits = ANCHORED_SUMMARY_LIMITS,
): AnchoredCompactionSummary {
  const base = prior ?? emptyAnchoredSummary();
  const buckets: Record<AnchoredSectionKey, Slot[]> = {
    standing: base.standing.map((text, i) => ({ tag: `S${i + 1}`, text, alive: true })),
    decisions: base.decisions.map((text, i) => ({ tag: `D${i + 1}`, text, alive: true })),
    facts: base.facts.map((text, i) => ({ tag: `F${i + 1}`, text, alive: true })),
  };

  for (const op of delta.ops) {
    const slots = buckets[op.section];
    const prefix = SECTION_PREFIX[op.section];

    if (op.op === 'drop') {
      const slot = resolveTargetSlot(slots, op.target, prefix);
      if (slot) slot.alive = false;
      continue;
    }

    if (op.op === 'supersede') {
      const clean = normalizeAnchoredItemText(op.text);
      if (!clean) {
        const slot = resolveTargetSlot(slots, op.target, prefix);
        if (slot) slot.alive = false;
        continue;
      }
      const targetSlot = resolveTargetSlot(slots, op.target, prefix);
      const newKey = clean.toLowerCase();
      if (targetSlot) {
        // Avoid duplicates if another live slot already holds the exact replacement text.
        const dup = slots.find((s) => s !== targetSlot && s.alive && dedupKey(s.text) === newKey);
        if (dup) {
          targetSlot.alive = false;
        } else {
          targetSlot.text = clean;
        }
      } else {
        const dup = slots.find((s) => s.alive && dedupKey(s.text) === newKey);
        if (!dup) slots.push({ tag: null, text: clean, alive: true });
      }
      continue;
    }

    if (op.op === 'add') {
      const clean = normalizeAnchoredItemText(op.text);
      if (!clean) continue;
      const newKey = clean.toLowerCase();
      if (slots.some((s) => s.alive && dedupKey(s.text) === newKey)) continue;
      slots.push({ tag: null, text: clean, alive: true });
    }
  }

  return enforceAnchoredBudget(
    {
      standing: buckets.standing.filter((s) => s.alive).map((s) => s.text),
      decisions: buckets.decisions.filter((s) => s.alive).map((s) => s.text),
      facts: buckets.facts.filter((s) => s.alive).map((s) => s.text),
      recent: delta.recent,
    },
    limits,
  );
}

export function renderAnchoredSummary(anchored: AnchoredCompactionSummary): string {
  const renderSection = (heading: string, items: readonly string[]): string =>
    items.length > 0 ? `${heading}\n${items.map((item) => `- ${item}`).join('\n')}` : `${heading}\nNone`;

  const parts = [
    renderSection(SECTION_HEADINGS.standing, anchored.standing),
    renderSection(SECTION_HEADINGS.decisions, anchored.decisions),
    renderSection(SECTION_HEADINGS.facts, anchored.facts),
  ];
  const recent = String(anchored.recent ?? '').trim();
  if (recent) parts.push(recent);
  return parts.join('\n\n');
}

export function formatAnchoredPriorForPrompt(
  priorSummary?: string,
  priorAnchored?: AnchoredCompactionSummary,
): string | undefined {
  if (priorAnchored) {
    const renderTagged = (heading: string, prefix: 'S' | 'D' | 'F', items: readonly string[]): string =>
      items.length > 0
        ? `${heading}\n${items.map((item, i) => `- [${prefix}${i + 1}] ${item}`).join('\n')}`
        : `${heading}\n(none)`;

    const sections = [
      '[Anchored Sections 1-3 — host preserves these automatically; emit ONLY incremental ops for changes]',
      renderTagged(SECTION_HEADINGS.standing, 'S', priorAnchored.standing),
      renderTagged(SECTION_HEADINGS.decisions, 'D', priorAnchored.decisions),
      renderTagged(SECTION_HEADINGS.facts, 'F', priorAnchored.facts),
    ];
    const recent = priorAnchored.recent.trim();
    if (recent) {
      sections.push('[Previous Sections 4-7]', recent);
    }
    return sections.join('\n\n');
  }

  const trimmed = priorSummary?.trim();
  return trimmed || undefined;
}

export function mergeCompactionOutput(params: {
  rawOutput: string;
  priorSummary?: string;
  priorAnchored?: AnchoredCompactionSummary;
  limits?: typeof ANCHORED_SUMMARY_LIMITS;
}): { summary: string; anchoredSummary?: AnchoredCompactionSummary } {
  const limits = params.limits ?? ANCHORED_SUMMARY_LIMITS;
  const raw = String(params.rawOutput ?? '').trim();
  const baseAnchored =
    params.priorAnchored ??
    (params.priorSummary ? parseAnchoredSummaryFromMarkdown(params.priorSummary) : null);

  const delta = parseAnchoredDeltaJson(raw);
  if (delta) {
    const merged = applyAnchoredDelta(baseAnchored, delta, limits);
    return {
      summary: renderAnchoredSummary(merged),
      anchoredSummary: merged,
    };
  }

  const parsedMd = parseAnchoredSummaryFromMarkdown(raw);
  if (parsedMd) {
    const merged = enforceAnchoredBudget(
      {
        standing: [...(baseAnchored?.standing ?? []), ...parsedMd.standing],
        decisions: [...(baseAnchored?.decisions ?? []), ...parsedMd.decisions],
        facts: [...(baseAnchored?.facts ?? []), ...parsedMd.facts],
        recent: parsedMd.recent || (parsedMd.standing.length + parsedMd.decisions.length + parsedMd.facts.length === 0 ? raw : ''),
      },
      limits,
    );
    return {
      summary: renderAnchoredSummary(merged),
      anchoredSummary: merged,
    };
  }

  if (hasAnchoredPersistentItems(baseAnchored)) {
    const merged = enforceAnchoredBudget(
      {
        standing: baseAnchored!.standing,
        decisions: baseAnchored!.decisions,
        facts: baseAnchored!.facts,
        recent: raw,
      },
      limits,
    );
    return {
      summary: renderAnchoredSummary(merged),
      anchoredSummary: merged,
    };
  }

  return { summary: raw };
}

export function buildAnchoredFallbackResult(params: {
  extractiveBody: string;
  priorSummary?: string;
  priorAnchored?: AnchoredCompactionSummary;
  limits?: typeof ANCHORED_SUMMARY_LIMITS;
}): { summary: string; anchoredSummary?: AnchoredCompactionSummary } {
  const limits = params.limits ?? ANCHORED_SUMMARY_LIMITS;
  const baseAnchored =
    params.priorAnchored ??
    (params.priorSummary ? parseAnchoredSummaryFromMarkdown(params.priorSummary) : null);
  const body = String(params.extractiveBody ?? '').trim();

  if (baseAnchored && hasAnchoredPersistentItems(baseAnchored)) {
    const merged = enforceAnchoredBudget(
      {
        standing: baseAnchored.standing,
        decisions: baseAnchored.decisions,
        facts: baseAnchored.facts,
        recent: body,
      },
      limits,
    );
    return {
      summary: renderAnchoredSummary(merged),
      anchoredSummary: merged,
    };
  }

  const prior = params.priorSummary?.trim();
  return {
    summary: prior ? (body ? `${prior}\n\n${body}` : prior) : body,
  };
}

export function formatCompactionSummaryForInjection(cmp: {
  summary: string;
  anchoredSummary?: AnchoredCompactionSummary;
}): string {
  if (cmp.anchoredSummary) {
    return renderAnchoredSummary(cmp.anchoredSummary);
  }
  return cmp.summary;
}

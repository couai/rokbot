const DIACRITICS_RE = /\p{Mn}+/gu;
const WHITESPACE_RE = /\s+/g;
const COMPACT_STRIP_RE = /[\s\-_/·()（）]+/g;
const CJK_RE = /[\u4e00-\u9fff]/;
const SEPARATOR_CHARS = new Set([' ', '\t', '\n', '-', '_', '/', '·', '(', ')', '（', '）', '.', ':', '：', ',']);

export interface WeightedSearchField {
  text: string;
  weight: number;
}

export function normalizeSearchText(raw: string): string {
  if (!raw) return '';
  return raw
    .normalize('NFKD')
    .replace(DIACRITICS_RE, '')
    .toLowerCase()
    .replace(WHITESPACE_RE, ' ')
    .trim();
}

export function tokenizeSearchQuery(query: string): string[] {
  const norm = normalizeSearchText(query);
  if (!norm) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of norm.split(' ')) {
    if (part && !seen.has(part)) {
      seen.add(part);
      out.push(part);
    }
  }
  return out;
}

function isWordBoundaryChar(ch: string | undefined): boolean {
  if (!ch) return true;
  if (SEPARATOR_CHARS.has(ch)) return true;
  return !/[\p{L}\p{N}]/u.test(ch);
}

/**
 * Optimal String Alignment (restricted Damerau-Levenshtein) distance with early exit when > maxDist.
 */
export function damerauLevenshtein(a: string, b: string, maxDist: number): number {
  const n = a.length;
  const m = b.length;
  if (Math.abs(n - m) > maxDist) return maxDist + 1;
  if (n === 0) return m <= maxDist ? m : maxDist + 1;
  if (m === 0) return n <= maxDist ? n : maxDist + 1;

  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = 0; i <= n; i++) dp[i]![0] = i;
  for (let j = 0; j <= m; j++) dp[0]![j] = j;

  for (let i = 1; i <= n; i++) {
    let rowMin = maxDist + 1;
    const ca = a[i - 1]!;
    for (let j = 1; j <= m; j++) {
      const cb = b[j - 1]!;
      const cost = ca === cb ? 0 : 1;
      let val = Math.min(
        dp[i - 1]![j]! + 1,
        dp[i]![j - 1]! + 1,
        dp[i - 1]![j - 1]! + cost,
      );
      if (i > 1 && j > 1 && ca === b[j - 2] && a[i - 2] === cb) {
        val = Math.min(val, dp[i - 2]![j - 2]! + 1);
      }
      dp[i]![j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
  }

  return dp[n]![m]!;
}

interface SubsequenceMatch {
  positions: number[];
  span: number;
  consecutiveCount: number;
  wordStartCount: number;
}

/**
 * Finds a compact ordered subsequence match in `normTarget` for `term`,
 * preferring word-start positions and contiguous runs while minimizing span.
 */
function findCompactSubsequence(normTarget: string, term: string): SubsequenceMatch | null {
  const tLen = normTarget.length;
  const qLen = term.length;
  if (qLen === 0 || qLen > tLen) return null;

  let best: SubsequenceMatch | null = null;
  let bestScore = -Infinity;

  // Try starting from each occurrence of term[0] to avoid overly wide spans
  const firstChar = term[0]!;
  for (let start = 0; start <= tLen - qLen; start++) {
    if (normTarget[start] !== firstChar) continue;

    const positions: number[] = [start];
    let pos = start + 1;
    let consecutiveCount = 0;
    let wordStartCount = isWordBoundaryChar(normTarget[start - 1]) ? 1 : 0;
    let ok = true;

    for (let qi = 1; qi < qLen; qi++) {
      const ch = term[qi]!;
      const prevPos = positions[qi - 1]!;
      let chosen = -1;
      let chosenPriority = -1;

      // Scan forward from pos, preferring immediate next char or word-start occurrence
      for (let i = pos; i < tLen; i++) {
        if (normTarget[i] !== ch) continue;
        const isConsec = i === prevPos + 1;
        const isWordStart = isWordBoundaryChar(normTarget[i - 1]);
        const priority = isConsec ? 3 : isWordStart ? 2 : 1;
        if (chosen === -1 || priority > chosenPriority) {
          chosen = i;
          chosenPriority = priority;
          if (priority === 3) break;
        }
        // Don't wander absurdly far looking for a word start when we already have a close match
        if (chosen !== -1 && i - prevPos > qLen * 4 + 4) break;
      }

      if (chosen === -1) {
        ok = false;
        break;
      }

      if (chosen === prevPos + 1) consecutiveCount += 1;
      if (isWordBoundaryChar(normTarget[chosen - 1])) wordStartCount += 1;
      positions.push(chosen);
      pos = chosen + 1;
    }

    if (!ok) continue;

    const span = positions[positions.length - 1]! - positions[0]! + 1;
    const candidateScore = wordStartCount * 28 + consecutiveCount * 22 - (span - qLen) * 8;
    if (candidateScore > bestScore) {
      bestScore = candidateScore;
      best = { positions, span, consecutiveCount, wordStartCount };
    }
  }

  return best;
}

function passesSubsequenceGate(match: SubsequenceMatch, term: string): boolean {
  const qLen = term.length;
  const isCjkTerm = CJK_RE.test(term);
  if (isCjkTerm) {
    return match.span <= qLen * 4 + 2;
  }
  if (qLen === 2) {
    return match.wordStartCount === 2 || match.span <= 3;
  }
  return (
    (match.wordStartCount >= 2 && match.span <= qLen * 6) ||
    match.span <= qLen * 2 + 2 ||
    (match.consecutiveCount >= qLen - 2 && match.span <= qLen * 3)
  );
}

function extractWords(normTarget: string): string[] {
  const matches = normTarget.match(/[\p{L}\p{N}]+/gu);
  return matches ?? [];
}

/**
 * 7-tier zero-dependency fuzzy scorer for a single normalized query term against a target string.
 */
export function fuzzyScoreTerm(target: string, rawTerm: string): number {
  const normTarget = normalizeSearchText(target);
  const term = normalizeSearchText(rawTerm);
  if (!normTarget || !term) return 0;

  // Tier 1: Exact
  if (normTarget === term) return 1000;

  // Tier 2: Prefix
  if (normTarget.startsWith(term)) return 750;

  // Tier 3: Word-boundary match
  let searchFrom = 0;
  let foundBoundary = false;
  let firstSubIdx = -1;
  while (searchFrom < normTarget.length) {
    const idx = normTarget.indexOf(term, searchFrom);
    if (idx < 0) break;
    if (firstSubIdx === -1) firstSubIdx = idx;
    if (idx === 0 || isWordBoundaryChar(normTarget[idx - 1])) {
      foundBoundary = true;
      break;
    }
    searchFrom = idx + 1;
  }
  if (foundBoundary) return 560;

  // Tier 4: Contiguous substring
  if (firstSubIdx >= 0) return 400;

  // Tier 5: Space/separator-insensitive match
  const compact = normTarget.replace(COMPACT_STRIP_RE, '');
  const compactTerm = term.replace(COMPACT_STRIP_RE, '');
  if (compactTerm.length > 0 && compact.length > 0) {
    if (compact === compactTerm) return 720;
    if (compact.startsWith(compactTerm)) return 520;
    if (compact.includes(compactTerm)) return 360;
  }

  // Tier 6: Compact ordered subsequence / acronym (term.length >= 2)
  if (term.length >= 2) {
    const sub = findCompactSubsequence(normTarget, term);
    if (sub && passesSubsequenceGate(sub, term)) {
      const raw = 160 + sub.wordStartCount * 28 + sub.consecutiveCount * 22 - (sub.span - term.length) * 8;
      return Math.max(120, Math.min(320, raw));
    }
  }

  // Tier 7: Optimal String Alignment / Damerau-Levenshtein typo tolerance (non-CJK term.length >= 4)
  if (term.length >= 4 && !CJK_RE.test(term)) {
    const maxDist = term.length >= 7 ? 2 : 1;
    const words = extractWords(normTarget);
    const candidates =
      compact.length <= term.length + maxDist + 2 ? [...words, compact] : words;
    let bestTypo = 0;

    for (const w of candidates) {
      if (Math.abs(w.length - term.length) <= maxDist) {
        if (term.length === 4 && w[0] !== term[0]) continue;
        const d = damerauLevenshtein(term, w, maxDist);
        if (d <= maxDist) {
          const score = (d === 1 ? 150 : 100) + (w[0] === term[0] ? 20 : 0);
          if (score > bestTypo) bestTypo = score;
        }
      }
      if (term.length >= 5 && w.length > term.length && w[0] === term[0]) {
        const prefix = w.slice(0, term.length);
        const d = damerauLevenshtein(term, prefix, 1);
        if (d <= 1 && 130 > bestTypo) {
          bestTypo = 130;
        }
      }
    }

    if (bestTypo > 0) return bestTypo;
  }

  return 0;
}

/**
 * Multi-field weighted fuzzy scorer.
 * Every query token must match (> 0) in at least one field; otherwise returns 0.
 * Awards +500 bonus when all tokens match the primary title field (`fields[0]`).
 */
export function fuzzyScoreFields(
  fields: ReadonlyArray<WeightedSearchField>,
  query: string,
): number {
  const terms = tokenizeSearchQuery(query);
  if (terms.length === 0) return 1;
  if (fields.length === 0) return 0;

  let total = 0;
  let allInPrimary = true;

  for (const term of terms) {
    let bestForTerm = 0;
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i]!;
      if (!f.text) continue;
      const s = fuzzyScoreTerm(f.text, term);
      if (i === 0 && s <= 0) {
        allInPrimary = false;
      }
      const weighted = s * f.weight;
      if (weighted > bestForTerm) bestForTerm = weighted;
    }
    if (bestForTerm <= 0) return 0;
    total += bestForTerm;
  }

  const avg = total / terms.length;
  return allInPrimary && fields[0]!.text ? avg + 500 : avg;
}

function buildNormalizedIndexMap(text: string): { normText: string; indexMap: number[] } {
  let normText = '';
  const indexMap: number[] = [];
  for (let i = 0; i < text.length; i++) {
    // Handle surrogate pairs cleanly
    const cp = text.codePointAt(i);
    if (cp === undefined) continue;
    const ch = String.fromCodePoint(cp);
    const step = ch.length;
    const decomposed = ch.normalize('NFKD').replace(DIACRITICS_RE, '').toLowerCase();
    for (let k = 0; k < decomposed.length; k++) {
      normText += decomposed[k]!;
      indexMap.push(i + step - 1 === i ? i : i);
    }
    if (step === 2) i += 1;
  }
  return { normText, indexMap };
}

/**
 * Finds merged, case- & diacritic-insensitive highlight ranges (inclusive `[start, end]`) in `text`.
 * Prefers contiguous substring matches; falls back to gated subsequence alignment per token.
 */
export function findFuzzyHighlightRanges(
  text: string,
  query: string,
): Array<[number, number]> {
  const terms = tokenizeSearchQuery(query);
  if (!text || terms.length === 0) return [];

  const { normText, indexMap } = buildNormalizedIndexMap(text);
  if (!normText) return [];

  const rawRanges: Array<[number, number]> = [];

  for (const term of terms) {
    let foundAny = false;
    let start = 0;
    while (start < normText.length) {
      const idx = normText.indexOf(term, start);
      if (idx < 0) break;
      foundAny = true;
      const origStart = indexMap[idx]!;
      const endNorm = Math.min(idx + term.length - 1, indexMap.length - 1);
      const origEnd = indexMap[endNorm]!;
      if (origStart >= 0 && origEnd >= origStart && origEnd < text.length) {
        rawRanges.push([origStart, origEnd]);
      }
      start = idx + Math.max(1, term.length);
    }

    if (!foundAny && term.length >= 2) {
      const sub = findCompactSubsequence(normText, term);
      if (sub && passesSubsequenceGate(sub, term)) {
        for (const p of sub.positions) {
          const origIdx = indexMap[p];
          if (origIdx !== undefined && origIdx >= 0 && origIdx < text.length) {
            rawRanges.push([origIdx, origIdx]);
          }
        }
      }
    }
  }

  if (rawRanges.length === 0) return [];
  rawRanges.sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]));

  const merged: Array<[number, number]> = [rawRanges[0]!];
  for (let i = 1; i < rawRanges.length; i++) {
    const next = rawRanges[i]!;
    const last = merged[merged.length - 1]!;
    if (next[0] <= last[1] + 1) {
      last[1] = Math.max(last[1], next[1]);
    } else {
      merged.push([next[0], next[1]]);
    }
  }
  return merged;
}

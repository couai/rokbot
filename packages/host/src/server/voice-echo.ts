const CJK_DIGIT_MAP: Record<string, number> = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

function normalizeChineseNumerals(input: string): string {
  // Normalize 0–99 Chinese numeral sequences (e.g. "四点二十四分" -> "4点24分") so echo matching works across STT digit formats.
  return input.replace(/[一二两三四五六七八九]?十[一二三四五六七八九]?|[零〇一二两三四五六七八九]/g, (m) => {
    if (m.includes('十')) {
      const [tensRaw, onesRaw] = m.split('十');
      const tens = tensRaw ? (CJK_DIGIT_MAP[tensRaw] ?? 1) : 1;
      const ones = onesRaw ? (CJK_DIGIT_MAP[onesRaw] ?? 0) : 0;
      return String(tens * 10 + ones);
    }
    const d = CJK_DIGIT_MAP[m];
    return d !== undefined ? String(d) : m;
  });
}

function normalizeForEchoMatch(raw: string): string {
  return normalizeChineseNumerals(raw.toLowerCase()).replace(/[^\p{L}\p{N}]/gu, '');
}

function isEligibleEchoClause(normClause: string): boolean {
  const cjkCount = (normClause.match(/[\u4e00-\u9fff]/g) ?? []).length;
  if (cjkCount >= 5) return true;
  if (cjkCount >= 2 && normClause.length >= 8) return true;
  return normClause.length >= 14;
}

function lcsLength(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0 || n === 0) return 0;
  let prev = new Uint16Array(n + 1);
  let curr = new Uint16Array(n + 1);
  for (let i = 1; i <= m; i++) {
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      curr[j] = ca === b.charCodeAt(j - 1) ? prev[j - 1]! + 1 : Math.max(prev[j]!, curr[j - 1]!);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
    curr.fill(0);
  }
  return prev[n]!;
}

function computeEchoOverlapScore(normClause: string, normAssistant: string): number {
  if (!normClause || !normAssistant) return 0;
  if (normAssistant.includes(normClause)) return 1;
  const clen = normClause.length;
  const winLen = Math.min(normAssistant.length, clen + 4);
  const step = Math.max(1, Math.floor(clen / 4));
  let best = 0;
  for (let start = 0; start <= Math.max(0, normAssistant.length - clen + 2); start += step) {
    const window = normAssistant.slice(start, start + winLen);
    if (window.length < Math.min(4, clen)) break;
    const score = lcsLength(normClause, window) / clen;
    if (score > best) best = score;
    if (best >= 0.85) break;
  }
  return best;
}

/**
 * Strip speaker-leaked assistant echo from an STT transcript (pure self-echo -> '',
 * or leading echoed assistant clause followed by real user speech -> user speech only).
 * Short utterances (< 5 CJK chars / < 14 Latin chars) are never stripped to avoid false positives.
 */
export function stripAssistantEchoFromTranscript(transcript: string, recentAssistantText: string): string {
  const trimmed = transcript.trim();
  if (!trimmed || !recentAssistantText.trim()) return trimmed;
  const normAssistant = normalizeForEchoMatch(recentAssistantText);
  if (!normAssistant) return trimmed;

  // Split by strong sentence terminators FIRST so a long echo prefix followed by a short user barge-in is never dropped wholesale.
  const strongClauses = (trimmed.match(/[^。！？!?…\n]+(?:[。！？!?…\n]+|$)/gu) ?? [trimmed])
    .map((c) => c.trim())
    .filter(Boolean);

  let current = trimmed;
  if (strongClauses.length > 1) {
    let dropCount = 0;
    while (dropCount < strongClauses.length) {
      const normClause = normalizeForEchoMatch(strongClauses[dropCount]!);
      if (!isEligibleEchoClause(normClause)) break;
      if (computeEchoOverlapScore(normClause, normAssistant) >= 0.65) {
        dropCount += 1;
      } else {
        break;
      }
    }
    if (dropCount >= strongClauses.length) return '';
    if (dropCount > 0) {
      current = strongClauses
        .slice(dropCount)
        .join(' ')
        .replace(/^[。！？!?….,，、\s]+/u, '')
        .trim();
    }
  }

  const normCurr = normalizeForEchoMatch(current);
  if (!normCurr) return '';
  if (!isEligibleEchoClause(normCurr) || computeEchoOverlapScore(normCurr, normAssistant) < 0.7) {
    return current;
  }

  // Rescue non-echo trailing user barge-in clauses separated by soft punctuation (e.g. comma).
  const softClauses = (current.match(/[^,，、;；]+(?:[,，、;；]+|$)/gu) ?? [current])
    .map((c) => c.trim())
    .filter(Boolean);
  if (softClauses.length > 1) {
    let softDrop = 0;
    while (softDrop < softClauses.length) {
      const normSub = normalizeForEchoMatch(softClauses[softDrop]!);
      if (!normSub) {
        softDrop += 1;
        continue;
      }
      const isEchoSub = isEligibleEchoClause(normSub)
        ? computeEchoOverlapScore(normSub, normAssistant) >= 0.65
        : normAssistant.includes(normSub);
      if (isEchoSub) {
        softDrop += 1;
      } else {
        break;
      }
    }
    if (softDrop < softClauses.length) {
      const tail = softClauses
        .slice(softDrop)
        .join(' ')
        .replace(/^[,，、;；。！？!?….\s]+/u, '')
        .trim();
      const normTail = normalizeForEchoMatch(tail);
      if (normTail.length >= 2 && computeEchoOverlapScore(normTail, normAssistant) < 0.45) {
        return tail;
      }
    }
  }

  return '';
}

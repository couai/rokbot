/**
 * CSS Custom Highlight API helper for Sand Cmd/Ctrl+F in-chat find bar.
 * Gracefully degrades in jsdom or older browsers without CSS.highlights.
 */

export interface CssHighlightMatch {
  range: Range;
  element: HTMLElement | null;
}

const MATCH_HIGHLIGHT_NAME = 'rok-find-match';
const ACTIVE_HIGHLIGHT_NAME = 'rok-find-active';

export function isCssHighlightSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof CSS !== 'undefined' &&
    'highlights' in CSS &&
    typeof Highlight !== 'undefined'
  );
}

export function clearChatFindHighlights(): void {
  if (!isCssHighlightSupported()) return;
  try {
    CSS.highlights.delete(MATCH_HIGHLIGHT_NAME);
    CSS.highlights.delete(ACTIVE_HIGHLIGHT_NAME);
  } catch {
    // ignore highlight errors
  }
}

function buildCaseFoldMap(text: string): {
  lower: string;
  toOrigStart: number[];
  toOrigEnd: number[];
} | null {
  if (!/[^\x00-\x7f]/.test(text)) {
    return null;
  }
  const lower = text.toLowerCase();
  if (lower.length === text.length) {
    // Verify per-codepoint length preservation before using identity offsets
    let preserved = true;
    for (let i = 0; i < text.length; ) {
      const cp = text.codePointAt(i)!;
      const origLen = cp > 0xffff ? 2 : 1;
      if (text.slice(i, i + origLen).toLowerCase().length !== origLen) {
        preserved = false;
        break;
      }
      i += origLen;
    }
    if (preserved) return null;
  }

  let foldedText = '';
  const toOrigStart: number[] = [];
  const toOrigEnd: number[] = [];
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    const origLen = cp > 0xffff ? 2 : 1;
    const folded = text.slice(i, i + origLen).toLowerCase();
    for (let j = 0; j < folded.length; j += 1) {
      foldedText += folded[j];
      toOrigStart.push(i);
      toOrigEnd.push(i + origLen);
    }
    i += origLen;
  }
  return { lower: foldedText, toOrigStart, toOrigEnd };
}

export function collectChatFindMatches(
  container: HTMLElement | null,
  query: string,
): CssHighlightMatch[] {
  const trimmed = query.trim();
  if (!container || !trimmed) {
    return [];
  }

  const scopedContainer =
    container.hasAttribute('data-keepalive-active')
      ? container
      : (container.querySelector<HTMLElement>('[data-keepalive-active="true"]') ?? container);

  const needle = trimmed.toLowerCase();
  if (!needle) return [];
  const matches: CssHighlightMatch[] = [];
  const walker = document.createTreeWalker(scopedContainer, NodeFilter.SHOW_TEXT);
  let node: Node | null = walker.nextNode();
  while (node) {
    const text = node.textContent ?? '';
    const parentEl = node.parentElement;
    if (
      text &&
      parentEl &&
      !parentEl.closest('[data-testid="chat-find-bar"]') &&
      !parentEl.closest('[data-keepalive-active="false"]') &&
      !parentEl.closest('style, script')
    ) {
      const foldMap = buildCaseFoldMap(text);
      const lower = foldMap ? foldMap.lower : text.toLowerCase();
      let idx = 0;
      while (idx < lower.length) {
        const hit = lower.indexOf(needle, idx);
        if (hit < 0) break;
        const endHit = hit + needle.length;
        const origStart = foldMap ? foldMap.toOrigStart[hit] : hit;
        const origEnd = foldMap ? foldMap.toOrigEnd[endHit - 1] : endHit;
        if (
          origStart !== undefined &&
          origEnd !== undefined &&
          origStart >= 0 &&
          origEnd >= origStart &&
          origEnd <= text.length
        ) {
          try {
            const range = document.createRange();
            range.setStart(node, origStart);
            range.setEnd(node, origEnd);
            matches.push({
              range,
              element: parentEl.closest<HTMLElement>('[data-entry-id]') ?? parentEl,
            });
          } catch {
            // ignore invalid range offsets
          }
        }
        idx = endHit;
      }
    }
    node = walker.nextNode();
  }

  return matches;
}

export function setChatFindMatchHighlights(matches: ReadonlyArray<CssHighlightMatch>): void {
  if (!isCssHighlightSupported()) return;
  try {
    if (matches.length === 0) {
      CSS.highlights.delete(MATCH_HIGHLIGHT_NAME);
      CSS.highlights.delete(ACTIVE_HIGHLIGHT_NAME);
      return;
    }
    CSS.highlights.set(MATCH_HIGHLIGHT_NAME, new Highlight(...matches.map((m) => m.range)));
  } catch {
    // ignore highlight errors
  }
}

export function setChatFindActiveHighlight(
  matches: ReadonlyArray<CssHighlightMatch>,
  activeIndex: number,
): { total: number; activeElement: HTMLElement | null } {
  if (matches.length === 0) {
    if (isCssHighlightSupported()) {
      try {
        CSS.highlights.delete(ACTIVE_HIGHLIGHT_NAME);
      } catch {
        // ignore
      }
    }
    return { total: 0, activeElement: null };
  }

  const clampedIdx = Math.max(0, Math.min(activeIndex, matches.length - 1));
  const activeMatch = matches[clampedIdx]!;

  if (isCssHighlightSupported()) {
    try {
      CSS.highlights.set(ACTIVE_HIGHLIGHT_NAME, new Highlight(activeMatch.range));
    } catch {
      // ignore highlight errors
    }
  }

  return {
    total: matches.length,
    activeElement: activeMatch.element,
  };
}

export function applyChatFindHighlights(
  container: HTMLElement | null,
  query: string,
  activeIndex: number,
): { total: number; activeElement: HTMLElement | null } {
  clearChatFindHighlights();
  const matches = collectChatFindMatches(container, query);
  if (matches.length === 0) {
    return { total: 0, activeElement: null };
  }
  setChatFindMatchHighlights(matches);
  return setChatFindActiveHighlight(matches, activeIndex);
}

/**
 * CSS Custom Highlight API helper for Sand Cmd/Ctrl+F in-chat find bar.
 * Gracefully degrades in jsdom or older browsers without CSS.highlights.
 */

export interface CssHighlightMatch {
  range: Range;
  entryId: string | null;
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

export function applyChatFindHighlights(
  container: HTMLElement | null,
  query: string,
  activeIndex: number,
): { total: number; activeElement: HTMLElement | null } {
  clearChatFindHighlights();
  const trimmed = query.trim();
  if (!container || !trimmed) {
    return { total: 0, activeElement: null };
  }

  const needle = trimmed.toLowerCase();
  const matches: Array<{ range: Range; element: HTMLElement | null }> = [];
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  let node: Node | null = walker.nextNode();
  while (node) {
    const text = node.textContent ?? '';
    const parentEl = node.parentElement;
    if (
      text &&
      parentEl &&
      !parentEl.closest('[data-testid="chat-find-bar"]') &&
      !parentEl.closest('style, script')
    ) {
      const lower = text.toLowerCase();
      let idx = 0;
      while (idx < lower.length) {
        const hit = lower.indexOf(needle, idx);
        if (hit < 0) break;
        const range = document.createRange();
        range.setStart(node, hit);
        range.setEnd(node, hit + needle.length);
        matches.push({
          range,
          element: parentEl.closest<HTMLElement>('[data-entry-id]') ?? parentEl,
        });
        idx = hit + needle.length;
      }
    }
    node = walker.nextNode();
  }

  if (matches.length === 0) {
    return { total: 0, activeElement: null };
  }

  const clampedIdx = Math.max(0, Math.min(activeIndex, matches.length - 1));
  const activeMatch = matches[clampedIdx]!;

  if (isCssHighlightSupported()) {
    try {
      const allHighlight = new Highlight(...matches.map((m) => m.range));
      const activeHighlight = new Highlight(activeMatch.range);
      CSS.highlights.set(MATCH_HIGHLIGHT_NAME, allHighlight);
      CSS.highlights.set(ACTIVE_HIGHLIGHT_NAME, activeHighlight);
    } catch {
      // ignore highlight errors
    }
  }

  return {
    total: matches.length,
    activeElement: activeMatch.element,
  };
}

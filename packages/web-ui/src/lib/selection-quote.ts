import type { Rect } from './reactions';

/** Max characters kept when quoting a user-selected snippet from a chat message. */
export const MAX_SELECTION_QUOTE_CHARS = 400;

export interface SelectionQuoteMatch {
  text: string;
  rect: Rect;
}

function isInsideEditableElement(node: Node | null): boolean {
  let cur: Node | null = node;
  while (cur) {
    if (cur instanceof HTMLElement) {
      const tag = cur.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || cur.isContentEditable) {
        return true;
      }
    }
    cur = cur.parentNode;
  }
  return false;
}

function resolveRangeRect(range: Range, fallbackContainer: HTMLElement): Rect {
  if (typeof range.getBoundingClientRect === 'function') {
    const r = range.getBoundingClientRect();
    if (r.width > 0 || r.height > 0) {
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
    }
  }
  if (typeof range.getClientRects === 'function') {
    const rects = range.getClientRects();
    for (let i = 0; i < rects.length; i += 1) {
      const r = rects[i];
      if (r && (r.width > 0 || r.height > 0)) {
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
      }
    }
  }
  const fb = fallbackContainer.getBoundingClientRect();
  return { left: fb.left, top: fb.top, right: fb.right, bottom: fb.bottom, width: fb.width, height: fb.height };
}

/**
 * Returns the active non-empty text selection if and only if it is fully contained
 * within `container` (and not inside an editable input/textarea).
 */
export function getSelectionWithin(container: HTMLElement | null): SelectionQuoteMatch | null {
  if (!container || typeof window === 'undefined' || typeof window.getSelection !== 'function') {
    return null;
  }
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;

  const range = sel.getRangeAt(0);
  if (!container.contains(range.startContainer) || !container.contains(range.endContainer)) {
    return null;
  }
  if (isInsideEditableElement(range.startContainer) || isInsideEditableElement(range.endContainer)) {
    return null;
  }

  const text = sel.toString().replace(/\r\n?/g, '\n').trim();
  if (!text) return null;

  return {
    text,
    rect: resolveRangeRect(range, container),
  };
}

export function formatSelectionQuoteExcerpt(
  selectedText: string,
  maxChars: number = MAX_SELECTION_QUOTE_CHARS,
): string {
  const normalized = selectedText.replace(/\r\n?/g, '\n').trim();
  return normalized.length > maxChars ? normalized.slice(0, maxChars) : normalized;
}

export function clearWindowSelection(): void {
  if (typeof window === 'undefined' || typeof window.getSelection !== 'function') return;
  try {
    window.getSelection()?.removeAllRanges();
  } catch {
    // ignore
  }
}

export function computeSelectionToolbarPosition(
  anchor: Rect,
  size: { width: number; height: number },
  viewport: { width: number; height: number },
  margin = 8,
  gap = 8,
): { left: number; top: number } {
  const centerX = (anchor.left + anchor.right) / 2;
  const left = Math.max(margin, Math.min(centerX - size.width / 2, viewport.width - size.width - margin));
  const above = anchor.top - size.height - gap;
  if (above >= margin) {
    return { left, top: above };
  }
  const below = anchor.bottom + gap;
  const top = Math.max(margin, Math.min(below, viewport.height - size.height - margin));
  return { left, top };
}

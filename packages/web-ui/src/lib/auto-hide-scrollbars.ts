const SCROLLING_CLASS = 'rok-scrolling';
const HIDE_DELAY_MS = 900;

/**
 * Installs a single capture-phase passive scroll listener on `document` that adds
 * `.rok-scrolling` to whichever element is actively scrolling and removes it after
 * a short idle delay so scrollbars remain completely hidden until scrolling occurs.
 */
export function installAutoHideScrollbars(hideDelayMs = HIDE_DELAY_MS): () => void {
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return () => {};
  }
  if (window.matchMedia?.('(hover: none) and (pointer: coarse)')?.matches) {
    return () => {};
  }

  const timers = new WeakMap<Element, number>();
  const activeEls = new Set<Element>();

  const onScroll = (ev: Event) => {
    const rawTarget = ev.target;
    const el =
      rawTarget instanceof Element
        ? rawTarget
        : document.scrollingElement || document.documentElement;
    if (!el) return;

    if (!el.classList.contains(SCROLLING_CLASS)) {
      el.classList.add(SCROLLING_CLASS);
      activeEls.add(el);
    }

    const prev = timers.get(el);
    if (prev !== undefined) {
      window.clearTimeout(prev);
    }

    const next = window.setTimeout(() => {
      el.classList.remove(SCROLLING_CLASS);
      timers.delete(el);
      activeEls.delete(el);
    }, hideDelayMs);
    timers.set(el, next);
  };

  document.addEventListener('scroll', onScroll, { capture: true, passive: true });

  return () => {
    document.removeEventListener('scroll', onScroll, { capture: true });
    for (const el of activeEls) {
      const t = timers.get(el);
      if (t !== undefined) window.clearTimeout(t);
      el.classList.remove(SCROLLING_CLASS);
      timers.delete(el);
    }
    activeEls.clear();
  };
}

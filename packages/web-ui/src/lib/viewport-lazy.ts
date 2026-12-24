import { useEffect, useState, type RefObject } from 'react';

export interface ViewportLazyOptions {
  rootMargin?: string;
  settleMs?: number;
}

/**
 * Returns true once the element has remained intersecting the viewport (plus rootMargin)
 * for at least `settleMs` milliseconds, cancelling requests when the user fast-scrolls past it.
 *
 * Immediately returns `true` when `eager` is set or when `IntersectionObserver` is unavailable
 * (e.g. jsdom unit tests or older runtimes).
 */
export function useViewportMediaVisible(
  targetRef: RefObject<Element | null>,
  eager: boolean,
  opts?: ViewportLazyOptions,
): boolean {
  const rootMargin = opts?.rootMargin ?? '200px 0px';
  const settleMs = opts?.settleMs ?? 70;
  const noObserver = typeof IntersectionObserver === 'undefined';

  const [visible, setVisible] = useState<boolean>(() => eager || noObserver);

  useEffect(() => {
    if (eager || noObserver) {
      setVisible(true);
      return;
    }
    if (visible) return;

    const el = targetRef.current;
    if (!el) return;

    let timer: ReturnType<typeof setTimeout> | null = null;
    const clearTimer = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (!entry) return;
        if (entry.isIntersecting) {
          if (timer === null) {
            timer = setTimeout(() => {
              timer = null;
              setVisible(true);
              observer.disconnect();
            }, settleMs);
          }
        } else {
          clearTimer();
        }
      },
      { rootMargin, threshold: 0.01 },
    );

    observer.observe(el);
    return () => {
      clearTimer();
      observer.disconnect();
    };
  }, [eager, noObserver, rootMargin, settleMs, targetRef, visible]);

  return eager || noObserver || visible;
}

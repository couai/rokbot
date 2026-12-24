import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearMemoryMediaCacheForTest,
  getCachedMediaDims,
  getMemoryMediaUrl,
  readCachedMediaBlobUrl,
  setCachedMediaDims,
  setMemoryMediaUrl,
  writeCachedMediaBlob,
} from '../src/lib/media-cache';
import { useViewportMediaVisible } from '../src/lib/viewport-lazy';

describe('r65 web-ui persistent media cache', () => {
  beforeEach(() => {
    clearMemoryMediaCacheForTest();
    if (typeof localStorage !== 'undefined') localStorage.clear();
  });

  it('stores and retrieves in-memory URLs and image dimensions', () => {
    setMemoryMediaUrl('img:a:1', 'blob:http://localhost/1');
    expect(getMemoryMediaUrl('img:a:1')).toBe('blob:http://localhost/1');
    setCachedMediaDims('a:1', 1200, 800);
    expect(getCachedMediaDims('a:1')).toEqual({ w: 1200, h: 800 });
  });

  it('reads and writes blobs via Cache API when available', async () => {
    const store = new Map<string, Response>();
    const fakeCache = {
      match: vi.fn(async (key: string) => store.get(key)?.clone() ?? undefined),
      put: vi.fn(async (key: string, resp: Response) => {
        store.set(key, resp);
      }),
    };
    const origCaches = (globalThis as { caches?: unknown }).caches;
    const origCreateObjectURL = URL.createObjectURL;
    (globalThis as { caches?: unknown }).caches = {
      open: vi.fn(async () => fakeCache),
    };
    URL.createObjectURL = vi.fn(() => 'blob:mock/cached-1');

    try {
      const blob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'image/jpeg' });
      await writeCachedMediaBlob('poster:a1:clip.mp4', blob, 'image/jpeg');
      clearMemoryMediaCacheForTest();
      const hit = await readCachedMediaBlobUrl('poster:a1:clip.mp4');
      expect(hit).toBe('blob:mock/cached-1');
    } finally {
      (globalThis as { caches?: unknown }).caches = origCaches;
      URL.createObjectURL = origCreateObjectURL;
    }
  });
});

describe('useViewportMediaVisible', () => {
  it('stays false off-screen, cancels on fast scroll, flips true after settleMs, and respects eager', () => {
    vi.useFakeTimers();
    const origIO = (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver;
    let callback: ((entries: Array<{ isIntersecting: boolean }>) => void) | null = null;
    const disconnect = vi.fn();
    const observe = vi.fn();

    class MockIntersectionObserver {
      constructor(cb: (entries: Array<{ isIntersecting: boolean }>) => void) {
        callback = cb;
      }
      observe = observe;
      disconnect = disconnect;
      unobserve = vi.fn();
    }

    (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = MockIntersectionObserver;
    try {
      const el = document.createElement('div');
      const ref = { current: el };

      const eagerHook = renderHook(() => useViewportMediaVisible(ref, true, { settleMs: 70 }));
      expect(eagerHook.result.current).toBe(true);
      eagerHook.unmount();

      const { result } = renderHook(() => useViewportMediaVisible(ref, false, { settleMs: 70 }));
      expect(result.current).toBe(false);
      expect(observe).toHaveBeenCalledWith(el);

      // Fast scroll past before settleMs elapses
      act(() => {
        callback?.([{ isIntersecting: true }]);
        vi.advanceTimersByTime(40);
        callback?.([{ isIntersecting: false }]);
        vi.advanceTimersByTime(100);
      });
      expect(result.current).toBe(false);

      // Remain visible past settleMs -> latches true and disconnects
      act(() => {
        callback?.([{ isIntersecting: true }]);
        vi.advanceTimersByTime(70);
      });
      expect(result.current).toBe(true);
      expect(disconnect).toHaveBeenCalled();
    } finally {
      (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = origIO;
      vi.useRealTimers();
    }
  });
});

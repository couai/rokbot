import type React from 'react';
import { useCallback, useEffect, useRef } from 'react';
import { bi, type Lang } from '@/lib/i18n';
import { api } from '@/transport';

type ToastFn = (msg: string, tone?: 'info' | 'success' | 'warning' | 'danger') => void;

export async function copyImageSrcToClipboard(
  src: string,
  lang: Lang,
  pushToast: ToastFn,
): Promise<void> {
  try {
    const resp = await fetch(src, { credentials: 'include' });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const rawBlob = await resp.blob();
    let blob = rawBlob;
    if (rawBlob.type !== 'image/png' && typeof createImageBitmap === 'function') {
      try {
        const bmp = await createImageBitmap(rawBlob);
        const c = document.createElement('canvas');
        c.width = bmp.width;
        c.height = bmp.height;
        const ctx = c.getContext('2d');
        if (ctx) {
          ctx.drawImage(bmp, 0, 0);
          bmp.close?.();
          const png = await new Promise<Blob | null>((r) => c.toBlob(r, 'image/png'));
          if (png) blob = png;
        }
      } catch {
        // keep rawBlob
      }
    }
    if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      pushToast(bi('已复制图片', 'Image copied', lang), 'success');
    } else {
      pushToast(
        bi(
          '当前环境不支持复制图片，请使用 HTTPS 或 localhost 访问',
          'Image copy requires HTTPS or localhost',
          lang,
        ),
        'warning',
      );
    }
  } catch {
    pushToast(bi('复制图片失败', 'Copy image failed', lang), 'warning');
  }
}

export async function downloadMediaFromUrl(
  src: string,
  name: string,
  mimeType: string | undefined,
  lang: Lang,
  pushToast: ToastFn,
): Promise<void> {
  try {
    if (!src) throw new Error('Missing URL');
    const dlUrl = src.includes('/local/attachments/stream') && !src.includes('download=1')
      ? `${src}${src.includes('?') ? '&' : '?'}download=1`
      : src;
    const resp = await fetch(dlUrl, { credentials: 'include' });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const bytes = new Uint8Array(await resp.arrayBuffer());
    const ct = resp.headers.get('content-type') || mimeType;
    await api.transport.saveFile(name, bytes, ct);
  } catch {
    if (src && typeof window !== 'undefined') {
      window.open(src, '_blank', 'noopener');
    } else {
      pushToast(bi('下载失败', 'Download failed', lang), 'danger');
    }
  }
}

let lastTouchLongPressOpenedAt = 0;

export function markTouchLongPressOpened(): void {
  lastTouchLongPressOpenedAt = Date.now();
}

export function wasRecentTouchLongPress(windowMs = 650): boolean {
  return lastTouchLongPressOpenedAt > 0 && Date.now() - lastTouchLongPressOpenedAt <= windowMs;
}

export interface MediaTouchLongPressHandlers {
  onPointerDown: (e: React.PointerEvent) => void;
  onPointerMove: (e: React.PointerEvent) => void;
  onPointerUp: () => void;
  onPointerCancel: () => void;
  consumeSuppressedClick: () => boolean;
}

export function useMediaTouchLongPress(
  onTrigger: (x: number, y: number) => void,
  delayMs = 360,
): MediaTouchLongPressHandlers {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearClickTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const originRef = useRef<{ x: number; y: number } | null>(null);
  const suppressedClickRef = useRef(false);
  const onTriggerRef = useRef(onTrigger);
  onTriggerRef.current = onTrigger;

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    originRef.current = null;
  }, []);

  useEffect(
    () => () => {
      clearTimer();
      if (clearClickTimerRef.current !== null) {
        clearTimeout(clearClickTimerRef.current);
        clearClickTimerRef.current = null;
      }
    },
    [clearTimer],
  );

  const onPointerDown = useCallback(
    (e: React.PointerEvent) => {
      if (e.pointerType !== 'touch' || e.button !== 0) return;
      clearTimer();
      const x = e.clientX;
      const y = e.clientY;
      originRef.current = { x, y };
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        originRef.current = null;
        suppressedClickRef.current = true;
        if (clearClickTimerRef.current !== null) {
          clearTimeout(clearClickTimerRef.current);
        }
        clearClickTimerRef.current = setTimeout(() => {
          suppressedClickRef.current = false;
          clearClickTimerRef.current = null;
        }, 600);
        markTouchLongPressOpened();
        onTriggerRef.current(x, y);
      }, delayMs);
    },
    [clearTimer, delayMs],
  );

  const onPointerMove = useCallback(
    (e: React.PointerEvent) => {
      const origin = originRef.current;
      if (!origin || e.pointerType !== 'touch') return;
      if (Math.hypot(e.clientX - origin.x, e.clientY - origin.y) > 10) {
        clearTimer();
      }
    },
    [clearTimer],
  );

  const onPointerUp = useCallback(() => {
    clearTimer();
  }, [clearTimer]);

  const onPointerCancel = useCallback(() => {
    clearTimer();
  }, [clearTimer]);

  const consumeSuppressedClick = useCallback(() => {
    if (!suppressedClickRef.current) return false;
    suppressedClickRef.current = false;
    if (clearClickTimerRef.current !== null) {
      clearTimeout(clearClickTimerRef.current);
      clearClickTimerRef.current = null;
    }
    return true;
  }, []);

  return {
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel,
    consumeSuppressedClick,
  };
}

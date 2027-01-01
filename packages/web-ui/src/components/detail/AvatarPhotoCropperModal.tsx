import React, { useEffect, useRef, useState } from 'react';
import { Loader2, RotateCcw, ZoomIn, ZoomOut } from 'lucide-react';
import { bi } from '@/lib/i18n';
import { Modal } from '@/components/common/Modal';

export interface CropPoint {
  x: number;
  y: number;
}

export interface CropBoundsParams {
  viewportSize: number;
  imageWidth: number;
  imageHeight: number;
  zoom: number;
}

export function clampZoom(zoom: number, min = 1, max = 4): number {
  if (!Number.isFinite(zoom)) return min;
  const clamped = Math.max(min, Math.min(max, zoom));
  return Math.round(clamped * 1000) / 1000;
}

export function clampCropOffset(
  offset: CropPoint,
  { viewportSize, imageWidth, imageHeight, zoom }: CropBoundsParams,
): CropPoint {
  const vw = Math.max(1, viewportSize);
  const iw = Math.max(1, imageWidth);
  const ih = Math.max(1, imageHeight);
  const z = clampZoom(zoom);
  const baseScale = Math.max(vw / iw, vw / ih);
  const drawW = iw * baseScale * z;
  const drawH = ih * baseScale * z;
  const maxX = Math.max(0, (drawW - vw) / 2);
  const maxY = Math.max(0, (drawH - vw) / 2);
  return {
    x: Math.max(-maxX, Math.min(maxX, Number.isFinite(offset.x) ? offset.x : 0)),
    y: Math.max(-maxY, Math.min(maxY, Number.isFinite(offset.y) ? offset.y : 0)),
  };
}

export function computeFocalZoomOffset(params: {
  currentOffset: CropPoint;
  currentZoom: number;
  nextZoom: number;
  /** Focal point relative to viewport center in px. */
  focalPoint: CropPoint;
  viewportSize: number;
  imageWidth: number;
  imageHeight: number;
}): CropPoint {
  const z1 = clampZoom(params.currentZoom);
  const z2 = clampZoom(params.nextZoom);
  if (z2 <= 1.001) {
    return clampCropOffset(
      { x: 0, y: 0 },
      {
        viewportSize: params.viewportSize,
        imageWidth: params.imageWidth,
        imageHeight: params.imageHeight,
        zoom: z2,
      },
    );
  }
  const ratio = z2 / z1;
  const nextRaw: CropPoint = {
    x: params.focalPoint.x - (params.focalPoint.x - params.currentOffset.x) * ratio,
    y: params.focalPoint.y - (params.focalPoint.y - params.currentOffset.y) * ratio,
  };
  return clampCropOffset(nextRaw, {
    viewportSize: params.viewportSize,
    imageWidth: params.imageWidth,
    imageHeight: params.imageHeight,
    zoom: z2,
  });
}

export function computeSourceCropRect(params: {
  offset: CropPoint;
  zoom: number;
  viewportSize: number;
  imageWidth: number;
  imageHeight: number;
}): { sx: number; sy: number; sw: number; sh: number } {
  const vw = Math.max(1, params.viewportSize);
  const iw = Math.max(1, params.imageWidth);
  const ih = Math.max(1, params.imageHeight);
  const z = clampZoom(params.zoom);
  const baseScale = Math.max(vw / iw, vw / ih);
  const totalScale = baseScale * z;
  const drawW = iw * totalScale;
  const drawH = ih * totalScale;
  const clamped = clampCropOffset(params.offset, {
    viewportSize: vw,
    imageWidth: iw,
    imageHeight: ih,
    zoom: z,
  });

  const sw = Math.min(iw, vw / totalScale);
  const sh = Math.min(ih, vw / totalScale);
  const dx = (drawW - vw) / 2 - clamped.x;
  const dy = (drawH - vw) / 2 - clamped.y;
  const sx = Math.max(0, Math.min(iw - sw, dx / totalScale));
  const sy = Math.max(0, Math.min(ih - sh, dy / totalScale));
  return { sx, sy, sw, sh };
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

const VIEWPORT_PX = 260;

export const AvatarPhotoCropperModal: React.FC<{
  open: boolean;
  file: File | null;
  initialSrc?: string | null;
  lang: import('@/lib/i18n').Lang;
  saving?: boolean;
  onClose: () => void;
  onSave: (pngBase64: string) => Promise<void> | void;
}> = ({ open, file, initialSrc = null, lang, saving = false, onClose, onSave }) => {
  const [src, setSrc] = useState<string>('');
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number }>({ w: 256, h: 256 });
  const [zoom, setZoom] = useState<number>(1);
  const [offset, setOffset] = useState<CropPoint>({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const stageRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const dragOriginRef = useRef<{ pointerId: number; x: number; y: number; startOffset: CropPoint } | null>(null);
  const pinchRef = useRef<{ dist: number; startZoom: number; focal: CropPoint } | null>(null);
  const remoteBlobUrlRef = useRef<string | null>(null);
  const remoteFetchAttemptedRef = useRef(false);
  const remoteFetchAbortRef = useRef<AbortController | null>(null);
  const srcLifecycleEpochRef = useRef(0);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!open) {
      srcLifecycleEpochRef.current += 1;
      remoteFetchAbortRef.current?.abort();
      remoteFetchAbortRef.current = null;
      if (remoteBlobUrlRef.current && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(remoteBlobUrlRef.current);
        remoteBlobUrlRef.current = null;
      }
      return;
    }

    srcLifecycleEpochRef.current += 1;
    remoteFetchAbortRef.current?.abort();
    remoteFetchAbortRef.current = null;

    setZoom(1);
    setOffset({ x: 0, y: 0 });
    setNaturalSize({ w: 256, h: 256 });
    setSaveError(null);
    remoteFetchAttemptedRef.current = false;
    if (remoteBlobUrlRef.current && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(remoteBlobUrlRef.current);
      remoteBlobUrlRef.current = null;
    }

    let cancelled = false;
    let fileObjUrl: string | null = null;

    if (initialSrc) {
      setSrc(initialSrc);
    } else if (!file) {
      setSrc('');
    } else if (typeof URL.createObjectURL === 'function') {
      fileObjUrl = URL.createObjectURL(file);
      setSrc(fileObjUrl);
    } else {
      void readFileAsDataUrl(file).then((url) => {
        if (!cancelled) setSrc(url);
      });
    }

    return () => {
      cancelled = true;
      srcLifecycleEpochRef.current += 1;
      remoteFetchAbortRef.current?.abort();
      remoteFetchAbortRef.current = null;
      if (fileObjUrl && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(fileObjUrl);
      }
      if (remoteBlobUrlRef.current && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(remoteBlobUrlRef.current);
        remoteBlobUrlRef.current = null;
      }
    };
  }, [file, initialSrc, open]);

  const applyZoomWithFocus = (nextRaw: number, focalPoint: CropPoint = { x: 0, y: 0 }) => {
    const nextZoom = clampZoom(nextRaw);
    const snapped = Math.abs(nextZoom - 1) < 0.04 ? 1 : nextZoom;
    setOffset((prevOffset) =>
      computeFocalZoomOffset({
        currentOffset: prevOffset,
        currentZoom: zoom,
        nextZoom: snapped,
        focalPoint,
        viewportSize: VIEWPORT_PX,
        imageWidth: naturalSize.w,
        imageHeight: naturalSize.h,
      }),
    );
    setZoom(snapped);
  };

  const getFocalFromClient = (clientX: number, clientY: number): CropPoint => {
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0 || rect.height === 0) return { x: 0, y: 0 };
    return {
      x: clientX - rect.left - rect.width / 2,
      y: clientY - rect.top - rect.height / 2,
    };
  };

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.12 : 0.89;
    applyZoomWithFocus(zoom * factor, getFocalFromClient(e.clientX, e.clientY));
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (zoom > 1.05) {
      applyZoomWithFocus(1, { x: 0, y: 0 });
    } else {
      applyZoomWithFocus(2, getFocalFromClient(e.clientX, e.clientY));
    }
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== undefined && e.button !== 0 && e.pointerType === 'mouse') return;
    dragOriginRef.current = {
      pointerId: e.pointerId ?? 1,
      x: e.clientX,
      y: e.clientY,
      startOffset: offset,
    };
    setDragging(true);
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId ?? 1);
    } catch {
      // ignore in jsdom
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const origin = dragOriginRef.current;
    if (!origin || origin.pointerId !== (e.pointerId ?? 1)) return;
    const dx = e.clientX - origin.x;
    const dy = e.clientY - origin.y;
    setOffset(
      clampCropOffset(
        { x: origin.startOffset.x + dx, y: origin.startOffset.y + dy },
        {
          viewportSize: VIEWPORT_PX,
          imageWidth: naturalSize.w,
          imageHeight: naturalSize.h,
          zoom,
        },
      ),
    );
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragOriginRef.current?.pointerId === (e.pointerId ?? 1)) {
      dragOriginRef.current = null;
      setDragging(false);
    }
  };

  const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (e.touches.length === 2) {
      const t0 = e.touches[0]!;
      const t1 = e.touches[1]!;
      const dist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
      const mid = getFocalFromClient((t0.clientX + t1.clientX) / 2, (t0.clientY + t1.clientY) / 2);
      pinchRef.current = { dist: Math.max(1, dist), startZoom: zoom, focal: mid };
      dragOriginRef.current = null;
    }
  };

  const handleTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    if (e.touches.length === 2 && pinchRef.current) {
      const t0 = e.touches[0]!;
      const t1 = e.touches[1]!;
      const dist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
      const nextZoom = pinchRef.current.startZoom * (dist / pinchRef.current.dist);
      applyZoomWithFocus(nextZoom, pinchRef.current.focal);
    }
  };

  const handleTouchEnd = () => {
    pinchRef.current = null;
  };

  const isRemoteHttpSrc = /^https?:\/\//i.test(src);

  const cropSourceToPngBase64 = (
    source: CanvasImageSource,
    iw: number,
    ih: number,
    targetSize: number,
  ): string | null => {
    if (typeof document === 'undefined') return null;
    const canvas = document.createElement('canvas');
    canvas.width = targetSize;
    canvas.height = targetSize;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    const { sx, sy, sw, sh } = computeSourceCropRect({
      offset,
      zoom,
      viewportSize: VIEWPORT_PX,
      imageWidth: iw,
      imageHeight: ih,
    });
    ctx.drawImage(source, sx, sy, sw, sh, 0, 0, targetSize, targetSize);
    const dataUrl = canvas.toDataURL('image/png');
    const comma = dataUrl.indexOf(',');
    const b64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
    return b64 || null;
  };

  const handleConfirmSave = async () => {
    const targetSize = 256;
    setSaveError(null);
    let canvasExportError: unknown = null;
    try {
      const img = imgRef.current;
      if (typeof document !== 'undefined' && img && (img.naturalWidth || img.width)) {
        const iw = img.naturalWidth || img.width || naturalSize.w;
        const ih = img.naturalHeight || img.height || naturalSize.h;
        const b64 = cropSourceToPngBase64(img, iw, ih, targetSize);
        if (b64) {
          await onSave(b64);
          return;
        }
      }
    } catch (err) {
      canvasExportError = err;
    }

    if (isRemoteHttpSrc && typeof fetch === 'function') {
      try {
        const resp = await fetch(src);
        if (!resp.ok) {
          throw new Error(`HTTP ${resp.status}`);
        }
        const blob = await resp.blob();
        if (typeof createImageBitmap === 'function') {
          const bmp = await createImageBitmap(blob);
          try {
            const b64 = cropSourceToPngBase64(
              bmp,
              bmp.width || naturalSize.w,
              bmp.height || naturalSize.h,
              targetSize,
            );
            if (b64) {
              await onSave(b64);
              return;
            }
          } finally {
            bmp.close?.();
          }
        } else if (typeof URL.createObjectURL === 'function' && typeof Image !== 'undefined') {
          const blobUrl = URL.createObjectURL(blob);
          try {
            const loadedImg = await new Promise<HTMLImageElement>((resolve, reject) => {
              const el = new Image();
              el.onload = () => resolve(el);
              el.onerror = () => reject(new Error('Image decode failed'));
              el.src = blobUrl;
            });
            const b64 = cropSourceToPngBase64(
              loadedImg,
              loadedImg.naturalWidth || naturalSize.w,
              loadedImg.naturalHeight || naturalSize.h,
              targetSize,
            );
            if (b64) {
              await onSave(b64);
              return;
            }
          } finally {
            URL.revokeObjectURL(blobUrl);
          }
        }
      } catch (err) {
        canvasExportError = err;
      }
    }

    if (file) {
      const dataUrl = await readFileAsDataUrl(file);
      const comma = dataUrl.indexOf(',');
      await onSave(comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl);
      return;
    }
    if (src.startsWith('data:')) {
      const comma = src.indexOf(',');
      await onSave(comma >= 0 ? src.slice(comma + 1) : src);
      return;
    }

    const reason =
      canvasExportError instanceof Error && canvasExportError.message
        ? canvasExportError.message
        : '';
    setSaveError(
      bi(
        `无法裁切并保存该图片${reason ? `（${reason}）` : ''}，请尝试下载后从本地上传`,
        `Unable to crop and save image${reason ? ` (${reason})` : ''}. Please upload a local file instead.`,
        lang,
      ),
    );
  };

  const baseScale = Math.max(VIEWPORT_PX / Math.max(1, naturalSize.w), VIEWPORT_PX / Math.max(1, naturalSize.h));
  const drawW = naturalSize.w * baseScale * zoom;
  const drawH = naturalSize.h * baseScale * zoom;
  const zoomPct = Math.round(zoom * 100);

  return (
    <Modal
      open={open}
      onClose={onClose}
      closeDisabled={saving}
      title={bi('裁切圆形头像', 'Crop Photo Avatar', lang)}
      maxWidthClass="max-w-sm"
      testId="avatar-cropper-modal"
    >
      <div className="p-4 space-y-4">
        <div className="flex flex-col items-center gap-2.5">
          <div
            ref={stageRef}
            data-testid="avatar-cropper-stage"
            onWheel={handleWheel}
            onDoubleClick={handleDoubleClick}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
            onTouchStart={handleTouchStart}
            onTouchMove={handleTouchMove}
            onTouchEnd={handleTouchEnd}
            style={{ width: VIEWPORT_PX, height: VIEWPORT_PX }}
            className={`relative overflow-hidden rounded-[18px] bg-black/90 select-none touch-none ${
              dragging ? 'cursor-grabbing' : 'cursor-grab'
            }`}
          >
            {src && (
              <img
                ref={imgRef}
                data-testid="avatar-cropper-image"
                src={src}
                crossOrigin={isRemoteHttpSrc ? 'anonymous' : undefined}
                alt="Crop preview"
                draggable={false}
                onLoad={(e) => {
                  const nw = e.currentTarget.naturalWidth || 256;
                  const nh = e.currentTarget.naturalHeight || 256;
                  setNaturalSize({ w: nw, h: nh });
                  setSaveError(null);
                }}
                onError={() => {
                  if (
                    isRemoteHttpSrc &&
                    !remoteFetchAttemptedRef.current &&
                    typeof fetch === 'function' &&
                    typeof URL.createObjectURL === 'function'
                  ) {
                    remoteFetchAttemptedRef.current = true;
                    remoteFetchAbortRef.current?.abort();
                    const controller = typeof AbortController === 'function' ? new AbortController() : null;
                    remoteFetchAbortRef.current = controller;
                    const epoch = srcLifecycleEpochRef.current;

                    void fetch(src, controller ? { signal: controller.signal } : undefined)
                      .then((resp) => {
                        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
                        return resp.blob();
                      })
                      .then((blob) => {
                        const objUrl = URL.createObjectURL(blob);
                        if (
                          !isMountedRef.current ||
                          controller?.signal.aborted ||
                          srcLifecycleEpochRef.current !== epoch
                        ) {
                          if (typeof URL.revokeObjectURL === 'function') {
                            URL.revokeObjectURL(objUrl);
                          }
                          return;
                        }
                        if (remoteBlobUrlRef.current && typeof URL.revokeObjectURL === 'function') {
                          URL.revokeObjectURL(remoteBlobUrlRef.current);
                        }
                        remoteBlobUrlRef.current = objUrl;
                        setSrc(objUrl);
                      })
                      .catch((err: unknown) => {
                        if (
                          !isMountedRef.current ||
                          controller?.signal.aborted ||
                          srcLifecycleEpochRef.current !== epoch ||
                          (err instanceof DOMException && err.name === 'AbortError')
                        ) {
                          return;
                        }
                        setSaveError(
                          bi(
                            '无法加载该远程图片（跨域或网络受限）',
                            'Unable to load remote image due to cross-origin or network error',
                            lang,
                          ),
                        );
                      });
                  }
                }}
                style={{
                  width: drawW,
                  height: drawH,
                  maxWidth: 'none',
                  maxHeight: 'none',
                  left: '50%',
                  top: '50%',
                  transform: `translate(calc(-50% + ${offset.x}px), calc(-50% + ${offset.y}px))`,
                }}
                className="absolute pointer-events-none select-none"
              />
            )}

            {/* Circular vignette mask */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 flex items-center justify-center"
            >
              <div
                style={{
                  width: VIEWPORT_PX - 12,
                  height: VIEWPORT_PX - 12,
                  boxShadow: '0 0 0 9999px rgba(0, 0, 0, 0.55)',
                }}
                className="rounded-full border-2 border-white/85"
              />
            </div>

            <span
              data-testid="avatar-cropper-zoom-readout"
              className="pointer-events-none absolute bottom-2 right-2 px-2 py-0.5 rounded-full bg-black/70 text-white text-[11px] font-mono tabular-nums"
            >
              {zoomPct}%
            </span>
          </div>

          <p className="text-[11.5px] text-[var(--rok-text-muted)] text-center m-0">
            {bi(
              '拖动调整位置 · 滚轮/双指缩放 · 双击切换 1x / 2x',
              'Drag to pan · Scroll or pinch to zoom · Double-click 1x / 2x',
              lang,
            )}
          </p>
        </div>

        <div className="flex items-center gap-2.5">
          <button
            type="button"
            data-testid="avatar-cropper-zoom-out"
            onClick={() => applyZoomWithFocus(zoom - 0.25)}
            aria-label={bi('缩小', 'Zoom out', lang)}
            className="w-7 h-7 rounded-full bg-[var(--rok-bg-surface-2)] flex items-center justify-center cursor-pointer"
          >
            <ZoomOut className="w-3.5 h-3.5" />
          </button>
          <input
            type="range"
            data-testid="avatar-cropper-zoom-slider"
            min={1}
            max={4}
            step={0.05}
            value={zoom}
            aria-label={bi('缩放比例', 'Zoom', lang)}
            onChange={(e) => applyZoomWithFocus(Number(e.target.value))}
            className="flex-1 accent-[var(--rok-blue-accent)]"
          />
          <button
            type="button"
            data-testid="avatar-cropper-zoom-in"
            onClick={() => applyZoomWithFocus(zoom + 0.25)}
            aria-label={bi('放大', 'Zoom in', lang)}
            className="w-7 h-7 rounded-full bg-[var(--rok-bg-surface-2)] flex items-center justify-center cursor-pointer"
          >
            <ZoomIn className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            data-testid="avatar-cropper-reset-btn"
            onClick={() => {
              setZoom(1);
              setOffset({ x: 0, y: 0 });
            }}
            aria-label={bi('重置', 'Reset', lang)}
            className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[11px] font-medium flex items-center gap-1 cursor-pointer"
          >
            <RotateCcw className="w-3 h-3" />
            <span>100%</span>
          </button>
        </div>

        {saveError && (
          <div
            data-testid="avatar-cropper-error"
            role="alert"
            className="px-3 py-2 rounded-[10px] bg-[var(--rok-danger)]/12 border border-[var(--rok-danger)]/35 text-[11.5px] text-[var(--rok-danger)]"
          >
            {saveError}
          </div>
        )}

        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            data-testid="avatar-cropper-cancel-btn"
            disabled={saving}
            onClick={onClose}
            className="h-9 px-4 rounded-full bg-[var(--rok-bg-surface-2)] text-xs font-semibold cursor-pointer disabled:opacity-50"
          >
            {bi('取消', 'Cancel', lang)}
          </button>
          <button
            type="button"
            data-testid="avatar-cropper-save-btn"
            disabled={saving || !src}
            onClick={() => void handleConfirmSave()}
            className="h-9 px-5 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
          >
            {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            <span>{saving ? bi('保存中…', 'Saving…', lang) : bi('保存头像', 'Save', lang)}</span>
          </button>
        </div>
      </div>
    </Modal>
  );
};

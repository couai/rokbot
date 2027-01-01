import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { zipSync } from 'fflate';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  FolderDown,
  Forward,
  Loader2,
  Maximize2,
  Minimize2,
  Pause,
  PictureInPicture2,
  Play,
  Repeat,
  RotateCcw,
  Send,
  SlidersHorizontal,
  Volume2,
  VolumeX,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { copyTextToClipboard } from '@/lib/clipboard';
import { bi } from '@/lib/i18n';
import { loadAttachmentBlobUrlViaChunks } from '@/lib/legacy-media-fallback';
import { useChatStore, generateNonce } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore, type LightboxImageItem } from '@/stores/ui-store';
import { api } from '@/transport';
import { getDesktopBridge, isMacDesktopFrameless, isWindowsDesktopOverlay } from '@/transport/desktop-bridge';
import { MediaContextMenu, type MediaContextMenuItem } from './MediaContextMenu';

const MIN_SCALE = 1;
const MAX_SCALE = 5;
const CLICK_ZOOM_FACTOR = 2.5;
const KEY_ZOOM_STEP = 1.4;
const KEY_PAN_STEP = 40;
const WHEEL_ZOOM_SENSITIVITY = 0.0015;
const DRAG_SLOP_PX = 4;
const SWIPE_COMMIT_PX = 60;
const SWIPE_COMMIT_VEL = 0.35;
const DISMISS_COMMIT_PX = 96;
const ANIM_EASE = 'transform 220ms cubic-bezier(0.22, 1, 0.36, 1)';
const MAX_RESOLVED_IMAGE_CACHE = 12;
const EMPTY_LIGHTBOX_AGENTS: import('@rokbot/protocol').AgentSummary[] = [];

function inferImageMime(filename: string, src?: string, headerMime?: string | null): string {
  if (src?.startsWith('data:')) {
    const m = /^data:([^;,]+)/i.exec(src);
    if (m?.[1]) return m[1];
  }
  if (headerMime && headerMime !== 'application/octet-stream') {
    return headerMime.split(';')[0]!.trim();
  }
  const ext = filename.split('.').pop()?.toLowerCase() ?? '';
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (ext === 'webp') return 'image/webp';
  if (ext === 'gif') return 'image/gif';
  if (ext === 'svg') return 'image/svg+xml';
  if (ext === 'heic') return 'image/heic';
  return 'image/png';
}

function decodeDataUrlBytes(dataUrl: string): Uint8Array {
  const comma = dataUrl.indexOf(',');
  const b64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export async function convertImageBlobToPng(blob: Blob): Promise<Blob> {
  if (blob.type === 'image/png') return blob;
  if (typeof document === 'undefined' || typeof createImageBitmap !== 'function') return blob;
  try {
    const bmp = await createImageBitmap(blob);
    const canvas = document.createElement('canvas');
    canvas.width = bmp.width;
    canvas.height = bmp.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return blob;
    ctx.drawImage(bmp, 0, 0);
    bmp.close?.();
    const pngBlob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    return pngBlob ?? blob;
  } catch {
    return blob;
  }
}

export function dedupeBatchFilename(name: string, used: Set<string>, index: number): string {
  const cleaned = (name || '')
    .replace(/\\/g, '/')
    .split('/')
    .pop()
    ?.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .trim();
  const base = cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : `image-${index + 1}.png`;
  const dotIdx = base.lastIndexOf('.');
  const stem = dotIdx > 0 ? base.slice(0, dotIdx) : base;
  const ext = dotIdx > 0 ? base.slice(dotIdx) : '';
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate.toLowerCase())) {
    candidate = `${stem}-${suffix}${ext}`;
    suffix += 1;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

export async function resolveImageItemBytes(
  img: { src: string; name: string; path?: string; agentId?: string },
  index: number,
): Promise<{ bytes: Uint8Array; filename: string; mimeType: string }> {
  let src = img.src;
  const isStreamSrc = src.startsWith('rokbot-host://') || src.includes('/local/attachments/stream');
  if (isStreamSrc) {
    // Strip thumbnail width param when saving/exporting full-resolution bytes.
    try {
      const u = new URL(src);
      u.searchParams.delete('w');
      u.searchParams.delete('q');
      src = u.toString();
    } catch {
      // keep raw src
    }
  } else if (!src.startsWith('data:') && img.path) {
    try {
      const res = await api.readAttachmentImage(img.path, img.agentId);
      src = res.dataUrl;
    } catch {
      // fallback to fetching url
    }
  }
  let bytes: Uint8Array;
  let headerMime: string | null = null;
  if (src.startsWith('data:')) {
    bytes = decodeDataUrlBytes(src);
  } else {
    const resp = await fetch(src, { credentials: 'include' });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    headerMime = resp.headers?.get?.('content-type') ?? null;
    bytes = new Uint8Array(await resp.arrayBuffer());
  }
  const filename = img.name || `image-${index + 1}.png`;
  const mimeType = inferImageMime(filename, src, headerMime);
  return { bytes, filename, mimeType };
}

export async function downloadImagesDirectly(
  images: Array<{ src: string; name: string; path?: string; agentId?: string }>,
  onProgress?: (done: number, total: number) => void,
): Promise<{ count: number; dirPath?: string } | null> {
  if (images.length === 0) return { count: 0 };
  const used = new Set<string>();
  const resolved: Array<{ defaultName: string; data: Uint8Array; mimeType: string }> = [];
  for (let i = 0; i < images.length; i += 1) {
    const { bytes, filename, mimeType } = await resolveImageItemBytes(images[i]!, i);
    resolved.push({
      defaultName: dedupeBatchFilename(filename, used, i),
      data: bytes,
      mimeType,
    });
    onProgress?.(i + 1, images.length);
  }

  if (typeof api.transport.saveFiles === 'function') {
    return api.transport.saveFiles(resolved);
  }
  let count = 0;
  for (const item of resolved) {
    const saved = await api.transport.saveFile(item.defaultName, item.data, item.mimeType);
    if (saved) count += 1;
  }
  return count > 0 ? { count } : null;
}

export async function downloadImagesAsZip(
  images: Array<{ src: string; name: string; path?: string; agentId?: string }>,
  zipFilename = 'rokbot-images.zip',
): Promise<void> {
  const entries: Record<string, Uint8Array> = {};
  const used = new Set<string>();
  for (let i = 0; i < images.length; i += 1) {
    const { bytes, filename } = await resolveImageItemBytes(images[i]!, i);
    const uniqueName = dedupeBatchFilename(filename, used, i);
    entries[uniqueName] = bytes;
  }

  const zipped = zipSync(entries);
  await api.transport.saveFile(zipFilename, zipped, 'application/zip');
}

export function clampLightboxPan(
  panX: number,
  panY: number,
  scale: number,
  frameW: number,
  frameH: number,
  viewportW: number,
  viewportH: number,
): { x: number; y: number } {
  if (scale <= 1) return { x: 0, y: 0 };
  const maxX = Math.max(0, (frameW * scale - viewportW) / 2);
  const maxY = Math.max(0, (frameH * scale - viewportH) / 2);
  return {
    x: Math.max(-maxX, Math.min(maxX, panX)) || 0,
    y: Math.max(-maxY, Math.min(maxY, panY)) || 0,
  };
}

/**
 * Interactive drag bounds for LightboxModal:
 * - When the scaled image exceeds the viewport, pans edge-to-edge without exposing gaps.
 * - When the scaled image fits inside the viewport (e.g. a QR code or 100% view),
 *   allows dragging it freely inside the viewport without going off-screen.
 */
export function clampLightboxInteractivePan(
  panX: number,
  panY: number,
  scale: number,
  frameW: number,
  frameH: number,
  viewportW: number,
  viewportH: number,
): { x: number; y: number } {
  if (
    !Number.isFinite(panX) ||
    !Number.isFinite(panY) ||
    !Number.isFinite(scale) ||
    !Number.isFinite(frameW) ||
    !Number.isFinite(frameH) ||
    !Number.isFinite(viewportW) ||
    !Number.isFinite(viewportH) ||
    scale <= 0 ||
    frameW <= 0 ||
    frameH <= 0 ||
    viewportW <= 0 ||
    viewportH <= 0
  ) {
    return { x: 0, y: 0 };
  }
  const scaledW = frameW * scale;
  const scaledH = frameH * scale;
  const maxX = Math.abs(scaledW - viewportW) / 2;
  const maxY = Math.abs(scaledH - viewportH) / 2;
  return {
    x: Math.max(-maxX, Math.min(maxX, panX)) || 0,
    y: Math.max(-maxY, Math.min(maxY, panY)) || 0,
  };
}

function clampVal(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function computeMinimapRect(params: {
  frameW: number;
  frameH: number;
  viewportW: number;
  viewportH: number;
  scale: number;
  panX: number;
  panY: number;
}): { leftPct: number; topPct: number; widthPct: number; heightPct: number } | null {
  const { frameW, frameH, viewportW, viewportH, scale, panX, panY } = params;
  if (scale <= 1 || frameW <= 0 || frameH <= 0 || viewportW <= 0 || viewportH <= 0) {
    return null;
  }
  const scaledW = frameW * scale;
  const scaledH = frameH * scale;
  if (scaledW <= viewportW + 1 && scaledH <= viewportH + 1) return null;

  const leftEdge = viewportW / 2 + panX - scaledW / 2;
  const topEdge = viewportH / 2 + panY - scaledH / 2;

  const visX0 = clampVal((0 - leftEdge) / scaledW, 0, 1);
  const visX1 = clampVal((viewportW - leftEdge) / scaledW, 0, 1);
  const visY0 = clampVal((0 - topEdge) / scaledH, 0, 1);
  const visY1 = clampVal((viewportH - topEdge) / scaledH, 0, 1);

  if (visX1 <= visX0 || visY1 <= visY0) return null;

  const minSide = 0.16;
  let w = visX1 - visX0;
  let h = visY1 - visY0;
  let x0 = visX0;
  let y0 = visY0;
  if (w < minSide) {
    const cx = (visX0 + visX1) / 2;
    w = minSide;
    x0 = clampVal(cx - w / 2, 0, 1 - w);
  }
  if (h < minSide) {
    const cy = (visY0 + visY1) / 2;
    h = minSide;
    y0 = clampVal(cy - h / 2, 0, 1 - h);
  }

  return {
    leftPct: x0 * 100,
    topPct: y0 * 100,
    widthPct: w * 100,
    heightPct: h * 100,
  };
}

export const LightboxModal: React.FC = () => {
  const lightbox = useUiStore((s) => s.lightbox);
  const closeLightbox = useUiStore((s) => s.closeLightbox);
  const pushToast = useUiStore((s) => s.pushToast);
  const selectedAgentId = useRosterStore((s) => s.selectedAgentId);
  const lang = useSessionStore((s) => s.lang);

  const [index, setIndex] = useState(() => lightbox?.index ?? 0);
  const [scale, setScale] = useState(MIN_SCALE);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [animatedTransform, setAnimatedTransform] = useState(false);
  const [gestureActive, setGestureActive] = useState(false);
  const [dragOffsetX, setDragOffsetX] = useState(0);
  const [dismissOffsetY, setDismissOffsetY] = useState(0);
  const [slideEnterOffsetX, setSlideEnterOffsetX] = useState(0);
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number } | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIndices, setSelectedIndices] = useState<Set<number>>(() => new Set());
  const [batchProgress, setBatchProgress] = useState<{ done: number; total: number } | null>(null);
  const [copiedImg, setCopiedImg] = useState(false);
  const [chromeVisible, setChromeVisible] = useState(true);
  const [quickPrompt, setQuickPrompt] = useState('');
  const [sendingQuick, setSendingQuick] = useState(false);
  const [forwardOpen, setForwardOpen] = useState(false);
  const [forwardCaption, setForwardCaption] = useState('');
  const [forwarding, setForwarding] = useState(false);
  const [resolvedMap, setResolvedMap] = useState<Record<string, string>>({});
  const [videoPaused, setVideoPaused] = useState(false);
  const [videoMuted, setVideoMuted] = useState(false);
  const [videoRate, setVideoRate] = useState<number>(1);
  const [videoLoop, setVideoLoop] = useState(false);
  const [videoFillMode, setVideoFillMode] = useState<'contain' | 'wide'>('contain');
  const [videoSettingsOpen, setVideoSettingsOpen] = useState(false);
  const [mediaMenu, setMediaMenu] = useState<{ x: number; y: number } | null>(null);
  const agents = useRosterStore((s) => (lightbox ? s.agents : EMPTY_LIGHTBOX_AGENTS));
  const forwardTargets = useMemo(
    () => agents.filter((a) => !a.isHiddenFromSidebar && !a.isGroup),
    [agents],
  );
  const selectableImageIndices = useMemo(() => {
    if (!lightbox) return [] as number[];
    const list: number[] = [];
    lightbox.images.forEach((item, i) => {
      if (item.kind !== 'video') list.push(i);
    });
    return list;
  }, [lightbox]);

  const viewportRef = useRef<HTMLDivElement>(null);
  const mediaRef = useRef<HTMLImageElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const videoSettingsRef = useRef<HTMLDivElement>(null);
  const activeThumbRef = useRef<HTMLButtonElement | null>(null);
  const wheelCooldownRef = useRef(0);
  const scaleRef = useRef(MIN_SCALE);
  const panRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  scaleRef.current = scale;
  panRef.current = pan;

  const gestureRef = useRef<{
    pointerId: number | null;
    startX: number;
    startY: number;
    startTime: number;
    originPanX: number;
    originPanY: number;
    mode: 'undecided' | 'pan' | 'swipe-x' | 'dismiss-y';
    moved: boolean;
  }>({
    pointerId: null,
    startX: 0,
    startY: 0,
    startTime: 0,
    originPanX: 0,
    originPanY: 0,
    mode: 'undecided',
    moved: false,
  });
  const pinchDistRef = useRef<{ dist: number; startScale: number } | null>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
    };
  }, []);

  const resetTransform = useCallback((animate = false) => {
    setAnimatedTransform(animate);
    setScale(MIN_SCALE);
    setPan({ x: 0, y: 0 });
    setDragOffsetX(0);
    setDismissOffsetY(0);
    setGestureActive(false);
  }, []);

  useEffect(() => {
    setIndex(lightbox?.index ?? 0);
    setChromeVisible(true);
    setQuickPrompt('');
    setForwardOpen(false);
    setForwardCaption('');
    setCopiedImg(false);
    setNaturalSize(null);
    setSlideEnterOffsetX(0);
    setVideoSettingsOpen(false);
    setMediaMenu(null);
    setVideoFillMode('contain');
    setBatchProgress(null);
    if (lightbox?.selectMode) {
      setSelectMode(true);
      const imageIdxs = new Set<number>();
      lightbox.images.forEach((item, i) => {
        if (item.kind !== 'video') imageIdxs.add(i);
      });
      setSelectedIndices(imageIdxs);
    } else {
      setSelectMode(false);
      setSelectedIndices(new Set());
    }
    resetTransform(false);
  }, [lightbox, resetTransform]);

  useEffect(() => {
    setCopiedImg(false);
    setForwardOpen(false);
    setVideoSettingsOpen(false);
    setMediaMenu(null);
    setNaturalSize(null);
    resetTransform(false);
  }, [index, resetTransform]);

  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    v.playbackRate = videoRate;
    v.loop = videoLoop;
    v.muted = videoMuted;
  }, [videoRate, videoLoop, videoMuted, index, lightbox]);

  useEffect(() => {
    if (!videoSettingsOpen) return;
    const onOutside = (e: MouseEvent) => {
      if (videoSettingsRef.current && !videoSettingsRef.current.contains(e.target as Node)) {
        setVideoSettingsOpen(false);
      }
    };
    document.addEventListener('mousedown', onOutside);
    return () => document.removeEventListener('mousedown', onOutside);
  }, [videoSettingsOpen]);

  // Animate incoming slide position back to 0 when navigating between items
  useEffect(() => {
    if (slideEnterOffsetX === 0) return;
    const raf = requestAnimationFrame(() => {
      setAnimatedTransform(true);
      setSlideEnterOffsetX(0);
    });
    return () => cancelAnimationFrame(raf);
  }, [slideEnterOffsetX]);

  const [isMacFrameless, setIsMacFrameless] = useState(() => isMacDesktopFrameless());
  useEffect(() => {
    const bridge = getDesktopBridge();
    if (!bridge?.window?.onWindowStateChanged) return;
    return bridge.window.onWindowStateChanged((s) => {
      setIsMacFrameless(isMacDesktopFrameless(s));
    });
  }, []);

  // Center active thumbnail in filmstrip
  useEffect(() => {
    activeThumbRef.current?.scrollIntoView?.({
      behavior: 'smooth',
      inline: 'center',
      block: 'nearest',
    });
  }, [index, lightbox?.images.length]);

  const totalImages = lightbox?.images.length ?? 0;
  const currentIdx =
    lightbox && totalImages > 0 ? Math.max(0, Math.min(index, totalImages - 1)) : 0;

  const navigateToIndex = useCallback(
    (nextIdx: number, directionHint = 0) => {
      if (totalImages <= 1) return;
      const wrapped = ((nextIdx % totalImages) + totalImages) % totalImages;
      if (wrapped === currentIdx) return;
      const dir = directionHint !== 0 ? directionHint : wrapped > currentIdx ? 1 : -1;
      setDragOffsetX(0);
      setSlideEnterOffsetX(dir > 0 ? 48 : -48);
      setIndex(wrapped);
    },
    [currentIdx, totalImages],
  );

  const clampInteractivePan = useCallback((rawX: number, rawY: number, nextScale: number) => {
    const vp = viewportRef.current?.getBoundingClientRect();
    const el = mediaRef.current ?? videoRef.current;
    const frameW = el?.clientWidth || vp?.width || 800;
    const frameH = el?.clientHeight || vp?.height || 600;
    const vpW = vp?.width || 800;
    const vpH = vp?.height || 600;
    return clampLightboxInteractivePan(rawX, rawY, nextScale, frameW, frameH, vpW, vpH);
  }, []);

  const clampCurrentPan = useCallback((rawX: number, rawY: number, nextScale: number) => {
    const vp = viewportRef.current?.getBoundingClientRect();
    const el = mediaRef.current ?? videoRef.current;
    const frameW = el?.clientWidth || vp?.width || 800;
    const frameH = el?.clientHeight || vp?.height || 600;
    const vpW = vp?.width || 800;
    const vpH = vp?.height || 600;
    return clampLightboxPan(rawX, rawY, nextScale, frameW, frameH, vpW, vpH);
  }, []);

  useEffect(() => {
    if (!lightbox) return;
    const onResize = () => {
      if (scaleRef.current > MIN_SCALE) {
        setPan((p) => clampCurrentPan(p.x, p.y, scaleRef.current));
      }
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [lightbox, clampCurrentPan]);

  const applyScaleAtFocal = useCallback(
    (nextRaw: number, clientX?: number, clientY?: number, animate = true) => {
      const nextScale = Number(clampVal(nextRaw, MIN_SCALE, MAX_SCALE).toFixed(3));
      const curScale = scaleRef.current;
      const curPan = panRef.current;
      setAnimatedTransform(animate);

      if (nextScale <= MIN_SCALE) {
        setScale(MIN_SCALE);
        setPan({ x: 0, y: 0 });
        return;
      }

      if (clientX !== undefined && clientY !== undefined && viewportRef.current) {
        const vp = viewportRef.current.getBoundingClientRect();
        const cx = vp.left + vp.width / 2;
        const cy = vp.top + vp.height / 2;
        const ratio = nextScale / curScale;
        const offsetX = clientX - cx - curPan.x;
        const offsetY = clientY - cy - curPan.y;
        const rawNextX = clientX - cx - offsetX * ratio;
        const rawNextY = clientY - cy - offsetY * ratio;
        setScale(nextScale);
        setPan(clampCurrentPan(rawNextX, rawNextY, nextScale));
      } else {
        setScale(nextScale);
        setPan(clampCurrentPan(curPan.x, curPan.y, nextScale));
      }
    },
    [clampCurrentPan],
  );

  useEffect(() => {
    if (!lightbox) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const active = document.activeElement;
      if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          closeLightbox();
        }
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (videoSettingsOpen) {
          setVideoSettingsOpen(false);
          return;
        }
        if (mediaMenu) {
          setMediaMenu(null);
          return;
        }
        closeLightbox();
      } else if (e.key === ' ' && videoRef.current) {
        e.preventDefault();
        const v = videoRef.current;
        if (v.paused) {
          void v.play().catch(() => undefined);
        } else {
          v.pause();
        }
      } else if ((e.key === 'm' || e.key === 'M') && videoRef.current) {
        e.preventDefault();
        setVideoMuted((m) => !m);
      } else if (e.key === 'ArrowLeft' && videoRef.current && totalImages <= 1) {
        e.preventDefault();
        videoRef.current.currentTime = Math.max(0, videoRef.current.currentTime - 5);
      } else if (e.key === 'ArrowRight' && videoRef.current && totalImages <= 1) {
        e.preventDefault();
        const maxDur = Number.isFinite(videoRef.current.duration) ? videoRef.current.duration : Infinity;
        videoRef.current.currentTime = Math.min(maxDur, videoRef.current.currentTime + 5);
      } else if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        applyScaleAtFocal(scaleRef.current * KEY_ZOOM_STEP, undefined, undefined, true);
      } else if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        applyScaleAtFocal(scaleRef.current / KEY_ZOOM_STEP, undefined, undefined, true);
      } else if (e.key === '0') {
        e.preventDefault();
        resetTransform(true);
      } else if (scaleRef.current > MIN_SCALE) {
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          setAnimatedTransform(true);
          setPan((p) => clampCurrentPan(p.x + KEY_PAN_STEP, p.y, scaleRef.current));
        } else if (e.key === 'ArrowRight') {
          e.preventDefault();
          setAnimatedTransform(true);
          setPan((p) => clampCurrentPan(p.x - KEY_PAN_STEP, p.y, scaleRef.current));
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          setAnimatedTransform(true);
          setPan((p) => clampCurrentPan(p.x, p.y + KEY_PAN_STEP, scaleRef.current));
        } else if (e.key === 'ArrowDown') {
          e.preventDefault();
          setAnimatedTransform(true);
          setPan((p) => clampCurrentPan(p.x, p.y - KEY_PAN_STEP, scaleRef.current));
        }
      } else if (e.key === 'ArrowLeft' && totalImages > 1) {
        e.preventDefault();
        navigateToIndex(currentIdx - 1, -1);
      } else if (e.key === 'ArrowRight' && totalImages > 1) {
        e.preventDefault();
        navigateToIndex(currentIdx + 1, 1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    lightbox,
    closeLightbox,
    applyScaleAtFocal,
    resetTransform,
    clampCurrentPan,
    totalImages,
    currentIdx,
    navigateToIndex,
    videoSettingsOpen,
    mediaMenu,
  ]);

  const current = lightbox?.images[currentIdx];
  const currentKey = current ? `${current.id}:${current.path ?? current.src}` : '';
  const currentResolvedSrc = current ? (resolvedMap[currentKey] || current.src) : '';
  const isVideo =
    current?.kind === 'video' || /\.(mp4|mov|webm|mkv|avi|m4v|ogv)(\?.*)?$/i.test(current?.name ?? '');

  const requestedKeysRef = useRef<Set<string>>(new Set());
  const videoFallbackTriedRef = useRef<Set<string>>(new Set());
  const createdBlobUrlsRef = useRef<Set<string>>(new Set());
  const resolvedOrderRef = useRef<string[]>([]);
  const lightboxSessionRef = useRef(0);
  const resolvedMapRef = useRef<Record<string, string>>({});
  resolvedMapRef.current = resolvedMap;
  const lightboxRef = useRef(lightbox);
  lightboxRef.current = lightbox;
  const [videoFallbackLoading, setVideoFallbackLoading] = useState(false);

  const revokeUnusedLightboxBlobs = useCallback(
    (candidates: Iterable<string>, activeImages: LightboxImageItem[] = []) => {
      if (typeof URL.revokeObjectURL !== 'function') return;
      const inUse = new Set<string>(Object.values(resolvedMapRef.current));
      for (const img of activeImages) {
        if (img.src) inUse.add(img.src);
      }
      for (const url of new Set(candidates)) {
        if (url.startsWith('blob:') && !inUse.has(url)) {
          URL.revokeObjectURL(url);
        }
      }
    },
    [],
  );

  const upsertResolvedEntry = useCallback(
    (key: string, value: string, protectedKeys: Set<string>) => {
      setResolvedMap((prev) => {
        const order = resolvedOrderRef.current.filter((k) => k !== key && k in prev);
        order.push(key);
        const next: Record<string, string> = { ...prev, [key]: value };
        const evictedUrls: string[] = [];
        while (order.length > MAX_RESOLVED_IMAGE_CACHE) {
          const evictIdx = order.findIndex((k) => k !== key && !protectedKeys.has(k));
          if (evictIdx < 0) break;
          const [evictKey] = order.splice(evictIdx, 1);
          if (evictKey) {
            const oldUrl = next[evictKey];
            delete next[evictKey];
            requestedKeysRef.current.delete(evictKey);
            if (oldUrl && oldUrl.startsWith('blob:') && createdBlobUrlsRef.current.has(oldUrl)) {
              createdBlobUrlsRef.current.delete(oldUrl);
              evictedUrls.push(oldUrl);
            }
          }
        }
        resolvedOrderRef.current = order;
        resolvedMapRef.current = next;
        if (evictedUrls.length > 0) {
          revokeUnusedLightboxBlobs(evictedUrls, lightboxRef.current?.images ?? []);
        }
        return next;
      });
    },
    [revokeUnusedLightboxBlobs],
  );

  useEffect(() => {
    lightboxSessionRef.current += 1;
    requestedKeysRef.current.clear();
    videoFallbackTriedRef.current.clear();
    resolvedOrderRef.current = [];
    setVideoFallbackLoading(false);
    const toRevoke = Array.from(createdBlobUrlsRef.current);
    createdBlobUrlsRef.current.clear();
    resolvedMapRef.current = {};
    setResolvedMap({});
    revokeUnusedLightboxBlobs(toRevoke, lightbox?.images ?? []);
  }, [lightbox, revokeUnusedLightboxBlobs]);

  useEffect(() => {
    return () => {
      lightboxSessionRef.current += 1;
      const toRevoke = Array.from(createdBlobUrlsRef.current);
      createdBlobUrlsRef.current.clear();
      resolvedOrderRef.current = [];
      resolvedMapRef.current = {};
      revokeUnusedLightboxBlobs(toRevoke, []);
    };
  }, [revokeUnusedLightboxBlobs]);

  useEffect(() => {
    if (!lightbox || lightbox.images.length === 0) return;
    let cancelled = false;
    const sessionId = lightboxSessionRef.current;
    const len = lightbox.images.length;
    const targetIndices = new Set<number>([currentIdx]);
    if (len > 1) {
      targetIndices.add((currentIdx - 1 + len) % len);
      targetIndices.add((currentIdx + 1) % len);
    }
    const protectedKeys = new Set<string>();
    for (const idx of targetIndices) {
      const it = lightbox.images[idx];
      if (it) protectedKeys.add(`${it.id}:${it.path ?? it.src}`);
    }
    const startedKeys: string[] = [];
    for (const idx of targetIndices) {
      const item = lightbox.images[idx];
      if (!item || !item.path || item.src?.startsWith('data:')) continue;
      const isVid = item.kind === 'video' || /\.(mp4|mov|webm|mkv|avi|m4v|ogv)(\?.*)?$/i.test(item.name ?? '');
      if (isVid) continue;
      const key = `${item.id}:${item.path}`;
      if (resolvedMapRef.current[key]) {
        const order = resolvedOrderRef.current.filter((k) => k !== key);
        order.push(key);
        resolvedOrderRef.current = order;
        continue;
      }
      if (requestedKeysRef.current.has(key)) continue;
      requestedKeysRef.current.add(key);
      startedKeys.push(key);
      void (item.agentId
        ? api.readAttachmentImage(item.path, item.agentId)
        : api.readAttachmentImage(item.path)
      )
        .then((res) => {
          if (cancelled || sessionId !== lightboxSessionRef.current) return;
          if (res?.dataUrl) {
            upsertResolvedEntry(key, res.dataUrl, protectedKeys);
          }
        })
        .catch(() => {
          if (cancelled || sessionId !== lightboxSessionRef.current || !item.path) return;
          const aid = item.agentId || selectedAgentId || '';
          const streamPath = aid
            ? `/local/attachments/stream?agentId=${encodeURIComponent(aid)}&path=${encodeURIComponent(item.path)}`
            : item.path;
          upsertResolvedEntry(key, api.transport.assetUrl(streamPath), protectedKeys);
        });
    }
    return () => {
      cancelled = true;
      for (const k of startedKeys) {
        if (!resolvedMapRef.current[k]) {
          requestedKeysRef.current.delete(k);
        }
      }
    };
  }, [lightbox, currentIdx, selectedAgentId, upsertResolvedEntry]);

  const minimapRect = useMemo(() => {
    if (isVideo || scale <= MIN_SCALE) return null;
    const vp = viewportRef.current?.getBoundingClientRect();
    const img = mediaRef.current;
    if (!vp || !img) return null;
    return computeMinimapRect({
      frameW: img.clientWidth,
      frameH: img.clientHeight,
      viewportW: vp.width,
      viewportH: vp.height,
      scale,
      panX: pan.x,
      panY: pan.y,
    });
  }, [isVideo, scale, pan.x, pan.y]);

  if (!lightbox || totalImages === 0 || !current) return null;

  const handleCopyImage = async () => {
    if (!currentResolvedSrc || isVideo) return;
    try {
      let blob: Blob;
      if (currentResolvedSrc.startsWith('data:')) {
        const mime = inferImageMime(current.name, currentResolvedSrc);
        const bytes = decodeDataUrlBytes(currentResolvedSrc);
        blob = new Blob([new Uint8Array(bytes)], { type: mime });
      } else {
        const resp = await fetch(currentResolvedSrc, { credentials: 'include' });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        blob = await resp.blob();
      }
      let copiedAsLink = false;
      if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
        const pngBlob = await convertImageBlobToPng(blob);
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
      } else {
        await copyTextToClipboard(currentResolvedSrc);
        copiedAsLink = true;
      }
      setCopiedImg(true);
      if (copiedTimerRef.current !== null) {
        clearTimeout(copiedTimerRef.current);
      }
      copiedTimerRef.current = setTimeout(() => {
        copiedTimerRef.current = null;
        setCopiedImg(false);
      }, 1500);
      pushToast(
        copiedAsLink
          ? bi('已复制图片链接', 'Image link copied', lang)
          : bi('已复制图片', 'Image copied', lang),
        'success',
      );
    } catch {
      pushToast(bi('复制图片失败', 'Copy image failed', lang), 'warning');
    }
  };

  const handleDownloadOne = async () => {
    try {
      let src = currentResolvedSrc;
      if (!isVideo && !src.startsWith('data:') && current.path) {
        try {
          const res = current.agentId
            ? await api.readAttachmentImage(current.path, current.agentId)
            : await api.readAttachmentImage(current.path);
          src = res.dataUrl;
        } catch {
          // fallback to fetch src
        }
      }
      if (src.startsWith('data:')) {
        const mime = inferImageMime(current.name, src);
        await api.transport.saveFile(current.name, decodeDataUrlBytes(src), mime);
      } else if (src) {
        let resp: Response | null = null;
        try {
          resp = await fetch(src, { credentials: 'include' });
        } catch {
          resp = null;
        }
        if (resp && resp.ok) {
          const buf = new Uint8Array(await resp.arrayBuffer());
          const ct = resp.headers.get('content-type');
          const mime = isVideo
            ? (ct?.startsWith('video/') ? ct : /\.mov$/i.test(current.name) ? 'video/quicktime' : /\.webm$/i.test(current.name) ? 'video/webm' : 'video/mp4')
            : inferImageMime(current.name, undefined, ct);
          await api.transport.saveFile(current.name, buf, mime);
        } else if (isVideo && current.path && (current.agentId || selectedAgentId)) {
          const blobUrl = await loadAttachmentBlobUrlViaChunks(
            current.agentId || selectedAgentId!,
            current.path,
            /\.mov$/i.test(current.name) ? 'video/quicktime' : /\.webm$/i.test(current.name) ? 'video/webm' : 'video/mp4',
          );
          if (!blobUrl) throw new Error(`HTTP ${resp?.status ?? 0}`);
          const br = await fetch(blobUrl);
          const buf = new Uint8Array(await br.arrayBuffer());
          await api.transport.saveFile(current.name, buf, 'video/mp4');
          const stillReferenced =
            Object.values(resolvedMapRef.current).includes(blobUrl) ||
            createdBlobUrlsRef.current.has(blobUrl) ||
            lightboxRef.current?.images.some((item) => item.src === blobUrl);
          if (!stillReferenced && blobUrl.startsWith('blob:') && typeof URL.revokeObjectURL === 'function') {
            URL.revokeObjectURL(blobUrl);
          }
        } else {
          throw new Error(`HTTP ${resp?.status ?? 0}`);
        }
      }
    } catch {
      pushToast(bi('下载失败', 'Download failed', lang), 'danger');
    }
  };

  const handleForwardToBot = async (targetBotId: string, targetBotName: string) => {
    if (forwarding || isVideo) return;
    setForwarding(true);
    try {
      let src = currentResolvedSrc;
      if (!src.startsWith('data:') && current.path) {
        const res = await api.readAttachmentImage(
          current.path,
          current.agentId || selectedAgentId || undefined,
        );
        src = res.dataUrl;
      }
      let bytes: Uint8Array;
      if (src.startsWith('data:')) {
        bytes = decodeDataUrlBytes(src);
      } else if (src) {
        const resp = await fetch(src, { credentials: 'include' });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        bytes = new Uint8Array(await resp.arrayBuffer());
      } else {
        throw new Error(bi('无法读取图片数据', 'Unable to read image bytes', lang));
      }
      const filename = current.name || 'image.png';
      const uploaded = await api.uploadAttachment({
        agentId: targetBotId,
        filename,
        bytesBase64: uint8ToBase64(bytes),
      });
      await api.sendPrompt({
        agentId: targetBotId,
        clientNonce: generateNonce(),
        prompt: forwardCaption.trim() || bi('转发的图片', 'Forwarded image', lang),
        attachmentPaths: [uploaded.path],
        attachmentNames: [filename],
      });
      setForwardOpen(false);
      setForwardCaption('');
      pushToast(bi(`已转发给 ${targetBotName}`, `Forwarded to ${targetBotName}`, lang), 'success');
    } catch (err) {
      pushToast(
        err instanceof Error ? err.message : bi('转发失败', 'Forward failed', lang),
        'danger',
      );
    } finally {
      setForwarding(false);
    }
  };

  const handleToggleSelectMode = () => {
    if (selectMode) {
      setSelectMode(false);
      setSelectedIndices(new Set());
      return;
    }
    setSelectMode(true);
    setSelectedIndices(
      selectableImageIndices.includes(currentIdx)
        ? new Set([currentIdx])
        : new Set(selectableImageIndices.slice(0, 1)),
    );
  };

  const handleToggleSelectAll = () => {
    if (selectedIndices.size >= selectableImageIndices.length) {
      setSelectedIndices(new Set());
    } else {
      setSelectedIndices(new Set(selectableImageIndices));
    }
  };

  const handleDirectDownload = async (targetImages: LightboxImageItem[]) => {
    if (targetImages.length === 0) return;
    setDownloading(true);
    setBatchProgress({ done: 0, total: targetImages.length });
    try {
      const res = await downloadImagesDirectly(targetImages, (done, total) => {
        setBatchProgress({ done, total });
      });
      if (!res) {
        return;
      }
      if (res.dirPath) {
        pushToast(
          bi(`已保存 ${res.count} 张图片到 ${res.dirPath}`, `Saved ${res.count} images to ${res.dirPath}`, lang),
          'success',
        );
      } else {
        pushToast(bi(`已保存 ${res.count} 张图片`, `Saved ${res.count} images`, lang), 'success');
      }
      if (selectMode) {
        setSelectMode(false);
        setSelectedIndices(new Set());
      }
    } catch {
      pushToast(bi('批量下载失败', 'Batch download failed', lang), 'danger');
    } finally {
      setDownloading(false);
      setBatchProgress(null);
    }
  };

  const handleBatchZip = async (targetImages: LightboxImageItem[] = lightbox.images) => {
    if (targetImages.length === 0) return;
    setDownloading(true);
    try {
      await downloadImagesAsZip(targetImages);
      pushToast(bi('已打包下载 ZIP', 'ZIP downloaded', lang), 'success');
      if (selectMode) {
        setSelectMode(false);
        setSelectedIndices(new Set());
      }
    } catch {
      pushToast(bi('ZIP 打包失败', 'ZIP export failed', lang), 'danger');
    } finally {
      setDownloading(false);
    }
  };

  const targetAgentId = current.agentId || selectedAgentId;

  const handleSendQuickMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    const txt = quickPrompt.trim();
    if (!txt || !targetAgentId || sendingQuick) return;
    setSendingQuick(true);
    try {
      const prompt = `[${isVideo ? 'Video' : 'Image'}: ${current.name}]\n${txt}`;
      await api.sendPrompt({
        agentId: targetAgentId,
        clientNonce: generateNonce(),
        prompt,
        ...(current.path ? { attachmentPaths: [current.path], attachmentNames: [current.name] } : {}),
      });
      void useChatStore.getState().refreshTail(targetAgentId);
      setQuickPrompt('');
      pushToast(bi('已发送', 'Sent', lang), 'success');
      closeLightbox();
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('发送失败', 'Send failed', lang), 'danger');
    } finally {
      setSendingQuick(false);
    }
  };

  const handleViewportPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== undefined && e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest('button, input, textarea, form')) return;
    if (target?.closest('video')) {
      const vRect = videoRef.current?.getBoundingClientRect();
      const nearControls = Boolean(vRect && e.clientY >= vRect.bottom - 52);
      if (scaleRef.current <= MIN_SCALE || nearControls) return;
    }

    const pid = e.pointerId ?? 0;
    try {
      e.currentTarget.setPointerCapture?.(pid);
    } catch {
      // ignore unsupported or synthetic pointer capture
    }
    const startedOnImage =
      !isVideo &&
      mediaRef.current !== null &&
      target !== null &&
      (target === mediaRef.current || mediaRef.current.contains(target));
    const isTouch = e.pointerType === 'touch';
    const initialMode =
      scaleRef.current > MIN_SCALE || (!isVideo && startedOnImage && !isTouch) ? 'pan' : 'undecided';
    gestureRef.current = {
      pointerId: pid,
      startX: e.clientX ?? 0,
      startY: e.clientY ?? 0,
      startTime: typeof performance !== 'undefined' ? performance.now() : Date.now(),
      originPanX: panRef.current.x,
      originPanY: panRef.current.y,
      mode: initialMode,
      moved: false,
    };
  };

  const handleViewportPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const g = gestureRef.current;
    const pid = e.pointerId ?? 0;
    if (g.pointerId === null || g.pointerId !== pid) return;
    const dx = (e.clientX ?? 0) - g.startX;
    const dy = (e.clientY ?? 0) - g.startY;

    if (!g.moved && Math.hypot(dx, dy) > DRAG_SLOP_PX) {
      g.moved = true;
      setGestureActive(true);
      setAnimatedTransform(false);
      if (g.mode === 'undecided') {
        if (Math.abs(dx) >= Math.abs(dy)) {
          g.mode = 'swipe-x';
        } else {
          g.mode = 'dismiss-y';
        }
      }
    }

    if (!g.moved) return;

    if (g.mode === 'pan') {
      setPan(clampInteractivePan(g.originPanX + dx, g.originPanY + dy, scaleRef.current));
    } else if (g.mode === 'swipe-x') {
      const atStartEdge = currentIdx === 0 && dx > 0;
      const atEndEdge = currentIdx === totalImages - 1 && dx < 0;
      const damped = totalImages <= 1 || atStartEdge || atEndEdge ? dx * 0.28 : dx;
      setDragOffsetX(damped);
    } else if (g.mode === 'dismiss-y') {
      setDismissOffsetY(dy >= 0 ? Math.min(320, dy) : Math.max(-48, dy * 0.25));
    }
  };

  const handleViewportPointerUpOrCancel = (
    e: React.PointerEvent<HTMLDivElement>,
    cancelled: boolean,
  ) => {
    const g = gestureRef.current;
    const pid = e.pointerId ?? 0;
    if (g.pointerId === null || g.pointerId !== pid) return;

    try {
      if (e.currentTarget.hasPointerCapture?.(pid)) {
        e.currentTarget.releasePointerCapture?.(pid);
      }
    } catch {
      // ignore synthetic or already-released pointer capture
    }

    const rawDx = (e.clientX ?? g.startX) - g.startX;
    const rawDy = (e.clientY ?? g.startY) - g.startY;
    const elapsed = Math.max(
      16,
      (typeof performance !== 'undefined' ? performance.now() : Date.now()) - g.startTime,
    );
    const vx = rawDx / elapsed;
    const vy = rawDy / elapsed;
    const mode = g.mode;
    const wasMoved = g.moved;

    g.pointerId = null;
    setGestureActive(false);

    if (cancelled) {
      setAnimatedTransform(true);
      setDragOffsetX(0);
      setDismissOffsetY(0);
      setTimeout(() => {
        g.moved = false;
      }, 0);
      return;
    }

    if (mode === 'swipe-x' && wasMoved) {
      if (totalImages > 1 && (rawDx <= -SWIPE_COMMIT_PX || vx <= -SWIPE_COMMIT_VEL) && currentIdx < totalImages - 1) {
        navigateToIndex(currentIdx + 1, 1);
      } else if (totalImages > 1 && (rawDx >= SWIPE_COMMIT_PX || vx >= SWIPE_COMMIT_VEL) && currentIdx > 0) {
        navigateToIndex(currentIdx - 1, -1);
      } else {
        setAnimatedTransform(true);
        setDragOffsetX(0);
      }
    } else if (mode === 'dismiss-y' && wasMoved) {
      if (rawDy > DISMISS_COMMIT_PX || (rawDy > 40 && vy > SWIPE_COMMIT_VEL)) {
        closeLightbox();
      } else {
        setAnimatedTransform(true);
        setDismissOffsetY(0);
      }
    } else if (mode === 'pan') {
      setAnimatedTransform(false);
    }

    setTimeout(() => {
      g.moved = false;
      g.mode = 'undecided';
    }, 0);
  };

  const handleStageWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (isVideo && !e.ctrlKey && !e.metaKey) return;
    // Horizontal trackpad two-finger swipe to switch slides at 1x zoom
    if (
      scaleRef.current <= MIN_SCALE &&
      !e.ctrlKey &&
      !e.metaKey &&
      totalImages > 1 &&
      Math.abs(e.deltaX) > Math.abs(e.deltaY) * 1.5 &&
      Math.abs(e.deltaX) > 22
    ) {
      e.preventDefault();
      const now = Date.now();
      if (now - wheelCooldownRef.current < 320) return;
      wheelCooldownRef.current = now;
      if (e.deltaX > 0 && currentIdx < totalImages - 1) {
        navigateToIndex(currentIdx + 1, 1);
      } else if (e.deltaX < 0 && currentIdx > 0) {
        navigateToIndex(currentIdx - 1, -1);
      }
      return;
    }

    e.preventDefault();
    const modeMultiplier = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
    const sensitivity = e.ctrlKey || e.metaKey ? 0.008 : WHEEL_ZOOM_SENSITIVITY;
    const factor = Math.exp(-e.deltaY * modeMultiplier * sensitivity);
    applyScaleAtFocal(scaleRef.current * factor, e.clientX, e.clientY, false);
  };

  const isTinyBitmap =
    naturalSize !== null && naturalSize.w > 0 && naturalSize.h > 0 && naturalSize.w < 180 && naturalSize.h < 180;

  const dismissDistance = Math.abs(dismissOffsetY);
  const dismissScale = dismissOffsetY > 0 ? Math.max(0.84, 1 - dismissOffsetY / 850) : 1;
  const backdropDimOpacity = dismissOffsetY > 0 ? Math.max(0.22, 1 - dismissOffsetY / 280) : 1;
  const showFloatingChrome = chromeVisible && dismissDistance < 8;
  const effectiveTx = pan.x + dragOffsetX + slideEnterOffsetX;
  const effectiveTy = pan.y + dismissOffsetY;
  const effectiveScale = scale * dismissScale;

  const iconBtnCls =
    'w-8 h-8 rounded-full bg-black/[0.06] hover:bg-black/[0.12] dark:bg-white/[0.11] dark:hover:bg-white/[0.20] text-[#1C1C1E] dark:text-white/95 backdrop-blur-md flex items-center justify-center transition cursor-pointer disabled:opacity-35 disabled:cursor-default';

  return (
    <div
      data-testid="lightbox-modal"
      role="dialog"
      aria-modal="true"
      aria-label={current.name}
      data-dismiss-dragging={dismissDistance > 0 ? 'true' : undefined}
      className="rok-titlebar-no-drag pointer-events-auto fixed inset-0 z-[70] text-[#1C1C1E] dark:text-[#F5F5F7] flex flex-col select-none"
      onClick={() => {
        if (!gestureRef.current.moved && scale <= MIN_SCALE) {
          closeLightbox();
        }
      }}
    >
      {/* Dedicated smooth backdrop dim layer so media stays crisp during drag-down dismiss */}
      <div
        data-testid="lightbox-backdrop"
        aria-hidden="true"
        style={{ opacity: backdropDimOpacity }}
        className="absolute inset-0 bg-[#F6F6F8] dark:bg-[#161618] transition-opacity duration-150 pointer-events-none"
      />
      {/* Floating minimal top chrome (upstream LH style — offset clear of native window controls) */}
      {showFloatingChrome && (
        <div
          data-testid="lightbox-header"
          className={`rok-titlebar-no-drag absolute top-3 z-30 pointer-events-none flex items-center justify-between gap-3 ${
            isMacFrameless ? 'left-[84px]' : 'left-4'
          } ${isWindowsDesktopOverlay() ? 'right-[152px]' : 'right-4'}`}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="rok-titlebar-no-drag pointer-events-auto inline-flex items-center gap-2 max-w-[46vw] px-3 py-1.5 rounded-full bg-black/[0.05] dark:bg-white/[0.09] backdrop-blur-md text-[12.5px] font-medium text-[#3A3A3C] dark:text-white/90 truncate">
            <span className="truncate">
              {current.name} ({currentIdx + 1}/{totalImages})
            </span>
          </div>

          <div className="rok-titlebar-no-drag pointer-events-auto flex items-center gap-1.5">
            {!isVideo && (
              <div className="inline-flex items-center gap-1 px-1 py-0.5 rounded-full bg-black/[0.05] dark:bg-white/[0.09] backdrop-blur-md">
                <button
                  type="button"
                  onClick={() => applyScaleAtFocal(scale / KEY_ZOOM_STEP)}
                  disabled={scale <= MIN_SCALE}
                  aria-label="Zoom out"
                  title={bi('缩小 (-)', 'Zoom out (-)', lang)}
                  className="w-7 h-7 rounded-full hover:bg-black/[0.08] dark:hover:bg-white/[0.14] flex items-center justify-center cursor-pointer disabled:opacity-35 transition"
                >
                  <ZoomOut className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => resetTransform(true)}
                  title={bi('重置缩放 (0)', 'Reset zoom (0)', lang)}
                  className="h-7 px-2 rounded-full hover:bg-black/[0.08] dark:hover:bg-white/[0.14] text-[11.5px] font-mono tabular-nums cursor-pointer inline-flex items-center gap-1 transition"
                >
                  <span>{Math.round(scale * 100)}%</span>
                  {(scale > MIN_SCALE || pan.x !== 0 || pan.y !== 0) && <RotateCcw className="w-3 h-3 opacity-75" />}
                </button>
                <button
                  type="button"
                  onClick={() => applyScaleAtFocal(scale * KEY_ZOOM_STEP)}
                  disabled={scale >= MAX_SCALE}
                  aria-label="Zoom in"
                  title={bi('放大 (+)', 'Zoom in (+)', lang)}
                  className="w-7 h-7 rounded-full hover:bg-black/[0.08] dark:hover:bg-white/[0.14] flex items-center justify-center cursor-pointer disabled:opacity-35 transition"
                >
                  <ZoomIn className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {!isVideo && (
              <div className="relative">
                <button
                  type="button"
                  data-testid="lightbox-forward-btn"
                  disabled={forwarding || forwardTargets.length === 0}
                  onClick={() => setForwardOpen((v) => !v)}
                  aria-label={bi('转发给 Bot', 'Forward to Bot', lang)}
                  title={bi('转发给 Bot', 'Forward to Bot', lang)}
                  className={iconBtnCls}
                >
                  {forwarding ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Forward className="w-3.5 h-3.5" />
                  )}
                </button>
                {forwardOpen && (
                  <div
                    data-testid="lightbox-forward-popover"
                    className="rok-pop-glass rok-popover-spring absolute right-0 top-10 w-60 rounded-[16px] p-2 z-30 shadow-[var(--rok-shadow-popover)] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)] text-[var(--rok-text-primary)] space-y-2"
                  >
                    <div className="px-1.5 text-[11px] font-semibold uppercase tracking-wider text-[var(--rok-text-muted)]">
                      {bi('转发给 Bot', 'Forward to Bot', lang)}
                    </div>
                    <input
                      type="text"
                      data-testid="lightbox-forward-caption"
                      value={forwardCaption}
                      onChange={(e) => setForwardCaption(e.target.value)}
                      placeholder={bi('附言（可选）', 'Caption (optional)', lang)}
                      className="w-full h-7 px-2.5 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-[12px] outline-none"
                    />
                    <div className="max-h-44 overflow-y-auto space-y-0.5">
                      {forwardTargets.map((bot) => (
                        <button
                          key={bot.id}
                          type="button"
                          data-testid={`lightbox-forward-target-${bot.id}`}
                          disabled={forwarding}
                          onClick={() => void handleForwardToBot(bot.id, bot.name)}
                          className="w-full px-2.5 py-1.5 rounded-[10px] text-left text-[12.5px] font-medium hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-between gap-2 cursor-pointer"
                        >
                          <span className="truncate">{bot.name}</span>
                          <Send className="w-3 h-3 text-[var(--rok-text-muted)] shrink-0" />
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}

            {!isVideo && (
              <button
                type="button"
                data-testid="lightbox-copy-btn"
                onClick={() => void handleCopyImage()}
                aria-label={copiedImg ? bi('已复制', 'Copied', lang) : bi('复制图片', 'Copy Image', lang)}
                title={copiedImg ? bi('已复制', 'Copied', lang) : bi('复制图片', 'Copy Image', lang)}
                className={iconBtnCls}
              >
                {copiedImg ? (
                  <Check className="w-4 h-4 text-emerald-500" />
                ) : (
                  <Copy className="w-3.5 h-3.5" />
                )}
              </button>
            )}

            {isVideo && (
              <>
                <button
                  type="button"
                  data-testid="lightbox-video-mute-btn"
                  onClick={() => setVideoMuted((m) => !m)}
                  aria-label={videoMuted ? bi('取消静音 (M)', 'Unmute (M)', lang) : bi('静音 (M)', 'Mute (M)', lang)}
                  title={videoMuted ? bi('取消静音 (M)', 'Unmute (M)', lang) : bi('静音 (M)', 'Mute (M)', lang)}
                  className={iconBtnCls}
                >
                  {videoMuted ? <VolumeX className="w-3.5 h-3.5" /> : <Volume2 className="w-3.5 h-3.5" />}
                </button>
                <div ref={videoSettingsRef} className="relative">
                  <button
                    type="button"
                    data-testid="lightbox-video-settings-btn"
                    onClick={() => setVideoSettingsOpen((v) => !v)}
                    aria-label={bi('视频播放设置', 'Video playback settings', lang)}
                    title={bi('视频播放设置', 'Video playback settings', lang)}
                    className="h-8 px-2.5 rounded-full bg-black/[0.06] hover:bg-black/[0.12] dark:bg-white/[0.11] dark:hover:bg-white/[0.20] text-[#1C1C1E] dark:text-white/95 backdrop-blur-md inline-flex items-center gap-1.5 text-[12px] font-medium cursor-pointer transition"
                  >
                    <SlidersHorizontal className="w-3.5 h-3.5" />
                    <span className="font-mono tabular-nums">{videoRate}x</span>
                  </button>
                  {videoSettingsOpen && (
                    <div
                      data-testid="lightbox-video-settings-popover"
                      className="absolute right-0 top-10 w-60 rounded-[16px] p-3 z-30 shadow-[0_14px_38px_rgba(0,0,0,0.22)] border border-[var(--rok-border)] bg-[#FFFFFF] dark:bg-[#1E1E22] text-[var(--rok-text-primary)] space-y-3"
                    >
                      <div className="space-y-1.5">
                        <div className="text-[11px] font-semibold uppercase tracking-wider text-[var(--rok-text-muted)]">
                          {bi('倍速播放', 'Playback Speed', lang)}
                        </div>
                        <div className="grid grid-cols-3 gap-1.5">
                          {[0.5, 0.75, 1, 1.25, 1.5, 2].map((spd) => (
                            <button
                              key={spd}
                              type="button"
                              data-testid={`lightbox-speed-${spd}`}
                              onClick={() => setVideoRate(spd)}
                              className={`h-7 rounded-[8px] text-[12px] font-mono font-medium cursor-pointer transition ${
                                videoRate === spd
                                  ? 'bg-[#1C1C1E] text-white dark:bg-white dark:text-[#1C1C1E]'
                                  : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-primary)] hover:opacity-85'
                              }`}
                            >
                              {spd}x
                            </button>
                          ))}
                        </div>
                      </div>
                      <div className="h-px bg-[var(--rok-border-subtle)]" />
                      <div className="space-y-1">
                        <button
                          type="button"
                          data-testid="lightbox-video-loop-toggle"
                          onClick={() => setVideoLoop((v) => !v)}
                          className="w-full px-2.5 py-1.5 rounded-[10px] hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-between text-[12.5px] cursor-pointer"
                        >
                          <span className="inline-flex items-center gap-2">
                            <Repeat className="w-3.5 h-3.5 opacity-80" />
                            <span>{bi('循环播放', 'Loop', lang)}</span>
                          </span>
                          {videoLoop && <Check className="w-3.5 h-3.5" />}
                        </button>
                        <button
                          type="button"
                          data-testid="lightbox-video-fit-toggle"
                          onClick={() => setVideoFillMode((m) => (m === 'contain' ? 'wide' : 'contain'))}
                          className="w-full px-2.5 py-1.5 rounded-[10px] hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-between text-[12.5px] cursor-pointer"
                        >
                          <span className="inline-flex items-center gap-2">
                            {videoFillMode === 'wide' ? (
                              <Minimize2 className="w-3.5 h-3.5 opacity-80" />
                            ) : (
                              <Maximize2 className="w-3.5 h-3.5 opacity-80" />
                            )}
                            <span>{videoFillMode === 'wide' ? bi('适应窗口', 'Fit Window', lang) : bi('放大视野', 'Expand View', lang)}</span>
                          </span>
                        </button>
                        <button
                          type="button"
                          onClick={() => setVideoMuted((m) => !m)}
                          className="w-full px-2.5 py-1.5 rounded-[10px] hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-between text-[12.5px] cursor-pointer"
                        >
                          <span className="inline-flex items-center gap-2">
                            {videoMuted ? <VolumeX className="w-3.5 h-3.5 opacity-80" /> : <Volume2 className="w-3.5 h-3.5 opacity-80" />}
                            <span>{bi('静音', 'Mute', lang)}</span>
                          </span>
                          {videoMuted && <Check className="w-3.5 h-3.5" />}
                        </button>
                        {typeof document !== 'undefined' && document.pictureInPictureEnabled && (
                          <button
                            type="button"
                            data-testid="lightbox-video-pip-btn"
                            onClick={() => {
                              const v = videoRef.current;
                              if (v && typeof v.requestPictureInPicture === 'function') {
                                void v.requestPictureInPicture().catch(() => undefined);
                                setVideoSettingsOpen(false);
                              }
                            }}
                            className="w-full px-2.5 py-1.5 rounded-[10px] hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-between text-[12.5px] cursor-pointer"
                          >
                            <span className="inline-flex items-center gap-2">
                              <PictureInPicture2 className="w-3.5 h-3.5 opacity-80" />
                              <span>{bi('画中画', 'Picture-in-Picture', lang)}</span>
                            </span>
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              </>
            )}

            <button
              type="button"
              onClick={() => void handleDownloadOne()}
              aria-label={bi('保存', 'Save', lang)}
              title={bi('保存', 'Save', lang)}
              className={iconBtnCls}
            >
              <Download className="w-3.5 h-3.5" />
            </button>

            {totalImages >= 2 && !isVideo && (
              <>
                <button
                  type="button"
                  data-testid="lightbox-select-toggle-btn"
                  disabled={downloading}
                  onClick={handleToggleSelectMode}
                  aria-label={selectMode ? bi('完成', 'Done', lang) : bi('多选', 'Select', lang)}
                  title={selectMode ? bi('完成', 'Done', lang) : bi('多选图片下载', 'Select multiple images', lang)}
                  className={`h-8 px-2.5 rounded-full backdrop-blur-md inline-flex items-center gap-1.5 text-[12px] font-medium cursor-pointer transition ${
                    selectMode
                      ? 'bg-[#1C1C1E] text-white dark:bg-white dark:text-[#1C1C1E]'
                      : 'bg-black/[0.06] hover:bg-black/[0.12] dark:bg-white/[0.11] dark:hover:bg-white/[0.20] text-[#1C1C1E] dark:text-white/95'
                  }`}
                >
                  <Check className="w-3.5 h-3.5" />
                  <span>{selectMode ? bi('完成', 'Done', lang) : bi('多选', 'Select', lang)}</span>
                </button>
                <button
                  type="button"
                  data-testid="lightbox-download-all-btn"
                  disabled={downloading}
                  onClick={() => void handleDirectDownload(lightbox.images.filter((item) => item.kind !== 'video'))}
                  aria-label={bi('保存全部', 'Save all', lang)}
                  title={bi('逐张保存全部图片', 'Save all images directly', lang)}
                  className="h-8 px-2.5 rounded-full bg-black/[0.06] hover:bg-black/[0.12] dark:bg-white/[0.11] dark:hover:bg-white/[0.20] text-[#1C1C1E] dark:text-white/95 backdrop-blur-md inline-flex items-center gap-1.5 text-[12px] font-medium cursor-pointer transition"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">
                    {batchProgress
                      ? `${batchProgress.done}/${batchProgress.total}`
                      : bi('保存全部', 'Save all', lang)}
                  </span>
                </button>
                <button
                  type="button"
                  data-testid="lightbox-zip-btn"
                  disabled={downloading}
                  onClick={() => void handleBatchZip(lightbox.images)}
                  aria-label={bi('全部打包 ZIP', 'Download ZIP', lang)}
                  title={bi('全部打包 ZIP', 'Download ZIP', lang)}
                  className="h-8 px-2.5 rounded-full bg-black/[0.06] hover:bg-black/[0.12] dark:bg-white/[0.11] dark:hover:bg-white/[0.20] text-[#1C1C1E] dark:text-white/95 backdrop-blur-md inline-flex items-center gap-1.5 text-[12px] font-medium cursor-pointer transition"
                >
                  <FolderDown className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">{downloading && !batchProgress ? '…' : 'ZIP'}</span>
                </button>
              </>
            )}

            <button
              type="button"
              onClick={closeLightbox}
              aria-label="Close"
              title={bi('关闭 (Esc)', 'Close (Esc)', lang)}
              className={iconBtnCls}
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {/* Main media stage with horizontal swipe, focal-point zoom, pan & pull-to-dismiss */}
      <div
        ref={viewportRef}
        data-testid="lightbox-viewport"
        style={{
          touchAction: 'none',
          cursor:
            scale > MIN_SCALE
              ? gestureActive
                ? 'grabbing'
                : 'grab'
              : 'zoom-out',
        }}
        className="flex-1 min-h-0 flex items-center justify-center relative overflow-hidden px-12 pt-16 pb-6 rok-lightbox-enter"
        onClick={(e) => {
          e.stopPropagation();
          if (gestureRef.current.moved) return;
          if (e.target === e.currentTarget && scale <= MIN_SCALE) {
            closeLightbox();
            return;
          }
          setChromeVisible((v) => !v);
        }}
        onWheel={handleStageWheel}
        onTouchStart={(e) => {
          if (e.touches.length === 2) {
            const dx = e.touches[0]!.clientX - e.touches[1]!.clientX;
            const dy = e.touches[0]!.clientY - e.touches[1]!.clientY;
            pinchDistRef.current = { dist: Math.hypot(dx, dy) || 1, startScale: scaleRef.current };
          }
        }}
        onTouchMove={(e) => {
          if (e.touches.length === 2 && pinchDistRef.current) {
            if (e.cancelable) e.preventDefault();
            const dx = e.touches[0]!.clientX - e.touches[1]!.clientX;
            const dy = e.touches[0]!.clientY - e.touches[1]!.clientY;
            const cur = Math.hypot(dx, dy) || 1;
            const cx = (e.touches[0]!.clientX + e.touches[1]!.clientX) / 2;
            const cy = (e.touches[0]!.clientY + e.touches[1]!.clientY) / 2;
            applyScaleAtFocal(
              pinchDistRef.current.startScale * (cur / pinchDistRef.current.dist),
              cx,
              cy,
              false,
            );
          }
        }}
        onTouchEnd={() => {
          pinchDistRef.current = null;
        }}
        onPointerDown={handleViewportPointerDown}
        onPointerMove={handleViewportPointerMove}
        onPointerUp={(e) => handleViewportPointerUpOrCancel(e, false)}
        onPointerCancel={(e) => handleViewportPointerUpOrCancel(e, true)}
      >
        {showFloatingChrome && totalImages > 1 && (
          <button
            type="button"
            data-testid="lightbox-prev-btn"
            onClick={(e) => {
              e.stopPropagation();
              navigateToIndex(currentIdx - 1, -1);
            }}
            className="absolute left-3.5 z-20 w-9 h-9 rounded-full bg-black/[0.06] hover:bg-black/[0.13] dark:bg-white/[0.12] dark:hover:bg-white/[0.22] text-[#1C1C1E] dark:text-white backdrop-blur-md flex items-center justify-center cursor-pointer transition hover:scale-105"
            aria-label="Previous"
          >
            <ChevronLeft className="w-5 h-5" />
          </button>
        )}

        {isVideo && currentResolvedSrc ? (
          <div className="relative w-full h-full min-h-0 flex items-center justify-center">
            <video
              ref={videoRef}
              data-testid="lightbox-video-player"
              src={currentResolvedSrc}
              poster={current.posterUrl}
              controls
              autoPlay
              playsInline
              loop={videoLoop}
              muted={videoMuted}
              onPlay={() => setVideoPaused(false)}
              onPause={() => setVideoPaused(true)}
              onVolumeChange={(e) => setVideoMuted(e.currentTarget.muted)}
              onLoadedMetadata={(e) => {
                e.currentTarget.playbackRate = videoRate;
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setMediaMenu({ x: e.clientX, y: e.clientY });
              }}
              onError={() => {
                if (
                  !current?.agentId ||
                  !current?.path ||
                  videoFallbackTriedRef.current.has(currentKey)
                ) {
                  return;
                }
                const sessionId = lightboxSessionRef.current;
                const reqKey = currentKey;
                videoFallbackTriedRef.current.add(reqKey);
                setVideoFallbackLoading(true);
                void loadAttachmentBlobUrlViaChunks(current.agentId, current.path)
                  .then((blobUrl) => {
                    if (!blobUrl) return;
                    if (sessionId !== lightboxSessionRef.current || !lightboxRef.current) {
                      revokeUnusedLightboxBlobs([blobUrl], lightboxRef.current?.images ?? []);
                      return;
                    }
                    if (blobUrl.startsWith('blob:')) {
                      createdBlobUrlsRef.current.add(blobUrl);
                    }
                    upsertResolvedEntry(reqKey, blobUrl, new Set([reqKey]));
                  })
                  .finally(() => {
                    if (sessionId === lightboxSessionRef.current) {
                      setVideoFallbackLoading(false);
                    }
                  });
              }}
              onClick={(e) => e.stopPropagation()}
              onDoubleClick={(e) => {
                const vRect = e.currentTarget.getBoundingClientRect();
                if (e.clientY >= vRect.bottom - 52) return;
                e.stopPropagation();
                if (scaleRef.current > MIN_SCALE) {
                  resetTransform(true);
                } else {
                  applyScaleAtFocal(2, e.clientX, e.clientY, true);
                }
              }}
              style={{
                transform: `translate3d(${pan.x + dragOffsetX + slideEnterOffsetX}px, ${pan.y + dismissOffsetY}px, 0) scale(${scale * dismissScale})`,
                transition: !gestureActive && animatedTransform ? ANIM_EASE : 'none',
              }}
              className={`${
                videoFillMode === 'wide'
                  ? 'max-w-[calc(100vw-32px)] max-h-[calc(100vh-148px)]'
                  : 'max-w-[calc(100vw-96px)] max-h-[calc(100vh-196px)]'
              } w-auto h-auto object-contain rounded-[12px] bg-black shadow-[0_12px_40px_rgba(0,0,0,0.28)]`}
            />
            {videoFallbackLoading && (
              <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
                <Loader2 className="w-7 h-7 text-white animate-spin" />
              </div>
            )}
          </div>
        ) : currentResolvedSrc ? (
          <img
            ref={mediaRef}
            src={currentResolvedSrc}
            alt={current.name}
            draggable={false}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setMediaMenu({ x: e.clientX, y: e.clientY });
            }}
            onLoad={(e) => {
              const img = e.currentTarget;
              if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                setNaturalSize({ w: img.naturalWidth, h: img.naturalHeight });
              }
            }}
            onClick={(e) => {
              e.stopPropagation();
              if (gestureRef.current.moved) return;
              if (e.altKey) {
                applyScaleAtFocal(scaleRef.current / CLICK_ZOOM_FACTOR, e.clientX, e.clientY, true);
              } else if (scaleRef.current >= MAX_SCALE || scaleRef.current > MIN_SCALE + 0.05) {
                resetTransform(true);
              } else {
                applyScaleAtFocal(scaleRef.current * CLICK_ZOOM_FACTOR, e.clientX, e.clientY, true);
              }
            }}
            style={{
              transform: `translate3d(${effectiveTx}px, ${effectiveTy}px, 0) scale(${effectiveScale})`,
              transition: !gestureActive && animatedTransform ? ANIM_EASE : 'none',
              ...(isTinyBitmap
                ? { minWidth: `${Math.min(240, naturalSize!.w * 2)}px`, imageRendering: 'auto' as const }
                : {}),
            }}
            className={`max-w-[calc(100vw-96px)] max-h-[calc(100vh-190px)] rounded-[10px] object-contain shadow-[0_8px_30px_rgba(0,0,0,0.12)] dark:shadow-[0_14px_44px_rgba(0,0,0,0.5)] ${
              gestureActive ? 'cursor-grabbing' : 'cursor-grab'
            }`}
          />
        ) : (
          <div
            data-testid="lightbox-loading"
            aria-busy="true"
            aria-label={bi('加载中', 'Loading', lang)}
            className="flex items-center justify-center text-[var(--rok-text-muted)]"
          >
            <Loader2 className="w-6 h-6 animate-spin" />
          </div>
        )}

        {showFloatingChrome && totalImages > 1 && (
          <button
            type="button"
            data-testid="lightbox-next-btn"
            onClick={(e) => {
              e.stopPropagation();
              navigateToIndex(currentIdx + 1, 1);
            }}
            className="absolute right-3.5 z-20 w-9 h-9 rounded-full bg-black/[0.06] hover:bg-black/[0.13] dark:bg-white/[0.12] dark:hover:bg-white/[0.22] text-[#1C1C1E] dark:text-white backdrop-blur-md flex items-center justify-center cursor-pointer transition hover:scale-105"
            aria-label="Next"
          >
            <ChevronRight className="w-5 h-5" />
          </button>
        )}
      </div>

      {/* Floating bottom dock: caption, quick-reply pill, and upstream 48x48 filmstrip with minimap */}
      {showFloatingChrome && (current.caption || targetAgentId || totalImages > 1) && (
        <div
          className="pb-4 px-4 flex flex-col items-center gap-2.5 w-full max-w-[760px] mx-auto pointer-events-none z-20"
          onClick={(e) => e.stopPropagation()}
        >
          {current.caption && (
            <div
              data-testid="lightbox-caption"
              className="pointer-events-auto max-w-lg px-3.5 py-1.5 rounded-2xl bg-black/[0.06] dark:bg-white/[0.10] backdrop-blur-md text-[12px] leading-[1.45] text-[#3A3A3C] dark:text-white/90 text-center whitespace-pre-wrap break-words line-clamp-3"
            >
              {current.caption}
            </div>
          )}

          {selectMode && totalImages >= 2 && (
            <div
              data-testid="lightbox-batch-bar"
              className="pointer-events-auto flex flex-wrap items-center justify-center gap-2 px-3 py-2 rounded-full bg-white/90 dark:bg-[#1C1C1E]/90 border border-black/[0.08] dark:border-white/[0.14] shadow-[0_6px_24px_rgba(0,0,0,0.12)] backdrop-blur-md text-[12px]"
            >
              <button
                type="button"
                data-testid="lightbox-select-all-btn"
                onClick={handleToggleSelectAll}
                className="h-7 px-2.5 rounded-full bg-black/[0.06] hover:bg-black/[0.12] dark:bg-white/[0.11] dark:hover:bg-white/[0.20] text-[#1C1C1E] dark:text-white font-medium cursor-pointer transition"
              >
                {selectedIndices.size >= selectableImageIndices.length
                  ? bi('取消全选', 'Clear all', lang)
                  : bi('全选', 'Select all', lang)}
              </button>
              <span className="text-[#3A3A3C] dark:text-white/80 font-medium tabular-nums px-1">
                {bi(
                  `已选 ${selectedIndices.size}/${selectableImageIndices.length} 张`,
                  `${selectedIndices.size}/${selectableImageIndices.length} selected`,
                  lang,
                )}
              </span>
              <button
                type="button"
                data-testid="lightbox-download-selected-btn"
                disabled={downloading || selectedIndices.size === 0}
                onClick={() =>
                  void handleDirectDownload(
                    lightbox.images.filter((_, i) => selectedIndices.has(i)),
                  )
                }
                className="h-7 px-3 rounded-full bg-[#1C1C1E] text-white dark:bg-white dark:text-[#1C1C1E] font-semibold inline-flex items-center gap-1 cursor-pointer disabled:opacity-40 transition"
              >
                <Download className="w-3.5 h-3.5" />
                <span>
                  {batchProgress
                    ? `${batchProgress.done}/${batchProgress.total}`
                    : bi(`直接下载 (${selectedIndices.size})`, `Download (${selectedIndices.size})`, lang)}
                </span>
              </button>
              <button
                type="button"
                data-testid="lightbox-zip-selected-btn"
                disabled={downloading || selectedIndices.size === 0}
                onClick={() =>
                  void handleBatchZip(
                    lightbox.images.filter((_, i) => selectedIndices.has(i)),
                  )
                }
                className="h-7 px-2.5 rounded-full bg-black/[0.06] hover:bg-black/[0.12] dark:bg-white/[0.11] dark:hover:bg-white/[0.20] text-[#1C1C1E] dark:text-white font-medium inline-flex items-center gap-1 cursor-pointer disabled:opacity-40 transition"
              >
                <FolderDown className="w-3.5 h-3.5" />
                <span>{bi(`打包 ZIP (${selectedIndices.size})`, `ZIP (${selectedIndices.size})`, lang)}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setSelectMode(false);
                  setSelectedIndices(new Set());
                }}
                className="h-7 px-2.5 rounded-full hover:bg-black/[0.06] dark:hover:bg-white/[0.12] text-[#3A3A3C] dark:text-white/80 font-medium cursor-pointer transition"
              >
                {bi('完成', 'Done', lang)}
              </button>
            </div>
          )}

          {targetAgentId && !selectMode && (
            <form
              data-testid="lightbox-quick-message-bar"
              onSubmit={handleSendQuickMessage}
              className="pointer-events-auto w-full max-w-[520px] flex items-center gap-1.5 p-1 pl-3.5 rounded-full bg-white/85 dark:bg-white/[0.09] border border-black/[0.08] dark:border-white/[0.14] shadow-[0_4px_18px_rgba(0,0,0,0.06)] dark:shadow-none backdrop-blur-md"
            >
              <input
                type="text"
                data-testid="lightbox-quick-message-input"
                value={quickPrompt}
                onChange={(e) => setQuickPrompt(e.target.value)}
                placeholder={
                  isVideo
                    ? bi('针对这段视频发消息…', 'Message about video…', lang)
                    : bi('针对这张图片发消息…', 'Message about image…', lang)
                }
                className="flex-1 h-8 bg-transparent text-[13px] text-[#1C1C1E] dark:text-white placeholder:text-[#8E8E93] dark:placeholder:text-white/50 outline-none"
              />
              <button
                type="submit"
                data-testid="lightbox-quick-message-send"
                disabled={!quickPrompt.trim() || sendingQuick}
                className="h-8 px-3.5 rounded-full bg-[#1C1C1E] text-white dark:bg-white dark:text-[#1C1C1E] text-[12px] font-semibold inline-flex items-center gap-1 cursor-pointer disabled:opacity-35 transition"
              >
                <Send className="w-3 h-3" />
                <span>{bi('发送', 'Send', lang)}</span>
              </button>
            </form>
          )}

          {totalImages > 1 && (
            <div className="pointer-events-auto max-w-full flex items-center justify-center gap-2 overflow-x-auto py-1 px-2 rok-no-scrollbar">
              {lightbox.images.map((item, idx) => {
                const key = `${item.id}:${item.path ?? item.src}`;
                const thumb = resolvedMap[key] || item.src;
                const active = idx === currentIdx;
                const isSelected = selectMode && selectedIndices.has(idx);
                const isVideoItem = item.kind === 'video';
                return (
                  <button
                    key={key}
                    ref={active ? activeThumbRef : null}
                    type="button"
                    data-testid={`lightbox-thumb-${idx}`}
                    aria-label={item.name}
                    aria-current={active || undefined}
                    aria-pressed={selectMode ? isSelected : undefined}
                    onClick={() => {
                      if (selectMode && !isVideoItem) {
                        setSelectedIndices((prev) => {
                          const next = new Set(prev);
                          if (next.has(idx)) next.delete(idx);
                          else next.add(idx);
                          return next;
                        });
                      }
                      navigateToIndex(idx);
                    }}
                    className={`relative w-12 h-12 rounded-[8px] overflow-hidden transition shrink-0 cursor-pointer bg-black/[0.06] dark:bg-white/[0.08] ${
                      selectMode && isSelected
                        ? 'ring-2 ring-[#0A84FF] ring-offset-2 ring-offset-[#F6F6F8] dark:ring-offset-[#161618] scale-[1.04]'
                        : active
                          ? 'ring-2 ring-[#1C1C1E] dark:ring-white ring-offset-2 ring-offset-[#F6F6F8] dark:ring-offset-[#161618] scale-[1.04]'
                          : 'opacity-55 hover:opacity-90'
                    }`}
                  >
                    {thumb ? (
                      <img src={thumb} alt="" className="w-full h-full object-cover" />
                    ) : (
                      <span className="w-full h-full block rok-shimmer" aria-hidden="true" />
                    )}
                    {selectMode && !isVideoItem && (
                      <span
                        aria-hidden="true"
                        className={`absolute top-1 right-1 w-4 h-4 rounded-full flex items-center justify-center border transition ${
                          isSelected
                            ? 'bg-[#0A84FF] border-white text-white shadow-xs'
                            : 'bg-black/45 border-white/80 text-transparent'
                        }`}
                      >
                        <Check className="w-2.5 h-2.5 stroke-[3]" />
                      </span>
                    )}
                    {active && minimapRect && !selectMode && (
                      <span
                        aria-hidden="true"
                        data-testid="lightbox-minimap-frame"
                        style={{
                          left: `${minimapRect.leftPct}%`,
                          top: `${minimapRect.topPct}%`,
                          width: `${minimapRect.widthPct}%`,
                          height: `${minimapRect.heightPct}%`,
                        }}
                        className="absolute border-[1.5px] border-white rounded-[3px] shadow-[0_0_0_999px_rgba(0,0,0,0.42)] pointer-events-none"
                      />
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
      <MediaContextMenu
        open={mediaMenu !== null}
        x={mediaMenu?.x ?? 0}
        y={mediaMenu?.y ?? 0}
        onClose={() => setMediaMenu(null)}
        testId="lightbox-media-context-menu"
        items={
          (isVideo
            ? [
                {
                  id: 'play-pause',
                  label: videoPaused ? bi('播放', 'Play', lang) : bi('暂停', 'Pause', lang),
                  icon: videoPaused ? <Play className="w-3.5 h-3.5" /> : <Pause className="w-3.5 h-3.5" />,
                  onSelect: () => {
                    const v = videoRef.current;
                    if (!v) return;
                    if (v.paused) void v.play().catch(() => undefined);
                    else v.pause();
                  },
                },
                {
                  id: 'mute',
                  label: videoMuted ? bi('取消静音', 'Unmute', lang) : bi('静音', 'Mute', lang),
                  icon: videoMuted ? <Volume2 className="w-3.5 h-3.5" /> : <VolumeX className="w-3.5 h-3.5" />,
                  onSelect: () => setVideoMuted((m) => !m),
                },
                {
                  id: 'loop',
                  label: bi('循环播放', 'Loop', lang),
                  icon: <Repeat className="w-3.5 h-3.5" />,
                  checked: videoLoop,
                  onSelect: () => setVideoLoop((v) => !v),
                },
                { id: 'sep-spd', separator: true },
                ...([0.5, 1, 1.25, 1.5, 2] as const).map((spd) => ({
                  id: `speed-${spd}`,
                  label: bi(`倍速 ${spd}x`, `Speed ${spd}x`, lang),
                  checked: videoRate === spd,
                  onSelect: () => setVideoRate(spd),
                })),
                ...(typeof document !== 'undefined' && document.pictureInPictureEnabled
                  ? [
                      {
                        id: 'pip',
                        label: bi('画中画', 'Picture-in-Picture', lang),
                        icon: <PictureInPicture2 className="w-3.5 h-3.5" />,
                        onSelect: () => {
                          const v = videoRef.current;
                          if (v && typeof v.requestPictureInPicture === 'function') {
                            void v.requestPictureInPicture().catch(() => undefined);
                          }
                        },
                      },
                    ]
                  : []),
                { id: 'sep-act', separator: true },
                {
                  id: 'save',
                  label: bi('保存视频', 'Save video', lang),
                  icon: <Download className="w-3.5 h-3.5" />,
                  onSelect: () => void handleDownloadOne(),
                },
                {
                  id: 'close',
                  label: bi('关闭预览', 'Close preview', lang),
                  icon: <X className="w-3.5 h-3.5" />,
                  onSelect: closeLightbox,
                },
              ]
            : [
                {
                  id: 'copy',
                  label: bi('复制图片', 'Copy image', lang),
                  icon: <Copy className="w-3.5 h-3.5" />,
                  onSelect: () => void handleCopyImage(),
                },
                {
                  id: 'save',
                  label: bi('保存图片', 'Save image', lang),
                  icon: <Download className="w-3.5 h-3.5" />,
                  onSelect: () => void handleDownloadOne(),
                },
                {
                  id: 'forward',
                  label: bi('转发给 Bot', 'Forward to Bot', lang),
                  icon: <Forward className="w-3.5 h-3.5" />,
                  disabled: forwardTargets.length === 0,
                  onSelect: () => setForwardOpen(true),
                },
                {
                  id: 'zoom-toggle',
                  label: scale > MIN_SCALE ? bi('重置缩放', 'Reset zoom', lang) : bi('放大至 200%', 'Zoom to 200%', lang),
                  icon: scale > MIN_SCALE ? <RotateCcw className="w-3.5 h-3.5" /> : <ZoomIn className="w-3.5 h-3.5" />,
                  onSelect: () => {
                    if (scale > MIN_SCALE) resetTransform(true);
                    else applyScaleAtFocal(2, undefined, undefined, true);
                  },
                },
                { id: 'sep-close', separator: true },
                {
                  id: 'close',
                  label: bi('关闭预览', 'Close preview', lang),
                  icon: <X className="w-3.5 h-3.5" />,
                  onSelect: closeLightbox,
                },
              ]) as MediaContextMenuItem[]
        }
      />
    </div>
  );
};

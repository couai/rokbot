import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowUpRight,
  Check,
  Eraser,
  PenTool,
  Square,
  Undo2,
  X,
} from 'lucide-react';
import { bi, type Lang } from '@/lib/i18n';
import type { DesktopTeachAnnotationStroke } from '@/transport/desktop-bridge';

export type TeachAnnotationTool = 'pen' | 'arrow' | 'rect';
export type TeachAnnotationStroke = DesktopTeachAnnotationStroke;

export interface TeachCursorPoint {
  nx: number;
  ny: number;
}

const SWATCHES = ['#EF4444', '#F59E0B', '#2563EB'] as const;

function drawStrokeOnCtx(
  ctx: CanvasRenderingContext2D,
  stroke: TeachAnnotationStroke,
  w: number,
  h: number,
) {
  if (!stroke.points || stroke.points.length === 0) return;
  const color = stroke.color || '#EF4444';
  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = Math.max(3, Math.round(Math.min(w, h) * 0.0045));
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  const toPx = (pt: { x: number; y: number }) => ({
    x: pt.x * w,
    y: pt.y * h,
  });

  if (stroke.tool === 'pen') {
    const p0 = toPx(stroke.points[0]!);
    ctx.beginPath();
    ctx.moveTo(p0.x, p0.y);
    if (stroke.points.length === 1) {
      ctx.arc(p0.x, p0.y, ctx.lineWidth * 0.7, 0, Math.PI * 2);
      ctx.fill();
    } else {
      for (let i = 1; i < stroke.points.length; i++) {
        const pi = toPx(stroke.points[i]!);
        ctx.lineTo(pi.x, pi.y);
      }
      ctx.stroke();
    }
  } else if (stroke.tool === 'arrow') {
    const start = toPx(stroke.points[0]!);
    const end = toPx(stroke.points[stroke.points.length - 1]!);
    ctx.beginPath();
    ctx.moveTo(start.x, start.y);
    ctx.lineTo(end.x, end.y);
    ctx.stroke();

    const angle = Math.atan2(end.y - start.y, end.x - start.x);
    const headLen = Math.max(14, ctx.lineWidth * 4);
    ctx.beginPath();
    ctx.moveTo(end.x, end.y);
    ctx.lineTo(
      end.x - headLen * Math.cos(angle - Math.PI / 6),
      end.y - headLen * Math.sin(angle - Math.PI / 6),
    );
    ctx.moveTo(end.x, end.y);
    ctx.lineTo(
      end.x - headLen * Math.cos(angle + Math.PI / 6),
      end.y - headLen * Math.sin(angle + Math.PI / 6),
    );
    ctx.stroke();
  } else if (stroke.tool === 'rect') {
    const start = toPx(stroke.points[0]!);
    const end = toPx(stroke.points[stroke.points.length - 1]!);
    const x = Math.min(start.x, end.x);
    const y = Math.min(start.y, end.y);
    const rw = Math.abs(end.x - start.x);
    const rh = Math.abs(end.y - start.y);
    ctx.fillStyle = `${color}22`;
    ctx.fillRect(x, y, rw, rh);
    ctx.strokeRect(x, y, rw, rh);
  }

  ctx.restore();
}

function drawCursorRingOnCtx(
  ctx: CanvasRenderingContext2D,
  cursor: { nx?: number; ny?: number },
  w: number,
  h: number,
) {
  if (typeof cursor.nx !== 'number' || typeof cursor.ny !== 'number') return;
  const cx = (cursor.nx / 999) * w;
  const cy = (cursor.ny / 999) * h;
  const r = Math.max(12, Math.round(Math.min(w, h) * 0.018));
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.strokeStyle = '#FFFFFF';
  ctx.lineWidth = 5;
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.strokeStyle = '#EF4444';
  ctx.lineWidth = 2.5;
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(cx, cy, 3.5, 0, Math.PI * 2);
  ctx.fillStyle = '#EF4444';
  ctx.fill();
  ctx.restore();
}

/**
 * Composites user drawing annotations and an optional cursor target ring onto
 * the captured base screenshot so multimodal models see exact visual pointers.
 */
export async function compositeAnnotatedFrame(
  baseDataUrl: string,
  strokes: readonly TeachAnnotationStroke[],
  cursor?: { nx?: number; ny?: number },
): Promise<string> {
  if (typeof document === 'undefined' || typeof Image === 'undefined') {
    return baseDataUrl;
  }
  if (!baseDataUrl || (strokes.length === 0 && !cursor)) {
    return baseDataUrl;
  }
  return await new Promise<string>((resolve) => {
    let settled = false;
    const finish = (value: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(fallbackTimer);
      resolve(value);
    };
    const isJsdom = typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent);
    const fallbackTimer = setTimeout(() => finish(baseDataUrl), isJsdom ? 150 : 3000);
    const img = new Image();
    img.onload = () => {
      try {
        const maxEdge = 1280;
        const scale = Math.min(1, maxEdge / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
        const cw = Math.max(1, Math.round((img.naturalWidth || 1280) * scale));
        const ch = Math.max(1, Math.round((img.naturalHeight || 720) * scale));
        const canvas = document.createElement('canvas');
        canvas.width = cw;
        canvas.height = ch;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          finish(baseDataUrl);
          return;
        }
        ctx.drawImage(img, 0, 0, cw, ch);
        for (const stroke of strokes) {
          drawStrokeOnCtx(ctx, stroke, cw, ch);
        }
        if (cursor) {
          drawCursorRingOnCtx(ctx, cursor, cw, ch);
        }
        const out = canvas.toDataURL('image/jpeg', 0.76);
        finish(out.startsWith('data:image/') ? out : baseDataUrl);
      } catch {
        finish(baseDataUrl);
      }
    };
    img.onerror = () => finish(baseDataUrl);
    img.src = baseDataUrl;
  });
}

export interface TeachAnnotationCanvasProps {
  mode: 'modal' | 'overlay';
  lang: Lang;
  backgroundImageUrl?: string | null;
  title?: string;
  onCancel: () => void;
  onSubmit: (payload: { strokes: TeachAnnotationStroke[]; caption?: string }) => void;
}

export const TeachAnnotationCanvas: React.FC<TeachAnnotationCanvasProps> = ({
  mode,
  lang,
  backgroundImageUrl,
  title,
  onCancel,
  onSubmit,
}) => {
  const [tool, setTool] = useState<TeachAnnotationTool>('arrow');
  const [color, setColor] = useState<string>(SWATCHES[0]);
  const [strokes, setStrokes] = useState<TeachAnnotationStroke[]>([]);
  const [activeStroke, setActiveStroke] = useState<TeachAnnotationStroke | null>(null);
  const [caption, setCaption] = useState('');
  const [cursorNorm, setCursorNorm] = useState<TeachCursorPoint | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const drawingRef = useRef<TeachAnnotationStroke | null>(null);

  const redraw = useCallback(
    (allStrokes: TeachAnnotationStroke[], draft: TeachAnnotationStroke | null) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const rect = canvas.getBoundingClientRect();
      const width = Math.max(1, Math.round(rect.width || canvas.width || 1280));
      const height = Math.max(1, Math.round(rect.height || canvas.height || 720));
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.clearRect(0, 0, width, height);
      for (const s of allStrokes) {
        drawStrokeOnCtx(ctx, s, width, height);
      }
      if (draft) {
        drawStrokeOnCtx(ctx, draft, width, height);
      }
    },
    [],
  );

  useEffect(() => {
    redraw(strokes, activeStroke);
  }, [strokes, activeStroke, redraw]);

  useEffect(() => {
    const onResize = () => redraw(strokes, activeStroke);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [strokes, activeStroke, redraw]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCancel();
      } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey || document.activeElement?.tagName !== 'INPUT')) {
        e.preventDefault();
        onSubmit({ strokes, ...(caption.trim() ? { caption: caption.trim() } : {}) });
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        setStrokes((prev) => prev.slice(0, -1));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [caption, onCancel, onSubmit, strokes]);

  const getNormalizedPoint = (e: React.PointerEvent<HTMLCanvasElement>): { x: number; y: number } => {
    const rect = e.currentTarget.getBoundingClientRect();
    const w = rect.width > 0 ? rect.width : 1280;
    const h = rect.height > 0 ? rect.height : 720;
    const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / w));
    const y = Math.max(0, Math.min(1, (e.clientY - rect.top) / h));
    setCursorNorm({ nx: Math.round(x * 999), ny: Math.round(y * 999) });
    return { x, y };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (typeof e.button === 'number' && e.button !== 0) return;
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {
      // ignore synthetic events
    }
    const pt = getNormalizedPoint(e);
    const next: TeachAnnotationStroke = { tool, color, points: [pt] };
    drawingRef.current = next;
    setActiveStroke(next);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const pt = getNormalizedPoint(e);
    const cur = drawingRef.current;
    if (!cur) return;
    const updated: TeachAnnotationStroke =
      cur.tool === 'pen'
        ? { ...cur, points: [...cur.points, pt] }
        : { ...cur, points: [cur.points[0]!, pt] };
    drawingRef.current = updated;
    setActiveStroke(updated);
  };

  const handlePointerUp = () => {
    const cur = drawingRef.current;
    if (!cur) return;
    drawingRef.current = null;
    setActiveStroke(null);
    setStrokes((prev) => [...prev, cur]);
  };

  return (
    <div
      data-testid="teach-annotation-canvas"
      className={
        mode === 'overlay'
          ? 'fixed inset-0 z-[9999] bg-black/[0.08] select-none overflow-hidden'
          : 'fixed inset-0 z-[9999] bg-black/80 backdrop-blur-xs flex items-center justify-center p-4 select-none'
      }
    >
      <div
        ref={stageRef}
        className={
          mode === 'overlay'
            ? 'relative w-full h-full'
            : 'relative w-full max-w-[1180px] aspect-video max-h-[82vh] rounded-[16px] overflow-hidden border border-white/20 bg-black shadow-2xl'
        }
      >
        {mode === 'modal' && backgroundImageUrl && (
          <img
            src={backgroundImageUrl}
            alt={title || 'Captured frame'}
            draggable={false}
            className="w-full h-full object-contain pointer-events-none"
          />
        )}

        <canvas
          ref={canvasRef}
          data-testid="teach-annotation-surface"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          className="absolute inset-0 w-full h-full cursor-crosshair touch-none"
        />

        {/* Floating compact drawing toolbar */}
        <div
          data-testid="teach-annotation-toolbar"
          className="absolute top-4 left-1/2 -translate-x-1/2 flex flex-wrap items-center gap-1.5 px-3 py-2 rounded-full bg-[#18181B]/92 border border-white/15 text-white shadow-xl backdrop-blur-md max-w-[95vw]"
        >
          <div className="flex items-center gap-0.5 pr-2 border-r border-white/15">
            <button
              type="button"
              data-testid="teach-tool-pen"
              aria-pressed={tool === 'pen'}
              onClick={() => setTool('pen')}
              title={bi('画笔', 'Pen', lang)}
              className={`w-7 h-7 rounded-full flex items-center justify-center cursor-pointer transition ${
                tool === 'pen' ? 'bg-white text-black' : 'hover:bg-white/15 text-white/80'
              }`}
            >
              <PenTool className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              data-testid="teach-tool-arrow"
              aria-pressed={tool === 'arrow'}
              onClick={() => setTool('arrow')}
              title={bi('箭头', 'Arrow', lang)}
              className={`w-7 h-7 rounded-full flex items-center justify-center cursor-pointer transition ${
                tool === 'arrow' ? 'bg-white text-black' : 'hover:bg-white/15 text-white/80'
              }`}
            >
              <ArrowUpRight className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              data-testid="teach-tool-rect"
              aria-pressed={tool === 'rect'}
              onClick={() => setTool('rect')}
              title={bi('框选', 'Rectangle', lang)}
              className={`w-7 h-7 rounded-full flex items-center justify-center cursor-pointer transition ${
                tool === 'rect' ? 'bg-white text-black' : 'hover:bg-white/15 text-white/80'
              }`}
            >
              <Square className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="flex items-center gap-1 pr-2 border-r border-white/15">
            {SWATCHES.map((sw) => (
              <button
                key={sw}
                type="button"
                aria-label={`Color ${sw}`}
                aria-pressed={color === sw}
                onClick={() => setColor(sw)}
                className={`w-5 h-5 rounded-full cursor-pointer border-2 transition ${
                  color === sw ? 'border-white scale-110' : 'border-transparent opacity-80'
                }`}
                style={{ backgroundColor: sw }}
              />
            ))}
          </div>

          <button
            type="button"
            data-testid="teach-annotation-undo"
            disabled={strokes.length === 0}
            onClick={() => setStrokes((prev) => prev.slice(0, -1))}
            title={bi('撤销', 'Undo', lang)}
            className="w-7 h-7 rounded-full flex items-center justify-center hover:bg-white/15 disabled:opacity-35 cursor-pointer"
          >
            <Undo2 className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            data-testid="teach-annotation-clear"
            disabled={strokes.length === 0}
            onClick={() => setStrokes([])}
            title={bi('清空', 'Clear', lang)}
            className="w-7 h-7 rounded-full flex items-center justify-center hover:bg-white/15 disabled:opacity-35 cursor-pointer"
          >
            <Eraser className="w-3.5 h-3.5" />
          </button>

          <input
            type="text"
            data-testid="teach-annotation-caption"
            value={caption}
            onChange={(e) => setCaption(e.target.value)}
            placeholder={bi('说明你指点的意图（可选）', 'Add step note (optional)…', lang)}
            className="h-7 w-44 px-2.5 rounded-full bg-white/12 text-[12px] text-white placeholder:text-white/50 outline-none focus:ring-1 focus:ring-white/40"
          />

          {cursorNorm && (
            <span
              data-testid="teach-annotation-coords"
              className="text-[10.5px] font-mono tabular-nums text-white/70 px-1.5"
            >
              ({cursorNorm.nx}, {cursorNorm.ny})
            </span>
          )}

          <button
            type="button"
            data-testid="teach-annotation-submit"
            onClick={() =>
              onSubmit({ strokes, ...(caption.trim() ? { caption: caption.trim() } : {}) })
            }
            className="h-7 px-3 rounded-full bg-[#EF4444] hover:bg-[#DC2626] text-white text-[12px] font-semibold inline-flex items-center gap-1 cursor-pointer transition"
          >
            <Check className="w-3.5 h-3.5" />
            <span>{bi('拍下标注', 'Capture', lang)}</span>
          </button>
          <button
            type="button"
            data-testid="teach-annotation-cancel"
            onClick={onCancel}
            title={bi('取消', 'Cancel', lang)}
            className="w-7 h-7 rounded-full hover:bg-white/15 flex items-center justify-center cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
};

import React, { useEffect, useId, useRef, useState } from 'react';
import {
  DEFAULT_BOT_AVATAR_STYLE,
  type BotAvatarStyleId,
} from '@rokbot/design-tokens';
import type { AgentSummary } from '@rokbot/protocol';
import { api } from '@/transport';
import { useUiStore } from '@/stores/ui-store';
import {
  getAvatarShapePath,
  resolveAvatarColorHex,
  resolveAvatarShape,
  type OrganicAvatarShapeId,
} from '@/lib/avatar-shapes';

export type BotLivingState =
  | 'idle'
  | 'listening'
  | 'thinking'
  | 'working'
  | 'streaming'
  | 'searching'
  | 'waiting'
  | 'spawning'
  | 'blocked'
  | 'drowsy'
  | 'finished'
  | 'failed';

export type PokeEffect = 'spin' | 'bounce' | 'nod';
export const POKE_CYCLE: readonly PokeEffect[] = ['spin', 'bounce', 'nod'];

let cachedReducedMotion: boolean | null = null;
let reducedMotionListenerInstalled = false;

function getPrefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || !window.matchMedia) return false;
  if (cachedReducedMotion === null) {
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    cachedReducedMotion = Boolean(mq?.matches);
    if (!reducedMotionListenerInstalled && mq) {
      reducedMotionListenerInstalled = true;
      const onChange = (e: MediaQueryListEvent) => {
        cachedReducedMotion = e.matches;
      };
      if (typeof mq.addEventListener === 'function') {
        mq.addEventListener('change', onChange);
      } else if (typeof (mq as { addListener?: (cb: (e: MediaQueryListEvent) => void) => void }).addListener === 'function') {
        (mq as { addListener: (cb: (e: MediaQueryListEvent) => void) => void }).addListener(onChange);
      }
    }
  }
  return cachedReducedMotion;
}

export function nextPokeEffect(pokeCount: number): PokeEffect {
  const idx = Math.max(0, pokeCount - 1) % POKE_CYCLE.length;
  return POKE_CYCLE[idx]!;
}

export interface LivingAvatarProps {
  id: string;
  name: string;
  avatarStyle?: BotAvatarStyleId | string | null;
  avatarUrl?: string | null;
  avatarDataUrl?: string | null;
  avatarVersion?: string | number | null;
  avatarColor?: string | null;
  /** Organic silhouette: blob | cloud | hex | heart | star | tile (default: blob). */
  avatarShape?: string | null;
  size?: number;
  isGroup?: boolean;
  memberAgents?: AgentSummary[];
  showRunningDot?: boolean;
  showPendingDot?: boolean;
  thinking?: boolean;
  livingState?: BotLivingState;
  /** When false (default), idle avatars render statically without infinite SVG/blink redraws. Active states always animate. */
  idleAnimated?: boolean;
  pokeTrigger?: number;
  onPoke?: () => void;
  dimmed?: boolean;
  /** Gaze target: normalized pointer offset (-1..1) relative to the avatar centre. */
  lookAt?: { x: number; y: number } | null;
  className?: string;
}

const VALID_STYLES = new Set<BotAvatarStyleId>(['orb', 'chassis', 'antenna', 'visor', 'pixel', 'official']);

const SHAPE_EYE_CALIBRATION: Record<
  OrganicAvatarShapeId,
  { cx: number; cy: number; gap: number; scale: number }
> = {
  blob: { cx: 50, cy: 45, gap: 29, scale: 0.98 },
  cloud: { cx: 50, cy: 48, gap: 28, scale: 0.88 },
  square: { cx: 50, cy: 45, gap: 29, scale: 0.96 },
  sparkle: { cx: 50, cy: 48, gap: 25, scale: 0.78 },
  clover: { cx: 50, cy: 48, gap: 28, scale: 0.88 },
  heart: { cx: 48, cy: 43, gap: 26, scale: 0.85 },
  flower: { cx: 50, cy: 48, gap: 28, scale: 0.88 },
  teardrop: { cx: 50, cy: 56, gap: 26, scale: 0.84 },
  tablet: { cx: 50, cy: 46, gap: 28, scale: 0.92 },
  wedge: { cx: 54, cy: 55, gap: 25, scale: 0.82 },
  house: { cx: 52, cy: 52, gap: 26, scale: 0.86 },
  star: { cx: 50, cy: 48, gap: 25, scale: 0.78 },
  hex: { cx: 50, cy: 46, gap: 28, scale: 0.90 },
  squircle: { cx: 50, cy: 45, gap: 29, scale: 0.98 },
  pebble: { cx: 49, cy: 45, gap: 29, scale: 0.96 },
  shield: { cx: 50, cy: 44, gap: 27, scale: 0.88 },
  gem: { cx: 50, cy: 48, gap: 26, scale: 0.85 },
  dome: { cx: 50, cy: 52, gap: 28, scale: 0.90 },
  leaf: { cx: 52, cy: 48, gap: 26, scale: 0.84 },
  egg: { cx: 50, cy: 52, gap: 27, scale: 0.88 },
  tile: { cx: 50, cy: 45, gap: 29, scale: 0.96 },
};

const EYE_WIDTH = 12.0;
const EYE_HEIGHT = 26.4; // Plump Android-aligned pill proportions (~1:2.2)
const EYE_RX = EYE_WIDTH / 2;

function hashSeed(seed: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0 || 1;
}

function nextSeededUnit(stateRef: React.MutableRefObject<number>): number {
  let x = stateRef.current || 1;
  x ^= x << 13;
  x ^= x >>> 17;
  x ^= x << 5;
  stateRef.current = x >>> 0 || 1;
  return stateRef.current / 0xffffffff;
}

const NO_BLINK_STATES = new Set<BotLivingState>([
  'thinking',
  'searching',
  'waiting',
  'spawning',
  'drowsy',
  'finished',
  'failed',
]);

function useSeededIrregularBlink(seedId: string, state: BotLivingState, enabled: boolean): boolean {
  const [blinking, setBlinking] = useState(false);
  const prngRef = useRef(hashSeed(seedId));

  useEffect(() => {
    prngRef.current = hashSeed(seedId);
  }, [seedId]);

  useEffect(() => {
    if (!enabled || NO_BLINK_STATES.has(state)) {
      setBlinking(false);
      return;
    }

    let cancelled = false;
    let waitTimer: ReturnType<typeof setTimeout> | null = null;
    let closeTimer: ReturnType<typeof setTimeout> | null = null;

    const schedule = () => {
      if (cancelled) return;
      const r = nextSeededUnit(prngRef);
      const isDoubleBlink = r > 0.82;
      const delayMs = isDoubleBlink
        ? 340 + Math.round(nextSeededUnit(prngRef) * 180)
        : 2200 + Math.round(r * 3400);

      waitTimer = setTimeout(() => {
        if (cancelled) return;
        if (typeof document !== 'undefined' && document.hidden) {
          schedule();
          return;
        }
        setBlinking(true);
        closeTimer = setTimeout(() => {
          if (cancelled) return;
          setBlinking(false);
          schedule();
        }, 260);
      }, delayMs);
    };

    schedule();
    return () => {
      cancelled = true;
      if (waitTimer) clearTimeout(waitTimer);
      if (closeTimer) clearTimeout(closeTimer);
    };
  }, [seedId, state, enabled]);

  return blinking;
}

export function resolveAvatarStyle(raw?: string | null, fallback?: BotAvatarStyleId): BotAvatarStyleId {
  if (raw) {
    const normalized = raw.trim().toLowerCase();
    if (VALID_STYLES.has(normalized as BotAvatarStyleId)) {
      return normalized as BotAvatarStyleId;
    }
  }
  return fallback ?? DEFAULT_BOT_AVATAR_STYLE;
}

function resolveBaseHex(raw: string | null | undefined, id: string): string {
  return resolveAvatarColorHex(raw, id);
}

function parseHexRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  if (clean.length !== 6) return [16, 132, 254];
  const n = parseInt(clean, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function mixHex(baseHex: string, targetHex: string, amount: number): string {
  const [br, bg, bb] = parseHexRgb(baseHex);
  const [tr, tg, tb] = parseHexRgb(targetHex);
  const f = Math.max(0, Math.min(1, amount));
  const r = Math.round(br + (tr - br) * f);
  const g = Math.round(bg + (tg - bg) * f);
  const b = Math.round(bb + (tb - bb) * f);
  return `#${((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1)}`;
}

function resolveOrbAccentHex(baseHex: string): string {
  const [r, g, b] = parseHexRgb(baseHex);
  const lum = (r * 299 + g * 587 + b * 114) / 1000;
  const maxC = Math.max(r, g, b);
  const minC = Math.min(r, g, b);
  if (lum < 48 && maxC - minC < 28) {
    return '#38BDF8';
  }
  return mixHex(baseHex, '#FFFFFF', 0.56);
}

const LivingStyleSvg: React.FC<{
  styleId: BotAvatarStyleId;
  baseColor: string;
  shapeId: OrganicAvatarShapeId;
  shapePath: string;
  size: number;
  livingState: BotLivingState;
  blinking: boolean;
  idleAnimated?: boolean;
  lookAt?: { x: number; y: number } | null;
  reducedMotion?: boolean;
}> = ({
  styleId,
  baseColor,
  shapeId,
  shapePath,
  size,
  livingState,
  blinking,
  idleAnimated = false,
  lookAt,
  reducedMotion = false,
}) => {
  const uid = useId().replace(/:/g, '');
  const topColor = mixHex(baseColor, '#FFFBF5', 0.06);
  const botColor = mixHex(baseColor, '#1D1815', 0.10);
  const highlight = mixHex(baseColor, '#FFFDF9', 0.22);

  const cal = SHAPE_EYE_CALIBRATION[shapeId] ?? SHAPE_EYE_CALIBRATION.blob;
  const halfGap = cal.gap / 2;
  const eyeW = EYE_WIDTH;
  const eyeH = EYE_HEIGHT;
  const eyeRx = EYE_RX;
  const eyeScaleY = blinking ? 0.1 : livingState === 'blocked' ? 1.08 : 1;
  const eyeScale = livingState === 'listening' ? cal.scale * 1.06 : cal.scale;
  // Gaze: only the eyes move toward the pointer (body stays still).
  const activeLookAt = reducedMotion ? null : lookAt;
  const gazeX = activeLookAt ? Math.max(-1, Math.min(1, activeLookAt.x)) : 0;
  const gazeY = activeLookAt ? Math.max(-1, Math.min(1, activeLookAt.y)) : 0;
  const eyeShiftX = gazeX * 4.4;
  const eyeShiftY = gazeY * 3.1;
  const gazeStyle: React.CSSProperties | undefined =
    lookAt !== undefined && !reducedMotion
      ? {
          transform: `translate(${eyeShiftX.toFixed(2)}px, ${eyeShiftY.toFixed(2)}px)`,
          transition: 'transform 180ms cubic-bezier(0.22, 1, 0.36, 1)',
        }
      : undefined;

  const isThinkingAnim = livingState === 'thinking' || livingState === 'working' || livingState === 'spawning' || livingState === 'searching' || livingState === 'waiting';
  const isIdle = livingState === 'idle';
  const shouldAnimateIdle = !isIdle || idleAnimated;
  const beaconClass = idleAnimated || !isIdle ? 'rok-living-beacon' : undefined;
  const motionClass =
    livingState === 'streaming'
      ? 'rok-living-sway'
      : isThinkingAnim
        ? 'rok-living-breathe'
        : shouldAnimateIdle
          ? 'rok-living-breathe-idle'
          : '';

  const sharedDefs = (
    <defs>
      <clipPath id={`${uid}-clip`}>
        <path d={shapePath} />
      </clipPath>
      <radialGradient id={`${uid}-body`} cx="38%" cy="30%" r="72%">
        <stop offset="0%" stopColor={topColor} />
        <stop offset="56%" stopColor={baseColor} />
        <stop offset="100%" stopColor={botColor} />
      </radialGradient>
      <radialGradient id={`${uid}-gloss`} cx="36%" cy="28%" r="58%">
        <stop offset="0%" stopColor="#FFFDF9" stopOpacity="0.04" />
        <stop offset="65%" stopColor={highlight} stopOpacity="0.01" />
        <stop offset="100%" stopColor="#FFFDF9" stopOpacity="0" />
      </radialGradient>
    </defs>
  );

  const silhouetteBody = (
    <>
      <path d={shapePath} fill={`url(#${uid}-body)`} />
      <g clipPath={`url(#${uid}-clip)`}>
        <rect x="0" y="0" width="100" height="100" fill={`url(#${uid}-gloss)`} />
        <path
          d={shapePath}
          fill="none"
          stroke="rgba(0,0,0,0.06)"
          strokeWidth="1.2"
          strokeLinejoin="round"
        />
      </g>
    </>
  );

  const renderCalibratedFace = () => {
    if (livingState === 'thinking') {
      return (
        <g data-testid="living-face-thinking" transform={`translate(${cal.cx} ${cal.cy}) scale(${cal.scale})`}>
          <circle className="rok-living-dot-1" cx="-11" cy="0" r="3.4" fill="#FFFFFF" />
          <circle className="rok-living-dot-2" cx="0" cy="0" r="3.4" fill="#FFFFFF" />
          <circle className="rok-living-dot-3" cx="11" cy="0" r="3.4" fill="#FFFFFF" />
        </g>
      );
    }
    if (livingState === 'searching') {
      return (
        <g data-testid="living-face-searching" transform={`translate(${cal.cx} ${cal.cy}) scale(${cal.scale})`}>
          <circle cx="0" cy="0" r="13" stroke="rgba(255,255,255,0.35)" strokeWidth="2.2" fill="none" />
          <circle cx="0" cy="0" r="3" fill="#FFFFFF" />
          <g className="rok-living-radar" style={{ transformOrigin: '0px 0px', transformBox: 'view-box' }}>
            <path d="M 0 -13 A 13 13 0 0 1 11.2 -6.5" stroke="#FFFFFF" strokeWidth="2.8" strokeLinecap="round" fill="none" />
          </g>
        </g>
      );
    }
    if (livingState === 'waiting') {
      return (
        <g data-testid="living-face-waiting" transform={`translate(${cal.cx} ${cal.cy}) scale(${cal.scale})`}>
          <circle cx="0" cy="0" r="12" stroke="rgba(255,255,255,0.28)" strokeWidth="2" fill="none" />
          <g className="rok-living-state-orbit" style={{ transformOrigin: '0px 0px', transformBox: 'view-box' }}>
            <circle cx="0" cy="-12" r="3.2" fill="#FFFFFF" />
            <circle cx="0" cy="12" r="2.2" fill="rgba(255,255,255,0.65)" />
          </g>
        </g>
      );
    }
    if (livingState === 'spawning') {
      return (
        <g data-testid="living-face-spawning" transform={`translate(${cal.cx} ${cal.cy}) scale(${cal.scale})`}>
          <g className="rok-living-gather" style={{ transformOrigin: '0px 0px', transformBox: 'view-box' }}>
            <circle cx="-10" cy="-6" r="2.8" fill="#FFFFFF" />
            <circle cx="10" cy="-6" r="2.8" fill="#FFFFFF" />
            <circle cx="-10" cy="7" r="2.8" fill="#FFFFFF" />
            <circle cx="10" cy="7" r="2.8" fill="#FFFFFF" />
          </g>
        </g>
      );
    }
    if (livingState === 'finished') {
      return (
        <g data-testid="living-face-finished" transform={`translate(${cal.cx} ${cal.cy}) scale(${cal.scale})`}>
          <path d={`M ${-halfGap - 4.5} 2 Q ${-halfGap} -5.5 ${-halfGap + 4.5} 2`} stroke="#FFFFFF" strokeWidth="3.2" strokeLinecap="round" fill="none" />
          <path d={`M ${halfGap - 4.5} 2 Q ${halfGap} -5.5 ${halfGap + 4.5} 2`} stroke="#FFFFFF" strokeWidth="3.2" strokeLinecap="round" fill="none" />
        </g>
      );
    }
    if (livingState === 'failed') {
      return (
        <g data-testid="living-face-failed" transform={`translate(${cal.cx} ${cal.cy}) scale(${cal.scale})`}>
          <path d={`M ${-halfGap - 4} -4 L ${-halfGap + 4} 4 M ${-halfGap + 4} -4 L ${-halfGap - 4} 4`} stroke="#FFFFFF" strokeWidth="2.8" strokeLinecap="round" />
          <path d={`M ${halfGap - 4} -4 L ${halfGap + 4} 4 M ${halfGap + 4} -4 L ${halfGap - 4} 4`} stroke="#FFFFFF" strokeWidth="2.8" strokeLinecap="round" />
        </g>
      );
    }
    if (livingState === 'drowsy') {
      return (
        <g data-testid="living-face-drowsy" transform={`translate(${cal.cx} ${cal.cy}) scale(${cal.scale})`}>
          <rect x={-halfGap - eyeW / 2} y={-2} width={eyeW} height={4} rx={2} fill="#FFFFFF" opacity="0.88" />
          <rect x={halfGap - eyeW / 2} y={-2} width={eyeW} height={4} rx={2} fill="#FFFFFF" opacity="0.88" />
        </g>
      );
    }

    // Upright (0°) symmetric vertical pill eyes (1:2.19) calibrated per shape
    return (
      <g data-gaze={activeLookAt ? '1' : undefined} style={gazeStyle}>
        <g transform={`translate(${cal.cx} ${cal.cy}) scale(${eyeScale})`}>
          <rect
            className="rok-living-blink"
            data-eye="left"
            x={-halfGap - eyeW / 2}
            y={-eyeH / 2}
            width={eyeW}
            height={eyeH}
            rx={eyeRx}
            fill="#FFFDF9"
            style={{ transform: `scaleY(${eyeScaleY})` }}
          />
          <rect
            className="rok-living-blink"
            data-eye="right"
            x={halfGap - eyeW / 2}
            y={-eyeH / 2}
            width={eyeW}
            height={eyeH}
            rx={eyeRx}
            fill="#FFFDF9"
            style={{ transform: `scaleY(${eyeScaleY})` }}
          />
        </g>
      </g>
    );
  };

  if (styleId === 'chassis') {
    return (
      <svg width={size} height={size} viewBox="0 0 100 100" fill="none" aria-hidden="true">
        {sharedDefs}
        <g className={motionClass}>
          {silhouetteBody}
          <circle
            cx="74"
            cy="22"
            r="4.4"
            fill={highlight}
            className={beaconClass}
          />
          {renderCalibratedFace()}
        </g>
      </svg>
    );
  }

  if (styleId === 'antenna') {
    return (
      <svg width={size} height={size} viewBox="0 0 100 100" fill="none" aria-hidden="true">
        {sharedDefs}
        <g className={motionClass}>
          {/* Twin spring antennae */}
          <path d="M36 27 Q34 17 30 9" stroke={baseColor} strokeWidth="4" strokeLinecap="round" />
          <path d="M64 27 Q66 17 70 9" stroke={baseColor} strokeWidth="4" strokeLinecap="round" />
          <circle cx="30" cy="9" r="4.4" fill={highlight} className={beaconClass} />
          <circle cx="70" cy="9" r="4.4" fill={highlight} className={beaconClass} />
          {/* Scaled organic body sitting cleanly below antennae */}
          <g transform="translate(8 15) scale(0.84)">
            {silhouetteBody}
          </g>
          {/* Dark glass pill visor + expressive eyes */}
          <rect x="28" y="44" width="44" height="24" rx="11" fill="#0F172A" />
          <g data-gaze={activeLookAt ? '1' : undefined} style={gazeStyle}>
            <g className="rok-living-blink" style={{ transform: `scaleY(${blinking ? 0.1 : 1})` }}>
              <ellipse cx="40.8" cy="56" rx="4" ry="5.8" fill="#FFFFFF" />
              <ellipse cx="59.2" cy="56" rx="4" ry="5.8" fill="#FFFFFF" />
              <circle cx="39.8" cy="54.2" r="1.3" fill={highlight} />
              <circle cx="58.2" cy="54.2" r="1.3" fill={highlight} />
            </g>
          </g>
        </g>
      </svg>
    );
  }

  if (styleId === 'visor') {
    return (
      <svg width={size} height={size} viewBox="0 0 100 100" fill="none" aria-hidden="true">
        {sharedDefs}
        <g className={motionClass}>
          {silhouetteBody}
          {/* Chamfered dark cyber visor */}
          <rect
            x="25"
            y="41"
            width="50"
            height="22"
            rx="6.5"
            fill="#090D16"
            stroke="rgba(255,255,255,0.22)"
            strokeWidth="1.5"
          />
          {isThinkingAnim ? (
            <rect
              x="31"
              y="48"
              width="38"
              height="8"
              rx="4"
              fill={highlight}
              className="rok-living-beacon"
            />
          ) : (
            <g data-gaze={activeLookAt ? '1' : undefined} style={gazeStyle}>
              <g className="rok-living-blink" style={{ transform: `scaleY(${blinking ? 0.1 : 1})` }}>
                <rect x="36" y="46.8" width="7" height="10.4" rx="2.6" fill={highlight} />
                <rect x="57" y="46.8" width="7" height="10.4" rx="2.6" fill={highlight} />
              </g>
            </g>
          )}
        </g>
      </svg>
    );
  }

  if (styleId === 'pixel') {
    return (
      <svg width={size} height={size} viewBox="0 0 100 100" fill="none" aria-hidden="true">
        {sharedDefs}
        <g className={motionClass}>
          {silhouetteBody}
          {/* Rhythm equalizer bars above LED screen */}
          <rect x="38.5" y="32.5" width="5.6" height="2.8" rx="1" fill={highlight} />
          <rect
            x="47.2"
            y="32.5"
            width="5.6"
            height="2.8"
            rx="1"
            fill="#FFFFFF"
            className={beaconClass}
          />
          <rect x="55.9" y="32.5" width="5.6" height="2.8" rx="1" fill={highlight} />
          {/* Dark LED display */}
          <rect x="29.5" y="39" width="41" height="32" rx="6" fill="#0B101B" />
          {/* Dot-matrix pixel eyes */}
          <g data-gaze={activeLookAt ? '1' : undefined} style={gazeStyle}>
            <g className="rok-living-blink" style={{ transform: `scaleY(${blinking ? 0.1 : 1})` }}>
              <rect x="39" y="48.5" width="3.6" height="3.6" rx="0.8" fill="#F8FAFC" />
              <rect x="39" y="53.5" width="3.6" height="3.6" rx="0.8" fill="#F8FAFC" />
              <rect x="53.4" y="48.5" width="3.6" height="3.6" rx="0.8" fill="#F8FAFC" />
              <rect x="53.4" y="53.5" width="3.6" height="3.6" rx="0.8" fill="#F8FAFC" />
            </g>
          </g>
        </g>
      </svg>
    );
  }

  // Grok Bot classic silhouette: pure matte flat official color WITHOUT orbiting star dot or glare
  if (styleId === 'official') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 100 100"
        fill="none"
        aria-hidden="true"
        style={{ overflow: 'clip' }}
      >
        <g className={isIdle ? '' : motionClass}>
          <path d={shapePath} fill={baseColor} />
          <path
            d={shapePath}
            fill="none"
            stroke="rgba(0,0,0,0.06)"
            strokeWidth="1.2"
            strokeLinejoin="round"
          />
          {renderCalibratedFace()}
        </g>
      </svg>
    );
  }

  // Canonical #1 Default: 'orb' (pure flat official matte color matching Grok Bot style + subtle breathing + original elliptical orbiting satellite, zero glare)
  const isOrbActive = isThinkingAnim || livingState === 'streaming' || livingState === 'listening';
  const orbAccent = resolveOrbAccentHex(baseColor);
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 100 100"
      fill="none"
      aria-hidden="true"
      style={{ overflow: 'visible' }}
    >
      <g className={motionClass}>
        <path d={shapePath} fill={baseColor} />
        <path
          d={shapePath}
          fill="none"
          stroke="rgba(0,0,0,0.06)"
          strokeWidth="1.2"
          strokeLinejoin="round"
        />
        {renderCalibratedFace()}
      </g>
      {size >= 16 && (
        <g transform="translate(50 50) scale(1 0.88)">
          <g
            className={
              isOrbActive
                ? 'rok-orb-satellite rok-orb-satellite-active'
                : idleAnimated
                  ? 'rok-orb-satellite'
                  : 'rok-orb-satellite rok-orb-satellite-static'
            }
            style={{ transformOrigin: '0px 0px' }}
          >
            <circle
              cx="44"
              cy="0"
              r="4.6"
              fill={orbAccent}
              stroke="rgba(15,23,42,0.14)"
              strokeWidth="0.7"
            />
          </g>
        </g>
      )}
    </svg>
  );
};

const RokBotLivingAvatarInner: React.FC<LivingAvatarProps> = ({
  id,
  name,
  avatarStyle,
  avatarUrl,
  avatarDataUrl,
  avatarVersion,
  avatarColor,
  avatarShape,
  size = 48,
  isGroup = false,
  memberAgents = [],
  showRunningDot = false,
  showPendingDot = false,
  thinking = false,
  livingState,
  idleAnimated = true,
  pokeTrigger = 0,
  onPoke,
  dimmed = false,
  lookAt,
  className = '',
}) => {
  const [imgFailed, setImgFailed] = useState(false);
  const [localPokeCount, setLocalPokeCount] = useState(0);
  const [activePoke, setActivePoke] = useState<PokeEffect | null>(null);
  const prevPokeTriggerRef = useRef(pokeTrigger);

  const normalizedVersion =
    avatarVersion != null &&
    String(avatarVersion).trim() !== '' &&
    String(avatarVersion).trim() !== '0' &&
    String(avatarVersion).trim().toLowerCase() !== 'null'
      ? String(avatarVersion).trim()
      : null;
  const effectiveAvatarUrl = (() => {
    if (avatarUrl && avatarUrl.trim() !== '') {
      if (normalizedVersion && !avatarUrl.includes('v=')) {
        const sep = avatarUrl.includes('?') ? '&' : '?';
        return `${avatarUrl}${sep}v=${encodeURIComponent(normalizedVersion)}`;
      }
      return avatarUrl;
    }
    if (normalizedVersion && id) {
      return `/avatars/${encodeURIComponent(id)}?v=${encodeURIComponent(normalizedVersion)}`;
    }
    return '';
  })();

  useEffect(() => {
    setImgFailed(false);
  }, [effectiveAvatarUrl, avatarDataUrl]);

  const effectiveLivingState: BotLivingState =
    livingState ??
    (thinking
      ? 'thinking'
      : showRunningDot
        ? 'working'
        : showPendingDot
          ? 'blocked'
          : 'idle');

  const isWiggling =
    effectiveLivingState === 'working' ||
    effectiveLivingState === 'thinking' ||
    effectiveLivingState === 'streaming';
  const wiggleClass = isWiggling ? 'rok-avatar-wiggle' : '';

  const hasCustomImage = !imgFailed && Boolean(avatarDataUrl || effectiveAvatarUrl);
  const shouldBlink = !hasCustomImage && !isGroup && idleAnimated;
  const blinking = useSeededIrregularBlink(id || name, effectiveLivingState, shouldBlink);

  useEffect(() => {
    if (pokeTrigger !== prevPokeTriggerRef.current && pokeTrigger > 0) {
      prevPokeTriggerRef.current = pokeTrigger;
      const effect = nextPokeEffect(pokeTrigger);
      setActivePoke(effect);
      const t = setTimeout(() => setActivePoke(null), 460);
      return () => clearTimeout(t);
    }
    prevPokeTriggerRef.current = pokeTrigger;
  }, [pokeTrigger]);

  useEffect(() => {
    if (localPokeCount <= 0) return;
    const effect = nextPokeEffect(localPokeCount);
    setActivePoke(effect);
    const t = setTimeout(() => setActivePoke(null), 460);
    return () => clearTimeout(t);
  }, [localPokeCount]);

  const handleInternalPoke = onPoke
    ? () => {
        setLocalPokeCount((c) => c + 1);
        onPoke();
      }
    : undefined;

  const pokeClass = activePoke ? `rok-poke-${activePoke}` : '';

  const reducedMotion = getPrefersReducedMotion();
  const activeLookAt = reducedMotion ? null : lookAt;
  const lookX = activeLookAt ? Math.max(-1, Math.min(1, activeLookAt.x)) : 0;
  const lookY = activeLookAt ? Math.max(-1, Math.min(1, activeLookAt.y)) : 0;
  // Custom raster avatars have no SVG eyes, so gently tilt only when idle and gaze-enabled.
  const imgLookStyle: React.CSSProperties | undefined =
    lookAt !== undefined && !reducedMotion && !activePoke && !isWiggling
      ? activeLookAt
        ? {
            transform: `translate(${(lookX * 2.5).toFixed(2)}px, ${(lookY * 2).toFixed(2)}px) rotate(${(lookX * 7).toFixed(2)}deg)`,
            transition: 'transform 200ms cubic-bezier(0.22, 1, 0.36, 1)',
          }
        : { transition: 'transform 200ms cubic-bezier(0.22, 1, 0.36, 1)' }
      : undefined;

  const resolvedSrc = !imgFailed
    ? avatarDataUrl || (effectiveAvatarUrl ? api.transport.assetUrl(effectiveAvatarUrl) : '')
    : '';

  const defaultBotAvatarStyle = useUiStore((s) => s.defaultBotAvatarStyle);
  const styleId = resolveAvatarStyle(avatarStyle, defaultBotAvatarStyle);
  const baseColor = resolveBaseHex(avatarColor, id);
  const shape = resolveAvatarShape(avatarShape);
  const shapeId: OrganicAvatarShapeId = shape?.id ?? 'blob';
  const shapePath = getAvatarShapePath(avatarShape);

  // 1. Always check custom avatarUrl / avatarDataUrl / synthesized /avatars/:id FIRST — clean circle crop!
  if (resolvedSrc) {
    return (
      <div
        data-testid={isGroup ? `group-avatar-custom-${id}` : `living-avatar-${styleId}`}
        data-avatar-shape={shapeId}
        data-living-state={effectiveLivingState}
        data-poke-effect={activePoke ?? undefined}
        data-look={activeLookAt ? `${lookX.toFixed(2)},${lookY.toFixed(2)}` : undefined}
        onClick={handleInternalPoke}
        className={`relative shrink-0 select-none inline-flex items-center justify-center ${wiggleClass} ${pokeClass} ${
          dimmed ? 'opacity-60' : ''
        } ${className}`}
        style={{ width: size, height: size, ...imgLookStyle }}
        aria-label={name}
      >
        <img
          src={resolvedSrc}
          alt={name}
          width={size}
          height={size}
          decoding="async"
          loading="lazy"
          onError={() => setImgFailed(true)}
          className="w-full h-full object-cover rounded-full bg-[var(--rok-bg-surface-2)]"
        />
        {showRunningDot && (
          <span
            data-testid="avatar-running-dot"
            className="rok-running-pulse absolute bottom-0 right-0 rounded-full bg-[var(--rok-success)] border-2 border-[var(--rok-bg-paper)]"
            style={{ width: Math.max(9, Math.round(size * 0.25)), height: Math.max(9, Math.round(size * 0.25)) }}
          />
        )}
        {!showRunningDot && showPendingDot && (
          <span
            className="absolute bottom-0 right-0 rounded-full bg-[var(--rok-warning)] border-2 border-[var(--rok-bg-paper)]"
            style={{ width: Math.max(9, Math.round(size * 0.25)), height: Math.max(9, Math.round(size * 0.25)) }}
          />
        )}
      </div>
    );
  }

  // 2. 2x2 Group Avatar Cluster when no custom group image
  if (isGroup) {
    const slice = memberAgents.slice(0, 4);
    const tileSize = Math.max(10, Math.floor((size - 6) / 2));
    return (
      <div
        data-testid={`group-avatar-${id}`}
        data-living-state={effectiveLivingState}
        data-poke-effect={activePoke ?? undefined}
        onClick={handleInternalPoke}
        className={`relative shrink-0 rounded-full overflow-hidden border border-[var(--rok-border)] bg-[var(--rok-bg-surface-2)] p-[2px] grid grid-cols-2 gap-[1px] place-items-center ${wiggleClass} ${pokeClass} ${
          dimmed ? 'opacity-60' : ''
        } ${className}`}
        style={{ width: size, height: size }}
        aria-label={name}
      >
        {slice.length > 0 ? (
          slice.map((m) => {
            const mVerRaw = (m as { avatarVersion?: string | number | null }).avatarVersion;
            const mVer =
              mVerRaw != null && String(mVerRaw).trim() !== '' && String(mVerRaw).trim() !== '0'
                ? String(mVerRaw).trim()
                : null;
            const mUrl = m.avatarUrl || (mVer && m.id ? `/avatars/${encodeURIComponent(m.id)}?v=${encodeURIComponent(mVer)}` : '');
            const mSrc = m.avatarDataUrl || (mUrl ? api.transport.assetUrl(mUrl) : '');
            const mStyle = resolveAvatarStyle((m as { avatarStyle?: string }).avatarStyle, defaultBotAvatarStyle);
            const mColor = resolveBaseHex((m as { avatarColor?: string }).avatarColor, m.id);
            const mShape = resolveAvatarShape((m as { avatarShape?: string }).avatarShape);
            const mShapeId: OrganicAvatarShapeId = mShape?.id ?? 'blob';
            const mShapePath = getAvatarShapePath((m as { avatarShape?: string }).avatarShape);
            return mSrc ? (
              <img
                key={m.id}
                src={mSrc}
                alt={m.name}
                width={tileSize}
                height={tileSize}
                decoding="async"
                loading="lazy"
                className="rounded-full object-cover"
                style={{ width: tileSize, height: tileSize }}
              />
            ) : (
              <div
                key={m.id}
                className="flex items-center justify-center"
                style={{ width: tileSize, height: tileSize }}
              >
                <LivingStyleSvg
                  styleId={mStyle}
                  baseColor={mColor}
                  shapeId={mShapeId}
                  shapePath={mShapePath}
                  size={tileSize}
                  livingState="idle"
                  blinking={false}
                  idleAnimated={false}
                />
              </div>
            );
          })
        ) : (
          <LivingStyleSvg
            styleId={styleId}
            baseColor={baseColor}
            shapeId={shapeId}
            shapePath={shapePath}
            size={size - 4}
            livingState={effectiveLivingState}
            blinking={blinking}
            idleAnimated={idleAnimated}
            lookAt={lookAt}
            reducedMotion={reducedMotion}
          />
        )}
        {showRunningDot && (
          <span
            data-testid="avatar-running-dot"
            className="rok-running-pulse absolute bottom-0 right-0 rounded-full bg-[var(--rok-success)] border-2 border-[var(--rok-bg-paper)]"
            style={{ width: Math.max(9, Math.round(size * 0.25)), height: Math.max(9, Math.round(size * 0.25)) }}
          />
        )}
      </div>
    );
  }

  return (
    <div
      data-testid={`living-avatar-${styleId}`}
      data-avatar-shape={shapeId}
      data-living-state={effectiveLivingState}
      data-poke-effect={activePoke ?? undefined}
      data-look={activeLookAt ? `${lookX.toFixed(2)},${lookY.toFixed(2)}` : undefined}
      onClick={handleInternalPoke}
      className={`relative shrink-0 select-none inline-flex items-center justify-center ${
        styleId === 'orb' ? 'overflow-visible' : 'overflow-hidden'
      } ${wiggleClass} ${pokeClass} ${
        dimmed ? 'opacity-60' : ''
      } ${className}`}
      style={{ width: size, height: size, contain: 'layout' }}
      aria-label={name}
    >
      <LivingStyleSvg
        styleId={styleId}
        baseColor={baseColor}
        shapeId={shapeId}
        shapePath={shapePath}
        size={size}
        livingState={effectiveLivingState}
        blinking={blinking}
        idleAnimated={idleAnimated || activePoke !== null}
        lookAt={lookAt}
        reducedMotion={reducedMotion}
      />
      {showRunningDot && (
        <span
          data-testid="avatar-running-dot"
          className="rok-running-pulse absolute bottom-0 right-0 rounded-full bg-[var(--rok-success)] border-2 border-[var(--rok-bg-paper)]"
          style={{ width: Math.max(9, Math.round(size * 0.25)), height: Math.max(9, Math.round(size * 0.25)) }}
        />
      )}
      {!showRunningDot && showPendingDot && (
        <span
          className="absolute bottom-0 right-0 rounded-full bg-[var(--rok-warning)] border-2 border-[var(--rok-bg-paper)]"
          style={{ width: Math.max(9, Math.round(size * 0.25)), height: Math.max(9, Math.round(size * 0.25)) }}
        />
      )}
    </div>
  );
};

export const RokBotLivingAvatar = React.memo(RokBotLivingAvatarInner);
RokBotLivingAvatar.displayName = 'RokBotLivingAvatar';

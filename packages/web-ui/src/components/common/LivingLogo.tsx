import React from 'react';
import { LOGO_ANIMATION, type LogoAnimationState } from '@rokbot/design-tokens';
import rokbotLogo3d from '@/assets/logo/rokbot-icon-192.png';

export interface RokBotLivingLogoProps {
  state?: LogoAnimationState;
  size?: number;
  className?: string;
}

export const RokBotLivingLogo: React.FC<RokBotLivingLogoProps> = ({
  state = 'idle',
  size = 56,
  className = '',
}) => {
  const spec = LOGO_ANIMATION[state] ?? LOGO_ANIMATION.idle;

  const haloColor =
    state === 'success'
      ? '#16A34A'
      : state === 'error'
        ? '#DC2626'
        : state === 'thinking'
          ? '#06B6D4'
          : state === 'connecting'
            ? '#2563EB'
            : '#0A84FF';

  const beaconColor =
    state === 'success'
      ? '#22C55E'
      : state === 'error'
        ? '#EF4444'
        : state === 'thinking'
          ? '#22D3EE'
          : '#0A84FF';

  const spinDuration = `${spec.cycleMs}ms`;
  const badgeSize = Math.round(size * 0.80);

  return (
    <div
      data-testid="rokbot-living-logo"
      data-logo-state={state}
      className={`relative inline-flex items-center justify-center select-none shrink-0 ${className}`}
      style={{ width: size, height: size }}
    >
      {/* Soft breathing aurora glow behind 3D badge */}
      <div
        aria-hidden="true"
        className={`absolute inset-0 rounded-full pointer-events-none ${
          state === 'idle' ? 'rok-living-breathe' : 'rok-living-beacon'
        }`}
        style={{
          animationDuration: spinDuration,
          background: `radial-gradient(circle, ${haloColor}44 0%, ${haloColor}00 70%)`,
        }}
      />

      {/* Orbiting status ring when connecting / thinking / success */}
      {(state === 'connecting' || state === 'thinking' || state === 'success') && (
        <svg
          width={size}
          height={size}
          viewBox="0 0 100 100"
          fill="none"
          aria-hidden="true"
          className={`absolute inset-0 overflow-visible pointer-events-none ${
            state === 'connecting' || state === 'thinking' ? 'rok-living-orbit-fast' : ''
          }`}
          style={{
            animationDuration:
              state === 'connecting' ? '1200ms' : state === 'thinking' ? '1800ms' : undefined,
          }}
        >
          <circle
            cx="50"
            cy="50"
            r="46.5"
            stroke={haloColor}
            strokeOpacity={state === 'success' ? 0.45 : 0.24}
            strokeWidth="2.8"
          />
          {(state === 'connecting' || state === 'thinking') && (
            <circle
              cx="50"
              cy="50"
              r="46.5"
              stroke={beaconColor}
              strokeWidth="3.4"
              strokeDasharray="60 240"
              strokeLinecap="round"
            />
          )}
        </svg>
      )}

      {/* Option C ("Pebble Spark") 3D Badge */}
      <div
        className={`relative rounded-[28%] overflow-hidden border border-black/10 dark:border-white/15 shadow-[0_6px_18px_rgba(0,0,0,0.12)] ${
          state === 'idle'
            ? 'rok-living-breathe-idle'
            : state === 'thinking'
              ? 'rok-living-breathe'
              : ''
        }`}
        style={{
          width: badgeSize,
          height: badgeSize,
          animationDuration: spinDuration,
          filter: state === 'error' ? 'saturate(1.25) drop-shadow(0 0 6px rgba(220,38,38,0.35))' : undefined,
        }}
      >
        <img
          src={rokbotLogo3d}
          alt="RokBot"
          draggable={false}
          className="w-full h-full object-cover block"
        />
      </div>
    </div>
  );
};

export interface RokBotMascotTileProps {
  size?: number;
  className?: string;
  style?: React.CSSProperties;
}

/**
 * Lightweight static Option C ("Pebble Spark") 3D tile used by the floating-mascots Welcome backdrop.
 */
export const RokBotMascotTile: React.FC<RokBotMascotTileProps> = ({
  size = 112,
  className = '',
  style,
}) => {
  return (
    <div
      aria-hidden="true"
      className={`select-none pointer-events-none rounded-[28%] overflow-hidden border border-black/8 dark:border-white/15 shadow-[0_8px_24px_rgba(0,0,0,0.10)] ${className}`}
      style={{ width: size, height: size, ...style }}
    >
      <img
        src={rokbotLogo3d}
        alt=""
        draggable={false}
        className="w-full h-full object-cover block"
      />
    </div>
  );
};

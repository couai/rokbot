import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

export interface SegmentedTabItem<T extends string = string> {
  id: T;
  label: React.ReactNode;
  badge?: React.ReactNode;
  disabled?: boolean;
  testId?: string;
}

export interface SegmentedTabsProps<T extends string = string> {
  items: ReadonlyArray<SegmentedTabItem<T>>;
  value: T;
  onChange: (value: T) => void;
  size?: 'sm' | 'md';
  fullWidth?: boolean;
  ariaLabel?: string;
  testId?: string;
  className?: string;
}

interface IndicatorGeometry {
  left: number;
  width: number;
  ready: boolean;
}

/**
 * Reusable segmented control with a smooth damped-spring sliding pill indicator.
 */
export function SegmentedTabs<T extends string = string>({
  items,
  value,
  onChange,
  size = 'md',
  fullWidth = false,
  ariaLabel,
  testId,
  className = '',
}: SegmentedTabsProps<T>) {
  const containerRef = useRef<HTMLDivElement>(null);
  const buttonRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [indicator, setIndicator] = useState<IndicatorGeometry>({
    left: 0,
    width: 0,
    ready: false,
  });

  const measureIndicator = useCallback(() => {
    const btn = buttonRefs.current[value];
    if (!btn) {
      setIndicator((prev) => (prev.ready ? { ...prev, ready: false } : prev));
      return;
    }
    const nextLeft = btn.offsetLeft;
    const nextWidth = btn.offsetWidth;
    setIndicator((prev) =>
      prev.left === nextLeft && prev.width === nextWidth && prev.ready
        ? prev
        : { left: nextLeft, width: nextWidth, ready: nextWidth > 0 },
    );
  }, [value]);

  useLayoutEffect(() => {
    measureIndicator();
  }, [measureIndicator, items]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => measureIndicator());
    observer.observe(el);
    return () => observer.disconnect();
  }, [measureIndicator]);

  const activeIdx = Math.max(
    0,
    items.findIndex((item) => item.id === value),
  );
  const padClass = size === 'sm' ? 'p-[3px]' : 'p-1';
  const btnHeightClass = size === 'sm' ? 'h-7 px-2.5 text-[12px]' : 'h-8 px-3.5 text-[13px]';

  return (
    <div
      ref={containerRef}
      role="tablist"
      aria-label={ariaLabel}
      data-testid={testId}
      className={`relative inline-flex items-center rounded-full bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border-subtle)] ${padClass} ${
        fullWidth ? 'w-full' : ''
      } ${className}`}
    >
      {/* Animated sliding pill indicator */}
      {items.length > 0 && (
        <span
          aria-hidden="true"
          data-testid={testId ? `${testId}-indicator` : 'segmented-tabs-indicator'}
          className="pointer-events-none absolute top-[3px] bottom-[3px] rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] shadow-[0_1px_4px_var(--rok-shadow-ambient)]"
          style={
            indicator.ready
              ? {
                  left: 0,
                  width: `${indicator.width}px`,
                  transform: `translateX(${indicator.left}px)`,
                  transition:
                    'transform var(--rok-dur-spring, 280ms) var(--rok-ease-spring, cubic-bezier(0.22, 1, 0.36, 1)), width var(--rok-dur-spring, 280ms) var(--rok-ease-spring, cubic-bezier(0.22, 1, 0.36, 1))',
                }
              : {
                  left: '3px',
                  width: `calc((100% - 6px) / ${items.length})`,
                  transform: `translateX(${activeIdx * 100}%)`,
                  transition:
                    'transform var(--rok-dur-spring, 280ms) var(--rok-ease-spring, cubic-bezier(0.22, 1, 0.36, 1))',
                }
          }
        />
      )}

      {items.map((item) => {
        const active = item.id === value;
        return (
          <button
            key={item.id}
            ref={(node) => {
              buttonRefs.current[item.id] = node;
            }}
            type="button"
            role="tab"
            aria-selected={active}
            disabled={item.disabled}
            data-testid={item.testId ?? (testId ? `${testId}-tab-${item.id}` : `segmented-tab-${item.id}`)}
            onClick={() => {
              if (!item.disabled && item.id !== value) {
                onChange(item.id);
              }
            }}
            className={`relative z-10 inline-flex items-center justify-center gap-1.5 rounded-full font-medium whitespace-nowrap select-none transition-colors duration-150 ${btnHeightClass} ${
              fullWidth ? 'flex-1' : ''
            } ${
              item.disabled
                ? 'opacity-45 cursor-not-allowed'
                : 'cursor-pointer'
            } ${
              active
                ? 'text-[var(--rok-text-primary)] font-semibold'
                : 'text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)]'
            }`}
          >
            <span>{item.label}</span>
            {item.badge !== undefined && item.badge !== null && (
              <span className="text-[11px] font-mono tabular-nums opacity-75">{item.badge}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}

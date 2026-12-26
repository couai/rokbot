import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, Globe, Search, X } from 'lucide-react';
import { bi, type Lang } from '@/lib/i18n';
import { buildTimezoneGroups, filterTimezoneGroups } from '@/lib/timezones';

export interface TimezonePickerProps {
  value: string;
  disabled?: boolean;
  lang: Lang;
  onChange: (timeZone: string) => void;
  testId?: string;
}

export const TimezonePicker: React.FC<TimezonePickerProps> = ({
  value,
  disabled = false,
  lang,
  onChange,
  testId = 'settings-timezone-picker',
}) => {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const rootRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);

  const groups = useMemo(() => buildTimezoneGroups(), []);
  const filteredGroups = useMemo(() => filterTimezoneGroups(groups, query), [groups, query]);

  const currentEntry = useMemo(() => {
    for (const g of groups) {
      const hit = g.entries.find((e) => e.id === value);
      if (hit) return hit;
    }
    return null;
  }, [groups, value]);

  useEffect(() => {
    if (!open) return;
    requestAnimationFrame(() => searchRef.current?.focus());
    const onDocClick = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="relative w-full" data-testid={testId}>
      <button
        type="button"
        disabled={disabled}
        data-testid={`${testId}-trigger`}
        aria-expanded={open}
        onClick={() => !disabled && setOpen((v) => !v)}
        className={`w-full h-9 px-3 rounded-[10px] border border-[var(--rok-border)] bg-[var(--rok-bg-card)] flex items-center justify-between gap-2 text-[13px] transition-colors ${
          disabled
            ? 'opacity-55 cursor-not-allowed'
            : 'hover:border-[var(--rok-border-strong)] cursor-pointer'
        }`}
      >
        <span className="flex items-center gap-2 min-w-0">
          <Globe className="w-3.5 h-3.5 text-[var(--rok-text-muted)] shrink-0" />
          <span className="truncate text-[var(--rok-text-primary)]">{value}</span>
          {currentEntry && (
            <span className="text-[11px] text-[var(--rok-text-muted)] font-mono shrink-0">
              {currentEntry.offsetLabel}
            </span>
          )}
        </span>
        <ChevronDown className={`w-3.5 h-3.5 text-[var(--rok-text-muted)] shrink-0 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>

      {open && (
        <div
          data-testid={`${testId}-menu`}
          className="absolute left-0 right-0 mt-1.5 z-50 rounded-[12px] border border-[var(--rok-border)] bg-[var(--rok-surface-elevated)] shadow-[var(--rok-shadow-floating)] overflow-hidden"
        >
          <div className="p-2 border-b border-[var(--rok-border-subtle)] flex items-center gap-2">
            <Search className="w-3.5 h-3.5 text-[var(--rok-text-muted)] shrink-0" />
            <input
              ref={searchRef}
              type="text"
              value={query}
              data-testid={`${testId}-search`}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={bi('搜索城市、地区或 UTC 偏移…', 'Search city, region, or UTC offset…', lang)}
              className="w-full bg-transparent text-[12.5px] text-[var(--rok-text-primary)] placeholder:text-[var(--rok-text-muted)] focus:outline-none"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery('')}
                className="text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          <div className="max-h-64 overflow-y-auto p-1.5 space-y-2">
            {filteredGroups.length === 0 ? (
              <div className="py-5 text-center text-[12px] text-[var(--rok-text-muted)]">
                {bi('未找到匹配时区', 'No matching time zones', lang)}
              </div>
            ) : (
              filteredGroups.map((group) => (
                <div key={group.region}>
                  <div className="px-2 py-1 text-[10.5px] font-semibold uppercase tracking-wide text-[var(--rok-text-muted)]">
                    {bi(group.labelZh, group.labelEn, lang)}
                  </div>
                  <div className="space-y-0.5">
                    {group.entries.map((entry) => {
                      const active = entry.id === value;
                      return (
                        <button
                          key={entry.id}
                          type="button"
                          data-testid={`${testId}-option-${entry.id}`}
                          onClick={() => {
                            onChange(entry.id);
                            setOpen(false);
                            setQuery('');
                          }}
                          className={`w-full px-2.5 py-1.5 rounded-[8px] flex items-center justify-between gap-2 text-[12.5px] text-left cursor-pointer transition-colors ${
                            active
                              ? 'bg-[var(--rok-accent)]/12 text-[var(--rok-accent)] font-medium'
                              : 'hover:bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-primary)]'
                          }`}
                        >
                          <span className="truncate">{entry.city}</span>
                          <span className="flex items-center gap-1.5 shrink-0">
                            <span className="text-[11px] font-mono text-[var(--rok-text-muted)]">
                              {entry.offsetLabel}
                            </span>
                            {active && <Check className="w-3.5 h-3.5" />}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
};

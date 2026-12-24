import React, { useMemo, useState } from 'react';
import { Check, ChevronDown, Globe, Search } from 'lucide-react';
import { SUPPORTED_LOCALES, normalizeLocaleCode, type LocaleMode, type SupportedLocale } from '@rokbot/protocol';
import { bi, type Lang } from '@/lib/i18n';

export interface LanguageSelectProps {
  value: LocaleMode;
  lang: Lang;
  onChange: (next: LocaleMode) => void;
  compact?: boolean;
  testIdPrefix?: string;
}

export const LanguageSelect: React.FC<LanguageSelectProps> = ({
  value,
  lang,
  onChange,
  compact = false,
  testIdPrefix = 'settings-lang',
}) => {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');

  const normalizedValue = value === 'auto' ? 'auto' : normalizeLocaleCode(value);
  const activeMeta =
    normalizedValue === 'auto'
      ? null
      : SUPPORTED_LOCALES.find((l) => l.code === normalizedValue) ?? null;

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return SUPPORTED_LOCALES;
    return SUPPORTED_LOCALES.filter(
      (l) =>
        l.code.toLowerCase().includes(q) ||
        l.nativeName.toLowerCase().includes(q) ||
        l.englishName.toLowerCase().includes(q),
    );
  }, [query]);

  const handleSelect = (next: LocaleMode) => {
    onChange(next);
    setOpen(false);
    setQuery('');
  };

  return (
    <div className="relative inline-block">
      <button
        type="button"
        data-testid={`${testIdPrefix}-trigger`}
        onClick={() => setOpen((prev) => !prev)}
        className={
          compact
            ? 'h-8 px-2.5 rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] text-[12px] font-medium text-[var(--rok-text-primary)] inline-flex items-center gap-1.5 cursor-pointer hover:bg-[var(--rok-bg-surface-2)] transition'
            : 'h-8 px-3 rounded-full bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border-subtle)] text-[12.5px] font-medium text-[var(--rok-text-primary)] inline-flex items-center gap-1.5 cursor-pointer hover:opacity-90 transition'
        }
      >
        <Globe className="w-3.5 h-3.5 text-[var(--rok-text-secondary)] shrink-0" />
        <span className="truncate max-w-[150px]">
          {activeMeta ? activeMeta.nativeName : bi('跟随系统', 'System', lang)}
        </span>
        <ChevronDown className="w-3.5 h-3.5 text-[var(--rok-text-muted)] shrink-0" />
      </button>

      {open && (
        <>
          <div
            className="fixed inset-0 z-40"
            onClick={() => {
              setOpen(false);
              setQuery('');
            }}
          />
          <div
            data-testid={`${testIdPrefix}-popover`}
            className="absolute right-0 mt-1.5 z-50 w-[264px] rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] shadow-xl overflow-hidden"
          >
            <div className="p-2 border-b border-[var(--rok-border-subtle)]">
              <div className="flex items-center gap-1.5 px-2.5 h-8 rounded-[9px] bg-[var(--rok-bg-surface-2)]">
                <Search className="w-3.5 h-3.5 text-[var(--rok-text-muted)] shrink-0" />
                <input
                  type="text"
                  autoFocus
                  value={query}
                  data-testid={`${testIdPrefix}-search`}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={bi('搜索语言…', 'Search languages...', lang)}
                  className="w-full bg-transparent text-[12.5px] text-[var(--rok-text-primary)] placeholder:text-[var(--rok-text-muted)] outline-none"
                />
              </div>
            </div>
            <div className="max-h-[280px] overflow-y-auto p-1.5 space-y-0.5">
              {!query.trim() && (
                <button
                  type="button"
                  data-testid={`${testIdPrefix}-auto`}
                  onClick={() => handleSelect('auto')}
                  className={`w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-[9px] text-left cursor-pointer transition ${
                    normalizedValue === 'auto'
                      ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)]'
                      : 'hover:bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-primary)]'
                  }`}
                >
                  <div className="min-w-0">
                    <div className="text-[12.5px] font-medium truncate">
                      {bi('跟随系统', 'System', lang)}
                    </div>
                    <div className="text-[11px] opacity-70 truncate">
                      {bi('自动', 'Auto', lang)}
                    </div>
                  </div>
                  {normalizedValue === 'auto' && <Check className="w-3.5 h-3.5 shrink-0" />}
                </button>
              )}

              {filtered.length === 0 ? (
                <div className="px-3 py-4 text-center text-[12px] text-[var(--rok-text-muted)]">
                  {bi('未找到匹配的语言', 'No matching languages', lang)}
                </div>
              ) : (
                filtered.map((item) => {
                  const selected = normalizedValue === item.code;
                  return (
                    <button
                      key={item.code}
                      type="button"
                      data-testid={`${testIdPrefix}-${item.code}`}
                      onClick={() => handleSelect(item.code as SupportedLocale)}
                      className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-[9px] text-left cursor-pointer transition ${
                        selected
                          ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)]'
                          : 'hover:bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-primary)]'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="text-[12.5px] font-medium truncate">{item.nativeName}</div>
                        <div className="text-[11px] opacity-70 truncate">{item.englishName}</div>
                      </div>
                      {selected && <Check className="w-3.5 h-3.5 shrink-0" />}
                    </button>
                  );
                })
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
};

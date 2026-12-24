import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Calendar, ChevronLeft, ChevronRight, Clock } from 'lucide-react';

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function parseYmd(raw: string): { y: number; m: number; d: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim());
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  if (!y || m < 1 || m > 12 || d < 1 || d > 31) return null;
  return { y, m, d };
}

function formatYmd(y: number, m: number, d: number): string {
  return `${y}-${pad2(m)}-${pad2(d)}`;
}

export const RokBotDatePicker: React.FC<{
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  testId?: string;
  className?: string;
}> = ({ value, onChange, placeholder = 'YYYY-MM-DD', testId, className = '' }) => {
  const now = new Date();
  const parsed = parseYmd(value);
  const [open, setOpen] = useState(false);
  const [viewYear, setViewYear] = useState(parsed?.y ?? now.getFullYear());
  const [viewMonth, setViewMonth] = useState(parsed?.m ?? now.getMonth() + 1);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [coords, setCoords] = useState<{ left: number; top: number }>({ left: 0, top: 0 });

  useEffect(() => {
    if (!open) return;
    const p = parseYmd(value);
    if (p) {
      setViewYear(p.y);
      setViewMonth(p.m);
    }
  }, [open, value]);

  useLayoutEffect(() => {
    if (!open || !triggerRef.current) return;
    const rect = triggerRef.current.getBoundingClientRect();
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1024;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 768;
    const w = 264;
    const h = 300;
    const openUp = vh - rect.bottom - 10 < h && rect.top > h + 12;
    setCoords({
      left: Math.max(8, Math.min(vw - w - 8, rect.left)),
      top: openUp ? Math.max(8, rect.top - h - 6) : Math.min(vh - h - 8, rect.bottom + 6),
    });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (triggerRef.current?.contains(t) || menuRef.current?.contains(t)) return;
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onMouseDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onMouseDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open]);

  const cells = useMemo(() => {
    const first = new Date(viewYear, viewMonth - 1, 1);
    const startWeekday = first.getDay();
    const daysInMonth = new Date(viewYear, viewMonth, 0).getDate();
    const out: Array<number | null> = [];
    for (let i = 0; i < startWeekday; i++) out.push(null);
    for (let d = 1; d <= daysInMonth; d++) out.push(d);
    return out;
  }, [viewYear, viewMonth]);

  const todayStr = formatYmd(now.getFullYear(), now.getMonth() + 1, now.getDate());

  const stepMonth = (delta: number) => {
    let m = viewMonth + delta;
    let y = viewYear;
    if (m < 1) {
      m = 12;
      y -= 1;
    } else if (m > 12) {
      m = 1;
      y += 1;
    }
    setViewYear(y);
    setViewMonth(m);
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-testid={testId}
        onClick={() => setOpen((v) => !v)}
        className={`h-8 px-2.5 rounded-[10px] bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border-subtle)] hover:bg-[var(--rok-bg-surface-2)]/80 inline-flex items-center gap-1.5 text-[12px] font-mono text-[var(--rok-text-primary)] cursor-pointer transition outline-none ${className}`}
      >
        <Calendar className="w-3.5 h-3.5 text-[var(--rok-text-muted)] shrink-0" />
        <span className={value ? '' : 'text-[var(--rok-text-muted)]'}>{value || placeholder}</span>
      </button>
      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={menuRef}
            style={{ left: coords.left, top: coords.top, width: 264 }}
            className="fixed z-[120] p-3 rounded-[14px] bg-[#FFFFFF] dark:bg-[#1E1E22] border border-[var(--rok-border)] shadow-[0_14px_38px_rgba(0,0,0,0.20)] space-y-2.5 text-xs"
          >
            <div className="flex items-center justify-between">
              <button
                type="button"
                onClick={() => stepMonth(-1)}
                className="w-7 h-7 rounded-lg hover:bg-[var(--rok-bg-surface-2)] inline-flex items-center justify-center cursor-pointer"
              >
                <ChevronLeft className="w-4 h-4" />
              </button>
              <span className="font-semibold font-mono text-[var(--rok-text-primary)]">
                {viewYear}-{pad2(viewMonth)}
              </span>
              <button
                type="button"
                onClick={() => stepMonth(1)}
                className="w-7 h-7 rounded-lg hover:bg-[var(--rok-bg-surface-2)] inline-flex items-center justify-center cursor-pointer"
              >
                <ChevronRight className="w-4 h-4" />
              </button>
            </div>
            <div className="grid grid-cols-7 gap-1 text-center text-[10.5px] text-[var(--rok-text-muted)]">
              {['日', '一', '二', '三', '四', '五', '六'].map((d) => (
                <div key={d}>{d}</div>
              ))}
            </div>
            <div className="grid grid-cols-7 gap-1">
              {cells.map((day, idx) => {
                if (day === null) return <div key={`e-${idx}`} />;
                const ymd = formatYmd(viewYear, viewMonth, day);
                const selected = ymd === value;
                const isToday = ymd === todayStr;
                return (
                  <button
                    key={ymd}
                    type="button"
                    onClick={() => {
                      onChange(ymd);
                      setOpen(false);
                    }}
                    className={`h-8 rounded-lg text-[12px] font-mono cursor-pointer transition ${
                      selected
                        ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)] font-semibold'
                        : isToday
                          ? 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-primary)] font-semibold'
                          : 'text-[var(--rok-text-primary)] hover:bg-[var(--rok-bg-surface-2)]'
                    }`}
                  >
                    {day}
                  </button>
                );
              })}
            </div>
            <div className="flex items-center justify-between pt-1 border-t border-[var(--rok-border-subtle)] text-[11px]">
              <button
                type="button"
                onClick={() => {
                  onChange('');
                  setOpen(false);
                }}
                className="px-2 py-1 rounded-md text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] hover:bg-[var(--rok-bg-surface-2)] cursor-pointer"
              >
                清除
              </button>
              <button
                type="button"
                onClick={() => {
                  onChange(todayStr);
                  setOpen(false);
                }}
                className="px-2 py-1 rounded-md text-[var(--rok-text-primary)] font-medium hover:bg-[var(--rok-bg-surface-2)] cursor-pointer"
              >
                今天
              </button>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
};

export const RokBotTimePicker: React.FC<{
  value: string;
  onChange: (value: string) => void;
  testId?: string;
  className?: string;
}> = ({ value, onChange, testId, className = '' }) => {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [coords, setCoords] = useState<{ left: number; top: number }>({ left: 0, top: 0 });
  const parts = /^(\d{1,2}):(\d{1,2})$/.exec(value.trim());
  const curH = parts ? pad2(Math.min(23, Number(parts[1]) || 0)) : '00';
  const curM = parts ? pad2(Math.min(59, Number(parts[2]) || 0)) : '00';

  useLayoutEffect(() => {
    if (!open || !triggerRef.current) return;
    const rect = triggerRef.current.getBoundingClientRect();
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1024;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 768;
    const w = 160;
    const h = 236;
    const openUp = vh - rect.bottom - 10 < h && rect.top > h + 12;
    setCoords({
      left: Math.max(8, Math.min(vw - w - 8, rect.left)),
      top: openUp ? Math.max(8, rect.top - h - 6) : Math.min(vh - h - 8, rect.bottom + 6),
    });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (triggerRef.current?.contains(t) || menuRef.current?.contains(t)) return;
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onMouseDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onMouseDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open]);

  const hours = useMemo(() => Array.from({ length: 24 }, (_, i) => pad2(i)), []);
  const minutes = useMemo(() => Array.from({ length: 12 }, (_, i) => pad2(i * 5)), []);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-testid={testId}
        onClick={() => setOpen((v) => !v)}
        className={`h-8 px-2.5 rounded-[10px] bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border-subtle)] hover:bg-[var(--rok-bg-surface-2)]/80 inline-flex items-center gap-1.5 text-[12px] font-mono text-[var(--rok-text-primary)] cursor-pointer transition outline-none ${className}`}
      >
        <Clock className="w-3.5 h-3.5 text-[var(--rok-text-muted)] shrink-0" />
        <span>{`${curH}:${curM}`}</span>
      </button>
      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={menuRef}
            style={{ left: coords.left, top: coords.top, width: 160 }}
            className="fixed z-[120] p-2 rounded-[14px] bg-[#FFFFFF] dark:bg-[#1E1E22] border border-[var(--rok-border)] shadow-[0_14px_38px_rgba(0,0,0,0.20)] grid grid-cols-2 gap-1.5"
          >
            <div className="max-h-[212px] overflow-y-auto space-y-0.5 pr-0.5">
              {hours.map((h) => (
                <button
                  key={h}
                  type="button"
                  onClick={() => onChange(`${h}:${curM}`)}
                  className={`w-full h-7 rounded-lg text-[12px] font-mono cursor-pointer transition ${
                    h === curH
                      ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)] font-semibold'
                      : 'text-[var(--rok-text-primary)] hover:bg-[var(--rok-bg-surface-2)]'
                  }`}
                >
                  {h}
                </button>
              ))}
            </div>
            <div className="max-h-[212px] overflow-y-auto space-y-0.5 pl-0.5">
              {minutes.map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => {
                    onChange(`${curH}:${m}`);
                    setOpen(false);
                  }}
                  className={`w-full h-7 rounded-lg text-[12px] font-mono cursor-pointer transition ${
                    m === curM
                      ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)] font-semibold'
                      : 'text-[var(--rok-text-primary)] hover:bg-[var(--rok-bg-surface-2)]'
                  }`}
                >
                  {m}
                </button>
              ))}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
};

import React, { useEffect, useState } from 'react';
import { Keyboard, RotateCcw } from 'lucide-react';
import { bi, type Lang } from '@/lib/i18n';

export const DEFAULT_SPOTLIGHT_SHORTCUT =
  typeof navigator !== 'undefined' && /Linux/i.test(navigator.userAgent || '')
    ? 'Control+Alt+Space'
    : 'Alt+Space';

export interface ShortcutRecorderProps {
  value: string;
  onChange: (accelerator: string) => void;
  defaultValue?: string;
  disabled?: boolean;
  lang: Lang;
  testId?: string;
}

const MODIFIER_KEYS = new Set(['Control', 'Meta', 'Alt', 'Shift', 'OS']);

function normalizeAcceleratorKey(e: KeyboardEvent): string | null {
  const k = e.key;
  if (!k || MODIFIER_KEYS.has(k)) return null;
  if (k === ' ' || e.code === 'Space') return 'Space';
  if (/^F([1-9]|1[0-2])$/i.test(k)) return k.toUpperCase();
  if (k === 'ArrowUp') return 'Up';
  if (k === 'ArrowDown') return 'Down';
  if (k === 'ArrowLeft') return 'Left';
  if (k === 'ArrowRight') return 'Right';
  if (k === 'Enter' || k === 'Tab' || k === 'Backspace' || k === 'Delete' || k === 'Home' || k === 'End' || k === 'PageUp' || k === 'PageDown') {
    return k;
  }
  if (k.length === 1) {
    return k.toUpperCase();
  }
  return null;
}

export function formatAcceleratorFromEvent(e: KeyboardEvent): string | null {
  const mainKey = normalizeAcceleratorKey(e);
  if (!mainKey) return null;
  const mods: string[] = [];
  if (e.metaKey || e.ctrlKey) mods.push('CmdOrCtrl');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey) mods.push('Shift');
  if (mods.length === 0) return null;
  return [...mods, mainKey].join('+');
}

export const ShortcutRecorder: React.FC<ShortcutRecorderProps> = ({
  value,
  onChange,
  defaultValue = DEFAULT_SPOTLIGHT_SHORTCUT,
  disabled = false,
  lang,
  testId = 'shortcut-recorder',
}) => {
  const [recording, setRecording] = useState(false);

  useEffect(() => {
    if (!recording) return;
    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') {
        setRecording(false);
        return;
      }
      const next = formatAcceleratorFromEvent(e);
      if (next) {
        setRecording(false);
        onChange(next);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [recording, onChange]);

  return (
    <div className="flex items-center gap-1.5 shrink-0">
      <button
        type="button"
        data-testid={testId}
        disabled={disabled}
        aria-pressed={recording}
        onClick={() => setRecording((r) => !r)}
        className={`h-8 px-3 rounded-full border text-[12px] font-mono font-medium inline-flex items-center gap-1.5 cursor-pointer transition disabled:opacity-50 ${
          recording
            ? 'bg-[var(--rok-blue-accent)]/12 border-[var(--rok-blue-accent)] text-[var(--rok-blue-accent)] ring-2 ring-[var(--rok-blue-accent)]/25'
            : 'bg-[var(--rok-bg-card)] border-[var(--rok-border)] text-[var(--rok-text-primary)] hover:bg-[var(--rok-bg-surface-2)]'
        }`}
      >
        <Keyboard className="w-3.5 h-3.5 shrink-0" />
        <span>
          {recording
            ? bi('请按下快捷键… (Esc 取消)', 'Press keys… (Esc to cancel)', lang)
            : value || defaultValue}
        </span>
      </button>
      <button
        type="button"
        data-testid={`${testId}-reset`}
        disabled={disabled || value === defaultValue}
        onClick={() => {
          setRecording(false);
          onChange(defaultValue);
        }}
        title={bi(`重置为 ${defaultValue}`, `Reset to ${defaultValue}`, lang)}
        aria-label={bi('重置快捷键', 'Reset shortcut', lang)}
        className="w-8 h-8 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-card)] hover:bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] flex items-center justify-center cursor-pointer transition disabled:opacity-35"
      >
        <RotateCcw className="w-3.5 h-3.5" />
      </button>
    </div>
  );
};

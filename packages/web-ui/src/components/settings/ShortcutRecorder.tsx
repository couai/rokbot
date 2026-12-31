import React, { useEffect, useRef, useState } from 'react';
import { Keyboard, RotateCcw, X } from 'lucide-react';
import { bi, type Lang } from '@/lib/i18n';

export const DEFAULT_SPOTLIGHT_SHORTCUT =
  typeof navigator !== 'undefined' && /Linux/i.test(navigator.userAgent || '')
    ? 'Control+Alt+Space'
    : 'Alt+Space';

export const DEFAULT_CUA_EMERGENCY_STOP_SHORTCUT = 'CmdOrCtrl+Shift+.';

export interface ShortcutConflictOption {
  accelerator: string;
  label?: string;
}

export interface ShortcutRecorderProps {
  value: string | null | undefined;
  onChange: (accelerator: string) => void;
  defaultValue?: string;
  clearable?: boolean;
  disabled?: boolean;
  lang: Lang;
  isMac?: boolean;
  testId?: string;
  conflictingAccelerators?: ReadonlyArray<ShortcutConflictOption>;
  onConflict?: (conflict: ShortcutConflictOption) => void;
}

export function detectIsMac(): boolean {
  return typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.userAgent || '');
}

const MODIFIER_KEYS = new Set(['Control', 'Meta', 'Alt', 'Shift', 'OS']);

const CODE_KEY_MAP: Record<string, string> = {
  Space: 'Space',
  Period: '.',
  Comma: ',',
  Slash: '/',
  Backslash: '\\',
  BracketLeft: '[',
  BracketRight: ']',
  Minus: '-',
  Equal: '=',
  Semicolon: ';',
  Quote: "'",
  Backquote: '`',
  Enter: 'Enter',
  Tab: 'Tab',
  Backspace: 'Backspace',
  Delete: 'Delete',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
};

function normalizeAcceleratorKey(e: KeyboardEvent): string | null {
  const k = e.key;
  if (MODIFIER_KEYS.has(k)) return null;

  // Prefer physical key code on macOS/desktop so Option/Shift dead keys (e.g. '>' for Shift+.)
  // normalize to valid Electron accelerator tokens ('.', 'A'..'Z', '0'..'9').
  const code = e.code;
  if (code) {
    if (code in CODE_KEY_MAP) return CODE_KEY_MAP[code]!;
    if (/^Key([A-Z])$/.test(code)) return code.slice(3);
    if (/^Digit([0-9])$/.test(code)) return code.slice(5);
    if (/^F([1-9]|1[0-2])$/.test(code)) return code;
  }

  if (!k) return null;
  if (k === ' ') return 'Space';
  if (/^F([1-9]|1[0-2])$/i.test(k)) return k.toUpperCase();
  if (k === 'ArrowUp') return 'Up';
  if (k === 'ArrowDown') return 'Down';
  if (k === 'ArrowLeft') return 'Left';
  if (k === 'ArrowRight') return 'Right';
  if (
    k === 'Enter' ||
    k === 'Tab' ||
    k === 'Backspace' ||
    k === 'Delete' ||
    k === 'Home' ||
    k === 'End' ||
    k === 'PageUp' ||
    k === 'PageDown'
  ) {
    return k;
  }
  if (k.length === 1) {
    return k.toUpperCase();
  }
  return null;
}

export function formatAcceleratorFromEvent(e: KeyboardEvent, isMac = detectIsMac()): string | null {
  const mainKey = normalizeAcceleratorKey(e);
  if (!mainKey) return null;
  const mods: string[] = [];
  if (isMac) {
    if (e.metaKey) mods.push('CmdOrCtrl');
    if (e.ctrlKey) mods.push('Control');
  } else {
    if (e.metaKey || e.ctrlKey) mods.push('CmdOrCtrl');
  }
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey) mods.push('Shift');
  if (mods.length === 0) return null;
  return [...mods, mainKey].join('+');
}

const MODIFIER_ORDER = ['CmdOrCtrl', 'Control', 'Alt', 'Shift', 'Super'] as const;

export function normalizeShortcutAccelerator(accelerator: string, isMac = detectIsMac()): string {
  const raw = accelerator.trim();
  if (!raw) return '';
  const parts = raw
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return '';

  const mods = new Set<string>();
  let key = '';
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === 'cmdorctrl' || lower === 'commandorcontrol') {
      mods.add('CmdOrCtrl');
    } else if (lower === 'cmd' || lower === 'command') {
      mods.add(isMac ? 'CmdOrCtrl' : 'Super');
    } else if (lower === 'ctrl' || lower === 'control') {
      mods.add(isMac ? 'Control' : 'CmdOrCtrl');
    } else if (lower === 'alt' || lower === 'option') {
      mods.add('Alt');
    } else if (lower === 'shift') {
      mods.add('Shift');
    } else if (lower === 'super' || lower === 'meta') {
      mods.add(isMac ? 'CmdOrCtrl' : 'Super');
    } else if (lower === 'space') {
      key = 'Space';
    } else if (lower === 'up' || lower === 'arrowup') {
      key = 'Up';
    } else if (lower === 'down' || lower === 'arrowdown') {
      key = 'Down';
    } else if (lower === 'left' || lower === 'arrowleft') {
      key = 'Left';
    } else if (lower === 'right' || lower === 'arrowright') {
      key = 'Right';
    } else if (/^f([1-9]|1[0-2])$/i.test(part)) {
      key = part.toUpperCase();
    } else if (part.length === 1) {
      key = part.toUpperCase();
    } else {
      key = part;
    }
  }
  if (!key) return '';
  const orderedMods = MODIFIER_ORDER.filter((m) => mods.has(m));
  return [...orderedMods, key].join('+');
}

export function formatShortcutDisplay(
  accelerator: string | null | undefined,
  lang: Lang,
  isMac = detectIsMac(),
): string {
  const clean = (accelerator ?? '').trim();
  if (!clean) {
    return bi('暂未配置', 'Not set', lang);
  }
  return clean
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const lower = part.toLowerCase();
      if (lower === 'cmdorctrl' || lower === 'commandorcontrol') return isMac ? '⌘' : 'Ctrl';
      if (lower === 'cmd' || lower === 'command' || lower === 'meta') return isMac ? '⌘' : 'Win';
      if (lower === 'ctrl' || lower === 'control') return isMac ? '⌃' : 'Ctrl';
      if (lower === 'alt' || lower === 'option') return isMac ? '⌥' : 'Alt';
      if (lower === 'shift') return isMac ? '⇧' : 'Shift';
      if (lower === 'super') return isMac ? '⌘' : 'Super';
      return part;
    })
    .join('+');
}

export function splitShortcutForKbd(
  accelerator: string | null | undefined,
  isMac = detectIsMac(),
): string[] {
  const clean = (accelerator ?? '').trim();
  if (!clean) return [];
  return formatShortcutDisplay(clean, 'en', isMac).split('+');
}

export function getBuiltinAppShortcutConflicts(lang: Lang): ShortcutConflictOption[] {
  return [
    { accelerator: 'CmdOrCtrl+,', label: bi('设置', 'Settings', lang) },
    { accelerator: 'CmdOrCtrl+Q', label: bi('退出 RokBot', 'Quit RokBot', lang) },
    { accelerator: 'CmdOrCtrl+N', label: bi('新建 Bot', 'New Bot', lang) },
    { accelerator: 'CmdOrCtrl+Shift+N', label: bi('新建群组', 'New Group', lang) },
    { accelerator: 'CmdOrCtrl+K', label: bi('命令面板与全局搜索', 'Command Palette & Search', lang) },
    { accelerator: 'CmdOrCtrl+\\', label: bi('切换详情面板', 'Toggle Detail Panel', lang) },
    { accelerator: 'CmdOrCtrl+/', label: bi('键盘快捷键', 'Keyboard Shortcuts', lang) },
    { accelerator: 'CmdOrCtrl+[', label: bi('上一会话', 'Previous Chat', lang) },
    { accelerator: 'CmdOrCtrl+]', label: bi('下一会话', 'Next Chat', lang) },
    { accelerator: 'CmdOrCtrl+.', label: bi('停止当前运行', 'Stop Run', lang) },
  ];
}

export const ShortcutRecorder: React.FC<ShortcutRecorderProps> = ({
  value,
  onChange,
  defaultValue = DEFAULT_SPOTLIGHT_SHORTCUT,
  clearable = true,
  disabled = false,
  lang,
  isMac = detectIsMac(),
  testId = 'shortcut-recorder',
  conflictingAccelerators,
  onConflict,
}) => {
  const [recording, setRecording] = useState(false);
  const [conflictMsg, setConflictMsg] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const cleanValue = (value ?? '').trim();

  useEffect(() => {
    setConflictMsg(null);
  }, [cleanValue]);

  useEffect(() => {
    if (!recording) return;
    const cancelRecording = () => {
      setRecording(false);
      setConflictMsg(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') {
        cancelRecording();
        return;
      }
      if (
        clearable &&
        (e.key === 'Backspace' || e.key === 'Delete') &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        !e.shiftKey
      ) {
        cancelRecording();
        onChange('');
        return;
      }
      const next = formatAcceleratorFromEvent(e, isMac);
      if (next) {
        const nextNorm = normalizeShortcutAccelerator(next, isMac);
        const match = conflictingAccelerators?.find(
          (item) =>
            item.accelerator.trim() !== '' &&
            normalizeShortcutAccelerator(item.accelerator, isMac) === nextNorm,
        );
        if (match) {
          const display = formatShortcutDisplay(next, lang, isMac);
          const msg = match.label
            ? bi(
                `快捷键冲突：${display} 已被「${match.label}」占用`,
                `Shortcut conflict: ${display} is already used by ${match.label}`,
                lang,
              )
            : bi(
                `快捷键冲突：${display} 已被其他功能占用`,
                `Shortcut conflict: ${display} is already in use`,
                lang,
              );
          setConflictMsg(msg);
          onConflict?.(match);
          return;
        }
        cancelRecording();
        onChange(next);
      }
    };
    const onOutsideMouseDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        cancelRecording();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('blur', cancelRecording);
    document.addEventListener('mousedown', onOutsideMouseDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('blur', cancelRecording);
      document.removeEventListener('mousedown', onOutsideMouseDown, true);
    };
  }, [recording, onChange, clearable, conflictingAccelerators, onConflict, isMac, lang]);

  return (
    <div ref={containerRef} className="flex flex-col items-end gap-1 shrink-0">
      <div className="flex items-center gap-1.5 shrink-0">
        <button
          type="button"
          data-testid={testId}
          disabled={disabled}
          aria-pressed={recording}
          onClick={() => {
            setConflictMsg(null);
            setRecording((r) => !r);
          }}
          className={`h-8 px-3 rounded-full border text-[12px] font-mono font-medium inline-flex items-center gap-1.5 cursor-pointer transition disabled:opacity-50 ${
            recording
              ? 'bg-[var(--rok-blue-accent)]/12 border-[var(--rok-blue-accent)] text-[var(--rok-blue-accent)] ring-2 ring-[var(--rok-blue-accent)]/25'
              : cleanValue
                ? 'bg-[var(--rok-bg-card)] border-[var(--rok-border)] text-[var(--rok-text-primary)] hover:bg-[var(--rok-bg-surface-2)]'
                : 'bg-[var(--rok-bg-card)] border-dashed border-[var(--rok-border)] text-[var(--rok-text-muted)] font-sans hover:bg-[var(--rok-bg-surface-2)]'
          }`}
        >
          <Keyboard className="w-3.5 h-3.5 shrink-0" />
          <span>
            {recording
              ? clearable
                ? bi('按下快捷键… (Backspace 清空 / Esc 取消)', 'Press keys… (Backspace clear / Esc cancel)', lang)
                : bi('请按下快捷键… (Esc 取消)', 'Press keys… (Esc to cancel)', lang)
              : formatShortcutDisplay(cleanValue, lang, isMac)}
          </span>
        </button>
        {clearable && (
          <button
            type="button"
            data-testid={`${testId}-clear`}
            disabled={disabled || !cleanValue}
            onClick={() => {
              setRecording(false);
              setConflictMsg(null);
              onChange('');
            }}
            title={bi('清空快捷键（设为暂未配置）', 'Clear shortcut (set to Not set)', lang)}
            aria-label={bi('清空快捷键', 'Clear shortcut', lang)}
            className="w-8 h-8 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-card)] hover:bg-[var(--rok-bg-surface-2)] hover:text-rose-500 text-[var(--rok-text-secondary)] flex items-center justify-center cursor-pointer transition disabled:opacity-35 disabled:hover:text-[var(--rok-text-secondary)]"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        )}
        <button
          type="button"
          data-testid={`${testId}-reset`}
          disabled={disabled || cleanValue === defaultValue}
          onClick={() => {
            setRecording(false);
            setConflictMsg(null);
            onChange(defaultValue);
          }}
          title={bi(
            `重置为 ${formatShortcutDisplay(defaultValue, lang, isMac)}`,
            `Reset to ${formatShortcutDisplay(defaultValue, lang, isMac)}`,
            lang,
          )}
          aria-label={bi('重置快捷键', 'Reset shortcut', lang)}
          className="w-8 h-8 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-card)] hover:bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] flex items-center justify-center cursor-pointer transition disabled:opacity-35"
        >
          <RotateCcw className="w-3.5 h-3.5" />
        </button>
      </div>
      {conflictMsg && (
        <div
          data-testid={`${testId}-conflict`}
          role="alert"
          className="text-[11px] text-amber-600 dark:text-amber-400 text-right max-w-[320px]"
        >
          {conflictMsg}
        </div>
      )}
    </div>
  );
};

export const DEFAULT_HOST_OS_TIMEOUT_MS = 8000;
export const MAX_HOST_OS_TIMEOUT_MS = 15_000;
export const MIN_COORD = -32_768;
export const MAX_COORD = 32_768;

export const BLOCKED_HOTKEY_COMBOS: ReadonlySet<string> = new Set([
  'cmd+q',
  'alt+f4',
  'ctrl+alt+del',
  'ctrl+alt+delete',
  'cmd+opt+esc',
  'cmd+option+esc',
  'cmd+alt+esc',
  'ctrl+alt+backspace',
]);

export const MODIFIER_KEYS: ReadonlySet<string> = new Set([
  'cmd',
  'command',
  'meta',
  'super',
  'win',
  'ctrl',
  'control',
  'alt',
  'option',
  'opt',
  'shift',
]);

export function clampTimeout(timeoutMs: number): number {
  if (!Number.isFinite(timeoutMs)) return DEFAULT_HOST_OS_TIMEOUT_MS;
  return Math.min(MAX_HOST_OS_TIMEOUT_MS, Math.max(1000, Math.round(timeoutMs)));
}

export function assertCoordinate(value: unknown, axis: 'x' | 'y'): number {
  const num = Number(value);
  if (typeof value === 'boolean' || value === null || value === undefined || !Number.isFinite(num)) {
    throw new Error(`Invalid ${axis} coordinate: ${String(value)}`);
  }
  const rounded = Math.round(num);
  if (rounded < MIN_COORD || rounded > MAX_COORD) {
    throw new Error(`Coordinate ${axis}=${rounded} out of safe bounds [${MIN_COORD}, ${MAX_COORD}]`);
  }
  return rounded;
}

export function assertButton(button: string): 'left' | 'right' | 'middle' {
  if (button === 'left' || button === 'right' || button === 'middle') return button;
  throw new Error(`Unsupported mouse button: ${String(button)}`);
}

export function normalizeHotkeyCombo(keys: string[]): string {
  return keys
    .map((k) => {
      const lower = k.trim().toLowerCase();
      if (lower === 'command' || lower === 'meta' || lower === 'super') return 'cmd';
      if (lower === 'control') return 'ctrl';
      if (lower === 'option' || lower === 'opt') return 'alt';
      return lower;
    })
    .filter(Boolean)
    .join('+');
}

export function assertSafeHotkey(keys: string[], allowDangerous = false): void {
  if (!Array.isArray(keys) || keys.length === 0) {
    throw new Error('hotkey requires non-empty keys');
  }
  const combo = normalizeHotkeyCombo(keys);
  if (!combo) throw new Error('hotkey requires non-empty keys');
  if (BLOCKED_HOTKEY_COMBOS.has(combo) && !allowDangerous) {
    throw new Error(`Safety guard blocked dangerous hotkey: ${combo}`);
  }
}

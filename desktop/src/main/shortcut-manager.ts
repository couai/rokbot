import { tMain } from './i18n.js';

export const DEFAULT_CUA_EMERGENCY_STOP_SHORTCUT = 'CmdOrCtrl+Shift+.';

export interface BuiltinShortcutEntry {
  accelerator: string;
  labelZh: string;
  labelEn: string;
}

export const BUILTIN_APP_SHORTCUTS: readonly BuiltinShortcutEntry[] = [
  { accelerator: 'CmdOrCtrl+,', labelZh: '设置', labelEn: 'Settings' },
  { accelerator: 'CmdOrCtrl+Q', labelZh: '退出 RokBot', labelEn: 'Quit RokBot' },
  { accelerator: 'CmdOrCtrl+N', labelZh: '新建 Bot', labelEn: 'New Bot' },
  { accelerator: 'CmdOrCtrl+Shift+N', labelZh: '新建群聊', labelEn: 'New Group' },
  { accelerator: 'CmdOrCtrl+K', labelZh: '搜索', labelEn: 'Search' },
  { accelerator: 'CmdOrCtrl+\\', labelZh: '切换详情面板', labelEn: 'Toggle Detail Panel' },
  { accelerator: 'CmdOrCtrl+/', labelZh: '键盘快捷键', labelEn: 'Keyboard Shortcuts' },
  { accelerator: 'CmdOrCtrl+[', labelZh: '上一会话', labelEn: 'Previous Conversation' },
  { accelerator: 'CmdOrCtrl+]', labelZh: '下一会话', labelEn: 'Next Conversation' },
  { accelerator: 'CmdOrCtrl+.', labelZh: '停止运行', labelEn: 'Stop Run' },
];

export function resolveStoredShortcut(stored: string | undefined, defaultAccelerator: string): string {
  return stored === undefined ? defaultAccelerator : stored.trim();
}

const MODIFIER_ORDER = ['CmdOrCtrl', 'Control', 'Alt', 'Shift', 'Super'] as const;

export function normalizeAccelerator(
  accelerator: string,
  platform: NodeJS.Platform = process.platform,
): string {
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
      mods.add(platform === 'darwin' ? 'CmdOrCtrl' : 'Super');
    } else if (lower === 'ctrl' || lower === 'control') {
      mods.add(platform === 'darwin' ? 'Control' : 'CmdOrCtrl');
    } else if (lower === 'alt' || lower === 'option') {
      mods.add('Alt');
    } else if (lower === 'shift') {
      mods.add('Shift');
    } else if (lower === 'super' || lower === 'meta') {
      mods.add(platform === 'darwin' ? 'CmdOrCtrl' : 'Super');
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
    } else if (lower === 'esc' || lower === 'escape') {
      key = 'Escape';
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

export interface GlobalShortcutRegistry {
  register(accelerator: string, callback: () => void): boolean;
  unregister(accelerator: string): void;
  isRegistered(accelerator: string): boolean;
}

export type ShortcutSlot = 'spotlight' | 'cuaEmergencyStop';

export interface ShortcutSlotState {
  shortcut: string;
  registered: boolean;
  error?: string;
}

export interface ShortcutUpdateResult extends ShortcutSlotState {
  ok: boolean;
}

export interface GlobalShortcutCoordinatorOptions {
  globalShortcut: GlobalShortcutRegistry;
  platform?: NodeJS.Platform;
  getLanguage?: () => string;
  onSpotlight: () => void;
  onCuaEmergencyStop: () => void;
}

export class GlobalShortcutCoordinator {
  private readonly globalShortcut: GlobalShortcutRegistry;
  private readonly platform: NodeJS.Platform;
  private readonly getLanguage: () => string;
  private readonly callbacks: Record<ShortcutSlot, () => void>;
  private readonly slots: Record<ShortcutSlot, ShortcutSlotState> = {
    spotlight: { shortcut: '', registered: false },
    cuaEmergencyStop: { shortcut: '', registered: false },
  };

  constructor(opts: GlobalShortcutCoordinatorOptions) {
    this.globalShortcut = opts.globalShortcut;
    this.platform = opts.platform ?? process.platform;
    this.getLanguage = opts.getLanguage ?? (() => 'en');
    this.callbacks = {
      spotlight: opts.onSpotlight,
      cuaEmergencyStop: opts.onCuaEmergencyStop,
    };
  }

  getSpotlightShortcut(): string {
    return this.slots.spotlight.shortcut;
  }

  getCuaShortcut(): string {
    return this.slots.cuaEmergencyStop.shortcut;
  }

  getSpotlightState(): ShortcutSlotState {
    return { ...this.slots.spotlight };
  }

  getCuaState(): ShortcutSlotState {
    return { ...this.slots.cuaEmergencyStop };
  }

  registerInitial(spotlightShortcut: string, cuaShortcut: string): void {
    this.registerInitialSlot('spotlight', spotlightShortcut.trim());
    this.registerInitialSlot('cuaEmergencyStop', cuaShortcut.trim());
  }

  setSpotlightShortcut(accelerator: string): ShortcutUpdateResult {
    return this.applySlot('spotlight', accelerator);
  }

  setCuaShortcut(accelerator: string): ShortcutUpdateResult {
    return this.applySlot('cuaEmergencyStop', accelerator);
  }

  private safeUnregister(accel: string): void {
    if (!accel) return;
    try {
      this.globalShortcut.unregister(accel);
    } catch {
      // ignore
    }
  }

  private safeRegister(accel: string, cb: () => void): { ok: boolean; err?: unknown } {
    try {
      return { ok: Boolean(this.globalShortcut.register(accel, cb)) };
    } catch (err) {
      return { ok: false, err };
    }
  }

  private safeIsRegistered(accel: string): boolean {
    if (!accel) return false;
    try {
      return Boolean(this.globalShortcut.isRegistered(accel));
    } catch {
      return false;
    }
  }

  private checkConflict(slot: ShortcutSlot, accel: string): string | undefined {
    const lang = this.getLanguage();
    const norm = normalizeAccelerator(accel, this.platform);
    if (!norm) return undefined;

    const otherSlot: ShortcutSlot = slot === 'spotlight' ? 'cuaEmergencyStop' : 'spotlight';
    const otherAccel = this.slots[otherSlot].shortcut;
    if (otherAccel && normalizeAccelerator(otherAccel, this.platform) === norm) {
      const otherLabel =
        otherSlot === 'spotlight'
          ? tMain('全局快问快捷键', 'Quick Ask Global Shortcut', lang)
          : tMain('CUA 急停快捷键', 'CUA Emergency Stop Shortcut', lang);
      return tMain(
        `快捷键 ${accel} 与「${otherLabel}」冲突，请更换其他组合键或先清空原快捷键`,
        `Shortcut ${accel} conflicts with "${otherLabel}". Choose another key combo or clear the existing shortcut first.`,
        lang,
      );
    }

    for (const builtin of BUILTIN_APP_SHORTCUTS) {
      if (normalizeAccelerator(builtin.accelerator, this.platform) === norm) {
        const label = tMain(builtin.labelZh, builtin.labelEn, lang);
        return tMain(
          `快捷键 ${accel} 与应用内「${label}」快捷键冲突，请更换其他组合键`,
          `Shortcut ${accel} conflicts with built-in "${label}" shortcut. Choose another key combo.`,
          lang,
        );
      }
    }
    return undefined;
  }

  private formatUnavailableError(accel: string, err?: unknown): string {
    const lang = this.getLanguage();
    if (err instanceof Error && err.message && /invalid/i.test(err.message)) {
      return tMain(
        `快捷键格式无效：${accel}`,
        `Invalid shortcut accelerator: ${accel}`,
        lang,
      );
    }
    return tMain(
      `快捷键 ${accel} 不可用，可能已被系统或其他应用占用`,
      `Shortcut ${accel} is unavailable; it may already be bound by the OS or another app`,
      lang,
    );
  }

  private registerInitialSlot(slot: ShortcutSlot, clean: string): void {
    if (!clean) {
      this.slots[slot] = { shortcut: '', registered: false };
      return;
    }
    const conflict = this.checkConflict(slot, clean);
    if (conflict) {
      this.slots[slot] = { shortcut: clean, registered: false, error: conflict };
      return;
    }
    const res = this.safeRegister(clean, this.callbacks[slot]);
    if (!res.ok) {
      this.slots[slot] = {
        shortcut: clean,
        registered: false,
        error: this.formatUnavailableError(clean, res.err),
      };
      return;
    }
    this.slots[slot] = { shortcut: clean, registered: true };
  }

  private applySlot(slot: ShortcutSlot, accelerator: string): ShortcutUpdateResult {
    const clean = accelerator.trim();
    const prev = this.slots[slot].shortcut;
    const prevRegistered = this.slots[slot].registered;

    if (!clean) {
      if (prev) {
        this.safeUnregister(prev);
      }
      this.slots[slot] = { shortcut: '', registered: false };
      return { ok: true, shortcut: '', registered: false };
    }

    const conflict = this.checkConflict(slot, clean);
    if (conflict) {
      return {
        ok: false,
        shortcut: prev,
        registered: prevRegistered,
        error: conflict,
      };
    }

    const sameNormalized =
      Boolean(prev) &&
      normalizeAccelerator(prev, this.platform) === normalizeAccelerator(clean, this.platform);
    if (sameNormalized && prevRegistered && this.safeIsRegistered(clean)) {
      this.slots[slot] = { shortcut: clean, registered: true };
      return { ok: true, shortcut: clean, registered: true };
    }

    if (prev && prev !== clean) {
      this.safeUnregister(prev);
    }

    const res = this.safeRegister(clean, this.callbacks[slot]);
    if (!res.ok) {
      let restored = false;
      if (prev && prev !== clean && prevRegistered) {
        restored = this.safeRegister(prev, this.callbacks[slot]).ok;
      }
      this.slots[slot] = {
        shortcut: prev,
        registered: prev === clean ? false : prevRegistered ? restored : false,
      };
      return {
        ok: false,
        shortcut: prev,
        registered: this.slots[slot].registered,
        error: this.formatUnavailableError(clean, res.err),
      };
    }

    this.slots[slot] = { shortcut: clean, registered: true };
    return { ok: true, shortcut: clean, registered: true };
  }
}

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import { normalizeLocaleCode, type SupportedLocale } from '@rokbot/protocol';
import path from 'node:path';
import { promisify } from 'node:util';
import type { DesktopRuntimePreferences } from '../shared/desktop-bridge.js';

const execFileAsync = promisify(execFile);

export const WINDOWS_RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
export const WINDOWS_RUN_VALUE = 'RokBotDesktop';

export function buildWindowsAutoStartRegArgs(
  enabled: boolean,
  exePath: string,
): { action: 'add' | 'delete'; args: string[] } {
  if (enabled) {
    return {
      action: 'add',
      args: ['add', WINDOWS_RUN_KEY, '/v', WINDOWS_RUN_VALUE, '/t', 'REG_SZ', '/d', `"${exePath}"`, '/f'],
    };
  }
  return {
    action: 'delete',
    args: ['delete', WINDOWS_RUN_KEY, '/v', WINDOWS_RUN_VALUE, '/f'],
  };
}

export async function readWindowsAutoStartRegistry(): Promise<boolean | null> {
  if (process.platform !== 'win32') return null;
  try {
    const res = await execFileAsync('reg.exe', ['query', WINDOWS_RUN_KEY, '/v', WINDOWS_RUN_VALUE], {
      windowsHide: true,
      timeout: 3000,
    });
    return res.stdout.includes(WINDOWS_RUN_VALUE);
  } catch {
    return false;
  }
}

export async function syncWindowsAutoStartRegistry(enabled: boolean, exePath: string): Promise<boolean> {
  if (process.platform !== 'win32') return enabled;
  const spec = buildWindowsAutoStartRegArgs(enabled, exePath);
  try {
    await execFileAsync('reg.exe', spec.args, { windowsHide: true, timeout: 4000 });
    return true;
  } catch {
    return !enabled;
  }
}

export function appendChromiumFeatureSwitch(
  commandLine: { getSwitchValue(name: string): string; appendSwitch(name: string, value?: string): void },
  switchName: 'enable-features' | 'disable-features',
  feature: string,
): void {
  const target = feature.trim();
  if (!target) return;
  const existingRaw = commandLine.getSwitchValue(switchName) ?? '';
  const features = existingRaw
    .split(',')
    .map((f) => f.trim())
    .filter(Boolean);
  if (!features.includes(target)) {
    features.push(target);
  }
  commandLine.appendSwitch(switchName, features.join(','));
}

export const DEFAULT_RUNTIME_PREFERENCES: DesktopRuntimePreferences = {
  spellCheckEnabled: true,
  hardwareAccelerationEnabled: true,
  cuaIndicatorEnabled: true,
};

/**
 * Synchronously reads `desktop-settings.json` before `app.whenReady()` so
 * `app.disableHardwareAcceleration()` can be applied prior to Chromium GPU init.
 */
export function readRuntimePreferencesSync(filePath: string): DesktopRuntimePreferences {
  try {
    const raw = fsSync.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<DesktopRuntimePreferences>;
    return {
      spellCheckEnabled:
        typeof parsed.spellCheckEnabled === 'boolean'
          ? parsed.spellCheckEnabled
          : DEFAULT_RUNTIME_PREFERENCES.spellCheckEnabled,
      hardwareAccelerationEnabled:
        typeof parsed.hardwareAccelerationEnabled === 'boolean'
          ? parsed.hardwareAccelerationEnabled
          : DEFAULT_RUNTIME_PREFERENCES.hardwareAccelerationEnabled,
      cuaIndicatorEnabled:
        typeof parsed.cuaIndicatorEnabled === 'boolean'
          ? parsed.cuaIndicatorEnabled
          : DEFAULT_RUNTIME_PREFERENCES.cuaIndicatorEnabled,
    };
  } catch {
    return { ...DEFAULT_RUNTIME_PREFERENCES };
  }
}

export type DesktopThemeSource = 'system' | 'light' | 'dark';

export type SpotlightOpenTrigger = 'shortcut' | 'floating-button';

export type SpotlightHoldPickKey = 'Alt' | 'Control' | 'Meta' | 'Shift' | 'off';

export function parseSpotlightHoldPickKey(raw: unknown): SpotlightHoldPickKey {
  if (raw === 'Alt' || raw === 'Control' || raw === 'Meta' || raw === 'Shift' || raw === 'off') {
    return raw;
  }
  return 'Alt';
}

export function resolveSpotlightAutoPick(
  trigger: SpotlightOpenTrigger | undefined,
  prefs: { autoPickOnShortcut: boolean; autoPickOnFloatingButton: boolean },
  explicitStartPick?: boolean,
): boolean {
  if (typeof explicitStartPick === 'boolean') return explicitStartPick;
  if (trigger === 'floating-button') return prefs.autoPickOnFloatingButton;
  return prefs.autoPickOnShortcut;
}

function parseThemeSource(raw: unknown): DesktopThemeSource | undefined {
  return raw === 'system' || raw === 'light' || raw === 'dark' ? raw : undefined;
}

export interface DesktopMountSavedPrefs {
  enabled: boolean;
  agentId?: string;
  x?: number;
  y?: number;
}

export class DesktopRuntimeSettingsStore {
  private readonly filePath: string;
  private prefs: DesktopRuntimePreferences;
  private openAtLogin = false;
  private tailcatEnabled = true;
  private themeSource: DesktopThemeSource | undefined;
  private language: SupportedLocale | undefined;
  private desktopMount: DesktopMountSavedPrefs = { enabled: false };
  private spotlightShortcut: string | undefined;
  private cuaEmergencyStopShortcut: string | undefined;
  private spotlightCursorFollow = false;
  private spotlightAutoPickOnShortcut = true;
  private spotlightAutoPickOnFloatingButton = false;
  private spotlightHoldPickKey: SpotlightHoldPickKey = 'Alt';
  private initialHardwareAccel: boolean;
  private persistChain: Promise<void> = Promise.resolve();

  constructor(filePath: string) {
    this.filePath = filePath;
    this.prefs = readRuntimePreferencesSync(filePath);
    try {
      const raw = fsSync.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw) as {
        openAtLogin?: unknown;
        tailcatEnabled?: unknown;
        themeSource?: unknown;
        language?: unknown;
        desktopMount?: unknown;
        spotlightShortcut?: unknown;
        cuaEmergencyStopShortcut?: unknown;
        spotlightCursorFollow?: unknown;
        spotlightAutoPickOnShortcut?: unknown;
        spotlightAutoPickOnFloatingButton?: unknown;
        spotlightHoldPickKey?: unknown;
      };
      this.openAtLogin = typeof parsed.openAtLogin === 'boolean' ? parsed.openAtLogin : false;
      this.tailcatEnabled = typeof parsed.tailcatEnabled === 'boolean' ? parsed.tailcatEnabled : true;
      this.themeSource = parseThemeSource(parsed.themeSource);
      this.language = typeof parsed.language === 'string' && parsed.language.trim() ? normalizeLocaleCode(parsed.language) : undefined;
      if (parsed.desktopMount && typeof parsed.desktopMount === 'object') {
        const dm = parsed.desktopMount as Record<string, unknown>;
        this.desktopMount = {
          enabled: dm.enabled === true,
          ...(typeof dm.agentId === 'string' && dm.agentId.trim() ? { agentId: dm.agentId.trim() } : {}),
          ...(typeof dm.x === 'number' && Number.isFinite(dm.x) ? { x: Math.round(dm.x) } : {}),
          ...(typeof dm.y === 'number' && Number.isFinite(dm.y) ? { y: Math.round(dm.y) } : {}),
        };
      }
      this.spotlightShortcut =
        typeof parsed.spotlightShortcut === 'string'
          ? parsed.spotlightShortcut.trim()
          : undefined;
      this.cuaEmergencyStopShortcut =
        typeof parsed.cuaEmergencyStopShortcut === 'string'
          ? parsed.cuaEmergencyStopShortcut.trim()
          : undefined;
      this.spotlightCursorFollow = parsed.spotlightCursorFollow === true;
      this.spotlightAutoPickOnShortcut =
        typeof parsed.spotlightAutoPickOnShortcut === 'boolean'
          ? parsed.spotlightAutoPickOnShortcut
          : true;
      this.spotlightAutoPickOnFloatingButton = parsed.spotlightAutoPickOnFloatingButton === true;
      this.spotlightHoldPickKey = parseSpotlightHoldPickKey(parsed.spotlightHoldPickKey);
    } catch {
      this.openAtLogin = false;
      this.tailcatEnabled = true;
      this.themeSource = undefined;
      this.language = undefined;
      this.desktopMount = { enabled: false };
      this.spotlightShortcut = undefined;
      this.cuaEmergencyStopShortcut = undefined;
      this.spotlightCursorFollow = false;
      this.spotlightAutoPickOnShortcut = true;
      this.spotlightAutoPickOnFloatingButton = false;
      this.spotlightHoldPickKey = 'Alt';
    }
    this.initialHardwareAccel = this.prefs.hardwareAccelerationEnabled;
  }

  get(): DesktopRuntimePreferences {
    return {
      ...this.prefs,
      ...(this.language ? { language: this.language } : {}),
      restartRequired: this.prefs.hardwareAccelerationEnabled !== this.initialHardwareAccel,
    };
  }

  getLanguage(): SupportedLocale | undefined {
    return this.language;
  }

  async setLanguage(lang: string): Promise<SupportedLocale> {
    this.language = normalizeLocaleCode(lang);
    await this.persist();
    return this.language;
  }

  async clearLanguage(): Promise<void> {
    this.language = undefined;
    await this.persist();
  }

  getOpenAtLogin(): boolean {
    return this.openAtLogin;
  }

  async setOpenAtLogin(enabled: boolean): Promise<boolean> {
    this.openAtLogin = Boolean(enabled);
    await this.persist();
    return this.openAtLogin;
  }

  getTailcatEnabled(): boolean {
    return this.tailcatEnabled;
  }

  async setTailcatEnabled(enabled: boolean): Promise<boolean> {
    this.tailcatEnabled = Boolean(enabled);
    await this.persist();
    return this.tailcatEnabled;
  }

  async setSpellCheckEnabled(enabled: boolean): Promise<DesktopRuntimePreferences> {
    this.prefs = { ...this.prefs, spellCheckEnabled: Boolean(enabled) };
    await this.persist();
    return this.get();
  }

  async setHardwareAccelerationEnabled(enabled: boolean): Promise<DesktopRuntimePreferences> {
    this.prefs = { ...this.prefs, hardwareAccelerationEnabled: Boolean(enabled) };
    await this.persist();
    return this.get();
  }

  async setCuaIndicatorEnabled(enabled: boolean): Promise<DesktopRuntimePreferences> {
    this.prefs = { ...this.prefs, cuaIndicatorEnabled: Boolean(enabled) };
    await this.persist();
    return this.get();
  }

  getThemeSource(): DesktopThemeSource | undefined {
    return this.themeSource;
  }

  async setThemeSource(source: DesktopThemeSource): Promise<DesktopThemeSource> {
    this.themeSource = parseThemeSource(source) ?? 'system';
    await this.persist();
    return this.themeSource;
  }

  getDesktopMount(): DesktopMountSavedPrefs {
    return { ...this.desktopMount };
  }

  async setDesktopMount(patch: Partial<DesktopMountSavedPrefs>): Promise<DesktopMountSavedPrefs> {
    this.desktopMount = {
      ...this.desktopMount,
      ...(typeof patch.enabled === 'boolean' ? { enabled: patch.enabled } : {}),
      ...(patch.agentId !== undefined ? { agentId: patch.agentId?.trim() || undefined } : {}),
      ...(typeof patch.x === 'number' && Number.isFinite(patch.x) ? { x: Math.round(patch.x) } : {}),
      ...(typeof patch.y === 'number' && Number.isFinite(patch.y) ? { y: Math.round(patch.y) } : {}),
    };
    await this.persist();
    return { ...this.desktopMount };
  }

  getSpotlightShortcut(): string | undefined {
    return this.spotlightShortcut;
  }

  getCuaEmergencyStopShortcut(): string | undefined {
    return this.cuaEmergencyStopShortcut;
  }

  async setCuaEmergencyStopShortcut(shortcut: string): Promise<string> {
    this.cuaEmergencyStopShortcut = shortcut.trim();
    await this.persist();
    return this.cuaEmergencyStopShortcut;
  }

  getSpotlightCursorFollow(): boolean {
    return this.spotlightCursorFollow;
  }

  getSpotlightAutoPickOnShortcut(): boolean {
    return this.spotlightAutoPickOnShortcut;
  }

  getSpotlightAutoPickOnFloatingButton(): boolean {
    return this.spotlightAutoPickOnFloatingButton;
  }

  getSpotlightHoldPickKey(): SpotlightHoldPickKey {
    return this.spotlightHoldPickKey;
  }

  async setSpotlightPrefs(patch: {
    shortcut?: string;
    cursorFollow?: boolean;
    autoPickOnShortcut?: boolean;
    autoPickOnFloatingButton?: boolean;
    holdPickKey?: SpotlightHoldPickKey;
  }): Promise<{
    shortcut?: string;
    cursorFollow: boolean;
    autoPickOnShortcut: boolean;
    autoPickOnFloatingButton: boolean;
    holdPickKey: SpotlightHoldPickKey;
  }> {
    if (patch.shortcut !== undefined) {
      this.spotlightShortcut = patch.shortcut.trim();
    }
    if (typeof patch.cursorFollow === 'boolean') {
      this.spotlightCursorFollow = patch.cursorFollow;
    }
    if (typeof patch.autoPickOnShortcut === 'boolean') {
      this.spotlightAutoPickOnShortcut = patch.autoPickOnShortcut;
    }
    if (typeof patch.autoPickOnFloatingButton === 'boolean') {
      this.spotlightAutoPickOnFloatingButton = patch.autoPickOnFloatingButton;
    }
    if (patch.holdPickKey !== undefined) {
      this.spotlightHoldPickKey = parseSpotlightHoldPickKey(patch.holdPickKey);
    }
    await this.persist();
    return {
      shortcut: this.spotlightShortcut,
      cursorFollow: this.spotlightCursorFollow,
      autoPickOnShortcut: this.spotlightAutoPickOnShortcut,
      autoPickOnFloatingButton: this.spotlightAutoPickOnFloatingButton,
      holdPickKey: this.spotlightHoldPickKey,
    };
  }

  private persist(): Promise<void> {
    const run = this.persistChain.then(() => this.persistOnce());
    this.persistChain = run.catch(() => {});
    return run;
  }

  private async persistOnce(): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    try {
      await fs.writeFile(
        tmp,
        JSON.stringify(
          {
            spellCheckEnabled: this.prefs.spellCheckEnabled,
            hardwareAccelerationEnabled: this.prefs.hardwareAccelerationEnabled,
            cuaIndicatorEnabled: this.prefs.cuaIndicatorEnabled !== false,
            openAtLogin: this.openAtLogin,
            tailcatEnabled: this.tailcatEnabled,
            ...(this.themeSource ? { themeSource: this.themeSource } : {}),
            ...(this.language ? { language: this.language } : {}),
            desktopMount: this.desktopMount,
            ...(this.spotlightShortcut !== undefined ? { spotlightShortcut: this.spotlightShortcut } : {}),
            ...(this.cuaEmergencyStopShortcut !== undefined
              ? { cuaEmergencyStopShortcut: this.cuaEmergencyStopShortcut }
              : {}),
            spotlightCursorFollow: this.spotlightCursorFollow,
            spotlightAutoPickOnShortcut: this.spotlightAutoPickOnShortcut,
            spotlightAutoPickOnFloatingButton: this.spotlightAutoPickOnFloatingButton,
            spotlightHoldPickKey: this.spotlightHoldPickKey,
          },
          null,
          2,
        ),
        { encoding: 'utf8', mode: 0o600, flag: 'wx' },
      );
      await fs.rename(tmp, this.filePath);
    } catch (err) {
      await fs.unlink(tmp).catch(() => {});
      throw err;
    }
  }
}

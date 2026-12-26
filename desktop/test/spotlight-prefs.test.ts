import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DesktopRuntimeSettingsStore,
  parseSpotlightHoldPickKey,
  resolveSpotlightAutoPick,
} from '../src/main/desktop-settings.js';
import {
  buildHelperExcludeArgs,
  parseMediaSourceWindowId,
} from '../src/main/screen-pick.js';

const tmpDirs: string[] = [];

async function makeTempSettingsFile(initialJson?: Record<string, unknown>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-spotlight-prefs-'));
  tmpDirs.push(dir);
  const filePath = path.join(dir, 'desktop-settings.json');
  if (initialJson) {
    await fs.writeFile(filePath, JSON.stringify(initialJson, null, 2), 'utf8');
  }
  return filePath;
}

afterEach(async () => {
  await Promise.all(tmpDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

describe('DesktopRuntimeSettingsStore spotlight auto-pick & hold-key prefs', () => {
  it('defaults shortcut auto-pick ON, floating-button auto-pick OFF, and holdPickKey to Alt on missing file', async () => {
    const file = await makeTempSettingsFile();
    const store = new DesktopRuntimeSettingsStore(file);
    expect(store.getSpotlightAutoPickOnShortcut()).toBe(true);
    expect(store.getSpotlightAutoPickOnFloatingButton()).toBe(false);
    expect(store.getSpotlightHoldPickKey()).toBe('Alt');
  });

  it('preserves defaults when upgrading from legacy desktop-settings.json', async () => {
    const file = await makeTempSettingsFile({
      spellCheckEnabled: true,
      hardwareAccelerationEnabled: true,
      spotlightShortcut: 'Alt+Space',
      spotlightCursorFollow: true,
    });
    const store = new DesktopRuntimeSettingsStore(file);
    expect(store.getSpotlightCursorFollow()).toBe(true);
    expect(store.getSpotlightAutoPickOnShortcut()).toBe(true);
    expect(store.getSpotlightAutoPickOnFloatingButton()).toBe(false);
    expect(store.getSpotlightHoldPickKey()).toBe('Alt');
  });

  it('persists independent toggles and holdPickKey across reloads', async () => {
    const file = await makeTempSettingsFile();
    const store = new DesktopRuntimeSettingsStore(file);

    const next = await store.setSpotlightPrefs({
      autoPickOnShortcut: false,
      autoPickOnFloatingButton: true,
      holdPickKey: 'Control',
    });
    expect(next.autoPickOnShortcut).toBe(false);
    expect(next.autoPickOnFloatingButton).toBe(true);
    expect(next.holdPickKey).toBe('Control');

    const reloaded = new DesktopRuntimeSettingsStore(file);
    expect(reloaded.getSpotlightAutoPickOnShortcut()).toBe(false);
    expect(reloaded.getSpotlightAutoPickOnFloatingButton()).toBe(true);
    expect(reloaded.getSpotlightHoldPickKey()).toBe('Control');
  });

  it('falls back to Alt for invalid holdPickKey values', () => {
    expect(parseSpotlightHoldPickKey('Meta')).toBe('Meta');
    expect(parseSpotlightHoldPickKey('Shift')).toBe('Shift');
    expect(parseSpotlightHoldPickKey('off')).toBe('off');
    expect(parseSpotlightHoldPickKey('bogus')).toBe('Alt');
    expect(parseSpotlightHoldPickKey(undefined)).toBe('Alt');
  });
});

describe('resolveSpotlightAutoPick', () => {
  const defaults = { autoPickOnShortcut: true, autoPickOnFloatingButton: false };

  it('resolves trigger defaults independently', () => {
    expect(resolveSpotlightAutoPick('shortcut', defaults)).toBe(true);
    expect(resolveSpotlightAutoPick('floating-button', defaults)).toBe(false);
    expect(resolveSpotlightAutoPick(undefined, defaults)).toBe(true);
  });

  it('respects explicit startPick override over preferences', () => {
    expect(resolveSpotlightAutoPick('floating-button', defaults, true)).toBe(true);
    expect(resolveSpotlightAutoPick('shortcut', defaults, false)).toBe(false);
  });
});

describe('screen-pick window ID exclusion helpers', () => {
  it('parses Electron window media source IDs and rejects invalid values', () => {
    expect(parseMediaSourceWindowId('window:28170:0')).toBe(28170);
    expect(parseMediaSourceWindowId('window:42:1')).toBe(42);
    expect(parseMediaSourceWindowId('screen:1:0')).toBeNull();
    expect(parseMediaSourceWindowId('window:0:0')).toBeNull();
    expect(parseMediaSourceWindowId('')).toBeNull();
    expect(parseMediaSourceWindowId(null)).toBeNull();
  });

  it('emits --exclude-window-ids without --exclude-pid when only window IDs are passed', () => {
    expect(buildHelperExcludeArgs({ excludeWindowIds: [101, 202, 101, -1, 0] })).toEqual([
      '--exclude-window-ids',
      '101,202',
    ]);
    expect(buildHelperExcludeArgs({ excludePid: 999 })).toEqual(['--exclude-pid', '999']);
    expect(buildHelperExcludeArgs({})).toEqual([]);
  });
});

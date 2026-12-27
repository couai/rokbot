import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CuaDriver, createNullSafeAdapter } from '../src/main/cua-driver.js';
import {
  CUA_INDICATOR_DELAY_MS,
  CuaIndicatorVisibilityController,
} from '../src/main/cua-indicator-visibility.js';
import {
  DesktopRuntimeSettingsStore,
  readRuntimePreferencesSync,
} from '../src/main/desktop-settings.js';
import type { CuaDriverSnapshot } from '../src/shared/desktop-bridge.js';

function makeSnapshot(overrides: Partial<CuaDriverSnapshot>): CuaDriverSnapshot {
  return {
    pluginId: 'cua-driver',
    enabled: true,
    available: true,
    running: false,
    emergencyStopped: false,
    platform: 'darwin',
    machineId: 'mac-1',
    version: '2.0.0',
    capabilities: ['cua', 'cua-v2'],
    permissions: { accessibility: 'granted', screenRecording: 'granted', canPrompt: false },
    displays: [],
    actionLogCount: 0,
    updatedAtMs: Date.now(),
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('CuaIndicatorVisibilityController', () => {
  it('never shows for fast CUA operations completing before delayMs', () => {
    vi.useFakeTimers();
    const onShow = vi.fn();
    const onHide = vi.fn();
    const ctrl = new CuaIndicatorVisibilityController({
      delayMs: CUA_INDICATOR_DELAY_MS,
      onShow,
      onHide,
    });

    const start = Date.now();
    ctrl.update(
      makeSnapshot({
        running: true,
        activeTask: { action: 'cua_click', summary: 'click', startedAtMs: start },
      }),
    );

    vi.advanceTimersByTime(1500);
    expect(onShow).not.toHaveBeenCalled();

    ctrl.update(makeSnapshot({ running: false }));
    vi.advanceTimersByTime(5000);
    expect(onShow).not.toHaveBeenCalled();
    expect(onHide).not.toHaveBeenCalled();
    ctrl.dispose();
  });

  it('shows once elapsed reaches delayMs even with step updates sharing startedAtMs, and hides immediately on stop', () => {
    vi.useFakeTimers();
    const onShow = vi.fn();
    const onHide = vi.fn();
    const ctrl = new CuaIndicatorVisibilityController({
      delayMs: CUA_INDICATOR_DELAY_MS,
      onShow,
      onHide,
    });

    const start = Date.now();
    ctrl.update(
      makeSnapshot({
        running: true,
        activeTask: { action: 'cua_batch', summary: 'step 1', startedAtMs: start, stepIndex: 1, totalSteps: 3 },
      }),
    );

    vi.advanceTimersByTime(1500);
    ctrl.update(
      makeSnapshot({
        running: true,
        activeTask: { action: 'cua_batch', summary: 'step 2', startedAtMs: start, stepIndex: 2, totalSteps: 3 },
      }),
    );

    vi.advanceTimersByTime(1499);
    expect(onShow).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(onShow).toHaveBeenCalledTimes(1);
    expect(ctrl.isVisible()).toBe(true);

    ctrl.update(makeSnapshot({ running: false, emergencyStopped: true }));
    expect(onHide).toHaveBeenCalledTimes(1);
    expect(ctrl.isVisible()).toBe(false);
    ctrl.dispose();
  });

  it('respects enabled=false, hides immediately when disabled mid-run, and shows immediately when re-enabled during a long run', () => {
    vi.useFakeTimers();
    const onShow = vi.fn();
    const onHide = vi.fn();
    const ctrl = new CuaIndicatorVisibilityController({
      delayMs: CUA_INDICATOR_DELAY_MS,
      enabled: false,
      onShow,
      onHide,
    });

    const start = Date.now();
    ctrl.update(
      makeSnapshot({
        running: true,
        activeTask: { action: 'cua_act', summary: 'long task', startedAtMs: start },
      }),
    );

    vi.advanceTimersByTime(5000);
    expect(onShow).not.toHaveBeenCalled();
    expect(ctrl.isVisible()).toBe(false);

    // Re-enable while task is already past threshold -> shows immediately
    ctrl.setEnabled(true);
    expect(onShow).toHaveBeenCalledTimes(1);
    expect(ctrl.isVisible()).toBe(true);

    // Disable while visible -> hides immediately
    ctrl.setEnabled(false);
    expect(onHide).toHaveBeenCalledTimes(1);
    expect(ctrl.isVisible()).toBe(false);

    // Re-enable while still running past threshold -> shows again
    ctrl.setEnabled(true);
    expect(onShow).toHaveBeenCalledTimes(2);
    ctrl.dispose();
  });
});

describe('DesktopRuntimeSettingsStore cuaIndicatorEnabled persistence', () => {
  it('defaults to true and persists false/true across store reloads', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cua-pref-'));
    const filePath = path.join(tmpDir, 'desktop-settings.json');
    try {
      const store1 = new DesktopRuntimeSettingsStore(filePath);
      expect(store1.get().cuaIndicatorEnabled).toBe(true);
      expect(readRuntimePreferencesSync(filePath).cuaIndicatorEnabled).toBe(true);

      const updatedOff = await store1.setCuaIndicatorEnabled(false);
      expect(updatedOff.cuaIndicatorEnabled).toBe(false);

      const store2 = new DesktopRuntimeSettingsStore(filePath);
      expect(store2.get().cuaIndicatorEnabled).toBe(false);
      expect(readRuntimePreferencesSync(filePath).cuaIndicatorEnabled).toBe(false);

      const updatedOn = await store2.setCuaIndicatorEnabled(true);
      expect(updatedOn.cuaIndicatorEnabled).toBe(true);
      expect(readRuntimePreferencesSync(filePath).cuaIndicatorEnabled).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('CuaDriver concurrent activeTasks, attribution, and silent mode', () => {
  it('propagates agentId/conversationAgentId, preserves startedAtMs across batch steps, and keeps concurrent tasks', async () => {
    const snapshots: CuaDriverSnapshot[] = [];
    const base = createNullSafeAdapter('darwin');
    const driver = new CuaDriver({
      adapter: {
        ...base,
        mouseClick: vi.fn(async () => {
          await new Promise((r) => setTimeout(r, 15));
        }),
      },
      enabled: true,
      onStatusChange: (snap) => snapshots.push(snap),
    });

    await driver.executeCommand(
      'cua_batch',
      {
        stepSummary: 'Group flow',
        steps: [
          { tool: 'cua_click', args: { x: 10, y: 10 } },
          { tool: 'cua_click', args: { x: 20, y: 20 } },
        ],
      },
      {
        skipPermissionCheck: true,
        agentId: 'bot-a',
        conversationAgentId: 'group-1',
      },
    );
    await new Promise((r) => setTimeout(r, 25));

    const step1 = snapshots.find((s) => s.activeTask?.stepIndex === 1);
    const step2 = snapshots.find((s) => s.activeTask?.stepIndex === 2);
    expect(step1?.activeTask?.agentId).toBe('bot-a');
    expect(step1?.activeTask?.conversationAgentId).toBe('group-1');
    expect(step2?.activeTask?.agentId).toBe('bot-a');
    expect(step2?.activeTask?.conversationAgentId).toBe('group-1');
    expect(step2?.activeTask?.startedAtMs).toBe(step1?.activeTask?.startedAtMs);

    // Concurrent tasks do not clobber each other
    const concSnaps: CuaDriverSnapshot[] = [];
    let releaseA!: () => void;
    let releaseB!: () => void;
    const concDriver = new CuaDriver({
      adapter: {
        ...base,
        mouseClick: vi.fn(async (x) => {
          await new Promise<void>((resolve) => {
            if (x === 1) releaseA = resolve;
            else releaseB = resolve;
          });
        }),
      },
      enabled: true,
      onStatusChange: (snap) => concSnaps.push(snap),
    });

    const pA = concDriver.executeCommand(
      'cua_click',
      { x: 1, y: 1 },
      { skipPermissionCheck: true, agentId: 'bot-a', conversationAgentId: 'bot-a' },
    );
    const pB = concDriver.executeCommand(
      'cua_click',
      { x: 2, y: 2 },
      { skipPermissionCheck: true, agentId: 'bot-b', conversationAgentId: 'bot-b' },
    );
    await new Promise((r) => setTimeout(r, 20));
    const mid = await concDriver.getStatus();
    expect(mid.running).toBe(true);
    expect(mid.activeTasks?.map((t) => t.agentId).sort()).toEqual(['bot-a', 'bot-b']);

    releaseA();
    await pA;
    await new Promise((r) => setTimeout(r, 15));
    const afterA = await concDriver.getStatus();
    expect(afterA.running).toBe(true);
    expect(afterA.activeTasks?.map((t) => t.agentId)).toEqual(['bot-b']);

    releaseB();
    await pB;
    await new Promise((r) => setTimeout(r, 15));
    const afterB = await concDriver.getStatus();
    expect(afterB.running).toBe(false);
    expect(afterB.activeTasks).toBeUndefined();
    expect(concSnaps.some((s) => (s.activeTasks?.length ?? 0) === 2)).toBe(true);
  });

  it('does not track or emit activeTask for silent helper calls', async () => {
    const onStatusChange = vi.fn();
    const base = createNullSafeAdapter('darwin');
    const driver = new CuaDriver({
      adapter: {
        ...base,
        captureScreen: vi.fn(async () => ({
          base64: 'abc',
          mimeType: 'image/jpeg' as const,
          width: 100,
          height: 100,
        })),
      },
      enabled: true,
      onStatusChange,
    });

    await driver.executeCommand('cua_screenshot', { format: 'jpeg' }, { skipPermissionCheck: true, silent: true });
    await new Promise((r) => setTimeout(r, 20));
    expect(onStatusChange).not.toHaveBeenCalled();
    const status = await driver.getStatus();
    expect(status.running).toBe(false);
    expect(status.activeTask).toBeUndefined();
  });
});

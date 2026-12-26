import { describe, expect, it, vi } from 'vitest';
import {
  clampRectToBounds,
  defaultSpotlightShortcut,
  formatScreenPickContextNote,
  rectFromPoints,
  ScreenPickController,
  toDisplayLocalRect,
} from '../src/main/screen-pick.js';
import type { ScreenPickItem, ScreenPickOverlayState } from '../src/shared/desktop-bridge.js';

describe('screen-pick geometry & shortcut defaults', () => {
  it('returns official platform default shortcuts', () => {
    expect(defaultSpotlightShortcut('darwin')).toBe('Alt+Space');
    expect(defaultSpotlightShortcut('win32')).toBe('Alt+Space');
    expect(defaultSpotlightShortcut('linux')).toBe('Control+Alt+Space');
  });

  it('computes normalized rects, clamps to display bounds, and converts to display-local', () => {
    const raw = rectFromPoints({ x: 300, y: 240 }, { x: 100, y: 90 });
    expect(raw).toEqual({ x: 100, y: 90, width: 200, height: 150 });

    const display = { x: 1440, y: 0, width: 1920, height: 1080 };
    const clamped = clampRectToBounds({ x: 1400, y: -10, width: 300, height: 200 }, display);
    expect(clamped).toEqual({ x: 1440, y: 0, width: 260, height: 190 });
    expect(toDisplayLocalRect(clamped, display)).toEqual({ x: 0, y: 0, width: 260, height: 190 });
  });

  it('formats structured screen context notes for prompts', () => {
    const item: ScreenPickItem = {
      pickId: 'pick-1',
      scope: 'element',
      displayId: '1',
      rect: { x: 10, y: 20, width: 300, height: 120 },
      target: {
        appName: 'Safari',
        windowTitle: 'Example Docs',
        windowFrame: { x: 0, y: 0, width: 1200, height: 800 },
        rect: { x: 10, y: 20, width: 300, height: 120 },
        element: {
          role: 'AXButton',
          label: 'Deploy',
          url: 'https://example.com',
          value: 'Click to deploy',
        },
      },
      screenshot: { base64: 'AAA', mimeType: 'image/png', width: 300, height: 120, filename: 'p.png' },
      createdAtMs: 1,
    };
    const note = formatScreenPickContextNote([item]);
    expect(note).toContain('Safari');
    expect(note).toContain('Example Docs');
    expect(note).toContain('element: Deploy');
    expect(note).toContain('300x120');
  });
});

describe('ScreenPickController', () => {
  const createHarness = (initialNow = 1000) => {
    let clock = initialNow;
    const states: ScreenPickOverlayState[] = [];
    const picked: Array<{ item: ScreenPickItem; mode: string; replaces: string[] }> = [];
    const unpicked: string[] = [];
    const voicePicked: ScreenPickItem[] = [];
    const ensureOverlays = vi.fn();
    const hideOverlays = vi.fn();
    const inspectPoint = vi.fn(async (pt: { x: number; y: number }) => ({
      appName: 'Xcode',
      windowTitle: 'App.swift',
      windowFrame: { x: 0, y: 0, width: 1200, height: 800 },
      rect: { x: pt.x - 40, y: pt.y - 20, width: 120, height: 60 },
      label: 'Run Button',
      element: { role: 'AXButton', label: 'Run Button', frame: { x: pt.x - 40, y: pt.y - 20, width: 120, height: 60 } },
    }));
    const inspectArea = vi.fn(async (rect: { x: number; y: number; width: number; height: number }) => ({
      appName: 'Finder',
      windowTitle: 'Downloads',
      windowFrame: { x: 0, y: 0, width: 1200, height: 800 },
      rect,
      label: 'Downloads',
    }));
    const captureRect = vi.fn(async (rect: { x: number; y: number; width: number; height: number }) => ({
      base64: 'iVBORw0KGgo=',
      mimeType: 'image/png' as const,
      width: rect.width,
      height: rect.height,
      filename: 'pick.png',
    }));

    const controller = new ScreenPickController({
      platform: 'darwin',
      excludePid: 999,
      getDisplays: () => [{ id: '1', bounds: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 2 }],
      getDisplayNearestPoint: () => ({ id: '1', bounds: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 2 }),
      ensureOverlays,
      hideOverlays,
      broadcastState: (s) => states.push(s),
      emitPicked: (item, mode, replaces) => picked.push({ item, mode, replaces }),
      emitUnpicked: (id) => unpicked.push(id),
      emitVoicePicked: (item) => voicePicked.push(item),
      inspectPoint,
      inspectArea,
      captureRect,
      now: () => clock,
    });

    return {
      controller,
      states,
      picked,
      unpicked,
      voicePicked,
      ensureOverlays,
      hideOverlays,
      inspectPoint,
      inspectArea,
      captureRect,
      advance: (ms: number) => {
        clock += ms;
      },
    };
  };

  it('starts overlay, throttles hover inspection, and updates bot metadata live', async () => {
    const h = createHarness();
    await h.controller.start({ bot: { agentId: 'b1', name: 'Alpha', color: '#ff0000' } });
    expect(h.ensureOverlays).toHaveBeenCalledTimes(1);
    expect(h.controller.isActive()).toBe(true);

    await h.controller.hoverAt({ x: 200, y: 200 });
    expect(h.inspectPoint).toHaveBeenCalledTimes(1);
    // Within 80ms throttle window -> skipped
    h.advance(30);
    await h.controller.hoverAt({ x: 220, y: 210 });
    expect(h.inspectPoint).toHaveBeenCalledTimes(1);
    // After 80ms -> inspected again
    h.advance(80);
    await h.controller.hoverAt({ x: 260, y: 240 });
    expect(h.inspectPoint).toHaveBeenCalledTimes(2);

    h.controller.setBot({ agentId: 'b2', name: 'Beta', color: '#00ff00' });
    expect(h.states.at(-1)?.bot?.name).toBe('Beta');
    expect(h.states.at(-1)?.bot?.color).toBe('#00ff00');

    h.controller.stop();
    expect(h.controller.isActive()).toBe(false);
    expect(h.hideOverlays).toHaveBeenCalledTimes(1);
  });

  it('supports click pick, drag area pick, additive toggle-off, and voice-mode emission', async () => {
    const h = createHarness();
    await h.controller.start({ voiceActive: true });

    const first = await h.controller.pickAt({ x: 200, y: 200 });
    expect(first?.scope).toBe('element');
    expect(h.picked).toHaveLength(1);
    expect(h.picked[0]?.mode).toBe('first');
    expect(h.voicePicked).toHaveLength(1);

    // Additive drag area pick keeps both selections
    const second = await h.controller.pickArea({ x: 400, y: 300, width: 180, height: 120 }, { additive: true });
    expect(second?.scope).toBe('area');
    expect(h.controller.getState().selections).toHaveLength(2);
    expect(h.picked[1]?.mode).toBe('add');
    expect(h.voicePicked).toHaveLength(2);

    // Additive pick on same rect toggles it off
    const toggled = await h.controller.pickArea({ x: 400, y: 300, width: 180, height: 120 }, { additive: true });
    expect(toggled).toBeNull();
    expect(h.unpicked).toEqual([second!.pickId]);
    expect(h.controller.getState().selections).toHaveLength(1);
  });
});

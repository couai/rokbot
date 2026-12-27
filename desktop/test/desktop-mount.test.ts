import { describe, expect, it } from 'vitest';
import {
  CALL_BAR_COMPACT_HEIGHT,
  CALL_BAR_EXPANDED_HEIGHT,
  CALL_BAR_MARGIN_TOP,
  CALL_BAR_WIDTH,
  clampCallBarPosition,
  clampOrbPosition,
  computeAnchoredCallBarBounds,
  computeAnchoredMountBounds,
  createHiddenCallBarState,
  createShownCallBarState,
  DESKTOP_MOUNT_COMPACT_SIZE,
  DESKTOP_MOUNT_MARGIN_BOTTOM,
  DESKTOP_MOUNT_MARGIN_RIGHT,
  type CallBarLifecycleState,
} from '../src/main/desktop-mount-geometry.js';
import {
  buildDesktopMountWindowOptions,
  buildSpotlightWindowOptions,
  clampSpotlightDragPosition,
  computeSpotlightBounds,
  enforceAuxiliaryWindowSkipTaskbar,
  resolveFloatingOverlayWindowType,
  setAuxiliaryWindowFocusable,
  SPOTLIGHT_CARD_TOP_OFFSET,
  SPOTLIGHT_WINDOW_HEIGHT,
  SPOTLIGHT_WINDOW_WIDTH,
} from '../src/main/window-state.js';

describe('DesktopMount geometry helpers', () => {
  const primary = { x: 0, y: 0, width: 1440, height: 900 };
  const negativeLeftMonitor = { x: -1920, y: 0, width: 1920, height: 1080 };

  it('defaults orb to bottom-right with margin and clamps inside primary and negative multi-monitor workAreas', () => {
    const def = clampOrbPosition(undefined, undefined, primary);
    expect(def).toEqual({
      x: 1440 - DESKTOP_MOUNT_COMPACT_SIZE - DESKTOP_MOUNT_MARGIN_RIGHT,
      y: 900 - DESKTOP_MOUNT_COMPACT_SIZE - DESKTOP_MOUNT_MARGIN_BOTTOM,
    });

    expect(clampOrbPosition(-50, 9999, primary)).toEqual({
      x: 0,
      y: 900 - DESKTOP_MOUNT_COMPACT_SIZE,
    });

    expect(clampOrbPosition(-2500, -100, negativeLeftMonitor)).toEqual({
      x: -1920,
      y: 0,
    });
    expect(clampOrbPosition(-10, 500, negativeLeftMonitor)).toEqual({
      x: -DESKTOP_MOUNT_COMPACT_SIZE,
      y: 500,
    });
  });

  it('expands inward and upward from bottom-right orb while keeping orb edges stationary', () => {
    const orb = clampOrbPosition(undefined, undefined, primary);
    const expanded = computeAnchoredMountBounds(orb, { width: 216, height: 276 }, primary);
    expect(expanded.horizontalAlign).toBe('right');
    expect(expanded.verticalAlign).toBe('bottom');
    expect(expanded.x + expanded.width).toBe(orb.x + DESKTOP_MOUNT_COMPACT_SIZE);
    expect(expanded.y + expanded.height).toBe(orb.y + DESKTOP_MOUNT_COMPACT_SIZE);
    expect(expanded.x).toBeGreaterThanOrEqual(primary.x);
    expect(expanded.y).toBeGreaterThanOrEqual(primary.y);
    expect(expanded.x + expanded.width).toBeLessThanOrEqual(primary.x + primary.width);
    expect(expanded.y + expanded.height).toBeLessThanOrEqual(primary.y + primary.height);

    const collapsed = computeAnchoredMountBounds(
      { x: expanded.orbX, y: expanded.orbY },
      { width: DESKTOP_MOUNT_COMPACT_SIZE, height: DESKTOP_MOUNT_COMPACT_SIZE },
      primary,
    );
    expect(collapsed.x).toBe(orb.x);
    expect(collapsed.y).toBe(orb.y);
    expect(collapsed.width).toBe(DESKTOP_MOUNT_COMPACT_SIZE);
    expect(collapsed.height).toBe(DESKTOP_MOUNT_COMPACT_SIZE);
  });

  it('expands rightward and downward from top-left orb and inward for top-right and bottom-left corners', () => {
    const topLeft = computeAnchoredMountBounds({ x: 12, y: 16 }, { width: 216, height: 276 }, primary);
    expect(topLeft.horizontalAlign).toBe('left');
    expect(topLeft.verticalAlign).toBe('top');
    expect(topLeft.x).toBe(12);
    expect(topLeft.y).toBe(16);

    const topRight = computeAnchoredMountBounds({ x: 1340, y: 16 }, { width: 216, height: 276 }, primary);
    expect(topRight.horizontalAlign).toBe('right');
    expect(topRight.verticalAlign).toBe('top');
    expect(topRight.x + topRight.width).toBe(1340 + DESKTOP_MOUNT_COMPACT_SIZE);
    expect(topRight.y).toBe(16);

    const bottomLeft = computeAnchoredMountBounds({ x: 12, y: 800 }, { width: 216, height: 276 }, primary);
    expect(bottomLeft.horizontalAlign).toBe('left');
    expect(bottomLeft.verticalAlign).toBe('bottom');
    expect(bottomLeft.x).toBe(12);
    expect(bottomLeft.y + bottomLeft.height).toBe(800 + DESKTOP_MOUNT_COMPACT_SIZE);
  });

  it('never shifts the orb position even when tall menu hits mid-screen or constrained display height', () => {
    const shortArea = { x: 0, y: 0, width: 1280, height: 640 };
    const positions = [
      { x: 12, y: 16 },
      { x: 1180, y: 16 },
      { x: 12, y: 540 },
      { x: 1180, y: 540 },
      { x: 640, y: 310 },
      { x: 960, y: 290 },
    ];
    for (const orb of positions) {
      const res = computeAnchoredMountBounds(orb, { width: 244, height: 488 }, shortArea);
      const renderedOrbX = res.horizontalAlign === 'left' ? res.x : res.x + res.width - DESKTOP_MOUNT_COMPACT_SIZE;
      const renderedOrbY = res.verticalAlign === 'top' ? res.y : res.y + res.height - DESKTOP_MOUNT_COMPACT_SIZE;
      expect(renderedOrbX).toBe(orb.x);
      expect(renderedOrbY).toBe(orb.y);
      expect(res.x).toBeGreaterThanOrEqual(shortArea.x);
      expect(res.y).toBeGreaterThanOrEqual(shortArea.y);
      expect(res.x + res.width).toBeLessThanOrEqual(shortArea.x + shortArea.width);
      expect(res.y + res.height).toBeLessThanOrEqual(shortArea.y + shortArea.height);
    }
  });
});

describe('Spotlight transparent options and bounds helpers', () => {
  const primary = { x: 0, y: 0, width: 1440, height: 900 };
  const negativeLeftMonitor = { x: -1920, y: 0, width: 1920, height: 1080 };

  it('configures Spotlight window as truly transparent with no OS shadow or rounded chrome', () => {
    const light = buildSpotlightWindowOptions(false, primary);
    const dark = buildSpotlightWindowOptions(true, primary);
    for (const opts of [light, dark]) {
      expect(opts.frame).toBe(false);
      expect(opts.transparent).toBe(true);
      expect(opts.hasShadow).toBe(false);
      expect(opts.roundedCorners).toBe(false);
      expect(opts.acceptFirstMouse).toBe(true);
      expect(opts.backgroundColor).toBe('#00000000');
      expect(opts.width).toBe(SPOTLIGHT_WINDOW_WIDTH);
      expect(opts.height).toBe(SPOTLIGHT_WINDOW_HEIGHT);
    }
  });

  it('centers Spotlight by default and clamps cursor-follow bounds including negative displays', () => {
    const centered = computeSpotlightBounds(primary, { cursorFollow: false });
    expect(centered).toEqual({
      x: Math.round((1440 - SPOTLIGHT_WINDOW_WIDTH) / 2),
      y: Math.round((900 - SPOTLIGHT_WINDOW_HEIGHT) / 2),
      width: SPOTLIGHT_WINDOW_WIDTH,
      height: SPOTLIGHT_WINDOW_HEIGHT,
    });

    const nearCursor = computeSpotlightBounds(primary, {
      cursorFollow: true,
      cursor: { x: 600, y: 200 },
    });
    expect(nearCursor.x).toBe(Math.round(600 - SPOTLIGHT_WINDOW_WIDTH / 2));
    expect(nearCursor.y).toBe(Math.round(200 + 12 - SPOTLIGHT_CARD_TOP_OFFSET));

    const clampedRightBottom = computeSpotlightBounds(primary, {
      cursorFollow: true,
      cursor: { x: 1430, y: 890 },
    });
    expect(clampedRightBottom.x + clampedRightBottom.width).toBeLessThanOrEqual(primary.width - 8);
    expect(clampedRightBottom.y + clampedRightBottom.height).toBeLessThanOrEqual(primary.height - 8);

    const onNegative = computeSpotlightBounds(negativeLeftMonitor, {
      cursorFollow: true,
      cursor: { x: -1900, y: 20 },
    });
    expect(onNegative.x).toBe(negativeLeftMonitor.x + 8);
    expect(onNegative.y).toBe(negativeLeftMonitor.y + 8);

    const dragged = clampSpotlightDragPosition(-2500, -50, SPOTLIGHT_WINDOW_WIDTH, SPOTLIGHT_WINDOW_HEIGHT, negativeLeftMonitor);
    expect(dragged).toEqual({ x: -1920, y: 0 });
  });
});

describe('CallBar geometry helpers', () => {
  const primary = { x: 0, y: 0, width: 1440, height: 900 };

  it('defaults CallBar to top-center and clamps inside workArea', () => {
    const def = clampCallBarPosition(undefined, undefined, primary);
    expect(def).toEqual({
      x: Math.round((1440 - CALL_BAR_WIDTH) / 2),
      y: CALL_BAR_MARGIN_TOP,
    });

    expect(clampCallBarPosition(-100, -20, primary)).toEqual({ x: 0, y: 0 });
    expect(clampCallBarPosition(5000, 5000, primary)).toEqual({
      x: 1440 - CALL_BAR_WIDTH,
      y: 900 - CALL_BAR_COMPACT_HEIGHT,
    });
  });

  it('expands downward near top and flips upward near bottom while keeping the pill stationary', () => {
    const topAnchor = clampCallBarPosition(undefined, undefined, primary);
    const expandedDown = computeAnchoredCallBarBounds(
      topAnchor,
      { width: CALL_BAR_WIDTH, height: CALL_BAR_EXPANDED_HEIGHT },
      primary,
    );
    expect(expandedDown.verticalAlign).toBe('top');
    expect(expandedDown.x).toBe(topAnchor.x);
    expect(expandedDown.y).toBe(topAnchor.y);
    expect(expandedDown.height).toBe(CALL_BAR_EXPANDED_HEIGHT);

    const bottomAnchor = { x: 500, y: 810 };
    const expandedUp = computeAnchoredCallBarBounds(
      bottomAnchor,
      { width: CALL_BAR_WIDTH, height: CALL_BAR_EXPANDED_HEIGHT },
      primary,
    );
    expect(expandedUp.verticalAlign).toBe('bottom');
    expect(expandedUp.y + expandedUp.height).toBe(bottomAnchor.y + CALL_BAR_COMPACT_HEIGHT);
    expect(expandedUp.y).toBeGreaterThanOrEqual(primary.y);

    const collapsed = computeAnchoredCallBarBounds(
      { x: expandedUp.anchorX, y: expandedUp.anchorY },
      { width: CALL_BAR_WIDTH, height: CALL_BAR_COMPACT_HEIGHT },
      primary,
    );
    expect(collapsed.x).toBe(bottomAnchor.x);
    expect(collapsed.y).toBe(bottomAnchor.y);
    expect(collapsed.height).toBe(CALL_BAR_COMPACT_HEIGHT);
  });

  it('resets phase and transient call fields on hide and bumps showSeq only on hidden->visible transitions', () => {
    const initial: CallBarLifecycleState & { agentId?: string } = { visible: false };
    const firstShown = createShownCallBarState(
      initial,
      {
        agentId: 'bot-1',
        phase: 'live',
        activity: 'agent-speaking',
        elapsedSec: 42,
        caption: 'hello',
        transcript: [{ id: '1', role: 'assistant', text: 'hello' }],
        streamingText: 'he...',
      },
      false,
    );
    expect(firstShown.visible).toBe(true);
    expect(firstShown.showSeq).toBe(1);
    expect(firstShown.phase).toBe('live');

    // Updating while already visible must preserve showSeq and untouched fields
    const updatedWhileVisible = createShownCallBarState(
      firstShown,
      { elapsedSec: 43 },
      true,
    );
    expect(updatedWhileVisible.showSeq).toBe(1);
    expect(updatedWhileVisible.elapsedSec).toBe(43);
    expect(updatedWhileVisible.caption).toBe('hello');
    expect(updatedWhileVisible.transcript).toHaveLength(1);

    // Hiding must clear stale phase/activity/elapsed/transcript fields
    const hidden = createHiddenCallBarState(updatedWhileVisible);
    expect(hidden.visible).toBe(false);
    expect(hidden.showSeq).toBe(1);
    expect(hidden.phase).toBe('ended');
    expect(hidden.activity).toBe('quiet');
    expect(hidden.elapsedSec).toBe(0);
    expect(hidden.caption).toBeUndefined();
    expect(hidden.transcript).toBeUndefined();
    expect(hidden.streamingText).toBeUndefined();

    // Showing again after hide must bump showSeq and clear any residual stale state
    const secondShown = createShownCallBarState(
      { ...hidden, phase: 'live', elapsedSec: 99, caption: 'stale' },
      { agentId: 'bot-2' },
      false,
    );
    expect(secondShown.visible).toBe(true);
    expect(secondShown.showSeq).toBe(2);
    expect(secondShown.phase).toBe('connecting');
    expect(secondShown.activity).toBe('quiet');
    expect(secondShown.elapsedSec).toBe(0);
    expect(secondShown.caption).toBeUndefined();
    expect(secondShown.transcript).toBeUndefined();
    expect(secondShown.streamingText).toBeUndefined();
  });
});

describe('Auxiliary overlay taskbar suppression helpers', () => {
  it('resolves platform-specific overlay window types without forcing toolbar on Linux', () => {
    expect(resolveFloatingOverlayWindowType('win32')).toBe('toolbar');
    expect(resolveFloatingOverlayWindowType('darwin')).toBe('panel');
    expect(resolveFloatingOverlayWindowType('linux')).toBeUndefined();
  });

  it('builds DesktopMount window options with tool-window style on Windows and panel on macOS', () => {
    const bounds = { x: 1200, y: 700, width: 84, height: 84 };

    const winOpts = buildDesktopMountWindowOptions('win32', bounds);
    expect(winOpts.type).toBe('toolbar');
    expect(winOpts.skipTaskbar).toBe(true);
    expect(winOpts.focusable).toBe(true);
    expect(winOpts.minimizable).toBe(false);
    expect(winOpts.maximizable).toBe(false);
    expect(winOpts.fullscreenable).toBe(false);
    expect(winOpts.frame).toBe(false);
    expect(winOpts.transparent).toBe(true);
    expect(winOpts.alwaysOnTop).toBe(true);
    expect(winOpts.show).toBe(false);
    expect(winOpts.backgroundColor).toBe('#00000000');
    expect(winOpts.x).toBe(1200);
    expect(winOpts.y).toBe(700);
    expect(winOpts.width).toBe(84);
    expect(winOpts.height).toBe(84);

    const macOpts = buildDesktopMountWindowOptions('darwin', bounds);
    expect(macOpts.type).toBe('panel');
    expect(macOpts.skipTaskbar).toBe(true);

    const linuxOpts = buildDesktopMountWindowOptions('linux', bounds);
    expect('type' in linuxOpts).toBe(false);
    expect(linuxOpts.skipTaskbar).toBe(true);
  });

  it('enforces skipTaskbar safely on null, destroyed, and live windows', () => {
    enforceAuxiliaryWindowSkipTaskbar(null);
    enforceAuxiliaryWindowSkipTaskbar(undefined);

    const destroyedCalls: boolean[] = [];
    enforceAuxiliaryWindowSkipTaskbar({
      isDestroyed: () => true,
      setSkipTaskbar: (skip) => destroyedCalls.push(skip),
    });
    expect(destroyedCalls).toEqual([]);

    const liveCalls: boolean[] = [];
    enforceAuxiliaryWindowSkipTaskbar({
      isDestroyed: () => false,
      setSkipTaskbar: (skip) => liveCalls.push(skip),
    });
    expect(liveCalls).toEqual([true]);
  });

  it('avoids redundant setFocusable calls and re-asserts skipTaskbar after focusable transitions', () => {
    const redundantCalls: string[] = [];
    setAuxiliaryWindowFocusable(
      {
        isDestroyed: () => false,
        isFocusable: () => true,
        setFocusable: (v) => redundantCalls.push(`focusable:${v}`),
        setSkipTaskbar: (v) => redundantCalls.push(`skipTaskbar:${v}`),
      },
      true,
    );
    expect(redundantCalls).toEqual(['skipTaskbar:true']);

    const transitionCalls: string[] = [];
    setAuxiliaryWindowFocusable(
      {
        isDestroyed: () => false,
        isFocusable: () => false,
        setFocusable: (v) => transitionCalls.push(`focusable:${v}`),
        setSkipTaskbar: (v) => transitionCalls.push(`skipTaskbar:${v}`),
      },
      true,
    );
    expect(transitionCalls).toEqual(['focusable:true', 'skipTaskbar:true']);
  });
});

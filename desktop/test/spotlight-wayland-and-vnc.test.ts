import { describe, expect, it, vi } from 'vitest';
import {
  electronAcceleratorToXdgTrigger,
  isWaylandSession,
  probeWaylandGlobalShortcutsPortal,
} from '../src/main/wayland-shortcuts';
import {
  buildVncSubframeInjectionCode,
  DEFAULT_VNC_EXIT_SHORTCUT,
  parseExitShortcutSpec,
} from '../src/main/vnc-bridge';

describe('Batch 3: Wayland GlobalShortcuts portal helper', () => {
  it('detects Wayland vs X11 sessions accurately', () => {
    expect(isWaylandSession({ XDG_SESSION_TYPE: 'wayland' })).toBe(true);
    expect(isWaylandSession({ XDG_SESSION_TYPE: 'x11', WAYLAND_DISPLAY: 'wayland-0' })).toBe(false);
    expect(isWaylandSession({ WAYLAND_DISPLAY: 'wayland-1' })).toBe(true);
    expect(isWaylandSession({})).toBe(false);
  });

  it('converts Electron accelerators to XDG trigger hints', () => {
    expect(electronAcceleratorToXdgTrigger('CmdOrCtrl+Shift+Space', 'linux')).toBe('CTRL+SHIFT+space');
    expect(electronAcceleratorToXdgTrigger('CmdOrCtrl+Alt+k', 'darwin')).toBe('LOGO+ALT+K');
  });

  it('probes portal availability and reports not_wayland outside Linux Wayland', async () => {
    const nonWayland = await probeWaylandGlobalShortcutsPortal('CmdOrCtrl+Shift+Space', {
      platform: 'darwin',
      env: {},
    });
    expect(nonWayland.status).toBe('not_wayland');

    const okExec = vi.fn(async () => ({ stdout: '(<uint32 1>,)' }));
    const avail = await probeWaylandGlobalShortcutsPortal('CmdOrCtrl+Shift+Space', {
      platform: 'linux',
      env: { XDG_SESSION_TYPE: 'wayland' },
      execFn: okExec,
    });
    expect(avail.status).toBe('available');
    expect(avail.trigger).toBe('CTRL+SHIFT+space');

    const failExec = vi.fn(async () => {
      throw new Error('org.freedesktop.DBus.Error.ServiceUnknown');
    });
    const unavail = await probeWaylandGlobalShortcutsPortal('CmdOrCtrl+Shift+Space', {
      platform: 'linux',
      env: { XDG_SESSION_TYPE: 'wayland' },
      execFn: failExec,
    });
    expect(unavail.status).toBe('unavailable');
  });
});

describe('Batch 3: VNC exit shortcut and subframe enhancements', () => {
  it('parses default and custom exit shortcut specs', () => {
    const def = parseExitShortcutSpec(DEFAULT_VNC_EXIT_SHORTCUT);
    expect(def).toEqual({
      raw: 'Ctrl+Shift+Escape',
      ctrl: true,
      meta: false,
      alt: false,
      shift: true,
      key: 'escape',
    });

    const custom = parseExitShortcutSpec('CmdOrCtrl+Alt+Q');
    expect(custom.ctrl).toBe(true);
    expect(custom.meta).toBe(true);
    expect(custom.alt).toBe(true);
    expect(custom.shift).toBe(false);
    expect(custom.key).toBe('q');
  });

  it('injects thumbnail capture, exitShortcut, and hostKeyEvent handlers', () => {
    const code = buildVncSubframeInjectionCode({
      css: 'body { margin: 0; }',
      script: 'window.__rokbotVncBridgeInstalled = true;',
    });
    expect(code).toContain('setExitShortcut');
    expect(code).toContain('captureThumbnail');
    expect(code).toContain('exitShortcut');
    expect(code).toContain('hostKeyEvent');
    expect(code).toContain('Ctrl+Shift+Escape');
  });
});

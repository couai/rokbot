import { describe, expect, it, vi } from 'vitest';
import { restoreMacDockVisibility, type MacAppLike } from '../src/main/macos-dock.js';

describe('restoreMacDockVisibility (Issue #659)', () => {
  it('no-ops on non-darwin platforms and in headless smoke mode', () => {
    const app: MacAppLike = {
      setActivationPolicy: vi.fn(),
      dock: { show: vi.fn(), setIcon: vi.fn() },
    };
    const icon = { isEmpty: () => false };

    expect(restoreMacDockVisibility({ platform: 'linux', app, icon })).toBe(false);
    expect(restoreMacDockVisibility({ platform: 'win32', app, icon })).toBe(false);
    expect(restoreMacDockVisibility({ platform: 'darwin', isHeadlessSmoke: true, app, icon })).toBe(false);

    expect(app.setActivationPolicy).not.toHaveBeenCalled();
    expect(app.dock?.show).not.toHaveBeenCalled();
    expect(app.dock?.setIcon).not.toHaveBeenCalled();
  });

  it('restores regular activation policy, shows Dock tile, and refreshes non-empty icon on darwin', () => {
    const app: MacAppLike = {
      setActivationPolicy: vi.fn(),
      dock: { show: vi.fn(() => Promise.resolve()), setIcon: vi.fn() },
    };
    const icon = { isEmpty: () => false };

    expect(restoreMacDockVisibility({ platform: 'darwin', app, icon })).toBe(true);
    expect(app.setActivationPolicy).toHaveBeenCalledWith('regular');
    expect(app.dock?.show).toHaveBeenCalledTimes(1);
    expect(app.dock?.setIcon).toHaveBeenCalledWith(icon);
  });

  it('skips setIcon when icon is null or empty', () => {
    const app: MacAppLike = {
      setActivationPolicy: vi.fn(),
      dock: { show: vi.fn(), setIcon: vi.fn() },
    };

    expect(restoreMacDockVisibility({ platform: 'darwin', app, icon: null })).toBe(true);
    expect(restoreMacDockVisibility({ platform: 'darwin', app, icon: { isEmpty: () => true } })).toBe(true);
    expect(app.dock?.setIcon).not.toHaveBeenCalled();
  });

  it('swallows sync throws and async dock.show rejections without blocking later calls', async () => {
    const app: MacAppLike = {
      setActivationPolicy: vi.fn(() => {
        throw new Error('policy denied');
      }),
      dock: {
        show: vi.fn(() => Promise.reject(new Error('dock unavailable'))),
        setIcon: vi.fn(() => {
          throw new Error('icon error');
        }),
      },
    };
    const icon = { isEmpty: () => false };

    let unhandled = 0;
    const onUnhandled = () => {
      unhandled += 1;
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      expect(restoreMacDockVisibility({ platform: 'darwin', app, icon })).toBe(true);
      await new Promise((r) => setTimeout(r, 20));
      expect(app.setActivationPolicy).toHaveBeenCalledWith('regular');
      expect(app.dock?.show).toHaveBeenCalledTimes(1);
      expect(app.dock?.setIcon).toHaveBeenCalledWith(icon);
      expect(unhandled).toBe(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

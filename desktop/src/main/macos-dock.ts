export interface DockIconLike {
  isEmpty?: () => boolean;
}

export interface MacDockLike<TIcon extends DockIconLike = DockIconLike> {
  show?: () => Promise<void> | void;
  setIcon?: (image: TIcon) => void;
}

export interface MacAppLike<TIcon extends DockIconLike = DockIconLike> {
  setActivationPolicy?: (policy: 'regular' | 'accessory' | 'prohibited') => void;
  dock?: MacDockLike<TIcon>;
}

export interface RestoreMacDockVisibilityParams<TIcon extends DockIconLike = DockIconLike> {
  platform?: NodeJS.Platform;
  isHeadlessSmoke?: boolean;
  app: MacAppLike<TIcon>;
  icon?: TIcon | null;
}

/**
 * Re-assert macOS regular activation policy and Dock tile visibility/icon without
 * showing or focusing a hidden window. Guards every call independently so a single
 * platform/Electron error never blocks the remaining recovery steps.
 */
export function restoreMacDockVisibility<TIcon extends DockIconLike = DockIconLike>({
  platform = process.platform,
  isHeadlessSmoke = false,
  app,
  icon = null,
}: RestoreMacDockVisibilityParams<TIcon>): boolean {
  if (platform !== 'darwin' || isHeadlessSmoke) return false;

  try {
    app.setActivationPolicy?.('regular');
  } catch {
    // ignore activation policy failures
  }

  try {
    const shown = app.dock?.show?.();
    if (shown && typeof (shown as Promise<unknown>).catch === 'function') {
      void (shown as Promise<unknown>).catch(() => undefined);
    }
  } catch {
    // ignore dock show failures
  }

  if (icon && icon.isEmpty?.() !== true) {
    try {
      app.dock?.setIcon?.(icon);
    } catch {
      // ignore dock icon refresh failures
    }
  }

  return true;
}

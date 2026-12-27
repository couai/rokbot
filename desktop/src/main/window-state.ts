import fs from 'node:fs/promises';
import path from 'node:path';
import type { DesktopPlatform } from '../shared/desktop-bridge.js';

export interface WindowBounds {
  x?: number;
  y?: number;
  width: number;
  height: number;
  isMaximized?: boolean;
}

export interface DisplayWorkArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

const DEFAULT_WIDTH = 1280;
const DEFAULT_HEIGHT = 820;
const MIN_WIDTH = 520;
const MIN_HEIGHT = 480;

export const TITLE_BAR_OVERLAY_HEIGHT = 44;
export const POPOUT_WINDOW_WIDTH = 512;
export const POPOUT_WINDOW_HEIGHT = 760;
export const SPOTLIGHT_WINDOW_WIDTH = 500;
export const SPOTLIGHT_WINDOW_HEIGHT = 136;
export const SPOTLIGHT_CARD_TOP_OFFSET = 24;

export function getSurfaceBackgroundColor(isDark: boolean): string {
  return isDark ? '#141414' : '#FCFCFC';
}

export function getTitleBarOverlayOptions(isDark: boolean): {
  color: string;
  symbolColor: string;
  height: number;
} {
  return {
    color: getSurfaceBackgroundColor(isDark),
    symbolColor: isDark ? '#F5F5F7' : '#141414',
    height: TITLE_BAR_OVERLAY_HEIGHT,
  };
}

export function buildFramelessChromeOptions(platform: DesktopPlatform, isDark: boolean): {
  backgroundColor: string;
  titleBarStyle: 'hiddenInset' | 'hidden' | 'default';
  trafficLightPosition?: { x: number; y: number };
  titleBarOverlay?: { color: string; symbolColor: string; height: number };
} {
  const backgroundColor = getSurfaceBackgroundColor(isDark);
  if (platform === 'darwin') {
    return {
      backgroundColor,
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { x: 16, y: 15 },
    };
  }
  if (platform === 'win32') {
    return {
      backgroundColor,
      titleBarStyle: 'hidden',
      titleBarOverlay: getTitleBarOverlayOptions(isDark),
    };
  }
  return {
    backgroundColor,
    titleBarStyle: 'default',
  };
}

export function computeCenteredWindowBounds(
  targetWidth: number,
  targetHeight: number,
  workArea: DisplayWorkArea,
): { x: number; y: number; width: number; height: number } {
  const width = Math.min(Math.round(targetWidth), Math.max(320, Math.round(workArea.width)));
  const height = Math.min(Math.round(targetHeight), Math.max(240, Math.round(workArea.height)));
  const x = Math.round(workArea.x + (workArea.width - width) / 2);
  const y = Math.round(workArea.y + (workArea.height - height) / 2);
  return { x, y, width, height };
}

export function buildPopoutWindowOptions(
  platform: DesktopPlatform,
  isDark: boolean,
  activeDisplay: DisplayWorkArea,
): {
  x: number;
  y: number;
  width: number;
  height: number;
  minWidth: number;
  minHeight: number;
  show: boolean;
  backgroundColor: string;
  titleBarStyle: 'hiddenInset' | 'hidden' | 'default';
  trafficLightPosition?: { x: number; y: number };
  titleBarOverlay?: { color: string; symbolColor: string; height: number };
} {
  const centered = computeCenteredWindowBounds(POPOUT_WINDOW_WIDTH, POPOUT_WINDOW_HEIGHT, activeDisplay);
  return {
    ...centered,
    minWidth: 380,
    minHeight: 480,
    show: false,
    ...buildFramelessChromeOptions(platform, isDark),
  };
}

export function buildSpotlightWindowOptions(
  _isDark: boolean,
  activeDisplay: DisplayWorkArea,
): {
  x: number;
  y: number;
  width: number;
  height: number;
  frame: boolean;
  transparent: boolean;
  alwaysOnTop: boolean;
  skipTaskbar: boolean;
  resizable: boolean;
  movable: boolean;
  minimizable: boolean;
  maximizable: boolean;
  fullscreenable: boolean;
  hasShadow: boolean;
  roundedCorners: boolean;
  acceptFirstMouse: boolean;
  show: boolean;
  backgroundColor: string;
} {
  const centered = computeCenteredWindowBounds(SPOTLIGHT_WINDOW_WIDTH, SPOTLIGHT_WINDOW_HEIGHT, activeDisplay);
  return {
    ...centered,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    hasShadow: false,
    roundedCorners: false,
    acceptFirstMouse: true,
    show: false,
    backgroundColor: '#00000000',
  };
}

export function resolveFloatingOverlayWindowType(
  platform: DesktopPlatform | NodeJS.Platform,
): 'panel' | 'toolbar' | undefined {
  if (platform === 'darwin') return 'panel';
  if (platform === 'win32') return 'toolbar';
  return undefined;
}

export function buildDesktopMountWindowOptions(
  platform: DesktopPlatform | NodeJS.Platform,
  bounds: { x: number; y: number; width: number; height: number },
) {
  const windowType = resolveFloatingOverlayWindowType(platform);
  return {
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    frame: false as const,
    transparent: true as const,
    alwaysOnTop: true as const,
    focusable: true as const,
    ...(windowType ? { type: windowType } : {}),
    skipTaskbar: true as const,
    hasShadow: false as const,
    resizable: false as const,
    minimizable: false as const,
    maximizable: false as const,
    fullscreenable: false as const,
    roundedCorners: false as const,
    acceptFirstMouse: true as const,
    show: false as const,
    backgroundColor: '#00000000' as const,
  };
}

export function enforceAuxiliaryWindowSkipTaskbar(
  win:
    | {
        isDestroyed?: () => boolean;
        setSkipTaskbar?: (skip: boolean) => void;
      }
    | null
    | undefined,
): void {
  if (!win || win.isDestroyed?.()) return;
  try {
    win.setSkipTaskbar?.(true);
  } catch {
    // ignore native window teardown errors
  }
}

export function setAuxiliaryWindowFocusable(
  win:
    | {
        isDestroyed?: () => boolean;
        isFocusable?: () => boolean;
        setFocusable?: (focusable: boolean) => void;
        setSkipTaskbar?: (skip: boolean) => void;
      }
    | null
    | undefined,
  focusable: boolean,
): void {
  if (!win || win.isDestroyed?.()) return;
  const alreadyMatches =
    typeof win.isFocusable === 'function'
      ? (() => {
          try {
            return win.isFocusable() === focusable;
          } catch {
            return false;
          }
        })()
      : false;
  if (!alreadyMatches) {
    try {
      win.setFocusable?.(focusable);
    } catch {
      // ignore native window teardown errors
    }
  }
  // On Windows, NativeWindowViews::SetFocusable(true) implicitly calls
  // SetSkipTaskbar(false) (ITaskbarList::AddTab); re-assert DeleteTab immediately.
  enforceAuxiliaryWindowSkipTaskbar(win);
}

export function computeSpotlightBounds(
  area: DisplayWorkArea,
  opts: { cursorFollow: boolean; cursor?: { x: number; y: number } },
): { x: number; y: number; width: number; height: number } {
  const base = computeCenteredWindowBounds(SPOTLIGHT_WINDOW_WIDTH, SPOTLIGHT_WINDOW_HEIGHT, area);
  if (!opts.cursorFollow || !opts.cursor) {
    return base;
  }
  const minX = area.x + 8;
  const maxX = area.x + Math.max(8, area.width - base.width - 8);
  const minY = area.y + 8;
  const maxY = area.y + Math.max(8, area.height - base.height - 8);
  const rawX = Math.round(opts.cursor.x - base.width / 2);
  const rawY = Math.round(opts.cursor.y + 12 - SPOTLIGHT_CARD_TOP_OFFSET);
  return {
    x: Math.max(minX, Math.min(maxX, rawX)),
    y: Math.max(minY, Math.min(maxY, rawY)),
    width: base.width,
    height: base.height,
  };
}

export function clampSpotlightDragPosition(
  rawX: number,
  rawY: number,
  width: number,
  height: number,
  area: DisplayWorkArea,
): { x: number; y: number } {
  const maxX = area.x + Math.max(0, area.width - width);
  const maxY = Math.max(area.y, area.y + area.height - Math.min(height, 180));
  return {
    x: Math.round(Math.max(area.x, Math.min(maxX, rawX))),
    y: Math.round(Math.max(area.y, Math.min(maxY, rawY))),
  };
}

export function buildRendererAppUrl(baseUrl: string, query?: Record<string, string>): string {
  const u = new URL(baseUrl);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      u.searchParams.set(k, v);
    }
  }
  return u.toString();
}

function findBestDisplay(
  x: number,
  y: number,
  width: number,
  height: number,
  displays: readonly DisplayWorkArea[],
): DisplayWorkArea | null {
  let best: DisplayWorkArea | null = null;
  let bestArea = 0;

  for (const d of displays) {
    const overlapW = Math.min(x + width, d.x + d.width) - Math.max(x, d.x);
    const overlapH = Math.min(y + height, d.y + d.height) - Math.max(y, d.y);
    if (overlapW >= 100 && overlapH >= 80) {
      const area = overlapW * overlapH;
      if (area > bestArea) {
        bestArea = area;
        best = d;
      }
    }
  }

  return best;
}

export function sanitizeWindowBounds(
  saved: Partial<WindowBounds> | null | undefined,
  displays: readonly DisplayWorkArea[],
): WindowBounds {
  let width =
    typeof saved?.width === 'number' && Number.isFinite(saved.width)
      ? Math.max(MIN_WIDTH, Math.round(saved.width))
      : DEFAULT_WIDTH;
  let height =
    typeof saved?.height === 'number' && Number.isFinite(saved.height)
      ? Math.max(MIN_HEIGHT, Math.round(saved.height))
      : DEFAULT_HEIGHT;
  const isMaximized = saved?.isMaximized === true;

  if (displays.length > 0 && displays[0]) {
    const maxW = Math.max(...displays.map((d) => d.width));
    const maxH = Math.max(...displays.map((d) => d.height));
    if (maxW >= MIN_WIDTH) width = Math.min(width, maxW);
    if (maxH >= MIN_HEIGHT) height = Math.min(height, maxH);
  }

  if (
    typeof saved?.x !== 'number' ||
    typeof saved?.y !== 'number' ||
    !Number.isFinite(saved.x) ||
    !Number.isFinite(saved.y)
  ) {
    return { width, height, isMaximized };
  }

  let x = Math.round(saved.x);
  let y = Math.round(saved.y);

  // Ensure at least a 100x80 area remains visible on an active display, and clamp to that display.
  if (displays.length > 0) {
    const matched = findBestDisplay(x, y, width, height, displays);
    if (!matched) {
      return { width, height, isMaximized };
    }
    if (matched.width >= MIN_WIDTH) {
      width = Math.min(width, matched.width);
    }
    if (matched.height >= MIN_HEIGHT) {
      height = Math.min(height, matched.height);
    }
    // Keep top title bar within the matched display workArea and clamp horizontal overflow.
    const maxX = matched.x + matched.width - Math.min(width, 160);
    const minX = matched.x - width + Math.min(width, 160);
    x = Math.min(maxX, Math.max(minX, x));
    const maxY = matched.y + matched.height - 80;
    y = Math.min(maxY, Math.max(matched.y, y));
  }

  return { x, y, width, height, isMaximized };
}

export class WindowStateStore {
  private readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  async load(displays: readonly DisplayWorkArea[]): Promise<WindowBounds> {
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<WindowBounds>;
      return sanitizeWindowBounds(parsed, displays);
    } catch {
      return sanitizeWindowBounds(null, displays);
    }
  }

  async save(bounds: WindowBounds): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    await fs.writeFile(this.filePath, JSON.stringify(bounds, null, 2), 'utf8');
  }
}

import { findTryCuaDriverBinary } from '../trycua-driver-client.js';
import { defaultHostCommandExists } from './commands.js';
import type { HostCommandChecker, HostGuiBackend, HostGuiCapability, HostInputEngine } from './types.js';

const cachedHostGuiCaps = new Map<string, HostGuiCapability>();
let guiCapabilityRevision = 0;

export function getHostGuiCapabilityRevision(): number {
  return guiCapabilityRevision;
}

export function clearHostGuiCapabilityCache(): void {
  cachedHostGuiCaps.clear();
  guiCapabilityRevision++;
}

export function detectHostGuiCapabilities(
  guiEnabled: boolean,
  opts?: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    commandExists?: HostCommandChecker;
    bypassCache?: boolean;
  },
): HostGuiCapability {
  if (!guiEnabled) {
    return { available: false, backend: 'disabled', inputEngine: 'none' };
  }

  const platform = opts?.platform ?? process.platform;
  const env = opts?.env ?? process.env;
  const commandExists = opts?.commandExists ?? defaultHostCommandExists;
  const shouldCache =
    !opts?.bypassCache &&
    opts?.platform === undefined &&
    opts?.env === undefined &&
    opts?.commandExists === undefined;

  const display = env.DISPLAY?.trim() ?? '';
  const waylandDisplay = env.WAYLAND_DISPLAY?.trim() ?? '';
  const cacheKey = `${platform}:${display}:${waylandDisplay}`;
  if (shouldCache) {
    const cached = cachedHostGuiCaps.get(cacheKey);
    if (cached) return cached;
  }

  let result: HostGuiCapability;
  const tryCuaPath = shouldCache || opts?.bypassCache === false ? findTryCuaDriverBinary() : null;
  if (platform === 'darwin') {
    const hasScreencapture = commandExists('screencapture');
    const hasOsascript = commandExists('osascript');
    const hasSips = commandExists('sips');
    const hasOpen = commandExists('open');
    const hasCliclick = commandExists('cliclick');
    const available = hasScreencapture || hasOsascript || Boolean(tryCuaPath);
    result = {
      available,
      backend: available ? 'macos' : 'headless',
      display: ':0',
      inputEngine: hasOsascript ? 'macos-cgevent' : 'none',
      hasScreencapture,
      hasOsascript,
      hasSips,
      hasOpen,
      hasCliclick,
      ...(tryCuaPath ? { hasTryCuaDriver: true, tryCuaDriverPath: tryCuaPath } : {}),
    };
  } else if (platform === 'win32') {
    const hasPwsh = commandExists('pwsh');
    const hasPs = commandExists('powershell');
    const hasPowerShell = hasPs || hasPwsh;
    const powershellBin = hasPs ? 'powershell' : hasPwsh ? 'pwsh' : undefined;
    result = {
      available: hasPowerShell || Boolean(tryCuaPath),
      backend: hasPowerShell || tryCuaPath ? 'windows' : 'headless',
      display: 'DISPLAY1',
      inputEngine: hasPowerShell ? 'win32-sendinput' : 'none',
      hasPowerShell,
      powershellBin,
      ...(tryCuaPath ? { hasTryCuaDriver: true, tryCuaDriverPath: tryCuaPath } : {}),
    };
  } else if (platform === 'linux') {
    if (!display && !waylandDisplay) {
      result = { available: false, backend: 'headless', inputEngine: 'none' };
    } else {
      const hasXdotool = commandExists('xdotool');
      const hasYdotool = commandExists('ydotool');
      const hasWtype = commandExists('wtype');
      const hasWmctrl = commandExists('wmctrl');
      const hasScrot = commandExists('scrot');
      const hasImport = commandExists('import');
      const hasGrim = commandExists('grim');
      const hasSpectacle = commandExists('spectacle');
      const hasGnomeScreenshot = commandExists('gnome-screenshot');
      const hasXclip = commandExists('xclip');
      const hasXsel = commandExists('xsel');
      const hasWlCopy = commandExists('wl-copy');
      const hasWlPaste = commandExists('wl-paste');
      const hasWlClipboard = hasWlCopy && hasWlPaste;
      const hasXdgOpen = commandExists('xdg-open');

      const preferWayland = Boolean(
        waylandDisplay && (!display || (hasGrim && !hasImport && !hasScrot)),
      );
      const backend: HostGuiBackend = preferWayland ? 'wayland' : display ? 'x11' : 'headless';
      const inputEngine: HostInputEngine =
        backend === 'wayland'
          ? hasYdotool || hasWtype
            ? 'wayland-ydotool'
            : hasXdotool && display
              ? 'x11-xdotool'
              : 'none'
          : hasXdotool
            ? 'x11-xdotool'
            : hasYdotool
              ? 'wayland-ydotool'
              : 'none';
      const available = Boolean(
        hasImport || hasScrot || hasGrim || hasSpectacle || hasGnomeScreenshot || hasXdotool || hasYdotool || hasWtype,
      );

      result = {
        available,
        backend: available ? backend : 'headless',
        display: preferWayland ? waylandDisplay : display || waylandDisplay,
        inputEngine,
        hasXdotool,
        hasYdotool,
        hasWtype,
        hasWmctrl,
        hasScrot,
        hasImport,
        hasGrim,
        hasSpectacle,
        hasGnomeScreenshot,
        hasXclip,
        hasXsel,
        hasWlClipboard,
        hasXdgOpen,
        ...(tryCuaPath ? { hasTryCuaDriver: true, tryCuaDriverPath: tryCuaPath } : {}),
      };
    }
  } else {
    result = { available: false, backend: 'headless', inputEngine: 'none' };
  }

  if (shouldCache) {
    cachedHostGuiCaps.set(cacheKey, result);
  }
  return result;
}

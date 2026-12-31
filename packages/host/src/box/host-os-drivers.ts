import fs from 'node:fs';
import { findTryCuaDriverBinary, TryCuaDriverClient } from './trycua-driver-client.js';
import { detectHostGuiCapabilities } from './os-drivers/capabilities.js';
import { defaultHostCommandExists, defaultHostExecRunner } from './os-drivers/commands.js';
import { createLinuxDriver, sanitizeHostOsEnv } from './os-drivers/linux.js';
import { createMacOsDriver } from './os-drivers/macos.js';
import type { PlatformContext, PlatformDriver } from './os-drivers/platform.js';
import { assertSafeHotkey } from './os-drivers/safety.js';
import { createScreenshotTools } from './os-drivers/screenshots.js';
import type {
  HostDisplayInfo,
  HostGuiCapability,
  HostOsAction,
  HostOsDriver,
  HostOsDriverOptions,
  HostPermissionStatus,
  HostUiNode,
  HostWindowInfo,
} from './os-drivers/types.js';
import { createWindowsDriver } from './os-drivers/windows.js';

export { compactUiTree } from './compact-ui-tree.js';
export { sanitizeHostOsEnv } from './os-drivers/linux.js';
export { clearHostGuiCapabilityCache, detectHostGuiCapabilities, getHostGuiCapabilityRevision } from './os-drivers/capabilities.js';
export { defaultHostCommandExists, defaultHostExecRunner } from './os-drivers/commands.js';
export { buildLinuxWaylandCommand, buildLinuxXdotoolCommand, normalizeLinuxKeyName } from './os-drivers/linux-input.js';
export { findMacOsCuaHelper } from './os-drivers/macos.js';
export { buildMacCgEventScript, buildMacOsascriptCommand, resolveMacKeyCode } from './os-drivers/macos-input.js';
export * from './os-drivers/safety.js';
export type * from './os-drivers/types.js';
export { buildWindowsPowerShellCommand, buildWindowsSendInputScript, resolveWindowsVkCode } from './os-drivers/windows-input.js';

// Match the persistent Windows worker's UTF-8, no-BOM JSON output on one-shot fallbacks.
const WINDOWS_OUTPUT_ENCODING =
  '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false); $OutputEncoding = [Console]::OutputEncoding;';

export function createHostOsDriver(options: HostOsDriverOptions = {}): HostOsDriver {
  const platform = options.platform ?? process.platform;
  const env = sanitizeHostOsEnv(options.env ?? process.env);
  const runner = options.runner ?? defaultHostExecRunner;
  const commandExists = options.commandExists ?? defaultHostCommandExists;
  const readFileAsync = async (p: string): Promise<Buffer> =>
    options.readFile ? await Promise.resolve(options.readFile(p)) : await fs.promises.readFile(p);
  const rmFile = options.rmFile ?? ((p: string) => {
    void fs.promises.unlink(p).catch(() => {});
  });
  const isMocked =
    options.platform !== undefined ||
    options.env !== undefined ||
    options.commandExists !== undefined ||
    options.runner !== undefined;

  const getCapabilities = (guiEnabled = true): HostGuiCapability =>
    detectHostGuiCapabilities(guiEnabled, {
      platform,
      env,
      commandExists,
      bypassCache: isMocked,
    });

  const context: PlatformContext = { env, runner, commandExists, isMocked, readFileAsync, getCapabilities };
  const driver: PlatformDriver | undefined =
    platform === 'darwin' ? createMacOsDriver(context)
    : platform === 'win32' ? createWindowsDriver(context, WINDOWS_OUTPUT_ENCODING)
    : platform === 'linux' ? createLinuxDriver(context, options)
    : undefined;
  const tryCuaClient: TryCuaDriverClient | null = (() => {
    if (options.tryCuaClient !== undefined) return options.tryCuaClient;
    if (isMocked) return null;
    const bin = findTryCuaDriverBinary();
    return bin ? new TryCuaDriverClient(bin) : null;
  })();
  let displaysCache: { value: HostDisplayInfo[]; expiresAtMs: number } | null = null;
  const DISPLAYS_CACHE_TTL_MS = 5_000;

  const getDisplays = async (): Promise<HostDisplayInfo[]> => {
    if (!isMocked && displaysCache && Date.now() < displaysCache.expiresAtMs) {
      return displaysCache.value;
    }
    const cacheAndReturn = (list: HostDisplayInfo[]): HostDisplayInfo[] => {
      if (!isMocked && list.length > 0) {
        displaysCache = { value: list, expiresAtMs: Date.now() + DISPLAYS_CACHE_TTL_MS };
      }
      return list;
    };
    const caps = getCapabilities(true);
    if (driver) return driver.getDisplays(caps, cacheAndReturn);
    return [{ id: 'display-1', name: 'Display 1', x: 0, y: 0, width: 1280, height: 800, scaleFactor: 1, isPrimary: true }];
  };

  const getPermissions = async (): Promise<HostPermissionStatus> => {
    if (!driver?.getPermissions) {
      return {
        accessibility: 'granted',
        screenRecording: 'granted',
        platform,
        canPrompt: false,
      };
    }
    const base = await driver.getPermissions();
    if (tryCuaClient) {
      try {
        const res = await tryCuaClient.callTool('check_permissions', {}, { timeoutMs: 4000 });
        if (res.ok && res.structured) {
          const ax =
            base.accessibility === 'granted' || res.structured.accessibility === true
              ? 'granted'
              : base.accessibility;
          const sr =
            base.screenRecording === 'granted' || res.structured.screen_recording === true
              ? 'granted'
              : base.screenRecording;
          return { ...base, accessibility: ax, screenRecording: sr };
        }
      } catch {
        // ignore and return base status
      }
    }
    return base;
  };

  const { screenshot, cropAndScaleImage } = createScreenshotTools(platform, driver, context, getDisplays, rmFile);

  const listWindows = async (): Promise<HostWindowInfo[]> => {
    const caps = getCapabilities(true);
    if (!caps.available) return [];

    if (tryCuaClient) {
      try {
        const res = await tryCuaClient.callTool('list_windows', {}, { timeoutMs: 5000 });
        const rawWins = res.ok && Array.isArray(res.structured?.windows)
          ? (res.structured.windows as Array<Record<string, unknown>>)
          : null;
        if (rawWins) {
          return rawWins.map((w, i) => {
            const b = (w.bounds && typeof w.bounds === 'object'
              ? (w.bounds as Record<string, unknown>)
              : {}) as Record<string, unknown>;
            const onScreen = w.is_on_screen !== false;
            return {
              id: String(w.window_id ?? w.id ?? `win-${i + 1}`),
              title: String(w.title ?? ''),
              appName: String(w.app_name ?? w.appName ?? ''),
              ...(typeof w.pid === 'number' ? { pid: w.pid } : {}),
              x: typeof b.x === 'number' ? b.x : 0,
              y: typeof b.y === 'number' ? b.y : 0,
              width: typeof b.width === 'number' ? b.width : 1200,
              height: typeof b.height === 'number' ? b.height : 800,
              focused: Boolean(onScreen && (w.z_index === 0 || w.focused === true)),
            };
          });
        }
      } catch {
        // fallback below
      }
    }
    return driver ? driver.listWindows(caps) : [];
  };

  const getActiveWindow = async (): Promise<HostWindowInfo | null> => {
    const caps = getCapabilities(true);
    if (!caps.available) return null;
    return driver ? driver.getActiveWindow(caps) : null;
  };

  const focusWindow = async (opts: { windowId?: string; appName?: string; title?: string }): Promise<boolean> => {
    const caps = getCapabilities(true);
    if (!caps.available) throw new Error('Host GUI is unavailable');
    const target = opts.appName?.trim() || opts.title?.trim() || opts.windowId?.trim() || '';
    if (!target) throw new Error('focusWindow requires windowId, appName, or title');

    if (tryCuaClient) {
      try {
        let targetPid: number | undefined;
        let targetWinId: number | undefined =
          opts.windowId && /^\d+$/.test(opts.windowId) ? Number(opts.windowId) : undefined;
        if (!targetWinId && (opts.appName || opts.title || opts.windowId)) {
          const listRes = await tryCuaClient.callTool(
            'list_windows',
            opts.appName ? { app: opts.appName } : {},
            { timeoutMs: 4000 },
          );
          const rawWins = listRes.ok && Array.isArray(listRes.structured?.windows)
            ? (listRes.structured.windows as Array<Record<string, unknown>>)
            : [];
          const needleTitle = opts.title?.toLowerCase() ?? '';
          const needleApp = opts.appName?.toLowerCase() ?? '';
          const matched = rawWins.find((w) => {
            if (opts.windowId && String(w.window_id ?? '') === opts.windowId) return true;
            const wt = String(w.title ?? '').toLowerCase();
            const wa = String(w.app_name ?? '').toLowerCase();
            if (needleApp && !wa.includes(needleApp)) return false;
            if (needleTitle && !wt.includes(needleTitle)) return false;
            return Boolean(needleApp || needleTitle);
          });
          if (matched) {
            if (typeof matched.pid === 'number') targetPid = matched.pid;
            if (typeof matched.window_id === 'number') targetWinId = matched.window_id;
          }
        }
        if (targetWinId !== undefined || targetPid !== undefined) {
          const focusRes = await tryCuaClient.callTool(
            'bring_to_front',
            {
              ...(targetPid !== undefined ? { pid: targetPid } : {}),
              ...(targetWinId !== undefined ? { window_id: targetWinId } : {}),
            },
            { timeoutMs: 4000 },
          );
          if (focusRes.ok) return true;
        }
      } catch {
        // fallback below
      }
    }
    if (driver) return driver.focusWindow(caps, opts, target);
    throw new Error('Focusing windows is not supported on this Host');
  };

  const launchApp = async (opts: {
    appName?: string;
    path?: string;
    args?: string[];
  }): Promise<{ launched: boolean; appName: string }> => {
    const target = (opts.path?.trim() || opts.appName?.trim() || '').trim();
    if (!target) throw new Error('launchApp requires appName or path');
    const launchArgs = Array.isArray(opts.args) ? opts.args.map(String) : [];

    if (tryCuaClient) {
      try {
        const res = await tryCuaClient.callTool(
          'launch_app',
          {
            name: target,
            ...(launchArgs.length > 0 ? { additional_arguments: launchArgs } : {}),
          },
          { timeoutMs: 8000 },
        );
        if (res.ok) return { launched: true, appName: target };
      } catch {
        // fallback below
      }
    }
    if (driver) return driver.launchApp(target, launchArgs, opts);
    throw new Error(`launchApp not supported on platform: ${platform}`);
  };

  const getUiTree = async (opts: { maxDepth?: number; maxNodes?: number; pid?: number } = {}): Promise<{
    appName: string;
    windowTitle: string;
    nodes: HostUiNode[];
  }> => {
    const maxDepth = Math.min(8, Math.max(1, Math.round(Number(opts.maxDepth ?? 4))));
    const maxNodes = Math.min(500, Math.max(10, Math.round(Number(opts.maxNodes ?? 120))));
    const caps = getCapabilities(true);
    if (!caps.available) return { appName: '', windowTitle: '', nodes: [] };
    if (driver?.getUiTree) return driver.getUiTree(caps, maxDepth, maxNodes, opts);
    const active = await getActiveWindow().catch(() => null);
    return {
      appName: active?.appName ?? '',
      windowTitle: active?.title ?? '',
      nodes: [],
    };
  };

  const executeInput = async (
    action: HostOsAction,
    opts?: { allowDangerous?: boolean },
  ): Promise<{ method?: string }> => {
    const caps = getCapabilities(true);
    if (!caps.available) {
      throw new Error('Host GUI is unavailable on this machine (headless/disabled)');
    }
    if (action.type === 'hotkey') {
      assertSafeHotkey(action.keys, opts?.allowDangerous === true);
    }
    if (driver) return driver.executeInput(action, caps);
    throw new Error(`Host GUI input not supported on platform: ${platform}`);
  };

  const openUrl = async (rawUrl: string): Promise<{ ok: boolean; url: string }> => {
    let parsed: URL;
    try {
      parsed = new URL(String(rawUrl).trim());
    } catch {
      throw new Error(`Invalid URL: ${rawUrl}`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('openUrl requires an http:// or https:// URL');
    }
    const safeUrl = parsed.toString();
    const caps = getCapabilities(true);
    if (driver) return driver.openUrl(safeUrl, caps);
    throw new Error(`openUrl not supported on platform: ${platform}`);
  };

  const axPress: NonNullable<HostOsDriver['axPress']> = driver?.axPress ?? (async () => ({
    ok: false,
    fallbackRequired: true,
    detail: 'Native AXPress helper is unavailable on this platform',
  }));

  const unavailableClipboard = async (): Promise<never> => {
    getCapabilities(true);
    throw new Error('Clipboard unavailable on this Host');
  };

  return {
    platform,
    hasTryCuaDriver: Boolean(tryCuaClient),
    getCapabilities,
    ...(tryCuaClient
      ? {
          callTryCuaDriver: (tool, args, opts) => tryCuaClient.callTool(tool, args, opts),
        }
      : {}),
    ...(tryCuaClient || driver?.dispose
      ? {
          dispose: () => {
            tryCuaClient?.dispose();
            driver?.dispose?.();
          },
        }
      : {}),
    getDisplays,
    getPermissions,
    screenshot,
    listWindows,
    getActiveWindow,
    focusWindow,
    launchApp,
    getUiTree,
    axPress,
    cropAndScaleImage,
    executeInput,
    openUrl,
    clipboardGet: driver?.clipboardGet ?? unavailableClipboard,
    clipboardSet: driver?.clipboardSet ?? unavailableClipboard,
  };
}

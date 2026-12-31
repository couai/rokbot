import fs from 'node:fs';
import path from 'node:path';
import { readImageDimensions } from '../../kernel/engine/image-context.js';
import { MacOsCuaDaemonClient } from '../macos-cua-daemon.js';
import { encodeUtf8Base64 } from './commands.js';
import { buildMacOsascriptCommand } from './macos-input.js';
import type { PlatformContext, PlatformDriver } from './platform.js';
import { clampTimeout, DEFAULT_HOST_OS_TIMEOUT_MS } from './safety.js';
import { fileCaptureOutput } from './screenshots.js';
import type { HostDisplayInfo, HostUiNode, HostWindowInfo } from './types.js';

/**
 * Locate the compiled macOS `rokbot-cua-helper` binary (ScreenCaptureKit + AXUIElement).
 */
export function findMacOsCuaHelper(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env.ROKBOT_MACOS_CUA_HELPER?.trim();
  if (explicit && fs.existsSync(explicit)) return explicit;
  const cwd = process.cwd();
  const candidates = [
    path.join(cwd, 'desktop/assets/bin/rokbot-cua-helper'),
    path.join(cwd, 'assets/bin/rokbot-cua-helper'),
    path.join(cwd, '../desktop/assets/bin/rokbot-cua-helper'),
    path.join(cwd, '../../desktop/assets/bin/rokbot-cua-helper'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

export function createMacOsDriver(context: PlatformContext): PlatformDriver {
  const { env, runner, isMocked, getCapabilities, readFileAsync } = context;
  const macHelperPath = !isMocked ? findMacOsCuaHelper(env) : null;
  const macDaemon = macHelperPath ? new MacOsCuaDaemonClient(macHelperPath) : null;

  const callMacDaemon = async (
    cmd: string,
    flags: Record<string, string | number | boolean | undefined>,
    timeoutMs = 10_000,
  ): Promise<Record<string, unknown> | null> => {
    if (!macDaemon) return null;
    try {
      const resp = await macDaemon.call(cmd, flags, timeoutMs);
      return resp?.ok === true ? resp : null;
    } catch {
      return null;
    }
  };

  const clipboardGet = async (): Promise<{ text: string }> => {
    getCapabilities(true);
    try {
      const { stdout } = await runner('pbpaste', [], { timeoutMs: 2500, env });
      return { text: stdout };
    } catch {
      return { text: '' };
    }
  };

  const clipboardSet = async (text: string): Promise<{ ok: boolean }> => {
    getCapabilities(true);
    await runner('pbcopy', [], { timeoutMs: 2500, input: text, env });
    return { ok: true };
  };

  return {
    dispose: macDaemon ? () => macDaemon.dispose() : undefined,
    clipboardGet,
    clipboardSet,

    async getDisplays(_caps, cacheAndReturn) {
      const dResp = await callMacDaemon('displays', {}, 4000);
      if (dResp && Array.isArray(dResp.displays) && dResp.displays.length > 0) {
        return cacheAndReturn(dResp.displays as HostDisplayInfo[]);
      }
      try {
        const script = [
          'ObjC.import("AppKit");',
          'const screens = $.NSScreen.screens;',
          'const count = screens.count;',
          'const primaryH = count > 0 ? screens.objectAtIndex(0).frame.size.height : 900;',
          'const out = [];',
          'for (let i = 0; i < count; i++) {',
          '  const s = screens.objectAtIndex(i);',
          '  const f = s.frame;',
          '  const name = typeof s.localizedName === "function" ? ObjC.unwrap(s.localizedName) : ("Display " + (i + 1));',
          '  out.push({',
          '    id: "display-" + (i + 1),',
          '    name,',
          '    x: Math.round(f.origin.x),',
          '    y: Math.round(primaryH - (f.origin.y + f.size.height)),',
          '    width: Math.max(1, Math.round(f.size.width)),',
          '    height: Math.max(1, Math.round(f.size.height)),',
          '    scaleFactor: Number(s.backingScaleFactor) || 1,',
          '    isPrimary: i === 0,',
          '  });',
          '}',
          'JSON.stringify(out);',
        ].join(' ');
        const { stdout } = await runner('osascript', ['-l', 'JavaScript', '-e', script], { timeoutMs: 4000, env });
        const parsed = JSON.parse(stdout.trim()) as HostDisplayInfo[];
        if (Array.isArray(parsed) && parsed.length > 0) return cacheAndReturn(parsed);
      } catch {
        // fallback to Finder bounds
      }
      try {
        const { stdout } = await runner(
          'osascript',
          ['-e', 'tell application "Finder" to get bounds of window of desktop'],
          { timeoutMs: 3000, env },
        );
        const nums = stdout.trim().split(',').map((s) => Number(s.trim()));
        if (nums.length === 4 && nums.every(Number.isFinite)) {
          return [
            {
              id: 'display-1',
              name: 'Primary Display',
              x: nums[0]!,
              y: nums[1]!,
              width: Math.max(1, nums[2]! - nums[0]!),
              height: Math.max(1, nums[3]! - nums[1]!),
              scaleFactor: 1,
              isPrimary: true,
            },
          ];
        }
      } catch {
        // fallback default
      }
      return [{ id: 'display-1', name: 'Primary Display', x: 0, y: 0, width: 1440, height: 900, scaleFactor: 1, isPrimary: true }];
    },

    async getPermissions() {
      try {
        const script = [
          'ObjC.import("ApplicationServices");',
          'ObjC.import("CoreGraphics");',
          'const ax = Boolean($.AXIsProcessTrusted());',
          'let sr = "not-determined";',
          'try { sr = $.CGPreflightScreenCaptureAccess() ? "granted" : "denied"; } catch (e) {}',
          'JSON.stringify({ accessibility: ax ? "granted" : "denied", screenRecording: sr });',
        ].join(' ');
        const { stdout } = await runner('osascript', ['-l', 'JavaScript', '-e', script], { timeoutMs: 3000, env });
        const parsed = JSON.parse(stdout.trim()) as {
          accessibility?: 'granted' | 'denied' | 'not-determined';
          screenRecording?: 'granted' | 'denied' | 'not-determined';
        };
        return {
          accessibility: parsed.accessibility ?? 'not-determined',
          screenRecording: parsed.screenRecording ?? 'not-determined',
          platform: 'darwin',
          canPrompt: true,
        };
      } catch {
        return {
          accessibility: 'not-determined',
          screenRecording: 'not-determined',
          platform: 'darwin',
          canPrompt: true,
        };
      }
    },

    async captureNative({ opts, format, quality, scale, display }) {
      if (!macDaemon) return null;
      const daemonFlags: Record<string, string | number | boolean | undefined> = {
        format,
        quality,
        'display-id': opts.displayId,
        'window-id': opts.windowId,
        crop: opts.crop
          ? `${Math.round(opts.crop.x)},${Math.round(opts.crop.y)},${Math.round(opts.crop.width)},${Math.round(opts.crop.height)}`
          : undefined,
        'target-width': typeof opts.targetWidth === 'number' && opts.targetWidth > 0 ? Math.round(opts.targetWidth) : undefined,
        'max-edge': !opts.crop && !opts.targetWidth && scale === 1 ? 1440 : undefined,
      };
      const parsed = await callMacDaemon('screenshot', daemonFlags, 12_000);
      if (parsed && typeof parsed.base64 === 'string' && parsed.base64.length > 0) {
        const bytes = Buffer.from(parsed.base64, 'base64');
        return {
          bytes,
          contentType: parsed.mimeType === 'image/jpeg' ? 'image/jpeg' : 'image/png',
          width: Number(parsed.width ?? display.width),
          height: Number(parsed.height ?? display.height),
          logicalWidth: Number(parsed.logicalWidth ?? display.width),
          logicalHeight: Number(parsed.logicalHeight ?? display.height),
          scaleFactor: Number(parsed.scaleFactor ?? display.scaleFactor),
          displayId: String(parsed.displayId ?? display.id),
        };
      }
      return null;
    },

    async capture(request) {
      const { tmpFile, caps, display, format, quality, scale, targetW, targetH } = request;
      const rectArg =
        display.width > 0 && display.height > 0
          ? ['-R', `${display.x},${display.y},${display.width},${display.height}`]
          : [];
      await runner(
        'screencapture',
        ['-x', ...rectArg, '-t', format === 'jpeg' ? 'jpg' : 'png', tmpFile],
        { timeoutMs: 10_000, env },
      );
      let bytes = await readFileAsync(tmpFile);
      const rawDims = readImageDimensions(bytes);
      const needsResize =
        !rawDims || rawDims.width !== targetW || rawDims.height !== targetH || scale < 1;
      if (caps.hasSips && (needsResize || format === 'jpeg')) {
        const sipsArgs: string[] = [];
        if (needsResize) {
          sipsArgs.push('-z', String(targetH), String(targetW));
        }
        if (format === 'jpeg') {
          sipsArgs.push('-s', 'format', 'jpeg', '-s', 'formatOptions', String(quality));
        }
        sipsArgs.push(tmpFile);
        try {
          await runner('sips', sipsArgs, { timeoutMs: 8000, env });
          bytes = await readFileAsync(tmpFile);
        } catch {
          // keep raw capture bytes if sips fails
        }
      }
      return fileCaptureOutput(bytes, request);
    },

    cropImage: {
      available: (caps) => Boolean(caps.hasSips),
      async run({ tmpIn, tmpOut, cx, cy, ch, cw, targetW, outFormat, quality }) {
        const sipsArgs = [
          '--cropOffset',
          String(cy),
          String(cx),
          '-c',
          String(ch),
          String(cw),
          '--resampleWidth',
          String(targetW),
          '-s',
          'format',
          outFormat === 'jpeg' ? 'jpeg' : 'png',
          ...(outFormat === 'jpeg' ? ['-s', 'formatOptions', String(quality)] : []),
          tmpIn,
          '--out',
          tmpOut,
        ];
        await runner('sips', sipsArgs, { timeoutMs: 8000, env });
      },
    },

    async listWindows() {
      const dResp = await callMacDaemon('list-windows', {}, 4000);
      if (dResp && Array.isArray(dResp.windows)) {
        return dResp.windows as HostWindowInfo[];
      }
      try {
        const script = [
          'tell application "System Events"',
          'set out to ""',
          'repeat with p in (every application process whose background only is false)',
          'set aname to name of p',
          'set isFront to frontmost of p',
          'set wtitle to ""',
          'set wx to 0',
          'set wy to 0',
          'set ww to 0',
          'set wh to 0',
          'try',
          '  set w to front window of p',
          '  set wtitle to name of w',
          '  set {wx, wy} to position of w',
          '  set {ww, wh} to size of w',
          'end try',
          'set out to out & aname & "\\t" & wtitle & "\\t" & wx & "\\t" & wy & "\\t" & ww & "\\t" & wh & "\\t" & (isFront as text) & "\\n"',
          'end repeat',
          'return out',
          'end tell',
        ].join('\n');
        const { stdout } = await runner('osascript', ['-e', script], { timeoutMs: 4000, env });
        return stdout
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => {
            const [appName = '', title = '', x = '0', y = '0', w = '0', h = '0', front = 'false'] = line.split('\t');
            return {
              id: appName || title,
              appName,
              title: title || appName,
              x: Number(x) || 0,
              y: Number(y) || 0,
              width: Number(w) || 0,
              height: Number(h) || 0,
              focused: front.trim().toLowerCase() === 'true',
            };
          });
      } catch {
        return [];
      }
    },

    async getActiveWindow() {
      const dResp = await callMacDaemon('active-window', {}, 4000);
      if (dResp && 'window' in dResp) {
        return (dResp.window ?? null) as HostWindowInfo | null;
      }
      try {
        const script = [
          'tell application "System Events"',
          'set p to first application process whose frontmost is true',
          'set aname to name of p',
          'set wtitle to ""',
          'set wx to 0',
          'set wy to 0',
          'set ww to 0',
          'set wh to 0',
          'try',
          '  set w to front window of p',
          '  set wtitle to name of w',
          '  set {wx, wy} to position of w',
          '  set {ww, wh} to size of w',
          'end try',
          'return aname & "\\t" & wtitle & "\\t" & wx & "\\t" & wy & "\\t" & ww & "\\t" & wh',
          'end tell',
        ].join('\n');
        const { stdout } = await runner('osascript', ['-e', script], { timeoutMs: 3000, env });
        const [appName = '', title = '', x = '0', y = '0', w = '0', h = '0'] = stdout.trim().split('\t');
        return {
          id: appName || 'front',
          appName,
          title: title || appName,
          x: Number(x) || 0,
          y: Number(y) || 0,
          width: Number(w) || 0,
          height: Number(h) || 0,
          focused: true,
        };
      } catch {
        return null;
      }
    },

    async focusWindow(_caps, opts, target) {
      const dResp = await callMacDaemon(
        'focus-window',
        {
          'window-id': opts.windowId,
          'app-name': opts.appName,
          title: opts.title,
        },
        4000,
      );
      if (dResp && typeof dResp.focused === 'boolean' && dResp.focused) {
        return true;
      }
      await runner(
        'osascript',
        ['-e', 'on run argv\n  tell application (item 1 of argv) to activate\nend run', '--', target],
        { timeoutMs: 4000, env },
      );
      return true;
    },

    async launchApp(target, launchArgs, opts) {
      if (target.trimStart().startsWith('-')) {
        throw new Error(`Invalid launchApp target: ${target}`);
      }
      const openArgs = opts.path?.trim()
        ? [target, ...(launchArgs.length > 0 ? ['--args', ...launchArgs] : [])]
        : ['-a', target, ...(launchArgs.length > 0 ? ['--args', ...launchArgs] : [])];
      await runner('open', openArgs, { timeoutMs: 5000, env });
      return { launched: true, appName: target };
    },

    async getUiTree(_caps, maxDepth, maxNodes, opts) {
      if (macDaemon) {
        const parsed = await callMacDaemon(
          'ui-tree',
          {
            'max-depth': maxDepth,
            'max-nodes': maxNodes,
            pid: typeof opts.pid === 'number' && Number.isFinite(opts.pid) ? Math.round(opts.pid) : undefined,
          },
          8_000,
        );
        if (parsed && Array.isArray(parsed.nodes)) {
          return {
            appName: String(parsed.appName ?? ''),
            windowTitle: String(parsed.windowTitle ?? ''),
            nodes: parsed.nodes as HostUiNode[],
          };
        }
      }

      try {
        const script = [
          'tell application "System Events"',
          'set p to first application process whose frontmost is true',
          'set aname to name of p',
          'set wname to ""',
          'try',
          '  set wname to name of front window of p',
          'end try',
          'set elems to every UI element of front window of p',
          'set out to aname & "\\n" & wname & "\\n"',
          'set cnt to 0',
          'repeat with el in elems',
          `  if cnt >= ${maxNodes} then exit repeat`,
          '  set r to ""',
          '  set t to ""',
          '  set d to ""',
          '  set px to 0',
          '  set py to 0',
          '  set sw to 0',
          '  set sh to 0',
          '  try',
          '    set r to role of el',
          '  end try',
          '  try',
          '    set t to title of el',
          '  end try',
          '  try',
          '    set d to description of el',
          '  end try',
          '  try',
          '    set {px, py} to position of el',
          '    set {sw, sh} to size of el',
          '  end try',
          '  set out to out & r & "\\t" & t & "\\t" & d & "\\t" & px & "\\t" & py & "\\t" & sw & "\\t" & sh & "\\n"',
          '  set cnt to cnt + 1',
          'end repeat',
          'return out',
          'end tell',
        ].join('\n');
        const { stdout } = await runner('osascript', ['-e', script], { timeoutMs: 5000, env });
        const lines = stdout.split(/\r?\n/);
        const appName = lines[0] ?? '';
        const windowTitle = lines[1] ?? '';
        const nodes: HostUiNode[] = lines
          .slice(2)
          .filter(Boolean)
          .map((l) => {
            const [role = 'AXUnknown', title = '', description = '', x = '0', y = '0', w = '0', h = '0'] = l.split('\t');
            return {
              role,
              ...(title ? { title } : {}),
              ...(description ? { description } : {}),
              ...(Number(w) > 0 && Number(h) > 0
                ? { x: Number(x) || 0, y: Number(y) || 0, width: Number(w) || 0, height: Number(h) || 0 }
                : {}),
            };
          });
        return { appName, windowTitle, nodes };
      } catch {
        return { appName: '', windowTitle: '', nodes: [] };
      }
    },

    async axPress(opts) {
      if (macDaemon) {
        try {
          const parsed = await macDaemon.call(
            'ax-press',
            {
              pid: typeof opts.pid === 'number' && Number.isFinite(opts.pid) ? Math.round(opts.pid) : undefined,
              role: typeof opts.role === 'string' && opts.role.trim() ? opts.role.trim() : undefined,
              title: typeof opts.title === 'string' && opts.title.trim() ? opts.title.trim() : undefined,
              x: typeof opts.x === 'number' && Number.isFinite(opts.x) ? Math.round(opts.x) : undefined,
              y: typeof opts.y === 'number' && Number.isFinite(opts.y) ? Math.round(opts.y) : undefined,
            },
            6_000,
          );
          if (parsed?.ok) {
            return {
              ok: true,
              pressed: Boolean(parsed.pressed ?? true),
              role: typeof parsed.role === 'string' ? parsed.role : undefined,
              title: typeof parsed.title === 'string' ? parsed.title : undefined,
            };
          }
          return {
            ok: false,
            fallbackRequired: parsed?.fallbackRequired !== false,
            detail: typeof parsed?.reason === 'string' ? parsed.reason : 'AXPress element not found',
          };
        } catch (err) {
          return {
            ok: false,
            fallbackRequired: true,
            detail: err instanceof Error ? err.message : String(err),
          };
        }
      }
      return {
        ok: false,
        fallbackRequired: true,
        detail: 'Native AXPress helper is unavailable on this platform',
      };
    },

    async executeInput(action) {
      if (macDaemon) {
        let daemonCmd = '';
        let daemonFlags: Record<string, string | number | boolean | undefined> = {};
        if (action.type === 'mouseMove') {
          daemonCmd = 'mouse-move';
          daemonFlags = { x: Math.round(action.x), y: Math.round(action.y) };
        } else if (action.type === 'mouseClick') {
          daemonCmd = 'mouse-click';
          daemonFlags = {
            x: Math.round(action.x),
            y: Math.round(action.y),
            button: action.button,
            count: action.clickCount,
          };
        } else if (action.type === 'mouseDrag') {
          daemonCmd = 'mouse-drag';
          daemonFlags = {
            'from-x': Math.round(action.fromX),
            'from-y': Math.round(action.fromY),
            'to-x': Math.round(action.toX),
            'to-y': Math.round(action.toY),
            button: action.button,
            'duration-ms': Math.min(5000, Math.max(0, Math.round(action.durationMs))),
          };
        } else if (action.type === 'mouseScroll') {
          daemonCmd = 'mouse-scroll';
          daemonFlags = {
            x: Math.round(action.x),
            y: Math.round(action.y),
            'delta-x': Math.round(action.deltaX),
            'delta-y': Math.round(action.deltaY),
          };
        } else if (action.type === 'typeText') {
          daemonCmd = 'type-text';
          daemonFlags = {
            'text-b64': encodeUtf8Base64(action.text),
            'delay-ms': Math.min(200, Math.max(0, Math.round(action.delayMs))),
          };
        } else if (action.type === 'hotkey') {
          daemonCmd = 'hotkey';
          daemonFlags = { keys: action.keys.join(',') };
        }
        if (daemonCmd) {
          const timeoutMs =
            action.type === 'mouseDrag'
              ? clampTimeout(DEFAULT_HOST_OS_TIMEOUT_MS + action.durationMs)
              : action.type === 'typeText'
                ? clampTimeout(DEFAULT_HOST_OS_TIMEOUT_MS + action.text.length * Math.min(200, action.delayMs))
                : DEFAULT_HOST_OS_TIMEOUT_MS;
          const dResp = await callMacDaemon(daemonCmd, daemonFlags, timeoutMs);
          if (dResp) {
            return {
              method: typeof dResp.method === 'string' ? dResp.method : 'macos-daemon',
            };
          }
        }
      }
      const spec = buildMacOsascriptCommand(action);
      await runner(spec.file, spec.args, { timeoutMs: spec.timeoutMs, env });
      return { method: 'macos-cgevent' };
    },

    async openUrl(safeUrl) {
      await runner('open', [safeUrl], { timeoutMs: 4000, env });
      return { ok: true, url: safeUrl };
    },
  };
}

import { spawn } from 'node:child_process';
import { sanitizeHostChildEnv } from '../local/launch.js';
import { buildLinuxWaylandCommand, buildLinuxXdotoolCommand } from './linux-input.js';
import type { PlatformContext, PlatformDriver } from './platform.js';
import { fileCaptureOutput } from './screenshots.js';
import type { HostDisplayInfo, HostOsDriverOptions, HostWindowInfo } from './types.js';

const EXTRA_SCRUBBED_ENV_KEYS = new Set([
  'DATABASE_URL',
  'DB_URL',
  'REDIS_URL',
]);

const SCRUBBED_SECRET_ENV_RE =
  /(?:^ROKBOT_(?:DB|ADMIN|AUTH|JWT|COOKIE|SESSION|SIGNING|MCP|VAULT)_|^.*(?:_(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD)|_API_KEY|_ACCESS_KEY|_PRIVATE_KEY|_SIGNING_SECRET|_SESSION_SECRET|_JWT_SECRET)(?:_FILE)?$)/i;

/**
 * Scrub Host credentials, API keys, auth tokens, and internal secrets before
 * passing environment variables to OS helpers or detached GUI applications.
 */
export function sanitizeHostOsEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const base = sanitizeHostChildEnv(env);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (EXTRA_SCRUBBED_ENV_KEYS.has(k.toUpperCase())) continue;
    if (SCRUBBED_SECRET_ENV_RE.test(k)) continue;
    out[k] = v;
  }
  return out;
}

function spawnDetached(
  command: string,
  args: string[],
  childEnv: Record<string, string>,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, {
      env: childEnv,
      stdio: 'ignore',
      detached: true,
    });
    let settled = false;
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    child.once('spawn', () => {
      if (settled) return;
      settled = true;
      child.unref();
      resolve();
    });
  });
}

export function createLinuxDriver(
  context: PlatformContext,
  options: Pick<HostOsDriverOptions, 'clipboardPasteRestoreDelayMs'>,
): PlatformDriver {
  const { env, runner, commandExists, getCapabilities, readFileAsync } = context;

  const clipboardGet = async (): Promise<{ text: string }> => {
    const caps = getCapabilities(true);
    try {
      if (caps.backend === 'wayland' && caps.hasWlClipboard) {
        const { stdout } = await runner('wl-paste', ['--no-newline'], { timeoutMs: 2500, env });
        return { text: stdout };
      }
      if (caps.hasXclip) {
        const { stdout } = await runner('xclip', ['-selection', 'clipboard', '-o'], { timeoutMs: 2500, env });
        return { text: stdout };
      }
      if (caps.hasXsel) {
        const { stdout } = await runner('xsel', ['--clipboard', '--output'], { timeoutMs: 2500, env });
        return { text: stdout };
      }
      if (caps.hasWlClipboard) {
        const { stdout } = await runner('wl-paste', ['--no-newline'], { timeoutMs: 2500, env });
        return { text: stdout };
      }
    } catch {
      return { text: '' };
    }
    throw new Error('Clipboard unavailable on this Host');
  };

  const clipboardSet = async (text: string): Promise<{ ok: boolean }> => {
    const caps = getCapabilities(true);
    if (caps.backend === 'wayland' && caps.hasWlClipboard) {
      await runner('wl-copy', [], { timeoutMs: 2500, input: text, env });
      return { ok: true };
    }
    if (caps.hasXclip) {
      await runner('xclip', ['-selection', 'clipboard', '-i'], { timeoutMs: 2500, input: text, env });
      return { ok: true };
    }
    if (caps.hasXsel) {
      await runner('xsel', ['--clipboard', '--input'], { timeoutMs: 2500, input: text, env });
      return { ok: true };
    }
    if (caps.hasWlClipboard) {
      await runner('wl-copy', [], { timeoutMs: 2500, input: text, env });
      return { ok: true };
    }
    throw new Error('Clipboard unavailable on this Host');
  };

  return {
    clipboardGet,
    clipboardSet,

    async getDisplays(caps) {
      if (caps.backend === 'wayland') {
        try {
          const { stdout } = await runner('swaymsg', ['-t', 'get_outputs'], { timeoutMs: 2500, env });
          const outputs = JSON.parse(stdout) as Array<{
            name?: string;
            active?: boolean;
            focused?: boolean;
            scale?: number;
            rect?: { x?: number; y?: number; width?: number; height?: number };
          }>;
          const active = outputs.filter((o) => o.active !== false && o.rect?.width && o.rect?.height);
          if (active.length > 0) {
            return active.map((o, i) => ({
              id: o.name || `display-${i + 1}`,
              name: o.name || `Display ${i + 1}`,
              x: Math.round(o.rect?.x ?? 0),
              y: Math.round(o.rect?.y ?? 0),
              width: Math.max(1, Math.round(o.rect?.width ?? 1280)),
              height: Math.max(1, Math.round(o.rect?.height ?? 800)),
              scaleFactor: Number(o.scale) || 1,
              isPrimary: Boolean(o.focused) || i === 0,
            }));
          }
        } catch {
          // try hyprctl or wlr-randr
        }
        try {
          const { stdout } = await runner('hyprctl', ['monitors', '-j'], { timeoutMs: 2500, env });
          const monitors = JSON.parse(stdout) as Array<{
            name?: string;
            x?: number;
            y?: number;
            width?: number;
            height?: number;
            scale?: number;
            focused?: boolean;
          }>;
          if (Array.isArray(monitors) && monitors.length > 0) {
            return monitors.map((m, i) => ({
              id: m.name || `display-${i + 1}`,
              name: m.name || `Display ${i + 1}`,
              x: Math.round(m.x ?? 0),
              y: Math.round(m.y ?? 0),
              width: Math.max(1, Math.round(m.width ?? 1280)),
              height: Math.max(1, Math.round(m.height ?? 800)),
              scaleFactor: Number(m.scale) || 1,
              isPrimary: Boolean(m.focused) || i === 0,
            }));
          }
        } catch {
          // try wlr-randr
        }
        try {
          const { stdout } = await runner('wlr-randr', [], { timeoutMs: 2500, env });
          const blocks = stdout.split(/\n(?=\S)/).filter(Boolean);
          const parsed: HostDisplayInfo[] = [];
          for (const block of blocks) {
            const firstLine = block.split('\n')[0] ?? '';
            const name = firstLine.trim().split(/\s+/)[0] || `display-${parsed.length + 1}`;
            const curMode = /(\d+)x(\d+)\s+px.*\(current/m.exec(block);
            if (!curMode) continue;
            const posMatch = /Position:\s*(-?\d+),(-?\d+)/m.exec(block);
            const scaleMatch = /Scale:\s*([\d.]+)/m.exec(block);
            parsed.push({
              id: name,
              name,
              x: posMatch ? Number(posMatch[1]) : 0,
              y: posMatch ? Number(posMatch[2]) : 0,
              width: Number(curMode[1]),
              height: Number(curMode[2]),
              scaleFactor: scaleMatch ? Number(scaleMatch[1]) || 1 : 1,
              isPrimary: parsed.length === 0,
            });
          }
          if (parsed.length > 0) return parsed;
        } catch {
          // fallback below
        }
      }
      try {
        const { stdout } = await runner('xrandr', ['--query'], { timeoutMs: 2500, env });
        const re = /^(\S+)\s+connected\s+(primary\s+)?(\d+)x(\d+)\+(\d+)\+(\d+)/gm;
        const list: HostDisplayInfo[] = [];
        let m: RegExpExecArray | null;
        while ((m = re.exec(stdout)) !== null) {
          list.push({
            id: m[1]!,
            name: m[1]!,
            width: Number(m[3]),
            height: Number(m[4]),
            x: Number(m[5]),
            y: Number(m[6]),
            scaleFactor: 1,
            isPrimary: Boolean(m[2]),
          });
        }
        if (list.length > 0) {
          if (!list.some((d) => d.isPrimary)) list[0]!.isPrimary = true;
          return list;
        }
      } catch {
        // fallback xdotool
      }
      if (caps.hasXdotool) {
        try {
          const { stdout } = await runner('xdotool', ['getdisplaygeometry'], { timeoutMs: 2500, env });
          const [w, h] = stdout.trim().split(/\s+/).map(Number);
          if (w && h) {
            return [{ id: 'display-1', name: 'X11 Display', x: 0, y: 0, width: w, height: h, scaleFactor: 1, isPrimary: true }];
          }
        } catch {
          // fallback default
        }
      }
      return [{ id: 'display-1', name: 'Display 1', x: 0, y: 0, width: 1280, height: 800, scaleFactor: 1, isPrimary: true }];
    },

    async capture(request) {
      const { tmpFile, caps, display, format, quality, scale, opts } = request;
      if (caps.backend === 'wayland') {
        if (caps.hasGrim) {
          const grimArgs: string[] = ['-t', format];
          if (format === 'jpeg') grimArgs.push('-q', String(quality));
          if (scale < 1) grimArgs.push('-s', String(scale));
          if (opts.displayId) grimArgs.push('-o', display.name);
          grimArgs.push(tmpFile);
          await runner('grim', grimArgs, { timeoutMs: 10_000, env });
        } else if (caps.hasSpectacle) {
          await runner('spectacle', ['-b', '-n', '-o', tmpFile], { timeoutMs: 10_000, env });
        } else if (caps.hasGnomeScreenshot) {
          await runner('gnome-screenshot', ['-f', tmpFile], { timeoutMs: 10_000, env });
        } else if (caps.hasImport && env.DISPLAY) {
          await runner('import', ['-window', 'root', tmpFile], { timeoutMs: 10_000, env });
        } else if (caps.hasScrot && env.DISPLAY) {
          await runner('scrot', [tmpFile], { timeoutMs: 10_000, env });
        } else {
          throw new Error('No Wayland screenshot tool (grim/spectacle/gnome-screenshot) installed');
        }
      } else if (caps.hasImport) {
        const importArgs = ['-window', 'root'];
        if (scale < 1) importArgs.push('-resize', `${Math.round(scale * 100)}%`);
        if (format === 'jpeg') importArgs.push('-quality', String(quality));
        importArgs.push(tmpFile);
        await runner('import', importArgs, { timeoutMs: 10_000, env });
      } else if (caps.hasScrot) {
        const scrotArgs: string[] = [];
        if (format === 'jpeg') scrotArgs.push('-q', String(quality));
        scrotArgs.push(tmpFile);
        await runner('scrot', scrotArgs, { timeoutMs: 10_000, env });
      } else if (caps.hasGnomeScreenshot) {
        await runner('gnome-screenshot', ['-f', tmpFile], { timeoutMs: 10_000, env });
      } else {
        throw new Error('No X11 screenshot tool (import/scrot/gnome-screenshot) installed');
      }
      const bytes = await readFileAsync(tmpFile);
      return fileCaptureOutput(bytes, request);
    },

    async listWindows(caps) {
      let activeId = '';
      if (caps.hasXdotool) {
        try {
          const { stdout } = await runner('xdotool', ['getactivewindow'], { timeoutMs: 2000, env });
          const num = Number(stdout.trim());
          if (Number.isFinite(num) && num > 0) activeId = `0x${num.toString(16)}`;
        } catch {
          // ignore
        }
      }
      if (caps.hasWmctrl) {
        try {
          const { stdout } = await runner('wmctrl', ['-lGp'], { timeoutMs: 3000, env });
          return stdout
            .split('\n')
            .filter(Boolean)
            .map((line) => {
              const parts = line.trim().split(/\s+/);
              const winId = parts[0] || '';
              const pid = Number(parts[2] || 0) || undefined;
              const normId = winId.startsWith('0x') ? `0x${parseInt(winId, 16).toString(16)}` : winId;
              const title = parts.slice(8).join(' ');
              return {
                id: winId,
                appName: title,
                title,
                ...(pid ? { pid } : {}),
                x: Number(parts[3] || 0),
                y: Number(parts[4] || 0),
                width: Number(parts[5] || 0),
                height: Number(parts[6] || 0),
                focused: Boolean(activeId && normId === activeId),
              };
            });
        } catch {
          return [];
        }
      }
      if (caps.hasXdotool) {
        try {
          const { stdout } = await runner('xdotool', ['search', '--onlyvisible', '--name', ''], { timeoutMs: 3000, env });
          const ids = stdout.split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 50);
          const windows: HostWindowInfo[] = [];
          for (const id of ids) {
            try {
              const { stdout: nameOut } = await runner('xdotool', ['getwindowname', id], { timeoutMs: 1500, env });
              const title = nameOut.trim();
              if (!title) continue;
              const normId = `0x${Number(id).toString(16)}`;
              windows.push({
                id: normId,
                appName: title,
                title,
                x: 0,
                y: 0,
                width: 0,
                height: 0,
                focused: Boolean(activeId && normId === activeId),
              });
            } catch {
              // skip disappearing window
            }
          }
          return windows;
        } catch {
          return [];
        }
      }
      return [];
    },

    async getActiveWindow(caps) {
      if (!caps.hasXdotool) return null;
      try {
        const { stdout: idOut } = await runner('xdotool', ['getactivewindow'], { timeoutMs: 2000, env });
        const id = idOut.trim();
        if (!id) return null;
        const { stdout: nameOut } = await runner('xdotool', ['getwindowname', id], { timeoutMs: 2000, env });
        let x = 0;
        let y = 0;
        let width = 0;
        let height = 0;
        try {
          const { stdout: geomOut } = await runner('xdotool', ['getwindowgeometry', '--shell', id], { timeoutMs: 2000, env });
          const get = (k: string) => Number(new RegExp(`^${k}=(-?\\d+)`, 'm').exec(geomOut)?.[1] ?? 0);
          x = get('X');
          y = get('Y');
          width = get('WIDTH');
          height = get('HEIGHT');
        } catch {
          // ignore geometry errors
        }
        const title = nameOut.trim();
        return {
          id: `0x${Number(id).toString(16)}`,
          appName: title,
          title,
          x,
          y,
          width,
          height,
          focused: true,
        };
      } catch {
        return null;
      }
    },

    async focusWindow(caps, opts) {
      if (caps.hasWmctrl) {
        if (opts.windowId && /^0x[0-9a-f]+$/i.test(opts.windowId.trim())) {
          await runner('wmctrl', ['-ia', opts.windowId.trim()], { timeoutMs: 3000, env });
          return true;
        }
        await runner('wmctrl', ['-a', opts.title?.trim() || opts.appName?.trim() || opts.windowId!.trim()], {
          timeoutMs: 3000,
          env,
        });
        return true;
      }
      if (caps.hasXdotool && opts.windowId) {
        await runner('xdotool', ['windowactivate', opts.windowId.trim()], { timeoutMs: 3000, env });
        return true;
      }
      throw new Error('Focusing windows is not supported on this Host');
    },

    async launchApp(target, launchArgs) {
      await spawnDetached(target, launchArgs, sanitizeHostOsEnv(env));
      return { launched: true, appName: target };
    },

    async executeInput(action, caps) {
      if (caps.backend === 'x11' && caps.hasXdotool) {
        if (action.type === 'typeText' && /[^\x00-\x7f]/.test(action.text)) {
          const prev = await clipboardGet().catch(() => ({ text: '' }));
          await clipboardSet(action.text);
          try {
            const pasteSpec = buildLinuxXdotoolCommand({ type: 'hotkey', keys: ['ctrl', 'v'] });
            await runner(pasteSpec.file, pasteSpec.args, { timeoutMs: pasteSpec.timeoutMs, env });
          } finally {
            if (prev.text) {
              const delayMs = options.clipboardPasteRestoreDelayMs ?? 150;
              if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
              await clipboardSet(prev.text).catch(() => undefined);
            }
          }
          return { method: 'clipboard-paste' };
        }
        const spec = buildLinuxXdotoolCommand(action);
        await runner(spec.file, spec.args, { timeoutMs: spec.timeoutMs, env });
        return { method: 'xdotool' };
      }

      if (caps.backend === 'wayland' && (caps.hasYdotool || caps.hasWtype)) {
        if (action.type === 'typeText' && /[^\x00-\x7f]/.test(action.text) && !caps.hasWtype && caps.hasWlClipboard) {
          const prev = await clipboardGet().catch(() => ({ text: '' }));
          await clipboardSet(action.text);
          try {
            const cmds = buildLinuxWaylandCommand({ type: 'hotkey', keys: ['ctrl', 'v'] }, caps);
            for (const cmd of cmds) {
              await runner(cmd.file, cmd.args, { timeoutMs: cmd.timeoutMs, env });
            }
          } finally {
            if (prev.text) {
              const delayMs = options.clipboardPasteRestoreDelayMs ?? 150;
              if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
              await clipboardSet(prev.text).catch(() => undefined);
            }
          }
          return { method: 'clipboard-paste' };
        }
        const cmds = buildLinuxWaylandCommand(action, caps);
        for (const cmd of cmds) {
          await runner(cmd.file, cmd.args, { timeoutMs: cmd.timeoutMs, env });
        }
        return { method: caps.hasWtype && (action.type === 'typeText' || action.type === 'hotkey') ? 'wtype' : 'ydotool' };
      }

      if (caps.hasXdotool && env.DISPLAY) {
        const spec = buildLinuxXdotoolCommand(action);
        await runner(spec.file, spec.args, { timeoutMs: spec.timeoutMs, env });
        return { method: 'xdotool' };
      }

      throw new Error(`No supported Linux input tool found for ${caps.backend} (install xdotool, ydotool, or wtype)`);
    },

    async openUrl(safeUrl, caps) {
      const childEnv = sanitizeHostOsEnv(env);
      if (caps.hasXdgOpen) {
        await spawnDetached('xdg-open', [safeUrl], childEnv);
        return { ok: true, url: safeUrl };
      }
      const fallback = ['chromium', 'chromium-browser', 'google-chrome', 'firefox'].find((b) => commandExists(b));
      if (fallback) {
        await spawnDetached(fallback, [safeUrl], childEnv);
        return { ok: true, url: safeUrl };
      }
      throw new Error('No URL opener available on Linux (install xdg-open or a browser)');
    },
  };
}

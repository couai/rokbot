import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export type WaylandPortalStatus = 'not_wayland' | 'available' | 'unavailable';

export function isWaylandSession(env: NodeJS.ProcessEnv = process.env): boolean {
  const sessionType = (env.XDG_SESSION_TYPE ?? '').trim().toLowerCase();
  if (sessionType === 'wayland') return true;
  if (sessionType === 'x11') return false;
  return Boolean((env.WAYLAND_DISPLAY ?? '').trim());
}

/**
 * Converts an Electron accelerator string (e.g. `CommandOrControl+Shift+Space`)
 * to an XDG GlobalShortcuts portal trigger hint (e.g. `CTRL+SHIFT+space`).
 */
export function electronAcceleratorToXdgTrigger(accelerator: string, platform: NodeJS.Platform = process.platform): string {
  const parts = accelerator
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean);
  const mapped: string[] = [];
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === 'cmdorctrl' || lower === 'commandorcontrol') {
      mapped.push(platform === 'darwin' ? 'LOGO' : 'CTRL');
    } else if (lower === 'ctrl' || lower === 'control') {
      mapped.push('CTRL');
    } else if (lower === 'alt' || lower === 'option') {
      mapped.push('ALT');
    } else if (lower === 'shift') {
      mapped.push('SHIFT');
    } else if (lower === 'super' || lower === 'meta' || lower === 'command' || lower === 'cmd') {
      mapped.push('LOGO');
    } else if (lower === 'space') {
      mapped.push('space');
    } else if (lower === 'escape' || lower === 'esc') {
      mapped.push('Escape');
    } else if (part.length === 1) {
      mapped.push(part.toUpperCase());
    } else {
      mapped.push(part);
    }
  }
  return mapped.join('+');
}

export interface WaylandShortcutProbeResult {
  status: WaylandPortalStatus;
  trigger?: string;
  detail?: string;
}

/**
 * Best-effort probe for `org.freedesktop.portal.GlobalShortcuts` on Linux Wayland
 * sessions so the UI can show actionable status rather than failing silently.
 */
export async function probeWaylandGlobalShortcutsPortal(
  accelerator: string,
  opts: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    execFn?: (cmd: string, args: string[], options: { timeout: number }) => Promise<{ stdout: string }>;
  } = {},
): Promise<WaylandShortcutProbeResult> {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  if (platform !== 'linux' || !isWaylandSession(env)) {
    return { status: 'not_wayland' };
  }
  const trigger = electronAcceleratorToXdgTrigger(accelerator, platform);
  const run = opts.execFn ?? ((cmd, args, options) => execFileAsync(cmd, args, options));
  try {
    const res = await run(
      'gdbus',
      [
        'call',
        '--session',
        '--dest',
        'org.freedesktop.portal.Desktop',
        '--object-path',
        '/org/freedesktop/portal/desktop',
        '--method',
        'org.freedesktop.DBus.Properties.Get',
        'org.freedesktop.portal.GlobalShortcuts',
        'version',
      ],
      { timeout: 2500 },
    );
    const out = String(res?.stdout ?? '').trim();
    if (out) {
      return { status: 'available', trigger, detail: out };
    }
    return { status: 'unavailable', trigger, detail: 'Portal returned empty version' };
  } catch (err) {
    return {
      status: 'unavailable',
      trigger,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

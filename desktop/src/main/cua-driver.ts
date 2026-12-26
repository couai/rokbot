import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  CuaActionLogEntry,
  CuaDisplayDescriptor,
  CuaDriverSnapshot,
  CuaPermissionsDescriptor,
  DesktopPlatform,
} from '../shared/desktop-bridge.js';
import { createOsInputDriver, type OsExecRunner } from './cua-os-drivers.js';
import type { CredentialStore } from './credential-store.js';
import type { HostBridge } from './host-bridge.js';
import { executeLocalCommand } from './local-exec.js';
import {
  isHostApprovalToken,
  LocalToolDeniedError,
  MUTATING_CUA_ACTIONS,
  rememberConsumedApproval,
  type LocalPermissionStore,
} from './local-permissions.js';
import { computeLegacyMachineId, LegacyHostComputerBridge } from './legacy-host-computer.js';
import type { PluginHost } from './plugin-sdk.js';

const execFileAsync = promisify(execFile);

export const CUA_PLUGIN_ID = 'cua-driver' as const;
export const CUA_CAPABILITIES = [
  'cua',
  'screen',
  'input',
  'accessibility',
  'clipboard',
  'windows',
] as const;

export const CUA_TOOL_NAMES = [
  'cua_displays',
  'cua_active_window',
  'cua_list_windows',
  'cua_focus_window',
  'cua_launch_app',
  'cua_screenshot',
  'cua_permissions',
  'cua_ui_tree',
  'cua_mouse_move',
  'cua_click',
  'cua_drag',
  'cua_scroll',
  'cua_type_text',
  'cua_hotkey',
  'cua_clipboard_read',
  'cua_clipboard_write',
  'cua_wait',
  'local_exec',
] as const;

export interface CuaWindowDescriptor {
  id: string;
  title: string;
  appName: string;
  pid?: number;
  bounds: { x: number; y: number; width: number; height: number };
  isFocused: boolean;
  isMinimized: boolean;
}

export interface CuaUiNode {
  role: string;
  title?: string;
  value?: string;
  bounds?: { x: number; y: number; width: number; height: number };
  children?: CuaUiNode[];
}

export interface CuaScreenshotResult {
  ok: boolean;
  action: 'screenshot';
  screenshotBase64: string;
  mimeType: 'image/png' | 'image/jpeg';
  width: number;
  height: number;
  scaleFactor: number;
  displayId: string;
  durationMs: number;
}

export type CuaTypeTextMethod = 'xdotool' | 'clipboard-paste';

export interface CuaTypeTextResult {
  method?: CuaTypeTextMethod;
}

export interface CuaPlatformAdapter {
  platform: DesktopPlatform;
  getDisplays(): Promise<CuaDisplayDescriptor[]> | CuaDisplayDescriptor[];
  getPermissions(): Promise<CuaPermissionsDescriptor> | CuaPermissionsDescriptor;
  openPermissionSettings(kind: 'screenRecording' | 'accessibility'): Promise<boolean>;
  captureScreen(opts: {
    display?: CuaDisplayDescriptor;
    format: 'png' | 'jpeg';
    quality: number;
  }): Promise<{ base64: string; width: number; height: number; mimeType: 'image/png' | 'image/jpeg' }>;
  getActiveWindow(): Promise<CuaWindowDescriptor | null>;
  listWindows(): Promise<CuaWindowDescriptor[]>;
  focusWindow(target: { windowId?: string; appName?: string; title?: string }): Promise<boolean>;
  launchApp(target: { appName?: string; path?: string; args?: string[] }): Promise<{ launched: boolean; appName?: string; pid?: number; command?: string }>;
  getUiTree(opts: { maxDepth: number; maxNodes: number }): Promise<{ appName: string; windowTitle: string; nodes: CuaUiNode[] }>;
  mouseMove(x: number, y: number): Promise<void>;
  mouseClick(x: number, y: number, button: 'left' | 'right' | 'middle', clickCount: 1 | 2 | 3): Promise<void>;
  mouseDrag(fromX: number, fromY: number, toX: number, toY: number, button: 'left' | 'right', durationMs: number): Promise<void>;
  mouseScroll(x: number, y: number, deltaX: number, deltaY: number): Promise<void>;
  typeText(text: string, delayMs: number): Promise<CuaTypeTextResult | void>;
  hotkey(keys: string[]): Promise<void>;
  clipboardRead(): Promise<string>;
  clipboardWrite(text: string): Promise<void>;
}

export interface CuaDriverOptions {
  platform?: DesktopPlatform;
  machineId?: string;
  version?: string;
  enabled?: boolean;
  maxActionLog?: number;
  maxTextLength?: number;
  adapter?: CuaPlatformAdapter;
  permissionStore?: LocalPermissionStore;
  userDataDir?: string;
  onStatusChange?: (snapshot: CuaDriverSnapshot) => void;
}

const DEFAULT_DISPLAY: CuaDisplayDescriptor = {
  id: 'display-1',
  name: 'Primary Display',
  width: 1440,
  height: 900,
  scaleFactor: 1,
  x: 0,
  y: 0,
  isPrimary: true,
};

const BLOCKED_HOTKEY_COMBOS = new Set([
  'cmd+q',
  'meta+q',
  'alt+f4',
  'ctrl+alt+delete',
  'ctrl+alt+del',
]);

async function runExecFile(
  file: string,
  args: string[],
  timeoutMs = 8000,
): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync(file, args, {
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
  });
  return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
}

export interface LinuxLaunchOptions {
  /** How long the spawned process must stay alive before launch counts as verified. */
  verifyMs?: number;
  env?: NodeJS.ProcessEnv;
  /** Override XDG applications dirs (tests). */
  applicationsDirs?: string[];
}

const LINUX_LAUNCH_VERIFY_MS = 1500;

/** Tokenize a desktop-entry Exec line, dropping %f/%U-style field codes. */
function parseDesktopExec(execLine: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let inQuotes = false;
  let hasCurrent = false;
  for (let i = 0; i < execLine.length; i += 1) {
    const ch = execLine[i]!;
    if (ch === '\\' && i + 1 < execLine.length) {
      current += execLine[i + 1];
      hasCurrent = true;
      i += 1;
    } else if (ch === '"') {
      inQuotes = !inQuotes;
      hasCurrent = true;
    } else if (!inQuotes && /\s/.test(ch)) {
      if (hasCurrent) {
        tokens.push(current);
        current = '';
        hasCurrent = false;
      }
    } else {
      current += ch;
      hasCurrent = true;
    }
  }
  if (hasCurrent) tokens.push(current);
  return tokens
    .map((t) => (t === '%%' ? '%' : t))
    .filter((t) => !/^%[fFuUdDnNickvm]$/.test(t));
}

function linuxApplicationsDirs(env: NodeJS.ProcessEnv): string[] {
  const dirs: string[] = [];
  const dataHome = env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  dirs.push(path.join(dataHome, 'applications'));
  const dataDirs = (env.XDG_DATA_DIRS || '/usr/local/share:/usr/share').split(':').filter(Boolean);
  for (const d of dataDirs) dirs.push(path.join(d, 'applications'));
  return [...new Set(dirs)];
}

/** Resolve a desktop-entry id (e.g. "org.kde.kwrite") to its Exec argv, or null. */
function resolveDesktopEntryArgv(
  target: string,
  env: NodeJS.ProcessEnv,
  applicationsDirs?: string[],
): string[] | null {
  const fileNames = target.endsWith('.desktop') ? [target] : [`${target}.desktop`];
  const candidates: string[] = [];
  if (target.includes('/')) candidates.push(target);
  for (const dir of applicationsDirs ?? linuxApplicationsDirs(env)) {
    for (const name of fileNames) candidates.push(path.join(dir, name));
  }
  for (const file of candidates) {
    let content: string;
    try {
      content = fsSync.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    let inEntry = false;
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.startsWith('[')) {
        inEntry = trimmed === '[Desktop Entry]';
        continue;
      }
      if (inEntry && trimmed.startsWith('Exec=')) {
        const argv = parseDesktopExec(trimmed.slice('Exec='.length).trim());
        if (argv.length > 0) return argv;
      }
    }
  }
  return null;
}

function spawnAndVerifyLinuxApp(
  command: string,
  args: string[],
  verifyMs: number,
  env: NodeJS.ProcessEnv,
): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      detached: true,
      stdio: ['ignore', 'ignore', 'pipe'],
      env,
    });
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 4096) stderr += chunk.toString('utf8').slice(0, 4096 - stderr.length);
    });
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      // Still alive after the verify window: detach fully so the app
      // outlives this client and never blocks its event loop.
      child.stderr?.destroy();
      child.unref();
      resolve(child.pid);
    }, verifyMs);
    child.once('error', (err: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.once('exit', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const detail = signal ? `signal ${signal}` : `exit code ${code ?? 'unknown'}`;
      const firstStderrLine = stderr.trim().split(/\r?\n/)[0]?.trim();
      const hint =
        code === 0
          ? ' (a single-instance app may have handed off to an already-running instance; verify with a screenshot)'
          : '';
      const err = new Error(
        `launch_app: "${command}" exited within ${verifyMs}ms (${detail})${firstStderrLine ? `: ${firstStderrLine}` : ''}${hint}`,
      ) as NodeJS.ErrnoException;
      err.code = 'EARLY_EXIT';
      reject(err);
    });
  });
}

/**
 * Launch a Linux app detached and verify it stays alive briefly.
 *
 * The previous implementation awaited execFile() with an 8s timeout: a
 * long-lived GUI app was SIGTERM-killed by that timeout, and apps that quit
 * gracefully on SIGTERM (exit 0) made the promise resolve, so launch_app
 * reported success for a window it had just killed.
 *
 * `target` may be a command on PATH, an absolute/relative path, or a
 * desktop-entry id such as "org.kde.kwrite".
 */
export async function launchLinuxApp(
  target: string,
  args: string[] = [],
  options: LinuxLaunchOptions = {},
): Promise<{ launched: true; appName: string; pid?: number; command: string }> {
  const verifyMs = options.verifyMs ?? LINUX_LAUNCH_VERIFY_MS;
  const env = options.env ?? process.env;
  const attempts: Array<{ command: string; argv: string[] }> = [];
  if (target.endsWith('.desktop')) {
    const argv = resolveDesktopEntryArgv(target, env, options.applicationsDirs);
    if (argv) attempts.push({ command: argv[0]!, argv: [...argv.slice(1), ...args] });
  } else {
    attempts.push({ command: target, argv: args });
    if (!target.includes('/')) {
      const argv = resolveDesktopEntryArgv(target, env, options.applicationsDirs);
      if (argv) attempts.push({ command: argv[0]!, argv: [...argv.slice(1), ...args] });
    }
  }
  let lastError: NodeJS.ErrnoException | undefined;
  for (const attempt of attempts) {
    try {
      const pid = await spawnAndVerifyLinuxApp(attempt.command, attempt.argv, verifyMs, env);
      return { launched: true, appName: target, pid, command: attempt.command };
    } catch (err) {
      lastError = err as NodeJS.ErrnoException;
      // Only a missing command falls through to the desktop-entry attempt;
      // an app that started and died is a real failure, report it as-is.
      if (lastError.code !== 'ENOENT') throw lastError;
    }
  }
  throw new Error(
    `launch_app: "${target}" not found. Supported forms: a command on PATH (e.g. "kwrite"), ` +
      `an executable path, or a desktop-entry id (e.g. "org.kde.kwrite").`,
  );
}

function normalizeHotkeyCombo(keys: string[]): string {
  return keys
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean)
    .map((k) => (k === 'command' || k === 'super' ? 'cmd' : k === 'control' ? 'ctrl' : k))
    .join('+');
}

function normalizeActionName(raw: string): string {
  let clean = raw.trim().toLowerCase();
  if (clean.startsWith('plg_cua_driver_')) {
    clean = clean.slice('plg_cua_driver_'.length);
  }
  const map: Record<string, string> = {
    displays: 'cua_displays',
    cua_displays: 'cua_displays',
    active_window: 'cua_active_window',
    cua_active_window: 'cua_active_window',
    list_windows: 'cua_list_windows',
    cua_list_windows: 'cua_list_windows',
    focus_window: 'cua_focus_window',
    cua_focus_window: 'cua_focus_window',
    launch_app: 'cua_launch_app',
    cua_launch_app: 'cua_launch_app',
    screenshot: 'cua_screenshot',
    cua_screenshot: 'cua_screenshot',
    permissions: 'cua_permissions',
    cua_permissions: 'cua_permissions',
    ui_tree: 'cua_ui_tree',
    cua_ui_tree: 'cua_ui_tree',
    move: 'cua_mouse_move',
    mouse_move: 'cua_mouse_move',
    cua_mouse_move: 'cua_mouse_move',
    click: 'cua_click',
    cua_click: 'cua_click',
    drag: 'cua_drag',
    cua_drag: 'cua_drag',
    scroll: 'cua_scroll',
    cua_scroll: 'cua_scroll',
    type: 'cua_type_text',
    type_text: 'cua_type_text',
    cua_type_text: 'cua_type_text',
    key: 'cua_hotkey',
    hotkey: 'cua_hotkey',
    cua_hotkey: 'cua_hotkey',
    clipboard_read: 'cua_clipboard_read',
    cua_clipboard_read: 'cua_clipboard_read',
    clipboard_write: 'cua_clipboard_write',
    cua_clipboard_write: 'cua_clipboard_write',
    local_exec: 'cua_local_exec',
    cua_local_exec: 'cua_local_exec',
    exec: 'cua_local_exec',
    wait: 'cua_wait',
    cua_wait: 'cua_wait',
    computer_screenshot: 'cua_screenshot',
    computer_click: 'cua_click',
    computer_move: 'cua_mouse_move',
    computer_drag: 'cua_drag',
    computer_type: 'cua_type_text',
    computer_key: 'cua_hotkey',
    computer_scroll: 'cua_scroll',
    computer_wait: 'cua_wait',
    computer_check_permissions: 'cua_permissions',
  };
  return map[clean] ?? clean;
}

export class CuaDriver {
  readonly pluginId = CUA_PLUGIN_ID;
  private readonly platform: DesktopPlatform;
  private readonly machineId: string;
  private readonly version: string;
  private readonly maxActionLog: number;
  private readonly maxTextLength: number;
  private readonly adapter: CuaPlatformAdapter;
  private readonly permissionStore?: LocalPermissionStore;
  private readonly userDataDir?: string;
  private readonly onStatusChange?: (snapshot: CuaDriverSnapshot) => void;

  private enabled: boolean;
  private emergencyStopped = false;
  private runningCount = 0;
  private updatedAtMs = Date.now();
  private readonly logs: CuaActionLogEntry[] = [];
  private activeAbortControllers = new Set<AbortController>();
  private readonly consumedHostApprovals = new Set<string>();

  constructor(options: CuaDriverOptions = {}) {
    this.platform =
      options.platform ??
      (process.platform === 'darwin' ? 'darwin' : process.platform === 'win32' ? 'win32' : 'linux');
    this.machineId = options.machineId ?? os.hostname() ?? 'desktop-local';
    this.version = options.version ?? '0.1.1';
    this.enabled = options.enabled ?? true;
    this.maxActionLog = Math.max(10, options.maxActionLog ?? 200);
    this.maxTextLength = Math.max(64, options.maxTextLength ?? 10_000);
    this.onStatusChange = options.onStatusChange;
    this.permissionStore = options.permissionStore;
    this.userDataDir = options.userDataDir;
    this.adapter = options.adapter ?? createNullSafeAdapter(this.platform);
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  getPlatform(): DesktopPlatform {
    return this.platform;
  }

  isEmergencyStopped(): boolean {
    return this.emergencyStopped;
  }

  async setEnabled(enabled: boolean): Promise<CuaDriverSnapshot> {
    this.enabled = Boolean(enabled);
    if (!this.enabled) {
      this.abortInFlight();
    }
    this.updatedAtMs = Date.now();
    const snap = await this.getStatus();
    this.onStatusChange?.(snap);
    return snap;
  }

  async emergencyStop(reason = 'user-requested'): Promise<CuaDriverSnapshot> {
    this.emergencyStopped = true;
    this.abortInFlight();
    this.appendLog({
      id: `cua-${Date.now()}-stop`,
      action: 'emergency_stop',
      timestampMs: Date.now(),
      ok: true,
      durationMs: 0,
      summary: `Emergency stop triggered (${reason})`,
    });
    this.updatedAtMs = Date.now();
    const snap = await this.getStatus();
    this.onStatusChange?.(snap);
    return snap;
  }

  async resetEmergencyStop(): Promise<CuaDriverSnapshot> {
    this.emergencyStopped = false;
    this.updatedAtMs = Date.now();
    const snap = await this.getStatus();
    this.onStatusChange?.(snap);
    return snap;
  }

  getActionLog(): CuaActionLogEntry[] {
    return [...this.logs];
  }

  async getDisplays(): Promise<CuaDisplayDescriptor[]> {
    const list = await this.adapter.getDisplays();
    return list.length > 0 ? list : [DEFAULT_DISPLAY];
  }

  async getPermissions(): Promise<CuaPermissionsDescriptor> {
    return this.adapter.getPermissions();
  }

  async openPermissionSettings(kind: 'screenRecording' | 'accessibility'): Promise<boolean> {
    return this.adapter.openPermissionSettings(kind);
  }

  async getStatus(): Promise<CuaDriverSnapshot> {
    const [displays, permissions] = await Promise.all([
      this.getDisplays().catch(() => [DEFAULT_DISPLAY]),
      this.getPermissions().catch(
        (): CuaPermissionsDescriptor => ({
          accessibility: 'not-determined',
          screenRecording: 'not-determined',
          canPrompt: true,
        }),
      ),
    ]);
    return {
      pluginId: CUA_PLUGIN_ID,
      enabled: this.enabled,
      available: true,
      running: this.runningCount > 0,
      emergencyStopped: this.emergencyStopped,
      platform: this.platform,
      machineId: this.machineId,
      version: this.version,
      capabilities: [...CUA_CAPABILITIES],
      permissions,
      displays,
      actionLogCount: this.logs.length,
      updatedAtMs: this.updatedAtMs,
    };
  }

  listPluginDescriptor() {
    return {
      id: CUA_PLUGIN_ID,
      name: 'CUA 图形驱动 / CUA GUI Driver',
      description: 'Built-in cleanroom desktop screen, accessibility tree, pointer, keyboard & clipboard driver.',
      version: this.version,
      enabled: this.enabled,
      running: !this.emergencyStopped && this.enabled,
      hasUi: false,
      capabilities: [...CUA_CAPABILITIES],
      tools: CUA_TOOL_NAMES.map((name) => ({
        name,
        namespacedName: `plg_cua_driver_${name}`,
        description: `Desktop CUA action ${name}`,
        inputSchema: { type: 'object' },
      })),
    };
  }

  async executeCommand(
    toolOrAction: string,
    rawArgs: Record<string, unknown> = {},
    execOpts?: { skipPermissionCheck?: boolean; allowHostApprovalToken?: boolean },
  ): Promise<Record<string, unknown>> {
    const action = normalizeActionName(toolOrAction);
    const startedAt = Date.now();

    // Read-only status/permission queries are allowed even when emergencyStopped is true.
    const isReadOnlyMeta = action === 'cua_permissions' || action === 'cua_displays';
    if (!this.enabled && !isReadOnlyMeta) {
      throw new Error('CUA driver is disabled');
    }
    if (this.emergencyStopped && !isReadOnlyMeta) {
      throw new Error('CUA driver halted by emergency stop');
    }

    if (this.permissionStore && !execOpts?.skipPermissionCheck) {
      const isMutating = MUTATING_CUA_ACTIONS.has(action);
      const approvalId = typeof rawArgs.approvalId === 'string' ? rawArgs.approvalId : undefined;
      const mode = await this.permissionStore.getPermission();
      if (
        execOpts?.allowHostApprovalToken &&
        mode === 'ask' &&
        isMutating &&
        !isReadOnlyMeta &&
        isHostApprovalToken(approvalId)
      ) {
        if (!rememberConsumedApproval(this.consumedHostApprovals, approvalId)) {
          throw new LocalToolDeniedError(
            'LOCAL_TOOL_DENIED',
            'Approval token already used.',
            action,
            'ask',
          );
        }
      } else {
        const appName = typeof rawArgs.appName === 'string' ? rawArgs.appName.trim() : undefined;
        const target =
          appName ||
          (typeof rawArgs.path === 'string' ? rawArgs.path.trim() : undefined) ||
          (typeof rawArgs.title === 'string' ? rawArgs.title.trim() : undefined) ||
          (action === 'cua_local_exec' && typeof rawArgs.command === 'string'
            ? rawArgs.command.trim().slice(0, 200)
            : undefined);
        await this.permissionStore.checkAndConsume({
          tool: action,
          target,
          appName,
          approvalId,
          isReadOnlyMeta,
          isMutating,
        });
      }
    }

    const controller = new AbortController();
    this.activeAbortControllers.add(controller);
    this.runningCount += 1;

    try {
      const result = await this.dispatchAction(action, rawArgs, controller.signal);
      const durationMs = Math.max(0, Date.now() - startedAt);
      this.appendLog({
        id: `cua-${startedAt}-${Math.random().toString(36).slice(2, 7)}`,
        action,
        timestampMs: startedAt,
        ok: true,
        durationMs,
        summary: summarizeAction(action, rawArgs),
      });
      this.updatedAtMs = Date.now();
      return { ok: true, action, durationMs, ...result };
    } catch (err) {
      const durationMs = Math.max(0, Date.now() - startedAt);
      const message = err instanceof Error ? err.message : String(err);
      this.appendLog({
        id: `cua-${startedAt}-${Math.random().toString(36).slice(2, 7)}`,
        action,
        timestampMs: startedAt,
        ok: false,
        durationMs,
        summary: summarizeAction(action, rawArgs),
        error: message,
      });
      this.updatedAtMs = Date.now();
      throw err;
    } finally {
      this.runningCount = Math.max(0, this.runningCount - 1);
      this.activeAbortControllers.delete(controller);
    }
  }

  private abortInFlight(): void {
    for (const ctrl of this.activeAbortControllers) {
      ctrl.abort();
    }
    this.activeAbortControllers.clear();
  }

  private appendLog(entry: CuaActionLogEntry): void {
    this.logs.push(entry);
    if (this.logs.length > this.maxActionLog) {
      this.logs.splice(0, this.logs.length - this.maxActionLog);
    }
  }

  private async assertValidCoordinates(x: unknown, y: unknown): Promise<{ x: number; y: number }> {
    const nx = Number(x);
    const ny = Number(y);
    if (!Number.isFinite(nx) || !Number.isFinite(ny)) {
      throw new Error(`Invalid pointer coordinates: (${String(x)}, ${String(y)})`);
    }
    const displays = await this.getDisplays();
    const insideAny = displays.some(
      (d) =>
        nx >= d.x - 16 &&
        ny >= d.y - 16 &&
        nx <= d.x + d.width + 16 &&
        ny <= d.y + d.height + 16,
    );
    if (!insideAny) {
      throw new Error(`Pointer coordinates (${nx}, ${ny}) fall outside available display bounds`);
    }
    return { x: Math.round(nx), y: Math.round(ny) };
  }

  private async dispatchAction(
    action: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (signal.aborted) {
      throw new Error('CUA action aborted');
    }

    switch (action) {
      case 'cua_displays': {
        const displays = await this.getDisplays();
        return { displays };
      }

      case 'cua_permissions': {
        const permissions = await this.getPermissions();
        return { permissions };
      }

      case 'cua_active_window': {
        const window = await this.adapter.getActiveWindow();
        // Mirror under `data`: legacy Host relays only pass through
        // whitelisted fields plus `data`/`metadata`.
        return { window, data: { window } };
      }

      case 'cua_local_exec': {
        const command = typeof args.command === 'string' ? args.command.trim() : '';
        if (!command) {
          throw new Error('local_exec requires a non-empty command');
        }
        // Permission was already checked in executeCommand (cua_local_exec is
        // a mutating action, target = command). executeLocalCommand adds the
        // sensitive-path guard for cwd and path-like arguments; do not pass
        // permissionStore again or a one-shot approval would be consumed twice.
        const res = await executeLocalCommand(
          {
            command,
            args: Array.isArray(args.args)
              ? args.args.filter((a): a is string => typeof a === 'string')
              : undefined,
            cwd: typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : undefined,
            timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined,
            maxOutputBytes:
              typeof args.maxOutputBytes === 'number' ? args.maxOutputBytes : undefined,
          },
          { userDataDir: this.userDataDir },
        );
        const data = {
          exitCode: res.exitCode,
          stdout: res.stdout,
          stderr: res.stderr,
          timedOut: res.timedOut,
          truncated: res.truncated,
        };
        // `data` survives any Host relay whitelist; top-level duplicates are
        // for direct/local callers. Non-zero exit is an honest failure.
        return { ok: res.exitCode === 0 && !res.timedOut, ...data, data };
      }

      case 'cua_list_windows': {
        const windows = await this.adapter.listWindows();
        return { windows };
      }

      case 'cua_focus_window': {
        const windowId = typeof args.windowId === 'string' ? args.windowId : undefined;
        const appName = typeof args.appName === 'string' ? args.appName : undefined;
        const title = typeof args.title === 'string' ? args.title : undefined;
        if (!windowId && !appName && !title) {
          throw new Error('focus_window requires windowId, appName, or title');
        }
        const focused = await this.adapter.focusWindow({ windowId, appName, title });
        return { focused };
      }

      case 'cua_launch_app': {
        const appName = typeof args.appName === 'string' ? args.appName.trim() : undefined;
        const appPath = typeof args.path === 'string' ? args.path.trim() : undefined;
        const launchArgs = Array.isArray(args.args)
          ? args.args.filter((a): a is string => typeof a === 'string')
          : undefined;
        if (!appName && !appPath) {
          throw new Error('launch_app requires appName or path');
        }
        const res = await this.adapter.launchApp({ appName, path: appPath, args: launchArgs });
        return res;
      }

      case 'cua_screenshot': {
        const displays = await this.getDisplays();
        const displayId = typeof args.displayId === 'string' ? args.displayId : undefined;
        const display = (displayId ? displays.find((d) => d.id === displayId) : undefined) ??
          displays.find((d) => d.isPrimary) ??
          displays[0] ??
          DEFAULT_DISPLAY;
        const format = args.format === 'jpeg' ? 'jpeg' : 'png';
        const quality =
          typeof args.quality === 'number' && Number.isFinite(args.quality)
            ? Math.min(100, Math.max(10, Math.round(args.quality)))
            : 90;
        const shot = await this.adapter.captureScreen({ display, format, quality });
        const dataUrl = `data:${shot.mimeType};base64,${shot.base64}`;
        return {
          screenshotBase64: shot.base64,
          dataUrl,
          mimeType: shot.mimeType,
          width: shot.width,
          height: shot.height,
          scaleFactor: display.scaleFactor,
          displayId: display.id,
        };
      }

      case 'cua_ui_tree': {
        const maxDepth =
          typeof args.maxDepth === 'number' && Number.isFinite(args.maxDepth)
            ? Math.min(8, Math.max(1, Math.round(args.maxDepth)))
            : 4;
        const maxNodes =
          typeof args.maxNodes === 'number' && Number.isFinite(args.maxNodes)
            ? Math.min(500, Math.max(10, Math.round(args.maxNodes)))
            : 120;
        const tree = await this.adapter.getUiTree({ maxDepth, maxNodes });
        return tree;
      }

      case 'cua_mouse_move': {
        const { x, y } = await this.assertValidCoordinates(args.x, args.y);
        await this.adapter.mouseMove(x, y);
        return { x, y };
      }

      case 'cua_click': {
        const { x, y } = await this.assertValidCoordinates(args.x, args.y);
        const button =
          args.button === 'right' ? 'right' : args.button === 'middle' ? 'middle' : 'left';
        const clickCountRaw = Number(args.clickCount ?? 1);
        const clickCount: 1 | 2 | 3 = clickCountRaw >= 3 ? 3 : clickCountRaw === 2 ? 2 : 1;
        await this.adapter.mouseClick(x, y, button, clickCount);
        return { x, y, button, clickCount };
      }

      case 'cua_drag': {
        const from = await this.assertValidCoordinates(args.fromX, args.fromY);
        const to = await this.assertValidCoordinates(args.toX, args.toY);
        const button = args.button === 'right' ? 'right' : 'left';
        const durationMs =
          typeof args.durationMs === 'number' && Number.isFinite(args.durationMs)
            ? Math.min(5000, Math.max(0, Math.round(args.durationMs)))
            : 250;
        await this.adapter.mouseDrag(from.x, from.y, to.x, to.y, button, durationMs);
        return { fromX: from.x, fromY: from.y, toX: to.x, toY: to.y, button, durationMs };
      }

      case 'cua_scroll': {
        const { x, y } = await this.assertValidCoordinates(args.x ?? 0, args.y ?? 0);
        const deltaX = Number.isFinite(Number(args.deltaX)) ? Math.round(Number(args.deltaX)) : 0;
        const deltaY = Number.isFinite(Number(args.deltaY)) ? Math.round(Number(args.deltaY)) : -120;
        await this.adapter.mouseScroll(x, y, deltaX, deltaY);
        return { x, y, deltaX, deltaY };
      }

      case 'cua_type_text': {
        const text = typeof args.text === 'string' ? args.text : '';
        if (!text) {
          throw new Error('type_text requires non-empty text');
        }
        if (text.length > this.maxTextLength) {
          throw new Error(`Text length ${text.length} exceeds safety limit (${this.maxTextLength})`);
        }
        const delayMs =
          typeof args.delayMs === 'number' && Number.isFinite(args.delayMs)
            ? Math.min(200, Math.max(0, Math.round(args.delayMs)))
            : 0;
        const typeResult = await this.adapter.typeText(text, delayMs);
        return {
          typedLength: text.length,
          ...(typeResult?.method ? { method: typeResult.method } : {}),
        };
      }

      case 'cua_hotkey': {
        let keys: string[] = [];
        if (Array.isArray(args.keys)) {
          keys = args.keys.filter((k): k is string => typeof k === 'string' && k.trim().length > 0);
        } else if (typeof args.key === 'string' && args.key.trim()) {
          const mods = Array.isArray(args.modifiers)
            ? args.modifiers.filter((m): m is string => typeof m === 'string' && m.trim().length > 0)
            : [];
          keys = [...mods, args.key.trim()];
        }
        if (keys.length === 0) {
          throw new Error('hotkey requires non-empty keys');
        }
        const combo = normalizeHotkeyCombo(keys);
        if (BLOCKED_HOTKEY_COMBOS.has(combo) && args.allowDangerous !== true) {
          throw new Error(`Safety guard blocked dangerous hotkey: ${combo}`);
        }
        await this.adapter.hotkey(keys);
        return { keys };
      }

      case 'cua_clipboard_read': {
        const text = await this.adapter.clipboardRead();
        return { text };
      }

      case 'cua_clipboard_write': {
        const text = typeof args.text === 'string' ? args.text : '';
        if (text.length > this.maxTextLength * 10) {
          throw new Error('Clipboard text exceeds safety limit');
        }
        await this.adapter.clipboardWrite(text);
        return { length: text.length };
      }

      case 'cua_wait': {
        const durationMs = Math.min(30_000, Math.max(0, Math.round(Number(args.durationMs ?? 500))));
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
          }, durationMs);
          const onAbort = () => {
            clearTimeout(timer);
            reject(new Error('CUA wait aborted by emergency stop'));
          };
          signal.addEventListener('abort', onAbort, { once: true });
        });
        return { waitedMs: durationMs };
      }

      default:
        throw new Error(`Unsupported CUA action: ${action}`);
    }
  }
}

function summarizeAction(action: string, args: Record<string, unknown>): string {
  switch (action) {
    case 'cua_click':
      return `click (${String(args.x)}, ${String(args.y)}) ${String(args.button ?? 'left')}`;
    case 'cua_mouse_move':
      return `move (${String(args.x)}, ${String(args.y)})`;
    case 'cua_type_text':
      return `type ${String(typeof args.text === 'string' ? args.text.length : 0)} chars`;
    case 'cua_hotkey':
      return `hotkey ${Array.isArray(args.keys) ? args.keys.join('+') : String(args.key ?? '')}`;
    case 'cua_screenshot':
      return `screenshot ${String(args.displayId ?? 'primary')}`;
    default:
      return action;
  }
}

export function createNullSafeAdapter(platform: DesktopPlatform = 'darwin'): CuaPlatformAdapter {
  let clip = '';
  return {
    platform,
    getDisplays: () => [DEFAULT_DISPLAY],
    getPermissions: () => ({
      accessibility: 'granted',
      screenRecording: 'granted',
      canPrompt: false,
    }),
    openPermissionSettings: async () => false,
    captureScreen: async ({ display, format }) => ({
      base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      width: display?.width ?? 1440,
      height: display?.height ?? 900,
      mimeType: format === 'jpeg' ? 'image/jpeg' : 'image/png',
    }),
    getActiveWindow: async () => ({
      id: 'win-1',
      title: 'RokBot',
      appName: 'RokBot',
      bounds: { x: 0, y: 0, width: 1200, height: 800 },
      isFocused: true,
      isMinimized: false,
    }),
    listWindows: async () => [
      {
        id: 'win-1',
        title: 'RokBot',
        appName: 'RokBot',
        bounds: { x: 0, y: 0, width: 1200, height: 800 },
        isFocused: true,
        isMinimized: false,
      },
    ],
    focusWindow: async () => true,
    launchApp: async ({ appName }) => ({ launched: true, appName }),
    getUiTree: async () => ({ appName: 'RokBot', windowTitle: 'RokBot', nodes: [] }),
    mouseMove: async () => undefined,
    mouseClick: async () => undefined,
    mouseDrag: async () => undefined,
    mouseScroll: async () => undefined,
    typeText: async () => undefined,
    hotkey: async () => undefined,
    clipboardRead: async () => clip,
    clipboardWrite: async (text) => {
      clip = text;
    },
  };
}

export interface ElectronCuaDeps {
  platform: DesktopPlatform;
  screen: {
    getAllDisplays(): Array<{
      id: number;
      label?: string;
      bounds: { x: number; y: number; width: number; height: number };
      scaleFactor: number;
    }>;
    getPrimaryDisplay(): { id: number };
  };
  desktopCapturer?: {
    getSources(opts: {
      types: Array<'screen' | 'window'>;
      thumbnailSize?: { width: number; height: number };
    }): Promise<Array<{ id: string; display_id?: string; thumbnail: { isEmpty(): boolean; toPNG(): Buffer; toJPEG(q: number): Buffer; getSize(): { width: number; height: number } } }>>;
  };
  systemPreferences?: {
    getMediaAccessStatus?: (mediaType: 'screen' | 'microphone' | 'camera') => string;
    isTrustedAccessibilityClient?: (prompt: boolean) => boolean;
  };
  clipboard: {
    readText(): string | Promise<string>;
    writeText(text: string): void | Promise<void>;
  };
  shell: {
    openExternal(url: string): Promise<void>;
  };
  osExecRunner?: OsExecRunner;
  /** Delay before restoring the previous clipboard after a paste fallback. */
  clipboardPasteRestoreDelayMs?: number;
}

export function createElectronPlatformAdapter(deps: ElectronCuaDeps): CuaPlatformAdapter {
  const osInput = createOsInputDriver(deps.platform, deps.osExecRunner);

  const getDisplays = (): CuaDisplayDescriptor[] => {
    const primaryId = deps.screen.getPrimaryDisplay().id;
    return deps.screen.getAllDisplays().map((d, idx) => ({
      id: String(d.id || `display-${idx + 1}`),
      name: d.label || `Display ${idx + 1}`,
      width: Math.max(1, Math.round(d.bounds.width)),
      height: Math.max(1, Math.round(d.bounds.height)),
      scaleFactor: d.scaleFactor || 1,
      x: Math.round(d.bounds.x),
      y: Math.round(d.bounds.y),
      isPrimary: d.id === primaryId || idx === 0,
    }));
  };

  const getPermissions = (): CuaPermissionsDescriptor => {
    if (deps.platform === 'darwin' && deps.systemPreferences) {
      const srRaw = deps.systemPreferences.getMediaAccessStatus?.('screen') ?? 'not-determined';
      const screenRecording =
        srRaw === 'granted' || srRaw === 'denied' || srRaw === 'not-determined'
          ? srRaw
          : 'not-determined';
      const ax = deps.systemPreferences.isTrustedAccessibilityClient?.(false) ? 'granted' : 'denied';
      return {
        accessibility: ax,
        screenRecording,
        canPrompt: true,
      };
    }
    return {
      accessibility: 'granted',
      screenRecording: 'granted',
      canPrompt: false,
    };
  };

  return {
    platform: deps.platform,
    getDisplays,
    getPermissions,
    openPermissionSettings: async (kind) => {
      if (deps.platform === 'darwin') {
        const url =
          kind === 'screenRecording'
            ? 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'
            : 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility';
        await deps.shell.openExternal(url);
        return true;
      }
      return false;
    },
    captureScreen: async ({ display, format, quality }) => {
      const targetDisplay = display ?? getDisplays()[0] ?? DEFAULT_DISPLAY;
      // 1. Try Electron desktopCapturer
      if (deps.desktopCapturer) {
        try {
          const sources = await deps.desktopCapturer.getSources({
            types: ['screen'],
            thumbnailSize: {
              width: Math.round(targetDisplay.width * targetDisplay.scaleFactor),
              height: Math.round(targetDisplay.height * targetDisplay.scaleFactor),
            },
          });
          const match =
            sources.find((s) => s.display_id && String(s.display_id) === targetDisplay.id) ??
            sources[0];
          if (match && !match.thumbnail.isEmpty()) {
            const buf = format === 'jpeg' ? match.thumbnail.toJPEG(quality) : match.thumbnail.toPNG();
            const sz = match.thumbnail.getSize();
            return {
              base64: buf.toString('base64'),
              width: sz.width || targetDisplay.width,
              height: sz.height || targetDisplay.height,
              mimeType: format === 'jpeg' ? 'image/jpeg' : 'image/png',
            };
          }
        } catch {
          // fall through to OS capture command
        }
      }

      // 2. OS fallback capture
      const tmpFile = path.join(os.tmpdir(), `rokbot-cua-shot-${Date.now()}.${format === 'jpeg' ? 'jpg' : 'png'}`);
      try {
        if (deps.platform === 'darwin') {
          const rectArg =
            targetDisplay.width > 0 && targetDisplay.height > 0
              ? ['-R', `${targetDisplay.x},${targetDisplay.y},${targetDisplay.width},${targetDisplay.height}`]
              : [];
          await runExecFile('screencapture', ['-x', ...rectArg, '-t', format === 'jpeg' ? 'jpg' : 'png', tmpFile]);
        } else if (deps.platform === 'win32') {
          const fmtEnum = format === 'jpeg' ? 'Jpeg' : 'Png';
          const ps = `Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b = [System.Windows.Forms.SystemInformation]::VirtualScreen; $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height; $g = [System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($b.Left, $b.Top, 0, 0, $bmp.Size); $bmp.Save('${tmpFile.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::${fmtEnum})`;
          await runExecFile('powershell', ['-NoProfile', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')]);
        } else {
          try {
            await runExecFile('grim', [tmpFile]);
          } catch {
            await runExecFile('scrot', [tmpFile]);
          }
        }
        const buf = await fs.readFile(tmpFile);
        return {
          base64: buf.toString('base64'),
          width: targetDisplay.width,
          height: targetDisplay.height,
          mimeType: format === 'jpeg' ? 'image/jpeg' : 'image/png',
        };
      } finally {
        await fs.rm(tmpFile, { force: true }).catch(() => undefined);
      }
    },
    getActiveWindow: async () => {
      if (deps.platform === 'darwin') {
        const script =
          'tell application "System Events" to set p to first application process whose frontmost is true\n' +
          'set appName to name of p\n' +
          'set winTitle to ""\n' +
          'try\nset winTitle to name of front window of p\nend try\n' +
          'return appName & "\\t" & winTitle';
        const { stdout } = await runExecFile('osascript', ['-e', script]).catch(() => ({ stdout: '' }));
        const [appName = '', title = ''] = stdout.trim().split('\t');
        return {
          id: `win-${appName || 'front'}`,
          appName,
          title,
          bounds: { x: 0, y: 0, width: 1200, height: 800 },
          isFocused: true,
          isMinimized: false,
        };
      }
      if (deps.platform === 'win32') {
        const ps =
          '$p = Get-Process | Where-Object {$_.MainWindowTitle -ne ""} | Select-Object -First 1 Id,ProcessName,MainWindowTitle; if ($p) { "$($p.Id)|$($p.ProcessName)|$($p.MainWindowTitle)" }';
        const { stdout } = await runExecFile('powershell', ['-NoProfile', '-Command', ps]).catch(() => ({
          stdout: '',
        }));
        const [pidRaw, appName = '', title = ''] = stdout.trim().split('|');
        return {
          id: `win-${pidRaw || '1'}`,
          appName,
          title,
          pid: Number(pidRaw) || undefined,
          bounds: { x: 0, y: 0, width: 1200, height: 800 },
          isFocused: true,
          isMinimized: false,
        };
      }
      const { stdout } = await runExecFile('xdotool', ['getactivewindow', 'getwindowname']).catch(() => ({
        stdout: '',
      }));
      return {
        id: 'win-active',
        appName: 'X11',
        title: stdout.trim(),
        bounds: { x: 0, y: 0, width: 1200, height: 800 },
        isFocused: true,
        isMinimized: false,
      };
    },
    listWindows: async () => {
      if (deps.platform === 'darwin') {
        const script =
          'tell application "System Events"\n' +
          'set out to ""\n' +
          'repeat with p in (every application process whose visible is true)\n' +
          'set aname to name of p\n' +
          'set wtitle to ""\n' +
          'try\nset wtitle to name of front window of p\nend try\n' +
          'set out to out & aname & "\\t" & wtitle & "\\n"\n' +
          'end repeat\n' +
          'return out\n' +
          'end tell';
        const { stdout } = await runExecFile('osascript', ['-e', script]).catch(() => ({ stdout: '' }));
        return stdout
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line, i) => {
            const [appName = '', title = ''] = line.split('\t');
            return {
              id: `win-${i + 1}`,
              appName,
              title,
              bounds: { x: 0, y: 0, width: 1200, height: 800 },
              isFocused: i === 0,
              isMinimized: false,
            };
          });
      }
      if (deps.platform === 'win32') {
        const ps =
          'Get-Process | Where-Object {$_.MainWindowTitle -ne ""} | ForEach-Object { "$($_.Id)|$($_.ProcessName)|$($_.MainWindowTitle)" }';
        const { stdout } = await runExecFile('powershell', ['-NoProfile', '-Command', ps]).catch(() => ({
          stdout: '',
        }));
        return stdout
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line, i) => {
            const [pidRaw, appName = '', title = ''] = line.split('|');
            return {
              id: `win-${pidRaw || i}`,
              appName,
              title,
              pid: Number(pidRaw) || undefined,
              bounds: { x: 0, y: 0, width: 1200, height: 800 },
              isFocused: i === 0,
              isMinimized: false,
            };
          });
      }
      const { stdout } = await runExecFile('wmctrl', ['-l']).catch(() => ({ stdout: '' }));
      return stdout
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line, i) => {
          const parts = line.trim().split(/\s+/);
          return {
            id: parts[0] || `win-${i}`,
            appName: parts[2] || 'X11',
            title: parts.slice(3).join(' '),
            bounds: { x: 0, y: 0, width: 1200, height: 800 },
            isFocused: i === 0,
            isMinimized: false,
          };
        });
    },
    focusWindow: async ({ windowId, appName, title }) => {
      if (deps.platform === 'darwin') {
        const target = appName || title || '';
        if (!target) return false;
        await runExecFile('osascript', ['-e', `tell application ${JSON.stringify(target)} to activate`]);
        return true;
      }
      if (deps.platform === 'linux' && windowId) {
        await runExecFile('wmctrl', ['-i', '-a', windowId]);
        return true;
      }
      if (deps.platform === 'win32') {
        const needle = (title || appName || '').replace(/'/g, "''");
        if (!needle) return false;
        const ps = [
          `Add-Type -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd); [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);' -Name Win32Focus -Namespace RokBot;`,
          `$p = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and ($_.ProcessName -like "*${needle}*" -or $_.MainWindowTitle -like "*${needle}*") } | Select-Object -First 1;`,
          `if ($p) { [RokBot.Win32Focus]::ShowWindow($p.MainWindowHandle, 9) | Out-Null; [RokBot.Win32Focus]::SetForegroundWindow($p.MainWindowHandle) | Out-Null; 'OK' } else { 'MISS' }`,
        ].join(' ');
        await runExecFile('powershell', ['-NoProfile', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')]);
        return true;
      }
      return Boolean(windowId || appName || title);
    },
    launchApp: async ({ appName, path: appPath, args = [] }) => {
      if (deps.platform === 'darwin') {
        const target = appPath || appName || '';
        await runExecFile('open', ['-a', target, ...(args.length ? ['--args', ...args] : [])]);
        return { launched: true, appName: target };
      }
      if (deps.platform === 'win32') {
        const target = (appPath || appName || '').replace(/'/g, "''");
        const argList = args.map((a) => `'${String(a).replace(/'/g, "''")}'`).join(', ');
        const ps = argList
          ? `Start-Process -FilePath '${target}' -ArgumentList @(${argList})`
          : `Start-Process -FilePath '${target}'`;
        await runExecFile('powershell', ['-NoProfile', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')]);
        return { launched: true, appName: appPath || appName || '' };
      }
      const target = appPath || appName || '';
      return launchLinuxApp(target, args);
    },
    getUiTree: async ({ maxDepth, maxNodes }) => {
      if (deps.platform === 'darwin') {
        const script =
          `tell application "System Events"\n` +
          `set p to first application process whose frontmost is true\n` +
          `set aname to name of p\n` +
          `set wname to ""\n` +
          `try\nset wname to name of front window of p\nend try\n` +
          `set elems to every UI element of front window of p\n` +
          `set out to aname & "\\n" & wname & "\\n"\n` +
          `set cnt to 0\n` +
          `repeat with el in elems\n` +
          `if cnt >= ${maxNodes} then exit repeat\n` +
          `set r to ""\n` +
          `set t to ""\n` +
          `try\nset r to role of el\nend try\n` +
          `try\nset t to title of el\nend try\n` +
          `set out to out & r & "\\t" & t & "\\n"\n` +
          `set cnt to cnt + 1\n` +
          `end repeat\n` +
          `return out\n` +
          `end tell`;
        const { stdout } = await runExecFile('osascript', ['-e', script]).catch(() => ({ stdout: '' }));
        const lines = stdout.split(/\r?\n/);
        const appName = lines[0] ?? '';
        const windowTitle = lines[1] ?? '';
        const nodes: CuaUiNode[] = lines
          .slice(2)
          .filter(Boolean)
          .map((l) => {
            const [role = 'AXUnknown', title = ''] = l.split('\t');
            return { role, ...(title ? { title } : {}) };
          });
        return { appName, windowTitle, nodes, maxDepth };
      }
      return { appName: '', windowTitle: '', nodes: [] };
    },
    mouseMove: async (x, y) => {
      await osInput.execute({ type: 'mouseMove', x, y });
    },
    mouseClick: async (x, y, button, clickCount) => {
      await osInput.execute({ type: 'mouseClick', x, y, button, clickCount });
    },
    mouseDrag: async (fromX, fromY, toX, toY, button, durationMs) => {
      await osInput.execute({ type: 'mouseDrag', fromX, fromY, toX, toY, button, durationMs });
    },
    mouseScroll: async (x, y, deltaX, deltaY) => {
      await osInput.execute({ type: 'mouseScroll', x, y, deltaX, deltaY });
    },
    typeText: async (text, delayMs) => {
      // xdotool type only handles characters in the current keyboard mapping
      // and fails on multi-byte text (verified on KDE Wayland: Chinese input
      // errors with "Invalid multi-byte sequence"). On Linux, route any
      // non-ASCII text through clipboard + ctrl+v instead, which pastes
      // Unicode intact into regular GUI apps. Terminals that expect
      // ctrl+shift+v are a known boundary; no app detection is attempted.
      if (deps.platform !== 'linux' || !/[^\x00-\x7F]/.test(text)) {
        await osInput.execute({ type: 'typeText', text, delayMs });
        return deps.platform === 'linux' ? { method: 'xdotool' as const } : undefined;
      }
      let previous: string;
      try {
        previous = await deps.clipboard.readText();
      } catch (err) {
        throw new Error(
          `type_text clipboard paste fallback failed reading current clipboard: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      try {
        await deps.clipboard.writeText(text);
      } catch (err) {
        throw new Error(
          `type_text clipboard paste fallback failed writing clipboard: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      // Only a non-empty previous text can be restored faithfully: an empty
      // read may mean an empty clipboard or non-text content (e.g. an
      // image), and writing '' back would destroy the latter. In that case
      // the pasted text stays on the clipboard.
      const restorePrevious = async (): Promise<void> => {
        if (!previous) return;
        const restoreDelayMs = Math.min(
          2000,
          Math.max(0, Math.round(deps.clipboardPasteRestoreDelayMs ?? 200)),
        );
        if (restoreDelayMs > 0) {
          await new Promise<void>((resolve) => setTimeout(resolve, restoreDelayMs));
        }
        await deps.clipboard.writeText(previous);
      };
      try {
        await osInput.execute({ type: 'hotkey', keys: ['ctrl', 'v'] });
      } catch (err) {
        await restorePrevious().catch(() => undefined);
        throw new Error(
          `type_text clipboard paste fallback failed sending ctrl+v: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      try {
        await restorePrevious();
      } catch (err) {
        throw new Error(
          `type_text paste was sent but restoring the previous clipboard failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return { method: 'clipboard-paste' as const };
    },
    hotkey: async (keys) => {
      await osInput.execute({ type: 'hotkey', keys });
    },
    clipboardRead: async () => await deps.clipboard.readText(),
    clipboardWrite: async (text) => {
      await deps.clipboard.writeText(text);
    },
  };
}

export interface CuaHostRelayOptions {
  driver: CuaDriver;
  hostBridge: HostBridge;
  store: CredentialStore;
  machineId: string;
  label?: string;
  pollIntervalMs?: number;
  permissionStore?: LocalPermissionStore;
  pluginHost?: PluginHost;
  userDataDir?: string;
  enableLegacyBridge?: boolean;
  onUnauthorized?: (accountId: string) => void;
  getDesktopMeta?: () => {
    appVersion: string;
    updateChannel?: string;
    updateState?: string;
    updateProgress?: number;
    latestVersion?: string;
  };
  onRemoteUpdateCommand?: (cmd: Record<string, unknown>) => void;
}

export type DesktopLocalToolPermission = 'ask' | 'always' | 'never';

export interface HostLocalToolPermissionSettings {
  localToolPermission?: unknown;
  localToolPermissionByMachineId?: Record<string, unknown>;
}

function isValidLocalToolPermission(v: unknown): v is DesktopLocalToolPermission {
  return v === 'ask' || v === 'always' || v === 'never';
}

const FORBIDDEN_MACHINE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function resolveDesktopLocalToolPermission(
  settings: HostLocalToolPermissionSettings | null | undefined,
  candidateMachineIds: readonly (string | undefined | null)[],
): DesktopLocalToolPermission | null {
  if (!settings || typeof settings !== 'object') return null;
  const byMachine =
    settings.localToolPermissionByMachineId &&
    typeof settings.localToolPermissionByMachineId === 'object' &&
    !Array.isArray(settings.localToolPermissionByMachineId)
      ? settings.localToolPermissionByMachineId
      : undefined;
  if (byMachine) {
    for (const rawId of candidateMachineIds) {
      const id = typeof rawId === 'string' ? rawId.trim() : '';
      if (
        id &&
        !FORBIDDEN_MACHINE_KEYS.has(id) &&
        Object.prototype.hasOwnProperty.call(byMachine, id) &&
        isValidLocalToolPermission(byMachine[id])
      ) {
        return byMachine[id];
      }
    }
  }
  return isValidLocalToolPermission(settings.localToolPermission) ? settings.localToolPermission : null;
}

export function shouldSyncLocalToolPermissionFromSse(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return false;
  const obj = payload as {
    localToolPermission?: unknown;
    localToolPermissionByMachineId?: unknown;
    fields?: unknown;
  };
  if (obj.localToolPermission !== undefined || obj.localToolPermissionByMachineId !== undefined) {
    return true;
  }
  if (Array.isArray(obj.fields)) {
    return obj.fields.some(
      (f) => f === 'localToolPermission' || f === 'localToolPermissionByMachineId',
    );
  }
  return false;
}

export class CuaHostRelay {
  private readonly driver: CuaDriver;
  private readonly hostBridge: HostBridge;
  private readonly store: CredentialStore;
  private readonly machineId: string;
  private readonly label: string;
  private readonly basePollMs: number;
  private readonly permissionStore?: LocalPermissionStore;
  private readonly pluginHost?: PluginHost;
  private readonly userDataDir?: string;
  private readonly enableLegacyBridge: boolean;
  private readonly onUnauthorized?: (accountId: string) => void;
  private readonly getDesktopMeta?: CuaHostRelayOptions['getDesktopMeta'];
  private readonly onRemoteUpdateCommand?: CuaHostRelayOptions['onRemoteUpdateCommand'];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private registeredAccountId: string | null = null;
  private unsupportedAccountId: string | null = null;
  private legacyBridge: LegacyHostComputerBridge | null = null;
  private legacyAccountId: string | null = null;
  private syncedPermAccountId: string | null = null;
  private permSyncSeq = 0;
  private errorBackoffMs = 0;
  private lastHeartbeatAtMs = 0;
  private lastUpdatePollAtMs = 0;

  constructor(options: CuaHostRelayOptions) {
    this.driver = options.driver;
    this.hostBridge = options.hostBridge;
    this.store = options.store;
    this.machineId = options.machineId;
    this.label = options.label ?? os.hostname() ?? 'RokBot Desktop';
    this.basePollMs = Math.max(400, options.pollIntervalMs ?? 1200);
    this.permissionStore = options.permissionStore;
    this.pluginHost = options.pluginHost;
    this.userDataDir = options.userDataDir;
    this.enableLegacyBridge = options.enableLegacyBridge !== false;
    this.onUnauthorized = options.onUnauthorized;
    this.getDesktopMeta = options.getDesktopMeta;
    this.onRemoteUpdateCommand = options.onRemoteUpdateCommand;
  }

  getEffectiveMachineId(account?: { id?: string; deviceId?: string } | null): string {
    if (
      account?.deviceId &&
      account.id &&
      (this.legacyAccountId === account.id || this.unsupportedAccountId === account.id)
    ) {
      return computeLegacyMachineId(this.driver.getPlatform(), account.deviceId);
    }
    return this.machineId;
  }

  getCandidateMachineIds(account?: { id?: string; deviceId?: string } | null): string[] {
    const ids: string[] = [];
    const add = (id?: string | null) => {
      const trimmed = typeof id === 'string' ? id.trim() : '';
      if (trimmed && !ids.includes(trimmed)) ids.push(trimmed);
    };
    add(this.getEffectiveMachineId(account));
    add(this.machineId);
    if (account?.deviceId) {
      add(computeLegacyMachineId(this.driver.getPlatform(), account.deviceId));
    }
    return ids;
  }

  refreshLegacyCatalog(): void {
    if (this.legacyBridge) {
      void this.legacyBridge.refreshCatalog().catch(() => undefined);
    }
  }

  private stopLegacyBridge(): void {
    if (this.legacyBridge) {
      this.legacyBridge.stop();
      this.legacyBridge = null;
    }
    this.legacyAccountId = null;
  }

  markPermissionSyncedForAccount(accountId?: string | null): void {
    this.permSyncSeq += 1;
    if (accountId) {
      this.syncedPermAccountId = accountId;
    }
  }

  private syncPermissionFromHost(account: { id: string; deviceId?: string }): void {
    if (!this.permissionStore || this.syncedPermAccountId === account.id) return;
    this.syncedPermAccountId = account.id;
    const seq = ++this.permSyncSeq;
    const candidateIds = this.getCandidateMachineIds(account);
    void this.hostBridge
      .rpc<HostLocalToolPermissionSettings>('getHostSettings', {})
      .then(async (settings) => {
        if (this.permSyncSeq !== seq || this.syncedPermAccountId !== account.id || !this.permissionStore) return;
        const candidate = resolveDesktopLocalToolPermission(settings, candidateIds);
        if (!candidate) return;
        const prev = await this.permissionStore.getPermission();
        if (this.permSyncSeq !== seq || candidate === prev) return;
        await this.permissionStore.setPermission(candidate).catch(() => undefined);
        if ((prev === 'never') !== (candidate === 'never')) {
          void this.registerNow().catch(() => undefined);
          this.refreshLegacyCatalog();
        }
      })
      .catch(() => {
        if (this.permSyncSeq === seq && this.syncedPermAccountId === account.id) {
          this.syncedPermAccountId = null;
        }
      });
  }

  private ensureLegacyBridge(account: { id: string; deviceId?: string }): void {
    if (!this.enableLegacyBridge) return;
    if (this.legacyBridge && this.legacyAccountId === account.id) {
      void this.legacyBridge.refreshCatalog().catch(() => undefined);
      return;
    }
    this.stopLegacyBridge();
    this.legacyAccountId = account.id;
    const bridge = new LegacyHostComputerBridge({
      driver: this.driver,
      hostBridge: this.hostBridge,
      permissionStore: this.permissionStore,
      pluginHost: this.pluginHost,
      userDataDir: this.userDataDir,
      label: this.label,
      platform: this.driver.getPlatform(),
      onUnauthorized: this.onUnauthorized,
    });
    this.legacyBridge = bridge;
    bridge.start();
    this.syncPermissionFromHost(account);
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.scheduleNext(150);
  }

  reconnect(): void {
    this.stopLegacyBridge();
    this.registeredAccountId = null;
    this.unsupportedAccountId = null;
    this.syncedPermAccountId = null;
    this.errorBackoffMs = 0;
    this.lastHeartbeatAtMs = 0;
    if (!this.running) {
      this.start();
      return;
    }
    this.scheduleNext(10);
    void this.registerNow().catch(() => undefined);
  }

  stop(): void {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.syncedPermAccountId = null;
    this.stopLegacyBridge();
  }

  async registerNow(): Promise<void> {
    const account = await this.store.getActiveAccount();
    if (!account) {
      this.registeredAccountId = null;
      this.unsupportedAccountId = null;
      this.syncedPermAccountId = null;
      this.stopLegacyBridge();
      return;
    }
    const status = await this.driver.getStatus();
    const meta = this.getDesktopMeta?.();
    const permissionNever = this.permissionStore
      ? (await this.permissionStore.getPermission()) === 'never'
      : false;
    const cuaEnabled = !permissionNever && status.enabled;
    const res = await this.hostBridge.request({
      method: 'POST',
      path: '/local/computers/register',
      body: {
        id: this.machineId,
        machineId: this.machineId,
        label: this.label,
        hostname: os.hostname(),
        platform: status.platform,
        arch: process.arch,
        connected: true,
        cuaEnabled,
        cuaReady: cuaEnabled && !status.emergencyStopped,
        displays: status.displays,
        permissions: status.permissions,
        capabilities: status.capabilities,
        tools: [...CUA_TOOL_NAMES],
        ...(meta
          ? {
              appVersion: meta.appVersion,
              updateChannel: meta.updateChannel,
              updateState: meta.updateState,
              updateProgress: meta.updateProgress,
              latestVersion: meta.latestVersion,
            }
          : {}),
      },
    });
    if (res.status === 404 || res.status === 405 || res.status === 501) {
      // Legacy Host does not expose /local/computers/register; switch to Legacy SSE provider channels.
      this.unsupportedAccountId = account.id;
      this.registeredAccountId = null;
      this.ensureLegacyBridge(account);
      return;
    }
    if (res.status >= 200 && res.status < 300) {
      this.stopLegacyBridge();
      this.unsupportedAccountId = null;
      this.registeredAccountId = account.id;
      this.lastHeartbeatAtMs = Date.now();
      this.syncPermissionFromHost(account);
    }
  }

  async pollOnce(): Promise<number> {
    const account = await this.store.getActiveAccount();
    if (!account) {
      this.registeredAccountId = null;
      this.unsupportedAccountId = null;
      this.syncedPermAccountId = null;
      this.stopLegacyBridge();
      return 0;
    }
    if (this.unsupportedAccountId === account.id) {
      if (this.enableLegacyBridge && (!this.legacyBridge || this.legacyAccountId !== account.id)) {
        this.ensureLegacyBridge(account);
      }
      return 0;
    }
    if (this.registeredAccountId !== account.id) {
      await this.registerNow();
      if (this.unsupportedAccountId === account.id) return 0;
    } else if (Date.now() - this.lastHeartbeatAtMs > 45_000) {
      await this.registerNow().catch(() => undefined);
    }
    if (this.onRemoteUpdateCommand && Date.now() - this.lastUpdatePollAtMs > 8_000) {
      this.lastUpdatePollAtMs = Date.now();
      try {
        const upRes = await this.hostBridge.request({
          method: 'GET',
          path: `/local/updates/computers/${encodeURIComponent(this.machineId)}/pending`,
          responseType: 'json',
        });
        if (upRes.status >= 200 && upRes.status < 300) {
          const cmd = (upRes.body as { command?: Record<string, unknown> | null } | null)?.command;
          if (cmd && typeof cmd === 'object') {
            this.onRemoteUpdateCommand(cmd);
          }
        }
      } catch {
        // Ignore older hosts without remote desktop update endpoint
      }
    }
    if (!this.driver.isEnabled() || this.driver.isEmergencyStopped()) {
      return 0;
    }
    if (this.permissionStore && (await this.permissionStore.getPermission()) === 'never') {
      return 0;
    }

    const res = await this.hostBridge.request({
      method: 'GET',
      path: `/local/computers/${encodeURIComponent(this.machineId)}/cua/pending`,
      responseType: 'json',
    });
    if (res.status === 404 || res.status === 204) {
      return 0;
    }
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Pending CUA poll HTTP ${res.status}`);
    }

    const body = res.body as
      | { commands?: Array<Record<string, unknown>>; command?: Record<string, unknown> }
      | Array<Record<string, unknown>>
      | null;
    const queue: Array<Record<string, unknown>> = Array.isArray(body)
      ? body
      : Array.isArray(body?.commands)
        ? body.commands
        : body?.command
          ? [body.command]
          : [];

    for (const item of queue) {
      const commandId = String(item.requestId ?? item.commandId ?? item.id ?? '');
      const action = String(item.action ?? item.tool ?? item.command ?? '');
      const args =
        item.args && typeof item.args === 'object'
          ? (item.args as Record<string, unknown>)
          : item.input && typeof item.input === 'object'
            ? (item.input as Record<string, unknown>)
            : item;

      try {
        const output = await this.driver.executeCommand(action, args, { allowHostApprovalToken: true });
        await this.hostBridge.request({
          method: 'POST',
          path: `/local/computers/${encodeURIComponent(this.machineId)}/cua/result`,
          body: {
            requestId: commandId,
            commandId,
            ok: true,
            action: output.action,
            durationMs: output.durationMs,
            screenshotBase64: output.screenshotBase64,
            mimeType: output.mimeType,
            width: output.width,
            height: output.height,
            metadata: output,
            result: output,
          },
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await this.hostBridge
          .request({
            method: 'POST',
            path: `/local/computers/${encodeURIComponent(this.machineId)}/cua/result`,
            body: {
              requestId: commandId,
              commandId,
              ok: false,
              action,
              error: message,
            },
          })
          .catch(() => undefined);
      }
    }

    return queue.length;
  }

  private scheduleNext(delayMs: number): void {
    if (!this.running) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      void this.tick();
    }, delayMs);
  }

  private async tick(): Promise<void> {
    if (!this.running) return;
    try {
      await this.pollOnce();
      this.errorBackoffMs = 0;
      this.scheduleNext(this.basePollMs);
    } catch {
      this.errorBackoffMs =
        this.errorBackoffMs === 0 ? 3000 : Math.min(15_000, this.errorBackoffMs * 2);
      this.scheduleNext(this.errorBackoffMs);
    }
  }
}

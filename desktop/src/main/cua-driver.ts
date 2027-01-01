import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  CuaActionLogEntry,
  CuaActiveTaskSnapshot,
  CuaDisplayDescriptor,
  CuaDriverSnapshot,
  CuaPermissionsDescriptor,
  DesktopPlatform,
} from '../shared/desktop-bridge.js';
import { createOsInputDriver, resolveWindowsVkCode, type OsExecRunner } from './cua-os-drivers.js';
import type { CredentialStore } from './credential-store.js';
import type { HostBridge } from './host-bridge.js';
import { executeLocalCommand } from './local-exec.js';
import { MacOsCuaDaemonClient } from './macos-cua-daemon.js';
import {
  findTryCuaDriverBinary,
  isTryCuaToolBlocked,
  isTryCuaToolReadOnly,
  TryCuaDriverClient,
  type TryCuaCallResult,
} from './trycua-driver-client.js';
import { WindowsCuaWorkerClient } from './win-cua-worker.js';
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
  'cua-v2',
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
  'cua_observe',
  'cua_zoom',
  'cua_act',
  'cua_ax_press',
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
  'cua_batch',
  'cua_driver_call',
  'local_exec',
] as const;

const CUA_BATCH_ALLOWED_TOOLS = new Set([
  'cua_click',
  'cua_double_click',
  'cua_right_click',
  'cua_mouse_move',
  'cua_drag',
  'cua_scroll',
  'cua_type_text',
  'cua_hotkey',
  'cua_wait',
  'cua_focus_window',
  'cua_launch_app',
  'cua_ax_press',
]);

export function computeScreenByteDiffRatio(
  prevBase64: string,
  nextBase64: string,
  byteThreshold = 8,
  samples = 1024,
): number {
  if (!prevBase64 && !nextBase64) return 0;
  if (!prevBase64 || !nextBase64) return 1;
  if (prevBase64 === nextBase64) return 0;
  const prev = Buffer.from(prevBase64, 'base64');
  const next = Buffer.from(nextBase64, 'base64');
  if (prev.length === 0 && next.length === 0) return 0;
  if (prev.length === 0 || next.length === 0) return 1;
  const sizeDiff = Math.abs(prev.length - next.length) / Math.max(prev.length, next.length);
  if (sizeDiff > 0.015) return Math.min(1, sizeDiff + 0.05);
  const count = Math.max(16, Math.min(samples, prev.length, next.length));
  const stepP = prev.length / count;
  const stepN = next.length / count;
  let changed = 0;
  for (let i = 0; i < count; i++) {
    const a = prev[Math.min(prev.length - 1, Math.floor(i * stepP))] ?? 0;
    const b = next[Math.min(next.length - 1, Math.floor(i * stepN))] ?? 0;
    if (Math.abs(a - b) > byteThreshold) changed += 1;
  }
  return changed / count;
}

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
  engine?: string;
  capabilities?: string[];
  getDisplays(): Promise<CuaDisplayDescriptor[]> | CuaDisplayDescriptor[];
  getPermissions(): Promise<CuaPermissionsDescriptor> | CuaPermissionsDescriptor;
  openPermissionSettings(kind: 'screenRecording' | 'accessibility'): Promise<boolean>;
  captureScreen(opts: {
    display?: CuaDisplayDescriptor;
    format: 'png' | 'jpeg';
    quality: number;
    crop?: { x: number; y: number; width: number; height: number };
    targetWidth?: number;
  }): Promise<{ base64: string; width: number; height: number; mimeType: 'image/png' | 'image/jpeg'; cropBounds?: { x: number; y: number; width: number; height: number } }>;
  axPress?(opts: {
    pid?: number;
    role?: string;
    title?: string;
    x?: number;
    y?: number;
    elementToken?: string;
    windowId?: string;
  }): Promise<{ ok: boolean; pressed?: boolean; fallbackRequired?: boolean; detail?: string; role?: string; title?: string }>;
  callTryCuaDriver?(
    tool: string,
    args: Record<string, unknown>,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<TryCuaCallResult>;
  dispose?(): void;
  cropAndScale?(
    base64: string,
    mimeType: 'image/png' | 'image/jpeg',
    crop: { x: number; y: number; width: number; height: number },
    logicalSize: { width: number; height: number },
    opts?: { targetWidth?: number; format?: 'png' | 'jpeg'; quality?: number },
  ): Promise<{ base64: string; width: number; height: number; mimeType: 'image/png' | 'image/jpeg'; cropApplied: boolean }>;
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

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function parseImageDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.length >= 24 && buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    const chunkType = buf.subarray(12, 16).toString('ascii');
    if (chunkType === 'IHDR') {
      const width = buf.readUInt32BE(16);
      const height = buf.readUInt32BE(20);
      if (width > 0 && height > 0) return { width, height };
    }
    return null;
  }
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset < buf.length) {
      if (buf[offset] !== 0xff) break;
      while (offset < buf.length && buf[offset] === 0xff) offset += 1;
      if (offset >= buf.length) break;
      const marker = buf[offset++]!;
      if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0xd8) {
        continue;
      }
      if (marker === 0xd9 || marker === 0xda) break;
      if (offset + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(offset);
      if (segLen < 2 || offset + segLen > buf.length) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && segLen >= 7) {
        const height = buf.readUInt16BE(offset + 3);
        const width = buf.readUInt16BE(offset + 5);
        if (width > 0 && height > 0) return { width, height };
        return null;
      }
      offset += segLen;
    }
  }
  return null;
}

async function runExecFile(
  file: string,
  args: string[],
  timeoutMs = 8000,
  extraEnv?: NodeJS.ProcessEnv,
): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync(file, args, {
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    ...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {}),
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
    computer_displays: 'cua_displays',
    observe: 'cua_observe',
    cua_observe: 'cua_observe',
    computer_observe: 'cua_observe',
    zoom: 'cua_zoom',
    cua_zoom: 'cua_zoom',
    computer_zoom: 'cua_zoom',
    act: 'cua_act',
    cua_act: 'cua_act',
    computer_act: 'cua_act',
    ax_press: 'cua_ax_press',
    cua_ax_press: 'cua_ax_press',
    cua_driver_call: 'cua_driver_call',
    computer_driver: 'cua_driver_call',
    emergency_stop: 'cua_emergency_stop',
    cua_emergency_stop: 'cua_emergency_stop',
    reset_emergency_stop: 'cua_reset_emergency_stop',
    cua_reset_emergency_stop: 'cua_reset_emergency_stop',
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
    computer_permissions: 'cua_permissions',
    ui_tree: 'cua_ui_tree',
    cua_ui_tree: 'cua_ui_tree',
    move: 'cua_mouse_move',
    mouse_move: 'cua_mouse_move',
    cua_mouse_move: 'cua_mouse_move',
    click: 'cua_click',
    cua_click: 'cua_click',
    double_click: 'cua_double_click',
    right_click: 'cua_right_click',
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
    batch: 'cua_batch',
    cua_batch: 'cua_batch',
    computer_batch: 'cua_batch',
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

async function assertAndConsumeHostApprovalToken(params: {
  permissionStore: LocalPermissionStore;
  inMemorySet: Set<string>;
  approvalId: string;
  tool: string;
}): Promise<void> {
  const freshInMemory = rememberConsumedApproval(params.inMemorySet, params.approvalId);
  const freshPersisted = freshInMemory
    ? await params.permissionStore.consumeHostApprovalToken(params.approvalId)
    : false;
  if (!freshPersisted) {
    throw new LocalToolDeniedError(
      'LOCAL_TOOL_DENIED',
      'Approval token already used.',
      params.tool,
      'ask',
    );
  }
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
  private taskSeq = 0;
  private updatedAtMs = Date.now();
  private readonly activeTasks = new Map<string, CuaActiveTaskSnapshot>();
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
    this.activeTasks.clear();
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

  dispose(): void {
    this.activeTasks.clear();
    this.abortInFlight();
    this.adapter.dispose?.();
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

  private getOrderedActiveTasks(): CuaActiveTaskSnapshot[] {
    return [...this.activeTasks.values()].sort((a, b) => a.startedAtMs - b.startedAtMs);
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
    const ordered = this.getOrderedActiveTasks();
    return {
      pluginId: CUA_PLUGIN_ID,
      enabled: this.enabled,
      available: true,
      running: !this.emergencyStopped && this.runningCount > 0,
      emergencyStopped: this.emergencyStopped,
      platform: this.platform,
      machineId: this.machineId,
      version: this.version,
      mode: 'native',
      engine:
        this.adapter.engine ??
        (this.platform === 'darwin'
          ? 'electron-cgevent'
          : this.platform === 'win32'
            ? 'win32-sendinput'
            : 'x11-xdotool'),
      capabilities: [...new Set([...CUA_CAPABILITIES, ...(this.adapter.capabilities ?? [])])],
      permissions,
      displays,
      actionLogCount: this.logs.length,
      updatedAtMs: this.updatedAtMs,
      ...(ordered.length > 0
        ? {
            activeTask: { ...ordered[0]! },
            activeTasks: ordered.map((t) => ({ ...t })),
          }
        : {}),
    };
  }

  private emitStatusSnapshot(): void {
    this.updatedAtMs = Date.now();
    if (!this.onStatusChange) return;
    void this.getStatus()
      .then((snap) => this.onStatusChange?.(snap))
      .catch(() => undefined);
  }

  private setActiveTaskEntry(taskId: string, next: CuaActiveTaskSnapshot | undefined): void {
    if (next) {
      this.activeTasks.set(taskId, next);
    } else {
      this.activeTasks.delete(taskId);
    }
    this.emitStatusSnapshot();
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
      capabilities: [...new Set([...CUA_CAPABILITIES, ...(this.adapter.capabilities ?? [])])],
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
    execOpts?: {
      skipPermissionCheck?: boolean;
      allowHostApprovalToken?: boolean;
      agentId?: string;
      conversationAgentId?: string;
      silent?: boolean;
    },
  ): Promise<Record<string, unknown>> {
    const action = normalizeActionName(toolOrAction);
    const startedAt = Date.now();

    // Control commands always bypass emergencyStopped/enabled locks.
    if (action === 'cua_emergency_stop') {
      const reason = typeof rawArgs.reason === 'string' && rawArgs.reason.trim() ? rawArgs.reason.trim() : 'remote-stop';
      await this.emergencyStop(reason);
      return { ok: true, action, emergencyStopped: true, durationMs: Date.now() - startedAt };
    }
    if (action === 'cua_reset_emergency_stop') {
      await this.resetEmergencyStop();
      return { ok: true, action, emergencyStopped: false, durationMs: Date.now() - startedAt };
    }

    // Read-only status/permission queries are allowed even when emergencyStopped is true.
    const isReadOnlyMeta = action === 'cua_permissions' || action === 'cua_displays';
    let isDriverCallMutating = false;
    if (action === 'cua_driver_call') {
      const subTool = typeof rawArgs.tool === 'string' ? rawArgs.tool.trim() : '';
      if (!subTool) {
        throw new Error('cua_driver_call requires a non-empty "tool" name');
      }
      if (isTryCuaToolBlocked(subTool)) {
        throw new Error(`cua-driver tool "${subTool}" is blocked by RokBot safety policy`);
      }
      const subArgs =
        rawArgs.args && typeof rawArgs.args === 'object' && !Array.isArray(rawArgs.args)
          ? (rawArgs.args as Record<string, unknown>)
          : {};
      isDriverCallMutating = !isTryCuaToolReadOnly(subTool, subArgs);
    }
    if (!this.enabled && !isReadOnlyMeta) {
      throw new Error('CUA driver is disabled');
    }
    if (this.emergencyStopped && !isReadOnlyMeta) {
      throw new Error('CUA driver halted by emergency stop');
    }

    if (this.permissionStore && !execOpts?.skipPermissionCheck) {
      const isMutating =
        action === 'cua_driver_call' ? isDriverCallMutating : MUTATING_CUA_ACTIONS.has(action);
      const approvalId = typeof rawArgs.approvalId === 'string' ? rawArgs.approvalId : undefined;
      const mode = await this.permissionStore.getPermission();
      if (
        execOpts?.allowHostApprovalToken &&
        mode === 'ask' &&
        isMutating &&
        !isReadOnlyMeta &&
        isHostApprovalToken(approvalId)
      ) {
        await assertAndConsumeHostApprovalToken({
          permissionStore: this.permissionStore,
          inMemorySet: this.consumedHostApprovals,
          approvalId,
          tool: action,
        });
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
    const isSilent = execOpts?.silent === true;
    const isMetaRead = action === 'cua_displays' || action === 'cua_permissions';
    const trackTask = !isMetaRead && !isSilent;
    const agentId =
      typeof execOpts?.agentId === 'string' && execOpts.agentId.trim()
        ? execOpts.agentId.trim()
        : undefined;
    const conversationAgentId =
      typeof execOpts?.conversationAgentId === 'string' && execOpts.conversationAgentId.trim()
        ? execOpts.conversationAgentId.trim()
        : undefined;
    const taskId = trackTask ? `task-${++this.taskSeq}` : undefined;
    const taskCtx =
      trackTask && taskId
        ? { taskId, startedAtMs: startedAt, agentId, conversationAgentId }
        : undefined;

    if (!isSilent) {
      this.activeAbortControllers.add(controller);
    }
    if (trackTask && taskId) {
      this.runningCount += 1;
      this.setActiveTaskEntry(taskId, {
        action,
        summary:
          typeof rawArgs.stepSummary === 'string' && rawArgs.stepSummary.trim()
            ? rawArgs.stepSummary.trim().slice(0, 120)
            : summarizeAction(action, rawArgs),
        startedAtMs: startedAt,
        ...(agentId ? { agentId } : {}),
        ...(conversationAgentId ? { conversationAgentId } : {}),
      });
    }

    try {
      const result = await this.dispatchAction(action, rawArgs, controller.signal, taskCtx);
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
      if (!isSilent) {
        this.activeAbortControllers.delete(controller);
      }
      if (trackTask && taskId) {
        this.runningCount = Math.max(0, this.runningCount - 1);
        this.setActiveTaskEntry(taskId, undefined);
      }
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

  private async resolveCoordinates(
    x: unknown,
    y: unknown,
    coordinateSpace?: unknown,
    displayId?: string,
  ): Promise<{ x: number; y: number }> {
    const rawX = Number(x);
    const rawY = Number(y);
    if (!Number.isFinite(rawX) || !Number.isFinite(rawY)) {
      throw new Error(`Invalid pointer coordinates: (${String(x)}, ${String(y)})`);
    }
    const displays = await this.getDisplays();
    if (coordinateSpace === 'normalized') {
      const disp =
        (displayId ? displays.find((d) => d.id === displayId) : undefined) ??
        displays.find((d) => d.isPrimary) ??
        displays[0] ??
        DEFAULT_DISPLAY;
      const cx = Math.max(0, Math.min(999, rawX));
      const cy = Math.max(0, Math.min(999, rawY));
      return {
        x: Math.round(disp.x + (cx / 999) * Math.max(1, disp.width - 1)),
        y: Math.round(disp.y + (cy / 999) * Math.max(1, disp.height - 1)),
      };
    }
    const insideAny = displays.some(
      (d) =>
        rawX >= d.x - 16 &&
        rawY >= d.y - 16 &&
        rawX <= d.x + d.width + 16 &&
        rawY <= d.y + d.height + 16,
    );
    if (!insideAny) {
      throw new Error(`Pointer coordinates (${rawX}, ${rawY}) fall outside available display bounds`);
    }
    return { x: Math.round(rawX), y: Math.round(rawY) };
  }

  private async assertValidCoordinates(x: unknown, y: unknown): Promise<{ x: number; y: number }> {
    return await this.resolveCoordinates(x, y);
  }

  private async dispatchAction(
    action: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    taskCtx?: {
      taskId: string;
      startedAtMs: number;
      agentId?: string;
      conversationAgentId?: string;
    },
  ): Promise<Record<string, unknown>> {
    if (signal.aborted) {
      throw new Error('CUA action aborted');
    }

    switch (action) {
      case 'cua_displays': {
        const displays = await this.getDisplays();
        return { displays };
      }

      case 'cua_observe': {
        const displays = await this.getDisplays();
        const displayId = typeof args.displayId === 'string' ? args.displayId : undefined;
        const display =
          (displayId ? displays.find((d) => d.id === displayId) : undefined) ??
          displays.find((d) => d.isPrimary) ??
          displays[0] ??
          DEFAULT_DISPLAY;
        const format = args.format === 'png' ? 'png' : 'jpeg';
        const quality = Math.min(100, Math.max(10, Math.round(Number(args.quality ?? 80))));
        const shot = await this.adapter.captureScreen({ display, format, quality });
        const activeWindow = await this.adapter.getActiveWindow().catch(() => null);
        let uiTree: unknown;
        if (args.includeUiTree === true) {
          const maxDepth = Math.min(8, Math.max(1, Math.round(Number(args.maxDepth ?? 6))));
          const maxNodes = Math.min(500, Math.max(10, Math.round(Number(args.maxNodes ?? 120))));
          uiTree = await this.adapter.getUiTree({ maxDepth, maxNodes }).catch(() => ({ appName: '', windowTitle: '', nodes: [] }));
        }
        return {
          screenshotBase64: shot.base64,
          mimeType: shot.mimeType,
          width: shot.width,
          height: shot.height,
          logicalWidth: display.width,
          logicalHeight: display.height,
          scaleFactor: display.scaleFactor,
          displayId: display.id,
          displays,
          activeWindow,
          coordinateSpaces: ['logical', 'normalized (0-999)'],
          ...(uiTree !== undefined ? { uiTree } : {}),
        };
      }

      case 'cua_zoom': {
        const displays = await this.getDisplays();
        const displayId = typeof args.displayId === 'string' ? args.displayId : undefined;
        const display =
          (displayId ? displays.find((d) => d.id === displayId) : undefined) ??
          displays.find((d) => d.isPrimary) ??
          displays[0] ??
          DEFAULT_DISPLAY;
        const format = args.format === 'png' ? 'png' : 'jpeg';
        const quality = Math.min(100, Math.max(10, Math.round(Number(args.quality ?? 85))));
        const rawX = Number(args.x);
        const rawY = Number(args.y);
        const rawW = Number(args.width);
        const rawH = Number(args.height);
        if (!Number.isFinite(rawX) || !Number.isFinite(rawY) || !Number.isFinite(rawW) || !Number.isFinite(rawH) || rawW <= 0 || rawH <= 0) {
          throw new Error('cua_zoom requires positive width/height and finite x/y');
        }
        let cropX: number;
        let cropY: number;
        let cropW: number;
        let cropH: number;
        if (args.coordinateSpace === 'normalized') {
          cropX = Math.round((Math.max(0, Math.min(999, rawX)) / 999) * display.width);
          cropY = Math.round((Math.max(0, Math.min(999, rawY)) / 999) * display.height);
          cropW = Math.max(1, Math.round((Math.max(1, Math.min(1000, rawW)) / 999) * display.width));
          cropH = Math.max(1, Math.round((Math.max(1, Math.min(1000, rawH)) / 999) * display.height));
        } else {
          cropX = Math.round(rawX - display.x);
          cropY = Math.round(rawY - display.y);
          cropW = Math.round(rawW);
          cropH = Math.round(rawH);
        }
        cropX = Math.max(0, Math.min(display.width - 1, cropX));
        cropY = Math.max(0, Math.min(display.height - 1, cropY));
        cropW = Math.max(1, Math.min(display.width - cropX, cropW));
        cropH = Math.max(1, Math.min(display.height - cropY, cropH));
        const targetWidth =
          typeof args.targetWidth === 'number' && Number.isFinite(args.targetWidth)
            ? Math.min(2560, Math.max(64, Math.round(args.targetWidth)))
            : Math.min(2048, Math.max(cropW, 1024));
        const crop = { x: cropX, y: cropY, width: cropW, height: cropH };
        const shot = await this.adapter.captureScreen({ display, format: 'png', quality: 100, crop, targetWidth });
        let outBase64 = shot.base64;
        let outMime = shot.mimeType;
        let outW = shot.width;
        let outH = shot.height;
        let cropApplied = Boolean(shot.cropBounds);
        if (!cropApplied && this.adapter.cropAndScale) {
          const cropped = await this.adapter.cropAndScale(
            shot.base64,
            shot.mimeType,
            crop,
            { width: display.width, height: display.height },
            { targetWidth, format, quality },
          );
          outBase64 = cropped.base64;
          outMime = cropped.mimeType;
          outW = cropped.width;
          outH = cropped.height;
          cropApplied = cropped.cropApplied;
        }
        return {
          screenshotBase64: outBase64,
          mimeType: outMime,
          width: outW,
          height: outH,
          logicalWidth: display.width,
          logicalHeight: display.height,
          fullWidth: display.width,
          fullHeight: display.height,
          cropBounds: { x: display.x + cropX, y: display.y + cropY, width: cropW, height: cropH },
          cropApplied,
          coordinateSpace: 'logical',
          displayId: display.id,
        };
      }

      case 'cua_ax_press': {
        const res = this.adapter.axPress
          ? await this.adapter.axPress({
              pid: typeof args.pid === 'number' ? args.pid : undefined,
              role: typeof args.role === 'string' ? args.role : undefined,
              title: typeof args.title === 'string' ? args.title : undefined,
              x: typeof args.x === 'number' ? args.x : undefined,
              y: typeof args.y === 'number' ? args.y : undefined,
              elementToken:
                typeof args.elementToken === 'string'
                  ? args.elementToken
                  : typeof args.element_token === 'string'
                    ? args.element_token
                    : undefined,
              windowId:
                typeof args.windowId === 'string'
                  ? args.windowId
                  : typeof args.window_id === 'string' || typeof args.window_id === 'number'
                    ? String(args.window_id)
                    : undefined,
            })
          : { ok: false, fallbackRequired: true, detail: 'AXPress unavailable' };
        if (res.ok) return { ...res, method: 'ax-press' };
        if (args.fallbackToClick !== false && typeof args.x === 'number' && typeof args.y === 'number') {
          const pt = await this.resolveCoordinates(args.x, args.y, args.coordinateSpace, typeof args.displayId === 'string' ? args.displayId : undefined);
          await this.adapter.mouseClick(pt.x, pt.y, 'left', 1);
          return { ok: true, pressed: false, method: 'click-fallback', x: pt.x, y: pt.y, detail: res.detail };
        }
        return { ok: false, fallbackRequired: res.fallbackRequired !== false, detail: res.detail };
      }

      case 'cua_driver_call': {
        const subTool = typeof args.tool === 'string' ? args.tool.trim() : '';
        if (!subTool) {
          throw new Error('cua_driver_call requires a non-empty "tool" name');
        }
        if (isTryCuaToolBlocked(subTool)) {
          throw new Error(`cua-driver tool "${subTool}" is blocked by RokBot safety policy`);
        }
        if (!this.adapter.callTryCuaDriver) {
          throw new Error('cua-driver (trycua/cua) is not installed on this desktop. Use computer_observe/computer_act instead.');
        }
        const subArgs =
          args.args && typeof args.args === 'object' && !Array.isArray(args.args)
            ? (args.args as Record<string, unknown>)
            : {};
        const timeoutMs =
          typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs)
            ? Math.min(120_000, Math.max(1_000, Math.round(args.timeoutMs)))
            : undefined;
        const res = await this.adapter.callTryCuaDriver(subTool, subArgs, { timeoutMs, signal });
        return {
          ok: res.ok,
          engine: 'trycua-driver',
          tool: subTool,
          ...(res.text !== undefined ? { text: res.text } : {}),
          ...(res.structured ? { structured: res.structured } : {}),
          ...(res.screenshotBase64
            ? {
                screenshotBase64: res.screenshotBase64,
                mimeType: res.mimeType ?? 'image/png',
                ...(res.width !== undefined ? { width: res.width } : {}),
                ...(res.height !== undefined ? { height: res.height } : {}),
                ...(res.logicalWidth !== undefined ? { logicalWidth: res.logicalWidth } : {}),
                ...(res.logicalHeight !== undefined ? { logicalHeight: res.logicalHeight } : {}),
              }
            : {}),
          ...(res.isError ? { isError: true, error: res.error ?? res.text ?? 'cua-driver error' } : {}),
        };
      }

      case 'cua_double_click': {
        const pt = await this.resolveCoordinates(args.x, args.y, args.coordinateSpace, typeof args.displayId === 'string' ? args.displayId : undefined);
        await this.adapter.mouseClick(pt.x, pt.y, 'left', 2);
        return { x: pt.x, y: pt.y, button: 'left', clickCount: 2 };
      }

      case 'cua_right_click': {
        const pt = await this.resolveCoordinates(args.x, args.y, args.coordinateSpace, typeof args.displayId === 'string' ? args.displayId : undefined);
        await this.adapter.mouseClick(pt.x, pt.y, 'right', 1);
        return { x: pt.x, y: pt.y, button: 'right', clickCount: 1 };
      }

      case 'cua_act': {
        const rawActions = Array.isArray(args.actions)
          ? (args.actions as Record<string, unknown>[])
          : args.action
            ? [args]
            : [];
        if (rawActions.length === 0) {
          throw new Error('cua_act requires either actions[] or a single action field');
        }
        if (rawActions.length > 20) {
          throw new Error('cua_act supports at most 20 actions per call');
        }
        const displays = await this.getDisplays();
        const displayId = typeof args.displayId === 'string' ? args.displayId : undefined;
        const display =
          (displayId ? displays.find((d) => d.id === displayId) : undefined) ??
          displays.find((d) => d.isPrimary) ??
          displays[0] ??
          DEFAULT_DISPLAY;
        const captureAfter = args.captureAfter !== false;
        const finalFormat = args.format === 'png' ? 'png' : 'jpeg';
        const finalQuality = Math.min(100, Math.max(10, Math.round(Number(args.quality ?? 80))));
        const settleMs =
          typeof args.settleMs === 'number' && Number.isFinite(args.settleMs)
            ? Math.min(3000, Math.max(0, Math.round(args.settleMs)))
            : 150;
        const stepResults: Array<{
          index: number;
          action: string;
          intent?: string;
          ok: boolean;
          result?: Record<string, unknown>;
          error?: string;
          changed?: boolean;
        }> = [];
        let stoppedReason: 'completed' | 'no_visible_change' | 'step_error' | 'aborted' = 'completed';
        let stoppedAtStep: number | undefined;
        let lastStepSlept = false;
        let lastStepAction = '';

        for (let i = 0; i < rawActions.length; i++) {
          if (signal.aborted) {
            stoppedReason = 'aborted';
            stoppedAtStep = i;
            break;
          }
          const step = rawActions[i]!;
          const stepAction = normalizeActionName(String(step.action ?? step.tool ?? ''));
          if (!CUA_BATCH_ALLOWED_TOOLS.has(stepAction)) {
            stepResults.push({
              index: i,
              action: stepAction,
              ok: false,
              error: `Tool not allowed in computer_act: ${stepAction}`,
            });
            stoppedReason = 'step_error';
            stoppedAtStep = i;
            break;
          }
          lastStepAction = stepAction;
          lastStepSlept = false;
          const intent =
            typeof step.intent === 'string' && step.intent.trim()
              ? step.intent.trim()
              : typeof args.stepSummary === 'string' && args.stepSummary.trim()
                ? args.stepSummary.trim()
                : `${stepAction} (${i + 1}/${rawActions.length})`;
          if (taskCtx) {
            this.setActiveTaskEntry(taskCtx.taskId, {
              action: 'cua_act',
              summary: intent,
              startedAtMs: taskCtx.startedAtMs,
              stepIndex: i + 1,
              totalSteps: rawActions.length,
              ...(taskCtx.agentId ? { agentId: taskCtx.agentId } : {}),
              ...(taskCtx.conversationAgentId ? { conversationAgentId: taskCtx.conversationAgentId } : {}),
            });
          }
          const stepArgs: Record<string, unknown> = {
            ...step,
            coordinateSpace: step.coordinateSpace ?? args.coordinateSpace,
            displayId: step.displayId ?? displayId,
          };
          const expectChange = step.expectChange === true;
          const delayMs =
            typeof step.delayMs === 'number' && Number.isFinite(step.delayMs)
              ? Math.min(5000, Math.max(0, Math.round(step.delayMs)))
              : expectChange
                ? 150
                : 0;
          let beforeShot: string | null = null;
          if (expectChange) {
            beforeShot = await this.adapter
              .captureScreen({ display, format: 'jpeg', quality: 50 })
              .then((s) => s.base64)
              .catch(() => null);
          }
          try {
            const out = await this.dispatchAction(stepAction, stepArgs, signal);
            if (delayMs > 0 && !signal.aborted) {
              await new Promise<void>((resolve) => {
                const t = setTimeout(resolve, delayMs);
                t.unref?.();
              });
              lastStepSlept = true;
            }
            let changed: boolean | undefined;
            if (expectChange && beforeShot) {
              const afterShot = await this.adapter
                .captureScreen({ display, format: 'jpeg', quality: 50 })
                .then((s) => s.base64)
                .catch(() => null);
              if (afterShot) {
                changed = computeScreenByteDiffRatio(beforeShot, afterShot) > 0.005;
              }
            }
            stepResults.push({
              index: i,
              action: stepAction,
              intent,
              ok: out.ok !== false,
              result: out,
              ...(changed !== undefined ? { changed } : {}),
            });
            if (expectChange && changed === false) {
              stoppedReason = 'no_visible_change';
              stoppedAtStep = i;
              break;
            }
          } catch (err) {
            stepResults.push({
              index: i,
              action: stepAction,
              intent,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
            stoppedReason = 'step_error';
            stoppedAtStep = i;
            break;
          }
        }

        if (
          captureAfter &&
          stoppedReason === 'completed' &&
          settleMs > 0 &&
          !lastStepSlept &&
          lastStepAction !== 'cua_wait' &&
          !signal.aborted
        ) {
          await new Promise<void>((resolve) => {
            const onAbort = () => {
              clearTimeout(t);
              resolve();
            };
            const t = setTimeout(() => {
              signal.removeEventListener('abort', onAbort);
              resolve();
            }, settleMs);
            t.unref?.();
            signal.addEventListener('abort', onAbort, { once: true });
          });
        }

        const finalShot = captureAfter
          ? await this.adapter.captureScreen({ display, format: finalFormat, quality: finalQuality }).catch(() => null)
          : null;
        return {
          ok: stoppedReason === 'completed' || stoppedReason === 'no_visible_change',
          executedSteps: stepResults.length,
          totalSteps: rawActions.length,
          stoppedReason,
          ...(stoppedAtStep !== undefined ? { stoppedAtStep } : {}),
          stepResults,
          ...(finalShot
            ? {
                screenshotBase64: finalShot.base64,
                mimeType: finalShot.mimeType,
                width: finalShot.width,
                height: finalShot.height,
                logicalWidth: display.width,
                logicalHeight: display.height,
                scaleFactor: display.scaleFactor,
                displayId: display.id,
              }
            : {}),
        };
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
          { userDataDir: this.userDataDir, signal },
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
        const { x, y } = await this.resolveCoordinates(
          args.x,
          args.y,
          args.coordinateSpace,
          typeof args.displayId === 'string' ? args.displayId : undefined,
        );
        await this.adapter.mouseMove(x, y);
        return { x, y };
      }

      case 'cua_click': {
        const { x, y } = await this.resolveCoordinates(
          args.x,
          args.y,
          args.coordinateSpace,
          typeof args.displayId === 'string' ? args.displayId : undefined,
        );
        const button =
          args.button === 'right' ? 'right' : args.button === 'middle' ? 'middle' : 'left';
        const clickCountRaw = Number(args.clickCount ?? 1);
        const clickCount: 1 | 2 | 3 = clickCountRaw >= 3 ? 3 : clickCountRaw === 2 ? 2 : 1;
        await this.adapter.mouseClick(x, y, button, clickCount);
        return { x, y, button, clickCount };
      }

      case 'cua_drag': {
        const dispId = typeof args.displayId === 'string' ? args.displayId : undefined;
        const from = await this.resolveCoordinates(args.fromX, args.fromY, args.coordinateSpace, dispId);
        const to = await this.resolveCoordinates(args.toX, args.toY, args.coordinateSpace, dispId);
        const button = args.button === 'right' ? 'right' : 'left';
        const durationMs =
          typeof args.durationMs === 'number' && Number.isFinite(args.durationMs)
            ? Math.min(5000, Math.max(0, Math.round(args.durationMs)))
            : 250;
        await this.adapter.mouseDrag(from.x, from.y, to.x, to.y, button, durationMs);
        return { fromX: from.x, fromY: from.y, toX: to.x, toY: to.y, button, durationMs };
      }

      case 'cua_scroll': {
        const dispId = typeof args.displayId === 'string' ? args.displayId : undefined;
        let scrollX = args.x;
        let scrollY = args.y;
        if (scrollX === undefined || scrollY === undefined) {
          if (args.coordinateSpace === 'normalized') {
            if (scrollX === undefined) scrollX = 500;
            if (scrollY === undefined) scrollY = 500;
          } else {
            const displays = await this.getDisplays();
            const disp =
              (dispId ? displays.find((d) => d.id === dispId) : undefined) ??
              displays.find((d) => d.isPrimary) ??
              displays[0] ??
              DEFAULT_DISPLAY;
            if (scrollX === undefined) scrollX = Math.round(disp.x + disp.width / 2);
            if (scrollY === undefined) scrollY = Math.round(disp.y + disp.height / 2);
          }
        }
        const { x, y } = await this.resolveCoordinates(
          scrollX,
          scrollY,
          args.coordinateSpace,
          dispId,
        );
        const dir = typeof args.direction === 'string' ? args.direction.trim().toLowerCase() : '';
        let deltaX: number;
        let deltaY: number;
        if (dir === 'down' || dir === 'up' || dir === 'left' || dir === 'right') {
          const amountRaw = Number(args.amount ?? 3);
          const amount = Number.isFinite(amountRaw) ? Math.max(1, Math.min(30, amountRaw)) : 3;
          const px = Math.round(amount * 120);
          deltaX = dir === 'right' ? -px : dir === 'left' ? px : 0;
          deltaY = dir === 'down' ? -px : dir === 'up' ? px : 0;
        } else {
          deltaX = Number.isFinite(Number(args.deltaX)) ? Math.round(Number(args.deltaX)) : 0;
          deltaY = Number.isFinite(Number(args.deltaY)) ? Math.round(Number(args.deltaY)) : -240;
        }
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

      case 'cua_batch': {
        const rawSteps = args.steps;
        if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
          throw new Error('cua_batch requires a non-empty steps array');
        }
        if (rawSteps.length > 20) {
          throw new Error('cua_batch supports at most 20 steps per call');
        }
        const displays = await this.getDisplays();
        const displayId = typeof args.displayId === 'string' ? args.displayId : undefined;
        const display =
          (displayId ? displays.find((d) => d.id === displayId) : undefined) ??
          displays.find((d) => d.isPrimary) ??
          displays[0] ??
          DEFAULT_DISPLAY;
        const finalFormat = args.format === 'png' ? 'png' : 'jpeg';
        const finalQuality =
          typeof args.quality === 'number' && Number.isFinite(args.quality)
            ? Math.min(100, Math.max(10, Math.round(args.quality)))
            : 80;
        const batchSummary =
          typeof args.stepSummary === 'string' && args.stepSummary.trim()
            ? args.stepSummary.trim().slice(0, 120)
            : `batch (${rawSteps.length} steps)`;

        const stepResults: Array<{
          index: number;
          tool: string;
          ok: boolean;
          result?: Record<string, unknown>;
          error?: string;
          diffRatio?: number;
        }> = [];
        let stoppedReason: 'completed' | 'no_visible_change' | 'step_error' | 'aborted' = 'completed';
        let stoppedAtStep: number | undefined;
        let lastPreviewDataUrl: string | undefined;

        for (let i = 0; i < rawSteps.length; i++) {
          if (signal.aborted || this.emergencyStopped) {
            stoppedReason = 'aborted';
            stoppedAtStep = i;
            break;
          }
          const rawStep = rawSteps[i] as Record<string, unknown> | null;
          if (!rawStep || typeof rawStep !== 'object') {
            stepResults.push({ index: i, tool: 'invalid', ok: false, error: 'Step must be an object' });
            stoppedReason = 'step_error';
            stoppedAtStep = i;
            break;
          }
          const stepTool = normalizeActionName(String(rawStep.tool ?? ''));
          if (!CUA_BATCH_ALLOWED_TOOLS.has(stepTool)) {
            stepResults.push({
              index: i,
              tool: stepTool,
              ok: false,
              error: `Tool not allowed in cua_batch: ${stepTool}`,
            });
            stoppedReason = 'step_error';
            stoppedAtStep = i;
            break;
          }
          const stepArgs =
            rawStep.args && typeof rawStep.args === 'object' && !Array.isArray(rawStep.args)
              ? (rawStep.args as Record<string, unknown>)
              : {};
          const expectChange = rawStep.expectChange === true || rawStep.expect_change === true;
          const delayMs =
            typeof rawStep.delayMs === 'number' && Number.isFinite(rawStep.delayMs)
              ? Math.min(5000, Math.max(0, Math.round(rawStep.delayMs)))
              : 0;

          if (taskCtx) {
            this.setActiveTaskEntry(taskCtx.taskId, {
              action: 'cua_batch',
              summary: `${batchSummary} · ${i + 1}/${rawSteps.length} ${summarizeAction(stepTool, stepArgs)}`,
              startedAtMs: taskCtx.startedAtMs,
              stepIndex: i + 1,
              totalSteps: rawSteps.length,
              ...(lastPreviewDataUrl ? { previewDataUrl: lastPreviewDataUrl } : {}),
              ...(taskCtx.agentId ? { agentId: taskCtx.agentId } : {}),
              ...(taskCtx.conversationAgentId ? { conversationAgentId: taskCtx.conversationAgentId } : {}),
            });
          }

          let beforeBase64: string | undefined;
          if (expectChange) {
            const beforeShot = await this.adapter.captureScreen({ display, format: 'jpeg', quality: 65 });
            beforeBase64 = beforeShot.base64;
            lastPreviewDataUrl = `data:${beforeShot.mimeType};base64,${beforeShot.base64}`;
          }

          try {
            const res = await this.dispatchAction(stepTool, stepArgs, signal);
            if (delayMs > 0 && !signal.aborted) {
              await this.dispatchAction('cua_wait', { durationMs: delayMs }, signal);
            }
            let diffRatio: number | undefined;
            if (expectChange && beforeBase64 !== undefined) {
              const afterShot = await this.adapter.captureScreen({ display, format: 'jpeg', quality: 65 });
              lastPreviewDataUrl = `data:${afterShot.mimeType};base64,${afterShot.base64}`;
              diffRatio = computeScreenByteDiffRatio(beforeBase64, afterShot.base64);
              if (diffRatio <= 0.005) {
                stepResults.push({ index: i, tool: stepTool, ok: true, result: res, diffRatio });
                stoppedReason = 'no_visible_change';
                stoppedAtStep = i;
                break;
              }
            }
            stepResults.push({
              index: i,
              tool: stepTool,
              ok: true,
              result: res,
              ...(diffRatio !== undefined ? { diffRatio } : {}),
            });
          } catch (stepErr) {
            stepResults.push({
              index: i,
              tool: stepTool,
              ok: false,
              error: stepErr instanceof Error ? stepErr.message : String(stepErr),
            });
            stoppedReason = signal.aborted || this.emergencyStopped ? 'aborted' : 'step_error';
            stoppedAtStep = i;
            break;
          }
        }

        const finalShot = await this.adapter
          .captureScreen({ display, format: finalFormat, quality: finalQuality })
          .catch(() => null);
        const finalDataUrl = finalShot ? `data:${finalShot.mimeType};base64,${finalShot.base64}` : undefined;
        if (finalDataUrl && taskCtx) {
          this.setActiveTaskEntry(taskCtx.taskId, {
            action: 'cua_batch',
            summary: batchSummary,
            startedAtMs: taskCtx.startedAtMs,
            stepIndex: stepResults.length,
            totalSteps: rawSteps.length,
            previewDataUrl: finalDataUrl,
            ...(taskCtx.agentId ? { agentId: taskCtx.agentId } : {}),
            ...(taskCtx.conversationAgentId ? { conversationAgentId: taskCtx.conversationAgentId } : {}),
          });
        }
        return {
          ok: stoppedReason === 'completed',
          executedSteps: stepResults.length,
          totalSteps: rawSteps.length,
          stoppedReason,
          ...(stoppedAtStep !== undefined ? { stoppedAtStep } : {}),
          stepResults,
          ...(finalShot
            ? {
                screenshotBase64: finalShot.base64,
                mimeType: finalShot.mimeType,
                width: finalShot.width,
                height: finalShot.height,
                scaleFactor: display.scaleFactor,
                displayId: display.id,
              }
            : {}),
        };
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
    case 'cua_batch':
      return `batch ${String(Array.isArray(args.steps) ? args.steps.length : 0)} steps`;
    case 'cua_driver_call': {
      const subTool = typeof args.tool === 'string' ? args.tool.trim() : '';
      const subArgs =
        args.args && typeof args.args === 'object' && !Array.isArray(args.args)
          ? (args.args as Record<string, unknown>)
          : undefined;
      if (subTool === 'run_steps' && Array.isArray(subArgs?.steps)) {
        return `cua-driver: run_steps (${subArgs.steps.length} steps)`;
      }
      return subTool ? `cua-driver: ${subTool}` : 'cua-driver';
    }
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
  execFileRunner?: (
    file: string,
    args: string[],
    timeoutMs?: number,
    extraEnv?: NodeJS.ProcessEnv,
  ) => Promise<{ stdout: string; stderr: string }>;
  /** Delay before restoring the previous clipboard after a paste fallback. */
  clipboardPasteRestoreDelayMs?: number;
  /** Explicit trycua/cua `cua-driver` binary path override. */
  tryCuaDriverBin?: string | null;
  /** Explicit `TryCuaDriverClient` instance (used for testing / DI). */
  tryCuaClient?: TryCuaDriverClient | null;
}

function findBundledTryCuaDriverCandidates(): string[] {
  const exe = process.platform === 'win32' ? 'cua-driver.exe' : 'cua-driver';
  const resPath = typeof process.resourcesPath === 'string' ? process.resourcesPath : '';
  return [
    resPath ? path.join(resPath, 'app.asar.unpacked', 'assets', 'bin', exe) : '',
    resPath ? path.join(resPath, 'assets', 'bin', exe) : '',
    path.join(process.cwd(), 'assets', 'bin', exe),
    path.join(process.cwd(), 'desktop', 'assets', 'bin', exe),
  ].filter(Boolean);
}

function findBundledMacOsCuaHelper(): string | null {
  if (process.platform !== 'darwin') return null;
  const resPath = typeof process.resourcesPath === 'string' ? process.resourcesPath : '';
  const candidates = [
    process.env.ROKBOT_MACOS_CUA_HELPER || '',
    resPath ? path.join(resPath, 'app.asar.unpacked', 'assets', 'bin', 'rokbot-cua-helper') : '',
    resPath ? path.join(resPath, 'assets', 'bin', 'rokbot-cua-helper') : '',
    path.join(process.cwd(), 'assets', 'bin', 'rokbot-cua-helper'),
    path.join(process.cwd(), 'desktop', 'assets', 'bin', 'rokbot-cua-helper'),
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      if (fsSync.existsSync(c)) return c;
    } catch {
      // ignore
    }
  }
  return null;
}

export function createElectronPlatformAdapter(deps: ElectronCuaDeps): CuaPlatformAdapter {
  const osInput = createOsInputDriver(deps.platform, deps.osExecRunner);
  const execPlatformFile = deps.execFileRunner ?? runExecFile;
  const macHelper = deps.platform === 'darwin' && !deps.osExecRunner ? findBundledMacOsCuaHelper() : null;
  const macDaemon = macHelper ? new MacOsCuaDaemonClient(macHelper) : null;
  const winWorker = deps.platform === 'win32' && !deps.osExecRunner ? new WindowsCuaWorkerClient('powershell') : null;
  const tryCuaClient: TryCuaDriverClient | null = (() => {
    if (deps.tryCuaClient !== undefined) return deps.tryCuaClient;
    if (deps.tryCuaDriverBin) return new TryCuaDriverClient(deps.tryCuaDriverBin);
    if (deps.tryCuaDriverBin === null) return null;
    if (deps.osExecRunner) return null;
    const bin = findTryCuaDriverBinary(findBundledTryCuaDriverCandidates());
    return bin ? new TryCuaDriverClient(bin) : null;
  })();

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

  const getPermissions = async (): Promise<CuaPermissionsDescriptor> => {
    const base: CuaPermissionsDescriptor =
      deps.platform === 'darwin' && deps.systemPreferences
        ? (() => {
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
          })()
        : {
            accessibility: 'granted',
            screenRecording: 'granted',
            canPrompt: false,
          };

    if (tryCuaClient && deps.platform === 'darwin') {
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
        // ignore and return Electron base status
      }
    }
    return base;
  };

  return {
    platform: deps.platform,
    engine: tryCuaClient
      ? 'trycua-driver'
      : macHelper
        ? 'screen-capture-kit'
        : deps.platform === 'darwin'
          ? 'electron-cgevent'
          : deps.platform === 'win32'
            ? 'win32-sendinput'
            : 'x11-xdotool',
    ...(tryCuaClient ? { capabilities: ['trycua-driver', 'background-cua'] } : {}),
    getDisplays,
    getPermissions,
    ...(tryCuaClient
      ? {
          callTryCuaDriver: (tool, args, opts) => tryCuaClient.callTool(tool, args, opts),
          dispose: () => {
            tryCuaClient.dispose();
            macDaemon?.dispose();
            winWorker?.dispose();
          },
        }
      : macDaemon || winWorker
        ? {
            dispose: () => {
              macDaemon?.dispose();
              winWorker?.dispose();
            },
          }
        : {}),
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
    captureScreen: async ({ display, format, quality, crop, targetWidth }) => {
      const targetDisplay = display ?? getDisplays()[0] ?? DEFAULT_DISPLAY;
      // 0. On macOS, prefer persistent ScreenCaptureKit daemon (supports window, cursor, max-edge & crop natively).
      if (macDaemon) {
        const parsed = await callMacDaemon(
          'screenshot',
          {
            format,
            quality,
            'display-id': targetDisplay.id || undefined,
            crop: crop
              ? `${Math.round(crop.x)},${Math.round(crop.y)},${Math.round(crop.width)},${Math.round(crop.height)}`
              : undefined,
            'target-width': typeof targetWidth === 'number' && targetWidth > 0 ? Math.round(targetWidth) : undefined,
            'max-edge': !crop && !targetWidth ? 1440 : undefined,
          },
          10_000,
        );
        if (parsed && typeof parsed.base64 === 'string' && parsed.base64.length > 0) {
          return {
            base64: parsed.base64,
            width: Number(parsed.width ?? targetDisplay.width),
            height: Number(parsed.height ?? targetDisplay.height),
            mimeType: parsed.mimeType === 'image/jpeg' ? 'image/jpeg' : 'image/png',
            ...(parsed.cropBounds ? { cropBounds: parsed.cropBounds as { x: number; y: number; width: number; height: number } } : {}),
          };
        }
      }
      // 1. Try Electron desktopCapturer (capped to 1440px long edge for fast encoding & vision tokens)
      if (deps.desktopCapturer) {
        try {
          const baseW = Math.max(1, Math.round(targetDisplay.width));
          const baseH = Math.max(1, Math.round(targetDisplay.height));
          const cap = Math.max(baseW, baseH) > 1440 ? 1440 / Math.max(baseW, baseH) : 1;
          const sources = await deps.desktopCapturer.getSources({
            types: ['screen'],
            thumbnailSize: {
              width: Math.max(1, Math.round(baseW * cap)),
              height: Math.max(1, Math.round(baseH * cap)),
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
      const allDisplays = getDisplays();
      const hasDisplayBounds =
        (Boolean(display) || allDisplays.length > 0) &&
        targetDisplay.width > 0 &&
        targetDisplay.height > 0 &&
        Number.isFinite(targetDisplay.x) &&
        Number.isFinite(targetDisplay.y);
      const needsLinuxDisplayCrop =
        hasDisplayBounds && (allDisplays.length > 1 || targetDisplay.x !== 0 || targetDisplay.y !== 0);

      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-cua-'));
      await fs.chmod(tmpDir, 0o700).catch(() => undefined);
      const tmpFile = path.join(tmpDir, `shot.${format === 'jpeg' ? 'jpg' : 'png'}`);
      try {
        if (deps.platform === 'darwin') {
          const rectArg =
            targetDisplay.width > 0 && targetDisplay.height > 0
              ? ['-R', `${targetDisplay.x},${targetDisplay.y},${targetDisplay.width},${targetDisplay.height}`]
              : [];
          await execPlatformFile('screencapture', ['-x', ...rectArg, '-t', format === 'jpeg' ? 'jpg' : 'png', tmpFile]);
        } else if (deps.platform === 'win32') {
          const fmtEnum = format === 'jpeg' ? 'Jpeg' : 'Png';
          const ps =
            `Add-Type -AssemblyName System.Windows.Forms,System.Drawing; ` +
            `$w = 0; $h = 0; $x = 0; $y = 0; ` +
            `[void][int]::TryParse($env:ROKBOT_SHOT_W, [ref]$w); ` +
            `[void][int]::TryParse($env:ROKBOT_SHOT_H, [ref]$h); ` +
            `[void][int]::TryParse($env:ROKBOT_SHOT_X, [ref]$x); ` +
            `[void][int]::TryParse($env:ROKBOT_SHOT_Y, [ref]$y); ` +
            `if ($w -gt 0 -and $h -gt 0) { ` +
            `$bmp = New-Object System.Drawing.Bitmap $w, $h; ` +
            `$g = [System.Drawing.Graphics]::FromImage($bmp); ` +
            `$g.CopyFromScreen($x, $y, 0, 0, $bmp.Size) ` +
            `} else { ` +
            `$b = [System.Windows.Forms.SystemInformation]::VirtualScreen; ` +
            `$bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height; ` +
            `$g = [System.Drawing.Graphics]::FromImage($bmp); ` +
            `$g.CopyFromScreen($b.Left, $b.Top, 0, 0, $bmp.Size) ` +
            `}; ` +
            `$bmp.Save($env:ROKBOT_SHOT_PATH, [System.Drawing.Imaging.ImageFormat]::${fmtEnum})`;
          await execPlatformFile(
            'powershell',
            ['-NoProfile', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')],
            8000,
            {
              ROKBOT_SHOT_PATH: tmpFile,
              ...(hasDisplayBounds
                ? {
                    ROKBOT_SHOT_X: String(Math.round(targetDisplay.x)),
                    ROKBOT_SHOT_Y: String(Math.round(targetDisplay.y)),
                    ROKBOT_SHOT_W: String(Math.max(1, Math.round(targetDisplay.width))),
                    ROKBOT_SHOT_H: String(Math.max(1, Math.round(targetDisplay.height))),
                  }
                : {}),
            },
          );
        } else {
          const rx = Math.round(targetDisplay.x);
          const ry = Math.round(targetDisplay.y);
          const rw = Math.max(1, Math.round(targetDisplay.width));
          const rh = Math.max(1, Math.round(targetDisplay.height));
          try {
            const grimArgs = needsLinuxDisplayCrop
              ? ['-g', `${rx},${ry} ${rw}x${rh}`, tmpFile]
              : [tmpFile];
            await execPlatformFile('grim', grimArgs);
          } catch {
            if (needsLinuxDisplayCrop) {
              try {
                await execPlatformFile('scrot', ['-a', `${rx},${ry},${rw},${rh}`, tmpFile]);
              } catch {
                await execPlatformFile('scrot', [tmpFile]);
              }
            } else {
              await execPlatformFile('scrot', [tmpFile]);
            }
          }
        }
        let buf: Buffer = await fs.readFile(tmpFile);
        let dims = parseImageDimensions(buf);
        if (
          deps.platform === 'linux' &&
          needsLinuxDisplayCrop &&
          dims &&
          allDisplays.length > 1 &&
          (dims.width > targetDisplay.width + 16 || dims.height > targetDisplay.height + 16)
        ) {
          try {
            const { nativeImage } = await import('electron');
            const img = nativeImage.createFromBuffer(buf);
            if (!img.isEmpty()) {
              const sz = img.getSize();
              const minX = Math.min(...allDisplays.map((d) => d.x));
              const minY = Math.min(...allDisplays.map((d) => d.y));
              const maxX = Math.max(...allDisplays.map((d) => d.x + d.width));
              const maxY = Math.max(...allDisplays.map((d) => d.y + d.height));
              const virtW = Math.max(1, maxX - minX);
              const virtH = Math.max(1, maxY - minY);
              const scaleX = sz.width / virtW;
              const scaleY = sz.height / virtH;
              const cx = Math.max(0, Math.min(sz.width - 1, Math.round((targetDisplay.x - minX) * scaleX)));
              const cy = Math.max(0, Math.min(sz.height - 1, Math.round((targetDisplay.y - minY) * scaleY)));
              const cw = Math.max(1, Math.min(sz.width - cx, Math.round(targetDisplay.width * scaleX)));
              const ch = Math.max(1, Math.min(sz.height - cy, Math.round(targetDisplay.height * scaleY)));
              const cropped = img.crop({ x: cx, y: cy, width: cw, height: ch });
              buf = format === 'jpeg' ? cropped.toJPEG(quality) : cropped.toPNG();
              const croppedSz = cropped.getSize();
              dims = {
                width: croppedSz.width || cw,
                height: croppedSz.height || ch,
              };
            }
          } catch {
            // Outside Electron runtime: keep actual parsed dimensions so width/height match buf
          }
        }
        return {
          base64: buf.toString('base64'),
          width: dims?.width ?? targetDisplay.width,
          height: dims?.height ?? targetDisplay.height,
          mimeType: format === 'jpeg' ? 'image/jpeg' : 'image/png',
        };
      } finally {
        await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
      }
    },
    getActiveWindow: async () => {
      if (deps.platform === 'darwin') {
        if (macDaemon) {
          const dResp = await callMacDaemon('active-window', {}, 4000);
          if (dResp && 'window' in dResp) {
            return (dResp.window ?? null) as CuaWindowDescriptor | null;
          }
        }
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
        if (winWorker) {
          try {
            const wResp = await winWorker.call({ cmd: 'activeWindow' }, 4000);
            if (wResp.ok === true && 'window' in wResp) {
              return (wResp.window ?? null) as CuaWindowDescriptor | null;
            }
          } catch {
            // fallback below
          }
        }
        const ps =
          '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false); $OutputEncoding = [Console]::OutputEncoding; $p = Get-Process | Where-Object {$_.MainWindowTitle -ne ""} | Select-Object -First 1 Id,ProcessName,MainWindowTitle; if ($p) { "$($p.Id)|$($p.ProcessName)|$($p.MainWindowTitle)" }';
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
                appName: String(w.app_name ?? w.appName ?? ''),
                title: String(w.title ?? ''),
                ...(typeof w.pid === 'number' ? { pid: w.pid } : {}),
                bounds: {
                  x: typeof b.x === 'number' ? b.x : 0,
                  y: typeof b.y === 'number' ? b.y : 0,
                  width: typeof b.width === 'number' ? b.width : 1200,
                  height: typeof b.height === 'number' ? b.height : 800,
                },
                isFocused: Boolean(onScreen && (w.z_index === 0 || w.focused === true)),
                isMinimized: !onScreen,
              };
            });
          }
        } catch {
          // fallback below
        }
      }
      if (deps.platform === 'darwin') {
        if (macDaemon) {
          const dResp = await callMacDaemon('list-windows', {}, 4000);
          if (dResp && Array.isArray(dResp.windows)) {
            return dResp.windows as CuaWindowDescriptor[];
          }
        }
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
        if (winWorker) {
          try {
            const wResp = await winWorker.call({ cmd: 'listWindows' }, 5000);
            if (wResp.ok === true && Array.isArray(wResp.windows)) {
              return wResp.windows as CuaWindowDescriptor[];
            }
          } catch {
            // fallback below
          }
        }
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
      if (tryCuaClient) {
        try {
          let targetPid: number | undefined;
          let targetWinId: number | undefined =
            windowId && /^\d+$/.test(windowId) ? Number(windowId) : undefined;
          if (!targetWinId && (appName || title || windowId)) {
            const listRes = await tryCuaClient.callTool('list_windows', appName ? { app: appName } : {}, {
              timeoutMs: 4000,
            });
            const rawWins = listRes.ok && Array.isArray(listRes.structured?.windows)
              ? (listRes.structured.windows as Array<Record<string, unknown>>)
              : [];
            const needleTitle = title?.toLowerCase() ?? '';
            const needleApp = appName?.toLowerCase() ?? '';
            const matched = rawWins.find((w) => {
              if (windowId && String(w.window_id ?? '') === windowId) return true;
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
      if (deps.platform === 'darwin') {
        if (macDaemon) {
          const dResp = await callMacDaemon(
            'focus-window',
            { 'window-id': windowId, 'app-name': appName, title },
            4000,
          );
          if (dResp && dResp.focused === true) return true;
        }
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
        const needle = title || appName || '';
        if (!needle) return false;
        const ps = [
          `Add-Type -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd); [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);' -Name Win32Focus -Namespace RokBot;`,
          `$needle = '*' + [Management.Automation.WildcardPattern]::Escape($env:ROKBOT_FOCUS_NEEDLE) + '*';`,
          `$p = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and ($_.ProcessName -like $needle -or $_.MainWindowTitle -like $needle) } | Select-Object -First 1;`,
          `if ($p) { [RokBot.Win32Focus]::ShowWindow($p.MainWindowHandle, 9) | Out-Null; [RokBot.Win32Focus]::SetForegroundWindow($p.MainWindowHandle) | Out-Null; 'OK' } else { 'MISS' }`,
        ].join(' ');
        await execPlatformFile(
          'powershell',
          ['-NoProfile', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')],
          8000,
          { ROKBOT_FOCUS_NEEDLE: needle },
        );
        return true;
      }
      return Boolean(windowId || appName || title);
    },
    launchApp: async ({ appName, path: appPath, args = [] }) => {
      if (tryCuaClient) {
        try {
          const target = appPath || appName || '';
          const res = await tryCuaClient.callTool(
            'launch_app',
            {
              name: target,
              ...(args.length > 0 ? { additional_arguments: args } : {}),
            },
            { timeoutMs: 8000 },
          );
          if (res.ok) {
            const pid = typeof res.structured?.pid === 'number' ? res.structured.pid : undefined;
            return { launched: true, appName: target, ...(pid !== undefined ? { pid } : {}) };
          }
        } catch {
          // fallback below
        }
      }
      if (deps.platform === 'darwin') {
        const target = appPath || appName || '';
        await runExecFile('open', ['-a', target, ...(args.length ? ['--args', ...args] : [])]);
        return { launched: true, appName: target };
      }
      if (deps.platform === 'win32') {
        const target = appPath || appName || '';
        const specJson = JSON.stringify({ target, args: args.map((a) => String(a)) });
        const ps = [
          '$spec = $env:ROKBOT_LAUNCH_SPEC | ConvertFrom-Json;',
          'if (@($spec.args).Count -gt 0) {',
          '  Start-Process -FilePath $spec.target -ArgumentList ([string[]]@($spec.args))',
          '} else {',
          '  Start-Process -FilePath $spec.target',
          '}',
        ].join(' ');
        await execPlatformFile(
          'powershell',
          ['-NoProfile', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')],
          8000,
          { ROKBOT_LAUNCH_SPEC: specJson },
        );
        return { launched: true, appName: target };
      }
      const target = appPath || appName || '';
      return launchLinuxApp(target, args);
    },
    axPress:
      macDaemon || tryCuaClient
        ? async ({ pid, role, title, x, y, elementToken, windowId }) => {
            if (elementToken && tryCuaClient) {
              try {
                const res = await tryCuaClient.callTool(
                  'click',
                  {
                    element_token: elementToken,
                    delivery_mode: 'background',
                    ...(typeof pid === 'number' ? { pid: Math.round(pid) } : {}),
                    ...(windowId && /^\d+$/.test(windowId) ? { window_id: Number(windowId) } : {}),
                  },
                  { timeoutMs: 6_000 },
                );
                if (res.ok) {
                  return {
                    ok: true,
                    pressed: true,
                    detail: res.text,
                  };
                }
                return {
                  ok: false,
                  fallbackRequired: true,
                  detail: res.error ?? res.text ?? 'cua-driver background element click failed',
                };
              } catch (err) {
                return {
                  ok: false,
                  fallbackRequired: true,
                  detail: err instanceof Error ? err.message : String(err),
                };
              }
            }
            if (!macDaemon) {
              return { ok: false, fallbackRequired: true, detail: 'AXPress unavailable without elementToken' };
            }
            try {
              const parsed = await macDaemon.call(
                'ax-press',
                {
                  pid: typeof pid === 'number' ? Math.round(pid) : undefined,
                  role: typeof role === 'string' && role.trim() ? role.trim() : undefined,
                  title: typeof title === 'string' && title.trim() ? title.trim() : undefined,
                  x: typeof x === 'number' ? Math.round(x) : undefined,
                  y: typeof y === 'number' ? Math.round(y) : undefined,
                },
                6_000,
              );
              return {
                ok: Boolean(parsed?.ok),
                pressed: typeof parsed?.pressed === 'boolean' ? parsed.pressed : undefined,
                fallbackRequired: typeof parsed?.fallbackRequired === 'boolean' ? parsed.fallbackRequired : undefined,
                detail: typeof parsed?.reason === 'string' ? parsed.reason : undefined,
                role: typeof parsed?.role === 'string' ? parsed.role : undefined,
                title: typeof parsed?.title === 'string' ? parsed.title : undefined,
              };
            } catch (err) {
              return { ok: false, fallbackRequired: true, detail: err instanceof Error ? err.message : String(err) };
            }
          }
        : undefined,
    cropAndScale: async (base64, mimeType, crop, logicalSize, opts) => {
      try {
        const { nativeImage } = await import('electron');
        const img = nativeImage.createFromBuffer(Buffer.from(base64, 'base64'));
        if (!img.isEmpty()) {
          const sz = img.getSize();
          const scaleX = sz.width / Math.max(1, logicalSize.width);
          const scaleY = sz.height / Math.max(1, logicalSize.height);
          const cx = Math.max(0, Math.min(sz.width - 1, Math.round(crop.x * scaleX)));
          const cy = Math.max(0, Math.min(sz.height - 1, Math.round(crop.y * scaleY)));
          const cw = Math.max(1, Math.min(sz.width - cx, Math.round(crop.width * scaleX)));
          const ch = Math.max(1, Math.min(sz.height - cy, Math.round(crop.height * scaleY)));
          let cropped = img.crop({ x: cx, y: cy, width: cw, height: ch });
          const targetW = Math.min(2560, Math.max(64, Math.round(opts?.targetWidth ?? Math.max(cw, 1024))));
          const targetH = Math.max(1, Math.round((ch / Math.max(1, cw)) * targetW));
          cropped = cropped.resize({ width: targetW, height: targetH, quality: 'best' });
          const outFmt = opts?.format === 'jpeg' ? 'jpeg' : 'png';
          const outBuf = outFmt === 'jpeg' ? cropped.toJPEG(opts?.quality ?? 90) : cropped.toPNG();
          const outSz = cropped.getSize();
          return {
            base64: outBuf.toString('base64'),
            width: outSz.width || targetW,
            height: outSz.height || targetH,
            mimeType: outFmt === 'jpeg' ? 'image/jpeg' : 'image/png',
            cropApplied: true,
          };
        }
      } catch {
        // Fallback below if running outside Electron runtime
      }
      return {
        base64,
        width: logicalSize.width,
        height: logicalSize.height,
        mimeType,
        cropApplied: false,
      };
    },
    getUiTree: async ({ maxDepth, maxNodes }) => {
      if (macDaemon) {
        const parsed = await callMacDaemon(
          'ui-tree',
          { 'max-depth': maxDepth, 'max-nodes': maxNodes },
          8_000,
        );
        if (parsed && Array.isArray(parsed.nodes)) {
          return {
            appName: String(parsed.appName ?? ''),
            windowTitle: String(parsed.windowTitle ?? ''),
            nodes: parsed.nodes as CuaUiNode[],
          };
        }
      }
      if (deps.platform === 'win32' && winWorker) {
        try {
          const wResp = await winWorker.call({ cmd: 'uiTree', maxDepth, maxNodes }, 8_000);
          if (wResp.ok === true && Array.isArray(wResp.nodes)) {
            return {
              appName: String(wResp.appName ?? ''),
              windowTitle: String(wResp.windowTitle ?? ''),
              nodes: wResp.nodes as CuaUiNode[],
            };
          }
        } catch {
          // fall through
        }
      }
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
      if (macDaemon && (await callMacDaemon('mouse-move', { x: Math.round(x), y: Math.round(y) }))) return;
      if (winWorker) {
        try {
          const r = await winWorker.call({ cmd: 'mouseMove', x: Math.round(x), y: Math.round(y) });
          if (r.ok === true) return;
        } catch { /* fallback */ }
      }
      await osInput.execute({ type: 'mouseMove', x, y });
    },
    mouseClick: async (x, y, button, clickCount) => {
      if (macDaemon && (await callMacDaemon('mouse-click', { x: Math.round(x), y: Math.round(y), button, count: clickCount }))) return;
      if (winWorker) {
        try {
          const r = await winWorker.call({ cmd: 'mouseClick', x: Math.round(x), y: Math.round(y), button, count: clickCount });
          if (r.ok === true) return;
        } catch { /* fallback */ }
      }
      await osInput.execute({ type: 'mouseClick', x, y, button, clickCount });
    },
    mouseDrag: async (fromX, fromY, toX, toY, button, durationMs) => {
      if (
        macDaemon &&
        (await callMacDaemon(
          'mouse-drag',
          {
            'from-x': Math.round(fromX),
            'from-y': Math.round(fromY),
            'to-x': Math.round(toX),
            'to-y': Math.round(toY),
            button,
            'duration-ms': Math.min(5000, Math.max(0, Math.round(durationMs))),
          },
          8000 + durationMs,
        ))
      ) {
        return;
      }
      if (winWorker) {
        try {
          const r = await winWorker.call(
            {
              cmd: 'mouseDrag',
              fromX: Math.round(fromX),
              fromY: Math.round(fromY),
              toX: Math.round(toX),
              toY: Math.round(toY),
              button,
              durationMs: Math.min(5000, Math.max(0, Math.round(durationMs))),
            },
            8000 + durationMs,
          );
          if (r.ok === true) return;
        } catch { /* fallback */ }
      }
      await osInput.execute({ type: 'mouseDrag', fromX, fromY, toX, toY, button, durationMs });
    },
    mouseScroll: async (x, y, deltaX, deltaY) => {
      if (
        macDaemon &&
        (await callMacDaemon('mouse-scroll', {
          x: Math.round(x),
          y: Math.round(y),
          'delta-x': Math.round(deltaX),
          'delta-y': Math.round(deltaY),
        }))
      ) {
        return;
      }
      if (winWorker) {
        try {
          const r = await winWorker.call({
            cmd: 'mouseScroll',
            x: Math.round(x),
            y: Math.round(y),
            deltaX: Math.round(deltaX),
            deltaY: Math.round(deltaY),
          });
          if (r.ok === true) return;
        } catch { /* fallback */ }
      }
      await osInput.execute({ type: 'mouseScroll', x, y, deltaX, deltaY });
    },
    typeText: async (text, delayMs) => {
      if (macDaemon) {
        const dResp = await callMacDaemon(
          'type-text',
          {
            'text-b64': Buffer.from(text, 'utf8').toString('base64'),
            'delay-ms': Math.min(200, Math.max(0, Math.round(delayMs))),
          },
          Math.max(8000, 4000 + text.length * Math.min(200, Math.max(1, delayMs))),
        );
        if (dResp) {
          return dResp.method === 'clipboard-paste' ? { method: 'clipboard-paste' as const } : undefined;
        }
      }
      if (winWorker) {
        try {
          const r = await winWorker.call({
            cmd: 'typeText',
            textB64: Buffer.from(text, 'utf8').toString('base64'),
            delayMs: Math.min(200, Math.max(0, Math.round(delayMs))),
          });
          if (r.ok === true) return;
        } catch { /* fallback */ }
      }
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
      if (macDaemon && (await callMacDaemon('hotkey', { keys: keys.join(',') }))) return;
      if (winWorker) {
        try {
          const vks = keys.map((k) => resolveWindowsVkCode(k));
          const r = await winWorker.call({ cmd: 'hotkey', vks });
          if (r.ok === true) return;
        } catch { /* fallback */ }
      }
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
  /** HTTP long-poll hold duration in ms (default 25000; 0 disables long-poll). */
  longPollMs?: number;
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
  private readonly longPollMs: number;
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
  private readonly consumedHostApprovals = new Set<string>();

  constructor(options: CuaHostRelayOptions) {
    this.driver = options.driver;
    this.hostBridge = options.hostBridge;
    this.store = options.store;
    this.machineId = options.machineId;
    this.label = options.label ?? os.hostname() ?? 'RokBot Desktop';
    this.basePollMs = Math.max(100, options.pollIntervalMs ?? 500);
    this.longPollMs =
      typeof options.longPollMs === 'number' && Number.isFinite(options.longPollMs)
        ? Math.max(0, Math.min(25_000, Math.round(options.longPollMs)))
        : 25_000;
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

  async refreshPluginCatalog(): Promise<void> {
    await this.registerNow().catch(() => undefined);
    this.refreshLegacyCatalog();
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
    this.hostBridge.abortRequest?.('cua-pending-poll');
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
    this.hostBridge.abortRequest?.('cua-pending-poll');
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
    let pluginTools: Array<Record<string, unknown>> = [];
    if (this.pluginHost && !permissionNever) {
      try {
        await this.pluginHost.reload?.();
      } catch {
        // non-fatal plugin reload error
      }
      const listed = this.pluginHost.listPublic?.() ?? [];
      for (const p of listed) {
        const pluginName = typeof p.name === 'string' ? p.name : p.name?.en ?? p.name?.zh ?? p.id;
        for (const t of p.tools ?? []) {
          pluginTools.push({
            pluginId: p.id,
            pluginName,
            name: t.name,
            namespacedName: t.namespacedName,
            description: t.description,
            inputSchema: t.inputSchema,
            readOnlyHint: t.readOnlyHint === true,
          });
        }
      }
    }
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
        pluginTools,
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
      // Still poll when disabled/stopped so urgent Host reset/stop commands arrive.
      const pendingPath = `/local/computers/${encodeURIComponent(this.machineId)}/cua/pending${this.longPollMs > 0 ? `?waitMs=${this.longPollMs}` : ''}`;
      const urgentRes = await this.hostBridge
        .request({
          requestId: 'cua-pending-poll',
          method: 'GET',
          path: pendingPath,
          responseType: 'json',
          longPoll: this.longPollMs > 0,
          timeoutMs: this.longPollMs > 0 ? this.longPollMs + 7_000 : 15_000,
        })
        .catch(() => null);
      if (!urgentRes || urgentRes.status < 200 || urgentRes.status >= 300) return 0;
      const body = urgentRes.body as { commands?: Array<Record<string, unknown>> } | null;
      const cmds = Array.isArray(body?.commands) ? body.commands : [];
      for (const item of cmds) {
        const action = String(item.action ?? item.tool ?? item.command ?? '');
        if (action === 'plugin_command' && this.pluginHost) {
          await this.executePolledPluginCommand(item);
          continue;
        }
        if (action === 'cua_emergency_stop' || action === 'cua_reset_emergency_stop') {
          const commandId = String(item.requestId ?? item.commandId ?? item.id ?? '');
          const args = item.args && typeof item.args === 'object' ? (item.args as Record<string, unknown>) : {};
          const output = await this.driver.executeCommand(action, args, { allowHostApprovalToken: true }).catch((e) => ({
            ok: false,
            error: e instanceof Error ? e.message : String(e),
          }));
          await this.hostBridge
            .request({
              method: 'POST',
              path: `/local/computers/${encodeURIComponent(this.machineId)}/cua/result`,
              body: { requestId: commandId, commandId, ...output },
            })
            .catch(() => undefined);
        }
      }
      return 0;
    }
    if (this.permissionStore && (await this.permissionStore.getPermission()) === 'never') {
      return 0;
    }

    const pendingPath = `/local/computers/${encodeURIComponent(this.machineId)}/cua/pending${this.longPollMs > 0 ? `?waitMs=${this.longPollMs}` : ''}`;
    const res = await this.hostBridge.request({
      requestId: 'cua-pending-poll',
      method: 'GET',
      path: pendingPath,
      responseType: 'json',
      longPoll: this.longPollMs > 0,
      timeoutMs: this.longPollMs > 0 ? this.longPollMs + 7_000 : 15_000,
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
      if (action === 'plugin_command' && this.pluginHost) {
        await this.executePolledPluginCommand(item);
        continue;
      }
      const rawArgs =
        item.args && typeof item.args === 'object' && !Array.isArray(item.args)
          ? (item.args as Record<string, unknown>)
          : item.input && typeof item.input === 'object' && !Array.isArray(item.input)
            ? (item.input as Record<string, unknown>)
            : item;
      const args =
        rawArgs !== item &&
        typeof item.approvalId === 'string' &&
        typeof rawArgs.approvalId !== 'string'
          ? { ...rawArgs, approvalId: item.approvalId }
          : rawArgs;

      const agentId =
        typeof item.agentId === 'string' && item.agentId.trim() ? item.agentId.trim() : undefined;
      const conversationAgentId =
        typeof item.conversationAgentId === 'string' && item.conversationAgentId.trim()
          ? item.conversationAgentId.trim()
          : undefined;

      try {
        const output = await this.driver.executeCommand(action, args, {
          allowHostApprovalToken: true,
          ...(agentId ? { agentId } : {}),
          ...(conversationAgentId ? { conversationAgentId } : {}),
        });
        const { screenshotBase64, dataUrl: _dropDataUrl, ...cleanRest } = output;
        await this.hostBridge.request({
          method: 'POST',
          path: `/local/computers/${encodeURIComponent(this.machineId)}/cua/result`,
          body: {
            requestId: commandId,
            commandId,
            ok: output.ok !== false,
            action: output.action,
            durationMs: output.durationMs,
            ...(typeof screenshotBase64 === 'string' ? { screenshotBase64 } : {}),
            ...(output.mimeType ? { mimeType: output.mimeType } : {}),
            ...(typeof output.width === 'number' ? { width: output.width } : {}),
            ...(typeof output.height === 'number' ? { height: output.height } : {}),
            result: cleanRest,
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

  private async executePolledPluginCommand(item: Record<string, unknown>): Promise<void> {
    const commandId = String(item.requestId ?? item.commandId ?? item.id ?? '');
    const args =
      item.args && typeof item.args === 'object'
        ? (item.args as Record<string, unknown>)
        : {};
    const pluginId = String(args.pluginId ?? '').trim();
    const cmd = String(args.command ?? 'tool').trim();
    try {
      if (this.driver.isEmergencyStopped()) {
        throw new Error('CUA driver halted by emergency stop');
      }
      if (!this.pluginHost) throw new Error('Desktop PluginHost unavailable');
      if (!pluginId) throw new Error('pluginId is required');
      const actionOrTool =
        cmd === 'action'
          ? String(args.actionId ?? args.action ?? '').trim()
          : String(args.tool ?? args.name ?? '').trim();
      if (this.permissionStore) {
        const listed = this.pluginHost.listPublic?.() ?? [];
        const pluginInfo = listed.find((p) => p.id === pluginId);
        const toolInfo =
          cmd !== 'action'
            ? pluginInfo?.tools?.find((t) => t.name === actionOrTool || t.namespacedName === actionOrTool)
            : undefined;
        const isMutating = cmd === 'action' ? true : toolInfo?.readOnlyHint !== true;
        const permTarget = actionOrTool ? `${pluginId}:${actionOrTool}` : pluginId;
        const approvalId =
          typeof item.approvalId === 'string'
            ? item.approvalId
            : typeof args.approvalId === 'string'
              ? args.approvalId
              : undefined;
        const mode = await this.permissionStore.getPermission();
        if (mode === 'ask' && isMutating && isHostApprovalToken(approvalId)) {
          await assertAndConsumeHostApprovalToken({
            permissionStore: this.permissionStore,
            inMemorySet: this.consumedHostApprovals,
            approvalId,
            tool: 'plugin_command',
          });
        } else {
          await this.permissionStore.checkAndConsume({
            tool: 'plugin_command',
            target: permTarget,
            approvalId,
            isReadOnlyMeta: false,
            isMutating,
          });
        }
      }
      const data =
        cmd === 'action'
          ? await this.pluginHost.runAction(pluginId, actionOrTool, args.payload ?? args)
          : await this.pluginHost.callTool(pluginId, actionOrTool, args.input ?? args.args ?? {});
      await this.hostBridge.request({
        method: 'POST',
        path: `/local/computers/${encodeURIComponent(this.machineId)}/cua/result`,
        body: {
          requestId: commandId,
          commandId,
          ok: true,
          action: 'plugin_command',
          result: { data },
        },
      });
    } catch (err) {
      await this.hostBridge
        .request({
          method: 'POST',
          path: `/local/computers/${encodeURIComponent(this.machineId)}/cua/result`,
          body: {
            requestId: commandId,
            commandId,
            ok: false,
            action: 'plugin_command',
            error: err instanceof Error ? err.message : String(err),
          },
        })
        .catch(() => undefined);
    }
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
    const t0 = Date.now();
    try {
      const processed = await this.pollOnce();
      const elapsed = Date.now() - t0;
      this.errorBackoffMs = 0;
      // Instant re-arm after handling commands or after a real server-side long-poll hold.
      const nextDelay =
        processed > 0 || (this.longPollMs > 0 && elapsed >= 250) ? 10 : this.basePollMs;
      this.scheduleNext(nextDelay);
    } catch {
      this.errorBackoffMs =
        this.errorBackoffMs === 0 ? 3000 : Math.min(15_000, this.errorBackoffMs * 2);
      this.scheduleNext(this.errorBackoffMs);
    }
  }
}

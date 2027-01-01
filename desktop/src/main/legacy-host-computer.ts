import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DesktopPlatform } from '../shared/desktop-bridge.js';
import { CUA_PLUGIN_ID, CUA_TOOL_NAMES, type CuaDriver } from './cua-driver.js';
import type { HostBridge } from './host-bridge.js';
import { assertSafeShellCommand, isSensitivePath, sanitizeChildEnv } from './local-exec.js';
import { PluginHost, type InstallPluginBundleInput } from './plugin-sdk.js';
import {
  HOST_APPROVAL_PREFIX,
  isHostApprovalToken,
  LocalToolDeniedError,
  MUTATING_CUA_ACTIONS,
  rememberConsumedApproval,
  type LocalPermissionStore,
} from './local-permissions.js';

export { HOST_APPROVAL_PREFIX, rememberConsumedApproval };
const MAX_SSE_BUFFER_BYTES = 16 * 1024 * 1024;
const FIRST_RETRY_MS = 500;
const MAX_RETRY_MS = 10_000;
const STABLE_STREAM_MS = 30_000;
const CAPABILITIES_HEARTBEAT_MS = 10_000;
const LOCAL_EXEC_HEARTBEAT_MS = 25_000;
const MAX_READ_CHUNK_BYTES = 8 * 1024 * 1024;
const HASH_BUFFER_BYTES = 1024 * 1024;
const TRANSFER_IDLE_TIMEOUT_MS = 10 * 60_000;
const MAX_SHELL_OUTPUT_BYTES = 4 * 1024 * 1024;
const DEFAULT_SHELL_TIMEOUT_MS = 120_000;
const MAX_SHELL_TIMEOUT_MS = 600_000;
const MAX_READ_BYTES = 10 * 1024 * 1024;
const MAX_GREP_FILES = 1500;
const MAX_GREP_FILE_BYTES = 2 * 1024 * 1024;
const MAX_LS_DEPTH = 4;
const MAX_LS_ENTRIES = 1000;
export const MAX_GREP_PATTERN_LENGTH = 512;
const MAX_GREP_GROUP_DEPTH = 16;
const MAX_GREP_UNBOUNDED_QUANTIFIERS = 6;
const MAX_GREP_QUANTIFIER_BOUND = 1000;
const ROKBOT_CHUNKED_VARIANT_TOKEN = 'rokbot-chunked-v1';

const CUA_PERMISSION_HELP =
  'Allow desktop automation permissions on the target computer (Accessibility and Screen Recording on macOS, or Cua Driver permissions).';

const EPHEMERAL_SNAPSHOT_TOOLS = new Set([
  'cua_screenshot',
  'cua_ui_tree',
  'cua_list_windows',
  'cua_active_window',
]);

const NON_MUTATING_CUA_TOOLS = new Set([
  'cua_displays',
  'cua_permissions',
  'computer_check_permissions',
  'cua_screenshot',
  'computer_screenshot',
  'cua_active_window',
  'cua_list_windows',
  'cua_ui_tree',
  'cua_clipboard_read',
  'cua_wait',
  'computer_wait',
]);

const LEGACY_TOOL_TO_CUA: Record<string, string> = {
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

const SKIP_DIRS = new Set(['.git', 'node_modules', '.next', 'dist', '.cache']);

export function computeLegacyMachineId(platform: DesktopPlatform, deviceId: string): string {
  const prefix = platform === 'win32' ? 'win' : platform === 'linux' ? 'linux' : 'mac';
  return `${prefix}-${deviceId}`;
}

export interface LegacyAuthorizationCheck {
  status: 'allowed' | 'ask' | 'denied';
  error?: string;
}

export async function checkLegacyAuthorization(args: {
  permissionStore?: LocalPermissionStore;
  approvalId?: string;
  isMutating: boolean;
  tool: string;
  target?: string;
  appName?: string;
  consumedHostApprovals: Set<string>;
}): Promise<LegacyAuthorizationCheck> {
  const { permissionStore, approvalId, isMutating, tool, target, appName, consumedHostApprovals } = args;
  if (!permissionStore) {
    return { status: 'allowed' };
  }
  const mode = await permissionStore.getPermission();
  if (mode === 'never') {
    return {
      status: 'denied',
      error:
        'Execution on this computer is disabled (Settings → Bot → Execution on Local Computer is set to "Never").',
    };
  }
  if (mode === 'always' || !isMutating) {
    return { status: 'allowed' };
  }
  if (isHostApprovalToken(approvalId)) {
    const freshInMemory = rememberConsumedApproval(consumedHostApprovals, approvalId);
    const freshPersisted = freshInMemory
      ? await permissionStore.consumeHostApprovalToken(approvalId)
      : false;
    if (!freshPersisted) {
      return { status: 'denied', error: 'Approval token already used.' };
    }
    return { status: 'allowed' };
  }
  try {
    await permissionStore.checkAndConsume({
      tool,
      target,
      appName,
      approvalId,
      isMutating: true,
    });
    return { status: 'allowed' };
  } catch (err) {
    if (err instanceof LocalToolDeniedError && err.code === 'LOCAL_TOOL_APPROVAL_REQUIRED') {
      return { status: 'ask', error: err.message };
    }
    return {
      status: 'denied',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface LegacyToolSchema {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  hints?: {
    pluginId?: string;
    pruningPolicy?: 'ephemeral-snapshot' | 'keep';
    imagePolicy?: 'high-res-ui' | 'default';
    permissionHelp?: string;
  };
}

const CUA_TOOL_SCHEMAS: Record<string, { description: string; inputSchema: Record<string, unknown> }> = {
  cua_displays: {
    description: 'List connected desktop displays and their bounds/scale factors.',
    inputSchema: { type: 'object', properties: {} },
  },
  cua_active_window: {
    description: 'Get metadata for the currently focused window.',
    inputSchema: { type: 'object', properties: {} },
  },
  cua_list_windows: {
    description: 'List visible desktop windows.',
    inputSchema: { type: 'object', properties: {} },
  },
  cua_focus_window: {
    description: 'Focus a desktop window by windowId, appName, or title.',
    inputSchema: {
      type: 'object',
      properties: {
        windowId: { type: 'string' },
        appName: { type: 'string' },
        title: { type: 'string' },
      },
    },
  },
  cua_launch_app: {
    description: 'Launch a desktop application by appName or executable path.',
    inputSchema: {
      type: 'object',
      properties: {
        appName: { type: 'string' },
        path: { type: 'string' },
        args: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  cua_screenshot: {
    description: 'Capture a screenshot of the desktop display.',
    inputSchema: {
      type: 'object',
      properties: {
        displayId: { type: 'string' },
        format: { type: 'string', enum: ['png', 'jpeg'] },
        quality: { type: 'number' },
      },
    },
  },
  cua_permissions: {
    description: 'Check accessibility and screen recording permissions.',
    inputSchema: { type: 'object', properties: {} },
  },
  cua_ui_tree: {
    description: 'Read the accessibility UI element tree for the active window.',
    inputSchema: {
      type: 'object',
      properties: {
        maxDepth: { type: 'number' },
        maxNodes: { type: 'number' },
      },
    },
  },
  cua_mouse_move: {
    description: 'Move the mouse cursor to (x, y) screen coordinates.',
    inputSchema: {
      type: 'object',
      properties: { x: { type: 'number' }, y: { type: 'number' } },
      required: ['x', 'y'],
    },
  },
  cua_click: {
    description: 'Click at (x, y) screen coordinates.',
    inputSchema: {
      type: 'object',
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
        clickCount: { type: 'number' },
      },
      required: ['x', 'y'],
    },
  },
  cua_drag: {
    description: 'Drag the mouse from (fromX, fromY) to (toX, toY).',
    inputSchema: {
      type: 'object',
      properties: {
        fromX: { type: 'number' },
        fromY: { type: 'number' },
        toX: { type: 'number' },
        toY: { type: 'number' },
        button: { type: 'string', enum: ['left', 'right'] },
        durationMs: { type: 'number' },
      },
      required: ['fromX', 'fromY', 'toX', 'toY'],
    },
  },
  cua_scroll: {
    description: 'Scroll at (x, y) by (deltaX, deltaY).',
    inputSchema: {
      type: 'object',
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        deltaX: { type: 'number' },
        deltaY: { type: 'number' },
      },
    },
  },
  cua_type_text: {
    description: 'Type UTF-8 text into the currently focused control.',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' }, delayMs: { type: 'number' } },
      required: ['text'],
    },
  },
  cua_hotkey: {
    description: 'Send a keyboard shortcut combo (e.g. ["cmd", "c"]).',
    inputSchema: {
      type: 'object',
      properties: {
        keys: { type: 'array', items: { type: 'string' } },
        key: { type: 'string' },
        modifiers: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  cua_clipboard_read: {
    description: 'Read plain text from the desktop clipboard.',
    inputSchema: { type: 'object', properties: {} },
  },
  cua_clipboard_write: {
    description: 'Write plain text to the desktop clipboard.',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
  },
  cua_wait: {
    description: 'Wait for a specified number of milliseconds.',
    inputSchema: {
      type: 'object',
      properties: { durationMs: { type: 'number' } },
    },
  },
};

export function buildLegacyToolCatalog(): LegacyToolSchema[] {
  return CUA_TOOL_NAMES.map((name) => {
    const schema = CUA_TOOL_SCHEMAS[name] ?? {
      description: `Desktop CUA action ${name}`,
      inputSchema: { type: 'object', properties: {} },
    };
    return {
      name,
      description: schema.description,
      inputSchema: schema.inputSchema,
      hints: {
        pluginId: CUA_PLUGIN_ID,
        imagePolicy: 'high-res-ui',
        ...(EPHEMERAL_SNAPSHOT_TOOLS.has(name) ? { pruningPolicy: 'ephemeral-snapshot' as const } : {}),
        permissionHelp: CUA_PERMISSION_HELP,
      },
    };
  });
}

export function buildLegacyFallbackComputerTools(): LegacyToolSchema[] {
  return [
    {
      name: 'computer_screenshot',
      description: 'Capture a screenshot of the desktop display.',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'computer_click',
      description: 'Click at desktop coordinates.',
      inputSchema: {
        type: 'object',
        properties: {
          x: { type: 'number' },
          y: { type: 'number' },
          coordinate: { type: 'array', items: { type: 'number' } },
          button: { type: 'string' },
          clickCount: { type: 'number' },
        },
      },
    },
    {
      name: 'computer_move',
      description: 'Move mouse pointer to desktop coordinates.',
      inputSchema: {
        type: 'object',
        properties: {
          x: { type: 'number' },
          y: { type: 'number' },
          coordinate: { type: 'array', items: { type: 'number' } },
        },
      },
    },
    {
      name: 'computer_drag',
      description: 'Drag mouse pointer between two coordinates.',
      inputSchema: {
        type: 'object',
        properties: {
          fromX: { type: 'number' },
          fromY: { type: 'number' },
          toX: { type: 'number' },
          toY: { type: 'number' },
          start_coordinate: { type: 'array', items: { type: 'number' } },
          end_coordinate: { type: 'array', items: { type: 'number' } },
        },
      },
    },
    {
      name: 'computer_type',
      description: 'Type text into the focused control.',
      inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    },
    {
      name: 'computer_key',
      description: 'Press a key or keyboard shortcut.',
      inputSchema: {
        type: 'object',
        properties: {
          key: { type: 'string' },
          keys: { type: 'array', items: { type: 'string' } },
          modifiers: { type: 'array', items: { type: 'string' } },
        },
      },
    },
    {
      name: 'computer_scroll',
      description: 'Scroll at desktop coordinates.',
      inputSchema: {
        type: 'object',
        properties: {
          x: { type: 'number' },
          y: { type: 'number' },
          coordinate: { type: 'array', items: { type: 'number' } },
          deltaX: { type: 'number' },
          deltaY: { type: 'number' },
          direction: { type: 'string' },
          amount: { type: 'number' },
        },
      },
    },
    {
      name: 'computer_wait',
      description: 'Wait for a duration in milliseconds.',
      inputSchema: {
        type: 'object',
        properties: { durationMs: { type: 'number' }, duration: { type: 'number' } },
      },
    },
    {
      name: 'computer_check_permissions',
      description: 'Check desktop automation permissions.',
      inputSchema: { type: 'object', properties: {} },
    },
  ];
}

export async function buildLegacyPluginDescriptors(
  driver: CuaDriver,
  pluginHost?: PluginHost,
): Promise<Array<Record<string, unknown>>> {
  const status = await driver.getStatus();
  const needsPermission =
    status.permissions.accessibility === 'denied' || status.permissions.screenRecording === 'denied';
  const base: Array<Record<string, unknown>> = [
    {
      id: CUA_PLUGIN_ID,
      name: 'Cua Driver',
      description: 'Built-in cross-platform desktop GUI automation driver.',
      slot: 'computer-gui',
      enabled: status.enabled,
      available: true,
      status: {
        ready: status.enabled && !status.emergencyStopped,
        enabled: status.enabled,
        emergencyStopped: status.emergencyStopped,
        platform: status.platform,
        toolCount: CUA_TOOL_NAMES.length,
        needsPermission,
      },
      icon: 'desktop',
      category: 'automation',
      version: status.version,
      ui: {
        section: 'computer-gui',
        badge: 'Cua Driver',
      },
      actions: [
        { id: 'reload', label: 'Reload Cua Driver' },
        { id: 'open-permissions', label: 'Open Permission Settings' },
      ],
    },
  ];
  const installed = pluginHost?.listInstalled() ?? [];
  for (const item of installed) {
    if (item.id === CUA_PLUGIN_ID) continue;
    base.push(item);
  }
  return base;
}

function normalizeLegacyCuaArgs(rawArgs: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...rawArgs };
  if (Array.isArray(rawArgs.coordinate) && rawArgs.coordinate.length >= 2) {
    if (out.x === undefined) out.x = rawArgs.coordinate[0];
    if (out.y === undefined) out.y = rawArgs.coordinate[1];
  }
  if (Array.isArray(rawArgs.start_coordinate) && rawArgs.start_coordinate.length >= 2) {
    if (out.fromX === undefined) out.fromX = rawArgs.start_coordinate[0];
    if (out.fromY === undefined) out.fromY = rawArgs.start_coordinate[1];
  }
  if (Array.isArray(rawArgs.end_coordinate) && rawArgs.end_coordinate.length >= 2) {
    if (out.toX === undefined) out.toX = rawArgs.end_coordinate[0];
    if (out.toY === undefined) out.toY = rawArgs.end_coordinate[1];
  }
  if (out.durationMs === undefined && typeof rawArgs.duration === 'number') {
    out.durationMs = rawArgs.duration;
  }
  if (out.deltaX === undefined && out.deltaY === undefined && typeof rawArgs.direction === 'string') {
    const amount = typeof rawArgs.amount === 'number' && Number.isFinite(rawArgs.amount) ? Math.abs(rawArgs.amount) : 120;
    const scaled = amount < 20 ? Math.round(amount * 40) : Math.round(amount);
    switch (rawArgs.direction.toLowerCase()) {
      case 'up':
        out.deltaX = 0;
        out.deltaY = scaled;
        break;
      case 'down':
        out.deltaX = 0;
        out.deltaY = -scaled;
        break;
      case 'left':
        out.deltaX = scaled;
        out.deltaY = 0;
        break;
      case 'right':
        out.deltaX = -scaled;
        out.deltaY = 0;
        break;
      default:
        break;
    }
  }
  return out;
}

function isInsideDir(base: string, candidate: string): boolean {
  const norm = (p: string) => {
    const resolved = path.resolve(p);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const rel = path.relative(norm(base), norm(candidate));
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

function isInsideAnyDir(bases: readonly string[], candidate: string): boolean {
  return bases.some((b) => isInsideDir(b, candidate));
}

async function realpathNearest(targetPath: string, depth = 0): Promise<string> {
  const resolved = path.resolve(targetPath);
  if (depth > 40) return resolved;
  const suffix: string[] = [];
  let current = resolved;
  while (true) {
    try {
      const real = await fs.realpath(current);
      return suffix.length === 0 ? real : path.join(real, ...suffix.reverse());
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw err;
      }
      // Resolve dangling symlinks so links pointing into non-existent protected paths are caught.
      try {
        const lst = await fs.lstat(current);
        if (lst.isSymbolicLink()) {
          const linkTarget = await fs.readlink(current);
          const nextTarget = path.resolve(path.dirname(current), linkTarget);
          const resolvedLink = await realpathNearest(nextTarget, depth + 1);
          return suffix.length === 0 ? resolvedLink : path.join(resolvedLink, ...suffix.reverse());
        }
      } catch {
        // Not a symlink; continue walking ancestors.
      }
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      suffix.push(path.basename(current));
      current = parent;
    }
  }
}

function normalizeLocalPath(localRoot: string, requested: string): string {
  if (typeof requested !== 'string' || !requested.trim()) {
    throw new Error('File path is required');
  }
  let raw = requested.trim();
  if (raw.includes('\0')) {
    throw new Error('Invalid file path');
  }
  if (raw.startsWith('file://')) {
    try {
      raw = fileURLToPath(raw);
    } catch {
      // keep raw
    }
  }
  if (raw === '~') {
    raw = os.homedir();
  } else if (raw.startsWith('~/') || raw.startsWith('~\\')) {
    raw = path.join(os.homedir(), raw.slice(2));
  }
  return path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(localRoot, raw);
}

function isProtectedPath(candidate: string, localRoot: string, userDataDir?: string): boolean {
  if (userDataDir && isInsideDir(userDataDir, candidate) && !isInsideDir(localRoot, candidate)) {
    return true;
  }
  return isSensitivePath(candidate, { homeDir: os.homedir() });
}

async function resolveWorkspacePath(
  localRoot: string,
  requested: string,
  opts: {
    confineToRoot: boolean;
    approvedRoots?: readonly string[];
    userDataDir?: string;
    actionVerb?: string;
  },
): Promise<{ resolved: string; real: string; inWorkspace: boolean }> {
  const verb = opts.actionVerb ?? 'access';
  const resolved = normalizeLocalPath(localRoot, requested);
  if (isProtectedPath(resolved, localRoot, opts.userDataDir)) {
    throw new Error(`Refused to ${verb} ${requested}: target is a sensitive path on this computer.`);
  }
  const real = await realpathNearest(resolved);
  const allRoots = [localRoot, ...(opts.approvedRoots ?? [])];
  const realRoots = await Promise.all(allRoots.map((r) => realpathNearest(r)));
  const realUserData = opts.userDataDir ? await realpathNearest(opts.userDataDir) : undefined;
  if (
    isProtectedPath(real, localRoot, opts.userDataDir) ||
    isProtectedPath(real, realRoots[0]!, realUserData)
  ) {
    throw new Error(`Refused to ${verb} ${requested}: resolves through a symlink to a sensitive path.`);
  }
  const inWorkspace = isInsideAnyDir(allRoots, resolved) && isInsideAnyDir(realRoots, real);
  if (opts.confineToRoot && !inWorkspace) {
    throw new Error(`Refused to ${verb} ${requested}: path must stay inside workspace (${localRoot}).`);
  }
  return { resolved, real, inWorkspace };
}

async function resolveSafeReadPath(
  localRoot: string,
  requested: string,
  userDataDir?: string,
  opts?: { approvedRoots?: readonly string[]; allowOutsideWorkspace?: boolean },
): Promise<string> {
  const { resolved } = await resolveWorkspacePath(localRoot, requested, {
    confineToRoot: !opts?.allowOutsideWorkspace,
    approvedRoots: opts?.approvedRoots,
    userDataDir,
    actionVerb: 'read',
  });
  return resolved;
}

async function resolveSafeWritePath(
  localRoot: string,
  requested: string,
  opts: { confineToRoot: boolean; approvedRoots?: readonly string[]; userDataDir?: string },
): Promise<string> {
  const { resolved } = await resolveWorkspacePath(localRoot, requested, {
    confineToRoot: opts.confineToRoot,
    approvedRoots: opts.approvedRoots,
    userDataDir: opts.userDataDir,
    actionVerb: 'write',
  });
  return resolved;
}

async function streamFileSha256(filePath: string): Promise<{ bytes: number; sha256: string }> {
  const handle = await fs.open(filePath, 'r');
  try {
    const st = await handle.stat();
    if (!st.isFile()) {
      throw new Error(`Not a regular file: ${filePath}`);
    }
    const hash = crypto.createHash('sha256');
    const buf = Buffer.allocUnsafe(Math.min(HASH_BUFFER_BYTES, Math.max(1, st.size)));
    let total = 0;
    while (true) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      hash.update(buf.subarray(0, bytesRead));
      total += bytesRead;
    }
    return { bytes: total, sha256: hash.digest('hex') };
  } finally {
    await handle.close();
  }
}

async function writeAll(handle: fs.FileHandle, buf: Buffer): Promise<void> {
  let written = 0;
  while (written < buf.length) {
    const { bytesWritten } = await handle.write(buf, written, buf.length - written, null);
    if (bytesWritten <= 0) {
      throw new Error('Short write while writing file chunk');
    }
    written += bytesWritten;
  }
}

function readRegexQuantifierAt(
  pattern: string,
  idx: number,
): { present: boolean; repeats: boolean; unbounded: boolean; nextIdx: number } {
  const ch = pattern[idx];
  if (!ch) return { present: false, repeats: false, unbounded: false, nextIdx: idx };
  if (ch === '*' || ch === '+') {
    const mod = pattern[idx + 1] === '?' || pattern[idx + 1] === '+' ? 1 : 0;
    return { present: true, repeats: true, unbounded: true, nextIdx: idx + 1 + mod };
  }
  if (ch === '?') {
    const mod = pattern[idx + 1] === '?' || pattern[idx + 1] === '+' ? 1 : 0;
    return { present: true, repeats: false, unbounded: false, nextIdx: idx + 1 + mod };
  }
  if (ch === '{') {
    const m = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(idx));
    if (m) {
      const min = Number(m[1]);
      const hasComma = m[2] !== undefined;
      const max = hasComma ? (m[2] === '' ? Infinity : Number(m[2])) : min;
      if (min > MAX_GREP_QUANTIFIER_BOUND || (Number.isFinite(max) && max > MAX_GREP_QUANTIFIER_BOUND)) {
        throw new Error(`Unsafe grep regex pattern: quantifier bound exceeds ${MAX_GREP_QUANTIFIER_BOUND}`);
      }
      if (hasComma && Number.isFinite(max) && max < min) {
        throw new Error('Invalid grep regex pattern: quantifier range out of order');
      }
      const afterBrace = idx + m[0].length;
      const mod = pattern[afterBrace] === '?' || pattern[afterBrace] === '+' ? 1 : 0;
      return {
        present: true,
        repeats: max > 1,
        unbounded: !Number.isFinite(max),
        nextIdx: afterBrace + mod,
      };
    }
  }
  return { present: false, repeats: false, unbounded: false, nextIdx: idx };
}

export function compileSafeGrepRegex(pattern: string, caseInsensitive: boolean): RegExp {
  if (pattern.length > MAX_GREP_PATTERN_LENGTH) {
    throw new Error(`Grep pattern exceeds maximum length of ${MAX_GREP_PATTERN_LENGTH} characters`);
  }
  const groupStack: Array<{ hasQuantifier: boolean; hasAlternation: boolean }> = [];
  let inCharClass = false;
  let unboundedQuantifiers = 0;

  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === '\\') {
      const next = pattern[i + 1];
      if (next && !inCharClass && next >= '1' && next <= '9') {
        throw new Error('Unsafe grep regex pattern: backreferences are not supported');
      }
      i += 1;
      continue;
    }
    if (inCharClass) {
      if (ch === ']') inCharClass = false;
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
      continue;
    }
    if (ch === '(') {
      if (groupStack.length >= MAX_GREP_GROUP_DEPTH) {
        throw new Error('Unsafe grep regex pattern: group nesting too deep');
      }
      groupStack.push({ hasQuantifier: false, hasAlternation: false });
      if (pattern[i + 1] === '?') {
        // Skip group prefix (?..., e.g. (?:, (?=, (?!, (?<=, (?<!, (?<name>
        i += 1;
      }
      continue;
    }
    if (ch === '|') {
      if (groupStack.length > 0) {
        groupStack[groupStack.length - 1]!.hasAlternation = true;
      }
      continue;
    }
    if (ch === ')') {
      const closed = groupStack.pop();
      const quant = readRegexQuantifierAt(pattern, i + 1);
      if (quant.present) {
        if (quant.unbounded) {
          unboundedQuantifiers += 1;
          if (unboundedQuantifiers > MAX_GREP_UNBOUNDED_QUANTIFIERS) {
            throw new Error('Unsafe grep regex pattern: too many unbounded quantifiers');
          }
        }
        if (closed && quant.repeats && (closed.hasQuantifier || closed.hasAlternation)) {
          throw new Error('Unsafe grep regex pattern: nested quantifier or quantified alternation');
        }
        if (groupStack.length > 0) {
          groupStack[groupStack.length - 1]!.hasQuantifier = true;
        }
        i = quant.nextIdx - 1;
      } else if (closed?.hasQuantifier && groupStack.length > 0) {
        groupStack[groupStack.length - 1]!.hasQuantifier = true;
      }
      continue;
    }
    const quant = readRegexQuantifierAt(pattern, i);
    if (quant.present) {
      if (quant.unbounded) {
        unboundedQuantifiers += 1;
        if (unboundedQuantifiers > MAX_GREP_UNBOUNDED_QUANTIFIERS) {
          throw new Error('Unsafe grep regex pattern: too many unbounded quantifiers');
        }
      }
      if (groupStack.length > 0) {
        groupStack[groupStack.length - 1]!.hasQuantifier = true;
      }
      i = quant.nextIdx - 1;
    }
  }

  return new RegExp(pattern, caseInsensitive ? 'i' : '');
}

function globToRegExp(rawPattern: string): RegExp {
  if (rawPattern.length > 256) {
    throw new Error('Glob pattern exceeds maximum length of 256 characters');
  }
  const pattern = rawPattern.replace(/\*{3,}/g, '**');
  let re = '^';
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        re += '.*';
        i += 2;
      } else {
        re += '[^/\\\\]*';
        i += 1;
      }
    } else if (ch === '?') {
      re += '[^/\\\\]';
      i += 1;
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      re += `\\${ch}`;
      i += 1;
    } else {
      re += ch;
      i += 1;
    }
  }
  return new RegExp(`${re}$`, 'i');
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function killProcessTree(child: ChildProcess, sig: NodeJS.Signals): void {
  if (process.platform !== 'win32' && typeof child.pid === 'number' && child.pid > 0) {
    try {
      process.kill(-child.pid, sig);
      return;
    } catch {
      // fall through
    }
  }
  try {
    child.kill(sig);
  } catch {
    // ignore
  }
}

function spawnShellCommand(
  command: string,
  cwd: string,
  opts?: { userDataDir?: string; exemptRoots?: readonly string[] },
): ChildProcess {
  assertSafeShellCommand({
    command,
    cwd,
    shellKind: process.platform === 'win32' ? 'powershell' : 'sh',
    userDataDir: opts?.userDataDir,
    exemptRoots: opts?.exemptRoots,
  });
  const env = sanitizeChildEnv();
  if (process.platform === 'win32') {
    return spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
      cwd,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }
  return spawn('/bin/sh', ['-c', command], {
    cwd,
    env,
    detached: true,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function describeExecServerMessage(msg: Record<string, unknown>): {
  tool: string;
  target?: string;
  isMutating: boolean;
} {
  if (msg.shellStreamArgs && typeof msg.shellStreamArgs === 'object') {
    const a = msg.shellStreamArgs as Record<string, unknown>;
    return { tool: 'exec.run', target: String(a.command ?? ''), isMutating: true };
  }
  if (msg.shellArgs && typeof msg.shellArgs === 'object') {
    const a = msg.shellArgs as Record<string, unknown>;
    return { tool: 'exec.run', target: String(a.command ?? ''), isMutating: true };
  }
  if (msg.readArgs && typeof msg.readArgs === 'object') {
    const a = msg.readArgs as Record<string, unknown>;
    return { tool: 'fs.read', target: String(a.path ?? ''), isMutating: false };
  }
  if (msg.redactedReadArgs && typeof msg.redactedReadArgs === 'object') {
    const a = msg.redactedReadArgs as Record<string, unknown>;
    return { tool: 'fs.read', target: String(a.path ?? ''), isMutating: false };
  }
  if (msg.lsArgs && typeof msg.lsArgs === 'object') {
    const a = msg.lsArgs as Record<string, unknown>;
    return { tool: 'fs.ls', target: String(a.path ?? '.'), isMutating: false };
  }
  if (msg.grepArgs && typeof msg.grepArgs === 'object') {
    const a = msg.grepArgs as Record<string, unknown>;
    return { tool: 'fs.grep', target: String(a.path ?? '.'), isMutating: false };
  }
  if (msg.writeArgs && typeof msg.writeArgs === 'object') {
    const a = msg.writeArgs as Record<string, unknown>;
    return { tool: 'fs.write', target: String(a.path ?? ''), isMutating: true };
  }
  if (msg.deleteArgs && typeof msg.deleteArgs === 'object') {
    const a = msg.deleteArgs as Record<string, unknown>;
    return { tool: 'fs.delete', target: String(a.path ?? ''), isMutating: true };
  }
  return { tool: 'local-exec', isMutating: true };
}

interface SseSessionContext {
  baseUrl: string;
  token: string;
  accountId: string;
  deviceId: string;
  signal: AbortSignal;
}

interface HttpStatusError extends Error {
  status?: number;
}

function makeHttpError(message: string, status: number): HttpStatusError {
  const err = new Error(message) as HttpStatusError;
  err.status = status;
  return err;
}

async function readSseStream(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  onFrame: (data: Record<string, unknown>) => Promise<void>,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      if (buffer.length > MAX_SSE_BUFFER_BYTES) {
        throw new Error('SSE buffer exceeded maximum size');
      }
      let boundary: RegExpExecArray | null;
      while ((boundary = /\r?\n\r?\n/.exec(buffer)) !== null) {
        const block = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        const dataLines = block
          .split(/\r?\n/)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trimStart());
        if (dataLines.length === 0) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(dataLines.join('\n'));
        } catch {
          continue;
        }
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          await onFrame(parsed as Record<string, unknown>);
        }
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // ignore
    }
  }
}

interface RunLegacySseOptions {
  hostBridge: HostBridge;
  endpoint: string;
  signal: AbortSignal;
  onFrame: (frame: Record<string, unknown>, ctx: SseSessionContext) => Promise<void>;
  onDisconnected?: () => void;
  onUnauthorized?: (accountId: string) => void;
  onUnsupported?: (status: number) => void;
}

async function runLegacySseChannel(opts: RunLegacySseOptions): Promise<void> {
  const fetchImpl = opts.hostBridge.getFetchImpl();
  let retryMs = FIRST_RETRY_MS;
  while (!opts.signal.aborted) {
    const target = await opts.hostBridge.getActiveTransportTarget();
    if (!target || !target.token) {
      return;
    }

    const candidates = [target.baseUrl, ...(target.fallbackBaseUrl ? [target.fallbackBaseUrl] : [])];
    let connectedResponse: Response | null = null;
    let connectedBaseUrl = target.baseUrl;
    let terminalStatus: number | null = null;
    let lastError: unknown = null;

    for (const candidateBase of candidates) {
      if (opts.signal.aborted) return;
      const reqCtrl = new AbortController();
      const onParentAbort = () => reqCtrl.abort();
      opts.signal.addEventListener('abort', onParentAbort, { once: true });
      const connectTimer = setTimeout(() => reqCtrl.abort(), 15_000);
      connectTimer.unref?.();
      try {
        // CRITICAL: Never send an Origin header; Legacy Host rejects browser-originated provider streams with 403.
        const response = await fetchImpl(`${candidateBase}${opts.endpoint}`, {
          method: 'GET',
          headers: {
            Accept: 'text/event-stream',
            Authorization: `Bearer ${target.token}`,
          },
          redirect: 'error',
          signal: reqCtrl.signal,
        });
        clearTimeout(connectTimer);
        if (response.status === 401) {
          await response.body?.cancel().catch(() => undefined);
          opts.signal.removeEventListener('abort', onParentAbort);
          terminalStatus = 401;
          break;
        }
        if (response.status === 403 || response.status === 404 || response.status === 405 || response.status === 501) {
          await response.body?.cancel().catch(() => undefined);
          opts.signal.removeEventListener('abort', onParentAbort);
          terminalStatus = response.status;
          break;
        }
        if (response.status >= 500) {
          await response.body?.cancel().catch(() => undefined);
          opts.signal.removeEventListener('abort', onParentAbort);
          lastError = new Error(`HTTP ${response.status}`);
          continue;
        }
        const mediaType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
        if (response.status !== 200 || !response.body || mediaType !== 'text/event-stream') {
          await response.body?.cancel().catch(() => undefined);
          opts.signal.removeEventListener('abort', onParentAbort);
          lastError = new Error(`Unexpected SSE response (${response.status} ${mediaType ?? ''})`);
          continue;
        }
        connectedResponse = response;
        connectedBaseUrl = candidateBase;
        // Keep reqCtrl wired to parent abort for stream duration.
        const streamCtx: SseSessionContext = {
          baseUrl: connectedBaseUrl,
          token: target.token,
          accountId: target.accountId,
          deviceId: target.deviceId,
          signal: reqCtrl.signal,
        };
        const openedAt = Date.now();
        try {
          await readSseStream(connectedResponse.body!, streamCtx.signal, (frame) =>
            opts.onFrame(frame, streamCtx),
          );
        } finally {
          opts.signal.removeEventListener('abort', onParentAbort);
          reqCtrl.abort();
          if (Date.now() - openedAt >= STABLE_STREAM_MS) {
            retryMs = FIRST_RETRY_MS;
          }
          opts.onDisconnected?.();
        }
        break;
      } catch (err) {
        clearTimeout(connectTimer);
        opts.signal.removeEventListener('abort', onParentAbort);
        lastError = err;
        if (opts.signal.aborted) return;
      }
    }

    if (terminalStatus === 401) {
      opts.onUnauthorized?.(target.accountId);
      return;
    }
    if (terminalStatus !== null) {
      opts.onUnsupported?.(terminalStatus);
      return;
    }
    if (!connectedResponse && lastError && opts.signal.aborted) {
      return;
    }
    if (opts.signal.aborted) return;
    await sleepAbortable(retryMs, opts.signal);
    retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
  }
}

interface DownloadSession {
  targetPath: string;
  identity: string;
  timer: ReturnType<typeof setTimeout> | null;
}

interface UploadSession {
  handle: fs.FileHandle | null;
  partPath: string;
  targetPath: string;
  offset: number;
  hash: crypto.Hash;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface LegacyHostComputerBridgeOptions {
  driver: CuaDriver;
  hostBridge: HostBridge;
  permissionStore?: LocalPermissionStore;
  pluginHost?: PluginHost;
  userDataDir?: string;
  localRoot?: string;
  approvedRoots?: string[];
  label?: string;
  platform?: DesktopPlatform;
  onUnauthorized?: (accountId: string) => void;
}

/**
 * Connects RokBot Desktop to a Legacy Host using both Legacy Host provider protocols:
 * 1) `/desktop-capabilities/requests` + `/desktop-capabilities/responses` (GUI/CUA & plugins)
 * 2) `/local-exec/requests` + `/local-exec/responses` (shell/file execution & chunked transfers)
 */
export class LegacyHostComputerBridge {
  private readonly driver: CuaDriver;
  private readonly hostBridge: HostBridge;
  private readonly permissionStore?: LocalPermissionStore;
  private readonly pluginHost?: PluginHost;
  private pluginsInitialized = false;
  private readonly userDataDir?: string;
  private readonly localRoot: string;
  private readonly approvedRoots: string[];
  private readonly terminalsFolder: string;
  private readonly label: string;
  private readonly platform: DesktopPlatform;
  private readonly onUnauthorized?: (accountId: string) => void;

  private abortCtrl: AbortController | null = null;
  private running = false;
  private consumedHostApprovals = new Set<string>();

  // Capabilities channel state
  private capProviderId: string | null = null;
  private capSession: SseSessionContext | null = null;
  private capHeartbeat: ReturnType<typeof setInterval> | null = null;
  private capInflight = new Map<string, AbortController>();

  // Local-exec channel state
  private execProviderId: string | null = null;
  private execSession: SseSessionContext | null = null;
  private execHeartbeat: ReturnType<typeof setInterval> | null = null;
  private execInflight = new Map<string, { controller: AbortController; child?: ChildProcess }>();
  private downloads = new Map<string, DownloadSession>();
  private uploads = new Map<string, UploadSession>();

  constructor(options: LegacyHostComputerBridgeOptions) {
    this.driver = options.driver;
    this.hostBridge = options.hostBridge;
    this.permissionStore = options.permissionStore;
    this.userDataDir = options.userDataDir;
    this.pluginHost =
      options.pluginHost ??
      (options.userDataDir ? new PluginHost(path.join(options.userDataDir, 'plugins')) : undefined);
    this.platform = options.platform ?? options.driver.getPlatform();
    const baseExecDir = options.userDataDir
      ? path.join(options.userDataDir, 'local-exec')
      : path.join(os.tmpdir(), 'rokbot-local-exec');
    this.localRoot = options.localRoot ?? path.join(baseExecDir, 'workspace');
    this.approvedRoots = Array.isArray(options.approvedRoots)
      ? options.approvedRoots.map((r) => path.resolve(r))
      : [];
    this.terminalsFolder = path.join(this.localRoot, 'terminals');
    this.label = options.label ?? os.hostname() ?? 'RokBot Desktop';
    this.onUnauthorized = options.onUnauthorized;
  }

  isRunning(): boolean {
    return this.running;
  }

  isCapabilitiesConnected(): boolean {
    return Boolean(this.capProviderId && this.running);
  }

  isLocalExecConnected(): boolean {
    return Boolean(this.execProviderId && this.running);
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const ctrl = new AbortController();
    this.abortCtrl = ctrl;

    void this.ensureWorkspaceDirs().catch(() => undefined);

    const capEndpoint =
      this.platform === 'darwin'
        ? '/desktop-capabilities/requests'
        : `/desktop-capabilities/requests?platform=${encodeURIComponent(this.platform)}`;

    void runLegacySseChannel({
      hostBridge: this.hostBridge,
      endpoint: capEndpoint,
      signal: ctrl.signal,
      onFrame: (frame, ctx) => this.handleCapFrame(frame, ctx),
      onDisconnected: () => this.clearCapabilitiesSession(),
      onUnauthorized: (accountId) => {
        this.clearCapabilitiesSession();
        this.onUnauthorized?.(accountId);
      },
    });

    void runLegacySseChannel({
      hostBridge: this.hostBridge,
      endpoint: '/local-exec/requests',
      signal: ctrl.signal,
      onFrame: (frame, ctx) => this.handleExecFrame(frame, ctx),
      onDisconnected: () => this.clearExecSession(),
      onUnauthorized: (accountId) => {
        this.clearExecSession();
        this.onUnauthorized?.(accountId);
      },
    });
  }

  stop(): void {
    this.running = false;
    if (this.abortCtrl) {
      this.abortCtrl.abort();
      this.abortCtrl = null;
    }
    this.clearCapabilitiesSession();
    this.clearExecSession();
    this.cleanupAllDownloads();
    void this.cleanupAllUploads();
  }

  async refreshCatalog(): Promise<boolean> {
    if (!this.running || !this.capProviderId || !this.capSession) return false;
    await this.sendCapabilitiesHello(this.capProviderId, this.capSession);
    return true;
  }

  private async ensureWorkspaceDirs(): Promise<void> {
    await fs.mkdir(this.localRoot, { recursive: true, mode: 0o700 });
    await fs.mkdir(this.terminalsFolder, { recursive: true, mode: 0o700 });
  }

  private clearCapabilitiesSession(): void {
    if (this.capHeartbeat) {
      clearInterval(this.capHeartbeat);
      this.capHeartbeat = null;
    }
    this.capProviderId = null;
    this.capSession = null;
    for (const ctrl of this.capInflight.values()) {
      ctrl.abort();
    }
    this.capInflight.clear();
  }

  private clearExecSession(): void {
    if (this.execHeartbeat) {
      clearInterval(this.execHeartbeat);
      this.execHeartbeat = null;
    }
    this.execProviderId = null;
    this.execSession = null;
    for (const entry of this.execInflight.values()) {
      entry.controller.abort();
      if (entry.child) killProcessTree(entry.child, 'SIGTERM');
    }
    this.execInflight.clear();
  }

  private async postJsonFrames(
    ctx: SseSessionContext,
    endpoint: string,
    providerId: string,
    frames: Array<Record<string, unknown>>,
  ): Promise<void> {
    if (!providerId || ctx.signal.aborted || !this.running) return;
    const fetchImpl = this.hostBridge.getFetchImpl();
    const res = await fetchImpl(`${ctx.baseUrl}${endpoint}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ctx.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ providerId, frames }),
      redirect: 'error',
      signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(15_000)]),
    });
    await res.body?.cancel().catch(() => undefined);
    if (!res.ok) {
      throw makeHttpError(`Legacy provider POST ${endpoint} HTTP ${res.status}`, res.status);
    }
  }

  /* ======================== Channel A: Desktop Capabilities ======================== */

  private async ensurePluginsLoaded(): Promise<void> {
    if (!this.pluginHost || this.pluginsInitialized) return;
    this.pluginsInitialized = true;
    await this.pluginHost.reload().catch(() => undefined);
  }

  private async sendCapabilitiesHello(providerId: string, ctx: SseSessionContext): Promise<void> {
    await this.ensurePluginsLoaded();
    const fullTools = buildLegacyToolCatalog();
    const plugins = await buildLegacyPluginDescriptors(this.driver, this.pluginHost);
    const stripHints = (tools: LegacyToolSchema[]) =>
      tools.map(({ hints: _hints, ...rest }) => rest);

    const tiers: Array<Record<string, unknown>> = [
      { kind: 'hello', label: this.label, tools: fullTools, plugins },
      { kind: 'hello', label: this.label, tools: stripHints(fullTools).slice(0, 32) },
      { kind: 'hello', label: this.label, tools: buildLegacyFallbackComputerTools() },
    ];

    for (let i = 0; i < tiers.length; i += 1) {
      try {
        await this.postJsonFrames(ctx, '/desktop-capabilities/responses', providerId, [tiers[i]!]);
        return;
      } catch (err) {
        const status = (err as HttpStatusError)?.status;
        if ((status !== 400 && status !== 413) || i === tiers.length - 1) {
          throw err;
        }
      }
    }
  }

  private async handleCapFrame(frame: Record<string, unknown>, ctx: SseSessionContext): Promise<void> {
    const kind = String(frame.kind ?? '');
    if (kind === 'welcome') {
      const providerId = typeof frame.providerId === 'string' ? frame.providerId : '';
      if (!providerId) return;
      this.clearCapabilitiesSession();
      this.capProviderId = providerId;
      this.capSession = ctx;
      await this.sendCapabilitiesHello(providerId, ctx);
      this.capHeartbeat = setInterval(() => {
        if (this.capProviderId === providerId && this.capSession === ctx) {
          void this.postJsonFrames(ctx, '/desktop-capabilities/responses', providerId, [{ kind: 'ping' }]).catch(
            () => undefined,
          );
        }
      }, CAPABILITIES_HEARTBEAT_MS);
      this.capHeartbeat.unref?.();
      return;
    }

    if (kind === 'cancel') {
      const requestId = typeof frame.requestId === 'string' ? frame.requestId : '';
      if (requestId) {
        this.capInflight.get(requestId)?.abort();
      }
      return;
    }

    const providerId = this.capProviderId;
    if (!providerId) return;

    if (kind === 'call') {
      const requestId = typeof frame.requestId === 'string' ? frame.requestId : '';
      if (!requestId || this.capInflight.has(requestId)) return;
      const callCtrl = new AbortController();
      this.capInflight.set(requestId, callCtrl);
      void this.executeCapCall(frame, providerId, ctx, callCtrl.signal)
        .then((outcome) =>
          this.postJsonFrames(ctx, '/desktop-capabilities/responses', providerId, [
            { kind: 'result', requestId, outcome },
          ]),
        )
        .catch(() => undefined)
        .finally(() => {
          this.capInflight.delete(requestId);
        });
      return;
    }

    if (kind === 'plugin_command') {
      const requestId = typeof frame.requestId === 'string' ? frame.requestId : '';
      if (!requestId || this.capInflight.has(requestId)) return;
      const cmdCtrl = new AbortController();
      this.capInflight.set(requestId, cmdCtrl);
      void this.executePluginCommand(frame, { failClosedWithoutPermissionStore: true })
        .then(
          (data) =>
            this.postJsonFrames(ctx, '/desktop-capabilities/responses', providerId, [
              { kind: 'plugin_command_result', requestId, ok: true, data },
            ]),
          (err) =>
            this.postJsonFrames(ctx, '/desktop-capabilities/responses', providerId, [
              {
                kind: 'plugin_command_result',
                requestId,
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              },
            ]),
        )
        .catch(() => undefined)
        .finally(() => {
          this.capInflight.delete(requestId);
        });
    }
  }

  private async executeCapCall(
    frame: Record<string, unknown>,
    _providerId: string,
    _ctx: SseSessionContext,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const rawToolId = String(frame.toolId ?? '');
    const mappedTool = LEGACY_TOOL_TO_CUA[rawToolId] ?? rawToolId;
    const rawArgs =
      frame.arguments && typeof frame.arguments === 'object' && !Array.isArray(frame.arguments)
        ? (frame.arguments as Record<string, unknown>)
        : {};
    const normalizedArgs = normalizeLegacyCuaArgs(rawArgs);
    const approvalId = typeof frame.approvalId === 'string' ? frame.approvalId : undefined;
    const authorizedApp = typeof frame.authorizedApp === 'string' ? frame.authorizedApp : undefined;
    const appTarget =
      authorizedApp ||
      (typeof normalizedArgs.appName === 'string' && normalizedArgs.appName.trim()) ||
      (typeof normalizedArgs.path === 'string' && normalizedArgs.path.trim()) ||
      undefined;

    const isMutating = !NON_MUTATING_CUA_TOOLS.has(rawToolId) &&
      (MUTATING_CUA_ACTIONS.has(mappedTool) || !NON_MUTATING_CUA_TOOLS.has(mappedTool));

    const authz = await checkLegacyAuthorization({
      permissionStore: this.permissionStore,
      approvalId,
      isMutating,
      tool: mappedTool,
      target: appTarget,
      appName: typeof normalizedArgs.appName === 'string' ? normalizedArgs.appName : undefined,
      consumedHostApprovals: this.consumedHostApprovals,
    });
    if (authz.status === 'denied') {
      return { status: 'failed', error: authz.error || 'Action denied by desktop policy.' };
    }
    if (authz.status === 'ask') {
      return {
        status: 'ask',
        app: {
          bundleId: appTarget || 'desktop.gui',
          name: appTarget || 'Desktop',
        },
      };
    }

    if (signal.aborted) {
      return { status: 'failed', error: 'Computer call cancelled' };
    }

    const agentId =
      typeof frame.agentId === 'string' && frame.agentId.trim() ? frame.agentId.trim() : undefined;
    const conversationAgentId =
      typeof frame.conversationAgentId === 'string' && frame.conversationAgentId.trim()
        ? frame.conversationAgentId.trim()
        : undefined;

    try {
      const output = await this.driver.executeCommand(rawToolId, normalizedArgs, {
        skipPermissionCheck: true,
        ...(agentId ? { agentId } : {}),
        ...(conversationAgentId ? { conversationAgentId } : {}),
      });
      if (typeof output.screenshotBase64 === 'string' && output.screenshotBase64.length > 0) {
        const meta: Record<string, unknown> = { ...output };
        delete meta.screenshotBase64;
        delete meta.dataUrl;
        const mimeType = typeof output.mimeType === 'string' ? output.mimeType : 'image/png';
        return {
          status: 'done',
          outputJson: JSON.stringify({
            isError: false,
            content: [
              { type: 'text', text: JSON.stringify(meta) },
              { type: 'image', data: output.screenshotBase64, mimeType },
            ],
          }),
        };
      }
      return {
        status: 'done',
        outputJson: JSON.stringify({
          isError: false,
          content: [{ type: 'text', text: JSON.stringify(output) }],
        }),
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/screen recording|accessibility|permission.*denied/i.test(message)) {
        return { status: 'needs_permission', permissionHelp: CUA_PERMISSION_HELP };
      }
      return { status: 'failed', error: message };
    }
  }

  private async authorizePluginCommand(args: {
    approvalId?: string;
    isMutating: boolean;
    tool: string;
    target: string;
    allowWhenNever?: boolean;
    failClosedWithoutPermissionStore?: boolean;
  }): Promise<void> {
    if (!this.permissionStore) {
      if (args.failClosedWithoutPermissionStore && args.isMutating) {
        throw new Error(`Approval required for plugin command (${args.tool}: ${args.target}).`);
      }
      return;
    }
    const mode = await this.permissionStore.getPermission();
    if (mode === 'never') {
      if (args.allowWhenNever && !args.isMutating) {
        return;
      }
      throw new Error(
        'Execution on this computer is disabled (Settings → Bot → Execution on Local Computer is set to "Never").',
      );
    }
    if (mode === 'always' || !args.isMutating) {
      return;
    }
    const authz = await checkLegacyAuthorization({
      permissionStore: this.permissionStore,
      approvalId: args.approvalId,
      isMutating: true,
      tool: args.tool,
      target: args.target,
      consumedHostApprovals: this.consumedHostApprovals,
    });
    if (authz.status !== 'allowed') {
      throw new Error(
        authz.error || `Approval required for plugin command (${args.tool}: ${args.target}).`,
      );
    }
  }

  private async executePluginCommand(
    frame: Record<string, unknown>,
    opts?: { failClosedWithoutPermissionStore?: boolean },
  ): Promise<unknown> {
    const pluginId = String(frame.pluginId ?? '');
    const command = String(frame.command ?? '');
    const args =
      frame.args && typeof frame.args === 'object' && !Array.isArray(frame.args)
        ? (frame.args as Record<string, unknown>)
        : {};
    const approvalId =
      typeof frame.approvalId === 'string'
        ? frame.approvalId
        : typeof args.approvalId === 'string'
          ? args.approvalId
          : undefined;
    const failClosedWithoutPermissionStore = opts?.failClosedWithoutPermissionStore === true;

    if (pluginId === '__host__') {
      if (command === 'list' || command === 'status') {
        await this.ensurePluginsLoaded();
        const plugins = await buildLegacyPluginDescriptors(this.driver, this.pluginHost);
        return { plugins };
      }
      if (command === 'reload') {
        await this.authorizePluginCommand({
          approvalId,
          isMutating: false,
          tool: 'plugin_command',
          target: '__host__:reload',
          allowWhenNever: false,
          failClosedWithoutPermissionStore,
        });
        if (this.pluginHost) {
          this.pluginsInitialized = true;
          await this.pluginHost.reload();
        }
        const plugins = await buildLegacyPluginDescriptors(this.driver, this.pluginHost);
        return { plugins };
      }
      if (command === 'plugin.install') {
        if (!this.pluginHost) throw new Error('PluginHost unavailable');
        await this.authorizePluginCommand({
          approvalId,
          isMutating: true,
          tool: 'plugin_command',
          target: '__host__:plugin.install',
          failClosedWithoutPermissionStore,
        });
        const res = await this.pluginHost.installBundle(args as unknown as InstallPluginBundleInput);
        this.pluginsInitialized = true;
        await this.refreshCatalog().catch(() => undefined);
        return res;
      }
      if (command === 'plugin.uninstall') {
        if (!this.pluginHost) throw new Error('PluginHost unavailable');
        const targetPluginId = String(args.pluginId ?? args.id ?? '');
        await this.authorizePluginCommand({
          approvalId,
          isMutating: true,
          tool: 'plugin_command',
          target: targetPluginId ? `__host__:plugin.uninstall:${targetPluginId}` : '__host__:plugin.uninstall',
          failClosedWithoutPermissionStore,
        });
        const res = await this.pluginHost.uninstallPlugin(targetPluginId);
        this.pluginsInitialized = true;
        await this.refreshCatalog().catch(() => undefined);
        return res;
      }
      if (command === 'plugin.toggle') {
        if (!this.pluginHost) throw new Error('PluginHost unavailable');
        const targetPluginId = String(args.pluginId ?? args.id ?? '');
        await this.authorizePluginCommand({
          approvalId,
          isMutating: true,
          tool: 'plugin_command',
          target: targetPluginId ? `__host__:plugin.toggle:${targetPluginId}` : '__host__:plugin.toggle',
          failClosedWithoutPermissionStore,
        });
        const res = await this.pluginHost.togglePlugin(
          targetPluginId,
          Boolean(args.enabled),
        );
        this.pluginsInitialized = true;
        await this.refreshCatalog().catch(() => undefined);
        return res;
      }
      if (command === 'plugin.uiAsset' || command === 'ui.asset') {
        if (!this.pluginHost) throw new Error('PluginHost unavailable');
        const targetPluginId = String(args.pluginId ?? args.id ?? '');
        await this.authorizePluginCommand({
          approvalId,
          isMutating: false,
          tool: 'plugin_command',
          target: targetPluginId ? `__host__:${command}:${targetPluginId}` : `__host__:${command}`,
          allowWhenNever: false,
          failClosedWithoutPermissionStore,
        });
        await this.ensurePluginsLoaded();
        return await this.pluginHost.readUiAsset(
          targetPluginId,
          typeof args.path === 'string' ? args.path : undefined,
        );
      }
      throw new Error(`Unsupported __host__ plugin command: ${command}`);
    }

    if (pluginId === CUA_PLUGIN_ID) {
      if (command === 'status' || command === 'getStatus') {
        return await this.driver.getStatus();
      }
      if (command === 'action') {
        const actionId = String(args.actionId ?? args.action ?? '');
        if (actionId === 'reload') {
          await this.authorizePluginCommand({
            approvalId,
            isMutating: false,
            tool: 'plugin_command',
            target: `${CUA_PLUGIN_ID}:${actionId}`,
            allowWhenNever: false,
            failClosedWithoutPermissionStore,
          });
          await this.refreshCatalog().catch(() => undefined);
          return await this.driver.getStatus();
        }
        if (actionId === 'open-permissions') {
          await this.authorizePluginCommand({
            approvalId,
            isMutating: true,
            tool: 'plugin_command',
            target: `${CUA_PLUGIN_ID}:${actionId}`,
            failClosedWithoutPermissionStore,
          });
          const kind = args.kind === 'screenRecording' ? 'screenRecording' : 'accessibility';
          const opened = await this.driver.openPermissionSettings(kind);
          return { opened };
        }
        if (actionId === 'emergency-stop') {
          await this.authorizePluginCommand({
            approvalId,
            isMutating: true,
            tool: 'plugin_command',
            target: `${CUA_PLUGIN_ID}:${actionId}`,
            failClosedWithoutPermissionStore,
          });
          return await this.driver.emergencyStop('plugin-command');
        }
        if (actionId === 'reset-emergency-stop') {
          await this.authorizePluginCommand({
            approvalId,
            isMutating: true,
            tool: 'plugin_command',
            target: `${CUA_PLUGIN_ID}:${actionId}`,
            failClosedWithoutPermissionStore,
          });
          return await this.driver.resetEmergencyStop();
        }
        if (actionId === 'toggle') {
          await this.authorizePluginCommand({
            approvalId,
            isMutating: true,
            tool: 'plugin_command',
            target: `${CUA_PLUGIN_ID}:${actionId}`,
            failClosedWithoutPermissionStore,
          });
          const next = Boolean(args.enabled);
          const snap = await this.driver.setEnabled(next);
          await this.refreshCatalog().catch(() => undefined);
          return snap;
        }
        throw new Error(`Unsupported cua-driver action: ${actionId}`);
      }
      throw new Error(`Unsupported cua-driver command: ${command}`);
    }

    if (this.pluginHost) {
      await this.ensurePluginsLoaded();
      if (command === 'action') {
        const actionId = String(args.actionId ?? args.action ?? '');
        await this.authorizePluginCommand({
          approvalId,
          isMutating: true,
          tool: 'plugin_command',
          target: actionId ? `${pluginId}:${actionId}` : pluginId,
          failClosedWithoutPermissionStore,
        });
        return await this.pluginHost.runAction(
          pluginId,
          actionId,
          args.payload ?? args,
        );
      }
      if (command === 'tool' || command === 'callTool') {
        const toolName = String(args.tool ?? args.name ?? '');
        const listed = this.pluginHost.listPublic?.() ?? [];
        const pluginInfo = listed.find((p) => p.id === pluginId);
        const toolInfo = pluginInfo?.tools?.find(
          (t) => t.name === toolName || t.namespacedName === toolName,
        );
        const isMutating = toolInfo?.readOnlyHint !== true;
        await this.authorizePluginCommand({
          approvalId,
          isMutating,
          tool: 'plugin_command',
          target: toolName ? `${pluginId}:${toolName}` : pluginId,
          allowWhenNever: false,
          failClosedWithoutPermissionStore,
        });
        return await this.pluginHost.callTool(
          pluginId,
          toolName,
          args.input ?? args.args ?? {},
        );
      }
      if (command === 'ui.asset') {
        await this.authorizePluginCommand({
          approvalId,
          isMutating: false,
          tool: 'plugin_command',
          target: `${pluginId}:ui.asset`,
          allowWhenNever: false,
          failClosedWithoutPermissionStore,
        });
        return await this.pluginHost.readUiAsset(
          pluginId,
          typeof args.path === 'string' ? args.path : undefined,
        );
      }
      if (command === 'status' || command === 'getStatus') {
        const found = this.pluginHost.listInstalled().find((p) => p.id === pluginId);
        if (found) return found;
      }
    }

    throw new Error(`Unknown plugin: ${pluginId}`);
  }

  /* ======================== Channel B: Local Execution ======================== */

  private async handleExecFrame(frame: Record<string, unknown>, ctx: SseSessionContext): Promise<void> {
    const kind = String(frame.kind ?? '');
    if (kind === 'welcome') {
      const providerId = typeof frame.providerId === 'string' ? frame.providerId : '';
      if (!providerId) return;
      this.clearExecSession();
      this.execProviderId = providerId;
      this.execSession = ctx;
      await this.ensureWorkspaceDirs().catch(() => undefined);
      const computerId = computeLegacyMachineId(this.platform, ctx.deviceId);
      await this.postJsonFrames(ctx, '/local-exec/responses', providerId, [
        {
          kind: 'hello',
          computerId,
          label: this.label,
          localRoot: this.localRoot,
          terminalsFolder: this.terminalsFolder,
          supervised: true,
          variant: ROKBOT_CHUNKED_VARIANT_TOKEN,
          capabilities: { messagesOp: false },
        },
      ]);
      this.execHeartbeat = setInterval(() => {
        if (this.execProviderId === providerId && this.execSession === ctx) {
          void this.postJsonFrames(ctx, '/local-exec/responses', providerId, [
            { kind: 'ping', supervised: true },
          ]).catch(() => undefined);
        }
      }, LOCAL_EXEC_HEARTBEAT_MS);
      this.execHeartbeat.unref?.();
      return;
    }

    if (kind === 'cancel') {
      const requestId = typeof frame.requestId === 'string' ? frame.requestId : '';
      const entry = requestId ? this.execInflight.get(requestId) : undefined;
      if (entry) {
        entry.controller.abort();
        if (entry.child) killProcessTree(entry.child, 'SIGTERM');
      }
      return;
    }

    const providerId = this.execProviderId;
    if (!providerId) return;

    const requestId = typeof frame.requestId === 'string' ? frame.requestId : '';
    if (!requestId) return;

    if (
      kind === 'file-read-chunk' ||
      kind === 'file-hash' ||
      kind === 'file-write-begin' ||
      kind === 'file-write-chunk' ||
      kind === 'file-write-commit' ||
      kind === 'file-write-abort'
    ) {
      void this.handleChunkedTransfer(frame, requestId, providerId, ctx);
      return;
    }

    if (kind === 'download') {
      void this.handleSingleDownload(frame, requestId, providerId, ctx);
      return;
    }

    if (kind === 'upload') {
      void this.handleSingleUpload(frame, requestId, providerId, ctx);
      return;
    }

    if (kind === 'exec') {
      if (this.execInflight.has(requestId)) return;
      const entry: { controller: AbortController; child?: ChildProcess } = {
        controller: new AbortController(),
      };
      this.execInflight.set(requestId, entry);
      void this.handleExecRequest(frame, requestId, providerId, ctx, entry)
        .catch(() => undefined)
        .finally(() => {
          this.execInflight.delete(requestId);
        });
    }
  }

  private async postExecThrow(
    ctx: SseSessionContext,
    providerId: string,
    requestId: string,
    id: number,
    error: string,
  ): Promise<void> {
    await this.postJsonFrames(ctx, '/local-exec/responses', providerId, [
      { kind: 'control', requestId, message: { throw: { id, error } } },
    ]).catch(() => undefined);
  }

  private async checkReadPathAndAuth(
    rawPath: string,
    tool: string,
    approvalId: string | undefined,
  ): Promise<{ resolved: string; real: string; inWorkspace: boolean }> {
    const hasExplicitApproval = isHostApprovalToken(approvalId);
    const { resolved, real, inWorkspace } = await resolveWorkspacePath(this.localRoot, rawPath, {
      confineToRoot: false,
      approvedRoots: this.approvedRoots,
      userDataDir: this.userDataDir,
      actionVerb: 'read',
    });
    if (!inWorkspace) {
      if (!this.permissionStore && !hasExplicitApproval) {
        throw new Error(`Refused to ${tool} ${rawPath}: path is outside workspace and requires approval.`);
      }
      const authz = await checkLegacyAuthorization({
        permissionStore: this.permissionStore,
        approvalId,
        isMutating: true,
        tool,
        target: rawPath,
        consumedHostApprovals: this.consumedHostApprovals,
      });
      if (authz.status !== 'allowed') {
        throw new Error(authz.error || `Approval required to access ${rawPath} outside workspace.`);
      }
    }
    return { resolved, real, inWorkspace };
  }

  private async handleExecRequest(
    frame: Record<string, unknown>,
    requestId: string,
    providerId: string,
    ctx: SseSessionContext,
    entry: { controller: AbortController; child?: ChildProcess },
  ): Promise<void> {
    const serverMessage =
      frame.serverMessage && typeof frame.serverMessage === 'object'
        ? (frame.serverMessage as Record<string, unknown>)
        : {};
    const id = typeof serverMessage.id === 'number' ? serverMessage.id : 0;
    const approvalId = typeof frame.approvalId === 'string' ? frame.approvalId : undefined;
    const hasExplicitApproval = isHostApprovalToken(approvalId);
    const desc = describeExecServerMessage(serverMessage);

    const authz = await checkLegacyAuthorization({
      permissionStore: this.permissionStore,
      approvalId,
      isMutating: desc.isMutating,
      tool: desc.tool,
      target: desc.target,
      consumedHostApprovals: this.consumedHostApprovals,
    });
    if (authz.status !== 'allowed') {
      await this.postExecThrow(
        ctx,
        providerId,
        requestId,
        id,
        authz.error || 'Not approved for local execution on this computer.',
      );
      return;
    }

    if (serverMessage.shellStreamArgs && typeof serverMessage.shellStreamArgs === 'object') {
      await this.runShellStream(
        serverMessage.shellStreamArgs as Record<string, unknown>,
        id,
        requestId,
        providerId,
        ctx,
        entry,
        hasExplicitApproval,
      );
      return;
    }
    if (serverMessage.shellArgs && typeof serverMessage.shellArgs === 'object') {
      await this.runShellOneshot(
        serverMessage.shellArgs as Record<string, unknown>,
        id,
        requestId,
        providerId,
        ctx,
        entry,
        hasExplicitApproval,
      );
      return;
    }
    if (serverMessage.readArgs && typeof serverMessage.readArgs === 'object') {
      await this.runReadArgs(
        serverMessage.readArgs as Record<string, unknown>,
        'readResult',
        id,
        requestId,
        providerId,
        ctx,
        approvalId,
      );
      return;
    }
    if (serverMessage.redactedReadArgs && typeof serverMessage.redactedReadArgs === 'object') {
      await this.runReadArgs(
        serverMessage.redactedReadArgs as Record<string, unknown>,
        'redactedReadResult',
        id,
        requestId,
        providerId,
        ctx,
        approvalId,
      );
      return;
    }
    if (serverMessage.writeArgs && typeof serverMessage.writeArgs === 'object') {
      await this.runWriteArgs(
        serverMessage.writeArgs as Record<string, unknown>,
        id,
        requestId,
        providerId,
        ctx,
        hasExplicitApproval,
      );
      return;
    }
    if (serverMessage.deleteArgs && typeof serverMessage.deleteArgs === 'object') {
      await this.runDeleteArgs(
        serverMessage.deleteArgs as Record<string, unknown>,
        id,
        requestId,
        providerId,
        ctx,
        hasExplicitApproval,
      );
      return;
    }
    if (serverMessage.lsArgs && typeof serverMessage.lsArgs === 'object') {
      await this.runLsArgs(
        serverMessage.lsArgs as Record<string, unknown>,
        id,
        requestId,
        providerId,
        ctx,
        approvalId,
      );
      return;
    }
    if (serverMessage.grepArgs && typeof serverMessage.grepArgs === 'object') {
      await this.runGrepArgs(
        serverMessage.grepArgs as Record<string, unknown>,
        id,
        requestId,
        providerId,
        ctx,
        entry.controller.signal,
        approvalId,
      );
      return;
    }

    await this.postExecThrow(ctx, providerId, requestId, id, 'Unsupported local-exec request on RokBot Desktop');
  }

  private async runShellStream(
    args: Record<string, unknown>,
    id: number,
    requestId: string,
    providerId: string,
    ctx: SseSessionContext,
    entry: { controller: AbortController; child?: ChildProcess },
    hasExplicitApproval: boolean,
  ): Promise<void> {
    const command = String(args.command ?? '');
    const rawCwd = typeof args.workingDirectory === 'string' && args.workingDirectory.trim()
      ? args.workingDirectory.trim()
      : this.localRoot;
    let cwd: string;
    let child: ChildProcess;
    try {
      const permMode = this.permissionStore ? await this.permissionStore.getPermission() : 'ask';
      cwd = await resolveSafeReadPath(this.localRoot, rawCwd, this.userDataDir, {
        approvedRoots: this.approvedRoots,
        allowOutsideWorkspace: hasExplicitApproval || permMode === 'always',
      });
      await this.ensureWorkspaceDirs();
      child = spawnShellCommand(command, cwd, {
        userDataDir: this.userDataDir,
        exemptRoots: [this.localRoot, ...this.approvedRoots],
      });
    } catch (err) {
      await this.postExecThrow(ctx, providerId, requestId, id, err instanceof Error ? err.message : String(err));
      return;
    }

    const timeoutMs =
      typeof args.timeout === 'number' && Number.isFinite(args.timeout) && args.timeout > 0
        ? Math.min(MAX_SHELL_TIMEOUT_MS, Math.max(1_000, Math.round(args.timeout)))
        : DEFAULT_SHELL_TIMEOUT_MS;

    const startedAt = Date.now();
    entry.child = child;

    let totalBytes = 0;
    let aborted = false;
    let abortReason = '';
    const postQueue: Array<Promise<void>> = [];
    const enqueue = (frame: Record<string, unknown>) => {
      const p = this.postJsonFrames(ctx, '/local-exec/responses', providerId, [frame]).catch(() => undefined);
      postQueue.push(p);
    };

    const timer = setTimeout(() => {
      aborted = true;
      abortReason = `Command timed out after ${timeoutMs}ms`;
      killProcessTree(child, 'SIGTERM');
      setTimeout(() => killProcessTree(child, 'SIGKILL'), 1_500).unref?.();
    }, timeoutMs);
    timer.unref?.();

    const onAbort = () => {
      aborted = true;
      abortReason = 'Command cancelled';
      killProcessTree(child, 'SIGTERM');
      setTimeout(() => killProcessTree(child, 'SIGKILL'), 1_500).unref?.();
    };
    entry.controller.signal.addEventListener('abort', onAbort, { once: true });

    const onChunk = (channel: 'stdout' | 'stderr', chunk: Buffer) => {
      if (totalBytes >= MAX_SHELL_OUTPUT_BYTES) return;
      const slice = chunk.length > MAX_SHELL_OUTPUT_BYTES - totalBytes
        ? chunk.subarray(0, MAX_SHELL_OUTPUT_BYTES - totalBytes)
        : chunk;
      totalBytes += slice.length;
      if (slice.length === 0) return;
      enqueue({
        kind: 'client',
        requestId,
        message: { id, shellStream: { [channel]: { data: slice.toString('utf8') } } },
      });
    };

    child.stdout?.on('data', (d: Buffer) => onChunk('stdout', d));
    child.stderr?.on('data', (d: Buffer) => onChunk('stderr', d));

    const exitCode = await new Promise<number>((resolve) => {
      child.once('error', (err) => {
        enqueue({
          kind: 'client',
          requestId,
          message: { id, shellStream: { stderr: { data: err.message } } },
        });
        resolve(1);
      });
      child.once('close', (code) => {
        resolve(typeof code === 'number' ? code : 1);
      });
    });

    clearTimeout(timer);
    entry.controller.signal.removeEventListener('abort', onAbort);
    await Promise.all(postQueue);

    await this.postJsonFrames(ctx, '/local-exec/responses', providerId, [
      {
        kind: 'client',
        requestId,
        message: {
          id,
          shellStream: {
            exit: {
              code: aborted ? 1 : exitCode,
              cwd,
              ...(aborted ? { aborted: true, abortReason } : {}),
              localExecutionTimeMs: Math.max(0, Date.now() - startedAt),
            },
          },
        },
      },
      { kind: 'control', requestId, message: { streamClose: { id } } },
    ]).catch(() => undefined);
  }

  private async runShellOneshot(
    args: Record<string, unknown>,
    id: number,
    requestId: string,
    providerId: string,
    ctx: SseSessionContext,
    entry: { controller: AbortController; child?: ChildProcess },
    hasExplicitApproval: boolean,
  ): Promise<void> {
    const command = String(args.command ?? '');
    const rawCwd = typeof args.workingDirectory === 'string' && args.workingDirectory.trim()
      ? args.workingDirectory.trim()
      : this.localRoot;
    let cwd: string;
    let child: ChildProcess;
    try {
      const permMode = this.permissionStore ? await this.permissionStore.getPermission() : 'ask';
      cwd = await resolveSafeReadPath(this.localRoot, rawCwd, this.userDataDir, {
        approvedRoots: this.approvedRoots,
        allowOutsideWorkspace: hasExplicitApproval || permMode === 'always',
      });
      await this.ensureWorkspaceDirs();
      child = spawnShellCommand(command, cwd, {
        userDataDir: this.userDataDir,
        exemptRoots: [this.localRoot, ...this.approvedRoots],
      });
    } catch (err) {
      await this.postJsonFrames(ctx, '/local-exec/responses', providerId, [
        {
          kind: 'client',
          requestId,
          message: {
            id,
            shellResult: {
              rejected: {
                command,
                workingDirectory: rawCwd,
                reason: err instanceof Error ? err.message : String(err),
              },
            },
          },
        },
        { kind: 'control', requestId, message: { streamClose: { id } } },
      ]).catch(() => undefined);
      return;
    }

    const timeoutMs =
      typeof args.timeout === 'number' && Number.isFinite(args.timeout) && args.timeout > 0
        ? Math.min(MAX_SHELL_TIMEOUT_MS, Math.max(1_000, Math.round(args.timeout)))
        : DEFAULT_SHELL_TIMEOUT_MS;

    const startedAt = Date.now();
    entry.child = child;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalBytes = 0;
    let timedOut = false;
    let aborted = false;

    const append = (arr: Buffer[], chunk: Buffer) => {
      if (totalBytes >= MAX_SHELL_OUTPUT_BYTES) return;
      const take = chunk.length > MAX_SHELL_OUTPUT_BYTES - totalBytes
        ? chunk.subarray(0, MAX_SHELL_OUTPUT_BYTES - totalBytes)
        : chunk;
      totalBytes += take.length;
      if (take.length > 0) arr.push(take);
    };

    child.stdout?.on('data', (d: Buffer) => append(stdoutChunks, d));
    child.stderr?.on('data', (d: Buffer) => append(stderrChunks, d));

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child, 'SIGTERM');
      setTimeout(() => killProcessTree(child, 'SIGKILL'), 1_500).unref?.();
    }, timeoutMs);
    timer.unref?.();

    const onAbort = () => {
      aborted = true;
      killProcessTree(child, 'SIGTERM');
      setTimeout(() => killProcessTree(child, 'SIGKILL'), 1_500).unref?.();
    };
    entry.controller.signal.addEventListener('abort', onAbort, { once: true });

    const outcome = await new Promise<{ exitCode: number; spawnError?: string }>((resolve) => {
      child.once('error', (err) => resolve({ exitCode: 1, spawnError: err.message }));
      child.once('close', (code) => resolve({ exitCode: typeof code === 'number' ? code : 1 }));
    });
    clearTimeout(timer);
    entry.controller.signal.removeEventListener('abort', onAbort);

    const elapsedMs = Math.max(0, Date.now() - startedAt);
    const stdout = Buffer.concat(stdoutChunks).toString('utf8');
    const stderr = Buffer.concat(stderrChunks).toString('utf8');

    let shellResult: Record<string, unknown>;
    if (outcome.spawnError) {
      shellResult = { spawnError: { command, workingDirectory: cwd, error: outcome.spawnError } };
    } else if (timedOut) {
      shellResult = { timeout: { command, workingDirectory: cwd, timeoutMs } };
    } else if (outcome.exitCode === 0 && !aborted) {
      shellResult = {
        success: {
          command,
          workingDirectory: cwd,
          exitCode: 0,
          stdout,
          stderr,
          executionTime: elapsedMs,
          localExecutionTimeMs: elapsedMs,
        },
      };
    } else {
      shellResult = {
        failure: {
          command,
          workingDirectory: cwd,
          exitCode: aborted ? 1 : outcome.exitCode,
          stdout,
          stderr,
          executionTime: elapsedMs,
          localExecutionTimeMs: elapsedMs,
          ...(aborted ? { aborted: true, abortReason: 'cancelled' } : {}),
        },
      };
    }

    await this.postJsonFrames(ctx, '/local-exec/responses', providerId, [
      { kind: 'client', requestId, message: { id, shellResult } },
      { kind: 'control', requestId, message: { streamClose: { id } } },
    ]).catch(() => undefined);
  }

  private async runReadArgs(
    args: Record<string, unknown>,
    resultKey: 'readResult' | 'redactedReadResult',
    id: number,
    requestId: string,
    providerId: string,
    ctx: SseSessionContext,
    approvalId?: string,
  ): Promise<void> {
    const rawPath = String(args.path ?? '');
    let resolved: string;
    try {
      resolved = (await this.checkReadPathAndAuth(rawPath, 'fs.read', approvalId)).resolved;
    } catch (err) {
      await this.postJsonFrames(ctx, '/local-exec/responses', providerId, [
        {
          kind: 'client',
          requestId,
          message: {
            id,
            [resultKey]: {
              rejected: { path: rawPath, reason: err instanceof Error ? err.message : String(err) },
            },
          },
        },
        { kind: 'control', requestId, message: { streamClose: { id } } },
      ]).catch(() => undefined);
      return;
    }

    try {
      const st = await fs.stat(resolved);
      if (!st.isFile()) {
        await this.postJsonFrames(ctx, '/local-exec/responses', providerId, [
          {
            kind: 'client',
            requestId,
            message: {
              id,
              [resultKey]: { invalidFile: { path: resolved, reason: 'Not a regular file' } },
            },
          },
          { kind: 'control', requestId, message: { streamClose: { id } } },
        ]).catch(() => undefined);
        return;
      }
      if (st.size > MAX_READ_BYTES) {
        await this.postJsonFrames(ctx, '/local-exec/responses', providerId, [
          {
            kind: 'client',
            requestId,
            message: {
              id,
              [resultKey]: {
                error: { path: resolved, error: `File exceeds read size limit (${st.size} > ${MAX_READ_BYTES})` },
              },
            },
          },
          { kind: 'control', requestId, message: { streamClose: { id } } },
        ]).catch(() => undefined);
        return;
      }

      const buf = await fs.readFile(resolved);
      const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
      const isBinary = buf.subarray(0, Math.min(8192, buf.length)).includes(0);

      if (isBinary) {
        await this.postJsonFrames(ctx, '/local-exec/responses', providerId, [
          {
            kind: 'client',
            requestId,
            message: {
              id,
              [resultKey]: {
                success: {
                  path: resolved,
                  data: buf.toString('base64'),
                  fileSize: String(st.size),
                  sizeBytes: String(st.size),
                  sha256,
                  truncated: false,
                  rangeApplied: false,
                },
              },
            },
          },
          { kind: 'control', requestId, message: { streamClose: { id } } },
        ]).catch(() => undefined);
        return;
      }

      const fullText = buf.toString('utf8');
      const lines = fullText.split('\n');
      const totalLines = lines.length;
      const offset = typeof args.offset === 'number' && args.offset > 0 ? Math.floor(args.offset) : 1;
      const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.floor(args.limit) : 0;
      const rangeApplied = offset > 1 || limit > 0;
      let content = rangeApplied
        ? lines.slice(offset - 1, limit > 0 ? offset - 1 + limit : undefined).join('\n')
        : fullText;
      let truncated = false;
      const maxChars = typeof args.maxChars === 'number' && args.maxChars > 0 ? Math.floor(args.maxChars) : 0;
      if (maxChars > 0 && content.length > maxChars) {
        content = content.slice(0, maxChars);
        truncated = true;
      }

      await this.postJsonFrames(ctx, '/local-exec/responses', providerId, [
        {
          kind: 'client',
          requestId,
          message: {
            id,
            [resultKey]: {
              success: {
                path: resolved,
                content,
                totalLines,
                fileSize: String(st.size),
                sizeBytes: String(st.size),
                sha256,
                truncated,
                rangeApplied,
              },
            },
          },
        },
        { kind: 'control', requestId, message: { streamClose: { id } } },
      ]).catch(() => undefined);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const body =
        code === 'ENOENT'
          ? { fileNotFound: { path: resolved } }
          : code === 'EACCES' || code === 'EPERM'
            ? { permissionDenied: { path: resolved } }
            : { error: { path: resolved, error: err instanceof Error ? err.message : String(err) } };
      await this.postJsonFrames(ctx, '/local-exec/responses', providerId, [
        { kind: 'client', requestId, message: { id, [resultKey]: body } },
        { kind: 'control', requestId, message: { streamClose: { id } } },
      ]).catch(() => undefined);
    }
  }

  private async runWriteArgs(
    args: Record<string, unknown>,
    id: number,
    requestId: string,
    providerId: string,
    ctx: SseSessionContext,
    hasExplicitApproval: boolean,
  ): Promise<void> {
    const rawPath = String(args.path ?? '');
    let resolved: string;
    try {
      resolved = await resolveSafeWritePath(this.localRoot, rawPath, {
        confineToRoot: !hasExplicitApproval,
        approvedRoots: this.approvedRoots,
        userDataDir: this.userDataDir,
      });
    } catch (err) {
      await this.postJsonFrames(ctx, '/local-exec/responses', providerId, [
        {
          kind: 'client',
          requestId,
          message: {
            id,
            writeResult: {
              rejected: { path: rawPath, reason: err instanceof Error ? err.message : String(err) },
            },
          },
        },
        { kind: 'control', requestId, message: { streamClose: { id } } },
      ]).catch(() => undefined);
      return;
    }

    try {
      const hasBytes = typeof args.fileBytes === 'string' && args.fileBytes.length > 0;
      const data = hasBytes
        ? Buffer.from(args.fileBytes as string, 'base64')
        : Buffer.from(String(args.fileText ?? ''), 'utf8');
      await fs.mkdir(path.dirname(resolved), { recursive: true });
      await fs.writeFile(resolved, data);
      const linesCreated = hasBytes ? 0 : data.toString('utf8').split('\n').length;
      const success: Record<string, unknown> = {
        path: resolved,
        linesCreated,
        fileSize: String(data.length),
      };
      if (args.returnFileContentAfterWrite && !hasBytes) {
        success.fileContentAfterWrite = data.toString('utf8');
      }
      await this.postJsonFrames(ctx, '/local-exec/responses', providerId, [
        { kind: 'client', requestId, message: { id, writeResult: { success } } },
        { kind: 'control', requestId, message: { streamClose: { id } } },
      ]).catch(() => undefined);
    } catch (err) {
      await this.postJsonFrames(ctx, '/local-exec/responses', providerId, [
        {
          kind: 'client',
          requestId,
          message: {
            id,
            writeResult: { error: { path: resolved, error: err instanceof Error ? err.message : String(err) } },
          },
        },
        { kind: 'control', requestId, message: { streamClose: { id } } },
      ]).catch(() => undefined);
    }
  }

  private async runDeleteArgs(
    args: Record<string, unknown>,
    id: number,
    requestId: string,
    providerId: string,
    ctx: SseSessionContext,
    hasExplicitApproval: boolean,
  ): Promise<void> {
    const rawPath = String(args.path ?? '');
    let resolved: string;
    try {
      resolved = await resolveSafeWritePath(this.localRoot, rawPath, {
        confineToRoot: !hasExplicitApproval,
        approvedRoots: this.approvedRoots,
        userDataDir: this.userDataDir,
      });
    } catch (err) {
      await this.postJsonFrames(ctx, '/local-exec/responses', providerId, [
        {
          kind: 'client',
          requestId,
          message: {
            id,
            deleteResult: {
              rejected: { path: rawPath, reason: err instanceof Error ? err.message : String(err) },
            },
          },
        },
        { kind: 'control', requestId, message: { streamClose: { id } } },
      ]).catch(() => undefined);
      return;
    }

    try {
      const st = await fs.stat(resolved);
      if (!st.isFile()) {
        await this.postJsonFrames(ctx, '/local-exec/responses', providerId, [
          {
            kind: 'client',
            requestId,
            message: {
              id,
              deleteResult: { notFile: { path: resolved, actualType: st.isDirectory() ? 'directory' : 'other' } },
            },
          },
          { kind: 'control', requestId, message: { streamClose: { id } } },
        ]).catch(() => undefined);
        return;
      }
      await fs.unlink(resolved);
      await this.postJsonFrames(ctx, '/local-exec/responses', providerId, [
        {
          kind: 'client',
          requestId,
          message: {
            id,
            deleteResult: {
              success: { path: resolved, deletedFile: true, fileSize: String(st.size) },
            },
          },
        },
        { kind: 'control', requestId, message: { streamClose: { id } } },
      ]).catch(() => undefined);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const body =
        code === 'ENOENT'
          ? { fileNotFound: { path: resolved } }
          : { error: { path: resolved, error: err instanceof Error ? err.message : String(err) } };
      await this.postJsonFrames(ctx, '/local-exec/responses', providerId, [
        { kind: 'client', requestId, message: { id, deleteResult: body } },
        { kind: 'control', requestId, message: { streamClose: { id } } },
      ]).catch(() => undefined);
    }
  }

  private async runLsArgs(
    args: Record<string, unknown>,
    id: number,
    requestId: string,
    providerId: string,
    ctx: SseSessionContext,
    approvalId?: string,
  ): Promise<void> {
    const rawPath = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : '.';
    let resolved: string;
    let realRootDir: string;
    try {
      const checked = await this.checkReadPathAndAuth(rawPath, 'fs.ls', approvalId);
      resolved = checked.resolved;
      realRootDir = checked.real;
      await this.ensureWorkspaceDirs();
    } catch (err) {
      await this.postJsonFrames(ctx, '/local-exec/responses', providerId, [
        {
          kind: 'client',
          requestId,
          message: {
            id,
            lsResult: {
              rejected: { path: rawPath, reason: err instanceof Error ? err.message : String(err) },
            },
          },
        },
        { kind: 'control', requestId, message: { streamClose: { id } } },
      ]).catch(() => undefined);
      return;
    }

    const ignoreMatchers = (Array.isArray(args.ignore) ? args.ignore : [])
      .filter((x): x is string => typeof x === 'string' && x.length > 0)
      .map(globToRegExp);
    let visited = 0;

    const buildTree = async (dirPath: string, depth: number): Promise<Record<string, unknown>> => {
      const childrenDirs: Array<Record<string, unknown>> = [];
      const childrenFiles: Array<Record<string, unknown>> = [];
      const extCounts: Record<string, number> = {};
      let numFiles = 0;
      const entries = await fs.readdir(dirPath, { withFileTypes: true }).catch(() => [] as fsSync.Dirent[]);
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const dirent of entries) {
        if (visited >= MAX_LS_ENTRIES) break;
        const name = dirent.name;
        if (ignoreMatchers.some((re) => re.test(name))) continue;
        const full = path.join(dirPath, name);
        if (isProtectedPath(full, this.localRoot, this.userDataDir)) continue;
        if (dirent.isSymbolicLink()) {
          const realEntry = await realpathNearest(full).catch(() => null);
          if (!realEntry || isProtectedPath(realEntry, this.localRoot, this.userDataDir) || !isInsideDir(realRootDir, realEntry)) {
            continue;
          }
        }
        visited += 1;
        if (dirent.isDirectory()) {
          if (depth < MAX_LS_DEPTH && !SKIP_DIRS.has(name)) {
            const sub = await buildTree(full, depth + 1);
            childrenDirs.push(sub);
            numFiles += Number(sub.numFiles ?? 0);
            const subExts = (sub.fullSubtreeExtensionCounts ?? {}) as Record<string, number>;
            for (const [ext, cnt] of Object.entries(subExts)) {
              extCounts[ext] = (extCounts[ext] ?? 0) + cnt;
            }
          } else {
            childrenDirs.push({
              absPath: full,
              childrenDirs: [],
              childrenFiles: [],
              childrenWereProcessed: false,
              fullSubtreeExtensionCounts: {},
              numFiles: 0,
            });
          }
        } else {
          childrenFiles.push({ name });
          numFiles += 1;
          const ext = path.extname(name).toLowerCase() || '(none)';
          extCounts[ext] = (extCounts[ext] ?? 0) + 1;
        }
      }
      return {
        absPath: dirPath,
        childrenDirs,
        childrenFiles,
        childrenWereProcessed: true,
        fullSubtreeExtensionCounts: extCounts,
        numFiles,
      };
    };

    try {
      const directoryTreeRoot = await buildTree(resolved, 0);
      await this.postJsonFrames(ctx, '/local-exec/responses', providerId, [
        { kind: 'client', requestId, message: { id, lsResult: { success: { directoryTreeRoot } } } },
        { kind: 'control', requestId, message: { streamClose: { id } } },
      ]).catch(() => undefined);
    } catch (err) {
      await this.postJsonFrames(ctx, '/local-exec/responses', providerId, [
        {
          kind: 'client',
          requestId,
          message: {
            id,
            lsResult: { error: { path: resolved, error: err instanceof Error ? err.message : String(err) } },
          },
        },
        { kind: 'control', requestId, message: { streamClose: { id } } },
      ]).catch(() => undefined);
    }
  }

  private async runGrepArgs(
    args: Record<string, unknown>,
    id: number,
    requestId: string,
    providerId: string,
    ctx: SseSessionContext,
    signal: AbortSignal,
    approvalId?: string,
  ): Promise<void> {
    const pattern = String(args.pattern ?? '');
    const rawPath = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : '.';
    const outputMode = typeof args.outputMode === 'string' && args.outputMode ? args.outputMode : 'content';
    const caseInsensitive = Boolean(args.caseInsensitive);
    const headLimit = typeof args.headLimit === 'number' && args.headLimit > 0 ? Math.floor(args.headLimit) : 200;
    const contextLines =
      typeof args.context === 'number' && args.context > 0 ? Math.min(10, Math.floor(args.context)) : 0;
    const globRaw = typeof args.glob === 'string' && args.glob.trim() ? args.glob.trim() : '';

    let searchRoot: string;
    let realSearchRoot: string;
    let regex: RegExp;
    let globRe: RegExp | null;
    try {
      const checked = await this.checkReadPathAndAuth(rawPath, 'fs.grep', approvalId);
      searchRoot = checked.resolved;
      realSearchRoot = checked.real;
      regex = compileSafeGrepRegex(pattern, caseInsensitive);
      globRe = globRaw ? globToRegExp(globRaw) : null;
    } catch (err) {
      await this.postJsonFrames(ctx, '/local-exec/responses', providerId, [
        {
          kind: 'client',
          requestId,
          message: {
            id,
            grepResult: { error: { error: err instanceof Error ? err.message : String(err) } },
          },
        },
        { kind: 'control', requestId, message: { streamClose: { id } } },
      ]).catch(() => undefined);
      return;
    }

    const filesToScan: string[] = [];
    const visitedRealDirs = new Set<string>();
    const walk = async (cur: string): Promise<void> => {
      if (signal.aborted || filesToScan.length >= MAX_GREP_FILES) return;
      const lst = await fs.lstat(cur).catch(() => null);
      if (!lst) return;
      let real = cur;
      let targetStat = lst;
      if (lst.isSymbolicLink()) {
        const resolvedReal = await realpathNearest(cur).catch(() => null);
        if (
          !resolvedReal ||
          isProtectedPath(resolvedReal, this.localRoot, this.userDataDir) ||
          !isInsideDir(realSearchRoot, resolvedReal)
        ) {
          return;
        }
        const st = await fs.stat(resolvedReal).catch(() => null);
        if (!st) return;
        real = resolvedReal;
        targetStat = st;
      } else if (isProtectedPath(cur, this.localRoot, this.userDataDir)) {
        return;
      }
      if (targetStat.isFile()) {
        if (!globRe || globRe.test(path.basename(cur)) || globRe.test(path.relative(searchRoot, cur))) {
          filesToScan.push(cur);
        }
        return;
      }
      if (!targetStat.isDirectory()) return;
      const realDir = lst.isSymbolicLink() ? real : await realpathNearest(cur).catch(() => cur);
      if (visitedRealDirs.has(realDir)) return;
      visitedRealDirs.add(realDir);
      const entries = await fs.readdir(cur, { withFileTypes: true }).catch(() => [] as fsSync.Dirent[]);
      for (const e of entries) {
        if (filesToScan.length >= MAX_GREP_FILES || signal.aborted) break;
        if (e.isDirectory() && SKIP_DIRS.has(e.name)) continue;
        await walk(path.join(cur, e.name));
      }
    };
    await walk(searchRoot);

    const fileMatches: Array<{ file: string; matches: Array<Record<string, unknown>> }> = [];
    const filesWithMatches: string[] = [];
    const counts: Array<{ file: string; count: number }> = [];
    let totalMatchedLines = 0;
    let totalLines = 0;
    let truncated = false;

    for (const file of filesToScan) {
      if (signal.aborted) break;
      const st = await fs.stat(file).catch(() => null);
      if (!st || !st.isFile() || st.size > MAX_GREP_FILE_BYTES) continue;
      const buf = await fs.readFile(file).catch(() => null);
      if (!buf || buf.subarray(0, Math.min(4096, buf.length)).includes(0)) continue;
      const lines = buf.toString('utf8').split('\n');
      const matchedIndexes: number[] = [];
      for (let i = 0; i < lines.length; i += 1) {
        if (regex.test(lines[i]!)) matchedIndexes.push(i);
      }
      if (matchedIndexes.length === 0) continue;

      filesWithMatches.push(file);
      counts.push({ file, count: matchedIndexes.length });
      totalMatchedLines += matchedIndexes.length;

      if (outputMode === 'content') {
        const included = new Set<number>();
        for (const idx of matchedIndexes) {
          for (let c = Math.max(0, idx - contextLines); c <= Math.min(lines.length - 1, idx + contextLines); c += 1) {
            included.add(c);
          }
        }
        const matchedSet = new Set(matchedIndexes);
        const sorted = Array.from(included).sort((a, b) => a - b);
        const entries: Array<Record<string, unknown>> = [];
        for (const idx of sorted) {
          if (totalLines >= headLimit) {
            truncated = true;
            break;
          }
          const rawLine = lines[idx] ?? '';
          const contentTruncated = rawLine.length > 500;
          entries.push({
            lineNumber: idx + 1,
            content: contentTruncated ? rawLine.slice(0, 500) : rawLine,
            contentTruncated,
            isContextLine: !matchedSet.has(idx),
          });
          totalLines += 1;
        }
        if (entries.length > 0) {
          fileMatches.push({ file, matches: entries });
        }
        if (truncated) break;
      }
    }

    let modePayload: Record<string, unknown>;
    if (outputMode === 'files_with_matches') {
      const sliced = filesWithMatches.slice(0, headLimit);
      modePayload = {
        files: {
          files: sliced,
          totalFiles: filesWithMatches.length,
          clientTruncated: filesWithMatches.length > headLimit,
          ripgrepTruncated: false,
          headLimitApplied: filesWithMatches.length > headLimit,
          offsetApplied: false,
        },
      };
    } else if (outputMode === 'count') {
      const sliced = counts.slice(0, headLimit);
      modePayload = {
        count: {
          counts: sliced,
          totalFiles: counts.length,
          totalMatches: totalMatchedLines,
          clientTruncated: counts.length > headLimit,
          ripgrepTruncated: false,
          headLimitApplied: counts.length > headLimit,
          offsetApplied: false,
        },
      };
    } else {
      modePayload = {
        content: {
          matches: fileMatches,
          totalLines,
          totalMatchedLines,
          clientTruncated: truncated,
          ripgrepTruncated: false,
          headLimitApplied: truncated,
          offsetApplied: false,
        },
      };
    }

    await this.postJsonFrames(ctx, '/local-exec/responses', providerId, [
      {
        kind: 'client',
        requestId,
        message: {
          id,
          grepResult: {
            success: {
              pattern,
              path: searchRoot,
              outputMode,
              workspaceResults: { [searchRoot]: modePayload },
            },
          },
        },
      },
      { kind: 'control', requestId, message: { streamClose: { id } } },
    ]).catch(() => undefined);
  }

  private async handleSingleDownload(
    frame: Record<string, unknown>,
    requestId: string,
    providerId: string,
    ctx: SseSessionContext,
  ): Promise<void> {
    const rawPath = String(frame.path ?? '');
    const approvalId = typeof frame.approvalId === 'string' ? frame.approvalId : undefined;
    try {
      const baseAuth = await checkLegacyAuthorization({
        permissionStore: this.permissionStore,
        approvalId,
        isMutating: false,
        tool: 'fs.read',
        target: rawPath,
        consumedHostApprovals: this.consumedHostApprovals,
      });
      if (baseAuth.status !== 'allowed') {
        throw new Error(baseAuth.error || 'Not approved');
      }
      const { resolved } = await this.checkReadPathAndAuth(rawPath, 'fs.read', approvalId);
      const data = await fs.readFile(resolved);
      await this.postJsonFrames(ctx, '/local-exec/responses', providerId, [
        { kind: 'file', requestId, bytesBase64: data.toString('base64') },
      ]);
    } catch (err) {
      await this.postJsonFrames(ctx, '/local-exec/responses', providerId, [
        { kind: 'file-error', requestId, error: err instanceof Error ? err.message : String(err) },
      ]).catch(() => undefined);
    }
  }

  private async handleSingleUpload(
    frame: Record<string, unknown>,
    requestId: string,
    providerId: string,
    ctx: SseSessionContext,
  ): Promise<void> {
    const rawPath = String(frame.path ?? '');
    const approvalId = typeof frame.approvalId === 'string' ? frame.approvalId : undefined;
    const hasExplicitApproval = isHostApprovalToken(approvalId);
    try {
      const authz = await checkLegacyAuthorization({
        permissionStore: this.permissionStore,
        approvalId,
        isMutating: true,
        tool: 'fs.write',
        target: rawPath,
        consumedHostApprovals: this.consumedHostApprovals,
      });
      if (authz.status !== 'allowed') {
        throw new Error(authz.error || 'Not approved');
      }
      const resolved = await resolveSafeWritePath(this.localRoot, rawPath, {
        confineToRoot: !hasExplicitApproval,
        approvedRoots: this.approvedRoots,
        userDataDir: this.userDataDir,
      });
      await fs.mkdir(path.dirname(resolved), { recursive: true });
      const buf = typeof frame.bytesBase64 === 'string' ? Buffer.from(frame.bytesBase64, 'base64') : Buffer.alloc(0);
      await fs.writeFile(resolved, buf);
      await this.postJsonFrames(ctx, '/local-exec/responses', providerId, [{ kind: 'file', requestId }]);
    } catch (err) {
      await this.postJsonFrames(ctx, '/local-exec/responses', providerId, [
        { kind: 'file-error', requestId, error: err instanceof Error ? err.message : String(err) },
      ]).catch(() => undefined);
    }
  }

  private cleanupDownload(transferId: string): void {
    const session = this.downloads.get(transferId);
    if (!session) return;
    this.downloads.delete(transferId);
    if (session.timer) clearTimeout(session.timer);
  }

  private cleanupAllDownloads(): void {
    for (const id of [...this.downloads.keys()]) {
      this.cleanupDownload(id);
    }
  }

  private touchDownload(transferId: string, session: DownloadSession): void {
    if (session.timer) clearTimeout(session.timer);
    session.timer = setTimeout(() => this.cleanupDownload(transferId), TRANSFER_IDLE_TIMEOUT_MS);
    session.timer.unref?.();
  }

  private async cleanupUpload(transferId: string): Promise<void> {
    const session = this.uploads.get(transferId);
    if (!session) return;
    this.uploads.delete(transferId);
    if (session.timer) clearTimeout(session.timer);
    await session.handle?.close().catch(() => undefined);
    await fs.rm(session.partPath, { force: true }).catch(() => undefined);
  }

  private async cleanupAllUploads(): Promise<void> {
    const ids = [...this.uploads.keys()];
    await Promise.all(ids.map((id) => this.cleanupUpload(id)));
  }

  private touchUpload(transferId: string, session: UploadSession): void {
    if (session.timer) clearTimeout(session.timer);
    session.timer = setTimeout(() => {
      void this.cleanupUpload(transferId);
    }, TRANSFER_IDLE_TIMEOUT_MS);
    session.timer.unref?.();
  }

  private async handleChunkedTransfer(
    frame: Record<string, unknown>,
    requestId: string,
    providerId: string,
    ctx: SseSessionContext,
  ): Promise<void> {
    const reply = async (payload: Record<string, unknown>) => {
      await this.postJsonFrames(ctx, '/local-exec/responses', providerId, [
        {
          kind: 'client',
          requestId,
          message: { rokbotFileTransfer: true, ...payload },
        },
      ]).catch(() => undefined);
    };

    try {
      const kind = String(frame.kind ?? '');
      const approvalId = typeof frame.approvalId === 'string' ? frame.approvalId : undefined;

      if (kind === 'file-read-chunk') {
        const offset = Number(frame.offset ?? 0);
        const requestedLen = Number(frame.length ?? 0);
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(requestedLen) || requestedLen < 0) {
          await reply({ error: 'Invalid chunk range' });
          return;
        }
        const rawPath = String(frame.path ?? '');
        const baseAuth = await checkLegacyAuthorization({
          permissionStore: this.permissionStore,
          approvalId,
          isMutating: false,
          tool: 'fs.read',
          target: rawPath,
          consumedHostApprovals: this.consumedHostApprovals,
        });
        if (baseAuth.status !== 'allowed') {
          await reply({ error: baseAuth.error || 'Not approved' });
          return;
        }
        const { resolved: preResolved, inWorkspace } = await resolveWorkspacePath(this.localRoot, rawPath, {
          confineToRoot: false,
          approvedRoots: this.approvedRoots,
          userDataDir: this.userDataDir,
          actionVerb: 'read',
        });
        const transferId = typeof frame.transferId === 'string' && frame.transferId ? frame.transferId : null;
        const existing = transferId ? this.downloads.get(transferId) : null;
        const authorizedContinuation = Boolean(existing && existing.targetPath === preResolved && offset > 0);
        if (!authorizedContinuation && !inWorkspace) {
          await this.checkReadPathAndAuth(rawPath, 'fs.read', approvalId);
        }
        const resolved = preResolved;
        const handle = await fs.open(resolved, 'r');
        try {
          const st = await handle.stat();
          if (!st.isFile()) {
            await reply({ error: `Not a regular file: ${rawPath}` });
            return;
          }
          const identity = JSON.stringify([st.dev, st.ino, st.size, st.mtimeMs]);
          if (authorizedContinuation && existing!.identity !== identity) {
            this.cleanupDownload(transferId!);
            await reply({ error: 'Local file changed during transfer' });
            return;
          }
          const toRead = Math.min(requestedLen, MAX_READ_CHUNK_BYTES, Math.max(0, st.size - offset));
          const buf = toRead > 0 ? Buffer.allocUnsafe(toRead) : Buffer.alloc(0);
          let bytesRead = 0;
          while (bytesRead < toRead) {
            const res = await handle.read(buf, bytesRead, toRead - bytesRead, offset + bytesRead);
            if (res.bytesRead === 0) break;
            bytesRead += res.bytesRead;
          }
          const eof = offset + bytesRead >= st.size;
          if (transferId) {
            if (eof) {
              this.cleanupDownload(transferId);
            } else if (authorizedContinuation && existing) {
              this.touchDownload(transferId, existing);
            } else {
              this.cleanupDownload(transferId);
              const dl: DownloadSession = { targetPath: resolved, identity, timer: null };
              this.downloads.set(transferId, dl);
              this.touchDownload(transferId, dl);
            }
          }
          await reply({
            size: st.size,
            identity,
            offset,
            bytesRead,
            bytesBase64: bytesRead > 0 ? buf.toString('base64', 0, bytesRead) : '',
            eof,
          });
        } finally {
          await handle.close();
        }
        return;
      }

      if (kind === 'file-hash') {
        const rawPath = String(frame.path ?? '');
        const baseAuth = await checkLegacyAuthorization({
          permissionStore: this.permissionStore,
          approvalId,
          isMutating: false,
          tool: 'fs.read',
          target: rawPath,
          consumedHostApprovals: this.consumedHostApprovals,
        });
        if (baseAuth.status !== 'allowed') {
          await reply({ error: baseAuth.error || 'Not approved' });
          return;
        }
        const { resolved } = await this.checkReadPathAndAuth(rawPath, 'fs.read', approvalId);
        const digest = await streamFileSha256(resolved);
        await reply(digest);
        return;
      }

      if (kind === 'file-write-begin') {
        const rawPath = String(frame.path ?? '');
        const hasExplicitApproval = isHostApprovalToken(approvalId);
        const authz = await checkLegacyAuthorization({
          permissionStore: this.permissionStore,
          approvalId,
          isMutating: true,
          tool: 'fs.write',
          target: rawPath,
          consumedHostApprovals: this.consumedHostApprovals,
        });
        if (authz.status !== 'allowed') {
          await reply({ error: authz.error || 'Not approved' });
          return;
        }
        const transferId = typeof frame.transferId === 'string' && frame.transferId ? frame.transferId : '';
        if (!transferId) {
          await reply({ error: 'Missing transferId' });
          return;
        }
        if (this.uploads.has(transferId)) {
          await this.cleanupUpload(transferId);
        }
        const resolved = await resolveSafeWritePath(this.localRoot, rawPath, {
          confineToRoot: !hasExplicitApproval,
          approvedRoots: this.approvedRoots,
          userDataDir: this.userDataDir,
        });
        await fs.mkdir(path.dirname(resolved), { recursive: true });
        const partPath = `${resolved}.rokbot-${crypto.randomBytes(8).toString('hex')}.part`;
        const flags = fsSync.constants.O_WRONLY | fsSync.constants.O_CREAT | fsSync.constants.O_EXCL;
        const handle = await fs.open(partPath, flags, 0o600);
        if (this.uploads.has(transferId)) {
          await this.cleanupUpload(transferId);
        }
        const session: UploadSession = {
          handle,
          partPath,
          targetPath: resolved,
          offset: 0,
          hash: crypto.createHash('sha256'),
          timer: null,
        };
        this.uploads.set(transferId, session);
        this.touchUpload(transferId, session);
        await reply({ ok: true });
        return;
      }

      if (kind === 'file-write-chunk') {
        const transferId = String(frame.transferId ?? '');
        const session = this.uploads.get(transferId);
        if (!session || !session.handle) {
          await reply({ error: 'Unknown or expired file upload session' });
          return;
        }
        this.touchUpload(transferId, session);
        const expectedOffset = Number(frame.offset);
        if (!Number.isSafeInteger(expectedOffset) || expectedOffset !== session.offset) {
          await this.cleanupUpload(transferId);
          await reply({ error: `Chunk offset mismatch (${expectedOffset} != ${session.offset})` });
          return;
        }
        const chunk = typeof frame.bytesBase64 === 'string' && frame.bytesBase64
          ? Buffer.from(frame.bytesBase64, 'base64')
          : Buffer.alloc(0);
        if (chunk.length > 0) {
          await writeAll(session.handle, chunk);
          session.hash.update(chunk);
          session.offset += chunk.length;
        }
        await reply({ ok: true, written: session.offset });
        return;
      }

      if (kind === 'file-write-commit') {
        const transferId = String(frame.transferId ?? '');
        const session = this.uploads.get(transferId);
        if (!session || !session.handle) {
          await reply({ error: 'Unknown or expired file upload session' });
          return;
        }
        this.uploads.delete(transferId);
        if (session.timer) clearTimeout(session.timer);
        try {
          await session.handle.datasync().catch(() => undefined);
          await session.handle.close();
          session.handle = null;
          const streamSha = session.hash.digest('hex');
          if (frame.expectedBytes !== undefined && session.offset !== Number(frame.expectedBytes)) {
            throw new Error(`Upload byte count mismatch (${session.offset} != ${frame.expectedBytes})`);
          }
          if (typeof frame.expectedSha256 === 'string' && frame.expectedSha256 && streamSha !== frame.expectedSha256) {
            throw new Error(`Upload stream SHA-256 mismatch (${streamSha} != ${frame.expectedSha256})`);
          }
          const verified = await streamFileSha256(session.partPath);
          if (frame.expectedBytes !== undefined && verified.bytes !== Number(frame.expectedBytes)) {
            throw new Error(`On-disk byte count mismatch (${verified.bytes} != ${frame.expectedBytes})`);
          }
          if (typeof frame.expectedSha256 === 'string' && frame.expectedSha256 && verified.sha256 !== frame.expectedSha256) {
            throw new Error(`On-disk SHA-256 mismatch (${verified.sha256} != ${frame.expectedSha256})`);
          }
          await fs.rename(session.partPath, session.targetPath);
          await reply({ ok: true, bytes: verified.bytes, sha256: verified.sha256 });
        } catch (err) {
          await session.handle?.close().catch(() => undefined);
          await fs.rm(session.partPath, { force: true }).catch(() => undefined);
          throw err;
        }
        return;
      }

      if (kind === 'file-write-abort') {
        await this.cleanupUpload(String(frame.transferId ?? ''));
        await reply({ ok: true });
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      await reply({
        error: err instanceof Error ? err.message : String(err),
        ...(typeof code === 'string' ? { code } : {}),
      });
    }
  }
}

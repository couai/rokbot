import type { TryCuaCallResult, TryCuaDriverClient } from '../trycua-driver-client.js';

export type HostPlatform = 'darwin' | 'win32' | 'linux';
export type HostGuiBackend = 'macos' | 'x11' | 'wayland' | 'windows' | 'headless' | 'disabled';
export type HostInputEngine = 'macos-cgevent' | 'win32-sendinput' | 'x11-xdotool' | 'wayland-ydotool' | 'none';

export interface HostGuiCapability {
  available: boolean;
  backend: HostGuiBackend;
  display?: string;
  inputEngine: HostInputEngine;
  hasOsascript?: boolean;
  hasScreencapture?: boolean;
  hasSips?: boolean;
  hasCliclick?: boolean;
  hasPowerShell?: boolean;
  powershellBin?: string;
  hasXdotool?: boolean;
  hasYdotool?: boolean;
  hasWtype?: boolean;
  hasWmctrl?: boolean;
  hasScrot?: boolean;
  hasImport?: boolean;
  hasGrim?: boolean;
  hasSpectacle?: boolean;
  hasGnomeScreenshot?: boolean;
  hasXclip?: boolean;
  hasXsel?: boolean;
  hasWlClipboard?: boolean;
  hasXdgOpen?: boolean;
  hasOpen?: boolean;
  hasTryCuaDriver?: boolean;
  tryCuaDriverPath?: string;
}

export interface HostDisplayInfo {
  id: string;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  scaleFactor: number;
  isPrimary: boolean;
}

export interface HostWindowInfo {
  id: string;
  title: string;
  appName: string;
  pid?: number;
  x: number;
  y: number;
  width: number;
  height: number;
  focused: boolean;
}

export interface HostUiNode extends Record<string, unknown> {
  id?: number | string;
  role: string;
  label?: string;
  title?: string;
  description?: string;
  value?: string;
  actions?: string[];
  cx?: number;
  cy?: number;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
}

export interface HostPermissionStatus {
  accessibility: 'granted' | 'denied' | 'not-determined';
  screenRecording: 'granted' | 'denied' | 'not-determined';
  platform: string;
  canPrompt: boolean;
}

export interface HostScreenshotOutput {
  bytes: Buffer;
  contentType: string;
  width: number;
  height: number;
  logicalWidth: number;
  logicalHeight: number;
  scaleFactor: number;
  displayId: string;
}

export type HostOsAction =
  | { type: 'mouseMove'; x: number; y: number }
  | { type: 'mouseClick'; x: number; y: number; button: 'left' | 'right' | 'middle'; clickCount: 1 | 2 | 3 }
  | {
      type: 'mouseDrag';
      fromX: number;
      fromY: number;
      toX: number;
      toY: number;
      button: 'left' | 'right';
      durationMs: number;
    }
  | { type: 'mouseScroll'; x: number; y: number; deltaX: number; deltaY: number }
  | { type: 'typeText'; text: string; delayMs: number }
  | { type: 'hotkey'; keys: string[] };

export interface OsCommandSpec {
  file: string;
  args: string[];
  timeoutMs: number;
}

export type HostExecRunner = (
  file: string,
  args: string[],
  opts?: { timeoutMs?: number; input?: string; env?: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;

export type HostCommandChecker = (cmd: string) => boolean;

export interface HostOsDriverOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  runner?: HostExecRunner;
  commandExists?: HostCommandChecker;
  readFile?: (p: string) => Buffer;
  rmFile?: (p: string) => void;
  clipboardPasteRestoreDelayMs?: number;
  tryCuaClient?: TryCuaDriverClient | null;
}

export interface HostOsDriver {
  readonly platform: NodeJS.Platform;
  readonly hasTryCuaDriver?: boolean;
  getCapabilities(guiEnabled?: boolean): HostGuiCapability;
  callTryCuaDriver?(
    tool: string,
    args: Record<string, unknown>,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<TryCuaCallResult>;
  dispose?(): void;
  getDisplays(): Promise<HostDisplayInfo[]>;
  getPermissions(): Promise<HostPermissionStatus>;
  screenshot(opts?: {
    displayId?: string;
    windowId?: string;
    format?: 'png' | 'jpeg';
    quality?: number;
    scale?: number;
    crop?: { x: number; y: number; width: number; height: number };
    targetWidth?: number;
  }): Promise<HostScreenshotOutput>;
  listWindows(): Promise<HostWindowInfo[]>;
  getActiveWindow(): Promise<HostWindowInfo | null>;
  focusWindow(opts: { windowId?: string; appName?: string; title?: string }): Promise<boolean>;
  launchApp(opts: { appName?: string; path?: string; args?: string[] }): Promise<{ launched: boolean; appName: string }>;
  getUiTree(opts?: { maxDepth?: number; maxNodes?: number; pid?: number }): Promise<{
    appName: string;
    windowTitle: string;
    nodes: HostUiNode[];
  }>;
  axPress?(opts: { pid?: number; role?: string; title?: string; x?: number; y?: number }): Promise<{
    ok: boolean;
    pressed?: boolean;
    fallbackRequired?: boolean;
    detail?: string;
    role?: string;
    title?: string;
  }>;
  cropAndScaleImage?(
    bytes: Buffer,
    mimeType: string,
    crop: { x: number; y: number; width: number; height: number },
    sourceLogical: { width: number; height: number },
    opts?: { targetWidth?: number; format?: 'png' | 'jpeg'; quality?: number },
  ): Promise<{ bytes: Buffer; contentType: string; width: number; height: number; cropApplied: boolean }>;
  executeInput(action: HostOsAction, opts?: { allowDangerous?: boolean }): Promise<{ method?: string }>;
  openUrl(url: string): Promise<{ ok: boolean; url: string }>;
  clipboardGet(): Promise<{ text: string }>;
  clipboardSet(text: string): Promise<{ ok: boolean }>;
}

import type {
  HostCommandChecker,
  HostDisplayInfo,
  HostExecRunner,
  HostGuiCapability,
  HostOsAction,
  HostOsDriver,
  HostScreenshotOutput,
} from './types.js';

/** Dependencies shared by one driver's native worker and command fallbacks. */
export interface PlatformContext {
  env: NodeJS.ProcessEnv;
  runner: HostExecRunner;
  commandExists: HostCommandChecker;
  isMocked: boolean;
  readFileAsync(path: string): Promise<Buffer>;
  getCapabilities: HostOsDriver['getCapabilities'];
}

export interface CaptureRequest {
  caps: HostGuiCapability;
  opts: NonNullable<Parameters<HostOsDriver['screenshot']>[0]>;
  display: HostDisplayInfo;
  format: 'png' | 'jpeg';
  quality: number;
  scale: number;
}

export interface FileCaptureRequest extends CaptureRequest {
  tmpFile: string;
  targetW: number;
  targetH: number;
}

interface ImageCrop {
  caps: HostGuiCapability;
  tmpIn: string;
  tmpOut: string;
  cx: number;
  cy: number;
  cw: number;
  ch: number;
  targetW: number;
  targetH: number;
  outFormat: 'png' | 'jpeg';
  quality: number;
}

/** Native operations after host policy, argument normalization and TryCUA routing. */
export interface PlatformDriver {
  dispose?: HostOsDriver['dispose'];
  clipboardGet: HostOsDriver['clipboardGet'];
  clipboardSet: HostOsDriver['clipboardSet'];
  getPermissions?: HostOsDriver['getPermissions'];
  getDisplays(
    caps: HostGuiCapability,
    cacheAndReturn: (list: HostDisplayInfo[]) => HostDisplayInfo[],
  ): Promise<HostDisplayInfo[]>;
  captureNative?(request: CaptureRequest): Promise<HostScreenshotOutput | null>;
  capture(request: FileCaptureRequest): Promise<HostScreenshotOutput>;
  cropImage?: {
    available(caps: HostGuiCapability): boolean;
    run(request: ImageCrop): Promise<void>;
  };
  listWindows(caps: HostGuiCapability): ReturnType<HostOsDriver['listWindows']>;
  getActiveWindow(caps: HostGuiCapability): ReturnType<HostOsDriver['getActiveWindow']>;
  focusWindow(
    caps: HostGuiCapability,
    opts: Parameters<HostOsDriver['focusWindow']>[0],
    target: string,
  ): Promise<boolean>;
  launchApp(
    target: string,
    launchArgs: string[],
    opts: Parameters<HostOsDriver['launchApp']>[0],
  ): ReturnType<HostOsDriver['launchApp']>;
  getUiTree?(
    caps: HostGuiCapability,
    maxDepth: number,
    maxNodes: number,
    opts: NonNullable<Parameters<HostOsDriver['getUiTree']>[0]>,
  ): ReturnType<HostOsDriver['getUiTree']>;
  axPress?: HostOsDriver['axPress'];
  executeInput(action: HostOsAction, caps: HostGuiCapability): ReturnType<HostOsDriver['executeInput']>;
  openUrl(safeUrl: string, caps: HostGuiCapability): ReturnType<HostOsDriver['openUrl']>;
}

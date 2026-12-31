import type { BoxdExecRequest, BoxdExecResult, BoxdFork } from '../boxd-types.js';
import type { HostOsDriver } from '../os-drivers/types.js';

export interface BoxClientLike {
  health(authenticated?: boolean, timeoutMs?: number): Promise<Record<string, unknown>>;
  exec(req: BoxdExecRequest, signal?: AbortSignal): Promise<BoxdExecResult>;
  execStream(req: BoxdExecRequest, signal?: AbortSignal): AsyncIterable<Record<string, unknown>>;
  cancelExec(id: string, signal?: 'TERM' | 'KILL'): Promise<{ ok: boolean }>;
  statFile(filePath: string, hash?: boolean): Promise<Record<string, unknown>>;
  listFiles(dirPath: string, hidden?: boolean): Promise<Record<string, unknown>>;
  readFileChunk(filePath: string, offset?: number, length?: number): Promise<{
    path: string;
    offset: number;
    length: number;
    size: number;
    eof: boolean;
    data: string;
    sha256: string;
  }>;
  writeFileChunk(params: {
    path: string;
    offset: number;
    data: string;
    sha256?: string;
    truncate?: boolean;
    mkdirs?: boolean;
    final?: boolean;
    fileSha256?: string;
  }): Promise<Record<string, unknown>>;
  mkdir(dirPath: string, parents?: boolean): Promise<{ ok: boolean }>;
  removeFile(filePath: string, recursive?: boolean): Promise<{ ok: boolean }>;
  screenshot(format?: 'png' | 'jpeg', quality?: number, scale?: number): Promise<{
    bytes: Buffer;
    contentType: string;
    width: number;
    height: number;
    logicalWidth?: number;
    logicalHeight?: number;
    scaleFactor?: number;
  }>;
  screenInfo(): Promise<{ display: string; width: number; height: number }>;
  listWindows(): Promise<{ windows: Record<string, unknown>[] }>;
  focusWindow(id: string): Promise<{ ok: boolean }>;
  windowAction(route: string, body?: Record<string, unknown>, method?: 'GET' | 'POST'): Promise<Record<string, unknown>>;
  clipboardGet(): Promise<{ text: string }>;
  clipboardSet(text: string): Promise<{ ok: boolean }>;
  setTimezone(timezone: string): Promise<{ ok: boolean; timezone: string }>;
  doctor(): Promise<Record<string, unknown>>;
  createFork(opts?: { name?: string; gui?: boolean; width?: number; height?: number }): Promise<BoxdFork>;
  listForks(): Promise<{ forks: BoxdFork[] }>;
  deleteFork(id: number, purge?: boolean): Promise<{ ok: boolean }>;
  parkFork(id: number, parked?: boolean): Promise<BoxdFork & { parked?: boolean }>;
}

export interface HostIsolatedParentGuard {
  parentRoot: string;
  exceptSubtree: string;
  alsoAllowSubtree?: string;
  alsoAllowSubtrees?: string[];
}

export interface HostLocalBoxConfig {
  agentId: string;
  workspaceRoot: string;
  agentHomeDir: string;
  allowedRoots: string[];
  fullFs: boolean;
  guiEnabled: boolean;
  vncAvailable: boolean;
  blockedPaths: string[];
  hostDataDir: string;
  /** Global roots eligible for folder approvals (hostWorkspaceDir and hostAllowedRoots). */
  grantableRoots?: string[];
  isolatedParentGuards?: HostIsolatedParentGuard[];
  osDriver?: HostOsDriver;
}

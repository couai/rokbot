import type { ChildProcess } from 'node:child_process';
import type fs from 'node:fs';
import os from 'node:os';
import { uuid } from '../../util/ids.js';
import { BoxdError, type BoxdExecRequest, type BoxdExecResult, type BoxdFork } from '../boxd-types.js';
import { createHostOsDriver, type HostGuiCapability, type HostOsDriver } from '../host-os-drivers.js';
import {
  cancelExec,
  clampExecMaxOutputBytes,
  clampExecTimeoutMs,
  MAX_OUTPUT_BYTES_LIMIT,
  MAX_TIMEOUT_MS_LIMIT,
  preflightExec,
  runExec,
  startExecStream,
} from './exec.js';
import * as files from './files.js';
import { buildChildEnv, buildChildEnvAsync, prepareExec, prepareExecAsync } from './launch.js';
import {
  assertNotProtectedHostPath,
  assertWithinAllowedRoots,
  createWorkspaceParents,
  initializeHostPaths,
  probePathAccess,
  resolveCandidatePath,
  resolveCandidatePathAsync,
  resolveLongestExistingRealPath,
  resolveLongestExistingRealPathAsync,
  resolveWorkspaceFile,
  resolveWorkspaceFileAsync,
} from './paths.js';
import type { BoxClientLike, HostIsolatedParentGuard, HostLocalBoxConfig } from './types.js';
import { keySequence, mouseAction } from './window-actions.js';

export class HostLocalBoxClient implements BoxClientLike {
  private readonly runningExecs = new Map<string, ChildProcess>();
  private readonly pendingLaunches = new Map<string, { cancelled: boolean }>();
  readonly workspaceRealRoot: string;
  private readonly allowedRoots: string[];
  private readonly blockedPaths: string[];
  private readonly isolatedParentGuards: HostIsolatedParentGuard[];
  private driver?: HostOsDriver;
  private pendingOperations = 0;
  private retired = false;
  private timezone: string = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  private readonly startedAtMs = Date.now();

  constructor(
    private readonly cfg: HostLocalBoxConfig,
    private onIdle?: () => void,
  ) {
    this.driver = cfg.osDriver;
    const paths = initializeHostPaths(cfg);
    this.workspaceRealRoot = paths.workspaceRealRoot;
    this.allowedRoots = paths.allowedRoots;
    this.blockedPaths = paths.blockedPaths;
    this.isolatedParentGuards = paths.isolatedParentGuards;
  }

  // Capability probes and filesystem-only clients need no OS helper processes.
  private get osDriver(): HostOsDriver {
    this.assertAvailable();
    return this.driver ??= createHostOsDriver();
  }

  private assertAvailable(): void {
    if (this.retired && !this.pendingOperations) {
      throw new BoxdError(503, 'unavailable', 'Host client has been released');
    }
  }

  get released(): boolean { return this.retired; }

  get busy(): boolean {
    return this.runningExecs.size > 0 || this.pendingOperations > 0;
  }

  /** Explicit invalidation removes the cache entry immediately. Keep the
   * underlying driver alive until outstanding calls and execs have drained. */
  disposeWhenIdle(): void {
    this.retired = true;
    this.onIdle = undefined;
    this.notifyIdle();
  }

  private notifyIdle(): void {
    if (this.busy) return;
    if (this.retired) {
      const driver = this.driver;
      this.driver = undefined;
      try {
        driver?.dispose?.();
      } catch {
        // A helper that already exited must not prevent an exec from settling.
      }
    } else {
      this.onIdle?.();
    }
  }

  /** A multi-step tool can await a settle delay between two driver calls. */
  async withOperation<T>(run: () => Promise<T>): Promise<T> {
    this.assertAvailable();
    this.pendingOperations++;
    try {
      return await run();
    } finally {
      this.pendingOperations--;
      this.notifyIdle();
    }
  }

  private withDriver<T>(run: (driver: HostOsDriver) => Promise<T>): Promise<T> {
    return this.withOperation(() => run(this.osDriver));
  }

  getWorkspaceRoot(): string {
    return this.cfg.workspaceRoot;
  }

  /** Batch tools are restricted to the pinned workspace, even with fullFs or extra roots. */
  resolveWorkspaceFile(input: string, openedFd?: number): string {
    return resolveWorkspaceFile(this.cfg, this.workspaceRealRoot, (p, name) => this.checkPath(p, name), input, openedFd);
  }

  async resolveWorkspaceFileAsync(input: string, openedStat?: fs.Stats): Promise<string> {
    return resolveWorkspaceFileAsync(
      this.cfg,
      this.workspaceRealRoot,
      (p, name) => this.checkPathAsync(p, name),
      input,
      openedStat,
    );
  }

  /** Undo only directories this call created, and only while they remain empty. */
  createWorkspaceParents(filePath: string): (() => void) | undefined {
    return createWorkspaceParents(this.resolveWorkspaceFile(filePath), (p, name) => this.checkPath(p, name));
  }

  getAllowedRoots(): readonly string[] {
    return this.allowedRoots;
  }

  getOsDriver(): HostOsDriver {
    return this.osDriver;
  }

  getGuiCapability(): HostGuiCapability {
    return this.osDriver.getCapabilities(this.cfg.guiEnabled);
  }

  private assertNotDenied(resolvedPath: string): void {
    assertNotProtectedHostPath(resolvedPath, this.blockedPaths);
  }

  resolvePath(inputPath: string): string {
    const candidate = resolveCandidatePath(this.cfg, this.allowedRoots, inputPath);
    return this.checkPath(candidate, inputPath.trim());
  }

  async resolvePathAsync(inputPath: string): Promise<string> {
    const candidate = await resolveCandidatePathAsync(this.cfg, this.allowedRoots, inputPath);
    return this.checkPathAsync(candidate, inputPath.trim());
  }

  probePathAccess(inputPath: string) {
    return probePathAccess(this.cfg, this.allowedRoots, this.blockedPaths, this.isolatedParentGuards, inputPath);
  }

  private checkPath(candidate: string, trimmed: string): string {
    // Reject denied paths before hitting lstat/realpath on disk.
    this.assertNotDenied(candidate);
    const real = resolveLongestExistingRealPath(candidate);
    this.assertNotDenied(real);

    if (!this.cfg.fullFs) {
      assertWithinAllowedRoots(real, trimmed, this.isolatedParentGuards, this.allowedRoots);
    }
    return real;
  }

  private async checkPathAsync(candidate: string, trimmed: string): Promise<string> {
    this.assertNotDenied(candidate);
    const real = await resolveLongestExistingRealPathAsync(candidate);
    this.assertNotDenied(real);

    if (!this.cfg.fullFs) {
      assertWithinAllowedRoots(real, trimmed, this.isolatedParentGuards, this.allowedRoots);
    }
    return real;
  }

  private buildChildEnv(extra: Record<string, string> | undefined, confined: boolean): NodeJS.ProcessEnv {
    return buildChildEnv(this.cfg, (p) => this.resolvePath(p), extra, confined);
  }

  private buildChildEnvAsync(extra: Record<string, string> | undefined, confined: boolean): Promise<NodeJS.ProcessEnv> {
    return buildChildEnvAsync(this.cfg, (p) => this.resolvePathAsync(p), extra, confined);
  }

  /** All local launches, including managed jobs, use the same roots, environment and OS policy. */
  prepareExec(req: BoxdExecRequest, opts: { managed?: boolean } = {}) {
    return prepareExec({
      cfg: this.cfg,
      allowedRoots: this.allowedRoots,
      blockedPaths: this.blockedPaths,
      resolvePath: (p) => this.resolvePath(p),
      buildChildEnv: (extra, confined) => this.buildChildEnv(extra, confined),
    }, req, opts);
  }

  prepareExecAsync(req: BoxdExecRequest, opts: { managed?: boolean } = {}) {
    return prepareExecAsync({
      cfg: this.cfg,
      allowedRoots: this.allowedRoots,
      blockedPaths: this.blockedPaths,
      resolvePathAsync: (p) => this.resolvePathAsync(p),
      buildChildEnvAsync: (extra, confined) => this.buildChildEnvAsync(extra, confined),
    }, req, opts);
  }

  async health(_authenticated = true, _timeoutMs = 2500): Promise<Record<string, unknown>> {
    const gui = this.getGuiCapability();
    return {
      protocol: 'rokbot-box/v1',
      ready: true,
      mode: 'host',
      version: '0.1.0-host',
      os: process.platform,
      arch: process.arch,
      hostname: os.hostname(),
      startedAtMs: this.startedAtMs,
      workspaceRoot: this.cfg.workspaceRoot,
      fullFs: this.cfg.fullFs,
      fsRoots: this.allowedRoots,
      fork: null,
      services: {
        exec: { available: true },
        files: { available: true },
        window: { available: gui.available, backend: gui.backend, ...(gui.display ? { display: gui.display } : {}) },
        vnc: { available: this.cfg.vncAvailable },
      },
      limits: {
        maxOutputBytes: MAX_OUTPUT_BYTES_LIMIT,
        maxTimeoutMs: MAX_TIMEOUT_MS_LIMIT,
        maxChunkBytes: files.MAX_CHUNK_BYTES,
      },
    };
  }

  async exec(req: BoxdExecRequest, signal?: AbortSignal): Promise<BoxdExecResult> {
    this.assertAvailable();
    const id = req.id?.trim() || `hexec-${uuid().slice(0, 12)}`;
    if (this.pendingLaunches.has(id) || this.runningExecs.has(id)) {
      throw new BoxdError(409, 'conflict', `Exec ID already active: ${id}`);
    }
    const started = Date.now();
    const timeoutMs = clampExecTimeoutMs(req.timeoutMs);
    const maxOutputBytes = clampExecMaxOutputBytes(req.maxOutputBytes);

    this.pendingOperations += 1;
    const launch = { cancelled: false };
    this.pendingLaunches.set(id, launch);
    try {
      const earlyResult = preflightExec(req, signal, id, started);
      if (earlyResult) return earlyResult;
      const command = await this.prepareExecAsync(req);
      if (launch.cancelled || signal?.aborted) {
        return {
          id,
          stdout: '',
          stderr: 'Cancelled',
          stdoutBase64: false,
          stderrBase64: false,
          exitCode: -1,
          signal: null,
          timedOut: false,
          cancelled: true,
          truncated: false,
          durationMs: Date.now() - started,
        };
      }
      if (this.pendingLaunches.get(id) === launch) {
        this.pendingLaunches.delete(id);
      }
      return await runExec(req, signal, {
        id,
        started,
        timeoutMs,
        maxOutputBytes,
        command,
        runningExecs: this.runningExecs,
        notifyIdle: () => this.notifyIdle(),
      });
    } finally {
      if (this.pendingLaunches.get(id) === launch) {
        this.pendingLaunches.delete(id);
      }
      this.pendingOperations -= 1;
      this.notifyIdle();
    }
  }

  execStream(req: BoxdExecRequest, signal?: AbortSignal): AsyncIterable<Record<string, unknown>> {
    this.assertAvailable();
    const self = this;
    return (async function* () {
      self.assertAvailable();
      const id = req.id?.trim() || `hexec-${uuid().slice(0, 12)}`;
      if (self.pendingLaunches.has(id) || self.runningExecs.has(id)) {
        throw new BoxdError(409, 'conflict', `Exec ID already active: ${id}`);
      }
      self.pendingOperations += 1;
      const launch = { cancelled: false };
      self.pendingLaunches.set(id, launch);
      try {
        const started = Date.now();
        const timeoutMs = clampExecTimeoutMs(req.timeoutMs);
        const maxOutputBytes = clampExecMaxOutputBytes(req.maxOutputBytes);

        const earlyResult = preflightExec(req, signal, id, started);
        if (earlyResult) {
          yield { type: 'start', id, pid: 0 };
          if (earlyResult.stderr) {
            yield { type: 'stderr', data: Buffer.from(earlyResult.stderr, 'utf8').toString('base64') };
          }
          yield {
            type: 'exit',
            exitCode: earlyResult.exitCode,
            signal: earlyResult.signal,
            timedOut: earlyResult.timedOut,
            cancelled: earlyResult.cancelled,
            truncated: earlyResult.truncated,
            durationMs: earlyResult.durationMs,
          };
          return;
        }

        const command = await self.prepareExecAsync(req);
        if (launch.cancelled || signal?.aborted) {
          yield { type: 'start', id, pid: 0 };
          yield {
            type: 'exit',
            exitCode: -1,
            signal: null,
            timedOut: false,
            cancelled: true,
            truncated: false,
            durationMs: Date.now() - started,
          };
          return;
        }
        if (self.pendingLaunches.get(id) === launch) {
          self.pendingLaunches.delete(id);
        }

        const stream = startExecStream(req, signal, {
          id,
          started,
          timeoutMs,
          maxOutputBytes,
          command,
          runningExecs: self.runningExecs,
          notifyIdle: () => self.notifyIdle(),
        });

        try {
          while (!stream.done || stream.queue.length > 0) {
            if (stream.queue.length > 0) {
              yield stream.queue.shift()!;
            } else {
              await stream.waitForEvent();
            }
          }
        } finally {
          stream.close();
        }
      } finally {
        if (self.pendingLaunches.get(id) === launch) {
          self.pendingLaunches.delete(id);
        }
        self.pendingOperations -= 1;
        self.notifyIdle();
      }
    })();
  }

  async cancelExec(id: string, signal: 'TERM' | 'KILL' = 'TERM'): Promise<{ ok: boolean }> {
    const pending = this.pendingLaunches.get(id);
    if (pending && !this.runningExecs.has(id)) {
      pending.cancelled = true;
      return { ok: true };
    }
    return cancelExec(this.runningExecs, id, signal);
  }

  async statFile(filePath: string, hash = false): Promise<Record<string, unknown>> {
    this.assertAvailable();
    return await files.statFile(this, filePath, hash);
  }

  async listFiles(dirPath: string, hidden = false): Promise<Record<string, unknown>> {
    this.assertAvailable();
    return await files.listFiles(this, dirPath, hidden);
  }

  async readFileChunk(
    filePath: string,
    offset = 0,
    length = 1048576,
    workspaceOnly = false,
  ): Promise<{
    path: string;
    offset: number;
    length: number;
    size: number;
    eof: boolean;
    data: string;
    sha256: string;
  }> {
    this.assertAvailable();
    return await files.readFileChunk(this, filePath, offset, length, workspaceOnly);
  }

  async writeFileChunk(params: {
    path: string;
    offset: number;
    data: string;
    sha256?: string;
    truncate?: boolean;
    mkdirs?: boolean;
    final?: boolean;
    fileSha256?: string;
    workspaceOnly?: boolean;
  }): Promise<Record<string, unknown>> {
    this.assertAvailable();
    return await files.writeFileChunk(this, params);
  }

  async mkdir(dirPath: string, parents = true): Promise<{ ok: boolean }> {
    this.assertAvailable();
    return await files.mkdir(this, dirPath, parents);
  }

  async removeFile(filePath: string, recursive = false, workspaceOnly = false): Promise<{ ok: boolean }> {
    this.assertAvailable();
    return await files.removeFile(this, this.allowedRoots, filePath, recursive, workspaceOnly, this.blockedPaths);
  }

  async screenInfo(): Promise<{ display: string; width: number; height: number }> {
    const gui = this.getGuiCapability();
    if (!gui.available) {
      throw new BoxdError(501, 'unsupported', 'Host GUI is unavailable on this machine (headless/disabled)');
    }
    try {
      const displays = await this.withDriver((driver) => driver.getDisplays());
      const primary = displays.find((d) => d.isPrimary) ?? displays[0];
      if (primary) {
        return {
          display: gui.display || primary.id || ':0',
          width: primary.width,
          height: primary.height,
        };
      }
    } catch {
      // fallback below
    }
    return { display: gui.display || ':0', width: 1280, height: 800 };
  }

  async screenshot(
    format: 'png' | 'jpeg' = 'png',
    quality = 80,
    scale = 1,
  ): Promise<{
    bytes: Buffer;
    contentType: string;
    width: number;
    height: number;
    logicalWidth?: number;
    logicalHeight?: number;
    scaleFactor?: number;
  }> {
    const gui = this.getGuiCapability();
    if (!gui.available) {
      throw new BoxdError(501, 'unsupported', 'Host screenshot is unavailable on this machine (headless/disabled)');
    }
    try {
      const shot = await this.withDriver((driver) => driver.screenshot({ format, quality, scale }));
      return {
        bytes: shot.bytes,
        contentType: shot.contentType,
        width: shot.width,
        height: shot.height,
        logicalWidth: shot.logicalWidth,
        logicalHeight: shot.logicalHeight,
        scaleFactor: shot.scaleFactor,
      };
    } catch (err) {
      if (err instanceof BoxdError) throw err;
      throw new BoxdError(503, 'unavailable', err instanceof Error ? err.message : 'Host screenshot failed');
    }
  }

  async listWindows(): Promise<{ windows: Record<string, unknown>[] }> {
    const gui = this.getGuiCapability();
    if (!gui.available) {
      return { windows: [] };
    }
    try {
      const windows = await this.withDriver((driver) => driver.listWindows());
      return { windows: windows as unknown as Record<string, unknown>[] };
    } catch {
      return { windows: [] };
    }
  }

  async focusWindow(id: string): Promise<{ ok: boolean }> {
    const gui = this.getGuiCapability();
    if (!gui.available) {
      throw new BoxdError(501, 'unsupported', 'Host GUI is unavailable');
    }
    const ok = await this.withDriver((driver) => driver.focusWindow({ windowId: id, appName: id, title: id }));
    return { ok };
  }

  async windowAction(
    route: string,
    body: Record<string, unknown> = {},
    method?: 'GET' | 'POST',
  ): Promise<Record<string, unknown>> {
    void method;
    return this.withDriver(() => this.performWindowAction(route, body));
  }

  private async performWindowAction(route: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const gui = this.getGuiCapability();
    if (route === '/v1/screen') {
      return await this.screenInfo();
    }
    if (route === '/v1/windows') {
      return await this.listWindows();
    }
    if (!gui.available) {
      throw new BoxdError(501, 'unsupported', `Host GUI action ${route} is unavailable (headless/disabled)`);
    }

    try {
      if (route === '/v1/windows/active') {
        return { window: await this.osDriver.getActiveWindow() };
      }
      if (route === '/v1/ui_tree') {
        return await this.osDriver.getUiTree({
          maxDepth: typeof body.maxDepth === 'number' ? body.maxDepth : undefined,
          maxNodes: typeof body.maxNodes === 'number' ? body.maxNodes : undefined,
        });
      }
      if (route === '/v1/app/launch') {
        return await this.osDriver.launchApp({
          appName: typeof body.appName === 'string' ? body.appName : undefined,
          path: typeof body.path === 'string' ? body.path : undefined,
          args: Array.isArray(body.args) ? body.args.map(String) : undefined,
        });
      }
      if (route === '/v1/open_url') {
        return await this.osDriver.openUrl(String(body.url ?? ''));
      }
      const mouse = mouseAction(route, body);
      if (mouse) {
        await this.osDriver.executeInput(mouse);
        return { ok: true };
      }
      if (route === '/v1/keyboard/type') {
        const res = await this.osDriver.executeInput({
          type: 'typeText',
          text: String(body.text ?? ''),
          delayMs: typeof body.delayMs === 'number' ? body.delayMs : 0,
        });
        return { ok: true, ...(res.method ? { method: res.method } : {}) };
      }
      if (route === '/v1/keyboard/hotkey') {
        const keys = Array.isArray(body.keys) ? body.keys.map(String) : [String(body.keys ?? '')];
        await this.osDriver.executeInput(
          { type: 'hotkey', keys },
          { allowDangerous: body.allowDangerous === true },
        );
        return { ok: true };
      }
      if (route === '/v1/keyboard/key') {
        const { keys, hasModifierPrefix } = keySequence(body);
        if (hasModifierPrefix) {
          await this.osDriver.executeInput(
            { type: 'hotkey', keys },
            { allowDangerous: body.allowDangerous === true },
          );
          return { ok: true };
        }
        for (const k of keys) {
          try {
            await this.osDriver.executeInput(
              { type: 'hotkey', keys: [k] },
              { allowDangerous: body.allowDangerous === true },
            );
          } catch {
            if (k.length === 1) {
              await this.osDriver.executeInput({ type: 'typeText', text: k, delayMs: 0 });
            } else {
              throw new Error(`Unsupported key name: ${k}`);
            }
          }
        }
        return { ok: true };
      }
    } catch (err) {
      if (err instanceof BoxdError) throw err;
      throw new BoxdError(503, 'unavailable', err instanceof Error ? err.message : `Host GUI action ${route} failed`);
    }

    throw new BoxdError(501, 'unsupported', `Host GUI action ${route} is not supported`);
  }

  async clipboardGet(): Promise<{ text: string }> {
    return await this.withDriver((driver) => driver.clipboardGet());
  }

  async clipboardSet(text: string): Promise<{ ok: boolean }> {
    try {
      return await this.withDriver((driver) => driver.clipboardSet(text));
    } catch (err) {
      throw new BoxdError(503, 'unavailable', err instanceof Error ? err.message : 'Clipboard write failed');
    }
  }

  async setTimezone(timezone: string): Promise<{ ok: boolean; timezone: string }> {
    // Never mutate the deployment machine OS timezone
    this.timezone = timezone;
    return { ok: true, timezone: this.timezone };
  }

  async doctor(): Promise<Record<string, unknown>> {
    const gui = this.getGuiCapability();
    return {
      ok: true,
      mode: 'host',
      os: process.platform,
      arch: process.arch,
      hostname: os.hostname(),
      cpus: os.cpus().length,
      memoryTotalBytes: os.totalmem(),
      memoryFreeBytes: os.freemem(),
      workspaceRoot: this.cfg.workspaceRoot,
      agentHomeDir: this.cfg.agentHomeDir,
      allowedRoots: this.allowedRoots,
      fullFs: this.cfg.fullFs,
      gui,
      vncAvailable: this.cfg.vncAvailable,
      timezone: this.timezone,
    };
  }

  async createFork(_opts?: { name?: string; gui?: boolean; width?: number; height?: number }): Promise<BoxdFork> {
    throw new BoxdError(501, 'unsupported', 'Forks are only supported in remote boxd mode');
  }

  async listForks(): Promise<{ forks: BoxdFork[] }> {
    return { forks: [] };
  }

  async deleteFork(_id: number, _purge = false): Promise<{ ok: boolean }> {
    throw new BoxdError(501, 'unsupported', 'Forks are only supported in remote boxd mode');
  }

  async parkFork(_id: number, _parked = true): Promise<BoxdFork & { parked?: boolean }> {
    return { ok: true, parked: false } as unknown as BoxdFork & { parked?: boolean };
  }
}

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

export type TailcatState =
  | 'disabled'
  | 'unavailable'
  | 'standby'
  | 'starting'
  | 'running'
  | 'error';

export interface TailcatStatus {
  enabled: boolean;
  available: boolean;
  state: TailcatState;
  binaryPath?: string;
  pid?: number;
  localUrl?: string | null;
  path?: string | null;
  link?: string | null;
  error?: string;
}

export interface TailcatOptions {
  binaryPath?: string;
  stateDir: string;
  enabled?: boolean;
  extraCandidatePaths?: string[];
  fetchImpl?: typeof fetch;
  onStatusChange?: (status: TailcatStatus) => void;
  onReady?: (localUrl: string) => void;
  onTunnelUnhealthy?: (reason?: string) => void;
}

function normalizeTunnelPath(raw?: string | null): string | null {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed || trimmed.toLowerCase() === 'unknown') return null;
  return trimmed;
}

export function looksLikeTailcatInput(value: string | null | undefined): boolean {
  return isTailcatAddress(value);
}

export function isTailcatAddress(value: string | null | undefined): boolean {
  const input = String(value ?? '').trim();
  return /^tailcat:\/\/connect\//i.test(input) || /^tc[A-Za-z0-9_-]{30,16384}$/.test(input);
}

export function normalizeTailcatLink(value: string): string {
  const input = String(value ?? '').trim();
  if (/^tc[A-Za-z0-9_-]{30,16384}$/.test(input)) {
    return `tailcat://connect/${input}?port=8000`;
  }
  const url = new URL(input);
  if (
    url.protocol !== 'tailcat:' ||
    url.hostname !== 'connect' ||
    url.username ||
    url.password ||
    url.hash ||
    !/^\/tc[A-Za-z0-9_-]{30,16384}$/.test(url.pathname)
  ) {
    throw new Error('Invalid Tailcat link');
  }
  const port = url.searchParams.get('port');
  if (!port || !/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535) {
    throw new Error('Invalid Tailcat link port');
  }
  return url.href;
}

function resolveUnpackedBinaryPath(candidate: string): string {
  return candidate.replace(/([\\/])app\.asar([\\/]|$)/i, '$1app.asar.unpacked$2');
}

function isExecutableFile(candidate: string): boolean {
  // OS spawn() cannot execute a binary located inside an Electron .asar archive.
  if (/[\\/]app\.asar[\\/]/i.test(candidate)) return false;
  try {
    const st = fsSync.statSync(candidate);
    if (!st.isFile() || st.size === 0) return false;
    const mode = process.platform === 'win32' ? fsSync.constants.R_OK : fsSync.constants.X_OK;
    fsSync.accessSync(candidate, mode);
    return true;
  } catch {
    return false;
  }
}

export function getTailcatBinaryName(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'rokbot-tailcat.exe' : 'rokbot-tailcat';
}

/**
 * Tailcat sidecar manager implementing the real `rokbot-tailcat` stdin/stdout JSON forward protocol.
 *
 * Uses an ephemeral local loopback port (`localURL` emitted by the binary) and its own isolated
 * `stateDir/identity.json`, so it safely coexists alongside any other RokBot installation.
 * Enabled by default: enters `standby` when no `tailcatLink` is configured for the active Host,
 * and immediately launches the forward tunnel when a valid `tailcatLink` is present.
 */
export class TailcatManager {
  private readonly explicitBinaryPath?: string;
  private readonly extraCandidatePaths: string[];
  private readonly stateDir: string;
  private readonly fetchImpl: typeof fetch;
  private readonly onStatusChange?: (status: TailcatStatus) => void;
  private onReady?: (localUrl: string) => void;
  private onTunnelUnhealthy?: (reason?: string) => void;
  private readonly readyWaiters = new Set<(localUrl: string | null) => void>();

  private enabled: boolean;
  private resolvedBinaryPath?: string;
  private available = false;
  private state: TailcatState = 'standby';
  private proc: ChildProcess | null = null;
  private activeLink: string | null = null;
  private localUrl: string | null = null;
  private tunnelPath: string | null = null;
  private lastError: string | undefined;
  private identity: unknown = undefined;
  private restartTimer: NodeJS.Timeout | null = null;
  private restartFailures = 0;
  private wakeProbeInFlight: Promise<boolean> | null = null;
  private forwardStartedAtMs = 0;
  private unhealthyNotifiedForProc = false;
  private forwardGeneration = 0;
  private pendingForward: {
    link: string;
    generation: number;
    promise: Promise<string | null>;
  } | null = null;
  private transitionChain: Promise<void> = Promise.resolve();

  private enqueueTransition<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.transitionChain.then(fn, fn);
    this.transitionChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  constructor(options: TailcatOptions) {
    this.explicitBinaryPath = options.binaryPath?.trim() || undefined;
    this.extraCandidatePaths = options.extraCandidatePaths ?? [];
    this.stateDir = options.stateDir;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.enabled = options.enabled ?? true;
    this.onStatusChange = options.onStatusChange;
    this.onReady = options.onReady;
    this.onTunnelUnhealthy = options.onTunnelUnhealthy;
    this.resolvedBinaryPath = this.locateBinary();
    this.available = Boolean(this.resolvedBinaryPath);
    if (!this.enabled) {
      this.state = 'disabled';
    } else if (!this.available) {
      this.state = 'unavailable';
    } else {
      this.state = 'standby';
    }
  }

  private locateBinary(): string | undefined {
    // If an explicit binary path was provided, honor it strictly so missing explicit paths report unavailable.
    if (this.explicitBinaryPath) {
      const resolved = path.resolve(resolveUnpackedBinaryPath(this.explicitBinaryPath));
      return isExecutableFile(resolved) ? resolved : undefined;
    }
    const candidates: string[] = [];
    if (process.env.ROKBOT_TAILCAT_BIN?.trim()) {
      candidates.push(process.env.ROKBOT_TAILCAT_BIN.trim());
    }
    if (process.env.ROKBOT_TAILCAT_BINARY?.trim()) {
      candidates.push(process.env.ROKBOT_TAILCAT_BINARY.trim());
    }
    const binName = getTailcatBinaryName();
    if (typeof process.resourcesPath === 'string' && process.resourcesPath) {
      candidates.push(
        path.join(process.resourcesPath, 'app.asar.unpacked', 'assets', 'bin', binName),
        path.join(process.resourcesPath, binName),
      );
    }
    for (const c of this.extraCandidatePaths) {
      if (c && c.trim()) candidates.push(resolveUnpackedBinaryPath(c.trim()));
    }
    candidates.push(
      path.resolve(process.cwd(), 'assets', 'bin', binName),
    );
    if (process.platform === 'darwin') {
      candidates.push('/Applications/RokBot.app/Contents/Resources/rokbot-tailcat');
    }
    for (const candidate of candidates) {
      const resolved = path.resolve(resolveUnpackedBinaryPath(candidate));
      if (isExecutableFile(resolved)) {
        return resolved;
      }
    }
    return undefined;
  }

  private emitStatus(): void {
    this.onStatusChange?.(this.getStatus());
  }

  getStatus(): TailcatStatus {
    return {
      enabled: this.enabled,
      available: this.available,
      state: this.state,
      ...(this.resolvedBinaryPath ? { binaryPath: this.resolvedBinaryPath } : {}),
      ...(this.proc?.pid ? { pid: this.proc.pid } : {}),
      localUrl: this.localUrl,
      path: this.tunnelPath,
      link: this.activeLink,
      ...(this.lastError ? { error: this.lastError } : {}),
    };
  }

  getLocalBaseUrl(): string | null {
    if (!this.enabled || this.state !== 'running' || !this.localUrl) return null;
    return this.localUrl.replace(/\/+$/, '');
  }

  private get identityFilePath(): string {
    return path.join(this.stateDir, 'identity.json');
  }

  private async loadIdentity(): Promise<unknown> {
    if (this.identity !== undefined) return this.identity;
    try {
      const raw = await fs.readFile(this.identityFilePath, 'utf8');
      this.identity = JSON.parse(raw);
    } catch {
      this.identity = undefined;
    }
    return this.identity;
  }

  private async saveIdentity(next: unknown): Promise<void> {
    if (next === undefined || next === null) return;
    this.identity = next;
    await fs.mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(this.identityFilePath, JSON.stringify(next), { encoding: 'utf8', mode: 0o600 });
  }

  async start(): Promise<TailcatState> {
    this.resolvedBinaryPath = this.locateBinary();
    this.available = Boolean(this.resolvedBinaryPath);
    if (!this.enabled) {
      ++this.forwardGeneration;
      await this.enqueueTransition(() => this.stopProcessOnly());
      this.state = 'disabled';
      this.emitStatus();
      return this.state;
    }
    if (!this.available) {
      ++this.forwardGeneration;
      await this.enqueueTransition(() => this.stopProcessOnly());
      this.state = 'unavailable';
      this.emitStatus();
      return this.state;
    }
    await fs.mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    if (this.activeLink) {
      await this.startForward(this.activeLink);
    } else {
      this.state = 'standby';
      this.lastError = undefined;
      this.emitStatus();
    }
    return this.state;
  }

  async setEnabled(enabled: boolean): Promise<TailcatStatus> {
    this.enabled = Boolean(enabled);
    if (!this.enabled) {
      if (this.restartTimer) {
        clearTimeout(this.restartTimer);
        this.restartTimer = null;
      }
      ++this.forwardGeneration;
      this.pendingForward = null;
      this.resolveReadyWaiters(null);
      await this.enqueueTransition(() => this.stopProcessOnly());
      this.state = 'disabled';
      this.lastError = undefined;
      this.emitStatus();
      return this.getStatus();
    }
    await this.start();
    return this.getStatus();
  }

  async syncAccount(
    account: { tailcatLink?: string | null; preferTailcat?: boolean } | null,
    opts?: { waitForReadyMs?: number },
  ): Promise<TailcatStatus> {
    const rawLink = account?.tailcatLink?.trim() || '';
    const wantsTailcat = Boolean(account && account.preferTailcat !== false && isTailcatAddress(rawLink));
    if (!wantsTailcat) {
      this.activeLink = null;
      if (this.restartTimer) {
        clearTimeout(this.restartTimer);
        this.restartTimer = null;
      }
      ++this.forwardGeneration;
      this.pendingForward = null;
      this.resolveReadyWaiters(null);
      await this.enqueueTransition(() => this.stopProcessOnly());
      this.lastError = undefined;
      this.state = !this.enabled ? 'disabled' : !this.available ? 'unavailable' : 'standby';
      this.emitStatus();
      return this.getStatus();
    }

    let normalized: string;
    try {
      normalized = normalizeTailcatLink(rawLink);
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : 'Invalid Tailcat link';
      this.state = 'error';
      this.emitStatus();
      return this.getStatus();
    }

    if (this.activeLink === normalized && this.proc && (this.state === 'running' || this.state === 'starting')) {
      return this.getStatus();
    }
    const waitMs = opts?.waitForReadyMs ?? 2_500;
    if (this.enabled && this.available && this.pendingForward && this.pendingForward.link === normalized) {
      if (waitMs > 0) {
        let timer: NodeJS.Timeout | null = null;
        await Promise.race([
          this.pendingForward.promise.catch(() => null),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, waitMs);
            timer.unref?.();
          }),
        ]);
        if (timer) clearTimeout(timer);
      }
      return this.getStatus();
    }
    this.activeLink = normalized;
    if (!this.enabled) {
      this.state = 'disabled';
      this.emitStatus();
      return this.getStatus();
    }
    if (!this.available) {
      this.resolvedBinaryPath = this.locateBinary();
      this.available = Boolean(this.resolvedBinaryPath);
    }
    if (!this.available) {
      this.state = 'unavailable';
      this.emitStatus();
      return this.getStatus();
    }
    await this.startForward(normalized, waitMs);
    return this.getStatus();
  }

  setOnReady(cb: ((localUrl: string) => void) | undefined): void {
    this.onReady = cb;
  }

  setOnUnhealthy(cb: ((reason?: string) => void) | undefined): void {
    this.onTunnelUnhealthy = cb;
  }

  reportTransportFailure(reason?: string): void {
    if (!this.enabled || !this.proc || this.state !== 'running') return;
    this.state = 'error';
    this.tunnelPath = null;
    this.lastError = reason?.trim() || 'Tailcat tunnel stalled';
    this.emitStatus();
    this.notifyUnhealthyOnce(this.proc, this.lastError);
  }

  async ensureHealthyOnWake(probeTimeoutMs = 3_000): Promise<boolean> {
    if (!this.enabled || !this.activeLink) return false;
    if (this.wakeProbeInFlight) {
      return await this.wakeProbeInFlight;
    }
    const task = (async (): Promise<boolean> => {
      if (this.state === 'running' && this.localUrl && this.proc) {
        const probeUrl = `${this.localUrl.replace(/\/+$/, '')}/health`;
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), Math.max(200, probeTimeoutMs));
        timer.unref?.();
        try {
          const res = await this.fetchImpl(probeUrl, {
            method: 'GET',
            headers: { Connection: 'close' },
            signal: ctrl.signal,
          });
          if (res.ok) return true;
        } catch {
          // Fall through to restart forward tunnel below.
        } finally {
          clearTimeout(timer);
        }
      }
      if (!this.enabled || !this.activeLink) return false;
      const nextUrl = await this.startForward(this.activeLink, 8_000).catch(() => null);
      if (!nextUrl) {
        try {
          this.onTunnelUnhealthy?.('Wake health probe failed');
        } catch {
          // ignore callback errors
        }
      }
      return Boolean(nextUrl);
    })();
    this.wakeProbeInFlight = task;
    try {
      return await task;
    } finally {
      if (this.wakeProbeInFlight === task) {
        this.wakeProbeInFlight = null;
      }
    }
  }

  private promoteToRunning(child: ChildProcess): void {
    if (this.proc !== child || !this.enabled) return;
    const wasRunning = this.state === 'running';
    this.restartFailures = 0;
    this.state = 'running';
    this.lastError = undefined;
    this.unhealthyNotifiedForProc = false;
    this.emitStatus();
    if (this.localUrl) {
      this.resolveReadyWaiters(this.localUrl);
      if (!wasRunning) {
        try {
          this.onReady?.(this.localUrl);
        } catch {
          // ignore callback errors
        }
      }
    }
  }

  private notifyUnhealthyOnce(child: ChildProcess, reason?: string): void {
    if (this.proc !== child || this.unhealthyNotifiedForProc) return;
    this.unhealthyNotifiedForProc = true;
    try {
      this.onTunnelUnhealthy?.(reason);
    } catch {
      // ignore callback errors
    }
  }

  private async probeStartupHealth(child: ChildProcess, localUrl: string, timeoutMs = 4_000): Promise<void> {
    const probeUrl = `${localUrl.replace(/\/+$/, '')}/health`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Math.max(500, timeoutMs));
    timer.unref?.();
    try {
      const res = await this.fetchImpl(probeUrl, {
        method: 'GET',
        headers: { Connection: 'close' },
        signal: ctrl.signal,
      });
      if (this.proc !== child || !this.enabled) return;
      if (res.status >= 200 && res.status < 500) {
        this.promoteToRunning(child);
      } else if (this.state !== 'running') {
        this.notifyUnhealthyOnce(child, 'Tailcat startup health probe failed');
      }
    } catch {
      if (this.proc === child && this.state !== 'running') {
        this.notifyUnhealthyOnce(child, 'Tailcat startup health probe failed');
      }
    } finally {
      clearTimeout(timer);
    }
  }

  private resolveReadyWaiters(localUrl: string | null): void {
    if (this.readyWaiters.size === 0) return;
    const waiters = Array.from(this.readyWaiters);
    this.readyWaiters.clear();
    for (const w of waiters) {
      try {
        w(localUrl);
      } catch {
        // ignore waiter callback failure
      }
    }
  }

  async startForward(link: string, waitForReadyMs = 12_000): Promise<string | null> {
    const normalized = normalizeTailcatLink(link);
    const myGen = ++this.forwardGeneration;
    this.activeLink = normalized;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.resolveReadyWaiters(null);

    const forwardPromise = (async (): Promise<string | null> => {
      const readyPromise = await this.enqueueTransition(async (): Promise<Promise<string | null> | null> => {
      if (myGen !== this.forwardGeneration || !this.enabled || this.activeLink !== normalized) {
        return null;
      }
      await this.stopProcessOnly();
      if (myGen !== this.forwardGeneration || !this.enabled || this.activeLink !== normalized) {
        return null;
      }

      const binary = this.resolvedBinaryPath ?? this.locateBinary();
      if (!binary) {
        this.available = false;
        this.state = 'unavailable';
        this.emitStatus();
        return null;
      }
      this.resolvedBinaryPath = binary;
      this.available = true;
      await fs.mkdir(this.stateDir, { recursive: true, mode: 0o700 });
      const identity = await this.loadIdentity();
      if (myGen !== this.forwardGeneration || !this.enabled || this.activeLink !== normalized) {
        return null;
      }

      this.state = 'starting';
      this.lastError = undefined;
      this.tunnelPath = null;
      this.localUrl = null;
      this.forwardStartedAtMs = Date.now();
      this.unhealthyNotifiedForProc = false;
      this.emitStatus();

      const child = spawn(binary, [], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      this.proc = child;

      const rl = readline.createInterface({ input: child.stdout });
      let stderrBuf = '';
      child.stderr?.on('data', (chunk: Buffer) => {
        stderrBuf = (stderrBuf + chunk.toString('utf8')).slice(-512);
      });

      const configPayload: Record<string, unknown> = {
        mode: 'forward',
        link: normalized,
        ...(identity !== undefined ? { identity } : {}),
      };
      child.stdin.on('error', (err) => {
        if (this.proc === child) {
          this.lastError = err.message;
          this.state = 'error';
          this.emitStatus();
          this.resolveReadyWaiters(null);
        }
      });
      child.stdin.write(`${JSON.stringify(configPayload)}\n`);

      const innerReadyPromise = waitForReadyMs > 0
        ? new Promise<string | null>((resolve) => {
            const timer = setTimeout(() => {
              this.readyWaiters.delete(onDone);
              resolve(this.state === 'running' ? this.localUrl : null);
            }, waitForReadyMs);
            timer.unref?.();
            const onDone = (url: string | null) => {
              clearTimeout(timer);
              resolve(url);
            };
            this.readyWaiters.add(onDone);
          })
        : Promise.resolve<string | null>(null);

      rl.on('line', (line) => {
        if (this.proc !== child) return;
        if (line.length > 65536) return;
        try {
          const msg = JSON.parse(line) as {
            ready?: boolean;
            identity?: unknown;
            error?: string;
            status?: { state?: string; path?: string; localURL?: string; error?: string };
          };
          if (msg.error) {
            this.lastError = String(msg.error);
            this.state = 'error';
            this.emitStatus();
            this.resolveReadyWaiters(null);
            this.notifyUnhealthyOnce(child, this.lastError);
            return;
          }
          if (msg.ready) {
            if (msg.identity !== undefined) {
              void this.saveIdentity(msg.identity).catch(() => undefined);
            }
            if (msg.status?.localURL) {
              this.localUrl = msg.status.localURL;
            }
            this.tunnelPath = normalizeTunnelPath(msg.status?.path);
            const helperState = msg.status?.state;
            if (helperState === 'ready' || helperState === 'running' || helperState === undefined) {
              this.promoteToRunning(child);
            } else {
              this.state = 'starting';
              this.emitStatus();
              if (this.localUrl) {
                void this.probeStartupHealth(
                  child,
                  this.localUrl,
                  Math.min(Math.max(waitForReadyMs, 3_500), 6_000),
                );
              }
            }
          } else if (msg.status) {
            if (msg.status.localURL) this.localUrl = msg.status.localURL;
            if ('path' in msg.status) {
              this.tunnelPath = normalizeTunnelPath(msg.status.path);
            }
            const helperState = msg.status.state;
            if (helperState === 'ready' || helperState === 'running') {
              this.promoteToRunning(child);
            } else if (helperState === 'connecting') {
              if (this.state === 'running') {
                this.state = 'starting';
                this.tunnelPath = null;
                if (msg.status.error) this.lastError = msg.status.error;
                this.emitStatus();
                this.notifyUnhealthyOnce(child, msg.status.error || 'Tailcat peer disconnected');
              } else if (this.state === 'starting' || this.state === 'error') {
                if (msg.status.error || Date.now() - this.forwardStartedAtMs >= 12_000) {
                  this.lastError = msg.status.error || 'Tailcat peer unreachable';
                  this.state = 'error';
                  this.emitStatus();
                  this.resolveReadyWaiters(null);
                  this.notifyUnhealthyOnce(child, this.lastError);
                }
              }
            } else {
              if (msg.status.error) this.lastError = msg.status.error;
              this.emitStatus();
            }
          }
        } catch {
          // ignore non-JSON debug line
        }
      });

      child.once('error', (err) => {
        rl.close();
        if (this.proc === child) {
          this.proc = null;
          this.localUrl = null;
          this.lastError = err.message;
          this.state = 'error';
          this.emitStatus();
          this.resolveReadyWaiters(null);
        }
      });

      child.once('exit', (code) => {
        rl.close();
        if (this.proc !== child) return;
        this.proc = null;
        this.localUrl = null;
        this.resolveReadyWaiters(null);
        if (!this.enabled || !this.activeLink) {
          this.state = this.enabled ? 'standby' : 'disabled';
          this.emitStatus();
          return;
        }
        this.lastError = stderrBuf.trim() || (code ? `Tailcat exited (${code})` : undefined);
        this.state = 'error';
        this.emitStatus();
        const delayMs = Math.min(30_000, 1000 * 2 ** Math.min(5, this.restartFailures++));
        this.restartTimer = setTimeout(() => {
          this.restartTimer = null;
          if (this.enabled && this.activeLink) {
            void this.startForward(this.activeLink).catch(() => undefined);
          }
        }, delayMs);
        this.restartTimer.unref?.();
      });

      return innerReadyPromise;
      });

      if (!readyPromise) return null;
      return await readyPromise;
    })();

    const pendingEntry = { link: normalized, generation: myGen, promise: forwardPromise };
    this.pendingForward = pendingEntry;
    try {
      return await forwardPromise;
    } finally {
      if (this.pendingForward === pendingEntry) {
        this.pendingForward = null;
      }
    }
  }

  private async stopProcessOnly(): Promise<void> {
    this.resolveReadyWaiters(null);
    const child = this.proc;
    this.proc = null;
    this.localUrl = null;
    this.tunnelPath = null;
    if (!child) return;

    await new Promise<void>((resolve) => {
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        resolve();
      }, 2000);
      killTimer.unref?.();

      child.once('exit', () => {
        clearTimeout(killTimer);
        resolve();
      });

      try {
        if (process.platform === 'win32') {
          child.kill();
        } else {
          child.kill('SIGTERM');
        }
      } catch {
        clearTimeout(killTimer);
        resolve();
      }
    });
  }

  async stop(): Promise<void> {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.activeLink = null;
    ++this.forwardGeneration;
    this.pendingForward = null;
    this.resolveReadyWaiters(null);
    await this.enqueueTransition(() => this.stopProcessOnly());
    this.state = this.enabled ? (this.available ? 'standby' : 'unavailable') : 'disabled';
    this.emitStatus();
  }
}

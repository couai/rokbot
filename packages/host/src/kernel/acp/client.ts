import {
  SharedAcpConnection,
  type SharedAcpContentBlock,
  type SharedAcpElicitationDecision,
  type SharedAcpElicitationRequest,
  type SharedAcpInitializeResult,
  type SharedAcpPermissionDecision,
  type SharedAcpPermissionRequest,
  type SharedAcpSessionUpdate,
  type SharedAcpUsageInfo,
} from '@rokbot/protocol/acp';
import type { HostDatabase } from '../../storage/db.js';
import {
  assertAcpPathAllowed,
  prepareAcpSpawnCommand,
  resolveAcpBlockedPaths,
  resolveAcpProfileEnv,
} from './sandbox.js';
import type {
  AcpConfigOption,
  AcpMcpInjectionConfig,
  AcpModeInfo,
  AcpSandboxMode,
} from './types.js';

export interface AcpConnectionCallbacks {
  onUpdate?: (update: SharedAcpSessionUpdate) => void;
  onPermissionRequest?: (req: SharedAcpPermissionRequest) => Promise<SharedAcpPermissionDecision>;
  onElicitationRequest?: (req: SharedAcpElicitationRequest) => Promise<SharedAcpElicitationDecision>;
  onExit?: (err?: Error, stderrTail?: string) => void;
}

export interface AcpConnectionOptions {
  executable: string;
  args?: string[];
  cwd: string;
  allowedCwds?: string[];
  extraReadPaths?: string[];
  extraWritePaths?: string[];
  sandbox?: AcpSandboxMode;
  env?: NodeJS.ProcessEnv;
  profileEnv?: Record<string, string>;
  db?: HostDatabase;
  userId?: string;
  agentId?: string;
  hostDataDir?: string;
  agentsDir?: string;
  currentAgentId?: string;
  mcpConfig?: AcpMcpInjectionConfig | null;
  clientName?: string;
  clientVersion?: string;
  callbacks?: AcpConnectionCallbacks;
}

/**
 * Host Kernel ACP v1 connection wrapping the shared `SharedAcpConnection` in
 * `@rokbot/protocol/acp` with OS sandboxing, Vault env resolution/scrubbing,
 * and `assertNotProtectedHostPath` filesystem guards.
 */
export class AcpAgentConnection {
  private conn: SharedAcpConnection | null = null;
  private closed = false;
  private _scrubOutput: (text: string) => string = (t) => t;
  private readonly _blockedPaths: string[];
  private readonly _allowedRoots: string[];
  private _sandboxApplied = false;
  private callbacks: AcpConnectionCallbacks;

  constructor(private readonly opts: AcpConnectionOptions) {
    this._allowedRoots = [opts.cwd, ...(opts.allowedCwds ?? [])].filter(Boolean);
    this._blockedPaths = resolveAcpBlockedPaths(opts.hostDataDir ?? opts.db?.dataDir, {
      agentsDir: opts.agentsDir ?? opts.db?.agentsDir,
      currentAgentId: opts.currentAgentId ?? opts.agentId,
    });
    this.callbacks = opts.callbacks ?? {};
  }

  setCallbacks(next: AcpConnectionCallbacks): void {
    this.callbacks = next;
    this.conn?.setCallbacks(next);
  }

  get pid(): number | null {
    return this.conn?.pid ?? null;
  }

  get isAlive(): boolean {
    return Boolean(!this.closed && this.conn?.isAlive);
  }

  get activeSessionId(): string | null {
    return this.conn?.activeSessionId ?? null;
  }

  get initResult(): SharedAcpInitializeResult | null {
    return this.conn?.initResult ?? null;
  }

  get availableModes(): readonly AcpModeInfo[] {
    return this.conn?.availableModes ?? [];
  }

  get currentModeId(): string | null {
    return this.conn?.currentModeId ?? null;
  }

  get configOptions(): readonly AcpConfigOption[] {
    return this.conn?.configOptions ?? [];
  }

  get availableModels(): readonly { id: string; name?: string }[] {
    return this.conn?.availableModels ?? [];
  }

  get currentModelId(): string | null {
    return this.conn?.currentModelId ?? null;
  }

  get sandboxApplied(): boolean {
    return this._sandboxApplied;
  }

  get stderrTail(): string {
    return this.conn?.stderrTail ?? '';
  }

  scrub(text: string): string {
    return this._scrubOutput(text);
  }

  async start(): Promise<SharedAcpInitializeResult> {
    if (this.conn?.initResult && this.conn.isAlive) return this.conn.initResult;
    if (this.closed) throw new Error('ACP connection is closed');

    const sandboxMode: AcpSandboxMode = this.opts.sandbox ?? 'none';
    const spawnSpec = prepareAcpSpawnCommand(this.opts.executable, this.opts.args ?? [], {
      sandbox: sandboxMode,
      cwd: this.opts.cwd,
      allowedCwds: this.opts.allowedCwds,
      extraReadPaths: this.opts.extraReadPaths,
      extraWritePaths: this.opts.extraWritePaths,
      hostDataDir: this.opts.hostDataDir ?? this.opts.db?.dataDir,
      blockedPaths: this._blockedPaths,
    });
    this._sandboxApplied = spawnSpec.sandboxApplied;

    const envRes = resolveAcpProfileEnv({
      db: this.opts.db,
      userId: this.opts.userId,
      agentId: this.opts.agentId,
      baseEnv: this.opts.env ?? process.env,
      profileEnv: this.opts.profileEnv,
      executable: this.opts.executable,
      confined: spawnSpec.sandboxApplied,
    });
    this._scrubOutput = envRes.scrubOutput;

    const conn = new SharedAcpConnection({
      command: spawnSpec.command,
      args: spawnSpec.args,
      cwd: this.opts.cwd,
      env: envRes.env,
      mcpConfig: this.opts.mcpConfig,
      clientName: this.opts.clientName ?? 'rokbot-host',
      clientVersion: this.opts.clientVersion ?? '0.3.8',
      validatePath: (rel) => assertAcpPathAllowed(rel, this._allowedRoots, this._blockedPaths),
      scrubOutput: envRes.scrubOutput,
      callbacks: this.callbacks,
    });
    this.conn = conn;
    return conn.start();
  }

  async ensureSession(cwd: string, externalSessionId?: string): Promise<string> {
    if (!this.conn) throw new Error('ACP connection not started');
    return this.conn.ensureSession(cwd, externalSessionId);
  }

  async setMode(modeId: string): Promise<void> {
    if (!this.conn) throw new Error('ACP connection not started');
    return this.conn.setMode(modeId);
  }

  async setConfigOption(configId: string, value: string): Promise<AcpConfigOption[]> {
    if (!this.conn) throw new Error('ACP connection not started');
    return this.conn.setConfigOption(configId, value);
  }

  async setModel(modelId: string): Promise<void> {
    if (!this.conn) throw new Error('ACP connection not started');
    return this.conn.setModel(modelId);
  }

  async promptTurn(
    prompt: string | SharedAcpContentBlock[],
    opts?: { signal?: AbortSignal; timeoutMs?: number; meta?: Record<string, unknown> },
  ): Promise<{ stopReason?: string; usage?: SharedAcpUsageInfo }> {
    if (!this.conn) throw new Error('ACP connection not started');
    return this.conn.promptTurn(prompt, opts);
  }

  cancel(): void {
    this.conn?.cancel();
  }

  close(): void {
    this.closed = true;
    this.conn?.close();
    this.conn = null;
  }
}

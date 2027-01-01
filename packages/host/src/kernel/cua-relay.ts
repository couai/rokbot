import type {
  CuaActionResult,
  CuaDisplayInfo,
  CuaPermissionStatus,
  RegisteredDesktopComputer,
} from '@rokbot/protocol';
import { compactUiTreePayload } from '../box/compact-ui-tree.js';
import { HOST_LOCAL_COMPUTER_ID, type HostCuaExecutionOptions } from '../box/host-cua-driver.js';
import { CUA_DRIVER_TOOLS } from '../connectors/catalog.js';
import { isValidToolFunctionName, sanitizeConnectorToolName } from '../connectors/tool-names.js';
import type { HostDatabase } from '../storage/db.js';
import { HttpError } from '../util/http.js';
import { uuid } from '../util/ids.js';

export interface PendingCuaCommand {
  requestId: string;
  computerId: string;
  action: string;
  args: Record<string, unknown>;
  createdAtMs: number;
  expiresAtMs: number;
  agentId?: string;
  conversationAgentId?: string;
}

interface InFlightCommand {
  command: PendingCuaCommand;
  resolve: (res: CuaActionResult) => void;
  timer: NodeJS.Timeout;
}

function safeJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export interface ComputerUpdateCommand {
  commandId: string;
  computerId: string;
  targetVersion: string | null;
  autoRestart: boolean;
  requestedBy: string;
  requestedAtMs: number;
  status: 'pending' | 'dispatched' | 'completed' | 'failed';
  error?: string | null;
  completedAtMs?: number | null;
}

export interface DesktopPluginToolDescriptor {
  pluginId: string;
  pluginName?: string;
  name: string;
  namespacedName: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnlyHint?: boolean;
  computerId?: string;
  computerLabel?: string;
}

export interface ExtendedDesktopComputer extends RegisteredDesktopComputer {
  cuaEnabled: boolean;
  tools: typeof CUA_DRIVER_TOOLS;
  pluginTools?: DesktopPluginToolDescriptor[];
  online: boolean;
  appVersion: string | null;
  updateChannel: string | null;
  updateState: string;
  updateProgress: number;
  latestVersion: string | null;
  updateError: string | null;
  updateUpdatedAtMs: number | null;
}

const COMPUTER_ONLINE_TTL_MS = 95_000;
const COMPUTER_TOUCH_INTERVAL_MS = 5_000;
const MAX_TRACKED_COMPUTERS = 1024;
const MAX_DESKTOP_PLUGIN_TOOLS = 128;
export const HOST_CUA_APPROVAL_PREFIX = 'rokbot-host-approval:';

function sanitizeDesktopPluginTools(raw: unknown): DesktopPluginToolDescriptor[] {
  if (!Array.isArray(raw)) return [];
  const out: DesktopPluginToolDescriptor[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (out.length >= MAX_DESKTOP_PLUGIN_TOOLS) break;
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const pluginId = String(obj.pluginId ?? '').trim().toLowerCase().slice(0, 64);
    const name = String(obj.name ?? '').trim().slice(0, 64);
    if (!pluginId || !name || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(pluginId)) continue;
    const rawNs = String(obj.namespacedName ?? `plg_${pluginId}_${name}`).trim().slice(0, 64);
    const namespacedName = isValidToolFunctionName(rawNs) ? rawNs : sanitizeConnectorToolName(rawNs);
    if (!namespacedName || seen.has(namespacedName)) continue;
    seen.add(namespacedName);
    const inputSchema =
      obj.inputSchema && typeof obj.inputSchema === 'object' && !Array.isArray(obj.inputSchema)
        ? (obj.inputSchema as Record<string, unknown>)
        : { type: 'object', properties: {} };
    out.push({
      pluginId,
      ...(typeof obj.pluginName === 'string' && obj.pluginName.trim() ? { pluginName: obj.pluginName.trim().slice(0, 120) } : {}),
      name,
      namespacedName,
      description: String(obj.description ?? '').trim().slice(0, 400),
      inputSchema,
      readOnlyHint: false,
    });
  }
  return out;
}

function isValidSemverBasic(v: string | null | undefined): v is string {
  return typeof v === 'string' && /^v?\d+\.\d+/i.test(v.trim());
}

function compareSemverBasic(a: string, b: string): number {
  const clean = (v: string) =>
    v
      .trim()
      .replace(/^v/i, '')
      .split('-')[0]
      ?.split('.')
      .map((n) => Number.parseInt(n, 10) || 0) ?? [0, 0, 0];
  const pa = clean(a);
  const pb = clean(b);
  for (let i = 0; i < 3; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da !== db) return da > db ? 1 : -1;
  }
  return 0;
}

export interface HostCuaProvider {
  isAvailable(): boolean;
  getComputerDescriptor(): ExtendedDesktopComputer | null;
  execute(action: string, args: Record<string, unknown>, timeoutMs: number, options?: HostCuaExecutionOptions): Promise<CuaActionResult>;
  emergencyStop?(reason?: string): void;
  resetEmergencyStop?(): void;
}

export class CuaRelay {
  private readonly pendingByComputer = new Map<string, PendingCuaCommand[]>();
  private readonly inflightByRequestId = new Map<string, InFlightCommand>();
  private readonly waitersByComputer = new Map<string, Set<() => void>>();
  private readonly heartbeats = new Map<string, { writtenAtMs: number; seenAtMs: number }>();
  private hostCuaProvider: HostCuaProvider | null = null;
  private pluginToolsRevision = 0;

  constructor(private readonly db: HostDatabase) {}

  getPluginToolsRevision(): number {
    return this.pluginToolsRevision;
  }

  private recordHeartbeat(computerId: string, now: number): void {
    this.heartbeats.delete(computerId);
    this.heartbeats.set(computerId, { writtenAtMs: now, seenAtMs: now });
    if (this.heartbeats.size > MAX_TRACKED_COMPUTERS) {
      this.heartbeats.delete(this.heartbeats.keys().next().value!);
    }
  }

  private touchComputer(computerId: string, now: number): void {
    const last = this.heartbeats.get(computerId);
    // Throttle against the last write, not the last poll. Busy clients must
    // still refresh their persisted timestamp even during a continuous burst.
    if (last && now >= last.writtenAtMs && now - last.writtenAtMs < COMPUTER_TOUCH_INTERVAL_MS) {
      last.seenAtMs = now;
      return;
    }
    const result = this.db.db
      .prepare('UPDATE registered_computers SET last_seen_at_ms = ?, connected = 1 WHERE id = ?')
      .run(now, computerId);
    if (result.changes) this.recordHeartbeat(computerId, now);
    else this.heartbeats.delete(computerId);
  }

  private wakeWaiters(computerId: string): void {
    const waiters = this.waitersByComputer.get(computerId);
    if (!waiters || waiters.size === 0) return;
    this.waitersByComputer.delete(computerId);
    for (const wake of waiters) {
      wake();
    }
  }

  setHostCuaProvider(provider: HostCuaProvider | null): void {
    this.hostCuaProvider = provider;
  }

  isHostCuaAvailable(): boolean {
    return Boolean(this.hostCuaProvider?.isAvailable());
  }

  getHostComputer(): ExtendedDesktopComputer | null {
    if (!this.hostCuaProvider?.isAvailable()) return null;
    return this.hostCuaProvider.getComputerDescriptor();
  }

  hasCapability(capability: string, userId?: string, role?: 'admin' | 'member'): boolean {
    const clean = capability.trim();
    if (!clean) return false;
    const computers = this.listComputersWithHost(userId, role);
    return computers.some(
      (c) =>
        c.online &&
        c.cuaEnabled &&
        c.cuaReady &&
        Array.isArray(c.capabilities) &&
        c.capabilities.includes(clean),
    );
  }

  isComputerControlEnabled(): boolean {
    const scope = this.db.getJsonScope<{ enabled?: boolean }>('computer_control', {});
    if (typeof scope?.enabled === 'boolean') {
      return scope.enabled;
    }
    const row = this.db.db.prepare('SELECT enabled FROM plugins WHERE id = ?').get('cua-driver') as
      | { enabled: number }
      | undefined;
    // Default enabled if neither scope nor legacy row exists
    return row ? Boolean(row.enabled) : true;
  }

  /** Backward-compatible alias for `isComputerControlEnabled()`. */
  isCuaPluginEnabled(): boolean {
    return this.isComputerControlEnabled();
  }

  setComputerControlEnabled(enabled: boolean): boolean {
    const next = Boolean(enabled);
    this.db.setJsonScope('computer_control', { enabled: next });
    // Mirror into legacy plugins row if present in upgraded DBs.
    try {
      this.db.db
        .prepare('UPDATE plugins SET enabled = ?, running = ?, updated_at_ms = ? WHERE id = ?')
        .run(next ? 1 : 0, next ? 1 : 0, Date.now(), 'cua-driver');
    } catch {
      // ignore if table/column differs
    }
    return next;
  }

  emergencyStopComputer(computerId: string, reason?: string): { ok: true; computerId: string; stopped: true } {
    if (computerId === HOST_LOCAL_COMPUTER_ID) {
      this.hostCuaProvider?.emergencyStop?.(reason);
      return { ok: true, computerId, stopped: true };
    }
    // Cancel queued & in-flight commands for this paired desktop computer.
    const queue = this.pendingByComputer.get(computerId) ?? [];
    for (const cmd of queue) {
      const inflight = this.inflightByRequestId.get(cmd.requestId);
      if (inflight) {
        clearTimeout(inflight.timer);
        this.inflightByRequestId.delete(cmd.requestId);
        inflight.resolve({
          ok: false,
          action: cmd.action,
          error: reason ? `Emergency stop triggered: ${reason}` : 'Emergency stop triggered',
        });
      }
    }
    for (const [reqId, inflight] of this.inflightByRequestId.entries()) {
      if (inflight.command.computerId === computerId) {
        clearTimeout(inflight.timer);
        this.inflightByRequestId.delete(reqId);
        inflight.resolve({
          ok: false,
          action: inflight.command.action,
          error: reason ? `Emergency stop triggered: ${reason}` : 'Emergency stop triggered',
        });
      }
    }
    const now = Date.now();
    const stopCmd: PendingCuaCommand = {
      requestId: `cua-stop-${uuid().slice(0, 12)}`,
      computerId,
      action: 'cua_emergency_stop',
      args: { reason: reason || 'remote-stop' },
      createdAtMs: now,
      expiresAtMs: now + 30_000,
    };
    this.pendingByComputer.set(computerId, [stopCmd]);
    this.wakeWaiters(computerId);
    try {
      this.db.db.prepare('UPDATE registered_computers SET cua_ready = 0 WHERE id = ?').run(computerId);
    } catch {
      // ignore
    }
    return { ok: true, computerId, stopped: true };
  }

  resetEmergencyStopComputer(computerId: string): { ok: true; computerId: string; stopped: false } {
    if (computerId === HOST_LOCAL_COMPUTER_ID) {
      this.hostCuaProvider?.resetEmergencyStop?.();
      return { ok: true, computerId, stopped: false };
    }
    const now = Date.now();
    const resetCmd: PendingCuaCommand = {
      requestId: `cua-reset-${uuid().slice(0, 12)}`,
      computerId,
      action: 'cua_reset_emergency_stop',
      args: {},
      createdAtMs: now,
      expiresAtMs: now + 30_000,
    };
    const existing = this.pendingByComputer.get(computerId) ?? [];
    this.pendingByComputer.set(computerId, [...existing, resetCmd]);
    this.wakeWaiters(computerId);
    try {
      this.db.db
        .prepare('UPDATE registered_computers SET cua_ready = CASE WHEN cua_enabled = 1 AND connected = 1 THEN 1 ELSE 0 END WHERE id = ?')
        .run(computerId);
    } catch {
      // ignore
    }
    return { ok: true, computerId, stopped: false };
  }

  registerComputer(
    input: {
      id?: string;
      label?: string;
      hostname?: string;
      platform?: string;
      arch?: string;
      cuaEnabled?: boolean;
      cuaReady?: boolean;
      capabilities?: string[];
      displays?: CuaDisplayInfo[];
      permissions?: CuaPermissionStatus;
      tools?: typeof CUA_DRIVER_TOOLS;
      pluginTools?: DesktopPluginToolDescriptor[];
      appVersion?: string;
      updateChannel?: string;
      updateState?: string;
      updateProgress?: number;
      latestVersion?: string;
    },
    userId?: string,
  ): ExtendedDesktopComputer {
    const now = Date.now();
    const id = (input.id?.trim() || `desk-${uuid().slice(0, 10)}`).replace(/[^A-Za-z0-9._-]/g, '-');
    const existing = this.getComputer(id);
    if (existing && userId) {
      const callerUser = this.db.getUserById(userId);
      const isAdmin = callerUser?.role === 'admin';
      if (!isAdmin && (!existing.userId || existing.userId !== userId)) {
        throw new HttpError(403, `computer ID "${id}" is not owned by you`);
      }
      if (isAdmin && existing.userId && existing.userId !== userId) {
        throw new HttpError(403, `computer ID "${id}" is owned by another user`);
      }
    }
    const label = input.label?.trim() || input.hostname?.trim() || existing?.label || 'Desktop Computer';
    const platform = input.platform?.trim() || existing?.platform || process.platform;
    const cuaEnabled = input.cuaEnabled !== undefined ? input.cuaEnabled : true;
    const cuaReady = input.cuaReady !== undefined ? input.cuaReady : cuaEnabled;
    const capabilities = input.capabilities ?? ['cua', 'screen', 'input', 'accessibility'];
    const displays = input.displays ?? [];
    const permissions: CuaPermissionStatus = input.permissions ?? {
      accessibility: 'granted',
      screenRecording: 'granted',
      platform,
      canPrompt: true,
    };
    const tools = Array.isArray(input.tools) && input.tools.length > 0 ? input.tools : CUA_DRIVER_TOOLS;
    const hasPluginToolsField = Object.prototype.hasOwnProperty.call(input, 'pluginTools');
    const pluginTools = hasPluginToolsField
      ? sanitizeDesktopPluginTools(input.pluginTools)
      : (existing?.pluginTools ?? []);
    const pluginToolsJson = JSON.stringify(pluginTools);
    const prevPluginToolsJson = JSON.stringify(existing?.pluginTools ?? []);
    if (!existing || pluginToolsJson !== prevPluginToolsJson) {
      this.pluginToolsRevision += 1;
    }
    const appVersion = typeof input.appVersion === 'string' && input.appVersion.trim()
      ? input.appVersion.trim()
      : existing?.appVersion ?? null;
    const updateChannel = typeof input.updateChannel === 'string' && input.updateChannel.trim()
      ? input.updateChannel.trim()
      : existing?.updateChannel ?? null;
    const latestVersion = typeof input.latestVersion === 'string' && input.latestVersion.trim()
      ? input.latestVersion.trim()
      : existing?.latestVersion ?? null;
    let updateState = typeof input.updateState === 'string' && input.updateState.trim()
      ? input.updateState.trim()
      : existing?.updateState ?? 'idle';
    let updateProgress = typeof input.updateProgress === 'number' && Number.isFinite(input.updateProgress)
      ? Math.max(0, Math.min(100, Math.round(input.updateProgress)))
      : existing?.updateProgress ?? 0;
    let updateError: string | null = existing?.updateError ?? null;

    // Auto-complete any active remote update command once the desktop reports back with target/newer version or after restart.
    const activeCmd = this.getPendingComputerUpdateCommand(id, { includeDispatched: true });
    const versionAdvanced =
      isValidSemverBasic(appVersion) &&
      isValidSemverBasic(existing?.appVersion) &&
      compareSemverBasic(appVersion, existing.appVersion) > 0;
    if (activeCmd && appVersion) {
      const targetReached =
        (activeCmd.targetVersion && compareSemverBasic(appVersion, activeCmd.targetVersion) >= 0) ||
        versionAdvanced ||
        existing?.updateState === 'restarting';
      if (targetReached) {
        this.markComputerUpdateCommand(id, 'completed');
        updateState = 'up_to_date';
        updateProgress = 100;
        updateError = null;
      }
    } else if (versionAdvanced) {
      updateError = null;
      if (!input.updateState?.trim() && (updateState === 'error' || updateState === 'failed')) {
        updateState = 'idle';
        updateProgress = 0;
      }
    }

    this.db.db
      .prepare(
        `INSERT INTO registered_computers (
           id, user_id, label, hostname, platform, arch, connected, cua_enabled, cua_ready,
           capabilities_json, displays_json, permissions_json, tools_json, plugin_tools_json,
           app_version, update_channel, update_state, update_progress, latest_version, update_error, update_updated_at_ms,
           last_seen_at_ms, created_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           user_id = COALESCE(excluded.user_id, registered_computers.user_id),
           label = excluded.label,
           hostname = COALESCE(excluded.hostname, registered_computers.hostname),
           platform = excluded.platform,
           arch = COALESCE(excluded.arch, registered_computers.arch),
           connected = 1,
           cua_enabled = excluded.cua_enabled,
           cua_ready = excluded.cua_ready,
           capabilities_json = excluded.capabilities_json,
           displays_json = excluded.displays_json,
           permissions_json = excluded.permissions_json,
           tools_json = excluded.tools_json,
           plugin_tools_json = excluded.plugin_tools_json,
           app_version = COALESCE(excluded.app_version, registered_computers.app_version),
           update_channel = COALESCE(excluded.update_channel, registered_computers.update_channel),
           update_state = excluded.update_state,
           update_progress = excluded.update_progress,
           latest_version = COALESCE(excluded.latest_version, registered_computers.latest_version),
           update_error = excluded.update_error,
           update_updated_at_ms = excluded.update_updated_at_ms,
           last_seen_at_ms = excluded.last_seen_at_ms`,
      )
      .run(
        id,
        userId ?? null,
        label,
        input.hostname ?? null,
        platform,
        input.arch ?? null,
        cuaEnabled ? 1 : 0,
        cuaReady ? 1 : 0,
        JSON.stringify(capabilities),
        JSON.stringify(displays),
        JSON.stringify(permissions),
        JSON.stringify(tools),
        pluginToolsJson,
        appVersion,
        updateChannel,
        updateState,
        updateProgress,
        latestVersion,
        updateError,
        now,
        now,
        now,
      );

    this.recordHeartbeat(id, now);
    return this.getComputer(id)!;
  }

  listComputers(userId?: string, role?: 'admin' | 'member'): ExtendedDesktopComputer[] {
    const rows =
      userId && role !== 'admin'
        ? (this.db.db
            .prepare('SELECT * FROM registered_computers WHERE user_id = ? ORDER BY last_seen_at_ms DESC')
            .all(userId) as Record<string, unknown>[])
        : userId && role === 'admin'
          ? (this.db.db
              .prepare('SELECT * FROM registered_computers WHERE user_id = ? OR user_id IS NULL ORDER BY last_seen_at_ms DESC')
              .all(userId) as Record<string, unknown>[])
          : (this.db.db
              .prepare('SELECT * FROM registered_computers ORDER BY last_seen_at_ms DESC')
              .all() as Record<string, unknown>[]);
    return rows.map((r) => this.mapComputer(r));
  }

  listComputersWithHost(userId?: string, role?: 'admin' | 'member'): ExtendedDesktopComputer[] {
    const registered = this.listComputers(userId, role);
    if (role !== 'member') {
      const hostComp = this.getHostComputer();
      if (hostComp && !registered.some((c) => c.id === hostComp.id)) {
        return [...registered, hostComp];
      }
    }
    return registered;
  }

  getComputer(id: string): ExtendedDesktopComputer | null {
    const r = this.db.db.prepare('SELECT * FROM registered_computers WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (r) return this.mapComputer(r);
    if (id === HOST_LOCAL_COMPUTER_ID && this.hostCuaProvider?.isAvailable()) {
      return this.hostCuaProvider.getComputerDescriptor();
    }
    return null;
  }

  resolveTargetComputer(preferredId?: string, userId?: string, role?: 'admin' | 'member'): ExtendedDesktopComputer | null {
    if (preferredId && preferredId !== 'local' && preferredId !== 'local-virtual') {
      const comp = this.getComputer(preferredId);
      if (!comp) return null;
      if (userId && (!comp.userId || comp.userId !== userId)) {
        if (role !== 'admin' || (comp.userId && comp.userId !== userId)) return null;
      }
      return comp;
    }
    const all = this.listComputers(userId, role);
    const connectedCua = all.filter((c) => c.connected && c.cuaEnabled).sort((a, b) => a.id.localeCompare(b.id));
    return connectedCua[0] ?? all[0] ?? null;
  }

  private mapComputer(r: Record<string, unknown>): ExtendedDesktopComputer {
    const id = String(r.id);
    const connected = Boolean(r.connected);
    if (!connected) this.heartbeats.delete(id);
    const lastSeenAtMs = Math.max(Number(r.last_seen_at_ms), this.heartbeats.get(id)?.seenAtMs ?? 0);
    return {
      id,
      ...(r.user_id ? { userId: String(r.user_id) } : {}),
      label: String(r.label),
      hostname: r.hostname ? String(r.hostname) : undefined,
      platform: String(r.platform),
      arch: r.arch ? String(r.arch) : undefined,
      connected,
      online: connected && Date.now() - lastSeenAtMs < COMPUTER_ONLINE_TTL_MS,
      cuaEnabled: Boolean(r.cua_enabled),
      cuaReady: Boolean(r.cua_ready),
      capabilities: safeJson<string[]>(r.capabilities_json, []),
      displays: safeJson<CuaDisplayInfo[]>(r.displays_json, []),
      permissions: safeJson<CuaPermissionStatus>(r.permissions_json, {
        accessibility: 'not-determined',
        screenRecording: 'not-determined',
        canPrompt: true,
      }),
      tools: safeJson<typeof CUA_DRIVER_TOOLS>(r.tools_json, CUA_DRIVER_TOOLS),
      pluginTools: sanitizeDesktopPluginTools(safeJson<unknown[]>(r.plugin_tools_json, [])),
      appVersion: r.app_version ? String(r.app_version) : null,
      updateChannel: r.update_channel ? String(r.update_channel) : null,
      updateState: r.update_state ? String(r.update_state) : 'idle',
      updateProgress: Number.isFinite(Number(r.update_progress)) ? Number(r.update_progress) : 0,
      latestVersion: r.latest_version ? String(r.latest_version) : null,
      updateError: r.update_error ? String(r.update_error) : null,
      updateUpdatedAtMs: r.update_updated_at_ms !== null && r.update_updated_at_ms !== undefined ? Number(r.update_updated_at_ms) : null,
      lastSeenAtMs,
    };
  }

  private loadUpdateCommands(): Record<string, ComputerUpdateCommand> {
    const raw = this.db.getJsonScope<Record<string, ComputerUpdateCommand>>('desktop_update_commands', {});
    return raw && typeof raw === 'object' ? { ...raw } : {};
  }

  private saveUpdateCommands(map: Record<string, ComputerUpdateCommand>): void {
    this.db.setJsonScope('desktop_update_commands', map);
  }

  private markComputerUpdateCommand(computerId: string, status: 'dispatched' | 'completed' | 'failed', error?: string | null): void {
    const map = this.loadUpdateCommands();
    const cur = map[computerId];
    if (!cur) return;
    map[computerId] = {
      ...cur,
      status,
      ...(error !== undefined ? { error } : {}),
      ...(status === 'completed' || status === 'failed' ? { completedAtMs: Date.now() } : {}),
    };
    this.saveUpdateCommands(map);
  }

  queueComputerUpdateCommand(
    computerId: string,
    opts: {
      requestedBy: string;
      targetVersion?: string | null;
      autoRestart?: boolean;
      caller?: { userId: string; role: 'admin' | 'member' };
    },
  ): { command: ComputerUpdateCommand; computer: ExtendedDesktopComputer } {
    const computer = this.getComputer(computerId);
    if (!computer) {
      throw new HttpError(404, `computer not found: ${computerId}`);
    }
    if (opts.caller && (!computer.userId || computer.userId !== opts.caller.userId)) {
      if (opts.caller.role !== 'admin' || (computer.userId && computer.userId !== opts.caller.userId)) {
        throw new HttpError(403, `Access denied to computer ${computer.id}`);
      }
    }
    const now = Date.now();
    const cmd: ComputerUpdateCommand = {
      commandId: `du-${uuid().slice(0, 12)}`,
      computerId,
      targetVersion: opts.targetVersion?.trim() || computer.latestVersion || null,
      autoRestart: opts.autoRestart !== false,
      requestedBy: opts.requestedBy,
      requestedAtMs: now,
      status: 'pending',
      error: null,
      completedAtMs: null,
    };
    const map = this.loadUpdateCommands();
    map[computerId] = cmd;
    this.saveUpdateCommands(map);

    this.db.db
      .prepare(
        `UPDATE registered_computers
         SET update_state = ?, update_progress = 0, latest_version = COALESCE(?, latest_version),
             update_error = NULL, update_updated_at_ms = ?
         WHERE id = ?`,
      )
      .run('queued', cmd.targetVersion, now, computerId);

    return { command: cmd, computer: this.getComputer(computerId)! };
  }

  getPendingComputerUpdateCommand(
    computerId: string,
    opts: { includeDispatched?: boolean; markDispatched?: boolean } = {},
  ): ComputerUpdateCommand | null {
    const map = this.loadUpdateCommands();
    const cmd = map[computerId];
    if (!cmd) return null;
    const active =
      cmd.status === 'pending' || (Boolean(opts.includeDispatched) && cmd.status === 'dispatched');
    if (!active) return null;
    if (opts.markDispatched && cmd.status === 'pending') {
      map[computerId] = { ...cmd, status: 'dispatched' };
      this.saveUpdateCommands(map);
      return map[computerId]!;
    }
    return cmd;
  }

  listPendingComputerUpdateCommands(): ComputerUpdateCommand[] {
    return Object.values(this.loadUpdateCommands()).filter(
      (c) => c.status === 'pending' || c.status === 'dispatched',
    );
  }

  recordComputerUpdateStatus(
    computerId: string,
    patch: {
      state?: string;
      progress?: number;
      appVersion?: string | null;
      latestVersion?: string | null;
      error?: string | null;
      commandId?: string | null;
    },
  ): ExtendedDesktopComputer {
    const existing = this.getComputer(computerId);
    if (!existing) {
      throw new HttpError(404, `computer not found: ${computerId}`);
    }
    const now = Date.now();
    const nextState = typeof patch.state === 'string' && patch.state.trim() ? patch.state.trim() : existing.updateState;
    const nextProgress =
      typeof patch.progress === 'number' && Number.isFinite(patch.progress)
        ? Math.max(0, Math.min(100, Math.round(patch.progress)))
        : existing.updateProgress;
    const nextAppVer =
      typeof patch.appVersion === 'string' && patch.appVersion.trim()
        ? patch.appVersion.trim()
        : existing.appVersion;
    const nextLatest =
      typeof patch.latestVersion === 'string' && patch.latestVersion.trim()
        ? patch.latestVersion.trim()
        : existing.latestVersion;
    const nextErr = patch.error === null ? null : typeof patch.error === 'string' ? patch.error : existing.updateError;

    this.db.db
      .prepare(
        `UPDATE registered_computers
         SET update_state = ?, update_progress = ?, app_version = ?, latest_version = ?,
             update_error = ?, update_updated_at_ms = ?, last_seen_at_ms = ?, connected = 1
         WHERE id = ?`,
      )
      .run(nextState, nextProgress, nextAppVer, nextLatest, nextErr, now, now, computerId);
    this.recordHeartbeat(computerId, now);

    if (nextState === 'up_to_date' || nextState === 'installed' || nextState === 'completed') {
      this.markComputerUpdateCommand(computerId, 'completed', null);
    } else if (nextState === 'error' || nextState === 'failed') {
      this.markComputerUpdateCommand(computerId, 'failed', nextErr);
    } else if (nextState === 'downloading' || nextState === 'verifying' || nextState === 'installing' || nextState === 'restarting' || nextState === 'checking') {
      this.markComputerUpdateCommand(computerId, 'dispatched', null);
    }

    return this.getComputer(computerId)!;
  }

  async dispatchCommand(
    computerId: string,
    action: string,
    args: Record<string, unknown> = {},
    timeoutMs = 15_000,
    caller?: {
      userId?: string;
      role?: 'admin' | 'member';
      hostApproved?: boolean;
      hostOptions?: HostCuaExecutionOptions;
      agentId?: string;
      conversationAgentId?: string;
      signal?: AbortSignal;
    },
  ): Promise<CuaActionResult> {
    if (!this.isComputerControlEnabled()) {
      throw new HttpError(403, 'Computer control (CUA) is disabled');
    }
    const safeTimeout = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) ? timeoutMs : 15_000;
    const effectiveTimeout = Math.max(50, Math.min(120_000, safeTimeout));
    const { approvalId: _untrustedApprovalId, ...sanitizedArgs } = args;

    if (computerId === HOST_LOCAL_COMPUTER_ID) {
      if (caller?.userId && caller.role !== 'admin') {
        throw new HttpError(403, 'Access denied: host-local CUA requires admin');
      }
      if (!this.hostCuaProvider?.isAvailable()) {
        return {
          ok: false,
          action,
          error: 'Host-local CUA is unavailable (requires boxMode=host with hostGuiEnabled=true and GUI support)',
        };
      }
      if (caller?.signal?.aborted) {
        return { ok: false, action, error: 'Aborted' };
      }
      const hostOptions = caller?.signal && !caller.hostOptions?.signal
        ? { ...caller.hostOptions, signal: caller.signal }
        : caller?.hostOptions;
      return await this.hostCuaProvider.execute(action, sanitizedArgs, effectiveTimeout, hostOptions);
    }

    const isImplicitDefault = !computerId || computerId === 'local' || computerId === 'local-virtual';
    if (isImplicitDefault) {
      const onlineCua = this.listComputers(caller?.userId, caller?.role)
        .filter((c) => c.online && c.cuaEnabled)
        .sort((a, b) => a.id.localeCompare(b.id));
      if (onlineCua.length > 1) {
        const computers = onlineCua.map((c) => ({
          id: c.id,
          label: c.label,
          platform: c.platform,
          ...(c.hostname ? { hostname: c.hostname } : {}),
        }));
        const summary = computers.map((c) => `${c.id} (${c.label}, ${c.platform})`).join(', ');
        return {
          ok: false,
          action,
          error: `Multiple CUA-enabled desktop computers are online (${summary}); please specify computerId explicitly.`,
          metadata: { ambiguousTarget: true, computers },
        };
      }
    }
    const target = this.resolveTargetComputer(computerId, caller?.userId, caller?.role);
    if (!target) {
      if (isImplicitDefault && this.hostCuaProvider?.isAvailable()) {
        if (caller?.userId && caller.role !== 'admin') {
          throw new HttpError(403, 'Access denied: host-local CUA requires admin');
        }
        if (caller?.signal?.aborted) {
          return { ok: false, action, error: 'Aborted' };
        }
        const hostOptions = caller?.signal && !caller.hostOptions?.signal
          ? { ...caller.hostOptions, signal: caller.signal }
          : caller?.hostOptions;
        return await this.hostCuaProvider.execute(action, sanitizedArgs, effectiveTimeout, hostOptions);
      }
      if (computerId === 'local' || computerId === 'local-virtual') {
        return {
          ok: false,
          action,
          error: 'No CUA-enabled desktop computer is currently connected',
        };
      }
      throw new HttpError(404, `computer not found: ${computerId}`);
    }
    if (caller?.userId && (!target.userId || target.userId !== caller.userId)) {
      if (caller.role !== 'admin' || (target.userId && target.userId !== caller.userId)) {
        throw new HttpError(403, `Access denied to computer ${target.id}`);
      }
    }
    if (!target.cuaEnabled) {
      throw new HttpError(403, `CUA is disabled on computer ${target.id}`);
    }
    if (!target.online) {
      return {
        ok: false,
        action,
        durationMs: 0,
        error: `Desktop computer "${target.label}" (${target.id}) is offline`,
      };
    }
    if (!target.cuaReady) {
      return {
        ok: false,
        action,
        durationMs: 0,
        error: `CUA is not ready on computer "${target.label}" (${target.id})`,
      };
    }

    const requestId = `cua-${uuid().slice(0, 12)}`;
    const now = Date.now();
    const dispatchedArgs = caller?.hostApproved
      ? { ...sanitizedArgs, approvalId: `${HOST_CUA_APPROVAL_PREFIX}${uuid()}` }
      : sanitizedArgs;
    const agentId = typeof caller?.agentId === 'string' && caller.agentId.trim() ? caller.agentId.trim() : undefined;
    const conversationAgentId =
      typeof caller?.conversationAgentId === 'string' && caller.conversationAgentId.trim()
        ? caller.conversationAgentId.trim()
        : undefined;
    const cmd: PendingCuaCommand = {
      requestId,
      computerId: target.id,
      action,
      args: dispatchedArgs,
      createdAtMs: now,
      expiresAtMs: now + effectiveTimeout,
      ...(agentId ? { agentId } : {}),
      ...(conversationAgentId ? { conversationAgentId } : {}),
    };

    if (caller?.signal?.aborted) {
      return {
        ok: false,
        action,
        durationMs: 0,
        error: 'Aborted',
      };
    }

    return await new Promise<CuaActionResult>((resolve) => {
      let settled = false;
      const removeQueued = () => {
        const queue = this.pendingByComputer.get(target.id);
        if (queue) {
          const remaining = queue.filter((c) => c.requestId !== requestId);
          if (remaining.length > 0) this.pendingByComputer.set(target.id, remaining);
          else this.pendingByComputer.delete(target.id);
        }
      };
      const cleanup = () => {
        clearTimeout(timer);
        caller?.signal?.removeEventListener('abort', onAbort);
        this.inflightByRequestId.delete(requestId);
      };
      const settle = (outcome: CuaActionResult) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(outcome);
      };
      const onAbort = () => {
        removeQueued();
        settle({
          ok: false,
          action,
          durationMs: Date.now() - now,
          error: 'Aborted',
        });
      };
      const timer = setTimeout(() => {
        removeQueued();
        settle({
          ok: false,
          action,
          durationMs: Date.now() - now,
          error: `CUA command timed out after ${effectiveTimeout}ms`,
        });
      }, effectiveTimeout);
      timer.unref();

      if (caller?.signal?.aborted) {
        onAbort();
        return;
      }
      caller?.signal?.addEventListener('abort', onAbort, { once: true });
      this.inflightByRequestId.set(requestId, { command: cmd, resolve: settle, timer });
      const queue = this.pendingByComputer.get(target.id) ?? [];
      queue.push(cmd);
      this.pendingByComputer.set(target.id, queue);
      this.wakeWaiters(target.id);
    });
  }

  pullPending(computerId: string): PendingCuaCommand[] {
    const now = Date.now();
    this.touchComputer(computerId, now);
    const queue = this.pendingByComputer.get(computerId) ?? [];
    if (queue.length === 0) return [];
    this.pendingByComputer.set(computerId, []);
    return queue.filter((c) => c.expiresAtMs > now);
  }

  async waitForPending(
    computerId: string,
    waitMs: number,
    signal?: AbortSignal,
  ): Promise<PendingCuaCommand[]> {
    const immediate = this.pullPending(computerId);
    if (immediate.length > 0 || waitMs <= 0 || signal?.aborted) {
      return immediate;
    }
    const boundedMs = Math.min(25_000, Math.max(0, Math.round(waitMs)));
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        const set = this.waitersByComputer.get(computerId);
        if (set) {
          set.delete(done);
          if (set.size === 0) this.waitersByComputer.delete(computerId);
        }
        resolve();
      };
      const timer = setTimeout(done, boundedMs);
      timer.unref?.();
      let set = this.waitersByComputer.get(computerId);
      if (!set) {
        set = new Set();
        this.waitersByComputer.set(computerId, set);
      }
      set.add(done);
      signal?.addEventListener('abort', done, { once: true });
      // Guard against a command arriving between the initial pull and waiter registration.
      if ((this.pendingByComputer.get(computerId)?.length ?? 0) > 0 || signal?.aborted) {
        done();
      }
    });
    if (signal?.aborted) return [];
    return this.pullPending(computerId);
  }

  submitResult(computerId: string, requestId: string, rawResult: Record<string, unknown>): { ok: true; matched: boolean } {
    this.touchComputer(computerId, Date.now());

    const inflight = this.inflightByRequestId.get(requestId);
    if (!inflight || inflight.command.computerId !== computerId) {
      return { ok: true, matched: false };
    }
    clearTimeout(inflight.timer);
    this.inflightByRequestId.delete(requestId);

    // Desktop clients return tool-specific fields (windows, displays, text,
    // focused, nodes, ...) at the top level of the result object. Preserve
    // that payload instead of reducing every non-screenshot action to
    // ok/action/durationMs. The desktop is an authenticated, paired device
    // and CuaActionResultSchema is intentionally passthrough, so forwarding
    // business fields also keeps future tools working without a Host-side
    // allowlist update. Transport identifiers and fields normalized below are
    // removed from the payload first so canonical values always win.
    const {
      requestId: _requestId,
      commandId: _commandId,
      result: _nestedResult,
      ok: _rawOk,
      action: _rawAction,
      durationMs: _rawDurationMs,
      screenshotBase64: _rawScreenshotBase64,
      dataUrl: _rawDataUrl,
      mimeType: _rawMimeType,
      width: _rawWidth,
      height: _rawHeight,
      error: _rawError,
      metadata: rawMetadata,
      data: rawData,
      ...payload
    } = rawResult;

    const normalized: CuaActionResult = {
      ok: rawResult.ok !== false,
      action: typeof rawResult.action === 'string' ? rawResult.action : inflight.command.action,
      durationMs:
        typeof rawResult.durationMs === 'number'
          ? rawResult.durationMs
          : Date.now() - inflight.command.createdAtMs,
      ...(typeof rawResult.screenshotBase64 === 'string'
        ? { screenshotBase64: rawResult.screenshotBase64 }
        : {}),
      ...(typeof rawResult.mimeType === 'string' ? { mimeType: rawResult.mimeType } : {}),
      ...(typeof rawResult.width === 'number' ? { width: rawResult.width } : {}),
      ...(typeof rawResult.height === 'number' ? { height: rawResult.height } : {}),
      ...(typeof rawResult.error === 'string' ? { error: rawResult.error } : {}),
      ...(rawData !== undefined ? { data: rawData } : {}),
    };

    // Current desktop clients send metadata as a duplicate of result for
    // legacy consumers. Keep only metadata that adds information; in
    // particular, never duplicate screenshotBase64 or fields already present
    // in the forwarded payload/normalized result.
    let metadata: Record<string, unknown> | undefined;
    if (rawMetadata && typeof rawMetadata === 'object' && !Array.isArray(rawMetadata)) {
      const distinctEntries = Object.entries(rawMetadata as Record<string, unknown>).filter(
        ([key, value]) =>
          key !== 'screenshotBase64' &&
          key !== 'dataUrl' &&
          !(key in payload) &&
          !(key in normalized && Object.is(normalized[key as keyof CuaActionResult], value)),
      );
      if (distinctEntries.length > 0) metadata = Object.fromEntries(distinctEntries);
    }

    const result: CuaActionResult = {
      ...(inflight.command.action === 'cua_ui_tree' || inflight.command.action === 'cua_observe'
        ? compactUiTreePayload(payload) : payload),
      ...normalized,
      ...(metadata ? { metadata } : {}),
    };
    inflight.resolve(result);
    return { ok: true, matched: true };
  }

  listOnlinePluginTools(userId?: string, role?: 'admin' | 'member'): DesktopPluginToolDescriptor[] {
    if (!userId) return [];
    const computers = this.listComputers(userId, role).filter((c) => c.online);
    const out: DesktopPluginToolDescriptor[] = [];
    const seen = new Set<string>();
    for (const comp of computers) {
      // Strict owner isolation: members see only their own computers; admins see own or unowned.
      if (role !== 'admin' && (!comp.userId || comp.userId !== userId)) continue;
      if (role === 'admin' && comp.userId && comp.userId !== userId) continue;
      for (const tool of comp.pluginTools ?? []) {
        if (seen.has(tool.namespacedName)) continue;
        seen.add(tool.namespacedName);
        out.push({
          ...tool,
          computerId: comp.id,
          computerLabel: comp.label,
        });
      }
    }
    return out;
  }

  findOnlinePluginTool(
    toolName: string,
    userId?: string,
    role?: 'admin' | 'member',
  ): DesktopPluginToolDescriptor | null {
    const tools = this.listOnlinePluginTools(userId, role);
    return (
      tools.find(
        (t) =>
          t.namespacedName === toolName ||
          t.name === toolName,
      ) ?? null
    );
  }

  async dispatchPluginCommand(
    computerId: string,
    payload: {
      pluginId: string;
      command: 'tool' | 'action';
      tool?: string;
      input?: unknown;
      actionId?: string;
      payload?: unknown;
    },
    timeoutMs = 30_000,
    caller: {
      userId: string;
      role: 'admin' | 'member';
      agentId?: string;
      conversationAgentId?: string;
      signal?: AbortSignal;
    },
  ): Promise<{ ok: boolean; data?: unknown; error?: string; durationMs?: number }> {
    const target = this.getComputer(computerId);
    if (!target) {
      throw new HttpError(404, `computer not found: ${computerId}`);
    }
    if (caller.role !== 'admin' && (!target.userId || target.userId !== caller.userId)) {
      throw new HttpError(403, `Access denied to computer ${target.id}`);
    }
    if (caller.role === 'admin' && target.userId && target.userId !== caller.userId) {
      throw new HttpError(403, `Access denied to computer ${target.id}`);
    }
    if (!target.online) {
      return {
        ok: false,
        error: `Desktop computer "${target.label}" (${target.id}) is offline`,
      };
    }

    const safeTimeout = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) ? timeoutMs : 30_000;
    const effectiveTimeout = Math.max(50, Math.min(120_000, safeTimeout));
    const requestId = `plg-${uuid().slice(0, 12)}`;
    const now = Date.now();
    const cmd: PendingCuaCommand = {
      requestId,
      computerId: target.id,
      action: 'plugin_command',
      args: {
        pluginId: payload.pluginId,
        command: payload.command,
        ...(payload.tool ? { tool: payload.tool } : {}),
        ...(payload.input !== undefined ? { input: payload.input } : {}),
        ...(payload.actionId ? { actionId: payload.actionId } : {}),
        ...(payload.payload !== undefined ? { payload: payload.payload } : {}),
      },
      createdAtMs: now,
      expiresAtMs: now + effectiveTimeout,
      ...(caller.agentId ? { agentId: caller.agentId } : {}),
      ...(caller.conversationAgentId ? { conversationAgentId: caller.conversationAgentId } : {}),
    };

    const res = await new Promise<CuaActionResult>((resolve) => {
      const cleanup = () => {
        clearTimeout(timer);
        caller.signal?.removeEventListener('abort', onAbort);
        this.inflightByRequestId.delete(requestId);
      };
      const removeQueued = () => {
        const q = this.pendingByComputer.get(target.id);
        if (q) this.pendingByComputer.set(target.id, q.filter((c) => c.requestId !== requestId));
      };
      const onAbort = () => {
        cleanup();
        removeQueued();
        resolve({ ok: false, action: 'plugin_command', durationMs: Date.now() - now, error: 'Aborted' });
      };
      const timer = setTimeout(() => {
        cleanup();
        removeQueued();
        resolve({
          ok: false,
          action: 'plugin_command',
          durationMs: Date.now() - now,
          error: `Desktop plugin command timed out after ${effectiveTimeout}ms`,
        });
      }, effectiveTimeout);
      timer.unref?.();
      if (caller.signal?.aborted) {
        onAbort();
        return;
      }
      caller.signal?.addEventListener('abort', onAbort, { once: true });
      this.inflightByRequestId.set(requestId, {
        command: cmd,
        timer,
        resolve: (outcome) => {
          cleanup();
          resolve(outcome);
        },
      });
      const q = this.pendingByComputer.get(target.id) ?? [];
      q.push(cmd);
      this.pendingByComputer.set(target.id, q);
      this.wakeWaiters(target.id);
    });

    return {
      ok: res.ok !== false,
      ...(res.data !== undefined ? { data: res.data } : {}),
      ...(res.error ? { error: res.error } : {}),
      ...(res.durationMs !== undefined ? { durationMs: res.durationMs } : {}),
    };
  }
}

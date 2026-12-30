import os from 'node:os';
import type { BoxMode } from '@rokbot/protocol';
import type { HostDatabase } from '../storage/db.js';
import { HttpError } from '../util/http.js';
import { uuid } from '../util/ids.js';
import { detectHostGuiCapabilities, HostLocalBoxClient, type BoxClientLike } from './host-local-box.js';
import type { BoxdFork } from './boxd-types.js';
import {
  deriveEndpointsFromBox,
  redactBoxSecrets,
  type PublicRegisteredBoxRecord,
  type RegisteredBoxKind,
  type RegisteredBoxStatus,
  type TenantBoxPolicy,
  type UserBoxConfig,
} from './registry.js';
import { BoxdClient, isTransportError } from './client/boxd.js';
import { patchBoxConfig, readBoxConfig } from './client/config.js';
import { BoxRegistry } from './client/registry.js';
import { blockedBoxStatus, BoxResolver, resolveExplicitBoxId } from './client/resolution.js';
import type {
  BoxRuntimeConfig,
  BoxdEndpoint,
  ForeverBoxStatus,
  HostWorkspaceIsolationMode,
  PublicBoxRuntimeConfig,
  ResolvedAgentBox,
  ResolvedExecutionCapabilities,
  ResolvedHostWorkspace,
  ScreenSeatMode,
  VncTargetResult,
  VncViewerRecord,
} from './client/types.js';
import { buildVncUrl, resolveVncOriginForEndpoint, VncSessions } from './client/vnc.js';
import { WorkspaceBindings } from './client/workspace-bindings.js';

export type { BoxMode, BoxClientLike };
export { BoxdError, type BoxdExecRequest, type BoxdExecResult, type BoxdFork } from './boxd-types.js';
export {
  BOX_QUOTA_PRESETS,
  type PublicRegisteredBoxRecord,
  type RegisteredBoxKind,
  type RegisteredBoxRecord,
  type RegisteredBoxStatus,
  type TenantBoxPolicy,
  type UserBoxConfig,
} from './registry.js';
export { BoxdClient };
export { isDockerInternalBoxUrl, resolveStoredOrEnvBoxUrl } from './client/config.js';
export type * from './client/types.js';

const MAX_HOST_CLIENTS = 16;
const HOST_CLIENT_IDLE_MS = 10 * 60_000;

/**
 * Identify Instabox cloud machines by explicit provider kind (including custom gateways)
 * or by the `.instabox.tech` published port hostname suffix (matching PR #324).
 */
export function isInstaboxBoxTarget(
  boxKind: RegisteredBoxKind | 'host' | 'none' | undefined,
  endpoint?: { execBaseUrl?: string; windowBaseUrl?: string } | null,
): boolean {
  if (boxKind === 'instabox') return true;
  for (const rawUrl of [endpoint?.execBaseUrl, endpoint?.windowBaseUrl]) {
    if (!rawUrl) continue;
    try {
      const host = new URL(rawUrl).hostname.toLowerCase();
      if (host.endsWith('.instabox.tech')) return true;
    } catch {
      // ignore malformed URL
    }
  }
  return false;
}

export class BoxManager {
  private readonly bootstrappedForks = new Set<number>();
  private readonly hostClients = new Map<string, HostLocalBoxClient>();
  private readonly hostClientLastUse = new WeakMap<HostLocalBoxClient, number>();
  private readonly ensuringBoxes = new Map<string, Promise<ForeverBoxStatus>>();
  private readonly verifiedForks = new Map<string, { execUrl: string; verifiedAtMs: number }>();

  private static readonly FORK_HEALTH_CACHE_TTL_MS = 10_000;

  private readonly registry: BoxRegistry;
  private readonly workspaces: WorkspaceBindings;
  private readonly resolver: BoxResolver;
  private readonly vnc = new VncSessions();

  isTransportError(err: unknown): boolean {
    return isTransportError(err);
  }

  private async bootstrapForkDesktop(forkId: number, forkClient: BoxdClient): Promise<void> {
    if (this.bootstrappedForks.has(forkId)) return;
    const script = [
      'D="${DISPLAY:-:1}"',
      '(feh --no-fehbg --bg-scale /usr/share/rokbot/wallpaper.png 2>/dev/null || xsetroot -solid "#1e293b" 2>/dev/null || true)',
      'has_tint2=0; for p in /proc/[0-9]*; do if [ "$(cat "$p/comm" 2>/dev/null)" = "tint2" ] && tr "\\0" "\\n" <"$p/environ" 2>/dev/null | grep -qx "DISPLAY=${D}"; then has_tint2=1; break; fi; done',
      'if [ "$has_tint2" = "0" ]; then (command -v setsid >/dev/null 2>&1 && setsid -f tint2 -c /etc/xdg/tint2/tint2rc >/tmp/tint2-"${D#:}".log 2>&1 </dev/null || nohup tint2 -c /etc/xdg/tint2/tint2rc >/tmp/tint2-"${D#:}".log 2>&1 </dev/null &); sleep 0.2; fi',
      'alive=0; for p in /proc/[0-9]*; do if [ "$(cat "$p/comm" 2>/dev/null)" = "tint2" ] && tr "\\0" "\\n" <"$p/environ" 2>/dev/null | grep -qx "DISPLAY=${D}"; then alive=1; break; fi; done',
      'echo "tint2_alive=${alive}"',
    ].join('; ');
    try {
      const res = await forkClient.exec({ cmd: ['sh', '-lc', script], timeoutMs: 4000 });
      if (res.stdout?.includes('tint2_alive=1')) {
        this.bootstrappedForks.add(forkId);
      }
    } catch {
      this.bootstrappedForks.delete(forkId);
    }
  }

  constructor(
    private readonly db: HostDatabase,
    private readonly opts: {
      boxMode?: BoxMode;
      defaultExecUrl?: string;
      defaultWindowUrl?: string;
      defaultVncUrl?: string;
      defaultDesktopVncUrl?: string;
      defaultBoxToken?: string;
      hostWorkspaceDir?: string;
      hostWorkspaceIsolation?: HostWorkspaceIsolationMode;
      hostAllowedRoots?: string[];
      hostFullFs?: boolean;
      hostGuiEnabled?: boolean;
      hostVncUrl?: string;
      hostVncUsername?: string;
      hostVncPassword?: string;
      hostVersion?: string;
      fetchImpl?: typeof fetch;
    } = {},
  ) {
    const runtime = {
      getConfig: () => this.getConfig(),
      getFetchImpl: () => this.getFetchImpl(),
      releaseHostClient: (id: string) => this.releaseHostClient(id),
      releaseAllHostClients: () => this.releaseAllHostClients(),
      getOrCreateHostClient: (id: string) => this.getOrCreateHostClient(id),
    };
    this.registry = new BoxRegistry(db, opts, runtime, this.verifiedForks);
    this.workspaces = new WorkspaceBindings(db, this.registry, runtime, this.hostClients);
    this.resolver = new BoxResolver(db, this.registry, runtime);
  }

  getFetchImpl(): typeof fetch {
    return this.opts.fetchImpl ?? globalThis.fetch;
  }

  getConfig(): BoxRuntimeConfig {
    return readBoxConfig(this.db, this.opts);
  }

  getPublicConfig(): PublicBoxRuntimeConfig {
    const { remoteToken, hostVncPassword, ...rest } = this.getConfig();
    return {
      ...rest,
      hasRemoteToken: Boolean(remoteToken),
      hasHostVncPassword: Boolean(hostVncPassword),
    };
  }

  updateConfig(patch: Partial<BoxRuntimeConfig> & { clearHostVncPassword?: boolean }): BoxRuntimeConfig {
    const next = patchBoxConfig(this.getConfig(), patch);
    this.db.setJsonScope('box_config', next);
    this.releaseAllHostClients();
    this.verifiedForks.clear();
    try {
      this.db.db.prepare('DELETE FROM boxes').run();
    } catch {
      // ignore
    }
    this.registry.syncBuiltinBox(next);
    return next;
  }

  listRegisteredBoxes(): PublicRegisteredBoxRecord[] {
    return this.registry.listRegisteredBoxes();
  }

  getRegisteredBox(id: string): PublicRegisteredBoxRecord | null {
    return this.registry.getRegisteredBox(id);
  }

  getDefaultRegisteredBox(): PublicRegisteredBoxRecord | null {
    return this.registry.getDefaultRegisteredBox();
  }

  addRegisteredBox(input: Record<string, unknown>): PublicRegisteredBoxRecord {
    return this.registry.addRegisteredBox(input);
  }

  upsertInstaboxRegisteredBox(params: {
    machineId: string;
    name: string;
    endpointUrl: string;
    nodeToken: string;
    edgeCookie: string;
    gatewayPort: number;
    desktopReady: boolean;
    ok: boolean;
    lastError?: string | null;
    setAsDefault?: boolean;
  }): PublicRegisteredBoxRecord {
    return this.registry.upsertInstaboxRegisteredBox(params);
  }

  updateRegisteredBox(id: string, patch: Record<string, unknown>): PublicRegisteredBoxRecord {
    return this.registry.updateRegisteredBox(id, patch);
  }

  removeRegisteredBox(id: string): { ok: true; id: string } {
    return this.registry.removeRegisteredBox(id);
  }

  setDefaultRegisteredBox(id: string): PublicRegisteredBoxRecord {
    return this.registry.setDefaultRegisteredBox(id);
  }

  testRegisteredBox(id: string): Promise<{
    ok: boolean;
    id: string;
    status: RegisteredBoxStatus;
    health?: Record<string, unknown>;
    error?: string;
    box: PublicRegisteredBoxRecord;
  }> {
    return this.registry.testRegisteredBox(id);
  }

  listBotBindings(): Record<string, string> {
    return this.workspaces.listBotBindings();
  }

  getBotBinding(botId: string): string | null {
    return this.workspaces.getBotBinding(botId);
  }

  listBotWorkspaceDirs(): Record<string, string> {
    return this.workspaces.listBotWorkspaceDirs();
  }

  getBotWorkspaceDir(botId: string): string | null {
    return this.workspaces.getBotWorkspaceDir(botId);
  }

  listBotAllowedRoots(): Record<string, string[]> {
    return this.workspaces.listBotAllowedRoots();
  }

  grantBotPathAccess(agentId: string, folder: string, persist: boolean): string[] {
    return this.workspaces.grantBotPathAccess(agentId, folder, persist);
  }

  withOneShotPathAccess<T>(agentId: string, folder: string, fn: () => Promise<T>): Promise<T> {
    return this.workspaces.withOneShotPathAccess(agentId, folder, fn);
  }

  /**
   * Check whether a bot may touch `inputPath` in host mode.
   * Uses the same HostLocalBoxClient that enforces access at runtime, so the
   * pre-check never drifts from actual enforcement. Returns the folder to ask
   * the user about when access is denied and an approval card is appropriate.
   */
  checkHostPathAccess(
    agentId: string,
    inputPath: string,
  ): { allowed: boolean; promptable: boolean; folder: string; resolved: string } {
    return this.workspaces.checkHostPathAccess(agentId, inputPath);
  }

  getBotAllowedRoots(botId: string): string[] {
    return this.workspaces.getBotAllowedRoots(botId);
  }

  setBotAllowedRoots(botId: string, roots: unknown): { botId: string; allowedRoots: string[] } {
    return this.workspaces.setBotAllowedRoots(botId, roots);
  }

  setBotBinding(botId: string, executionBoxId: unknown): { botId: string; executionBoxId: string | null } {
    return this.workspaces.setBotBinding(botId, executionBoxId);
  }

  /**
   * Validate a per-bot `workspaceDir` override without persisting it.
   * Used by callers that must fail before creating an agent record (atomicity):
   * `CreateAgent` / `UpdateAgent` accept an optional `workspaceDir`.
   */
  validateBotWorkspaceDirForBot(botId: string, workspaceDir: unknown): string | null {
    return this.workspaces.validateBotWorkspaceDirForBot(botId, workspaceDir);
  }

  setBotWorkspaceDir(botId: string, workspaceDir: unknown): { botId: string; workspaceDir: string | null } {
    return this.workspaces.setBotWorkspaceDir(botId, workspaceDir);
  }

  updateBotBoxConfig(
    botId: string,
    patch: { executionBoxId?: unknown; workspaceDir?: unknown; allowedRoots?: unknown },
  ): { botId: string; executionBoxId: string | null; workspaceDir: string | null; allowedRoots: string[] } {
    return this.workspaces.updateBotBoxConfig(botId, patch);
  }

  clearBotBinding(botId: string): { botId: string; executionBoxId: null; workspaceDir: null } {
    return this.workspaces.clearBotBinding(botId);
  }

  getTenantBoxPolicy(): TenantBoxPolicy {
    return this.registry.getTenantBoxPolicy();
  }

  updateTenantBoxPolicy(patch: unknown): TenantBoxPolicy {
    return this.registry.updateTenantBoxPolicy(patch);
  }

  listUserBoxes(): Record<string, UserBoxConfig> {
    return this.registry.listUserBoxes();
  }

  getUserBoxConfig(userId: string): UserBoxConfig | null {
    return this.registry.getUserBoxConfig(userId);
  }

  updateUserBoxConfig(userId: string, patch: Record<string, unknown>): UserBoxConfig {
    return this.registry.updateUserBoxConfig(userId, patch);
  }

  clearUserBoxConfig(userId: string): { ok: true; userId: string } {
    return this.registry.clearUserBoxConfig(userId);
  }

  resolveBoxForUser(userId: string): ResolvedAgentBox {
    return this.resolver.resolveBoxForUser(userId);
  }

  resolveBoxForAgent(agentId: string, userId?: string): ResolvedAgentBox {
    return this.resolver.resolveBoxForAgent(agentId, userId);
  }

  resolveExecutionCapabilitiesForAgent(agentId: string, userId?: string): ResolvedExecutionCapabilities {
    const resolved = this.resolveBoxForAgent(agentId, userId);
    const cfg = this.getConfig();
    const boxMode = resolved.mode;
    const hasContainerBox = resolved.mode === 'local' || resolved.mode === 'remote';
    const hasShellAndFiles = resolved.kind !== 'none';
    const hasBoxBrowser = hasContainerBox;
    const hasOfficeSuite = hasContainerBox;
    const boxAvailable =
      resolved.kind !== 'none' &&
      resolved.kind !== 'unavailable' &&
      Boolean(this.getClientForAgent(agentId, userId));

    let hasGui: boolean;
    let hasVnc: boolean;
    if (resolved.kind === 'none') {
      hasGui = false;
      hasVnc = false;
    } else if (resolved.kind === 'host') {
      hasGui = detectHostGuiCapabilities(cfg.hostGuiEnabled).available;
      hasVnc = Boolean(cfg.hostVncUrl);
    } else if (resolved.kind === 'box') {
      const eff = this.registry.getEffectiveRegistryState();
      const boxRec = resolved.boxId ? eff.boxes.find((b) => b.id === resolved.boxId) : undefined;
      const desktopEnabled = boxRec ? boxRec.hasDesktop !== false : true;
      hasGui = desktopEnabled;
      hasVnc = desktopEnabled;
    } else {
      hasGui = true;
      hasVnc = true;
    }

    if (resolved.kind === 'host' || resolved.mode === 'host') {
      const resolvedWs = this.resolveHostWorkspaceForAgent(agentId);
      return {
        resolved,
        boxMode,
        boxAvailable,
        hasContainerBox,
        hasShellAndFiles,
        hasBoxBrowser,
        hasOfficeSuite,
        hasGui,
        hasVnc,
        workspaceRoot: resolvedWs.workspaceRoot,
        hostFullFs: cfg.hostFullFs,
        hostAllowedRoots: resolvedWs.allowedRoots,
        hostname: os.hostname(),
        platform: process.platform,
        arch: process.arch,
      };
    }

    return {
      resolved,
      boxMode,
      boxAvailable,
      hasContainerBox,
      hasShellAndFiles,
      hasBoxBrowser,
      hasOfficeSuite,
      hasGui,
      hasVnc,
    };
  }

  isBoxDisabledForAgent(agentId: string, userId?: string): boolean {
    const resolved = this.resolveBoxForAgent(agentId, userId);
    return resolved.kind === 'none';
  }

  getMode(): BoxMode {
    return this.getConfig().mode;
  }

  isBoxDisabled(): boolean {
    return this.getMode() === 'none';
  }

  isHostMode(): boolean {
    return this.getMode() === 'host';
  }

  resolveHostWorkspaceForAgent(agentId: string): ResolvedHostWorkspace {
    return this.workspaces.resolveHostWorkspaceForAgent(agentId);
  }

  releaseHostClient(agentId: string): void {
    const client = this.hostClients.get(agentId);
    if (!client) return;
    this.hostClients.delete(agentId);
    this.hostClientLastUse.delete(client);
    client.disposeWhenIdle();
  }

  releaseAllHostClients(): void {
    for (const id of this.hostClients.keys()) this.releaseHostClient(id);
  }

  /** A running exec must remain reachable for cancelExec. If every candidate
   * is busy, allow temporary overflow and retry when an operation finishes. */
  private trimHostClients(now: number, incoming = 0): void {
    for (const [id, client] of this.hostClients) {
      const lastUse = this.hostClientLastUse.get(client) ?? now;
      if (this.hostClients.size + incoming <= MAX_HOST_CLIENTS && now - lastUse < HOST_CLIENT_IDLE_MS) break;
      if (!client.busy) this.releaseHostClient(id);
    }
  }

  private getOrCreateHostClient(agentId: string): HostLocalBoxClient {
    const scopedClient = this.workspaces.getOneShotHostClient(agentId);
    if (scopedClient) return scopedClient;
    const now = Date.now();
    this.trimHostClients(now);
    const existing = this.hostClients.get(agentId);
    if (existing) {
      this.hostClients.delete(agentId);
      this.hostClients.set(agentId, existing);
      this.hostClientLastUse.set(existing, now);
      return existing;
    }
    const client = this.workspaces.createHostClient(agentId, () => this.trimHostClients(Date.now()));
    this.trimHostClients(now, 1);
    this.hostClients.set(agentId, client);
    this.hostClientLastUse.set(client, now);
    return client;
  }

  getDefaultEndpoint(): BoxdEndpoint | null {
    return this.resolver.getDefaultEndpoint();
  }

  getClientForAgent(agentId: string, userId?: string): BoxClientLike | null {
    const resolved = this.resolveBoxForAgent(agentId, userId);
    if (resolved.kind === 'none' || resolved.kind === 'unavailable') return null;
    if (resolved.kind === 'host') return this.getOrCreateHostClient(agentId);
    const targetEndpoint = resolved.endpoint;
    if (!targetEndpoint) return null;

    // Only reuse a per-agent fork row when it belongs to the exact same resolved Box host/endpoint
    const row = this.db.db.prepare('SELECT * FROM boxes WHERE agent_id = ?').get(agentId) as
      | Record<string, unknown>
      | undefined;
    if (row && row.fork_id && String(row.exec_url) && String(row.exec_url) !== 'host://local') {
      try {
        const rowHost = new URL(String(row.exec_url)).hostname;
        const targetHost = new URL(targetEndpoint.execBaseUrl).hostname;
        if (rowHost === targetHost) {
          return new BoxdClient(
            {
              execBaseUrl: String(row.exec_url),
              windowBaseUrl: String(row.gui_url || String(row.exec_url).replace(':1337', ':1339')),
              vncBaseUrl: String(row.vnc_url || targetEndpoint.vncBaseUrl || String(row.exec_url).replace(':1337', ':6081')),
              ...(targetEndpoint.desktopVncBaseUrl ? { desktopVncBaseUrl: targetEndpoint.desktopVncBaseUrl } : {}),
              token: String(targetEndpoint.token || row.token || ''),
              ...(targetEndpoint.edgeCookie ? { edgeCookie: targetEndpoint.edgeCookie } : {}),
            },
            this.getFetchImpl(),
            String(row.fork_id),
          );
        }
      } catch {
        // ignore URL parse error and fall through to resolved endpoint
      }
    }
    return new BoxdClient(targetEndpoint, this.getFetchImpl());
  }

  issueVncTicket(
    agentId: string,
    slot: 'desktop' | 'fork' = 'desktop',
    vncToken = '1',
    binding?: { deviceId?: string; userId?: string; boxId?: string },
  ): string {
    return this.vnc.issueVncTicket(agentId, slot, vncToken, binding);
  }

  validateVncTicket(
    ticket: string | null | undefined,
  ): { agentId: string; slot: 'desktop' | 'fork'; token: string; userId?: string; deviceId?: string; boxId?: string } | null {
    return this.vnc.validateVncTicket(ticket);
  }

  isHarmonyVncDevice(deviceId?: string, userId?: string): boolean {
    if (!deviceId || !userId) return false;
    const device = this.db.getDeviceById(deviceId);
    return Boolean(
      device &&
        device.userId === userId &&
        device.revokedAtMs === null &&
        (device.platform === 'harmonyos' || device.clientKind === 'harmonyos'),
    );
  }

  revokeTicketsForDevice(deviceId: string): number {
    return this.vnc.revokeTicketsForDevice(deviceId);
  }

  revokeTicketsForUser(userId: string): number {
    return this.vnc.revokeTicketsForUser(userId);
  }

  registerVncViewer(rec: VncViewerRecord): void {
    this.vnc.registerVncViewer(rec);
  }

  unregisterVncViewer(id: string): void {
    this.vnc.unregisterVncViewer(id);
  }

  listVncViewers(): VncViewerRecord[] {
    return this.vnc.listVncViewers();
  }

  getScreenSeat(agentId: string): ScreenSeatMode {
    return this.vnc.getScreenSeat(agentId);
  }

  setScreenSeat(agentId: string, seat: ScreenSeatMode): ScreenSeatMode {
    return this.vnc.setScreenSeat(agentId, seat);
  }

  async getStatus(agentId: string, binding?: { deviceId?: string; userId?: string }): Promise<ForeverBoxStatus> {
    const resolved = this.resolveBoxForAgent(agentId, binding?.userId);
    const blocked = blockedBoxStatus(agentId, resolved, this.opts.hostVersion ?? '0.0.0');
    if (blocked) return blocked;

    if (resolved.kind === 'host') {
      const cfg = this.getConfig();
      const client = this.getOrCreateHostClient(agentId);
      const gui = client.getGuiCapability();
      const vncAvailable = Boolean(cfg.hostVncUrl);
      const ticket = vncAvailable ? this.issueVncTicket(agentId, 'desktop', '1', binding) : '';
      const vncUrl = vncAvailable ? buildVncUrl(ticket, 'desktop') : '';
      const row = this.db.db.prepare('SELECT handoff_json FROM boxes WHERE agent_id = ?').get(agentId) as
        | { handoff_json?: string | null }
        | undefined;
      return {
        agentId,
        state: 'running',
        mode: 'host',
        boxId: 'host',
        boxName: os.hostname(),
        boxKind: 'host',
        workspaceRoot: client.getWorkspaceRoot(),
        hostname: os.hostname(),
        guiAvailable: gui.available,
        vncAvailable,
        vncUrl,
        windows: vncAvailable ? [{ windowIndex: 1, vncUrl, width: 1280, height: 800 }] : [],
        imageUpdateAvailable: false,
        hostVersion: this.opts.hostVersion ?? '0.0.0',
        hostUpdateAvailable: false,
        handoff: row?.handoff_json ? (JSON.parse(String(row.handoff_json)) as Record<string, unknown>) : null,
      };
    }

    const row = this.db.db.prepare('SELECT * FROM boxes WHERE agent_id = ?').get(agentId) as
      | Record<string, unknown>
      | undefined;
    const slot: 'desktop' | 'fork' = row?.fork_id ? 'fork' : 'desktop';
    const vncToken = row?.vnc_token ? String(row.vnc_token) : '1';
    const ticket = this.issueVncTicket(agentId, slot, vncToken, { ...binding, ...(resolved.boxId ? { boxId: resolved.boxId } : {}) });
    const vncUrl = buildVncUrl(ticket, slot, slot === 'fork' ? vncToken : undefined);

    const isInstabox = isInstaboxBoxTarget(resolved.boxKind, resolved.endpoint);
    const client = isInstabox ? null : this.getClientForAgent(agentId, binding?.userId);
    let state: ForeverBoxStatus['state'] = (row?.state as ForeverBoxStatus['state']) ?? 'stopped';
    if (isInstabox) {
      // Never send background/passive health pings to Instabox so idle machines can auto-suspend.
      const regBox = resolved.boxId
        ? this.registry.getEffectiveRegistryState().boxes.find((b) => b.id === resolved.boxId)
        : undefined;
      if (regBox?.status === 'running') {
        state = 'running';
      } else if (regBox?.status === 'starting') {
        state = 'starting';
      } else if (regBox?.status === 'suspended' || regBox?.status === 'stopped') {
        state = 'stopped';
      } else if (row?.state === 'running' || row?.state === 'starting') {
        state = row.state as ForeverBoxStatus['state'];
      } else {
        state = 'stopped';
      }
    } else if (client) {
      try {
        const h = await client.health(Boolean(resolved.endpoint?.token), 2500);
        state = h.ready ? 'running' : 'starting';
        if (state === 'running' && row?.fork_id && client instanceof BoxdClient) {
          this.verifiedForks.set(agentId, { execUrl: String(row.exec_url ?? ''), verifiedAtMs: Date.now() });
          void this.bootstrapForkDesktop(Number(row.fork_id), client);
        }
      } catch {
        if (
          row?.fork_id &&
          resolved.endpoint &&
          row.exec_url &&
          String(row.exec_url) !== resolved.endpoint.execBaseUrl
        ) {
          try {
            const primaryClient = new BoxdClient(resolved.endpoint, this.getFetchImpl());
            const primaryHealth = await primaryClient.health(Boolean(resolved.endpoint.token), 1500);
            if (primaryHealth.ready !== false) {
              this.verifiedForks.delete(agentId);
              return await this.ensureBox(agentId, binding);
            }
          } catch {
            // primary boxd daemon is also unreachable — report error/stopped below
          }
        }
        state = row?.state === 'running' ? 'error' : 'stopped';
      }
    }

    const vncOrigin = resolveVncOriginForEndpoint(resolved.endpoint ?? null, slot);
    return {
      agentId,
      state,
      mode: resolved.mode,
      boxId: resolved.boxId ?? null,
      boxName: resolved.boxName ?? null,
      boxKind: resolved.boxKind,
      vncAvailable: Boolean(vncOrigin),
      ...(isInstabox ? { idleProbeSkipped: true } : {}),
      vncUrl,
      windows: [{ windowIndex: 1, vncUrl, width: 1280, height: 800 }],
      imageUpdateAvailable: false,
      hostVersion: this.opts.hostVersion ?? '0.0.0',
      hostUpdateAvailable: false,
      handoff: row?.handoff_json ? (JSON.parse(String(row.handoff_json)) as Record<string, unknown>) : null,
    };
  }

  /** The LRU can turn over between resolving ensureClientForAgent and its
   * caller resuming. Reacquire synchronously before starting any operation.
   * Never recreate a deleted agent or move an operation to a different box. */
  currentClientForOperation(
    client: BoxClientLike | null, agentId: string, userId?: string,
  ): BoxClientLike | null {
    if (!(client instanceof HostLocalBoxClient) || !client.released) return client;
    if (!this.db.getAgentRecord(agentId)) return null;
    const current = this.getClientForAgent(agentId, userId);
    return current instanceof HostLocalBoxClient ? current : null;
  }

  async ensureClientForAgent(agentId: string, userId?: string): Promise<BoxClientLike | null> {
    const existingClient = this.getClientForAgent(agentId, userId);
    if (!existingClient) return null;
    const row = this.db.db.prepare('SELECT state, fork_id, exec_url FROM boxes WHERE agent_id = ?').get(agentId) as
      | { state?: string; fork_id?: number | null; exec_url?: string | null }
      | undefined;
    if (!row || row.state !== 'running') {
      await this.ensureBox(agentId, userId ? { userId } : undefined);
      return this.getClientForAgent(agentId, userId);
    }
    if (existingClient instanceof BoxdClient && row.fork_id && row.exec_url) {
      const execUrl = String(row.exec_url);
      const cached = this.verifiedForks.get(agentId);
      if (!cached || cached.execUrl !== execUrl || Date.now() - cached.verifiedAtMs > BoxManager.FORK_HEALTH_CACHE_TTL_MS) {
        try {
          await existingClient.health(false, 1500);
          this.verifiedForks.set(agentId, { execUrl, verifiedAtMs: Date.now() });
          return existingClient;
        } catch {
          this.verifiedForks.delete(agentId);
          await this.ensureBox(agentId, userId ? { userId } : undefined);
          return this.getClientForAgent(agentId, userId);
        }
      }
    }
    return existingClient;
  }

  async recoverAgentBoxClient(agentId: string, userId?: string): Promise<BoxClientLike | null> {
    this.verifiedForks.delete(agentId);
    await this.ensureBox(agentId, userId ? { userId } : undefined);
    return this.getClientForAgent(agentId, userId);
  }

  async ensureBox(agentId: string, binding?: { deviceId?: string; userId?: string }): Promise<ForeverBoxStatus> {
    const inflight = this.ensuringBoxes.get(agentId);
    if (inflight) return inflight;
    const task = this.ensureBoxInner(agentId, binding).finally(() => {
      if (this.ensuringBoxes.get(agentId) === task) {
        this.ensuringBoxes.delete(agentId);
      }
    });
    this.ensuringBoxes.set(agentId, task);
    return task;
  }

  private async ensureBoxInner(agentId: string, binding?: { deviceId?: string; userId?: string }): Promise<ForeverBoxStatus> {
    const resolved = this.resolveBoxForAgent(agentId, binding?.userId);
    const blocked = blockedBoxStatus(agentId, resolved, this.opts.hostVersion ?? '0.0.0');
    if (blocked) return blocked;

    const now = Date.now();
    const existing = this.db.db.prepare('SELECT * FROM boxes WHERE agent_id = ?').get(agentId) as
      | Record<string, unknown>
      | undefined;

    if (resolved.kind === 'host') {
      const cfg = this.getConfig();
      const client = this.getOrCreateHostClient(agentId);
      const workspaceRoot = client.getWorkspaceRoot();
      const gui = client.getGuiCapability();
      const vncAvailable = Boolean(cfg.hostVncUrl);
      this.db.db
        .prepare(
          `INSERT INTO boxes (id, agent_id, name, exec_url, gui_url, vnc_url, token, state, fork_id, fork_port, vnc_token, handoff_json, updated_at_ms)
           VALUES (?, ?, ?, 'host://local', 'host://local', ?, '', 'running', NULL, NULL, '1', NULL, ?)
           ON CONFLICT(agent_id) DO UPDATE SET
             exec_url = 'host://local',
             gui_url = 'host://local',
             vnc_url = excluded.vnc_url,
             token = '',
             state = 'running',
             fork_id = NULL,
             fork_port = NULL,
             vnc_token = '1',
             updated_at_ms = excluded.updated_at_ms`,
        )
        .run(existing?.id ? String(existing.id) : uuid(), agentId, `host-${agentId}`, cfg.hostVncUrl, now);

      const ticket = vncAvailable ? this.issueVncTicket(agentId, 'desktop', '1', binding) : '';
      const vncUrl = vncAvailable ? buildVncUrl(ticket, 'desktop') : '';
      return {
        agentId,
        state: 'running',
        mode: 'host',
        boxId: 'host',
        boxName: os.hostname(),
        boxKind: 'host',
        workspaceRoot,
        hostname: os.hostname(),
        guiAvailable: gui.available,
        vncAvailable,
        vncUrl,
        windows: vncAvailable ? [{ windowIndex: 1, vncUrl, width: 1280, height: 800 }] : [],
        imageUpdateAvailable: false,
        hostVersion: this.opts.hostVersion ?? '0.0.0',
        hostUpdateAvailable: false,
        handoff: existing?.handoff_json ? (JSON.parse(String(existing.handoff_json)) as Record<string, unknown>) : null,
      };
    }

    const def = resolved.endpoint ?? null;

    let state: ForeverBoxStatus['state'] = 'running';
    let execUrl = def?.execBaseUrl ?? '';
    let guiUrl = def?.windowBaseUrl ?? '';
    const vncUrlBase = def?.vncBaseUrl ?? '';
    let forkId: number | null = existing?.fork_id ? Number(existing.fork_id) : null;
    let forkPort: number | null = existing?.fork_port ? Number(existing.fork_port) : null;
    let vncToken: string | null = existing?.vnc_token ? String(existing.vnc_token) : '1';

    if (def) {
      const client = new BoxdClient(def, this.getFetchImpl());
      try {
        await client.health(Boolean(def.token), 2500);
        // Only try boxd forks on local/multi-port boxd (skip on single-port instabox gateways)
        const allowFork = resolved.boxKind !== 'instabox' && agentId !== 'main';
        if (!allowFork) {
          forkId = null;
          forkPort = null;
          vncToken = '1';
        } else if (forkId && existing?.exec_url && String(existing.exec_url) !== def.execBaseUrl) {
          const existingForkExec = String(existing.exec_url);
          const existingForkGui = String(existing.gui_url || existingForkExec);
          let sameHost = false;
          try {
            sameHost = new URL(existingForkExec).hostname === new URL(def.execBaseUrl).hostname;
          } catch {
            sameHost = false;
          }
          if (!sameHost) {
            this.bootstrappedForks.delete(forkId);
            forkId = null;
            forkPort = null;
            vncToken = '1';
          } else try {
            const forkClient = new BoxdClient(
              {
                execBaseUrl: existingForkExec,
                windowBaseUrl: existingForkGui,
                token: def.token,
                ...(def.edgeCookie ? { edgeCookie: def.edgeCookie } : {}),
              },
              this.getFetchImpl(),
            );
            await forkClient.health(false, 1500);
            execUrl = existingForkExec;
            guiUrl = existingForkGui;
            await this.bootstrapForkDesktop(forkId, forkClient);
          } catch {
            this.bootstrappedForks.delete(forkId);
            forkId = null;
            forkPort = null;
            vncToken = '1';
          }
        }
        if (allowFork && !forkId) {
          // Try adopting an existing fork with the same agentId before creating a new one
          try {
            const listed = await client.listForks();
            const match = Array.isArray(listed?.forks)
              ? listed.forks.find((f) => f && f.name === agentId && f.gui && f.port)
              : undefined;
            if (match) {
              const u = new URL(def.execBaseUrl);
              u.port = String(match.port);
              const existingExecUrl = u.toString().replace(/\/+$/, '');
              const existingClient = new BoxdClient(
                {
                  execBaseUrl: existingExecUrl,
                  windowBaseUrl: existingExecUrl,
                  token: def.token,
                  ...(def.edgeCookie ? { edgeCookie: def.edgeCookie } : {}),
                },
                this.getFetchImpl(),
              );
              await existingClient.health(false, 1500);
              forkId = match.id;
              forkPort = match.port;
              vncToken = match.vncToken ?? String(10 + match.id);
              execUrl = existingExecUrl;
              guiUrl = existingExecUrl;
              await this.bootstrapForkDesktop(match.id, existingClient);
            }
          } catch {
            // listForks unavailable or existing fork unhealthy; fall through to createFork
          }
        }
        if (allowFork && !forkId) {
          try {
            const fork = await client.createFork({ name: agentId, gui: true });
            const u = new URL(def.execBaseUrl);
            u.port = String(fork.port);
            const forkExecUrl = u.toString().replace(/\/+$/, '');
            try {
              const newForkClient = new BoxdClient(
                {
                  execBaseUrl: forkExecUrl,
                  windowBaseUrl: forkExecUrl,
                  token: def.token,
                  ...(def.edgeCookie ? { edgeCookie: def.edgeCookie } : {}),
                },
                this.getFetchImpl(),
              );
              await newForkClient.health(false, 1500);
              forkId = fork.id;
              forkPort = fork.port;
              vncToken = fork.vncToken ?? String(10 + fork.id);
              execUrl = forkExecUrl;
              guiUrl = forkExecUrl;
              await this.bootstrapForkDesktop(fork.id, newForkClient);
            } catch {
              try {
                await client.deleteFork(fork.id, true);
              } catch {
                // ignore cleanup failure
              }
              forkId = null;
              forkPort = null;
              vncToken = '1';
              execUrl = def.execBaseUrl;
              guiUrl = def.windowBaseUrl;
            }
          } catch {
            // Fall back to main box if fork creation fails or limit reached
          }
        }
        if (forkId) {
          this.verifiedForks.set(agentId, { execUrl, verifiedAtMs: Date.now() });
        } else {
          this.verifiedForks.delete(agentId);
        }
        state = 'running';
      } catch {
        this.verifiedForks.delete(agentId);
        state = 'error';
      }
    } else {
      state = 'running';
    }

    this.db.db
      .prepare(
        `INSERT INTO boxes (id, agent_id, name, exec_url, gui_url, vnc_url, token, state, fork_id, fork_port, vnc_token, handoff_json, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
         ON CONFLICT(agent_id) DO UPDATE SET
           exec_url = excluded.exec_url,
           gui_url = excluded.gui_url,
           vnc_url = excluded.vnc_url,
           token = excluded.token,
           state = excluded.state,
           fork_id = excluded.fork_id,
           fork_port = excluded.fork_port,
           vnc_token = excluded.vnc_token,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(
        existing?.id ? String(existing.id) : uuid(),
        agentId,
        resolved.boxName || `box-${agentId}`,
        execUrl,
        guiUrl,
        vncUrlBase,
        def?.token ?? '',
        state,
        forkId,
        forkPort,
        vncToken,
        now,
      );

    const slot: 'desktop' | 'fork' = forkId ? 'fork' : 'desktop';
    const ticket = this.issueVncTicket(agentId, slot, vncToken ?? '1', { ...binding, ...(resolved.boxId ? { boxId: resolved.boxId } : {}) });
    const vncUrl = buildVncUrl(ticket, slot, slot === 'fork' ? (vncToken ?? undefined) : undefined);

    return {
      agentId,
      state,
      mode: resolved.mode,
      boxId: resolved.boxId ?? null,
      boxName: resolved.boxName ?? null,
      boxKind: resolved.boxKind,
      vncAvailable: Boolean(resolveVncOriginForEndpoint(def, slot)),
      vncUrl,
      windows: [{ windowIndex: 1, vncUrl, width: 1280, height: 800 }],
      imageUpdateAvailable: false,
      hostVersion: this.opts.hostVersion ?? '0.0.0',
      hostUpdateAvailable: false,
      handoff: existing?.handoff_json ? (JSON.parse(String(existing.handoff_json)) as Record<string, unknown>) : null,
    };
  }

  setHandoff(agentId: string, handoff: Record<string, unknown> | null): void {
    const existing = this.db.db.prepare('SELECT id FROM boxes WHERE agent_id = ?').get(agentId);
    if (!existing) {
      this.db.db
        .prepare(
          'INSERT INTO boxes (id, agent_id, name, state, handoff_json, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(uuid(), agentId, `box-${agentId}`, 'running', handoff ? JSON.stringify(handoff) : null, Date.now());
    } else {
      this.db.db
        .prepare('UPDATE boxes SET handoff_json = ?, updated_at_ms = ? WHERE agent_id = ?')
        .run(handoff ? JSON.stringify(handoff) : null, Date.now(), agentId);
    }
  }

  listBoxes(): Record<string, unknown>[] {
    return this.db.db.prepare('SELECT * FROM boxes ORDER BY updated_at_ms DESC').all() as Record<string, unknown>[];
  }

  getVncTargetForTicket(ticket: {
    agentId: string;
    slot: 'desktop' | 'fork';
    token: string;
    userId?: string;
    boxId?: string;
  }): VncTargetResult {
    const cfg = this.getConfig();
    if (ticket.boxId && ticket.boxId !== 'host' && !ticket.boxId.startsWith('user-')) {
      const eff = this.registry.getEffectiveRegistryState();
      const resolved = resolveExplicitBoxId(ticket.boxId, 'bot', eff, cfg);
      if (resolved.kind === 'unavailable') {
        return { origin: null, isHost: false, isDisabled: false, boxId: ticket.boxId, reason: resolved.reason };
      }
      if (resolved.endpoint) {
        return {
          origin: resolveVncOriginForEndpoint(resolved.endpoint, ticket.slot),
          token: resolved.endpoint.token || undefined,
          edgeCookie: resolved.endpoint.edgeCookie || undefined,
          isHost: false,
          isDisabled: false,
          boxId: resolved.boxId,
        };
      }
    }
    const resolved = this.resolveBoxForAgent(ticket.agentId, ticket.userId);
    if (resolved.kind === 'none') {
      return { origin: null, isHost: false, isDisabled: true, reason: resolved.reason };
    }
    if (resolved.kind === 'host') {
      return {
        origin: cfg.hostVncUrl ? cfg.hostVncUrl.replace(/\/+$/, '') : null,
        isHost: true,
        isDisabled: false,
        boxId: 'host',
        ...(cfg.hostVncUsername ? { vncUsername: cfg.hostVncUsername } : {}),
        ...(cfg.hostVncPassword ? { vncPassword: cfg.hostVncPassword } : {}),
      };
    }
    if (resolved.kind === 'unavailable' || !resolved.endpoint) {
      return { origin: null, isHost: false, isDisabled: true, boxId: resolved.boxId, reason: resolved.reason };
    }
    return {
      origin: resolveVncOriginForEndpoint(resolved.endpoint, ticket.slot),
      token: resolved.endpoint.token || undefined,
      edgeCookie: resolved.endpoint.edgeCookie || undefined,
      isHost: false,
      isDisabled: false,
      boxId: resolved.boxId,
    };
  }

  getRemoteVncOrigin(slot: 'desktop' | 'fork'): string | null {
    const cfg = this.getConfig();
    if (cfg.mode === 'none') return null;
    if (cfg.mode === 'host') {
      return cfg.hostVncUrl ? cfg.hostVncUrl.replace(/\/+$/, '') : null;
    }
    const def = this.getDefaultEndpoint();
    return resolveVncOriginForEndpoint(def, slot);
  }

  async doctor(agentId = 'main', explicitBoxId?: string): Promise<Record<string, unknown>> {
    if (explicitBoxId) {
      const tested = await this.testRegisteredBox(explicitBoxId);
      return {
        ok: tested.ok,
        mode: tested.box.kind === 'local' ? 'local' : 'remote',
        boxId: tested.box.id,
        boxName: tested.box.name,
        boxKind: tested.box.kind,
        health: tested.health,
        ...(tested.error ? { error: tested.error } : {}),
        vncOrigin: resolveVncOriginForEndpoint(
          deriveEndpointsFromBox(
            this.registry.getEffectiveRegistryState().boxes.find((b) => b.id === explicitBoxId)!,
            this.getConfig().remoteToken,
          ),
          'desktop',
        ),
      };
    }
    const resolved = this.resolveBoxForAgent(agentId);
    if (resolved.kind === 'none') {
      return {
        ok: true,
        mode: 'none',
        message: resolved.reason ?? 'Box is disabled on this Host (mode=none). Cloud computer tools are hidden.',
      };
    }
    if (resolved.kind === 'host') {
      return this.getOrCreateHostClient(agentId).doctor();
    }
    if (resolved.kind === 'unavailable') {
      return {
        ok: false,
        mode: resolved.mode,
        boxId: resolved.boxId,
        boxName: resolved.boxName,
        boxKind: resolved.boxKind,
        errorCode: resolved.errorCode,
        error: resolved.reason ?? 'Box is not configured (set ROKBOT_BOX_EXEC_URL or switch to host/none mode).',
      };
    }
    const client = this.getClientForAgent(agentId);
    if (!client) {
      return {
        ok: false,
        mode: resolved.mode,
        error: 'Box is not configured (set ROKBOT_BOX_EXEC_URL or switch to host/none mode).',
      };
    }
    try {
      const health = await client.health(Boolean(resolved.endpoint?.token), 3000);
      return {
        ok: true,
        mode: resolved.mode,
        boxId: resolved.boxId,
        boxName: resolved.boxName,
        boxKind: resolved.boxKind,
        health,
        vncOrigin: resolveVncOriginForEndpoint(resolved.endpoint ?? null, 'desktop'),
      };
    } catch (err) {
      return {
        ok: false,
        mode: resolved.mode,
        boxId: resolved.boxId,
        boxName: resolved.boxName,
        boxKind: resolved.boxKind,
        error: redactBoxSecrets(err instanceof Error ? err.message : String(err), [
          resolved.endpoint?.token,
          resolved.endpoint?.edgeCookie,
        ]),
      };
    }
  }

  assertBoxToken(token: string | undefined): void {
    if (!token) throw new HttpError(401, 'missing box token');
  }

  async syncTimezone(agentId: string, timezone: string): Promise<{ ok: boolean; timezone: string }> {
    const client = this.getClientForAgent(agentId);
    if (!client) return { ok: true, timezone };
    return client.setTimezone(timezone);
  }

  async parkFork(
    agentId: string,
    parked = true,
  ): Promise<(BoxdFork & { parked?: boolean }) | { ok: boolean; parked: boolean }> {
    const row = this.db.db.prepare('SELECT fork_id FROM boxes WHERE agent_id = ?').get(agentId) as
      | { fork_id?: number | null }
      | undefined;
    if (!row?.fork_id) {
      return { ok: true, parked: false };
    }
    const resolved = this.resolveBoxForAgent(agentId);
    if (resolved.kind !== 'box' || !resolved.endpoint) {
      return { ok: true, parked: false };
    }
    const primaryClient = new BoxdClient(resolved.endpoint, this.getFetchImpl());
    return primaryClient.parkFork(Number(row.fork_id), parked);
  }
}

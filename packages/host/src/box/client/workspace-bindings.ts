import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import type { HostDatabase } from '../../storage/db.js';
import { HttpError } from '../../util/http.js';
import {
  assertNotProtectedHostPath,
  HostLocalBoxClient,
  isSubPathOrSame,
  resolveLongestExistingRealPath,
  type HostIsolatedParentGuard,
} from '../host-local-box.js';
import { validateBotId, validateBoxId, type BoxRegistryState } from '../registry.js';
import type { BoxRegistry } from './registry.js';
import type { BoxRuntimeConfig, ResolvedHostWorkspace } from './types.js';

function assertSafeAgentSegment(agentId: string): string {
  const trimmed = String(agentId ?? '').trim();
  if (!trimmed || trimmed === '.' || trimmed === '..' || trimmed.includes('..') || /[/\\\0]/.test(trimmed)) {
    throw new HttpError(400, 'Invalid agent ID');
  }
  return trimmed;
}

interface OneShotGrantScope {
  agentId: string;
  folder: string;
  client: HostLocalBoxClient;
  parent?: OneShotGrantScope;
}

interface WorkspaceRuntime {
  getConfig(): BoxRuntimeConfig;
  releaseHostClient(agentId: string): void;
  releaseAllHostClients(): void;
  getOrCreateHostClient(agentId: string): HostLocalBoxClient;
}

/** Workspace overrides are validated both at binding time and before creating a host client. */
export class WorkspaceBindings {
  /** Direct non-persistent grants last until cleared (empty allowedRoots / clearBotBinding) or Host restart. */
  private readonly sessionAllowedRoots = new Map<string, Set<string>>();
  /** AsyncLocalStorage-scoped single-request grants for "Allow once" approvals. */
  private readonly oneShotScope = new AsyncLocalStorage<OneShotGrantScope>();

  constructor(
    private readonly db: HostDatabase,
    private readonly registry: BoxRegistry,
    private readonly runtime: WorkspaceRuntime,
    private readonly hostClients: ReadonlyMap<string, HostLocalBoxClient>,
  ) {}

  listBotBindings(): Record<string, string> {
    return { ...this.registry.readRegistryState().botBindings };
  }

  getBotBinding(botId: string): string | null {
    return this.registry.readRegistryState().botBindings[botId] ?? null;
  }

  listBotWorkspaceDirs(): Record<string, string> {
    return { ...this.registry.readRegistryState().botWorkspaceDirs };
  }

  getBotWorkspaceDir(botId: string): string | null {
    return this.registry.readRegistryState().botWorkspaceDirs[botId] ?? null;
  }

  listBotAllowedRoots(): Record<string, string[]> {
    return { ...this.registry.readRegistryState().botAllowedRoots };
  }

  private getEffectiveWorkspaceRootForValidation(safeBotId: string, state: BoxRegistryState): string {
    const cfg = this.runtime.getConfig();
    const sharedRoot = path.resolve(cfg.hostWorkspaceDir);
    const rawOverride = state.botWorkspaceDirs[safeBotId] ?? null;
    const realSharedRoot = resolveLongestExistingRealPath(sharedRoot);
    const explicitOverride =
      rawOverride &&
      cfg.hostWorkspaceIsolation === 'isolated' &&
      resolveLongestExistingRealPath(path.resolve(rawOverride)) === realSharedRoot
        ? null
        : rawOverride;
    const wsRoot = explicitOverride
      ? path.resolve(explicitOverride)
      : cfg.hostWorkspaceIsolation === 'isolated'
        ? path.join(sharedRoot, safeBotId)
        : sharedRoot;
    return resolveLongestExistingRealPath(wsRoot);
  }

  /** Extra roots must satisfy the workspace policy and cannot grant a whole filesystem, widen past own workspace, or enter another bot's workspace. */
  private validateAllowedRoot(safeBotId: string, folder: unknown, state: BoxRegistryState): string | null {
    const normalized = this.validateBotWorkspaceDir(safeBotId, folder, state);
    if (!normalized) return null;
    const real = resolveLongestExistingRealPath(normalized);
    if (path.dirname(real) === real) throw new HttpError(400, 'Cannot grant a filesystem root');
    const ownWorkspaceRealRoot = this.getEffectiveWorkspaceRootForValidation(safeBotId, state);
    if (isSubPathOrSame(ownWorkspaceRealRoot, real) && real !== ownWorkspaceRealRoot) {
      throw new HttpError(400, 'Cannot grant an ancestor directory of the bot workspace');
    }
    const realSharedRoot = resolveLongestExistingRealPath(path.resolve(this.runtime.getConfig().hostWorkspaceDir));
    for (const otherId of this.collectKnownOtherBotIds(safeBotId, state)) {
      const otherOverride = state.botWorkspaceDirs[otherId];
      if (!otherOverride || typeof otherOverride !== 'string' || !otherOverride.trim()) continue;
      let otherReal: string;
      try {
        otherReal = resolveLongestExistingRealPath(path.resolve(otherOverride.trim()));
      } catch {
        continue;
      }
      if (otherReal === realSharedRoot) continue;
      if (isSubPathOrSame(real, otherReal) || isSubPathOrSame(otherReal, real)) {
        throw new HttpError(
          400,
          `allowedRoot cannot overlap another bot's workspace directory (${otherId})`,
        );
      }
    }
    return real;
  }

  private grantableFolder(safeBotId: string, folder: string, state: BoxRegistryState): string | null {
    try {
      return this.validateAllowedRoot(safeBotId, folder, state);
    } catch {
      return null;
    }
  }

  /**
   * Grant a bot access to one extra folder after the user approved a path-access prompt.
   * `persist: true` remembers it across restarts (registry botAllowedRoots);
   * `persist: false` keeps it until the Host restarts.
   * Throws when the folder is not grantable.
   */
  grantBotPathAccess(agentId: string, folder: string, persist: boolean): string[] {
    const safeAgentId = assertSafeAgentSegment(agentId);
    const state = this.registry.readRegistryState();
    const validated = this.grantableFolder(safeAgentId, folder, state);
    if (!validated) {
      throw new HttpError(400, 'path is not grantable');
    }
    if (persist) {
      const cur = new Set(state.botAllowedRoots[safeAgentId] ?? []);
      cur.add(validated);
      state.botAllowedRoots[safeAgentId] = [...cur];
      this.registry.writeRegistryState(state);
    } else {
      const cur = this.sessionAllowedRoots.get(safeAgentId) ?? new Set<string>();
      cur.add(validated);
      this.sessionAllowedRoots.set(safeAgentId, cur);
    }
    this.runtime.releaseHostClient(safeAgentId);
    this.registry.invalidateAgentBoxRow(safeAgentId);
    return state.botAllowedRoots[safeAgentId] ?? [];
  }

  /**
   * Stored grants are persisted as canonical real paths. On reload, reject any
   * entry where the path itself or any existing ancestor segment is a symlink
   * or no longer resolves to the stored canonical path.
   */
  private isStoredGrantUnredirected(stored: string): boolean {
    if (typeof stored !== 'string' || !path.isAbsolute(stored)) return false;
    const abs = path.resolve(stored);
    try {
      let cur = abs;
      while (true) {
        const st = fs.lstatSync(cur, { throwIfNoEntry: false });
        if (st?.isSymbolicLink()) return false;
        const parent = path.dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
      return resolveLongestExistingRealPath(abs) === abs;
    } catch {
      return false;
    }
  }

  private getOneShotScope(agentId: string): OneShotGrantScope | null {
    const safeAgentId = assertSafeAgentSegment(agentId);
    let cur = this.oneShotScope.getStore();
    while (cur) {
      if (cur.agentId === safeAgentId) return cur;
      cur = cur.parent;
    }
    return null;
  }

  getOneShotHostClient(agentId: string): HostLocalBoxClient | null {
    return this.getOneShotScope(agentId)?.client ?? null;
  }

  /**
   * Run `fn` with temporary access to one extra folder scoped to this async context.
   * Uses an isolated HostLocalBoxClient so concurrent requests for the same bot
   * cannot observe or reuse the temporary grant.
   * Throws when the folder is not grantable.
   */
  async withOneShotPathAccess<T>(agentId: string, folder: string, fn: () => Promise<T>): Promise<T> {
    const safeAgentId = assertSafeAgentSegment(agentId);
    const state = this.registry.readRegistryState();
    const validated = this.grantableFolder(safeAgentId, folder, state);
    if (!validated) {
      throw new HttpError(400, 'path is not grantable');
    }
    const client = this.createHostClient(safeAgentId, () => {}, validated);
    const scope: OneShotGrantScope = {
      agentId: safeAgentId,
      folder: validated,
      client,
      parent: this.oneShotScope.getStore(),
    };
    try {
      return await this.oneShotScope.run(scope, fn);
    } finally {
      client.disposeWhenIdle();
    }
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
    const safeAgentId = assertSafeAgentSegment(agentId);
    const client = this.runtime.getOrCreateHostClient(safeAgentId);
    const probe = client.probePathAccess(inputPath);
    if (probe.allowed || !probe.promptable || !probe.folder) return probe;
    const grantable = this.grantableFolder(safeAgentId, probe.folder, this.registry.readRegistryState());
    if (!grantable) {
      return { ...probe, promptable: false };
    }
    return { ...probe, folder: grantable, promptable: true };
  }

  getBotAllowedRoots(botId: string): string[] {
    return [...(this.registry.readRegistryState().botAllowedRoots[botId] ?? [])];
  }

  /**
   * Validate a per-bot extra allowed-roots list (folders outside the bot's
   * workspaceDir that the bot may still read/write in host mode).
   */
  private validateBotAllowedRoots(safeBotId: string, raw: unknown, state: BoxRegistryState): string[] {
    if (raw === null || raw === undefined) return [];
    const items = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/\r?\n|,/) : null;
    if (!items) throw new HttpError(400, 'allowedRoots must be an array of absolute paths');
    const out: string[] = [];
    for (const item of items) {
      const normalized = this.validateAllowedRoot(safeBotId, item, state);
      if (normalized) out.push(normalized);
    }
    return [...new Set(out)];
  }

  private collectKnownOtherBotIds(excludeBotId: string, state: BoxRegistryState): Set<string> {
    const ids = new Set<string>();
    try {
      const rows = this.db.db.prepare('SELECT id FROM agents').all() as Array<{ id: string }>;
      for (const r of rows) {
        if (r.id && r.id !== excludeBotId) ids.add(r.id);
      }
    } catch {
      // ignore if agents table is unavailable
    }
    for (const k of Object.keys(state.botBindings)) {
      if (k && k !== excludeBotId) ids.add(k);
    }
    for (const k of Object.keys(state.botWorkspaceDirs)) {
      if (k && k !== excludeBotId) ids.add(k);
    }
    for (const k of Object.keys(state.botAllowedRoots)) {
      if (k && k !== excludeBotId) ids.add(k);
    }
    for (const k of this.hostClients.keys()) {
      if (k && k !== excludeBotId) ids.add(k);
    }
    return ids;
  }

  private validateBotWorkspaceDir(safeBotId: string, rawWorkspaceDir: unknown, state: BoxRegistryState): string | null {
    if (rawWorkspaceDir === null) return null;
    if (typeof rawWorkspaceDir !== 'string') {
      throw new HttpError(400, 'workspaceDir must be a string or null');
    }
    if (rawWorkspaceDir.includes('\0')) {
      throw new HttpError(400, 'workspaceDir must not contain null bytes');
    }
    const trimmed = rawWorkspaceDir.trim();
    if (!trimmed) return null;
    if (!path.isAbsolute(trimmed)) {
      throw new HttpError(400, 'workspaceDir must be an absolute path');
    }
    const segments = trimmed.replace(/\\/g, '/').split('/');
    if (segments.includes('..')) {
      throw new HttpError(400, 'workspaceDir must not contain ".." path traversal segments');
    }

    const absTarget = path.resolve(trimmed);
    const realTarget = resolveLongestExistingRealPath(absTarget);
    try {
      assertNotProtectedHostPath(absTarget);
      assertNotProtectedHostPath(realTarget);
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : 'workspaceDir points to a protected host path');
    }

    const cfg = this.runtime.getConfig();
    const realSharedRoot = resolveLongestExistingRealPath(path.resolve(cfg.hostWorkspaceDir));
    const realAllowedRoots = cfg.hostAllowedRoots.map((r) => resolveLongestExistingRealPath(path.resolve(r)));
    const permittedBaseRoots = [realSharedRoot, ...realAllowedRoots];
    if (!permittedBaseRoots.some((root) => isSubPathOrSame(realTarget, root))) {
      throw new HttpError(400, 'workspaceDir must be inside hostWorkspaceDir or hostAllowedRoots');
    }
    if (realTarget === realSharedRoot) {
      throw new HttpError(400, 'workspaceDir cannot be the shared hostWorkspaceDir root itself (clear workspaceDir instead)');
    }

    const realAgentsDir = resolveLongestExistingRealPath(this.db.agentsDir);
    if (isSubPathOrSame(realTarget, realAgentsDir)) {
      throw new HttpError(400, 'workspaceDir cannot be inside host agents directory');
    }

    for (const otherId of this.collectKnownOtherBotIds(safeBotId, state)) {
      const otherDefaultDir = resolveLongestExistingRealPath(path.join(realSharedRoot, otherId));
      if (isSubPathOrSame(realTarget, otherDefaultDir) || isSubPathOrSame(otherDefaultDir, realTarget)) {
        throw new HttpError(
          400,
          `workspaceDir cannot point to another bot's isolated workspace directory (${otherId})`,
        );
      }
    }

    return absTarget;
  }

  private applyExecutionBoxIdBinding(
    state: BoxRegistryState,
    safeBotId: string,
    executionBoxId: unknown,
  ): string | null {
    const raw = String(executionBoxId ?? '').trim();
    if (!raw || raw.toLowerCase() === 'default') {
      delete state.botBindings[safeBotId];
      return null;
    }
    if (raw.toLowerCase() === 'none' || raw.toLowerCase() === 'host') {
      state.botBindings[safeBotId] = raw.toLowerCase();
      return raw.toLowerCase();
    }
    const safeBoxId = validateBoxId(raw);
    const eff = this.registry.getEffectiveRegistryState();
    if (!eff.boxes.some((b) => b.id === safeBoxId)) {
      throw new HttpError(404, `Box "${safeBoxId}" not found`);
    }
    state.botBindings[safeBotId] = safeBoxId;
    return safeBoxId;
  }

  setBotBinding(botId: string, executionBoxId: unknown): { botId: string; executionBoxId: string | null } {
    const safeBotId = validateBotId(botId);
    const state = this.registry.readRegistryState();
    const nextBoxId = this.applyExecutionBoxIdBinding(state, safeBotId, executionBoxId);
    this.registry.writeRegistryState(state);
    this.runtime.releaseHostClient(safeBotId);
    this.registry.invalidateAgentBoxRow(safeBotId);
    return { botId: safeBotId, executionBoxId: nextBoxId };
  }

  /**
   * Validate a per-bot `workspaceDir` override without persisting it.
   * Used by callers that must fail before creating an agent record (atomicity):
   * `CreateAgent` / `UpdateAgent` accept an optional `workspaceDir`.
   */
  validateBotWorkspaceDirForBot(botId: string, workspaceDir: unknown): string | null {
    const safeBotId = validateBotId(botId);
    const state = this.registry.readRegistryState();
    return this.validateBotWorkspaceDir(safeBotId, workspaceDir, state);
  }

  setBotWorkspaceDir(botId: string, workspaceDir: unknown): { botId: string; workspaceDir: string | null } {
    const updated = this.updateBotBoxConfig(botId, { workspaceDir });
    return { botId: updated.botId, workspaceDir: updated.workspaceDir };
  }

  updateBotBoxConfig(
    botId: string,
    patch: { executionBoxId?: unknown; workspaceDir?: unknown; allowedRoots?: unknown },
  ): { botId: string; executionBoxId: string | null; workspaceDir: string | null; allowedRoots: string[] } {
    const safeBotId = validateBotId(botId);
    const state = this.registry.readRegistryState();
    const topologyChanged =
      Object.prototype.hasOwnProperty.call(patch, 'workspaceDir') ||
      Object.prototype.hasOwnProperty.call(patch, 'allowedRoots');
    if (Object.prototype.hasOwnProperty.call(patch, 'executionBoxId')) {
      this.applyExecutionBoxIdBinding(state, safeBotId, patch.executionBoxId);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'workspaceDir')) {
      const nextWs = this.validateBotWorkspaceDir(safeBotId, patch.workspaceDir, state);
      if (nextWs === null) {
        delete state.botWorkspaceDirs[safeBotId];
      } else {
        state.botWorkspaceDirs[safeBotId] = nextWs;
      }
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'allowedRoots')) {
      const nextRoots = this.validateBotAllowedRoots(safeBotId, patch.allowedRoots, state);
      if (nextRoots.length === 0) {
        delete state.botAllowedRoots[safeBotId];
        this.sessionAllowedRoots.delete(safeBotId);
      } else {
        state.botAllowedRoots[safeBotId] = nextRoots;
      }
    }
    this.registry.writeRegistryState(state);
    if (topologyChanged) {
      this.runtime.releaseAllHostClients();
    } else {
      this.runtime.releaseHostClient(safeBotId);
    }
    this.registry.invalidateAgentBoxRow(safeBotId);
    return {
      botId: safeBotId,
      executionBoxId: state.botBindings[safeBotId] ?? null,
      workspaceDir: state.botWorkspaceDirs[safeBotId] ?? null,
      allowedRoots: state.botAllowedRoots[safeBotId] ?? [],
    };
  }

  setBotAllowedRoots(botId: string, roots: unknown): { botId: string; allowedRoots: string[] } {
    const updated = this.updateBotBoxConfig(botId, { allowedRoots: roots });
    return { botId: updated.botId, allowedRoots: updated.allowedRoots };
  }

  clearBotBinding(botId: string): { botId: string; executionBoxId: null; workspaceDir: null } {
    const safeBotId = validateBotId(botId);
    const state = this.registry.readRegistryState();
    const hadWorkspaceOverride =
      Object.prototype.hasOwnProperty.call(state.botWorkspaceDirs, safeBotId) ||
      Object.prototype.hasOwnProperty.call(state.botAllowedRoots, safeBotId);
    const hadAny =
      hadWorkspaceOverride ||
      Object.prototype.hasOwnProperty.call(state.botBindings, safeBotId) ||
      this.sessionAllowedRoots.has(safeBotId);
    if (hadAny) {
      delete state.botBindings[safeBotId];
      delete state.botWorkspaceDirs[safeBotId];
      delete state.botAllowedRoots[safeBotId];
      this.sessionAllowedRoots.delete(safeBotId);
      this.registry.writeRegistryState(state);
    }
    if (hadWorkspaceOverride) {
      this.runtime.releaseAllHostClients();
    } else {
      this.runtime.releaseHostClient(safeBotId);
    }
    this.registry.invalidateAgentBoxRow(safeBotId);
    return { botId: safeBotId, executionBoxId: null, workspaceDir: null };
  }

  resolveHostWorkspaceForAgent(agentId: string, oneShotFolder?: string): ResolvedHostWorkspace {
    const safeAgentId = assertSafeAgentSegment(agentId);
    const cfg = this.runtime.getConfig();
    const sharedRoot = path.resolve(cfg.hostWorkspaceDir);
    const agentHomeDir = path.join(this.db.agentsDir, safeAgentId, 'host-home');
    const state = this.registry.readRegistryState();
    const rawOverride = state.botWorkspaceDirs[safeAgentId] ?? null;
    const isolationMode = cfg.hostWorkspaceIsolation;
    const realSharedRoot = resolveLongestExistingRealPath(sharedRoot);
    const explicitOverride =
      rawOverride &&
      isolationMode === 'isolated' &&
      resolveLongestExistingRealPath(path.resolve(rawOverride)) === realSharedRoot
        ? null
        : rawOverride;
    const scoped = isolationMode === 'isolated' || Boolean(explicitOverride);
    const workspaceRoot = explicitOverride
      ? path.resolve(explicitOverride)
      : isolationMode === 'isolated'
        ? path.join(sharedRoot, safeAgentId)
        : sharedRoot;
    // Revalidate all kinds of grant against current global roots and bot isolation.
    const activeOneShot = oneShotFolder ?? this.getOneShotScope(safeAgentId)?.folder;
    const grants = new Set([
      ...(state.botAllowedRoots[safeAgentId] ?? []),
      ...(this.sessionAllowedRoots.get(safeAgentId) ?? []),
      ...(activeOneShot ? [activeOneShot] : []),
    ]);
    const botAllowedRoots: string[] = [];
    for (const folder of grants) {
      if (!this.isStoredGrantUnredirected(folder)) continue;
      const validated = this.grantableFolder(safeAgentId, folder, state);
      if (validated && validated === path.resolve(folder)) botAllowedRoots.push(validated);
    }
    const allowedRoots = scoped ? botAllowedRoots : [...new Set([...cfg.hostAllowedRoots, ...botAllowedRoots])];
    return {
      isolationMode,
      scoped,
      workspaceRoot,
      allowedRoots,
      botAllowedRoots,
      agentHomeDir,
      explicitOverride,
      sharedRoot,
    };
  }

  createHostClient(agentId: string, onIdle: () => void, oneShotFolder?: string): HostLocalBoxClient {
    const cfg = this.runtime.getConfig();
    const resolvedWs = this.resolveHostWorkspaceForAgent(agentId, oneShotFolder);
    const safeAgentId = assertSafeAgentSegment(agentId);
    const isolatedParentGuards: HostIsolatedParentGuard[] = [];
    if (!cfg.hostFullFs) {
      // Pin the bot's grants before creating any directories. A default bot
      // directory must not itself be a link to a sibling or a different home.
      const agentsDir = resolveLongestExistingRealPath(this.db.agentsDir);
      if (resolveLongestExistingRealPath(resolvedWs.agentHomeDir) !== path.join(agentsDir, safeAgentId, 'host-home')) {
        throw new HttpError(403, 'Access denied to redirected bot home');
      }
      if (resolvedWs.explicitOverride) {
        this.validateBotWorkspaceDir(safeAgentId, resolvedWs.workspaceRoot, this.registry.readRegistryState());
      } else if (resolvedWs.scoped && resolveLongestExistingRealPath(resolvedWs.workspaceRoot) !==
          path.join(resolveLongestExistingRealPath(resolvedWs.sharedRoot), safeAgentId)) {
        throw new HttpError(403, 'Access denied to redirected bot workspace');
      }
    }
    if (resolvedWs.scoped) {
      isolatedParentGuards.push({
        parentRoot: resolvedWs.sharedRoot,
        exceptSubtree: resolvedWs.workspaceRoot,
        alsoAllowSubtree: resolvedWs.agentHomeDir,
        alsoAllowSubtrees: resolvedWs.botAllowedRoots,
      });
      isolatedParentGuards.push({
        parentRoot: this.db.agentsDir,
        exceptSubtree: path.join(this.db.agentsDir, safeAgentId),
      });
      for (const r of cfg.hostAllowedRoots) {
        isolatedParentGuards.push({
          parentRoot: path.resolve(r),
          exceptSubtree: resolvedWs.workspaceRoot,
          alsoAllowSubtree: resolvedWs.agentHomeDir,
          alsoAllowSubtrees: resolvedWs.botAllowedRoots,
        });
      }
    }
    return new HostLocalBoxClient({
      agentId,
      workspaceRoot: resolvedWs.workspaceRoot,
      agentHomeDir: resolvedWs.agentHomeDir,
      allowedRoots: resolvedWs.allowedRoots,
      fullFs: cfg.hostFullFs,
      guiEnabled: cfg.hostGuiEnabled,
      vncAvailable: Boolean(cfg.hostVncUrl),
      blockedPaths: [],
      hostDataDir: this.db.dataDir,
      grantableRoots: [resolvedWs.sharedRoot, ...cfg.hostAllowedRoots],
      isolatedParentGuards,
    }, onIdle);
  }
}

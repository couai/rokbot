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

interface WorkspaceRuntime {
  getConfig(): BoxRuntimeConfig;
  releaseHostClient(agentId: string): void;
}

/** Workspace overrides are validated both at binding time and before creating a host client. */
export class WorkspaceBindings {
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
    patch: { executionBoxId?: unknown; workspaceDir?: unknown },
  ): { botId: string; executionBoxId: string | null; workspaceDir: string | null } {
    const safeBotId = validateBotId(botId);
    const state = this.registry.readRegistryState();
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
    this.registry.writeRegistryState(state);
    this.runtime.releaseHostClient(safeBotId);
    this.registry.invalidateAgentBoxRow(safeBotId);
    return {
      botId: safeBotId,
      executionBoxId: state.botBindings[safeBotId] ?? null,
      workspaceDir: state.botWorkspaceDirs[safeBotId] ?? null,
    };
  }

  clearBotBinding(botId: string): { botId: string; executionBoxId: null; workspaceDir: null } {
    const safeBotId = validateBotId(botId);
    const state = this.registry.readRegistryState();
    delete state.botBindings[safeBotId];
    delete state.botWorkspaceDirs[safeBotId];
    this.registry.writeRegistryState(state);
    this.runtime.releaseHostClient(safeBotId);
    this.registry.invalidateAgentBoxRow(safeBotId);
    return { botId: safeBotId, executionBoxId: null, workspaceDir: null };
  }

  resolveHostWorkspaceForAgent(agentId: string): ResolvedHostWorkspace {
    const safeAgentId = assertSafeAgentSegment(agentId);
    const cfg = this.runtime.getConfig();
    const sharedRoot = path.resolve(cfg.hostWorkspaceDir);
    const agentHomeDir = path.join(this.db.agentsDir, safeAgentId, 'host-home');
    const rawOverride = this.getBotWorkspaceDir(safeAgentId);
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
    const allowedRoots = scoped ? [] : cfg.hostAllowedRoots;
    return {
      isolationMode,
      scoped,
      workspaceRoot,
      allowedRoots,
      agentHomeDir,
      explicitOverride,
      sharedRoot,
    };
  }

  createHostClient(agentId: string, onIdle: () => void): HostLocalBoxClient {
    const cfg = this.runtime.getConfig();
    const resolvedWs = this.resolveHostWorkspaceForAgent(agentId);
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
      isolatedParentGuards,
    }, onIdle);
  }
}

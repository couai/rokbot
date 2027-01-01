import type { HostDatabase } from '../../storage/db.js';
import { deriveEndpointsFromBox, isLocalHostUrl, type BoxRegistryState, type RegisteredBoxRecord } from '../registry.js';
import type { BoxRegistry } from './registry.js';
import type { BoxdEndpoint, BoxRuntimeConfig, ForeverBoxStatus, ResolvedAgentBox } from './types.js';

/** Both status lookups and provisioning must stop before issuing a ticket or contacting a box. */
export function blockedBoxStatus(
  agentId: string,
  resolved: ResolvedAgentBox,
  hostVersion: string,
): ForeverBoxStatus | null {
  if (resolved.kind === 'none') {
    return {
      agentId,
      state: 'disabled',
      mode: 'none',
      boxId: null,
      boxName: null,
      boxKind: 'none',
      ...(resolved.errorCode ? { errorCode: resolved.errorCode } : {}),
      guiAvailable: false,
      vncAvailable: false,
      reason: resolved.reason ?? 'Box is disabled on this Host (mode=none)',
      vncUrl: '',
      windows: [],
      imageUpdateAvailable: false,
      hostVersion,
      hostUpdateAvailable: false,
      handoff: null,
    };
  }

  if (resolved.kind === 'unavailable' && resolved.errorCode === 'E_BOX_UNAVAILABLE') {
    return {
      agentId,
      state: 'error',
      mode: resolved.mode,
      boxId: resolved.boxId ?? null,
      boxName: resolved.boxName ?? null,
      boxKind: resolved.boxKind,
      errorCode: resolved.errorCode,
      guiAvailable: false,
      vncAvailable: false,
      reason: resolved.reason ?? 'Bound box is unavailable',
      vncUrl: '',
      windows: [],
      imageUpdateAvailable: false,
      hostVersion,
      hostUpdateAvailable: false,
      handoff: null,
    };
  }
  return null;
}

export function resolveExplicitBoxId(
  boxId: string,
  source: 'bot' | 'user' | 'global',
  eff: BoxRegistryState,
  cfg: BoxRuntimeConfig,
): ResolvedAgentBox {
  const entry = eff.boxes.find((b) => b.id === boxId);
  if (!entry) {
    return {
      kind: 'unavailable',
      source,
      mode: cfg.mode,
      boxId,
      errorCode: 'E_BOX_UNAVAILABLE',
      reason: `Bound box "${boxId}" was deleted or not found. Refusing to fall back to another box.`,
    };
  }
  if (entry.enabled === false || entry.status === 'disabled') {
    return {
      kind: 'unavailable',
      source,
      mode: entry.kind === 'local' ? 'local' : 'remote',
      boxId: entry.id,
      boxName: entry.name,
      boxKind: entry.kind,
      errorCode: 'E_BOX_UNAVAILABLE',
      reason: `Bound box "${entry.name}" (${entry.id}) is disabled. Refusing to fall back to another box.`,
    };
  }
  const endpoint = deriveEndpointsFromBox(entry, cfg.remoteToken);
  if (!endpoint) {
    return {
      kind: 'unavailable',
      source,
      mode: entry.kind === 'local' ? 'local' : 'remote',
      boxId: entry.id,
      boxName: entry.name,
      boxKind: entry.kind,
      errorCode: 'E_BOX_UNAVAILABLE',
      reason: `Bound box "${entry.name}" (${entry.id}) has no valid endpoint.`,
    };
  }
  return {
    kind: 'box',
    source,
    mode: entry.kind === 'local' ? 'local' : 'remote',
    boxId: entry.id,
    boxName: entry.name,
    boxKind: entry.kind,
    endpoint,
  };
}

/** Resolves explicit bindings before defaults. Unavailable bound boxes must never fall back. */
export class BoxResolver {
  constructor(
    private readonly db: HostDatabase,
    private readonly registry: BoxRegistry,
    private readonly runtime: { getConfig(): BoxRuntimeConfig },
  ) {}

  private isUserAdmin(userId?: string): boolean {
    if (!userId) return false;
    try {
      const row = this.db.db.prepare('SELECT role FROM users WHERE id = ?').get(userId) as { role?: string } | undefined;
      return row?.role === 'admin';
    } catch {
      return false;
    }
  }

  private guardHostModeForUser(resolved: ResolvedAgentBox, ownerUserId?: string): ResolvedAgentBox {
    if (resolved.kind === 'host' && ownerUserId && !this.isUserAdmin(ownerUserId)) {
      return {
        kind: 'none',
        source: resolved.source,
        mode: 'none',
        errorCode: 'E_NO_BOX',
        reason: 'Host execution mode is restricted to administrators.',
      };
    }
    return resolved;
  }

  resolveBoxForUser(userId: string): ResolvedAgentBox {
    const cfg = this.runtime.getConfig();
    const eff = this.registry.getEffectiveRegistryState();
    const isAdmin = this.isUserAdmin(userId);
    const userCfg = eff.userBoxes[userId];
    if (userCfg) {
      if (userCfg.enabled === false || userCfg.executionBoxId === 'none') {
        return {
          kind: 'none',
          source: 'user',
          mode: 'none',
          errorCode: 'E_NO_BOX',
          reason: `User "${userId}" has Box disabled (executionBoxId="none").`,
        };
      }
      if (userCfg.executionBoxId === 'host') {
        return this.guardHostModeForUser({ kind: 'host', source: 'user', mode: 'host' }, userId);
      }
      if (userCfg.executionBoxId) {
        return resolveExplicitBoxId(userCfg.executionBoxId, 'user', eff, cfg);
      }
      if (userCfg.dedicatedHost) {
        const fake: RegisteredBoxRecord = {
          id: `user-${userId}`,
          name: `User Box (${userId})`,
          kind: isLocalHostUrl(userCfg.dedicatedHost) ? 'local' : 'remote',
          enabled: true,
          isDefault: false,
          hasDesktop: true,
          status: 'unknown',
          endpoint: { url: userCfg.dedicatedHost, privateNetwork: isLocalHostUrl(userCfg.dedicatedHost) },
          createdAtMs: userCfg.updatedAtMs,
          updatedAtMs: userCfg.updatedAtMs,
        };
        const ep = deriveEndpointsFromBox(fake, cfg.remoteToken);
        if (ep) {
          return {
            kind: 'box',
            source: 'user',
            mode: fake.kind === 'local' ? 'local' : 'remote',
            boxId: fake.id,
            boxName: fake.name,
            boxKind: fake.kind,
            endpoint: ep,
          };
        }
      }
    }
    const advOverride = eff.tenantBoxPolicy.advanced.perUserOverrides[userId];
    if (advOverride?.executionBoxId) {
      if (advOverride.executionBoxId === 'none') {
        return { kind: 'none', source: 'user', mode: 'none', errorCode: 'E_NO_BOX' };
      }
      if (advOverride.executionBoxId === 'host') {
        return this.guardHostModeForUser({ kind: 'host', source: 'user', mode: 'host' }, userId);
      }
      return resolveExplicitBoxId(advOverride.executionBoxId, 'user', eff, cfg);
    }
    // Fail-closed in per-user / advanced tenant box isolation policy for unassigned non-admin users
    if (
      !isAdmin &&
      (eff.tenantBoxPolicy.mode === 'per-user' || eff.tenantBoxPolicy.mode === 'advanced')
    ) {
      return {
        kind: 'unavailable',
        source: 'user',
        mode: 'none',
        errorCode: 'E_BOX_UNAVAILABLE',
        reason: `Per-user box isolation (${eff.tenantBoxPolicy.mode}) requires an assigned dedicated box for this account.`,
      };
    }
    if (cfg.mode === 'none') return { kind: 'none', source: 'global', mode: 'none' };
    if (cfg.mode === 'host') {
      return isAdmin
        ? { kind: 'host', source: 'global', mode: 'host' }
        : {
            kind: 'none',
            source: 'global',
            mode: 'none',
            errorCode: 'E_NO_BOX',
            reason: 'Host execution mode is restricted to administrators.',
          };
    }
    const defBox = eff.boxes.find((b) => b.isDefault && b.enabled !== false) ?? eff.boxes.find((b) => b.enabled !== false);
    if (defBox) {
      const ep = deriveEndpointsFromBox(defBox, cfg.remoteToken);
      if (ep) {
        return {
          kind: 'box',
          source: 'global',
          mode: defBox.kind === 'local' ? 'local' : cfg.mode,
          boxId: defBox.id,
          boxName: defBox.name,
          boxKind: defBox.kind,
          endpoint: ep,
        };
      }
    }
    return { kind: 'unavailable', source: 'global', mode: cfg.mode, reason: 'No box endpoint configured' };
  }

  resolveBoxForAgent(agentId: string, userId?: string): ResolvedAgentBox {
    const cfg = this.runtime.getConfig();
    const eff = this.registry.getEffectiveRegistryState();
    let ownerUserId = userId;
    let agentOwnerUserId: string | undefined;
    try {
      const agRow = this.db.db.prepare('SELECT owner_user_id FROM agents WHERE id = ?').get(agentId) as
        | { owner_user_id?: string }
        | undefined;
      if (agRow?.owner_user_id) agentOwnerUserId = agRow.owner_user_id;
    } catch {
      // ignore
    }
    if (!ownerUserId && agentOwnerUserId) ownerUserId = agentOwnerUserId;
    const callerRole = ownerUserId ? this.db.getUserById(ownerUserId)?.role : undefined;
    // Non-admin callers resolve against their own box policy (never elevated to an admin-owned bot's host/box);
    // admin callers inspecting a member's bot resolve against the bot owner's isolated box.
    const resolutionUserId =
      ownerUserId && callerRole && callerRole !== 'admin'
        ? ownerUserId
        : (agentOwnerUserId ?? ownerUserId);
    const botBinding = eff.botBindings[agentId];
    if (botBinding) {
      if (botBinding === 'none') {
        return {
          kind: 'none',
          source: 'bot',
          mode: 'none',
          errorCode: 'E_NO_BOX',
          reason: `Bot "${agentId}" is configured in no-box mode (executionBoxId="none").`,
        };
      }
      if (botBinding === 'host') {
        return this.guardHostModeForUser({ kind: 'host', source: 'bot', mode: 'host' }, resolutionUserId);
      }
      return resolveExplicitBoxId(botBinding, 'bot', eff, cfg);
    }
    if (resolutionUserId) {
      return this.resolveBoxForUser(resolutionUserId);
    }
    if (cfg.mode === 'none') return { kind: 'none', source: 'global', mode: 'none' };
    if (cfg.mode === 'host') return { kind: 'host', source: 'global', mode: 'host' };
    const defBox = eff.boxes.find((b) => b.isDefault && b.enabled !== false) ?? eff.boxes.find((b) => b.enabled !== false);
    if (defBox) {
      const ep = deriveEndpointsFromBox(defBox, cfg.remoteToken);
      if (ep) {
        return {
          kind: 'box',
          source: 'global',
          mode: defBox.kind === 'local' ? 'local' : cfg.mode,
          boxId: defBox.id,
          boxName: defBox.name,
          boxKind: defBox.kind,
          endpoint: ep,
        };
      }
    }
    return { kind: 'unavailable', source: 'global', mode: cfg.mode, reason: 'No box endpoint configured' };
  }

  getDefaultEndpoint(): BoxdEndpoint | null {
    const cfg = this.runtime.getConfig();
    if (cfg.mode === 'none' || cfg.mode === 'host') return null;
    const eff = this.registry.getEffectiveRegistryState();
    const defBox = eff.boxes.find((b) => b.isDefault && b.enabled !== false) ?? eff.boxes.find((b) => b.enabled !== false);
    if (defBox) {
      const derived = deriveEndpointsFromBox(defBox, cfg.remoteToken);
      if (derived) return derived;
    }
    const execUrl = cfg.remoteExecUrl;
    const windowUrl = cfg.remoteWindowUrl;
    const token = cfg.remoteToken;
    if (!execUrl) return null;
    const derivedWindow =
      windowUrl ||
      (/:1337(\/|$)/.test(execUrl)
        ? execUrl.replace(/:1337(\/|$)/, ':1339$1')
        : /:13370(\/|$)/.test(execUrl)
          ? execUrl.replace(/:13370(\/|$)/, ':13390$1')
          : execUrl);
    const derivedVnc =
      cfg.remoteVncUrl ||
      (/:1337(\/|$)/.test(execUrl)
        ? execUrl.replace(/:1337(\/|$)/, ':6081$1')
        : /:13370(\/|$)/.test(execUrl)
          ? execUrl.replace(/:13370(\/|$)/, ':16081$1')
          : '');
    const derivedDesktopVnc =
      cfg.remoteDesktopVncUrl ||
      (cfg.remoteVncUrl
        ? ''
        : /:1337(\/|$)/.test(execUrl)
          ? execUrl.replace(/:1337(\/|$)/, ':6080$1')
          : /:13370(\/|$)/.test(execUrl)
            ? execUrl.replace(/:13370(\/|$)/, ':16080$1')
            : '');
    return {
      execBaseUrl: execUrl,
      windowBaseUrl: derivedWindow,
      vncBaseUrl: derivedVnc,
      ...(derivedDesktopVnc ? { desktopVncBaseUrl: derivedDesktopVnc } : {}),
      token,
    };
  }
}

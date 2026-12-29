import fs from 'node:fs';
import type { HostDatabase } from '../../storage/db.js';
import { HttpError } from '../../util/http.js';
import {
  assertNoPersistedApiKey,
  deriveEndpointsFromBox,
  isLocalHostUrl,
  normalizeBoxRegistryState,
  publicBoxRecord,
  redactBoxSecrets,
  slugifyBoxId,
  validateBoxEndpoint,
  validateBoxId,
  validateBoxKind,
  validateTenantBoxPolicy,
  validateUserBoxConfig,
  type BoxRegistryState,
  type PublicRegisteredBoxRecord,
  type RegisteredBoxKind,
  type RegisteredBoxRecord,
  type RegisteredBoxStatus,
  type TenantBoxPolicy,
  type UserBoxConfig,
} from '../registry.js';
import { BoxdClient } from './boxd.js';
import { isDockerInternalBoxUrl, resolveStoredOrEnvBoxUrl } from './config.js';
import type { BoxRuntimeConfig } from './types.js';

interface RegistryRuntime {
  getConfig(): BoxRuntimeConfig;
  getFetchImpl(): typeof fetch;
}

/** Owns registry persistence, effective defaults and invalidation of cached agent routes. */
export class BoxRegistry {
  constructor(
    private readonly db: HostDatabase,
    private readonly opts: { defaultExecUrl?: string },
    private readonly runtime: RegistryRuntime,
    private readonly verifiedForks: Pick<Map<string, unknown>, 'delete' | 'clear'>,
  ) {}

  syncBuiltinBox(next: BoxRuntimeConfig): void {
    // Keep built-in local box record synchronized with box_config when present
    if (next.remoteExecUrl) {
      const reg = this.readRegistryState();
      const idx = reg.boxes.findIndex((b) => b.id === 'local' && b.builtin);
      if (idx >= 0) {
        const prev = reg.boxes[idx]!;
        reg.boxes[idx] = {
          ...prev,
          kind: isLocalHostUrl(next.remoteExecUrl) ? 'local' : 'remote',
          endpoint: {
            execUrl: next.remoteExecUrl,
            ...(next.remoteWindowUrl ? { windowUrl: next.remoteWindowUrl } : {}),
            ...(next.remoteVncUrl ? { vncUrl: next.remoteVncUrl } : {}),
            ...(next.remoteDesktopVncUrl ? { desktopVncUrl: next.remoteDesktopVncUrl } : {}),
            ...(next.remoteToken ? { token: next.remoteToken } : {}),
          },
          updatedAtMs: Date.now(),
        };
        this.writeRegistryState(reg);
      }
    }
  }

  readRegistryState(): BoxRegistryState {
    const raw = this.db.getJsonScope<unknown>('box_registry', null);
    return normalizeBoxRegistryState(raw);
  }

  writeRegistryState(state: BoxRegistryState): void {
    assertNoPersistedApiKey(state, 'box_registry');
    this.db.setJsonScope('box_registry', state);
  }

  private buildSyntheticLocalBox(): RegisteredBoxRecord | null {
    const cfg = this.runtime.getConfig();
    const execUrl = cfg.remoteExecUrl || this.opts.defaultExecUrl || process.env.ROKBOT_BOX_EXEC_URL || '';
    if (!execUrl) return null;
    const now = Date.now();
    const kind: RegisteredBoxKind =
      cfg.mode === 'local' || isLocalHostUrl(execUrl) ? 'local' : 'remote';
    return {
      id: 'local',
      name: kind === 'local' ? '本机 Box' : '默认执行节点',
      kind,
      builtin: true,
      enabled: true,
      isDefault: true,
      hasDesktop: true,
      status: 'unknown',
      endpoint: {
        execUrl,
        ...(cfg.remoteWindowUrl ? { windowUrl: cfg.remoteWindowUrl } : {}),
        ...(cfg.remoteVncUrl ? { vncUrl: cfg.remoteVncUrl } : {}),
        ...(cfg.remoteDesktopVncUrl ? { desktopVncUrl: cfg.remoteDesktopVncUrl } : {}),
        privateNetwork: isLocalHostUrl(execUrl),
        ...(cfg.remoteToken ? { token: cfg.remoteToken } : {}),
      },
      createdAtMs: now,
      updatedAtMs: now,
    };
  }

  getEffectiveRegistryState(): BoxRegistryState {
    const state = this.readRegistryState();
    const hasBuiltinLocal = state.boxes.some((b) => b.id === 'local');
    const cfg = this.runtime.getConfig();
    const localExecUrl = cfg.remoteExecUrl || this.opts.defaultExecUrl || process.env.ROKBOT_BOX_EXEC_URL || '';
    if (!hasBuiltinLocal && localExecUrl) {
      const synth = this.buildSyntheticLocalBox();
      if (synth) {
        const hasAnyDefault = state.boxes.some((b) => b.isDefault && b.enabled);
        synth.isDefault = !hasAnyDefault;
        state.boxes = [synth, ...state.boxes];
      }
    }
    if (!fs.existsSync('/.dockerenv')) {
      state.boxes = state.boxes.map((b) => {
        if (b.id !== 'local' || !b.builtin || !b.endpoint?.execUrl || !isDockerInternalBoxUrl(b.endpoint.execUrl)) {
          return b;
        }
        const nextExec = resolveStoredOrEnvBoxUrl(
          b.endpoint.execUrl,
          cfg.remoteExecUrl,
          process.env.ROKBOT_BOX_EXEC_URL,
          false,
        );
        if (!nextExec || nextExec === b.endpoint.execUrl) return b;
        const nextWindow = resolveStoredOrEnvBoxUrl(
          b.endpoint.windowUrl,
          cfg.remoteWindowUrl,
          process.env.ROKBOT_BOX_WINDOW_URL,
          false,
        );
        const nextVnc = resolveStoredOrEnvBoxUrl(
          b.endpoint.vncUrl,
          cfg.remoteVncUrl,
          process.env.ROKBOT_BOX_VNC_URL ?? process.env.ROKBOT_BOX_NOVNC_URL,
          false,
        );
        const nextDesktopVnc = resolveStoredOrEnvBoxUrl(
          b.endpoint.desktopVncUrl,
          cfg.remoteDesktopVncUrl,
          process.env.ROKBOT_BOX_DESKTOP_VNC_URL,
          false,
        );
        return {
          ...b,
          kind: isLocalHostUrl(nextExec) ? 'local' : b.kind,
          endpoint: {
            ...b.endpoint,
            execUrl: nextExec,
            ...(nextWindow ? { windowUrl: nextWindow } : {}),
            ...(nextVnc ? { vncUrl: nextVnc } : {}),
            ...(nextDesktopVnc ? { desktopVncUrl: nextDesktopVnc } : {}),
            privateNetwork: isLocalHostUrl(nextExec),
          },
        };
      });
    }
    // Ensure at most one enabled box is marked default (or first enabled if none marked)
    const enabledBoxes = state.boxes.filter((b) => b.enabled !== false);
    if (enabledBoxes.length > 0) {
      const existingDef = enabledBoxes.find((b) => b.isDefault);
      const chosenId = existingDef ? existingDef.id : enabledBoxes[0]!.id;
      state.boxes = state.boxes.map((b) => ({ ...b, isDefault: b.id === chosenId }));
    }
    return state;
  }

  private persistEffectiveBox(entry: RegisteredBoxRecord): RegisteredBoxRecord {
    const state = this.readRegistryState();
    const idx = state.boxes.findIndex((b) => b.id === entry.id);
    if (idx >= 0) {
      state.boxes[idx] = entry;
    } else {
      state.boxes.push(entry);
    }
    this.writeRegistryState(state);
    return entry;
  }

  listRegisteredBoxes(): PublicRegisteredBoxRecord[] {
    return this.getEffectiveRegistryState().boxes.map((b) => publicBoxRecord(b));
  }

  getRegisteredBox(id: string): PublicRegisteredBoxRecord | null {
    const found = this.getEffectiveRegistryState().boxes.find((b) => b.id === id);
    return found ? publicBoxRecord(found) : null;
  }

  getDefaultRegisteredBox(): PublicRegisteredBoxRecord | null {
    const boxes = this.getEffectiveRegistryState().boxes;
    const def = boxes.find((b) => b.isDefault && b.enabled !== false) ?? boxes.find((b) => b.enabled !== false);
    return def ? publicBoxRecord(def) : null;
  }

  addRegisteredBox(input: Record<string, unknown>): PublicRegisteredBoxRecord {
    assertNoPersistedApiKey(input, 'box');
    const kind = validateBoxKind(input.kind ?? 'remote');
    const name = String(input.name ?? '').trim() || (kind === 'instabox' ? 'Instabox 云电脑' : kind === 'local' ? '本机 Box' : '远程执行节点');
    const state = this.readRegistryState();
    const id = input.id !== undefined && String(input.id).trim()
      ? validateBoxId(input.id)
      : slugifyBoxId(name, kind);
    if (state.boxes.some((b) => b.id === id) || (id === 'local' && this.buildSyntheticLocalBox())) {
      throw new HttpError(409, `Box "${id}" already exists`);
    }
    const epInput = (input.endpoint && typeof input.endpoint === 'object'
      ? (input.endpoint as Record<string, unknown>)
      : input) as Record<string, unknown>;
    const endpoint = validateBoxEndpoint(kind, epInput);
    const now = Date.now();
    const enabled = input.enabled !== false;
    const makeDefault = input.isDefault === true && enabled;
    const entry: RegisteredBoxRecord = {
      id,
      name,
      kind,
      builtin: false,
      enabled,
      isDefault: makeDefault,
      hasDesktop: input.hasDesktop !== false,
      status: enabled ? 'unknown' : 'disabled',
      endpoint,
      providerConfig:
        input.providerConfig && typeof input.providerConfig === 'object' && !Array.isArray(input.providerConfig)
          ? (input.providerConfig as Record<string, unknown>)
          : {},
      createdAtMs: now,
      updatedAtMs: now,
    };
    if (makeDefault) {
      state.boxes = state.boxes.map((b) => ({ ...b, isDefault: false }));
    }
    state.boxes.push(entry);
    this.writeRegistryState(state);
    return publicBoxRecord(this.getEffectiveRegistryState().boxes.find((b) => b.id === id) ?? entry);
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
    assertNoPersistedApiKey({ name: params.name, endpointUrl: params.endpointUrl }, 'instabox');
    const state = this.readRegistryState();
    const existingIdx = state.boxes.findIndex(
      (b) => b.kind === 'instabox' && b.providerConfig?.machineId === params.machineId,
    );
    const now = Date.now();
    const id =
      existingIdx >= 0
        ? state.boxes[existingIdx]!.id
        : slugifyBoxId(params.name || `instabox-${params.machineId}`, 'instabox');
    const prev = existingIdx >= 0 ? state.boxes[existingIdx]! : null;
    const entry: RegisteredBoxRecord = {
      id,
      name: params.name || prev?.name || `Instabox (${params.machineId})`,
      kind: 'instabox',
      builtin: false,
      enabled: true,
      isDefault: params.setAsDefault === true || Boolean(prev?.isDefault),
      hasDesktop: params.desktopReady || prev?.hasDesktop !== false,
      status: params.ok ? 'running' : 'starting',
      endpoint: {
        url: params.endpointUrl.replace(/\/+$/, ''),
        privateNetwork: false,
        token: params.nodeToken,
        edgeCookie: params.edgeCookie,
      },
      providerConfig: {
        machineId: params.machineId,
        gatewayPort: params.gatewayPort,
        access: 'private',
      },
      createdAtMs: prev?.createdAtMs ?? now,
      updatedAtMs: now,
      lastCheckedAtMs: now,
      lastError: params.lastError ? redactBoxSecrets(params.lastError, [params.nodeToken, params.edgeCookie]) : null,
    };
    if (params.setAsDefault === true) {
      // Materialize synthetic local box as non-default so setAsDefault actually overrides it
      const synth = this.buildSyntheticLocalBox();
      if (synth && !state.boxes.some((b) => b.id === 'local')) {
        synth.isDefault = false;
        state.boxes.unshift(synth);
      }
      state.boxes = state.boxes.map((b) => ({ ...b, isDefault: false }));
    }
    const writeIdx = state.boxes.findIndex((b) => b.id === id);
    if (writeIdx >= 0) {
      state.boxes[writeIdx] = entry;
    } else {
      state.boxes.push(entry);
    }
    this.writeRegistryState(state);
    this.invalidateAgentBoxesForBoxId(id);
    return publicBoxRecord(this.getEffectiveRegistryState().boxes.find((b) => b.id === id) ?? entry);
  }

  updateRegisteredBox(id: string, patch: Record<string, unknown>): PublicRegisteredBoxRecord {
    assertNoPersistedApiKey(patch, 'box');
    const eff = this.getEffectiveRegistryState();
    const current = eff.boxes.find((b) => b.id === id);
    if (!current) {
      throw new HttpError(404, `Box "${id}" not found`);
    }
    const nextKind = patch.kind !== undefined && !current.builtin ? validateBoxKind(patch.kind) : current.kind;
    const epInput =
      patch.endpoint && typeof patch.endpoint === 'object'
        ? (patch.endpoint as Record<string, unknown>)
        : patch;
    const nextEndpoint = validateBoxEndpoint(nextKind, epInput, current.endpoint);
    const nextEnabled = patch.enabled !== undefined ? Boolean(patch.enabled) : current.enabled;
    const nextName =
      typeof patch.name === 'string' && patch.name.trim() ? patch.name.trim() : current.name;
    const updated: RegisteredBoxRecord = {
      ...current,
      name: nextName,
      kind: nextKind,
      enabled: nextEnabled,
      isDefault: patch.isDefault === true ? true : patch.isDefault === false ? false : current.isDefault,
      hasDesktop: patch.hasDesktop !== undefined ? Boolean(patch.hasDesktop) : current.hasDesktop,
      status: !nextEnabled ? 'disabled' : current.status === 'disabled' ? 'unknown' : current.status,
      endpoint: nextEndpoint,
      providerConfig:
        patch.providerConfig && typeof patch.providerConfig === 'object' && !Array.isArray(patch.providerConfig)
          ? { ...(current.providerConfig ?? {}), ...(patch.providerConfig as Record<string, unknown>) }
          : current.providerConfig,
      updatedAtMs: Date.now(),
    };
    const state = this.readRegistryState();
    if (patch.isDefault === true && nextEnabled) {
      const synth = this.buildSyntheticLocalBox();
      if (synth && !state.boxes.some((b) => b.id === 'local')) {
        synth.isDefault = false;
        state.boxes.unshift(synth);
      }
      state.boxes = state.boxes.map((b) => ({ ...b, isDefault: false }));
    }
    const idx = state.boxes.findIndex((b) => b.id === id);
    if (idx >= 0) {
      state.boxes[idx] = updated;
    } else {
      state.boxes.push(updated);
    }
    this.writeRegistryState(state);
    this.invalidateAgentBoxesForBoxId(id);
    return publicBoxRecord(this.getEffectiveRegistryState().boxes.find((b) => b.id === id) ?? updated);
  }

  removeRegisteredBox(id: string): { ok: true; id: string } {
    const eff = this.getEffectiveRegistryState();
    const existing = eff.boxes.find((b) => b.id === id);
    if (!existing) {
      throw new HttpError(404, `Box "${id}" not found`);
    }
    if (existing.builtin) {
      throw new HttpError(400, 'Built-in local Box cannot be deleted');
    }
    const state = this.readRegistryState();
    state.boxes = state.boxes.filter((b) => b.id !== id);
    this.writeRegistryState(state);
    this.invalidateAgentBoxesForBoxId(id);
    return { ok: true, id };
  }

  setDefaultRegisteredBox(id: string): PublicRegisteredBoxRecord {
    const eff = this.getEffectiveRegistryState();
    const target = eff.boxes.find((b) => b.id === id);
    if (!target) throw new HttpError(404, `Box "${id}" not found`);
    if (target.enabled === false) throw new HttpError(400, `Cannot set disabled box "${id}" as default`);

    const state = this.readRegistryState();
    const synth = this.buildSyntheticLocalBox();
    if (synth && !state.boxes.some((b) => b.id === 'local')) {
      synth.isDefault = false;
      state.boxes.unshift(synth);
    }
    state.boxes = state.boxes.map((b) => ({
      ...b,
      isDefault: b.id === id,
      ...(b.id === id ? { updatedAtMs: Date.now() } : {}),
    }));
    this.writeRegistryState(state);
    // Clear cached runtime box rows for agents inheriting the default box
    this.verifiedForks.clear();
    this.db.db.prepare("DELETE FROM boxes").run();
    const res = this.getEffectiveRegistryState().boxes.find((b) => b.id === id)!;
    return publicBoxRecord(res);
  }

  async testRegisteredBox(id: string): Promise<{
    ok: boolean;
    id: string;
    status: RegisteredBoxStatus;
    health?: Record<string, unknown>;
    error?: string;
    box: PublicRegisteredBoxRecord;
  }> {
    const eff = this.getEffectiveRegistryState();
    const entry = eff.boxes.find((b) => b.id === id);
    if (!entry) throw new HttpError(404, `Box "${id}" not found`);
    const derived = deriveEndpointsFromBox(entry, this.runtime.getConfig().remoteToken);
    if (!derived) {
      const updated: RegisteredBoxRecord = {
        ...entry,
        status: 'unavailable',
        lastCheckedAtMs: Date.now(),
        lastError: 'Missing endpoint URL',
        updatedAtMs: Date.now(),
      };
      this.persistEffectiveBox(updated);
      return { ok: false, id, status: 'unavailable', error: 'Missing endpoint URL', box: publicBoxRecord(updated) };
    }
    const secrets = [derived.token, derived.edgeCookie].filter((s): s is string => Boolean(s));
    const client = new BoxdClient(derived, this.runtime.getFetchImpl());
    try {
      const health = await client.health(Boolean(derived.token), 4000);
      const ready = health.ready !== false && health.ok !== false;
      const status: RegisteredBoxStatus = ready ? 'running' : 'starting';
      const updated: RegisteredBoxRecord = {
        ...entry,
        status,
        lastCheckedAtMs: Date.now(),
        lastError: null,
        updatedAtMs: Date.now(),
      };
      this.persistEffectiveBox(updated);
      return { ok: ready, id, status, health, box: publicBoxRecord(updated) };
    } catch (err) {
      const msg = redactBoxSecrets(err instanceof Error ? err.message : String(err), secrets);
      const updated: RegisteredBoxRecord = {
        ...entry,
        status: 'unavailable',
        lastCheckedAtMs: Date.now(),
        lastError: msg,
        updatedAtMs: Date.now(),
      };
      this.persistEffectiveBox(updated);
      return { ok: false, id, status: 'unavailable', error: msg, box: publicBoxRecord(updated) };
    }
  }

  invalidateAgentBoxRow(agentId: string): void {
    this.verifiedForks.delete(agentId);
    try {
      this.db.db.prepare('DELETE FROM boxes WHERE agent_id = ?').run(agentId);
    } catch {
      // ignore
    }
  }

  private invalidateAgentBoxesForBoxId(boxId: string): void {
    const state = this.readRegistryState();
    const eff = this.getEffectiveRegistryState();
    const target = eff.boxes.find((b) => b.id === boxId);
    const isDefault = Boolean(target?.isDefault || eff.boxes.find((b) => b.isDefault)?.id === boxId);
    for (const [botId, bound] of Object.entries(state.botBindings)) {
      if (bound === boxId) this.invalidateAgentBoxRow(botId);
    }
    for (const [userId, cfg] of Object.entries(state.userBoxes)) {
      if (cfg.executionBoxId === boxId) this.invalidateAgentBoxesForUser(userId);
    }
    const perUser = state.tenantBoxPolicy?.advanced?.perUserOverrides ?? {};
    for (const [userId, ov] of Object.entries(perUser)) {
      if (ov?.executionBoxId === boxId) this.invalidateAgentBoxesForUser(userId);
    }
    if (isDefault) {
      try {
        const allAgents = this.db.db.prepare('SELECT id FROM agents').all() as Array<{ id: string }>;
        for (const a of allAgents) {
          if (!state.botBindings[a.id]) this.invalidateAgentBoxRow(a.id);
        }
      } catch {
        // ignore
      }
    }
  }

  private invalidateAgentBoxesForUser(userId: string): void {
    try {
      const agents = this.db.db
        .prepare('SELECT id FROM agents WHERE owner_user_id = ?')
        .all(userId) as Array<{ id: string }>;
      for (const a of agents) {
        this.invalidateAgentBoxRow(a.id);
      }
    } catch {
      // ignore
    }
  }

  getTenantBoxPolicy(): TenantBoxPolicy {
    return this.getEffectiveRegistryState().tenantBoxPolicy;
  }

  updateTenantBoxPolicy(patch: unknown): TenantBoxPolicy {
    const state = this.readRegistryState();
    const next = validateTenantBoxPolicy(patch, state.tenantBoxPolicy);
    state.tenantBoxPolicy = next;
    this.writeRegistryState(state);
    return next;
  }

  listUserBoxes(): Record<string, UserBoxConfig> {
    return { ...this.readRegistryState().userBoxes };
  }

  getUserBoxConfig(userId: string): UserBoxConfig | null {
    return this.readRegistryState().userBoxes[userId] ?? null;
  }

  updateUserBoxConfig(userId: string, patch: Record<string, unknown>): UserBoxConfig {
    const state = this.readRegistryState();
    const prev = state.userBoxes[userId] ?? null;
    const defaultPreset =
      state.tenantBoxPolicy.mode === 'advanced'
        ? state.tenantBoxPolicy.advanced.pool.defaultPreset
        : state.tenantBoxPolicy.perUser.defaultPreset;
    const next = validateUserBoxConfig(patch, prev, defaultPreset);
    if (
      next.executionBoxId &&
      next.executionBoxId !== 'none' &&
      next.executionBoxId !== 'host'
    ) {
      const eff = this.getEffectiveRegistryState();
      if (!eff.boxes.some((b) => b.id === next.executionBoxId)) {
        throw new HttpError(404, `Box "${next.executionBoxId}" not found`);
      }
    }
    state.userBoxes[userId] = next;
    this.writeRegistryState(state);
    this.invalidateAgentBoxesForUser(userId);
    return next;
  }

  clearUserBoxConfig(userId: string): { ok: true; userId: string } {
    const state = this.readRegistryState();
    delete state.userBoxes[userId];
    this.writeRegistryState(state);
    this.invalidateAgentBoxesForUser(userId);
    return { ok: true, userId };
  }
}

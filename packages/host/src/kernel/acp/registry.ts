import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BoxdError } from '../../box/boxd-types.js';
import { assertNotProtectedHostPath, resolveLongestExistingRealPath } from '../../box/local/paths.js';
import { probeCliExecutable } from '../../plugins/coding-workbench/codex-bridge.js';
import type { HostDatabase } from '../../storage/db.js';
import { HttpError } from '../../util/http.js';
import { containsSensitiveCredential } from '../engine/memory-guard.js';
import { AcpAgentConnection } from './client.js';
import { expandAcpHomePath, resolveAcpBlockedPaths } from './sandbox.js';
import {
  ACP_SETTINGS_SCOPE,
  BUILTIN_ACP_PRESETS,
  type AcpAccessScope,
  type AcpAgentPreset,
  type AcpAgentProfile,
  type AcpInitializeResult,
  type AcpSandboxMode,
} from './types.js';

export const DEFAULT_ACP_IDLE_TTL_MS = 5 * 60_000;
export const DEFAULT_ACP_PROBE_TIMEOUT_MS = 15_000;
export const MIN_ACP_PROBE_TIMEOUT_MS = 1_000;
export const MAX_ACP_PROBE_TIMEOUT_MS = 120_000;

function normalizeProbeTimeoutMs(timeoutMs?: number): number {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs)) {
    return DEFAULT_ACP_PROBE_TIMEOUT_MS;
  }
  return Math.max(MIN_ACP_PROBE_TIMEOUT_MS, Math.min(MAX_ACP_PROBE_TIMEOUT_MS, Math.floor(timeoutMs)));
}

const PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const VALID_SANDBOX_MODES = new Set<AcpSandboxMode>(['workspace-write', 'read-only', 'none']);
export const REDACTED_ACP_ENV_VALUE = '[REDACTED]';
const MASKED_ACP_ENV_SENTINELS = new Set([REDACTED_ACP_ENV_VALUE, '••••••••']);
const SECRET_ACP_ENV_KEY_RE = /(?:secret|token|key|password|passwd|auth|credential|cookie|private)/i;
const PURE_VAULT_REF_RE = /^\{\{vault:[A-Za-z0-9._-]+\}\}$/;

export function redactAcpProfileForAdmin(profile: AcpAgentProfile): AcpAgentProfile {
  if (!profile.env || Object.keys(profile.env).length === 0) return profile;
  const maskedEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(profile.env)) {
    const trimmed = String(v ?? '').trim();
    if (PURE_VAULT_REF_RE.test(trimmed)) {
      maskedEnv[k] = v;
    } else if (SECRET_ACP_ENV_KEY_RE.test(k) || containsSensitiveCredential(trimmed)) {
      maskedEnv[k] = REDACTED_ACP_ENV_VALUE;
    } else {
      maskedEnv[k] = v;
    }
  }
  return { ...profile, env: maskedEnv };
}

export function validateAcpProbeCwd(rawCwd: string, hostDataDir?: string): string {
  const trimmed = rawCwd.trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw new HttpError(400, 'Invalid cwd: must be a non-empty path without null bytes');
  }
  if (/(?:^|[\\/])\.\.(?:$|[\\/])/.test(trimmed)) {
    throw new HttpError(400, 'Invalid cwd: path traversal ("..") is not allowed');
  }
  const expanded = expandAcpHomePath(trimmed);
  if (!path.isAbsolute(expanded)) {
    throw new HttpError(400, 'Invalid cwd: must be an absolute path');
  }
  let realPath: string;
  try {
    realPath = resolveLongestExistingRealPath(expanded);
    assertNotProtectedHostPath(realPath, resolveAcpBlockedPaths(hostDataDir));
  } catch (err) {
    if (err instanceof BoxdError) {
      throw new HttpError(err.status, err.message);
    }
    throw new HttpError(400, err instanceof Error ? err.message : 'Invalid cwd');
  }
  const st = fs.statSync(realPath, { throwIfNoEntry: false });
  if (!st || !st.isDirectory()) {
    throw new HttpError(400, 'Invalid cwd: directory does not exist');
  }
  return realPath;
}

interface StoredAcpAgentsScope {
  profiles?: Record<string, AcpAgentProfile>;
}

function normalizeProfile(
  idRaw: string,
  input: Record<string, unknown>,
  existing?: AcpAgentProfile,
): AcpAgentProfile {
  const id = idRaw.trim().toLowerCase();
  if (!PROFILE_ID_RE.test(id)) {
    throw new Error(`Invalid ACP agent profile id "${idRaw}" (use lowercase letters, digits, "-" or "_")`);
  }
  const command = String(input.command ?? '').trim();
  if (!command) {
    throw new Error(`ACP agent profile "${id}" requires a non-empty command`);
  }
  const sandboxRaw = String(input.sandbox ?? 'workspace-write').trim().toLowerCase() as AcpSandboxMode;
  if (!VALID_SANDBOX_MODES.has(sandboxRaw)) {
    throw new Error(`Invalid sandbox mode "${sandboxRaw}" (expected workspace-write, read-only, or none)`);
  }
  const args = Array.isArray(input.args)
    ? input.args.map((a) => String(a))
    : typeof input.args === 'string' && input.args.trim()
      ? input.args.trim().split(/\s+/)
      : [];
  const env: Record<string, string> = {};
  if (input.env && typeof input.env === 'object' && !Array.isArray(input.env)) {
    for (const [k, v] of Object.entries(input.env as Record<string, unknown>)) {
      const key = k.trim();
      if (!key) continue;
      const valStr = String(v ?? '');
      if (
        MASKED_ACP_ENV_SENTINELS.has(valStr) &&
        existing?.env &&
        Object.prototype.hasOwnProperty.call(existing.env, key)
      ) {
        env[key] = existing.env[key]!;
      } else {
        env[key] = valStr;
      }
    }
  }
  const allowedCwds = Array.isArray(input.allowedCwds)
    ? input.allowedCwds.map((c) => String(c).trim()).filter(Boolean)
    : undefined;
  const extraReadPaths = Array.isArray(input.extraReadPaths)
    ? input.extraReadPaths.map((c) => String(c).trim()).filter(Boolean)
    : typeof input.extraReadPaths === 'string' && input.extraReadPaths.trim()
      ? input.extraReadPaths.split(/[\n,]+/).map((c) => c.trim()).filter(Boolean)
      : undefined;
  const extraWritePaths = Array.isArray(input.extraWritePaths)
    ? input.extraWritePaths.map((c) => String(c).trim()).filter(Boolean)
    : typeof input.extraWritePaths === 'string' && input.extraWritePaths.trim()
      ? input.extraWritePaths.split(/[\n,]+/).map((c) => c.trim()).filter(Boolean)
      : undefined;
  const allowedAgentIds = Array.isArray(input.allowedAgentIds)
    ? input.allowedAgentIds.map((c) => String(c).trim()).filter(Boolean)
    : undefined;
  const accessScope: AcpAccessScope = input.accessScope === 'all' ? 'all' : 'admin';
  const idleTtlMs =
    typeof input.idleTtlMs === 'number' && Number.isFinite(input.idleTtlMs) && input.idleTtlMs >= 0
      ? Math.min(60 * 60_000, Math.floor(input.idleTtlMs))
      : undefined;
  const timeoutMs =
    typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
      ? Math.max(5_000, Math.min(3_600_000, Math.floor(input.timeoutMs)))
      : undefined;

  return {
    id,
    name: String(input.name ?? id).trim() || id,
    command,
    args,
    ...(Object.keys(env).length > 0 ? { env } : {}),
    ...(typeof input.defaultMode === 'string' && input.defaultMode.trim()
      ? { defaultMode: input.defaultMode.trim() }
      : {}),
    ...(typeof input.defaultModel === 'string' && input.defaultModel.trim()
      ? { defaultModel: input.defaultModel.trim() }
      : {}),
    sandbox: sandboxRaw,
    accessScope,
    ...(allowedAgentIds && allowedAgentIds.length > 0 ? { allowedAgentIds } : {}),
    ...(allowedCwds && allowedCwds.length > 0 ? { allowedCwds } : {}),
    ...(extraReadPaths && extraReadPaths.length > 0 ? { extraReadPaths } : {}),
    ...(extraWritePaths && extraWritePaths.length > 0 ? { extraWritePaths } : {}),
    ...(idleTtlMs !== undefined ? { idleTtlMs } : {}),
    injectRokbotMcp: input.injectRokbotMcp !== false,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    enabled: input.enabled !== false,
    ...(typeof input.presetId === 'string' && input.presetId.trim() ? { presetId: input.presetId.trim() } : {}),
    ...(typeof input.description === 'string' && input.description.trim()
      ? { description: input.description.trim() }
      : {}),
    updatedAtMs: Date.now(),
  };
}

export function readAcpProfilesMap(db: HostDatabase): Record<string, AcpAgentProfile> {
  const row = db.db
    .prepare('SELECT settings_json FROM host_settings WHERE scope = ?')
    .get(ACP_SETTINGS_SCOPE) as { settings_json?: string } | undefined;
  if (!row?.settings_json) return {};
  try {
    const parsed = JSON.parse(row.settings_json) as StoredAcpAgentsScope;
    if (parsed && typeof parsed === 'object' && parsed.profiles && typeof parsed.profiles === 'object') {
      return parsed.profiles;
    }
  } catch {
    // ignore malformed json
  }
  return {};
}

export function isProfileAllowedForCaller(
  profile: AcpAgentProfile,
  caller: { role: 'admin' | 'member'; agentId?: string },
): boolean {
  if (!profile || !profile.enabled || typeof profile.command !== 'string' || !profile.command.trim()) {
    return false;
  }
  const scope: AcpAccessScope = profile.accessScope === 'all' ? 'all' : 'admin';
  if (caller.role !== 'admin' && scope !== 'all') {
    return false;
  }
  if (caller.agentId && Array.isArray(profile.allowedAgentIds) && profile.allowedAgentIds.length > 0) {
    if (!profile.allowedAgentIds.includes(caller.agentId)) return false;
  }
  return true;
}

export function hasEnabledAcpAgents(db: HostDatabase): boolean {
  const map = readAcpProfilesMap(db);
  for (const p of Object.values(map)) {
    if (p && p.enabled === true && typeof p.command === 'string' && p.command.trim()) {
      return true;
    }
  }
  return false;
}

export function hasEnabledAcpAgentsForCaller(
  db: HostDatabase,
  caller: { role: 'admin' | 'member'; agentId?: string },
): boolean {
  const map = readAcpProfilesMap(db);
  for (const p of Object.values(map)) {
    if (isProfileAllowedForCaller(p, caller)) return true;
  }
  return false;
}

export interface AcpProbeResult {
  ok: boolean;
  profileId: string;
  executable?: string;
  latencyMs: number;
  protocolVersion?: number;
  agentInfo?: AcpInitializeResult['agentInfo'];
  agentCapabilities?: Record<string, unknown>;
  authMethods?: AcpInitializeResult['authMethods'];
  stderrTail?: string;
  error?: string;
}

export class AcpAgentRegistry {
  private readonly changeListeners = new Set<(profileId: string) => void>();

  constructor(private readonly db: HostDatabase) {}

  onProfileChanged(listener: (profileId: string) => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  private emitChange(profileId: string): void {
    for (const fn of this.changeListeners) {
      try {
        fn(profileId);
      } catch {
        // ignore listener failure
      }
    }
  }

  private saveMap(profiles: Record<string, AcpAgentProfile>): void {
    const payload = JSON.stringify({ profiles });
    const now = Date.now();
    this.db.db
      .prepare(
        `INSERT INTO host_settings (scope, settings_json, updated_at_ms)
         VALUES (?, ?, ?)
         ON CONFLICT(scope) DO UPDATE SET settings_json = excluded.settings_json, updated_at_ms = excluded.updated_at_ms`,
      )
      .run(ACP_SETTINGS_SCOPE, payload, now);
  }

  listPresets(): readonly AcpAgentPreset[] {
    return BUILTIN_ACP_PRESETS;
  }

  listProfiles(): AcpAgentProfile[] {
    return Object.values(readAcpProfilesMap(this.db)).sort((a, b) => a.id.localeCompare(b.id));
  }

  listEnabledProfiles(): AcpAgentProfile[] {
    return this.listProfiles().filter((p) => p.enabled);
  }

  hasEnabledProfiles(): boolean {
    return hasEnabledAcpAgents(this.db);
  }

  getProfile(id: string): AcpAgentProfile | null {
    const key = id.trim().toLowerCase();
    const map = readAcpProfilesMap(this.db);
    return map[key] ?? null;
  }

  upsertProfile(id: string, input: Record<string, unknown>): AcpAgentProfile {
    const key = id.trim().toLowerCase();
    const map = readAcpProfilesMap(this.db);
    const normalized = normalizeProfile(id, input, map[key]);
    map[normalized.id] = normalized;
    this.saveMap(map);
    this.emitChange(normalized.id);
    return normalized;
  }

  deleteProfile(id: string): boolean {
    const key = id.trim().toLowerCase();
    const map = readAcpProfilesMap(this.db);
    if (!Object.prototype.hasOwnProperty.call(map, key)) return false;
    delete map[key];
    this.saveMap(map);
    this.emitChange(key);
    return true;
  }

  private async runProbe(
    spec: {
      profileId: string;
      command: string;
      args: string[];
      env?: Record<string, string>;
      sandbox: AcpSandboxMode;
      allowedCwds?: string[];
      extraReadPaths?: string[];
      extraWritePaths?: string[];
    },
    opts?: { cwd?: string; userId?: string; agentId?: string; timeoutMs?: number },
  ): Promise<AcpProbeResult> {
    const started = Date.now();
    const exeCheck = await probeCliExecutable(spec.command);
    if (!exeCheck.available) {
      return {
        ok: false,
        profileId: spec.profileId,
        executable: spec.command,
        latencyMs: Date.now() - started,
        error: `executable not found: ${spec.command}`,
      };
    }
    const resolvedExe = exeCheck.path ?? spec.command;
    const rawCwd = opts?.cwd ?? spec.allowedCwds?.[0] ?? os.tmpdir();
    let cwd: string;
    try {
      cwd = validateAcpProbeCwd(rawCwd, this.db.dataDir);
    } catch (err) {
      return {
        ok: false,
        profileId: spec.profileId,
        executable: resolvedExe,
        latencyMs: Date.now() - started,
        error: err instanceof Error ? err.message : String(err),
      };
    }
    const conn = new AcpAgentConnection({
      executable: resolvedExe,
      args: spec.args,
      cwd,
      allowedCwds: spec.allowedCwds,
      extraReadPaths: spec.extraReadPaths,
      extraWritePaths: spec.extraWritePaths,
      sandbox: spec.sandbox,
      profileEnv: spec.env,
      db: this.db,
      userId: opts?.userId,
      agentId: opts?.agentId,
      hostDataDir: this.db.dataDir,
      agentsDir: this.db.agentsDir,
      currentAgentId: opts?.agentId,
    });
    const probeTimeout = normalizeProbeTimeoutMs(opts?.timeoutMs);
    let probeTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const init = await Promise.race([
        conn.start(),
        new Promise<never>((_res, rej) => {
          probeTimer = setTimeout(() => rej(new Error(`ACP probe timed out after ${probeTimeout}ms`)), probeTimeout);
          probeTimer.unref?.();
        }),
      ]);
      return {
        ok: true,
        profileId: spec.profileId,
        executable: resolvedExe,
        latencyMs: Date.now() - started,
        protocolVersion: init.protocolVersion,
        agentInfo: init.agentInfo,
        agentCapabilities: init.agentCapabilities,
        authMethods: init.authMethods,
        ...(conn.stderrTail ? { stderrTail: conn.scrub(conn.stderrTail) } : {}),
      };
    } catch (err) {
      const rawErr = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        profileId: spec.profileId,
        executable: resolvedExe,
        latencyMs: Date.now() - started,
        ...(conn.stderrTail ? { stderrTail: conn.scrub(conn.stderrTail) } : {}),
        error: conn.scrub(rawErr),
      };
    } finally {
      if (probeTimer !== undefined) clearTimeout(probeTimer);
      conn.close();
    }
  }

  async probeSpec(
    input: {
      command: string;
      args?: string[] | string;
      env?: Record<string, string>;
      sandbox?: AcpSandboxMode;
      allowedCwds?: string[];
      extraReadPaths?: string[];
      extraWritePaths?: string[];
    },
    opts?: { cwd?: string; userId?: string; agentId?: string; timeoutMs?: number },
  ): Promise<AcpProbeResult> {
    const command = typeof input.command === 'string' ? input.command.trim() : '';
    if (!command) {
      return { ok: false, profileId: 'adhoc', latencyMs: 0, error: 'command is required' };
    }
    const sandbox: AcpSandboxMode =
      input.sandbox === 'read-only' || input.sandbox === 'none' ? input.sandbox : 'workspace-write';
    const args = Array.isArray(input.args)
      ? input.args.filter((x): x is string => typeof x === 'string')
      : typeof input.args === 'string' && input.args.trim()
        ? input.args.trim().split(/\s+/)
        : [];
    const env =
      input.env && typeof input.env === 'object' && !Array.isArray(input.env)
        ? Object.fromEntries(
            Object.entries(input.env)
              .filter(([k, v]) => Boolean(k.trim()) && typeof v === 'string')
              .map(([k, v]) => [k.trim(), v]),
          )
        : undefined;
    return this.runProbe(
      {
        profileId: 'adhoc',
        command,
        args,
        env,
        sandbox,
        allowedCwds: Array.isArray(input.allowedCwds) ? input.allowedCwds : undefined,
        extraReadPaths: Array.isArray(input.extraReadPaths) ? input.extraReadPaths : undefined,
        extraWritePaths: Array.isArray(input.extraWritePaths) ? input.extraWritePaths : undefined,
      },
      { ...opts, timeoutMs: normalizeProbeTimeoutMs(opts?.timeoutMs) },
    );
  }

  async probeAgent(
    id: string,
    opts?: { cwd?: string; userId?: string; agentId?: string; timeoutMs?: number },
  ): Promise<AcpProbeResult> {
    const profile = this.getProfile(id);
    if (!profile) {
      return {
        ok: false,
        profileId: id,
        latencyMs: 0,
        error: `ACP agent profile not found: ${id}`,
      };
    }
    return this.runProbe(
      {
        profileId: profile.id,
        command: profile.command,
        args: profile.args,
        env: profile.env,
        sandbox: profile.sandbox,
        allowedCwds: profile.allowedCwds,
        extraReadPaths: profile.extraReadPaths,
        extraWritePaths: profile.extraWritePaths,
      },
      { ...opts, timeoutMs: normalizeProbeTimeoutMs(opts?.timeoutMs) },
    );
  }
}

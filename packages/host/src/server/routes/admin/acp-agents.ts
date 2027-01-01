import { redactAcpProfileForAdmin, validateAcpProbeCwd } from '../../../kernel/acp/registry.js';
import { probeCliExecutable } from '../../../plugins/coding-workbench/codex-bridge.js';
import { mapVaultSecretRow } from '../../../storage/vault.js';
import { badRequest, notFound, readJson, sendJson } from '../../../util/http.js';
import type { AdminRouteContext } from './context.js';

const PRESET_PROBE_TTL_MS = 30_000;
type PresetProbeMap = Map<string, { available: boolean; executablePath?: string }>;
let cachedPresetProbes: { expiresAtMs: number; byCommand: PresetProbeMap } | null = null;
const inFlightPresetProbes = new Map<string, Promise<PresetProbeMap>>();

async function detectPresetBinaries(
  commands: string[],
  forceRefresh: boolean,
): Promise<PresetProbeMap> {
  const now = Date.now();
  const unique = [...new Set(commands.map((c) => c.trim()).filter(Boolean))];
  if (
    !forceRefresh &&
    cachedPresetProbes &&
    cachedPresetProbes.expiresAtMs > now &&
    unique.every((cmd) => cachedPresetProbes!.byCommand.has(cmd))
  ) {
    return cachedPresetProbes.byCommand;
  }
  const cacheKey = unique.join('\0');
  if (!forceRefresh) {
    const existing = inFlightPresetProbes.get(cacheKey);
    if (existing) return existing;
  }
  const promise = (async () => {
    const entries = await Promise.all(
      unique.map(async (cmd) => {
        const res = await probeCliExecutable(cmd);
        return [cmd, { available: res.available, ...(res.path ? { executablePath: res.path } : {}) }] as const;
      }),
    );
    const byCommand: PresetProbeMap = new Map(entries);
    cachedPresetProbes = { expiresAtMs: Date.now() + PRESET_PROBE_TTL_MS, byCommand };
    return byCommand;
  })().finally(() => {
    if (inFlightPresetProbes.get(cacheKey) === promise) {
      inFlightPresetProbes.delete(cacheKey);
    }
  });
  inFlightPresetProbes.set(cacheKey, promise);
  return promise;
}

export async function handleAdminAcpAgentsRoutes(ctx: AdminRouteContext): Promise<boolean> {
  const { req, res, url, method, sub, auth, deps } = ctx;
  const registry = deps.acpRegistry ?? deps.kernel?.acpRegistry;

  if (sub === '/secrets' && method === 'GET') {
    const rows = deps.db.db
      .prepare('SELECT id, name, env_var_name, scope, agent_id, description, created_at_ms, updated_at_ms FROM vault_secrets WHERE user_id = ? ORDER BY scope ASC, name ASC')
      .all(auth.user.id) as Record<string, unknown>[];
    sendJson(res, 200, { ok: true, secrets: rows.map(mapVaultSecretRow) });
    return true;
  }

  if (sub === '/acp/agents' && method === 'GET') {
    if (!registry) throw notFound('ACP registry unavailable');
    const rawPresets = registry.listPresets();
    const refresh = url.searchParams.get('refresh') === '1';
    const detected = await detectPresetBinaries(
      rawPresets.map((p) => p.command),
      refresh,
    );
    const presets = rawPresets.map((p) => {
      const info = detected.get(p.command.trim());
      return {
        ...p,
        available: info?.available ?? false,
        ...(info?.executablePath ? { executablePath: info.executablePath } : {}),
      };
    });
    sendJson(res, 200, {
      ok: true,
      agents: registry.listProfiles().map(redactAcpProfileForAdmin),
      presets,
    });
    return true;
  }

  if (sub === '/acp/runs' && method === 'GET') {
    const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit') ?? 50) || 50));
    const profileId = url.searchParams.get('profileId')?.trim() || undefined;
    const agentId = url.searchParams.get('agentId')?.trim() || undefined;
    const status = url.searchParams.get('status')?.trim() || undefined;
    if (deps.kernel?.acpRunner) {
      sendJson(res, 200, {
        ok: true,
        runs: deps.kernel.acpRunner.listRuns({ limit, profileId, agentId, status }),
      });
      return true;
    }
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (profileId) { clauses.push('profile_id = ?'); params.push(profileId); }
    if (agentId) { clauses.push('agent_id = ?'); params.push(agentId); }
    if (status) { clauses.push('status = ?'); params.push(status); }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(limit);
    const rows = deps.db.db
      .prepare(`SELECT * FROM acp_runs ${where} ORDER BY started_at_ms DESC LIMIT ?`)
      .all(...params) as Record<string, unknown>[];
    sendJson(res, 200, {
      ok: true,
      runs: rows.map((r) => ({
        id: String(r.id),
        agentId: String(r.agent_id),
        profileId: String(r.profile_id),
        sessionId: r.session_id ? String(r.session_id) : null,
        status: String(r.status),
        stopReason: r.stop_reason ? String(r.stop_reason) : null,
        usage: (() => { try { return r.usage_json ? JSON.parse(String(r.usage_json)) : null; } catch { return null; } })(),
        error: r.error ? String(r.error) : null,
        startedAtMs: Number(r.started_at_ms ?? 0),
        endedAtMs: r.ended_at_ms != null ? Number(r.ended_at_ms) : null,
      })),
    });
    return true;
  }

  // Ad-hoc pre-save probe MUST be matched before `/acp/agents/:id`.
  if (sub === '/acp/agents/probe' && method === 'POST') {
    if (!registry) throw notFound('ACP registry unavailable');
    const body = (await readJson(req, 64 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const command = typeof body.command === 'string' ? body.command.trim() : '';
    if (!command) throw badRequest('command is required');
    const sandbox =
      body.sandbox === 'read-only' || body.sandbox === 'none' ? body.sandbox : 'workspace-write';
    let cwd: string | undefined;
    if (body.cwd !== undefined && body.cwd !== null) {
      if (typeof body.cwd !== 'string') throw badRequest('cwd must be a string');
      if (body.cwd.trim()) {
        cwd = validateAcpProbeCwd(body.cwd, deps.db.dataDir);
      }
    }
    const result = await registry.probeSpec(
      {
        command,
        args: Array.isArray(body.args)
          ? body.args.filter((x): x is string => typeof x === 'string')
          : typeof body.args === 'string'
            ? body.args
            : undefined,
        env:
          body.env && typeof body.env === 'object' && !Array.isArray(body.env)
            ? (body.env as Record<string, string>)
            : undefined,
        sandbox,
        allowedCwds: Array.isArray(body.allowedCwds)
          ? body.allowedCwds.filter((x): x is string => typeof x === 'string')
          : undefined,
        extraReadPaths: Array.isArray(body.extraReadPaths)
          ? body.extraReadPaths.filter((x): x is string => typeof x === 'string')
          : undefined,
        extraWritePaths: Array.isArray(body.extraWritePaths)
          ? body.extraWritePaths.filter((x): x is string => typeof x === 'string')
          : undefined,
      },
      {
        cwd,
        userId: auth.user.id,
        timeoutMs: typeof body.timeoutMs === 'number' && Number.isFinite(body.timeoutMs) ? body.timeoutMs : undefined,
      },
    );
    sendJson(res, 200, result);
    return true;
  }

  const probeMatch = /^\/acp\/agents\/([^/]+)\/probe$/.exec(sub);
  if (probeMatch && method === 'POST') {
    if (!registry) throw notFound('ACP registry unavailable');
    const id = decodeURIComponent(probeMatch[1]!);
    const body = (await readJson(req, 32 * 1024).catch(() => ({}))) as Record<string, unknown>;
    let cwd: string | undefined;
    if (body.cwd !== undefined && body.cwd !== null) {
      if (typeof body.cwd !== 'string') throw badRequest('cwd must be a string');
      if (body.cwd.trim()) {
        cwd = validateAcpProbeCwd(body.cwd, deps.db.dataDir);
      }
    }
    const result = await registry.probeAgent(id, {
      cwd,
      userId: auth.user.id,
      timeoutMs: typeof body.timeoutMs === 'number' && Number.isFinite(body.timeoutMs) ? body.timeoutMs : undefined,
    });
    sendJson(res, 200, result);
    return true;
  }

  const itemMatch = /^\/acp\/agents\/([^/]+)$/.exec(sub);
  if (itemMatch) {
    if (!registry) throw notFound('ACP registry unavailable');
    const id = decodeURIComponent(itemMatch[1]!);
    if (method === 'PUT') {
      const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
      try {
        const agent = registry.upsertProfile(id, body);
        sendJson(res, 200, { ok: true, agent: redactAcpProfileForAdmin(agent) });
      } catch (err) {
        throw badRequest(err instanceof Error ? err.message : String(err));
      }
      return true;
    }
    if (method === 'DELETE') {
      const deleted = registry.deleteProfile(id);
      if (!deleted) throw notFound(`ACP agent profile not found: ${id}`);
      sendJson(res, 200, { ok: true, deleted: true });
      return true;
    }
  }

  return false;
}

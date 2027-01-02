import type Database from 'better-sqlite3';
import type { AutoApproveAuditEntry, AutoApproveRule, BotToolPermissions, ToolPermissionLevel } from '@rokbot/protocol';
import {
  isValidMachinePermissionKey,
  resolveLocalToolPermission,
  sanitizeLocalToolPermissionMap,
  type HostDatabase,
} from '../../storage/db.js';
import { HttpError } from '../../util/http.js';
import { uuid } from '../../util/ids.js';
import { HOST_ONLY_CONNECTOR_IDS, isHostOnlyConnectorMeta, isHostOnlyConnectorRow, safeJson } from './records.js';
import {
  BOX_BROWSER_TOOLS,
  BOX_DISABLED_TOOLS,
  BOX_GUI_TOOLS,
  BOX_MUTATING_TOOLS,
  BOX_POLICY_EXTRA_TOOLS,
  BOX_READ_ONLY_TOOLS,
  BOX_VNC_TOOLS,
} from '../../kernel/tools/policy.js';
import { isAnyComputerControlToolName } from '../../kernel/computer-tools.js';

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const PERMISSION_RANK: Record<ToolPermissionLevel, number> = {
  deny: 0,
  ask: 1,
  allow: 2,
};
const PRIVILEGED_CONNECTOR_IDS = new Set(['box', 'computer', 'cua-driver']);
const PRIVILEGED_KERNEL_TOOL_PREFIXES = ['box_', 'acp_', 'cua_', 'computer_', 'oasis_', 'plg_cua_driver_'];
const PRIVILEGED_KERNEL_TOOLS_LOWER = new Set(
  [
    'await_shell',
    'edit_files_batch',
    'local_exec',
    'send_file',
    'computer_driver',
    'diagnoseusage',
    'diagnoselatencyandcache',
    'diagnosesystemhealth',
    ...BOX_MUTATING_TOOLS,
    ...BOX_READ_ONLY_TOOLS,
    ...BOX_POLICY_EXTRA_TOOLS,
    ...BOX_DISABLED_TOOLS,
    ...BOX_GUI_TOOLS,
    ...BOX_VNC_TOOLS,
    ...BOX_BROWSER_TOOLS,
  ].map((t) => t.toLowerCase()),
);

const isPlainObj = (val: unknown): val is Record<string, unknown> =>
  Boolean(val) && typeof val === 'object' && !Array.isArray(val);

const isValidLevel = (v: unknown): v is ToolPermissionLevel =>
  v === 'allow' || v === 'ask' || v === 'deny';

function stripConnPrefixLower(raw: string): string {
  const lower = raw.trim().toLowerCase();
  return lower.startsWith('conn_') ? lower.slice(5) : lower;
}

export function isPrivilegedConnectorIdForMember(db: HostDatabase, rawConnectorId: string): boolean {
  const trimmed = rawConnectorId.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  const bare = stripConnPrefixLower(trimmed);
  if (PRIVILEGED_CONNECTOR_IDS.has(bare)) return true;
  if (isHostOnlyConnectorMeta({ id: bare }) || isHostOnlyConnectorMeta({ id: trimmed })) return true;

  const cache = getPermissionsCache(db.db);
  syncCacheDataVersion(db.db, cache);
  if (cache.connTriggersActive) {
    const cached = cache.privilegedConnectors.get(lower);
    if (cached !== undefined) return cached;
  }

  const candidates = bare === lower ? [trimmed] : [trimmed, trimmed.slice(5)];
  let privileged = false;
  for (const cid of candidates) {
    let row = db.db
      .prepare('SELECT id, catalog_id, kind, category, owner_user_id, shared_with_members FROM connectors WHERE id = ? LIMIT 1')
      .get(cid) as Record<string, unknown> | undefined;
    if (!row) {
      row = db.db
        .prepare('SELECT id, catalog_id, kind, category, owner_user_id, shared_with_members FROM connectors WHERE lower(id) = lower(?) LIMIT 1')
        .get(cid) as Record<string, unknown> | undefined;
    }
    if (row) {
      if (isHostOnlyConnectorRow(row) || (row.owner_user_id == null && !row.shared_with_members)) {
        privileged = true;
        break;
      }
    }
  }
  if (cache.connTriggersActive && !db.db.inTransaction) {
    if (cache.privilegedConnectors.size >= 1024) {
      cache.privilegedConnectors.clear();
    }
    cache.privilegedConnectors.set(lower, privileged);
  }
  return privileged;
}

export function isPrivilegedKernelToolName(rawToolName: string): boolean {
  const trimmed = rawToolName.trim();
  if (!trimmed) return false;
  const colonAsDunder = trimmed.includes(':') ? trimmed.replace(/:/g, '__') : trimmed;
  const candidates = colonAsDunder === trimmed ? [trimmed] : [trimmed, colonAsDunder];

  for (const candidate of candidates) {
    const lower = candidate.toLowerCase();
    if (
      PRIVILEGED_KERNEL_TOOLS_LOWER.has(lower) ||
      isAnyComputerControlToolName(candidate) ||
      isAnyComputerControlToolName(lower) ||
      PRIVILEGED_KERNEL_TOOL_PREFIXES.some((prefix) => lower.startsWith(prefix))
    ) {
      return true;
    }
    const sepIdx = candidate.indexOf('__');
    if (sepIdx > 0) {
      const prefix = stripConnPrefixLower(candidate.slice(0, sepIdx));
      if (PRIVILEGED_CONNECTOR_IDS.has(prefix) || HOST_ONLY_CONNECTOR_IDS.has(prefix)) {
        return true;
      }
      const tail = candidate.slice(sepIdx + 2);
      const tailLower = tail.toLowerCase();
      if (
        PRIVILEGED_KERNEL_TOOLS_LOWER.has(tailLower) ||
        isAnyComputerControlToolName(tail) ||
        isAnyComputerControlToolName(tailLower) ||
        PRIVILEGED_KERNEL_TOOL_PREFIXES.some((prefix) => tailLower.startsWith(prefix))
      ) {
        return true;
      }
    }
  }
  return false;
}

function isPrivilegedToolForMember(db: HostDatabase, rawToolName: string): boolean {
  if (isPrivilegedKernelToolName(rawToolName)) return true;
  const trimmed = rawToolName.trim();
  if (!trimmed) return false;
  const colonAsDunder = trimmed.includes(':') ? trimmed.replace(/:/g, '__') : trimmed;
  const candidates = colonAsDunder === trimmed ? [trimmed] : [trimmed, colonAsDunder];
  for (const candidate of candidates) {
    const sepIdx = candidate.indexOf('__');
    if (sepIdx > 0) {
      const prefix = candidate.slice(0, sepIdx).trim();
      if (prefix && !DANGEROUS_KEYS.has(prefix) && isPrivilegedConnectorIdForMember(db, prefix)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Fail-closed authorization guard for non-admin callers mutating per-bot tool permissions.
 * Members may tighten permissions ('ask'/'deny'/'inherit') or toggle safe non-privileged MCP
 * connectors/tools, but may never grant 'allow' to defaultLevel, restricted/host-only
 * connectors, or local/box/shell/CUA/ACP kernel tools.
 */
export function assertCallerCanSetBotToolPermissions(
  db: HostDatabase,
  role: 'admin' | 'member',
  patch: BotToolPermissionsPatch,
): void {
  if (role === 'admin') return;
  if (!isPlainObj(patch)) {
    throw new HttpError(400, 'tool permissions patch must be a plain object');
  }
  if (patch.tools !== undefined && !isPlainObj(patch.tools)) {
    throw new HttpError(400, 'tools must be a plain object');
  }
  if (patch.connectors !== undefined && !isPlainObj(patch.connectors)) {
    throw new HttpError(400, 'connectors must be a plain object');
  }

  if (patch.defaultLevel === 'allow') {
    throw new HttpError(403, 'Admin permission required to set bot default tool permission to allow');
  }

  if (patch.connectors) {
    for (const [rawKey, rawVal] of Object.entries(patch.connectors)) {
      if (DANGEROUS_KEYS.has(rawKey)) continue;
      const key = rawKey.trim();
      if (!key || DANGEROUS_KEYS.has(key)) continue;
      if (rawVal === 'allow' && isPrivilegedConnectorIdForMember(db, key)) {
        throw new HttpError(403, `Admin permission required to allow restricted connector "${key}"`);
      }
    }
  }

  if (patch.tools) {
    for (const [rawKey, rawVal] of Object.entries(patch.tools)) {
      if (DANGEROUS_KEYS.has(rawKey)) continue;
      const key = rawKey.trim();
      if (!key || DANGEROUS_KEYS.has(key)) continue;
      if (rawVal === 'allow' && isPrivilegedToolForMember(db, key)) {
        throw new HttpError(403, `Admin permission required to allow privileged tool "${key}"`);
      }
    }
  }

  if (patch.permission === 'allow') {
    const rawToolName = typeof patch.toolName === 'string' ? patch.toolName.trim() : '';
    const cid =
      typeof patch.connectorId === 'string' && patch.connectorId.trim()
        ? patch.connectorId.trim()
        : typeof patch.serverId === 'string' && patch.serverId.trim()
          ? patch.serverId.trim()
          : '';
    if (cid && !DANGEROUS_KEYS.has(cid) && isPrivilegedConnectorIdForMember(db, cid)) {
      throw new HttpError(403, `Admin permission required to allow restricted connector "${cid}"`);
    }
    if (rawToolName) {
      const normalizedTool = rawToolName.includes(':') ? rawToolName.replace(/:/g, '__') : rawToolName;
      if (!DANGEROUS_KEYS.has(normalizedTool) && isPrivilegedToolForMember(db, normalizedTool)) {
        throw new HttpError(403, `Admin permission required to allow privileged tool "${rawToolName}"`);
      }
    }
  }
}

export type BotToolPermissionsPatch = {
  defaultLevel?: ToolPermissionLevel;
  tools?: Record<string, ToolPermissionLevel | '' | 'inherit' | null>;
  connectors?: Record<string, ToolPermissionLevel | '' | 'inherit' | null>;
  toolName?: string;
  serverId?: string;
  connectorId?: string;
  permission?: ToolPermissionLevel | '' | 'inherit' | null;
};

export type CreateAutoApproveRuleInput = {
  name: string;
  enabled?: boolean;
  action: 'allow' | 'block' | 'ask';
  instruction: string;
  agentIds?: string[];
  toolNames?: string[];
  priority?: number;
  ownerUserId?: string | null;
};

export type AutoApproveRulePatch = Partial<Omit<CreateAutoApproveRuleInput, 'ownerUserId'>>;

export type ToolPermissionRequest = {
  agentId: string;
  userId: string;
  toolName: string;
  toolAliases?: string[];
  connectorId?: string;
  computerId?: string;
  args?: Record<string, unknown>;
  requestId?: string;
};

type StoredAutoApproveRule = AutoApproveRule & { ownerUserId: string | null };

interface PermissionsCache {
  triggersAttempted: boolean;
  rulesTriggersActive: boolean;
  botTriggersActive: boolean;
  connTriggersActive: boolean;
  dataVersion: number;
  rules: StoredAutoApproveRule[] | null;
  botPermissions: Map<string, { exists: boolean; permissions: BotToolPermissions }>;
  privilegedConnectors: Map<string, boolean>;
}

const permissionsCaches = new WeakMap<Database.Database, PermissionsCache>();

function getDbDataVersion(db: Database.Database | undefined | null): number {
  if (!db) return 0;
  try {
    if (typeof db.pragma === 'function') {
      const v = db.pragma('data_version', { simple: true });
      return typeof v === 'number' ? v : Number(v ?? 0);
    }
    const row = db.prepare('PRAGMA data_version').get() as { data_version?: number } | undefined;
    return Number(row?.data_version ?? 0);
  } catch {
    return 0;
  }
}

function syncCacheDataVersion(db: Database.Database, cache: PermissionsCache): void {
  const ver = getDbDataVersion(db);
  if (ver !== cache.dataVersion) {
    cache.dataVersion = ver;
    cache.rules = null;
    cache.botPermissions.clear();
    cache.privilegedConnectors.clear();
  }
}

function getPermissionsCache(db: Database.Database): PermissionsCache {
  let cache = permissionsCaches.get(db);
  if (!cache) {
    cache = {
      triggersAttempted: false,
      rulesTriggersActive: false,
      botTriggersActive: false,
      connTriggersActive: false,
      dataVersion: getDbDataVersion(db),
      rules: null,
      botPermissions: new Map(),
      privilegedConnectors: new Map(),
    };
    permissionsCaches.set(db, cache);
  }
  if (!cache.triggersAttempted) {
    cache.triggersAttempted = true;
    const sqlite = db as Partial<Pick<Database.Database, 'function' | 'exec'>>;
    if (typeof sqlite.function === 'function' && typeof sqlite.exec === 'function') {
      try {
        sqlite.function('__rokbot_perm_rules_inv', () => {
          cache!.rules = null;
          return 0;
        });
        sqlite.exec(`
          CREATE TEMP TRIGGER IF NOT EXISTS __rokbot_perm_rules_ins AFTER INSERT ON auto_approve_rules
          BEGIN SELECT __rokbot_perm_rules_inv(); END;
          CREATE TEMP TRIGGER IF NOT EXISTS __rokbot_perm_rules_upd AFTER UPDATE ON auto_approve_rules
          BEGIN SELECT __rokbot_perm_rules_inv(); END;
          CREATE TEMP TRIGGER IF NOT EXISTS __rokbot_perm_rules_del AFTER DELETE ON auto_approve_rules
          BEGIN SELECT __rokbot_perm_rules_inv(); END;
        `);
        cache.rulesTriggersActive = true;
      } catch {
        cache.rulesTriggersActive = false;
      }
      try {
        sqlite.function('__rokbot_perm_bot_inv', () => {
          cache!.botPermissions.clear();
          return 0;
        });
        sqlite.exec(`
          CREATE TEMP TRIGGER IF NOT EXISTS __rokbot_perm_bot_ins AFTER INSERT ON bot_tool_permissions
          BEGIN SELECT __rokbot_perm_bot_inv(); END;
          CREATE TEMP TRIGGER IF NOT EXISTS __rokbot_perm_bot_upd AFTER UPDATE ON bot_tool_permissions
          BEGIN SELECT __rokbot_perm_bot_inv(); END;
          CREATE TEMP TRIGGER IF NOT EXISTS __rokbot_perm_bot_del AFTER DELETE ON bot_tool_permissions
          BEGIN SELECT __rokbot_perm_bot_inv(); END;
        `);
        cache.botTriggersActive = true;
      } catch {
        cache.botTriggersActive = false;
      }
      try {
        sqlite.function('__rokbot_perm_conn_inv', () => {
          cache!.privilegedConnectors.clear();
          return 0;
        });
        sqlite.exec(`
          CREATE TEMP TRIGGER IF NOT EXISTS __rokbot_perm_conn_ins AFTER INSERT ON connectors
          BEGIN SELECT __rokbot_perm_conn_inv(); END;
          CREATE TEMP TRIGGER IF NOT EXISTS __rokbot_perm_conn_upd AFTER UPDATE ON connectors
          BEGIN SELECT __rokbot_perm_conn_inv(); END;
          CREATE TEMP TRIGGER IF NOT EXISTS __rokbot_perm_conn_del AFTER DELETE ON connectors
          BEGIN SELECT __rokbot_perm_conn_inv(); END;
        `);
        cache.connTriggersActive = true;
      } catch {
        cache.connTriggersActive = false;
      }
    }
  }
  return cache;
}

/** Per-bot permissions, scoped auto-approve policy and the resulting audit trail. */
export class ConnectorPermissions {
  constructor(private readonly db: HostDatabase) {}

  private readBotToolPermissionsRow(agentId: string): { exists: boolean; permissions: BotToolPermissions } {
    const cache = getPermissionsCache(this.db.db);
    syncCacheDataVersion(this.db.db, cache);
    if (cache.botTriggersActive) {
      const cached = cache.botPermissions.get(agentId);
      if (cached) return cached;
    }

    const r = this.db.db
      .prepare('SELECT * FROM bot_tool_permissions WHERE agent_id = ?')
      .get(agentId) as Record<string, unknown> | undefined;
    const entry: { exists: boolean; permissions: BotToolPermissions } = !r
      ? {
          exists: false,
          permissions: {
            agentId,
            defaultLevel: 'ask',
            tools: {},
            connectors: {},
          },
        }
      : {
          exists: true,
          permissions: {
            agentId,
            defaultLevel: (String(r.default_level || 'ask') as ToolPermissionLevel),
            tools: safeJson<Record<string, ToolPermissionLevel>>(r.tools_json, {}),
            connectors: safeJson<Record<string, ToolPermissionLevel>>(r.connectors_json, {}),
            updatedAtMs: Number(r.updated_at_ms),
          },
        };

    if (cache.botTriggersActive && !this.db.db.inTransaction) {
      if (cache.botPermissions.size >= 1024) {
        cache.botPermissions.clear();
      }
      cache.botPermissions.set(agentId, entry);
    }
    return entry;
  }

  getBotToolPermissions(agentId: string): BotToolPermissions {
    const { permissions } = this.readBotToolPermissionsRow(agentId);
    return {
      ...permissions,
      tools: { ...permissions.tools },
      connectors: { ...permissions.connectors },
    };
  }

  setBotToolPermissions(agentId: string, patch: BotToolPermissionsPatch): BotToolPermissions {
    const cur = this.getBotToolPermissions(agentId);
    const nextDefault = patch.defaultLevel ?? cur.defaultLevel;
    if (!isValidLevel(nextDefault)) {
      throw new HttpError(400, `invalid defaultLevel: ${String(nextDefault)}`);
    }
    if (patch.tools !== undefined && !isPlainObj(patch.tools)) {
      throw new HttpError(400, 'tools must be a plain object');
    }
    if (patch.connectors !== undefined && !isPlainObj(patch.connectors)) {
      throw new HttpError(400, 'connectors must be a plain object');
    }

    const nextTools: Record<string, ToolPermissionLevel> = {};
    for (const [k, v] of Object.entries(cur.tools)) {
      if (!DANGEROUS_KEYS.has(k) && isValidLevel(v)) nextTools[k] = v;
    }
    const nextConnectors: Record<string, ToolPermissionLevel> = {};
    for (const [k, v] of Object.entries(cur.connectors)) {
      if (!DANGEROUS_KEYS.has(k) && isValidLevel(v)) nextConnectors[k] = v;
    }

    const applyMapPatch = (
      target: Record<string, ToolPermissionLevel>,
      incoming: Record<string, unknown>,
      label: string,
    ) => {
      for (const [rawKey, rawVal] of Object.entries(incoming)) {
        if (DANGEROUS_KEYS.has(rawKey)) continue;
        const key = rawKey.trim();
        if (!key || DANGEROUS_KEYS.has(key)) continue;
        if (rawVal === null || rawVal === '' || rawVal === 'inherit') {
          delete target[key];
        } else if (isValidLevel(rawVal)) {
          target[key] = rawVal;
        } else {
          throw new HttpError(400, `invalid ${label} permission level for ${key}: ${String(rawVal)}`);
        }
      }
    };

    if (patch.tools) applyMapPatch(nextTools, patch.tools, 'tools');
    if (patch.connectors) applyMapPatch(nextConnectors, patch.connectors, 'connectors');

    if (patch.permission !== undefined) {
      const perm = patch.permission;
      if (perm !== null && perm !== '' && perm !== 'inherit' && !isValidLevel(perm)) {
        throw new HttpError(400, `invalid permission level: ${String(perm)}`);
      }
      const rawToolName = typeof patch.toolName === 'string' ? patch.toolName.trim() : '';
      const cid =
        typeof patch.connectorId === 'string' && patch.connectorId.trim()
          ? patch.connectorId.trim()
          : typeof patch.serverId === 'string' && patch.serverId.trim()
            ? patch.serverId.trim()
            : '';
      if (rawToolName) {
        const normalizedTool = rawToolName.includes(':') ? rawToolName.replace(/:/g, '__') : rawToolName;
        if (!DANGEROUS_KEYS.has(normalizedTool)) {
          if (perm === null || perm === '' || perm === 'inherit') {
            delete nextTools[normalizedTool];
          } else {
            nextTools[normalizedTool] = perm;
          }
        }
      } else if (cid && !DANGEROUS_KEYS.has(cid)) {
        if (perm === null || perm === '' || perm === 'inherit') {
          delete nextConnectors[cid];
        } else {
          nextConnectors[cid] = perm;
        }
      }
    }

    const now = Date.now();
    this.db.db
      .prepare(
        `INSERT INTO bot_tool_permissions (agent_id, default_level, tools_json, connectors_json, updated_at_ms)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(agent_id) DO UPDATE SET
           default_level = excluded.default_level,
           tools_json = excluded.tools_json,
           connectors_json = excluded.connectors_json,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(agentId, nextDefault, JSON.stringify(nextTools), JSON.stringify(nextConnectors), now);
    getPermissionsCache(this.db.db).botPermissions.delete(agentId);
    return this.getBotToolPermissions(agentId);
  }

  private readAllAutoApproveRules(): StoredAutoApproveRule[] {
    const cache = getPermissionsCache(this.db.db);
    syncCacheDataVersion(this.db.db, cache);
    if (cache.rulesTriggersActive && cache.rules) {
      return cache.rules;
    }
    const rows = this.db.db
      .prepare('SELECT * FROM auto_approve_rules ORDER BY priority DESC, created_at_ms ASC')
      .all() as Record<string, unknown>[];
    const mapped: StoredAutoApproveRule[] = rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      enabled: Boolean(r.enabled),
      action: String(r.action) as AutoApproveRule['action'],
      instruction: String(r.instruction),
      agentIds: r.agent_ids_json ? safeJson<string[]>(r.agent_ids_json, []) : undefined,
      toolNames: r.tool_names_json ? safeJson<string[]>(r.tool_names_json, []) : undefined,
      priority: Number(r.priority ?? 0),
      createdAtMs: Number(r.created_at_ms),
      updatedAtMs: Number(r.updated_at_ms),
      ownerUserId: r.owner_user_id ? String(r.owner_user_id) : null,
    }));
    if (cache.rulesTriggersActive && !this.db.db.inTransaction) {
      cache.rules = mapped;
    }
    return mapped;
  }

  private filterScopedAutoApproveRules(
    all: readonly StoredAutoApproveRule[],
    opts?: { userId?: string; role?: 'admin' | 'member'; includeAll?: boolean },
  ): StoredAutoApproveRule[] {
    if (opts?.includeAll || !opts?.userId) {
      return [...all];
    }
    if (opts.role === 'admin') {
      return all.filter((r) => r.ownerUserId === null || r.ownerUserId === opts.userId);
    }
    return all.filter((r) => r.ownerUserId === opts.userId || (r.ownerUserId === null && r.action === 'block'));
  }

  listAutoApproveRules(opts?: { userId?: string; role?: 'admin' | 'member'; includeAll?: boolean }): (AutoApproveRule & { ownerUserId?: string | null })[] {
    const filtered = this.filterScopedAutoApproveRules(this.readAllAutoApproveRules(), opts);
    return structuredClone(filtered);
  }

  createAutoApproveRule(input: CreateAutoApproveRuleInput): AutoApproveRule {
    const id = `rule-${uuid().slice(0, 10)}`;
    const now = Date.now();
    this.db.db
      .prepare(
        `INSERT INTO auto_approve_rules (
           id, name, enabled, action, instruction, agent_ids_json, tool_names_json, priority, owner_user_id, created_at_ms, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.name.trim() || 'Rule',
        input.enabled !== false ? 1 : 0,
        input.action,
        input.instruction,
        input.agentIds ? JSON.stringify(input.agentIds) : null,
        input.toolNames ? JSON.stringify(input.toolNames) : null,
        input.priority ?? 0,
        input.ownerUserId ?? null,
        now,
        now,
      );
    getPermissionsCache(this.db.db).rules = null;
    return structuredClone(this.readAllAutoApproveRules().find((r) => r.id === id)!);
  }

  updateAutoApproveRule(id: string, patch: AutoApproveRulePatch): AutoApproveRule {
    const cur = this.readAllAutoApproveRules().find((r) => r.id === id);
    if (!cur) throw new HttpError(404, `rule not found: ${id}`);
    const now = Date.now();
    this.db.db
      .prepare(
        `UPDATE auto_approve_rules
         SET name = ?, enabled = ?, action = ?, instruction = ?, agent_ids_json = ?, tool_names_json = ?, priority = ?, updated_at_ms = ?
         WHERE id = ?`,
      )
      .run(
        patch.name ?? cur.name,
        patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : cur.enabled ? 1 : 0,
        patch.action ?? cur.action,
        patch.instruction ?? cur.instruction,
        (patch.agentIds ?? cur.agentIds) ? JSON.stringify(patch.agentIds ?? cur.agentIds) : null,
        (patch.toolNames ?? cur.toolNames) ? JSON.stringify(patch.toolNames ?? cur.toolNames) : null,
        patch.priority ?? cur.priority,
        now,
        id,
      );
    getPermissionsCache(this.db.db).rules = null;
    return structuredClone(this.readAllAutoApproveRules().find((r) => r.id === id)!);
  }

  deleteAutoApproveRule(id: string): boolean {
    const res = this.db.db.prepare('DELETE FROM auto_approve_rules WHERE id = ?').run(id);
    if (res.changes > 0) {
      getPermissionsCache(this.db.db).rules = null;
    }
    return res.changes > 0;
  }

  listAutoApproveAudit(agentId?: string, limit = 100): AutoApproveAuditEntry[] {
    const capped = Math.max(1, Math.min(500, limit));
    const rows = agentId
      ? (this.db.db
          .prepare('SELECT * FROM auto_approve_audit WHERE agent_id = ? ORDER BY decided_at_ms DESC LIMIT ?')
          .all(agentId, capped) as Record<string, unknown>[])
      : (this.db.db
          .prepare('SELECT * FROM auto_approve_audit ORDER BY decided_at_ms DESC LIMIT ?')
          .all(capped) as Record<string, unknown>[]);
    return rows.map((r) => ({
      id: String(r.id),
      agentId: String(r.agent_id),
      requestId: r.request_id ? String(r.request_id) : undefined,
      ruleId: r.rule_id ? String(r.rule_id) : null,
      toolName: String(r.tool_name),
      command: r.command ? String(r.command) : undefined,
      decision: String(r.decision) as AutoApproveAuditEntry['decision'],
      reason: r.reason ? String(r.reason) : undefined,
      decidedAtMs: Number(r.decided_at_ms),
    }));
  }

  recordAudit(entry: Omit<AutoApproveAuditEntry, 'id' | 'decidedAtMs'> & { decidedAtMs?: number }): void {
    this.db.db
      .prepare(
        `INSERT INTO auto_approve_audit (id, agent_id, request_id, rule_id, tool_name, command, decision, reason, decided_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        uuid(),
        entry.agentId,
        entry.requestId ?? null,
        entry.ruleId ?? null,
        entry.toolName,
        entry.command ?? null,
        entry.decision,
        entry.reason ?? null,
        entry.decidedAtMs ?? Date.now(),
      );
  }

  resolveToolPermission(params: ToolPermissionRequest): { decision: ToolPermissionLevel; ruleId: string | null; reason: string } {
    const { agentId, userId, toolName, toolAliases, connectorId, computerId, args, requestId } = params;
    const cmdText = args ? JSON.stringify(args) : '';
    const { exists: hasBotRow, permissions: botPerms } = this.readBotToolPermissionsRow(agentId);
    const rawTool = toolName.includes('__') ? toolName.split('__').slice(1).join('__') : toolName;
    const candidateToolNames = [...new Set([toolName, rawTool, ...(toolAliases ?? [])].filter(Boolean))];
    const searchHaystack = `${candidateToolNames.join(' ')} ${connectorId ?? ''} ${cmdText}`.toLowerCase();
    const userRow = this.db.getUserById(userId);
    const userRole: 'admin' | 'member' = userRow?.role === 'admin' ? 'admin' : 'member';
    const settings = this.db.getHostSettings(userId);

    const isPrivilegedLocalScope =
      isPrivilegedKernelToolName(toolName) ||
      (toolAliases ? toolAliases.some((a) => isPrivilegedKernelToolName(a)) : false) ||
      (connectorId ? isPrivilegedConnectorIdForMember(this.db, connectorId) : false);

    let isNonAdminSubject = userRole !== 'admin';
    if (!isNonAdminSubject && isPrivilegedLocalScope) {
      const ownerId = this.db.getAgentRecord(agentId)?.ownerUserId;
      if (ownerId && ownerId !== userId) {
        isNonAdminSubject = this.db.getUserById(ownerId)?.role !== 'admin';
      }
    }

    const effectiveLocalPerm = resolveLocalToolPermission(settings, computerId);
    const localCeiling: ToolPermissionLevel =
      effectiveLocalPerm === 'always' ? 'allow' : effectiveLocalPerm === 'never' ? 'deny' : 'ask';
    const finalize = (
      decision: ToolPermissionLevel,
      ruleId: string | null,
      reason: string,
    ): { decision: ToolPermissionLevel; ruleId: string | null; reason: string } => {
      if (isNonAdminSubject && isPrivilegedLocalScope && PERMISSION_RANK[decision] > PERMISSION_RANK[localCeiling]) {
        const clampedReason = `${reason}; clamped by host localToolPermission (${effectiveLocalPerm})`;
        this.recordAudit({ agentId, requestId, toolName, command: cmdText, decision: localCeiling, reason: clampedReason });
        return { decision: localCeiling, ruleId, reason: clampedReason };
      }
      this.recordAudit({ agentId, requestId, toolName, command: cmdText, decision, reason });
      return { decision, ruleId, reason };
    };

    const rules = this.filterScopedAutoApproveRules(this.readAllAutoApproveRules(), {
      userId,
      role: userRole,
    }).filter((r) => r.enabled);
    const ruleMatches = (rule: AutoApproveRule) => {
      if (rule.agentIds && rule.agentIds.length > 0 && !rule.agentIds.includes(agentId)) return false;
      if (
        rule.toolNames &&
        rule.toolNames.length > 0 &&
        !rule.toolNames.some((name) => candidateToolNames.includes(name))
      ) {
        return false;
      }
      const instr = rule.instruction.trim().toLowerCase();
      return instr === '*' || instr === 'all' || searchHaystack.includes(instr);
    };

    // 1. Host-global admin BLOCK rules ALWAYS take highest precedence (cannot be overridden by member bot perms)
    for (const rule of rules) {
      if (rule.ownerUserId == null && rule.action === 'block' && ruleMatches(rule)) {
        return finalize('deny', rule.id, `Blocked by host policy rule "${rule.name}"`);
      }
    }
    const globalAuto = settings.autoReviewInstructions;
    if (globalAuto?.isEnabled && Array.isArray(globalAuto.blockInstructions)) {
      if (globalAuto.blockInstructions.some((b) => typeof b === 'string' && b.trim() && searchHaystack.includes(b.toLowerCase()))) {
        return finalize('deny', null, 'Blocked by host global autoReviewInstructions');
      }
    }

    // 2. Explicit per-bot tool override (supports exposed/sanitized, connector-qualified, conn_-prefixed, and raw names)
    let explicitTool =
      (connectorId ? botPerms.tools[`${connectorId}__${rawTool}`] : undefined) ??
      (connectorId ? botPerms.tools[`conn_${connectorId}__${rawTool}`] : undefined) ??
      botPerms.tools[toolName] ??
      botPerms.tools[rawTool];
    if (!explicitTool && toolAliases) {
      for (const alias of toolAliases) {
        if (alias && botPerms.tools[alias] !== undefined) {
          explicitTool = botPerms.tools[alias];
          break;
        }
      }
    }
    if (explicitTool) {
      return finalize(explicitTool, null, `Bot tool override (${explicitTool})`);
    }

    // 3. Explicit per-bot connector override (supports native 'computer' with legacy 'cua-driver' fallback)
    if (connectorId) {
      const dec =
        botPerms.connectors[connectorId] ??
        (connectorId === 'computer' ? botPerms.connectors['cua-driver'] : undefined) ??
        (connectorId === 'cua-driver' ? botPerms.connectors['computer'] : undefined);
      if (dec) {
        return finalize(dec, null, `Bot connector override (${connectorId}: ${dec})`);
      }
    }

    // 4. Scoped auto-approve rules (user-owned rules, plus global allow/ask rules for admin only)
    for (const rule of rules) {
      if (ruleMatches(rule)) {
        const mapped: ToolPermissionLevel = rule.action === 'block' ? 'deny' : rule.action;
        return finalize(mapped, rule.id, `Matched auto-approve rule "${rule.name}"`);
      }
    }

    // Legacy user host_settings autoReviewInstructions support
    const auto = settings.autoReviewInstructions;
    if (auto?.isEnabled) {
      const blockList = Array.isArray(auto.blockInstructions) ? auto.blockInstructions : [];
      const allowList = Array.isArray(auto.allowInstructions) ? auto.allowInstructions : [];
      if (blockList.some((b) => searchHaystack.includes(b.toLowerCase()))) {
        return finalize('deny', null, 'Blocked by autoReviewInstructions');
      }
      if (allowList.some((a) => searchHaystack.includes(a.toLowerCase()))) {
        return finalize('allow', null, 'Allowed by autoReviewInstructions');
      }
    }

    // 5. Explicit per-computer permission, else Bot defaultLevel or host default
    const cleanComputerId = typeof computerId === 'string' ? computerId.trim() : '';
    const byMachine = sanitizeLocalToolPermissionMap(settings.localToolPermissionByMachineId);
    const explicitMachinePerm =
      isValidMachinePermissionKey(cleanComputerId) &&
      Object.prototype.hasOwnProperty.call(byMachine, cleanComputerId)
        ? byMachine[cleanComputerId]
        : undefined;
    if (explicitMachinePerm) {
      const mapped: ToolPermissionLevel =
        explicitMachinePerm === 'always' ? 'allow' : explicitMachinePerm === 'never' ? 'deny' : 'ask';
      return finalize(mapped, null, `Per-computer permission (${cleanComputerId}: ${mapped})`);
    }

    const fallback: ToolPermissionLevel = hasBotRow
      ? botPerms.defaultLevel
      : effectiveLocalPerm === 'always'
        ? 'allow'
        : effectiveLocalPerm === 'never'
          ? 'deny'
          : 'ask';

    return finalize(fallback, null, hasBotRow ? `Bot default permission (${fallback})` : `Host default permission (${fallback})`);
  }
}

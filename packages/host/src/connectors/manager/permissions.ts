import type { AutoApproveAuditEntry, AutoApproveRule, BotToolPermissions, ToolPermissionLevel } from '@rokbot/protocol';
import {
  isValidMachinePermissionKey,
  resolveLocalToolPermission,
  sanitizeLocalToolPermissionMap,
  type HostDatabase,
} from '../../storage/db.js';
import { HttpError } from '../../util/http.js';
import { uuid } from '../../util/ids.js';
import { safeJson } from './records.js';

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

/** Per-bot permissions, scoped auto-approve policy and the resulting audit trail. */
export class ConnectorPermissions {
  constructor(private readonly db: HostDatabase) {}

  getBotToolPermissions(agentId: string): BotToolPermissions {
    const r = this.db.db
      .prepare('SELECT * FROM bot_tool_permissions WHERE agent_id = ?')
      .get(agentId) as Record<string, unknown> | undefined;
    if (!r) {
      return {
        agentId,
        defaultLevel: 'ask',
        tools: {},
        connectors: {},
      };
    }
    return {
      agentId,
      defaultLevel: (String(r.default_level || 'ask') as ToolPermissionLevel),
      tools: safeJson<Record<string, ToolPermissionLevel>>(r.tools_json, {}),
      connectors: safeJson<Record<string, ToolPermissionLevel>>(r.connectors_json, {}),
      updatedAtMs: Number(r.updated_at_ms),
    };
  }

  setBotToolPermissions(agentId: string, patch: BotToolPermissionsPatch): BotToolPermissions {
    const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
    const isPlainObj = (val: unknown): val is Record<string, unknown> =>
      Boolean(val) && typeof val === 'object' && !Array.isArray(val);
    const isValidLevel = (v: unknown): v is ToolPermissionLevel =>
      v === 'allow' || v === 'ask' || v === 'deny';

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
    return this.getBotToolPermissions(agentId);
  }

  listAutoApproveRules(opts?: { userId?: string; role?: 'admin' | 'member'; includeAll?: boolean }): (AutoApproveRule & { ownerUserId?: string | null })[] {
    let rows: Record<string, unknown>[];
    if (opts?.includeAll || !opts?.userId) {
      rows = this.db.db
        .prepare('SELECT * FROM auto_approve_rules ORDER BY priority DESC, created_at_ms ASC')
        .all() as Record<string, unknown>[];
    } else if (opts.role === 'admin') {
      rows = this.db.db
        .prepare(
          'SELECT * FROM auto_approve_rules WHERE owner_user_id IS NULL OR owner_user_id = ? ORDER BY priority DESC, created_at_ms ASC',
        )
        .all(opts.userId) as Record<string, unknown>[];
    } else {
      rows = this.db.db
        .prepare(
          "SELECT * FROM auto_approve_rules WHERE owner_user_id = ? OR (owner_user_id IS NULL AND action = 'block') ORDER BY priority DESC, created_at_ms ASC",
        )
        .all(opts.userId) as Record<string, unknown>[];
    }
    return rows.map((r) => ({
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
    return this.listAutoApproveRules({ includeAll: true }).find((r) => r.id === id)!;
  }

  updateAutoApproveRule(id: string, patch: AutoApproveRulePatch): AutoApproveRule {
    const cur = this.listAutoApproveRules().find((r) => r.id === id);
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
    return this.listAutoApproveRules().find((r) => r.id === id)!;
  }

  deleteAutoApproveRule(id: string): boolean {
    const res = this.db.db.prepare('DELETE FROM auto_approve_rules WHERE id = ?').run(id);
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
    const botPerms = this.getBotToolPermissions(agentId);
    const rawTool = toolName.includes('__') ? toolName.split('__').slice(1).join('__') : toolName;
    const candidateToolNames = [...new Set([toolName, rawTool, ...(toolAliases ?? [])].filter(Boolean))];
    const searchHaystack = `${candidateToolNames.join(' ')} ${connectorId ?? ''} ${cmdText}`.toLowerCase();
    const userRow = this.db.getUserById(userId);
    const userRole: 'admin' | 'member' = userRow?.role === 'admin' ? 'admin' : 'member';
    const settings = this.db.getHostSettings(userId);
    const rules = this.listAutoApproveRules({ userId, role: userRole }).filter((r) => r.enabled);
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
        const reason = `Blocked by host policy rule "${rule.name}"`;
        this.recordAudit({ agentId, requestId, ruleId: rule.id, toolName, command: cmdText, decision: 'deny', reason });
        return { decision: 'deny', ruleId: rule.id, reason };
      }
    }
    const globalSettings = this.db.getJsonScope<{ autoReviewInstructions?: { isEnabled?: boolean; blockInstructions?: string[] } }>('global', {});
    const globalAuto = globalSettings?.autoReviewInstructions;
    if (globalAuto?.isEnabled && Array.isArray(globalAuto.blockInstructions)) {
      if (globalAuto.blockInstructions.some((b) => typeof b === 'string' && b.trim() && searchHaystack.includes(b.toLowerCase()))) {
        const reason = 'Blocked by host global autoReviewInstructions';
        this.recordAudit({ agentId, requestId, toolName, command: cmdText, decision: 'deny', reason });
        return { decision: 'deny', ruleId: null, reason };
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
      const reason = `Bot tool override (${explicitTool})`;
      this.recordAudit({ agentId, requestId, toolName, command: cmdText, decision: explicitTool, reason });
      return { decision: explicitTool, ruleId: null, reason };
    }

    // 3. Explicit per-bot connector override (supports native 'computer' with legacy 'cua-driver' fallback)
    if (connectorId) {
      const dec =
        botPerms.connectors[connectorId] ??
        (connectorId === 'computer' ? botPerms.connectors['cua-driver'] : undefined) ??
        (connectorId === 'cua-driver' ? botPerms.connectors['computer'] : undefined);
      if (dec) {
        const reason = `Bot connector override (${connectorId}: ${dec})`;
        this.recordAudit({ agentId, requestId, toolName, command: cmdText, decision: dec, reason });
        return { decision: dec, ruleId: null, reason };
      }
    }

    // 4. Scoped auto-approve rules (user-owned rules, plus global allow/ask rules for admin only)
    for (const rule of rules) {
      if (ruleMatches(rule)) {
        const mapped: ToolPermissionLevel = rule.action === 'block' ? 'deny' : rule.action;
        const reason = `Matched auto-approve rule "${rule.name}"`;
        this.recordAudit({
          agentId,
          requestId,
          ruleId: rule.id,
          toolName,
          command: cmdText,
          decision: mapped,
          reason,
        });
        return { decision: mapped, ruleId: rule.id, reason };
      }
    }

    // Legacy user host_settings autoReviewInstructions support
    const auto = settings.autoReviewInstructions;
    if (auto?.isEnabled) {
      const blockList = Array.isArray(auto.blockInstructions) ? auto.blockInstructions : [];
      const allowList = Array.isArray(auto.allowInstructions) ? auto.allowInstructions : [];
      if (blockList.some((b) => searchHaystack.includes(b.toLowerCase()))) {
        const reason = 'Blocked by autoReviewInstructions';
        this.recordAudit({ agentId, requestId, toolName, command: cmdText, decision: 'deny', reason });
        return { decision: 'deny', ruleId: null, reason };
      }
      if (allowList.some((a) => searchHaystack.includes(a.toLowerCase()))) {
        const reason = 'Allowed by autoReviewInstructions';
        this.recordAudit({ agentId, requestId, toolName, command: cmdText, decision: 'allow', reason });
        return { decision: 'allow', ruleId: null, reason };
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
      const reason = `Per-computer permission (${cleanComputerId}: ${mapped})`;
      this.recordAudit({ agentId, requestId, toolName, command: cmdText, decision: mapped, reason });
      return { decision: mapped, ruleId: null, reason };
    }

    const hasBotRow = Boolean(
      this.db.db.prepare('SELECT agent_id FROM bot_tool_permissions WHERE agent_id = ?').get(agentId),
    );
    const effectiveLocalPerm = resolveLocalToolPermission(settings, computerId);
    const fallback: ToolPermissionLevel = hasBotRow
      ? botPerms.defaultLevel
      : effectiveLocalPerm === 'always'
        ? 'allow'
        : effectiveLocalPerm === 'never'
          ? 'deny'
          : 'ask';

    const reason = hasBotRow ? `Bot default permission (${fallback})` : `Host default permission (${fallback})`;
    this.recordAudit({ agentId, requestId, toolName, command: cmdText, decision: fallback, reason });
    return { decision: fallback, ruleId: null, reason };
  }
}

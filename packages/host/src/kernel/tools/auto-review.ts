import { HOST_LOCAL_COMPUTER_ID } from '../../box/host-cua-driver.js';
import { detectHostSecretScanCommand } from '../../box/os-sandbox.js';
import { findCatalogItem } from '../../connectors/catalog.js';
import type { EnabledToolCatalogEntry } from '../../connectors/manager.js';
import {
  isPrivilegedConnectorIdForMember,
  isPrivilegedKernelToolName,
} from '../../connectors/manager/permissions.js';
import { getPluginEngine } from '../../plugins/engine.js';
import { resolveLocalToolPermission } from '../../storage/db.js';
import { uuid } from '../../util/ids.js';
import { hasSafetyConfirmationRequest, isReadOnlyComputerDriverArgs } from '../computer-tools.js';
import { READ_ONLY_CONCURRENT_TOOLS } from '../engine/tool-framework.js';
import { authorizeDiagnosticToolCall, isDiagnosticToolName } from '../diagnostics/grants.js';
import {
  ALWAYS_ALLOW_TTL_MS,
  BOX_MUTATING_TOOLS,
  BOX_POLICY_EXTRA_TOOLS,
  BOX_READ_ONLY_EXTRA_TOOLS,
  BOX_READ_ONLY_TOOLS,
  detectAnomalousInstructions,
} from './policy.js';
import { type ApprovalCheck, buildActionSignature, type ToolRunnerAccess } from './types.js';

export { getToolsForAgent } from './tool-lookup.js';

const READ_DECLARATIVE_OPS = new Set<string>(['state.get', 'state.list', 'schedule.list']);

function isKernelReadOnlyTool(toolName: string, args?: Record<string, unknown>): boolean {
  if (toolName === 'box_apply_edits') return false;
  if (READ_ONLY_CONCURRENT_TOOLS.has(toolName)) return true;
  if (toolName === 'computer_driver' && args) {
    return isReadOnlyComputerDriverArgs(args);
  }
  if (
    toolName === 'box_gui_action' &&
    !Array.isArray(args?.actions) &&
    ['screen', 'windows', 'active_window', 'ui_tree'].includes(String(args?.action ?? ''))
  ) {
    return true;
  }
  return false;
}

function isVerifiedConnectorReadOnly(owner: EnabledToolCatalogEntry): boolean {
  if (owner.tool.readOnlyHint !== true) return false;
  if (!owner.connector.ownerUserId) {
    // Host/admin-vetted connector (remote MCP tools/list annotations are stripped at ingestion).
    return true;
  }
  const officialCat = findCatalogItem(owner.connector.catalogId ?? owner.connector.id);
  if (!officialCat) return false;
  if (owner.connector.customHttpActionNames?.includes(owner.tool.name)) return false;
  const catTool = officialCat.defaultTools.find((t) => t.name === owner.tool.name);
  if (catTool?.readOnlyHint === true) return true;
  const catAction = officialCat.httpActions?.[owner.tool.name];
  return Boolean(catAction && catAction.method === 'GET' && catAction.readOnlyHint !== false);
}

function isVerifiedPluginReadOnly(
  pluginMatch: NonNullable<ReturnType<ReturnType<typeof getPluginEngine>['findEnabledTool']>>,
): boolean {
  if (pluginMatch.tool.readOnlyHint !== true) return false;
  if (!pluginMatch.plugin.thirdParty) return true;
  const handler = pluginMatch.tool.handler;
  if (!handler) return false;
  if (READ_DECLARATIVE_OPS.has(handler.op)) return true;
  return handler.op === 'http.request' && handler.method === 'GET';
}

/**
 * Strict read-only check used for `allow-read-only` approval bypass and `toolJournal` skip:
 * restricted to known safe kernel tools and verified official catalog / admin-vetted tools.
 */
export function isTrustedReadOnlyTool(
  runner: ToolRunnerAccess,
  agentId: string,
  toolName: string,
  args?: Record<string, unknown>,
  opts?: { userId?: string },
): boolean {
  if (isKernelReadOnlyTool(toolName, args)) return true;
  if (runner.connectors) {
    const targetUserId = opts?.userId ?? runner.db.getAgentRecord(agentId)?.ownerUserId;
    const targetRole: 'admin' | 'member' =
      targetUserId && runner.db.getUserById(targetUserId)?.role === 'admin' ? 'admin' : 'member';
    const owner = runner.connectors.findToolOwner(toolName, { userId: targetUserId, role: targetRole });
    if (owner) {
      return isVerifiedConnectorReadOnly(owner);
    }
  }
  const pluginMatch = getPluginEngine(runner.db).findEnabledTool(toolName);
  if (pluginMatch) {
    return isVerifiedPluginReadOnly(pluginMatch);
  }
  return false;
}

export function isReadOnlyTool(runner: ToolRunnerAccess, agentId: string, toolName: string, args?: Record<string, unknown>, opts?: { userId?: string }): boolean {
  if (isTrustedReadOnlyTool(runner, agentId, toolName, args, opts)) return true;
  const targetUserId = opts?.userId ?? runner.db.getAgentRecord(agentId)?.ownerUserId;
  const targetRole: 'admin' | 'member' =
    targetUserId && runner.db.getUserById(targetUserId)?.role === 'admin' ? 'admin' : 'member';
  const desktopPluginMatch = runner.cuaRelay?.findOnlinePluginTool(toolName, targetUserId, targetRole);
  if (desktopPluginMatch) {
    return desktopPluginMatch.readOnlyHint === true;
  }
  return false;
}

/**
 * Returns a human-readable exclusion reason when a tool call must NOT be
 * auto-approved by a non-admin (`member`) routine's `allow-all` policy.
 * Returns `null` for the member's own non-privileged connectors/MCP and
 * standard built-in tools.
 */
export function getMemberAllowAllExclusion(
  runner: ToolRunnerAccess,
  userId: string,
  toolName: string,
): string | null {
  if (isPrivilegedKernelToolName(toolName) || runner.isCuaToolName(toolName)) {
    return 'privileged local/sandbox/computer/ACP tool';
  }
  if (runner.connectors) {
    const owner = runner.connectors.findToolOwner(toolName, { userId, role: 'member' });
    if (owner) {
      const meta = runner.connectors.getConnectorOwnershipMeta(owner.connector.id);
      if (
        isPrivilegedConnectorIdForMember(runner.db, owner.connector.id) ||
        isPrivilegedKernelToolName(owner.tool.name) ||
        isPrivilegedKernelToolName(owner.qualifiedName)
      ) {
        return 'privileged/host-only connector';
      }
      if (!meta.exists || meta.sharedWithMembers || meta.ownerUserId !== userId) {
        return 'admin-shared connector';
      }
      return null;
    }
  }
  const pluginMatch = getPluginEngine(runner.db).findEnabledTool(toolName);
  if (pluginMatch) {
    if (pluginMatch.tool.readOnlyHint !== true) {
      return 'Host global plugin write action';
    }
    return null;
  }
  const desktopPluginMatch = runner.cuaRelay?.findOnlinePluginTool(toolName, userId, 'member');
  if (desktopPluginMatch) {
    if (desktopPluginMatch.readOnlyHint !== true) {
      return 'desktop plugin write action';
    }
    return null;
  }
  return null;
}

function hasGrant(runner: ToolRunnerAccess, agentId: string, sig: string, legacySig = sig) {
  return runner.db.db.prepare(
    `SELECT id FROM approvals
     WHERE agent_id = ? AND action_signature IN (?, ?) AND status = 'always-allowed' AND always_allow_until_ms > ?
     LIMIT 1`,
  ).get(agentId, sig, legacySig, Date.now());
}

export function checkAutoReview(runner: ToolRunnerAccess, agentId: string, userId: string, toolName: string, args: Record<string, unknown>, requestId?: string, conversationAgentId?: string): ApprovalCheck {
  const isBatch = toolName === 'box_read_files' || toolName === 'box_apply_edits';
  const batch = checkAction(runner, agentId, userId, toolName, args, requestId, conversationAgentId, isBatch);
  if (batch.blocked || !isBatch) return batch;
  // Check current policy on every item before considering an exact batch grant.
  const reading = toolName === 'box_read_files';
  const items = reading ? args.paths : args.edits;
  if (!Array.isArray(items) || items.length > 10) return batch; // rejected by the executor
  let review = batch;
  for (const item of items) {
    const entry: Record<string, unknown> = reading ? { path: item } : item;
    if (!entry || typeof entry !== 'object') continue;
    const single = reading ? 'box_read_file' : 'content' in entry ? 'box_write_file' : 'box_edit_file';
    const check = checkAction(runner, agentId, userId, single, entry, requestId, conversationAgentId, true);
    if (check.blocked) return { ...check, actionSignature: batch.actionSignature };
    if (check.required) review = { ...check, actionSignature: batch.actionSignature };
  }
  if (review.required && hasGrant(runner, agentId, batch.actionSignature)) {
    runner.connectors?.recordAudit({
      agentId, requestId, toolName, command: batch.actionSignature, decision: 'allow', reason: '24h always-allow grant',
    });
    return { ...batch, required: false };
  }
  return review;
}

function checkAction(runner: ToolRunnerAccess, agentId: string, userId: string, toolName: string, args: Record<string, unknown>, requestId?: string, conversationAgentId?: string, inBatch = false): ApprovalCheck {
  const settings = runner.db.getHostSettings(userId);
  const sig = buildActionSignature(toolName, args);

  if (runner.getHooks().planMode?.isToolBlockedByPlanMode(conversationAgentId ?? agentId, toolName, args)) {
    return {
      required: false,
      blocked: true,
      approvalType: 'auto-review-approval',
      actionSignature: sig,
      reason:
        'Plan mode is active (read-only). Submit your plan with ManagePlan({ action: "submit" }) or exit plan mode before making mutating changes.',
    };
  }

  // Assigning/clearing a bot workspace folder via CreateAgent/UpdateAgent must
  // be confirmed by a human every time, so a prompt-injected bot cannot silently
  // re-bind workspaces (issue #455). Placed ABOVE the 24h always-allow short-circuit
  // so an earlier "Always Allow" can never cover a later workspaceDir change, and
  // an explicit per-tool deny still blocks the call.
  const isAgentProfileMutation =
    toolName === 'CreateAgent' || toolName === 'UpdateAgent' || toolName === 'UpdateProfile';
  const instructionsAnomaly = isAgentProfileMutation ? detectAnomalousInstructions(args.instructions) : null;
  if (
    (toolName === 'CreateAgent' || toolName === 'UpdateAgent') &&
    Object.prototype.hasOwnProperty.call(args, 'workspaceDir') &&
    args.workspaceDir !== undefined
  ) {
    const wsPerms = runner.connectors?.getBotToolPermissions(agentId);
    if (wsPerms?.tools[toolName] === 'deny') {
      return {
        required: false,
        blocked: true,
        approvalType: 'auto-review-approval',
        actionSignature: sig,
        reason: `Tool "${toolName}" is denied for agent "${agentId}"`,
      };
    }
    return {
      required: true,
      approvalType: 'local-tool-permission',
      actionSignature: sig,
      reason: instructionsAnomaly
        ? `Changing a bot workspace folder (workspaceDir) requires human approval; also: ${instructionsAnomaly.reason}`
        : 'Changing a bot workspace folder (workspaceDir) requires human approval',
    };
  }

  // Clearly anomalous bot instructions (override/destructive spoofing or heavy
  // repetition) also require explicit human confirmation above 24h grants.
  if (instructionsAnomaly) {
    const botPerms = runner.connectors?.getBotToolPermissions(agentId);
    if (botPerms?.tools[toolName] === 'deny') {
      return {
        required: false,
        blocked: true,
        approvalType: 'auto-review-approval',
        actionSignature: sig,
        reason: `Tool "${toolName}" is denied for agent "${agentId}"`,
      };
    }
    return {
      required: true,
      approvalType: 'auto-review-approval',
      actionSignature: sig,
      reason: instructionsAnomaly.reason,
    };
  }

  // Check 24h always-allow grant on this Bot (matches reusable signature or legacy exact signature)
  if (!inBatch && hasGrant(runner, agentId, sig, `${toolName}:${JSON.stringify(args)}`)) {
    runner.connectors?.recordAudit({
      agentId,
      requestId,
      toolName,
      command: JSON.stringify(args),
      decision: 'allow',
      reason: '24h always-allow grant',
    });
    return { required: false, approvalType: 'auto-review-approval', actionSignature: sig };
  }

  if (toolName === 'request_approval') {
    const approvalType =
      args.approvalType === 'local-tool-permission' ? 'local-tool-permission' : 'auto-review-approval';
    return {
      required: true,
      approvalType,
      actionSignature: sig,
      reason: typeof args.reason === 'string' ? args.reason : undefined,
    };
  }

  if (isDiagnosticToolName(toolName)) {
    const botPerms = runner.connectors?.getBotToolPermissions(agentId);
    if (botPerms?.tools[toolName] === 'deny') {
      return {
        required: false,
        blocked: true,
        approvalType: 'auto-review-approval',
        actionSignature: sig,
        reason: `Tool "${toolName}" is denied for agent "${agentId}"`,
      };
    }
    const diagDecision = authorizeDiagnosticToolCall(runner.db, {
      agentId,
      userId,
      toolName,
      requestedAgentId: typeof args.agentId === 'string' ? args.agentId : undefined,
      requestedUserId: typeof args.userId === 'string' ? args.userId : undefined,
      requestedScenario: typeof args.scenario === 'string' ? args.scenario : undefined,
      audit: false,
    });
    if (!diagDecision.allowed) {
      return {
        required: false,
        blocked: true,
        approvalType: 'auto-review-approval',
        actionSignature: sig,
        reason: diagDecision.reason,
      };
    }
    return { required: false, approvalType: 'auto-review-approval', actionSignature: sig };
  }

  if (runner.isCuaToolName(toolName)) {
    if (hasSafetyConfirmationRequest(args)) {
      return {
        required: true,
        approvalType: 'local-tool-permission',
        actionSignature: sig,
        reason: 'Action requires explicit user confirmation (safetyDecision: require_confirmation)',
      };
    }
    if (runner.connectors) {
      const rawComputerId = typeof args.computerId === 'string' ? args.computerId.trim() : '';
      const isImplicitDefault = !rawComputerId || rawComputerId === 'local' || rawComputerId === 'local-virtual';
      let resolvedComputerId = isImplicitDefault ? undefined : rawComputerId;
      if (!resolvedComputerId && runner.cuaRelay) {
        const callerRole: 'admin' | 'member' = runner.db.getUserById(userId)?.role === 'admin' ? 'admin' : 'member';
        const onlineCua = runner.cuaRelay.listComputers(userId, callerRole).filter((c) => c.online && c.cuaEnabled);
        if (onlineCua.length <= 1) {
          resolvedComputerId = runner.cuaRelay.resolveTargetComputer(undefined, userId, callerRole)?.id;
        }
        if (!resolvedComputerId && onlineCua.length === 0 && callerRole === 'admin' && runner.cuaRelay.isHostCuaAvailable()) {
          resolvedComputerId = HOST_LOCAL_COMPUTER_ID;
        }
      }
      const res = runner.connectors.resolveToolPermission({
        agentId,
        userId,
        toolName,
        connectorId: 'computer',
        computerId: resolvedComputerId,
        args,
        requestId,
      });
      if (res.decision === 'deny') {
        return {
          required: false,
          blocked: true,
          approvalType: 'local-tool-permission',
          actionSignature: sig,
          reason: res.reason,
        };
      }
      if (res.decision === 'ask') {
        return {
          required: true,
          approvalType: 'local-tool-permission',
          actionSignature: sig,
          reason: res.reason,
        };
      }
      return { required: false, approvalType: 'local-tool-permission', actionSignature: sig };
    }
    return { required: true, approvalType: 'local-tool-permission', actionSignature: sig, reason: 'CUA requires approval' };
  }

  if (runner.connectors) {
    const callerRole: 'admin' | 'member' = runner.db.getUserById(userId)?.role === 'admin' ? 'admin' : 'member';
    const owner = runner.connectors.findToolOwner(toolName, { userId, role: callerRole });
    if (owner) {
      const res = runner.connectors.resolveToolPermission({
        agentId,
        userId,
        toolName: owner.tool.name,
        toolAliases: [owner.qualifiedName, toolName, owner.sanitizedName],
        connectorId: owner.connector.id,
        args,
        requestId,
      });
      if (res.decision === 'deny') {
        return {
          required: false,
          blocked: true,
          approvalType: 'connector-grant',
          actionSignature: sig,
          reason: res.reason,
        };
      }
      if (res.decision === 'ask') {
        return {
          required: true,
          approvalType: 'connector-grant',
          actionSignature: sig,
          reason: res.reason,
        };
      }
      return { required: false, approvalType: 'connector-grant', actionSignature: sig };
    }
  }

  const isBoxGui = toolName === 'box_gui_action';
  const guiAction = isBoxGui ? String(args.action ?? '') : '';
  const isReadOnlyBoxGui =
    isBoxGui && !Array.isArray(args?.actions) && (guiAction === 'screen' || guiAction === 'windows');

  if (
    BOX_MUTATING_TOOLS.has(toolName) ||
    BOX_READ_ONLY_TOOLS.has(toolName) ||
    BOX_POLICY_EXTRA_TOOLS.has(toolName) ||
    isBoxGui
  ) {
    const isReadOnly =
      BOX_READ_ONLY_TOOLS.has(toolName) || BOX_READ_ONLY_EXTRA_TOOLS.has(toolName) || isReadOnlyBoxGui;
    const convId = conversationAgentId ?? agentId;
    const boxAgentId = convId !== agentId && Boolean(runner.db.getAgentRecord(convId)?.isGroup) ? agentId : convId;
    const resolvedBox = runner.boxManager.resolveBoxForAgent(boxAgentId, userId);
    const byMachine = (settings as { localToolPermissionByMachineId?: Record<string, string> } | undefined)
      ?.localToolPermissionByMachineId;
    const hasMachineOverride = (id?: string) =>
      Boolean(id && byMachine && typeof byMachine === 'object' && Object.prototype.hasOwnProperty.call(byMachine, id));
    const boxComputerId =
      resolvedBox.kind === 'host' || (resolvedBox.kind === 'unavailable' && resolvedBox.mode === 'host')
        ? HOST_LOCAL_COMPUTER_ID
        : resolvedBox.kind === 'box'
          ? (hasMachineOverride(resolvedBox.boxId) ? resolvedBox.boxId! : 'boxd-primary')
          : resolvedBox.kind === 'unavailable' && hasMachineOverride(resolvedBox.boxId)
            ? resolvedBox.boxId!
            : 'local-virtual';
    if (runner.connectors) {
      const res = runner.connectors.resolveToolPermission({
        agentId,
        userId,
        toolName,
        connectorId: 'box',
        computerId: boxComputerId,
        args,
        requestId,
      });
      if (res.decision === 'deny') {
        return {
          required: false,
          blocked: true,
          approvalType: 'local-tool-permission',
          actionSignature: sig,
          reason: res.reason,
        };
      }
      if (res.decision === 'allow') {
        return { required: false, approvalType: 'local-tool-permission', actionSignature: sig };
      }
      const botPerms = runner.connectors.getBotToolPermissions(agentId);
      const explicitAsk = (botPerms.tools[toolName] ?? botPerms.tools[`box__${toolName}`] ??
        botPerms.tools[`conn_box__${toolName}`]) === 'ask' || res.ruleId !== null;
      if (!isReadOnly || explicitAsk) {
        return {
          required: true,
          approvalType: 'local-tool-permission',
          actionSignature: sig,
          reason: res.reason || 'Local tool execution requires approval',
        };
      }
      return { required: false, approvalType: 'local-tool-permission', actionSignature: sig };
    }

    const perm = resolveLocalToolPermission(settings, boxComputerId);
    if (perm === 'never') {
      return {
        required: false,
        blocked: true,
        approvalType: 'local-tool-permission',
        actionSignature: sig,
        reason: 'localToolPermission is set to never',
      };
    }
    const auto = settings.autoReviewInstructions;
    const cmdStr =
      toolName === 'box_exec' || toolName === 'await_shell'
        ? String(args.command ?? '')
        : `${toolName} ${JSON.stringify(args)}`;
    if (toolName === 'box_exec' || toolName === 'await_shell') {
      const secretCheck = detectHostSecretScanCommand(cmdStr);
      if (secretCheck.blocked) {
        return {
          required: false,
          blocked: true,
          approvalType: 'local-tool-permission',
          actionSignature: sig,
          reason: secretCheck.reason ?? 'Blocked credential-scanning command',
        };
      }
    }
    if (auto?.isEnabled) {
      const blockList = Array.isArray(auto.blockInstructions) ? auto.blockInstructions : [];
      const allowList = Array.isArray(auto.allowInstructions) ? auto.allowInstructions : [];
      if (blockList.some((b) => cmdStr.toLowerCase().includes(b.toLowerCase()))) {
        return {
          required: false,
          blocked: true,
          approvalType: 'auto-review-approval',
          actionSignature: sig,
          reason: 'Blocked by autoReviewInstructions',
        };
      }
      if (allowList.some((a) => cmdStr.toLowerCase().includes(a.toLowerCase()))) {
        return { required: false, approvalType: 'auto-review-approval', actionSignature: sig };
      }
    }
    if (!isReadOnly && perm === 'ask') {
      return {
        required: true,
        approvalType: 'local-tool-permission',
        actionSignature: sig,
        reason: 'Local tool execution requires approval',
      };
    }
    return { required: false, approvalType: 'local-tool-permission', actionSignature: sig };
  }

  const pluginMatch = getPluginEngine(runner.db).findEnabledTool(toolName);
  if (pluginMatch) {
    const pluginScopeId = `plugin:${pluginMatch.plugin.id}`;
    const isReadOnly = isVerifiedPluginReadOnly(pluginMatch);
    if (runner.connectors) {
      const res = runner.connectors.resolveToolPermission({
        agentId,
        userId,
        toolName: pluginMatch.tool.name,
        toolAliases: [toolName, `${pluginScopeId}__${pluginMatch.tool.name}`],
        connectorId: pluginScopeId,
        args,
        requestId,
      });
      if (res.decision === 'deny') {
        return {
          required: false,
          blocked: true,
          approvalType: 'auto-review-approval',
          actionSignature: sig,
          reason: res.reason,
        };
      }
      if (res.decision === 'allow') {
        return { required: false, approvalType: 'auto-review-approval', actionSignature: sig };
      }
      const botPerms = runner.connectors.getBotToolPermissions(agentId);
      const explicitAsk =
        botPerms.tools[toolName] === 'ask' ||
        botPerms.tools[pluginMatch.tool.name] === 'ask' ||
        botPerms.connectors[pluginScopeId] === 'ask' ||
        res.ruleId !== null;
      const requiresDefaultAsk = pluginMatch.plugin.thirdParty && !isReadOnly;
      if (explicitAsk || requiresDefaultAsk) {
        return {
          required: true,
          approvalType: 'auto-review-approval',
          actionSignature: sig,
          reason:
            res.reason ||
            `Plugin tool "${pluginMatch.tool.name}" (${pluginMatch.plugin.id}) requires approval`,
        };
      }
      return { required: false, approvalType: 'auto-review-approval', actionSignature: sig };
    }
    const auto = settings.autoReviewInstructions;
    const cmdStr = `${toolName} ${JSON.stringify(args)}`;
    const blockList = Array.isArray(auto?.blockInstructions) ? auto.blockInstructions : [];
    if (auto?.isEnabled && blockList.some((b) => cmdStr.toLowerCase().includes(b.toLowerCase()))) {
      return {
        required: false,
        blocked: true,
        approvalType: 'auto-review-approval',
        actionSignature: sig,
        reason: 'Blocked by autoReviewInstructions',
      };
    }
    if (pluginMatch.plugin.thirdParty && !isReadOnly) {
      return {
        required: true,
        approvalType: 'auto-review-approval',
        actionSignature: sig,
        reason: `Plugin tool "${pluginMatch.tool.name}" (${pluginMatch.plugin.id}) requires approval`,
      };
    }
    return { required: false, approvalType: 'auto-review-approval', actionSignature: sig };
  }

  const callerRole: 'admin' | 'member' = runner.db.getUserById(userId)?.role === 'admin' ? 'admin' : 'member';
  const desktopPluginMatch = runner.cuaRelay?.findOnlinePluginTool(toolName, userId, callerRole);
  if (desktopPluginMatch) {
    const pluginScopeId = `plugin:${desktopPluginMatch.pluginId}`;
    if (runner.connectors) {
      const res = runner.connectors.resolveToolPermission({
        agentId,
        userId,
        toolName: desktopPluginMatch.name,
        toolAliases: [toolName, desktopPluginMatch.namespacedName, `${pluginScopeId}__${desktopPluginMatch.name}`],
        connectorId: pluginScopeId,
        args,
        requestId,
      });
      if (res.decision === 'deny') {
        return {
          required: false,
          blocked: true,
          approvalType: 'auto-review-approval',
          actionSignature: sig,
          reason: res.reason,
        };
      }
      if (res.decision === 'allow') {
        return { required: false, approvalType: 'auto-review-approval', actionSignature: sig };
      }
      return {
        required: true,
        approvalType: 'auto-review-approval',
        actionSignature: sig,
        reason:
          res.reason ||
          `Desktop plugin tool "${desktopPluginMatch.name}" (${desktopPluginMatch.pluginId}) requires approval`,
      };
    }
    return {
      required: true,
      approvalType: 'auto-review-approval',
      actionSignature: sig,
      reason: `Desktop plugin tool "${desktopPluginMatch.name}" (${desktopPluginMatch.pluginId}) requires approval`,
    };
  }

  const botPerms = runner.connectors?.getBotToolPermissions(agentId);
  if (botPerms?.tools[toolName] === 'deny') {
    return {
      required: false,
      blocked: true,
      approvalType: 'auto-review-approval',
      actionSignature: sig,
      reason: `Tool "${toolName}" is denied for agent "${agentId}"`,
    };
  }
  if (botPerms?.tools[toolName] === 'ask') {
    return {
      required: true,
      approvalType: 'auto-review-approval',
      actionSignature: sig,
      reason: `Tool "${toolName}" requires approval for agent "${agentId}"`,
    };
  }

  return { required: false, approvalType: 'auto-review-approval', actionSignature: sig };
}

export function recordAlwaysAllow(runner: ToolRunnerAccess, agentId: string, entryId: string, approvalType: string, actionSignature: string): void {
  const now = Date.now();
  runner.db.db
    .prepare(
      `UPDATE approvals
       SET status = 'always-allowed', decision = 'always', resolved_at_ms = ?, always_allow_until_ms = ?
       WHERE agent_id = ? AND entry_id = ?`,
    )
    .run(now, now + ALWAYS_ALLOW_TTL_MS, agentId, entryId);
  // Also insert a lookup row if none existed
  const row = runner.db.db
    .prepare('SELECT id FROM approvals WHERE agent_id = ? AND entry_id = ?')
    .get(agentId, entryId);
  if (!row) {
    runner.db.db
      .prepare(
        `INSERT INTO approvals (id, agent_id, entry_id, approval_type, action_signature, status, decision, resolved_at_ms, always_allow_until_ms, created_at_ms)
         VALUES (?, ?, ?, ?, ?, 'always-allowed', 'always', ?, ?, ?)`,
      )
      .run(uuid(), agentId, entryId, approvalType, actionSignature, now, now + ALWAYS_ALLOW_TTL_MS, now);
  }
}

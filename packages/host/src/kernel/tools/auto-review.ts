import { HOST_LOCAL_COMPUTER_ID } from '../../box/host-cua-driver.js';
import { detectHostSecretScanCommand } from '../../box/os-sandbox.js';
import type { ToolPermissionLevel } from '@rokbot/protocol';
import { getPluginEngine } from '../../plugins/engine.js';
import { resolveLocalToolPermission } from '../../storage/db.js';
import { uuid } from '../../util/ids.js';
import { COMPUTER_DRIVER_TOOL_NAME, COMPUTER_DRIVER_TOOL_SPEC, hasSafetyConfirmationRequest, NATIVE_COMPUTER_TOOLS } from '../computer-tools.js';
import { READ_ONLY_CONCURRENT_TOOLS } from '../engine/tool-framework.js';
import { isOasisAvailable } from '../oasis-browser.js';
import { resolveEffectiveProactiveCallEnabled } from '../proactive.js';
import type { ToolSpec } from '../providers/types.js';
import { ALWAYS_ALLOW_TTL_MS, BOX_BROWSER_TOOLS, BOX_GUI_TOOLS, BOX_VNC_TOOLS, BOX_DISABLED_TOOLS, BOX_MUTATING_TOOLS, BOX_READ_ONLY_TOOLS, BOX_POLICY_EXTRA_TOOLS, isRedundantExternalVisionTool, adaptToolSpecForExecutionEnv, isBoxPolicyKernelTool } from './policy.js';
import { KERNEL_TOOL_SPECS } from './specs.js';
import { type ApprovalCheck, DEMO_ONLY_TOOL_NAMES, buildActionSignature, type ToolRunnerAccess } from './types.js';

function boxPolicyListingPermission(runner: ToolRunnerAccess, agentId: string, userId: string | undefined, toolName: string): ToolPermissionLevel | null {
  const botPerms = runner.connectors?.getBotToolPermissions(agentId);
  if (!botPerms) return null;
  const explicit =
    botPerms.tools[toolName] ??
    botPerms.tools[`box__${toolName}`] ??
    botPerms.tools[`conn_box__${toolName}`];
  if (explicit) return explicit;
  const connectorPerm = botPerms.connectors['box'] ?? botPerms.connectors['conn_box'];
  if (connectorPerm) return connectorPerm;

  const boxComputerId =
    runner.boxManager.getMode() === 'host'
      ? HOST_LOCAL_COMPUTER_ID
      : runner.boxManager.getDefaultEndpoint()
        ? 'boxd-primary'
        : 'local-virtual';
  const ownerUserId = userId ?? runner.db.getAgentRecord(agentId)?.ownerUserId;
  const settings = ownerUserId ? runner.db.getHostSettings(ownerUserId) : undefined;
  const byMachine = (settings as { localToolPermissionByMachineId?: Record<string, string> } | undefined)
    ?.localToolPermissionByMachineId;
  const machinePerm = byMachine && typeof byMachine === 'object' ? byMachine[boxComputerId] : undefined;
  if (machinePerm === 'always') return 'allow';
  if (machinePerm === 'never') return 'deny';
  if (machinePerm === 'ask') return 'ask';

  const hasBotRow = Boolean(
    runner.db.db.prepare('SELECT agent_id FROM bot_tool_permissions WHERE agent_id = ?').get(agentId),
  );
  if (hasBotRow) return botPerms.defaultLevel;
  const hostPerm = settings?.localToolPermission;
  if (hostPerm === 'never') return 'deny';
  return null;
}

export function getToolsForAgent(runner: ToolRunnerAccess, agentId: string, opts?: { conversationAgentId?: string; userId?: string; modelSupportsVision?: boolean }): ToolSpec[] {
  const excludeDemo = process.env.ROKBOT_DEMO_LLM === '0' || runner.getHooks().isDemoLlmMode?.() === false;
  const caps = runner.boxManager.resolveExecutionCapabilitiesForAgent(
    opts?.conversationAgentId ?? agentId,
    opts?.userId,
  );
  const botPerms = runner.connectors?.getBotToolPermissions(agentId);
  const oasisEnabled = isOasisAvailable();
  const OASIS_TOOL_NAMES = new Set(['oasis_browse', 'oasis_act', 'oasis_print_pdf', 'oasis_render_png']);
  const convForCallCheck = runner.db.getAgentRecord(opts?.conversationAgentId ?? agentId);
  const targetUserForCall = opts?.userId ?? runner.db.getAgentRecord(agentId)?.ownerUserId;
  const allowCallUser =
    Boolean(convForCallCheck && !convForCallCheck.isGroup) &&
    resolveEffectiveProactiveCallEnabled(runner.db, agentId, targetUserForCall);
  const specs: ToolSpec[] = (
    excludeDemo
      ? KERNEL_TOOL_SPECS.filter((s) => !DEMO_ONLY_TOOL_NAMES.has(s.name))
      : [...KERNEL_TOOL_SPECS]
  )
    .filter((s) => !(caps.boxMode === 'none' && BOX_DISABLED_TOOLS.has(s.name)))
    .filter((s) => !(!caps.hasBoxBrowser && BOX_BROWSER_TOOLS.has(s.name)))
    .filter((s) => !(!caps.hasGui && BOX_GUI_TOOLS.has(s.name)))
    .filter((s) => !(!caps.hasVnc && BOX_VNC_TOOLS.has(s.name)))
    .filter((s) => oasisEnabled || !OASIS_TOOL_NAMES.has(s.name))
    .filter((s) => s.name !== 'CallUser' || allowCallUser)
    .filter((s) => botPerms?.tools[s.name] !== 'deny')
    .filter((s) => {
      // Box-policy kernel tools follow the full box permission chain, so a bot
      // with defaultLevel: deny does not see tools its calls would be blocked on.
      if (!isBoxPolicyKernelTool(s.name)) return true;
      const resolved = boxPolicyListingPermission(runner, agentId, opts?.userId, s.name);
      return resolved !== 'deny';
    })
    .map((s) => adaptToolSpecForExecutionEnv(s, caps));
  const seen = new Set(specs.map((s) => s.name));

  if (runner.cuaRelay && runner.cuaRelay.isComputerControlEnabled()) {
    const targetUserIdForCua = opts?.userId ?? runner.db.getAgentRecord(agentId)?.ownerUserId;
    const targetRoleForCua: 'admin' | 'member' =
      targetUserIdForCua && runner.db.getUserById(targetUserIdForCua)?.role === 'admin' ? 'admin' : 'member';
    const computerConnectorPerm =
      botPerms?.connectors['computer'] ?? botPerms?.connectors['cua-driver'];
    const isCuaToolDenied = (toolName: string): boolean => {
      const effective = botPerms?.tools[toolName] ?? computerConnectorPerm ?? botPerms?.defaultLevel;
      return effective === 'deny';
    };
    for (const spec of NATIVE_COMPUTER_TOOLS) {
      if (isCuaToolDenied(spec.name)) continue;
      if (!seen.has(spec.name)) {
        specs.push({ ...spec, source: 'computer' });
        seen.add(spec.name);
      }
    }
    if (
      runner.cuaRelay.hasCapability('trycua-driver', targetUserIdForCua, targetRoleForCua) &&
      !isCuaToolDenied(COMPUTER_DRIVER_TOOL_NAME) &&
      !seen.has(COMPUTER_DRIVER_TOOL_NAME)
    ) {
      specs.push({ ...COMPUTER_DRIVER_TOOL_SPEC, source: 'computer' });
      seen.add(COMPUTER_DRIVER_TOOL_NAME);
    }
  }

  if (runner.connectors) {
    const targetUserId = opts?.userId ?? runner.db.getAgentRecord(agentId)?.ownerUserId;
    const targetRole: 'admin' | 'member' =
      targetUserId && runner.db.getUserById(targetUserId)?.role === 'admin' ? 'admin' : 'member';
    const connList = targetUserId
      ? runner.connectors.listEnabledConnectorTools({ userId: targetUserId, role: targetRole })
      : runner.connectors.listEnabledConnectorTools();
    for (const { connector, tool, qualifiedName } of connList) {
      if (
        opts?.modelSupportsVision === true &&
        isRedundantExternalVisionTool(tool, {
          id: connector.id,
          name: connector.name,
          description: typeof connector.description === 'string' ? connector.description : undefined,
        })
      ) {
        continue;
      }
      const explicitToolPerm =
        botPerms?.tools[qualifiedName] ??
        botPerms?.tools[`${connector.id}__${tool.name}`] ??
        botPerms?.tools[`conn_${connector.id}__${tool.name}`] ??
        botPerms?.tools[tool.name];
      const effectivePerm = explicitToolPerm ?? botPerms?.connectors[connector.id] ?? botPerms?.defaultLevel;
      if (effectivePerm === 'deny') {
        continue;
      }
      const exposedName = seen.has(tool.name) ? qualifiedName : tool.name;
      if (!seen.has(exposedName)) {
        specs.push({
          name: exposedName,
          description: `[${connector.name}] ${tool.description}`,
          parameters: tool.inputSchema ?? { type: 'object', properties: {} },
          source: 'connector',
        });
        seen.add(exposedName);
      }
    }
  }

  const pluginEngine = getPluginEngine(runner.db);
  for (const { pluginId, tool } of pluginEngine.listEnabledTools()) {
    if (
      opts?.modelSupportsVision === true &&
      isRedundantExternalVisionTool(tool, { id: pluginId, name: pluginId })
    ) {
      continue;
    }
    if (botPerms?.tools[tool.name] === 'deny') {
      continue;
    }
    if (!seen.has(tool.name)) {
      specs.push({
        name: tool.name,
        description: `[plugin:${pluginId}] ${tool.description}`,
        parameters: tool.parameters ?? { type: 'object', properties: {} },
        source: 'plugin',
      });
      seen.add(tool.name);
    }
  }

  return specs;
}

export function isReadOnlyTool(runner: ToolRunnerAccess, agentId: string, toolName: string, args?: Record<string, unknown>, opts?: { userId?: string }): boolean {
  if (READ_ONLY_CONCURRENT_TOOLS.has(toolName)) return true;
  if (
    toolName === 'box_gui_action' &&
    !Array.isArray(args?.actions) &&
    ['screen', 'windows', 'active_window', 'ui_tree'].includes(String(args?.action ?? ''))
  ) {
    return true;
  }
  if (runner.connectors) {
    const targetUserId = opts?.userId ?? runner.db.getAgentRecord(agentId)?.ownerUserId;
    const targetRole: 'admin' | 'member' =
      targetUserId && runner.db.getUserById(targetUserId)?.role === 'admin' ? 'admin' : 'member';
    const connList = targetUserId
      ? runner.connectors.listEnabledConnectorTools({ userId: targetUserId, role: targetRole })
      : runner.connectors.listEnabledConnectorTools();
    for (const { tool, qualifiedName } of connList) {
      if (toolName === tool.name || toolName === qualifiedName) {
        return tool.readOnlyHint === true;
      }
    }
  }
  const pluginEngine = getPluginEngine(runner.db);
  for (const { tool } of pluginEngine.listEnabledTools()) {
    if (toolName === tool.name) {
      return tool.readOnlyHint === true;
    }
  }
  return false;
}

export function checkAutoReview(runner: ToolRunnerAccess, agentId: string, userId: string, toolName: string, args: Record<string, unknown>, requestId?: string, conversationAgentId?: string): ApprovalCheck {
  const settings = runner.db.getHostSettings(userId);
  const sig = buildActionSignature(toolName, args);
  const legacySig = `${toolName}:${JSON.stringify(args)}`;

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
      reason: 'Changing a bot workspace folder (workspaceDir) requires human approval',
    };
  }

  // Check 24h always-allow grant on this Bot (matches reusable signature or legacy exact signature)
  const now = Date.now();
  const grant = runner.db.db
    .prepare(
      `SELECT id FROM approvals
       WHERE agent_id = ? AND action_signature IN (?, ?) AND status = 'always-allowed' AND always_allow_until_ms > ?
       LIMIT 1`,
    )
    .get(agentId, sig, legacySig, now);
  if (grant) {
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
  const isReadOnlyBoxGui = isBoxGui && (guiAction === 'screen' || guiAction === 'windows');

  if (
    BOX_MUTATING_TOOLS.has(toolName) ||
    BOX_READ_ONLY_TOOLS.has(toolName) ||
    BOX_POLICY_EXTRA_TOOLS.has(toolName) ||
    isBoxGui
  ) {
    const isReadOnly =
      BOX_READ_ONLY_TOOLS.has(toolName) || BOX_POLICY_EXTRA_TOOLS.has(toolName) || isReadOnlyBoxGui;
    const boxComputerId =
      runner.boxManager.getMode() === 'host'
        ? HOST_LOCAL_COMPUTER_ID
        : runner.boxManager.getDefaultEndpoint()
          ? 'boxd-primary'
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
      const explicitAsk = botPerms.tools[toolName] === 'ask' || res.ruleId !== null;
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
    return { required: false, approvalType: 'auto-review-approval', actionSignature: sig };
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

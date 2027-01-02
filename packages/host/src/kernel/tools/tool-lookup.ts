import type { BotToolPermissions, ToolPermissionLevel } from '@rokbot/protocol';
import type { ResolvedAgentBox } from '../../box/client.js';
import { HOST_LOCAL_COMPUTER_ID } from '../../box/host-cua-driver.js';
import { getHostGuiCapabilityRevision } from '../../box/host-os-drivers.js';
import { disambiguateToolName, isValidToolFunctionName, sanitizeConnectorToolName } from '../../connectors/tool-names.js';
import { getPluginEngine } from '../../plugins/engine.js';
import { hasEnabledAcpAgentsForCaller } from '../acp/registry.js';
import { observeToolPolicyRevision, prepareToolCallerLookup } from '../../storage/tool-policy-revision.js';
import { COMPUTER_DRIVER_TOOL_NAME, COMPUTER_DRIVER_TOOL_SPEC, NATIVE_COMPUTER_TOOLS } from '../computer-tools.js';
import { isOasisAvailable } from '../oasis-browser.js';
import {
  authorizeDiagnosticToolListing,
  getActiveDiagnosticScopesKey,
  isDiagnosticToolName,
} from '../diagnostics/grants.js';
import { isCallUserPermitted } from '../proactive.js';
import { snapshotToolCatalog } from '../providers/canonical-json.js';
import type { ToolSpec } from '../providers/types.js';
import {
  BOX_BROWSER_TOOLS, BOX_GUI_TOOLS, BOX_VNC_TOOLS, BOX_DISABLED_TOOLS,
  isRedundantExternalVisionTool, adaptToolSpecForExecutionEnv, isBoxPolicyKernelTool,
} from './policy.js';
import { KERNEL_TOOL_SPECS } from './specs.js';
import { DEMO_ONLY_TOOL_NAMES, type ToolRunnerAccess } from './types.js';

type LookupOptions = { conversationAgentId?: string; userId?: string; modelSupportsVision?: boolean; proactiveTurn?: boolean };

const OASIS_TOOL_NAMES = new Set(['oasis_browse', 'oasis_act', 'oasis_print_pdf', 'oasis_render_png']);
const ACP_TOOL_NAMES = new Set(['acp_list_agents', 'acp_run', 'acp_send', 'acp_status', 'acp_cancel']);

function listingCapabilities(
  runner: ToolRunnerAccess, agentId: string, opts?: LookupOptions, caller = prepareToolCallerLookup(runner.db.db),
) {
  const { targetUserId, targetRole } = caller(agentId, opts?.userId);
  const relay = runner.cuaRelay;
  const computerEnabled = relay?.isComputerControlEnabled() === true;
  return {
    targetUserId,
    targetRole,
    computerEnabled,
    // Online status can change with time or via an in-memory host driver.
    hasDriver: computerEnabled && relay.hasCapability('trycua-driver', targetUserId, targetRole),
    excludeDemo: process.env.ROKBOT_DEMO_LLM === '0' || runner.getHooks().isDemoLlmMode?.() === false,
    oasisEnabled: isOasisAvailable(),
    acpEnabled: hasEnabledAcpAgentsForCaller(runner.db, { role: targetRole, agentId }),
    diagnosticGrantKey: getActiveDiagnosticScopesKey(runner.db, agentId),
  } as const;
}

function resolveBoxComputerId(
  resolvedBox: ResolvedAgentBox,
  settings: { localToolPermissionByMachineId?: Record<string, string> } | undefined,
): string {
  const byMachine = settings?.localToolPermissionByMachineId;
  const hasMachineOverride = (id?: string) =>
    Boolean(id && byMachine && typeof byMachine === 'object' && Object.prototype.hasOwnProperty.call(byMachine, id));
  if (resolvedBox.kind === 'host' || (resolvedBox.kind === 'unavailable' && resolvedBox.mode === 'host')) {
    return HOST_LOCAL_COMPUTER_ID;
  }
  if (resolvedBox.kind === 'box') {
    return hasMachineOverride(resolvedBox.boxId) ? resolvedBox.boxId! : 'boxd-primary';
  }
  if (resolvedBox.kind === 'unavailable' && hasMachineOverride(resolvedBox.boxId)) {
    return resolvedBox.boxId!;
  }
  return 'local-virtual';
}

function boxListingDefault(
  runner: ToolRunnerAccess,
  agentId: string,
  userId: string | undefined,
  botPerms: BotToolPermissions,
  resolvedBox: ResolvedAgentBox,
): ToolPermissionLevel | null {
  const connectorPerm = botPerms.connectors['box'] ?? botPerms.connectors['conn_box'];
  if (connectorPerm) return connectorPerm;

  const settings = userId ? runner.db.getHostSettings(userId) : undefined;
  const boxComputerId = resolveBoxComputerId(resolvedBox, settings);
  const byMachine = (settings as { localToolPermissionByMachineId?: Record<string, string> } | undefined)
    ?.localToolPermissionByMachineId;
  const machinePerm =
    byMachine && typeof byMachine === 'object' && Object.prototype.hasOwnProperty.call(byMachine, boxComputerId)
      ? byMachine[boxComputerId]
      : undefined;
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

export function getToolsForAgent(runner: ToolRunnerAccess, agentId: string, opts?: LookupOptions): ToolSpec[] {
  return resolveToolListing(runner, agentId, opts, listingCapabilities(runner, agentId, opts));
}

function resolveToolListing(
  runner: ToolRunnerAccess, agentId: string, opts: LookupOptions | undefined, live: ReturnType<typeof listingCapabilities>,
): ToolSpec[] {
  const { targetUserId, targetRole, computerEnabled, hasDriver, excludeDemo, oasisEnabled, acpEnabled } = live;
  const convId = opts?.conversationAgentId ?? agentId;
  const convForCallCheck = runner.db.getAgentRecord(convId);
  const boxAgentId = convId !== agentId && Boolean(convForCallCheck?.isGroup) ? agentId : convId;
  const caps = runner.boxManager.resolveExecutionCapabilitiesForAgent(
    boxAgentId,
    opts?.userId,
  );
  const botPerms = runner.connectors?.getBotToolPermissions(agentId);
  let boxDefault: ToolPermissionLevel | null | undefined;
  const canListBoxTool = (name: string): boolean => {
    if (!botPerms) return true;
    const explicit = botPerms.tools[name] ?? botPerms.tools[`box__${name}`] ?? botPerms.tools[`conn_box__${name}`];
    if (explicit) return explicit !== 'deny';
    if (boxDefault === undefined) boxDefault = boxListingDefault(runner, agentId, targetUserId, botPerms, caps.resolved);
    return boxDefault !== 'deny';
  };
  const allowCallUser =
    Boolean(convForCallCheck && !convForCallCheck.isGroup) &&
    isCallUserPermitted(runner.db, agentId, targetUserId, { proactiveTurn: opts?.proactiveTurn });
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
    .filter((s) => acpEnabled || !ACP_TOOL_NAMES.has(s.name))
    .filter((s) => !isDiagnosticToolName(s.name) || authorizeDiagnosticToolListing(runner.db, agentId, s.name))
    .filter((s) => s.name !== 'CallUser' || allowCallUser)
    .filter((s) => botPerms?.tools[s.name] !== 'deny')
    .filter((s) => {
      // Box-policy kernel tools follow the full box permission chain, so a bot
      // with defaultLevel: deny does not see tools its calls would be blocked on.
      if (!isBoxPolicyKernelTool(s.name)) return true;
      if (!canListBoxTool(s.name)) return false;
      // Batch calls also require permission for each constituent operation.
      // Current boxd cannot guarantee no-follow opens or reject hard links.
      if (s.name === 'box_read_files') return caps.boxMode === 'host' && canListBoxTool('box_read_file');
      if (s.name === 'box_apply_edits') {
        return caps.boxMode === 'host' && (canListBoxTool('box_write_file') || canListBoxTool('box_edit_file'));
      }
      return true;
    })
    .map((s) => adaptToolSpecForExecutionEnv(s, caps));
  const seen = new Set(specs.map((s) => s.name));

  if (computerEnabled) {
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
      hasDriver &&
      !isCuaToolDenied(COMPUTER_DRIVER_TOOL_NAME) &&
      !seen.has(COMPUTER_DRIVER_TOOL_NAME)
    ) {
      specs.push({ ...COMPUTER_DRIVER_TOOL_SPEC, source: 'computer' });
      seen.add(COMPUTER_DRIVER_TOOL_NAME);
    }
  }

  if (runner.connectors) {
    const connList = targetUserId
      ? runner.connectors.listEnabledConnectorTools({ userId: targetUserId, role: targetRole })
      : runner.connectors.listEnabledConnectorTools();
    for (const { connector, tool, sanitizedName, qualifiedName } of connList) {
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
      const preferredName = seen.has(sanitizedName) ? qualifiedName : sanitizedName;
      const exposedName = disambiguateToolName(preferredName, `${connector.id}\0${tool.name}`, seen);
      const explicitToolPerm =
        botPerms?.tools[exposedName] ??
        botPerms?.tools[qualifiedName] ??
        botPerms?.tools[sanitizedName] ??
        botPerms?.tools[`${connector.id}__${tool.name}`] ??
        botPerms?.tools[`conn_${connector.id}__${tool.name}`] ??
        botPerms?.tools[tool.name];
      const effectivePerm = explicitToolPerm ?? botPerms?.connectors[connector.id] ?? botPerms?.defaultLevel;
      if (effectivePerm === 'deny') {
        continue;
      }
      const rawDesc = String(tool.description ?? '');
      const needsOriginalHint = exposedName !== tool.name && !rawDesc.includes(tool.name);
      const description = needsOriginalHint
        ? `[${connector.name}] ${tool.name}${rawDesc ? `: ${rawDesc}` : ''}`
        : `[${connector.name}] ${rawDesc}`;
      specs.push({
        name: exposedName,
        description,
        parameters: tool.inputSchema ?? { type: 'object', properties: {} },
        source: 'connector',
      });
      seen.add(exposedName);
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
    const exposedName = isValidToolFunctionName(tool.name)
      ? tool.name
      : sanitizeConnectorToolName(tool.name);
    const explicitToolPerm =
      botPerms?.tools[exposedName] ??
      botPerms?.tools[`plugin:${pluginId}__${tool.name}`] ??
      botPerms?.tools[tool.name];
    const effectivePerm = explicitToolPerm ?? botPerms?.connectors[`plugin:${pluginId}`];
    if (effectivePerm === 'deny') {
      continue;
    }
    if (!seen.has(exposedName)) {
      const rawDesc = String(tool.description ?? '');
      const needsOriginalHint = exposedName !== tool.name && !rawDesc.includes(tool.name);
      specs.push({
        name: exposedName,
        description: needsOriginalHint
          ? `[plugin:${pluginId}] ${tool.name}${rawDesc ? `: ${rawDesc}` : ''}`
          : `[plugin:${pluginId}] ${rawDesc}`,
        parameters: tool.parameters ?? { type: 'object', properties: {} },
        source: 'plugin',
      });
      seen.add(exposedName);
    }
  }

  // Desktop-hosted plugins registered over CuaRelay (strictly owner-scoped)
  const desktopPluginTools = runner.cuaRelay?.listOnlinePluginTools(targetUserId, targetRole) ?? [];
  for (const dt of desktopPluginTools) {
    const pluginScopeId = `plugin:${dt.pluginId}`;
    const explicitToolPerm =
      botPerms?.tools[dt.namespacedName] ??
      botPerms?.tools[`${pluginScopeId}__${dt.name}`] ??
      botPerms?.tools[dt.name];
    const effectivePerm = explicitToolPerm ?? botPerms?.connectors[pluginScopeId];
    if (effectivePerm === 'deny') continue;
    if (!seen.has(dt.namespacedName)) {
      specs.push({
        name: dt.namespacedName,
        description: `[desktop:${dt.computerLabel ?? dt.computerId} / plugin:${dt.pluginId}] ${dt.description || dt.name}`,
        parameters: dt.inputSchema ?? { type: 'object', properties: {} },
        source: 'plugin',
      });
      seen.add(dt.namespacedName);
    }
  }
  return specs;
}

type CachedListing = {
  agentId: string;
  conversationId: string;
  revision: string;
  tools: readonly ToolSpec[];
};

// Each scope may also hold a full external schema catalog. Limit retention
// independently of the number of bots, callers, or historical conversations.
export const TOOL_LOOKUP_CACHE_LIMIT = 8;

const immutableCatalogByCopy = new WeakMap<readonly ToolSpec[], readonly ToolSpec[]>();
const filteredCatalogCache = new WeakMap<readonly ToolSpec[], Map<string, readonly ToolSpec[]>>();
const FILTERED_CATALOG_CACHE_MAX_VARIANTS = 16;

/** Resolve the immutable cached catalog reference backing a slice returned by `ToolLookupCache.get()`. */
export function unwrapImmutableToolCatalog(tools: readonly ToolSpec[]): readonly ToolSpec[] {
  return immutableCatalogByCopy.get(tools) ?? tools;
}

/**
 * Derive and cache a frozen filtered view of an immutable tool catalog keyed by
 * `(baseCatalog, filterKey)` so downstream WeakMap caches keyed on catalog identity
 * hit across repeated turns with the same policy filter.
 */
export function filterImmutableToolCatalog(
  tools: readonly ToolSpec[],
  filterKey: string,
  predicate: (tool: ToolSpec) => boolean,
): ToolSpec[] {
  const baseCatalog = unwrapImmutableToolCatalog(tools);
  const isBackedByCachedCatalog = baseCatalog !== tools || Object.isFrozen(tools);
  if (!isBackedByCachedCatalog) {
    return tools.filter(predicate);
  }
  let byFilter = filteredCatalogCache.get(baseCatalog);
  let filtered = byFilter?.get(filterKey);
  if (!filtered) {
    filtered = Object.freeze(baseCatalog.filter(predicate));
    if (!byFilter) {
      byFilter = new Map();
      filteredCatalogCache.set(baseCatalog, byFilter);
    } else if (byFilter.size >= FILTERED_CATALOG_CACHE_MAX_VARIANTS) {
      const oldestKey = byFilter.keys().next().value;
      if (oldestKey !== undefined) byFilter.delete(oldestKey);
    }
    byFilter.set(filterKey, filtered);
  } else if (byFilter && byFilter.size > 1) {
    byFilter.delete(filterKey);
    byFilter.set(filterKey, filtered);
  }
  const copy = filtered.slice();
  immutableCatalogByCopy.set(copy, filtered);
  return copy;
}

/** One current catalog per caller/conversation/vision scope, owned by one host. */
export class ToolLookupCache {
  private readonly entries = new Map<string, CachedListing>();
  private readRevision?: () => string;
  private readCaller?: ReturnType<typeof prepareToolCallerLookup>;
  private policyRevision?: string;

  invalidate(agentId?: string): void {
    if (agentId === undefined) return this.entries.clear();
    for (const [key, entry] of this.entries) {
      if (entry.agentId === agentId || entry.conversationId === agentId) this.entries.delete(key);
    }
  }

  get(runner: ToolRunnerAccess, agentId: string, opts?: LookupOptions): ToolSpec[] {
    const db = runner.db.db;
    // Never publish uncommitted permissions. A rollback can reuse a revision.
    if (db.inTransaction) return getToolsForAgent(runner, agentId, opts);
    this.readRevision ??= observeToolPolicyRevision(db);
    const conversationId = opts?.conversationAgentId ?? agentId;
    const scope = JSON.stringify([agentId, conversationId, opts?.userId, opts?.modelSupportsVision === true, opts?.proactiveTurn === true]);
    this.readCaller ??= prepareToolCallerLookup(db);
    const live = listingCapabilities(runner, agentId, opts, this.readCaller);
    const activated = runner.getHooks().getActivatedDeferredToolsFn?.(conversationId);
    const triggers = getPluginEngine(runner.db).getTriggerEngine();
    // DB policy includes model, persona, skills, memory settings, box bindings,
    // connector auth and plugin manifests. Also sample non-persisted inputs.
    const policyRevision = JSON.stringify([
      this.readRevision(), runner.boxManager.getPublicConfig(), getHostGuiCapabilityRevision(),
      process.env.DISPLAY, process.env.WAYLAND_DISPLAY, process.env.ROKBOT_DEFERRED_TOOLS,
      runner.connectors?.pluginRegistry.getRevision(), triggers?.hasRegisteredEvents(),
      runner.cuaRelay?.getPluginToolsRevision(),
    ]);
    if (this.policyRevision !== policyRevision) {
      this.entries.clear();
      this.policyRevision = policyRevision;
    }
    // `resolveToolListing` depends only on live capabilities (`live`), never on conversation `activated` overrides.
    const revision = JSON.stringify(live);
    let entry = this.entries.get(scope);
    if (entry?.revision !== revision) {
      const tools = snapshotToolCatalog(resolveToolListing(runner, agentId, opts, live));
      entry = { agentId, conversationId, revision, tools };
    }
    this.entries.delete(scope);
    this.entries.set(scope, entry);
    if (this.entries.size > TOOL_LOOKUP_CACHE_LIMIT) this.entries.delete(this.entries.keys().next().value!);
    // Workers can append and reorder their own tool list after ToolSearch.
    const copy = entry.tools.slice();
    immutableCatalogByCopy.set(copy, entry.tools);
    return copy;
  }
}

import type { BoxManager } from '../box/client.js';
import type { HostDatabase } from '../storage/db.js';
import { COMPUTER_DRIVER_TOOL_NAME } from './computer-tools.js';
import type { CuaRelay } from './cua-relay.js';
import { rollbackSnapshotsForRequests } from './engine/index.js';
import type { ToolSpec } from './providers/types.js';

/** Advertise capabilities only if the current caller can use the corresponding tool. */
export function resolvePromptBoxEnv(
  db: HostDatabase, boxManager: BoxManager, cuaRelay: CuaRelay | undefined,
  agentId: string, userId: string, permittedTools: readonly ToolSpec[],
) {
  const caps = boxManager.resolveExecutionCapabilitiesForAgent(agentId, userId);
  // Use the full, caller-scoped listing (including deferred tools). Connectors
  // can reuse denied built-in names, so require the native source as well.
  const hasBuiltin = (name: string) =>
    permittedTools.some(t => t.name === name && (!t.source || t.source === 'builtin'));
  const cuaAvailable = cuaRelay?.isComputerControlEnabled() === true &&
    permittedTools.some(t => t.source === 'computer' && t.name.startsWith('computer_'));
  const tryCuaDriverAvailable = cuaAvailable &&
    permittedTools.some(t => t.source === 'computer' && t.name === COMPUTER_DRIVER_TOOL_NAME) &&
    cuaRelay.hasCapability('trycua-driver', userId, db.getUserById(userId)?.role === 'admin' ? 'admin' : 'member');
  return {
    permittedTools,
    boxMode: caps.boxMode,
    boxAvailable: caps.boxAvailable,
    boxWorkspaceRoot: caps.workspaceRoot,
    boxGuiAvailable: caps.hasGui && (hasBuiltin('box_screenshot') || hasBuiltin('box_gui_action')),
    boxVncAvailable: caps.hasVnc && hasBuiltin('box_request_takeover'),
    boxHostname: caps.hostname,
    boxPlatform: caps.platform,
    boxArch: caps.arch,
    hostFullFs: caps.hostFullFs,
    hostAllowedRoots: caps.hostAllowedRoots,
    oasisAvailable: hasBuiltin('oasis_browse'),
    cuaAvailable,
    tryCuaDriverAvailable,
  };
}

export async function rollbackFilesForRequests(
  db: HostDatabase, boxManager: BoxManager,
  agentId: string,
  userId: string,
  requestIds: readonly string[],
): Promise<{ restored: string[]; removed: string[]; errors: Array<{ path: string; error: string }> }> {
  if (requestIds.length === 0) return { restored: [], removed: [], errors: [] };
  try {
    const box = boxManager.resolveBoxForAgent(agentId, userId);
    if (box.kind === 'none' || box.kind === 'unavailable') {
      return { restored: [], removed: [], errors: [] };
    }
    const client = boxManager.getClientForAgent(agentId, userId);
    if (!client) return { restored: [], removed: [], errors: [] };
    return await rollbackSnapshotsForRequests(db, client, agentId, requestIds);
  } catch (err) {
    return {
      restored: [],
      removed: [],
      errors: [{ path: '*', error: err instanceof Error ? err.message : String(err) }],
    };
  }
}

import type { BoxManager } from '../box/client.js';
import type { HostDatabase } from '../storage/db.js';

export const PATH_ACCESS_PREFIX = 'path-access:';

/** Tools whose `path`/`cwd` argument is checked against the bot's host allowed folders. */
export const PATH_SCOPED_TOOLS = new Set([
  'box_read_file',
  'box_write_file',
  'box_edit_file',
  'box_list_files',
  'box_mkdir',
  'box_glob',
  'box_grep',
  'box_exec',
  'await_shell',
]);

export interface PathAccessApprovalReview {
  required: boolean;
  approvalType: 'local-tool-permission';
  actionSignature: string;
  reason?: string;
}

export interface PathAccessApprovalDeps {
  boxManager: BoxManager;
  db: HostDatabase;
}

/**
 * Claude-Code-style path access approval: when a host-mode bot's file/shell
 * tool call targets a path outside its allowed roots, ask the user instead of
 * failing with a hard 403. "Allow always" remembers the folder for this bot.
 */
export function pathAccessApprovalReview(
  deps: PathAccessApprovalDeps,
  agentId: string,
  userId: string,
  toolName: string,
  args: Record<string, unknown>,
): PathAccessApprovalReview | null {
  if (!PATH_SCOPED_TOOLS.has(toolName)) return null;
  const rawPath = toolName === 'box_exec' || toolName === 'await_shell' ? args.cwd : args.path;
  if (typeof rawPath !== 'string' || !rawPath) return null;
  if (rawPath.replace(/\\/g, '/').split('/').includes('..')) return null;
  try {
    const box = deps.boxManager.resolveBoxForAgent(agentId, userId);
    if (box.kind !== 'host') return null;
    // Multi-tenant: host filesystem path grants are admin-only (same rule as admin-routes.ts).
    // Both the bot's owner and the caller (when present) must be admins.
    const botOwnerId = deps.db.getAgentRecord(agentId)?.ownerUserId;
    if (!botOwnerId || deps.db.getUserById(botOwnerId)?.role !== 'admin') return null;
    if (userId && deps.db.getUserById(userId)?.role !== 'admin') return null;
    const access = deps.boxManager.checkHostPathAccess(agentId, rawPath);
    if (access.allowed || !access.promptable) return null;
    return {
      required: true,
      approvalType: 'local-tool-permission',
      actionSignature: `${PATH_ACCESS_PREFIX}${access.folder}`,
      reason: `Access to ${access.folder} is outside the bot's allowed folders — allow this folder?`,
    };
  } catch {
    return null;
  }
}

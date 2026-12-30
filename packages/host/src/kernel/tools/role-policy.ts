import type { PromptRole } from '../prompt/types.js';
import type { AutomationRunContext } from '../scheduler/types.js';

export const MAX_EXTRA_ALLOWED_TOOLS = 64;

/**
 * Default code-level tool deny list for unattended `automation` runs.
 * Self-modification, credential metadata inspection, routine/plugin mutation,
 * and cross-bot delegation are denied in code rather than relying solely on prompt text.
 */
export const AUTOMATION_TOOL_DENY: ReadonlySet<string> = new Set([
  'vault_list_secrets',
  'vault_get_secret_meta',
  'UpdateProfile',
  'UpdateAvatar',
  'UpdateSkill',
  'DeleteSkill',
  'CreateRoutine',
  'UpdateRoutine',
  'DeleteRoutine',
  'SetRoutineEnabled',
  'ManagePlugin',
  'CreateAgent',
  'UpdateAgent',
  'DeleteAgent',
  'ManageGroupMembers',
  'CreateTrackedTasks',
  'message_agent',
]);

const EMPTY_DENY: ReadonlySet<string> = new Set();

export function normalizeExtraAllowedTools(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= MAX_EXTRA_ALLOWED_TOOLS) break;
  }
  return out;
}

export function resolveRoleToolPolicy(
  role?: PromptRole,
  automationRun?: AutomationRunContext,
): { deny: ReadonlySet<string> } {
  if (role !== 'automation' && !automationRun) {
    return { deny: EMPTY_DENY };
  }
  const overrides = normalizeExtraAllowedTools(automationRun?.extraAllowedTools);
  if (overrides.length === 0) {
    return { deny: AUTOMATION_TOOL_DENY };
  }
  const overrideSet = new Set(overrides);
  const deny = new Set<string>();
  for (const name of AUTOMATION_TOOL_DENY) {
    if (!overrideSet.has(name)) deny.add(name);
  }
  return { deny };
}

export function isToolDeniedByRolePolicy(
  toolName: string,
  role?: PromptRole,
  automationRun?: AutomationRunContext,
): boolean {
  return resolveRoleToolPolicy(role, automationRun).deny.has(toolName);
}

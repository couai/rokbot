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

/**
 * Subset of `AUTOMATION_TOOL_DENY` that a Bot owner (`member`) may explicitly
 * allow on their own routines via `extraAllowedTools`. Sensitive self-mutation,
 * bot lifecycle, vault metadata, and host plugin tools remain admin-only.
 */
export const OWNER_ALLOWABLE_EXTRA_TOOLS: ReadonlySet<string> = new Set([
  'CreateTrackedTasks',
  'CreateRoutine',
  'UpdateRoutine',
  'DeleteRoutine',
  'SetRoutineEnabled',
  'ManageGroupMembers',
  'message_agent',
  'UpdateAvatar',
]);

export function findDisallowedExtraAllowedToolsForRole(
  tools: readonly string[],
  role: 'admin' | 'member',
): string[] {
  if (role === 'admin') return [];
  return tools.filter((name) => !OWNER_ALLOWABLE_EXTRA_TOOLS.has(name));
}

/**
 * Routine mutation tools permitted in an active automation run only when
 * scoped to the running routine itself (`args.id === automationRun.automationId`).
 */
export const AUTOMATION_SELF_SCOPED_ROUTINE_TOOLS: ReadonlySet<string> = new Set([
  'SetRoutineEnabled',
  'UpdateRoutine',
  'DeleteRoutine',
]);

const EMPTY_DENY: ReadonlySet<string> = new Set();

function hasActiveAutomationId(automationRun?: AutomationRunContext): automationRun is AutomationRunContext {
  return typeof automationRun?.automationId === 'string' && automationRun.automationId.trim().length > 0;
}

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
): { deny: ReadonlySet<string>; selfScoped: ReadonlySet<string> } {
  if (role !== 'automation' && !automationRun) {
    return { deny: EMPTY_DENY, selfScoped: EMPTY_DENY };
  }
  const overrideSet = new Set(normalizeExtraAllowedTools(automationRun?.extraAllowedTools));
  const hasRunId = hasActiveAutomationId(automationRun);
  const deny = new Set<string>();
  const selfScoped = new Set<string>();
  for (const name of AUTOMATION_TOOL_DENY) {
    if (overrideSet.has(name)) continue;
    if (hasRunId && name === 'CreateRoutine') continue;
    deny.add(name);
    if (hasRunId && AUTOMATION_SELF_SCOPED_ROUTINE_TOOLS.has(name)) {
      selfScoped.add(name);
    }
  }
  return { deny, selfScoped };
}

export function isToolDeniedByRolePolicy(
  toolName: string,
  role?: PromptRole,
  automationRun?: AutomationRunContext,
  args?: Record<string, unknown>,
): boolean {
  const policy = resolveRoleToolPolicy(role, automationRun);
  if (!policy.deny.has(toolName)) return false;
  if (policy.selfScoped.has(toolName)) {
    const runningId = automationRun?.automationId.trim();
    const targetId = typeof args?.id === 'string' ? args.id.trim() : '';
    if (runningId && targetId === runningId) {
      return false;
    }
  }
  return true;
}

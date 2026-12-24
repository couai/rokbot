/**
 * Declarative tool hints registry (`pruningPolicy`, `imagePolicy`, `permissionHelp`).
 * Ported and trimmed from `host/runtime/tool-hints.mjs`.
 */

const VALID_PLUGIN_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const VALID_PRUNING_POLICIES = new Set(['ephemeral-snapshot', 'keep']);
const VALID_IMAGE_POLICIES = new Set(['high-res-ui', 'default']);
const PREFIXED_TOOL_RE = /^local_[a-z0-9]+_[a-z0-9]+-(.+)$/i;
const MAX_PERMISSION_HELP_CHARS = 500;

export interface ToolHints {
  pluginId?: string;
  pruningPolicy?: 'ephemeral-snapshot' | 'keep';
  imagePolicy?: 'high-res-ui' | 'default';
  permissionHelp?: string;
}

const toolHintsRegistry = new Map<string, ToolHints>();

export function sanitizeToolHints(hints: unknown): ToolHints | undefined {
  if (!hints || typeof hints !== 'object' || Array.isArray(hints)) return undefined;
  const raw = hints as Record<string, unknown>;
  const sanitized: ToolHints = {};

  if (typeof raw.pluginId === 'string' && VALID_PLUGIN_ID.test(raw.pluginId)) {
    sanitized.pluginId = raw.pluginId;
  }
  if (typeof raw.pruningPolicy === 'string' && VALID_PRUNING_POLICIES.has(raw.pruningPolicy)) {
    sanitized.pruningPolicy = raw.pruningPolicy as 'ephemeral-snapshot' | 'keep';
  }
  if (typeof raw.imagePolicy === 'string' && VALID_IMAGE_POLICIES.has(raw.imagePolicy)) {
    sanitized.imagePolicy = raw.imagePolicy as 'high-res-ui' | 'default';
  }
  if (typeof raw.permissionHelp === 'string') {
    const help = raw.permissionHelp.trim();
    if (help) {
      sanitized.permissionHelp =
        help.length <= MAX_PERMISSION_HELP_CHARS ? help : help.slice(0, MAX_PERMISSION_HELP_CHARS);
    }
  }

  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

export function registerToolHints(toolName: string, hints: unknown): ToolHints | undefined {
  if (typeof toolName !== 'string' || !toolName) return undefined;
  const sanitized = sanitizeToolHints(hints);
  if (!sanitized) {
    toolHintsRegistry.delete(toolName);
    return undefined;
  }
  toolHintsRegistry.set(toolName, sanitized);
  return sanitized;
}

export function clearToolHintsForPrefix(prefix: string): void {
  if (typeof prefix !== 'string' || !prefix) return;
  for (const key of toolHintsRegistry.keys()) {
    if (key.startsWith(prefix)) toolHintsRegistry.delete(key);
  }
}

export function getToolHints(toolName: string): ToolHints | undefined {
  if (typeof toolName !== 'string' || !toolName) return undefined;
  const exact = toolHintsRegistry.get(toolName);
  if (exact) return exact;
  const match = PREFIXED_TOOL_RE.exec(toolName);
  return match && match[1] ? toolHintsRegistry.get(match[1]) : undefined;
}

export function resetToolHints(): void {
  toolHintsRegistry.clear();
}

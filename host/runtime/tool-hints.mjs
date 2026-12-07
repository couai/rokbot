const VALID_PLUGIN_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const VALID_PRUNING_POLICIES = new Set(['ephemeral-snapshot', 'keep']);
const VALID_IMAGE_POLICIES = new Set(['high-res-ui', 'default']);
const PREFIXED_TOOL_RE = /^local_[a-z0-9]+_[a-z0-9]+-(.+)$/i;
const MAX_PERMISSION_HELP_CHARS = 500;

const toolHintsRegistry = new Map();

/**
 * Sanitize optional declarative tool hints to the allowed schema keys and bounded values.
 * Returns undefined when no valid hint fields remain.
 */
export function sanitizeToolHints(hints) {
  if (!hints || typeof hints !== 'object' || Array.isArray(hints)) return undefined;
  const sanitized = {};

  if (typeof hints.pluginId === 'string' && VALID_PLUGIN_ID.test(hints.pluginId)) {
    sanitized.pluginId = hints.pluginId;
  }
  if (VALID_PRUNING_POLICIES.has(hints.pruningPolicy)) {
    sanitized.pruningPolicy = hints.pruningPolicy;
  }
  if (VALID_IMAGE_POLICIES.has(hints.imagePolicy)) {
    sanitized.imagePolicy = hints.imagePolicy;
  }
  if (typeof hints.permissionHelp === 'string') {
    const help = hints.permissionHelp.trim();
    if (help) {
      sanitized.permissionHelp = help.length <= MAX_PERMISSION_HELP_CHARS
        ? help
        : help.slice(0, MAX_PERMISSION_HELP_CHARS);
    }
  }

  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

/** Register sanitized hints for a tool name, or delete the entry if hints are empty/null. */
export function registerToolHints(toolName, hints) {
  if (typeof toolName !== 'string' || !toolName) return undefined;
  const sanitized = sanitizeToolHints(hints);
  if (!sanitized) {
    toolHintsRegistry.delete(toolName);
    return undefined;
  }
  toolHintsRegistry.set(toolName, sanitized);
  return sanitized;
}

/** Remove all registered tool hints whose tool name begins with `prefix`. */
export function clearToolHintsForPrefix(prefix) {
  if (typeof prefix !== 'string' || !prefix) return;
  for (const key of toolHintsRegistry.keys()) {
    if (key.startsWith(prefix)) toolHintsRegistry.delete(key);
  }
}

/**
 * Look up hints by exact tool name, falling back to the unprefixed raw tool name
 * when given a `local_<os>_<hash>-<raw>` identifier.
 */
export function getToolHints(toolName) {
  if (typeof toolName !== 'string' || !toolName) return undefined;
  const exact = toolHintsRegistry.get(toolName);
  if (exact) return exact;
  const match = PREFIXED_TOOL_RE.exec(toolName);
  return match ? toolHintsRegistry.get(match[1]) : undefined;
}

/** Clear all registered tool hints (intended for tests and lifecycle resets). */
export function resetToolHints() {
  toolHintsRegistry.clear();
}

import type { ToolSpec } from '../providers/types.js';

/**
 * Dual-channel deferred tool registry & keyword-based ToolSearch.
 *
 * Design principles:
 * - High-frequency everyday tools (chat, voice, images, video, notes, memory, search,
 *   box file/shell/GUI/browser) stay ALWAYS-ON so daily turns never pay a ToolSearch round-trip.
 * - Heavy engineering orchestration tools (`ManagePlan`, `ManageGoal`, `RunRalphLoop`,
 *   `TeamTasks`, `RunWorkflow`, background shell jobs) are ALWAYS deferred by default
 *   (even for small toolsets) so models do not over-engineer simple requests, and are
 *   completely hidden on pure companion/concise chat bots with `boxMode=none`.
 * - `ReadSpilledOutput` stays ALWAYS-ON so spilling a large tool output never mutates the
 *   active `tools` array mid-conversation and never invalidates KV prompt caches.
 */
export const CORE_ALWAYS_ON_TOOLS: ReadonlySet<string> = new Set([
  // Core communication, voice & rich media
  'SendToUser',
  'ReactToMessage',
  'emit_widget',
  'emit_user_form',
  'send_file',
  'box_send_file',
  'SendVoiceNote',
  'CallUser',
  'GenerateImage',
  'GenerateVideo',
  'TranscribeAudio',
  'render_card',
  'render_pdf',
  // Bot-to-bot & group chat coordination
  'message_agent',
  'ListAgents',
  'CreateGroupChat',
  'ListGroupBots',
  'ReadGroupChat',
  'PostToGroupChat',
  'ManageGroupMembers',
  // Memory, notes, docs & tracked tasks
  'RecallMemory',
  'UpdateMemory',
  'ListTrackedTasks',
  'CreateTrackedTasks',
  'UpdateTrackedTasks',
  'ListAttachments',
  'doc_extract_text',
  'ListNotes',
  'ReadNote',
  'WriteNote',
  'SearchNotes',
  'DeleteNote',
  // Web & search
  'WebSearch',
  'WebFetch',
  // Box / local execution & surgical editing
  'box_exec',
  'await_shell',
  'box_read_file',
  'box_write_file',
  'box_edit_file',
  'box_apply_patch',
  'box_list_files',
  'box_mkdir',
  'box_glob',
  'box_grep',
  'box_screenshot',
  'box_gui_action',
  'box_request_takeover',
  'box_browser_navigate',
  'box_browser_snapshot',
  // Computer use (native)
  'computer_observe',
  'computer_act',
  'computer_zoom',
  'computer_window',
  'computer_driver',
  'computer_displays',
  'computer_permissions',
  // Oasis zero-screenshot browser
  'oasis_browse',
  'oasis_act',
  'oasis_print_pdf',
  'oasis_render_png',
  // Lightweight subagents
  'Task',
  'spawn_subagent',
  'message_subagent',
  'await_subagent',
  'steer_subagent',
  'stop_subagent',
  'list_subagents',
  // Meta & skills
  'ToolSearch',
  'ReadSpilledOutput',
  'load_skill',
  // Demo compatibility
  'demo_calculator',
  'generate_demo_image',
]);

/**
 * Heavy orchestration tools that must stay deferred by default to prevent models
 * from turning quick 10-second requests into multi-stage bureaucratic workflows.
 */
export const HEAVY_ORCHESTRATION_TOOLS: ReadonlySet<string> = new Set([
  'ManagePlan',
  'ManageGoal',
  'RunRalphLoop',
  'TeamTasks',
  'RunWorkflow',
  'ListBackgroundJobs',
  'ReadBackgroundJob',
  'StopBackgroundJob',
]);

/**
 * Kept exported for backwards compatibility; `ReadSpilledOutput` is now always-on in
 * `CORE_ALWAYS_ON_TOOLS` so mid-conversation spills never break KV prompt caching.
 */
export const SPILL_ON_DEMAND_TOOLS: ReadonlySet<string> = new Set();

/**
 * Utility tools that stay deferred until needed via ToolSearch or explicit activation.
 */
export const ALWAYS_DEFERRED_UTILITY_TOOLS: ReadonlySet<string> = new Set([
  'McpListResources',
  'McpReadResource',
  'McpListPrompts',
  'ListTurnFileChanges',
  'RollbackTurnFiles',
]);

export interface DeferredToolCatalogEntry {
  name: string;
  summary: string;
}

export interface PartitionedToolsResult {
  activeTools: ToolSpec[];
  deferredTools: ToolSpec[];
  deferredCatalog: DeferredToolCatalogEntry[];
  deferredActive: boolean;
}

function summarizeDescription(raw: string): string {
  const cleaned = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  const firstSentence = cleaned.split(/(?<=[.!?。！？])\s+/)[0] ?? cleaned;
  return firstSentence.length > 96 ? `${firstSentence.slice(0, 95)}…` : firstSentence;
}

export function partitionDeferredTools(
  allTools: ToolSpec[],
  activatedNames: ReadonlySet<string>,
  opts: { enabled?: boolean; threshold?: number; hideHeavyTools?: boolean } = {},
): PartitionedToolsResult {
  const threshold = opts.threshold ?? 45;
  const envEnabled = process.env.ROKBOT_DEFERRED_TOOLS !== '0';
  const enabled = opts.enabled ?? envEnabled;
  const hideHeavyTools = opts.hideHeavyTools === true;

  const isAlwaysDeferred = (name: string): boolean =>
    HEAVY_ORCHESTRATION_TOOLS.has(name) ||
    SPILL_ON_DEMAND_TOOLS.has(name) ||
    ALWAYS_DEFERRED_UTILITY_TOOLS.has(name);

  if (!enabled) {
    const filtered = hideHeavyTools
      ? allTools.filter((t) => !HEAVY_ORCHESTRATION_TOOLS.has(t.name) || activatedNames.has(t.name))
      : allTools;
    return {
      activeTools: [...filtered].sort((a, b) => a.name.localeCompare(b.name)),
      deferredTools: [],
      deferredCatalog: [],
      deferredActive: false,
    };
  }

  const aboveThreshold = allTools.length > threshold;
  const activeTools: ToolSpec[] = [];
  const deferredTools: ToolSpec[] = [];
  for (const tool of allTools) {
    if (hideHeavyTools && HEAVY_ORCHESTRATION_TOOLS.has(tool.name) && !activatedNames.has(tool.name)) {
      continue;
    }
    if (activatedNames.has(tool.name)) {
      activeTools.push(tool);
      continue;
    }
    if (isAlwaysDeferred(tool.name)) {
      deferredTools.push(tool);
      continue;
    }
    if (!aboveThreshold || CORE_ALWAYS_ON_TOOLS.has(tool.name)) {
      activeTools.push(tool);
    } else {
      deferredTools.push(tool);
    }
  }
  activeTools.sort((a, b) => a.name.localeCompare(b.name));
  deferredTools.sort((a, b) => a.name.localeCompare(b.name));
  const deferredCatalog = deferredTools.map((t) => ({
    name: t.name,
    summary: summarizeDescription(t.description),
  }));
  return {
    activeTools,
    deferredTools,
    deferredCatalog,
    deferredActive: deferredTools.length > 0,
  };
}

export function formatDeferredToolCatalog(catalog: readonly DeferredToolCatalogEntry[]): string {
  if (catalog.length === 0) return '';
  const lines = [
    '## Additional tools (load on demand via `ToolSearch`)',
    'To keep context compact, the following permitted tools have deferred schemas. Call `ToolSearch({ query: "..." })` or `ToolSearch({ names: ["ToolName"] })` to inspect their full parameter schemas when needed (or call directly if parameters are already known):',
  ];
  for (const entry of catalog) {
    lines.push(entry.summary ? `- \`${entry.name}\`: ${entry.summary}` : `- \`${entry.name}\``);
  }
  return lines.join('\n');
}

export function searchDeferredTools(
  allTools: readonly ToolSpec[],
  params: { query?: string; names?: string[]; limit?: number },
): ToolSpec[] {
  const limit = Math.max(1, Math.min(25, Math.floor(params.limit ?? 10)));
  const byName = new Map(allTools.map((t) => [t.name, t]));
  const picked: ToolSpec[] = [];
  const seen = new Set<string>();

  if (Array.isArray(params.names) && params.names.length > 0) {
    const lowerMap = new Map(allTools.map((t) => [t.name.toLowerCase(), t]));
    for (const rawName of params.names) {
      const name = String(rawName ?? '').trim();
      if (!name) continue;
      const found = byName.get(name) ?? lowerMap.get(name.toLowerCase());
      if (found && !seen.has(found.name)) {
        seen.add(found.name);
        picked.push(found);
      }
    }
    if (picked.length >= limit || !params.query?.trim()) {
      return picked.slice(0, limit);
    }
  }

  const query = String(params.query ?? '').trim().toLowerCase();
  if (!query) {
    return picked.length > 0
      ? picked.slice(0, limit)
      : [...allTools].sort((a, b) => a.name.localeCompare(b.name)).slice(0, limit);
  }

  const tokens = query.split(/[\s,._:/-]+/).filter((t) => t.length > 0);
  const scored: Array<{ tool: ToolSpec; score: number }> = [];
  for (const tool of allTools) {
    if (seen.has(tool.name)) continue;
    const nameLower = tool.name.toLowerCase();
    const descLower = (tool.description ?? '').toLowerCase();
    const props = (tool.parameters as { properties?: Record<string, unknown> } | undefined)?.properties;
    const propKeys = props && typeof props === 'object' ? Object.keys(props).join(' ').toLowerCase() : '';

    let score = 0;
    if (nameLower === query) score += 100;
    else if (nameLower.includes(query)) score += 40;
    if (descLower.includes(query)) score += 20;
    for (const tok of tokens) {
      if (nameLower.includes(tok)) score += 12;
      if (descLower.includes(tok)) score += 5;
      if (propKeys.includes(tok)) score += 3;
    }
    if (score > 0) scored.push({ tool, score });
  }
  scored.sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name));
  for (const item of scored) {
    if (picked.length >= limit) break;
    picked.push(item.tool);
  }
  return picked;
}

import type { ToolSpec } from '../providers/types.js';

/**
 * Dual-channel deferred tool registry & keyword-based ToolSearch.
 *
 * Design principles:
 * - High-frequency everyday tools (chat, voice, images, video, notes, memory, search,
 *   box file/shell/surgical editing, subagents) stay ALWAYS-ON so daily turns never pay a
 *   ToolSearch round-trip.
 * - Heavy visual/GUI/browser tools (`computer_*`, `box_gui_action`, `box_screenshot`,
 *   `box_request_takeover`, `box_browser_*`, `oasis_*`) are deferred on the main thread
 *   (and pre-activated for `computerUse` / `browserUse` specialist workers) to keep per-turn
 *   active schemas lean.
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
  'canvas_create',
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
  'ManageMemory',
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
  'search_transcripts',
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
  // Lightweight subagents
  'DispatchWorkerTask',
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
 * Specialist toolsets pre-activated for dedicated non-fork subagents so they get
 * their GUI or browser schemas on step 1 with zero ToolSearch round-trip.
 */
export const COMPUTER_USE_SPECIALIST_TOOLS: ReadonlySet<string> = new Set([
  'computer_observe',
  'computer_act',
  'computer_zoom',
  'computer_window',
  'computer_driver',
  'computer_displays',
  'computer_permissions',
  'box_screenshot',
  'box_gui_action',
  'box_request_takeover',
]);

export const BROWSER_USE_SPECIALIST_TOOLS: ReadonlySet<string> = new Set([
  'box_browser_navigate',
  'box_browser_snapshot',
  'box_browser_act',
  'box_browser_eval',
  'box_browser_tabs',
  'box_browser_console',
  'oasis_browse',
  'oasis_act',
  'oasis_print_pdf',
  'oasis_render_png',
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
  'ListPlugins',
  'ManagePlugin',
  'HostSystemInfo',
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

function extractBracketedGroup(text: string | undefined): string | null {
  const match = /^\[([^\]]+)\]/.exec(String(text ?? '').trim());
  const label = match?.[1]?.trim();
  return label ? label : null;
}

const BUILTIN_GROUP_PATTERNS: ReadonlyArray<{ group: string; pattern: RegExp }> = [
  { group: 'Desktop / CUA', pattern: /^computer_/ },
  { group: 'Box GUI & Browser', pattern: /^(?:box_(?:screenshot|gui_action|request_takeover|browser_)|Copy(?:To|From)Box$)/ },
  { group: 'Oasis Browser', pattern: /^oasis_/ },
  { group: 'Canvas', pattern: /^canvas_/ },
  {
    group: 'Routines & Scheduling',
    pattern: /^(?:(?:List|Create|Update|Delete|Inspect)Routines?$|(?:Create|Update|Delete)Routine$|SetRoutineEnabled$|InspectRoutineSchedule$|proactive_schedule_hint$)/,
  },
  {
    group: 'Agents, Skills & Plugins',
    pattern: /^(?:(?:Create|Update|Delete)Agent$|Update(?:Profile|Avatar)$|(?:Update|Delete|Propose)Skill(?:Update)?$|ListPlugins$|ManagePlugin$|request_connector_auth$|HostSystemInfo$)/,
  },
  {
    group: 'Orchestration & Jobs',
    pattern: /^(?:ManagePlan$|ManageGoal$|RunRalphLoop$|TeamTasks$|RunWorkflow$|(?:List|Read|Stop)BackgroundJobs?$|DispatchWorkerTask$|CheckWorkerStatus$|MessageWorker$|CancelWorker$)/,
  },
  {
    group: 'Vault & Utilities',
    pattern: /^(?:vault_|Mcp(?:List|Read)|(?:List|Rollback)TurnFiles?$|search_transcripts$|TransferVoiceCall$|EndVoiceCall$|StartTeachRecording$|StopTeachRecording$)/,
  },
];

const BUILTIN_GROUP_ORDER = BUILTIN_GROUP_PATTERNS.map((p) => p.group);

const BUILTIN_KEYWORD_GROUP_BOOSTS: ReadonlyArray<{ groups: readonly string[]; pattern: RegExp }> = [
  { groups: ['Desktop / CUA', 'Box GUI & Browser'], pattern: /^(?:desktop|cua|gui|screen|screenshot|window|click|mouse|keyboard)$/ },
  { groups: ['Box GUI & Browser', 'Oasis Browser'], pattern: /^(?:browser|cdp|tab|tabs|oasis|webpage)$/ },
  { groups: ['Canvas'], pattern: /^(?:canvas|dashboard)$/ },
  { groups: ['Routines & Scheduling'], pattern: /^(?:routine|routines|cron|schedule|reminder)$/ },
  { groups: ['Agents, Skills & Plugins'], pattern: /^(?:plugin|plugins|skill|skills|agent|agents|profile|avatar)$/ },
  { groups: ['Orchestration & Jobs'], pattern: /^(?:plan|goal|workflow|ralph|job|jobs|worker|background)$/ },
  { groups: ['Vault & Utilities'], pattern: /^(?:vault|secret|secrets|mcp|transcript|transcripts|rollback|voice|teach)$/ },
];

export function inferBuiltinToolGroup(toolName: string): string | null {
  for (const { group, pattern } of BUILTIN_GROUP_PATTERNS) {
    if (pattern.test(toolName)) return group;
  }
  return null;
}

export function formatDeferredToolCatalog(catalog: readonly DeferredToolCatalogEntry[]): string {
  if (catalog.length === 0) return '';
  // Built-in names are already descriptive. Keep external summaries for small
  // catalogs without duplicating several KiB of built-in prose on every turn.
  const compactExternal = catalog.length > 60;
  const grouped = new Map<string, DeferredToolCatalogEntry[]>();
  const builtinGrouped = new Map<string, DeferredToolCatalogEntry[]>();
  const ungrouped: DeferredToolCatalogEntry[] = [];
  for (const entry of catalog) {
    const group = extractBracketedGroup(entry.summary);
    if (group) {
      if (!compactExternal) {
        ungrouped.push(entry);
        continue;
      }
      const list = grouped.get(group);
      if (list) list.push(entry);
      else grouped.set(group, [entry]);
      continue;
    }
    const builtinGroup = inferBuiltinToolGroup(entry.name);
    if (builtinGroup) {
      const list = builtinGrouped.get(builtinGroup);
      if (list) list.push(entry);
      else builtinGrouped.set(builtinGroup, [entry]);
    } else {
      ungrouped.push(entry);
    }
  }

  const lines = [
    `## Additional tools (${catalog.length} deferred — load on demand via \`ToolSearch\`)`,
    'Load schemas via `ToolSearch({ query: "GroupName" })` or `ToolSearch({ names: ["ToolName"] })`. Call directly if parameters are known.',
  ];
  const sortedGroups = [...grouped.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  for (const [group, entries] of sortedGroups) {
    const sample = entries
      .slice(0, 6)
      .map((e) => `\`${e.name}\``)
      .join(', ');
    const suffix = entries.length > 6 ? ', …' : '';
    const countLabel = entries.length === 1 ? '1 tool' : `${entries.length} tools`;
    lines.push(
      `- **[${group}]** (${countLabel}) — e.g. ${sample}${suffix} (call \`ToolSearch({ query: "${group}" })\` to load schemas)`,
    );
  }
  for (const builtinGroup of BUILTIN_GROUP_ORDER) {
    const entries = builtinGrouped.get(builtinGroup);
    if (!entries || entries.length === 0) continue;
    const names = entries.map((e) => `\`${e.name}\``).join(', ');
    const countLabel = entries.length === 1 ? '1 tool' : `${entries.length} tools`;
    lines.push(`- **${builtinGroup}** (${countLabel}): ${names}`);
  }
  if (!compactExternal) {
    for (const entry of ungrouped) {
      lines.push(entry.summary ? `- \`${entry.name}\`: ${entry.summary}` : `- \`${entry.name}\``);
    }
  } else if (ungrouped.length > 0) {
    const sample = ungrouped
      .slice(0, 30)
      .map((e) => `\`${e.name}\``)
      .join(', ');
    const suffix = ungrouped.length > 30 ? ', …' : '';
    const countLabel = ungrouped.length === 1 ? '1 tool' : `${ungrouped.length} tools`;
    lines.push(`- **Other** (${countLabel}): ${sample}${suffix}`);
  }
  return lines.join('\n');
}

export function searchDeferredTools(
  allTools: readonly ToolSpec[],
  params: { query?: string; names?: string[]; limit?: number; activeNames?: ReadonlySet<string> },
): ToolSpec[] {
  const defaultLimit = Array.isArray(params.names) && params.names.length > 5 ? Math.min(12, params.names.length) : 5;
  const limit = Math.max(1, Math.min(12, Math.floor(params.limit ?? defaultLimit)));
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
  const boostedBuiltinGroups = new Set<string>();
  for (const tok of tokens) {
    for (const entry of BUILTIN_KEYWORD_GROUP_BOOSTS) {
      if (entry.pattern.test(tok)) {
        for (const g of entry.groups) boostedBuiltinGroups.add(g);
      }
    }
  }
  const scored: Array<{ tool: ToolSpec; score: number }> = [];
  for (const tool of allTools) {
    if (seen.has(tool.name)) continue;
    if (tool.name === 'ToolSearch' && query !== 'toolsearch') continue;
    const nameLower = tool.name.toLowerCase();
    const descLower = (tool.description ?? '').toLowerCase();
    const bracketedGroup = extractBracketedGroup(tool.description);
    const groupLower = bracketedGroup?.toLowerCase() ?? '';
    const builtinGroup = bracketedGroup ? null : inferBuiltinToolGroup(tool.name);
    const builtinGroupLower = builtinGroup?.toLowerCase() ?? '';
    const props = (tool.parameters as { properties?: Record<string, unknown> } | undefined)?.properties;
    const propKeys = props && typeof props === 'object' ? Object.keys(props).join(' ').toLowerCase() : '';

    let score = 0;
    if (nameLower === query) score += 100;
    else if (nameLower.includes(query)) score += 40;
    if (groupLower.length >= 2 && (groupLower === query || groupLower.includes(query) || query.includes(groupLower))) {
      score += 55;
    } else if (builtinGroup && boostedBuiltinGroups.has(builtinGroup)) {
      score += 20;
    } else if (
      builtinGroupLower.length >= 2 &&
      (builtinGroupLower === query || builtinGroupLower.includes(query) || query.includes(builtinGroupLower))
    ) {
      score += 20;
    }
    if (descLower.includes(query)) score += 20;
    for (const tok of tokens) {
      if (nameLower.includes(tok)) score += 12;
      if (groupLower && groupLower.includes(tok)) score += 22;
      if (descLower.includes(tok)) score += 5;
      if (propKeys.includes(tok)) score += 3;
    }
    if (score > 0 && params.activeNames && !params.activeNames.has(tool.name)) {
      score += 15;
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

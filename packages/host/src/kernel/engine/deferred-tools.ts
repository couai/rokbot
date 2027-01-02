import { sanitizeConnectorToolName } from '../../connectors/tool-names.js';
import type { ToolSpec } from '../providers/types.js';
import { MEMORY_WRITE_TOOLS } from './memory-capability.js';

/**
 * Dual-channel deferred tool registry & keyword-based ToolSearch.
 *
 * Design principles:
 * - The core set is the default for large catalogs. Stable conversation settings
 *   can defer more schemas without changing permissions or direct calls.
 * - In large catalogs, forms, document rendering, advanced patch/shell
 *   options and worker controls load on demand. Direct permitted calls never activate schemas.
 * - Heavy visual/GUI/browser tools (`computer_*`, `box_gui_action`, `box_screenshot`,
 *   `box_request_takeover`, `box_browser_*`, `oasis_*`) are deferred on the main thread
 *   (and pre-activated for `computerUse` / `browserUse` specialist workers) to keep per-turn
 *   active schemas lean.
 * - Heavy engineering orchestration tools (`ManagePlan`, `ManageGoal`, `RunRalphLoop`,
 *   `TeamTasks`, `RunWorkflow`, background job administration) are deferred by default
 *   (even for small toolsets) so models do not over-engineer simple requests, and are
 *   completely hidden on pure companion/concise chat bots with `boxMode=none`.
 * - `ReadSpilledOutput` stays ALWAYS-ON so spilling a large tool output never mutates the
 *   active `tools` array mid-conversation and never invalidates KV prompt caches.
 */
export const CORE_ALWAYS_ON_TOOLS: ReadonlySet<string> = new Set([
  // Core communication, voice & rich media
  'SendToUser',
  'send_file',
  'SendVoiceNote',
  'CallUser',
  'GenerateImage',
  'GenerateVideo',
  'TranscribeAudio',
  'canvas_create',
  // Bot-to-bot & group chat coordination
  'message_agent',
  'ListAgents',
  'CreateGroupChat',
  'ListGroupBots',
  'ReadGroupChat',
  'PostToGroupChat',
  'ManageGroupMembers',
  // Memory, notes, docs & tracked tasks (parent contexts; workers disable writes via memoryCapabilityFor('worker'))
  'RecallMemory',
  'UpdateMemory',
  'ManageMemory',
  'CreateTrackedTasks',
  'UpdateTrackedTasks',
  'doc_extract_text',
  'WriteNote',
  'DeleteNote',
  'search_transcripts',
  // Web & search
  'WebSearch',
  'WebFetch',
  // Box / local execution & surgical editing
  'box_exec',
  'box_read_file',
  'box_read_files',
  'box_write_file',
  'box_edit_file',
  'box_apply_edits',
  'box_list_files',
  'box_glob',
  'box_grep',
  // Lightweight subagents
  'DispatchWorkerTask',
  'Task',
  'spawn_subagent',
  // Meta & skills
  'ToolSearch',
  'ReadSpilledOutput',
  'load_skill',
  // Demo compatibility
  'demo_calculator',
  'generate_demo_image',
]);

const GROUP_TOOLS = /^(?:CreateGroupChat|ListGroupBots|ReadGroupChat|PostToGroupChat|ManageGroupMembers)$/;
const MEMORY_TOOLS = /^(?:Recall|Update|Manage)Memory$/;
const DIRECT_CHAT_ON_DEMAND = new Set([
  'CreateTrackedTasks', 'UpdateTrackedTasks',
  'GenerateVideo', 'TranscribeAudio', 'doc_extract_text', 'DeleteNote',
]);
export const WORKSPACE_ON_DEMAND = new Set([
  'Task', 'spawn_subagent', 'DispatchWorkerTask', 'GenerateImage', 'SendVoiceNote', 'CallUser',
  'canvas_create', 'WebSearch', 'WebFetch', 'WriteNote', 'ListAgents', 'message_agent', 'search_transcripts',
]);

const builtin = (t: ToolSpec) => !t.source || t.source === 'builtin';
export const isCoreWorkspaceTool = (t: ToolSpec) =>
  builtin(t) && t.name.startsWith('box_') && CORE_ALWAYS_ON_TOOLS.has(t.name);

export const WORKSPACE_EDIT_TOOLS: readonly string[] = ['box_apply_edits', 'box_apply_patch', 'box_edit_file', 'box_write_file'];
const WORKSPACE_EDIT_TOOL_SET: ReadonlySet<string> = new Set(WORKSPACE_EDIT_TOOLS);

export const WORKSPACE_READ_TOOLS: readonly string[] = [
  'box_read_file',
  'box_read_files',
  'box_list_files',
  'box_glob',
  'box_grep',
];
const WORKSPACE_READ_FILE_SET: ReadonlySet<string> = new Set(['box_read_file', 'box_read_files']);
const WORKSPACE_SEARCH_TOOL_SET: ReadonlySet<string> = new Set(['box_list_files', 'box_glob', 'box_grep']);

function classifyWorkspaceCapabilities(tools: readonly ToolSpec[]): {
  hasReadFile: boolean;
  hasSearch: boolean;
  hasEdit: boolean;
  hasShellOrGui: boolean;
} {
  let hasReadFile = false;
  let hasSearch = false;
  let hasEdit = false;
  let hasShellOrGui = false;
  for (const t of tools) {
    if (t.source === 'computer') {
      hasShellOrGui = true;
      continue;
    }
    if (!builtin(t)) continue;
    if (t.name === 'box_exec' || t.name === 'await_shell' || t.name === 'box_gui_action') {
      hasShellOrGui = true;
    } else if (WORKSPACE_EDIT_TOOL_SET.has(t.name)) {
      hasEdit = true;
    } else if (WORKSPACE_READ_FILE_SET.has(t.name)) {
      hasReadFile = true;
    } else if (WORKSPACE_SEARCH_TOOL_SET.has(t.name)) {
      hasSearch = true;
    }
  }
  return { hasReadFile, hasSearch, hasEdit, hasShellOrGui };
}

/** Use resolved capabilities, never the user's wording or an external namesake. */
export function hasFileOnlyWorkspace(tools: readonly ToolSpec[]): boolean {
  const { hasEdit, hasShellOrGui } = classifyWorkspaceCapabilities(tools);
  return hasEdit && !hasShellOrGui;
}

/** True when a workspace exposes read + search file tools without edit, shell, or GUI access. */
export function hasReadOnlyWorkspace(tools: readonly ToolSpec[]): boolean {
  const { hasReadFile, hasSearch, hasEdit, hasShellOrGui } = classifyWorkspaceCapabilities(tools);
  return hasReadFile && hasSearch && !hasEdit && !hasShellOrGui;
}

/** True for both file-only (read-write) and read-only codebase workspaces without shell or GUI access. */
export function hasCompactWorkspace(tools: readonly ToolSpec[]): boolean {
  const { hasReadFile, hasSearch, hasEdit, hasShellOrGui } = classifyWorkspaceCapabilities(tools);
  return (hasEdit || (hasReadFile && hasSearch)) && !hasShellOrGui;
}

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

export const MANAGED_SHELL_JOB_TOOLS: ReadonlySet<string> = new Set([
  'ReadBackgroundJob',
  'StopBackgroundJob',
]);

export const WORKER_CONTROL_TOOLS: ReadonlySet<string> = new Set([
  'CheckWorkerStatus',
  'MessageWorker',
  'CancelWorker',
]);

export const MANAGED_SHELL_CONTROL_TOOLS: ReadonlySet<string> = new Set([
  ...MANAGED_SHELL_JOB_TOOLS,
  ...WORKER_CONTROL_TOOLS,
]);

/**
 * Utility tools that stay deferred until needed via ToolSearch or explicit activation.
 */
export const ALWAYS_DEFERRED_UTILITY_TOOLS: ReadonlySet<string> = new Set([
  'ListPlugins',
  'ManagePlugin',
  'HostSystemInfo',
  'DiagnoseUsage',
  'DiagnoseLatencyAndCache',
  'DiagnoseSystemHealth',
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
  /** Number of canonical base tools before any session-activated tail tools. */
  baseToolCount: number;
  deferredTools: ToolSpec[];
  deferredCatalog: DeferredToolCatalogEntry[];
  deferredActive: boolean;
}

const WHITESPACE_RUN_RE = /\s+/g;
const SENTENCE_BOUNDARY_RE = /(?<=[.!?。！？])\s+/;
const BRACKETED_GROUP_RE = /^\[([^\]]+)\]/;
const CAMEL_SPLIT_RE = /([a-z])([A-Z])/g;
const NON_WORD_RE = /[^\p{L}\p{N}]+/u;
const SINGULAR_RE = /^([a-z]{3,})s$/;

function summarizeDescription(raw: string): string {
  const cleaned = String(raw ?? '').replace(WHITESPACE_RUN_RE, ' ').trim();
  if (!cleaned) return '';
  const firstSentence = cleaned.split(SENTENCE_BOUNDARY_RE)[0] ?? cleaned;
  return firstSentence.length > 96 ? `${firstSentence.slice(0, 95)}…` : firstSentence;
}

export function compareToolNames(a: ToolSpec, b: ToolSpec): number {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/** Sort only the base. The activation set records discovery order, even across catalog refreshes. */
export function sessionToolOrder(
  base: ToolSpec[], activated: ReadonlySet<string>, additions: ReadonlyMap<string, ToolSpec>,
): ToolSpec[] {
  base.sort(compareToolNames);
  for (const name of activated) {
    const tool = additions.get(name);
    if (tool) base.push(tool);
  }
  return base;
}

export interface DeferredPartitionOptions {
  enabled?: boolean;
  threshold?: number;
  hideHeavyTools?: boolean;
  managedShell?: boolean;
  memoryEnabled?: boolean;
  memoryWriteEnabled?: boolean;
  isGroup?: boolean;
}

export function partitionDeferredTools(
  allTools: ToolSpec[],
  activatedNames: ReadonlySet<string>,
  opts: DeferredPartitionOptions = {},
): PartitionedToolsResult {
  const threshold = opts.threshold ?? 45;
  const envEnabled = process.env.ROKBOT_DEFERRED_TOOLS !== '0';
  const enabled = opts.enabled ?? envEnabled;
  const hideHeavyTools = opts.hideHeavyTools === true;

  const isAlwaysDeferred = (name: string): boolean =>
    HEAVY_ORCHESTRATION_TOOLS.has(name) ||
    SPILL_ON_DEMAND_TOOLS.has(name) ||
    ALWAYS_DEFERRED_UTILITY_TOOLS.has(name);

  const isFilteredOutByPolicy = (tool: ToolSpec): boolean =>
    (hideHeavyTools && HEAVY_ORCHESTRATION_TOOLS.has(tool.name) && !activatedNames.has(tool.name)) ||
    (opts.memoryWriteEnabled === false && builtin(tool) && MEMORY_WRITE_TOOLS.has(tool.name));

  if (!enabled) {
    const filtered = allTools.filter((t) => !isFilteredOutByPolicy(t));
    const activeTools = [...filtered].sort(compareToolNames);
    return {
      activeTools,
      baseToolCount: activeTools.length,
      deferredTools: [],
      deferredCatalog: [],
      deferredActive: false,
    };
  }

  const aboveThreshold = allTools.length > threshold;
  // Keep Task and DispatchWorkerTask active, deferring spawn_subagent.
  const deferredLauncher = 'spawn_subagent';
  // Single pass over allTools to resolve workspace & discovery capabilities.
  let hasBoxExec = false;
  let hasToolSearch = false;
  let hasWorkspaceEdit = false;
  let hasWorkspaceReadFile = false;
  let hasWorkspaceSearch = false;
  let hasShellOrGui = false;
  for (const t of allTools) {
    if (t.source === 'computer') {
      hasShellOrGui = true;
      continue;
    }
    if (!builtin(t)) continue;
    if (t.name === 'box_exec') {
      hasBoxExec = true;
      hasShellOrGui = true;
    } else if (t.name === 'await_shell' || t.name === 'box_gui_action') {
      hasShellOrGui = true;
    } else if (t.name === 'ToolSearch') {
      hasToolSearch = true;
    } else if (WORKSPACE_EDIT_TOOL_SET.has(t.name)) {
      hasWorkspaceEdit = true;
    } else if (WORKSPACE_READ_FILE_SET.has(t.name)) {
      hasWorkspaceReadFile = true;
    } else if (WORKSPACE_SEARCH_TOOL_SET.has(t.name)) {
      hasWorkspaceSearch = true;
    }
  }
  // Host shells can auto-promote a long-running command. Offer its read-only
  // result consumer alongside the producer, just as we do for spilled output.
  const offerJobReader = Boolean(opts.managedShell && hasBoxExec);
  // Base this on stable Host capabilities, never the wording of the latest
  // prompt. Keep direct calls and explicit discovery available.
  const restrictedWorkspace = aboveThreshold && hasToolSearch && opts.managedShell &&
    opts.isGroup === false && (hasWorkspaceEdit || (hasWorkspaceReadFile && hasWorkspaceSearch)) && !hasShellOrGui;
  const activeTools: ToolSpec[] = [];
  const additions = new Map<string, ToolSpec>();
  const deferredTools: ToolSpec[] = [];
  for (const tool of allTools) {
    if (isFilteredOutByPolicy(tool)) {
      continue;
    }
    const onDemand = builtin(tool) && (
      (opts.memoryEnabled === false && MEMORY_TOOLS.test(tool.name)) ||
      tool.name === deferredLauncher ||
      (restrictedWorkspace && WORKSPACE_ON_DEMAND.has(tool.name)) ||
      (opts.isGroup === false && (
        (hasToolSearch && GROUP_TOOLS.test(tool.name)) ||
        (aboveThreshold && (GROUP_TOOLS.test(tool.name) || DIRECT_CHAT_ON_DEMAND.has(tool.name)))
      ))
    );
    const autoActivateControlTool =
      offerJobReader &&
      builtin(tool) &&
      (MANAGED_SHELL_JOB_TOOLS.has(tool.name) ||
        (opts.isGroup !== true && WORKER_CONTROL_TOOLS.has(tool.name)));
    if (autoActivateControlTool ||
        (!onDemand && !isAlwaysDeferred(tool.name) && (!aboveThreshold || CORE_ALWAYS_ON_TOOLS.has(tool.name)))) {
      activeTools.push(tool);
    } else if (activatedNames.has(tool.name)) {
      additions.set(tool.name, tool);
    } else {
      deferredTools.push(tool);
    }
  }
  const baseToolCount = activeTools.length;
  sessionToolOrder(activeTools, activatedNames, additions);
  deferredTools.sort(compareToolNames);
  const deferredCatalog = deferredTools.map((t) => ({
    name: t.name,
    summary: summarizeDescription(t.description),
  }));
  return {
    activeTools,
    baseToolCount,
    deferredTools,
    deferredCatalog,
    deferredActive: deferredTools.length > 0,
  };
}

function extractBracketedGroup(text: string | undefined): string | null {
  const match = BRACKETED_GROUP_RE.exec(String(text ?? '').trim());
  const label = match?.[1]?.trim();
  return label ? label : null;
}

const BUILTIN_GROUP_PATTERNS: ReadonlyArray<{ group: string; pattern: RegExp }> = [
  { group: 'Desktop / CUA', pattern: /^computer_/ },
  { group: 'Box GUI & Browser', pattern: /^(?:box_(?:screenshot|gui_action|request_takeover|browser_)|Copy(?:To|From)Box$)/ },
  { group: 'Oasis Browser', pattern: /^oasis_/ },
  { group: 'External ACP Agents', pattern: /^acp_/ },
  { group: 'Canvas', pattern: /^canvas_/ },
  { group: 'Forms & Rendering', pattern: /^(?:emit_(?:widget|user_form)|render_(?:card|pdf)|ReactToMessage)$/ },
  { group: 'Media & Documents', pattern: /^(?:GenerateImage|GenerateVideo|SendVoiceNote|TranscribeAudio|ListAttachments|doc_extract_text)$/ },
  { group: 'Web', pattern: /^(?:WebSearch|WebFetch)$/ },
  { group: 'Group chat', pattern: GROUP_TOOLS },
  { group: 'Notes', pattern: /^(?:ListNotes|ReadNote|WriteNote|SearchNotes|DeleteNote)$/ },
  { group: 'Memory', pattern: MEMORY_TOOLS },
  { group: 'Tasks', pattern: /^(?:List|Create|Update)TrackedTasks$/ },
  { group: 'Files & Workspace', pattern: /^(?:box_(?:send_file|apply_patch|mkdir)|ListTurnFileChanges|RollbackTurnFiles)$/ },
  { group: 'Shell', pattern: /^(?:await_shell|box_exec)$/ },
  {
    group: 'Routines & Scheduling',
    pattern: /^(?:(?:List|Create|Update|Delete|Inspect)Routines?$|SetRoutineEnabled$|InspectRoutineSchedule$|proactive_schedule_hint$)/,
  },
  {
    group: 'Agents, Skills & Plugins',
    pattern: /^(?:(?:List|Create|Update|Delete)Agents?$|message_agent$|Update(?:Profile|Avatar)$|(?:Update|Delete|Propose)Skill(?:Update)?$|ListPlugins$|ManagePlugin$|request_connector_auth$|HostSystemInfo$|Diagnose(?:Usage|LatencyAndCache|SystemHealth)$)/,
  },
  {
    group: 'Orchestration & Jobs',
    pattern: /^(?:Task|ManagePlan|ManageGoal|RunRalphLoop|TeamTasks|RunWorkflow|(?:List|Read|Stop)BackgroundJobs?|DispatchWorkerTask|CheckWorkerStatus|MessageWorker|CancelWorker|(?:spawn|await|stop|message|steer)_subagent|list_subagents|wake_parent|group_broadcast_note)$/,
  },
  {
    group: 'Vault & Utilities',
    pattern: /^(?:vault_|Mcp(?:List|Read)|library_list$|notes_(?:list|save)$|search_transcripts$|CallUser$|TransferVoiceCall$|EndVoiceCall$|StartTeachRecording$|StopTeachRecording$)/,
  },
];

const BUILTIN_GROUP_ORDER = BUILTIN_GROUP_PATTERNS.map((p) => p.group);

const BUILTIN_KEYWORD_GROUP_BOOSTS: ReadonlyArray<{ groups: readonly string[]; pattern: RegExp }> = [
  { groups: ['Desktop / CUA', 'Box GUI & Browser'], pattern: /^(?:desktop|cua|gui|screen|screenshot|window|click|mouse|keyboard)$/ },
  { groups: ['Box GUI & Browser', 'Oasis Browser'], pattern: /^(?:browser|cdp|tab|tabs|oasis|webpage)$/ },
  { groups: ['External ACP Agents'], pattern: /^(?:acp|claude|codex|gemini|opencode|agy|external)$/ },
  { groups: ['Canvas'], pattern: /^(?:canvas|dashboard)$/ },
  { groups: ['Forms & Rendering'], pattern: /^(?:widget|form|forms|rendering)$/ },
  { groups: ['Shell'], pattern: /^(?:shell)$/ },
  { groups: ['Files & Workspace'], pattern: /^(?:rollback|patch)$/ },
  { groups: ['Routines & Scheduling'], pattern: /^(?:routine|routines|cron|schedule|reminder)$/ },
  { groups: ['Agents, Skills & Plugins'], pattern: /^(?:plugin|plugins|skill|skills|agent|agents|profile|avatar)$/ },
  { groups: ['Orchestration & Jobs'], pattern: /^(?:plan|goal|workflow|ralph|job|jobs|worker|background)$/ },
  { groups: ['Vault & Utilities'], pattern: /^(?:vault|secret|secrets|mcp|transcript|transcripts|voice|call|phone|dial|teach)$/ },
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
    `## Additional tools (${catalog.length} on demand)`,
    'Only load extras via `ToolSearch({names})` or `ToolSearch({query})` before calling when active tools cannot complete the task.',
  ];
  const sortedGroups = [...grouped.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  for (const [group, entries] of sortedGroups) {
    const sample = entries.slice(0, 6).map(e => `\`${e.name}\``).join(' ');
    lines.push(entries.length <= 6
      ? `**[${group}]** ${sample}`
      : `**[${group}]** (${entries.length} tools) ${sample} … \`ToolSearch({ query: "${group}" })\``);
  }
  for (const builtinGroup of BUILTIN_GROUP_ORDER) {
    const entries = builtinGrouped.get(builtinGroup);
    if (!entries || entries.length === 0) continue;
    const names = entries.map(e => `\`${e.name}\``).join(' ');
    lines.push(`**${builtinGroup}** ${names}`);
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

const NON_SHELL_QUERY_RE = /^(?:workflows?|ralph|loops?|workers?|subagents?|agents?|routines?|plans?|goals?|teams?|tracked|tasks?|notes?|plugins?|memory|canvas|browsers?|oasis|desktop|cua|triggers?|attachments?|images?|videos?|audio|voice|calls?|widgets?|forms?|cards?|pdfs?|vault|groups?|git|skills?|mcp|jobs?|acp|patch|files?|folders?|dirs?)$/i;
const SHELL_QUERY_RE = /^(?:shell|bash|zsh|sh|terminal|cmd|commands?|exec|execute|process|cli|powershell|box_exec|await_shell|box_shell|run_shell|run_command|box_run_command)$/i;

/**
 * Identify searches whose primary intent is local shell/command execution so
 * environments without shell tools never fall back to worker or job schemas.
 */
export function isShellCommandSearchQuery(
  rawQuery: string,
  allToolNames?: ReadonlySet<string>,
): boolean {
  const query = String(rawQuery ?? '').trim().toLowerCase();
  if (!query) return false;
  if (/^(?:run|shell|bash|terminal|exec)$/.test(query)) return true;
  const tokens = query.split(/[\s,._:/-]+/).filter(Boolean);
  if (tokens.length === 0) return false;
  const identifiers = query.split(/[^\p{L}\p{N}_-]+/u).filter(Boolean);
  for (const ident of identifiers) {
    if (allToolNames?.has(ident) && ident !== 'box_exec' && ident !== 'await_shell') {
      return false;
    }
  }
  let sawShellToken = false;
  for (const tok of tokens) {
    if (NON_SHELL_QUERY_RE.test(tok)) return false;
    if (SHELL_QUERY_RE.test(tok)) sawShellToken = true;
  }
  if (sawShellToken) return true;
  return tokens[0] === 'run' && tokens.some((tok) => /^(?:node|tests?|script|scripts|code|suite)$/.test(tok));
}

const RESTRICTED_ADMIN_AGENT_TOOLS: ReadonlySet<string> = new Set([
  'CreateAgent',
  'UpdateAgent',
  'DeleteAgent',
]);

function allowsHeavyOrAdminCandidate(toolName: string, tokens: readonly string[], identifiers: ReadonlySet<string>): boolean {
  if (identifiers.has(toolName.toLowerCase())) return true;
  if (HEAVY_ORCHESTRATION_TOOLS.has(toolName)) {
    return tokens.some((t) => /^(?:plans?|goals?|ralph|loops?|teams?|workflows?|jobs?|background|orchestrat\w*)$/.test(t));
  }
  if (RESTRICTED_ADMIN_AGENT_TOOLS.has(toolName)) {
    return tokens.some((t) => /^(?:create|update|delete|new|remove)$/.test(t));
  }
  return true;
}

export function searchDeferredTools(
  allTools: readonly ToolSpec[],
  params: { query?: string; names?: string[]; limit?: number; activeNames?: ReadonlySet<string> },
): ToolSpec[] {
  const defaultLimit = Array.isArray(params.names) && params.names.length > 5 ? Math.min(12, params.names.length) : 5;
  const limit = Math.max(1, Math.min(12, Math.floor(params.limit ?? defaultLimit)));
  const byName = new Map<string, ToolSpec>();
  const lowerMap = new Map<string, ToolSpec>();
  for (const t of allTools) {
    byName.set(t.name, t);
    lowerMap.set(t.name.toLowerCase(), t);
  }
  const picked: ToolSpec[] = [];
  const seen = new Set<string>();

  const pickNames = (names: string[]) => {
    if (picked.length >= limit) return;
    for (const rawName of names) {
      const name = String(rawName ?? '').trim();
      if (!name) continue;
      let found = byName.get(name) ?? lowerMap.get(name.toLowerCase());
      if (!found) {
        const sanitized = sanitizeConnectorToolName(name);
        if (sanitized !== name) {
          found = byName.get(sanitized) ?? lowerMap.get(sanitized.toLowerCase());
        }
      }
      if (!found) {
        const suffix = `] ${name}`;
        let uniqueMatch: ToolSpec | undefined;
        let ambiguous = false;
        for (const t of allTools) {
          const desc = String(t.description ?? '');
          const idx = desc.indexOf(suffix);
          if (idx < 0) continue;
          const end = idx + suffix.length;
          if (end !== desc.length && desc.charCodeAt(end) !== 58 /* ':' */) continue;
          if (uniqueMatch) {
            ambiguous = true;
            break;
          }
          uniqueMatch = t;
        }
        if (!ambiguous && uniqueMatch) {
          found = uniqueMatch;
        }
      }
      if (found && !seen.has(found.name)) {
        seen.add(found.name);
        picked.push(found);
        if (picked.length >= limit) break;
      }
    }
  };
  if (Array.isArray(params.names)) {
    pickNames(params.names);
    if (picked.length === limit) return picked;
  }

  const rawQuery = String(params.query ?? '').trim();
  if (!rawQuery) return picked;
  // Tool lists, including the common select: syntax, are exact lookups. A
  // missing or disallowed identifier must not activate a similar tool.
  const selection = rawQuery.replace(/^select\s*:\s*/i, '');
  const names = selection.split(/[\s,]+/).filter(Boolean);
  if (selection !== rawQuery || names.every(name => lowerMap.has(name.toLowerCase()) || /^box_\w+$/i.test(name)) ||
      (selection.includes(',') && names.some(name => lowerMap.has(name.toLowerCase())))) {
    pickNames(names);
    return picked;
  }

  const query = rawQuery.toLowerCase();
  const tokens = [...new Set(query.split(/[\s,._:/-]+/).filter(Boolean))];
  const identifiers = new Set(query.split(/[^\p{L}\p{N}_-]+/u).filter(Boolean));
  const singular = (term: string) => term.replace(SINGULAR_RE, '$1');
  const keywords = [...new Set(tokens.map(singular))];
  // A workspace operation already in the request beats incidental mentions
  // in other tools' prose (e.g. a job reader that can grep its output).
  const ready = allTools.filter(t => {
    if (!params.activeNames?.has(t.name) || !isCoreWorkspaceTool(t)) return false;
    const parts = t.name.slice(4).split('_').map(singular);
    return keywords.length > 0 && keywords.every(word => parts.includes(word));
  });
  if (ready.length) {
    // An exact advertised group (e.g. a connector named Files) takes priority.
    const group = allTools.filter(t => extractBracketedGroup(t.description)?.toLowerCase() === query);
    pickNames((group.length ? group : ready).map(t => t.name));
    return picked;
  }
  const boostedBuiltinGroups = new Set<string>();
  for (const tok of tokens) {
    for (const entry of BUILTIN_KEYWORD_GROUP_BOOSTS) {
      if (entry.pattern.test(tok)) {
        for (const g of entry.groups) boostedBuiltinGroups.add(g);
      }
    }
  }
  const allToolNamesLower = new Set(allTools.map((t) => t.name.toLowerCase()));
  const commandQuery = isShellCommandSearchQuery(query, allToolNamesLower);
  const singleWord = /^[a-z0-9]+$/.test(query);
  const scored: Array<{ tool: ToolSpec; score: number }> = [];
  for (const tool of allTools) {
    if (seen.has(tool.name)) continue;
    if (tool.name === 'ToolSearch') continue;
    // Command lookups shouldn't promote job administration, workflows, workers
    // or unrelated file tools just because they mention "shell" or "run".
    if (commandQuery && (!tool.source || tool.source === 'builtin')) {
      if (tool.name === 'box_exec' || tool.name === 'await_shell') scored.push({ tool, score: 100 });
      continue;
    }
    if (!allowsHeavyOrAdminCandidate(tool.name, tokens, identifiers)) {
      continue;
    }
    const nameLower = tool.name.toLowerCase();
    const descLower = (tool.description ?? '').toLowerCase();
    const bracketedGroup = extractBracketedGroup(tool.description);
    const groupLower = bracketedGroup?.toLowerCase() ?? '';
    const builtinGroup = bracketedGroup ? null : inferBuiltinToolGroup(tool.name);
    const builtinGroupLower = builtinGroup?.toLowerCase() ?? '';
    const props = (tool.parameters as { properties?: Record<string, unknown> } | undefined)?.properties;
    const keys = props && typeof props === 'object' ? Object.keys(props).join(' ') : '';
    const propKeys = keys.toLowerCase();

    // Match whole words ("test" isn't "latest"). Keep explicit identifiers,
    // connector names and domain aliases discoverable, but don't treat a
    // "worker" lookup as a request for every job, plan and workflow schema.
    const domainAlias = builtinGroup && boostedBuiltinGroups.has(builtinGroup) &&
      (builtinGroup === 'Desktop / CUA' || builtinGroup === 'Box GUI & Browser' ||
       builtinGroup === 'Oasis Browser' || builtinGroup === 'Routines & Scheduling' || builtinGroup === 'Canvas');
    const needsWords = singleWord
      ? !domainAlias && groupLower !== query && !nameLower.split(/[^a-z0-9]+/).includes(query)
      : keywords.length > 1 && !identifiers.has(nameLower) && !nameLower.includes(query) && !descLower.includes(query) &&
        !(groupLower && query.includes(groupLower)) && builtinGroupLower !== query;
    if (needsWords) {
      const terms = new Set(`${tool.name} ${tool.description} ${keys}`
        .replace(CAMEL_SPLIT_RE, '$1 $2').toLowerCase().split(NON_WORD_RE).map(singular));
      const minMatches = Math.min(2, keywords.length);
      let hits = 0;
      for (const token of keywords) {
        if (terms.has(token) && ++hits >= minMatches) break;
      }
      if (hits < minMatches) continue;
    }

    let score = 0;
    if (identifiers.has(nameLower)) score += 100;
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
  scored.sort((a, b) => b.score - a.score || compareToolNames(a.tool, b.tool));
  for (const item of scored) {
    if (picked.length >= limit) break;
    picked.push(item.tool);
  }
  return picked;
}

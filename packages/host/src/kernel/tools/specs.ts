import { CUA_DRIVER_TOOLS } from '../../connectors/catalog.js';
import { registerToolHints } from '../engine/tool-hints.js';
import type { ToolSpec } from '../providers/types.js';
import { CORE_KERNEL_TOOL_SPECS } from './specs-core.js';
import { EXTENDED_KERNEL_TOOL_SPECS } from './specs-box-and-collab.js';

export const KERNEL_TOOL_SPECS: ToolSpec[] = [
  ...CORE_KERNEL_TOOL_SPECS,
  ...EXTENDED_KERNEL_TOOL_SPECS,
];

let builtinToolHintsRegistered = false;

/** Register declarative context-pruning and image-retention hints for built-in kernel tools. */
export function registerBuiltinToolHints(): void {
  if (builtinToolHintsRegistered) return;
  builtinToolHintsRegistered = true;

  for (const name of ['box_screenshot', 'box_gui_action', 'computer_observe', 'computer_zoom', 'computer_act']) {
    registerToolHints(name, { pruningPolicy: 'ephemeral-snapshot', imagePolicy: 'high-res-ui' });
  }
  for (const name of [
    'box_browser_snapshot',
    'box_browser_act',
    'box_browser_navigate',
    'box_browser_console',
    'oasis_browse',
    'oasis_act',
  ]) {
    registerToolHints(name, { pruningPolicy: 'ephemeral-snapshot' });
  }
  for (const name of [
    'RecallMemory',
    'UpdateMemory',
    'ManageMemory',
    'search_transcripts',
    'ListTrackedTasks',
    'CreateTrackedTasks',
    'UpdateTrackedTasks',
    'ListAgents',
    'CreateAgent',
    'CreateGroupChat',
    'HostSystemInfo',
    'DiagnoseUsage',
    'DiagnoseLatencyAndCache',
    'DiagnoseSystemHealth',
    'ReadSpilledOutput',
    'ToolSearch',
    'load_skill',
    'ManageGoal',
    'ManagePlan',
    'TeamTasks',
  ]) {
    registerToolHints(name, { pruningPolicy: 'keep' });
  }
  for (const name of ['box_read_file', 'box_read_files', 'box_exec', 'box_grep', 'WebFetch', 'WebSearch', 'doc_extract_text', 'box_browser_eval']) {
    registerToolHints(name, { pruningPolicy: 'default' });
  }
}

export const CUA_TOOL_PREFIX = 'plg_cua_driver_';

export const CUA_KERNEL_TOOL_SPECS: ToolSpec[] = CUA_DRIVER_TOOLS.map((t) => ({
  name: `${CUA_TOOL_PREFIX}${t.name}`,
  description: t.description,
  parameters: t.inputSchema ?? { type: 'object', properties: {} },
  readOnlyHint: t.readOnlyHint ?? false,
}));

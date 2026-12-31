import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CORE_ALWAYS_ON_TOOLS,
  formatDeferredToolCatalog,
  hasCompactWorkspace,
  hasFileOnlyWorkspace,
  hasReadOnlyWorkspace,
  inferBuiltinToolGroup,
  isShellCommandSearchQuery,
  MANAGED_SHELL_CONTROL_TOOLS,
  partitionDeferredTools,
  searchDeferredTools,
  WORKSPACE_ON_DEMAND,
} from '../src/kernel/engine/deferred-tools.js';
import type { ToolSpec } from '../src/kernel/providers/types.js';
import { KERNEL_TOOL_SPECS } from '../src/kernel/tools.js';
import { DEMO_ONLY_TOOL_NAMES } from '../src/kernel/tools/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function tool(name: string, extra: Partial<ToolSpec> = {}): ToolSpec {
  return {
    name,
    description: extra.description ?? `${name} description.`,
    parameters: extra.parameters ?? { type: 'object', properties: {} },
    ...(extra.source ? { source: extra.source } : {}),
  };
}

describe('deferred-tools unit coverage', () => {
  it('detects file-only workspaces in a single pass across builtin and computer tools', () => {
    expect(hasFileOnlyWorkspace([tool('box_read_file'), tool('box_edit_file')])).toBe(true);
    expect(hasFileOnlyWorkspace([tool('box_read_file')])).toBe(false);
    expect(hasFileOnlyWorkspace([tool('box_edit_file'), tool('box_exec')])).toBe(false);
    expect(hasFileOnlyWorkspace([tool('box_edit_file'), tool('await_shell')])).toBe(false);
    expect(hasFileOnlyWorkspace([tool('box_edit_file'), tool('box_gui_action')])).toBe(false);
    expect(hasFileOnlyWorkspace([tool('box_edit_file'), tool('computer_act', { source: 'computer' })])).toBe(false);
    // Connector-sourced box_exec does not mark a builtin file-only workspace as having Host shell
    expect(hasFileOnlyWorkspace([tool('box_edit_file'), tool('box_exec', { source: 'connector' })])).toBe(true);
  });

  it('groups all WORKSPACE_ON_DEMAND and kernel deferred built-ins cleanly without verbose ungrouped lines', () => {
    expect(inferBuiltinToolGroup('WriteNote')).toBe('Notes');
    expect(inferBuiltinToolGroup('ListAgents')).toBe('Agents, Skills & Plugins');
    expect(inferBuiltinToolGroup('message_agent')).toBe('Agents, Skills & Plugins');
    expect(inferBuiltinToolGroup('CreateRoutine')).toBe('Routines & Scheduling');
    expect(inferBuiltinToolGroup('ListRoutines')).toBe('Routines & Scheduling');

    for (const name of WORKSPACE_ON_DEMAND) {
      expect(inferBuiltinToolGroup(name), `${name} must belong to a builtin group`).not.toBeNull();
    }

    const fileOnlyCatalog = KERNEL_TOOL_SPECS.filter(
      (s) =>
        !DEMO_ONLY_TOOL_NAMES.has(s.name) &&
        s.name !== 'box_exec' &&
        s.name !== 'await_shell' &&
        s.name !== 'box_gui_action',
    );
    const partitioned = partitionDeferredTools(fileOnlyCatalog, new Set(), {
      enabled: true,
      managedShell: true,
      isGroup: false,
      memoryEnabled: true,
    });
    const text = formatDeferredToolCatalog(partitioned.deferredCatalog);
    expect(text).toContain('Only load extras via `ToolSearch({names})` or `ToolSearch({query})` before calling when active tools cannot complete the task.');
    expect(text).toContain('**Notes**');
    expect(text).toContain('`WriteNote`');
    expect(text).toContain('**Agents, Skills & Plugins**');
    expect(text).toContain('`ListAgents`');
    expect(text).toContain('`message_agent`');
    expect(text).not.toContain('- `WriteNote`:');
    expect(text).not.toContain('- `ListAgents`:');
    expect(text).not.toContain('- `message_agent`:');
  });

  it('keeps deferredTools deterministically sorted by code-unit order and preserves activation tail order', () => {
    const tools: ToolSpec[] = [
      ...Array.from(CORE_ALWAYS_ON_TOOLS, (name) => tool(name)),
      tool('zeta_tool'),
      tool('AlphaTool'),
      tool('beta_tool'),
    ];
    const cold = partitionDeferredTools(tools, new Set(), { enabled: true, threshold: 10 });
    expect(cold.deferredTools.map((t) => t.name)).toEqual(['AlphaTool', 'beta_tool', 'spawn_subagent', 'zeta_tool']);

    const warm = partitionDeferredTools(tools, new Set(['zeta_tool', 'AlphaTool']), { enabled: true, threshold: 10 });
    expect(warm.activeTools.slice(-2).map((t) => t.name)).toEqual(['zeta_tool', 'AlphaTool']);
    expect(warm.deferredTools.map((t) => t.name)).toEqual(['beta_tool', 'spawn_subagent']);
  });

  it('keeps ReadSpilledOutput and managed shell control tools active on Turn 0', () => {
    const tools: ToolSpec[] = [
      ...Array.from(CORE_ALWAYS_ON_TOOLS, (name) => tool(name)),
      ...Array.from(MANAGED_SHELL_CONTROL_TOOLS, (name) => tool(name)),
      tool('ManagePlan'),
    ];
    const part = partitionDeferredTools(tools, new Set(), {
      enabled: true,
      threshold: 10,
      managedShell: true,
      isGroup: false,
    });
    const activeNames = new Set(part.activeTools.map((t) => t.name));
    expect(activeNames.has('ReadSpilledOutput')).toBe(true);
    for (const name of MANAGED_SHELL_CONTROL_TOOLS) {
      expect(activeNames.has(name), `${name} should be active`).toBe(true);
    }
    expect(activeNames.has('ManagePlan')).toBe(false);
  });

  it('resolves unique bracketed description aliases while rejecting ambiguous ones and respects limit', () => {
    const specs: ToolSpec[] = [
      tool('conn_a_op', { description: '[ConnA] original.op: Perform unique op', source: 'connector' }),
      tool('conn_b_dup', { description: '[ConnB] dup.op: First duplicate', source: 'connector' }),
      tool('conn_c_dup', { description: '[ConnC] dup.op: Second duplicate', source: 'connector' }),
      tool('BetaAction', { description: 'Handle sync item', source: 'connector' }),
      tool('alpha_action', { description: 'Handle sync item', source: 'connector' }),
    ];

    expect(searchDeferredTools(specs, { names: ['original.op'] }).map((t) => t.name)).toEqual(['conn_a_op']);
    expect(searchDeferredTools(specs, { names: ['dup.op'] })).toEqual([]);
    expect(searchDeferredTools(specs, { query: 'sync item', limit: 2 }).map((t) => t.name)).toEqual([
      'BetaAction',
      'alpha_action',
    ]);
    expect(searchDeferredTools(specs, { names: ['conn_a_op', 'BetaAction'], limit: 1 }).map((t) => t.name)).toEqual([
      'conn_a_op',
    ]);
  });

  it('keeps multi-word shell searches from falsely activating workers/orchestration when shell is denied', () => {
    const fileOnly = KERNEL_TOOL_SPECS.filter(
      (s) =>
        !DEMO_ONLY_TOOL_NAMES.has(s.name) &&
        s.name !== 'box_exec' &&
        s.name !== 'await_shell' &&
        s.name !== 'box_gui_action',
    );
    expect(inferBuiltinToolGroup('box_apply_patch')).toBe('Files & Workspace');
    expect(inferBuiltinToolGroup('await_shell')).toBe('Shell');
    for (const q of [
      'run shell command node test',
      'run shell command execute node test',
      'bash terminal execute command shell',
      'run node test command execute process',
    ]) {
      expect(isShellCommandSearchQuery(q), q).toBe(true);
      expect(searchDeferredTools(fileOnly, { query: q }), q).toEqual([]);
    }
    expect(isShellCommandSearchQuery('run workflow')).toBe(false);
    expect(searchDeferredTools(fileOnly, { query: 'run workflow' }).map((t) => t.name)).toEqual(['RunWorkflow']);
    const workerMatches = searchDeferredTools(fileOnly, { query: 'worker' }).map((t) => t.name);
    expect(workerMatches).toContain('DispatchWorkerTask');
    expect(workerMatches).not.toContain('CreateAgent');
    expect(workerMatches).not.toContain('RunRalphLoop');
    expect(workerMatches).not.toContain('ManagePlan');
    expect(workerMatches).not.toContain('ListBackgroundJobs');
  });

  it('preserves hasFileOnlyWorkspace contract while unifying read-only workspace detection, deferral, and prompt sections', () => {
    const readOnlySet = [tool('box_read_file'), tool('box_read_files'), tool('box_list_files'), tool('box_glob'), tool('box_grep')];
    const readWriteSet = [...readOnlySet, tool('box_edit_file'), tool('box_apply_edits')];

    // Preserved hasFileOnlyWorkspace contract
    expect(hasFileOnlyWorkspace([tool('box_read_file')])).toBe(false);
    expect(hasFileOnlyWorkspace(readOnlySet)).toBe(false);
    expect(hasFileOnlyWorkspace(readWriteSet)).toBe(true);

    // hasReadOnlyWorkspace and hasCompactWorkspace require both file-read and search tools (single box_read_file stays general-chat)
    expect(hasReadOnlyWorkspace([tool('box_read_file')])).toBe(false);
    expect(hasReadOnlyWorkspace(readOnlySet)).toBe(true);
    expect(hasReadOnlyWorkspace(readWriteSet)).toBe(false);
    expect(hasReadOnlyWorkspace([...readOnlySet, tool('box_exec')])).toBe(false);
    expect(hasReadOnlyWorkspace([...readOnlySet, tool('await_shell')])).toBe(false);
    expect(hasReadOnlyWorkspace([...readOnlySet, tool('box_gui_action')])).toBe(false);
    expect(hasReadOnlyWorkspace([...readOnlySet, tool('computer_act', { source: 'computer' })])).toBe(false);
    expect(hasReadOnlyWorkspace([...readOnlySet, tool('box_exec', { source: 'connector' })])).toBe(true);
    expect(hasReadOnlyWorkspace([tool('WebSearch')])).toBe(false);

    expect(hasCompactWorkspace([tool('box_read_file')])).toBe(false);
    expect(hasCompactWorkspace(readOnlySet)).toBe(true);
    expect(hasCompactWorkspace(readWriteSet)).toBe(true);
    expect(hasCompactWorkspace([...readOnlySet, tool('box_exec')])).toBe(false);
    expect(hasCompactWorkspace([tool('WebSearch')])).toBe(false);

    // partitionDeferredTools triggers restrictedWorkspace on read-only workspace toolsets identically to read-write
    const readOnlyCatalog = KERNEL_TOOL_SPECS.filter(
      (s) =>
        !DEMO_ONLY_TOOL_NAMES.has(s.name) &&
        s.name !== 'box_exec' &&
        s.name !== 'await_shell' &&
        s.name !== 'box_gui_action' &&
        s.name !== 'box_edit_file' &&
        s.name !== 'box_write_file' &&
        s.name !== 'box_apply_edits' &&
        s.name !== 'box_apply_patch',
    );
    const readOnlyPart = partitionDeferredTools(readOnlyCatalog, new Set(), {
      enabled: true,
      managedShell: true,
      isGroup: false,
      memoryEnabled: true,
    });
    const readOnlyActive = new Set(readOnlyPart.activeTools.map((t) => t.name));
    for (const deferredName of WORKSPACE_ON_DEMAND) {
      expect(readOnlyActive.has(deferredName), `${deferredName} should be deferred in read-only workspace`).toBe(false);
    }
    expect(readOnlyActive.has('box_read_file')).toBe(true);
    expect(readOnlyActive.has('box_grep')).toBe(true);

    // Prompt sections (cohort & bot-context) strip Skills/Routines/Delegation/MediaCapabilities in read-only mode
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-readonly-prompt-'));
    const server: HostServer = createHostServer({ dataDir, port: 0, forceDemoLlm: true });
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });
    const { id: userId } = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    const speaker = server.db.getAgentRecord('main')!;

    const fillerTools = Array.from({ length: 36 }, (_, i) => tool(`extra_tool_${i}`));
    const readOnlyPermitted = [
      ...readOnlySet,
      tool('ToolSearch'),
      tool('load_skill'),
      tool('CreateRoutine'),
      tool('ListRoutines'),
      tool('CreateTrackedTasks'),
      tool('DispatchWorkerTask'),
      tool('message_agent'),
      tool('SendVoiceNote'),
      tool('CallUser'),
      tool('emit_widget'),
      ...fillerTools,
    ];
    const assembled = server.kernel.prompts.assemble({
      role: 'parent',
      locale: 'en',
      speaker,
      conversation: speaker,
      userId,
      boxMode: 'host',
      boxWorkspaceRoot: '/projects/readonly',
      boxGuiAvailable: false,
      cuaAvailable: false,
      sessionCallEnabled: true,
      permittedTools: readOnlyPermitted,
      extraRuntimeSections: [{ key: 'deferred_tools', content: '## Additional tools\nCreateRoutine' }],
    });

    for (const stripped of [
      '## 11. Skills',
      '## 12. Tasks & proactive routines',
      '## 14. Decisions',
      '## 16. Delegation',
      '## 17. Teams',
      '## 19. Never send email or messages unasked',
      '## RokBot app UI & settings links',
      '## Configured media capabilities',
    ]) {
      expect(assembled.prompt, `read-only workspace should omit ${stripped}`).not.toContain(stripped);
    }
    expect(assembled.sections.some((s) => s.key === 'task_progress')).toBe(false);
    expect(assembled.sections.some((s) => s.key === 'media_capabilities')).toBe(false);
  });
});

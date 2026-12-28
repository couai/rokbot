import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { estimateTextTokens } from '../src/kernel/engine/context-cache-tracker.js';
import {
  BROWSER_USE_SPECIALIST_TOOLS,
  COMPUTER_USE_SPECIALIST_TOOLS,
  CORE_ALWAYS_ON_TOOLS,
  formatDeferredToolCatalog,
  inferBuiltinToolGroup,
  partitionDeferredTools,
  searchDeferredTools,
} from '../src/kernel/engine/deferred-tools.js';
import { COMPUTER_DRIVER_TOOL_SPEC, NATIVE_COMPUTER_TOOLS } from '../src/kernel/computer-tools.js';
import {
  buildBasePromptForRole,
  DESKTOP_CUA_PLAYBOOK,
  PromptAssembler,
} from '../src/kernel/prompt-assembler.js';
import { DEMO_ONLY_TOOL_NAMES, KERNEL_TOOL_SPECS } from '../src/kernel/tools.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import type { ToolSpec } from '../src/kernel/providers/types.js';

const cleanups: Array<{ server?: HostServer; dir?: string }> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const item = cleanups.pop()!;
    if (item.server) await item.server.stop();
    if (item.dir) fs.rmSync(item.dir, { recursive: true, force: true });
  }
});

async function startHost() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-prompt-opt-'));
  const server = createHostServer({ dataDir: dir, port: 0, forceDemoLlm: true });
  const setup = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  cleanups.push({ server, dir });
  return { dir, server, userId: setup.id };
}

describe('prompt and deferred tools optimization (#507)', () => {
  it('defers heavy CUA, Box GUI/browser, and Oasis tools by default while keeping core tools always-on', () => {
    const realKernel = KERNEL_TOOL_SPECS.filter((t) => !DEMO_ONLY_TOOL_NAMES.has(t.name));
    const allLocal = [...realKernel, ...NATIVE_COMPUTER_TOOLS, COMPUTER_DRIVER_TOOL_SPEC];

    for (const heavy of [
      ...COMPUTER_USE_SPECIALIST_TOOLS,
      'box_browser_navigate',
      'box_browser_snapshot',
      'oasis_browse',
      'oasis_act',
      'oasis_print_pdf',
      'oasis_render_png',
    ]) {
      expect(CORE_ALWAYS_ON_TOOLS.has(heavy), `${heavy} should be deferred`).toBe(false);
    }

    for (const core of [
      'SendToUser',
      'message_agent',
      'box_exec',
      'box_read_file',
      'box_edit_file',
      'box_write_file',
      'WebSearch',
      'WebFetch',
      'RecallMemory',
      'UpdateMemory',
      'ToolSearch',
      'ReadSpilledOutput',
      'load_skill',
      'Task',
      'spawn_subagent',
    ]) {
      expect(CORE_ALWAYS_ON_TOOLS.has(core), `${core} should stay always-on`).toBe(true);
    }

    const partLocal = partitionDeferredTools(allLocal, new Set(), { enabled: true });
    const localTokens = estimateTextTokens(JSON.stringify(partLocal.activeTools));
    expect(localTokens).toBeLessThan(10_000);

    const boxBrowserNames = new Set(realKernel.filter((t) => t.name.startsWith('box_browser_')).map((t) => t.name));
    const oasisNames = new Set(['oasis_browse', 'oasis_act', 'oasis_print_pdf', 'oasis_render_png']);
    const allHost = allLocal.filter(
      (t) => !boxBrowserNames.has(t.name) && t.name !== 'box_request_takeover' && !oasisNames.has(t.name),
    );
    const partHost = partitionDeferredTools(allHost, new Set(), { enabled: true });
    const hostTokens = estimateTextTokens(JSON.stringify(partHost.activeTools));
    expect(hostTokens).toBeLessThan(9_500);

    // Pre-activating specialist sets exposes GUI/browser tools on step 1 for dedicated workers
    const cuWorker = partitionDeferredTools(allLocal, COMPUTER_USE_SPECIALIST_TOOLS, { enabled: true });
    expect(cuWorker.activeTools.some((t) => t.name === 'computer_act')).toBe(true);
    expect(cuWorker.activeTools.some((t) => t.name === 'box_gui_action')).toBe(true);

    const buWorker = partitionDeferredTools(allLocal, BROWSER_USE_SPECIALIST_TOOLS, { enabled: true });
    expect(buWorker.activeTools.some((t) => t.name === 'box_browser_navigate')).toBe(true);
    expect(buWorker.activeTools.some((t) => t.name === 'oasis_browse')).toBe(true);
  });

  it('groups built-in and connector deferred tools cleanly when catalog exceeds 60 entries', () => {
    expect(inferBuiltinToolGroup('computer_act')).toBe('Desktop / CUA');
    expect(inferBuiltinToolGroup('box_browser_navigate')).toBe('Box GUI & Browser');
    expect(inferBuiltinToolGroup('oasis_browse')).toBe('Oasis Browser');
    expect(inferBuiltinToolGroup('canvas_create')).toBe('Canvas');
    expect(inferBuiltinToolGroup('CreateRoutine')).toBe('Routines & Scheduling');
    expect(inferBuiltinToolGroup('UpdateSkill')).toBe('Agents, Skills & Plugins');
    expect(inferBuiltinToolGroup('ManagePlan')).toBe('Orchestration & Jobs');
    expect(inferBuiltinToolGroup('vault_list_secrets')).toBe('Vault & Utilities');
    expect(inferBuiltinToolGroup('standalone_util')).toBeNull();

    const realKernel = KERNEL_TOOL_SPECS.filter((t) => !DEMO_ONLY_TOOL_NAMES.has(t.name));
    const allWithCua = [...realKernel, ...NATIVE_COMPUTER_TOOLS, COMPUTER_DRIVER_TOOL_SPEC];
    const mcpTools: ToolSpec[] = Array.from({ length: 200 }, (_, i) => {
      const grp = ['TickTick', 'Feishu', 'GitHub', 'Notion'][i % 4]!;
      return {
        name: `${grp.toLowerCase()}_op_${i}`,
        description: `[${grp}] Perform ${grp} operation #${i} with filter and metadata.`,
        parameters: { type: 'object', properties: { id: { type: 'string' } } },
        source: 'connector',
      };
    });

    const part = partitionDeferredTools([...allWithCua, ...mcpTools], new Set(), { enabled: true });
    expect(part.deferredCatalog.length).toBeGreaterThan(200);
    const catalogText = formatDeferredToolCatalog(part.deferredCatalog);
    expect(catalogText.length).toBeLessThan(3_500);
    expect(catalogText).toContain('**[TickTick]** (50 tools)');
    expect(catalogText).toContain('**Desktop / CUA**');
    expect(catalogText).toContain('`computer_act`');
    expect(catalogText).toContain('**Box GUI & Browser**');
    expect(catalogText).toContain('`box_browser_navigate`');
    expect(catalogText).toContain('**Oasis Browser**');
    expect(catalogText).toContain('`oasis_browse`');
    expect(catalogText).toContain('**Canvas**');
    expect(catalogText).toContain('**Routines & Scheduling**');
  });

  it('matches built-in deferred groups by keyword alias without drowning connector queries', () => {
    const specs: ToolSpec[] = [
      { name: 'ToolSearch', description: 'Search deferred tools', parameters: { type: 'object', properties: {} } },
      { name: 'computer_act', description: 'Batch desktop actions', parameters: { type: 'object', properties: {} } },
      { name: 'box_browser_navigate', description: 'Navigate page', parameters: { type: 'object', properties: {} } },
      { name: 'oasis_browse', description: 'Zero-screenshot browse', parameters: { type: 'object', properties: {} } },
      { name: 'CreateRoutine', description: 'Create scheduled task', parameters: { type: 'object', properties: {} } },
      {
        name: 'ticktick_list_tasks',
        description: '[TickTick] List desktop reminders and tasks',
        parameters: { type: 'object', properties: {} },
        source: 'connector',
      },
    ];

    const activeNames = new Set(CORE_ALWAYS_ON_TOOLS);
    const desktopHits = searchDeferredTools(specs, { query: 'desktop', activeNames });
    expect(desktopHits.some((t) => t.name === 'computer_act')).toBe(true);

    const browserHits = searchDeferredTools(specs, { query: 'browser', activeNames });
    expect(browserHits.some((t) => t.name === 'box_browser_navigate')).toBe(true);
    expect(browserHits.some((t) => t.name === 'oasis_browse')).toBe(true);

    const routineHits = searchDeferredTools(specs, { query: 'routine', activeNames });
    expect(routineHits[0]?.name).toBe('CreateRoutine');

    const connectorHits = searchDeferredTools(specs, { query: 'TickTick', activeNames });
    expect(connectorHits[0]?.name).toBe('ticktick_list_tasks');
  });

  it('compacts parent base prompt below 17.5K chars and gates DESKTOP_CUA_PLAYBOOK by live GUI/CUA capability', async () => {
    const baseParent = buildBasePromptForRole('parent');
    expect(baseParent.length).toBeLessThan(17_500);
    expect(baseParent).toContain('rokbot-office');
    expect(baseParent).toContain('rokbot-stealth');

    const hostParent = buildBasePromptForRole('parent', { boxMode: 'host', boxGuiAvailable: false });
    expect(hostParent).not.toContain('rokbot-office');
    expect(hostParent).not.toContain('rokbot-stealth');

    const noneParent = buildBasePromptForRole('parent', { boxMode: 'none' });
    expect(noneParent).toContain('## 5. Execution environment (No-Box mode)');

    const { server, userId } = await startHost();
    const agent = server.db.getAgentRecord('main')!;
    const assembler = new PromptAssembler(server.db);

    const noneAssembled = assembler.assemble({
      role: 'parent',
      speaker: agent,
      conversation: agent,
      userId,
      boxMode: 'none',
      boxGuiAvailable: false,
      cuaAvailable: false,
    });
    expect(noneAssembled.prompt).not.toContain(DESKTOP_CUA_PLAYBOOK);

    const hostHeadless = assembler.assemble({
      role: 'parent',
      speaker: agent,
      conversation: agent,
      userId,
      boxMode: 'host',
      boxGuiAvailable: false,
      cuaAvailable: false,
    });
    expect(hostHeadless.prompt).not.toContain(DESKTOP_CUA_PLAYBOOK);

    const hostWithCua = assembler.assemble({
      role: 'parent',
      speaker: agent,
      conversation: agent,
      userId,
      boxMode: 'host',
      boxGuiAvailable: false,
      cuaAvailable: true,
    });
    expect(hostWithCua.prompt).toContain(DESKTOP_CUA_PLAYBOOK);

    const hostWithGui = assembler.assemble({
      role: 'parent',
      speaker: agent,
      conversation: agent,
      userId,
      boxMode: 'host',
      boxGuiAvailable: true,
      cuaAvailable: false,
    });
    expect(hostWithGui.prompt).toContain(DESKTOP_CUA_PLAYBOOK);
  });

  it('pre-activates specialist toolsets on fresh non-fork computerUse and browserUse workers', async () => {
    const recordedTools: string[][] = [];
    const srv = http.createServer(async (req, res) => {
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const ch of req) chunks.push(ch as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          tools?: Array<{ function?: { name: string } }>;
        };
        recordedTools.push((body.tools ?? []).map((t) => t.function?.name ?? ''));
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-test',
            object: 'chat.completion.chunk',
            model: 'mock-model',
            choices: [{ index: 0, delta: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
          })}\n\ndata: [DONE]\n\n`,
        );
        res.end();
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as { port: number }).port;

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-prompt-opt-worker-'));
    const server = createHostServer({ dataDir: dir, port: 0, forceDemoLlm: false });
    cleanups.push({ server, dir });
    const setup = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    const userId = setup.id;

    try {
      server.db.saveModelConfig({
        version: 1,
        providers: [
          {
            id: 'prov-mock',
            name: 'Mock',
            apiFormat: 'openai',
            baseUrl: `http://127.0.0.1:${port}/v1`,
            apiKey: 'sk-test',
            enabled: true,
          },
        ],
        profiles: [
          {
            id: 'prof-mock',
            providerId: 'prov-mock',
            model: 'mock-model',
            label: 'Mock Model',
            contextWindowTokens: 128_000,
          },
        ],
        defaultRoute: { profileId: 'prof-mock', fallbacks: [] },
        botRoutes: {},
        scenarioRoutes: {},
      });

      const origCaps = server.boxManager.resolveExecutionCapabilitiesForAgent.bind(server.boxManager);
      server.boxManager.resolveExecutionCapabilitiesForAgent = (...args) => ({
        ...origCaps(...args),
        boxMode: 'local',
        boxAvailable: true,
        hasBoxBrowser: true,
        hasGui: true,
        hasVnc: true,
      });
      server.cuaRelay.setHostCuaProvider({
        isAvailable: () => true,
        getComputerDescriptor: () => ({
          id: 'host-local',
          label: 'Host',
          hostname: 'mac',
          platform: 'darwin',
          arch: 'arm64',
          connected: true,
          online: true,
          cuaEnabled: true,
          cuaReady: true,
          capabilities: ['cua', 'cua-v2'],
          displays: [],
          permissions: { accessibility: 'granted', screenRecording: 'granted', platform: 'darwin', canPrompt: true },
          tools: [],
          appVersion: null,
          updateChannel: null,
          updateState: 'idle',
          updateProgress: 0,
          latestVersion: null,
          updateError: null,
          updateUpdatedAtMs: null,
          lastSeenAtMs: Date.now(),
        }),
        execute: async () => ({ ok: true }),
      });

      await server.kernel.dispatchWorkerTask({
        parentAgentId: 'main',
        conversationAgentId: 'main',
        userId,
        prompt: 'Take a screenshot and click the OK button.',
        subagentType: 'computerUse',
        fork: false,
        background: false,
      });
      await server.kernel.dispatchWorkerTask({
        parentAgentId: 'main',
        conversationAgentId: 'main',
        userId,
        prompt: 'Open example.com in the browser and inspect the heading.',
        subagentType: 'browserUse',
        fork: false,
        background: false,
      });

      expect(recordedTools.length).toBeGreaterThanOrEqual(2);
      const cuTools = recordedTools[0]!;
      expect(cuTools).toContain('computer_act');
      expect(cuTools).toContain('box_gui_action');

      const buTools = recordedTools[1]!;
      expect(buTools).toContain('box_browser_navigate');
      expect(buTools).toContain('box_browser_snapshot');
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});

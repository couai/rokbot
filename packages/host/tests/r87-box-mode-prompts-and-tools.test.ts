import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildBasePromptForRole } from '../src/kernel/prompt-assembler.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

describe('Mode-aware prompts, tool schemas & descriptions across box modes and legacy migrations', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  async function setupHost(
    opts: Parameters<typeof createHostServer>[0] extends infer T ? Omit<T, 'dataDir' | 'port'> : never = {},
  ) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-r87-'));
    const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-r87-ws-'));
    const server: HostServer = createHostServer({
      dataDir: tmpDir,
      port: 0,
      forceDemoLlm: true,
      hostBoxWorkspaceDir: wsDir,
      ...opts,
    });
    server.auth.setupFirstRun({ username: 'admin', password: 'admin-password-123' });
    await server.start(false);
    const adminLogin = await fetch(`${server.url}/admin/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ username: 'admin', password: 'admin-password-123' }),
    });
    const adminCookie = (adminLogin.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    const adminUser = server.db.getUserByUsername('admin')!;

    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
      fs.rmSync(wsDir, { recursive: true, force: true });
    });

    const adminJson = async (method: string, route: string, body?: unknown) => {
      const res = await fetch(`${server.url}/admin/api${route}`, {
        method,
        headers: {
          Cookie: adminCookie,
          'Content-Type': 'application/json',
          'x-rokbot-csrf': '1',
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };

    const assembleFor = (
      agentId: string,
      conversationAgentId = agentId,
      role: 'parent' | 'automation' | 'generalPurpose' | 'computerUse' | 'browserUse' = 'parent',
    ) => {
      const speaker = server.db.getAgentRecord(agentId)!;
      const conversation = server.db.getAgentRecord(conversationAgentId)!;
      const boxAgentId = agentId !== conversationAgentId && conversation.isGroup ? agentId : conversationAgentId;
      const caps = server.boxManager.resolveExecutionCapabilitiesForAgent(boxAgentId, adminUser.id);
      return server.kernel.prompts.assemble({
        role,
        speaker,
        conversation,
        userId: adminUser.id,
        isGroup: conversation.isGroup,
        boxMode: caps.boxMode,
        boxAvailable: caps.boxAvailable,
        boxWorkspaceRoot: caps.workspaceRoot,
        boxGuiAvailable: caps.hasGui,
        boxVncAvailable: caps.hasVnc,
        boxHostname: caps.hostname,
        boxPlatform: caps.platform,
        boxArch: caps.arch,
        hostFullFs: caps.hostFullFs,
        hostAllowedRoots: caps.hostAllowedRoots,
        oasisAvailable: false,
      });
    };

    const createTestAgent = (
      id: string,
      name: string,
      extra: Partial<{ isGroup: boolean; instructions: string }> = {},
      memberIds: string[] = [],
    ) => {
      const base = server.db.getAgentRecord('main')!;
      const now = Date.now();
      server.db.insertAgent(
        {
          ...base,
          id,
          name,
          isGroup: Boolean(extra.isGroup),
          instructions: extra.instructions ?? '',
          ownerUserId: adminUser.id,
          visibility: 'private',
          createdAtMs: now,
          updatedAtMs: now,
        },
        memberIds,
      );
      return server.db.getAgentRecord(id)!;
    };

    return { tmpDir, wsDir, server, adminUser, adminCookie, adminJson, assembleFor, createTestAgent };
  }

  it('keeps full container Box prompt and tools in local/remote modes', async () => {
    const ctx = await setupHost({ boxMode: 'local' });
    const assembled = ctx.assembleFor('main');
    expect(assembled.prompt).toContain('/home/box');
    expect(assembled.prompt).toContain('box_browser_navigate');
    expect(assembled.prompt).toContain('rokbot-office');
    expect(assembled.prompt).toContain('load_skill({ skillId: "rokbot-app-ui" })');
    expect(assembled.prompt).not.toContain('rokbot://app/v1/computer/<agentId>');
    const uiSkillRes = await ctx.server.kernel.tools.execute('main', ctx.adminUser.id, 'load_skill', {
      skillId: 'rokbot-app-ui',
    });
    expect(uiSkillRes.isError).toBeFalsy();
    const uiSkillContent = String((uiSkillRes.output as { content?: string }).content ?? '');
    expect(uiSkillContent).toContain('rokbot://app/v1/computer/<agentId>');
    expect(uiSkillContent).toContain('`main`');

    const tools = ctx.server.kernel.tools.getToolsForAgent('main', { userId: ctx.adminUser.id });
    const names = tools.map((t) => t.name);
    for (const expected of [
      'box_exec',
      'box_browser_navigate',
      'box_browser_snapshot',
      'box_screenshot',
      'box_gui_action',
      'box_request_takeover',
      'CopyToBox',
      'CopyFromBox',
      'send_file',
    ]) {
      expect(names).toContain(expected);
    }
    const execSpec = tools.find((t) => t.name === 'box_exec')!;
    expect(execSpec.description).toContain('cloud computer (boxd)');
  });

  it('adapts prompt, offered tools, descriptions, and runtime guard in headless host mode', async () => {
    const ctx = await setupHost({ boxMode: 'host', hostBoxGuiEnabled: false });
    const assembled = ctx.assembleFor('main');
    expect(assembled.prompt).toContain('boxMode=host');
    expect(assembled.prompt).toContain(path.resolve(ctx.wsDir));
    expect(assembled.prompt).toContain(`${process.platform}/${process.arch}`);
    expect(assembled.prompt).toContain('NO separate Docker/Linux Box container');
    expect(assembled.prompt).toContain('Runtime environment precedence');

    // No container-only assumptions in host base/box sections
    const baseSection = assembled.sections.find((s) => s.key === 'base_prompt')?.content ?? '';
    expect(baseSection).not.toContain('rokbot-stealth');
    expect(baseSection).not.toContain('rokbot-office');
    expect(baseSection).not.toContain('cloud computer shell/browser/desktop');
    expect(baseSection).toContain('## 5. Host execution environment');
    expect(baseSection).toContain('NOT available** in `boxMode=host`');

    const tools = ctx.server.kernel.tools.getToolsForAgent('main', { userId: ctx.adminUser.id });
    const names = tools.map((t) => t.name);

    // Container browser, GUI, and unconfigured VNC takeover hidden in headless host mode
    for (const hidden of [
      'box_browser_navigate',
      'box_browser_snapshot',
      'box_browser_act',
      'box_browser_eval',
      'box_browser_tabs',
      'box_browser_console',
      'box_screenshot',
      'box_gui_action',
      'box_request_takeover',
    ]) {
      expect(names).not.toContain(hidden);
    }

    // Host shell/file tools remain available with Host-adapted descriptions
    const execSpec = tools.find((t) => t.name === 'box_exec')!;
    expect(execSpec).toBeDefined();
    expect(execSpec.description).toContain('deployment Host machine');
    expect(execSpec.description).not.toContain('cloud computer (boxd)');
    expect(execSpec.description).toContain(path.resolve(ctx.wsDir));

    const readSpec = tools.find((t) => t.name === 'box_read_file')!;
    expect(readSpec.description).toContain('Host workspace');
    expect(readSpec.description).not.toContain('cloud computer');

    const sendSpec = tools.find((t) => t.name === 'send_file')!;
    expect(sendSpec.description).toContain('Host workspace');
    expect(sendSpec.description).not.toContain('/home/box');
    expect(JSON.stringify(sendSpec.parameters)).not.toContain('/home/box');

    // Direct invocation of box_browser_* in host mode fails closed with E_NO_BOX_BROWSER
    const navRes = await ctx.server.kernel.tools.execute('main', ctx.adminUser.id, 'box_browser_navigate', {
      url: 'https://example.com',
    });
    expect(navRes.isError).toBe(true);
    expect(String((navRes.output as { error?: string }).error)).toContain('E_NO_BOX_BROWSER');
  });

  it('keeps Host batch and shell guidance aligned with permissions across discoveries and policy changes', async () => {
    const { server, adminUser: { id: userId } } = await setupHost({ boxMode: 'host', hostBoxGuiEnabled: false });
    const bot = server.db.getAgentRecord('main')!;
    const system = () => server.kernel['buildChatHistory'](bot.id, bot, { userId, pinSystemBaseline: true })[0]!.content;
    server.connectors.setBotToolPermissions(bot.id, {
      defaultLevel: 'deny',
      tools: { box_read_file: 'allow', box_read_files: 'allow', box_edit_file: 'allow', box_apply_edits: 'allow' },
    });
    const restricted = system();
    expect(restricted).toContain('Parallelize independent read-only calls in one turn');
    expect(restricted).toContain('box_read_files');
    expect(restricted).toContain('box_apply_edits');
    expect(restricted).toContain('Host shell disabled');
    expect(restricted).not.toContain('box_exec');
    const search = await server.kernel.tools.execute(bot.id, userId, 'ToolSearch', { names: ['ListTurnFileChanges'] });
    expect(search.output).toMatchObject({ activated: ['ListTurnFileChanges'] });
    expect(system()).toBe(restricted);
    server.connectors.setBotToolPermissions(bot.id, { tools: { box_exec: 'ask', box_edit_file: 'deny' } });
    const updated = system();
    expect(updated).toContain('box_exec');
    expect(updated).not.toContain('Host shell disabled');
    expect(updated).not.toContain('box_apply_edits');
    expect(updated).not.toContain('box_edit_file');
  });

  it('does not advertise a connector as a permitted Host shell in the Chinese prompt', () => {
    const prompt = buildBasePromptForRole('parent', {
      boxMode: 'host', permittedTools: [{ name: 'box_exec', source: 'connector' }, { name: 'box_read_files' }],
    }, { locale: 'zh' });
    expect(prompt).toContain('宿主机 shell 已禁用');
    expect(prompt).toContain('同一轮并行');
    expect(prompt).toContain('box_read_files');
    expect(prompt).not.toContain('box_apply_edits');
    expect(prompt).not.toContain('box_exec');
  });

  it('toggles box_request_takeover dynamically when hostVncUrl is configured and cleared', async () => {
    const ctx = await setupHost({ boxMode: 'host', hostBoxGuiEnabled: false });
    expect(ctx.server.kernel.tools.getToolsForAgent('main').map((t) => t.name)).not.toContain('box_request_takeover');
    expect(ctx.assembleFor('main').prompt).toContain('No VNC takeover stream is configured');

    await ctx.adminJson('PUT', '/box/config', { hostVncUrl: 'http://127.0.0.1:6080' });
    const toolsWithVnc = ctx.server.kernel.tools.getToolsForAgent('main');
    const takeoverSpec = toolsWithVnc.find((t) => t.name === 'box_request_takeover');
    expect(takeoverSpec).toBeDefined();
    expect(takeoverSpec!.description).toContain('deployment Host desktop');
    expect(ctx.assembleFor('main').prompt).toContain('Host VNC takeover (`box_request_takeover`) is configured');

    await ctx.adminJson('PUT', '/box/config', { hostVncUrl: '' });
    expect(ctx.server.kernel.tools.getToolsForAgent('main').map((t) => t.name)).not.toContain('box_request_takeover');
  });

  it('strips Box/cloud-computer instructions and hides Box tools in none mode', async () => {
    const ctx = await setupHost({ boxMode: 'none' });
    const assembled = ctx.assembleFor('main');
    const baseSection = assembled.sections.find((s) => s.key === 'base_prompt')?.content ?? '';
    expect(baseSection).toContain('## 5. Execution environment (No-Box mode)');
    expect(baseSection).not.toContain('Cloud computer & surgical code editing');
    expect(baseSection).not.toContain('rokbot-office');
    expect(baseSection).not.toContain('rokbot-stealth');
    expect(baseSection).not.toContain('[打开电脑](rokbot://app/v1/computer/<agentId>)');
    const noneUiSkillRes = await ctx.server.kernel.tools.execute('main', ctx.adminUser.id, 'load_skill', {
      skillId: 'rokbot-app-ui',
    });
    expect(noneUiSkillRes.isError).toBeFalsy();
    const noneUiContent = String((noneUiSkillRes.output as { content?: string }).content ?? '');
    expect(noneUiContent).not.toContain('rokbot://app/v1/computer/<agentId>');
    expect(noneUiContent).toContain('rokbot://app/v1/voice/<agentId>');
    expect(baseSection).toContain('render_pdf');
    expect(baseSection).toContain('canvas_create');
    expect(assembled.prompt).toContain('boxMode=none');
    expect(assembled.prompt).toContain('**disabled**');
    expect(assembled.prompt).toContain('Runtime environment precedence');

    const tools = ctx.server.kernel.tools.getToolsForAgent('main', { userId: ctx.adminUser.id });
    const names = tools.map((t) => t.name);
    expect(names).not.toContain('box_exec');
    expect(names).not.toContain('box_browser_navigate');
    expect(names).not.toContain('box_screenshot');
    expect(names).not.toContain('box_request_takeover');
    expect(names).not.toContain('CopyToBox');
    expect(names).not.toContain('CopyFromBox');
    expect(names).toContain('render_pdf');

    const sendSpec = tools.find((t) => t.name === 'send_file')!;
    expect(sendSpec.description).toContain('boxMode=none');
    expect(sendSpec.description).not.toContain('/home/box');
  });

  it('updates prompt and tools immediately on hot-switching global mode and per-bot bindings', async () => {
    const ctx = await setupHost({ boxMode: 'remote' });
    const botB = ctx.createTestAgent('bot-b', 'BotB');

    // Initially remote
    expect(ctx.server.kernel.tools.getToolsForAgent('main').map((t) => t.name)).toContain('box_browser_navigate');
    expect(ctx.assembleFor('main').prompt).toContain('rokbot-office');

    // Global switch -> host
    await ctx.adminJson('PUT', '/box/config', { mode: 'host', hostGuiEnabled: false });
    expect(ctx.server.kernel.tools.getToolsForAgent('main').map((t) => t.name)).not.toContain('box_browser_navigate');
    expect(ctx.server.kernel.tools.getToolsForAgent('main').map((t) => t.name)).toContain('box_exec');
    expect(ctx.assembleFor('main').prompt).toContain('boxMode=host');

    // Per-bot override -> none (does not affect main)
    await ctx.adminJson('PUT', `/bots/${botB.id}/box`, { executionBoxId: 'none' });
    expect(ctx.server.kernel.tools.getToolsForAgent(botB.id).map((t) => t.name)).not.toContain('box_exec');
    expect(ctx.assembleFor(botB.id).prompt).toContain('boxMode=none');
    expect(ctx.server.kernel.tools.getToolsForAgent('main').map((t) => t.name)).toContain('box_exec');

    // Global switch -> none
    await ctx.adminJson('PUT', '/box/config', { mode: 'none' });
    expect(ctx.server.kernel.tools.getToolsForAgent('main').map((t) => t.name)).not.toContain('box_exec');
    expect(ctx.assembleFor('main').prompt).toContain('boxMode=none');

    // Global switch -> local
    await ctx.adminJson('PUT', '/box/config', { mode: 'local' });
    expect(ctx.server.kernel.tools.getToolsForAgent('main').map((t) => t.name)).toContain('box_browser_navigate');
    expect(ctx.assembleFor('main').prompt).toContain('boxMode=local');
    // BotB still pinned to none until reset
    expect(ctx.server.kernel.tools.getToolsForAgent(botB.id).map((t) => t.name)).not.toContain('box_exec');

    await ctx.adminJson('PUT', `/bots/${botB.id}/box`, { executionBoxId: 'default' });
    expect(ctx.server.kernel.tools.getToolsForAgent(botB.id).map((t) => t.name)).toContain('box_browser_navigate');
  });

  it('applies live mode adaptation to legacy-migrated bots, customized prompt revisions, and subagents', async () => {
    const ctx = await setupHost({ boxMode: 'host', hostBoxGuiEnabled: false });

    // Simulate a legacy-migrated bot whose instructions & memory still mention Docker /home/box
    const legacyBot = ctx.createTestAgent('legacy-bot', 'LegacyBot', {
      instructions: 'Previously ran inside Docker Box at /home/box with rokbot-office.',
    });
    ctx.server.db.setAgentMemory(legacyBot.id, 'Old scripts live under /home/box/scripts.');

    // Simulate an existing customized base prompt revision persisted in prompt-settings.json
    const defaultParent = ctx.server.kernel.prompts.settingsStore.list().find((p) => p.role === 'parent')!;
    const customized = buildBasePromptForRole('parent').replace(
      'You are RokBot, a warm, concise, capable personal AI assistant.',
      'You are RokBot (Legacy Customized Edition), a warm, concise, capable personal AI assistant.',
    );
    ctx.server.kernel.prompts.settingsStore.save(defaultParent.id, { content: customized });

    const hostAssembled = ctx.assembleFor(legacyBot.id);
    expect(hostAssembled.prompt).toContain('Legacy Customized Edition');
    expect(hostAssembled.prompt).toContain('boxMode=host');
    expect(hostAssembled.prompt).toContain('Runtime environment precedence');
    const hostBase = hostAssembled.sections.find((s) => s.key === 'base_prompt')?.content ?? '';
    expect(hostBase).not.toContain('rokbot-office');
    expect(hostBase).not.toContain('rokbot-stealth');
    expect(hostBase).toContain('## 5. Host execution environment');

    // Subagent roles adapt dynamically too
    const cuHost = ctx.assembleFor(legacyBot.id, legacyBot.id, 'computerUse');
    expect(cuHost.prompt).toContain('NO separate Docker/Linux Box container');
    expect(cuHost.prompt).toContain('headless');
    const buHost = ctx.assembleFor(legacyBot.id, legacyBot.id, 'browserUse');
    expect(buHost.prompt).toContain('NOT available');

    // Hot-switch to none -> customized prompt & subagents adapt immediately without restart
    await ctx.adminJson('PUT', '/box/config', { mode: 'none' });
    const noneAssembled = ctx.assembleFor(legacyBot.id);
    expect(noneAssembled.prompt).toContain('Legacy Customized Edition');
    expect(noneAssembled.prompt).toContain('boxMode=none');
    const noneBase = noneAssembled.sections.find((s) => s.key === 'base_prompt')?.content ?? '';
    expect(noneBase).toContain('## 5. Execution environment (No-Box mode)');
    expect(noneBase).not.toContain('Cloud computer & surgical code editing');

    const cuNone = ctx.assembleFor(legacyBot.id, legacyBot.id, 'computerUse');
    expect(cuNone.prompt).toContain('**disabled**');
    expect(cuNone.prompt).toContain('boxMode=none');
  });

  it('aligns tools and prompt using the group speaker binding', async () => {
    const ctx = await setupHost({ boxMode: 'local' });
    const speaker = ctx.createTestAgent('speaker-a', 'SpeakerA');
    const group = ctx.createTestAgent('no-box-group', 'NoBoxGroup', { isGroup: true }, [speaker.id]);

    // Group defaults to local, speaker is pinned to host; group execution/tools/prompt all follow speaker
    await ctx.adminJson('PUT', `/bots/${speaker.id}/box`, { executionBoxId: 'host' });

    const groupTools = ctx.server.kernel.tools.getToolsForAgent(speaker.id, {
      conversationAgentId: group.id,
      userId: ctx.adminUser.id,
    });
    expect(groupTools.map((t) => t.name)).not.toContain('box_browser_navigate');
    expect(groupTools.find((t) => t.name === 'box_exec')?.description).toContain('deployment Host machine');

    const groupPrompt = ctx.assembleFor(speaker.id, group.id);
    expect(groupPrompt.prompt).toContain('boxMode=host');
    expect(groupPrompt.sections.find((s) => s.key === 'base_prompt')?.content ?? '').toContain(
      '## 5. Host execution environment',
    );
  });
});

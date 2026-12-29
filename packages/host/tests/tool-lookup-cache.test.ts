import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearHostGuiCapabilityCache } from '../src/box/host-os-drivers.js';
import { TOOL_LOOKUP_CACHE_LIMIT } from '../src/kernel/tools/tool-lookup.js';
import { DEMO_ONLY_TOOL_NAMES } from '../src/kernel/tools/types.js';
import { formatDeferredToolCatalog, partitionDeferredTools, searchDeferredTools } from '../src/kernel/engine/deferred-tools.js';
import { sortToolsDeterministically } from '../src/kernel/providers/canonical-json.js';
import type { FetchLike } from '../src/kernel/providers/types.js';
import { getPluginEngine } from '../src/plugins/engine.js';
import { createHostServer } from '../src/server/app.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length) await cleanups.pop()!();
});

function setup(fetchImpl?: FetchLike) {
  const dataDir = fs.mkdtempSync(path.join(process.cwd(), '.tmp-tool-lookup-'));
  const server = createHostServer({
    dataDir, port: 0, forceDemoLlm: true, boxMode: 'host', hostBoxGuiEnabled: false,
    hostBoxWorkspaceDir: path.join(dataDir, 'workspace'),
    linkPreviewLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    fetchImpl: fetchImpl ?? (async () => new Response('', { status: 404 })),
  });
  cleanups.push(async () => {
    await server.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const { id: userId } = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  const runner = server.kernel.tools;
  const tools = () => runner.getToolsForAgent('main', { userId });
  const names = () => tools().map((t) => t.name);
  return { server, runner, tools, names, userId };
}

describe('ToolRunner resolved tool catalogs', () => {
  it('pairs managed shell output with a permitted producer and keeps the initial schema compact', () => {
    const { server, tools } = setup();
    const active = () => partitionDeferredTools(
      tools().filter(t => !DEMO_ONLY_TOOL_NAMES.has(t.name)), new Set(), { managedShell: true },
    ).activeTools;
    const initial = active();
    expect(initial.map(t => t.name)).toContain('ReadBackgroundJob');
    const wire = sortToolsDeterministically(initial, 'session').map(spec => ({ type: 'function', function: spec }));
    expect(Buffer.byteLength(JSON.stringify(wire))).toBeLessThanOrEqual(16_000);
    server.connectors.setBotToolPermissions('main', { tools: { ReadBackgroundJob: 'deny' } });
    expect(active().map(t => t.name)).not.toContain('ReadBackgroundJob');
    server.connectors.setBotToolPermissions('main', {
      tools: { ReadBackgroundJob: 'allow', box_exec: 'deny', await_shell: 'deny' },
    });
    expect(tools().map(t => t.name)).toContain('ReadBackgroundJob');
    expect(active().map(t => t.name)).not.toContain('ReadBackgroundJob');
  });

  it('keeps named tools and plural keywords discoverable in phrases', () => {
    const { tools } = setup();
    const matches = (query: string) => searchDeferredTools(tools(), { query }).map(t => t.name);
    expect(matches('find ListPlugins')).toContain('ListPlugins');
    expect(matches('install plugins')).toContain('ManagePlugin');
    expect(matches('list plugin')).toContain('ListPlugins');
    expect(matches('ListPlugins')).toEqual(['ListPlugins']);
  });

  it('preserves a plan schema position across discoveries and removes only implicit activations on exit', async () => {
    const { server, runner, userId } = setup();
    const active = () => [...runner.getHooks().getActivatedDeferredToolsFn!('main')];
    server.kernel.planMode.enter('main');
    expect(active()).toEqual(['ManagePlan']);
    await runner.execute('main', userId, 'ToolSearch', { names: ['ListPlugins'] });
    expect(active()).toEqual(['ManagePlan', 'ListPlugins']);
    server.kernel.planMode.exit('main');
    expect(active()).toEqual(['ListPlugins']);
    server.kernel.planMode.enter('main');
    await runner.execute('main', userId, 'ToolSearch', { names: ['ManagePlan'] });
    server.kernel.planMode.exit('main');
    expect(active()).toEqual(['ListPlugins', 'ManagePlan']);
  });

  it('keeps speculative and worker searches local, and ignores weak matches for unavailable commands', async () => {
    const { server, runner, tools, userId } = setup();
    // A file-only workspace has no alternate shell or desktop execution surface.
    server.connectors.setBotToolPermissions('main', {
      defaultLevel: 'deny',
      tools: {
        box_grep: 'allow', box_glob: 'allow', box_list_files: 'allow', box_read_files: 'allow',
        box_apply_edits: 'allow', box_read_file: 'allow', box_write_file: 'allow', box_apply_patch: 'allow',
        box_edit_file: 'allow', box_mkdir: 'allow', box_exec: 'deny', await_shell: 'deny',
      },
    });
    const active = () => runner.getHooks().getActivatedDeferredToolsFn!('main');
    const sessionTools = partitionDeferredTools(tools(), active()).activeTools;
    const staged = await runner.execute('main', userId, 'ToolSearch', { query: 'TeamTasks' }, { sessionTools });
    expect(staged.output).toMatchObject({ activated: ['TeamTasks'] });
    for (const query of ['run shell command', 'box_exec', 'box_exec shell run command', '']) {
      const result = await runner.execute('main', userId, 'ToolSearch', { query });
      expect(result.output, query).toMatchObject({ found: false, activated: [] });
    }
    expect([...active()]).toEqual([]);
  });

  it('keeps the initial Host wire under budget and only activates requested schemas', async () => {
    const { server, runner, tools, userId } = setup();
    const partition = () => partitionDeferredTools(
      tools().filter(t => !DEMO_ONLY_TOOL_NAMES.has(t.name)),
      runner.getHooks().getActivatedDeferredToolsFn!('main'), { enabled: true },
    );
    const cold = partition();
    const wire = sortToolsDeterministically(cold.activeTools).map(spec => ({ type: 'function', function: spec }));
    expect(Buffer.byteLength(JSON.stringify(wire))).toBeLessThanOrEqual(16_000);
    const offered = wire.map(t => t.function.name);
    expect(offered).toEqual(expect.arrayContaining([
      'box_read_files', 'box_apply_edits', 'ReadSpilledOutput', 'ToolSearch', 'CreateTrackedTasks', 'UpdateTrackedTasks',
      'DispatchWorkerTask',
    ]));
    const catalog = formatDeferredToolCatalog(cold.deferredCatalog);
    for (const name of ['emit_user_form', 'emit_widget', 'box_apply_patch', 'render_pdf', 'ReactToMessage', 'box_mkdir']) {
      expect(offered).not.toContain(name);
      expect(catalog).toContain(`\`${name}\``);
    }
    const result = await runner.execute('main', userId, 'ToolSearch', { names: ['emit_user_form'] });
    expect(result.output).toMatchObject({ activated: ['emit_user_form'] });
    const warm = partition().activeTools;
    expect(warm.filter(t => !offered.includes(t.name))).toEqual([cold.deferredTools.find(t => t.name === 'emit_user_form')]);
    expect(warm.filter(t => t.name !== 'emit_user_form')).toEqual(cold.activeTools);
    const names = warm.map(t => t.name);
    expect(names).toEqual([...offered, 'emit_user_form']);
    expect(sortToolsDeterministically(warm, 'session').map(t => t.name)).toEqual(names);
    expect(sortToolsDeterministically(warm).map(t => t.name)).toEqual([...names].sort());
    expect(sortToolsDeterministically(warm, 'session').map(t => t.name)).toEqual(names);
    server.connectors.setBotToolPermissions('main', { tools: { emit_user_form: 'deny' } });
    expect(partition().activeTools.map(t => t.name)).not.toContain('emit_user_form');
  });

  it('refreshes batch listings on constituent permission and workspace changes', () => {
    const { server, names } = setup();
    const batches = () => names().filter(n => n === 'box_read_files' || n === 'box_apply_edits');
    expect(batches()).toHaveLength(2);
    server.connectors.setBotToolPermissions('main', {
      tools: { conn_box__box_read_file: 'deny', box__box_edit_file: 'deny' },
    });
    expect(batches()).toEqual(['box_apply_edits']);
    server.connectors.setBotToolPermissions('main', { tools: { box_write_file: 'deny' } });
    expect(batches()).toEqual([]);
    server.connectors.setBotToolPermissions('main', { tools: { box_write_file: 'allow', box_read_file: 'allow' } });
    expect(batches()).toHaveLength(2);
    server.boxManager.updateConfig({ mode: 'local' });
    expect(batches()).toEqual([]);
    server.boxManager.setBotBinding('main', 'none');
    expect(batches()).toEqual([]);
  });

  it('skips resolution on primed hits, preserves byte order and isolates mutable list copies', () => {
    const { server, runner, tools } = setup();
    const resolve = vi.spyOn(server.connectors, 'listEnabledConnectorTools');
    const first = tools();
    const wire = sortToolsDeterministically(first);
    const expected = JSON.stringify(wire);
    const selected = first.slice(2, 8);
    first.reverse().pop();
    wire.shift();
    const hits = Array.from({ length: 80 }, () => {
      const start = performance.now();
      tools();
      return performance.now() - start;
    });
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(sortToolsDeterministically(tools()))).toBe(expected);
    expect(sortToolsDeterministically(selected)).toEqual(sortToolsDeterministically(structuredClone(selected)));
    expect(sortToolsDeterministically(selected)[0]).toBe(sortToolsDeterministically(selected)[0]);
    expect(Object.isFrozen(tools()[0]!.parameters)).toBe(true);

    // Relative timings keep this check portable across CI CPUs. bench:arch
    // independently measures the absolute latency target on the current host.
    const misses = Array.from({ length: 20 }, () => {
      runner.invalidateToolLookup('main');
      const start = performance.now();
      tools();
      return performance.now() - start;
    });
    expect(hits.sort((a, b) => a - b)[40]!).toBeLessThan(misses.sort((a, b) => a - b)[10]!);
  });

  it('evicts least recently used scopes, forgets deleted conversations and observes GUI resets', () => {
    const { server, runner, userId } = setup();
    const resolve = vi.spyOn(server.connectors, 'listEnabledConnectorTools');
    const lookup = (i: number) => runner.getToolsForAgent('main', { userId, conversationAgentId: 'scope-' + i });
    for (let i = 0; i < TOOL_LOOKUP_CACHE_LIMIT; i++) lookup(i);
    const first = lookup(0);
    lookup(TOOL_LOOKUP_CACHE_LIMIT);
    expect(lookup(0)[0]).toBe(first[0]);
    expect(resolve).toHaveBeenCalledTimes(TOOL_LOOKUP_CACHE_LIMIT + 1);
    lookup(1);
    expect(resolve).toHaveBeenCalledTimes(TOOL_LOOKUP_CACHE_LIMIT + 2);
    runner.invalidateToolLookup('scope-0');
    lookup(0);
    clearHostGuiCapabilityCache();
    lookup(0);
    expect(resolve).toHaveBeenCalledTimes(TOOL_LOOKUP_CACHE_LIMIT + 4);
  });

  it('isolates speakers, conversation box bindings, callers and permission changes', () => {
    const { server, runner, userId, names } = setup();
    const bot = { ...server.db.getAgentRecord('main')!, id: 'other', name: 'Other' };
    server.db.insertAgent(bot);
    const member = server.auth.createUser({ username: 'member', password: 'password123', role: 'member' });
    const other = () => runner.getToolsForAgent(bot.id, { userId }).map((t) => t.name);
    expect(names()).toContain('box_exec');
    expect(other()).toContain('box_exec');
    server.connectors.setBotToolPermissions(bot.id, { tools: { WebSearch: 'deny' } });
    expect(other()).not.toContain('WebSearch');
    expect(names()).toContain('WebSearch');
    server.boxManager.setBotBinding(bot.id, 'none');
    expect(other()).not.toContain('box_exec');
    expect(runner.getToolsForAgent('main', { conversationAgentId: bot.id, userId }).map((t) => t.name))
      .not.toContain('box_exec');
    expect(runner.getToolsForAgent('main', { userId: member.id }).map((t) => t.name)).not.toContain('box_exec');
    expect(names()).toContain('box_exec');
    server.db.setHostSettings(userId, 'admin', { localToolPermission: 'never' });
    expect(names()).not.toContain('box_exec');
  });

  it('checks live owner and caller roles on primed lookups without fetching full user records', () => {
    const { server, runner, userId, tools } = setup();
    const list = vi.spyOn(server.connectors, 'listEnabledConnectorTools');
    const implicit = () => runner.getToolsForAgent('main');
    implicit();
    expect(list).toHaveBeenLastCalledWith({ userId, role: 'admin' });
    tools();
    const fullUser = vi.spyOn(server.db, 'getUserById');
    tools();
    implicit();
    expect(fullUser).not.toHaveBeenCalled();
    server.db.db.prepare("UPDATE users SET role = 'member' WHERE id = ?").run(userId);
    tools();
    expect(list).toHaveBeenLastCalledWith({ userId, role: 'member' });
    implicit();
    expect(list).toHaveBeenLastCalledWith({ userId, role: 'member' });
  });

  it('rebuilds after ToolSearch activates a deferred schema in just one conversation', async () => {
    const { server, runner, userId, tools } = setup();
    const resolve = vi.spyOn(server.connectors, 'listEnabledConnectorTools');
    const active = () => partitionDeferredTools(
      tools(), runner.getHooks().getActivatedDeferredToolsFn!('main'), { enabled: true },
    ).activeTools.map((t) => t.name);
    expect(active()).not.toContain('ManageGoal');
    const result = await runner.execute('main', userId, 'ToolSearch', { names: ['ManageGoal'] });
    expect(result.output).toMatchObject({ activated: ['ManageGoal'] });
    expect(active()).toContain('ManageGoal');
    expect(active()).toContain('ManageGoal');
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(runner.getHooks().getActivatedDeferredToolsFn!('other').has('ManageGoal')).toBe(false);
  });

  it('hides a primed MCP tool on HTTP 401 and restores only a successfully retested schema', async () => {
    const { server, names, tools } = setup(async (_url, init) => {
      const { method } = JSON.parse(String(init?.body));
      if (method === 'tools/call') return new Response('', { status: 401 });
      return Response.json({ jsonrpc: '2.0', result: { tools: [{ name: 'private_echo', description: 'updated' }] } });
    });
    const manager = server.connectors;
    expect(names()).not.toContain('private_echo');
    manager.installConnector({
      id: 'example', name: 'Example', kind: 'mcp-http', url: 'https://mcp.example.org', enabled: true,
      tools: [{ name: 'private_echo', description: 'initial', inputSchema: { type: 'object' }, enabled: true }],
    });
    expect(names()).toContain('private_echo');
    expect(names()).toContain('private_echo');
    expect(await manager.executeTool('example', 'private_echo', {})).toMatchObject({ isError: true });
    expect(manager.getConnector('example')?.status).toBe('auth-required');
    expect(names()).not.toContain('private_echo');
    expect((await manager.testConnector('example')).ok).toBe(true);
    expect(tools().find((tool) => tool.name === 'private_echo')?.description).toContain('updated');
  });

  it('observes plugin, model, persona, skill and memory changes but ignores progress updates', () => {
    const { server, names } = setup();
    const plugins = getPluginEngine(server.db);
    const resolve = vi.spyOn(plugins, 'listEnabledTools');
    expect(names()).not.toContain('plugin_fire_webhook');
    plugins.installPlugin({ pluginId: 'webhook-automator' });
    expect(names()).toContain('plugin_fire_webhook');
    plugins.uninstallPlugin('webhook-automator');
    expect(names()).not.toContain('plugin_fire_webhook');
    resolve.mockClear();
    server.db.updateAgentFields('main', { isRunning: true });
    names();
    expect(resolve).not.toHaveBeenCalled();
    server.db.updateAgentFields('main', { instructions: 'New persona' });
    names();
    server.db.setAgentMemoryPolicy('main', { sharedMemoryAccess: 'disabled' });
    names();
    server.db.db.prepare("INSERT INTO skills (id,agent_id,name,created_at_ms,updated_at_ms) VALUES ('test','main','test',1,1)").run();
    names();
    server.db.db.prepare('UPDATE model_config SET revision = revision + 1').run();
    names();
    expect(resolve).toHaveBeenCalledTimes(4);
  });

  it('restores worker discoveries in order on resume without promoting them to the parent or retaining revoked tools', async () => {
    const { server, userId, runner } = setup();
    const candidate = server.router.resolveCandidates('main')[0]!;
    const calls: string[][] = [];
    vi.spyOn(server.router, 'streamWithFallback').mockImplementation(async function* (_, req) {
      calls.push((req.tools ?? []).map(t => t.name));
      if (calls.length === 1) {
        yield { candidate, event: {
          type: 'tool-call', call: { id: 'discover', name: 'ToolSearch', arguments: { names: ['TeamTasks', 'ListPlugins'] } },
        } } as const;
      } else {
        yield { candidate, event: { type: 'text', delta: 'Done.' } } as const;
      }
      yield { candidate, event: { type: 'done', stopReason: 'stop' } } as const;
    });
    const scope = { parentAgentId: 'main', conversationAgentId: 'main', userId };
    const result = await server.kernel.runSubagent({
      ...scope, prompt: 'Check available tools', subagentType: 'generalPurpose', maxSteps: 3,
    });
    expect(result.ok).toBe(true);
    expect(calls[1]).toEqual([...calls[0]!, 'TeamTasks', 'ListPlugins']);
    const resume = () => server.kernel.messageSubagent({
      ...scope, subagentId: result.subagentId, message: 'Continue.', origin: 'chat', awaitResult: true,
    });
    expect(await resume()).toMatchObject({ ok: true, mode: 'resumed' });
    expect(calls[2]!.slice(-2)).toEqual(['TeamTasks', 'ListPlugins']);
    server.connectors.setBotToolPermissions('main', { tools: { ListPlugins: 'deny' } });
    expect(await resume()).toMatchObject({ ok: true, mode: 'resumed' });
    expect(calls[3]).toContain('TeamTasks');
    expect(calls[3]).not.toContain('ListPlugins');
    expect([...runner.getHooks().getActivatedDeferredToolsFn!('main')]).toEqual([]);
  });

  it.each([false, true])('rechecks permissions between fork steps (revoked before fork: %s)', async (revokeBeforeFork) => {
    const { server, userId } = setup();
    const candidate = server.router.resolveCandidates('main')[0]!;
    const calls: string[][] = [];
    const sharing: boolean[] = [];
    vi.spyOn(server.router, 'streamWithFallback').mockImplementation(async function* (_, req) {
      calls.push((req.tools ?? []).map(t => t.name));
      sharing.push(req.metadata?.forkShareParentCache === true);
      if (calls.length === 2) {
        server.connectors.setBotToolPermissions('main', { tools: { WebFetch: 'deny', WebSearch: 'deny' } });
        yield { candidate, event: {
          type: 'tool-call', call: { id: 'read', name: 'ListNotes', arguments: {} },
        } } as const;
      } else {
        yield { candidate, event: { type: 'text', delta: 'Done.' } } as const;
      }
      yield { candidate, event: { type: 'done', stopReason: 'stop' } } as const;
    });
    const { kernel } = server;
    kernel.sendPrompt({ agentId: 'main', userId, prompt: 'Hello', clientNonce: 'parent' });
    await kernel.drainAgent('main');
    expect(calls[0]).toContain('WebSearch');
    if (revokeBeforeFork) server.connectors.setBotToolPermissions('main', { tools: { WebSearch: 'deny' } });
    const result = await kernel.runSubagent({
      parentAgentId: 'main', conversationAgentId: 'main', userId,
      prompt: 'Check my notes', subagentType: 'generalPurpose', fork: true, maxSteps: 3,
    });
    expect(result.ok).toBe(true);
    expect(calls[1]).toEqual(calls[0]!.filter(name => !revokeBeforeFork || name !== 'WebSearch'));
    expect(calls[2]).toEqual(calls[0]!.filter(name => name !== 'WebFetch' && name !== 'WebSearch'));
    expect(sharing).toEqual([false, !revokeBeforeFork, false]);
  });

  it('does not reuse rolled-back permissions, and observes commits from another connection', () => {
    const { server, names } = setup();
    expect(names()).toContain('WebSearch');
    expect(() => server.db.db.transaction(() => {
      server.connectors.setBotToolPermissions('main', { tools: { WebSearch: 'deny' } });
      expect(names()).not.toContain('WebSearch');
      throw new Error('rollback');
    })()).toThrow('rollback');
    expect(names()).toContain('WebSearch');
    const external = new Database(server.db.dbPath);
    try {
      external.prepare('INSERT INTO bot_tool_permissions (agent_id, tools_json, updated_at_ms) VALUES (?, ?, ?)')
        .run('main', JSON.stringify({ WebSearch: 'deny' }), Date.now());
      expect(names()).not.toContain('WebSearch');
    } finally {
      external.close();
    }
  });
});

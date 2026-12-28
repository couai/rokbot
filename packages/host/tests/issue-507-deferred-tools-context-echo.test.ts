import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HostHttpClient } from '@rokbot/protocol';
import {
  formatDeferredToolCatalog,
  searchDeferredTools,
} from '../src/kernel/engine/deferred-tools.js';
import type { ToolSpec } from '../src/kernel/providers/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const cleanups: Array<{ server?: HostServer; dir?: string }> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const item = cleanups.pop()!;
    if (item.server) await item.server.stop();
    if (item.dir) fs.rmSync(item.dir, { recursive: true, force: true });
  }
});

async function startHost() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-issue-507-'));
  const server = createHostServer({
    dataDir: dir,
    port: 0,
    forceDemoLlm: true,
  });
  server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  await server.start(false);
  const paired = server.auth.pair(
    { deviceName: 'TestRunner', platform: 'desktop', clientDeviceId: 'issue-507-1', password: 'password123' },
    server.url,
  );
  const client = new HostHttpClient({ baseUrl: server.url, token: paired.token });
  cleanups.push({ server, dir });
  return { dir, server, client };
}

function makeLargeConnectorTools(connectorId: string, connectorName: string, count: number) {
  return Array.from({ length: count }, (_, i) => ({
    name: `${connectorId}_action_${i}`,
    description: `Execute ${connectorName} task operation #${i} with structured filter and metadata fields for schedule management.`,
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Target project identifier' },
        title: { type: 'string', description: 'Task title or query keyword' },
        dueDate: { type: 'string', description: 'ISO timestamp due date' },
        priority: { type: 'number', description: 'Priority level from 0 to 5' },
      },
    },
    enabled: true,
  }));
}

describe('issue #507: deferred ToolSearch ranking, compact catalog, context usage, and message_agent echo guard', () => {
  it('Bug 2: prioritizes deferred connector tools over active built-ins, caps default results to 5, and returns availableGroups on miss', async () => {
    const specs: ToolSpec[] = [
      { name: 'ToolSearch', description: 'Search deferred tools', parameters: { type: 'object', properties: {} } },
      { name: 'WebSearch', description: 'Search the web for information', parameters: { type: 'object', properties: { query: { type: 'string' } } } },
      { name: 'ListTrackedTasks', description: 'List tracked tasks checklist', parameters: { type: 'object', properties: {} } },
      ...Array.from({ length: 8 }, (_, i) => ({
        name: `taskmcp_op_${i}`,
        description: `[TaskMCP] Manage task item operation ${i}`,
        parameters: { type: 'object', properties: { title: { type: 'string' } } },
      })),
    ];

    const matches = searchDeferredTools(specs, {
      query: 'taskmcp task search',
      activeNames: new Set(['ToolSearch', 'WebSearch', 'ListTrackedTasks']),
    });
    expect(matches).toHaveLength(5);
    expect(matches.every((t) => t.name.startsWith('taskmcp_op_'))).toBe(true);
    expect(matches.some((t) => t.name === 'ToolSearch' || t.name === 'WebSearch' || t.name === 'ListTrackedTasks')).toBe(false);

    const { server } = await startHost();
    const ownerUserId = server.db.getAgentRecord('main')!.ownerUserId;
    server.connectors.installConnector({
      id: 'taskmcp',
      name: 'TaskMCP',
      kind: 'mcp-http',
      url: 'https://example.invalid/mcp',
      tools: makeLargeConnectorTools('taskmcp', 'TaskMCP', 50),
    });

    const hitRes = await server.kernel.tools.execute('main', ownerUserId, 'ToolSearch', {
      query: 'TaskMCP',
    });
    expect(hitRes.isError).toBeFalsy();
    const hitOut = hitRes.output as { ok: boolean; found: boolean; activated: string[]; tools: ToolSpec[] };
    expect(hitOut.ok).toBe(true);
    expect(hitOut.found).toBe(true);
    expect(hitOut.activated).toHaveLength(5);
    expect(hitOut.activated.every((n) => n.startsWith('taskmcp_action_'))).toBe(true);

    const missRes = await server.kernel.tools.execute('main', ownerUserId, 'ToolSearch', {
      query: 'zzzznonexistent999qwerty',
    });
    expect(missRes.isError).toBeFalsy();
    const missOut = missRes.output as {
      ok: boolean;
      found: boolean;
      activated: string[];
      tools: ToolSpec[];
      availableGroups?: string[];
      message?: string;
    };
    expect(missOut.ok).toBe(true);
    expect(missOut.found).toBe(false);
    expect(missOut.activated).toEqual([]);
    expect(missOut.availableGroups).toContain('TaskMCP');
    expect(missOut.message).toContain('TaskMCP');
  });

  it('Bug 6: keeps <=60 catalog per-tool, compacts >60 into grouped lines, and aligns inspectContext with active tools', async () => {
    const smallCatalog = Array.from({ length: 50 }, (_, i) => ({
      name: `tool_${i}`,
      summary: `[ConnA] Operation number ${i}`,
    }));
    const smallText = formatDeferredToolCatalog(smallCatalog);
    expect(smallText).toContain('- `tool_7`: [ConnA] Operation number 7');

    const largeCatalog = [
      ...Array.from({ length: 120 }, (_, i) => ({
        name: `alpha_tool_${i}`,
        summary: `[AlphaMCP] Manage alpha entity and sync schedule metadata for record #${i}`,
      })),
      ...Array.from({ length: 80 }, (_, i) => ({
        name: `beta_tool_${i}`,
        summary: `[BetaCRM] Query beta customer account and deal history for record #${i}`,
      })),
      { name: 'standalone_util', summary: 'Utility without bracket group' },
    ];
    const verboseSize = largeCatalog.reduce((sum, e) => sum + e.name.length + e.summary.length + 8, 0);
    const compactText = formatDeferredToolCatalog(largeCatalog);
    expect(compactText).toContain('**[AlphaMCP]** (120 tools)');
    expect(compactText).toContain('**[BetaCRM]** (80 tools)');
    expect(compactText).toContain('ToolSearch({ query: "AlphaMCP" })');
    expect(compactText).toContain('`standalone_util`');
    expect(compactText.length).toBeLessThan(Math.floor(verboseSize * 0.15));

    const { server } = await startHost();
    server.connectors.installConnector({
      id: 'mega-a',
      name: 'MegaA',
      kind: 'mcp-http',
      url: 'https://example.invalid/mega-a',
      tools: makeLargeConnectorTools('mega_a', 'MegaA', 90),
    });
    server.connectors.installConnector({
      id: 'mega-b',
      name: 'MegaB',
      kind: 'mcp-http',
      url: 'https://example.invalid/mega-b',
      tools: makeLargeConnectorTools('mega_b', 'MegaB', 90),
    });

    const est = server.kernel.inspectContext('main', true, 'all');
    const toolItem = est.items?.find((it) => it.id === 'tool-schemas');
    expect(toolItem).toBeTruthy();
    expect(toolItem!.preview).toMatch(/active \/ \d+ total, \d+ deferred/);
    // All 180+ permitted schemas serialized would exceed 25k tokens; active + compact catalog stays well below.
    expect(est.breakdown.tools).toBeLessThan(15_000);

    // Inject realistic live observation matching active tools + compact system prompt (would previously be rejected
    // as implausible when minPlausibleLiveTokens summed all 180+ permitted tool schemas).
    const observedInput = Math.max(1, est.breakdown.system + est.breakdown.tools + 200);
    (
      server.kernel as unknown as {
        lastObservedContext: Map<string, Record<string, unknown>>;
      }
    ).lastObservedContext.set('main', {
      inputTokens: observedInput,
      cacheReadTokens: Math.floor(observedInput * 0.8),
      cacheWriteTokens: 0,
      outputTokens: 50,
      contextWindowTokens: 128_000,
      model: 'demo-model',
      providerId: 'prov-demo',
      observedAtMs: Date.now(),
      inFlight: false,
    });
    const live = server.kernel.inspectContext('main', false);
    expect(live.source).toBe('live');
    expect(live.usedTokens).toBe(observedInput);
  });

  it('Bug 4: removes content alias from message_agent schema, resolves dual-field to real reply, blocks echo and 10s duplicates', async () => {
    const { server, client } = await startHost();
    const ownerUserId = server.db.getAgentRecord('main')!.ownerUserId;
    const spec = server.kernel.tools.getToolsForAgent('main').find((t) => t.name === 'message_agent');
    expect(spec).toBeTruthy();
    const props = (spec!.parameters as { properties?: Record<string, unknown> }).properties ?? {};
    expect('message' in props).toBe(true);
    expect('content' in props).toBe(false);

    const botB = await client.createAgent({ name: 'WorkerBot' });
    const botBId = botB.agent.id;

    // 1. main dispatches task to WorkerBot (no follow-up turn for deterministic assertions)
    const dispatchRes = await server.kernel.tools.execute('main', ownerUserId, 'message_agent', {
      toAgentId: botBId,
      message: 'Please fetch today schedule',
      dispatchTurn: false,
    });
    expect(dispatchRes.isError).toBe(false);

    // 2. Identical duplicate outbound message within 10s is suppressed
    const dupRes = await server.kernel.tools.execute('main', ownerUserId, 'message_agent', {
      toAgentId: botBId,
      message: 'Please fetch today schedule',
      dispatchTurn: false,
    });
    expect(dupRes.isError).toBe(true);
    expect(JSON.stringify(dupRes.output)).toMatch(/Duplicate message/i);

    // 3. Verbatim echo back from WorkerBot to main is rejected
    const echoRes = await server.kernel.tools.execute(botBId, ownerUserId, 'message_agent', {
      toAgentId: 'main',
      message: 'Please fetch today schedule',
      dispatchTurn: false,
    });
    expect(echoRes.isError).toBe(true);
    expect(JSON.stringify(echoRes.output)).toMatch(/echo back/i);

    // 4. Dual-field { message: <original incoming>, content: <real reply> } switches to the real reply
    const dualRes = await server.kernel.tools.execute(botBId, ownerUserId, 'message_agent', {
      toAgentId: 'main',
      message: 'Please fetch today schedule',
      content: 'You have 2 meetings today: 10:00 Sync and 15:00 Review.',
      dispatchTurn: false,
    });
    expect(dualRes.isError).toBe(false);
    const mainTail = (await client.getAgentTranscriptTail({ id: 'main' })).entries;
    const replyEntry = mainTail.find(
      (e) => e.kind === 'message' && (e as { fromAgent?: { id?: string } }).fromAgent?.id === botBId,
    ) as { content?: string } | undefined;
    expect(replyEntry?.content).toBe('You have 2 meetings today: 10:00 Sync and 15:00 Review.');

    // 5. Distinct follow-up message from main succeeds
    const followUpRes = await server.kernel.tools.execute('main', ownerUserId, 'message_agent', {
      toAgentId: botBId,
      message: 'Thanks, please also check tomorrow.',
      dispatchTurn: false,
    });
    expect(followUpRes.isError).toBe(false);
  });
});

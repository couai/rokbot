import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';

/**
 * Permission matrix for Native Computer Control (CUA) tools.
 *
 * Three layers decide whether `computer_*` tools run:
 *   1. per-tool override  (bot_tool_permissions.tools_json)
 *   2. per-connector      (bot_tool_permissions.connectors_json['computer'])
 *   3. bot defaultLevel   (bot_tool_permissions.default_level)
 *
 * Resolution order in `connectors/manager.ts#resolveToolPermission` is:
 *   global block rules -> per-tool override -> connector override
 *   -> auto-approve rules -> defaultLevel
 *
 * Both `getToolsForAgent` (tool visibility) and `checkAutoReview` /
 * `resolveToolPermission` (execution policy) now follow the same precedence:
 *   per-tool override -> connector override -> defaultLevel
 */

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

const CUA_TOOLS = [
  'computer_observe',
  'computer_zoom',
  'computer_act',
  'computer_window',
  'computer_displays',
  'computer_permissions',
] as const;

async function setupHost() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cua-matrix-'));
  const server: HostServer = createHostServer({ dataDir: dir, port: 0, forceDemoLlm: true });
  const admin = server.auth.setupFirstRun({ username: 'admin', password: 'admin-password-123' });
  await server.start(false);
  cleanups.push(async () => {
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const base = server.db.getAgentRecord('main')!;
  const now = Date.now();
  server.db.insertAgent({
    ...base,
    id: 'bot-cua-matrix',
    name: 'CUA Matrix',
    title: 'CUA Matrix',
    ownerUserId: admin.id,
    visibility: 'private',
    createdAtMs: now,
    updatedAtMs: now,
  });
  return { server, admin, agentId: 'bot-cua-matrix' };
}

function exposed(server: HostServer, agentId: string): string[] {
  return server.kernel.tools.getToolsForAgent(agentId).map((t) => t.name);
}

function decide(server: HostServer, agentId: string, adminId: string, tool = 'computer_observe') {
  const res = server.connectors.resolveToolPermission({
    agentId,
    userId: adminId,
    toolName: tool,
    connectorId: 'computer',
    args: {},
  });
  const review = server.kernel.tools.checkAutoReview(agentId, adminId, tool, {});
  return { decision: res.decision, reason: res.reason, review };
}

describe('CUA permission matrix: defaultLevel only (no connector, no tool overrides)', () => {
  it('default=deny: CUA tools are hidden from the tool list and auto-review blocks the call', async () => {
    const { server, admin, agentId } = await setupHost();
    server.connectors.setBotToolPermissions(agentId, { defaultLevel: 'deny' });

    expect(exposed(server, agentId).includes('computer_observe')).toBe(false);
    const d = decide(server, agentId, admin.id);
    expect(d.decision).toBe('deny');
    expect(d.review.blocked).toBe(true);
  });

  it('default=ask: CUA tools are exposed and auto-review requires approval', async () => {
    const { server, admin, agentId } = await setupHost();
    server.connectors.setBotToolPermissions(agentId, { defaultLevel: 'ask' });

    expect(exposed(server, agentId).includes('computer_observe')).toBe(true);
    const d = decide(server, agentId, admin.id);
    expect(d.decision).toBe('ask');
    expect(d.review.required).toBe(true);
    expect(d.review.blocked).not.toBe(true);
  });

  it('default=allow: CUA tools are exposed and run without approval', async () => {
    const { server, admin, agentId } = await setupHost();
    server.connectors.setBotToolPermissions(agentId, { defaultLevel: 'allow' });

    expect(exposed(server, agentId).includes('computer_observe')).toBe(true);
    const d = decide(server, agentId, admin.id);
    expect(d.decision).toBe('allow');
    expect(d.review.required).toBe(false);
    expect(d.review.blocked).not.toBe(true);
  });
});

describe('CUA permission matrix: connector level overrides defaultLevel', () => {
  it('default=deny + connector=allow: CUA tools exposed and allowed', async () => {
    const { server, admin, agentId } = await setupHost();
    server.connectors.setBotToolPermissions(agentId, { defaultLevel: 'deny' });
    server.connectors.setBotToolPermissions(agentId, { connectors: { computer: 'allow' } });

    expect(exposed(server, agentId).includes('computer_observe')).toBe(true);
    const d = decide(server, agentId, admin.id);
    expect(d.decision).toBe('allow');
    expect(d.review.required).toBe(false);
  });

  it('default=deny + connector=ask: exposed, requires approval', async () => {
    const { server, admin, agentId } = await setupHost();
    server.connectors.setBotToolPermissions(agentId, { defaultLevel: 'deny' });
    server.connectors.setBotToolPermissions(agentId, { connectors: { computer: 'ask' } });

    expect(exposed(server, agentId).includes('computer_observe')).toBe(true);
    const d = decide(server, agentId, admin.id);
    expect(d.decision).toBe('ask');
    expect(d.review.required).toBe(true);
  });

  it('default=allow + connector=deny: CUA tools are hidden and blocked', async () => {
    const { server, admin, agentId } = await setupHost();
    server.connectors.setBotToolPermissions(agentId, { defaultLevel: 'allow' });
    server.connectors.setBotToolPermissions(agentId, { connectors: { computer: 'deny' } });

    expect(exposed(server, agentId).includes('computer_observe')).toBe(false);
    const d = decide(server, agentId, admin.id);
    expect(d.decision).toBe('deny');
    expect(d.review.blocked).toBe(true);
  });

  it('legacy connector key cua-driver is honoured as alias for computer', async () => {
    const { server, admin, agentId } = await setupHost();
    server.connectors.setBotToolPermissions(agentId, { defaultLevel: 'allow' });
    server.connectors.setBotToolPermissions(agentId, { connectors: { 'cua-driver': 'deny' } });

    expect(exposed(server, agentId).includes('computer_observe')).toBe(false);
    expect(decide(server, agentId, admin.id).decision).toBe('deny');
  });
});

describe('CUA permission matrix: per-tool override beats connector and defaultLevel', () => {
  it('connector=allow + tool=deny: that tool is hidden and blocked', async () => {
    const { server, admin, agentId } = await setupHost();
    server.connectors.setBotToolPermissions(agentId, { defaultLevel: 'deny' });
    server.connectors.setBotToolPermissions(agentId, { connectors: { computer: 'allow' } });
    server.connectors.setBotToolPermissions(agentId, { tools: { computer_act: 'deny' } });

    const names = exposed(server, agentId);
    expect(names.includes('computer_observe')).toBe(true);
    expect(names.includes('computer_act')).toBe(false);
    expect(decide(server, agentId, admin.id, 'computer_act').review.blocked).toBe(true);
    expect(decide(server, agentId, admin.id, 'computer_observe').decision).toBe('allow');
  });

  it('connector=allow + tool=ask: that tool requires approval', async () => {
    const { server, admin, agentId } = await setupHost();
    server.connectors.setBotToolPermissions(agentId, { defaultLevel: 'deny' });
    server.connectors.setBotToolPermissions(agentId, { connectors: { computer: 'allow' } });
    server.connectors.setBotToolPermissions(agentId, { tools: { computer_act: 'ask' } });

    expect(exposed(server, agentId).includes('computer_act')).toBe(true);
    const d = decide(server, agentId, admin.id, 'computer_act');
    expect(d.decision).toBe('ask');
    expect(d.review.required).toBe(true);
  });

  it('connector=ask + tool=allow: per-tool allow wins (documented priority order)', async () => {
    const { server, admin, agentId } = await setupHost();
    server.connectors.setBotToolPermissions(agentId, { defaultLevel: 'deny' });
    server.connectors.setBotToolPermissions(agentId, { connectors: { computer: 'ask' } });
    server.connectors.setBotToolPermissions(agentId, { tools: { computer_observe: 'allow' } });

    const d = decide(server, agentId, admin.id, 'computer_observe');
    // NOTE: This is the behaviour that confuses the UI: switching the connector
    // row to Ask/Deny has no effect while a child tool still carries Allow.
    expect(d.decision).toBe('allow');
    expect(d.review.required).toBe(false);
  });

  it('connector=deny + tool=allow: both layers agree (per-tool allow keeps tool exposed and allowed)', async () => {
    const { server, admin, agentId } = await setupHost();
    server.connectors.setBotToolPermissions(agentId, { defaultLevel: 'deny' });
    server.connectors.setBotToolPermissions(agentId, { connectors: { computer: 'allow' } });
    server.connectors.setBotToolPermissions(agentId, { tools: { computer_observe: 'allow' } });
    // user then switches the connector row to Deny
    server.connectors.setBotToolPermissions(agentId, { connectors: { computer: 'deny' } });

    const d = decide(server, agentId, admin.id, 'computer_observe');
    // Both resolveToolPermission and getToolsForAgent follow per-tool > connector > defaultLevel.
    expect(d.decision).toBe('allow');
    expect(exposed(server, agentId).includes('computer_observe')).toBe(true);
    expect(exposed(server, agentId).includes('computer_act')).toBe(false);
  });
});

describe('CUA permission matrix: real-world state from the UI screenshot', () => {
  it('default=deny + connector=allow + all 6 tools allow: switching connector does nothing', async () => {
    const { server, admin, agentId } = await setupHost();
    server.connectors.setBotToolPermissions(agentId, { defaultLevel: 'deny' });
    server.connectors.setBotToolPermissions(agentId, { connectors: { computer: 'allow' } });
    server.connectors.setBotToolPermissions(agentId, {
      tools: Object.fromEntries(CUA_TOOLS.map((t) => [t, 'allow' as const])),
    });

    // Reproduce the UI: user picks Ask on the Native Computer Control row.
    server.connectors.setBotToolPermissions(agentId, { connectors: { computer: 'ask' } });
    const stored = server.connectors.getBotToolPermissions(agentId);
    // The connector level changed, but nothing resets the child tool overrides.
    expect(stored.connectors['computer']).toBe('ask');
    expect(Object.keys(stored.tools).length).toBe(6);
    for (const t of CUA_TOOLS) expect(stored.tools[t]).toBe('allow');

    // Effective outcome: still Allow for every tool (connector Ask is shadowed).
    for (const t of CUA_TOOLS) {
      expect(decide(server, agentId, admin.id, t).decision).toBe('allow');
    }
  });

  it('clearing the 6 child overrides lets connector Ask/Deny actually work', async () => {
    const { server, admin, agentId } = await setupHost();
    server.connectors.setBotToolPermissions(agentId, { defaultLevel: 'deny' });
    server.connectors.setBotToolPermissions(agentId, { connectors: { computer: 'allow' } });
    server.connectors.setBotToolPermissions(agentId, {
      tools: Object.fromEntries(CUA_TOOLS.map((t) => [t, 'allow' as const])),
    });

    // What the UI does when you pick "Inherit" for each child tool.
    server.connectors.setBotToolPermissions(agentId, {
      tools: Object.fromEntries(CUA_TOOLS.map((t) => [t, 'inherit' as const])),
    });
    expect(Object.keys(server.connectors.getBotToolPermissions(agentId).tools).length).toBe(0);

    server.connectors.setBotToolPermissions(agentId, { connectors: { computer: 'ask' } });
    expect(decide(server, agentId, admin.id, 'computer_observe').decision).toBe('ask');
    expect(decide(server, agentId, admin.id, 'computer_observe').review.required).toBe(true);

    server.connectors.setBotToolPermissions(agentId, { connectors: { computer: 'deny' } });
    expect(exposed(server, agentId).includes('computer_observe')).toBe(false);
    expect(decide(server, agentId, admin.id, 'computer_observe').review.blocked).toBe(true);
  });
});

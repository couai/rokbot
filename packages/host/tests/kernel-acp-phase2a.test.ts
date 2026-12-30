import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildSeatbeltProfile, wrapCommandWithOsSandbox } from '../src/box/os-sandbox.js';
import { prepareAcpSpawnCommand } from '../src/kernel/acp/sandbox.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const servers: HostServer[] = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function writePhase2MockAcpAgent(dir: string): string {
  const scriptPath = path.join(dir, 'mock-acp-p2a.mjs');
  fs.writeFileSync(
    scriptPath,
    `import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let sessionCounter = 0;
const pending = new Map();
let nextRpcId = 2000;
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const callHost = (method, params) => new Promise((resolve) => {
  const id = nextRpcId++;
  pending.set(id, resolve);
  send({ jsonrpc: '2.0', id, method, params });
});
rl.on('line', async (line) => {
  const s = line.trim();
  if (!s) return;
  const msg = JSON.parse(s);
  if (typeof msg.id === 'number' && !msg.method && pending.has(msg.id)) {
    const fn = pending.get(msg.id);
    pending.delete(msg.id);
    fn(msg);
    return;
  }
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'MockAcpP2A', version: '2.0.0' },
        agentCapabilities: { mcpCapabilities: { http: true }, loadSession: false },
        authMethods: [],
      },
    });
    return;
  }
  if (msg.method === 'session/load') {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'session/load unsupported' } });
    return;
  }
  if (msg.method === 'session/new') {
    const sid = 'sess-' + (++sessionCounter);
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: sid,
        modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] },
      },
    });
    return;
  }
  if (msg.method === 'session/cancel') {
    return;
  }
  if (msg.method === 'session/set_mode') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId;
    const blocks = Array.isArray(msg.params.prompt) ? msg.params.prompt : [];
    const text = blocks.find((b) => b.type === 'text')?.text || '';
    if (text.includes('SLOW_LIVE_PROGRESS')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'plan',
            entries: [
              { content: 'Analyze code', status: 'completed', priority: 'high' },
              { content: 'Apply patch', status: 'in_progress' },
            ],
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'live-tc-1',
            title: 'Read runner.ts',
            kind: 'read',
            status: 'in_progress',
          },
        },
      });
      await new Promise((r) => setTimeout(r, 800));
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (text.includes('ELICIT')) {
      const resp = await callHost('elicitation/create', {
        mode: 'form',
        message: 'Provide target environment',
        requestedSchema: {
          type: 'object',
          properties: {
            env: { type: 'string', title: 'Environment', enum: ['staging', 'prod'] },
            note: { type: 'string', title: 'Note' },
          },
          required: ['env'],
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'ELICIT_RES=' + JSON.stringify(resp.result ?? resp.error) },
          },
        },
      });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (text.includes('CHECK_MULTIMODAL')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: JSON.stringify({
                blockTypes: blocks.map((b) => b.type),
                imageMime: blocks.find((b) => b.type === 'image')?.mimeType || null,
                imageLen: blocks.find((b) => b.type === 'image')?.data?.length || 0,
                resourceUri: blocks.find((b) => b.type === 'resource_link')?.uri || null,
                meta: msg.params._meta || null,
              }),
            },
          },
        },
      });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: JSON.stringify({ pid: process.pid, sid, text }) },
        },
      },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`,
  );
  return scriptPath;
}

async function setupServer() {
  const prevBoxMode = process.env.ROKBOT_BOX_MODE;
  process.env.ROKBOT_BOX_MODE = 'host';
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-acp-p2a-'));
  tmpDirs.push(dataDir);
  const server = createHostServer({ dataDir, port: 0, forceDemoLlm: true });
  servers.push(server);
  await server.start(false);
  if (prevBoxMode === undefined) delete process.env.ROKBOT_BOX_MODE;
  else process.env.ROKBOT_BOX_MODE = prevBoxMode;

  server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
  const member = server.auth.createUser({
    username: 'member',
    displayName: 'Member',
    password: 'password123',
    role: 'member',
  });
  const adminUser = server.db.getUserByUsername('admin')!;
  const mainBot = server.db.getAgentRecord('main')!;
  server.db.insertAgent({
    ...mainBot,
    id: 'mem-bot-1',
    ownerUserId: member.id,
    name: 'MemberBot',
    title: 'Member Bot',
    description: '',
    isActive: true,
    createdAtMs: Date.now(),
    updatedAtMs: Date.now(),
  });
  return { server, dataDir, adminUser, member };
}

describe('Kernel ACP Phase 2A (Issue #634)', () => {
  it('enforces accessScope admin (default) vs all for tool exposure and execution', async () => {
    const { server, dataDir, adminUser, member } = await setupServer();
    const mockScript = writePhase2MockAcpAgent(dataDir);
    const cwd = path.join(dataDir, 'scope-ws');
    fs.mkdirSync(cwd, { recursive: true });

    // Default accessScope must be 'admin'
    const adminProfile = server.kernel.acpRegistry.upsertProfile('admin-only', {
      name: 'Admin Only',
      command: process.execPath,
      args: [mockScript],
      sandbox: 'none',
      allowedCwds: [cwd],
      enabled: true,
    });
    expect(adminProfile.accessScope).toBe('admin');

    const adminTools = server.kernel.tools.getToolsForAgent('main', { userId: adminUser.id }).map((t) => t.name);
    const memberTools = server.kernel.tools.getToolsForAgent('mem-bot-1', { userId: member.id }).map((t) => t.name);
    expect(adminTools).toContain('acp_run');
    expect(memberTools).not.toContain('acp_run');

    const memberRunDenied = await server.kernel.tools.execute('mem-bot-1', member.id, 'acp_run', {
      profileId: 'admin-only',
      prompt: 'hi',
      cwd,
    });
    expect(memberRunDenied.isError).toBe(true);

    // Switching to accessScope: 'all' exposes acp_* and permits member runs
    server.kernel.acpRegistry.upsertProfile('shared', {
      name: 'Shared',
      command: process.execPath,
      args: [mockScript],
      sandbox: 'none',
      accessScope: 'all',
      allowedCwds: [cwd],
      enabled: true,
    });

    const memberToolsAfter = server.kernel.tools.getToolsForAgent('mem-bot-1', { userId: member.id }).map((t) => t.name);
    expect(memberToolsAfter).toContain('acp_run');

    const memberList = await server.kernel.tools.execute('mem-bot-1', member.id, 'acp_list_agents', {});
    const ids = (memberList.output as { agents: Array<{ id: string }> }).agents.map((a) => a.id);
    expect(ids).toEqual(['shared']);

    const memberRunAllowed = await server.kernel.tools.execute('mem-bot-1', member.id, 'acp_run', {
      profileId: 'shared',
      prompt: 'hello member',
      cwd,
    });
    expect(memberRunAllowed.isError).toBeFalsy();
  });

  it('reuses the same child PID from idle TTL pool across acp_run -> acp_send even without session/load, and evicts on profile change / cancel', async () => {
    const { server, dataDir, adminUser } = await setupServer();
    const mockScript = writePhase2MockAcpAgent(dataDir);
    const cwd = path.join(dataDir, 'pool-ws');
    fs.mkdirSync(cwd, { recursive: true });

    server.kernel.acpRegistry.upsertProfile('pool-mock', {
      name: 'Pool Mock',
      command: process.execPath,
      args: [mockScript],
      sandbox: 'none',
      allowedCwds: [cwd],
      idleTtlMs: 60_000,
      enabled: true,
    });

    const runRes = await server.kernel.tools.execute('main', adminUser.id, 'acp_run', {
      profileId: 'pool-mock',
      prompt: 'turn 1',
      cwd,
    });
    expect(runRes.isError).toBeFalsy();
    const run = (runRes.output as { run: { id: string; sessionId: string; resultText: string } }).run;
    const first = JSON.parse(run.resultText) as { pid: number; sid: string };

    const sendRes = await server.kernel.tools.execute('main', adminUser.id, 'acp_send', {
      runId: run.id,
      prompt: 'turn 2',
    });
    expect(sendRes.isError).toBeFalsy();
    const second = JSON.parse((sendRes.output as { run: { resultText: string } }).run.resultText) as { pid: number; sid: string };
    expect(second.pid).toBe(first.pid);
    expect(second.sid).toBe(first.sid);

    // Updating the profile must evict the pooled connection
    server.kernel.acpRegistry.upsertProfile('pool-mock', {
      name: 'Pool Mock Updated',
      command: process.execPath,
      args: [mockScript],
      sandbox: 'none',
      allowedCwds: [cwd],
      idleTtlMs: 60_000,
      enabled: true,
    });
    const sendAfterUpdate = await server.kernel.tools.execute('main', adminUser.id, 'acp_send', {
      runId: run.id,
      prompt: 'turn 3',
    });
    // Mock agent rejects session/load so eviction is proven by either failing to reload or spawning a new PID
    if (!sendAfterUpdate.isError) {
      const third = JSON.parse((sendAfterUpdate.output as { run: { resultText: string } }).run.resultText) as { pid: number };
      expect(third.pid).not.toBe(first.pid);
    } else {
      expect(String(sendAfterUpdate.output)).toContain('session/load unsupported');
    }

    // Cancel also evicts any pooled connection so subsequent send cannot reuse the old PID
    const run2 = await server.kernel.tools.execute('main', adminUser.id, 'acp_run', {
      profileId: 'pool-mock',
      prompt: 'turn a',
      cwd,
    });
    const run2Info = (run2.output as { run: { id: string; resultText: string } }).run;
    const run2Pid = (JSON.parse(run2Info.resultText) as { pid: number }).pid;
    await server.kernel.tools.execute('main', adminUser.id, 'acp_cancel', { runId: run2Info.id, reason: 'done' });
    const sendAfterCancel = await server.kernel.tools.execute('main', adminUser.id, 'acp_send', {
      runId: run2Info.id,
      prompt: 'after cancel',
    });
    expect(sendAfterCancel.isError).toBeFalsy();
    const afterCancelPid = (JSON.parse((sendAfterCancel.output as { run: { resultText: string } }).run.resultText) as { pid: number }).pid;
    expect(afterCancelPid).not.toBe(run2Pid);
  });

  it('bridges elicitation/create to user-form card (submit, dismiss, and unattended skip)', async () => {
    const { server, dataDir, adminUser } = await setupServer();
    const mockScript = writePhase2MockAcpAgent(dataDir);
    const cwd = path.join(dataDir, 'elicit-ws');
    fs.mkdirSync(cwd, { recursive: true });

    server.kernel.acpRegistry.upsertProfile('elicit-mock', {
      name: 'Elicit Mock',
      command: process.execPath,
      args: [mockScript],
      sandbox: 'none',
      allowedCwds: [cwd],
      enabled: true,
    });

    // 1. Unattended skip declines immediately without emitting a hanging form
    const skipRes = await server.kernel.tools.execute(
      'main',
      adminUser.id,
      'acp_run',
      { profileId: 'elicit-mock', prompt: 'ELICIT', cwd },
      {
        automationRun: {
          automationId: 'auto-e1',
          automationName: 'Nightly',
          runId: 'ar-e1',
          unattendedPolicy: 'skip',
        },
      },
    );
    expect(skipRes.isError).toBeFalsy();
    expect((skipRes.output as { run: { resultText: string } }).run.resultText).toContain('"action":"decline"');

    // 2. Interactive submit resumes ACP run with user values
    const waitForPendingForm = async (excludeIds = new Set<string>()): Promise<string> => {
      for (let i = 0; i < 60; i++) {
        const entries = server.db.getTranscriptTail('main', undefined, 50).entries;
        const found = [...entries]
          .reverse()
          .find(
            (e: any) =>
              e.kind === 'send-message' &&
              e.message?.type === 'user-form' &&
              !excludeIds.has(e.id) &&
              !e.formResolution,
          );
        if (found?.id) return found.id;
        await new Promise((r) => setTimeout(r, 40));
      }
      throw new Error('Timed out waiting for elicitation user-form card');
    };

    const submitRun = server.kernel.tools.execute('main', adminUser.id, 'acp_run', {
      profileId: 'elicit-mock',
      prompt: 'ELICIT',
      cwd,
    });
    const formEntryId1 = await waitForPendingForm();
    server.kernel.submitUserForm('main', formEntryId1, { env: 'staging', note: 'smoke test' });
    const submitRes = await submitRun;
    expect(submitRes.isError).toBeFalsy();
    const submitText = (submitRes.output as { run: { resultText: string } }).run.resultText;
    expect(submitText).toContain('"action":"accept"');
    expect(submitText).toContain('"env":"staging"');
    expect(submitText).toContain('"note":"smoke test"');

    // 3. Interactive dismiss sends decline
    const dismissRun = server.kernel.tools.execute('main', adminUser.id, 'acp_run', {
      profileId: 'elicit-mock',
      prompt: 'ELICIT',
      cwd,
    });
    const formEntryId2 = await waitForPendingForm(new Set([formEntryId1]));
    server.kernel.dismissUserForm('main', formEntryId2);
    const dismissRes = await dismissRun;
    expect(dismissRes.isError).toBeFalsy();
    expect((dismissRes.output as { run: { resultText: string } }).run.resultText).toContain('"action":"decline"');
  });

  it('forwards multimodal images, resourceLinks, and _meta.requestId in session/prompt', async () => {
    const { server, dataDir, adminUser } = await setupServer();
    const mockScript = writePhase2MockAcpAgent(dataDir);
    const cwd = path.join(dataDir, 'mm-ws');
    fs.mkdirSync(cwd, { recursive: true });
    // Minimal 1x1 PNG
    const pngPath = path.join(cwd, 'tiny.png');
    fs.writeFileSync(
      pngPath,
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        'base64',
      ),
    );

    server.kernel.acpRegistry.upsertProfile('mm-mock', {
      name: 'MM Mock',
      command: process.execPath,
      args: [mockScript],
      sandbox: 'none',
      allowedCwds: [cwd],
      enabled: true,
    });

    const runRes = await server.kernel.tools.execute(
      'main',
      adminUser.id,
      'acp_run',
      {
        profileId: 'mm-mock',
        prompt: 'CHECK_MULTIMODAL',
        cwd,
        images: [pngPath],
        resourceLinks: [{ uri: 'file:///repo/README.md', name: 'README.md', mimeType: 'text/markdown' }],
      },
      { requestId: 'req-mm-42' },
    );
    expect(runRes.isError).toBeFalsy();
    const info = JSON.parse((runRes.output as { run: { resultText: string } }).run.resultText) as {
      blockTypes: string[];
      imageMime: string | null;
      imageLen: number;
      resourceUri: string | null;
      meta: { requestId?: string } | null;
    };
    expect(info.blockTypes).toEqual(['text', 'image', 'resource_link']);
    expect(info.imageMime).toBe('image/png');
    expect(info.imageLen).toBeGreaterThan(20);
    expect(info.resourceUri).toBe('file:///repo/README.md');
    expect(info.meta?.requestId).toBe('req-mm-42');
  });

  it('supports extraReadPaths in seatbelt/wrapCommandWithOsSandbox and rejects overlap with blockedPaths', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-acp-sb-'));
    tmpDirs.push(tmp);
    const ws = path.join(tmp, 'ws');
    const extraRead = path.join(tmp, 'extra-read');
    const hostData = path.join(tmp, 'host-data');
    const dbFile = path.join(hostData, 'host.db');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(extraRead, { recursive: true });
    fs.mkdirSync(hostData, { recursive: true });
    fs.writeFileSync(dbFile, 'secret');

    const profile = buildSeatbeltProfile('workspace-write', [ws], [dbFile], [extraRead]);
    expect(profile).toContain(`(allow file-read* (subpath "${extraRead}"))`);
    expect(profile).not.toContain(`(allow file-write* (subpath "${extraRead}"))`);
    expect(profile).toContain(`(deny file-read* file-write* process-exec (subpath "${dbFile}"))`);

    if (process.platform === 'darwin') {
      const realWs = fs.realpathSync(ws);
      const realExtraRead = fs.realpathSync(extraRead);
      const realDbFile = fs.realpathSync(dbFile);
      const wrapped = wrapCommandWithOsSandbox(process.execPath, ['-e', 'console.log(1)'], {
        mode: 'workspace-write',
        workspaceRoot: realWs,
        extraReadPaths: [realExtraRead],
        blockedPaths: [realDbFile],
        backendOverride: 'seatbelt',
      });
      expect(wrapped.applied).toBe(true);
      expect(wrapped.args[1]).toContain(`(allow file-read* (subpath "${realExtraRead}"))`);
    }

    expect(() =>
      prepareAcpSpawnCommand(process.execPath, ['-v'], {
        sandbox: 'workspace-write',
        cwd: ws,
        extraReadPaths: [hostData],
        hostDataDir: hostData,
      }),
    ).toThrow(/overlaps protected Host data/i);
  });

  it('publishes live ACP plan and recent tools into activeProgress.workersPreview (Phase 2B)', async () => {
    const { server, dataDir, adminUser } = await setupServer();
    const mockScript = writePhase2MockAcpAgent(dataDir);
    const cwd = path.join(dataDir, 'live-ws');
    fs.mkdirSync(cwd, { recursive: true });

    server.kernel.acpRegistry.upsertProfile('live-mock', {
      name: 'Live Mock',
      command: process.execPath,
      args: [mockScript],
      sandbox: 'none',
      allowedCwds: [cwd],
      enabled: true,
    });

    const bgRes = await server.kernel.tools.execute('main', adminUser.id, 'acp_run', {
      profileId: 'live-mock',
      prompt: 'SLOW_LIVE_PROGRESS',
      cwd,
      mode: 'plan',
      background: true,
    });
    const runId = (bgRes.output as { run: { id: string } }).run.id;

    let matched: Record<string, any> | undefined;
    for (let i = 0; i < 40; i++) {
      const progress = server.db.recomputeActiveProgress('main') as Record<string, any> | null;
      const preview = Array.isArray(progress?.workersPreview) ? progress!.workersPreview : [];
      const acpEntry = preview.find((w: any) => w.kind === 'acp' && w.id === runId);
      if (acpEntry && Array.isArray(acpEntry.acpPlan) && acpEntry.acpPlan.length === 2 && Array.isArray(acpEntry.acpRecentTools) && acpEntry.acpRecentTools.length > 0) {
        matched = acpEntry;
        break;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(matched).toBeTruthy();
    expect(matched?.acpProfileId).toBe('live-mock');
    expect(matched?.acpMode).toBe('plan');
    expect(matched?.acpPlan?.[0]?.content).toBe('Analyze code');
    expect(matched?.acpRecentTools?.[0]?.title).toBe('Read runner.ts');

    await server.kernel.tools.execute('main', adminUser.id, 'acp_cancel', { runId, reason: 'done' });
  });
});

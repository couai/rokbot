import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HostHttpClient, normaliseTranscript } from '@rokbot/protocol';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { uuid } from '../src/util/ids.js';
import { makeDemoPng } from '../src/util/png.js';
import { CUA_DRIVER_TOOLS } from '../src/connectors/catalog.js';
import { CUA_KERNEL_TOOL_SPECS } from '../src/kernel/tools.js';

describe('Desktop CUA Relay, Pre-seeded cua-driver Plugin & Agent Kernel CUA Flow', () => {
  let tmpDir: string;
  let server: HostServer;
  let token: string;
  let client: HostHttpClient;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cua-'));
    server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true });
    server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await server.start(false);
    const paired = server.auth.pair(
      { deviceName: 'Desktop', platform: 'desktop', clientDeviceId: 'desk-1', password: 'password123' },
      server.url,
    );
    token = paired.token;
    client = new HostHttpClient({ baseUrl: server.url, token });
  });

  afterEach(async () => {
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('exposes native computer control via /local/computers (not plugins) and registers desktop computer', async () => {
    const plugRes = await fetch(`${server.url}/local/plugins`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(plugRes.status).toBe(200);
    const plugJson = (await plugRes.json()) as {
      ok: boolean;
      machines: { plugins: { id: string; name: string; enabled: boolean; capabilities: string[] }[] }[];
    };
    expect(plugJson.machines[0]!.plugins.some((p) => p.id === 'cua-driver')).toBe(false);

    const regRes = await fetch(`${server.url}/local/computers/register`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'macbook-pro-1',
        label: 'MacBook Pro',
        hostname: 'mbp.local',
        platform: 'darwin',
        arch: 'arm64',
        cuaEnabled: true,
        displays: [{ id: 'disp-1', name: 'Built-in Retina', width: 2560, height: 1600, scaleFactor: 2, isPrimary: true }],
        permissions: { accessibility: 'granted', screenRecording: 'granted', platform: 'darwin', canPrompt: true },
      }),
    });
    expect(regRes.status).toBe(201);

    const listRes = await fetch(`${server.url}/local/computers`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const listJson = (await listRes.json()) as {
      computerControlEnabled: boolean;
      cuaPluginEnabled: boolean;
      computers: { id: string; cuaEnabled: boolean; tools: { name: string }[]; permissions: { screenRecording: string } }[];
    };
    expect(listJson.computerControlEnabled).toBe(true);
    expect(listJson.cuaPluginEnabled).toBe(true);
    const mac = listJson.computers.find((c) => c.id === 'macbook-pro-1');
    expect(mac).toBeTruthy();
    expect(mac!.cuaEnabled).toBe(true);
    expect(mac!.permissions.screenRecording).toBe('granted');
    expect(mac!.tools.length).toBe(16);
  });

  it('relays CUA commands to polling desktop via promise-backed queue and handles timeout', async () => {
    await fetch(`${server.url}/local/computers/register`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'desk-cua', label: 'Studio Mac', platform: 'darwin', cuaEnabled: true }),
    });

    // 1. Timeout when desktop does not respond
    const timeoutRes = await fetch(`${server.url}/local/computers/desk-cua/cua`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'displays', timeoutMs: 80 }),
    });
    const timeoutJson = (await timeoutRes.json()) as { ok: boolean; error: string };
    expect(timeoutJson.ok).toBe(false);
    expect(timeoutJson.error).toMatch(/timed out/i);

    // 2. Real round-trip via /local/plugins/desk-cua/cua-driver/command -> /pending -> /result
    const pngB64 = makeDemoPng(120, 80).toString('base64');
    const cmdPromise = fetch(`${server.url}/local/plugins/desk-cua/cua-driver/command`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: 'cua_screenshot', args: { format: 'png' }, timeoutMs: 5000 }),
    });

    // Wait briefly then poll pending
    await new Promise((r) => setTimeout(r, 40));
    const pendRes = await fetch(`${server.url}/local/computers/desk-cua/cua/pending`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const pendJson = (await pendRes.json()) as { commands: { requestId: string; action: string }[] };
    expect(pendJson.commands.length).toBe(1);
    const cmd = pendJson.commands[0]!;
    expect(cmd.action).toBe('screenshot');

    const submitRes = await fetch(`${server.url}/local/computers/desk-cua/cua/result`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        // Legacy desktop builds report commandId instead of requestId.
        commandId: cmd.requestId,
        result: { ok: true, action: 'screenshot', screenshotBase64: pngB64, mimeType: 'image/png', width: 120, height: 80 },
      }),
    });
    expect(submitRes.status).toBe(200);

    const cmdRes = await cmdPromise;
    const cmdJson = (await cmdRes.json()) as { ok: boolean; data: { result: { ok: boolean; screenshotBase64: string } } };
    expect(cmdJson.ok).toBe(true);
    expect(cmdJson.data.result.screenshotBase64).toBe(pngB64);
  });

  it('preserves non-screenshot CUA payload fields returned by the desktop', async () => {
    await fetch(`${server.url}/local/computers/register`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'desk-payload', label: 'Payload Desktop', platform: 'linux', cuaEnabled: true }),
    });

    const roundTrip = async (command: string, resultBody: Record<string, unknown>) => {
      const cmdPromise = fetch(`${server.url}/local/plugins/desk-payload/cua-driver/command`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ command, args: {}, timeoutMs: 5000 }),
      });

      await new Promise((r) => setTimeout(r, 40));
      const pendRes = await fetch(`${server.url}/local/computers/desk-payload/cua/pending`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const pendJson = (await pendRes.json()) as { commands: { requestId: string; action: string }[] };
      expect(pendJson.commands.length).toBe(1);

      const submitRes = await fetch(`${server.url}/local/computers/desk-payload/cua/result`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: pendJson.commands[0]!.requestId, ...resultBody }),
      });
      expect(submitRes.status).toBe(200);

      const cmdRes = await cmdPromise;
      const cmdJson = (await cmdRes.json()) as {
        ok: boolean;
        data: { result: Record<string, unknown> };
      };
      expect(cmdJson.ok).toBe(true);
      return cmdJson.data.result;
    };

    const windows = [
      { id: 'win-1', title: 'Editor', appName: 'Code', x: 10, y: 20, width: 800, height: 600 },
      { id: 'win-2', title: 'Terminal', appName: 'Konsole', x: 30, y: 40, width: 900, height: 700 },
    ];
    const windowOutput = { ok: true, action: 'cua_list_windows', durationMs: 4, windows };
    const windowResult = await roundTrip('cua_list_windows', {
      ok: true,
      action: 'cua_list_windows',
      durationMs: 4,
      metadata: windowOutput,
      result: windowOutput,
    });
    expect(windowResult).toMatchObject({ ok: true, action: 'cua_list_windows', durationMs: 4, windows });
    expect(windowResult.metadata).toBeUndefined();

    const clipboardResult = await roundTrip('cua_clipboard_read', {
      ok: true,
      action: 'cua_clipboard_read',
      durationMs: 2,
      metadata: {
        ok: true,
        action: 'cua_clipboard_read',
        durationMs: 2,
        text: 'clipboard payload',
        source: 'desktop',
        screenshotBase64: 'must-not-be-duplicated',
      },
      result: { ok: true, action: 'cua_clipboard_read', durationMs: 2, text: 'clipboard payload' },
    });
    expect(clipboardResult).toMatchObject({
      ok: true,
      action: 'cua_clipboard_read',
      durationMs: 2,
      text: 'clipboard payload',
      metadata: { source: 'desktop' },
    });
    expect(clipboardResult.screenshotBase64).toBeUndefined();
  });

  it('catalog exposes local_exec and cua_active_window; relay passes local_exec data through', async () => {
    const names = CUA_DRIVER_TOOLS.map((t) => t.name);
    expect(names).toContain('local_exec');
    expect(names).toContain('cua_active_window');
    const specNames = CUA_KERNEL_TOOL_SPECS.map((t) => t.name);
    expect(specNames).toContain('plg_cua_driver_local_exec');
    expect(specNames).toContain('plg_cua_driver_cua_active_window');
    const localExec = CUA_DRIVER_TOOLS.find((t) => t.name === 'local_exec')!;
    expect(localExec.destructiveHint).toBe(true);
    expect(localExec.description).toMatch(/NOT on the Host/i);

    await fetch(`${server.url}/local/computers/register`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'desk-exec', label: 'Studio', platform: 'linux', cuaEnabled: true }),
    });
    const cmdPromise = fetch(`${server.url}/local/plugins/desk-exec/cua-driver/command`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        command: 'local_exec',
        args: { command: 'hostname' },
        timeoutMs: 5000,
      }),
    });
    await new Promise((r) => setTimeout(r, 40));
    const pendRes = await fetch(`${server.url}/local/computers/desk-exec/cua/pending`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const pendJson = (await pendRes.json()) as {
      commands: { requestId: string; action: string; args: { command?: string } }[];
    };
    expect(pendJson.commands.length).toBe(1);
    const cmd = pendJson.commands[0]!;
    expect(cmd.action).toBe('local_exec');
    expect(cmd.args.command).toBe('hostname');

    const submitRes = await fetch(`${server.url}/local/computers/desk-exec/cua/result`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requestId: cmd.requestId,
        result: {
          ok: true,
          action: 'cua_local_exec',
          data: { exitCode: 0, stdout: 'studio\n', stderr: '', timedOut: false, truncated: false },
        },
      }),
    });
    expect(submitRes.status).toBe(200);
    const cmdRes = await cmdPromise;
    const cmdJson = (await cmdRes.json()) as {
      ok: boolean;
      data: { result: { ok: boolean; data: { exitCode: number; stdout: string } } };
    };
    expect(cmdJson.ok).toBe(true);
    expect(cmdJson.data.result.data.exitCode).toBe(0);
    expect(cmdJson.data.result.data.stdout).toBe('studio\n');
  });

  it('wires plg_cua_driver_* into Agent Kernel with ask->approve->relay->screenshot attachment flow', async () => {
    await fetch(`${server.url}/local/computers/register`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'desk-kernel', label: 'Kernel Mac', platform: 'darwin', cuaEnabled: true }),
    });

    // Prompt triggers Demo LLM CUA screenshot tool -> pauses with awaitingUserResponse
    await client.sendPrompt({ agentId: 'main', clientNonce: uuid(), prompt: '请帮我控制桌面截屏' });
    await server.kernel.drainAgent('main');

    const norm = normaliseTranscript((await client.getAgentTranscriptTail({ id: 'main' })).entries);
    const apr = norm.find((e) => e.kind === 'approval' && (e as { status: string }).status === 'pending') as { id: string; toolName?: string };
    expect(apr).toBeTruthy();
    expect(apr.toolName).toBe('computer_observe');

    // Start desktop poll responder in background while approving
    const pngB64 = makeDemoPng(160, 100).toString('base64');
    const poller = (async () => {
      for (let i = 0; i < 40; i++) {
        const pRes = await fetch(`${server.url}/local/computers/desk-kernel/cua/pending`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        const pJson = (await pRes.json()) as { commands: { requestId: string }[] };
        if (pJson.commands.length > 0) {
          await fetch(`${server.url}/local/computers/desk-kernel/cua/result`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              requestId: pJson.commands[0]!.requestId,
              result: { ok: true, action: 'cua_screenshot', screenshotBase64: pngB64, mimeType: 'image/png', width: 160, height: 100 },
            }),
          });
          return;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
    })();

    await client.resolveApproval({
      agentId: 'main',
      entryId: apr.id,
      approvalType: 'local-tool-permission',
      decision: 'allow',
    });
    await poller;

    const tail = (await client.getAgentTranscriptTail({ id: 'main' })).entries;
    const imgCard = tail.find(
      (e) => e.kind === 'send-message' && (e as { message?: { type?: string } }).message?.type === 'image',
    ) as { message: { attachments: { path: string; mimeType: string }[] } };
    expect(imgCard).toBeTruthy();
    const imgData = await client.readAttachmentImage(imgCard.message.attachments[0]!.path);
    expect(imgData.dataUrl).toBe(`data:image/png;base64,${pngB64}`);
  });

  it('exposes optional computerId in all CUA_DRIVER_TOOLS and CUA_KERNEL_TOOL_SPECS schemas', () => {
    expect(CUA_DRIVER_TOOLS).toHaveLength(16);
    expect(CUA_KERNEL_TOOL_SPECS).toHaveLength(16);
    for (const tool of CUA_DRIVER_TOOLS) {
      const props = (tool.inputSchema?.properties ?? {}) as Record<string, { type?: string }>;
      expect(props.computerId, tool.name).toBeTruthy();
      expect(props.computerId?.type, tool.name).toBe('string');
    }
    for (const spec of CUA_KERNEL_TOOL_SPECS) {
      const params = (spec.parameters ?? {}) as { properties?: Record<string, { type?: string }> };
      expect(params.properties?.computerId, spec.name).toBeTruthy();
      expect(params.properties?.computerId?.type, spec.name).toBe('string');
    }
  });

  it('rejects ambiguous implicit default target when multiple CUA-enabled computers are online and routes explicit computerId', async () => {
    const admin = server.db.getUserByUsername('admin')!;
    await fetch(`${server.url}/local/computers/register`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'desk-win', label: 'Win Box', hostname: 'win-host', platform: 'win32', cuaEnabled: true }),
    });
    await fetch(`${server.url}/local/computers/register`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'desk-linux', label: 'Linux Box', hostname: 'linux-host', platform: 'linux', cuaEnabled: true }),
    });

    // Omitting computerId (or passing whitespace) fails deterministically instead of racing by last_seen_at_ms.
    const ambiguous = await server.cuaRelay.dispatchCommand('local', 'displays', {}, 5000, {
      userId: admin.id,
      role: 'admin',
    });
    expect(ambiguous.ok).toBe(false);
    expect(ambiguous.error).toContain('desk-linux');
    expect(ambiguous.error).toContain('desk-win');
    expect(ambiguous.metadata).toMatchObject({
      ambiguousTarget: true,
      computers: [
        { id: 'desk-linux', label: 'Linux Box', platform: 'linux', hostname: 'linux-host' },
        { id: 'desk-win', label: 'Win Box', platform: 'win32', hostname: 'win-host' },
      ],
    });

    const toolAmbiguous = await server.kernel.tools.execute('main', admin.id, 'plg_cua_driver_cua_displays', {
      computerId: '   ',
    });
    expect(toolAmbiguous.isError).toBe(true);
    expect(toolAmbiguous.output).toMatchObject({
      ok: false,
      metadata: { ambiguousTarget: true },
    });

    // Explicit computerId routes strictly to the chosen desktop.
    const explicitPromise = server.cuaRelay.dispatchCommand('desk-win', 'displays', {}, 5000, {
      userId: admin.id,
      role: 'admin',
    });
    await new Promise((r) => setTimeout(r, 40));
    const winPendRes = await fetch(`${server.url}/local/computers/desk-win/cua/pending`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const winPend = (await winPendRes.json()) as { commands: { requestId: string; action: string }[] };
    expect(winPend.commands).toHaveLength(1);
    const linuxPendRes = await fetch(`${server.url}/local/computers/desk-linux/cua/pending`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const linuxPend = (await linuxPendRes.json()) as { commands: { requestId: string }[] };
    expect(linuxPend.commands).toHaveLength(0);

    await fetch(`${server.url}/local/computers/desk-win/cua/result`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId: winPend.commands[0]!.requestId, result: { ok: true, action: 'displays' } }),
    });
    const explicitRes = await explicitPromise;
    expect(explicitRes.ok).toBe(true);

    // Once only one online computer has CUA enabled, omitted computerId resolves cleanly to it.
    await fetch(`${server.url}/local/computers/register`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'desk-linux', label: 'Linux Box', hostname: 'linux-host', platform: 'linux', cuaEnabled: false }),
    });
    const singlePromise = server.cuaRelay.dispatchCommand('local', 'displays', {}, 5000, {
      userId: admin.id,
      role: 'admin',
    });
    await new Promise((r) => setTimeout(r, 40));
    const winPendRes2 = await fetch(`${server.url}/local/computers/desk-win/cua/pending`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const winPend2 = (await winPendRes2.json()) as { commands: { requestId: string }[] };
    expect(winPend2.commands).toHaveLength(1);
    await fetch(`${server.url}/local/computers/desk-win/cua/result`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId: winPend2.commands[0]!.requestId, result: { ok: true, action: 'displays' } }),
    });
    const singleRes = await singlePromise;
    expect(singleRes.ok).toBe(true);
  });

  it('clears stale updateError when a desktop computer reconnects with a newer appVersion without an active update command', () => {
    const admin = server.db.getUserByUsername('admin')!;
    server.cuaRelay.registerComputer(
      { id: 'desk-linux-upg', label: 'Linux Box', platform: 'linux', appVersion: '0.1.25' },
      admin.id,
    );
    server.cuaRelay.recordComputerUpdateStatus('desk-linux-upg', {
      state: 'error',
      error: 'In-app auto-update is not implemented for platform: linux',
    });
    const before = server.cuaRelay.getComputer('desk-linux-upg');
    expect(before?.updateError).toBe('In-app auto-update is not implemented for platform: linux');
    expect(before?.updateState).toBe('error');

    // Reconnecting at the same version preserves the error.
    server.cuaRelay.registerComputer(
      { id: 'desk-linux-upg', label: 'Linux Box', platform: 'linux', appVersion: '0.1.25' },
      admin.id,
    );
    expect(server.cuaRelay.getComputer('desk-linux-upg')?.updateError).toBe(
      'In-app auto-update is not implemented for platform: linux',
    );

    // Manually upgrading to v0.2.0 clears the stale error and resets failed/error updateState.
    const after = server.cuaRelay.registerComputer(
      { id: 'desk-linux-upg', label: 'Linux Box', platform: 'linux', appVersion: '0.2.0' },
      admin.id,
    );
    expect(after.appVersion).toBe('0.2.0');
    expect(after.updateError).toBeNull();
    expect(after.updateState).toBe('idle');
  });

  it('propagates agentId and conversationAgentId onto pending CUA commands', async () => {
    const admin = server.db.listUsers().find((u) => u.role === 'admin')!;
    await fetch(`${server.url}/local/computers/register`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'desk-attr', label: 'Attributed Mac', platform: 'darwin', cuaEnabled: true }),
    });

    const cmdPromise = server.cuaRelay.dispatchCommand('desk-attr', 'displays', {}, 5000, {
      userId: admin.id,
      role: 'admin',
      agentId: 'bot-worker',
      conversationAgentId: 'group-room-1',
    });
    await new Promise((r) => setTimeout(r, 40));

    const pendRes = await fetch(`${server.url}/local/computers/desk-attr/cua/pending`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const pendJson = (await pendRes.json()) as {
      commands: { requestId: string; agentId?: string; conversationAgentId?: string }[];
    };
    expect(pendJson.commands).toHaveLength(1);
    expect(pendJson.commands[0]!.agentId).toBe('bot-worker');
    expect(pendJson.commands[0]!.conversationAgentId).toBe('group-room-1');

    await fetch(`${server.url}/local/computers/desk-attr/cua/result`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId: pendJson.commands[0]!.requestId, result: { ok: true, action: 'displays' } }),
    });
    const res = await cmdPromise;
    expect(res.ok).toBe(true);
  });
});
